/**
 * Gemini 原生协议（Gemini CLI / Antigravity 说这个）
 */
import type { Block, IRRequest, IRResponse, Message, StreamEvent, ToolChoice } from '../types.js';
import { blocksToText, msgId, openaiToolCallId, stableHash, tokenCount } from '../util.js';

export function parseGeminiRequest(body: any): IRRequest {
  const raw = body ?? {};
  const messages: Message[] = [];
  const nameById = new Map<string, string>();

  for (const c of raw.contents ?? []) {
    const role: Message['role'] = c.role === 'model' ? 'assistant' : 'user';
    const blocks: Block[] = [];
    for (const p of c.parts ?? []) {
      if (typeof p.text === 'string') {
        if (p.text) blocks.push({ type: 'text', text: p.text });
      } else if (p.inlineData)
        blocks.push({
          type: 'image',
          mediaType: p.inlineData.mimeType ?? 'image/png',
          data: p.inlineData.data,
          source: 'base64',
        });
      else if (p.functionCall) {
        const id = p.functionCall.id ?? `gem_${messages.length}_${blocks.length}`;
        nameById.set(id, p.functionCall.name);
        blocks.push({
          type: 'tool_use',
          id,
          name: p.functionCall.name,
          input: p.functionCall.args ?? {},
          ...(typeof p.thoughtSignature === 'string' && p.thoughtSignature
            ? { thoughtSignature: p.thoughtSignature }
            : {}),
        });
      } else if (p.functionResponse) {
        const id = p.functionResponse.id ??
          [...nameById].find(([, name]) => name === p.functionResponse.name)?.[0] ?? p.functionResponse.name;
        nameById.delete(id);
        blocks.push({
          type: 'tool_result',
          toolUseId: id,
          content: [{ type: 'text', text: JSON.stringify(p.functionResponse.response ?? {}) }],
        });
      }
    }
    if (blocks.length) messages.push({ role, blocks });
  }

  const decls = (raw.tools ?? []).flatMap((t: any) => t.functionDeclarations ?? []);
  const tools = decls.map((d: any) => ({
    name: d.name,
    description: d.description,
    parameters: d.parametersJsonSchema ?? d.parameters ?? { type: 'object', properties: {} },
    ...(d.parametersJsonSchema != null && { geminiJsonSchema: true }),
  }));

  let toolChoice: ToolChoice = { type: 'auto' };
  const mode = raw.toolConfig?.functionCallingConfig?.mode;
  if (mode === 'ANY') {
    const allowed = raw.toolConfig.functionCallingConfig.allowedFunctionNames?.[0];
    toolChoice = allowed ? { type: 'tool', name: allowed } : { type: 'any' };
  } else if (mode === 'NONE') toolChoice = { type: 'none' };

  const sysParts = raw.systemInstruction?.parts ?? raw.system_instruction?.parts ?? [];

  return {
    model: raw.model,
    system: sysParts.map((p: any) => p.text ?? '').join('\n'),
    messages,
    tools,
    toolChoice,
    maxTokens: raw.generationConfig?.maxOutputTokens,
    temperature: raw.generationConfig?.temperature,
    topP: raw.generationConfig?.topP,
    stop: raw.generationConfig?.stopSequences,
    stream: !!raw.stream,
    reasoning: raw.generationConfig?.thinkingConfig?.thinkingBudget
      ? raw.generationConfig.thinkingConfig.thinkingBudget > 8192
        ? 'high'
        : 'medium'
      : undefined,
    raw,
    sessionKey: hashFirst(messages),
  };
}

function hashFirst(messages: Message[]): string | undefined {
  const first = messages.find((m) => m.role === 'user');
  return first ? stableHash(blocksToText(first.blocks).slice(0, 400)) : undefined;
}

export class GeminiToolImageError extends Error {}

interface GeminiTarget { model: string; maxTokens?: number; supportsImages?: boolean }

