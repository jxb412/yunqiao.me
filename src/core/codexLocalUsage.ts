import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { codexHome } from './codex.js';

/** A token_count observation can cover several requests. No HTTP state or price is inferred. */
export interface CodexUsageCounts {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheReports: number;
  reasoningTokens: number;
  reasoningReports: number;
}

type Role = 'main' | 'subagent';
export type UsageRange = 'today' | 'yesterday' | 7 | 14 | 30;
export interface CodexLocalUsage {
  totals: CodexUsageCounts;
  byDay: (CodexUsageCounts & { day: string })[];
  byModel: (CodexUsageCounts & { model: string })[];
  byRole: (CodexUsageCounts & { role: Role })[];
  readIncomplete: boolean;
  readWarning?: string;
  scannedFiles: number;
}

const MiB = 1024 * 1024;
const maxEvents = 100_000;
const instanceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const identifier = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,200}$/.test(value) ? value : '';
const validNumber = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const stamp = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;

function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Only a model slug crosses the worker boundary. Never substitute a path, title or provider value. */
function modelName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || !/^[\p{L}\d][\p{L}\d._:+-]*(?:\/[\p{L}\d][\p{L}\d._:+-]*)?$/u.test(value)
    || /\.\.|:\/|(?:^|\/)(?:sk-|sess-|gh[opsu]_|github_pat_|eyJ)|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(value)) return '未知模型';
  return value;
}

interface Thread {
  id: string;
  parent: string;
  role: Role;
  start: number;
  inheritedUntil: number;
}

function thread(meta: any): Thread | undefined {
  const id = identifier(meta?.id);
  if (!id) return;
  const source = meta.source;
  const sub = source?.subagent;
  const spawn = typeof source === 'string' ? /^subagent_thread_spawn_([0-9a-f-]{36})_d\d+$/i.exec(source) : null;
  const parent = identifier(meta.parent_thread_id) || identifier(sub?.thread_spawn?.parent_thread_id)
    || identifier(sub?.parent_thread_id) || identifier(spawn?.[1]);
  const child = (parent && parent !== id) || meta.thread_source === 'subagent' || typeof sub === 'string'
    || (sub && typeof sub === 'object') || ['subagent', 'subagent_review', 'subagent_compact', 'subagent_memory_consolidation'].includes(source)
    || validNumber(meta.subagent_history_start_ordinal);
  // A fork is a main session unless the source explicitly identifies it as a subagent.
  return { id, parent: parent && parent !== id ? parent : identifier(meta.forked_from_id),
    role: child ? 'subagent' : 'main', start: stamp(meta.timestamp),
    inheritedUntil: validNumber(meta.subagent_history_start_ordinal) ? meta.subagent_history_start_ordinal : 0 };
}

interface Tokens { input: number; output: number; cached?: number; reasoning?: number }
const safeUsage = (usage: Tokens) => Math.max(usage.input, usage.output) <= Number.MAX_SAFE_INTEGER / maxEvents;
function tokens(raw: any): Tokens | undefined {
  if (!validNumber(raw?.input_tokens) || !validNumber(raw?.output_tokens)) return;
  const cached = raw.cached_input_tokens ?? raw.cache_read_input_tokens;
  const reasoning = raw.reasoning_output_tokens;
  return { input: raw.input_tokens, output: raw.output_tokens,
    cached: validNumber(cached) && cached <= raw.input_tokens ? cached : undefined,
    reasoning: validNumber(reasoning) && reasoning <= raw.output_tokens ? reasoning : undefined };
}

function difference(current: Tokens, previous: Tokens): Tokens {
  const delta = (a?: number, b?: number) => a !== undefined && b !== undefined && a >= b ? a - b : undefined;
  const input = current.input - previous.input, output = current.output - previous.output;
  const cached = delta(current.cached, previous.cached), reasoning = delta(current.reasoning, previous.reasoning);
  return { input, output, cached: cached !== undefined && cached <= input ? cached : undefined,
    reasoning: reasoning !== undefined && reasoning <= output ? reasoning : undefined };
}

interface Sample { day: string; model: string; usage: Tokens; signature: string }
interface Budget {
  bytes: number;
  events: number;
  entries: number;
  deadline: number;
  warnings: Set<string>;
}
const limit = '已达本次扫描上限';
const unreadable = '部分日志无法安全读取';
const invalid = '部分记录缺失或无效';

