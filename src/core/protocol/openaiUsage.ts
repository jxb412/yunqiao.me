import type { ProtocolName, Usage } from '../types.js';

/** Usage events are cumulative snapshots and may each report only a subset of counters. */
export function mergeUsage(previous: Partial<Usage> | undefined, update: Partial<Usage>): Partial<Usage> {
  return {
    inputTokens: update.inputTokens ?? previous?.inputTokens,
    outputTokens: update.outputTokens ?? previous?.outputTokens,
    cacheReadTokens: update.cacheReadTokens ?? previous?.cacheReadTokens,
    cacheWriteTokens: update.cacheWriteTokens ?? previous?.cacheWriteTokens,
  };
}

export function openAIUsage(usage: Partial<Usage>, source: ProtocolName | undefined, target: 'openai-chat' | 'openai-responses') {
  // Anthropic reports uncached input, cached reads and cache creation as separate counters.
  const input = (usage.inputTokens ?? 0) + (source === 'anthropic' ? (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : 0);
  const output = usage.outputTokens ?? 0;
  const cached = usage.cacheReadTokens === undefined ? undefined : { cached_tokens: usage.cacheReadTokens };
  const totals = {
    total_tokens: input + output,
    ...(usage.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: usage.cacheWriteTokens } : {}),
  };
  return target === 'openai-chat'
    ? { ...totals, prompt_tokens: input, completion_tokens: output, ...(cached && { prompt_tokens_details: cached }) }
    : { ...totals, input_tokens: input, output_tokens: output, ...(cached && { input_tokens_details: cached }) };
}