function geminiToolResponse(block: Extract<Block, { type: 'tool_result' }>, name: string | undefined,
  target: GeminiTarget, partPrefix: string) {
  if (!block.content.some(part => part.type === 'image'))
    return { name: name ?? 'tool', response: { result: blocksToText(block.content) } };

  const version = /^(?:google\/|models\/)?gemini-(\d+)(?:[.-]|$)/i.exec(target.model);
  if (target.supportsImages === false || !version || Number(version[1]) < 3)
    throw new GeminiToolImageError('工具返回了图片，请选择支持视觉的 Gemini 3 或更新版本，并使用包含版本号的上游模型 ID。');
  if (!name) throw new GeminiToolImageError('图片工具结果缺少对应的工具调用记录。');

  // generateContent nests media in FunctionResponse.parts. References preserve the order of mixed text and images.
  const parts: Array<{ inlineData: { displayName: string; mimeType: string; data: string } }> = [];
  const result: Array<string | { $ref: string }> = [];
  for (const part of block.content) {
    if (part.type !== 'image') {
      result.push(blocksToText([part]));
      continue;
    }
    if (part.source !== 'base64' || !part.data || !['image/png', 'image/jpeg', 'image/webp'].includes(part.mediaType))
      throw new GeminiToolImageError('Gemini 工具结果需要内嵌的 PNG、JPEG 或 WebP 图片。');
    const displayName = `${partPrefix}-${parts.length + 1}`;
    parts.push({ inlineData: { displayName, mimeType: part.mediaType, data: part.data } });
    result.push({ $ref: displayName });
  }
  return { name, response: { [block.isError ? 'error' : 'output']: result }, parts };
}

export function encodeGeminiRequest(ir: IRRequest, opt: GeminiTarget): any {
  const contents: any[] = [];
  const nameById = new Map<string, string>();

  // 先扫一遍，拿到 tool id → name 映射
  for (const m of ir.messages)
    for (const b of m.blocks) if (b.type === 'tool_use') nameById.set(b.id, b.name);

  for (const m of ir.messages) {
    const parts: any[] = [];
    for (const b of m.blocks) {
      if (b.type === 'text') parts.push({ text: b.text });
      else if (b.type === 'image')
        parts.push(
          b.source === 'base64'
            ? { inlineData: { mimeType: b.mediaType, data: b.data } }
            : { fileData: { mimeType: b.mediaType, fileUri: b.data } },
        );
      else if (b.type === 'tool_use') parts.push({
        functionCall: { name: b.name, args: b.input ?? {} },
        ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}),
      });
      else if (b.type === 'tool_result')
        parts.push({ functionResponse: geminiToolResponse(b, nameById.get(b.toolUseId), opt, `image-${contents.length}-${parts.length}`) });
      else if (b.type === 'thinking' && b.text) parts.push({ text: b.text });
    }
    if (parts.length) contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }

  const body: any = { contents };
  if (ir.system) body.systemInstruction = { parts: [{ text: ir.system }] };
  if (ir.tools.length)
    body.tools = [
      {
        functionDeclarations: ir.tools.map((t) => ({
          name: t.name,
          description: t.description ?? '',
          ...(t.geminiJsonSchema || hasNonStringEnum(t.parameters)
            ? { parametersJsonSchema: t.parameters }
            : { parameters: sanitizeGeminiSchema(t.parameters) }),
        })),
      },
    ];
  if (ir.tools.length && ir.toolChoice.type !== 'auto')
    body.toolConfig = {
      functionCallingConfig: {
        mode: ir.toolChoice.type === 'none' ? 'NONE' : ir.toolChoice.type === 'tool' || ir.toolChoice.type === 'any' ? 'ANY' : 'AUTO',
        ...(ir.toolChoice.type === 'tool' ? { allowedFunctionNames: [ir.toolChoice.name] } : {}),
      },
    };
  const gen: any = {};
  if (typeof ir.temperature === 'number') gen.temperature = ir.temperature;
  if (typeof ir.topP === 'number') gen.topP = ir.topP;
  const max = opt.maxTokens ?? ir.maxTokens;
  if (max) gen.maxOutputTokens = max;
  if (ir.stop?.length) gen.stopSequences = ir.stop;
  if (Object.keys(gen).length) body.generationConfig = gen;
  return body;
}

