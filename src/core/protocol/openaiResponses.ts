/**
 * OpenAI Responses API —— Codex CLI / Codex 桌面版的 API 协议。
 *
 * 协议约束：
 *  - message / function_call 使用对应类型的独立 item.id，关联工具结果使用 call_id
 *  - `reasoning` 项必须带 encrypted_content 或 summary，否则部分上游 400
 *  - function_call_output 必须用 call_id 关联，不能用 item id
 */
import type { Block, IRRequest, IRResponse, Message, ProtocolName, StreamEvent, ToolChoice, Usage } from '../types.js';
import { CODEX_REASONING_EFFORTS } from '../types.js';
import { blocksToText, msgId, responsesCallId, stableHash, newId } from '../util.js';
import { mergeUsage, openAIUsage, OpenAIUsageStream, readOpenAIUsage } from './openaiUsage.js';
import { completeToolArguments, functionDescription } from './toolArguments.js';
import { openAIReasoning, requiresReasoning } from './reasoning.js';

/* ============================ 入站解析 ============================ */

export function parseResponsesRequest(body: any): IRRequest {
  const raw = body ?? {};
  const messages: Message[] = [];
  const customByCallId = new Map<string, boolean>();
  const input = raw.input;
  let reasoning = openAIReasoning(raw, 'openai-responses');
  const pendingAssistant: Block[] = [];
  const flushAssistant = () => {
    if (pendingAssistant.length) {
      messages.push({ role: 'assistant', blocks: pendingAssistant.splice(0) });
    }
  };

  if (typeof input === 'string') {
    if (input.trim()) messages.push({ role: 'user', blocks: [{ type: 'text', text: input }] });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      // Codex keeps the initial effort at the top level and appends changes in order.
      if (item.type === 'configuration_update') {
        const effort = item.reasoning?.effort;
        if (typeof effort === 'string') {
          const level = effort.trim().toLowerCase();
          reasoning = CODEX_REASONING_EFFORTS.find(value => value === level) ?? reasoning;
        }
        continue;
      }
      if (item.type === 'message' || item.role) {
        const role = item.role === 'assistant' ? 'assistant' : 'user';
        const blocks = responsesContentToBlocks(item.content);
        if (role === 'assistant') {
          flushAssistant();
          messages.push({ role, blocks });
        } else {
          flushAssistant();
          messages.push({ role, blocks });
        }
        continue;
      }
      if (item.type === 'function_call' || item.type === 'custom_tool_call') {
        const custom = item.type === 'custom_tool_call';
        const id = item.call_id ?? item.id ?? responsesCallId();
        customByCallId.set(id, custom);
        pendingAssistant.push({
          type: 'tool_use',
          id,
          name: item.name ?? 'tool',
          input: custom ? item.input ?? '' : safeParse(item.arguments ?? item.input),
          ...(custom ? { responsesCustom: true as const } : {}),
        });
        continue;
      }
      if (item.type === 'reasoning') {
        const text = (item.summary ?? []).map((s: any) => s.text ?? '').join('\n');
        if (text) pendingAssistant.push({ type: 'thinking', text });
        continue;
      }
      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        flushAssistant();
        messages.push({
          role: 'user',
          blocks: [
            {
              type: 'tool_result',
              toolUseId: item.call_id ?? item.id ?? '',
              content: toolOutputBlocks(item.output),
              ...(item.type === 'custom_tool_call_output' || customByCallId.get(item.call_id ?? item.id ?? '')
                ? { responsesCustom: true as const }
                : {}),
            },
          ],
        });
        continue;
      }
    }
  }
  flushAssistant();

  const tools = (raw.tools ?? [])
    .filter((t: any) => t.type === 'function' || t.type === 'custom' || t.name)
    .map((t: any) => ({
      name: t.name ?? t.function?.name,
      description: t.description ?? t.function?.description,
      parameters: t.parameters ?? t.function?.parameters ?? { type: 'object', properties: {} },
      ...(t.type === 'custom' ? { responsesCustomFormat: t.format ?? { type: 'text' } } : {}),
    }));

  let toolChoice: ToolChoice = { type: 'auto' };
  if (raw.tool_choice === 'none') toolChoice = { type: 'none' };
  else if (raw.tool_choice === 'required') toolChoice = { type: 'any' };
  else if (raw.tool_choice?.name) toolChoice = { type: 'tool', name: raw.tool_choice.name };

  return {
    model: raw.model,
    system: typeof raw.instructions === 'string' ? raw.instructions : '',
    messages,
    tools,
    toolChoice,
    maxTokens: raw.max_output_tokens,
    temperature: raw.temperature,
    topP: raw.top_p,
    stream: !!raw.stream,
    reasoning,
    raw,
    sessionKey: raw.prompt_cache_key ?? hashFirst(messages),
  };
}

