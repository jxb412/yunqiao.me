/** Optional native integration. Run with node scripts/test-codex-compaction-native.mjs.
 * Only synthetic logins, isolated client homes, local providers and a deny proxy are used.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const candidates = process.env.AURORA_NATIVE_CODEX ? [process.env.AURORA_NATIVE_CODEX]
  : (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex'));
const cli = candidates.find(file => path.isAbsolute(file) && fs.existsSync(file) && fs.statSync(file).isFile());
if (!cli) {
  console.log('SKIP native Codex unavailable. Set AURORA_NATIVE_CODEX to the absolute path of a local executable.');
  process.exit(0);
}

const mainAnswer = 'SYNTHETIC_MAIN_ANSWER', summaryText = 'SYNTHETIC_HANDOFF';
const window = 272000, limit = 244800;
const model = { slug: 'gpt-fixture', display_name: 'Fixture Model', description: 'Offline test', base_instructions: 'Do not call tools.',
  default_reasoning_level: 'none', supported_reasoning_levels: [{ effort: 'none', description: 'Fixture' }],
  shell_type: 'shell_command', visibility: 'list', supported_in_api: true, priority: 1, additional_speed_tiers: [],
  service_tiers: [], availability_nux: null, upgrade: null, support_verbosity: false, default_verbosity: null,
  truncation_policy: { mode: 'tokens', limit: 10000 }, context_window: window, max_context_window: window,
  effective_context_window_percent: 95, experimental_supported_tools: [], input_modalities: ['text'], supports_search_tool: false,
  supports_parallel_tool_calls: false, supports_reasoning_summaries: false, prefer_websockets: false, available_in_plans: ['pro'] };
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const claims = { sub: 'fixture-user', email: 'fixture@example.invalid', exp: Math.floor(Date.now() / 1000) + 3600,
  'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account', chatgpt_user_id: 'fixture-user', chatgpt_plan_type: 'pro' } };
const token = encode({ typ: 'JWT', alg: 'fixture' }) + '.' + encode(claims) + '.fixture';

function sendAnswer(res, name, answer, inputTokens) {
  const response = { id: 'resp_fixture', object: 'response', created_at: Math.floor(Date.now() / 1000), model: name,
    status: 'in_progress', output: [] };
  const item = { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
    content: [{ type: 'output_text', text: answer, annotations: [] }] };
  const usage = { input_tokens: inputTokens, output_tokens: 4, total_tokens: inputTokens + 4, input_tokens_details: { cached_tokens: 0 } };
  const indexes = { item_id: item.id, output_index: 0, content_index: 0 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = value => res.write('event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n');
  event({ type: 'response.created', response });
  event({ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
  event({ type: 'response.content_part.added', ...indexes, part: { type: 'output_text', text: '', annotations: [] } });
  event({ type: 'response.output_text.delta', ...indexes, delta: answer });
  event({ type: 'response.output_text.done', ...indexes, text: answer });
  event({ type: 'response.content_part.done', ...indexes, part: item.content[0] });
  event({ type: 'response.output_item.done', output_index: 0, item });
  event({ type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage } });
  res.end();
}

function runTurn(index, work, env) {
  const output = path.join(work, 'reply-' + index);
  const args = index === 1
    ? ['exec', '--strict-config', '--ignore-rules', '--sandbox', 'read-only']
    : ['exec', 'resume', '--last'];
  args.push('--skip-git-repo-check', '--json', '--output-last-message', output, 'Return a fixture answer without using tools.');
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { cwd: work, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '', timeout = false;
    const timer = setTimeout(() => { timeout = true; child.kill(); }, 45000);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-2000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timeout || code !== 0 || !fs.existsSync(output)) return reject(new Error('Native turn failed: ' + log));
      resolve(fs.readFileSync(output, 'utf8').trim());
    });
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function verify(authMode) {
  const coexist = authMode === 'coexist';
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-native-compaction-')));
  const before = process.env.AURORA_CLIENT_HOME;
  const home = path.join(scratch, 'client'), codex = path.join(home, '.codex'), work = path.join(scratch, 'work');
  const proxy = http.createServer((req, res) => { res.writeHead(403); res.end(); });
  proxy.on('connect', (req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  const calls = [];
  const mock = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({ path: req.url, headers: req.headers, body });
      sendAnswer(res, body.model, body.model === model.slug ? mainAnswer : summaryText, calls.length === 1 ? 250000 : 10);
    } catch { res.writeHead(400); res.end(); }
  });
  let gateway;
  try {
    process.env.AURORA_CLIENT_HOME = home;
    const roaming = path.join(home, 'AppData', 'Roaming'), local = path.join(home, 'AppData', 'Local');
    for (const dir of [codex, work, roaming, local]) fs.mkdirSync(dir, { recursive: true });
    const deny = await listen(proxy), base = await listen(mock);
    const noProxy = '127.0.0.1,localhost,::1';
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())));
    Object.assign(env, { CODEX_HOME: codex, USERPROFILE: home, HOME: home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: scratch,
      TMP: scratch, TMPDIR: scratch, PATH: path.dirname(process.execPath),
      HTTP_PROXY: deny, HTTPS_PROXY: deny, ALL_PROXY: deny, NO_PROXY: noProxy,
      http_proxy: deny, https_proxy: deny, all_proxy: deny, no_proxy: noProxy });
    const version = spawnSync(cli, ['--version'], { cwd: work, env, windowsHide: true, timeout: 15000, encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr || 'Cannot start installed Codex binary');
    fs.writeFileSync(path.join(codex, 'config.toml'), 'cli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\n');
    fs.writeFileSync(path.join(codex, 'models_cache.json'), JSON.stringify({ fetched_at: new Date().toISOString(),
      client_version: version.stdout.trim().replace(/^codex-cli /, ''), models: [model] }));
    if (coexist) fs.writeFileSync(path.join(codex, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
      tokens: { id_token: token, access_token: token, account_id: 'fixture-account', refresh_token: 'fixture-invalid' },
      last_refresh: new Date().toISOString() }));

    const bundle = path.join(scratch, 'entry.cjs');
    await build({ stdin: { contents: ['agents/adapters', 'agents/modelCatalog', 'gateway/coexist', 'gateway/compactionPolicy',
      'gateway/server', 'store/index'].map(file => "export * from './src/core/" + file + ".ts';").join('\n'),
      loader: 'ts', resolveDir: path.resolve(import.meta.dirname, '..') },
      bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
    const api = createRequire(import.meta.url)(bundle);
    const store = new api.AuroraStore(path.join(scratch, 'store')), gatewayToken = 'fixture-native-gateway';
    store.saveSettings({ gatewayToken, logRequests: true, maskSecrets: false, maxRetries: 0 });
    const add = (slot, id) => store.saveProvider({ name: slot, baseUrl: base + '/' + slot + '/v1', enabled: true,
      format: 'openai-responses', models: [{ id, contextWindow: window }],
      apiKeys: [{ id: 'fixture', key: 'fixture-key-' + slot, label: 'Fixture', enabled: true, weight: 1 }] });
    const source = add('main', model.slug), target = add('summary', 'small-model');
    store.saveAgent({ id: 'codex-cli', connected: true, mode: 'gateway', authMode, providerId: source.id, model: model.slug });
    gateway = new api.GatewayServer({ store, officialTransport: () => { throw new Error('No official calls expected'); } });
    await gateway.start('127.0.0.1', 0);
    const port = gateway.getStatus().port;
    store.saveSettings({ gatewayPort: port });
    const catalogFile = path.join(store.dir, 'codex-model-catalog.json');
    const catalog = coexist ? api.getCoexistCatalog(store).nativeCatalog : api.buildGatewayModelCatalog(source, [model]);
    assert.equal(catalog?.models.find(m => m.slug === source.id + '/' + model.slug)?.auto_compact_token_limit, limit);
    fs.writeFileSync(catalogFile, JSON.stringify(catalog));
    const adapter = api.getAdapter('codex-cli');
    const context = { provider: source, model: model.slug, gatewayUrl: 'http://127.0.0.1:' + port, token: gatewayToken,
      mode: 'gateway', authMode, modelCatalogPath: catalogFile, gatewayModelCatalog: !coexist };
    const preview = adapter.preview(context);
    assert(preview.ok, preview.message);
    const applied = adapter.connect({ ...context, expectedRevision: preview.revision });
    assert(applied.ok, applied.message);
    api.saveCompactionSettings(store, { enabled: true, confirmed: true, reportedUsage: true, sourceId: source.id,
      sourceModel: model.slug, targetId: target.id, targetModel: 'small-model' });

    assert.equal(await runTurn(1, work, env), mainAnswer);
    assert.equal(await runTurn(2, work, env), mainAnswer);
    assert.deepEqual(calls.map(call => call.body.model), [model.slug, 'small-model', model.slug]);
    assert.deepEqual(store.recentRequests(5).map(r => [r.model, r.status]), [[model.slug, 200], ['small-model', 200], [model.slug, 200]]);
    assert.equal(calls[1].headers.authorization, 'Bearer fixture-key-summary');
    assert(JSON.stringify(calls[1].body).includes(mainAnswer));
    for (const secret of [token, gatewayToken, 'fixture-key-main']) assert(!JSON.stringify(calls[1]).includes(secret));
    const sessions = path.join(codex, 'sessions');
    const marker = 'yunqiao:summary:v1:';
    const v2 = fs.readdirSync(sessions, { recursive: true }).filter(file => file.endsWith('.jsonl'))
      .some(file => fs.readFileSync(path.join(sessions, file), 'utf8').includes(marker));
    api.saveCompactionSettings(store, { enabled: false, reportedUsage: false });
    assert.equal(await runTurn(3, work, env), mainAnswer);
    assert.equal(calls.length, 4);
    for (const call of calls.slice(2)) {
      assert.equal(call.body.model, model.slug);
      assert.equal(call.headers.authorization, 'Bearer fixture-key-main');
      assert(JSON.stringify(call.body).includes(summaryText));
      assert(!JSON.stringify(call.body).includes(marker));
    }
    console.log('PASS ' + version.stdout.trim() + ' ' + authMode + ' ' + (v2 ? 'V2' : 'inline')
      + ' automatic compaction and resume after disabling the rule');
  } finally {
    if (before === undefined) delete process.env.AURORA_CLIENT_HOME;
    else process.env.AURORA_CLIENT_HOME = before;
    if (gateway) await gateway.stop();
    for (const server of [mock, proxy]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
    assert(path.basename(scratch).startsWith('yunqiao-native-compaction-'));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

await verify('api');
await verify('coexist');
