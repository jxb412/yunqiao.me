import { applyEdits, getNodeValue, modify, parseTree, type Node, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import { ConfigFormatError } from './configMerge.js';

function settingsTree(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: false });
  if (errors.length || root?.type !== 'object') throw new ConfigFormatError('Gemini CLI 的 settings.json 应为 JSON 对象。可以使用注释，请检查是否有尾逗号或其他语法错误。');
  return root;
}

export function readGeminiSettings(text: string): Record<string, unknown> {
  return getNodeValue(settingsTree(text.replace(/^\uFEFF/, '')));
}

function addField(text: string, parent: Node, keys: string[], value: string): string {
  const fragment = text.slice(parent.offset, parent.offset + parent.length);
  const lineStart = text.lastIndexOf('\n', parent.offset - 1) + 1;
  const padding = /^[ \t]*/.exec(text.slice(lineStart, parent.offset))![0];
  const indent = /^([ \t]+)"/m.exec(text)?.[1] || '  ';
  const formattingOptions = fragment.includes('\n') ? { insertSpaces: !indent.includes('\t'), tabSize: indent.includes('\t') ? 1 : indent.length, eol: text.includes('\r\n') ? '\r\n' : '\n' } : undefined;
  // Work within the effective object, including when it follows a duplicate parent key.
  const nested = padding + fragment;
  const updated = applyEdits(nested, modify(nested, keys, value, { formattingOptions }));
  return text.slice(0, parent.offset) + updated.trimStart() + text.slice(parent.offset + parent.length);
}

/** Edit only the last (effective) property at each level, as in the native JSON.parse. */
function setField(text: string, root: Node, keys: string[], value: string): string {
  let parent = root;
  for (const [index, key] of keys.entries()) {
    if (parent.type !== 'object') throw new ConfigFormatError(`Gemini CLI 配置项 ${keys.slice(0, index).join('.')} 必须是对象，请检查原配置。`);
    const child = parent.children?.findLast(property => property.children?.[0].value === key)?.children?.[1];
    if (!child) return addField(text, parent, keys.slice(index), value);
    if (index === keys.length - 1) {
      return child.type === 'string' && child.value === value ? text :
        text.slice(0, child.offset) + JSON.stringify(value) + text.slice(child.offset + child.length);
    }
    parent = child;
  }
  return text;
}

export function updateGeminiSettings(before: string, existed: boolean, model: string): string {
  if (!existed) return JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } }, model: { name: model } }, null, 2) + '\n';
  // The native reader accepts JSON comments but rejects a UTF-8 BOM. The backup retains the original bytes.
  const text = before.replace(/^\uFEFF/, '');
  const withAuth = setField(text, settingsTree(text), ['security', 'auth', 'selectedType'], 'gemini-api-key');
  return setField(withAuth, settingsTree(withAuth), ['model', 'name'], model);
}