function hashFirst(messages: Message[]): string | undefined {
  const first = messages.find((m) => m.role === 'user');
  return first ? stableHash(blocksToText(first.blocks).slice(0, 400)) : undefined;
}

function outputToText(output: any): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output))
    return output.map((o: any) => o?.text ?? o?.content ?? JSON.stringify(o)).join('\n');
  if (output == null) return '';
  return JSON.stringify(output);
}

function toolOutputBlocks(output: any): Block[] {
  // Text-only arrays keep their historical newline separators. Never serialize image bytes as a prompt.
  if (!Array.isArray(output) || !output.some(part => part?.type === 'input_image')) {
    return [{ type: 'text', text: outputToText(output) }];
  }
  return output.flatMap((part): Block[] => {
    if (part?.type !== 'input_image') return [{ type: 'text', text: outputToText([part]) }];
    const image = responsesContentToBlocks([part]);
    return image.length ? image : [{ type: 'text', text: '[图片不可用]' }];
  });
}

const INVALID_CUSTOM_INPUT = '上游返回的自定义工具参数缺少完整的 input 字符串';

function wrappedCustomInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('input' in input)) return undefined;
  return typeof input.input === 'string' ? input.input : undefined;
}

function customInputText(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    const value = (input as any).input ?? (input as any)._raw;
    if (typeof value === 'string') return value;
  }
  return input == null ? '' : String(input);
}

function responsesContentToBlocks(content: any): Block[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: Block[] = [];
  for (const p of content) {
    if (p == null) continue;
    if (typeof p === 'string') out.push({ type: 'text', text: p });
    else if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text')
      out.push({ type: 'text', text: p.text ?? '' });
    else if (p.type === 'input_image') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (typeof url !== 'string') continue;
      if (url.startsWith('data:')) {
        const m = /^data:([^;]+);base64,(.*)$/.exec(url);
        if (m) out.push({ type: 'image', mediaType: m[1], data: m[2], source: 'base64' });
      } else if (url) out.push({ type: 'image', mediaType: 'image/*', data: url, source: 'url' });
    }
  }
  return out;
}

function safeParse(s: any): unknown {
  if (typeof s !== 'string') return s ?? {};
  try {
    return JSON.parse(s);
  } catch {
    return { _raw: s };
  }
}

/* ============================ 出站编码 ============================ */

function responsesInputPart(part: Block, supported = true) {
  if (part.type !== 'image') return { type: 'input_text', text: blocksToText([part]) };
  if (!supported) return { type: 'input_text', text: '[图片已省略：该供应商不支持图像输入]' };
  return { type: 'input_image', image_url: part.source === 'url' ? part.data : `data:${part.mediaType};base64,${part.data}` };
}

