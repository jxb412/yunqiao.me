import { parse } from 'smol-toml';

interface ProjectTable {
  key: string;
  level: 'trusted' | 'untrusted';
  start: number;
  end: number;
  raw: string;
  valueOffset: number;
}
interface ProjectTrust {
  text: string;
  tables: Map<string, ProjectTable>;
  withoutTables: string;
  projects: Record<string, unknown>;
}
type Scanner = () => (line: string) => { table: string | undefined; array: boolean };

/** Locate complete trust-only tables. Other TOML fields, comments outside the table and multiline strings remain protected. */
export function readProjectTrust(text: string, scanner: Scanner): ProjectTrust | undefined {
  try {
    const parsed: any = parse(text.replace(/^\uFEFF/, ''));
    const bom = text.startsWith('\uFEFF') ? 1 : 0;
    const lines = text.slice(bom).split(/(?<=\n)/), scan = scanner(), tables = new Map<string, ProjectTable>();
    const kept: string[] = [];
    let offset = bom, previousEnd = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index], header = offset, { table, array } = scan(line);
      offset += line.length;
      if (!table || array) continue;
      const keys: string[] = JSON.parse(table);
      if (keys.length !== 2 || keys[0] !== 'projects') continue;
      if (line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '').includes('#')) continue;
      const key = keys[1], project = parsed.projects?.[key];
      if (!project || Object.keys(project).length !== 1 || !['trusted', 'untrusted'].includes(project.trust_level)) continue;
      // Codex writes a single scalar assignment. More elaborate user-authored tables use the normal byte check.
      const assignment = lines[index + 1];
      const matched = assignment && /^([ \t]*trust_level[ \t]*=[ \t]*)(["'])(trusted|untrusted)\2[ \t]*(?:\r?\n)?$/.exec(assignment);
      if (!matched) continue;
      let start = header;
      const blank = lines[index - 1];
      if (blank === '\n' || blank === '\r\n') start -= blank.length;
      const end = offset + assignment.length;
      tables.set(key, { key, level: project.trust_level, start, end, raw: text.slice(start, end), valueOffset: offset - start + matched[1].length + 1 });
      kept.push(text.slice(previousEnd, start));
      previousEnd = end;
    }
    return { text, tables, withoutTables: kept.join('') + text.slice(previousEnd), projects: parsed.projects ?? {} };
  } catch { return undefined; }
}

/** Move only verified project trust changes onto the original bytes, including paths authored as inline or mixed tables. */
export function mergeProjectTrust(original: ProjectTrust, latest: ProjectTrust, keepMissing = false): string {
  const parts: string[] = [];
  let end = 0;
  for (const table of original.tables.values()) {
    const live = latest.tables.get(table.key);
    parts.push(original.text.slice(end, table.start));
    if (live) parts.push(table.raw.slice(0, table.valueOffset), live.level, table.raw.slice(table.valueOffset + table.level.length));
    else if (keepMissing || Object.hasOwn(latest.projects, table.key)) parts.push(table.raw);
    end = table.end;
  }
  parts.push(original.text.slice(end));
  let result = parts.join('');
  const eol = original.text.includes('\r\n') ? '\r\n' : '\n';
  for (const table of latest.tables.values()) {
    if (Object.hasOwn(original.projects, table.key)) continue;
    if (result && !result.endsWith('\n') && !table.raw.startsWith('\n') && !table.raw.startsWith('\r\n')) result += eol;
    result += table.raw;
  }
  // Original and installed files can use different table or inline-table layouts.
  // A merged byte sequence must still parse before it can be restored.
  try { parse(result.replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法将客户端的项目信任记录安全合并到原配置，请核对原始备份'); }
  return result;
}