/** Only traverse the configured home and the application's isolated instance layout. */
function logFiles(storeDir: string, budget: Budget) {
  const files: { file: string; modified: number }[] = [];
  function directory(dir: string, visit: (name: string, entry: fs.Dirent) => void) {
    let handle: fs.Dir | undefined;
    try {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) return;
      if (stat.isSymbolicLink() || !stat.isDirectory()) { budget.warnings.add(unreadable); return; }
      handle = fs.opendirSync(dir);
      let entry;
      while ((entry = handle.readSync())) {
        if (--budget.entries < 0 || performance.now() > budget.deadline) { budget.warnings.add(limit); break; }
        if (entry.isSymbolicLink()) { budget.warnings.add(unreadable); continue; }
        visit(path.join(dir, entry.name), entry);
      }
    } catch { budget.warnings.add(unreadable); }
    finally {
      try { handle?.closeSync(); } catch { budget.warnings.add(unreadable); }
    }
  }
  function walk(dir: string, depth: number) {
    if (depth > 7) { budget.warnings.add(limit); return; }
    directory(dir, (file, entry) => {
      if (entry.isDirectory()) return walk(file, depth + 1);
      if (!/\.jsonl(?:\.zst)?$/i.test(entry.name)) return;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) { budget.warnings.add(unreadable); return; }
      files.push({ file, modified: stat.mtimeMs });
    });
  }
  function home(dir: string) {
    try {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isDirectory() || stat.isSymbolicLink()) { budget.warnings.add(unreadable); return; }
      for (const name of ['sessions', 'archived_sessions']) walk(path.join(fs.realpathSync(dir), name), 0);
    } catch { budget.warnings.add(unreadable); }
  }
  home(codexHome());
  directory(path.join(storeDir, 'codex-instances'), (dir, entry) => {
    if (entry.isDirectory() && instanceId.test(entry.name)) home(path.join(dir, 'codex'));
  });
  // A large old archive should not crowd today's sessions out of the read budget.
  if (files.length > 5000) budget.warnings.add(limit);
  return files.sort((a, b) => b.modified - a.modified).slice(0, 5000);
}

/** Stream plain rollouts in bounded chunks. Compressed archives have a separate expansion cap. */
function readLines(file: string, budget: Budget, consume: (line: string) => void) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || path.relative(file, fs.realpathSync(file))) {
    budget.warnings.add(unreadable); return;
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.nlink !== 1) {
      budget.warnings.add(unreadable); return;
    }
    const compressed = /\.zst$/i.test(file);
    if (!stat.size) return;
    if (stat.size > budget.bytes || (compressed && stat.size > 16 * MiB)) { budget.warnings.add(limit); return; }
    const buffer = Buffer.allocUnsafe(compressed ? stat.size : Math.min(stat.size, 128 * 1024));
    let pending: Buffer = Buffer.alloc(0), skipping = false;
    for (let offset = 0; offset < stat.size;) {
      if (performance.now() > budget.deadline) { budget.warnings.add(limit); return; }
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (!n || (compressed && n < stat.size)) { budget.warnings.add(unreadable); return; }
      offset += n;
      budget.bytes -= n;
      let chunk: Buffer = buffer.subarray(0, n);
      if (compressed) {
        const cap = Math.min(budget.bytes, 48 * MiB);
        if (!cap) { budget.warnings.add(limit); return; }
        chunk = zlib.zstdDecompressSync(chunk, { maxOutputLength: cap });
        budget.bytes -= chunk.length;
      }
      for (let from = 0, lines = 0; from < chunk.length; lines++) {
        if (lines % 1024 === 0 && performance.now() > budget.deadline) { budget.warnings.add(limit); return; }
        const lf = chunk.indexOf(10, from);
        const part = chunk.subarray(from, lf < 0 ? chunk.length : lf);
        if (pending.length + part.length > MiB) { skipping = true; budget.warnings.add(limit); }
        if (!skipping) {
          const line = pending.length ? Buffer.concat([pending, part]) : part;
          if (lf < 0 && offset < stat.size) pending = Buffer.from(line);
          else if (line.length) consume(line.toString('utf8'));
        }
        if (budget.events >= maxEvents) { budget.warnings.add(limit); return; }
        if (lf < 0) break;
        skipping = false; pending = Buffer.alloc(0); from = lf + 1;
      }
    }
  } finally { fs.closeSync(fd); }
}