export function encodeResponsesRequest(
  ir: IRRequest,
  opt: { model: string; maxTokens?: number; supportReasoning?: boolean; supportsImages?: boolean },
): any {
  const input: any[] = [];
  for (const m of ir.messages) {
    if (m.role === 'assistant') {
      for (const b of m.blocks) {
        if (b.type === 'text')
          input.push({
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: b.text }],
          });
        else if (b.type === 'tool_use')
          input.push({
            type: b.responsesCustom ? 'custom_tool_call' : 'function_call',
            id: newId('fc_', 24),
            call_id: b.id,
            name: b.name,
            ...(b.responsesCustom ? { input: customInputText(b.input) }
              : { arguments: JSON.stringify(b.input ?? {}) }),
          });
        else if (b.type === 'thinking')
          input.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: b.text }] });
      }
      continue;
    }
    const toolOutputs: any[] = [];
    const content: any[] = [];
    for (const b of m.blocks) {
      if (b.type === 'tool_result') {
        const parts = b.content.map(part => responsesInputPart(part, opt.supportsImages));
        const output = parts.some(part => part.type === 'input_image') ? parts : parts.map(part => part.text).join('');
        toolOutputs.push({ type: b.responsesCustom ? 'custom_tool_call_output' : 'function_call_output', call_id: b.toolUseId, output });
      } else if (b.type === 'text' || b.type === 'image') content.push(responsesInputPart(b, opt.supportsImages));
    }
    input.push(...toolOutputs);
    if (content.length) input.push({ type: 'message', role: 'user', content });
  }

  const body: any = {
    model: opt.model,
    input,
    stream: ir.stream,
    store: false,
  };
  if (ir.system) body.instructions = ir.system;
  if (ir.tools.length)
    body.tools = ir.tools.map((t) => t.responsesCustomFormat
      ? { type: 'custom', name: t.name, description: t.description ?? '', format: t.responsesCustomFormat }
      : { type: 'function', name: t.name, description: functionDescription(t),
        parameters: t.parameters ?? { type: 'object', properties: {} }, strict: false });
  if (ir.toolChoice.type === 'none') body.tool_choice = 'none';
  else if (ir.toolChoice.type === 'any') body.tool_choice = 'required';
  else if (ir.toolChoice.type === 'tool') {
    const { name } = ir.toolChoice;
    const custom = ir.tools.some(tool => tool.name === name && tool.responsesCustomFormat);
    body.tool_choice = { type: custom ? 'custom' : 'function', name };
  }
  if (typeof ir.temperature === 'number') body.temperature = ir.temperature;
  if (typeof ir.topP === 'number') body.top_p = ir.topP;
  const max = opt.maxTokens ?? ir.maxTokens;
  if (max) body.max_output_tokens = max;
  if (ir.reasoning && ir.reasoning !== 'off' && opt.supportReasoning !== false) {
    if (ir.reasoning !== 'none') body.reasoning = { effort: ir.reasoning, summary: 'auto' };
    else if (!requiresReasoning(opt.model)) body.reasoning = { effort: 'none' };
  }
  if (ir.sessionKey) body.prompt_cache_key = ir.sessionKey;
  return body;
}

/* ============================ 响应解码 ============================ */

export function parseResponsesResponse(json: any): IRResponse {
  const blocks: Block[] = [];
  const incomplete = json?.status === 'incomplete';
  for (const item of json?.output ?? []) {
    if (item.type === 'message') {
      const text = (item.content ?? [])
        .map((c: any) => (c.type === 'output_text' ? c.text : ''))
        .join('');
      if (text) blocks.push({ type: 'text', text });
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (item.status && item.status !== 'completed') continue;
      const custom = item.type === 'custom_tool_call';
      if (incomplete && custom && item.status !== 'completed') continue;
      const input = custom ? item.input ?? '' : incomplete ? completeToolArguments(item.arguments) : safeParse(item.arguments);
      if (input === undefined) continue;
      blocks.push({
        type: 'tool_use',
        id: item.call_id ?? item.id,
        name: item.name,
        input,
        ...(custom ? { responsesCustom: true as const } : {}),
      });
    } else if (item.type === 'reasoning') {
      const text = (item.summary ?? []).map((s: any) => s.text ?? '').join('\n');
      if (text) blocks.push({ type: 'thinking', text });
    }
  }
  let stopReason: IRResponse['stopReason'] = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  // An incomplete JSON response without a reason is not proof of exhaustion.
  // Keep the existing stop inference; the caller also checks the wire status.
  if (incomplete) stopReason = incompleteStop(json, stopReason);
  return {
    id: json?.id ?? msgId(),
    model: json?.model ?? '',
    blocks,
    stopReason,
    usage: readOpenAIUsage(json?.usage, 'openai-responses'),
  };
}

function incompleteStop(response: any, fallback: IRResponse['stopReason']): IRResponse['stopReason'] {
  if (response.incomplete_details?.reason === 'content_filter') return 'content_filter';
  if (response.incomplete_details?.reason === 'max_output_tokens') return 'max_tokens';
  return fallback;
}

function incompleteReason(stop?: IRResponse['stopReason']) {
  return stop === 'content_filter' ? 'content_filter' : stop === 'max_tokens' ? 'max_output_tokens' : undefined;
}

/* ============================ 流式解码 ============================ */

type TextParts = Map<number, { index: number; sent: string }>;

export class ResponsesStreamDecoder {
  private started = false;
  private usage = new OpenAIUsageStream('openai-responses');
  private tools = new Map<string | number, { index?: number; arguments: string }>();
  private nextIndex = 0;
  private textItems = new Map<string | number, TextParts>();
  private anonymousText?: TextParts;
  private hasTools = false;

