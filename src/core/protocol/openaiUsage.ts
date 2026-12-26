import type { ProtocolName, Usage } from '../types.js';
import { tokenCount } from '../util.js';

type OpenAIFormat = 'openai-chat' | 'openai-responses';

function readCounters(raw: any, source: OpenAIFormat): Partial<Usage> {
  const chat = source === 'openai-chat';
  const details = chat ? raw.completion_tokens_details : raw.output_tokens_details;
  return {
    inputTokens: tokenCount(chat ? raw.prompt_tokens : raw.input_tokens),
    outputTokens: tokenCount(chat ? raw.completion_tokens : raw.output_tokens),
    cacheReadTokens: chat
      ? tokenCount(raw.prompt_tokens_details?.cached_tokens) ?? tokenCount(raw.prompt_cache_hit_tokens)
      : tokenCount(raw.input_tokens_details?.cached_tokens),
    cacheWriteTokens: tokenCount(raw.cache_creation_input_tokens),
    reasoningTokens: tokenCount(details?.reasoning_tokens) ?? tokenCount(raw.reasoning_tokens),
  };
}

export function readOpenAIUsage(raw: any, source: OpenAIFormat): Usage {
  const usage = readCounters(raw ?? {}, source);
  return { ...usage, inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 };
}

export class OpenAIUsageStream {
  private previous?: Partial<Usage>;

  constructor(private source: OpenAIFormat) {}

  read(raw: any): Partial<Usage> | undefined {
    if (!raw || typeof raw !== 'object') return;
    const usage = readCounters(raw, this.source);
    const counters = Object.keys(usage) as (keyof Usage)[];
    // An empty trailing snapshot cannot erase a positive count. A newly reported zero is meaningful.
    if (this.previous && !counters.some(key => key !== 'reasoningTokens' && (usage[key] ?? 0) > 0)) {
      for (const key of counters) {
        if (usage[key] === 0 && (this.previous[key] ?? 0) > 0) usage[key] = undefined;
      }
    }
    if (!counters.some(key => usage[key] !== undefined)) return;
    this.previous = mergeUsage(this.previous, usage);
    return usage;
  }
}

/** OpenAI includes reasoning in output. Check the subset only after split snapshots have been merged. */
export function openAIReasoningTokens(usage: Partial<Usage>, source: ProtocolName | undefined): number | undefined {
  if (source === 'gemini' || source === 'anthropic') return;
  const count = usage.reasoningTokens;
  return count !== undefined && count <= (usage.outputTokens ?? 0) ? count : undefined;
}

/** Usage events are cumulative snapshots and may each report only a subset of counters. */
export function mergeUsage(previous: Partial<Usage> | undefined, update: Partial<Usage>): Partial<Usage> {
  return {
    inputTokens: update.inputTokens ?? previous?.inputTokens,
    outputTokens: update.outputTokens ?? previous?.outputTokens,
    cacheReadTokens: update.cacheReadTokens ?? previous?.cacheReadTokens,
    cacheWriteTokens: update.cacheWriteTokens ?? previous?.cacheWriteTokens,
    reasoningTokens: update.reasoningTokens ?? previous?.reasoningTokens,
  };
}

export function openAIUsage(usage: Partial<Usage>, source: ProtocolName | undefined, target: OpenAIFormat) {
  // Anthropic reports uncached input, cached reads and cache creation as separate counters.
  const input = (usage.inputTokens ?? 0) + (source === 'anthropic' ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0);
  const output = usage.outputTokens ?? 0;
  const cached = usage.cacheReadTokens === undefined ? undefined : { cached_tokens: usage.cacheReadTokens };
  const reasoning = openAIReasoningTokens(usage, source);
  const totals = {
    total_tokens: input + output,
    ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
  };
  return target === 'openai-chat'
    ? { ...totals, prompt_tokens: input, completion_tokens: output, ...(cached && { prompt_tokens_details: cached }),
        ...(reasoning !== undefined && { completion_tokens_details: { reasoning_tokens: reasoning } }) }
    : { ...totals, input_tokens: input, output_tokens: output, ...(cached && { input_tokens_details: cached }),
        ...(reasoning !== undefined && { output_tokens_details: { reasoning_tokens: reasoning } }) };
}
