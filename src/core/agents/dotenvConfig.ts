import { parse } from 'dotenv';
import { ConfigFormatError } from './configMerge.js';

// dotenv 16 assignment grammar; capture the value's source offsets to retain all surrounding bytes.
const assignment = /^\s*(?:export\s+)?([\w.-]+)(\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/dgm;

function encodedValue(value: string): string {
  if (!/[\r\n\0]/.test(value)) {
    for (const candidate of ['"' + value + '"', "'" + value + "'", '`' + value + '`', value]) {
      if (parse('CHECK=' + candidate).CHECK === value) return candidate;
    }
  }
  throw new Error('当前模型、密钥或地址无法安全写入 Gemini 环境文件，请检查换行、引号与特殊字符。');
}

export function patchEnv(source: string, values: Record<string, string>): string {
  const previous = parse(source);
  const encoded = new Map(Object.entries(values).map(([key, value]) => [key, encodedValue(value)]));
  const found = new Set<string>();
  const parts: string[] = [];
  let cursor = 0;
  for (const match of source.matchAll(assignment)) {
    const key = match[1], replacement = encoded.get(key);
    if (replacement === undefined) continue;
    found.add(key);
    const raw = match[3] ?? '';
    const prefixEnd = match.indices![2][1];
    const start = prefixEnd + raw.length - raw.trimStart().length;
    const end = start + raw.trim().length;
    parts.push(source.slice(cursor, start), replacement);
    cursor = end;
  }
  parts.push(source.slice(cursor));
  let result = parts.join('');
  const missing = [...encoded].filter(([key]) => !found.has(key));
  if (missing.length) {
    const eol = /\r\n|\r|\n/.exec(source)?.[0] ?? '\n';
    if (result && !/[\r\n]$/.test(result) && result !== '\uFEFF') result += eol;
    result += missing.map(([key, value]) => key + '=' + value + eol).join('');
  }
  const expected = { ...previous, ...values }, recovered = parse(result);
  if (Object.keys(expected).length !== Object.keys(recovered).length ||
      Object.entries(expected).some(([key, value]) => !Object.hasOwn(recovered, key) || recovered[key] !== value)) {
    throw new ConfigFormatError('Gemini 环境文件的变量或引号有歧义，无法保留现有设置。请检查 .env 后重新预览。');
  }
  return result;
}

export function previewEnv(source: string): string {
  const rows = Object.entries(parse(source)).map(([key, value]) => {
    let visible = key === 'GEMINI_MODEL' || key === 'GOOGLE_GENAI_API_VERSION';
    if (key === 'GOOGLE_GEMINI_BASE_URL') {
      try {
        const url = new URL(value);
        visible = ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
      } catch { /* Hide unrecognized endpoints. */ }
    }
    return key + '=' + (visible && !/[\r\n\0]/.test(value) ? JSON.stringify(value) : '"••••••••"');
  });
  return rows.join('\n');
}