  private textParts(event: any): TextParts {
    // A delta may name only item_id while a later snapshot only has its output position.
    const id = event.item?.id ?? event.item_id;
    const position = event.output_index;
    const hasId = typeof id === 'string' && !!id;
    const hasPosition = Number.isInteger(position) && position >= 0;
    // Some relays strip both addresses from deltas. Only a single known message is unambiguous.
    if (!hasId && !hasPosition) {
      const [first, second] = new Set(this.textItems.values());
      if (first && !second) return first;
      return this.anonymousText ??= new Map();
    }
    const parts = (hasId ? this.textItems.get(id) : undefined) ?? (hasPosition ? this.textItems.get(position) : undefined)
      ?? (this.textItems.size ? undefined : this.anonymousText) ?? new Map();
    this.anonymousText = undefined;
    if (hasId) this.textItems.set(id, parts);
    if (hasPosition) this.textItems.set(position, parts);
    return parts;
  }

  private readText(parts: TextParts, index: number, value: unknown, delta = false): StreamEvent[] {
    if (typeof value !== 'string' || !value) return [];
    const part = parts.get(index) ?? { index: this.nextIndex++, sent: '' };
    // Once streamed, text cannot be replaced. Only append an exact continuation of this part.
    if (!delta && !value.startsWith(part.sent)) return [];
    const text = delta ? value : value.slice(part.sent.length);
    if (!text) return [];
    part.sent += text;
    parts.set(index, part);
    return [{ type: 'text_delta', index: part.index, text }];
  }

  private readMessage(event: any): StreamEvent[] {
    const parts = this.textParts(event);
    const out: StreamEvent[] = [];
    if (event.type !== 'response.output_item.added' && Array.isArray(event.item.content)) {
      for (const [index, part] of event.item.content.entries()) {
        if (part?.type === 'output_text') out.push(...this.readText(parts, index, part.text));
      }
    }
    return out;
  }

  private readToolEvent(event: any): StreamEvent[] {
    const item = event.item;
    if (item && item.type !== 'function_call' && item.type !== 'custom_tool_call') return [];
    // The same call can be addressed by item_id in deltas, output_index alone, or call_id in the final item.
    const keys: (string | number)[] = [];
    const itemId = item?.id ?? event.item_id ?? item?.call_id;
    if (typeof itemId === 'string' && itemId) keys.push('item:' + itemId);
    if (typeof item?.call_id === 'string' && item.call_id) keys.push('call:' + item.call_id);
    if (Number.isInteger(event.output_index) && event.output_index >= 0) keys.push(event.output_index);
    const tool = keys.map(key => this.tools.get(key)).find(state => state !== undefined) ?? { arguments: '' };
    for (const key of keys) this.tools.set(key, tool);

    const delta = event.type.endsWith('.delta');
    const value = delta ? event.delta : item?.arguments ?? item?.input ?? event.arguments ?? event.input;
    let fragment = '';
    if (typeof value === 'string') {
      // A terminal snapshot repeats the whole input. Only the missing suffix can be appended to a live Chat stream.
      if (delta) fragment = value;
      else if (value.startsWith(tool.arguments)) fragment = value.slice(tool.arguments.length);
      tool.arguments += fragment;
    }
    const out: StreamEvent[] = [];
    if (tool.index === undefined) {
      if (!item) return out; // Retain early arguments until the call's name and ID arrive.
      tool.index = this.nextIndex++;
      this.hasTools = true;
      out.push({ type: 'tool_start', index: tool.index, id: item.call_id ?? item.id ?? responsesCallId(), name: item.name ?? 'tool',
        ...(item.type === 'custom_tool_call' ? { responsesCustom: true as const } : {}) });
      fragment = tool.arguments;
    }
    if (fragment) out.push({ type: 'tool_delta', index: tool.index, json: fragment });
    return out;
  }

