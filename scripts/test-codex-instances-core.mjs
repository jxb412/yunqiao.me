import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { parse as parseToml } from 'smol-toml';

const workspace = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-codex-instances-')));
const run = promisify(execFile);
const native = process.argv.includes('--native');
const servers = [];
const read = file => fs.readFileSync(file, 'utf8');

async function listen(server) {
  servers.push(server);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function upstream(marker) {
  const requests = [];
  const baseUrl = await listen(http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/tenant/v1/responses') { res.writeHead(404).end(); return; }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ authorization: req.headers.authorization, model: body.model, path: req.url });
      const response = { id: 'resp_' + marker, object: 'response', created_at: 1, model: body.model, status: 'in_progress', output: [] };
      const item = { id: 'msg_' + marker, type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
        content: [{ type: 'output_text', text: marker, annotations: [] }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: marker },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { ...response, status: 'completed', output: [item],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    } catch { res.writeHead(400).end(); }
  }));
  return { marker, baseUrl: baseUrl + '/tenant', requests };
}

async function sendNative(prepared, cli, proxy, resumeId, model) {
  const work = path.join(scratch, 'work-' + prepared.id);
  fs.mkdirSync(work, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(name.toUpperCase())));
  Object.assign(env, prepared.env, { USERPROFILE: work, HOME: work, APPDATA: path.join(work, 'roaming'),
    LOCALAPPDATA: path.join(work, 'local'), TMP: work, TEMP: work, XDG_CONFIG_HOME: work, XDG_DATA_HOME: work,
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, all_proxy: proxy,
    NO_PROXY: '127.0.0.1,localhost,::1', no_proxy: '127.0.0.1,localhost,::1' });
  const app = spawn(cli, ['app-server'], { cwd: work, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve, reject) => { app.once('error', reject); app.once('close', resolve); });
  const timeout = setTimeout(() => app.kill(), 25000);
  app.stderr.resume();
  const send = value => app.stdin.write(JSON.stringify(value) + '\n');
  const lines = createInterface({ input: app.stdout });
  let listed;
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'yunqiao-instance-test', version: '1' } } });
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(JSON.stringify(msg.error));
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'model/list', params: { includeHidden: false } });
      }
      if (msg.id === 2) { listed = msg.result.data; break; }
    }
  } finally {
    app.stdin.end();
    await closed;
    clearTimeout(timeout);
  }
  const selected = parseToml(read(path.join(prepared.codexHome, 'config.toml'))).model;
  assert.deepEqual(listed?.map(model => model.model), [selected], 'The desktop model picker should get only the bound model');
  const out = path.join(work, 'answer.txt');
  const args = resumeId ? ['exec', 'resume'] : ['exec', '--sandbox', 'read-only', '--color', 'never'];
  const execution = run(cli, [...args, '--json', '--strict-config', '--skip-git-repo-check',
    '--output-last-message', out, ...(model ? ['-m', model] : []), ...(resumeId ? [resumeId] : []), 'Return the fixture answer without using tools.'],
  { cwd: work, env, timeout: 45000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
  execution.child.stdin.end();
  const { stdout } = await execution;
  const start = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(event => event.type === 'thread.started');
  assert.match(start.thread_id, /^[a-f0-9-]{36}$/);
  return { text: read(out).trim(), threadId: start.thread_id };
}

try {
  const bundle = path.join(scratch, 'core.cjs');
  await build({ stdin: { contents: "export * from './src/core/codexInstances.ts'; export {AuroraStore} from './src/core/store/index.ts';",
    resolveDir: workspace, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
  const { AuroraStore, saveCodexInstance: save, listCodexInstances: list, prepareCodexInstance: prepare,
    codexInstanceIdentity: identity } = createRequire(import.meta.url)(bundle);
  const store = new AuroraStore(path.join(scratch, 'store'));
  const root = path.join(store.dir, 'codex-instances');
  const normal = path.join(scratch, 'normal');
  fs.mkdirSync(normal);
  process.env.CODEX_HOME = normal;
  process.env.CODEX_SQLITE_HOME = normal;
  fs.writeFileSync(path.join(normal, 'config.toml'), '# normal session\n');
  const suppliers = await Promise.all([upstream('FIRST_OK'), upstream('SECOND_OK')]);
  const records = suppliers.map((s, i) => store.saveProvider({ name: 'Fixture ' + i, format: 'openai-responses', baseUrl: s.baseUrl,
    models: [{ id: 'listed-model', contextWindow: 128000 }], apiKeys: ['unused', 'selected', 'disabled'].map(label => ({
      id: label, label, key: `fixture-only-${label}-${i}`, enabled: label !== 'disabled', weight: 1,
    })) }));
  const drafts = records.map((provider, i) => ({ name: '工作 ' + i, providerId: provider.id, keyId: 'selected', model: 'fixture-model-' + i }));
  const settingsFile = path.join(store.dir, 'settings.json');
  const originalSettings = read(settingsFile);
  const catalog = list(store);
  assert.deepEqual(catalog.instances, []);
  assert.deepEqual(catalog.warnings, []);
  assert(!fs.existsSync(root));
  assert.deepEqual(catalog.providers[0].keys, [{ id: 'unused', label: 'unused' }, { id: 'selected', label: 'selected' }]);
  assert(!JSON.stringify(catalog).includes('fixture-only'));
  const profiles = drafts.map(draft => save(store, draft));
  const restarted = new AuroraStore(store.dir);
  assert.deepEqual(list(restarted).instances, profiles);
  assert.deepEqual(profiles.map(row => Object.keys(row).sort()), profiles.map(() => ['id', 'keyId', 'model', 'name', 'providerId']));
  const ids = profiles.map(profile => identity(store, profile.id));
  for (const entry of ids) assert(!fs.existsSync(path.dirname(entry.userDataDir)));
  const prepared = profiles.map(profile => prepare(store, profile.id));
  const configFiles = prepared.map(value => path.join(value.codexHome, 'config.toml'));
  const configs = configFiles.map(file => parseToml(read(file)));
  const managed = configs.map(config => config.model_providers[config.model_provider]);
  for (const [i, instance] of prepared.entries()) {
    assert.equal(ids[i].userDataDir, instance.userDataDir);
    assert.equal(configs[i].model, drafts[i].model);
    assert.equal(configs[i].sqlite_home, instance.sqliteHome);
    assert.equal(instance.env.CODEX_HOME, instance.codexHome);
    assert.equal(instance.env.CODEX_SQLITE_HOME, instance.sqliteHome);
    assert.equal(path.dirname(configs[i].model_catalog_json), instance.codexHome);
    const entries = JSON.parse(read(configs[i].model_catalog_json)).models;
    assert.deepEqual(entries.map(entry => entry.slug), [drafts[i].model]);
    assert.deepEqual(entries[0].input_modalities, ['text']);
    assert.deepEqual(entries[0].supported_reasoning_levels, []);
    assert.equal(entries[0].context_window, undefined);
    assert.equal(createHash('sha256').update(entries[0].base_instructions).digest('hex'),
      'ac8ae107a0d72fe3476b430afb161ea4e67da2e446d778aefc44828160559807');
    assert.equal(Object.keys(configs[i].model_providers).length, 1);
    assert.equal(managed[i].base_url, suppliers[i].baseUrl + '/v1');
    assert.equal(instance.env[managed[i].env_key], `fixture-only-selected-${i}`);
    assert(!read(configFiles[i]).includes('fixture-only'));
    assert(!read(path.join(root, instance.id + '.json')).includes('fixture-only'));
  }
  assert.equal(new Set(prepared.flatMap(v => [v.sqliteHome, v.codexHome, v.userDataDir])).size, 6);
  assert.notEqual(managed[0].env_key, managed[1].env_key);
  console.log('PASS persisted profiles, public key slots, unique state directories and credential bindings');

  const sibling = save(store, { ...drafts[0], keyId: 'unused', name: '同一供应商的第二把密钥' });
  const siblingLaunch = prepare(store, sibling.id);
  const siblingConfig = parseToml(read(path.join(siblingLaunch.codexHome, 'config.toml')));
  const siblingTransport = siblingConfig.model_providers[siblingConfig.model_provider];
  assert.equal(siblingTransport.base_url, managed[0].base_url);
  assert.notEqual(siblingTransport.env_key, managed[0].env_key);
  assert.equal(siblingLaunch.env[siblingTransport.env_key], 'fixture-only-unused-0');
  assert(!Object.hasOwn(siblingLaunch.env, managed[0].env_key));
  assert(!Object.hasOwn(prepared[0].env, siblingTransport.env_key));
  console.log('PASS two instances of the same provider select independent key slots');

  if (native) {
    const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const cli = process.env.AURORA_NATIVE_CODEX || (process.env.PATH ?? '').split(path.delimiter)
      .map(dir => path.join(dir, binary)).find(file => fs.existsSync(file));
    assert(cli, 'Set AURORA_NATIVE_CODEX to an installed Codex executable.');
    const deny = http.createServer((_req, res) => res.writeHead(403).end());
    deny.on('connect', (_req, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); });
    const proxy = await listen(deny);
    const answers = await Promise.allSettled(prepared.map(instance => sendNative(instance, cli, proxy)));
    for (const result of answers) if (result.status === 'rejected') throw result.reason;
    assert.deepEqual(answers.map(result => result.value.text), suppliers.map(s => s.marker));
    for (const [i, supplier] of suppliers.entries()) {
      assert.deepEqual(supplier.requests, [{ authorization: `Bearer fixture-only-selected-${i}`, model: drafts[i].model, path: '/tenant/v1/responses' }]);
      assert(fs.readdirSync(prepared[i].sqliteHome).some(file => file.endsWith('.sqlite')), 'Expected per-instance native SQLite state');
      assert(fs.existsSync(path.join(prepared[i].codexHome, 'sessions')), 'Expected per-instance native session history');
    }
    console.log('PASS two simultaneous native Codex clients, separate Responses endpoints, models, selected keys, history and SQLite state');
    const beforeSwitch = read(configFiles[1]);
    save(store, { ...profiles[0], keyId: 'unused', providerId: records[1].id, model: 'new-fixture-model' });
    const switched = prepare(store, profiles[0].id);
    const resumed = await sendNative(switched, cli, proxy, answers[0].value.threadId);
    assert.equal(resumed.threadId, answers[0].value.threadId);
    assert.equal(resumed.text, suppliers[1].marker);
    assert.equal(suppliers[0].requests.length, 1);
    const resumedModel = suppliers[1].requests.at(-1).model;
    assert([drafts[0].model, 'new-fixture-model'].includes(resumedModel), 'The native resume must use the thread model or the new instance model');
    assert.equal(suppliers[1].requests.at(-1).authorization, 'Bearer fixture-only-unused-1');
    for (const override of ['new-fixture-model', undefined]) {
      const next = await sendNative(switched, cli, proxy, resumed.threadId, override);
      assert.deepEqual(next, resumed);
      assert.deepEqual(suppliers[1].requests.at(-1), { authorization: 'Bearer fixture-only-unused-1', model: 'new-fixture-model', path: '/tenant/v1/responses' });
    }
    assert.equal(read(configFiles[1]), beforeSwitch);
    console.log(`PASS native thread resumes using ${resumedModel} with the new credentials and remembers an explicit model change`);
    save(store, profiles[0]);
    prepare(store, profiles[0].id);
  }

  const firstBefore = read(configFiles[0]);
  const secondBefore = read(configFiles[1]);
  const renamed = save(store, { ...profiles[0], name: '重命名', providerId: records[1].id });
  assert.equal(read(configFiles[0]), firstBefore);
  assert.deepEqual(identity(store, renamed.id), ids[0]);
  fs.appendFileSync(configFiles[0], '\n[projects.example]\ntrust_level = "trusted"\n');
  const updated = prepare(store, renamed.id);
  assert.equal(updated.codexHome, prepared[0].codexHome);
  const changed = parseToml(read(configFiles[0]));
  assert.equal(changed.projects.example.trust_level, 'trusted');
  assert.equal(changed.model_providers[changed.model_provider].base_url, managed[1].base_url);
  assert(!Object.hasOwn(updated.env, managed[0].env_key));
  assert.equal(read(configFiles[1]), secondBefore);
  const selected = records[1].apiKeys.find(key => key.id === 'selected');
  store.saveProvider({ id: records[1].id, apiKeys: records[1].apiKeys.map(key => key.id === selected.id ? { ...key, key: 'fixture-rotated' } : key) });
  assert(Object.values(prepare(store, renamed.id).env).includes('fixture-rotated'));
  store.saveProvider({ id: records[1].id, apiKeys: records[1].apiKeys.filter(key => key.id !== selected.id) });
  assert.throws(() => prepare(store, renamed.id), /密钥槽/);
  console.log('PASS pending edits leave live config intact, preserve project preferences, refresh rotated keys and refuse deleted slots');

  const contextProfile = save(store, { ...drafts[0], model: 'listed-model' });
  const contextFile = path.join(prepare(store, contextProfile.id).codexHome, 'config.toml');
  function limits() {
    const config = parseToml(read(contextFile));
    return [config.model_context_window, config.model_auto_compact_token_limit];
  }
  assert.deepEqual(limits(), [128000, 115200]);
  const nativeCache = path.join(path.dirname(contextFile), 'models_cache.json');
  fs.writeFileSync(nativeCache, JSON.stringify({ models: [{
    slug: 'listed-model', display_name: 'native', base_instructions: 'Verified native model instructions.',
    shell_type: 'shell_command', visibility: 'list', supported_in_api: true, priority: 2,
    support_verbosity: false, supported_reasoning_levels: [{ effort: 'medium', description: 'Medium' }],
    experimental_supported_tools: [], input_modalities: ['text', 'image'], truncation_policy: { mode: 'tokens', limit: 8000 },
    access_token: 'fixture-private-cache-field',
  }] }));
  prepare(store, contextProfile.id);
  const nativeCatalog = read(parseToml(read(contextFile)).model_catalog_json);
  const nativeEntries = JSON.parse(nativeCatalog).models;
  assert.equal(nativeEntries[0].base_instructions, 'Verified native model instructions.');
  assert.deepEqual(nativeEntries[0].input_modalities, ['text', 'image']);
  assert(!nativeCatalog.includes('fixture-private-cache-field'));
  fs.writeFileSync(contextFile, ('# Local preferences\nmodel_verbosity = "low"\n' + read(contextFile)).replace(/\r?\n/g, '\r\n'));
  save(store, { ...contextProfile, model: 'gpt-5.4' });
  prepare(store, contextProfile.id);
  assert.deepEqual(limits(), [272000, 244800]);
  assert(read(contextFile).includes('# Local preferences\nmodel_verbosity = "low"'));
  save(store, { ...contextProfile, model: 'unknown-context-model' });
  prepare(store, contextProfile.id);
  assert.deepEqual(limits(), [undefined, undefined]);
  save(store, contextProfile);
  prepare(store, contextProfile.id);
  const managedContext = read(contextFile);
  fs.writeFileSync(contextFile, managedContext.replace('# YunQiao managed context window = 128000',
    'model_instructions_file = """\n# YunQiao managed context window = 128000\n"""'));
  save(store, { ...contextProfile, model: 'gpt-5.4' });
  prepare(store, contextProfile.id);
  assert.deepEqual(limits(), [128000, 115200]);
  assert(parseToml(read(contextFile)).model_instructions_file.includes('# YunQiao managed context window = 128000'));
  fs.writeFileSync(contextFile, managedContext);
  save(store, contextProfile);
  prepare(store, contextProfile.id);
  fs.writeFileSync(contextFile, read(contextFile).replace('model_auto_compact_token_limit = 115200', 'model_auto_compact_token_limit = 64000'));
  save(store, { ...contextProfile, model: 'gpt-5.4' });
  prepare(store, contextProfile.id);
  assert.deepEqual(limits(), [128000, 64000]);
  const invalid = read(contextFile).replace('model_auto_compact_token_limit = 64000', 'model_auto_compact_token_limit = 640000');
  fs.writeFileSync(contextFile, invalid);
  assert.throws(() => prepare(store, contextProfile.id), /阈值/);
  assert.equal(read(contextFile), invalid);
  console.log('PASS declared and default model limits, context switches, preserved user policy and invalid limits');

  assert.throws(() => prepare(store, '../normal'), /ID 无效/);
  assert.throws(() => save(store, { ...drafts[0], id: '../normal' }), /ID 无效/);
  assert.throws(() => save(store, { ...drafts[0], keyId: 'disabled' }), /密钥槽/);
  assert.throws(() => save(store, { ...drafts[0], model: 'm\n[table]' }), /模型/);
  assert.throws(() => save(store, { ...drafts[0], id: '00000000-0000-4000-8000-000000000000' }), /刷新/);
  const bad = save(store, drafts[0]);
  const badPath = path.join(root, bad.id);
  fs.symlinkSync(normal, badPath, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepare(store, bad.id), /普通目录/);
  assert.throws(() => identity(store, bad.id), /普通目录/);
  fs.unlinkSync(badPath);
  fs.writeFileSync(path.join(root, bad.id + '.json'), '{"bad":"private-data-mark');
  const readable = list(store);
  assert(readable.instances.some(instance => instance.id === profiles[0].id));
  assert.equal(readable.warnings.length, 1);
  assert(readable.warnings[0].includes(bad.id));
  assert(!readable.warnings[0].includes('private-data-mark'));
  assert.throws(() => prepare(store, bad.id), /配置文件损坏/);
  store.saveProvider({ id: records[0].id, headers: { 'X-Test': 'fixture-private-header' } });
  assert(!list(store).providers.some(provider => provider.id === records[0].id));
  assert.throws(() => prepare(store, contextProfile.id), /自定义请求头/);
  assert.deepEqual(fs.readdirSync(normal), ['config.toml']);
  assert.equal(read(path.join(normal, 'config.toml')), '# normal session\n');
  assert.equal(read(settingsFile), originalSettings);
  console.log('PASS path traversal and directory link checks, unsupported transports and untouched default state');
} finally {
  await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}
