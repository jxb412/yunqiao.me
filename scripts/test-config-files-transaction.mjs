/** Real filesystem fault/race tests for shared client config transactions. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const workspace = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aurora-config-transaction-')));
const read = file => fs.readFileSync(file, 'utf8');
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
const injectedSecret = 'fixture-private-error-must-not-leak';
const external = 'external-private-secret-preserve';
const rawRename = fs.renameSync;
let api, passed = 0, sequence = 0;
const check = (label, fn) => { fn(); passed++; console.log(`PASS ${label}`); };
function fixture(count = 2, missing = []) {
  const root = path.join(scratch, `case-${++sequence}`), paths = Array.from({ length: count }, (_, i) => path.join(root, `config-${i}.json`));
  const original = paths.map((_, i) => `original-private-${i}\r\n`), installed = paths.map((_, i) => `installed-private-${i}\n`);
  paths.forEach((file, i) => { if (!missing.includes(i)) write(file, original[i]); });
  const plan = () => paths.map((file, i) => api.planned(file, installed[i]));
  return { root, paths, original, installed, plan };
}
function fault(fn, hook) {
  let caught;
  fs.renameSync = (from, to) => hook(from, to, () => rawRename(from, to));
  try { assert.throws(fn, error => { caught = error; return true; }); }
  finally { fs.renameSync = rawRename; }
  for (const secret of [injectedSecret, external, 'original-private', 'installed-private']) assert(!caught.message.includes(secret));
  return caught;
}
function manifests(f) {
  return fs.readdirSync(path.join(f.root, '.aurora-backups')).filter(name => name.endsWith('.json')).map(name => ({ file: path.join(f.root, '.aurora-backups', name), value: JSON.parse(read(path.join(f.root, '.aurora-backups', name))) }));
}
function assertOriginals(f, missing = []) {
  const list = manifests(f); assert(list.length > 0);
  for (const manifest of list) for (const [index, entry] of manifest.value.files.entries()) {
    if (missing.includes(index)) assert.equal(entry.backup, null);
    else assert.equal(read(entry.backup), f.original[index]);
  }
}
function installedFixture(count = 2, missing = []) {
  const f = fixture(count, missing); f.backup = api.applyPlan('fixture-client', f.plan()); return f;
}

try {
  const bundle = path.join(scratch, 'config-api.cjs');
  await build({ entryPoints: [path.join(workspace, 'src/core/agents/configFiles.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  api = createRequire(import.meta.url)(bundle);
  if (process.platform === 'win32') check('Reapply and restore retain the first original when the same Windows profile directory is spelled differently', () => {
    const f = installedFixture(1);
    const alternate = path.join(f.root.toUpperCase(), path.basename(f.paths[0]));
    assert.equal(fs.realpathSync.native(alternate), fs.realpathSync.native(f.paths[0]));
    const replaced = api.applyPlan('fixture-client', [api.planned(alternate, 'second connection\n')], f.backup);
    assert.equal(JSON.parse(read(replaced)).files[0].backup, JSON.parse(read(f.backup)).files[0].backup);
    api.restorePlan('fixture-client', replaced, f.paths);
    assert.equal(read(f.paths[0]), f.original[0]);
  });

  check('Invalid UTF-8 cannot silently change original bytes during planning or restoration', () => {
    const f = fixture(1), invalid = Buffer.from([0x23, 0x20, 0xff, 0x0a]);
    write(f.paths[0], invalid);
    assert.throws(() => f.plan(), /UTF-8/);
    assert.deepEqual(fs.readFileSync(f.paths[0]), invalid);
    assert(!fs.existsSync(path.join(f.root, '.aurora-backups')));
    const bomText = '\uFEFF# 备注与合法的替换字符 \uFFFD\r\n';
    write(f.paths[0], bomText);
    const backup = api.applyPlan('fixture-client', f.plan());
    const original = JSON.parse(read(backup)).files[0].backup;
    assert.deepEqual(fs.readFileSync(original), Buffer.from(bomText));
    write(original, invalid);
    assert.throws(() => api.restorePlan('fixture-client', backup, f.paths), /UTF-8/);
    assert.equal(read(f.paths[0]), f.installed[0]);
    write(original, bomText);
    api.restorePlan('fixture-client', backup, f.paths);
    assert.deepEqual(fs.readFileSync(f.paths[0]), Buffer.from(bomText));
  });
  check('Every generated config must fit the read and rollback limit before the first write', () => {
    const f = fixture(), files = f.plan();
    const limit = 4 * 1024 * 1024, boundary = 'é'.repeat(limit / 2);
    files[1].after = boundary + 'a';
    assert.throws(() => api.applyPlan('fixture-client', files), /4 MiB/);
    f.paths.forEach((file, i) => assert.equal(read(file), f.original[i]));
    assert(!fs.existsSync(path.join(f.root, '.aurora-backups')));
    files[1].after = boundary;
    const backup = api.applyPlan('fixture-client', files);
    assert.equal(api.readText(f.paths[1]), boundary);
    api.restorePlan('fixture-client', backup, f.paths);
    f.paths.forEach((file, i) => assert.equal(read(file), f.original[i]));
  });
  check('A later stale file and a failed backup manifest leave no untracked copies of existing configuration', () => {
    const f = fixture(), files = f.plan(), root = path.join(f.root, '.aurora-backups');
    write(f.paths[1], external);
    assert.throws(() => api.applyPlan('fixture-client', files), /修改/);
    assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
    write(f.paths[1], f.original[1]);
    fault(() => api.applyPlan('fixture-client', files), (_from, to, rename) => {
      if (path.dirname(to) === root) throw Error('backup fixture failure');
      return rename();
    });
    assert.deepEqual(fs.readdirSync(root), []);
    f.paths.forEach((file, i) => assert.equal(read(file), f.original[i]));
  });
  check('Formatting a valid compact JSON file up to the byte limit permits connection and exact restore', () => {
    const f = fixture(1), data = { items: ['keep'], model: 'first', note: '' };
    data.note = 'a'.repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(data)));
    const original = JSON.stringify(data);
    write(f.paths[0], original);
    const snapshot = api.snapshotConfigText(f.paths[0]);
    const config = api.jsonObject(snapshot.path, snapshot);
    config.model = 'other';
    const file = api.plannedJson(snapshot, config);
    api.checkPlannedConfigSize(file);
    const backup = api.applyPlan('fixture-client', [file]);
    assert.equal(JSON.parse(read(file.path)).model, 'other');
    api.restorePlan('fixture-client', backup, f.paths);
    assert.equal(read(file.path), original);
  });
  check('A near-limit Claude onboarding file stays intact when a merged restore exceeds the byte limit', () => {
    const root = path.join(scratch, `claude-size-${++sequence}`);
    const settings = path.join(root, '.claude', 'settings.json'), onboarding = path.join(root, '.claude.json');
    write(settings, '{}'); write(onboarding, '{"hasCompletedOnboarding":false}');
    const installed = '{"hasCompletedOnboarding":true}';
    const backup = api.applyPlan('claude-code', [api.planned(settings, '{"model":"selected"}'), { ...api.planned(onboarding, installed), ownedJson: 'claude-onboarding-v1' }]);
    const externalFields = JSON.stringify({ hasCompletedOnboarding: true, note: '' });
    const nearLimit = externalFields.replace('""', '"' + 'a'.repeat(4 * 1024 * 1024 - Buffer.byteLength(externalFields)) + '"');
    write(onboarding, nearLimit);
    assert.throws(() => api.restorePlan('claude-code', backup, [settings, onboarding]), /4 MiB/);
    assert.equal(read(settings), '{"model":"selected"}');
    assert.equal(read(onboarding), nearLimit);
  });
  check('A dangling configuration link is never treated as a missing file during setup', () => {
    const f = fixture(1), file = path.join(f.root, 'broken-link'), missing = path.join(f.root, 'missing-dir');
    fs.symlinkSync(missing, file, process.platform === 'win32' ? 'junction' : 'dir');
    assert(!fs.existsSync(file));
    assert.throws(() => api.planned(file, '{}'), /普通文件/);
    assert(fs.lstatSync(file).isSymbolicLink());
  });
  check('Codex desktop pipe rotation is tolerated, but every other byte remains protected', () => {
    const root = path.join(scratch, `runtime-${++sequence}`), file = path.join(root, 'config.toml');
    const first = 'model = "fixture-model"\n[mcp_servers.node_repl.env]\nSKY_CUA_NATIVE_PIPE_DIRECTORY = \'\\\\.\\pipe\\codex-computer-use-11111111-1111-4111-8111-111111111111\'\nOTHER = "keep"\n';
    write(file, first);
    const installed = first.replace('fixture-model', 'selected-model');
    assert.equal(api.codexRuntimeHash(file, installed), api.digest(installed.replace(/'[^']+codex-computer-use-[^']+'/,
      "'__CODEX_RUNTIME_PIPE_UUID__'")));
    const backup = api.applyPlan('codex-cli', [api.planned(file, installed)]);
    const rotated = installed.replace('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');
    write(file, rotated);
    assert(api.inspectAppliedPlan('codex-cli', backup, [file]).unchanged);
    const next = api.applyPlan('codex-cli', [api.planned(file, rotated)], backup);
    assert.equal(read(file), rotated);
    assert.equal(JSON.parse(read(next)).files[0].backup, JSON.parse(read(backup)).files[0].backup);
    for (const changed of [rotated.replace('selected-model', 'external-model'), rotated.replace('OTHER = "keep"', 'OTHER = "changed"'), rotated + '# unrelated edit\n', rotated.replace('codex-computer-use-', 'untrusted-pipe-'),
      rotated.replace(/'[^']+codex-computer-use-[^']+'/, "'__CODEX_RUNTIME_PIPE_UUID__'") + '\n[projects."C:/project"]\ntrust_level = "trusted"\n']) {
      write(file, changed);
      assert(!api.inspectAppliedPlan('codex-cli', next, [file]).unchanged);
      assert.throws(() => api.applyPlan('codex-cli', [api.planned(file, rotated)], next));
      assert.equal(read(file), changed);
    }
    assert.equal(api.codexRuntimeHash(file, 'not valid = ['), undefined);
    assert.equal(api.codexRuntimeHash(path.join(root, 'other.toml'), rotated), undefined);
  });

  check('Codex restore keeps the current desktop pipe after switching while restoring all other original bytes', () => {
    const root = path.join(scratch, 'runtime-restore'), file = path.join(root, 'config.toml');
    const initialId = '11111111-1111-4111-8111-111111111111', liveId = '22222222-2222-4222-8222-222222222222';
    const original = '\uFEFFmodel = "original"\r\n# untouched ' + initialId + '\r\n[mcp_servers.node_repl.env]\r\n' +
      'SKY_CUA_NATIVE_PIPE_DIRECTORY = ' + JSON.stringify('\\\\.\\pipe\\codex-computer-use-' + initialId) + ' # runtime\r\n';
    const expected = original.replace('codex-computer-use-' + initialId, 'codex-computer-use-' + liveId);
    write(file, original);
    const backup = api.applyPlan('codex-cli', [api.planned(file, original.replace('"original"', '"first"'))]);
    const storedOriginal = JSON.parse(read(backup)).files[0].backup;
    write(file, expected.replace('"original"', '"first"'));
    assert.equal(api.restorePlanSnapshot('codex-cli', backup, [file]).files[0].after, expected);
    const switched = api.applyPlan('codex-cli', [api.planned(file, expected.replace('"original"', '"second"'))], backup);
    assert.equal(api.restorePlanSnapshot('codex-cli', switched, [file]).files[0].after, expected);
    api.restorePlan('codex-cli', switched, [file]);
    assert.equal(read(file), expected);
    assert.equal(read(storedOriginal), original);
  });

  check('Codex pipe rotation recognizes quoted TOML paths and preserves unrelated string contents', () => {
    const file = path.join(scratch, 'runtime-quoted', 'config.toml');
    const previous = '11111111-1111-4111-8111-111111111111', live = '22222222-2222-4222-8222-222222222222';
    const env = '["mcp_servers".node_repl. "env"] # native desktop\n';
    const original = 'notes = """\n' + env + 'SKY_CUA_NATIVE_PIPE_DIRECTORY = "example"\n"""\n' +
      env + "'SKY_CUA_NATIVE_PIPE_DIRECTORY' = '\\\\.\\pipe\\codex-computer-use-" + previous + "'\n";
    write(file, original);
    const backup = api.applyPlan('codex-cli', [api.planned(file, 'model = "selected"\n' + original)]);
    const expected = original.replace(previous, live);
    write(file, 'model = "selected"\n' + expected);
    assert(api.inspectAppliedPlan('codex-cli', backup, [file]).unchanged);
    api.restorePlan('codex-cli', backup, [file]);
    assert.equal(read(file), expected);
  });

  for (const legacy of [false, true]) check('Codex project trust survives switching and disconnect, legacy=' + legacy, () => {
    const file = path.join(scratch, 'codex-trust-' + legacy, 'config.toml');
    const initial = '\uFEFF# original\r\nmodel = "original"\r\napproval_policy = "on-request"\r\n' +
      '\r\n[projects."C:/old"]\r\ntrust_level = \'trusted\'\r\n';
    const more = '\n[projects."D:/项目.#二"]\ntrust_level = "trusted"\n';
    const installed = initial.replace('"original"', '"first"').replaceAll('\r\n', '\n');
    write(file, initial);
    const first = api.applyPlan('codex-cli', [api.planned(file, installed)]);
    const manifest = JSON.parse(read(first)), stored = manifest.files[0].backup;
    if (legacy) { delete manifest.files[0].codexProjectTrustHash; write(first, JSON.stringify(manifest)); }
    const live = installed.replace("'trusted'", "'untrusted'") + more;
    write(file, live);
    const reviewed = api.planned(file, live.replace('"first"', '"second"'));
    const expected = initial.replace("'trusted'", "'untrusted'") + more;
    assert.equal(api.restorePlanSnapshot('codex-cli', first, [file]).files[0].after, expected);
    assert.deepEqual(api.inspectAppliedPlan('codex-cli', first, [file]), { backupReadable: true, unchanged: true });
    for (const modified of [live.replace('"first"', '"other"'), live.replace('"on-request"', '"never"'),
      live + 'model_provider = "other"\n', live + '\n[model_providers.other]\nbase_url = "https://example.invalid"\n',
      live + '# reviewed only\n', live.replace('"trusted"\n', '"arbitrary"\n')]) {
      write(file, modified);
      assert.throws(() => api.applyPlan('codex-cli', [api.planned(file, modified)], first));
      assert.equal(read(file), modified);
    }
    write(file, live + '\n[projects."C:/arrived-after-review"]\ntrust_level = "trusted"\n');
    assert.throws(() => api.applyPlan('codex-cli', [reviewed], first), /重新预览/);
    write(file, live);
    const next = api.applyPlan('codex-cli', [reviewed], first);
    assert.equal(JSON.parse(read(next)).files[0].backup, stored);
    write(stored, initial.replace('"original"', '"tampered"'));
    assert.throws(() => api.restorePlan('codex-cli', next, [file]));
    write(stored, initial);
    api.restorePlan('codex-cli', next, [file]);
    assert.equal(read(file), expected); assert.equal(read(stored), initial);
  });
  check('A new Codex config keeps only later project trust on disconnect and respects trust revocation', () => {
    const file = path.join(scratch, 'trust-no-original', 'config.toml');
    const installed = 'model = "first"\n', table = '\n[projects."C:/live"]\ntrust_level = "trusted"\n';
    const backup = api.applyPlan('codex-cli', [api.planned(file, installed)]);
    write(file, installed + table);
    api.restorePlan('codex-cli', backup, [file]);
    assert.equal(read(file), table);
    const next = api.applyPlan('codex-cli', [api.planned(file, installed + table)]);
    write(file, installed);
    api.restorePlan('codex-cli', next, [file]);
    assert.equal(read(file), '');
  });
  check('Table-like text in multiline settings or edits to mixed project tables never qualify as runtime trust', () => {
    const file = path.join(scratch, 'trust-text', 'config.toml');
    const literal = 'notes = """\n[projects."inside-string"]\ntrust_level = "trusted"\n"""\n';
    const mixed = '\n[projects."C:/project"]\ntrust_level = "trusted"\nmodel = "user-pinned"\n';
    const original = 'model = "original"\n' + literal + mixed;
    write(file, original);
    const installed = original.replace('"original"', '"connected"');
    const backup = api.applyPlan('codex-cli', [api.planned(file, installed)]);
    for (const invalid of [installed.replace('inside-string', 'changed'), installed.replace('"user-pinned"', '"other"'),
      installed.replace(mixed, mixed.replace('"trusted"', '"untrusted"'))]) {
      write(file, invalid);
      assert.equal(api.inspectAppliedPlan('codex-cli', backup, [file]).unchanged, false);
      assert.throws(() => api.restorePlan('codex-cli', backup, [file]));
      assert.equal(read(file), invalid);
    }
  });

  if (process.platform === 'win32') {
    check('A short Windows sharing violation allows an existing client config to be saved and restored', () => {
      const f = fixture(1);
      let refusals = 0;
      fs.renameSync = (from, to) => {
        if (to === f.paths[0] && refusals++ === 0) throw Object.assign(new Error(injectedSecret), { code: 'EPERM' });
        return rawRename(from, to);
      };
      let backup;
      try { backup = api.applyPlan('fixture-client', f.plan()); } finally { fs.renameSync = rawRename; }
      assert.equal(refusals, 2);
      assert.equal(read(f.paths[0]), f.installed[0]);
      api.restorePlan('fixture-client', backup, f.paths);
      assert.equal(read(f.paths[0]), f.original[0]);
    });
    check('An external edit during a Windows sharing violation survives the next attempt', () => {
      const f = fixture(1);
      let attempts = 0;
      fault(() => api.applyPlan('fixture-client', f.plan()), (from, to, rename) => {
        if (to !== f.paths[0]) return rename();
        attempts++; write(to, external);
        throw Object.assign(new Error(injectedSecret), { code: 'EACCES' });
      });
      assert.equal(attempts, 1);
      assert.equal(read(f.paths[0]), external); assertOriginals(f);
    });
  }

  check('Persistent file errors report their category, preserve backups and keep earlier writes', () => {
    for (const [code, expected] of [['EBUSY', /正在使用/], ['EPERM', /占用.*权限/], ['ENOSPC', /空间/], ['EROFS', /只读/]]) {
      const f = fixture(2);
      let attempts = 0;
      const error = fault(() => api.applyPlan('fixture-client', f.plan()), (from, to, rename) => {
        if (to !== f.paths[1]) return rename();
        attempts++; throw Object.assign(new Error(injectedSecret), { code });
      });
      assert.match(error.message, expected);
      assert.equal(attempts, process.platform === 'win32' && ['EBUSY', 'EPERM'].includes(code) ? 4 : 1);
      assert.equal(read(f.paths[0]), f.installed[0]); assert.equal(read(f.paths[1]), f.original[1]); assertOriginals(f);
    }
  });

  check('First-file failure distinguishes a rejected write from a rename already visible on disk', () => {
    for (const committed of [false, true]) {
      const f = fixture();
      const error = fault(() => api.applyPlan('fixture-client', f.plan()), (_from, to, rename) => {
        if (to !== f.paths[0]) return rename();
        if (committed) rename();
        throw Error(injectedSecret);
      });
      assert.equal(error.configApplied, committed);
      assert.deepEqual(error.appliedFiles, committed ? [f.paths[0]] : []);
      assert.equal(read(f.paths[0]), committed ? f.installed[0] : f.original[0]);
      assert.equal(read(f.paths[1]), f.original[1]); assertOriginals(f);
    }
  });
  check('A locked, already identical file does not block restoration of a later changed file', () => {
    const f = fixture();
    f.installed[0] = f.original[0];
    const backup = api.applyPlan('fixture-client', f.plan());
    let firstWrites = 0;
    fs.renameSync = (from, to) => {
      if (to === f.paths[0]) { firstWrites++; throw Error(injectedSecret); }
      return rawRename(from, to);
    };
    try { api.restorePlan('fixture-client', backup, f.paths); }
    finally { fs.renameSync = rawRename; }
    assert.equal(firstWrites, 0);
    assert.deepEqual(f.paths.map(read), f.original); assertOriginals(f);
  });
  check('A rejected restore does not claim untouched or independently restored files', () => {
    const f = installedFixture(3);
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => {
      if (to !== f.paths[0]) return rename();
      write(f.paths[2], f.original[2]);
      throw Error(injectedSecret);
    });
    assert.equal(error.configApplied, false); assert.deepEqual(error.appliedFiles, []);
    assert.equal(error.failedFile, f.paths[0]); assertOriginals(f);
  });
  check('Apply failure keeps earlier writes and retains every original backup', () => {
    const f = fixture(3, [1]);
    const error = fault(() => api.applyPlan('fixture-client', f.plan()), (_from, to, rename) => { if (to === f.paths[2]) throw Error(injectedSecret); return rename(); });
    assert.equal(read(f.paths[0]), f.installed[0]); assert.equal(read(f.paths[1]), f.installed[1]); assert.equal(read(f.paths[2]), f.original[2]); assertOriginals(f, [1]); assert(error.message.includes('手动'));
  });
  check('Apply preserves external replacement of an already written file and names its path', () => {
    const f = fixture();
    const error = fault(() => api.applyPlan('fixture-client', f.plan()), (from, to, rename) => {
      if (to === f.paths[1]) throw Error(injectedSecret);
      const result = rename(); if (to === f.paths[0] && read(to) === f.installed[0]) write(to, external); return result;
    });
    assert.equal(read(f.paths[0]), external); assert.equal(read(f.paths[1]), f.original[1]); assert(error.message.includes(f.paths[0])); assertOriginals(f);
  });
  check('Apply checks each next file again and never overwrites an intervening external edit', () => {
    const f = fixture(); let secondWrites = 0;
    const error = fault(() => api.applyPlan('fixture-client', f.plan()), (_from, to, rename) => {
      if (to === f.paths[1]) secondWrites++;
      const result = rename(); if (to === f.paths[0] && read(to) === f.installed[0]) write(f.paths[1], external); return result;
    });
    assert.equal(secondWrites, 0); assert.equal(read(f.paths[0]), f.installed[0]); assert.equal(read(f.paths[1]), external); assertOriginals(f);
    assert(error.message.includes('外部修改')); assert(error.message.includes(f.paths[1]));
  });
  check('Apply leaves all completed writes after a later failure', () => {
    const f = fixture(3); let rollingBack = false;
    const error = fault(() => api.applyPlan('fixture-client', f.plan()), (_from, to, rename) => {
      if (to === f.paths[2]) { rollingBack = true; throw Error(injectedSecret); }
      if (rollingBack && to === f.paths[1]) throw Error(injectedSecret);
      return rename();
    });
    assert.equal(read(f.paths[0]), f.installed[0]); assert.equal(read(f.paths[1]), f.installed[1]); assert.equal(read(f.paths[2]), f.original[2]); assert(error.message.includes(f.paths[0])); assertOriginals(f);
  });
  check('Apply never deletes a newly created file after another program replaces its content', () => {
    const f = fixture(2, [0]);
    const error = fault(() => api.applyPlan('fixture-client', f.plan()), (_from, to, rename) => {
      if (to === f.paths[1]) throw Error(injectedSecret);
      const result = rename(); if (to === f.paths[0]) write(to, external); return result;
    });
    assert.equal(read(f.paths[0]), external); assert(error.message.includes(f.paths[0])); assertOriginals(f, [0]);
  });
  check('A failed later switch keeps completed writes while preserving the first originals', () => {
    const f = installedFixture(); const next = f.paths.map((file, i) => api.planned(file, `second-${i}`));
    const error = fault(() => api.applyPlan('fixture-client', next, f.backup), (_from, to, rename) => { if (to === f.paths[1]) throw Error(injectedSecret); return rename(); });
    assert.equal(read(f.paths[0]), 'second-0'); assert.equal(read(f.paths[1]), f.installed[1]); assertOriginals(f);
    assert.equal(typeof error.backup, 'string'); assert(error.message.includes('不会自动恢复'));
  });
  check('Restore failure preserves earlier restored files and keeps original backups for manual recovery', () => {
    const f = installedFixture(3, [1]);
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => { if (to === f.paths[2]) throw Error(injectedSecret); return rename(); });
    assert.equal(read(f.paths[0]), f.original[0]); assert.equal(fs.existsSync(f.paths[1]), false); assert.equal(read(f.paths[2]), f.installed[2]);
    assert.deepEqual(error.appliedFiles, [f.paths[0], f.paths[1]]); assert.equal(error.failedFile, f.paths[2]); assert.equal(error.backup, f.backup);
    assert.match(error.message, /不会自动撤回/); assertOriginals(f, [1]);
  });
  check('Restore failure preserves an external replacement of an already restored file and reports its path', () => {
    const f = installedFixture();
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => {
      if (to === f.paths[1]) throw Error(injectedSecret);
      const result = rename(); if (to === f.paths[0] && read(to) === f.original[0]) write(to, external); return result;
    });
    assert.equal(read(f.paths[0]), external); assert.equal(read(f.paths[1]), f.installed[1]); assert(error.message.includes(f.paths[0])); assert.deepEqual(error.appliedFiles, [f.paths[0]]); assertOriginals(f);
  });
  check('Restore rechecks the next installed file before replacing it', () => {
    const f = installedFixture(); let secondWrites = 0;
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => {
      if (to === f.paths[1]) secondWrites++;
      const result = rename(); if (to === f.paths[0] && read(to) === f.original[0]) write(f.paths[1], external); return result;
    });
    assert.equal(secondWrites, 0); assert.equal(read(f.paths[0]), f.original[0]); assert.equal(read(f.paths[1]), external); assert(error.message.includes('外部修改')); assert(error.message.includes(f.paths[1])); assert.deepEqual(error.appliedFiles, [f.paths[0]]); assertOriginals(f);
  });
  check('Restore failure does not reapply current config after earlier files were restored', () => {
    const f = installedFixture(3);
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => {
      if (to === f.paths[2]) throw Error(injectedSecret);
      return rename();
    });
    assert.equal(read(f.paths[0]), f.original[0]); assert.equal(read(f.paths[1]), f.original[1]); assert.equal(read(f.paths[2]), f.installed[2]); assert(error.message.includes('不会自动撤回')); assertOriginals(f);
  });
  check('Restore preserves an external file recreated after deleting an originally absent file', () => {
    const f = installedFixture(2, [0]);
    const error = fault(() => api.restorePlan('fixture-client', f.backup, f.paths), (_from, to, rename) => {
      if (to === f.paths[1]) { write(f.paths[0], external); throw Error(injectedSecret); }
      return rename();
    });
    assert.equal(read(f.paths[0]), external); assert.equal(read(f.paths[1]), f.installed[1]); assert(error.message.includes(f.paths[0])); assert.deepEqual(error.appliedFiles, [f.paths[0]]); assertOriginals(f, [0]);
  });
  check('A manifest outside the client backup directory cannot restore arbitrary paths', () => {
    const f = installedFixture(); const externalManifest = path.join(scratch, 'not-a-client-backup.json');
    write(externalManifest, read(f.backup));
    assert.throws(() => api.restorePlan('fixture-client', externalManifest, f.paths), /备份路径不属于/);
    f.paths.forEach((file, i) => assert.equal(read(file), f.installed[i])); assertOriginals(f);
  });
  check('A linked backup directory cannot redirect original credentials outside the client folder', () => {
    const f = fixture(1), outside = path.join(scratch, 'external-backup-target'); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(f.root, '.aurora-backups'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => api.applyPlan('fixture-client', f.plan()), /备份目录/);
    assert.equal(read(f.paths[0]), f.original[0]); assert.deepEqual(fs.readdirSync(outside), []);
  });
  check('A nested backup-directory link cannot supply an external original during restore or switching', () => {
    const f = installedFixture(1), outside = path.join(scratch, 'external-original-target'); fs.mkdirSync(outside);
    const linked = path.join(f.root, '.aurora-backups', 'redirected'); fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
    write(path.join(outside, 'external.original'), 'must-not-restore-external-original');
    const manifest = JSON.parse(read(f.backup)); manifest.files[0].backup = path.join(linked, 'external.original'); write(f.backup, JSON.stringify(manifest));
    assert.throws(() => api.restorePlan('fixture-client', f.backup, f.paths), /备份.*目录/);
    assert.throws(() => api.applyPlan('fixture-client', f.paths.map(file => api.planned(file, 'next-selection')), f.backup), /备份.*目录/);
    assert.equal(read(f.paths[0]), f.installed[0]);
  });
  if (process.platform !== 'win32') check('Native Unix reapplies private permissions to an existing backup directory', () => {
    const f = fixture(1), root = path.join(f.root, '.aurora-backups'); fs.mkdirSync(root, { mode: 0o755 }); fs.chmodSync(root, 0o755);
    const manifest = api.applyPlan('fixture-client', f.plan());
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(manifest).mode & 0o777, 0o600);
    const original = JSON.parse(read(manifest)).files[0].backup; assert.equal(fs.statSync(original).mode & 0o777, 0o600);
  });
  check('Malformed backup JSON never exposes parser source content during apply or restore', () => {
    const f = installedFixture(), originalManifest = JSON.parse(read(f.backup));
    const secret = 'sk-fixture', malformed = `${secret}-private-invalid-json`;
    assert.throws(() => JSON.parse(malformed), error => error.message.includes(secret));
    write(f.backup, malformed);
    for (const operation of [() => api.applyPlan('fixture-client', f.plan(), f.backup), () => api.restorePlan('fixture-client', f.backup, f.paths)]) {
      assert.throws(operation, error => error.message.includes('无法读取有效的配置备份') && error.message.includes(f.backup) && !error.message.includes(secret));
      f.paths.forEach((file, i) => assert.equal(read(file), f.installed[i]));
      assert.equal(read(f.backup), malformed);
      originalManifest.files.forEach((entry, i) => assert.equal(read(entry.backup), f.original[i]));
      assert.equal(fs.readdirSync(path.join(f.root, '.aurora-backups')).filter(name => name.endsWith('.json')).length, 1);
    }
  });
  check('Failed atomic writes leave no credential-containing temporary files', () => {
    const remaining = [];
    function walk(dir) { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, entry.name); if (entry.isDirectory()) walk(file); else if (entry.name.endsWith('.tmp')) remaining.push(file); } }
    walk(scratch); assert.deepEqual(remaining, []);
  });
  console.log(`\nConfig file transactions: ${passed} checks passed.`);
} finally {
  fs.renameSync = rawRename;
  assert(path.basename(scratch).startsWith('aurora-config-transaction-'));
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