function readRollout(file: string, budget: Budget, start: number, end: number) {
  let meta: Thread | undefined, model = '未知模型', previous: Tokens | undefined;
  let previousTotal: number | undefined, previousDay = '', turnId = '';
  let broken = false;
  const samples: Sample[] = [];
  const responses = new Set<string>();
  // New rollouts record each response before the next cumulative token_count.
  // Keep only totals here. A compacted snapshot can repeat the response verbatim.
  let pending: Tokens | undefined, lastResponse: Tokens | undefined;
  function inScope(row: any, thread: Thread, at: number) {
    if (at < start || at >= end || (thread.parent && at < thread.start)) return false;
    if (!thread.inheritedUntil) return true;
    if (!validNumber(row.ordinal)) { budget.warnings.add(invalid); return false; }
    return row.ordinal >= thread.inheritedUntil;
  }
  readLines(file, budget, line => {
    if (broken || !line.trim()) return;
    let row;
    try { row = JSON.parse(line.replace(/^\uFEFF/, '')); }
    catch { budget.warnings.add(invalid); previous = undefined; previousTotal = undefined; pending = lastResponse = undefined; return; }
    const p = row?.payload;
    if (row?.type === 'session_meta') {
      if (meta && p?.id === meta.parent) return; // Legacy copied prefix.
      if (meta && p?.id === meta.id) return;
      if (meta || !(meta = thread(p))) { broken = true; budget.warnings.add(invalid); return; }
      if (!Number.isFinite(meta.start)) meta.start = stamp(row.timestamp);
      model = modelName(p.model);
      return;
    }
    if (row?.type === 'turn_context') {
      if (p?.model != null) model = modelName(p.model);
      turnId = identifier(p?.turn_id) || turnId;
    }
    if (row?.type === 'event_msg' && (p?.type === 'task_started' || p?.type === 'turn_started')) {
      turnId = identifier(p.turn_id);
    }
    if (row?.type === 'event_msg' && p?.type === 'thread_settings_applied') {
      const selected = p.thread_settings?.model;
      if (typeof selected === 'string' && selected.trim()) model = modelName(selected.trim());
    }
    const record = row?.type === 'token_usage_record' ? p : row?.type === 'compacted' ? p?.latest_token_usage_record : undefined;
    if (record) {
      const id = identifier(record.response_id);
      if (row.type === 'compacted' && (!id || id !== p.compaction_response_id)) return;
      if (responses.has(id)) return;
      const usage = tokens(record.usage), at = stamp(row.timestamp);
      if (!meta || !id || !usage || !safeUsage(usage) || !Number.isFinite(at)) { budget.warnings.add(invalid); return; }
      if (!usage.input && !usage.output) return;
      // A response completed before midnight may be followed by its snapshot
      // just inside the requested day. It is still the previous day's usage.
      lastResponse = usage;
      if (responses.size >= maxEvents) { budget.warnings.add(limit); return; }
      responses.add(id);
      if (!inScope(row, meta, at)) return;
      const reported = typeof record.model === 'string' ? record.model.trim() : '';
      samples.push({ signature: 'response:' + id, day: localDay(new Date(at)), model: reported ? modelName(reported) : model, usage });
      budget.events++;
      pending = pending ? {
        input: pending.input + usage.input, output: pending.output + usage.output,
        cached: pending.cached !== undefined && usage.cached !== undefined ? pending.cached + usage.cached : undefined,
        reasoning: pending.reasoning !== undefined && usage.reasoning !== undefined ? pending.reasoning + usage.reasoning : undefined,
      } : usage;
      return;
    }
    if (row?.type !== 'event_msg' || p?.type !== 'token_count' || !p.info) return;
    if (!meta) { budget.warnings.add(invalid); return; }
    const last = tokens(p.info.last_token_usage), total = tokens(p.info.total_token_usage);
    const prior = previous, priorTotal = previousTotal, priorDay = previousDay;
    previous = total;
    previousTotal = validNumber(p.info.total_token_usage?.total_tokens) ? p.info.total_token_usage.total_tokens : undefined;
    // Codex also emits the previous snapshot when updating rate limits or starting a turn.
    if ((total && prior && total.input === prior.input && total.output === prior.output)
      || (!total && previousTotal !== undefined && previousTotal === priorTotal)) {
      // Remote compaction can leave cumulative counters unchanged and emit
      // an explicit empty last snapshot. It finishes the pending response.
      if (last && !last.input && !last.output) pending = lastResponse = undefined;
      return;
    }
    const covered = pending;
    const reportedLast = last && lastResponse && last.input === lastResponse.input && last.output === lastResponse.output;
    pending = lastResponse = undefined;
    const at = stamp(row.timestamp);
    if (!Number.isFinite(at)) { budget.warnings.add(invalid); return; }
    const day = previousDay = localDay(new Date(at));
    if (!inScope(row, meta, at)) return;
    // Never assign a lifetime count to the first day of a scan or to a newly forked thread.
    const delta = total && prior && total.input >= prior.input && total.output >= prior.output
      ? difference(total, prior) : undefined;
    // A batch may contain several completions. Keep the last observation if a gap
    // crosses midnight so yesterday's missing calls are not moved into today.
    let usage = delta && (priorDay === day || !last) ? delta : last;
    if (!usage || !safeUsage(usage)) {
      budget.warnings.add(invalid); return;
    }
    // A snapshot either covers a batch (delta) or just its last response.
    // Preserve any unreported remainder of a mixed legacy/modern batch.
    if (covered && usage === delta && usage.input >= covered.input && usage.output >= covered.output)
      usage = difference(usage, covered);
    else if (reportedLast) return;
    if (!usage.input && !usage.output) return;
    if (!reportedLast && last && last.input === usage.input && last.output === usage.output) {
      usage.cached ??= last.cached;
      usage.reasoning ??= last.reasoning;
    }
    // Legacy forks can rewrite timestamps while copying the same turn and cumulative counters.
    const identity = total ? identifier(p.turn_id) || turnId || at : at;
    const signature = JSON.stringify([identity, usage.input, usage.output, total?.input, total?.output]);
    samples.push({ signature, day, model: modelName(p.model ?? p.info.model ?? model), usage });
    budget.events++;
  });
  return meta && !broken ? { meta, samples } : undefined;
}

