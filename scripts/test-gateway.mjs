/** Offline integration regressions. Uses temporary state and mock servers; no real credentials or client files. */
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aurora-gateway-test-'));
const bundle = path.join(scratch, 'core.cjs');
await build({ stdin: { contents: [
  'src/core/store/index.ts', 'src/core/gateway/server.ts', 'src/core/gateway/router.ts',
  'src/core/cloud.ts', 'src/core/plugins/masking.ts', 'src/core/plugins/middleware.ts', 'src/core/protocol/index.ts',
].map((file) => `export * from ${JSON.stringify(path.join(root, file).replaceAll('\\', '/'))};`).join('\n'),
  resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle });
const { AuroraStore, GatewayServer, Router, fetchCloudCatalog, validateCloudCatalog, importCloudProviders, applyMiddleware, parseClientRequest,
  encodeAnthropicRequest, createDecoder, createEncoder, buildUpstreamHttp, parseUpstreamJson, buildClientJson } = createRequire(import.meta.url)(bundle);
let checks = 0;
const check = (name, assertion) => { assertion(); checks++; console.log(`PASS ${name}`); };
let requests = [];
let catalogMode = 'valid';
const catalog = { version: 7, updatedAt: '2026-11-15T00:00:00Z', providers: [
  { key: 'mock-catalog', name: 'Test catalog', format: 'openai-chat', baseUrl: 'https://example.com/v1', models: [{ id: 'test-model' }] },
] };
const citedText = { type: 'output_text', text: 'Cited answer', annotations: [
  { type: 'url_citation', url: 'https://source.example', title: 'Source', start_index: 0, end_index: 5 },
], vendor_extension: 'keep' };
const refusal = { type: 'refusal', refusal: 'Unrelated content part' };
const upstream = http.createServer(async (req, res) => {
  if (req.url === '/catalog') {
    res.writeHead(catalogMode === 'offline' ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(catalogMode === 'invalid' ? { ...catalog, providers: [{ ...catalog.providers[0], format: 'execute-js' }] } : catalog));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  requests.push({ body, key: req.headers.authorization });
  if (body.model === 'document-fixture' && ['/v1/messages', '/v1/chat/completions'].includes(req.url)) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/messages'
      ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' }
      : { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
    return;
  }
  if (req.url.startsWith('/v1beta/models/') && req.url.endsWith(':generateContent')) {
    // A strict generateContent endpoint checks the first tool call of the current turn.
    const latest = body.contents.at(-1);
    const callStep = body.contents.at(-2)?.parts?.find(part => part.functionCall);
    res.setHeader('content-type', 'application/json');
    const badEnum = body.tools?.flatMap(tool => tool.functionDeclarations ?? [])
      .some(tool => tool.parameters?.properties?.level?.enum?.some(value => typeof value !== 'string'));
    if (badEnum) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: 'parameters.properties.level.enum[0]: expected TYPE_STRING' } }));
    } else if (latest?.parts?.some(part => part.functionResponse) && !callStep?.thoughtSignature) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: 'Current tool call is missing a thought signature' } }));
    } else {
      res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }));
    }
    return;
  }
  if (body.model === 'header-error' || body.model === 'header-stream-error') {
    const message = ['Rejected', req.headers.authorization, String(req.headers.authorization).replace(/^Bearer\s+/i, ''),
      req.headers['x-vendor-secret'], req.headers['x-custom-auth'], String(req.headers['x-custom-auth']).replace(/^Basic\s+/i, ''), req.headers['x-short']].join(' ');
    if (body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(`data: ${JSON.stringify({ error: { message } })}\n\n`); }
    else { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message } })); }
    return;
  }
  if (req.headers.authorization === 'Bearer mock-bad-key') {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Rejected mock-bad-key' } }));
    return;
  }
  if (body.model === 'custom-wrapper-valid' || body.model === 'custom-wrapper-invalid') {
    const args = body.model === 'custom-wrapper-valid' ? JSON.stringify({ input: 'patch\n"原文"' }) : '{"input":"private-fragment';
    const tool = { id: 'call-chat', type: 'function', function: { name: 'apply_patch', arguments: args } };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (call, finish_reason) => res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason }] }) + '\n\n');
      send({ ...tool, index: 0, function: { ...tool.function, arguments: args.slice(0, 5) } }, null);
      send({ index: 0, function: { arguments: args.slice(5) } }, 'tool_calls');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' }] }));
    }
    return;
  }
  if (body.model === 'tool-history') {
    const callIndex = body.messages.findIndex(message => message.tool_calls);
    const calls = body.messages[callIndex]?.tool_calls || [];
    const outputs = body.messages.slice(callIndex + 1, callIndex + 1 + calls.length);
    const byId = new Map(outputs.map(output => [output.tool_call_id, output.content]));
    if (calls.length !== 2 || outputs.length !== 2 || outputs.some(m => m.role !== 'tool') || byId.size !== 2 ||
        !calls.every(call => byId.get(call.id) === call.function.name)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Tool results must match their corresponding tool call IDs' } }));
      return;
    }
  }
  if (body.model === 'tool-images' || body.model === 'tool-text-only') {
    res.setHeader('content-type', 'application/json');
    if (body.messages.some(message => message.role === 'tool' && typeof message.content !== 'string')) {
      res.statusCode = 422;
      res.end(JSON.stringify({ error: { message: 'This Chat backend accepts only a string in tool.content' } }));
    } else {
      res.end(JSON.stringify({ id: 'chat', model: body.model, choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
    }
    return;
  }
  if (req.url === '/v1/responses') {
    const nativeResponse = { id: 'resp-native', status: 'completed', model: body.model,
      output: [{ id: 'ctc-native', type: 'custom_tool_call', call_id: 'call-native', name: 'apply_patch', input: '*** Begin Patch' },
        { id: 'rs-native', type: 'reasoning', encrypted_content: 'opaque-encrypted-state', summary: [] },
        { id: 'msg-native', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Plain answer' }, citedText, refusal] }],
      usage: { input_tokens: 4, output_tokens: 3 } };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { ...nativeResponse, status: 'in_progress', output: [] } })}\n\n`
        + 'event: response.vendor_extension\ndata: {"type":"response.vendor_extension","opaque":"preserve-this"}\n\n'
        + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: nativeResponse })}\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(nativeResponse));
    }
    return;
  }
  const text = body.messages?.at(-1)?.content || '中文片段🌏';
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`;
    const bytes = Buffer.from(sse);
    const split = Math.max(1, bytes.indexOf(Buffer.from('中')) + 1);
    res.write(bytes.subarray(0, split));
    setTimeout(() => {
      res.write(bytes.subarray(split));
      if (body.model !== 'truncated-model') res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":3}}\n\ndata: [DONE]\n\n');
      res.end();
    }, 5);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'mock', model: body.model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3 } }));
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
const store = new AuroraStore(path.join(scratch, 'state'));
store.providers.write([]);
store.saveSettings({ gatewayToken: 'test-gateway-secret', maskSecrets: true, logRequests: true, maxRetries: 3 });
const provider = store.saveProvider({ name: 'Mock', baseUrl: upstreamUrl + '/v1', format: 'openai-chat', enabled: true,
  apiKeys: [{ id: 'bad', label: 'bad', key: 'mock-bad-key', enabled: true, weight: 1 }, { id: 'good', label: 'good', key: 'mock-good-key', enabled: true, weight: 1 }],
  models: [{ id: 'test-model', capabilities: { tools: true } }, { id: 'truncated-model' }, { id: 'tool-history' }] });
const gateway = new GatewayServer({ store, actions: async (action, payload) => {
  if (action === 'state.get') return { settings: store.getSettings(), providers: store.listProviders(), plugins: [{ code: 'secret source' }] };
  if (action === 'cloud.catalog') return { ok: true, ...catalog };
  if (action === 'codex.flags') return { schema: [{ key: 'model_reasoning_effort', label: 'Reasoning effort' }], flags: {} };
  if (action === 'provider.save') return store.saveProvider(payload);
  return null;
} });
const status = await gateway.start('127.0.0.1', 0);
const gatewayUrl = `http://127.0.0.1:${status.port}`;
const call = (endpoint, options = {}) => fetch(gatewayUrl + endpoint, {
  ...options, headers: { authorization: 'Bearer test-gateway-secret', 'content-type': 'application/json', ...options.headers },
});
const post = (endpoint, body, headers = {}) => call(endpoint, { method: 'POST', body: JSON.stringify(body), headers });
const chat = (model = 'test-model', content = '中文片段🌏', stream = false) => ({ model, messages: [{ role: 'user', content }], stream });

