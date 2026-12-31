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
  assert.equal(scan('today').totals.inputTokens, 35);
  assert.deepEqual(scan('today').byDay.map(row => [row.day, row.calls]), [['2026-12-26', 2]]);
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
  for (const [days, expected] of [[7, 40], [14, 60], [30, 70], ['today', 0], ['yesterday', 0], [{ days: 30 }, 60]]) {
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

  process.env.AURORA_CLIENT_HOME = path.join(root, 'responses');
  const current = path.join(process.env.AURORA_CLIENT_HOME, '.codex');
  const settings = model => ({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model } } });
  const record = (response_id, model, usage, timestamp = at(26, 8)) => ({
    timestamp, type: 'token_usage_record', payload: { response_id, turn_id: 'turn-1', model, usage },
  });
  const compact = event => ({ timestamp: event.timestamp, type: 'compacted', payload: {
    compaction_response_id: event.payload.response_id, latest_token_usage_record: event.payload,
  } });
  const luna = record('resp-luna-private', 'gpt-luna', usage(300, 10, 0, 2));
  const rows = [meta('response-main'), settings('gpt-luna'), settings('gpt-astra'), luna, compact(luna),
    turn('gpt-luna'), settings('gpt-astra'), count(at(26, 8), usage(0, 0)), count(at(26, 9), usage(11, 3, 5, 1))];
  write(current, 'sessions/compaction.jsonl', rows);
  write(current, 'archived_sessions/compaction.jsonl.zst', rows);
  const responseScan = () => scan(7, isolated);
  const compressed = responseScan();
  assert.equal(compressed.readIncomplete, false);
  assert.deepEqual(compressed.byModel.map(row => [row.model, row.calls, row.inputTokens, row.cacheReports]),
    [['gpt-luna', 1, 300, 1], ['gpt-astra', 1, 11, 1]]);
  assert.deepEqual(responseScan(), compressed);
  assert.doesNotMatch(JSON.stringify(compressed), /resp-luna-private|turn-1/);
  console.log('PASS compaction uses the original response model once, then honors the next thread settings');

  const answer = record('resp-click', 'original', usage(9, 3, 5, 1));
  const nextAnswer = record('resp-next', '   ', usage(9, 3, 4, 2));
  write(current, 'sessions/answers.jsonl', [meta('answers'), settings('fallback'), answer, settings('changed'),
    count(at(26, 8), answer.payload.usage), answer, count(at(26, 8), answer.payload.usage),
    nextAnswer, count(at(26, 9), nextAnswer.payload.usage, usage(18, 6, 9, 3)),
    record('resp-end', 'standalone', usage(4, 3))]);
  const mixed = responseScan();
  assert.equal(mixed.readIncomplete, false);
  assert.deepEqual(mixed.byModel.slice(2).map(row => [row.model, row.calls, row.inputTokens, row.cacheRead]),
    [['original', 1, 9, 5], ['changed', 1, 9, 4], ['standalone', 1, 4, 0]]);
  assert.equal(mixed.totals.calls, compressed.totals.calls + 3);
  console.log('PASS response-only records, empty model fallback, replay and matching cumulative token_count snapshots');

  const nested = record('resp-nested', 'compact-only', usage(50, 5, 10, 1));
  write(current, 'sessions/batch.jsonl', [meta('mixed-batch'), turn('before-batch'),
    count(at(26, 7), usage(6, 2, 1, 1)), compact(nested), record('resp-b', 'second-model', usage(10, 3, 5, 0)),
    count(at(26, 9), usage(10, 3, 5, 0), usage(66, 10, 16, 2)), count(at(26, 10), null, usage(70, 12, 16, 3))]);
  const batched = responseScan();
  assert.equal(batched.readIncomplete, false);
  assert.equal(batched.totals.inputTokens - mixed.totals.inputTokens, 70);
  assert.equal(batched.totals.outputTokens - mixed.totals.outputTokens, 12);
  assert.equal(batched.totals.cacheRead - mixed.totals.cacheRead, 16);
  assert.equal(batched.totals.calls - mixed.totals.calls, 4);
  assert.equal(batched.byModel.find(row => row.model === 'compact-only').inputTokens, 50);
  console.log('PASS embedded usage and batched response records do not double count the next cumulative delta');

  const midnight = record('resp-midnight', 'late-response', usage(15, 2), at(19, 23, 59));
  write(current, 'sessions/boundary.jsonl', [meta('boundary'), turn('new-day'), midnight,
    { ...compact(midnight), timestamp: at(20, 0) }, count(at(20, 0), midnight.payload.usage),
    count(at(20, 1), usage(6, 2), usage(21, 4)), record('resp-extra', 'extra', usage(10, 3), at(20, 2)),
    count(at(20, 3), usage(3, 1), usage(34, 8))]);
  write(current, 'sessions/unmatched.jsonl', [meta('unmatched'), turn('small'),
    record('resp-large', 'large', usage(300, 40)), count(at(26, 9), usage(2, 1))]);
  const boundary = responseScan();
  assert.equal(boundary.readIncomplete, false);
  assert.equal(boundary.byModel.find(row => row.model === 'new-day').inputTokens, 9);
  assert.equal(boundary.byModel.find(row => row.model === 'small').inputTokens, 2);
  assert.equal(boundary.byModel.some(row => row.model === 'late-response'), false);
  assert.equal(scan(14, isolated).byModel.find(row => row.model === 'late-response').inputTokens, 15);
  console.log('PASS midnight response, mixed batch remainder and unrelated smaller legacy observation');

  write(current, 'sessions/reset.jsonl', [meta('compaction-reset'), turn('after-reset'),
    count(at(26, 7), usage(0, 0)), record('resp-reset', 'reset-model', usage(7, 1)),
    count(at(26, 8), usage(0, 0)), count(at(26, 9), usage(14, 3))]);
  assert.equal(responseScan().byModel.find(row => row.model === 'after-reset').inputTokens, 14);
  console.log('PASS a repeated zero compaction snapshot cannot consume the following legacy request');
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