function empty(): CodexUsageCounts {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheReports: 0, reasoningTokens: 0, reasoningReports: 0 };
}

function add(counts: CodexUsageCounts, sample: Tokens) {
  counts.calls++;
  counts.inputTokens += sample.input;
  counts.outputTokens += sample.output;
  if (sample.cached !== undefined) { counts.cacheRead += sample.cached; counts.cacheReports++; }
  if (sample.reasoning !== undefined) { counts.reasoningTokens += sample.reasoning; counts.reasoningReports++; }
}

/** Synchronous by design. Run in the read-only worker, with a trusted application store directory. */
export function codexLocalUsage(storeDir: string, days: unknown = 14, now = new Date()): CodexLocalUsage {
  const year = now.getFullYear(), month = now.getMonth(), date = now.getDate();
  const span = days === 'today' ? 1 : days === 7 || days === 30 ? days : 14;
  const start = new Date(year, month, date + (days === 'yesterday' ? -1 : 1 - span)).getTime();
  const end = new Date(year, month, date + (days === 'yesterday' ? 0 : 1)).getTime();
  const budget: Budget = { bytes: 768 * MiB, events: 0, entries: 30_000, deadline: performance.now() + 20_000, warnings: new Set() };
  const threads = new Map<string, { meta: Thread; rows: Map<string, Sample> }>();
  let scannedFiles = 0;
  for (const { file } of logFiles(storeDir, budget)) {
    if (budget.events >= maxEvents || performance.now() > budget.deadline) { budget.warnings.add(limit); break; }
    try {
      const rollout = readRollout(file, budget, start, end);
      if (!rollout) continue;
      scannedFiles++;
      const { meta, samples } = rollout;
      const entry = threads.get(meta.id) ?? { meta, rows: new Map<string, Sample>() };
      threads.set(meta.id, entry);
      for (const sample of samples) entry.rows.set(sample.signature, sample);
    } catch { budget.warnings.add(unreadable); }
  }
  const totals = empty(), byDay = new Map<string, CodexUsageCounts>(), byModel = new Map<string, CodexUsageCounts>();
  const roles = { main: empty(), subagent: empty() };
  function group(map: Map<string, CodexUsageCounts>, key: string, usage: Tokens) {
    if (!map.has(key)) map.set(key, empty());
    add(map.get(key)!, usage);
  }
  // Match only ancestors, not unrelated sessions that happened to report the same counters.
  for (const { meta, rows } of threads.values()) {
    const parents: { rows: Map<string, Sample> }[] = [];
    for (let parent = threads.get(meta.parent); parent; parent = threads.get(parent.meta.parent)) {
      if (parents.length >= 64 || parent.meta.id === meta.id || parents.includes(parent)) { budget.warnings.add(invalid); break; }
      parents.push(parent);
    }
    for (const sample of rows.values()) {
      if (parents.some(parent => parent.rows.has(sample.signature))) continue;
      const name = threads.has(sample.model) || sample.model === meta.parent ? '未知模型' : sample.model;
      if (!byModel.has(name) && byModel.size >= 500) budget.warnings.add(limit);
      group(byModel, byModel.has(name) || byModel.size < 500 ? name : '其他模型', sample.usage);
      group(byDay, sample.day, sample.usage);
      add(roles[meta.role], sample.usage);
      add(totals, sample.usage);
    }
  }
  return { totals, scannedFiles,
    byDay: [...byDay].map(([day, row]) => ({ day, ...row })).sort((a, b) => a.day.localeCompare(b.day)),
    byModel: [...byModel].map(([model, row]) => ({ model, ...row })).sort((a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens),
    byRole: (['main', 'subagent'] as const).map(role => ({ role, ...roles[role] })),
    readIncomplete: !!budget.warnings.size,
    ...(budget.warnings.size ? { readWarning: `${[...budget.warnings].join('，')}。仅展示已核实的本机用量。` } : {}) };
}
