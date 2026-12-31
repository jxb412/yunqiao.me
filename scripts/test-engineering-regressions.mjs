/** Isolated fault, routing and storage regressions from the engineering audit. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-engineering-')));
process.env.AURORA_CLIENT_HOME = path.join(scratch, 'clients');
const bundle = path.join(scratch, 'core.cjs');
await build({ stdin: { contents: ['store/index', 'gateway/router', 'gateway/server', 'actions', 'util', 'codexInstances', 'gateway/historyRoute', 'gateway/compactionPolicy'].map(file => `export * from './src/core/${file}.ts';`).join('\n'), resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
const { AuroraStore, JsonFile, JsonLines, Router, GatewayServer, summarizeUsage, dayKey, runAction, saveCodexInstance, codexHistoryBasePath, saveCompactionSettings } = createRequire(import.meta.url)(bundle);
const backupBundle = path.join(scratch, 'desktop-backup.cjs');
await build({ entryPoints: [path.join(root, 'src/main/configBackup.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: backupBundle, logLevel: 'silent' });
const { readConfigBackup, writeConfigBackup, writeManualConfigBackup } = createRequire(import.meta.url)(backupBundle);
let count = 0, sequence = 0, gateway;
const check = async (name, fn) => { await fn(); count++; console.log('PASS', name); };
const fresh = () => new AuroraStore(path.join(scratch, `store-${++sequence}`));
const keys = n => Array.from({ length: n }, (_, i) => ({ id: `key-${i}`, key: `fixture-key-${i}`, enabled: true, label: 'Fixture', weight: 1 }));
const provider = (store, name = 'Supplier', n = 1) => store.saveProvider({ name, baseUrl: 'http://127.0.0.1:4444', models: [{ id: 'model-a' }], apiKeys: keys(n) });
const records = [];
const mock = http.createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString()); records.push({ model: body.model, key: req.headers.authorization });
  if (body.model === 'invalid-success') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('invalid fixture JSON'); return; }
  if (body.model === 'reject-first' && req.headers.authorization === 'Bearer fixture-key-0') {
    res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"fixture rejection"}}'); return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
});
try {
  await check('Round-robin chooses suppliers equally even when one supplier has three API keys', () => {
    const store = fresh(), a = provider(store, 'A', 3), b = provider(store, 'B');
    const group = store.saveGroup({ name: 'Rotate', mode: 'rotate', members: [a, b].map(p => ({ providerId: p.id, model: 'model-a', weight: 1 })) });
    const router = new Router(store), picks = Array.from({ length: 8 }, () => router.resolveModel(`group/${group.id}`).candidates[0].provider.id);
    assert.equal(picks.filter(id => id === a.id).length, 4); assert.equal(picks.filter(id => id === b.id).length, 4);
  });
  await check('Weighted routing honors member weights independently from key count and preserves failover', () => {
    const store = fresh(), a = provider(store, 'A', 3), b = provider(store, 'B');
    const group = store.saveGroup({ name: 'Weighted', mode: 'weight', members: [{ providerId: a.id, model: 'model-a', weight: 1 }, { providerId: b.id, model: 'model-a', weight: 2 }] });
    const router = new Router(store), routes = Array.from({ length: 9 }, () => router.resolveModel(`group/${group.id}`).candidates);
    assert.equal(routes.filter(items => items[0].provider.id === a.id).length, 3);
    assert(routes.every(items => items.length === 4));
  });
  await check('A failed old key cannot cool down its newly rotated replacement', () => {
    const store = fresh(), p = provider(store), router = new Router(store);
    store.saveProvider({ id: p.id, apiKeys: [{ ...p.apiKeys[0], key: 'fixture-rotated' }] });
    router.markKeyFailure(p.id, p.apiKeys[0].id, 'HTTP 401', 60000, p.apiKeys[0].key);
    assert.equal(router.resolveModel(`${p.id}/model-a`).candidates.length, 1);
    assert.equal(store.getProvider(p.id).apiKeys[0].lastError, undefined);
  });
  await check('Disk failure cannot disable in-memory key cooldowns or conceal the storage warning', () => {
    const store = fresh(), p = provider(store, 'Disk', 2), router = new Router(store);
    store.providers.write = () => { throw new Error('fixture disk full'); };
    router.markKeyFailure(p.id, p.apiKeys[0].id, 'HTTP 401');
    assert(router.persistenceWarning);
    assert.deepEqual(router.resolveModel(`${p.id}/model-a`).candidates.map(item => item.key.id), ['key-1']);
    router.markKeySuccess(p.id, 'key-1');
    assert(router.persistenceWarning);
  });
  await check('Supplier deletion protects active, imported-pending and cross-provider role bindings', () => {
    const store = fresh(), a = provider(store, 'A'), b = provider(store, 'B');
    for (const state of [
      { connected: true, providerId: a.id },
      { connected: false, pendingReapply: true, providerId: a.id },
      { connected: true, pendingReapply: false, providerId: b.id, modelMap: { opus: `${a.id}/model-a` } },
    ]) {
      store.saveAgent({ id: 'claude-code', ...state });
      assert.throws(() => store.deleteProvider(a.id), /请先更换或恢复客户端配置/); assert(store.getProvider(a.id));
    }
  });
  const codexIds = ['codex-cli', 'chatgpt-desktop', 'codex-desktop'];
  function staleCodex() {
    const store = fresh(), active = provider(store, 'Relay');
    const old = store.saveProvider({ name: 'OpenAI', presetId: 'openai', enabled: false, apiKeys: [], models: [] });
    process.env.AURORA_CLIENT_HOME = path.join(store.dir, 'isolated');
    const home = path.join(process.env.AURORA_CLIENT_HOME, '.codex'), file = path.join(home, 'config.toml');
    fs.mkdirSync(home, { recursive: true });
    const backup = path.join(home, 'previous.json'), history = path.join(home, 'history.jsonl');
    fs.writeFileSync(backup, 'original'); fs.writeFileSync(history, 'history');
    store.saveAgents(codexIds.map(id => ({ id, connected: true, providerId: old.id, mode: 'gateway', model: 'old', configPath: file, backupPath: backup })));
    return { store, active, old, file, history, backup };
  }
  await check('Deleting a retired Codex binding detaches only stale aliases, retaining files, backups, history and other routes', async () => {
    const { store, active, old, file, backup, history } = staleCodex();
    const config = `model_provider = "yunqiao"\nmodel = "${active.id}/openai/gpt"\n`;
    fs.writeFileSync(file, config);
    const kept = store.saveAgent({ id: 'claude-code', connected: true, providerId: active.id, model: 'model-a' });
    const member = { providerId: active.id, model: 'model-a', weight: 2 };
    store.saveGroup({ name: 'retained', members: [{ providerId: old.id, model: null, weight: 1 }, member] });
    const result = await runAction({ store }, 'provider.delete', { id: old.id });
    assert.equal(result.ok, true); assert.deepEqual(result.detachedAgentIds.sort(), [...codexIds].sort());
    const disk = new AuroraStore(store.dir);
    assert.equal(disk.getProvider(old.id), undefined); assert(disk.getProvider(active.id));
    assert.deepEqual(disk.listGroups()[0].members, [member]); assert.deepEqual(disk.listAgents()[kept.id], kept);
    for (const id of codexIds) {
      const state = disk.listAgents()[id];
      assert(!state.connected && !state.pendingReapply && !state.providerId && !state.model);
      assert.equal(state.backupPath, backup); assert.equal(state.configPath, file);
    }
    for (const [name, text] of [[file, config], [backup, 'original'], [history, 'history']]) assert.equal(fs.readFileSync(name, 'utf8'), text);
  });
  await check('A verified switch to a different gateway supersedes stale direct records for the disabled empty OpenAI preset', () => {
    for (const pending of [false, true]) {
      const { store, active, old, file } = staleCodex();
      const model = active.id + '/model-a';
      store.saveAgents(codexIds.map(id => ({ id, connected: !pending, pendingReapply: pending, mode: 'direct', model })));
      const transport = token => `model_provider="yunqiao"\nmodel="${model}"\n[model_providers.yunqiao]\nbase_url="http://127.0.0.1:3425/v1"\nexperimental_bearer_token="${token}"\n`;
      fs.writeFileSync(file, transport('fixture-direct'));
      assert.throws(() => store.deleteProvider(old.id), /Codex/);
      const current = transport(store.getSettings().gatewayToken);
      fs.writeFileSync(file, current);
      assert.throws(() => store.deleteProvider(active.id), /Codex/);
      assert.deepEqual(store.deleteProvider(old.id).detachedAgentIds.sort(), [...codexIds].sort());
      const disk = new AuroraStore(store.dir);
      assert(!disk.getProvider(old.id));
      assert.deepEqual(disk.getProvider(active.id), JSON.parse(JSON.stringify(active)));
      assert.equal(fs.readFileSync(file, 'utf8'), current);
      assert.throws(() => disk.deleteProvider(active.id), /Codex/);
    }
  });
  await check('Clearing stale Codex aliases cannot make the next deletion break the live relay', () => {
    const { store, active, old, file } = staleCodex();
    const routed = `model_provider="yunqiao"\nmodel="${active.id}/model-a"\n`;
    fs.writeFileSync(file, routed);
    store.deleteProvider(old.id);
    const disk = new AuroraStore(store.dir);
    assert.equal(disk.getProvider(old.id), undefined);
    assert(codexIds.every(id => !disk.listAgents()[id].connected && !disk.listAgents()[id].pendingReapply));
    assert.throws(() => disk.deleteProvider(active.id), /Codex.*仍引用/);
    assert(disk.getProvider(active.id));
    assert.equal(fs.readFileSync(file, 'utf8'), routed);
    const official = 'model_provider="openai"\nmodel="gpt-personal"\n';
    fs.writeFileSync(file, official);
    disk.deleteProvider(active.id);
    assert.equal(new AuroraStore(store.dir).getProvider(active.id), undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), official);
  });
  await check('Without active records, a live Codex profile and coexist route still count, an unrelated transport does not', () => {
    const { store, active, old, file } = staleCodex();
    store.deleteProvider(old.id);
    for (const config of [
      `model_provider="yunqiao"\nprofile="work"\n[profiles.work]\nmodel="${active.id}/model-a"\n`,
      `model_provider="openai"\nopenai_base_url="http://127.0.0.1:3425/codex-coexist/v1"\nmodel="${active.id}/model-a"\n`,
    ]) {
      fs.writeFileSync(file, config);
      assert.throws(() => store.deleteProvider(active.id), /Codex.*仍引用/);
    }
    fs.writeFileSync(file, `model_provider="other"\nmodel="${active.id}/model-a"\n`);
    store.deleteProvider(active.id);
    assert.equal(store.getProvider(active.id), undefined);
  });
  await check('Without active records, a vendor-prefixed direct model cannot bind an unrelated supplier by name', () => {
    const { store, active, old, file } = staleCodex();
    store.deleteProvider(old.id);
    const config = `model_provider="yunqiao"\nmodel="${active.name}/model-a"\n[model_providers.yunqiao]\n`;
    fs.writeFileSync(file, config + `base_url="http://127.0.0.1:3425/v1"\nexperimental_bearer_token="${store.getSettings().gatewayToken}"\n`);
    assert.throws(() => store.deleteProvider(active.id), /Codex.*仍引用/);
    fs.writeFileSync(file, config + 'base_url="https://upstream.invalid/v1"\nexperimental_bearer_token="fixture-direct"\n');
    store.deleteProvider(active.id);
    assert.equal(store.getProvider(active.id), undefined);
  });
  await check('Missing config, stale imported records and slash-containing upstream Codex models do not trap a disabled empty preset', () => {
    const { store, active, old } = staleCodex();
    const live = store.saveAgent({ id: 'chatgpt-desktop', connected: true, providerId: active.id, model: 'OpenAI/gpt' });
    store.saveAgent({ id: 'codex-desktop', connected: false, pendingReapply: true });
    store.deleteProvider(old.id); assert.deepEqual(store.listAgents()[live.id], live);
    assert(!store.listAgents()['codex-desktop'].pendingReapply);
  });
  await check('A direct or external upstream model named openai/... is not an OpenAI gateway binding', () => {
    for (const transport of ['yunqiao', 'other']) {
      const { store, active, old, file } = staleCodex();
      const config = `model_provider="${transport}"\nmodel="openai/gpt"\n`;
      fs.writeFileSync(file, config);
      const current = store.saveAgent({ id: 'chatgpt-desktop', connected: true, providerId: active.id, mode: 'direct', model: 'openai/gpt' });
      store.deleteProvider(old.id); assert.deepEqual(store.listAgents()[current.id], current);
      assert.equal(fs.readFileSync(file, 'utf8'), config);
    }
  });
  await check('Renamed upstream models and stale role mappings do not attach an empty disabled preset by name alone', () => {
    const { store, active, old, file } = staleCodex();
    const text = 'model_provider="yunqiao"\nmodel="openai/gpt"\n';
    fs.writeFileSync(file, text);
    const desktop = store.saveAgent({ id: 'chatgpt-desktop', connected: true, providerId: active.id, mode: 'direct', model: 'previous' });
    store.saveProvider({ id: active.id, models: [] });
    store.saveAgent({ id: 'claude-code', connected: true, providerId: active.id, mode: 'gateway', modelMap: { opus: old.id + '/gpt' } });
    assert.throws(() => store.deleteProvider(old.id), /Claude Code/);
    const claude = store.saveAgent({ id: 'claude-code', modelMap: { opus: 'openai/gpt' } });
    store.deleteProvider(old.id);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(store.listAgents()['chatgpt-desktop'], desktop);
    assert.deepEqual(store.listAgents()['claude-code'], claude);
  });
  await check('A bare gateway model cannot select an empty disabled supplier via stale Codex metadata', () => {
    const { store, active, old, file } = staleCodex();
    fs.writeFileSync(file, 'model_provider="yunqiao"\nmodel="model-a"\n');
    store.deleteProvider(old.id);
    assert.equal(new Router(store).resolveModel('model-a').candidates[0].provider.id, active.id);
  });
  await check('Only the verified Codex direct destination stays protected after changing a direct supplier', () => {
    const { store, active, old, file } = staleCodex();
    store.saveProvider({ id: active.id, format: 'openai-responses' });
    store.saveAgents(codexIds.map(id => ({ id, mode: 'direct', model: 'model-a' })));
    const config = 'model_provider="yunqiao"\nmodel="model-a"\n[model_providers.yunqiao]\nname="云桥 AI"\n'
      + 'base_url="http://127.0.0.1:4444/v1"\nexperimental_bearer_token="fixture-key-0"\n';
    fs.writeFileSync(file, config.replace('4444', '4445'));
    assert.throws(() => store.deleteProvider(old.id), /直连记录/);
    fs.writeFileSync(file, config);
    assert.throws(() => store.deleteProvider(active.id), /直连配置/);
    store.deleteProvider(old.id);
    const disk = new AuroraStore(store.dir);
    assert.throws(() => disk.deleteProvider(active.id), /直连配置/);
    assert.equal(fs.readFileSync(file, 'utf8'), config);
    fs.writeFileSync(file, config.replace('model_provider="yunqiao"', 'model_provider="openai"'));
    disk.deleteProvider(active.id);
  });
  await check('A different transport with its own slash-containing model does not keep a stale Codex binding', () => {
    const { store, old, file } = staleCodex();
    const config = `model_provider="custom"\nmodel="${old.id}/personal"\n[model_providers.custom]\nbase_url="https://fixture.invalid/v1"\n`;
    fs.writeFileSync(file, config);
    store.deleteProvider(old.id);
    assert.equal(fs.readFileSync(file, 'utf8'), config);
  });
  await check('Live Codex profile, current history aliases, direct bindings and invalid TOML stay protected with one shared remedy', () => {
    const { store, active, old, file } = staleCodex();
    const settings = [
      `model_provider="yunqiao"\nmodel="${old.id}/model-a"`,
      `model_provider="yunqiao"\nmodel="${active.id}/model-a"\nprofile="chosen"\n[profiles.chosen]\nmodel="${old.id}/model-a"`,
      `model_provider="yunqiao"\nmodel="${active.id}/model-a"\n[model_providers.history]\nbase_url="http://127.0.0.1:3425${codexHistoryBasePath(old.id + '/model-a')}"`,
      'model_provider="openai"\nopenai_base_url="http://127.0.0.1:3425/codex-coexist/v1"\nmodel="official/o3"',
      'model = "invalid TOML fixture-private',
      'model_provider="yunqiao"\nmodel="old"',
    ];
    for (const text of settings) {
      fs.writeFileSync(file, text);
      if (text.includes('codex-coexist')) store.saveAgents(codexIds.map(id => ({ id, connected: true, authMode: 'coexist' })));
      if (text.endsWith('"old"')) store.saveAgents(codexIds.map(id => ({ id, connected: true, mode: 'direct' })));
      assert.throws(() => store.deleteProvider(old.id), e => /Codex/.test(e.message) && /请/.test(e.message) && !/fixture-private|codex-desktop/.test(e.message));
      assert(store.getProvider(old.id)); assert(store.listAgents()['codex-cli'].connected);
      assert.equal(fs.readFileSync(file, 'utf8'), text);
    }
  });
  await check('Independent instance selections and enabled compaction rules must be changed explicitly before deletion', () => {
    const store = fresh(), first = provider(store, 'First'), second = provider(store, 'Second');
    for (const p of [first, second]) store.saveProvider({ id: p.id, format: 'openai-responses' });
    const instance = saveCodexInstance(store, { name: 'Work', providerId: first.id, keyId: first.apiKeys[0].id, model: 'model-a' });
    assert.throws(() => store.deleteProvider(first.id), /实例.*Work.*请/);
    saveCodexInstance(store, { ...instance, providerId: second.id });
    saveCompactionSettings(store, { enabled: true, confirmed: true, sourceId: second.id, sourceModel: 'model-a', targetId: first.id, targetModel: 'model-a' });
    assert.throws(() => store.deleteProvider(first.id), /压缩.*请/);
    saveCompactionSettings(store, { enabled: false });
    store.deleteProvider(first.id); assert(store.getProvider(second.id));
  });
  await check('Stale agent cleanup fails atomically if connection records change during deletion', () => {
    const { store, old } = staleCodex();
    const write = store.providers.write.bind(store.providers);
    store.providers.write = value => {
      write(value);
      if (!value.some(p => p.id === old.id)) new AuroraStore(store.dir).saveAgent({ id: 'claude-code', connected: true, providerId: old.id });
    };
    assert.throws(() => store.deleteProvider(old.id), /外部配置修改/);
    const disk = new AuroraStore(store.dir);
    assert(disk.getProvider(old.id)); assert(disk.listAgents()['codex-cli'].connected); assert(disk.listAgents()['claude-code'].connected);
  });
  await check('Deleting an unused supplier rolls back if removing its group references fails', () => {
    const store = fresh(), p = provider(store), group = store.saveGroup({ name: 'Group', members: [{ providerId: p.id, model: 'model-a', weight: 1 }] });
    store.groups.write = () => { throw new Error('fixture disk full'); };
    assert.throws(() => store.deleteProvider(p.id), /已撤回/);
    assert.equal(new AuroraStore(store.dir).getProvider(p.id).id, p.id);
    assert.equal(store.listGroups()[0].id, group.id);
    assert.equal(store.listGroups()[0].members.length, 1);
  });
  await check('Late editor saves cannot silently recreate a deleted supplier or group', () => {
    const store = fresh(), p = provider(store), group = store.saveGroup({ name: 'Empty group' });
    store.deleteProvider(p.id); store.deleteGroup(group.id);
    assert.throws(() => store.saveProvider(p), /已被删除/);
    assert.throws(() => store.saveGroup(group), /已被删除/);
    assert.equal(store.listProviders().length, 0); assert.equal(store.listGroups().length, 0);
  });
  await check('Multi-file deletion rechecks every next file and preserves intervening external changes', () => {
    const store = fresh(), p = provider(store), group = store.saveGroup({ name: 'Group', notes: 'before', members: [{ providerId: p.id, model: 'model-a', weight: 1 }] });
    const write = store.providers.write.bind(store.providers);
    store.providers.write = value => { write(value); if (!value.length) fs.writeFileSync(path.join(store.dir, 'groups.json'), JSON.stringify([{ ...group, notes: 'external change' }])); };
    assert.throws(() => store.deleteProvider(p.id), /检测到外部配置修改/);
    assert.equal(store.listGroups()[0].notes, 'external change'); assert(store.getProvider(p.id));
  });
  await check('Invalid keys, negative rates, missing group members and duplicate backup IDs are rejected before writes', () => {
    const store = fresh(), p = provider(store);
    assert.throws(() => store.saveProvider({ id: p.id, apiKeys: [p.apiKeys[0], p.apiKeys[0]] }), /密钥标识/);
    assert.throws(() => store.saveProvider({ id: p.id, rateMultiplier: -1 }), /倍率/);
    assert.throws(() => store.saveGroup({ name: 'Bad', members: [{ providerId: 'missing', model: null, weight: 1 }] }), /不存在的供应商/);
    const group = store.saveGroup({ name: 'Good' }), backup = store.exportAll(); backup.groups.push(group);
    assert.throws(() => store.importAll(backup), /分组 ID 重复/); assert.equal(store.listGroups().length, 1);
  });
  await check('Exported backups are snapshots, so editing a backup cannot mutate the live store', () => {
    const store = fresh(), p = provider(store), backup = store.exportAll();
    backup.providers[0].name = 'edited backup'; backup.providers[0].apiKeys[0].key = 'fixture-edited';
    assert.equal(store.getProvider(p.id).name, p.name); assert.equal(store.getProvider(p.id).apiKeys[0].key, 'fixture-key-0');
  });
  await check('Desktop backups round-trip past 16 MiB; accept UTF-8 BOM and reject oversize before replacing the last backup', () => {
    const file = path.join(scratch, '用户 备份.json');
    const store = fresh();
    const config = store.exportAll();
    config.plugins.push({ id: 'long-note', name: 'Example', enabled: false, code: '// ' + '备'.repeat(6 * 1024 * 1024) });
    writeConfigBackup(file, config);
    assert(fs.statSync(file).size > 16 * 1024 * 1024);
    const other = fresh();
    other.importAll(readConfigBackup(file));
    assert.equal(other.listPlugins().find(p => p.id === 'long-note').code.length, config.plugins.at(-1).code.length);
    fs.writeFileSync(file, '\uFEFF{"original": true}');
    assert.deepEqual(readConfigBackup(file), { original: true });
    assert.throws(() => writeConfigBackup(file, { note: '备'.repeat(23 * 1024 * 1024) }), /64 MiB/);
    assert.deepEqual(readConfigBackup(file), { original: true });
    fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    assert.throws(() => readConfigBackup(file), /64 MiB/);
    fs.writeFileSync(file, '{broken');
    assert.throws(() => readConfigBackup(file), /UTF-8 JSON/);
    fs.writeFileSync(file, Buffer.concat([Buffer.from('{"token":"'), Buffer.from([0xff]), Buffer.from('"}')]));
    assert.throws(() => readConfigBackup(file), /UTF-8 JSON/);
  });
  await check('Manual exports protect active configuration through aliases and allow ordinary backup filenames', () => {
    const store = fresh(), settings = path.join(store.dir, 'settings.json');
    const original = fs.readFileSync(settings);
    const alias = path.join(scratch, 'store-link');
    fs.symlinkSync(store.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const client = path.join(scratch, 'client', 'config.toml');
    fs.mkdirSync(path.dirname(client)); fs.writeFileSync(client, 'original client');
    const managed = [client];
    for (const filename of [settings, path.join(alias, 'groups.json'), path.join(alias, 'before-import-123-abc.json'),
      path.join(store.dir, 'usage', '2026-01-02.jsonl'), path.join(path.dirname(client), '.aurora-backups', 'undo.json'), client]) {
      assert.throws(() => writeManualConfigBackup(filename, store, managed), /另选备份/);
    }
    if (process.platform === 'win32') assert.throws(() => writeManualConfigBackup(path.join(alias, 'PrOVIders.JSON'), store, managed), /另选备份/);
    const foreign = path.join(scratch, 'external-prefs.json'), linked = path.join(store.dir, 'plugins.json');
    fs.writeFileSync(foreign, '[]');
    try { fs.symlinkSync(foreign, linked, 'file'); }
    catch (error) { if (process.platform !== 'win32' || error.code !== 'EPERM') throw error; }
    if (fs.existsSync(linked)) {
      assert.throws(() => writeManualConfigBackup(path.join(alias, 'plugins.json'), store, managed), /另选备份/);
      assert.throws(() => writeManualConfigBackup(foreign, store, managed), /另选备份/);
      assert(fs.lstatSync(linked).isSymbolicLink());
      assert.equal(fs.readFileSync(foreign, 'utf8'), '[]');
    }
    assert.deepEqual(fs.readFileSync(settings), original);
    assert.equal(fs.readFileSync(client, 'utf8'), 'original client');
    assert(!fs.existsSync(path.join(store.dir, 'groups.json')));
    const safe = path.join(alias, 'my-backup.json');
    writeManualConfigBackup(safe, store, managed);
    assert.equal(readConfigBackup(safe).version, 1);
    const elsewhere = path.join(scratch, 'ordinary', 'settings.json');
    writeManualConfigBackup(elsewhere, store, managed);
    assert.equal(readConfigBackup(elsewhere).version, 1);
  });
  await check('Manual exports keep client switch journals, locks and native history backups recoverable', () => {
    const store = fresh();
    const clientHome = path.join(process.env.AURORA_CLIENT_HOME, '.codex');
    const historyRoot = path.join(clientHome, '.aurora-history-repair');
    fs.mkdirSync(historyRoot, { recursive: true });
    const alias = path.join(scratch, 'history-link');
    fs.symlinkSync(historyRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const journal = 'switch-1733123456789-aabbccddeeff.json';
    for (const file of [
      path.join(store.dir, 'client-configuration-switches', 'client', journal),
      path.join(store.dir, 'client-history-switches', 'client', journal),
      path.join(store.dir, 'client-configuration-locks', '.aurora-history-repair', 'repair.lock'),
      path.join(alias, 'provider-backups', 'provider-123-aabbccddeeff', 'manifest.json'),
      path.join(historyRoot, 'index-backups', 'index-123-aabbccddeeff', 'journal.json'),
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const original = Buffer.from('{"status":"prepared"}\n');
      fs.writeFileSync(file, original);
      assert.throws(() => writeManualConfigBackup(file, store, []), /另选备份/);
      assert.deepEqual(fs.readFileSync(file), original);
    }
    const ordinary = path.join(store.dir, 'client-history-switches-archive', 'personal.json');
    writeManualConfigBackup(ordinary, store, []);
    assert.equal(readConfigBackup(ordinary).version, 1);
  });
  await check('Import rollback continues to restore other files when one rollback write also fails', () => {
    const store = fresh(), p = provider(store), originalSettings = store.getSettings();
    store.saveGroup({ name: 'Existing group' });
    const backup = store.exportAll();
    backup.providers[0].name = 'changed'; backup.settings.theme = 'dark';
    let rollingBack = false;
    const originalGroupWrite = store.groups.write.bind(store.groups);
    store.groups.write = value => { if (rollingBack) throw Error('fixture-private-error'); originalGroupWrite(value); };
    store.plugins.write = () => { rollingBack = true; throw Error('fixture-private-error'); };
    assert.throws(() => store.importAll(backup), error => error.message.includes('部分配置无法恢复') && !error.message.includes('fixture-private-error'));
    assert.equal(store.getProvider(p.id).name, 'Supplier'); assert.equal(store.getSettings().theme, originalSettings.theme);
  });
  await check('A concurrent external configuration edit survives an import rollback conflict', () => {
    const store = fresh(), p = provider(store), backup = store.exportAll(); backup.providers[0].name = 'imported';
    const external = { ...p, name: 'external change' };
    store.plugins.write = () => { fs.writeFileSync(path.join(store.dir, 'providers.json'), JSON.stringify([external])); throw Error('fixture disk full'); };
    assert.throws(() => store.importAll(backup), /配置已变化/);
    assert.equal(store.getProvider(p.id).name, external.name);
  });
  await check('Invalid JSON errors do not echo configuration credentials', () => {
    const file = path.join(scratch, 'invalid.json'); fs.writeFileSync(file, 'fixture-private-secret-not-json');
    assert.throws(() => new JsonFile(file, () => ({})).read(), error => error.message.includes('JSON 格式无效') && !error.message.includes('fixture-private-secret'));
  });
  await check('Failed gateway restart preserves settings changed by another action while it awaited I/O', async () => {
    const store = fresh(); let restarts = 0;
    const deps = { store, dataDir: store.dir, gatewayStatus: () => ({ running: true }), gatewayUrl: () => 'http://127.0.0.1:3425',
      restartGateway: async () => { if (++restarts === 1) { store.saveSettings({ theme: 'dark', gatewayToken: 'fixture-rotated-gateway-token' }); throw Error('fixture restart failure'); } } };
    await assert.rejects(runAction(deps, 'settings.save', { gatewayPort: 43215 }), /已保留当前文件/);
    assert.equal(store.getSettings().theme, 'dark'); assert.equal(store.getSettings().gatewayToken, 'fixture-rotated-gateway-token'); assert.equal(restarts, 2);
  });
  await check('Tail reads preserve split UTF-8, ignore malformed trailing rows and avoid loading the whole file', () => {
    const file = path.join(scratch, 'large.jsonl');
    const data = Array.from({ length: 20000 }, (_, id) => ({ id, text: '中文🌏'.repeat(8) }));
    fs.writeFileSync(file, data.map(item => JSON.stringify(item)).join('\n') + '\n{invalid\n');
    const originalRead = fs.readSync; let readBytes = 0;
    fs.readSync = (...args) => { const n = originalRead(...args); readBytes += n; return n; };
    try { assert.deepEqual(new JsonLines(file).read(7), data.slice(-7)); }
    finally { fs.readSync = originalRead; }
    assert(readBytes <= 65536, `Tail read loaded ${readBytes} bytes`);
    fs.writeFileSync(file, data.slice(0, 3).map(item => JSON.stringify(item)).join('\r\n'));
    assert.deepEqual(new JsonLines(file).read(50), data.slice(0, 3));
  });
  await check('Recent usage reads only enough newest daily logs and tolerates corrupt record shapes', () => {
    const store = fresh(), record = { ts: new Date().toISOString(), agent: 'fixture', providerId: 'p', providerName: 'p', model: 'm', requestId: 'r', status: 200, inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cost: 0, latencyMs: 1, attempts: 1 };
    const today = path.join(store.usageDirPath(), dayKey() + '.jsonl');
    fs.writeFileSync(today, Array.from({ length: 5 }, (_, i) => JSON.stringify({ ...record, requestId: String(i) })).join('\n') + '\n{}\n');
    const priorDay = new Date(); priorDay.setDate(priorDay.getDate() - 1);
    const yesterday = path.join(store.usageDirPath(), dayKey(priorDay) + '.jsonl');
    fs.writeFileSync(yesterday, JSON.stringify({ ...record, requestId: 'yesterday' }) + '\n');
    assert.deepEqual(store.recentRequests(3).map(item => item.requestId), ['4', '3', '2']);
    assert.equal(store.readUsage(2).length, 6);
  });
  await check('Unreadable usage files are distinct from missing daily files and never become zero totals', async () => {
    const store = fresh(), date = dayKey(), file = path.join(store.usageDirPath(), `${date}.jsonl`);
    fs.writeFileSync(file, '{"fixture":"readable before fault"}\n');
    const originalReadFile = fs.readFileSync;
    const originalOpen = fs.openSync;
    fs.readFileSync = function (target, ...args) {
      if (path.resolve(String(target)) === path.resolve(file)) {
        const error = new Error('fixture permission denied'); error.code = 'EACCES'; throw error;
      }
      return originalReadFile.call(this, target, ...args);
    };
    fs.openSync = function (target, ...args) {
      if (path.resolve(String(target)) === path.resolve(file)) {
        const error = new Error('fixture permission denied'); error.code = 'EACCES'; throw error;
      }
      return originalOpen.call(this, target, ...args);
    };
    try {
      const missing = new JsonLines(path.join(store.usageDirPath(), '1900-01-01.jsonl')).readWithStatus(0);
      assert.equal(missing.error, undefined);
      const result = store.readUsageWithStatus(1);
      assert.equal(result.unreadableFiles, 1);
      assert.deepEqual(result.records, []);
      const recent = store.recentRequestsWithStatus(10);
      assert.equal(recent.unreadableFiles, 1);
      assert.deepEqual(recent.records, []);
      const response = await runAction({ store, dataDir: store.dir }, 'usage.summary', { days: 1 });
      assert.equal(response.readIncomplete, true);
      assert.equal(response.totals.calls, 0);
      assert.equal(typeof response.readWarning, 'string');
      await assert.rejects(runAction({ store, dataDir: store.dir }, 'usage.recent'), /请求日志无法完整读取/);
      const current = new Date(), tomorrow = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
      const yesterday = store.readYesterdayUsage(tomorrow);
      assert(yesterday.unreadableFiles >= 1);
      store.readYesterdayUsage = () => yesterday;
      const yesterdayResponse = await runAction({ store, dataDir: store.dir }, 'usage.yesterday');
      assert.equal(yesterdayResponse.summary.readIncomplete, true);
      const todayResponse = await runAction({ store, dataDir: store.dir }, 'usage.today');
      assert.equal(todayResponse.summary.readIncomplete, true);
      assert.equal(typeof todayResponse.summary.readWarning, 'string');
    } finally { fs.readFileSync = originalReadFile; fs.openSync = originalOpen; }
  });
  await check('A damaged multi-megabyte log line is skipped without hiding valid earlier requests', () => {
    const file = path.join(scratch, 'damaged-tail.jsonl');
    fs.writeFileSync(file, '{"id":1}\n' + 'x'.repeat(3 * 1024 * 1024) + '\n{"id":2}\n');
    assert.deepEqual(new JsonLines(file).read(10), [{ id: 1 }, { id: 2 }]);
  });
  await check('Usage totals and recent requests enumerate each local calendar day once across both DST changes', () => {
    const originalZone = process.env.TZ, originalNow = Date.now;
    try {
      process.env.TZ = 'America/New_York';
      for (const [instant, previous, current] of [
        ['2025-03-10T00:30:00-04:00', '2025-03-09', '2025-03-10'],
        ['2025-11-02T23:30:00-05:00', '2025-11-01', '2025-11-02'],
      ]) {
        const store = fresh(), oldLog = path.join(store.usageDirPath(), '2020-01-01.jsonl');
        fs.writeFileSync(oldLog, 'retained historical file\n');
        for (const date of [previous, current]) {
          const record = { ts: date + 'T12:00:00Z', agent: 'fixture', providerId: 'p', providerName: 'p', model: 'm', requestId: date,
            status: 200, inputTokens: 15, outputTokens: 2, cacheRead: 0, cacheWrite: 0, cost: 1, latencyMs: 1, attempts: 1 };
          fs.writeFileSync(path.join(store.usageDirPath(), date + '.jsonl'), JSON.stringify(record) + '\n');
        }
        Date.now = () => Date.parse(instant);
        assert.deepEqual(store.readUsage(2).map(r => r.requestId), [previous, current]);
        assert.deepEqual(store.recentRequests().map(r => r.requestId), [current, previous]);
        assert.equal(fs.readFileSync(oldLog, 'utf8'), 'retained historical file\n');
      }
    } finally {
      Date.now = originalNow;
      if (originalZone === undefined) delete process.env.TZ; else process.env.TZ = originalZone;
    }
  });
  await check('Local dates and 7/14/30-day filters agree between usage charts and request logs', async () => {
    const originalZone = process.env.TZ, originalNow = Date.now;
    try {
      process.env.TZ = 'Asia/Shanghai';
      const today = new Date(2026, 11, 31, 12);
      Date.now = () => today.getTime();
      const store = fresh(), deps = { store, dataDir: store.dir };
      store.readYesterdayUsage = store.readYesterdayUsage.bind(store, today);
      for (const offset of [1, 10, 20, 30]) {
        const at = new Date(2026, 11, 31 - offset, 0, 15);
        const file = new JsonLines(path.join(store.usageDirPath(), dayKey(at) + '.jsonl'));
        const record = { ts: at.toISOString(), agent: 'fixture', providerId: 'p', providerName: 'P', model: 'm', requestId: dayKey(at),
          status: 200, inputTokens: 10, outputTokens: 2, cacheRead: 0, cacheWrite: 0, cost: 1, latencyMs: 0, attempts: 1 };
        file.append(record);
        file.append({ ...record, ts: '2026-12-30Tinvalid' });
      }
      const yesterday = await runAction(deps, 'usage.yesterday');
      assert.equal(yesterday.summary.byDay[0].day, '2026-12-30');
      assert.deepEqual(await runAction(deps, 'usage.recent'), yesterday.recent);
      for (const [days, count] of [[7, 1], [14, 2], [30, 3]]) {
        const summary = await runAction(deps, 'usage.summary', { days });
        const recent = await runAction(deps, 'usage.recent', { days });
        assert.equal(summary.totals.calls, count);
        assert.deepEqual(summary.byDay.at(-1), yesterday.summary.byDay[0]);
        const expected = ['2026-12-30', '2026-12-21', '2026-12-11'].slice(0, count);
        assert.deepEqual(recent.map(row => row.requestId), expected);
        assert.deepEqual(summary.byDay.map(row => row.day), expected.reverse());
      }
    } finally {
      Date.now = originalNow;
      if (originalZone === undefined) delete process.env.TZ; else process.env.TZ = originalZone;
    }
  });
  await check('Today and yesterday use local calendar boundaries and one snapshot for totals, charts and recent requests', async () => {
    const originalZone = process.env.TZ;
    try {
      for (const [zone, year, month, date, expectedHours] of [
        ['America/New_York', 2026, 2, 8, 23],
        ['America/New_York', 2026, 10, 1, 25],
        ['Asia/Shanghai', 2026, 11, 16, 24],
      ]) {
        process.env.TZ = zone;
        const start = new Date(year, month, date), end = new Date(year, month, date + 1);
        assert.equal((end - start) / 3600000, expectedHours);
        const store = fresh(), read = store.readYesterdayUsage.bind(store);
        store.readYesterdayUsage = () => read(end);
        store.readTodayUsage = store.readTodayUsage.bind(store, start);
        const deps = { store, dataDir: store.dir };
        const noUsage = await runAction(deps, 'usage.yesterday');
        assert.deepEqual(await runAction(deps, 'usage.today'), noUsage);
        assert.deepEqual(noUsage.summary.byDay, []);
        assert.deepEqual(noUsage.recent, []);
        const event = { agent: 'fixture', providerId: 'p', providerName: 'P', model: 'm',
          status: 200, inputTokens: 10, outputTokens: 2, cacheRead: 0, cacheWrite: 0, cost: 1, latencyMs: 0, attempts: 1 };
        function append(time, id, storageDate) {
          const file = path.join(store.usageDirPath(), storageDate + '.jsonl');
          new JsonLines(file).append({ ...event, requestId: id, ts: new Date(time).toISOString() });
        }
        append(start.getTime() - 1, 'before', dayKey(start));
        for (let i = 0; i < 200; i++) append(start.getTime() + i, String(i), dayKey(start));
        // The record can land in a different daily file if the machine changed zones.
        append(end.getTime() - 1, 'last', dayKey(end));
        append(end.getTime(), 'today', dayKey(end));
        const { summary, recent } = await runAction(deps, 'usage.yesterday');
        assert.deepEqual(await runAction(deps, 'usage.today', { days: 30, now: end.getTime() }), { summary, recent });
        assert.equal(summary.totals.calls, 201);
        assert.equal(summary.totals.cost, 201);
        assert.deepEqual(summary.byDay.map(row => [row.day, row.calls]), [[dayKey(start), 201]]);
        assert.equal(summary.byProvider[0].calls, 201);
        assert.equal(summary.byModel[0].calls, 201);
        assert.equal(summary.byAgent[0].calls, 201);
        assert.deepEqual(recent.map(row => row.requestId), ['last', ...Array.from({ length: 199 }, (_, i) => String(199 - i))]);
      }
    } finally {
      if (originalZone === undefined) delete process.env.TZ;
      else process.env.TZ = originalZone;
    }
  });
  await check('Unknown prices are distinguished from explicitly free models and excluded from known-price totals', () => {
    const store = fresh(), p = provider(store), router = new Router(store);
    assert.equal(router.costKnown(p, p.models[0]), false);
    assert.equal(router.costKnown(p, { id: 'free', inputPrice: 0, outputPrice: 0 }), true);
    assert.equal(router.costKnown(p, { id: 'cache-unknown', inputPrice: 1, outputPrice: 2 }, { cacheRead: 100 }), false);
    const base = { ts: '2026-11-15T00:00:00Z', providerId: p.id, providerName: p.name, model: 'm', agent: 'a', inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, status: 200 };
    const summary = summarizeUsage([{ ...base, cost: 12, costKnown: false }, { ...base, cost: 2, costKnown: true }, { ...base, cost: 0, status: 0, error: 'connection refused' }]);
    assert.equal(summary.totals.cost, 2); assert.equal(summary.totals.unpricedCalls, 1); assert.equal(summary.totals.errors, 1);
    assert.equal(summary.byProvider[0].unpricedCalls, 1); assert.equal(summary.byDay[0].unpricedCalls, 1);
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  await check('An occupied gateway port reports a public remedy and a successful retry clears it', async () => {
    const candidate = new GatewayServer({ store: fresh() }), occupied = mock.address().port;
    try {
      await assert.rejects(() => candidate.start('127.0.0.1', occupied), { code: 'EADDRINUSE' });
      assert.equal(candidate.getStatus().startupError, `端口 ${occupied} 已被占用，请在系统设置中更换端口。`);
      assert.equal(candidate.getStatus().running, false);
      await candidate.start('127.0.0.1', 0);
      assert.equal(candidate.getStatus().startupError, undefined); assert.equal(candidate.getStatus().running, true);
    } finally { await candidate.stop(); }
  });
  const liveStore = fresh(), p = provider(liveStore, 'Live', 2);
  liveStore.saveProvider({ id: p.id, name: 'Fixture\ud800Name', baseUrl: `http://127.0.0.1:${mock.address().port}`, models: [{ id: 'model-a' }, { id: 'reject-first' }, { id: 'invalid-success' }] });
  gateway = new GatewayServer({ store: liveStore, onRequest: () => { throw Error('fixture observer failure'); } });
  await gateway.start('127.0.0.1', 0);
  const post = model => fetch(`http://127.0.0.1:${gateway.getStatus().port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${liveStore.getSettings().gatewayToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: `${p.id}/${model}`, messages: [{ role: 'user', content: 'Fixture' }] }) });
  await check('Successful upstream responses are delivered exactly once despite metadata and observer write failures', async () => {
    liveStore.providers.write = () => { throw Error('fixture disk full'); };
    const before = records.length, response = await post('model-a');
    assert.equal(response.status, 200); assert.equal((await response.json()).choices[0].message.content, 'ok');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(records.length - before, 1); assert(gateway.getStatus().lastError);
    assert.equal(liveStore.recentRequests(1)[0].costKnown, false);
  });
  await check('A malformed successful response never triggers a second billed upstream request', async () => {
    const before = records.length, response = await post('invalid-success');
    assert.equal(response.status, 502); assert((await response.json()).error.message.includes('未自动重试'));
    await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(records.length - before, 1);
  });
  console.log(`\nEngineering regressions: ${count} checks passed.`);
} finally {
  if (gateway) await gateway.stop();
  mock.closeAllConnections(); if (mock.listening) await new Promise(resolve => mock.close(resolve));
  assert(path.basename(scratch).startsWith('yunqiao-engineering-'));
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
