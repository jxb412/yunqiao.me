/** Real delayed HTTP responses must not overwrite concurrent local provider edits. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-model-sync-')));
const bundle = path.join(scratch, 'core.cjs');
await build({ stdin: { contents: "export { fetchProviderModels } from './src/core/actions.ts'; export { AuroraStore } from './src/core/store/index.ts';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
const { fetchProviderModels, AuroraStore } = createRequire(import.meta.url)(bundle);
let received, reply, requests = 0, passed = 0;
const server = http.createServer((_request, response) => {
  requests++;
  reply = value => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
  received();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const store = new AuroraStore(path.join(scratch, 'data'));
async function check(name, mutate, verify, response = { data: [{ id: 'existing', context_window: 999 }, { id: 'remove-me' }, { id: 'discovered', context_window: 128000 }] }, format = 'openai-chat') {
  const provider = store.saveProvider({ name: 'before', baseUrl: endpoint, format, models: [{ id: 'existing', inputPrice: 2 }, { id: 'remove-me' }], apiKeys: [{ id: 'fixture', key: 'test-only-not-a-secret', enabled: true, weight: 1, label: 'test' }] });
  const ready = new Promise(resolve => { received = resolve; });
  const pending = fetchProviderModels({ store }, { providerId: provider.id });
  await ready;
  await mutate(provider);
  reply(response);
  const result = await pending;
  verify(result, store.getProvider(provider.id), provider);
  passed++; console.log('PASS', name);
}
try {
  {
    const p = store.saveProvider({ name: 'manual-model', baseUrl: endpoint, models: [{ id: 'old' }] });
    const other = new AuroraStore(store.dir);
    other.saveProvider({ id: p.id, models: [{ id: 'new-from-discovery', contextWindow: 98765 }] });
    store.appendProviderModel(p.id, 'manual model');
    const saved = store.getProvider(p.id);
    assert.deepEqual(saved.models.map(m => m.id), ['new-from-discovery', 'manual model']);
    assert.equal(saved.models[0].contextWindow, 98765);
    store.appendProviderModel(p.id, 'new-from-discovery');
    assert.deepEqual(store.getProvider(p.id), saved);
    other.providers.invalidate();
    other.deleteProvider(p.id);
    assert.throws(() => store.appendProviderModel(p.id, 'another'), /已被删除/);
    assert.equal(store.getProvider(p.id), undefined);
    console.log('PASS Manual model addition keeps concurrent discoveries, metadata and deletions');
  }
  await check('Deleted providers stay deleted after a delayed models response', p => store.deleteProvider(p.id), (result, current) => { assert.equal(result.ok, false); assert.equal(current, undefined); });
  await check('Discovery merges with model and provider edits made by a second store', p => {
    new AuroraStore(store.dir).saveProvider({ id: p.id, name: 'external edit', models: [{ id: 'existing', inputPrice: 7 }, { id: 'manual' }] });
  }, (result, current) => {
    assert.equal(result.ok, true); assert.equal(current.name, 'external edit');
    assert.deepEqual(current.models.map(model => model.id), ['existing', 'manual', 'discovered']);
    assert.equal(current.models[0].inputPrice, 7); assert.deepEqual(result.models, current.models);
  });
  await check('A second store deleting the provider discards an in-flight discovery', p => {
    new AuroraStore(store.dir).deleteProvider(p.id);
  }, (result, current) => {
    assert.equal(result.ok, false); assert.deepEqual(result.models, []); assert.equal(current, undefined);
  });
  await check('Concurrent model deletion and price/name edits survive synchronization', p => store.saveProvider({ ...p, name: 'edited', models: [{ id: 'existing', inputPrice: 9, capabilities: { tools: true } }] }), (result, current) => {
    assert.equal(result.ok, true); assert.equal(result.added, 1); assert.equal(current.name, 'edited');
    assert.deepEqual(current.models.map(m => m.id), ['existing', 'discovered']);
    assert.equal(current.models[0].inputPrice, 9); assert.equal(current.models[0].contextWindow, undefined); assert.equal(current.models[0].capabilities.tools, true);
  });
  await check('Changing the API endpoint discards the previous service response', p => store.saveProvider({ ...p, baseUrl: endpoint + '/changed' }), (result, current) => { assert.equal(result.ok, false); assert.match(result.message, /连接配置已变化/); assert.equal(current.models.length, 2); });
  await check('Rotating API credentials discards the previous account response', p => store.saveProvider({ ...p, apiKeys: [{ ...p.apiKeys[0], key: 'rotated-test-only-key' }] }), (result, current) => { assert.equal(result.ok, false); assert.equal(current.apiKeys[0].key, 'rotated-test-only-key'); assert.equal(current.models.length, 2); });
  await check('Mixed invalid model records do not discard valid models or save invalid limits', () => {}, (result, current) => {
    assert.equal(result.ok, true); assert.equal(result.added, 2);
    assert.deepEqual(current.models.map(m => m.id), ['existing', 'remove-me', 'good', 'bounded']);
    assert.equal(current.models[2].contextWindow, undefined); assert.equal(current.models[3].contextWindow, 32000);
  }, { data: [null, 5, { id: 12 }, { id: 'bad\nid' }, { id: 'good', context_window: -1 }, { id: 'good' }, { name: 'models/bounded', inputTokenLimit: 32000 }] });
  await check('Explicit catalog limits also fill existing manual IDs without adding models or replacing prices', () => {}, (result, current) => {
    assert.equal(result.ok, true); assert.equal(result.added, 0); assert.equal(result.updated, 2);
    assert.deepEqual(current.models, [
      { id: 'existing', inputPrice: 2, contextWindow: 128000, maxOutput: 16000, capabilities: { tools: false } },
      { id: 'remove-me', contextWindow: 64000, maxOutput: 4096, capabilities: { tools: true } },
    ]);
  }, { data: [
    { id: 'existing', context_window: 0, max_input_tokens: 128000, max_output_tokens: 16000, supports_function_calling: false, inputPrice: 8 },
    { id: 'remove-me', context_length: 64000, output_token_limit: 4096, capabilities: { tools: true }, supports_function_calling: false },
  ] });
  await check('Model catalog accepts native Gemini input/output limits and rejects malformed metadata', () => {}, (result, current) => {
    assert.equal(result.ok, true);
    assert.deepEqual(current.models.slice(2), [{ id: 'good', contextWindow: 8000, maxOutput: 4000 }, { id: 'bad' }]);
  }, { models: [
    { name: 'models/good', inputTokenLimit: 8000, outputTokenLimit: 4000 },
    { name: 'models/bad', context_length: Number.MAX_SAFE_INTEGER + 1, max_input_tokens: '2048', outputTokenLimit: -1, max_output_tokens: 1.5, capabilities: { tools: 'true' } },
  ] }, 'gemini');
  await check('显式 reasoning 元数据规范化且不覆盖本地或并发能力设置', p => store.saveProvider({ ...p,
    models: [{ id: 'existing', capabilities: { tools: true, thinking: false } }, { id: 'remove-me' }] }), (result, current) => {
    assert.equal(result.ok, true);
    const models = Object.fromEntries(current.models.map(model => [model.id, model]));
    assert.deepEqual(models.existing.capabilities, { tools: true, thinking: false });
    assert.equal(models['remove-me'].capabilities.thinking, true);
    assert.equal(models['gpt-6.2-sol'].capabilities.thinking, true);
    assert.equal(models['explicit-off'].capabilities.thinking, false);
    assert.equal(models['capability-off'].capabilities.thinking, false);
    assert.equal(models['unknown-reasoning'].capabilities, undefined);
  }, { data: [
    { id: 'existing', reasoning: true }, { id: 'remove-me', capabilities: { reasoning: true } },
    { id: 'gpt-6.2-sol', reasoning: true }, { id: 'explicit-off', reasoning: false },
    { id: 'capability-off', capabilities: { thinking: false, reasoning: true }, reasoning: true },
    { id: 'unknown-reasoning', reasoning: 'true' },
  ] });
  const original = store.saveProvider.bind(store);
  await check('Image capability metadata preserves explicit and concurrent local choices', p => store.saveProvider({ ...p,
    models: [{ id: 'existing', capabilities: { tools: true, vision: false } }, { id: 'remove-me' }] }), (result, current) => {
    assert.equal(result.ok, true);
    const models = Object.fromEntries(current.models.map(model => [model.id, model]));
    assert.deepEqual(models.existing.capabilities, { tools: true, vision: false });
    assert.equal(models['remove-me'].capabilities.vision, true);
    assert.equal(models['modality-image'].capabilities.vision, true);
    assert.equal(models['modality-text'].capabilities.vision, false);
    assert.equal(models['explicit-off'].capabilities.vision, false);
    assert.equal(models['nested-image'].capabilities.vision, true);
    for (const id of ['unknown', 'invalid', 'empty']) assert.equal(models[id].capabilities, undefined);
  }, { data: [
    { id: 'existing', vision: true }, { id: 'remove-me', capabilities: { vision: true } },
    { id: 'modality-image', input_modalities: ['text', 'image'] }, { id: 'modality-text', input_modalities: ['text'] },
    { id: 'explicit-off', capabilities: { vision: false }, input_modalities: ['text', 'image'] },
    { id: 'nested-image', architecture: { input_modalities: ['text', 'image'] } },
    { id: 'unknown' }, { id: 'invalid', vision: 'true', input_modalities: [null] }, { id: 'empty', input_modalities: [] },
  ] });
  try {
    await check('Local persistence errors remain explicit without retrying another endpoint', () => { store.saveProvider = () => { throw new Error('fixture full disk'); }; }, (result, current) => {
      assert.equal(result.ok, false); assert.match(result.message, /本地保存失败/); assert.equal(current.models.length, 2);
    });
  } finally { store.saveProvider = original; }
  await check('Discovery skips explicit non-chat primary endpoints and keeps unclassified or vision-capable chat models', () => {}, (result, current) => {
    assert.equal(result.ok, true);
    assert.deepEqual(current.models.map(model => model.id), ['existing', 'remove-me', 'vision-chat', 'unlabelled', 'unknown-type', 'wrong-shape', 'empty-types']);
    assert.equal(current.models[0].inputPrice, 2);
    assert.equal(current.models[0].capabilities, undefined);
    assert.equal(current.models[2].capabilities.vision, true);
  }, { data: [
    { id: 'existing', supported_endpoint_types: ['image-generation'], vision: true },
    { id: 'gemini-nano-banana', supported_endpoint_types: ['image-generation', 'openai'] },
    { id: 'seedance', supported_endpoint_types: ['openai-video'] },
    { id: 'vectors', supported_endpoint_types: ['embeddings'] },
    { id: 'ranker', supported_endpoint_types: ['jina-rerank'] },
    { id: 'vision-chat', supported_endpoint_types: ['openai', 'image-generation'], vision: true },
    { id: 'unlabelled' }, { id: 'unknown-type', supported_endpoint_types: ['future-protocol'] },
    { id: 'wrong-shape', supported_endpoint_types: 'embeddings' }, { id: 'empty-types', supported_endpoint_types: [] },
  ] });
  await check('A non-chat-only list reports the reason and preserves concurrent edits', p => store.saveProvider({
    ...p, models: [{ id: 'existing', displayName: 'Manually edited' }],
  }), (result, current) => {
    assert.equal(result.ok, false);
    assert.match(result.message, /对话模型/);
    assert.deepEqual(result.models, current.models);
    assert.deepEqual(current.models.map(model => model.id), ['existing']);
    assert.equal(current.models[0].displayName, 'Manually edited');
  }, { data: [{ id: 'seedance', supported_endpoint_types: ['openai-video'] }] });
  const declaredCatalog = { data: [
    { id: 'existing', supported_endpoints: ['/v1/embeddings'], vision: true },
    { id: 'response-only', supported_endpoints: ['/v1/responses'] },
    { id: 'chat-only', supported_endpoints: ['/v1/chat/completions'] },
    { id: 'messages-only', supported_endpoints: ['/v1/messages'] },
    { id: 'genai-only', supported_endpoints: ['/v1beta/models/gemini:generateContent'] },
    { id: 'two-protocols', supported_endpoints: ['/v1/responses', '/v1/chat/completions'] },
    { id: 'secondary-chat', supported_endpoint_types: ['openai-response', 'openai'] },
    { id: 'video-only', supported_endpoints: ['/v1/videos'] },
    { id: 'transcriber', supported_endpoints: ['/v1/audio/transcriptions'], architecture: { output_modalities: ['text'] } },
    { id: 'chat-image-output', supported_endpoints: ['/v1/chat/completions'], architecture: { output_modalities: ['image'] } },
    { id: 'video-output', output_modalities: ['video'] },
    { id: 'speech-output', modalities: { output: ['audio'] } },
    { id: 'vision-chat', input_modalities: ['text', 'image'], architecture: { output_modalities: ['text'] } },
    { id: 'text-and-image', output_modalities: ['image', 'text'] },
    { id: 'unknown-path', supported_endpoints: ['/vendor/custom-responses'] },
    { id: 'unknown-alternative', supported_endpoints: ['/v1/videos', '/vendor/future'] },
    { id: 'unknown-output', output_modalities: ['future'] },
    { id: 'malformed', supported_endpoints: 'responses', output_modalities: [null] },
  ] };
  for (const [format, expected] of [
    ['openai-chat', ['chat-only', 'two-protocols', 'secondary-chat']],
    ['openai-responses', ['response-only', 'two-protocols', 'secondary-chat']],
    ['anthropic', ['messages-only']],
    ['gemini', ['genai-only']],
  ]) {
    await check('Discovery respects declared endpoints and text output for ' + format, () => {}, (result, current) => {
      assert.equal(result.ok, true);
      assert.deepEqual(current.models.map(model => model.id), ['existing', 'remove-me', ...expected, 'vision-chat',
        'text-and-image', 'unknown-path', 'unknown-alternative', 'unknown-output', 'malformed']);
      assert.equal(current.models[0].inputPrice, 2);
      assert.equal(current.models[0].capabilities, undefined);
      assert.equal(current.models.find(model => model.id === 'vision-chat').capabilities.vision, true);
    }, declaredCatalog, format);
  }
  await check('Gemini model discovery honors declared native methods', () => {}, (result, current) => {
    assert.equal(result.ok, true);
    assert.deepEqual(current.models.map(model => model.id), ['existing', 'remove-me', 'multimethod', 'future']);
  }, { models: [{ name: 'models/embedding', supportedGenerationMethods: ['embedContent', 'countTokens'] },
    { name: 'models/multimethod', supportedGenerationMethods: ['countTokens', 'generateContent'] },
    { name: 'models/future', supportedGenerationMethods: ['futureMethod'] }] }, 'gemini');
  assert.equal(requests, passed);
  const observed = [];
  const destination = http.createServer((request, response) => {
    observed.push(request.headers);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'fixture-destination' }] }));
  });
  await new Promise(resolve => destination.listen(0, '127.0.0.1', resolve));
  try {
    const newBase = `http://127.0.0.1:${destination.address().port}`;
    const key = (id, value) => ({ id, key: value, label: id, enabled: true, weight: 1 });
    const args = { name: 'origin fixture', baseUrl: endpoint, apiKeys: [key('one', 'old-one'), key('two', 'old-two')],
      headers: { Authorization: 'Bearer old-auth', 'X-Custom': 'old-header' }, balanceQuery: { adapter: 'custom',
        url: endpoint + '/balance', auth: 'token', token: 'old-balance', balancePath: 'remaining', headers: { Cookie: 'old-cookie' } } };
    for (const fullDraft of [true, false]) {
      const source = store.saveProvider(args);
      const retained = store.saveProvider({ id: source.id, baseUrl: endpoint + '/v1' });
      assert.deepEqual(retained.apiKeys, source.apiKeys); assert.deepEqual(retained.headers, source.headers); assert.deepEqual(retained.balanceQuery, source.balanceQuery);
      const saved = store.saveProvider({ ...(fullDraft ? retained : { id: source.id }), baseUrl: newBase });
      assert(saved.apiKeys.every(item => !item.key)); assert.equal(saved.headers, undefined); assert.equal(saved.balanceQuery, undefined);
      const discovered = await fetchProviderModels({ store }, { providerId: saved.id });
      assert.equal(discovered.ok, true); assert(!JSON.stringify(observed.at(-1)).includes('old-'));
    }
    const source = store.saveProvider(args);
    const saved = store.saveProvider({ ...source, baseUrl: newBase, apiKeys: [key('replacement', 'new-key'), key('copied', 'old-two')],
      headers: { authorization: 'Bearer old-auth', 'X-Old-Under-Another-Name': 'old-header', 'X-New': 'new-header' } });
    assert.deepEqual(saved.apiKeys.map(item => item.key), ['new-key', '']); assert.deepEqual(saved.headers, { 'X-New': 'new-header' });
    const discovered = await fetchProviderModels({ store }, { providerId: saved.id });
    assert.equal(discovered.ok, true); assert.equal(observed.at(-1).authorization, 'Bearer new-key'); assert.equal(observed.at(-1)['x-new'], 'new-header');
    assert(!JSON.stringify(observed.at(-1)).includes('old-')); assert.equal(observed.length, 3);
    passed += 3; console.log('PASS origin isolation for full drafts, partial saves and explicit replacement credentials');
  } finally { destination.closeAllConnections(); await new Promise(resolve => destination.close(resolve)); }
  async function checkPages(format, pageResponse, verify, suffix = '') {
    const pages = [];
    const upstream = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      pages.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), headers: request.headers });
      const { body, status = 200, raw, type = 'application/json', disconnect } = pageResponse(pages.length);
      if (disconnect) return response.destroy();
      response.writeHead(status, { 'content-type': type });
      response.end(raw ?? JSON.stringify(body));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const provider = store.saveProvider({ name: 'paged catalog', format,
        baseUrl: `http://127.0.0.1:${upstream.address().port}/relay${suffix}`, models: [{ id: 'kept', inputPrice: 3 }],
        apiKeys: [{ id: 'fixture', key: 'paging-fixture', label: '', enabled: true, weight: 1 }] });
      const result = await fetchProviderModels({ store }, { providerId: provider.id });
      verify({ result, pages, saved: store.getProvider(provider.id).models });
      passed++;
    } finally { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
  }
  const token = 'opaque/+&=?%';
  await checkPages('openai-responses', page => ({ body: page === 1
    ? { data: [{ id: 'gpt-6', capabilities: { thinking: false } }], has_more: true, last_id: token }
    : { data: [{ id: 'gpt-6', max_input_tokens: 64000, max_output_tokens: 4000, capabilities: { thinking: true, tools: true } }] } }),
  ({ result, saved }) => {
    assert.equal(result.added, 1);
    assert.deepEqual(saved[1], { id: 'gpt-6', contextWindow: 64000, maxOutput: 4000, capabilities: { thinking: false, tools: true } });
  });
  for (const [suffix, expected] of [['/v1beta/openai/v1/', '/relay/v1beta/models'], ['/v1alpha', '/relay/v1alpha/models']]) {
    await checkPages('gemini', () => ({ body: { models: [{ name: 'models/fixture' }] } }), ({ result, pages }) => {
      assert.equal(result.ok, true);
      assert.deepEqual(pages.map(p => p.path), [expected]);
    }, suffix);
  }
  await checkPages('gemini', page => ({ body: page === 1 ? { models: [], nextPageToken: token }
    : { models: [{ name: 'models/gemini-page-two', inputTokenLimit: 48000 }, { name: 'models/kept' }] } }), ({ result, pages, saved }) => {
    assert.equal(result.ok, true); assert.equal(result.added, 1);
    assert.deepEqual(saved.map(m => m.id), ['kept', 'gemini-page-two']); assert.equal(saved[0].inputPrice, 3);
    assert.equal(saved[1].contextWindow, 48000); assert.deepEqual(pages.map(p => p.query), [{}, { pageToken: token }]);
    assert(pages.every(p => p.path === '/relay/v1beta/models' && p.headers['x-goog-api-key'] === 'paging-fixture'));
  });
  for (const format of ['anthropic', 'openai-chat', 'openai-responses']) {
    await checkPages(format, page => ({ body: page === 1 ? { data: [{ id: 'model-first' }], has_more: true, last_id: token }
      : { data: [{ id: 'model-first' }, { id: 'model-second' }], has_more: false, last_id: 'unused' } }), ({ result, pages, saved }) => {
      assert.equal(result.ok, true); assert.equal(result.added, 2);
      assert.deepEqual(saved.map(m => m.id), ['kept', 'model-first', 'model-second']);
      assert.deepEqual(pages.map(p => p.query), [{}, { after_id: token }]);
      assert(pages.every(p => p.path === '/relay/v1/models'));
      for (const page of pages) {
        if (format === 'anthropic') assert.equal(page.headers['x-api-key'], 'paging-fixture');
        else assert.equal(page.headers.authorization, 'Bearer paging-fixture');
      }
    });
  }
  function incomplete({ result, saved }) {
    assert.equal(result.ok, false); assert.match(result.message, /模型列表/); assert.deepEqual(saved, [{ id: 'kept', inputPrice: 3 }]); assert.deepEqual(result.models, saved);
  }
  const privateMarker = 'private-upstream-fixture';
  const denied = { status: 403, raw: ' <!DOCTYPE html><title>' + privateMarker + '</title>' };
  const missing = { status: 404, body: { message: 'missing' } };
  for (const [first, second, message] of [
    [denied, missing, /403.*网页/],
    [missing, { ...denied, status: 401, type: 'text/html' }, /401.*网页/],
    [{ status: 401, body: { error: { message: privateMarker } } }, missing, /401.*认证/],
    [{ status: 403, body: { error: privateMarker } }, missing, /403.*权限/],
    [{ status: 429, body: {} }, missing, /429.*限流/],
    [{ status: 503, body: {} }, missing, /503.*服务/],
    [{ disconnect: true }, missing, /网络/],
    [{ body: { data: [] } }, missing, /列表为空/],
    [{ raw: '<html>' + privateMarker }, missing, /网页/],
    [{ body: { error: privateMarker } }, missing, /返回错误/],
    [{ body: { success: false, msg: privateMarker, data: [{ id: 'stale' }] } }, missing, /返回错误/],
    [{ raw: 'broken' }, missing, /格式/],
    [missing, missing, /404.*手动添加/],
  ]) {
    await checkPages('openai-chat', page => page === 1 ? first : second, context => {
      incomplete(context);
      assert.equal(context.pages.length, 2);
      assert.match(context.result.message, message);
      assert.doesNotMatch(JSON.stringify(context.result), /private-upstream-fixture|paging-fixture|<html|127\.0\.0\.1/);
    });
  }
  await checkPages('openai-chat', page => page === 1 ? denied : { body: { data: [{ id: 'fallback-chat' }] } }, ({ result, saved }) => {
    assert.equal(result.ok, true);
    assert.deepEqual(saved.map(m => m.id), ['kept', 'fallback-chat']);
  });
  await checkPages('anthropic', page => page === 1 ? { body: { data: [{ id: 'partial' }], has_more: true, last_id: 'continue' } }
    : denied, context => {
    incomplete(context);
    assert.equal(context.pages.length, 2);
    assert.match(context.result.message, /第 2 页.*403.*网页/);
  });
  await checkPages('gemini', page => page === 1 ? { body: { models: [{ name: 'models/partial' }], nextPageToken: 'next' } }
    : { body: { success: false, msg: privateMarker, models: [{ name: 'models/stale' }] } }, context => {
    incomplete(context); assert.equal(context.pages.length, 2);
    assert.match(context.result.message, /第 2 页.*返回错误/); assert(!JSON.stringify(context.result).includes(privateMarker));
  });
  console.log('PASS Actionable failures, private errors, 404 precedence, alternate path and interrupted pagination');
  await checkPages('gemini', page => ({ body: { models: [{ name: 'models/partial' }], nextPageToken: String(page % 2) } }), context => {
    incomplete(context); assert.equal(context.pages.length, 3);
  });
  await checkPages('anthropic', page => page === 1 ? { body: { data: [{ id: 'partial' }], has_more: true, last_id: 'next' } }
    : { status: 503, body: { error: 'unavailable' } }, context => {
    incomplete(context); assert.equal(context.pages.length, 2); assert.match(context.result.message, /2/);
  });
  await checkPages('anthropic', () => ({ body: { data: [{ id: 'partial' }], has_more: true } }), context => {
    incomplete(context); assert.equal(context.pages.length, 1);
  });
  await checkPages('openai-responses', () => ({ body: { data: [{ id: 'partial' }], has_more: true, last_id: token } }), context => {
    incomplete(context); assert.equal(context.pages.length, 2);
  });
  await checkPages('anthropic', () => ({ body: { data: [{ id: 'partial' }], has_more: 'true', last_id: 'invalid' } }), context => {
    incomplete(context); assert.equal(context.pages.length, 1);
  });
  await checkPages('gemini', page => ({ body: page === 1 ? { models: Array(10000).fill({ name: 'models/partial' }), nextPageToken: 'next' }
    : { models: [{ name: 'models/overflow' }] } }), context => {
    incomplete(context); assert.equal(context.pages.length, 2);
  });
  for (const complete of [false, true]) {
    await checkPages('gemini', page => ({ body: { models: [{ name: 'models/page-' + page }],
      nextPageToken: complete && page === 100 ? '' : String(page) } }), context => {
      assert.equal(context.pages.length, 100);
      if (complete) { assert.equal(context.result.ok, true); assert.equal(context.result.added, 100); }
      else incomplete(context);
    });
  }
  console.log('PASS Gemini, Anthropic and OpenAI-compatible catalog pagination, escaping, atomic failure and final-page bounds');
  console.log(`Model synchronization: ${passed} checks passed.`);
} finally {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  assert(path.basename(scratch).startsWith('yunqiao-model-sync-') && fs.realpathSync(path.dirname(scratch)) === fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
