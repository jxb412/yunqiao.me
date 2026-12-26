import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { zstdCompressSync } from 'node:zlib';
import { build } from 'esbuild';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-local-usage-')));
const previous = { AURORA_CLIENT_HOME: process.env.AURORA_CLIENT_HOME, CODEX_HOME: process.env.CODEX_HOME };
const home = path.join(root, 'clients', '.codex'), custom = path.join(root, 'custom'), store = path.join(root, 'store');
const instance = path.join(store, 'codex-instances', 'c1f1c211-88b9-46a3-8997-0f681b3c14da', 'codex');
const now = new Date(2026, 11, 26, 12);
const at = (day, hour = 12, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();
const meta = (id, fields = {}) => ({ type: 'session_meta', payload: { id, source: 'cli', ...fields } });
const turn = model => ({ type: 'turn_context', payload: { model, cwd: 'PRIVATE_PATH' } });
const usage = (input, output, cached, reasoning) => ({
  input_tokens: input, output_tokens: output, cached_input_tokens: cached, reasoning_output_tokens: reasoning,
});
const count = (timestamp, last, total = last) => ({ timestamp, type: 'event_msg',
  payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } } });
const write = (dir, relative, rows) => {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = Buffer.from(rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\r\n'));
  fs.writeFileSync(file, file.endsWith('.zst') ? zstdCompressSync(data) : data);
  return file;
};

try {
  process.env.AURORA_CLIENT_HOME = path.dirname(home);
  process.env.CODEX_HOME = custom;
  const outfile = path.join(root, 'usage.cjs');
  await build({ entryPoints: [path.resolve(import.meta.dirname, '../src/core/codexLocalUsage.ts')],
    platform: 'node', bundle: true, format: 'cjs', outfile, logLevel: 'silent' });
  const { codexLocalUsage } = createRequire(import.meta.url)(outfile);
  const scan = (days = 7, data = store) => codexLocalUsage(data, days, now);
  const isolated = path.join(root, 'empty');
  assert.equal(scan().totals.calls, 0);
  assert.ok(!fs.existsSync(home) && !fs.existsSync(store));

  write(custom, 'sessions/custom.jsonl', [meta('custom-private'), turn('custom-model'), count(at(26), usage(900, 80))]);
  assert.equal(scan().totals.calls, 0);
  delete process.env.AURORA_CLIENT_HOME;
  assert.equal(scan().totals.inputTokens, 900);
  process.env.AURORA_CLIENT_HOME = path.dirname(home);
  console.log('PASS isolated client root takes precedence over CODEX_HOME without reading the real profile');

  const first = count(at(25, 23, 59), usage(20, 5, 12, 1));
  const second = count(at(26, 0), usage(30, 6, 0, 0), usage(50, 11, 12, 1));
  const records = [meta('parent-private'), turn('gpt-primary'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE_PROMPT'.repeat(15000) } },
    first, turn('org/second'), { ...first, timestamp: at(26, 0) }, second,
    count(at(26, 0, 1), null, usage(55, 13, 12, 2))];
  const file = write(home, 'sessions/2026/12/25/main.jsonl', records);
  const original = fs.readFileSync(file), time = fs.statSync(file).mtimeMs;
  write(home, 'archived_sessions/archive.jsonl.zst', records.slice(0, -1));
  write(instance, 'sessions/backup.jsonl', records);
  write(instance, 'archived_sessions/independent.jsonl', [meta('different-session'), turn('gpt-primary'), first]);
  const result = scan();
  assert.equal(result.readIncomplete, false);
  assert.equal(result.scannedFiles, 4);
  assert.deepEqual(result.totals, { calls: 4, inputTokens: 75, outputTokens: 18, cacheRead: 24,
    cacheReports: 4, reasoningTokens: 3, reasoningReports: 4 });
  assert.deepEqual(result.byDay.map(row => [row.day, row.calls]), [['2026-12-25', 2], ['2026-12-26', 2]]);
  assert.deepEqual(result.byModel.map(row => [row.model, row.inputTokens]), [['gpt-primary', 40], ['org/second', 35]]);
  assert.equal(scan('yesterday').totals.inputTokens, 40);
  assert.equal(scan(7, isolated).totals.inputTokens, 55);
  console.log('PASS local midnight, repeated cumulative snapshots, compressed archives and cross-instance backups');

  const child = { source: { subagent: { thread_spawn: { parent_thread_id: 'parent-private' } } } };
  write(home, 'sessions/child.jsonl', [meta('child-private', child), turn('child-model'), first,
    count(at(26, 1), usage(2, 1), usage(22, 6))]);
  write(instance, 'sessions/sub.jsonl', [meta('ordinal-private', { subagent_history_start_ordinal: 3 }),
    { ...count(at(26, 2), usage(99, 99)), ordinal: 1 },
    { ...count(at(26, 3), usage(7, 6), usage(106, 105)), ordinal: 3 }]);
  write(home, 'sessions/fork.jsonl', [meta('fork-private', { forked_from_id: 'parent-private' }),
    first, second, turn('fork-model'), count(at(26, 3), usage(3, 3), usage(53, 14))]);
  const split = scan();
  assert.equal(split.readIncomplete, false);
  assert.deepEqual(split.byRole.map(row => [row.role, row.calls, row.inputTokens]), [['main', 5, 78], ['subagent', 2, 9]]);
  assert.equal(split.totals.cacheReports, 4);
  assert.equal(split.totals.reasoningReports, 4);
  assert.doesNotMatch(JSON.stringify(split), /PRIVATE_|-private|\.jsonl|codex-instances|custom-model/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.statSync(file).mtimeMs, time);
  console.log('PASS inherited subagent prefixes and legacy forks are deduplicated without merging independent sessions');

  write(home, 'sessions/old.jsonl', [meta('old'), turn('old-model'), count(at(-4), usage(1, 1)),
    count(at(-3), usage(10, 1), usage(11, 2)), count(at(13), usage(20, 1), usage(31, 3)),
    count(at(20, 0), undefined, usage(71, 5)), count(at(27, 0), usage(100, 4), usage(171, 9))]);
  for (const [days, expected] of [[7, 40], [14, 60], [30, 70], ['yesterday', 0], [{ days: 30 }, 60]]) {
    assert.equal(scan(days).byModel.find(row => row.model === 'old-model')?.inputTokens ?? 0, expected);
  }
  console.log('PASS 7/14/30 local calendar windows use the preceding observation as a baseline');

  write(home, 'sessions/damaged.jsonl', [meta('damaged-private'), turn('sk-test-FIXTURE-SECRET'),
    count(at(26), usage(4, 4)), '{invalid', count(at(26), usage(-1, 1)), count(at(26), null, usage(7000, 800)),
    'x'.repeat(1024 * 1024 + 1), turn('C:/PRIVATE_PATH'), count(at(26), usage(1, 1), usage(7001, 801))]);
  fs.symlinkSync(path.join(custom, 'sessions'), path.join(home, 'sessions', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const partial = scan();
  assert.equal(partial.readIncomplete, true);
  assert.match(partial.readWarning, /上限/);
  assert.doesNotMatch(JSON.stringify(partial), /SECRET|PRIVATE_|-private|\.jsonl|custom-model/);
  assert.equal(partial.totals.inputTokens, split.totals.inputTokens + 40 + 5);
  console.log('PASS corrupt lines, oversized records, directory links and unsafe model names yield safe partial results');

  process.env.AURORA_CLIENT_HOME = path.join(root, 'native');
  const native = path.join(process.env.AURORA_CLIENT_HOME, '.codex');
  const context = { type: 'turn_context', payload: { turn_id: 'turn-source', model: 'native-model' } };
  const one = count(at(26, 1), usage(35, 8, 21, 4));
  const batch = count(at(26, 2), usage(10, 3, 2, 1), usage(60, 14, 29, 6));
  write(native, 'sessions/primary.jsonl', [meta('primary-id'), context, one, batch,
    count(at(26, 3), { ...usage(0, 0), total_tokens: 120000 }, { ...usage(0, 0), total_tokens: 120000 }),
    count(at(26, 4), usage(5, 2, 0, 0))]);
  write(native, 'archived_sessions/fork.jsonl', [meta('fork-id', { forked_from_id: 'primary-id' }), context,
    { ...one, timestamp: at(26, 5) }, { ...batch, timestamp: at(26, 6) },
    { type: 'turn_context', payload: { turn_id: 'turn-fork', model: 'fork-only' } },
    count(at(26, 7), usage(8, 4), usage(68, 18))]);
  write(native, 'sessions/legacy.jsonl', [meta('legacy-id'), turn('legacy-model'),
    count(at(26, 9), usage(6, 2), { total_tokens: 8 }), count(at(26, 10), usage(6, 2), { total_tokens: 8 })]);
  const nativeScan = scan(14, isolated);
  assert.equal(nativeScan.readIncomplete, false);
  assert.deepEqual(nativeScan.byModel.map(row => [row.model, row.calls, row.inputTokens, row.outputTokens]),
    [['native-model', 3, 65, 16], ['fork-only', 1, 8, 4], ['legacy-model', 1, 6, 2]]);
  assert.equal(nativeScan.totals.cacheRead, 29);
  assert.equal(nativeScan.totals.reasoningTokens, 6);
  console.log('PASS batched totals, context-fill resets, partial legacy counters and re-timestamped fork copies');
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
