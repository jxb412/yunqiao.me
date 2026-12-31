import type { IRRequest } from '../types.js';

/** Prefer the client's nonblank effort over relay aliases. An omitted flag
 * leaves the upstream default alone, whereas false explicitly opts out. */
export function openAIReasoning(raw: any, format: 'openai-chat' | 'openai-responses'): IRRequest['reasoning'] {
  const efforts = format === 'openai-chat'
    ? [raw.reasoning_effort, raw.reasoning?.effort]
    : [raw.reasoning?.effort, raw.reasoning_effort];
  for (const value of efforts) {
    if (typeof value === 'string' && value.trim()) return value.trim() as IRRequest['reasoning'];
  }
  if (typeof raw.enable_thinking === 'boolean') return raw.enable_thinking ? 'medium' : 'none';
  if (raw.thinking?.type === 'disabled') return 'none';
  if (raw.thinking?.type === 'enabled') return 'medium';
  return undefined;
}

/** Earlier OpenAI reasoning models require a positive effort. Only match
 * exact model IDs and dated snapshots, never arbitrary relay names. */
export function requiresReasoning(model: string): boolean {
  const id = model.toLowerCase().replace(/^(?:openai|official)\//, '');
  return /^(?:o1(?:-mini|-preview|-pro)?|o3(?:-mini|-pro)?|o4-mini|gpt-5(?:-mini|-nano|-codex|-pro)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(id);
}
