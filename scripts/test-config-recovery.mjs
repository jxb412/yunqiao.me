import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { parse } from 'smol-toml';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-config-recovery-')));
const priorHome = process.env.AURORA_CLIENT_HOME;
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const broken = '\uFEFF{"unknown":"private-damaged-value",\r\n';
const invalidToml = '# private-damaged-value\r\nbroken = [\r\n';
let count = 0, sequence = 0;
const check = async (name, run) => { await run(); count++; console.log('PASS', name); };
try {
  const output = path.join(scratch, 'core.cjs');
  await build({ stdin: { contents: "export { runAction } from './src/core/actions.ts'; export { AGENT_ADAPTERS, getAdapter } from './src/core/agents/adapters.ts'; export { AuroraStore } from './src/core/store/index.ts';",
    resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'ts' }, outfile: output, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const api = createRequire(import.meta.url)(output);
  function fixture(agentId) {
    const base = path.join(scratch, '多端配置 ' + (++sequence)), home = path.join(base, 'home');
    fs.mkdirSync(home, { recursive: true });
    process.env.AURORA_CLIENT_HOME = home;
    const store = new api.AuroraStore(path.join(base, 'store'));
    store.saveSettings({ gatewayToken: 'private-local-test-token', gatewayPort: 3425 });
    const provider = store.saveProvider({ name: 'fixture', format: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', enabled: true,
      apiKeys: [{ id: 'slot', key: 'private-mock-key', enabled: true, weight: 1 }],
      models: [{ id: 'claude-sonnet-4-6', contextWindow: 272000 }, { id: 'claude-opus-4-6' }] });
    const deps = { store, dataDir: store.dir, gatewayUrl: () => 'http://127.0.0.1:3425', gatewayStatus: () => ({ running: true }),
      historyContext: { home: path.join(home, '.codex'), sqliteHome: path.join(home, '.codex'), blockingProcesses: async () => ['fixture'] } };
    const call = (action, changes = {}) => api.runAction(deps, action, { agentId, providerId: provider.id, model: provider.models[0].id, mode: 'gateway', ...changes });
    const paths = api.getAdapter(agentId).configPaths();
    for (const file of paths) assert(file.startsWith(home + path.sep));
    const save = async changes => {
      const review = await call('agent.preview', changes);
      assert(review.ok, review.message);
      return call('agent.connect', { ...changes, revision: review.revision });
    };
    return { paths, call, save, home, store, deps };
  }
  async function reviewRebuild(f, indices) {
    const initial = await f.call('agent.preview');
    assert.equal(initial.ok, false); assert.equal(initial.canRebuildConfig, true, initial.message);
    const token = initial.backupRecoveryToken;
    assert.equal(typeof token, 'string', initial.message);
    const options = { backupRecoveryToken: token };
    assert(!(await f.call('agent.connect', { ...options, rebuildConfig: true })).ok);
    assert(!(await f.call('agent.connect', { rebuildConfig: true })).ok);
    assert(!(await f.call('agent.preview', { ...options, model: 'claude-opus-4-6' })).ok);
    const reviewed = await f.call('agent.preview', options);
    assert(reviewed.ok, reviewed.message);
    assert.deepEqual(reviewed.files.filter(file => file.rebuilt).map(file => file.path), indices.map(index => f.paths[index]));
    assert.doesNotMatch(JSON.stringify([initial, reviewed]), /private-damaged-value|private-local-test-token|private-mock-key/);
    assert(!(await f.call('agent.connect', { ...options, revision: 'outdated' })).ok);
    return { ...options, revision: reviewed.revision };
  }
  for (const [id, original, changed] of [
    ['codex-cli', [invalidToml], [0]],
    ['codex-cli', ['profile = 42\nmodel = "old"\n'], [0]],
    ['codex-cli', ['profile = "missing"\n# original\n\n[projects."C:/foo"]\ntrust_level = "trusted"\n'], [0]],
    ['chatgpt-desktop', [invalidToml], [0]],
    ['claude-code', [broken, '{"account":"keep"}'], [0]],
    ['claude-code', ['', '{"account":"keep"}'], [0]],
    ['claude-desktop', ['{"keep":42}', broken, '{"entries":4}', '{"unrelated":true}'], [1, 2]],
    ['gemini-cli', [broken, 'CUSTOM_VALUE=keep\r\n'], [0]],
    ['copilot-cli', [broken, '{\n// keep\n"theme":"dark"\n}'], [0]],
    ['copilot-cli', ['{"providers":[{"name":"custom"}]}', broken], [1]],
  ]) await check(id + ' rebuilds only ' + changed + ' with exact originals, repeat switch and manual restore', async () => {
    const f = fixture(id);
    const auth = path.join(f.home, '.codex', 'auth.json');
    write(auth, '{"account":"untouched"}');
    original.forEach((value, index) => write(f.paths[index], value));
    const reviewed = await reviewRebuild(f, changed);
    original.forEach((value, index) => assert.equal(read(f.paths[index]), value));
    assert(!fs.existsSync(path.join(path.dirname(f.paths[0]), '.aurora-backups')));
    const saved = await f.call('agent.connect', reviewed);
    assert(saved.ok, saved.message);
    for (const entry of json(saved.backup).files) {
      assert.deepEqual(fs.readFileSync(entry.backup), Buffer.from(original[f.paths.indexOf(entry.path)]));
    }
    assert(!(await f.call('agent.connect', reviewed)).ok);
    if (id === 'codex-cli' || id === 'chatgpt-desktop') {
      const config = parse(read(f.paths[0]));
      assert.equal(config.model_provider, 'yunqiao');
      assert.equal(config.model_context_window, 272000);
      assert.equal(config.model_auto_compact_token_limit, 244800);
    }
    if (id === 'claude-code') { assert.equal(json(f.paths[0]).env.ANTHROPIC_AUTH_TOKEN, 'private-local-test-token'); assert.equal(read(f.paths[1]), original[1]); }
    if (id === 'claude-desktop') { assert.equal(json(f.paths[0]).keep, 42); assert.equal(json(f.paths[3]).unrelated, true); }
    if (id === 'gemini-cli') assert(read(f.paths[1]).includes('CUSTOM_VALUE=keep'));
    if (id === 'copilot-cli') assert(changed[0] === 0 ? read(f.paths[1]).includes('// keep') : json(f.paths[0]).providers[0].name === 'custom');
    const switched = await f.save({ model: 'claude-opus-4-6' });
    assert(switched.ok, switched.message);
    const restored = await f.call('agent.disconnect');
    assert(restored.ok, restored.message);
    original.forEach((value, index) => assert.deepEqual(fs.readFileSync(f.paths[index]), Buffer.from(value)));
    assert.equal(read(auth), '{"account":"untouched"}');
  });
  await check('a second writer invalidates recovery without overwriting their work', async () => {
    const f = fixture('gemini-cli');
    write(f.paths[0], broken); write(f.paths[1], 'USER_SETTING=yes\n');
    const reviewed = await reviewRebuild(f, [0]);
    write(f.paths[1], 'USER_SETTING=changed\n');
    assert(!(await f.call('agent.connect', reviewed)).ok);
    assert.equal(read(f.paths[0]), broken); assert.equal(read(f.paths[1]), 'USER_SETTING=changed\n');
  });
  await check('an occupied backup directory explains the failure and never overwrites either file', async () => {
    const f = fixture('claude-code'), root = path.join(path.dirname(f.paths[0]), '.aurora-backups');
    write(f.paths[0], '{}'); write(root, 'existing file');
    const failed = await f.save();
    assert(!failed.ok); assert.match(failed.message, /备份/);
    assert.equal(read(f.paths[0]), '{}'); assert.equal(read(root), 'existing file');
  });
  for (const id of ['codex-cli', 'claude-code', 'copilot-cli']) await check(id + ' preserves the old backup chain when the live file becomes corrupt', async () => {
    const f = fixture(id), file = f.paths[0];
    write(file, id === 'codex-cli' ? 'model = "old"\n' : '{}');
    const saved = await f.save(); assert(saved.ok, saved.message);
    const old = read(saved.backup), original = json(saved.backup).files[0].backup, value = read(original);
    const corrupt = id === 'codex-cli' ? invalidToml : broken;
    write(file, corrupt);
    const reviewed = await reviewRebuild(f, [0]);
    const res = await f.call('agent.connect', reviewed); assert(res.ok, res.message);
    assert.notEqual(res.backup, saved.backup); assert.equal(read(saved.backup), old); assert.equal(read(original), value);
    assert.equal(read(json(res.backup).files[0].backup), corrupt);
  });
  await check('valid external edits can be re-previewed and merged without file reset', async () => {
    const f = fixture('claude-code');
    write(f.paths[0], '{}');
    const initial = await f.save(); assert(initial.ok, initial.message);
    const userEdit = '{"theme":"my_theme"}';
    write(f.paths[0], userEdit);
    const failed = await f.save(); assert(!failed.ok && failed.backupRecoveryToken, failed.message);
    const saved = await f.save({ backupRecoveryToken: failed.backupRecoveryToken });
    assert(saved.ok, saved.message); assert.equal(json(f.paths[0]).theme, 'my_theme');
    assert.equal(read(json(saved.backup).files[0].backup), userEdit);
    assert.equal(read(json(initial.backup).files[0].backup), '{}');
  });
  await check('a truncated backup stops the replacement before touching client files', async () => {
    const f = fixture('claude-code');
    write(f.paths[0], broken); const reviewed = await reviewRebuild(f, [0]);
    const original = fs.writeFileSync;
    let corrupted = false;
    try {
      fs.writeFileSync = function(fd, content, ...rest) {
        if (typeof fd === 'number' && content === broken) { content = 'short'; corrupted = true; }
        return original.call(this, fd, content, ...rest);
      };
      const failed = await f.call('agent.connect', reviewed);
      assert(corrupted); assert(!failed.ok); assert.match(failed.message, /备份写入校验失败/);
    } finally { fs.writeFileSync = original; }
    assert.equal(read(f.paths[0]), broken);
  });
  for (const initial of ['{"theme":"custom"}', broken]) await check('manual retry after a locked second file still restores the first original', async () => {
    const f = fixture('gemini-cli');
    write(f.paths[0], initial);
    const reviewed = initial === broken ? await reviewRebuild(f, [0]) : { revision: (await f.call('agent.preview')).revision };
    const rename = fs.renameSync;
    let failed;
    try {
      fs.renameSync = (from, to) => {
        if (to === f.paths[1]) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        return rename(from, to);
      };
      failed = await f.call('agent.connect', reviewed);
    } finally { fs.renameSync = rename; }
    assert(!failed.ok && failed.partialConfig, failed.message);
    assert.match(failed.message, /正在使用/);
    assert.deepEqual(failed.appliedFiles, [f.paths[0]]);
    assert.equal(failed.failedFile, f.paths[1]); assert(!fs.existsSync(f.paths[1]));
    assert.notEqual(read(f.paths[0]), initial);
    const saved = await f.save(); assert(saved.ok, saved.message);
    assert.equal(json(saved.backup).files[0].backup, json(failed.backup).files[0].backup);
    assert((await f.call('agent.disconnect')).ok);
    assert.equal(read(f.paths[0]), initial); assert(!fs.existsSync(f.paths[1]));
  });
  await check('invalid paths, encoding, organization restrictions and onboarding cannot trigger rebuilds', async () => {
    const f = fixture('claude-code');
    const refuse = async (patch = {}) => { const result = await f.call('agent.preview', patch); assert(!result.ok); assert(!result.backupRecoveryToken); };
    write(f.paths[0], '{"forceLoginMethod":"claudeai","env":[]}'); await refuse();
    write(f.paths[0], '{"enabledPlugins":{"keep":true},"permissions":{"disableBypassPermissionsMode":"disable"},"env":[]}');
    await refuse({ permissionMode: 'full-access' });
    const saved = await f.save(); assert(saved.ok, saved.message);
    const settings = json(f.paths[0]);
    assert.equal(settings.enabledPlugins.keep, true); assert.equal(settings.permissions.disableBypassPermissionsMode, 'disable');
    assert((await f.call('agent.disconnect')).ok);
    write(f.paths[0], '{}'); write(f.paths[1], broken); await refuse({ skipOnboarding: true });
    assert.equal(read(f.paths[1]), broken);
    write(f.paths[0], Buffer.from([0xff, 0x00])); await refuse();
    fs.unlinkSync(f.paths[0]); fs.mkdirSync(f.paths[0]); await refuse();
  });
  // Exercise the real action boundary used by quick setup. The remote list,
  // client home, login files, backups and local store are all disposable.
  const catalog = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'claude-opus-4-6' }, { id: 'claude-sonnet-4-6', context_window: 64000 }] }));
  });
  await new Promise(resolve => catalog.listen(0, '127.0.0.1', resolve));
  try {
    const clients = api.AGENT_ADAPTERS.filter(a => a.support === 'automatic');
    assert(clients.length >= 6);
    for (const { id } of clients) await check(id + ' quick setup discovers, applies, switches providers and restores the first backup', async () => {
      const f = fixture(id);
      const loginFiles = ['.codex/auth.json', '.claude/.credentials.json', '.gemini/oauth_creds.json'].map(file => path.join(f.home, file));
      for (const file of loginFiles) write(file, '{"fixture":"original-login"}\n');
      const original = ['codex-cli', 'chatgpt-desktop'].includes(id) ? '# keep\nmodel_reasoning_effort = "high"\n' : '{}\n';
      write(f.paths[0], original);
      const invoke = (action, payload) => api.runAction(f.deps, action, payload);
      for (const [name, model] of [['first', 'claude-sonnet-4-6'], ['second', 'claude-opus-4-6']]) {
        const supplier = await invoke('provider.save', { name, baseUrl: 'http://127.0.0.1:' + catalog.address().port,
          format: 'openai-chat', enabled: true, models: [], apiKeys: [{ id: 'slot', key: 'local-fixture', enabled: true, weight: 1 }] });
        const providerId = supplier.id;
        const found = await invoke('provider.models', { providerId, previewOnly: true });
        assert(found.ok && found.candidateIds.includes(model), found.message);
        assert.deepEqual(f.store.getProvider(providerId).models, []);
        assert((await invoke('provider.model.add', { providerId, modelId: model, discoveryToken: found.discoveryToken })).ok);
        assert.deepEqual(f.store.getProvider(providerId).models.map(m => m.id), [model]);
        const selection = { agentId: id, providerId, model, quickSetup: true, authMode: 'api', mode: 'gateway' };
        const before = read(f.paths[0]);
        const plan = await invoke('agent.preview', selection);
        assert(plan.ok && plan.revision && plan.files.length, plan.message);
        assert.equal(read(f.paths[0]), before);
        const applied = await invoke('agent.connect', { ...selection, revision: plan.revision });
        assert(applied.ok && fs.existsSync(applied.backup), applied.message);
        assert.equal(f.store.listAgents()[id].providerId, providerId);
        assert.equal(f.store.listAgents()[id].model, model);
        assert(f.paths.some(file => fs.existsSync(file) && read(file).includes(model)));
        for (const file of loginFiles) assert.equal(read(file), '{"fixture":"original-login"}\n');
      }
      const restored = await invoke('agent.disconnect', { agentId: id });
      assert(restored.ok, restored.message);
      assert.equal(read(f.paths[0]), original);
      for (const file of f.paths.slice(1)) assert(!fs.existsSync(file), 'Restoring must remove files created by quick setup');
      for (const file of loginFiles) assert.equal(read(file), '{"fixture":"original-login"}\n');
    });
  } finally { catalog.close(); }
  console.log(count, 'configuration recovery checks passed');
} finally {
  if (priorHome === undefined) delete process.env.AURORA_CLIENT_HOME; else process.env.AURORA_CLIENT_HOME = priorHome;
  fs.rmSync(scratch, { recursive: true, force: true });
}