try {
  let response = await fetch(gatewayUrl + '/health');
  check('health is public and contains no host configuration', () => assert.equal(response.status, 200));
  for (const endpoint of ['/v1/models', '/api/state', '/claude-desktop/v1/models', '/v1beta/models']) {
    response = await fetch(gatewayUrl + endpoint);
    check(`missing token rejected: ${endpoint}`, () => assert.equal(response.status, 401));
  }
  response = await post('/api/rpc', { action: 'state.get' }, { authorization: '' });
  check('RPC without token rejected', () => assert.equal(response.status, 401));
  response = await post('/api/rpc', { action: 'state.get' }, { origin: 'https://attacker.example' });
  check('foreign browser origin rejected', () => assert.equal(response.status, 403));
  response = await post('/api/rpc', { action: 'state.get' }, { origin: 'capacitor://localhost' });
  const state = await response.json();
  check('Capacitor origin and authenticated RPC work', () => assert.equal(response.status, 200));
  check('RPC never returns keys, gateway token or executable plugin source', () => {
    assert.equal(state.result.settings.gatewayToken, '');
    assert.equal(state.result.providers[0].apiKeys[0].key, '');
    assert.equal(state.result.providers[0].apiKeys[0].hasKey, true);
    assert.equal(state.result.plugins[0].code, '');
  });
  response = await post('/api/rpc', { action: 'cloud.catalog' });
  const publicCatalog = await response.json();
  check('RPC preserves public catalog keys used for UI identity and selection', () => {
    assert.equal(publicCatalog.result.providers[0].key, 'mock-catalog');
    assert.equal(publicCatalog.result.providers[0].hasKey, undefined);
  });
  response = await post('/api/rpc', { action: 'codex.flags' });
  const flagMetadata = await response.json();
  check('RPC preserves non-secret setting schema keys', () => assert.equal(flagMetadata.result.schema[0].key, 'model_reasoning_effort'));
  response = await post('/api/rpc', { action: 'inject.run', payload: {} });
  check('remote code execution action rejected', () => assert.equal(response.status, 403));
  for (const action of ['agent.lifecycle', 'agent.restart']) {
    response = await post('/api/rpc', { action, payload: { agentId: 'claude-desktop' } });
    check(`desktop client lifecycle is not exposed through gateway RPC: ${action}`, () => assert.equal(response.status, 403));
  }
  response = await post('/api/rpc', { action: 'provider.save', payload: { id: provider.id, enabled: true, apiKeys: [] } });
  check('remote toggle cannot overwrite stored keys', () => assert.ok((response.status === 200)));
  assert.ok((await response.json()).error);
  response = await post('/api/rpc', { action: 'provider.toggle', payload: { id: provider.id, enabled: true } });
  check('remote provider toggle preserves credentials', () => assert.equal(store.getProvider(provider.id).apiKeys[1].key, 'mock-good-key'));

  response = await post('/v1/chat/completions', chat());
  const first = await response.json();
  check('401 fails over to another key within the same provider', () => {
    assert.equal(response.status, 200); assert.equal(requests[0].key, 'Bearer mock-bad-key'); assert.equal(requests[1].key, 'Bearer mock-good-key');
  });
  check('chat response contains Chinese without corruption', () => assert.equal(first.choices[0].message.content, '中文片段🌏'));
  const histories = [
    ['/v1/responses', { input: [
      { type: 'function_call', call_id: 'exec_command:51', name: 'first', arguments: '{}' },
      { type: 'function_call', call_id: 'call_existing', name: 'second', arguments: '{}' },
      { role: 'user', content: 'First follow-up' },
      { type: 'function_call_output', call_id: 'call_existing', output: 'second' },
      { role: 'user', content: 'Second follow-up' },
      { type: 'function_call_output', call_id: 'exec_command:51', output: 'first' },
    ] }],
    ['/v1/messages', { max_tokens: 64, messages: [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'toolu_1', name: 'first', input: {} },
        { type: 'tool_use', id: 'toolu_2', name: 'second', input: {} },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'second' },
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'first' },
      ] },
    ] }],
  ];
  for (const [endpoint, history] of histories) {
    response = await post(endpoint, { model: 'tool-history', ...history });
    const reply = await response.text();
    check(`Chat upstream accepts paired parallel tool results from ${endpoint}`, () => {
      assert.equal(response.status, 200, reply);
      const calls = requests.at(-1).body.messages[0].tool_calls;
      assert(calls.every(call => call.id.startsWith('call_')));
      if (endpoint === '/v1/responses') {
        assert.equal(calls[1].id, 'call_existing');
        const messages = requests.at(-1).body.messages;
        assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user', 'user']);
        assert.deepEqual(messages.slice(1).map(m => m.content), ['second', 'first', 'First follow-up', 'Second follow-up']);
      }
    });
  }
  check('Responses to Chat leaves incomplete, duplicate and cross-turn results in place', () => {
    const tool = id => ({ type: 'function_call', call_id: id, name: 'lookup', arguments: '{}' });
    const result = id => ({ type: 'function_call_output', call_id: id, output: id });
    const user = { role: 'user', content: 'follow-up' };
    const assistant = { role: 'assistant', content: 'next turn' };
    for (const [input, roles] of [
      [[tool('call_a'), tool('call_b'), user, result('call_b')], ['assistant', 'user', 'tool']],
      [[tool('call_a'), user, result('call_a'), result('call_a')], ['assistant', 'user', 'tool', 'tool']],
      [[tool('call_a'), tool('call_a'), user, result('call_a'), result('call_a')], ['assistant', 'user', 'tool', 'tool']],
      [[tool('call_a'), user, result('call_unrelated')], ['assistant', 'user', 'tool']],
      [[tool('call_a'), user, assistant, result('call_a')], ['assistant', 'user', 'assistant', 'tool']],
      [[tool('vendor:1'), user, assistant, result('vendor:1')], ['assistant', 'user', 'assistant', 'tool']],
      [[tool('call_a'), user, result('call_a'), tool('call_a'), user, result('call_a')], ['assistant', 'tool', 'user', 'assistant', 'tool', 'user']],
    ]) {
      const ir = parseClientRequest('openai-responses', { model: 'test', input });
      const target = { format: 'openai-chat', baseUrl: 'https://example.com', apiKey: '', model: 'test' };
      const encoded = JSON.parse(buildUpstreamHttp(ir, target, 'openai-responses').body).messages;
      assert.deepEqual(encoded.map(m => m.role), roles);
      assert.deepEqual(encoded.filter(m => m.role === 'tool').map(m => m.tool_call_id),
        input.filter(item => item.type === 'function_call_output').map(item => item.call_id));
    }
  });
  const router = new Router(store);
  check('cooling keys are not used again', () => assert.ok(router.resolveModel(`${provider.id}/test-model`).candidates.every((c) => c.key.id !== 'bad')));
  store.saveProvider({ id: provider.id, enabled: false });
  check('explicit disabled provider does not fall back', () => assert.equal(router.resolveModel(`${provider.id}/test-model`).candidates.length, 0));
  store.saveProvider({ id: provider.id, enabled: true });
  check('unknown model is not sent to unrelated configured providers', () => assert.equal(router.resolveModel('unknown-model').candidates.length, 0));

  {
    const future = new Date(Date.now() + 180_000).toUTCString();
    const limits = new Map([
      ['seconds', ['75', '75']], ['zero', ['0', '0']], ['date', [future, future]],
      ['missing', [undefined, '30']], ['negative', ['-1', '30']], ['fraction', ['1.5', '30']],
      ['expired', ['Sun, 06 Nov 1994 08:49:37 GMT', '30']], ['invalid', ['not-a-date', '30']],
      ['oversized', ['999999999999999999999', '3600']], ['distant', [new Date(Date.now() + 86_400_000).toUTCString(), '3600']],
    ]);
    const violation = (...models) => ({ '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
      violations: models.map(model => ({ quotaDimensions: { model } })) });
    const scopeCases = new Map([
      ['org/fast:1', [true, { message: 'Rate limit reached for model \x60org/fast:1\x60 in organization org_01 on tokens per day.' }]],
      ['gemini-3', [true, { status: 'RESOURCE_EXHAUSTED', details: [violation('models/gemini-3')] }]],
      ['explicit-scope', [true, { scope: 'model', model: 'explicit-scope' }]],
      ['scope-zero', [true, { code: 'model_rate_limit_exceeded' }, 429, 0]],
      ['mismatch', [false, { message: 'Rate limit reached for mismatch-large in organization org_01' }]],
      ['different-model', [false, { scope: 'model', model: 'not-the-requested-model' }]],
      ['uncertain', [false, { model: 'uncertain', code: 'rate_limit_exceeded', message: 'Too many requests' }]],
      ['mixed', [false, { details: [violation('mixed', undefined)] }]],
      ['org', [false, { message: 'This request would exceed the rate limit for your organization (org).' }]],
      ['account', [false, { scope: 'account', message: 'Rate limit reached for account.' }]],
      ['billing', [false, { code: 'insufficient_quota', message: 'Rate limit reached for billing.' }]],
      ['forbidden', [false, { scope: 'model' }, 403]],
      ['unauthorized', [false, { scope: 'model' }, 401]],
    ]);
    const limited = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model } = JSON.parse(Buffer.concat(chunks));
      if (scopeCases.has(model)) {
        const [, error, status = 429, delay = 37] = scopeCases.get(model);
        res.writeHead(status, { 'retry-after': String(delay) });
        return res.end(JSON.stringify({ error }));
      }
      if (req.headers.authorization === 'Bearer backup') {
        if (model === 'failover') return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
        res.writeHead(model === 'second-limit' ? 429 : 503, { 'retry-after': '17' });
      } else {
        const hint = limits.has(model) ? limits.get(model)[0] : '75';
        res.writeHead(429, hint === undefined ? {} : { 'retry-after': hint });
      }
      res.end(JSON.stringify({ error: { message: 'fixture limit' } }));
    });
    await new Promise(resolve => limited.listen(0, '127.0.0.1', resolve));
    try {
      for (const model of [...limits.keys(), 'failover', 'second-limit', 'second-error']) {
        const keys = limits.has(model) ? ['first'] : ['first', 'backup'];
        const fixture = store.saveProvider({ name: 'limit-' + model, format: 'openai-chat', enabled: true,
          baseUrl: 'http://127.0.0.1:' + limited.address().port + '/v1', models: [{ id: model }],
          apiKeys: keys.map(id => ({ id, key: id, enabled: true, weight: 1 })) });
        const requested = fixture.id + '/' + model;
        const start = Date.now();
        const reply = await post('/v1/chat/completions', chat(requested));
        await reply.text();
        const end = Date.now();
        const expected = limits.get(model)?.[1] ?? '75';
        const status = model === 'failover' ? 200 : model === 'second-error' ? 503 : 429;
        check('Retry-After and persisted per-key cooldown: ' + model, () => {
          assert.equal(reply.status, status);
          assert.equal(reply.headers.get('retry-after'), status !== 429 ? null : model === 'second-limit' ? '17' : expected);
          const until = Date.parse(store.getProvider(fixture.id).apiKeys[0].cooldownUntil);
          if (model === 'date') assert.ok(Math.abs(until - Date.parse(future)) <= end - start);
          else assert.ok(until >= start + Number(expected) * 1000 && until <= end + Number(expected) * 1000);
          const available = gateway.router.resolveModel(requested).candidates.map(c => c.key.id);
          assert.deepEqual(available, model === 'zero' ? ['first'] : model === 'failover' || model === 'second-error' ? ['backup'] : []);
        });
        store.deleteProvider(fixture.id);
      }
      for (const [model, [local, , status = 429, delay = 37]] of scopeCases) {
        const fixture = store.saveProvider({ name: 'scope-' + model, format: 'openai-chat', enabled: true,
          baseUrl: 'http://127.0.0.1:' + limited.address().port + '/v1', models: [{ id: model }, { id: 'sibling' }],
          apiKeys: [{ id: 'main', key: 'main', enabled: true, weight: 1 }] });
        const reply = await post('/v1/chat/completions', chat(fixture.id + '/' + model));
        await reply.text();
        check('Rate limit scope and exact upstream model: ' + model, () => {
          assert.equal(reply.status, status);
          assert.equal(reply.headers.get('retry-after'), status === 429 ? String(delay) : null);
          assert.equal(gateway.router.resolveModel(fixture.id + '/' + model).candidates.length, delay === 0 ? 1 : 0);
          assert.equal(gateway.router.resolveProviderModel(fixture.id, 'sibling').candidates.length, local ? 1 : 0);
          assert.equal(!!store.getProvider(fixture.id).apiKeys[0].cooldownUntil, !local);
        });
        store.deleteProvider(fixture.id);
      }
    } finally {
      limited.closeAllConnections();
      await new Promise(resolve => limited.close(resolve));
    }
  }

  const colonModel = 'org/model:1';
  const colonProvider = store.saveProvider({ name: 'Gemini colon route', enabled: true, format: 'openai-chat', baseUrl: upstreamUrl + '/v1',
    apiKeys: [{ id: 'colon-key', key: 'mock-colon-key', enabled: true, weight: 1 }], models: [{ id: colonModel }] });
  {
    const headers = { authorization: 'Bearer test-gateway-secret' };
    const catalog = await fetch(gatewayUrl + '/v1beta/models', { headers }).then(r => r.json());
    const found = await fetch(gatewayUrl + '/v1beta/models/' + encodeURIComponent(colonModel), { headers });
    const metadata = await found.json();
    const missing = await fetch(gatewayUrl + '/v1beta/models/absent', { headers });
    const error = await missing.json();
    check('Gemini GetModel returns one listed model by its encoded ID and reports missing models', () => {
      assert.equal(found.status, 200); assert.equal(metadata.name, 'models/' + colonModel);
      assert.deepEqual(metadata, catalog.models.find(m => m.name === metadata.name));
      assert.equal(missing.status, 404); assert.equal(error.error.status, 'NOT_FOUND');
    });
  }
  for (const encoded of [false, true]) {
    for (const stream of [false, true]) {
      const qualified = `${colonProvider.id}/${colonModel}`;
      const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
      response = await post(`/v1beta/models/${encoded ? encodeURIComponent(qualified) : qualified}:${action}`, { contents: [{ role: 'user', parts: [{ text: 'Verify colon model' }] }] });
      const body = await response.text();
      check(`Gemini ${encoded ? 'encoded' : 'native SDK'} ${stream ? 'streaming' : 'JSON'} URL preserves model namespace and colon`, () => {
        assert.equal(response.status, 200, body); assert.equal(requests.at(-1).body.model, colonModel);
        assert.equal(response.headers.get('x-aurora-model'), encodeURIComponent(colonModel)); assert(body.includes('Verify colon model'));
      });
    }
  }

  const headerSecrets = ['mock-custom-bearer-private', 'mock-vendor-header-private', 'bW9jay1jdXN0b20tcHJpdmF0ZTpwYXNzd29yZA=='];
  const headerProvider = store.saveProvider({ name: 'Header authentication', enabled: true, format: 'openai-chat', baseUrl: upstreamUrl + '/v1',
    apiKeys: [{ id: 'header-key', key: 'mock-header-provider-key', enabled: true, weight: 1 }],
    headers: { authorization: `Bearer ${headerSecrets[0]}`, 'x-vendor-secret': headerSecrets[1], 'x-custom-auth': `Basic ${headerSecrets[2]}`, 'x-short': 'abc' },
    models: [{ id: 'header-error' }, { id: 'header-stream-error' }] });
  for (const stream of [false, true]) {
    const model = stream ? 'header-stream-error' : 'header-error';
    response = await post('/v1/chat/completions', chat(`${headerProvider.id}/${model}`, 'test header authentication', stream));
    const wire = await response.text();
    const record = store.recentRequests().find(item => item.providerId === headerProvider.id && item.model === model);
    check(`custom authentication header errors are hidden from ${stream ? 'converted SSE' : 'HTTP'} responses and logs`, () => {
      assert.equal(response.status, stream ? 200 : 400); assert(record?.error);
      for (const output of [wire, record.error, ...(stream ? [] : [gateway.getStatus().lastError])]) {
        for (const secret of headerSecrets) assert.equal(output.includes(secret), false, 'A custom header credential escaped');
        assert(output.includes('[已隐藏密钥]')); assert(output.includes('abc'), 'Short strings should retain the existing redaction policy');
      }
    });
  }

  response = await post('/v1/chat/completions', chat('test-model', '中文片段🌏', true));
  const streamed = await response.text();
  check('SSE preserves UTF-8 split inside a Chinese character', () => assert.ok(streamed.includes('中文片段🌏') && !streamed.includes('�')));
  response = await post('/v1beta/models/test-model:streamGenerateContent', { contents: [{ role: 'user', parts: [{ text: '中文片段🌏' }] }] });
  check('Gemini streaming mode derives from endpoint', () => assert.ok(response.headers.get('content-type').includes('text/event-stream')));
  await response.text();
  response = await post('/v1/chat/completions', chat('truncated-model', '中文', true));
  const truncated = await response.text();
  check('truncated stream returns an error, not a fake completion', () => assert.ok(truncated.includes('upstream_error') && !truncated.includes('[DONE]')));

  const privateText = '-----BEGIN PRIVATE KEY-----\nABCDEF\n-----END PRIVATE KEY-----';
  response = await post('/v1/chat/completions', chat('test-model', privateText));
  check('multiline masked content is restored before JSON serialization', () => assert.equal((requests.at(-1).body.messages.at(-1).content).includes('PRIVATE KEY'), false));
  const restored = await response.json();
  check('masked JSON response remains valid', () => assert.equal(restored.choices[0].message.content, privateText));

  store.savePlugin({ id: 'word-guard', name: 'Guard', builtin: true, enabled: true, options: { words: ['do-not-send'], action: 'block' } });
  const before = requests.length;
  response = await post('/v1/chat/completions', chat('test-model', 'do-not-send'));
  check('guard blocks before upstream transmission', () => { assert.equal(response.status, 403); assert.equal(requests.length, before); });
  const loopPlugin = store.savePlugin({ name: 'Loop', enabled: true, code: 'function onRequest(){ while(true){} }' });
  const started = Date.now();
  const middleware = applyMiddleware(store, parseClientRequest('openai-chat', chat()), { agent: 'test', protocol: 'openai-chat', requestId: 't' });
  check('custom plugin infinite loops have a bounded execution time', () => { assert.ok(Date.now() - started < 3000); assert.ok(middleware.notes.some((n) => n.includes('timed out')), JSON.stringify(middleware.notes)); });
  store.savePlugin({ id: loopPlugin.id, enabled: false });
  store.savePlugin({ id: 'word-guard', enabled: false });

  const desktopCatalog = [
    { id: 'test-model' }, { id: 'claude-sonnet-4-6' }, { id: 'anthropic/claude-haiku-4-5', displayName: 'Haiku' },
    { id: 'claude-fable-5' }, { id: 'claude-opus-4-5' },
  ];
  store.saveProvider({ id: provider.id, models: desktopCatalog });
  store.saveAgent({ id: 'claude-desktop', connected: true, providerId: provider.id, model: 'claude-fable-5', modelMap: { sonnet: 'test-model' } });
  response = await call('/claude-desktop/v1/models');
  const discovered = await response.json();
  check('Claude Desktop discovery includes each actual model, with the selected default first', () => {
    assert.equal(response.status, 200);
    assert.deepEqual(discovered.data.map(m => m.id), ['claude-fable-5', 'claude-sonnet-4-6', 'anthropic/claude-haiku-4-5', 'claude-opus-4-5']);
    assert.equal(discovered.data[2].display_name, 'Haiku (anthropic/claude-haiku-4-5)');
  });
  for (const entry of discovered.data) {
    const info = await call('/claude-desktop/v1/models/' + encodeURIComponent(entry.id));
    assert.equal(info.status, 200);
    assert.deepEqual(await info.json(), entry);
    const sent = await post('/claude-desktop/v1/messages', { model: entry.id, max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(sent.status, 200);
    assert.equal(requests.at(-1).body.model, entry.id);
  }
  // A provider resync can change catalog order without changing any existing conversation route.
  store.saveProvider({ id: provider.id, models: [...desktopCatalog].reverse() });
  const refreshed = await (await call('/claude-desktop/v1/models')).json();
  assert.deepEqual(Object.fromEntries(refreshed.data.map(m => [m.id, m.display_name])), Object.fromEntries(discovered.data.map(m => [m.id, m.display_name])));
  const countBeforeUnknown = requests.length;
  response = await post('/claude-desktop/v1/messages', { model: 'test-model', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] });
  check('Claude Desktop refuses an undeclared model before sending upstream', () => { assert.equal(response.status, 400); assert.equal(requests.length, countBeforeUnknown); });
  response = await post('/claude-desktop/v1/messages', { model: 'claude-sonnet-aurora', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] });
  const desktop = await response.json();
  check('Claude Desktop aliases route to selected provider and model', () => { assert.equal(response.status, 200); assert.equal(requests.at(-1).body.model, 'test-model'); assert.equal(desktop.model, 'claude-sonnet-aurora'); });
  store.saveProvider({ id: provider.id, models: provider.models });

  const fresh = await fetchCloudCatalog(upstreamUrl + '/catalog', store);
  check('remote catalog validates and caches', () => { assert.equal(fresh.source, 'remote'); assert.equal(fresh.providers.length, 1); });
  catalogMode = 'offline';
  const cached = await fetchCloudCatalog(upstreamUrl + '/catalog', store);
  check('offline catalog uses last known valid data with an explicit warning', () => { assert.equal(cached.source, 'cache'); assert.ok(cached.warning); });
  catalogMode = 'invalid';
  const invalid = await fetchCloudCatalog(upstreamUrl + '/catalog', store);
  check('invalid remote catalog does not replace trusted cache', () => assert.equal(invalid.providers[0].format, 'openai-chat'));
  check('non-HTTP provider addresses are rejected', () => assert.throws(() => validateCloudCatalog({ ...catalog, providers: [{ ...catalog.providers[0], baseUrl: 'file:///secret' }] })));
  store.saveProvider({ name: 'Test catalog', baseUrl: 'https://other.example/v1', apiKeys: [{ id: 'local', key: 'keep-this', label: '', weight: 1, enabled: true }] });
  const imported = importCloudProviders(store, catalog.providers);
  check('same name from another endpoint cannot overwrite local provider', () => assert.equal(imported.added, 1));
  check('Azure and OpenAI relay templates import separately and reimport by their own preset IDs', () => {
    const templates = ['azure-openai', 'relay-openai'].map(key => ({
      key, name: key, format: 'openai-chat', baseUrl: '', customBaseUrl: true, models: [],
    }));
    const first = importCloudProviders(store, templates);
    assert.equal(first.added, 2); assert.equal(first.merged, 0);
    const [azure, relay] = first.providers;
    store.saveProvider({ id: relay.id, baseUrl: 'https://fixture.example/v1', models: [{ id: 'local' }] });
    const again = importCloudProviders(store, templates.toReversed().map(item => ({ ...item, models: [{ id: item.key }] })));
    assert.equal(again.added, 0); assert.equal(again.merged, 2);
    assert.deepEqual(again.providers.map(p => p.id), [relay.id, azure.id]);
    assert.deepEqual(store.getProvider(relay.id).models.map(m => m.id), ['local', 'relay-openai']);
    assert.equal(store.getProvider(relay.id).baseUrl, 'https://fixture.example/v1');
    assert.deepEqual(store.getProvider(azure.id).models.map(m => m.id), ['azure-openai']);
  });

  const ir = parseClientRequest('openai-chat', chat());
  ir.messages = [{ role: 'assistant', blocks: [{ type: 'thinking', text: 'unsigned reasoning' }, { type: 'text', text: 'answer' }] }];
  const anthropic = encodeAnthropicRequest(ir, { model: 'claude' });
  check('gateway never forges Anthropic thinking signatures', () => assert.ok(!JSON.stringify(anthropic).includes('signature')));
  const encoder = createEncoder('anthropic', { requestId: 'test', model: 'claude', clientModel: 'claude', upstreamFormat: 'anthropic' });
  encoder.push({ type: 'thinking_delta', index: 0, text: 'reasoning' });
  const signatureEvent = encoder.push({ type: 'thinking_delta', index: 0, text: '', signature: 'authentic-signature' });
  check('native thinking signatures are preserved', () => assert.ok(signatureEvent.includes('authentic-signature')));

  const eventsFrom = (text) => text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  check('Chat history, JSON and stream conversion retain the first available text summary', () => {
    const ctx = { requestId: 'copilot', model: 'fixture', clientModel: 'fixture' };
    for (const [fields, expected] of [
      [{ reasoning_text: 'Copilot summary', reasoning_opaque: 'opaque-fixture' }, 'Copilot summary'],
      [{ reasoning_content: 'primary', reasoning: 'legacy', reasoning_text: 'fallback' }, 'primary'],
      [{ reasoning_content: '', reasoning: 'legacy', reasoning_text: 'fallback' }, 'legacy'],
      [{ reasoning_text: { data: 'invalid' }, reasoning_opaque: 'opaque-fixture' }, undefined],
    ]) {
      const message = { role: 'assistant', content: 'Answer', ...fields };
      const history = parseClientRequest('openai-chat', { messages: [message] }).messages[0].blocks;
      assert.deepEqual(history.filter(b => b.type === 'thinking').map(b => b.text), expected ? [expected] : []);
      const result = parseUpstreamJson('openai-chat', { choices: [{ message, finish_reason: 'stop' }] });
      const encoded = buildClientJson('openai-chat', result, ctx).choices[0].message;
      assert.equal(encoded.reasoning_content, expected);
      assert.equal(encoded.content, 'Answer');
      const delta = createDecoder('openai-chat').decode({ data: JSON.stringify({ choices: [{ delta: message }] }) });
      const encoder = createEncoder('openai-chat', ctx);
      const chunks = eventsFrom(delta.map(event => encoder.push(event)).join('')).map(frame => frame.choices[0].delta);
      assert.deepEqual(chunks.flatMap(d => d.reasoning_content ? [d.reasoning_content] : []), expected ? [expected] : []);
      assert.equal(chunks.at(-1).content, 'Answer');
    }
  });
  check('Chat and Responses clients receive cache-inclusive input and preserve split usage counters', () => {
    for (const target of ['openai-chat', 'openai-responses']) {
      for (const source of ['anthropic', 'openai-chat', 'openai-responses']) {
        const ctx = { requestId: 'usage', model: 'fixture', clientModel: 'fixture', upstreamFormat: source };
        // OpenAI input already includes its cache. Anthropic's ordinary input excludes reads and writes.
        const inputTokens = source === 'anthropic' ? 10 : 100;
        const usage = { inputTokens, outputTokens: 3, cacheReadTokens: 70, cacheWriteTokens: 20 };
        const expected = target === 'openai-chat'
          ? { prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 70 } }
          : { input_tokens: 100, output_tokens: 3, input_tokens_details: { cached_tokens: 70 } };
        Object.assign(expected, { total_tokens: 103, cache_creation_input_tokens: 20 });
        const json = buildClientJson(target, { id: 'usage', model: 'fixture', blocks: [], stopReason: 'end_turn', usage }, ctx);
        assert.deepEqual(json.usage, expected);
        const encoder = createEncoder(target, ctx);
        for (const portion of [{ inputTokens, cacheReadTokens: 70, cacheWriteTokens: 20 },
          { inputTokens, outputTokens: 1 }, { outputTokens: 3 }]) {
          encoder.push({ type: 'usage', usage: portion });
        }
        encoder.push({ type: 'stop', stopReason: 'end_turn' });
        const last = eventsFrom(encoder.end().replace('data: [DONE]', '')).at(-1);
        assert.deepEqual(target === 'openai-chat' ? last.usage : last.response.usage, expected);
      }
    }
  });
  check('Responses to Chat streams each lookup once and completes missing arguments per call', () => {
    const decoder = createDecoder('openai-responses');
    const encoder = createEncoder('openai-chat', { requestId: 'lookup-test', model: 'model', clientModel: 'model' });
    const lookup = (id, term) => ({ type: 'function_call', id, call_id: 'call-' + id, name: 'lookup', arguments: JSON.stringify({ term }) });
    const first = lookup('one', 'alpha'), second = lookup('two', 'beta'), third = lookup('three', 'gamma');
    const custom = { type: 'custom_tool_call', id: 'four', call_id: 'call-four', name: 'lookup_text', input: 'delta' };
    let wire = '';
    function send(event) {
      const chunks = decoder.decode({ event: event.type, data: JSON.stringify(event) }).map(part => encoder.push(part)).join('');
      wire += chunks;
      return chunks;
    }
    send({ type: 'response.output_item.added', output_index: 0, item: { ...first, arguments: '' } });
    send({ type: 'response.output_item.added', output_index: 1, item: { ...second, arguments: '' } });
    // Interleave references by item ID and output index, and check the first arguments arrive before completion.
    const live = send({ type: 'response.function_call_arguments.delta', output_index: 1, delta: second.arguments });
    assert.equal(eventsFrom(live)[0].choices[0].delta.tool_calls[0].function.arguments, second.arguments);
    send({ type: 'response.function_call_arguments.delta', item_id: first.id, delta: '{"term":' });
    send({ type: 'response.function_call_arguments.done', output_index: 0, arguments: first.arguments });
    send({ type: 'response.output_item.done', output_index: 1, item: second });
    // One call arrives only in response.completed. Another sends arguments before its header.
    send({ type: 'response.custom_tool_call_input.done', output_index: 3, input: custom.input });
    send({ type: 'response.output_item.done', output_index: 3, item: custom });
    send({ type: 'response.completed', response: { output: [first, second, third, custom] } });
    const choices = eventsFrom((wire + encoder.end()).replace('data: [DONE]', '')).flatMap(chunk => chunk.choices);
    const calls = choices.flatMap(choice => choice.delta.tool_calls ?? []);
    assert.deepEqual(calls.filter(call => call.id).map(call => call.id), [first.call_id, second.call_id, custom.call_id, third.call_id]);
    for (const item of [first, second, third, custom]) {
      const header = calls.find(call => call.id === item.call_id);
      assert.equal(header.function.name, item.name);
      assert.equal(calls.filter(call => call.index === header.index).map(call => call.function.arguments).join(''), item.arguments ?? item.input);
    }
    assert.equal(choices.at(-1).finish_reason, 'tool_calls');
  });
  check('Responses final-only messages reach Chat in order around tools, without reasoning or refusal text', () => {
    const decoder = createDecoder('openai-responses');
    const encoder = createEncoder('openai-chat', { requestId: 'final-text', model: 'model', clientModel: 'model', upstreamFormat: 'openai-responses' });
    const output = [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hidden' }] },
      { type: 'message', id: 'first', content: [{ type: 'output_text', text: '先查' }, { type: 'refusal', text: 'hidden' }] },
      { type: 'function_call', id: 'item', call_id: 'lookup1', name: 'lookup', arguments: '{}' },
      { type: 'function_call', status: 'incomplete', call_id: 'broken', name: 'lookup', arguments: '{' },
      { type: 'message', id: 'second', content: [{ type: 'output_text', text: '再答' }, { type: 'output_text', text: '。' }] },
    ];
    const events = decoder.decode({ data: JSON.stringify({ type: 'response.completed', response: { output } }) });
    assert.deepEqual(events.map(e => e.type), ['text_delta', 'tool_start', 'tool_delta', 'text_delta', 'text_delta', 'stop']);
    const wire = events.map(e => encoder.push(e)).join('') + encoder.end();
    const choices = eventsFrom(wire.replace('data: [DONE]', '')).flatMap(chunk => chunk.choices);
    assert.equal(choices.map(c => c.delta.content).join(''), '先查再答。');
    assert.equal(choices.at(-1).finish_reason, 'tool_calls');
  });
  check('Responses reconciles text snapshots per message and content index, with live deltas forwarded immediately', () => {
    const decoder = createDecoder('openai-responses');
    const send = event => decoder.decode({ data: JSON.stringify(event) });
    const part = text => ({ type: 'output_text', text });
    const item = (id, ...texts) => ({ type: 'message', id, content: texts.map(part) });
    send({ type: 'response.output_item.added', output_index: 0, item: item('one') });
    const live = send({ type: 'response.output_text.delta', item_id: 'one', content_index: 0, delta: '前' });
    assert.equal(live[0].text, '前');
    const updates = [
      ...send({ type: 'response.output_text.done', output_index: 0, content_index: 0, text: '前半' }),
      ...send({ type: 'response.content_part.done', item_id: 'one', content_index: 0, part: part('前半段') }),
      ...send({ type: 'response.output_item.done', output_index: 0, item: item('one', '前半段', '前') }),
      ...send({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: '前' }),
      ...send({ type: 'response.completed', response: { output: [item('one', '前半段', '前后'), item('two', '前文')] } }),
    ];
    const text = updates.filter(e => e.type === 'text_delta');
    assert.deepEqual(text.map(e => e.text), ['半', '段', '前', '前', '后', '文']);
    const [first, second, third] = [live[0].index, text[2].index, text[3].index];
    assert.equal(new Set([first, second, third]).size, 3);
    assert.deepEqual(text.map(e => e.index), [first, first, second, third, second, third]);
    assert.equal(updates.at(-1).stopReason, 'end_turn');
  });
  check('Responses incomplete recovers partial text without replaying changed snapshots or executing truncated calls', () => {
    const decoder = createDecoder('openai-responses');
    decoder.decode({ data: JSON.stringify({ type: 'response.output_text.delta', delta: 'live' }) });
    const events = decoder.decode({ data: JSON.stringify({ type: 'response.incomplete', response: { output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text: 'changed' }, { type: 'output_text', text: ' tail' }] },
      { type: 'function_call', call_id: 'partial', name: 'lookup', arguments: '{' },
    ] } }) });
    assert.deepEqual(events.map(e => e.type), ['text_delta', 'stop']);
    assert.equal(events[0].text, ' tail');
    assert.equal(events[1].stopReason, 'max_tokens');
  });
  const responsesEncoder = createEncoder('openai-responses', { requestId: 'resp-test', model: 'model', clientModel: 'model' });
  let responseEvents = responsesEncoder.push({ type: 'start', id: 'upstream', model: 'model' });
  responseEvents += responsesEncoder.push({ type: 'start', id: 'duplicate', model: 'model' });
  responseEvents += responsesEncoder.push({ type: 'tool_start', index: 1, id: 'call-123', name: 'read_file' });
  responseEvents += responsesEncoder.push({ type: 'tool_delta', index: 1, json: '{"path":' });
  responseEvents += responsesEncoder.push({ type: 'tool_delta', index: 1, json: '"文件.txt"}' });
  responseEvents += responsesEncoder.end();
  const responseData = eventsFrom(responseEvents);
  check('Responses sends exactly one creation event', () => assert.equal(responseData.filter((item) => item.type === 'response.created').length, 1));
  const completedTool = responseData.find((item) => item.type === 'response.completed').response.output[0];
  check('Responses final tool output preserves call_id/name/arguments', () => {
    assert.equal(completedTool.call_id, 'call-123'); assert.equal(completedTool.name, 'read_file');
    assert.deepEqual(JSON.parse(completedTool.arguments), { path: '文件.txt' }); assert.equal(completedTool.buf, undefined);
  });
  const geminiEncoder = createEncoder('gemini', { requestId: 'gem-test', model: 'model', clientModel: 'model' });
  let geminiEvents = geminiEncoder.push({ type: 'text_delta', index: 0, text: '只出现一次' });
  geminiEvents += geminiEncoder.push({ type: 'tool_start', index: 1, id: 'call-456', name: 'write_file', thoughtSignature: 'sig-stream' });
  geminiEvents += geminiEncoder.push({ type: 'tool_delta', index: 1, json: '{"text":"中' });
  geminiEvents += geminiEncoder.push({ type: 'tool_delta', index: 1, json: '文"}' });
  geminiEvents += geminiEncoder.end();
  const geminiData = eventsFrom(geminiEvents);
  check('Gemini stream does not repeat accumulated text at completion', () => assert.equal(geminiData.flatMap((item) => item.candidates[0].content.parts).map((part) => part.text || '').join(''), '只出现一次'));
  check('Gemini stream assembles fragmented tool arguments', () => assert.deepEqual(geminiData.at(-1).candidates[0].content.parts[0].functionCall.args, { text: '中文' }));
  check('Gemini stream preserves tool thought signatures at completion', () => assert.equal(geminiData.at(-1).candidates[0].content.parts[0].thoughtSignature, 'sig-stream'));
  const geminiThinking = parseUpstreamJson('gemini', { candidates: [{ content: { parts: [{ text: 'private reasoning', thought: true }, { text: 'visible answer' }] }, finishReason: 'STOP' }] });
  check('Gemini non-streaming parser distinguishes thoughts from final answer text', () => assert.deepEqual(geminiThinking.blocks, [{ type: 'thinking', text: 'private reasoning' }, { type: 'text', text: 'visible answer' }]));
  check('Gemini thought-only conversions never fabricate final answer text', () => {
    for (const protocol of ['anthropic', 'openai-responses', 'openai-chat', 'gemini']) {
      const context = { requestId: 'gemini-thought-test', model: 'model', clientModel: 'model', upstreamFormat: 'gemini' };
      const onlyThoughts = { ...geminiThinking, blocks: geminiThinking.blocks.filter(block => block.type === 'thinking') };
      const parsed = parseUpstreamJson(protocol, buildClientJson(protocol, onlyThoughts, context));
      assert.equal(parsed.blocks.some(block => block.type === 'text' && block.text.trim()), false, protocol);
      const answered = parseUpstreamJson(protocol, buildClientJson(protocol, geminiThinking, context));
      assert.deepEqual(answered.blocks.filter(block => block.type === 'text'), [{ type: 'text', text: 'visible answer' }], protocol);
    }
  });
  for (const protocol of ['anthropic', 'openai-chat', 'openai-responses', 'gemini']) {
    const errorEncoder = createEncoder(protocol, { requestId: 'error', model: 'model', clientModel: 'model' });
    check(`${protocol} exposes upstream stream errors`, () => assert.ok(errorEncoder.push({ type: 'error', message: 'visible-error' }).includes('visible-error')));
  }
  const requiredTool = parseClientRequest('openai-chat', { ...chat(), tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }], tool_choice: 'required' });
  for (const format of ['openai-responses', 'gemini']) {
    const request = JSON.parse(buildUpstreamHttp(requiredTool, { format, baseUrl: 'https://example.com', apiKey: 'mock', model: 'test' }, 'openai-chat').body);
    check(`${format} retains required tool choice`, () => assert.equal(format === 'gemini' ? request.toolConfig.functionCallingConfig.mode : request.tool_choice, format === 'gemini' ? 'ANY' : 'required'));
  }

  check('Gemini Native uses the AI Studio API version and keeps relay prefixes without rewriting Chat URLs', () => {
    const url = (baseUrl, format, stream = false) => buildUpstreamHttp({ ...requiredTool, stream },
      { format, baseUrl, apiKey: '', model: 'test' }, 'openai-chat').url;
    for (const origin of ['https://generativelanguage.googleapis.com', 'https://proxy.example/google']) {
      const base = origin + '/v1beta/openai/v1/';
      assert.equal(url(base, 'gemini'), origin + '/v1beta/models/test:generateContent');
      assert.equal(url(base, 'gemini', true), origin + '/v1beta/models/test:streamGenerateContent?alt=sse');
      assert.equal(url(origin + '/v1beta/openai', 'gemini'), origin + '/v1beta/models/test:generateContent');
      assert.equal(url(base, 'openai-chat'), origin + '/v1beta/openai/v1/chat/completions');
      assert.equal(url(base, 'openai-responses'), origin + '/v1beta/openai/v1/responses');
    }
    assert.equal(url(upstreamUrl + '/openai/v1', 'gemini'), upstreamUrl + '/openai/v1/models/test:generateContent');
    assert.equal(url('http://v1beta/openai/v1', 'gemini'), 'http://v1beta/openai/v1/models/test:generateContent');
  });

  {
    const update = effort => ({ type: 'configuration_update', reasoning: { effort } });
    const message = { role: 'user', content: 'hello' };
    const fixture = { model: 'test-model', reasoning: { effort: 'medium', summary: 'auto' }, input: [update('high'), message] };
    const parse = input => parseClientRequest('openai-responses', { ...fixture, input });
    check('Codex takes the latest valid session effort, ignoring unrelated items and malformed changes', () => {
      for (const [input, expected] of [
        ['hello', 'medium'], [[message], 'medium'], [[update('high'), update('medium')], 'medium'],
        [[update('high'), update(' LOW '), update(''), update('  '), update(7), update('invalid'), null], 'low'],
        [[{ ...message, reasoning: { effort: 'high' } }], 'medium'],
      ]) assert.equal(parse(input).reasoning, expected);
      for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
        const ir = parseClientRequest('openai-responses', { input: [update(effort), message] });
        assert.equal(ir.reasoning, effort);
        assert.equal(ir.messages.length, 1);
        const encoded = buildUpstreamHttp(ir, { format: 'openai-chat', baseUrl: upstreamUrl, apiKey: '', model: 'test' }, 'openai-responses');
        assert.equal(JSON.parse(encoded.body).reasoning_effort, effort);
      }
    });
    check('Codex disabling reasoning cannot enable thinking on a converted request', () => {
      const encoded = (effort, format, maxTokens = 32768) => JSON.parse(buildUpstreamHttp(parse([update(effort), message]),
        { format, baseUrl: upstreamUrl, apiKey: '', model: 'test', maxTokens, thinkingField: 'enable_thinking' }, 'openai-responses').body);
      assert.equal(encoded('none', 'openai-chat').enable_thinking, false);
      assert.equal(encoded('high', 'openai-chat').enable_thinking, true);
      assert.equal(encoded('none', 'anthropic').thinking, undefined);
      assert.equal(encoded('minimal', 'anthropic').thinking.budget_tokens, 1024);
      assert.equal(encoded('high', 'anthropic').thinking.budget_tokens, 16384);
      assert.equal(encoded('high', 'anthropic', 1024).thinking, undefined);
      assert(encoded('high', 'anthropic', 8192).thinking.budget_tokens < 8192);
      assert.equal(encoded('high', 'openai-responses').reasoning.effort, 'high');
    });
    for (const native of [false, true]) {
      if (native) {
        store.saveSettings({ maskSecrets: false });
        store.saveProvider({ id: provider.id, format: 'openai-responses' });
      }
      const sent = await post('/v1/responses', fixture);
      await sent.json();
      check(`Codex records updated effort for ${native ? 'unaltered native Responses' : 'converted Chat'} requests`, () => {
        assert.equal(sent.status, 200);
        if (native) assert.deepEqual(requests.at(-1).body, fixture);
        else assert.equal(requests.at(-1).body.reasoning_effort, 'high');
        assert.equal(store.readUsage().at(-1).reasoningEffort, 'high');
      });
    }
    store.saveProvider({ id: provider.id, format: 'openai-chat' });
    store.saveSettings({ maskSecrets: true });
  }

  check('Chat completion limits use the selected upstream model and leave lookalike names alone', () => {
    const ir = parseClientRequest('openai-responses', { model: 'alias', input: 'test', max_output_tokens: 220 });
    const encode = model => JSON.parse(buildUpstreamHttp(ir, {
      format: 'openai-chat', baseUrl: upstreamUrl, apiKey: '', model, maxTokens: 170,
    }, 'openai-responses').body);
    for (const name of ['gpt-5', 'gpt-5.4', 'gpt-5-mini', 'openai/gpt-5.4-mini', 'gpt-5-2025-08-07', 'o1', 'o1-preview', 'o3-mini', 'o4-mini']) {
      const sent = encode(name);
      assert.equal(sent.max_completion_tokens, 170, name);
      assert(!Object.hasOwn(sent, 'max_tokens'), name);
    }
    for (const name of ['gpt-4o', 'gpt-50', 'gpt-5image', 'gpt-5-image', 'other/gpt-5', 'o10', 'o3rd', 'relay-o4', 'deepseek-chat']) {
      const sent = encode(name);
      assert.equal(sent.max_tokens, 170, name);
      assert(!Object.hasOwn(sent, 'max_completion_tokens'), name);
    }
  });
  {
    const limitProvider = store.saveProvider({ name: 'Chat output limits', format: 'openai-chat', baseUrl: upstreamUrl,
      apiKeys: [{ id: 'test', key: 'test-only-key', enabled: true, weight: 1 }],
      models: [{ id: 'gpt-5.4' }, { id: 'o3-mini' }, { id: 'other/gpt-5' }] });
    for (const masked of [false, true]) {
      store.saveSettings({ maskSecrets: masked });
      for (const model of ['gpt-5.4', 'o3-mini', 'other/gpt-5']) {
        const request = { ...chat(limitProvider.id + '/' + model), max_tokens: 180,
          ...(model === 'o3-mini' ? { max_completion_tokens: 90 } : {}), vendor_extension: { keep: 1 } };
        const result = await post('/v1/chat/completions', request);
        await result.text();
        check(`${masked ? 'converted' : 'native'} Chat sends one correct limit for ${model}`, () => {
          assert.equal(result.status, 200);
          const sent = requests.at(-1).body;
          assert.equal(sent.model, model);
          if (!masked) assert.deepEqual(sent.vendor_extension, request.vendor_extension);
          assert.equal(sent.max_completion_tokens, model === 'other/gpt-5' ? undefined : model === 'o3-mini' ? 90 : 180);
          assert.equal(sent.max_tokens, model === 'other/gpt-5' ? 180 : undefined);
        });
      }
    }
    store.deleteProvider(limitProvider.id);
  }
  const customInput = { model: 'fixture', input: [
    { type: 'custom_tool_call', call_id: 'custom-call', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
    { type: 'custom_tool_call_output', call_id: 'custom-call', output: 'applied' },
  ], tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply text patch', format: { type: 'text' } }] };
  const customIr = parseClientRequest('openai-responses', customInput);
  check('Responses parser retains custom tool definitions and text history', () => {
    assert.deepEqual(customIr.tools[0].responsesCustomFormat, { type: 'text' });
    assert.equal(customIr.messages[0].blocks[0].responsesCustom, true);
    assert.equal(customIr.messages[1].blocks[0].responsesCustom, true);
  });
  for (const format of ['openai-chat', 'anthropic', 'gemini']) {
    const encoded = JSON.parse(buildUpstreamHttp(customIr, { format, baseUrl: 'https://example.com', apiKey: 'mock', model: 'fixture' }, 'openai-responses').body);
    check(`custom Responses tool maps to a string input function for ${format}`, () => {
      const declaration = format === 'openai-chat' ? encoded.tools[0].function
        : format === 'anthropic' ? encoded.tools[0]
        : encoded.tools[0].functionDeclarations[0];
      const schema = declaration.parameters ?? declaration.input_schema ?? declaration.parametersJsonSchema;
      assert.equal(schema.properties.input.type, 'string');
      const call = format === 'openai-chat' ? encoded.messages[0].tool_calls[0].function.arguments
        : format === 'anthropic' ? encoded.messages[0].content[0].input
        : encoded.contents[0].parts[0].functionCall.args;
      assert.equal(typeof call === 'string' ? JSON.parse(call).input : call.input, '*** Begin Patch\n*** End Patch');
    });
  }
  check('Responses grammar tools preserve their syntax, instructions and explicit selection across protocols', () => {
    const custom = customInput.tools[0];
    const choice = { type: 'custom', name: custom.name };
    const convert = (format, grammar) => {
      const ir = parseClientRequest('openai-responses', { ...customInput, tools: [{ ...custom, format: grammar }], tool_choice: choice });
      return JSON.parse(buildUpstreamHttp(ir, { format, baseUrl: upstreamUrl, apiKey: '', model: 'fixture' }, 'openai-responses').body);
    };
    for (const grammar of [{ type: 'grammar', syntax: 'lark', definition: 'start: "a" "\\n" "b"' },
      { type: 'grammar', syntax: 'regex', definition: '^[a-z]+\\d+$' }]) {
      const native = convert('openai-responses', grammar);
      assert.deepEqual(native.tools, [{ ...custom, format: grammar }]);
      assert.deepEqual(native.tool_choice, choice);
      assert.equal(native.input[0].input, customInput.input[0].input);
      const chat = convert('openai-chat', grammar), anthropic = convert('anthropic', grammar), gemini = convert('gemini', grammar);
      assert.deepEqual(chat.tool_choice, { type: 'function', function: { name: custom.name } });
      assert.deepEqual(anthropic.tool_choice, { type: 'tool', name: custom.name });
      assert.deepEqual(gemini.toolConfig.functionCallingConfig, { mode: 'ANY', allowedFunctionNames: [custom.name] });
      for (const tool of [chat.tools[0].function, anthropic.tools[0], gemini.tools[0].functionDeclarations[0]]) {
        const schema = tool.parameters ?? tool.input_schema ?? tool.parametersJsonSchema;
        assert.equal(tool.description, custom.description);
        assert.deepEqual(schema.required, ['input']);
        assert.equal(schema.properties.input.type, 'string');
        assert(schema.properties.input.description.includes(grammar.syntax));
        assert(schema.properties.input.description.includes(grammar.definition));
      }
    }
    assert.throws(() => convert('gemini', { type: 'grammar', syntax: 'lark', definition: ' ' }), /语法定义/);
    assert.throws(() => convert('openai-chat', { type: 'unknown' }), /暂不支持/);
  });
  const customResponse = parseUpstreamJson('openai-chat', { choices: [{ message: {
    role: 'assistant', tool_calls: [{ id: 'call-returned', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"done"}' } }],
  }, finish_reason: 'tool_calls' }] });
  const customJson = buildClientJson('openai-responses', customResponse, {
    requestId: 'custom-json', model: 'fixture', clientModel: 'fixture', upstreamFormat: 'openai-chat', customToolNames: ['apply_patch'],
  });
  check('converted Chat custom function calls return custom_tool_call JSON', () => {
    assert.equal(customJson.output[0].type, 'custom_tool_call');
    assert.equal(customJson.output[0].input, 'done');
  });
  const customStream = upstreamFormat => createEncoder('openai-responses', {
    requestId: 'custom-stream', model: 'fixture', clientModel: 'fixture', upstreamFormat, customToolNames: ['apply_patch'],
  });
  check('Responses SSE decodes fragmented JSON once per converted custom call, including escapes and parallel calls', () => {
    const decoder = createDecoder('openai-chat'), encoder = customStream('openai-chat');
    const text = '*** Begin Patch\n+"quoted" \\中🌏\n*** End Patch\n';
    const wrapped = JSON.stringify({ input: text }).replace('🌏', '\\ud83c\\udf0f');
    const fragment = (index, fragment, name) => {
      const tool = { index, ...(name && { id: 'call-' + index, type: 'function' }), function: { name, arguments: fragment } };
      return decoder.decode({ data: JSON.stringify({ choices: [{ delta: { tool_calls: [tool] } }] }) })
        .map(event => encoder.push(event)).join('');
    };
    let customSse = fragment(0, wrapped[0], 'apply_patch') + fragment(1, '{"input":"', 'apply_patch');
    const ordinary = fragment(2, '{"input":"normal"}', 'read_file');
    assert(ordinary.includes('response.function_call_arguments.delta'));
    customSse += ordinary;
    for (const ch of wrapped.slice(1)) customSse += fragment(0, ch);
    customSse += fragment(1, '"}') + encoder.end();
    const events = eventsFrom(customSse), result = events.at(-1).response.output;
    assert.deepEqual(result.map(item => item.call_id), ['call-0', 'call-1', 'call-2']);
    for (const [index, expected] of [text, ''].entries()) {
      const frames = events.filter(e => e.output_index === index);
      assert.equal(result[index].type, 'custom_tool_call');
      assert.equal(result[index].input, expected);
      assert.equal(frames.filter(e => e.type === 'response.custom_tool_call_input.delta').map(e => e.delta).join(''), expected);
      assert.equal(frames.find(e => e.type === 'response.custom_tool_call_input.done').input, expected);
      assert.deepEqual(frames.at(-1).item, result[index]);
    }
    assert.equal(result[2].arguments, '{"input":"normal"}');
    assert.equal(encoder.end(), '');
  });
  check('Raw native custom input stays opaque even when it looks like a JSON wrapper', () => {
    const encoder = customStream('openai-responses'), input = '{"input":"preserve this JSON text"}';
    encoder.push({ type: 'tool_start', index: 0, name: 'apply_patch', id: 'native', responsesCustom: true });
    const delta = encoder.push({ type: 'tool_delta', index: 0, json: input });
    assert.equal(eventsFrom(delta)[0].delta, input);
    const frames = eventsFrom(encoder.end());
    assert.equal(frames[0].input, input);
    assert.equal(frames.at(-1).response.output[0].input, input);
  });
  check('Malformed custom wrappers never become executable tool input or reveal a partial payload', () => {
    for (const json of ['{"input":"private', '{"input":123}', '{"wrong":"private"}']) {
      const encoder = customStream('anthropic');
      encoder.push({ type: 'tool_start', index: 0, name: 'apply_patch', id: 'invalid' });
      const wire = encoder.push({ type: 'tool_delta', index: 0, json }) + encoder.end();
      assert.deepEqual(eventsFrom(wire).map(e => e.type), ['response.failed']);
      assert.match(encoder.error, /input/);
      assert(!wire.includes('private'));
    }
  });
  {
    const fixture = store.saveProvider({ name: 'Custom tool wrappers', format: 'openai-chat', baseUrl: upstreamUrl,
      apiKeys: [{ id: 'test', key: 'test-only-key', enabled: true, weight: 1 }],
      models: [{ id: 'custom-wrapper-valid' }, { id: 'custom-wrapper-invalid' }] });
    for (const stream of [false, true]) for (const valid of [true, false]) {
      const model = valid ? 'custom-wrapper-valid' : 'custom-wrapper-invalid';
      const count = requests.length;
      const result = await post('/v1/responses', { model: fixture.id + '/' + model, stream, input: 'test', tools: [
        { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/s' } },
      ], tool_choice: { type: 'custom', name: 'apply_patch' } });
      const wire = await result.text(), record = store.readUsage().at(-1);
      check(`Gateway ${stream ? 'SSE' : 'JSON'} ${valid ? 'unwraps custom tools' : 'logs malformed custom arguments as a single failure'}`, () => {
        assert.equal(requests.length, count + 1);
        assert.equal(result.status, stream || valid ? 200 : 502);
        assert.equal(record.model, model);
        assert.equal(record.status, valid ? 200 : 502);
        const answer = stream ? eventsFrom(wire).at(-1).response : JSON.parse(wire);
        if (valid) {
          assert.equal(answer.output[0].type, 'custom_tool_call');
          assert.equal(answer.output[0].input, 'patch\n"原文"');
          assert.equal(answer.output[0].call_id, 'call-chat');
        } else {
          if (stream) assert.equal(answer.status, 'failed');
          assert.match(record.error, /input/);
          assert.match(answer.error.message, /input/);
          assert(![wire, record.error, gateway.getStatus().lastError].some(value => value?.includes('private-fragment')));
        }
      });
    }
    store.deleteProvider(fixture.id);
  }

  store.saveSettings({ maskSecrets: false });
  store.saveProvider({ id: provider.id, format: 'openai-responses' });
  const nativeInput = { model: 'test-model', input: 'native request', tools: [{ type: 'custom', name: 'apply_patch', format: { type: 'text' } }], include: ['reasoning.encrypted_content'] };
  response = await post('/v1/responses', nativeInput);
  const nativeOutput = await response.json();
  check('native Responses preserves custom tool request definitions', () => assert.deepEqual(requests.at(-1).body.tools, nativeInput.tools));
  check('native Responses preserves custom tool output and encrypted reasoning', () => {
    assert.equal(nativeOutput.output[0].input, '*** Begin Patch'); assert.equal(nativeOutput.output[1].encrypted_content, 'opaque-encrypted-state');
  });
  check('native Responses JSON supplies omitted text annotations and preserves citations and other parts', () => {
    assert.deepEqual(nativeOutput.output[2].content, [{ type: 'output_text', text: 'Plain answer', annotations: [] }, citedText, refusal]);
  });
  response = await post('/v1/responses', { ...nativeInput, stream: true });
  const nativeStream = await response.text();
  check('native SSE forwards opaque vendor events without data loss', () => assert.ok(nativeStream.includes('preserve-this') && nativeStream.includes('opaque-encrypted-state')));
  store.saveProvider({ name: 'Gemini tool media', enabled: true, format: 'gemini', baseUrl: upstreamUrl,
    apiKeys: [{ id: 'local', label: 'local', key: '', enabled: true, weight: 1 }],
    models: [...['gemini-3.1-pro', 'gemini-4-neon', 'gemini-2.5-flash', 'unversioned-gemini'].map(id => ({ id })),
      { id: 'gemini-3-text-only', capabilities: { vision: false } }] });
  const typedSchema = { type: 'object', properties: { level: { type: 'integer', enum: [1, 2] } },
    required: ['level'], additionalProperties: false };
  const stringSchema = { type: 'object', properties: { level: { type: 'string', enum: ['1', '2'] } } };
  const toolRequest = { model: 'gemini-3.1-pro', messages: [{ role: 'user', content: 'Choose a level.' }],
    max_tokens: 16, tools: [{ name: 'integer_level', input_schema: typedSchema }, { name: 'string_level', input_schema: stringSchema }] };
  response = await post('/v1/messages', toolRequest);
  const enumReply = await response.json();
  check('Anthropic tools with numeric enums pass a strict Gemini HTTP endpoint alongside string-only enums', () => {
    assert.equal(response.status, 200, enumReply.error?.message);
    assert.equal(enumReply.content[0].text, 'OK');
    assert.deepEqual(requests.at(-1).body.tools[0].functionDeclarations, [
      { name: 'integer_level', description: '', parametersJsonSchema: typedSchema },
      { name: 'string_level', description: '', parameters: stringSchema },
    ]);
  });
  check('Gemini tool schema selection distinguishes nested schema positions from example values and property names', () => {
    for (const [schema, field] of [
      [{ type: 'object', properties: { flags: { type: 'array', items: { type: 'boolean', enum: [false] } } } }, 'parametersJsonSchema'],
      [{ type: 'object', $defs: { mode: { anyOf: [{ enum: ['soft', 0, null] }] } }, properties: { mode: { $ref: '#/$defs/mode' } } }, 'parametersJsonSchema'],
      [{ type: 'object', properties: { enum: { type: 'string' } }, example: { enum: [1] }, default: { enum: [2] } }, 'parameters'],
    ]) {
      const ir = parseClientRequest('openai-chat', { ...chat(), tools: [{ type: 'function', function: { name: 'choose', parameters: schema } }] });
      const request = JSON.parse(buildUpstreamHttp(ir, { format: 'gemini', baseUrl: upstreamUrl, apiKey: '', model: 'test' }, 'openai-chat').body);
      assert.deepEqual(request.tools[0].functionDeclarations, [{ name: 'choose', description: '', [field]: schema }]);
    }
  });
  const nativeTool = { name: 'choose', description: 'Choose a string', parametersJsonSchema: { ...stringSchema, additionalProperties: false } };
  const geminiToolRequest = { contents: [{ role: 'user', parts: [{ text: 'Choose.' }] }], tools: [{ functionDeclarations: [nativeTool] }] };
  response = await post('/v1beta/models/test-model:generateContent', geminiToolRequest);
  check('Gemini parametersJsonSchema reaches a Responses provider without losing validation constraints', () => {
    assert.equal(response.status, 200);
    assert.deepEqual(requests.at(-1).body.tools[0].parameters, nativeTool.parametersJsonSchema);
  });
  check('re-encoding a native Gemini tool preserves the explicitly chosen JSON Schema representation', () => {
    const ir = parseClientRequest('gemini', geminiToolRequest);
    const request = JSON.parse(buildUpstreamHttp(ir, { format: 'gemini', baseUrl: upstreamUrl, apiKey: '', model: 'test' }, 'gemini').body);
    assert.deepEqual(request.tools[0].functionDeclarations, [nativeTool]);
  });
  const media = { type: 'image', source: { type: 'base64', media_type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAAZf6zIAAAAASUVORK5CYII=' } };
  const documentProvider = store.saveProvider({ name: 'Document fixtures', enabled: true, format: 'anthropic', baseUrl: upstreamUrl,
    apiKeys: [{ id: 'local', label: 'local', key: '', enabled: true, weight: 1 }], models: [{ id: 'document-fixture', capabilities: { vision: true } }] });
  const plain = '  日志\r\nreader@example.test\n';
  const doc = (source, metadata = {}) => ({ type: 'document', ...metadata, source });
  const text = text => ({ type: 'text', text });
  const content = [text('before'),
    doc({ type: 'text', media_type: 'text/plain', data: plain },
      { title: 'errors@example.test.log', context: 'trace from qa@example.test', citations: { enabled: true } }),
    doc({ type: 'content', content: 'string source' }, { filename: 'output.log' }),
    doc({ type: 'content', content: [text('first'), media, text('second'),
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] }),
    ...[{ type: 'url', url: 'https://example.invalid/unread' }, { type: 'file', file_id: 'unused' },
      { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' },
      { type: 'text', media_type: 'application/pdf', data: 'binary-ish' },
      { type: 'text', media_type: 'text/plain', data: 'a\0b' }, { type: 'text', media_type: 'text/plain', data: ' \r\n' },
      { type: 'content', content: [{ type: 'tool_use', name: 'illegal' }] }
    ].map(source => doc(source, { title: 'omit unsupported source' })), text('after')];
  const documentRequest = { model: 'document-fixture', max_tokens: 16, messages: [{ role: 'user', content }] };
  for (const format of ['anthropic', 'openai-chat', 'openai-responses', 'gemini']) {
    store.saveProvider({ id: documentProvider.id, format });
    for (const masked of [false, true]) {
      store.saveSettings({ maskSecrets: masked });
      response = await post('/v1/messages', documentRequest);
      check(format + ' document conversion, privacy ' + masked, () => {
        assert.equal(response.status, 200, format + ' document fixture');
        const sent = requests.at(-1).body;
        if (format === 'anthropic' && !masked) return assert.deepEqual(sent.messages, documentRequest.messages);
        const parts = format === 'gemini' ? sent.contents[0].parts : format === 'openai-responses' ? sent.input[0].content : sent.messages[0].content;
        const image = parts.find(part => part.inlineData || part.image_url || part.type === 'image');
        assert.ok(image && JSON.stringify(image).includes(media.source.data), 'nested document image survived');
        const rows = parts.map(part => part.text ?? '<image>');
        assert.deepEqual(rows.slice(-6), ['Filename: output.log', 'string source', 'first', '<image>', 'second', 'after']);
        assert.equal(rows[0], 'before');
        const prefix = rows.slice(1, -6).join('\n');
        if (masked) {
          assert.ok(!JSON.stringify(sent).includes('example.test'));
          assert.match(prefix, /Document title: \{\{EMAIL_\w+\}\}\nDocument context: trace from \{\{EMAIL_\w+\}\}\n  日志\r\n\{\{EMAIL_\w+\}\}\n/);
        } else assert(prefix.includes('errors@example.test.log') && prefix.includes('qa@example.test') && prefix.endsWith(plain));
        assert.ok(!rows.some(row => row.includes('omit unsupported source')));
      });
    }
  }
  store.saveSettings({ maskSecrets: false });
  const imageResult = { type: 'tool_result', tool_use_id: 'read-file', content: [
    media, { type: 'text', text: 'second view' }, media,
  ] };
  const mediaHistory = [
    { role: 'user', content: 'Read the screenshots' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read-file', name: 'read', input: {} }] },
    { role: 'user', content: [imageResult] },
  ];
  const sendHistory = (model, messages) => post('/v1/messages', { model, messages, max_tokens: 32 });
  const imageContent = { type: 'input_image', image_url: 'data:image/png;base64,' + media.source.data };
  const resultContent = [imageContent, { type: 'input_text', text: 'second view' }, imageContent];
  check('Text-only Messages and Responses targets omit image data and preserve tool text', () => {
    const ir = parseClientRequest('anthropic', { model: 'test', messages: mediaHistory });
    for (const format of ['anthropic', 'openai-responses']) {
      const target = { format, model: 'test', baseUrl: upstreamUrl, apiKey: '', supportsImages: false };
      const body = JSON.parse(buildUpstreamHttp(ir, target, 'anthropic').body);
      const output = format === 'anthropic' ? body.messages.at(-1).content[0].content.map(x => x.text).join('') : body.input.at(-1).output;
      assert.match(output, /图片已省略.*second view.*图片已省略/);
      assert(!JSON.stringify(body).includes(media.source.data));
    }
  });
  check('Responses custom tool results retain image URLs and text-only results keep line breaks', () => {
    const input = [{ type: 'custom_tool_call_output', call_id: 'custom1', output: [{ type: 'input_image', image_url: 'https://example.org/a.png' }] },
      { type: 'function_call_output', call_id: 'call2', output: [{ type: 'input_text', text: 'first' }, { type: 'input_text', text: 'second' }] }];
    const ir = parseClientRequest('openai-responses', { model: 'test', input });
    const target = { format: 'openai-responses', model: 'test', baseUrl: upstreamUrl, apiKey: '' };
    const body = JSON.parse(buildUpstreamHttp(ir, target, 'openai-responses').body);
    assert.deepEqual(body.input, [input[0], { ...input[1], output: 'first\nsecond' }]);
  });
  store.saveProvider({ id: documentProvider.id, format: 'openai-responses' });
  response = await sendHistory('document-fixture', mediaHistory);
  check('Responses receives ordered Claude tool images and text with the original call ID', () => {
    assert.equal(response.status, 200);
    assert.deepEqual(requests.at(-1).body.input.at(-1), { type: 'function_call_output', call_id: 'read-file', output: resultContent });
  });
  store.saveSettings({ maskSecrets: true });
  for (const format of ['anthropic', 'openai-responses', 'openai-chat']) {
    store.saveProvider({ id: documentProvider.id, format });
    const input = [{ type: 'function_call', call_id: 'call_read', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_read', output: resultContent }];
    response = await post('/v1/responses', { model: 'document-fixture', input });
    check('Responses tool images survive re-encoding for ' + format + ' with masking', () => {
      assert.equal(response.status, 200);
      const sent = requests.at(-1).body;
      if (format === 'anthropic') assert.deepEqual(sent.messages.at(-1).content[0].content, imageResult.content);
      else if (format === 'openai-responses') assert.deepEqual(sent.input.at(-1), input[1]);
      else {
        const [tool, user] = sent.messages.slice(-2);
        assert.equal(tool.tool_call_id, 'call_read');
        assert(!tool.content.includes(media.source.data));
        assert(tool.content.includes('second view'));
        assert.deepEqual(user.content.filter(part => part.type === 'image_url').map(part => part.image_url.url),
          [imageContent.image_url, imageContent.image_url]);
      }
    });
  }
  store.saveSettings({ maskSecrets: false });
  response = await sendHistory('gemini-4-neon', [...mediaHistory, { role: 'assistant', content: 'Read them.' }, { role: 'user', content: 'Compare them.' }]);
  const carried = requests.at(-1).body.contents[2].parts[0].functionResponse;
  check('translated Gemini tool history carries both image bytes in order with their text', () => {
    assert.equal(response.status, 200);
    assert.equal(carried.name, 'read');
    const names = carried.parts.map(({ inlineData }) => {
      assert.equal(inlineData.mimeType, 'image/png'); assert.equal(inlineData.data, media.source.data); return inlineData.displayName;
    });
    assert.equal(new Set(names).size, 2);
    assert.deepEqual(carried.response.output, [{ $ref: names[0] }, 'second view', { $ref: names[1] }]);
  });
  response = await sendHistory('gemini-3.1-pro', mediaHistory);
  const rejectedCurrent = await response.json();
  check('Gemini signature rejection reaches the client for a translated current tool turn', () => {
    assert.equal(response.status, 400); assert.match(rejectedCurrent.error.message, /thought signature/);
    assert.equal('thoughtSignature' in requests.at(-1).body.contents[1].parts[0], false);
  });
  for (const [model, attachment] of [
    ['gemini-2.5-flash', media], ['unversioned-gemini', media], ['gemini-3-text-only', media],
    ['gemini-4-neon', { type: 'image', source: { type: 'url', url: upstreamUrl + '/never-fetch' } }],
    ['gemini-4-neon', { ...media, source: { ...media.source, media_type: 'image/gif' } }],
  ]) {
    const before = requests.length;
    response = await sendHistory(model, [...mediaHistory.slice(0, 2), { role: 'user', content: [{ ...imageResult, content: [attachment] }] }]);
    assert.equal(response.status, 400); assert.match((await response.json()).error.message, /图片/);
    assert.equal(requests.length, before, 'Unsupported tool images must not be forwarded or fetched');
  }
  const textResult = { ...imageResult, content: 'text result' };
  const textHistory = [...mediaHistory.slice(0, 2), { role: 'user', content: [textResult] },
    { role: 'assistant', content: 'OK' }, { role: 'user', content: 'Continue' }];
  response = await sendHistory('gemini-2.5-flash', textHistory);
  check('earlier Gemini models retain the text-only function response shape', () => {
    assert.equal(response.status, 200);
    assert.deepEqual(requests.at(-1).body.contents[2].parts[0], { functionResponse: { name: 'read', response: { result: 'text result' } } });
  });
  const nativeGemini = { contents: [
    { role: 'model', parts: [{ functionCall: { name: 'read', args: {} }, thoughtSignature: 'b3BhcXVl' }] },
    { role: 'user', parts: [{ functionResponse: carried }] },
  ] };
  response = await post('/v1beta/models/gemini-4-neon:generateContent', nativeGemini);
  check('native Gemini tool media and a supplied thought signature survive the gateway unchanged', () => {
    assert.equal(response.status, 200); assert.deepEqual(requests.at(-1).body, nativeGemini);
  });
  store.saveProvider({ name: 'Strict Chat tool images', enabled: true, format: 'openai-chat', baseUrl: upstreamUrl,
    apiKeys: [{ id: 'local', label: 'local', key: '', enabled: true, weight: 1 }],
    models: [{ id: 'tool-images', capabilities: { vision: true } }, { id: 'tool-text-only', capabilities: { vision: false } }] });
  const gif = { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' } };
  const imageUrl = part => 'data:' + part.source.media_type + ';base64,' + part.source.data;
  const parallelHistory = [
    mediaHistory[0],
    { role: 'assistant', content: ['file-a', 'file-b'].map(id => ({ type: 'tool_use', id, name: 'read', input: {} })) },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'file-a', content: [media, { type: 'text', text: 'aside' }, gif] },
      { type: 'tool_result', tool_use_id: 'file-b', content: [gif] }, { type: 'text', text: 'Compare them.' },
    ] },
  ];
  response = await sendHistory('tool-images', parallelHistory);
  check('Messages to Chat keeps parallel tool replies adjacent and names each following image by the translated call ID', () => {
    assert.equal(response.status, 200);
    const sent = requests.at(-1).body.messages;
    assert.deepEqual(sent.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
    assert.deepEqual(sent.slice(2, 4).map(m => m.tool_call_id), sent[1].tool_calls.map(c => c.id));
    const [first, second] = sent.slice(2, 4);
    assert.equal(typeof first.content, 'string'); assert.ok(first.content.includes('aside'));
    const [labelA, imageA, labelB, imageB, labelC, imageC, prompt] = sent[4].content;
    assert.ok(first.content.includes(labelA.text) && first.content.includes(labelB.text));
    assert.ok(second.content.includes(labelC.text));
    assert.notEqual(labelA.text, labelB.text); assert.notEqual(labelA.text, labelC.text);
    assert.deepEqual([imageA, imageB, imageC].map(p => p.image_url.url), [media, gif, gif].map(imageUrl));
    assert.equal(prompt.text, 'Compare them.');
  });
  response = await sendHistory('tool-text-only', parallelHistory);
  check('a non-vision Chat model gets a text omission inside tool results', () => {
    assert.equal(response.status, 200);
    const sent = requests.at(-1).body.messages;
    assert.match(sent[2].content, /图片已省略/); assert.equal(sent[4].content, 'Compare them.');
    assert.equal(JSON.stringify(sent).includes('data:image/'), false);
  });
  const chatToolBody = { model: 'tool-images', messages: [
    { role: 'assistant', tool_calls: ['call_a', 'call_b'].map(id => ({ type: 'function', id, function: { name: 'read', arguments: '{}' } })) },
    ...[media, gif].map((part, i) => ({ role: 'tool', tool_call_id: ['call_a', 'call_b'][i],
      content: [{ type: 'image_url', image_url: { url: imageUrl(part) } }] })),
  ] };
  response = await post('/v1/chat/completions', chatToolBody);
  check('native Chat keeps provider-specific tool input transparent, including a strict backend rejection', () => {
    assert.equal(response.status, 422); assert.deepEqual(requests.at(-1).body, chatToolBody);
  });
  store.saveSettings({ maskSecrets: true });
  response = await post('/v1/chat/completions', chatToolBody);
  check('re-encoded Chat moves images after all parallel tool messages even with no following prompt', () => {
    assert.equal(response.status, 200);
    const sent = requests.at(-1).body.messages;
    assert.deepEqual(sent.map(m => m.role), ['assistant', 'tool', 'tool', 'user']);
    assert.deepEqual(sent[3].content.filter(p => p.type === 'image_url').map(p => p.image_url.url), [media, gif].map(imageUrl));
  });
  store.saveSettings({ maskSecrets: false });
  check('Responses output-token limits reach Messages and Chat with their partial output and usage', () => {
    const ctx = { requestId: 'cut', model: 'fixture', clientModel: 'fixture', upstreamFormat: 'openai-responses' };
    const usage = { input_tokens: 15, output_tokens: 3 };
    const partialText = { type: 'message', content: [{ type: 'output_text', text: 'unfinished' }] };
    const partialCall = { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"query":' };
    for (const item of [partialText, partialCall]) {
      const response = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [item], usage };
      const parsed = parseUpstreamJson('openai-responses', response);
      const message = buildClientJson('anthropic', parsed, ctx);
      const chat = buildClientJson('openai-chat', parsed, ctx);
      assert.equal(message.stop_reason, 'max_tokens');
      assert.equal(chat.choices[0].finish_reason, 'length');
      assert.equal(message.usage.output_tokens, 3);
      assert.equal(chat.usage.total_tokens, 18);
      if (item === partialText) {
        assert.equal(message.content[0].text, 'unfinished');
        assert.equal(chat.choices[0].message.content, 'unfinished');
      } else {
        assert.equal(message.content[0].name, 'lookup');
        assert.equal(chat.choices[0].message.tool_calls[0].function.name, 'lookup');
      }
      const terminal = { type: 'response.incomplete', response };
      const events = createDecoder('openai-responses').decode({ data: JSON.stringify(terminal) });
      assert.equal(events.find(e => e.type === 'stop').stopReason, parsed.stopReason);
    }
    const other = parseUpstreamJson('openai-responses', { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [partialText] });
    assert.notEqual(other.stopReason, 'max_tokens');
  });
  check('All four JSON decoders normalize token counts before totals are calculated', () => {
    for (const [format, body] of [
      ['openai-chat', { choices: [{ message: { content: 'a' } }], usage: { prompt_tokens: '12', completion_tokens: '3', prompt_tokens_details: { cached_tokens: '2' } } }],
      ['openai-responses', { output: [], usage: { input_tokens: '12', output_tokens: '3', input_tokens_details: { cached_tokens: '2' } } }],
      ['anthropic', { type: 'message', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: '12', output_tokens: '3', cache_read_input_tokens: '2' } }],
      ['gemini', { candidates: [{ content: { parts: [{ text: 'a' }] } }], usageMetadata: { promptTokenCount: '12', candidatesTokenCount: '3', cachedContentTokenCount: '2' } }],
    ]) {
      const parsed = parseUpstreamJson(format, body);
      assert.deepEqual([parsed.usage.inputTokens, parsed.usage.outputTokens, parsed.usage.cacheReadTokens], [12, 3, 2], format);
      const chat = buildClientJson('openai-chat', parsed, { requestId: 'counts', model: 'test', clientModel: 'test', upstreamFormat: format });
      assert.equal(typeof chat.usage.total_tokens, 'number', format);
    }
  });
  check('Partial Gemini stream counters survive later usage frames with missing or invalid fields', () => {
    const decoder = createDecoder('gemini');
    const usageEvent = usageMetadata => decoder.decode({ data: JSON.stringify({ usageMetadata }) }).find(e => e.type === 'usage').usage;
    const first = usageEvent({ promptTokenCount: '12', cachedContentTokenCount: '2' });
    const second = usageEvent({ candidatesTokenCount: '3', cachedContentTokenCount: -1 });
    assert.equal(first.inputTokens, 12); assert.equal(first.cacheReadTokens, 2); assert.equal(first.outputTokens, undefined);
    assert.equal(second.outputTokens, 3); assert.equal(second.inputTokens, undefined); assert.equal(second.cacheReadTokens, undefined);
  });
  check('Gemini thought signatures survive native history and never enter other protocols', () => {
    const payload = { candidates: [{ finishReason: 'STOP', content: { parts: [
      { functionCall: { name: 'lookup', args: { value: 1 }, id: 'native' }, thoughtSignature: 'sig-native-1' },
    ] } }] };
    const parsed = parseUpstreamJson('gemini', payload);
    const native = buildClientJson('gemini', parsed, { requestId: 'sig', model: 'test', clientModel: 'test', upstreamFormat: 'gemini' });
    assert.equal(native.candidates[0].content.parts[0].thoughtSignature, 'sig-native-1');
    const request = parseClientRequest('gemini', { contents: [{ role: 'model', parts: [payload.candidates[0].content.parts[0]] }] });
    const other = JSON.parse(buildUpstreamHttp(request, { format: 'openai-chat', baseUrl: 'https://example.com', apiKey: '', model: 'test' }, 'gemini').body);
    assert.equal(JSON.stringify(other).includes('sig-native-1'), false);
    const stream = createDecoder('gemini').decode({ data: JSON.stringify(payload) }).find(event => event.type === 'tool_start');
    assert.equal(stream.thoughtSignature, 'sig-native-1');
  });
  check('Parallel Gemini calls with the same name retain distinct IDs through history and responses', () => {
    const call = (value, id, thoughtSignature) => ({ functionCall: { name: 'lookup', args: { value }, id }, ...(thoughtSignature ? { thoughtSignature } : {}) });
    const reply = value => ({ functionResponse: { name: 'lookup', response: { value } } });
    const contents = [
      { role: 'model', parts: [call(1), call(2)] }, { role: 'user', parts: [reply(1), reply(2)] },
      { role: 'model', parts: [call(3)] }, { role: 'user', parts: [reply(3)] },
    ];
    const ir = parseClientRequest('gemini', { contents });
    const target = { format: 'openai-chat', baseUrl: 'https://example.com', apiKey: '', model: 'test' };
    const messages = JSON.parse(buildUpstreamHttp(ir, target, 'gemini').body).messages;
    const ids = messages.flatMap(m => (m.tool_calls ?? []).map(tool => tool.id));
    assert.equal(new Set(ids).size, 3); assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ids);
    const payload = { candidates: [{ finishReason: 'STOP', content: { parts: [call(1, 'native', 'sig-parallel'), call(2), call(3)] } }] };
    const parsed = parseUpstreamJson('gemini', payload);
    const returned = buildClientJson('gemini', parsed, { requestId: 'tools', model: 'test', clientModel: 'test', upstreamFormat: 'gemini' });
    const returnedIds = returned.candidates[0].content.parts.map(p => p.functionCall.id);
    assert.equal(returnedIds[0], 'native'); assert.equal(new Set(returnedIds).size, 3);
    assert.equal(returned.candidates[0].content.parts[0].thoughtSignature, 'sig-parallel');
    const nextTurn = parseUpstreamJson('gemini', payload).blocks;
    assert.notEqual(nextTurn[1].id, returnedIds[1]);
    const stream = createDecoder('gemini').decode({ data: JSON.stringify(payload) }).filter(event => event.type === 'tool_start');
    assert.equal(stream[0].id, 'native'); assert.equal(new Set(stream.map(event => event.id)).size, 3);
    assert.equal(stream[0].thoughtSignature, 'sig-parallel');
  });
  check('Gemini totals include reasoning once and preserve split counters on native round trips', () => {
    const ctx = { requestId: 'gemini-counts', model: 'test', clientModel: 'test', upstreamFormat: 'gemini' };
    const native = { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 7, totalTokenCount: 20 };
    for (const candidatesTokenCount of [3, 10]) {
      const parsed = parseUpstreamJson('gemini', { candidates: [{}], usageMetadata: { ...native, candidatesTokenCount } });
      assert.equal(parsed.usage.outputTokens, 10);
      assert.equal(parsed.usage.reasoningTokens, 7);
      assert.deepEqual(buildClientJson('gemini', parsed, ctx).usageMetadata, native);
      assert.deepEqual(buildClientJson('openai-chat', parsed, ctx).usage,
        { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, completion_tokens_details: { reasoning_tokens: 7 } });
    }
    for (const thoughtsTokenCount of [null, -1, 'bad', false]) {
      const parsed = parseUpstreamJson('gemini', { candidates: [{}], usageMetadata: { ...native, thoughtsTokenCount } });
      assert.equal(parsed.usage.reasoningTokens, undefined);
      assert.equal(parsed.usage.outputTokens, 3);
    }
    const decoder = createDecoder('gemini'), encoder = createEncoder('gemini', ctx);
    for (const usageMetadata of [{ promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 }, { thoughtsTokenCount: 2 },
      { thoughtsTokenCount: '7' }, { thoughtsTokenCount: 7 }, { thoughtsTokenCount: 0, promptTokenCount: 0, candidatesTokenCount: 0 }]) {
      const updates = decoder.decode({ data: JSON.stringify({ usageMetadata }) });
      if (usageMetadata.thoughtsTokenCount === 2) assert.equal(updates.find(e => e.type === 'usage').usage.outputTokens, 5);
      for (const event of updates) encoder.push(event);
    }
    assert.deepEqual(eventsFrom(encoder.end())[0].usageMetadata, native);
  });
  check('Gemini waits for completion per candidate while text streams and resumes parallel calls only on STOP', () => {
    const frames = [];
    const decoder = createDecoder('gemini', frame => frames.push(frame));
    const call = id => ({ functionCall: { id, name: 'lookup', args: { id } }, thoughtSignature: 'signature-' + id });
    const first = decoder.decode({ data: JSON.stringify({ candidates: [
      { index: 0, content: { parts: [{ text: 'live' }, call('a')] } },
      { index: 1, content: { parts: [call('drop-1')] } },
    ] }) });
    assert.equal(first.find(event => event.type === 'text_delta').text, 'live');
    assert(!first.some(event => event.type === 'tool_start'));
    const last = decoder.decode({ data: JSON.stringify({ candidates: [
      { index: 0, finishReason: 'STOP', content: { parts: [call('b')] } },
      { index: 1, finishReason: 'MAX_TOKENS', content: { parts: [call('drop-2')] } },
    ] }) });
    assert.deepEqual(last.filter(e => e.type === 'tool_start').map(e => [e.id, e.thoughtSignature]), [['a', 'signature-a'], ['b', 'signature-b']]);
    assert.equal(last.at(-1).stopReason, 'tool_use');
    assert.deepEqual(frames[1].candidates[0].content.parts, [call('a'), call('b')]);
    assert(!JSON.stringify(frames).includes('drop-'));
  });
  check('Gemini clients receive MAX_TOKENS without executing partial tool arguments from translated replies', () => {
    const ctx = { requestId: 'cut', model: 'test', clientModel: 'test', upstreamFormat: 'openai-chat' };
    const encoder = createEncoder('gemini', ctx);
    encoder.push({ type: 'tool_start', id: 'partial', name: 'lookup', index: 1 });
    encoder.push({ type: 'tool_delta', json: '{"truncated":', index: 1 });
    encoder.push({ type: 'stop', stopReason: 'max_tokens' });
    const json = buildClientJson('gemini', { id: 'x', stopReason: 'max_tokens', usage: {}, blocks: [
      { type: 'tool_use', id: 'partial', name: 'lookup', input: {} },
    ] }, ctx);
    for (const frame of [json, ...eventsFrom(encoder.end())]) {
      assert.equal(frame.candidates[0].finishReason, 'MAX_TOKENS');
      assert(!frame.candidates[0].content.parts.some(part => part.functionCall));
    }
  });
  check('Chat stream usage keeps valid zero counts and ignores invalid or empty corrections', () => {
    const decoder = createDecoder('openai-chat');
    const usageEvents = usage => decoder.decode({ data: JSON.stringify({ choices: [], usage }) })
      .filter(event => event.type === 'usage').map(event => Object.fromEntries(
        Object.entries(event.usage).filter(([, value]) => value !== undefined)));
    assert.deepEqual(usageEvents({ prompt_tokens: '0', completion_tokens: 0 }), [{ inputTokens: 0, outputTokens: 0 }]);
    assert.deepEqual(usageEvents({ prompt_tokens: ' 15.9 ', completion_tokens: 3.7,
      prompt_tokens_details: { cached_tokens: 'bad' }, prompt_cache_hit_tokens: '2', vendor: true }),
      [{ inputTokens: 15, outputTokens: 3, cacheReadTokens: 2 }]);
    for (const invalid of [null, '', ' ', true, -3, '-1.5', 'NaN', 'Infinity', '0x20', '9007199254740992', {}]) {
      assert.deepEqual(usageEvents({ prompt_tokens: invalid }), []);
    }
    assert.deepEqual(usageEvents({ prompt_tokens: 0, completion_tokens: '0', prompt_tokens_details: { cached_tokens: null } }), []);
    assert.deepEqual(usageEvents({ cache_creation_input_tokens: 0 }), [{ cacheWriteTokens: 0 }]);
    assert.deepEqual(usageEvents({ prompt_tokens: '4294967296', completion_tokens: null }), [{ inputTokens: 4294967296 }]);
  });
  check('Responses reports numeric totals after Chat usage strings and an empty final snapshot', () => {
    const decoder = createDecoder('openai-chat');
    const encoder = createEncoder('openai-responses', { requestId: 'counts', model: 'test', clientModel: 'test', upstreamFormat: 'openai-chat' });
    for (const usage of [{ prompt_tokens: '15', completion_tokens: '3' }, { prompt_tokens: 0, completion_tokens: 0 }]) {
      for (const event of decoder.decode({ data: JSON.stringify({ choices: [], usage }) })) encoder.push(event);
    }
    const events = encoder.end().split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.deepEqual(events.find(event => event.type === 'response.completed').response.usage,
      { input_tokens: 15, output_tokens: 3, total_tokens: 18 });
  });
  check('Chat and Responses preserve unknown, zero and split reasoning counts without inflating output', () => {
    for (const source of ['openai-chat', 'openai-responses']) {
      const chat = source === 'openai-chat';
      const target = chat ? 'openai-responses' : 'openai-chat';
      const ctx = { requestId: 'reasoning', model: 'test', clientModel: 'test', upstreamFormat: source };
      const input = chat ? { prompt_tokens: 10 } : { input_tokens: 10 };
      const output = chat ? { completion_tokens: 200 } : { output_tokens: 200 };
      const details = chat ? 'completion_tokens_details' : 'output_tokens_details';
      const targetDetails = chat ? 'output_tokens_details' : 'completion_tokens_details';
      for (const [breakdown, expected] of [
        [{}, undefined],
        [{ [details]: { reasoning_tokens: 0 }, reasoning_tokens: 80 }, 0],
        [{ [details]: { reasoning_tokens: '180' }, reasoning_tokens: 80 }, 180],
        [{ reasoning_tokens: '0' }, 0],
        [{ reasoning_tokens: 80 }, 80],
        [{ [details]: { reasoning_tokens: null }, reasoning_tokens: '15' }, 15],
        [{ [details]: { reasoning_tokens: -1 }, reasoning_tokens: 'bad' }, undefined],
        [{ [details]: { reasoning_tokens: 201 } }, undefined],
      ]) {
        const wanted = { total_tokens: 210, ...(chat ? { input_tokens: 10, output_tokens: 200 } : { prompt_tokens: 10, completion_tokens: 200 }) };
        if (expected !== undefined) wanted[targetDetails] = { reasoning_tokens: expected };
        const usage = { ...input, ...output, ...breakdown };
        const parsed = parseUpstreamJson(source, chat ? { choices: [{ message: { content: 'answer' } }], usage } : { output: [], usage });
        assert.deepEqual(buildClientJson(target, parsed, ctx).usage, wanted, source + ' JSON');
        const decoder = createDecoder(source), encoder = createEncoder(target, ctx);
        const frames = chat
          ? [input, breakdown, output, { completion_tokens: 0, reasoning_tokens: null }].map(usage => ({ choices: [], usage }))
          : [{ type: 'response.created', response: { usage: input } }, { type: 'response.in_progress', usage: breakdown },
             { type: 'response.completed', response: { usage: { ...output, reasoning_tokens: null } } }];
        for (const frame of frames) {
          for (const event of decoder.decode({ data: JSON.stringify(frame) })) encoder.push(event);
        }
        const last = eventsFrom(encoder.end().replace('data: [DONE]', '')).at(-1);
        assert.deepEqual(chat ? last.response.usage : last.usage, wanted, source + ' SSE');
      }
    }
  });
  const geminiUsage = { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 7, totalTokenCount: 20 };
  let geminiFinish = 'MAX_TOKENS';
  const geminiSource = http.createServer((req, res) => {
    req.resume();
    const stream = req.url.includes('streamGenerateContent');
    const parts = [{ text: 'partial-answer' }, { functionCall: { id: 'tool-1', name: 'lookup', args: { query: 'fixture' } }, thoughtSignature: 'sig-test' }];
    const candidate = { index: 0, content: { role: 'model', parts }, safetyRatings: [{ category: 'test' }] };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ ...candidate, finishReason: geminiFinish }], usageMetadata: geminiUsage }));
      return;
    }
    const frame = obj => 'data: ' + JSON.stringify(obj) + '\r\n\r\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // A relay may mix CRLF and LF at a chunk boundary. Do not consume the next frame's first byte.
    res.write(': keepalive\r\n\r\nid: sample\r\n' + frame({ candidates: [candidate], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } }).replace(/\r\n\r\n$/, '\r\n\n'));
    res.end(frame({ candidates: [{ index: 0, finishReason: geminiFinish }], usageMetadata: { thoughtsTokenCount: 7, totalTokenCount: 20 } }));
  });
  await new Promise(resolve => geminiSource.listen(0, '127.0.0.1', resolve));
  try {
    store.saveSettings({ maskSecrets: false });
    const model = 'gemini-usage-fixture';
    store.saveProvider({ name: model, enabled: true, format: 'gemini', baseUrl: 'http://127.0.0.1:' + geminiSource.address().port,
      models: [{ id: model, inputPrice: 1, outputPrice: 2, capabilities: { tools: true } }],
      apiKeys: [{ id: 'key', key: 'fixture', enabled: true, weight: 1, label: '' }] });
    for (const stream of [false, true]) {
      const messages = [{ role: 'user', content: 'lookup' }];
      const native = ['/v1beta/models/' + model + (stream ? ':streamGenerateContent?alt=sse' : ':generateContent'),
        { contents: [{ role: 'user', parts: [{ text: 'lookup' }] }] }, 'MAX_TOKENS'];
      geminiFinish = 'MAX_TOKENS';
      for (const [route, body, reason] of [native, ['/v1/messages', { model, stream, messages, max_tokens: 100 }, 'max_tokens'],
        ['/v1/chat/completions', { model, stream, messages }, 'length'], ['/v1/responses', { model, stream, input: 'lookup' }, 'incomplete']]) {
        const response = await post(route, body);
        const text = await response.text();
        check('Gemini truncation retains text but drops incomplete calls ' + route + ' stream=' + stream, () => {
          assert.equal(response.status, 200);
          assert(text.includes('partial-answer'));
          assert(text.includes(reason));
          assert(!/"(?:functionCall|function_call|tool_calls|tool_use|tool-1|sig-test)"/.test(text));
          if (route === native[0]) {
            assert(text.includes('safetyRatings'));
            if (stream) assert(text.includes(': keepalive') && text.includes('id: sample'));
          }
        });
      }
      geminiFinish = 'STOP';
      const good = await post(native[0], native[1]);
      const wire = await good.text();
      assert.equal(good.status, 200);
      assert.equal(wire.match(/tool-1/g)?.length, 1);
      assert(wire.includes('sig-test'));
    }
    check('Gemini native and translated streams and JSON bill each reasoning token once', () => {
      const records = store.readUsage().filter(record => record.model === model);
      assert.equal(records.length, 10);
      for (const record of records) {
        assert.deepEqual([record.inputTokens, record.outputTokens, record.reasoningTokens], [10, 10, 7]);
        assert(Math.abs(record.cost - 0.000030) < 1e-10);
      }
    });
  } finally {
    geminiSource.closeAllConnections();
    await new Promise(resolve => geminiSource.close(resolve));
  }
  // Anthropic client usage when the OpenAI provider delivers token counts with the final frame.
  let sendTerminal;
  const usageSource = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, stream } = JSON.parse(Buffer.concat(chunks));
    const isChat = req.url === '/v1/chat/completions';
    const cached = { cached_tokens: 80 };
    const usage = isChat ? { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: cached }
      : { input_tokens: 120, output_tokens: 7, input_tokens_details: cached };
    if (!stream) usage.reasoning_tokens = 0;
    const answer = isChat ? { id: 'chat', model, choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }], usage }
      : { id: 'resp', model, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }], usage };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
      return;
    }
    const frame = obj => 'data: ' + JSON.stringify(obj) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (isChat) {
      res.write(frame({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] }));
      sendTerminal = () => res.end(frame({ choices: [], usage: { prompt_tokens: ' 120 ', prompt_tokens_details: { cached_tokens: '80' } } })
        + frame({ choices: [], usage: { completion_tokens_details: { reasoning_tokens: '5' } } })
        + frame({ choices: [], usage: { completion_tokens: '7.9', prompt_tokens: null } })
        + frame({ choices: [], usage: { prompt_tokens: 0, completion_tokens: '0', prompt_tokens_details: { cached_tokens: null } } })
        + 'data: [DONE]\n\n');
    } else {
      res.write(frame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'item', call_id: 'call', name: 'lookup' } })
        + frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'item', call_id: 'call', name: 'lookup', arguments: '{}' } }));
      sendTerminal = () => res.end(frame({ type: 'response.in_progress', response: { usage: { output_tokens_details: { reasoning_tokens: 5 } } } })
        + frame({ type: 'response.incomplete', response: { status: 'incomplete', usage } }));
    }
  });
  await new Promise(resolve => usageSource.listen(0, '127.0.0.1', resolve));
  try {
    for (const format of ['openai-chat', 'openai-responses']) {
      const model = 'usage-' + format;
      store.saveProvider({ name: model, enabled: true, format, baseUrl: 'http://127.0.0.1:' + usageSource.address().port + '/v1',
        models: [{ id: model }], apiKeys: [{ id: 'key', key: 'fixture', enabled: true, weight: 1, label: '' }] });
      const expected = { input_tokens: 40, cache_read_input_tokens: 80, output_tokens: 7 };
      const message = { model, max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] };
      const result = await post('/v1/messages', message);
      assert.equal(result.status, 200);
      const jsonUsage = (await result.json()).usage;
      const stream = await call('/v1/messages', { method: 'POST', body: JSON.stringify({ ...message, stream: true }), signal: AbortSignal.timeout(5000) });
      assert.equal(stream.status, 200);
      let text = '';
      const decoder = new TextDecoder(), reader = stream.body.getReader();
      while (!text.includes('event: content_block_delta')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        text += decoder.decode(chunk.value, { stream: true });
      }
      assert(!text.includes('event: content_block_stop'));
      sendTerminal();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      const events = (text + decoder.decode()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      const records = store.readUsage().filter(record => record.model === model);
      check(format + ' sends split input/cache usage to Messages JSON and final SSE without changing the gateway total', () => {
        assert.deepEqual(jsonUsage, expected);
        assert.deepEqual(events.slice(-3).map(e => e.type), ['content_block_stop', 'message_delta', 'message_stop']);
        assert.deepEqual(events.at(-2).usage, expected);
        if (format === 'openai-responses') assert.equal(events.at(-2).delta.stop_reason, 'max_tokens');
        assert.equal(records.length, 2);
        assert(records.every(record => record.inputTokens === 120 && record.cacheRead === 80 && record.outputTokens === 7));
      });
      check(format + ' records explicit zero and split reasoning counts within the same output total', () => {
        assert.equal(records.find(record => !record.stream).reasoningTokens, 0);
        assert.equal(records.find(record => record.stream).reasoningTokens, 5);
      });
    }
  } finally {
    usageSource.closeAllConnections();
    await new Promise(resolve => usageSource.close(resolve));
  }
  check('Anthropic output preserves reported zero, optional cache creation, and original Anthropic input semantics', () => {
    const shape = (usage, upstreamFormat = 'openai-chat') => buildClientJson('anthropic', { id: 'x', model: 'x', blocks: [], stopReason: 'end_turn', usage },
      { requestId: 'x', model: 'x', clientModel: 'x', upstreamFormat }).usage;
    assert.deepEqual(shape({ inputTokens: 12, outputTokens: 0 }), { input_tokens: 12, output_tokens: 0 });
    assert.deepEqual(shape({ inputTokens: 12, outputTokens: 0, cacheReadTokens: 0 }), { input_tokens: 12, cache_read_input_tokens: 0, output_tokens: 0 });
    assert.deepEqual(shape({ inputTokens: 12, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 3 }),
      { input_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 3, output_tokens: 2 });
    assert.deepEqual(shape({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 3 }, 'anthropic'),
      { input_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 3, output_tokens: 2 });
    assert.deepEqual(shape({ inputTokens: 12, outputTokens: 2, cacheReadTokens: 17 }), { input_tokens: 12, output_tokens: 2 });
    const encoder = createEncoder('anthropic', { requestId: 'x', model: 'x', clientModel: 'x', upstreamFormat: 'openai-chat' });
    encoder.push({ type: 'usage', usage: { outputTokens: 0 } });
    const final = encoder.end().split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.deepEqual(final.find(event => event.type === 'message_delta').usage, { output_tokens: 0 });
  });
  console.log(`\n${checks} gateway/cloud/plugin regressions passed.`);
} finally {
  await gateway.stop();
  await new Promise((resolve) => upstream.close(resolve));
  // Only the absolute temporary directory created by this test is removed.
  if (path.resolve(scratch).startsWith(path.resolve(os.tmpdir()) + path.sep)) fs.rmSync(scratch, { recursive: true, force: true });
}