// Gemini's Schema.enum is string-only. Inspect subschemas, leaving examples, defaults and enum values opaque.
function hasNonStringEnum(schema: any): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (Array.isArray(schema)) return schema.some(hasNonStringEnum);
  if (Array.isArray(schema.enum) && schema.enum.some((value: unknown) => typeof value !== 'string')) return true;
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']) {
    if (schema[key] && Object.values(schema[key]).some(hasNonStringEnum)) return true;
  }
  return ['items', 'prefixItems', 'additionalItems', 'contains', 'additionalProperties', 'propertyNames',
    'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties',
    'contentSchema'].some(key => hasNonStringEnum(schema[key]));
}

/** Gemini 的 schema 不接受 $schema / additionalProperties */
function sanitizeGeminiSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema;
  const { $schema, additionalProperties, ...rest } = schema;
  if (rest.properties) {
    rest.properties = Object.fromEntries(
      Object.entries(rest.properties).map(([k, v]) => [k, sanitizeGeminiSchema(v)]),
    );
  }
  if (rest.items) rest.items = sanitizeGeminiSchema(rest.items);
  return rest;
}

export function parseGeminiResponse(json: any): IRResponse {
  const cand = json?.candidates?.[0] ?? {};
  const blocks: Block[] = [];
  for (const p of cand.content?.parts ?? []) {
    if (typeof p.text === 'string' && p.text) blocks.push({ type: p.thought ? 'thinking' : 'text', text: p.text });
    else if (p.functionCall)
      blocks.push({
        type: 'tool_use',
        id: p.functionCall.id ?? openaiToolCallId(),
        name: p.functionCall.name,
        input: p.functionCall.args ?? {},
        ...(typeof p.thoughtSignature === 'string' && p.thoughtSignature
          ? { thoughtSignature: p.thoughtSignature }
          : {}),
      });
  }
  const u = json?.usageMetadata ?? {};
  return {
    id: json?.responseId ?? msgId(),
    model: json?.modelVersion ?? '',
    blocks,
    stopReason: blocks.some((b) => b.type === 'tool_use')
      ? 'tool_use'
      : cand.finishReason === 'MAX_TOKENS'
        ? 'max_tokens'
        : 'end_turn',
    usage: {
      inputTokens: tokenCount(u.promptTokenCount) ?? 0,
      outputTokens: tokenCount(u.candidatesTokenCount) ?? 0,
      cacheReadTokens: tokenCount(u.cachedContentTokenCount),
      reasoningTokens: tokenCount(u.thoughtsTokenCount) ?? 0,
    },
  };
}

export class GeminiStreamDecoder {
  private started = false;
  private textIdx = 1;
  private toolIdx = 2;
  private sentTool = false;

  push(_e: string | undefined, data: string): StreamEvent[] {
    if (!data || data === '[DONE]') return [];
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return [];
    }
    const out: StreamEvent[] = [];
    if (j.error) return [{ type: 'error', message: j.error.message ?? '上游返回流式错误' }];
    if (!this.started) {
      this.started = true;
      out.push({ type: 'start', id: j.responseId ?? msgId(), model: j.modelVersion ?? '' });
    }
    const cand = j.candidates?.[0];
    for (const p of cand?.content?.parts ?? []) {
      if (typeof p.text === 'string' && p.text) out.push({ type: p.thought ? 'thinking_delta' : 'text_delta', index: p.thought ? 0 : this.textIdx, text: p.text });
      else if (p.functionCall) {
        const idx = this.toolIdx++;
        out.push({
          type: 'tool_start',
          index: idx,
          id: p.functionCall.id ?? openaiToolCallId(),
          name: p.functionCall.name,
          ...(typeof p.thoughtSignature === 'string' && p.thoughtSignature
            ? { thoughtSignature: p.thoughtSignature }
            : {}),
        });
        out.push({ type: 'tool_delta', index: idx, json: JSON.stringify(p.functionCall.args ?? {}) });
        this.sentTool = true;
      }
    }
    if (j.usageMetadata)
      out.push({
        type: 'usage',
        usage: {
          inputTokens: tokenCount(j.usageMetadata.promptTokenCount),
          cacheReadTokens: tokenCount(j.usageMetadata.cachedContentTokenCount),
          outputTokens: tokenCount(j.usageMetadata.candidatesTokenCount),
        },
      });
    if (cand?.finishReason) {
      const r = cand.finishReason;
      out.push({
        type: 'stop',
        stopReason:
          r === 'MAX_TOKENS' ? 'max_tokens' : this.sentTool ? 'tool_use' : 'end_turn',
      });
    }
    return out;
  }
}

