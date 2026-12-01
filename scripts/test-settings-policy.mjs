/** Application-owned update/model-sync settings survive legacy reads, saves and imports. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const workspace = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aurora-settings-policy-')));
let passed = 0;
const check = (label, fn) => { fn(); passed++; console.log(`PASS ${label}`); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
try {
  const bundle = path.join(scratch, 'api.cjs');
  await build({ stdin: { contents: "export * from './src/core/store/index.ts'; export * from './src/core/releaseSources.ts'; export * from './src/main/gatewayPower.ts';", resolveDir: workspace, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const { AuroraStore, defaultDataDir, GITHUB_RELEASE_API, createGatewayPowerPolicy } = createRequire(import.meta.url)(bundle);
  const fresh = new AuroraStore(path.join(scratch, 'fresh'));
  check('New stores persist the GitHub release API and automatic model sync immediately', () => {
    const settings = fresh.getSettings(), disk = read(path.join(fresh.dir, 'settings.json'));
    assert.equal(settings.updateUrl, GITHUB_RELEASE_API); assert.equal(settings.autoSyncModels, true);
    assert.equal(disk.updateUrl, GITHUB_RELEASE_API); assert.equal(disk.autoSyncModels, true);
  });
  const legacyDir = path.join(scratch, 'legacy'); fs.mkdirSync(legacyDir);
  const token = 'fixture-existing-gateway-token', catalog = 'http://127.0.0.1:43001/test-catalog';
  fs.writeFileSync(path.join(legacyDir, 'settings.json'), JSON.stringify({ gatewayToken: token, gatewayPort: 4401, theme: 'dark', updateUrl: 'https://ai.haowucm.cn/pub.php?action=update', autoSyncModels: false, catalogUrl: catalog }));
  const legacy = new AuroraStore(legacyDir); let writes = 0;
  check('Sharing only requests app-suspension prevention while explicitly enabled and listening on LAN', () => {
    assert.equal(fresh.getSettings().keepAwakeWhileSharing, false);
    const starts = [], stops = [];
    const update = createGatewayPowerPolicy({
      start(type) { starts.push(type); return starts.length - 1; },
      stop(id) { stops.push(id); },
    });
    const on = { lanShare: true, keepAwakeWhileSharing: true };
    const lan = { running: true, host: '0.0.0.0' };
    update({ ...on, keepAwakeWhileSharing: false }, lan);
    update({ ...on, lanShare: false }, lan);
    update(on, { ...lan, host: '127.0.0.1' });
    update(on, { ...lan, running: false });
    assert.deepEqual(starts, []);
    update(on, lan); update(on, lan);
    update({ ...on, keepAwakeWhileSharing: false }, lan);
    update(on, { running: true, host: '::' });
    update(on); update(on);
    assert.deepEqual(starts, ['prevent-app-suspension', 'prevent-app-suspension']);
    assert.deepEqual(stops, [0, 1]);
  });
  const save = legacy.settings.write.bind(legacy.settings);
  legacy.settings.write = value => { writes++; save(value); };
  check('Legacy website update settings migrate once without changing tokens or catalog configuration', () => {
    const current = legacy.getSettings(); legacy.getSettings();
    assert.equal(current.keepAwakeWhileSharing, false);
    assert.equal(current.updateUrl, GITHUB_RELEASE_API); assert.equal(current.autoSyncModels, true); assert.equal(writes, 1);
    assert.equal(current.gatewayToken, token); assert.equal(current.gatewayPort, 4401); assert.equal(current.theme, 'dark'); assert.equal(current.catalogUrl, catalog);
    const reopened = new AuroraStore(legacyDir).getSettings(); assert.equal(reopened.updateUrl, GITHUB_RELEASE_API); assert.equal(reopened.autoSyncModels, true); assert.equal(reopened.gatewayToken, token);
  });
  check('Settings saves cannot restore a custom update source or disable the hidden automatic sync policy', () => {
    const settings = legacy.saveSettings({ updateUrl: 'invalid legacy value', autoSyncModels: false, catalogUrl: catalog + '/alternate', closeToTray: false });
    assert.equal(settings.updateUrl, GITHUB_RELEASE_API); assert.equal(settings.autoSyncModels, true); assert.equal(settings.catalogUrl, catalog + '/alternate'); assert.equal(settings.closeToTray, false);
    const disk = read(path.join(legacyDir, 'settings.json')); assert.equal(disk.updateUrl, GITHUB_RELEASE_API); assert.equal(disk.autoSyncModels, true);
  });
  check('Imported legacy backups normalize both policies and export durable normalized values', () => {
    const backup = legacy.exportAll(); backup.settings.updateUrl = 'https://third-party.invalid/update'; backup.settings.autoSyncModels = false; backup.settings.catalogUrl = catalog;
    legacy.importAll(backup);
    const exported = legacy.exportAll().settings, reopened = new AuroraStore(legacyDir).getSettings();
    assert.equal(exported.updateUrl, GITHUB_RELEASE_API); assert.equal(exported.autoSyncModels, true); assert.equal(exported.catalogUrl, catalog);
    assert.equal(reopened.updateUrl, GITHUB_RELEASE_API); assert.equal(reopened.autoSyncModels, true); assert.equal(reopened.gatewayToken, token);
  });
  check('Invalid imports still leave all existing configuration unchanged', () => {
    const original = fs.readFileSync(path.join(legacyDir, 'settings.json'), 'utf8');
    const backup = legacy.exportAll(); backup.settings.autoSyncModels = false; backup.settings.updateUrl = 'https://third-party.invalid/update'; backup.settings.gatewayPort = -1;
    assert.throws(() => legacy.importAll(backup), /网关端口/);
    assert.equal(fs.readFileSync(path.join(legacyDir, 'settings.json'), 'utf8'), original);
  });
  check('A settings object written by an older integration is normalized on the next read', () => {
    legacy.settings.write({ ...legacy.getSettings(), updateUrl: '', autoSyncModels: false });
    const current = legacy.getSettings(); assert.equal(current.updateUrl, GITHUB_RELEASE_API); assert.equal(current.autoSyncModels, true);
    assert.equal(read(path.join(legacyDir, 'settings.json')).autoSyncModels, true);
  });
  check('A 0.6.12 store can export and immediately reimport, preserving the token and migrating the new default once', () => {
    const dir = path.join(scratch, 'v0612'), file = path.join(dir, 'settings.json');
    fs.mkdirSync(dir);
    const old = { ...fresh.getSettings(), gatewayToken: token, gatewayPort: 4551, closeToTray: false };
    delete old.keepAwakeWhileSharing;
    fs.writeFileSync(file, JSON.stringify(old));
    const store = new AuroraStore(dir);
    const backup = store.exportAll();
    assert.deepEqual(read(file), { ...old, keepAwakeWhileSharing: false });
    assert.deepEqual(backup.settings, read(file));
    const bytes = fs.readFileSync(file, 'utf8');
    new AuroraStore(dir).getSettings();
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    store.importAll(backup);
    const restored = new AuroraStore(dir).getSettings();
    assert.deepEqual(restored, { ...backup.settings, connectionUpdatedAt: restored.connectionUpdatedAt, updatedAt: restored.updatedAt });
  });
  check('Reordered settings and unknown fields round-trip without rewriting the file on export', () => {
    const store = new AuroraStore(path.join(scratch, 'reordered')), file = path.join(store.dir, 'settings.json');
    const reordered = Object.fromEntries(Object.entries({ ...store.getSettings(), futureOption: { b: 2, a: 1 } }).reverse());
    fs.writeFileSync(file, JSON.stringify(reordered));
    const reopened = new AuroraStore(store.dir), backup = reopened.exportAll();
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(reordered));
    reopened.importAll(backup);
    assert.deepEqual(read(file).futureOption, reordered.futureOption);
  });
  check('A failed import into an unopened 0.6.12 store restores its original settings shape', () => {
    const dir = path.join(scratch, 'import-rollback'), file = path.join(dir, 'settings.json');
    fs.mkdirSync(dir);
    const old = { ...fresh.getSettings(), theme: 'light' };
    delete old.keepAwakeWhileSharing;
    fs.writeFileSync(file, JSON.stringify(old));
    const store = new AuroraStore(dir);
    store.plugins.write = () => { throw new Error('fixture disk full'); };
    assert.throws(() => store.importAll(fresh.exportAll()), /保存失败/);
    assert.deepEqual(read(file), old);
  });
  check('Malformed profile and client maps are rejected before writing any store file', () => {
    const store = new AuroraStore(path.join(scratch, 'import-shapes'));
    store.saveSettings({ gatewayPort: 4548 });
    store.saveAgent({ id: 'codex-cli', connected: true, model: 'existing' });
    const backup = store.exportAll();
    const files = () => fs.readdirSync(store.dir).filter(name => name.endsWith('.json'))
      .map(name => [name, fs.readFileSync(path.join(store.dir, name), 'utf8')]);
    const before = files();
    for (const patch of [
      { settings: [] }, { agents: null }, { agents: [] }, { agents: 1 },
      ...[[], { model: {} }, { modelMap: [] }, { modelMap: { alias: 3 } }, { mode: 'invalid' }, { authMode: 'invalid' }]
        .map(state => ({ agents: { 'codex-cli': state } })),
    ]) {
      assert.throws(() => store.importAll({ ...backup, ...patch }), /备份/);
      assert.deepEqual(files(), before);
    }
    const legacy = { ...backup };
    delete legacy.agents;
    store.importAll(legacy);
    assert.equal(store.getSettings().gatewayPort, 4548);
    assert.equal(store.listAgents()['codex-cli'].model, 'existing');
  });
  check('Export refreshes all cached collections and verifies edits during the snapshot', () => {
    const store = new AuroraStore(path.join(scratch, 'export-refresh'));
    store.exportAll();
    const second = new AuroraStore(store.dir);
    second.saveProvider({ name: 'External provider' });
    second.saveSettings({ gatewayPort: 4646 });
    second.saveAgent({ id: 'codex-cli', connected: false, model: 'external' });
    const current = store.exportAll();
    assert.equal(current.providers[0].name, 'External provider');
    assert.equal(current.settings.gatewayPort, 4646);
    assert.equal(current.agents['codex-cli'].model, 'external');
    const list = store.listPlugins.bind(store);
    store.listPlugins = () => { second.saveProvider({ name: 'During backup' }); return list(); };
    try { assert.throws(() => store.exportAll(), /已变化/); }
    finally { store.listPlugins = list; }
    assert.equal(store.exportAll().providers.length, 2);
    for (const malformed of ['[]', 'null', '"text"']) {
      fs.writeFileSync(path.join(store.dir, 'settings.json'), malformed);
      assert.throws(() => store.exportAll(), /JSON 对象/);
      assert.equal(fs.readFileSync(path.join(store.dir, 'settings.json'), 'utf8'), malformed);
    }
    fs.unlinkSync(path.join(store.dir, 'settings.json'));
    assert.throws(() => store.exportAll(), /已被删除/);
    assert(!fs.existsSync(path.join(store.dir, 'settings.json')));
  });
  check('An aborted first import restores missing files and retains concurrent edits', () => {
    for (const externalEdit of [false, true]) {
      const store = new AuroraStore(path.join(scratch, 'rollback-missing-' + externalEdit));
      const providerFile = path.join(store.dir, 'providers.json');
      const backup = fresh.exportAll();
      store.plugins.write = () => {
        if (externalEdit) fs.writeFileSync(providerFile, JSON.stringify([{ name: 'external' }]));
        throw Error('fixture disk full');
      };
      assert.throws(() => store.importAll(backup), externalEdit ? /部分配置无法恢复/ : /已撤回/);
      assert.equal(fs.existsSync(path.join(store.dir, 'groups.json')), false);
      assert.equal(fs.existsSync(providerFile), externalEdit);
      if (externalEdit) assert.equal(store.listProviders()[0].name, 'external');
      else assert.deepEqual(store.listProviders(), []);
    }
  });
  check('Live store files accept a UTF-8 BOM and preserve invalid UTF-8 during reads, exports and guarded writes', () => {
    const store = new AuroraStore(path.join(scratch, 'strict-utf8')), file = path.join(store.dir, 'providers.json');
    const provider = store.saveProvider({ name: '编码测试' });
    const valid = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]));
    const exported = store.exportAll();
    assert.equal(exported.providers[0].name, '编码测试');
    const bomRevision = store.providers.revision();
    fs.writeFileSync(file, valid);
    assert.notEqual(store.providers.revision(), bomRevision);
    const invalid = Buffer.from(valid);
    invalid[valid.indexOf(Buffer.from('编码测试'))] = 0xff;
    fs.writeFileSync(file, invalid);
    assert.throws(() => store.providers.revision([provider]), /UTF-8/);
    assert.throws(() => store.exportAll(), /UTF-8/);
    assert.throws(() => store.importAll(exported), /UTF-8/);
    assert.deepEqual(fs.readFileSync(file), invalid);
  });
  check('Ordinary cached saves detect another process and reread its content on retry', () => {
    const one = new AuroraStore(path.join(scratch, 'shared-providers')), two = new AuroraStore(one.dir);
    const first = one.saveProvider({ name: 'First' });
    two.listProviders();
    one.saveProvider({ name: 'Second' });
    assert.throws(() => two.saveProvider({ id: first.id, name: 'Renamed' }), /已变化/);
    assert.deepEqual(two.listProviders().map(p => p.name), ['First', 'Second']);
    two.saveProvider({ id: first.id, name: 'Renamed' });
    const file = path.join(one.dir, 'providers.json');
    const valid = fs.readFileSync(file);
    const invalid = Buffer.from(valid);
    invalid[invalid.indexOf(Buffer.from('Renamed'))] = 0xff;
    fs.writeFileSync(file, invalid);
    assert.throws(() => two.saveProvider({ id: first.id, name: 'Latest' }), /已变化/);
    assert.throws(() => two.listProviders(), /UTF-8/);
    assert.deepEqual(fs.readFileSync(file), invalid);
    fs.writeFileSync(file, valid);
    assert.equal(two.saveProvider({ id: first.id, name: 'Latest' }).name, 'Latest');
  });
  check('Cached saves distinguish external creations and deletions and allow a deliberate in-place edit', () => {
    const store = new AuroraStore(path.join(scratch, 'file-baseline')), file = path.join(store.dir, 'groups.json');
    assert.deepEqual(store.listGroups(), []);
    fs.writeFileSync(file, '[ ]');
    assert.throws(() => store.saveGroup({ name: 'New' }), /已变化/);
    assert.equal(fs.readFileSync(file, 'utf8'), '[ ]');
    const group = store.saveGroup({ name: 'New' });
    const groups = store.listGroups();
    groups[0].name = 'In-place';
    store.groups.write(groups);
    assert.equal(read(file)[0].name, 'In-place');
    fs.unlinkSync(file);
    assert.throws(() => store.saveGroup({ id: group.id, name: 'Lost' }), /已变化/);
    assert.deepEqual(store.listGroups(), []);
    assert(!fs.existsSync(file));
    store.writeExtra('fixture-extra.json', { value: 1 });
    fs.writeFileSync(path.join(store.dir, 'fixture-extra.json'), '{wrong');
    store.writeExtra('fixture-extra.json', { value: 2 });
    assert.equal(store.readExtra('fixture-extra.json', {}).value, 2);
  });
  check('Migrating a cached legacy file preserves an external edit and retries against the new settings', () => {
    const store = new AuroraStore(path.join(scratch, 'migration-conflict')), file = path.join(store.dir, 'settings.json');
    const old = { ...store.getSettings() };
    delete old.keepAwakeWhileSharing;
    store.settings.write(old);
    const external = { ...old, gatewayPort: 4552 };
    fs.writeFileSync(file, JSON.stringify(external));
    assert.throws(() => store.getSettings(), /已变化/);
    assert.deepEqual(read(file), external);
    assert.deepEqual(store.getSettings(), { ...external, keepAwakeWhileSharing: false });
    assert.deepEqual(read(file), store.getSettings());
  });
  check('Settings saves and imports detect edits made after the revision check, before publication', () => {
    for (const operation of ['save', 'import']) {
      const store = new AuroraStore(path.join(scratch, 'late-' + operation)), file = path.join(store.dir, 'settings.json');
      const backup = store.exportAll(), external = { ...backup.settings, gatewayPort: 4553 };
      const write = store.settings.write.bind(store.settings);
      store.settings.write = value => { fs.writeFileSync(file, JSON.stringify(external)); write(value); };
      assert.throws(() => operation === 'save' ? store.saveSettings({ theme: 'light' }) : store.importAll(backup), /已变化|外部配置修改/);
      assert.deepEqual(read(file), external);
      assert.deepEqual(store.getSettings(), external);
    }
  });
  check('Deleting a previously read settings file stops import before any files are written', () => {
    const store = new AuroraStore(path.join(scratch, 'deleted-settings')), file = path.join(store.dir, 'settings.json');
    const backup = store.exportAll();
    fs.unlinkSync(file);
    assert.throws(() => store.importAll(backup), /已变化/);
    assert.deepEqual(fs.readdirSync(store.dir), ['usage']);
  });
  check('An externally created file is preserved even when its contents match the cached fallback', () => {
    const store = new AuroraStore(path.join(scratch, 'created-providers')), file = path.join(store.dir, 'providers.json');
    const backup = store.exportAll();
    fs.writeFileSync(file, '[ ]');
    assert.throws(() => store.importAll(backup), /已变化/);
    assert.equal(fs.readFileSync(file, 'utf8'), '[ ]');
  });
  function withLegacyDirectory(name, run) {
    const home = path.join(scratch, name);
    const base = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : home;
    const current = path.join(base, process.platform === 'linux' ? 'yunqiao' : 'YunQiaoAI');
    const legacy = path.join(base, process.platform === 'linux' ? 'aurora' : 'Aurora');
    fs.mkdirSync(legacy, { recursive: true });
    const previousHome = os.homedir;
    const saved = Object.fromEntries(['APPDATA', 'XDG_CONFIG_HOME', 'YUNQIAO_HOME', 'AURORA_HOME'].map(key => [key, process.env[key]]));
    try {
      os.homedir = () => home;
      process.env.APPDATA = base;
      process.env.XDG_CONFIG_HOME = base;
      delete process.env.YUNQIAO_HOME;
      delete process.env.AURORA_HOME;
      run({ base, current, legacy });
    } finally {
      os.homedir = previousHome;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }
  check('An interrupted migration keeps the complete legacy store writable and retries with its latest contents', () => {
    withLegacyDirectory('directory-retry', ({ base, legacy, current }) => {
      const old = { ...fresh.getSettings(), gatewayToken: token };
      fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify(old));
      fs.mkdirSync(path.join(legacy, 'backups'));
      fs.writeFileSync(path.join(legacy, 'backups', 'client.json'), 'fixture original backup');
      const copy = fs.cpSync;
      fs.cpSync = (from, to) => {
        fs.copyFileSync(path.join(from, 'settings.json'), path.join(to, 'settings.json'));
        assert.equal(fs.existsSync(current), false);
        throw Error('fixture disk full');
      };
      try {
        const fallback = new AuroraStore();
        assert.equal(fallback.dir, legacy);
        assert.equal(fallback.getSettings().gatewayToken, token);
        assert.equal(fs.readFileSync(path.join(fallback.dir, 'backups', 'client.json'), 'utf8'), 'fixture original backup');
        fallback.saveSettings({ gatewayPort: 4564 });
      }
      finally { fs.cpSync = copy; }
      assert.deepEqual(fs.readdirSync(base), [path.basename(legacy)]);
      const migrated = new AuroraStore();
      assert.equal(migrated.dir, current);
      assert.equal(migrated.getSettings().gatewayToken, token);
      assert.equal(migrated.getSettings().gatewayPort, 4564);
      assert.deepEqual(read(path.join(legacy, 'settings.json')), migrated.getSettings());
      assert.equal(fs.readFileSync(path.join(current, 'backups', 'client.json'), 'utf8'), 'fixture original backup');
      fs.writeFileSync(path.join(legacy, 'settings.json'), '{}');
      assert.equal(new AuroraStore().getSettings().gatewayToken, token);
    });
  });
  check('Staging creation, publication and cleanup failures preserve an available data directory', () => {
    for (const method of ['mkdtempSync', 'renameSync', 'rmSync']) {
      withLegacyDirectory('directory-failure-' + method, ({ legacy, current }) => {
        fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ gatewayToken: token }));
        const original = fs[method];
        fs[method] = () => { throw Error('fixture directory locked'); };
        let selected;
        try { selected = defaultDataDir(); } finally { fs[method] = original; }
        assert.equal(selected, method === 'rmSync' ? current : legacy);
        assert.equal(read(path.join(selected, 'settings.json')).gatewayToken, token);
        assert.equal(defaultDataDir(), current);
        assert.equal(read(path.join(current, 'settings.json')).gatewayToken, token);
      });
    }
  });
  check('A concurrent first launch keeps its completed store when publishing the staged copy', () => {
    withLegacyDirectory('directory-race', ({ base, legacy, current }) => {
      fs.writeFileSync(path.join(legacy, 'settings.json'), JSON.stringify({ gatewayPort: 4321 }));
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        assert.equal(to, current);
        fs.mkdirSync(current);
        fs.writeFileSync(path.join(current, 'settings.json'), JSON.stringify({ gatewayPort: 5432 }));
        return rename(from, to);
      };
      try { assert.equal(defaultDataDir(), current); }
      finally { fs.renameSync = rename; }
      assert.equal(read(path.join(current, 'settings.json')).gatewayPort, 5432);
      assert.equal(read(path.join(legacy, 'settings.json')).gatewayPort, 4321);
      assert.deepEqual(fs.readdirSync(base).sort(), [path.basename(legacy), path.basename(current)].sort());
    });
  });
  const NativeDate = Date;
  function at(stamp, task) {
    globalThis.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [stamp])); } static now() { return NativeDate.parse(stamp); } };
    try { return task(); } finally { globalThis.Date = NativeDate; }
  }
  check('Display and logging settings preserve connection evidence; supplied timestamps cannot override the revision', () => {
    const store = at('2026-01-01T00:00:00.000Z', () => new AuroraStore(path.join(scratch, 'connection-display')));
    const before = store.getSettings().connectionUpdatedAt;
    const saved = at('2026-01-02T00:00:00.000Z', () => store.saveSettings({ theme: 'dark', accent: '#112233', logRequests: false, connectionUpdatedAt: '2099-01-01T00:00:00.000Z' }));
    assert.equal(saved.updatedAt, '2026-01-02T00:00:00.000Z'); assert.equal(saved.connectionUpdatedAt, before);
    assert.equal(new AuroraStore(store.dir).getSettings().connectionUpdatedAt, before);
  });
  check('Only actual connection field changes advance the connection revision', () => {
    const changes = { gatewayHost: '0.0.0.0', gatewayPort: 4444, gatewayToken: 'new-fixture-gateway-token', proxy: 'http://127.0.0.1:8800', lanShare: true, maskSecrets: true, autoTrimContext: false };
    for (const [key, value] of Object.entries(changes)) {
      const store = at('2026-02-01T00:00:00.000Z', () => new AuroraStore(path.join(scratch, 'connection-' + key)));
      const first = at('2026-02-02T00:00:00.000Z', () => store.saveSettings({ [key]: value, connectionUpdatedAt: '2000-01-01T00:00:00.000Z' }));
      assert.equal(first.connectionUpdatedAt, '2026-02-02T00:00:00.000Z', key);
      const second = at('2026-02-03T00:00:00.000Z', () => store.saveSettings({ [key]: value }));
      assert.equal(second.connectionUpdatedAt, first.connectionUpdatedAt, key);
    }
  });
  check('Legacy connection revisions migrate once using stored update time and survive reads and restarts', () => {
    const store = new AuroraStore(path.join(scratch, 'connection-legacy')), stamp = '2025-01-01T00:00:00.000Z';
    const initial = { ...store.getSettings(), updatedAt: stamp }; delete initial.connectionUpdatedAt;
    store.settings.write(initial); let count = 0; const persist = store.settings.write.bind(store.settings);
    store.settings.write = value => { count++; persist(value); };
    const first = at('2026-03-01T00:00:00.000Z', () => store.getSettings());
    const again = at('2026-03-02T00:00:00.000Z', () => store.getSettings());
    assert.equal(first.connectionUpdatedAt, stamp); assert.equal(again.connectionUpdatedAt, stamp); assert.equal(count, 1);
    assert.equal(at('2026-03-03T00:00:00.000Z', () => new AuroraStore(store.dir).getSettings()).connectionUpdatedAt, stamp);
  });
  check('Missing or invalid legacy timestamps get one durable baseline instead of moving on every read', () => {
    for (const invalid of [undefined, 'not-a-date']) {
      const store = new AuroraStore(path.join(scratch, 'connection-no-stamp-' + String(invalid)));
      store.settings.write({ ...store.getSettings(), connectionUpdatedAt: invalid, updatedAt: invalid });
      const first = at('2026-04-01T00:00:00.000Z', () => store.getSettings());
      assert.equal(first.connectionUpdatedAt, '2026-04-01T00:00:00.000Z'); assert.equal(first.updatedAt, first.connectionUpdatedAt);
      assert.equal(at('2026-04-02T00:00:00.000Z', () => new AuroraStore(store.dir).getSettings()).connectionUpdatedAt, first.connectionUpdatedAt);
    }
  });
  check('Import advances the connection baseline regardless of imported timestamp or unchanged endpoint', () => {
    const store = at('2026-05-01T00:00:00.000Z', () => new AuroraStore(path.join(scratch, 'connection-import')));
    const backup = store.exportAll(); backup.settings.connectionUpdatedAt = '2000-01-01T00:00:00.000Z';
    at('2026-05-02T00:00:00.000Z', () => store.importAll(backup));
    assert.equal(store.getSettings().connectionUpdatedAt, '2026-05-02T00:00:00.000Z');
    assert.equal(new AuroraStore(store.dir).getSettings().connectionUpdatedAt, store.getSettings().connectionUpdatedAt);
  });
  check('Failed connection setting writes retain the previous durable revision', () => {
    const store = new AuroraStore(path.join(scratch, 'connection-failure')), before = store.getSettings(), file = path.join(store.dir, 'settings.json'), bytes = fs.readFileSync(file, 'utf8');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (to === file) throw Error('fixture-write-failure'); return rename(from, to); };
    try { assert.throws(() => store.saveSettings({ gatewayPort: 4555 })); }
    finally { fs.renameSync = rename; }
    assert.equal(store.getSettings().connectionUpdatedAt, before.connectionUpdatedAt); assert.equal(store.getSettings().gatewayPort, before.gatewayPort); assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  });
  check('Deleting agents.json between snapshot read and validation rejects stale state and clears the cache', () => {
    const store = new AuroraStore(path.join(scratch, 'snapshot-delete'));
    store.saveAgent({ id: 'codex-cli', connected: true, providerId: 'fixture' });
    const file = path.join(store.dir, 'agents.json'), originalRead = store.agents.read.bind(store.agents);
    let removed = false;
    store.agents.read = () => { const result = originalRead(); if (!removed) { removed = true; fs.unlinkSync(file); } return result; };
    try { assert.throws(() => store.readAgentSnapshot(), /读取期间已变化/); }
    finally { store.agents.read = originalRead; }
    assert.equal(fs.existsSync(file), false); assert.deepEqual(store.listAgents(), {});
    assert.deepEqual(store.readAgentSnapshot(), { states: {}, revision: null });
  });
  check('Creating agents.json during an initially absent snapshot is detected without erasing the new client', () => {
    const store = new AuroraStore(path.join(scratch, 'snapshot-create')), file = path.join(store.dir, 'agents.json');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const originalRead = store.agents.read.bind(store.agents), external = { 'gemini-cli': { id: 'gemini-cli', connected: true } };
    store.agents.read = () => { const result = originalRead(); fs.writeFileSync(file, JSON.stringify(external)); return result; };
    try { assert.throws(() => store.readAgentSnapshot(), /配置已变化|读取期间已变化/); }
    finally { store.agents.read = originalRead; }
    assert.deepEqual(read(file), external); assert.deepEqual(store.listAgents(), external);
  });
  check('A consistently absent agent file yields an empty snapshot that can commit through CAS', () => {
    const store = new AuroraStore(path.join(scratch, 'snapshot-absent')), file = path.join(store.dir, 'agents.json');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const snapshot = store.readAgentSnapshot(); assert.deepEqual(snapshot, { states: {}, revision: null });
    store.saveAgentsIfUnchanged([{ id: 'claude-code', connected: false }], snapshot);
    assert.equal(read(file)['claude-code'].connected, false);
  });
  console.log(`\nSettings policy: ${passed} checks passed.`);
} finally {
  assert(path.basename(scratch).startsWith('aurora-settings-policy-'));
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
