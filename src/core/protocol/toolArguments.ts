import type { ToolDef } from '../types.js';

/** A truncated call must not acquire synthetic arguments such as {} or {_raw: ...}. */
export function completeToolArguments(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

/** Some OpenAI-compatible providers reject an absent or blank function description. */
export function functionDescription(tool: ToolDef): string {
  return typeof tool.description === 'string' && tool.description.trim() ? tool.description : tool.name;
}