export class GeminiStreamEncoder {
  error?: string;
  private toolParts = new Map<number, { id: string; name: string; json: string; thoughtSignature?: string }>();
  private usage: any = null;
  private finish = 'STOP';
  private completed = false;

  constructor(private ctx: { requestId: string; model: string; clientModel: string }) {}

  push(e: StreamEvent): string {
    switch (e.type) {
      case 'text_delta':
        return this.emit([{ text: e.text }]);
      case 'thinking_delta':
        return e.text ? this.emit([{ text: e.text, thought: true }]) : '';
      case 'tool_start':
        this.toolParts.set(e.index, { id: e.id, name: e.name, json: '', thoughtSignature: e.thoughtSignature });
        return '';
      case 'tool_delta': {
        const tool = this.toolParts.get(e.index);
        if (tool) tool.json += e.json;
        return '';
      }
      case 'usage':
        this.usage = {
          promptTokenCount: e.usage.inputTokens ?? this.usage?.promptTokenCount ?? 0,
          candidatesTokenCount: e.usage.outputTokens ?? this.usage?.candidatesTokenCount ?? 0,
          cachedContentTokenCount: e.usage.cacheReadTokens ?? this.usage?.cachedContentTokenCount ?? 0,
        };
        return '';
      case 'stop':
        this.finish = e.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP';
        return '';
      case 'error':
        this.completed = true;
        return `data: ${JSON.stringify({ error: { code: 502, message: e.message, status: 'INTERNAL' } })}\n\n`;
      default:
        return '';
    }
  }

  private emit(parts: any[]): string {
    const payload: any = {
      candidates: [{ content: { role: 'model', parts }, index: 0 }],
      ...(this.usage ? { usageMetadata: this.usage } : {}),
    };
    return `data: ${JSON.stringify(payload)}\n\n`;
  }

  end(): string {
    if (this.completed) return '';
    this.completed = true;
    let out = '';
    const parts: any[] = [];
    for (const tool of this.toolParts.values()) {
      try {
        parts.push({
          functionCall: { id: tool.id, name: tool.name, args: JSON.parse(tool.json || '{}') },
          ...(tool.thoughtSignature ? { thoughtSignature: tool.thoughtSignature } : {}),
        });
      }
      catch {
        this.error = '上游返回了不完整的工具参数';
        return `data: ${JSON.stringify({ error: { code: 502, message: this.error, status: 'INTERNAL' } })}\n\n`;
      }
    }
    out += `data: ${JSON.stringify({
      candidates: [
        {
          content: { role: 'model', parts: parts.length ? parts : [{ text: '' }] },
          finishReason: this.finish,
          index: 0,
        },
      ],
      ...(this.usage ? { usageMetadata: this.usage } : {}),
    })}\n\n`;
    return out;
  }
}

export function buildGeminiResponse(res: IRResponse): any {
  const parts: any[] = [];
  for (const b of res.blocks) {
    if (b.type === 'text') parts.push({ text: b.text });
    else if (b.type === 'tool_use') parts.push({
      functionCall: { id: b.id, name: b.name, args: b.input ?? {} },
      ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}),
    });
  }
  return {
    candidates: [
      {
        content: { role: 'model', parts: parts.length ? parts : [{ text: '' }] },
        finishReason: res.stopReason === 'max_tokens' ? 'MAX_TOKENS' : 'STOP',
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: res.usage.inputTokens,
      candidatesTokenCount: res.usage.outputTokens,
      totalTokenCount: res.usage.inputTokens + res.usage.outputTokens,
    },
  };
}
