/** Real HTTP routing integration. Every upstream is a local mock; no client files or paid requests. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-routing-groups-')));
const priorHome = process.env.AURORA_CLIENT_HOME; process.env.AURORA_CLIENT_HOME = path.join(root, 'clients');
const records = [], behaviors = new Map();
let api, passed = 0, sequence = 0, active;
const upstream = http.createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), slot = req.url.split('/')[1];
  const behavior = behaviors.get(slot) || {}, format = behavior.format || 'openai-chat';
  const model = format === 'gemini' ? decodeURIComponent(/\/models\/(.+):(?:generateContent|streamGenerateContent)/.exec(req.url)?.[1] || '') : body.model;
  const record = { slot, model, key: req.headers.authorization || req.headers['x-api-key'] || req.headers['x-goog-api-key'], body, path: req.url };
  records.push(record);
  const status = typeof behavior.status === 'function' ? await behavior.status(record) : behavior.status;
  if (behavior.reset) { res.destroy(); return; }
  if (status) {
    res.writeHead(status, { 'content-type': 'application/json', ...behavior.headers });
    res.end(JSON.stringify({ error: behavior.error || { message: 'fixture upstream failure' } })); return;
  }
  if (behavior.invalidJson) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('invalid JSON fixture'); return; }
  if (behavior.malformedArguments) {
    const invoke = (id, args) => ({ id, type: 'function', function: { name: 'lookup', arguments: args } });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { tool_calls: [invoke('valid','{}'), invoke('invalid','{"broken":')] },
      finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 20 } }));
    return;
  }
  const stream = body.stream || /:streamGenerateContent/.test(req.url), text = '来自 ' + slot + ' 的测试回答';
  if (stream) {
    if (behavior.rawStream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(behavior.rawStream);
      return;
    }
    if (behavior.brokenTool) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool', type: 'function', function: { name: 'test', arguments: '{"broken":' } }] }, finish_reason: 'tool_calls' }] };
      res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`); return;
    }
    const encoder = api.createEncoder(format, { requestId: 'fixture-request', model, clientModel: model, upstreamFormat: format });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(encoder.push({ type: 'start', id: 'fixture-request', model }));
    res.write(encoder.push({ type: 'text_delta', index: 0, text }));
    if (!behavior.truncated) {
      res.write(encoder.push({ type: 'usage', usage: { inputTokens: 12, outputTokens: 6 } }));
      res.write(encoder.push({ type: 'stop', stopReason: 'end_turn' })); res.write(encoder.end());
    }
    res.end(); return;
  }
  const usage = { inputTokens: 12, outputTokens: 6 };
  const result = api.buildClientJson(format, { id: 'fixture-request', model, blocks: [{ type: 'text', text }], stopReason: 'end_turn', usage },
    { requestId: 'fixture-request', model, clientModel: model, upstreamFormat: format });
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
try {
  const bundle = path.join(root, 'api.cjs');
  await build({ stdin: { contents: "export * from './src/core/actions.ts';export * from './src/core/store/index.ts';export * from './src/core/gateway/server.ts';export * from './src/core/protocol/index.ts';", resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  api = createRequire(import.meta.url)(bundle);
  async function check(label, fn) {
    records.length = 0; behaviors.clear();
    const store = new api.AuroraStore(path.join(root, 'store-' + ++sequence));
    store.saveSettings({ gatewayToken: 'fixture-gateway-token', maskSecrets: false, logRequests: true, maxRetries: 0, requestTimeoutMs: 5000, firstByteTimeoutMs: 2000 });
    const gateway = active = new api.GatewayServer({ store });
    async function listen() {
      // Windows may assign an ephemeral port rejected by the Fetch standard.
      // Retry only this preflight condition, never a model request or application error.
      for (let i = 0; ; i++) {
        await gateway.start('127.0.0.1', 0);
        const address = `http://127.0.0.1:${gateway.getStatus().port}`;
        try {
          const probe = await fetch(address + '/health');
          await probe.arrayBuffer();
          return address;
        } catch (error) {
          await gateway.stop();
          if (i >= 9 || error.cause?.message !== 'bad port') throw error;
        }
      }
    }
    let url = await listen();
    const deps = { store, dataDir: store.dir, platform: process.platform, gatewayStatus: () => gateway.getStatus(), gatewayUrl: () => url };
    const restart = async () => {
      await gateway.stop();
      url = await listen();
    };
    const provider = (slot, options = {}) => {
      behaviors.set(slot, { format: options.format || 'openai-chat', ...options.behavior });
      const saved = store.saveProvider({ name: slot, format: options.format || 'openai-chat', baseUrl: upstreamUrl + '/' + slot + '/v1', enabled: true,
        apiKeys: Array.from({ length: options.keys || 1 }, (_, index) => ({ id: slot + '-' + index, key: 'fixture-' + slot + '-' + index, enabled: true, weight: 1 })),
        models: [{ id: 'model-' + slot, inputPrice: 10, outputPrice: 20 }], ...options, behavior: undefined, keys: undefined });
      return options.quota ? store.saveProvider({ id: saved.id, quota: options.quota }) : saved;
    };
    const group = (members, options = {}) => api.runAction(deps, 'group.save', { name: 'coding', mode: 'order', enabled: true, retries: 2,
      members: members.map(member => member.providerId ? member : { providerId: member.id, model: null, weight: 1 }), ...options });
    const request = async (model = 'group/coding', options = {}) => {
      const protocol = options.protocol || 'openai-chat', stream = !!options.stream;
      const endpoint = protocol === 'anthropic' ? '/v1/messages' : protocol === 'openai-responses' ? '/v1/responses'
        : protocol === 'gemini' ? '/v1beta/models/' + encodeURIComponent(model) + (stream ? ':streamGenerateContent' : ':generateContent') : '/v1/chat/completions';
      const body = protocol === 'openai-responses' ? { model, input: 'hello', stream }
        : protocol === 'gemini' ? { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }
        : { model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 32, stream };
      if (options.metadata) body.metadata = options.metadata;
      Object.assign(body, options.body);
      const response = await fetch(url + endpoint, { method: 'POST', headers: { authorization: 'Bearer fixture-gateway-token', 'content-type': 'application/json', 'x-aurora-agent': 'Codex', ...options.headers }, body: JSON.stringify(body) });
      const text = await response.text(); let json; try { json = JSON.parse(text); } catch {}
      return { status: response.status, text, json, headers: response.headers };
    };
    try { await fn({ store, gateway, deps, provider, group, request, url, restart }); passed++; console.log('PASS ' + label); }
    finally { await gateway.stop(); active = undefined; }
  }
  await check('Saved group alias selects its explicit member model and returns a stable JSON model name', async f => {
    const a = f.provider('a', { models: [{ id: 'default-a' }, { id: 'selected-a' }] }), b = f.provider('b');
    const g = await f.group([{ providerId: a.id, model: 'selected-a', weight: 1 }, b]);
    const result = await f.request(); assert.equal(result.status, 200, result.text); assert.equal(records[0].slot, 'a'); assert.equal(records[0].model, 'selected-a');
    assert.equal(result.json.model, 'group/coding'); assert.equal(decodeURIComponent(result.headers.get('x-aurora-provider')), 'a');
    const byId = await f.request('group/' + g.id); assert.equal(byId.status, 200); assert.equal(records.at(-1).slot, 'a');
    const listed = await fetch(f.url + '/v1/models', { headers: { authorization: 'Bearer fixture-gateway-token' } }).then(response => response.json());
    assert(listed.data.some(model => model.id === 'group/coding'));
  });
  await check('Order follows the member list while bare-model priority follows provider priority', async f => {
    const a = f.provider('a', { priority: 1, models: [{ id: 'shared' }] }), b = f.provider('b', { priority: 99, models: [{ id: 'shared' }] });
    await f.group([a, b]); assert.equal((await f.request()).status, 200); assert.equal(records.at(-1).slot, 'a');
    assert.equal((await f.request('shared')).status, 200); assert.equal(records.at(-1).slot, 'b');
  });
  await check('Round robin selects members equally regardless of their number of API keys', async f => {
    const a = f.provider('a', { keys: 3 }), b = f.provider('b'); await f.group([a, b], { mode: 'rotate' });
    for (let i = 0; i < 6; i++) assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(record => record.slot), ['a', 'b', 'a', 'b', 'a', 'b']); assert.equal(new Set(records.filter(record => record.slot === 'a').map(record => record.key)).size, 3);
  });
  const session = { headers: { 'session-id': 'private-session-123' } };
  await check('Malformed tool data with a successful finish retains valid siblings, usage and no retry', async f => {
    await f.group([f.provider('a', { behavior: { malformedArguments: true } }), f.provider('b')], { mode: 'rotate', sessionAffinity: 'memory' });
    const out = await f.request(undefined, { ...session, protocol: 'openai-responses' });
    assert.equal(out.status, 502);
    assert.equal(out.json.error.code, 'invalid_tool_arguments');
    assert.deepEqual(out.json.output.map(item => item.call_id), ['valid']);
    assert.equal(out.json.usage.total_tokens, 30);
    const last = f.store.recentRequests(1)[0];
    assert.equal(last.status, 502);
    assert.equal(last.outputTokens, 20);
    await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a','b']);
  });
  await check('Explicit content refusals stop immediately, preserve key health and do not replay prompts', async f => {
    const a = f.provider('a', { keys: 2, priority: 80 }), b = f.provider('b', { priority: 10 });
    await f.group([a, b], { mode: 'smart' });
    const markers = [{ code: 'content_filter' }, { type: 'content_policy_violation' }, { fail: 'refused' },
      { innererror: { code: 'ResponsibleAIPolicyViolation' } }, { message: 'safety filter: content_filter — refused' }];
    for (const marker of markers) {
      behaviors.set('a', { status: 400, error: { message: 'fixture-a-0', ...marker } });
      const out = await f.request();
      assert.equal(out.status, 400);
      assert.equal(out.json.error.type, 'content_filter');
      assert.doesNotMatch(out.text, /fixture-a-0|所有候选/);
      assert.equal(f.store.recentRequests(1)[0].attempts, 1);
    }
    behaviors.set('a', {});
    assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(r => r.slot), Array(markers.length + 1).fill('a'));
  });
  await check('Responses policy refusals stop Codex retries for HTTP and both SSE error forms', async f => {
    const a = f.provider('a', { keys: 2, priority: 80 }), b = f.provider('b', { priority: 10 });
    await f.group([a,b], { mode: 'smart' });
    const error = { type: 'content_filter', code: 400, message: 'private-attachment' };
    const checkFailure = obj => {
      assert.equal(obj.code, 'invalid_prompt');
      assert.equal(obj.type, 'content_filter');
      assert.match(obj.message, /拒绝.*附件/);
    };
    const opts = { protocol: 'openai-responses', stream: true };
    behaviors.set('a', { status: 400, error });
    const first = await f.request(undefined, opts);
    assert.equal(first.status, 400);
    checkFailure(first.json.error);
    for (const prefix of ['', 'event: error\n']) {
      const rawStream = 'data: {"choices":[{"delta":{"content":"partial"}}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'
        + prefix + 'data: ' + JSON.stringify({ error }) + '\n\ndata: [DONE]\n\n';
      behaviors.set('a', { rawStream });
      const out = await f.request(undefined, opts);
      assert.equal(out.status, 200);
      assert.doesNotMatch(out.text, /private-attachment|response.completed/);
      const events = out.text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
      assert.equal(events.at(-1).type, 'response.failed');
      checkFailure(events.at(-1).response.error);
      const row = f.store.recentRequests(1)[0];
      assert.equal(row.status, 400);
      assert.equal(row.attempts, 1);
      assert.equal(row.outputTokens, 2);
      assert.doesNotMatch(row.error, /private-attachment/);
    }
    behaviors.set('a', {});
    assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(r => r.slot), ['a','a','a','a']);
  });
  await check('Ordinary 400s and non-policy mentions still permit compatibility failover', async f => {
    const a = f.provider('a', { behavior: { status: 400, error: { message: 'Unsupported parameter content_filter', type: 'invalid_request_error' } } });
    await f.group([a, f.provider('b')]);
    assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(r => r.slot), ['a', 'b']);
  });
  await check('413 skips other keys at that provider but allows another endpoint and explains size limits', async f => {
    const a = f.provider('a', { keys: 3, behavior: { status: 413 } }), b = f.provider('b');
    await f.group([a, b], { retries: 1 });
    assert.equal((await f.request()).status, 200);
    behaviors.set('b', { status: 413 });
    const out = await f.request();
    assert.equal(out.status, 413);
    assert.match(out.json.error.message, /上游.*附件.*压缩上下文/);
    assert.deepEqual(records.map(r => r.slot), ['a','b','a','b']);
  });
  await check('Oversized compressed requests return 413, malformed ones return 400 and subsequent uploads still work', async f => {
    await f.group([f.provider('a')]);
    const headers = { authorization: 'Bearer fixture-gateway-token', 'content-encoding': 'gzip' };
    const post = body => fetch(f.url + '/v1/chat/completions', { method: 'POST', headers, body });
    const large = await post(gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, 32)));
    assert.equal(large.status, 413);
    assert.match((await large.json()).error.message, /32 MiB.*附件/);
    const malformed = await post('not gzip');
    assert.equal(malformed.status, 400);
    assert.match((await malformed.json()).error.message, /压缩/);
    assert.equal(records.length, 0);
    const valid = await post(gzipSync(JSON.stringify({ model: 'group/coding', messages: [{ role: 'user', content: 'hello' }] })));
    assert.equal(valid.status, 200);
    await valid.json();
    assert.equal(records.length, 1);
  });
  await check('A chunked upload over the RPC limit returns a readable HTTP error instead of a connection reset', async f => {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(f.url + '/api/rpc', { method: 'POST', headers: { authorization: 'Bearer fixture-gateway-token' } }, res => {
        let data = ''; res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, data }));
      });
      req.on('error', reject);
      req.write(Buffer.alloc(4 * 1024 * 1024, 32));
      req.end('x');
    });
    assert.equal(response.status, 413);
    assert.match(response.data, /4 MiB/);
    assert.equal(records.length, 0);
  });
  await check('An untyped SSE error never becomes completion, affinity or a duplicate retry', async f => {
    const raw = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\nevent: error\ndata: {"error":{"message":"interrupted fixture-a-0"}}\n\ndata: [DONE]\n\n';
    await f.group([f.provider('a', { behavior: { rawStream: raw } }), f.provider('b')], { mode: 'rotate', sessionAffinity: 'memory' });
    const out = await f.request(undefined, { ...session, protocol: 'openai-responses', stream: true });
    assert.match(out.text, /partial/);
    assert.match(out.text, /response.failed/);
    assert.match(out.text, /interrupted/);
    assert.doesNotMatch(out.text, /fixture-a-0|response.completed/);
    assert.equal(f.store.recentRequests(1)[0].status, 502);
    await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a','b']);
  });
  await check('A non-JSON SSE error and a trailing DONE cannot be logged as success on a native route', async f => {
    const rawStream = 'event: error\r\ndata: server busy\r\n\r\ndata: [DONE]\r\n\r\n';
    await f.group([f.provider('a', { behavior: { rawStream } })]);
    const out = await f.request(undefined, { stream: true });
    assert.equal(out.text.trim(), rawStream.trim());
    const row = f.store.recentRequests(1)[0];
    assert.equal(row.status, 502);
    assert.match(row.error, /server busy/);
  });
  await check('Native Codex thread headers take precedence over a shared session ID and body metadata', async f => {
    await f.group([f.provider('a'), f.provider('b')], { mode: 'rotate', sessionAffinity: 'memory' });
    for (const thread of ['one', 'two', 'two', 'one']) {
      await f.request(undefined, { protocol: 'openai-responses', metadata: { thread_id: 'shared' },
        headers: { 'x-codex-thread-id': 'invalid id', 'thread-id': thread, 'session-id': 'shared' } });
    }
    assert.deepEqual(records.map(r => r.slot), ['a', 'b', 'b', 'a']);
  });
  await check('Gemini rejects malformed tool arguments without logging success or pinning the supplier', async f => {
    await f.group([f.provider('a', { behavior: { brokenTool: true } }), f.provider('b')], { mode: 'rotate', sessionAffinity: 'memory' });
    const first = await f.request(undefined, { ...session, protocol: 'gemini', stream: true });
    assert.match(first.text, /不完整的工具参数/);
    assert.equal(f.store.recentRequests(1)[0].status, 502);
    await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a', 'b']);
  });
  for (const [protocol, body, limit] of [
    ['openai-chat', { max_tokens: 5000 }, b => b.max_tokens],
    ['openai-responses', {}, b => b.max_output_tokens],
    ['anthropic', { max_tokens: 5000, thinking: { type: 'enabled', budget_tokens: 4000 } }, b => b.max_tokens],
    ['gemini', { generationConfig: { temperature: 0.42 } }, b => b.generationConfig.maxOutputTokens],
  ]) await check('Native ' + protocol + ' applies group output cap without losing opaque request fields', async f => {
    const a = f.provider('a', { format: protocol });
    const g = await f.group([a], { maxOutput: 2048 });
    assert.equal((await f.request(undefined, { protocol, body: { ...body, opaque: 'retained' } })).status, 200);
    const sent = records.at(-1).body;
    assert.equal(limit(sent), 2048); assert.equal(sent.opaque, 'retained');
    if (protocol === 'gemini') assert.equal(sent.generationConfig.temperature, 0.42);
    if (protocol === 'anthropic') assert.equal(sent.thinking.budget_tokens, 2047);
    for (const invalid of [0, 1.5, -3, '4096']) assert.throws(() => f.store.saveGroup({ id: g.id, maxOutput: invalid }), /最大输出/);
    f.store.saveGroup({ id: g.id, maxOutput: null });
    await f.request(undefined, { protocol, body });
    assert.equal(limit(records.at(-1).body), limit(body));
  });
  await check('Output caps follow each failover candidate and never raise a smaller client limit', async f => {
    const a = f.provider('a', { models: [{ id: 'model-a', maxOutput: 1100 }], behavior: { status: 503 } });
    const b = f.provider('b', { format: 'openai-responses' });
    await f.group([a, b], { maxOutput: 2048 });
    for (const amount of [8192, 512]) {
      assert.equal((await f.request(undefined, { body: { max_completion_tokens: amount } })).status, 200);
      assert.equal(records.at(-2).body.max_completion_tokens, Math.min(1100, amount));
      assert.equal(records.at(-2).body.max_tokens, undefined);
      assert.equal(records.at(-1).body.max_output_tokens, Math.min(2048, amount));
    }
  });
  await check('Legacy and anonymous traffic rotates without sticky routing or using account identifiers', async f => {
    const a = f.provider('a'), b = f.provider('b');
    const g = await f.group([a, b], { mode: 'rotate' });
    for (let n = 0; n < 2; n++) await f.request(undefined, session);
    await assert.rejects(api.runAction(f.deps, 'group.save', { id: g.id, sessionAffinity: 'forever' }), /会话固定方式/);
    f.store.saveGroup({ id: g.id, sessionAffinity: '30d' });
    for (let n = 0; n < 2; n++) await f.request(undefined, { headers: { 'session-id': 'invalid id' }, metadata: { user_id: 'same-user' } });
    assert.deepEqual(records.map(r => r.slot), ['a', 'b', 'a', 'b']);
    assert(!fs.existsSync(path.join(f.store.dir, 'group-affinity.json')));
  });
  await check('Same conversation keeps its member but rotates keys and leaves the next new conversation its turn', async f => {
    const a = f.provider('a', { keys: 2 }), b = f.provider('b');
    const g = await f.group([a, b], { mode: 'rotate', sessionAffinity: 'memory' });
    await f.request(undefined, { ...session, stream: true, protocol: 'openai-responses' });
    await f.request('group/' + g.id, { headers: { 'thread-id': 'private-session-123' } });
    await f.request(undefined, { headers: { 'x-session-id': 'other-session' } });
    await f.request(undefined, { metadata: { thread_id: 'other-session' } });
    assert.deepEqual(records.map(r => r.slot), ['a', 'a', 'b', 'b']);
    assert.notEqual(records[0].key, records[1].key);
    assert(!fs.existsSync(path.join(f.store.dir, 'group-affinity.json')));
    await f.restart();
    await f.request(undefined, { headers: { 'x-session-id': 'other-session' } });
    assert.equal(records.at(-1).slot, 'a');
  });
  await check('Successful fallback survives restart, expires after 30 days and stores only hashes and time', async f => {
    const a = f.provider('a', { behavior: { status: 503 } }), b = f.provider('b');
    await f.group([a, b], { sessionAffinity: '30d' });
    assert.equal((await f.request(undefined, session)).status, 200);
    behaviors.set('a', {}); await f.restart();
    await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a', 'b', 'b']);
    const file = path.join(f.store.dir, 'group-affinity.json'), entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(entries.length, 1);
    assert.deepEqual(Object.keys(entries[0]).sort(), ['at', 'id', 'member']);
    for (const field of ['id', 'member']) assert.match(entries[0][field], /^[a-f0-9]{64}$/);
    assert.equal(f.store.recentRequests(1)[0].threadId, undefined);
    entries[0].at -= 30 * 86400000;
    fs.writeFileSync(file, JSON.stringify(entries)); await f.restart(); await f.request(undefined, session);
    assert.equal(records.at(-1).slot, 'a');
  });
  await check('Turning affinity off and back on cannot revive earlier selections', async f => {
    const a = f.provider('a', { behavior: { status: 503 } }), b = f.provider('b');
    const g = await f.group([a, b], { sessionAffinity: '30d' });
    await f.request(undefined, session); behaviors.set('a', {});
    f.store.saveGroup({ id: g.id, sessionAffinity: 'off' });
    f.store.saveGroup({ id: g.id, sessionAffinity: '30d' });
    await f.restart(); await f.request(undefined, session);
    assert.equal(records.at(-1).slot, 'a');
  });
  await check('Truncated streams and invalid JSON cannot pin the attempted member', async f => {
    const a = f.provider('a'), b = f.provider('b');
    await f.group([a, b], { mode: 'rotate', sessionAffinity: '30d' });
    behaviors.set('a', { truncated: true }); behaviors.set('b', { invalidJson: true });
    await f.request(undefined, { ...session, stream: true }); await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a', 'b']);
    assert(!fs.existsSync(path.join(f.store.dir, 'group-affinity.json')));
  });
  await check('A bound member is filtered again on every turn and replaced on success', async f => {
    const a = f.provider('a'), b = f.provider('b');
    const g = await f.group([a, b], { mode: 'weight', sessionAffinity: 'memory' });
    await f.request(undefined, session);
    f.store.saveGroup({ id: g.id, members: [{ ...g.members[0], weight: 0 }, g.members[1]] });
    await f.request(undefined, session);
    f.store.saveGroup({ id: g.id, members: g.members });
    await f.request(undefined, session);
    f.store.saveProvider({ id: b.id, enabled: false }); await f.request(undefined, session);
    assert.deepEqual(records.map(r => r.slot), ['a', 'b', 'b', 'a']);
  });
  await check('Route cache save failure keeps the good response, memory binding and a visible warning', async f => {
    const a = f.provider('a'), b = f.provider('b');
    await f.group([a, b], { mode: 'rotate', sessionAffinity: '30d' });
    fs.mkdirSync(path.join(f.store.dir, 'group-affinity.json'));
    for (let n = 0; n < 2; n++) assert.equal((await f.request(undefined, session)).status, 200);
    assert.deepEqual(records.map(r => r.slot), ['a', 'a']);
    assert.match(f.gateway.getStatus().lastError, /会话固定/);
  });
  await check('Weighted HTTP routing honors the configured ratio independently of key count', async f => {
    const a = f.provider('a', { keys: 3 }), b = f.provider('b');
    await f.group([{ providerId: a.id, model: null, weight: 1 }, { providerId: b.id, model: null, weight: 2 }], { mode: 'weight' });
    for (let i = 0; i < 9; i++) assert.equal((await f.request()).status, 200);
    assert.equal(records.filter(record => record.slot === 'a').length, 3); assert.equal(records.filter(record => record.slot === 'b').length, 6);
  });
  await check('Two alternating suppliers rotate both of their own keys instead of using only one', async f => {
    const a = f.provider('a', { keys: 2 }), b = f.provider('b', { keys: 2 }); await f.group([a, b], { mode: 'rotate' });
    for (let i = 0; i < 4; i++) assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(r => r.key), ['Bearer fixture-a-0', 'Bearer fixture-b-0', 'Bearer fixture-a-1', 'Bearer fixture-b-1']);
  });
  await check('Zero-weight members receive no requests under the weight strategy', async f => {
    const a = f.provider('a'), b = f.provider('b');
    await f.group([{ providerId: a.id, model: null, weight: 0 }, { providerId: b.id, model: null, weight: 1 }], { mode: 'weight' });
    for (let i = 0; i < 3; i++) assert.equal((await f.request()).status, 200);
    assert(records.every(record => record.slot === 'b'));
  });
  await check('Disabled suppliers and disabled or cooling API keys are not called', async f => {
    const a = f.provider('a', { enabled: false }), b = f.provider('b', { apiKeys: [{ id: 'disabled', key: 'fixture-disabled', enabled: false, weight: 1 }] });
    const c = f.provider('c', { apiKeys: [{ id: 'cooling', key: 'fixture-cooling', enabled: true, weight: 1, cooldownUntil: new Date(Date.now() + 60000).toISOString() }] }), d = f.provider('d');
    await f.group([a, b, c, d]); assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['d']);
  });
  await check('Missing, disabled and empty explicit groups never fall through to wildcard providers', async f => {
    const a = f.provider('a', { models: [] }); await f.group([a], { enabled: false });
    for (const model of ['group/coding', 'group/missing', 'group/']) assert.equal((await f.request(model)).status, 400);
    assert.equal(records.length, 0);
  });
  await check('An explicitly removed member model is skipped instead of sent upstream', async f => {
    const a = f.provider('a'), b = f.provider('b'); const saved = await f.group([{ providerId: a.id, model: 'model-a', weight: 1 }, b]);
    f.store.saveProvider({ id: a.id, models: [{ id: 'replacement-a' }] }); assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['b']);
    await api.runAction(f.deps, 'group.save', { id: saved.id, enabled: false }); assert.equal((await f.request()).status, 400);
  });
  await check('HTTP failures switch suppliers within the group retry budget even when global retries are zero', async f => {
    const a = f.provider('a', { behavior: { status: 503 } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    const result = await f.request(); assert.equal(result.status, 200, result.text); assert.deepEqual(records.map(record => record.slot), ['a', 'b']);
    assert.equal(f.store.recentRequests(1)[0].attempts, 2);
  });
  await check('Retries zero sends exactly one request and preserves the upstream failure status', async f => {
    const a = f.provider('a', { behavior: { status: 503 } }), b = f.provider('b'); await f.group([a, b], { retries: 0 });
    assert.equal((await f.request()).status, 503); assert.deepEqual(records.map(record => record.slot), ['a']);
  });
  await check('Concurrent failovers rotate the next provider when each request reaches it', async f => {
    const barrier = Promise.withResolvers();
    const a = f.provider('a', { behavior: { status: async () => {
      if (records.filter(record => record.slot === 'a').length === 2) barrier.resolve();
      await barrier.promise; return 503;
    } } });
    const b = f.provider('b', { keys: 2 });
    await f.group([a, b], { retries: 1 });
    const results = await Promise.all([f.request(), f.request()]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.deepEqual(records.filter(record => record.slot === 'b').map(record => record.key).sort(), ['Bearer fixture-b-0', 'Bearer fixture-b-1']);
  });
  await check('Every extra key attempt consumes the configured budget and final failures identify the last supplier', async f => {
    const a = f.provider('a', { keys: 2, behavior: { status: 503 } }), b = f.provider('b', { behavior: { status: 502 } });
    const saved = await f.group([a, b], { retries: 1 }); assert.equal((await f.request()).status, 503); assert.deepEqual(records.map(record => record.slot), ['a', 'a']);
    records.length = 0; await api.runAction(f.deps, 'group.save', { id: saved.id, retries: 2 });
    assert.equal((await f.request()).status, 502); assert.deepEqual(records.map(record => record.slot), ['a', 'a', 'b']);
    const last = f.store.recentRequests(1)[0]; assert.equal(last.providerId, b.id); assert.equal(last.model, 'model-b'); assert.equal(last.attempts, 3);
  });
  await check('Key authentication failure switches keys then excludes the failed key on the next request', async f => {
    const a = f.provider('a', { keys: 2, behavior: { status: record => record.key.endsWith('-0') ? 401 : undefined } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.key), ['Bearer fixture-a-0', 'Bearer fixture-a-1']);
    assert.equal((await f.request()).status, 200); assert.equal(records.at(-1).key, 'Bearer fixture-a-1'); assert(records.every(record => record.slot === 'a'));
    assert(f.store.getProvider(a.id).apiKeys[0].cooldownUntil);
  });
  await check('Rate limits fail over and cooling suppliers stay excluded until cooldown expires', async f => {
    const a = f.provider('a', { behavior: { status: 429 } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    assert.equal((await f.request()).status, 200); assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['a', 'b', 'b']);
    f.gateway.router.resetCooldowns(); behaviors.set('a', {}); assert.equal((await f.request()).status, 200); assert.equal(records.at(-1).slot, 'a');
  });
  for (const code of [429, 401, 403]) await check('Shared HTTP ' + code + ' cooldown never sends a known model to a catalog-free provider', async f => {
    f.provider('declared', { models: [{ id: 'known' }, { id: 'other' }], behavior: { status: code, headers: { 'retry-after': '41' } } });
    f.provider('fallback', { models: [] });
    assert.equal((await f.request('known')).status, code);
    for (const model of ['known', 'other']) {
      const blocked = await f.request(model);
      assert.notEqual(blocked.status, 200);
      if (code === 429) {
        assert.equal(blocked.status, 429);
        const delay = Number(blocked.headers.get('retry-after')); assert(delay > 0 && delay <= 41);
      }
    }
    assert.deepEqual(records.map(r => r.slot), ['declared']);
    assert.equal((await f.request('genuinely-unknown')).status, 200);
    assert.equal((await f.request('fallback/known')).status, 200);
    assert.deepEqual(records.map(r => r.slot), ['declared', 'fallback', 'fallback']);
  });
  await check('Rate-limited declared providers still fail over to another declared match before a catch-all', async f => {
    f.provider('primary', { priority: 10, models: [{ id: 'known' }], behavior: { status: 429 } });
    f.provider('secondary', { priority: 1, models: [{ id: 'known' }] });
    f.provider('fallback', { priority: 100, models: [] });
    f.store.saveSettings({ maxRetries: 1 });
    for (let i = 0; i < 2; i++) {
      const reply = await f.request('known'); assert.equal(reply.status, 200); assert.equal(reply.headers.get('retry-after'), null);
    }
    assert.deepEqual(records.map(r => r.slot), ['primary', 'secondary', 'secondary']);
  });
  await check('A shared 429 applies even to already queued sibling candidates and late successful responses', async f => {
    const a = f.provider('a', { models: [{ id: 'one' }, { id: 'two' }], behavior: { status: r => r.model === 'one' ? 429 : 0 } });
    await f.group(a.models.map(m => ({ providerId: a.id, model: m.id, weight: 1 })), { retries: 1 });
    const outcome = await f.request();
    assert.equal(outcome.status, 429); assert.equal(outcome.headers.get('retry-after'), '30');
    assert.deepEqual(records.map(r => r.model), ['one']);
    f.gateway.router.markKeySuccess(a.id, a.apiKeys[0].id, a.apiKeys[0].key);
    assert.equal(f.gateway.router.resolveProviderModel(a.id, 'two').candidates.length, 0);
    assert(f.store.getProvider(a.id).apiKeys[0].cooldownUntil);
  });
  await check('A model cooldown applies only to the affected key, expires and ignores a replaced key’s delayed 429', async f => {
    const a = f.provider('a', { keys: 2, models: [{ id: 'one' }, { id: 'two' }] });
    const router = f.gateway.router;
    const available = model => router.resolveProviderModel(a.id, model).candidates.map(c => c.key.id);
    const candidate = router.resolveProviderModel(a.id, 'one').candidates[0];
    const clock = Date.now; let now = clock();
    try {
      Date.now = () => now;
      router.markModelRateLimit(candidate, 50); router.markModelRateLimit(candidate, 5);
      now += 10; assert.deepEqual(available('one'), ['a-1']); assert.deepEqual(available('two'), ['a-0', 'a-1']);
      now += 40; assert.deepEqual(available('one'), ['a-0', 'a-1']);
    } finally { Date.now = clock; }
    f.store.saveProvider({ id: a.id, apiKeys: [{ ...a.apiKeys[0], key: 'changed' }, a.apiKeys[1]] });
    router.markModelRateLimit(candidate, 50000);
    f.store.saveProvider({ id: a.id, apiKeys: a.apiKeys });
    assert.deepEqual(available('one'), ['a-0', 'a-1']);
  });
  await check('A named model 429 allows same-key fallback to a sibling and keeps only the original model cooling', async f => {
    const a = f.provider('a', { models: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }], behavior: {
      status: r => r.model === 'gpt-4o' ? 429 : 0, headers: { 'retry-after': '75' },
      error: { code: 'rate_limit_exceeded', message: 'Rate limit reached for gpt-4o in organization org-fixture on tokens per min (TPM).' },
    } });
    await f.group(a.models.map(m => ({ providerId: a.id, model: m.id, weight: 1 })), { retries: 1 });
    const reply = await f.request(); assert.equal(reply.status, 200); assert.equal(reply.headers.get('retry-after'), null);
    assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(r => r.model), ['gpt-4o', 'gpt-4o-mini', 'gpt-4o-mini']);
    assert.equal(f.store.getProvider(a.id).apiKeys[0].cooldownUntil, undefined);
    assert.equal(f.gateway.router.resolveProviderModel(a.id, 'gpt-4o').candidates.length, 0);
    const blocked = await f.request('gpt-4o');
    assert.equal(blocked.status, 429); assert(+blocked.headers.get('retry-after') > 0); assert.equal(records.length, 3);
    f.gateway.router.resetCooldowns(); behaviors.set('a', {});
    assert.equal((await f.request('gpt-4o')).status, 200);
  });
  await check('Concurrent sibling success cannot clear a model cooldown, and replacing the key allows the model again', async f => {
    let started, release;
    const waiting = new Promise(resolve => { started = resolve; }), finished = new Promise(resolve => { release = resolve; });
    const a = f.provider('a', { models: [{ id: 'slow' }, { id: 'limited' }], behavior: {
      status: async r => { if (r.model === 'limited') return 429; started(); await finished; return 0; },
      headers: { 'retry-after': '42' }, error: { message: 'Rate limit reached for limited.' },
    } });
    const slow = f.request('slow');
    await waiting;
    try {
      const denied = await f.request('limited');
      assert.equal(denied.status, 429); assert.equal(denied.headers.get('retry-after'), '42');
    } finally { release(); }
    assert.equal((await slow).status, 200);
    assert.equal((await f.request('limited')).status, 429); assert.equal(records.length, 2);
    assert.equal((await f.request('slow')).status, 200);
    f.store.saveProvider({ id: a.id, apiKeys: [{ ...a.apiKeys[0], key: 'replacement-fixture' }] });
    behaviors.set('a', {}); assert.equal((await f.request('limited')).status, 200);
    assert.equal(records.at(-1).key, 'Bearer replacement-fixture');
  });
  await check('Transport failure before an accepted response can switch suppliers', async f => {
    const a = f.provider('a', { behavior: { reset: true } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['a', 'b']);
  });
  await check('Exhausted transport failures record the same 502 returned to the client', async f => {
    const a = f.provider('a', { behavior: { reset: true } }); await f.group([a], { retries: 0 });
    assert.equal((await f.request()).status, 502);
    const last = f.store.recentRequests(1)[0];
    assert.equal(last.status, 502); assert.equal(last.providerId, a.id); assert.equal(last.attempts, 1);
  });
  await check('Usage strategy balances successful requests over the running gateway session', async f => {
    const a = f.provider('a'), b = f.provider('b'); await f.group([a, b], { mode: 'usage' });
    for (let i = 0; i < 4; i++) assert.equal((await f.request()).status, 200);
    assert.deepEqual(records.map(record => record.slot), ['a', 'b', 'a', 'b']);
  });
  await check('Quota strategy prefers lower peak reported utilization and places unknown quotas last', async f => {
    const a = f.provider('a', { quota: { windows: [{ label: 'day', usedPercent: 10 }, { label: 'month', usedPercent: 90 }] } });
    const b = f.provider('b', { quota: { windows: [{ label: 'day', usedPercent: 40 }] } }), c = f.provider('c', { priority: 999 });
    await f.group([c, a, b], { mode: 'pace' }); assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['b']);
  });
  await check('Health strategy remembers server failures and prefers a working supplier on the next request', async f => {
    const a = f.provider('a', { priority: 100, behavior: { status: 503 } }), b = f.provider('b', { priority: 1 }); await f.group([a, b], { mode: 'smart', retries: 1 });
    assert.equal((await f.request()).status, 200); assert.equal((await f.request()).status, 200); assert.deepEqual(records.map(record => record.slot), ['a', 'b', 'b']);
  });
  await check('Invalid accepted responses are not retried or counted as successful usage', async f => {
    const a = f.provider('a', { behavior: { invalidJson: true } }), b = f.provider('b'); await f.group([a, b], { mode: 'usage', retries: 1 });
    assert.equal((await f.request()).status, 502); assert.deepEqual(records.map(record => record.slot), ['a']);
    assert.equal(f.store.getProvider(a.id).apiKeys[0].lastUsedAt, undefined);
  });
  await check('Groups fail over across protocols and translate Anthropic requests to OpenAI responses', async f => {
    const a = f.provider('a', { format: 'anthropic', behavior: { status: 503 } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    const result = await f.request(undefined, { protocol: 'anthropic' }); assert.equal(result.status, 200, result.text); assert.equal(result.json.type, 'message');
    assert(result.json.content.some(item => item.text?.includes('来自 b'))); assert.deepEqual(records.map(record => record.slot), ['a', 'b']); assert.equal(records[1].model, 'model-b');
  });
  await check('Cross-protocol streamed failover returns real text and a completed client stream', async f => {
    const a = f.provider('a', { behavior: { status: 503 } }), b = f.provider('b', { format: 'anthropic' }); await f.group([a, b], { retries: 1 });
    const result = await f.request(undefined, { stream: true }); assert.equal(result.status, 200, result.text); assert(result.text.includes('来自 b')); assert(result.text.includes('[DONE]'));
    assert.deepEqual(records.map(record => record.slot), ['a', 'b']); assert.equal(f.store.recentRequests(1)[0].attempts, 2);
  });
  await check('A stream that already emitted text is never retried or marked successful', async f => {
    const a = f.provider('a', { behavior: { truncated: true } }), b = f.provider('b'); await f.group([a, b], { retries: 1 });
    const result = await f.request(undefined, { stream: true }); assert.equal(result.status, 200); assert(result.text.includes('来自 a')); assert.deepEqual(records.map(record => record.slot), ['a']);
    assert.equal(f.store.recentRequests(1)[0].status, 502); assert.equal(f.store.getProvider(a.id).apiKeys[0].lastUsedAt, undefined);
  });
  await check('Group alias routes a Responses client to Gemini using the correct upstream URL model', async f => {
    const a = f.provider('a', { format: 'gemini', models: [{ id: 'native-model:free' }] }); await f.group([a]);
    const result = await f.request(undefined, { protocol: 'openai-responses' }); assert.equal(result.status, 200, result.text); assert.equal(records[0].model, 'native-model:free');
    assert(result.json.output.some(item => item.content?.some(content => content.text?.includes('来自 a'))));
  });
  await check('Group billing uses the selected native model prices and supplier multiplier', async f => {
    const a = f.provider('a', { rateMultiplier: 2, models: [{ id: 'priced', inputPrice: 10, outputPrice: 20 }] }); await f.group([a]);
    assert.equal((await f.request()).status, 200); const usage = f.store.recentRequests(1)[0]; assert.equal(usage.costKnown, true); assert(Math.abs(usage.cost - 0.00048) < 1e-10);
    assert.equal(usage.model, 'priced'); assert.equal(usage.requestModel, 'group/coding');
  });
  await check('Group names cannot ambiguously select a duplicate name and invalid weights never reach storage', async f => {
    const a = f.provider('a'); await f.group([a]); const before = JSON.stringify(f.store.listGroups());
    await assert.rejects(() => f.group([a]), /名称|重名|存在/);
    for (const weight of [-1, 0.5, 1001]) await assert.rejects(() => f.group([{ providerId: a.id, model: null, weight }], { name: 'bad-' + String(weight) }), /权重/);
    assert.equal(JSON.stringify(f.store.listGroups()), before);
  });
  await check('Renames and imported backups cannot create duplicate aliases or shadow another group ID', async f => {
    const a = f.provider('a'), first = await f.group([a]), second = await f.group([a], { name: 'secondary' });
    const before = JSON.stringify(f.store.listGroups());
    await assert.rejects(() => api.runAction(f.deps, 'group.save', { id: second.id, name: ' CODING ' }), /名称/);
    await assert.rejects(() => f.group([a], { name: first.id }), /名称|ID/);
    const backup = f.store.exportAll(); backup.groups[1].name = 'coding'; assert.throws(() => f.store.importAll(backup), /名称/);
    for (const name of ['bad/name', 'bad?name', 'bad#name', 'bad\nname']) await assert.rejects(() => f.group([a], { name }), /名称/);
    assert.equal(JSON.stringify(f.store.listGroups()), before);
  });
  console.log(`Routing groups over real HTTP: ${passed} checks passed.`);
} finally {
  await active?.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
  if (priorHome === undefined) delete process.env.AURORA_CLIENT_HOME; else process.env.AURORA_CLIENT_HOME = priorHome;
  assert.equal(fs.realpathSync(path.dirname(root)), fs.realpathSync(os.tmpdir())); assert(path.basename(root).startsWith('yunqiao-routing-groups-')); fs.rmSync(root, { recursive: true, force: true });
}
