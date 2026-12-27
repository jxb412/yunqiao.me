/** Offline end-to-end checks with synthetic Codex turns and loopback providers only. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-compaction-')));
const originalHome = process.env.AURORA_CLIENT_HOME;
process.env.AURORA_CLIENT_HOME = path.join(root, 'clients');
const gatewayToken = 'fixture-compact-gateway', summary = '压缩摘要：保留进度。\nReview "next" step.';
const usage = { prompt_tokens: 37, completion_tokens: 9, total_tokens: 46 };
const records = [];
let targetMode, mainMarker, mainFailure, passed = 0;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const slot = req.url.split('/')[1];
  records.push({ slot, body, headers: req.headers, path: req.url });
  const json = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const sse = (events, done = true) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of events) res.write('data: ' + JSON.stringify(event) + '\n\n');
    res.end(done ? 'data: [DONE]\n\n' : '');
  };
  if (slot === 'target') {
    if (typeof targetMode === 'function') await targetMode();
    if (req.url.endsWith('/responses')) return json({
      id: 'resp_summary', model: body.model, status: 'completed',
      output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'fixture-private-thought' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: summary }] }],
      usage: { input_tokens: 37, output_tokens: 9, total_tokens: 46 },
    });
    if (req.url.endsWith('/messages')) return json({
      id: 'msg_summary', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'fixture-private-thought' }, { type: 'text', text: summary }],
      usage: { input_tokens: 27, cache_read_input_tokens: 6, cache_creation_input_tokens: 4, output_tokens: 9 },
    });
    if (req.url.endsWith(':generateContent')) return json({
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: summary }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 37, candidatesTokenCount: 9, totalTokenCount: 46 },
    });
    if (targetMode === 'tool') return json({ choices: [{ index: 0, finish_reason: 'tool_calls',
      message: { role: 'assistant', content: 'fragment-only', tool_calls: [{ id: 'x', type: 'function', function: { name: 'read', arguments: '{}' } }] } }] });
    if (targetMode === 'failure') return json({ error: { message: 'fixture-raw-error-private' } }, 503);
    if (targetMode === 'broken-json') return res.end('{');
    if (targetMode === 'broken-stream') return sse([{ choices: [{ delta: { content: 'fragment-only' } }] }], false);
    if (targetMode === 'stream') return sse([
      { choices: [{ index: 0, delta: { content: summary.slice(0, 3) } }] },
      { choices: [{ index: 0, delta: { content: summary.slice(3) }, finish_reason: 'stop' }], usage },
    ]);
    const thinking = '<think>fixture-private-thought\nnot a summary';
    const content = targetMode === 'empty' ? '   ' : targetMode === 'open-think' ? thinking
      : targetMode === 'only-think' ? thinking + '</think>'
      : targetMode === 'think' ? thinking + '</think>\n' + summary : summary;
    const message = { role: 'assistant', content };
    const finish_reason = targetMode === 'cut' ? 'length' : 'stop';
    return json({ model: body.model, choices: [{ index: 0, message, finish_reason }], usage });
  }
  if (mainFailure) return json({ error: { message: 'fixture unavailable' } }, 503);
  if (mainMarker) res.setHeader('X-Reasoning-Included', 'true');
  const item = body.input?.at(-1)?.type === 'compaction_trigger'
    ? { id: 'cmp_main', type: 'compaction', encrypted_content: 'native-main-only' }
    : { id: 'msg_main', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'main reply' }] };
  const response = { id: 'resp_main', model: body.model, status: 'completed', object: 'response', output: [item],
    usage: { input_tokens: 83, output_tokens: 11, total_tokens: 94, output_tokens_details: { reasoning_tokens: 3 } } };
  if (!body.stream) return json(response);
  return sse([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]);
});

const user = text => ({ role: 'user', type: 'message', content: [{ type: 'input_text', text }] });
const trigger = { type: 'compaction_trigger' };
const history = [user('fixture-visible-request'), { type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text: 'fixture-visible-answer' }] }];
const v2 = [...history, trigger];
const inline = { input: [...history, user('Draft the handoff.')], client_metadata: {
  'x-codex-turn-metadata': JSON.stringify({ request_kind: 'compaction', compaction: { implementation: 'responses' } }),
} };
const slots = () => records.map(r => r.slot);
const last = () => records.at(-1);
const frames = result => result.text.split(/\r?\n/).filter(line => line.startsWith('data:'))
  .map(line => line.slice(5).trim()).filter(data => data !== '[DONE]').map(data => JSON.parse(data));
const prefix = 'yunqiao:summary:v1:';
const assertCheckpoint = item => {
  assert.equal(item.type, 'compaction');
  assert(item.encrypted_content.startsWith(prefix));
  assert.equal(JSON.parse(item.encrypted_content.slice(prefix.length)), summary);
};

try {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + upstream.address().port;
  const bundle = path.join(root, 'entry.cjs');
  await build({ stdin: { contents: [
    'actions', 'store/index', 'gateway/server', 'gateway/historyRoute', 'gateway/security', 'gateway/compactionPolicy',
    'gateway/upstream', 'gateway/coexist',
  ].map(name => "export * from './src/core/" + name + ".ts';").join('\n'),
  loader: 'ts', resolveDir: path.resolve(import.meta.dirname, '..') }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
  const api = createRequire(import.meta.url)(bundle);

  async function check(name, test) {
    records.length = 0;
    targetMode = 'ok';
    mainMarker = false;
    mainFailure = false;
    const store = new api.AuroraStore(path.join(root, 'test-' + passed));
    store.saveSettings({ gatewayToken, logRequests: true, maskSecrets: false, maxRetries: 0, requestTimeoutMs: 5000, firstByteTimeoutMs: 2000 });
    const gateway = new api.GatewayServer({ store, officialTransport: (url, options) => {
      assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
      return api.openUpstream(base + '/official/responses', options);
    } });
    await gateway.start('127.0.0.1', 0);
    try {
      const port = gateway.getStatus().port;
      const deps = { store, dataDir: store.dir, platform: process.platform, gatewayStatus: () => gateway.getStatus(),
        gatewayUrl: () => 'http://127.0.0.1:' + port };
      const add = (slot, models, format) => store.saveProvider({
        name: slot, baseUrl: base + '/' + slot + '/v1', format, enabled: true,
        apiKeys: [{ id: 'fixture-id', key: 'fixture-key-' + slot, label: 'Test', enabled: true, weight: 1 }],
        models: models.map(id => ({ id, contextWindow: 65536, inputPrice: 1, outputPrice: 2 })),
      });
      const source = add('main', ['main-model', 'unrelated-model'], 'openai-responses');
      const target = add('target', ['small-model', 'main-model'], 'openai-chat');
      const model = source.id + '/main-model';
      const config = { enabled: true, confirmed: true, reportedUsage: true, sourceId: source.id,
        sourceModel: 'main-model', targetId: target.id, targetModel: 'small-model' };
      const save = (patch = {}) => api.runAction(deps, 'codex.compaction.save', { ...config, ...patch });
      const get = () => api.runAction(deps, 'codex.compaction.get', {});
      const disable = (reportedUsage = false) => api.runAction(deps, 'codex.compaction.save', { enabled: false, reportedUsage });
      const post = (patch = {}, headers = {}, endpoint = '/v1/responses', override) => new Promise((resolve, reject) => {
        const req = http.request({ method: 'POST', host: '127.0.0.1', port, path: endpoint,
          headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json',
            originator: 'codex_cli_rs', 'thread-id': 'fixture-codex-thread', ...headers } }, res => {
          const chunks = [];
          res.on('error', reject);
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try {
              const body = res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : null;
              resolve({ status: res.statusCode, headers: res.headers, text, body });
            } catch (error) { reject(error); }
          });
        });
        req.setTimeout(10000, () => req.destroy(new Error('Gateway timed out')));
        req.on('error', reject);
        const raw = JSON.stringify({ model, stream: false, input: v2, ...patch });
        req.end(override ?? (headers['content-encoding'] === 'zstd' ? zlib.zstdCompressSync(raw) : raw));
      });
      await test({ store, source, target, model, save, get, disable, post, config, deps, port });
      passed++;
      console.log('PASS ' + name);
    } finally { await gateway.stop(); }
  }
  await check('The feature is opt-in, desktop-only and validates both selections and consent', async f => {
    assert(!api.REMOTE_ACTIONS.has('codex.compaction.save'));
    assert(!api.REMOTE_ACTIONS.has('codex.compaction.get'));
    for (const action of ['codex.compaction.get', 'codex.compaction.save'])
      await assert.rejects(api.runAction({ ...f.deps, platform: 'web' }, action, f.config));
    const defaults = await f.get();
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.reportedUsage, false);
    const capacity = { models: [{ id: 'standard', contextWindow: 272000 }, { id: 'custom', contextWindow: 130003 }] };
    assert.equal(api.compactionWindow(capacity, 'standard'), 272000);
    assert.equal(api.compactionWindow(capacity, 'custom'), 130003);
    assert.equal(api.compactionWindow(capacity, 'missing'), undefined);
    for (const patch of [
      { confirmed: false }, { confirmed: 'true' }, { sourceId: 'absent' }, { targetId: 'absent' },
      { sourceModel: 'missing' }, { targetModel: 'missing' }, { targetId: f.source.id, targetModel: 'main-model' },
      { enabled: 1 }, { reportedUsage: 'false' }, { sourceUrl: base + '/stale' }, { targetUrl: base + '/stale' },
    ]) {
      await assert.rejects(f.save(patch));
      assert.equal((await f.get()).enabled, false);
    }
    await f.save();
    const policy = await f.get();
    for (const key of ['enabled', 'reportedUsage', 'sourceId', 'targetId', 'sourceModel', 'targetModel'])
      assert.equal(policy[key], f.config[key]);
    assert.doesNotMatch(JSON.stringify(policy), /fixture-key|fixture-compact-gateway/);
    assert.doesNotMatch(JSON.stringify(f.store.exportAll()), /"targetModel"|"reportedUsage"/);
    await assert.rejects(f.save({ confirmed: false }));
    assert.deepEqual(await f.get(), policy);
    assert.deepEqual(records, []);
  });

  await check('Consent binds to both supplier IDs even when their model names are identical', async f => {
    await f.save({ targetModel: 'main-model' });
    const result = await f.post();
    assert.equal(result.status, 200);
    assert.deepEqual(slots(), ['target']);
    assert.equal(last().body.model, 'main-model');
    assertCheckpoint(result.body.output[0]);
    await f.post({ input: history });
    assert.deepEqual(slots(), ['target', 'main']);
    assert.equal(last().headers.authorization, 'Bearer fixture-key-main');
    assert.equal(last().body.model, 'main-model');
  });

  await check('Inline failure with retries never sends the original turn to a second provider of the same model', async f => {
    f.store.saveProvider({ id: f.source.id, priority: 100 });
    f.store.saveProvider({ id: f.target.id, priority: 1 });
    f.store.saveSettings({ maxRetries: 2 });
    await f.save();
    mainFailure = true;
    targetMode = 'failure';
    const request = { model: f.config.sourceModel };
    assert.equal((await f.post({ ...inline, ...request, instructions: 'fixture-private-instructions' })).status, 503);
    assert.deepEqual(slots(), ['target', 'main']);
    assert.doesNotMatch(JSON.stringify(records[0].body), /fixture-private-instructions/);
    targetMode = 'ok';
    assert.equal((await f.post({ ...request, input: history })).status, 200);
    assert.deepEqual(slots(), ['target', 'main', 'main', 'target']);
  });

  await check('A historical model alias honors its fixed source, ignoring a conflicting body model', async f => {
    await f.save();
    const other = f.source.id + '/unrelated-model';
    const pathFor = id => api.codexHistoryBasePath(id) + '/responses';
    const compressed = await f.post({ model: other }, {}, pathFor(f.model));
    assert.equal(compressed.status, 200);
    assertCheckpoint(compressed.body.output[0]);
    const ordinary = await f.post({}, {}, pathFor(other));
    assert.equal(ordinary.status, 200);
    assert.deepEqual(slots(), ['target', 'main']);
    assert.equal(last().body.model, 'unrelated-model');
    assert.deepEqual(last().body.input, v2);
  });

  await check('A cooling target key cannot reroute history to a different supplier with the same model', async f => {
    await f.save({ targetModel: 'main-model' });
    const cooled = { ...f.target.apiKeys[0], cooldownUntil: new Date(Date.now() + 120000).toISOString() };
    f.store.saveProvider({ id: f.target.id, apiKeys: [cooled] });
    const result = await f.post();
    assert.deepEqual(slots(), ['main']);
    assert.deepEqual(last().body.input, v2);
    assert.equal(result.body.output[0].encrypted_content, 'native-main-only');
    f.store.saveProvider({ id: f.target.id, apiKeys: f.target.apiKeys });
    assertCheckpoint((await f.post()).body.output[0]);
    assert.deepEqual(slots(), ['main', 'target']);
  });

  await check('Disabled compaction, ordinary turns, other models and legacy compact endpoints never contact B', async f => {
    const initial = await f.post();
    assert.equal(initial.body.output[0].encrypted_content, 'native-main-only');
    assert.equal(initial.headers['x-reasoning-included'], undefined);
    await f.save();
    await f.post({ input: [...history, user('Please summarize this.')] });
    await f.post({ input: [...v2, user('continue')] });
    await f.post({ model: f.source.id + '/unrelated-model' });
    await f.post({ ...inline, client_metadata: { 'x-codex-turn-metadata': '{' } });
    await f.post({ ...inline, client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ request_kind: 'turn' }) } });
    assert.equal((await f.post({}, {}, '/v1/responses/compact')).status, 404);
    const oldAlias = api.codexHistoryBasePath(f.model) + '/responses/compact';
    assert.equal((await f.post({}, {}, oldAlias)).status, 501);
    assert.deepEqual(slots(), Array(6).fill('main'));
  });

  await check('Reasoning inclusion header follows the independent setting and exact native originator, preserving upstream usage', async f => {
    await f.disable(true);
    for (const originator of ['Codex Desktop', 'codex_work_desktop', 'codex_cli_rs', 'codex_exec', 'codex_cli_rs_other', 'unrelated']) {
      for (const stream of [false, true]) {
        const result = await f.post({ input: history, stream }, { originator, 'user-agent': 'codex_cli_rs' });
        const accepted = !['codex_cli_rs_other', 'unrelated'].includes(originator);
        assert.equal(result.headers['x-reasoning-included'], accepted ? 'true' : undefined);
        const reply = stream ? frames(result).at(-1).response : result.body;
        assert.equal(reply.usage.total_tokens, 94);
        assert.equal(reply.usage.output_tokens_details.reasoning_tokens, 3);
        assert.equal(last().headers['x-reasoning-included'], undefined);
      }
    }
    await f.disable();
    mainMarker = true;
    assert.equal((await f.post({ input: history })).headers['x-reasoning-included'], 'true');
    assert(records.every(record => record.slot === 'main'));
  });

  await check('V2 JSON summarizes only sanitized transcript and tool text, using B credentials with separate usage', async f => {
    await f.save();
    const privateMail = 'private-person@example.invalid', fakeApiKey = 'sk-' + 'f'.repeat(27);
    const input = [
      { role: 'system', type: 'message', content: 'fixture-private-system' },
      { role: 'developer', type: 'message', content: 'fixture-private-developer' },
      ...history, user('private data ' + privateMail + ' ' + gatewayToken + ' fixture-key-main'),
      { type: 'reasoning', encrypted_content: 'fixture-private-reasoning', summary: [{ type: 'summary_text', text: 'fixture-private-thought' }] },
      { type: 'function_call', call_id: 'fixture-call', name: 'lookup', arguments: JSON.stringify({ query: 'fixture-tool-argument', token: fakeApiKey,
        password: 'test "quoted" fixture-private-password', api_key: 'fixture-private-key' }) },
      { type: 'function_call_output', call_id: 'fixture-call', output: 'fixture-tool-result ' + privateMail + '\nAuthorization: Basic fixture-private-value\naccess_token=fixture-private-alpha&name=public\n密码：fixture-private-word' },
      trigger,
    ];
    const result = await f.post({ input, instructions: 'fixture-private-instructions',
      user: 'fixture-private-user', metadata: { source: 'fixture-private-account' }, prompt_cache_key: 'fixture-private-cache',
      tools: [{ type: 'function', name: 'lookup', description: 'fixture-private-tool-definition' }] },
      { 'chatgpt-account-id': 'fixture-private-account-header', 'session-id': 'fixture-private-session' });
    assert.equal(result.status, 200);
    assert.equal(result.headers['x-reasoning-included'], 'true');
    assert.equal(result.headers['x-aurora-route'], 'codex-compaction');
    assert.deepEqual(slots(), ['target']);
    assert.equal(last().headers.authorization, 'Bearer fixture-key-target');
    assert.equal(last().path, '/target/v1/chat/completions');
    assert.equal(last().body.model, f.config.targetModel);
    assert(!last().body.stream);
    assert(!last().body.tools?.length);
    const outbound = JSON.stringify(last());
    for (const visible of ['fixture-visible-request', 'fixture-visible-answer', 'fixture-tool-argument', 'fixture-tool-result'])
      assert(outbound.includes(visible), visible);
    for (const hidden of [privateMail, fakeApiKey, gatewayToken, 'fixture-key-main', 'fixture-private-', 'fixture-codex-thread', 'compaction_trigger'])
      assert(!outbound.includes(hidden), hidden);
    assert.equal(result.body.status, 'completed');
    assert.equal(result.body.output.length, 1);
    assertCheckpoint(result.body.output[0]);
    const logs = f.store.recentRequests(10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].providerId, f.target.id);
    assert.equal(logs[0].model, f.config.targetModel);
    assert.equal(logs[0].inputTokens, 37);
    assert.equal(logs[0].outputTokens, 9);
    for (const token of ['fixture-visible-', 'fixture-tool-', 'fixture-private-', privateMail, fakeApiKey, 'fixture-key-', summary])
      assert(!JSON.stringify(logs).includes(token));
  });

  await check('V2 SSE emits exactly one checkpoint before completion and replays it as user text after opt-out', async f => {
    await f.save();
    const result = await f.post({ stream: true });
    assert.equal(result.status, 200);
    assert.match(result.headers['content-type'], /text\/event-stream/);
    assert.deepEqual(slots(), ['target']);
    assert(!last().body.stream);
    const events = frames(result);
    assert.deepEqual(events.map(e => e.type), ['response.created', 'response.output_item.added', 'response.output_item.done', 'response.completed']);
    const checkpoint = events[2].item;
    assertCheckpoint(checkpoint);
    assert.deepEqual(events[1].item, checkpoint);
    assert.deepEqual(events[3].response.output, [checkpoint]);
    assert.equal(events[3].response.status, 'completed');
    assert.equal(typeof events[3].response.id, 'string');
    assert.equal(events[3].response.id, events[0].response.id);
    const counters = events[3].response.usage;
    if (counters != null) {
      for (const field of ['input_tokens', 'output_tokens', 'total_tokens']) assert(Number.isSafeInteger(counters[field]));
    }
    await f.disable();
    assert.equal((await f.post({ input: [checkpoint, user('Continue now.')] })).status, 200);
    assert.deepEqual(slots(), ['target', 'main']);
    const restored = last().body.input[0];
    assert.equal(restored.role, 'user');
    assert(!JSON.stringify(last().body).includes(prefix));
    assert(JSON.stringify(restored).includes('保留进度'));
    assert.deepEqual(last().body.input.at(-1), user('Continue now.'));
  });

  await check('Inline compaction returns a normal assistant answer in JSON and SSE without creating a V2 marker', async f => {
    await f.save();
    for (const stream of [true, false]) {
      const result = await f.post({ ...inline, stream });
      assert.equal(result.status, 200);
      const response = stream ? frames(result).find(e => e.type === 'response.completed').response : result.body;
      assert.equal(response.output[0].type, 'message');
      assert.equal(response.output[0].role, 'assistant');
      assert.equal(response.output[0].content[0].text, summary);
      assert(!result.text.includes(prefix));
    }
    assert.deepEqual(slots(), ['target', 'target']);
  });

  await check('A genuine alternate upstream SSE reply can satisfy a non-streaming summary request', async f => {
    await f.save();
    targetMode = 'stream';
    const result = await f.post();
    assert.deepEqual(slots(), ['target']);
    assert(!last().body.stream);
    assertCheckpoint(result.body.output[0]);
    assert.equal(result.body.usage.total_tokens, 46);
  });

  await check('An upstream think prefix stays out of both local checkpoints and inline responses', async f => {
    await f.save();
    targetMode = 'think';
    const result = await f.post();
    assertCheckpoint(result.body.output[0]);
    const text = await f.post(inline);
    assert.equal(text.body.output[0].content[0].text, summary);
    assert.doesNotMatch(result.text + text.text, /think>|fixture-private-thought/);
    assert.deepEqual(slots(), ['target', 'target']);
  });

  for (const [format, url, header] of [
    ['openai-responses', '/target/v1/responses', 'authorization'],
    ['anthropic', '/target/v1/messages', 'x-api-key'],
    ['gemini', '/target/v1/models/small-model:generateContent', 'x-goog-api-key'],
  ]) await check(format + ' summary uses the selected endpoint and normalizes usage once', async f => {
    f.store.saveProvider({ id: f.target.id, format });
    await f.save();
    const result = await f.post();
    assert.equal(result.status, 200);
    assert.deepEqual(slots(), ['target']);
    assert.equal(last().path, url);
    assert.equal(last().headers[header], (header === 'authorization' ? 'Bearer ' : '') + 'fixture-key-target');
    assert.doesNotMatch(JSON.stringify(last().body), /compaction_trigger|fixture-private-/);
    assertCheckpoint(result.body.output[0]);
    assert.equal(result.body.usage.input_tokens, 37);
    assert.equal(result.body.usage.total_tokens, 46);
    assert.equal(f.store.recentRequests(1)[0].inputTokens, 37);
  });

  await check('Malformed policy or missing source disables transfer until the user reselects a valid binding', async f => {
    await f.save();
    const file = path.join(f.store.dir, 'codex-compaction.json');
    fs.writeFileSync(file, '{invalid');
    assert.equal((await f.get()).enabled, false);
    assert.equal((await f.post()).status, 200);
    assert.deepEqual(slots(), ['main']);
    await f.save();
    assertCheckpoint((await f.post()).body.output[0]);
    f.store.saveProvider({ id: f.source.id, enabled: false });
    assert.equal((await f.get()).enabled, false);
    await f.post();
    assert.deepEqual(slots(), ['main', 'target']);
  });

  await check('Two 272k models can compact at 244800 tokens and keep oversized input on the original route', async f => {
    f.store.saveProvider({ id: f.source.id, models: [{ id: f.config.sourceModel, contextWindow: 272000 }] });
    f.store.saveProvider({ id: f.target.id, models: [{ id: f.config.targetModel, contextWindow: 272000 }] });
    await f.save();
    const send = tokens => f.post({ input: [user('abc '.repeat(tokens)), trigger] });
    assertCheckpoint((await send(244800)).body.output[0]);
    assert.equal((await send(270000)).body.output[0].encrypted_content, 'native-main-only');
    assert.deepEqual(slots(), ['target', 'main']);
  });

  await check('Normal secret masking allows a sanitized summary and replay after disabling the route', async f => {
    f.store.saveSettings({ maskSecrets: true });
    await f.save();
    const result = await f.post({ input: [user('Review private@example.invalid'), ...v2] });
    assertCheckpoint(result.body.output[0]);
    assert.doesNotMatch(JSON.stringify(last().body), /private@example.invalid/);
    await f.disable();
    await f.post({ input: [result.body.output[0], user('continue')] });
    assert.deepEqual(slots(), ['target', 'main']);
    assert(JSON.stringify(last().body).includes('保留进度'));
    assert(!JSON.stringify(last().body).includes(prefix));
  });

  await check('Revoking consent while the summary is in flight leaves the original native request intact', async f => {
    await f.save();
    targetMode = () => f.disable();
    const result = await f.post();
    assert.deepEqual(slots(), ['target', 'main']);
    assert.deepEqual(last().body.input, v2);
    assert.equal(result.body.output[0].encrypted_content, 'native-main-only');
    assert.equal((await f.get()).enabled, false);
  });

  for (const change of ['switch target', 'disable then enable']) {
    await check('Reject stale summaries when consent changes in flight: ' + change, async f => {
      await f.save();
      targetMode = async () => {
        if (change === 'switch target') await f.save({ targetModel: 'main-model' });
        else { await f.disable(); await f.save(); }
      };
      const result = await f.post();
      assert.deepEqual(slots(), ['target', 'main']);
      assert.deepEqual(last().body.input, v2);
      assert.equal(result.body.output[0].encrypted_content, 'native-main-only');
      assert.equal((await f.get()).enabled, true);
      targetMode = 'ok';
      assertCheckpoint((await f.post()).body.output[0]);
      assert.deepEqual(slots(), ['target', 'main', 'target']);
      assert.equal(last().body.model, change === 'switch target' ? 'main-model' : 'small-model');
    });
  }

  await check('Zstd payloads and native turn metadata headers work without forwarding client identifiers', async f => {
    await f.save();
    const marker = JSON.stringify({ request_kind: 'compaction', compaction: { implementation: 'responses' },
      installation_id: 'fixture-private-id', workspaces: { 'fixture-private-path': {} } });
    const response = await f.post({ input: inline.input }, { 'content-encoding': 'zstd', 'x-codex-turn-metadata': marker });
    assert.equal(response.status, 200);
    assert.deepEqual(slots(), ['target']);
    assert.doesNotMatch(JSON.stringify(last()), /fixture-private-|x-codex-turn-metadata|content-encoding/);
    assert.equal(response.body.output[0].content[0].text, summary);
    assert.equal((await f.post({}, { 'content-encoding': 'zstd' }, '/v1/responses', Buffer.from('broken'))).status, 400);
    assert.equal((await f.post({}, { 'content-encoding': 'unknown' })).status, 415);
    assert.deepEqual(slots(), ['target']);
  });

  await check('Damaged local summary markers fail without relaying raw bytes or blocking the next valid request', async f => {
    await f.save();
    for (const value of ['{private-raw-bytes', 'null', '""', '{}']) {
      const input = [{ type: 'compaction', encrypted_content: prefix + value }, user('continue')];
      const result = await f.post({ input });
      assert.equal(result.status, 400);
      assert.doesNotMatch(result.text, /private-raw-bytes/);
    }
    assert.deepEqual(records, []);
    assert.equal((await f.post({ input: history })).status, 200);
    assert.deepEqual(slots(), ['main']);
  });

  await check('Enabled middleware may block or mask a turn, never send raw history to B', async f => {
    await f.save();
    const guard = { id: 'word-guard', name: 'fixture', builtin: true, enabled: true };
    const words = ['fixture-visible-request'];
    f.store.savePlugin({ ...guard, options: { action: 'block', words } });
    const blocked = await f.post();
    assert(blocked.status >= 400 && blocked.status < 500);
    assert.deepEqual(records, []);
    f.store.savePlugin({ ...guard, options: { action: 'mask', words } });
    assert.equal((await f.post()).status, 409);
    assert.deepEqual(records, []);
    const masked = await f.post(inline);
    assert.equal(masked.status, 200);
    assert.deepEqual(slots(), ['main']);
    assert(!JSON.stringify(last().body).includes(words[0]));
    f.store.savePlugin({ id: guard.id, enabled: false });
    assertCheckpoint((await f.post()).body.output[0]);
    assert.deepEqual(slots(), ['main', 'target']);
  });

  for (const path of ['masked', 'openai-chat']) {
    await check('V2 never degrades to a regular chat on an incompatible fallback: ' + path, async f => {
      if (path === 'masked') f.store.saveSettings({ maskSecrets: true });
      else f.store.saveProvider({ id: f.source.id, format: path });
      await f.save();
      assertCheckpoint((await f.post()).body.output[0]);
      targetMode = 'empty';
      const result = await f.post();
      assert(result.status >= 400);
      assert(!result.text.includes(prefix));
      assert.deepEqual(slots(), ['target', 'target']);
      const input = [{ type: 'compaction', encrypted_content: 'native-prior-checkpoint' }, user('continue')];
      const continuation = await f.post({ input });
      assert(continuation.status >= 400);
      assert.deepEqual(slots(), ['target', 'target']);
    });
  }

  await check('Native encrypted checkpoints, continuations and oversized turns retain their original inputs on A', async f => {
    await f.save();
    const checkpoint = { type: 'compaction', encrypted_content: 'native-prior-checkpoint' };
    for (const patch of [
      { input: [checkpoint, ...v2] },
      { input: [user('    '), trigger] },
      { input: [{ type: 'message', role: 'developer', content: 'fixture-private-developer' }, trigger] },
      { previous_response_id: 'resp_needs_original_state' }, { conversation: 'conv_needs_state' },
      { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.invalid/image' }] }, ...v2] },
      { input: [user('large synthetic turn '.repeat(22000)), trigger] },
    ]) {
      const result = await f.post(patch);
      assert.equal(result.status, 200);
      assert.equal(result.body.output[0].encrypted_content, 'native-main-only');
      assert.deepEqual(last().body.input, patch.input || v2);
      assert.equal(last().body.previous_response_id, patch.previous_response_id);
    }
    assert.deepEqual(slots(), Array(7).fill('main'));
    assert.match((await f.get()).last.message, /窗口/);
  });

  for (const [reason, change] of [
    ['disabled', { enabled: false }],
    ['model removed', { models: [{ id: 'other-model' }] }],
    ['endpoint changed', { baseUrl: base + '/changed/v1' }], ['format changed', { format: 'openai-responses' }],
  ]) await check('An unavailable or changed destination never receives history: ' + reason, async f => {
    await f.save();
    f.store.saveProvider({ id: f.target.id, ...change });
    const policy = await f.get();
    assert.equal(policy.enabled, false);
    assert(policy.warning);
    const result = await f.post();
    assert.equal(result.status, 200);
    assert.deepEqual(slots(), ['main']);
    assert.deepEqual(last().body.input, v2);
  });

  for (const mode of ['empty', 'cut', 'failure', 'broken-json', 'broken-stream', 'tool', 'open-think', 'only-think']) {
    await check('No partial checkpoint after ' + mode + ', one fallback to original native route', async f => {
      await f.save();
      targetMode = mode;
      const result = await f.post({ stream: true });
      assert.equal(result.status, 200);
      assert.deepEqual(slots(), ['target', 'main']);
      assert.deepEqual(last().body.input, v2);
      const checkpoint = frames(result).find(e => e.type === 'response.output_item.done').item;
      assert.equal(checkpoint.encrypted_content, 'native-main-only');
      const logs = f.store.recentRequests(10);
      assert.equal(logs.length, 2);
      assert.equal(logs.find(row => row.providerId === f.source.id)?.status, 200);
      assert.equal(logs.find(row => row.providerId === f.target.id)?.status, mode === 'failure' ? 503 : 502);
      assert.doesNotMatch(result.text + JSON.stringify(logs), /fixture-raw-error-private|fragment-only|fixture-key-/);
      targetMode = 'ok';
      assertCheckpoint((await f.post()).body.output[0]);
      assert.deepEqual(slots(), ['target', 'main', 'target']);
    });
  }
  await check('Coexistence can replay a local summary after switching to an official model', async f => {
    const home = path.join(process.env.AURORA_CLIENT_HOME, '.codex');
    fs.mkdirSync(home, { recursive: true });
    const token = 'fixture-coexist-test', account = 'fixture-coexist-account';
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
      tokens: { access_token: token, account_id: account } }));
    fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'native-fixture' }] }));
    fs.writeFileSync(path.join(home, 'config.toml'), 'model_provider = "openai"\nopenai_base_url = "' + api.codexCoexistBaseUrl(f.port) + '"\n');
    f.store.saveSettings({ gatewayPort: f.port });
    f.store.saveAgent({ id: 'codex-cli', connected: true, mode: 'gateway', authMode: 'coexist',
      providerId: f.source.id, model: f.config.sourceModel });
    await f.save();
    const send = patch => f.post(patch, { authorization: 'Bearer ' + token }, api.CODEX_COEXIST_BASE_PATH + '/responses');
    const result = await send({});
    assert.equal(result.status, 200);
    assertCheckpoint(result.body.output[0]);
    assert.deepEqual(slots(), ['target']);
    assert(!JSON.stringify(last()).includes(token) && !JSON.stringify(last()).includes(account));
    const model = 'official/native-fixture';
    const continued = await send({ model, input: [result.body.output[0], user('continue')] });
    assert.equal(continued.status, 200);
    assert.deepEqual(slots(), ['target', 'official']);
    assert(!JSON.stringify(last().body).includes(prefix));
    assert.equal(last().body.input[0].role, 'user');
    assert(JSON.stringify(last().body.input[0]).includes('保留进度'));
    const native = await send({ model });
    assert.equal(native.status, 200);
    assert.equal(native.body.output[0].encrypted_content, 'native-main-only');
    assert.deepEqual(slots(), ['target', 'official', 'official']);
    assert.deepEqual(last().body.input, v2);
    const metadata = JSON.stringify({ request_kind: 'compaction', compaction: { implementation: 'responses' },
      installation_id: 'fixture-private-install' });
    const compressed = await f.post({ input: inline.input }, { authorization: 'Bearer ' + token,
      'x-codex-turn-metadata': metadata }, api.CODEX_COEXIST_BASE_PATH + '/responses');
    assert.deepEqual(slots(), ['target', 'official', 'official', 'target']);
    assert.equal(compressed.body.output[0].content[0].text, summary);
    assert.doesNotMatch(JSON.stringify(last()), /x-codex-turn-metadata|fixture-private-install|fixture-coexist/);
  });
  console.log('Codex compaction over loopback: ' + passed + ' checks passed.');
} finally {
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  if (originalHome === undefined) delete process.env.AURORA_CLIENT_HOME;
  else process.env.AURORA_CLIENT_HOME = originalHome;
  assert.equal(fs.realpathSync(path.dirname(root)), fs.realpathSync(os.tmpdir()));
  assert(path.basename(root).startsWith('yunqiao-compaction-'));
  fs.rmSync(root, { recursive: true, force: true });
}