  push(_event: string | undefined, data: string): StreamEvent[] {
    if (!data || data === '[DONE]') return [];
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return [];
    }
    const out: StreamEvent[] = [];
    const t: string = j.type ?? '';
    if (!this.started && (t === 'response.created' || t === 'response.in_progress')) {
      this.started = true;
      out.push({ type: 'start', id: j.response?.id ?? msgId(), model: j.response?.model ?? '' });
    }
    const usage = this.usage.read(j.response?.usage ?? j.usage);
    if (usage) out.push({ type: 'usage', usage });
    switch (t) {
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = j.item ?? {};
        if (item.type === 'function_call' || item.type === 'custom_tool_call') {
          if (item.status === 'incomplete') break;
          out.push(...this.readToolEvent(j));
        } else if (item.type === 'message') {
          out.push(...this.readMessage(j));
        }
        break;
      }
      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta':
      case 'response.function_call_arguments.done':
      case 'response.custom_tool_call_input.done': {
        out.push(...this.readToolEvent(j));
        break;
      }
      case 'response.output_text.delta':
      case 'response.output_text.done': {
        const delta = t === 'response.output_text.delta';
        out.push(...this.readText(this.textParts(j), j.content_index ?? 0, delta ? j.delta : j.text, delta));
        break;
      }
      case 'response.content_part.added':
      case 'response.content_part.done': {
        if (j.part?.type !== 'output_text') break;
        const parts = this.textParts(j);
        if (t === 'response.content_part.done') out.push(...this.readText(parts, j.content_index ?? 0, j.part.text));
        break;
      }
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta': {
        const idx = 900;
        out.push({ type: 'thinking_delta', index: idx, text: j.delta ?? '' });
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const r = j.response ?? {};
        const incomplete = t === 'response.incomplete' || r.status === 'incomplete';
        if (Array.isArray(r.output)) {
          for (const [index, item] of r.output.entries()) {
            if (item?.type === 'message') out.push(...this.readMessage({ type: t, output_index: index, item }));
            else if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
              if (item.status && item.status !== 'completed') continue;
              if (incomplete && (item.type === 'custom_tool_call' ? item.status !== 'completed' : !completeToolArguments(item.arguments))) continue;
              out.push(...this.readToolEvent({ type: t, output_index: index, item }));
            }
          }
        }
        out.push({ type: 'stop', stopReason: incomplete ? incompleteStop(r, 'max_tokens') : this.hasTools ? 'tool_use' : 'end_turn' });
        break;
      }
      case 'response.failed':
      case 'error':
        out.push({ type: 'error', message: j.response?.error?.message ?? j.message ?? 'upstream failed' });
        break;
      default:
        break;
    }
    return out;
  }
}

/* ============================ 流式编码（写给 Codex） ============================ */

export class ResponsesStreamEncoder {
  error?: string;
  private seq = 0;
  private createdAt = Math.floor(Date.now() / 1000);
  private output: any[] = [];
  private itemByIndex = new Map<number, { id: string; outputIndex: number; wrapped: boolean; buf: string }>();
  private nextOutputIndex = 0;
  private textItem: { id: string; outputIndex: number; buf: string } | null = null;
  private completed = false;
  private started = false;
  private sawStop = false;
  private incomplete?: ReturnType<typeof incompleteReason>;
  private usage?: Partial<Usage>;

  constructor(private ctx: { requestId: string; model: string; clientModel: string; upstreamFormat?: ProtocolName; customToolNames?: string[] }) {}

  private ev(obj: any): string {
    this.seq++;
    return `event: ${obj.type}\ndata: ${JSON.stringify({ ...obj, sequence_number: this.seq })}\n\n`;
  }

  private responseObject(status: string): any {
    return {
      id: this.ctx.requestId,
      object: 'response',
      created_at: this.createdAt,
      status,
      model: this.ctx.clientModel || this.ctx.model,
      output: this.output,
      parallel_tool_calls: true,
      tool_choice: 'auto',
      ...(this.usage ? { usage: openAIUsage(this.usage, this.ctx.upstreamFormat, 'openai-responses') } : {}),
    };
  }

