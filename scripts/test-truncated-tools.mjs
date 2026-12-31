import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

async function loadProtocol() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-tool-events-'));
  try {
    const outfile = path.join(dir, 'protocol.cjs');
    await build({ entryPoints: ['src/core/protocol/index.ts'], bundle: true, platform: 'node', format: 'cjs', outfile });
    return createRequire(import.meta.url)(outfile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const { parseUpstreamJson, parseClientRequest, buildUpstreamHttp, nativeRequestBody, buildClientJson, createDecoder, createEncoder } = await loadProtocol();
const context = upstreamFormat => ({ requestId: 'test', model: 'model', clientModel: 'model', upstreamFormat, customToolNames: ['edit'] });
const events = wire => wire.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
const call = (index, args, name = 'lookup') => ({ index, id: 'call-' + index, type: 'function', function: { name, arguments: args } });
const usage = { prompt_tokens: 13, completion_tokens: 7 };
const interrupted = [['length', 'max_output_tokens'], ['content_filter', 'content_filter'], ['error', undefined]];

// A sibling with explicit {} is complete. A missing argument event must never
// turn into the same {} through a default value or a synthetic _raw object.
for (const [finish, reason] of interrupted) {
  for (const [args, complete] of [[undefined, false], ['{"x":', false], ['null', false], ['[]', false], ['{}', true], ['{"x":1}', true]]) {
    const decoder = createDecoder('openai-chat');
    const encoder = createEncoder('openai-responses', context('openai-chat'));
    const send = obj => decoder.decode({ data: JSON.stringify(obj) }).map(e => encoder.push(e)).join('');
    const tools = [call(0, '{}'), call(1, args), call(2, '{"input":"private', 'edit'), call(3, '{"last":true}')];
    let wire = send({ choices: [{ delta: { content: 'partial text', tool_calls: tools } }] });
    assert(!wire.includes('private'));
    if (finish === 'error') {
      wire += send({ choices: [{ finish_reason: 'length' }] });
      wire += send({ error: { message: 'interrupted' }, usage });
    } else {
      wire += send({ choices: [{ finish_reason: finish }] });
      wire += send({ choices: [], usage }); // A late counters-only frame.
    }
    wire += encoder.end();
    assert.equal(encoder.end(), '');
    assert.equal(encoder.push({ type: 'stop', stopReason: 'end_turn' }), '');
    assert(!wire.includes('private'));
    const frames = events(wire);
    const terminal = frames.at(-1);
    assert.equal(terminal.type, finish === 'error' ? 'response.failed' : 'response.incomplete');
    assert.equal(terminal.response.incomplete_details?.reason, reason);
    assert.equal(terminal.response.error?.message, finish === 'error' ? 'interrupted' : undefined);
    assert.equal(terminal.response.usage.total_tokens, 20);
    assert.equal(terminal.response.output[0].content[0].text, 'partial text');
    assert.equal(terminal.response.output[0].status, 'incomplete');
    assert(!frames.some(f => f.type === 'response.completed' || f.type === 'response.custom_tool_call_input.done'));
    const expected = complete ? [0, 1, 3] : [0, 3];
    assert.deepEqual(frames.filter(f => f.type === 'response.function_call_arguments.done').map(f => f.output_index), expected.map(i => i + 1));
    const done = frames.filter(f => f.type === 'response.output_item.done' && f.item.type !== 'message').map(f => f.item);
    assert.deepEqual(done.map(t => t.call_id), expected.map(i => tools[i].id));
    assert.deepEqual(done.map(t => t.arguments), expected.map(i => tools[i].function.arguments));
    assert.deepEqual(terminal.response.output.slice(1), done);
    if (finish === 'error') continue;
    const parsed = parseUpstreamJson('openai-chat', { choices: [{ message: { content: 'text', tool_calls: tools }, finish_reason: finish }], usage });
    const json = buildClientJson('openai-responses', parsed, context('openai-chat'));
    assert.equal(json.status, 'incomplete');
    assert.equal(json.incomplete_details.reason, reason);
    assert.equal(json.output[0].content[0].text, 'text');
    assert.equal(json.usage.total_tokens, 20);
    assert.deepEqual(json.output.slice(1).map(t => t.call_id), done.map(t => t.call_id));
  }
}

for (const [stop, reason] of [['max_tokens', 'max_output_tokens'], ['model_context_window_exceeded', 'max_output_tokens'], ['refusal', 'content_filter']]) {
  const encoder = createEncoder('openai-responses', context('anthropic'));
  const decoder = createDecoder('anthropic');
  const frames = [
    { type: 'message_start', message: { usage: { input_tokens: 13 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'hi' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'lookup', id: 'unfinished', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 7 } },
  ];
  const wire = frames.flatMap(f => decoder.decode({ data: JSON.stringify(f) })).map(e => encoder.push(e)).join('') + encoder.end();
  const response = events(wire).at(-1).response;
  assert.equal(response.incomplete_details.reason, reason);
  assert.equal(response.usage.total_tokens, 20);
  assert.equal(response.output.length, 1);
  assert.equal(response.output[0].content[0].text, 'hi');
  assert(!wire.includes('response.function_call_arguments.done'));
  const parsed = parseUpstreamJson('anthropic', { stop_reason: stop, content: [
    { type: 'tool_use', id: 'bad', name: 'lookup' }, { type: 'tool_use', id: 'ok', name: 'lookup', input: {} },
  ] });
  assert.deepEqual(buildClientJson('openai-responses', parsed, context('anthropic')).output.map(item => item.call_id), ['ok']);
}

for (const [reason, chatStop, anthropicStop, geminiStop] of [
  ['max_output_tokens', 'length', 'max_tokens', 'MAX_TOKENS'], ['content_filter', 'content_filter', 'refusal', 'SAFETY'],
]) {
  const response = { status: 'incomplete', incomplete_details: { reason }, output: [
    { type: 'message', content: [{ type: 'output_text', text: 'visible' }] },
    { type: 'function_call', call_id: 'incomplete', name: 'lookup', status: 'incomplete', arguments: '{}' },
    { type: 'function_call', call_id: 'partial', name: 'lookup', arguments: '{"a":' },
  ] };
  const ctx = context('openai-responses');
  const parsed = parseUpstreamJson('openai-responses', response);
  const events = createDecoder('openai-responses').decode({ data: JSON.stringify({ type: 'response.incomplete', response }) });
  assert.deepEqual(events.map(e => e.type), ['text_delta', 'stop']);
  assert.equal(events.at(-1).stopReason, parsed.stopReason);
  assert.deepEqual(parsed.blocks, [{ type: 'text', text: 'visible' }]);
  assert.equal(buildClientJson('openai-chat', parsed, ctx).choices[0].finish_reason, chatStop);
  assert.equal(buildClientJson('anthropic', parsed, ctx).stop_reason, anthropicStop);
  assert.equal(buildClientJson('gemini', parsed, ctx).candidates[0].finishReason, geminiStop);
  const frame = { candidates: [{ finishReason: geminiStop, content: { parts: [{ text: 'visible' }, { functionCall: { name: 'lookup', args: {} } }] } }] };
  const json = buildClientJson('openai-responses', parseUpstreamJson('gemini', frame), context('gemini'));
  assert.equal(json.incomplete_details.reason, reason);
  assert.equal(json.output.length, 1);
  const decoded = createDecoder('gemini').decode({ data: JSON.stringify(frame) });
  assert.equal(decoded.at(-1).stopReason, parsed.stopReason);
  assert(!decoded.some(event => event.type === 'tool_start'));
}

const normal = createEncoder('openai-responses', context('openai-chat'));
normal.push({ type: 'tool_start', index: 1, name: 'lookup', id: 'call' });
assert.match(normal.push({ type: 'tool_delta', index: 1, json: '{"x":' }), /function_call_arguments.delta/);
normal.push({ type: 'tool_delta', index: 1, json: '1}' });
normal.push({ type: 'stop', stopReason: 'tool_use' });
const last = events(normal.end()).at(-1);
assert.equal(last.type, 'response.completed');
assert.equal(last.response.output[0].arguments, '{"x":1}');

// [DONE] without finish_reason is not a guarantee that a function is ready.
for (const partial of ['', '{"unterminated":']) {
  const stream = createEncoder('openai-responses', context('openai-chat'));
  stream.push({ type: 'tool_start', index: 0, id: 'first', name: 'lookup' });
  stream.push({ type: 'tool_delta', index: 0, json: '{}' });
  stream.push({ type: 'tool_start', index: 1, id: 'broken', name: 'lookup' });
  stream.push({ type: 'tool_delta', index: 1, json: partial });
  const frames = events(stream.end());
  assert.equal(frames.at(-1).type, 'response.failed');
  assert.equal(frames.at(-1).response.error.code, 'invalid_tool_arguments');
  assert.deepEqual(frames.at(-1).response.output.map(item => item.call_id), ['first']);
  assert(!frames.some(frame => frame.output_index === 1));
  assert(stream.error);
}

// A misleading success marker must not turn an incomplete argument into an executable object.
{
  const calls = [call(0, '{}'), call(1, '{"unfinished":')];
  const ctx = context('openai-chat');
  const partial = parseUpstreamJson('openai-chat', { choices: [{ message: { tool_calls: calls }, finish_reason: 'tool_calls' }], usage });
  assert.equal(partial.stopReason, 'error');
  const json = buildClientJson('openai-responses', partial, ctx);
  assert.equal(json.status, 'failed');
  assert.equal(json.usage.total_tokens, 20);
  assert.deepEqual(json.output.map(item => item.call_id), ['call-0']);
  assert(!JSON.stringify(json).includes('_raw'));
  const decoder = createDecoder('openai-chat'), encoder = createEncoder('openai-responses', ctx);
  for (const e of decoder.decode({ data: JSON.stringify({ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }], usage }) })) encoder.push(e);
  const out = events(encoder.end());
  assert.equal(out.at(-1).type, 'response.failed');
  assert.deepEqual(out.at(-1).response.output.map(item => item.call_id), ['call-0']);
  assert(!out.some(e => e.type === 'response.function_call_arguments.done' && e.output_index === 1));
}

const descriptions = [undefined, null, '', ' \t ', '  preserve this  '];
const tools = descriptions.map((description, i) => ({ name: 'lookup' + i, description, input_schema: { type: 'object' } }));
const ir = parseClientRequest('anthropic', { model: 'm', messages: [], tools });
for (const format of ['openai-chat', 'openai-responses']) {
  const request = buildUpstreamHttp(ir, { format, apiKey: '', baseUrl: 'https://example.invalid', model: 'm' }, 'anthropic');
  const translated = JSON.parse(request.body).tools.map(tool => (tool.function ?? tool).description);
  assert.deepEqual(translated, ['lookup0', 'lookup1', 'lookup2', 'lookup3', '  preserve this  ']);
  const native = { tools: [{ type: 'function', name: 'lookup', description: '  ' }] };
  assert.deepEqual(nativeRequestBody(format, native, 'm').tools, native.tools);
}
assert.deepEqual(ir.tools.map(t => t.description), descriptions);
for (const incomplete_details of [undefined, { reason: 'unknown' }]) {
  const result = parseUpstreamJson('openai-responses', { status: 'incomplete', output: [], incomplete_details });
  assert.notEqual(result.stopReason, 'max_tokens');
}

function encoded(source, request, format, target = {}) {
  return JSON.parse(buildUpstreamHttp(parseClientRequest(source, request), {
    format, model: 'gpt-5.4', baseUrl: 'https://example.invalid', apiKey: '', ...target,
  }, source).body);
}
for (const [source, option] of [
  ['anthropic', { thinking: { type: 'disabled' } }],
  ['openai-chat', { thinking: { type: 'disabled' } }],
  ['openai-chat', { enable_thinking: false }],
  ['openai-chat', { reasoning_effort: ' ', reasoning: { effort: 'none' } }],
  ['openai-responses', { reasoning: { effort: 'none' } }],
  ['openai-responses', { reasoning: { effort: '   ' }, enable_thinking: false }],
]) {
  const req = { model: 'model', ...option };
  assert.equal(parseClientRequest(source, req).reasoning, 'none');
  assert.equal(encoded(source, req, 'openai-chat', { thinkingField: 'enable_thinking' }).enable_thinking, false);
  assert.equal(encoded(source, req, 'openai-chat').reasoning_effort, 'none');
  assert.deepEqual(encoded(source, req, 'openai-responses').reasoning, { effort: 'none' });
  assert.deepEqual(encoded(source, req, 'anthropic', { supportsThinking: true }).thinking, { type: 'disabled' });
  for (const disabled of [{ thinkingField: 'none' }, { supportsThinking: false, thinkingField: 'enable_thinking' }]) {
    const chat = encoded(source, req, 'openai-chat', disabled);
    assert.equal(chat.reasoning_effort, undefined);
    assert.equal(chat.enable_thinking, undefined);
    assert.equal(encoded(source, req, 'openai-responses', disabled).reasoning, undefined);
    assert.equal(encoded(source, req, 'anthropic', disabled).thinking, undefined);
  }
  for (const model of ['o3', 'openai/o4-mini', 'gpt-5-2025-08-07']) {
    assert.equal(encoded(source, req, 'openai-chat', { model }).reasoning_effort, undefined);
    assert.equal(encoded(source, req, 'openai-responses', { model }).reasoning, undefined);
  }
  assert.deepEqual(nativeRequestBody(source, req, 'model'), req);
}
const explicit = { reasoning_effort: 'high', reasoning: { effort: 'low' }, enable_thinking: false };
assert.equal(parseClientRequest('openai-chat', explicit).reasoning, 'high');
assert.equal(parseClientRequest('openai-responses', explicit).reasoning, 'low');
assert.equal(encoded('openai-chat', explicit, 'openai-responses', { model: 'o3' }).reasoning.effort, 'high');
assert.equal(parseClientRequest('openai-chat', { enable_thinking: true }).reasoning, 'medium');
assert.equal(parseClientRequest('openai-chat', { enable_thinking: 'false' }).reasoning, undefined);
assert.equal(parseClientRequest('openai-chat', {}).reasoning, undefined);
assert.equal(encoded('openai-chat', {}, 'openai-responses').reasoning, undefined);
console.log('PASS interrupted parallel tools, error priority, partial text, usage, filter stops, tool descriptions and explicit reasoning settings');