  push(e: StreamEvent): string {
    if (this.completed) return '';
    switch (e.type) {
      case 'start':
        if (this.started) return '';
        this.started = true;
        return (
          this.ev({ type: 'response.created', response: this.responseObject('in_progress') }) +
          this.ev({ type: 'response.in_progress', response: this.responseObject('in_progress') })
        );
      case 'text_delta': {
        let out = '';
        if (!this.textItem) {
          const item = {
            id: msgId(),
            type: 'message',
            status: 'in_progress',
            role: 'assistant',
            content: [],
            outputIndex: this.nextOutputIndex++,
            buf: '',
          };
          this.textItem = item;
          this.output.push(item);
          out += this.ev({
            type: 'response.output_item.added',
            output_index: item.outputIndex,
            item: { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
          });
          out += this.ev({
            type: 'response.content_part.added',
            item_id: item.id,
            output_index: item.outputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        this.textItem.buf += e.text;
        out += this.ev({
          type: 'response.output_text.delta',
          item_id: this.textItem.id,
          output_index: this.textItem.outputIndex,
          content_index: 0,
          delta: e.text,
          logprobs: [],
        });
        return out;
      }
      case 'tool_start': {
        const custom = e.responsesCustom || this.ctx.customToolNames?.includes(e.name) === true;
        const wrapped = custom && !e.responsesCustom && this.ctx.upstreamFormat !== 'openai-responses';
        const outputIndex = this.nextOutputIndex++;
        const item = {
          id: newId('fc_', 24),
          type: custom ? 'custom_tool_call' : 'function_call',
          status: 'in_progress',
          call_id: e.id,
          name: e.name,
          ...(custom ? { input: '' } : { arguments: '' }),
        };
        this.itemByIndex.set(e.index, { id: item.id, outputIndex, wrapped, buf: '' });
        this.output.push(item);
        return this.ev({ type: 'response.output_item.added', output_index: outputIndex, item });
      }
      case 'tool_delta': {
        const rec = this.itemByIndex.get(e.index);
        if (!rec) return '';
        rec.buf += e.json;
        // Only converted custom calls use a JSON wrapper. Wait for the complete
        // object so escaped text and UTF-16 pairs can straddle arbitrary chunks.
        if (rec.wrapped) return '';
        const original = this.output[rec.outputIndex];
        const custom = original.type === 'custom_tool_call';
        return this.ev({
          type: custom ? 'response.custom_tool_call_input.delta' : 'response.function_call_arguments.delta',
          item_id: rec.id,
          output_index: rec.outputIndex,
          delta: e.json,
        });
      }
      case 'thinking_delta':
        // Foreign reasoning is not an OpenAI encrypted reasoning item; native streams bypass this encoder.
        return '';
      case 'usage':
        this.usage = mergeUsage(this.usage, e.usage);
        return '';
      case 'stop':
        this.sawStop = true;
        if (e.stopReason === 'error') {
          this.error = '上游未完成响应';
          return this.finish({ code: 'upstream_error', message: this.error });
        }
        this.incomplete ??= incompleteReason(e.stopReason);
        return '';
      case 'error':
        return this.finish({ code: e.code || 'upstream_error', message: e.message,
          ...(e.code === 'invalid_prompt' ? { type: 'content_filter' } : {}) });
      default:
        return '';
    }
  }

  end(): string {
    return this.finish();
  }

  private finish(failure?: { code: string; type?: string; message: string }): string {
    if (this.completed) return '';
    this.completed = true;
    // A finish_reason cannot certify malformed JSON. Preserve no-argument
    // tools on a clean stop, but require explicit arguments on interruption.
    if (!failure && !this.incomplete) {
      for (const rec of this.itemByIndex.values()) {
        if (this.sawStop && rec.buf === '') continue;
        if (this.output[rec.outputIndex].type !== 'function_call' || completeToolArguments(rec.buf)) continue;
        this.error = '上游流结束前未返回完整的工具参数';
        failure = { code: 'invalid_tool_arguments', message: this.error };
        break;
      }
    }
    const interrupted = !!failure || !!this.incomplete;
    // Validate every wrapper before completing any tool in a parallel group.
    for (const [index, rec] of this.itemByIndex) {
      if (!rec.wrapped && !interrupted) continue;
      const args = completeToolArguments(rec.buf);
      if (!rec.wrapped) {
        // A plain custom input has no grammar boundary. It cannot be proven
        // complete after an interruption, even if its last bytes look like JSON.
        if (!args || this.output[rec.outputIndex].type === 'custom_tool_call') this.itemByIndex.delete(index);
        continue;
      }
      const input = wrappedCustomInput(args);
      if (input === undefined) {
        if (interrupted) { this.itemByIndex.delete(index); continue; }
        this.error = INVALID_CUSTOM_INPUT;
        return this.ev({ type: 'response.failed', response: { ...this.responseObject('failed'), output: [],
          error: { code: 'invalid_tool_arguments', message: this.error } } });
      }
      rec.buf = input;
    }
    let out = '';
    if (this.textItem) {
      const finalItem = {
        id: this.textItem.id,
        type: 'message',
        status: interrupted ? 'incomplete' : 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: this.textItem.buf, annotations: [] }],
      };
      out += this.ev({
        type: 'response.output_text.done',
        item_id: this.textItem.id,
        output_index: this.textItem.outputIndex,
        content_index: 0,
        text: this.textItem.buf,
      });
      out += this.ev({
        type: 'response.content_part.done',
        item_id: this.textItem.id,
        output_index: this.textItem.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: this.textItem.buf, annotations: [] },
      });
      out += this.ev({ type: 'response.output_item.done', output_index: this.textItem.outputIndex, item: finalItem });
      this.output[this.textItem.outputIndex] = finalItem;
    }
    for (const [, rec] of this.itemByIndex) {
      const original = this.output[rec.outputIndex];
      const custom = original.type === 'custom_tool_call';
      if (rec.wrapped && rec.buf) {
        out += this.ev({ type: 'response.custom_tool_call_input.delta', item_id: rec.id, output_index: rec.outputIndex, delta: rec.buf });
      }
      const finalItem = { ...original, status: 'completed',
        ...(custom ? { input: rec.buf } : { arguments: rec.buf }) };
      out += this.ev({
        type: custom ? 'response.custom_tool_call_input.done' : 'response.function_call_arguments.done',
        item_id: rec.id,
        output_index: rec.outputIndex,
        ...(custom ? { input: rec.buf } : { arguments: rec.buf }),
      });
      out += this.ev({
        type: 'response.output_item.done',
        output_index: rec.outputIndex,
        item: finalItem,
      });
      this.output[rec.outputIndex] = finalItem;
    }
    // Keep original output_index values for live events. Only compact the final
    // snapshot, after every complete sibling has emitted its own done event.
    if (interrupted) this.output = this.output.filter(item => item.status !== 'in_progress');
    if (failure) return out + this.ev({ type: 'response.failed', response: { ...this.responseObject('failed'), error: failure } });
    if (!interrupted && !this.textItem && this.itemByIndex.size === 0) {
      const item = { id: msgId(), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: '', annotations: [] }] };
      this.output.push(item);
      out += this.ev({ type: 'response.output_item.added', output_index: 0, item });
      out += this.ev({ type: 'response.output_item.done', output_index: 0, item });
    }
    out += this.ev({ type: this.incomplete ? 'response.incomplete' : 'response.completed',
      response: { ...this.responseObject(this.incomplete ? 'incomplete' : 'completed'),
        ...(this.incomplete ? { incomplete_details: { reason: this.incomplete } } : {}) } });
    return out;
  }
}

export function buildResponsesResponse(
  res: IRResponse,
  ctx: { requestId: string; model: string; clientModel: string; upstreamFormat?: ProtocolName; customToolNames?: string[] },
): any {
  const output: any[] = [];
  const incomplete = incompleteReason(res.stopReason);
  const failed = res.stopReason === 'error';
  for (const b of res.blocks) {
    if (b.type === 'text')
      output.push({
        id: msgId(),
        type: 'message',
        status: incomplete || failed ? 'incomplete' : 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: b.text, annotations: [] }],
      });
    else if (b.type === 'tool_use') {
      const custom = b.responsesCustom || ctx.customToolNames?.includes(b.name) === true;
      const wrapped = custom && !b.responsesCustom && ctx.upstreamFormat !== 'openai-responses';
      const input = wrapped ? wrappedCustomInput(b.input) : undefined;
      if (incomplete && (custom ? input === undefined : !completeToolArguments(b.input))) continue;
      if (wrapped && input === undefined) throw new Error(INVALID_CUSTOM_INPUT);
      output.push({
        id: newId('fc_', 24),
        type: custom ? 'custom_tool_call' : 'function_call',
        status: 'completed',
        call_id: b.id,
        name: b.name,
        ...(custom ? { input: input ?? customInputText(b.input) }
          : { arguments: JSON.stringify(b.input ?? {}) }),
      });
    }
  }
  return {
    id: ctx.requestId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: failed ? 'failed' : incomplete ? 'incomplete' : 'completed',
    ...(failed ? { error: { code: 'invalid_tool_arguments', message: '上游返回的工具输入（input）不是完整的 JSON 对象' } } : {}),
    ...(incomplete ? { incomplete_details: { reason: incomplete } } : {}),
    model: ctx.clientModel || ctx.model,
    output,
    usage: openAIUsage(res.usage, ctx.upstreamFormat, 'openai-responses'),
  };
}
