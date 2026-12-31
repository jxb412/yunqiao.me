import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const require = createRequire(import.meta.url), base = process.cwd();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-navigation-workers-')));
const environment = { ...process.env }, childProcess = require('node:child_process');
const originalExecFile = childProcess.execFile, originalExecFileSync = childProcess.execFileSync, originalFetch = globalThis.fetch;
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
function desktopFixture(home, custom = false) {
  if (process.platform === 'darwin') {
    const bundle = path.join(home, 'Applications', custom ? 'Custom Coding.app' : 'ChatGPT.app');
    const executable = path.join(bundle, 'Contents', 'MacOS', 'Fixture Desktop');
    write(path.join(bundle, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture Desktop</string><key>CFBundleIdentifier</key><string>io.yunqiao.navigation.fixture</string><key>CFBundleName</key><string>Fixture Desktop</string></dict></plist>');
    write(executable, '#!/bin/sh\nexit 0\n'); fs.chmodSync(executable, 0o700);
    return executable;
  }
  const executable = path.join(home, custom ? 'different' : path.join('AppData', 'Local', 'Programs', 'ChatGPT'), custom ? 'Codex.exe' : 'ChatGPT.exe');
  write(executable, 'fixture executable: never launch'); return executable;
}
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('PASS ' + name); };
try {
  const application = path.join(root, 'application'), home = path.join(root, 'clients');
  const bundle = path.join(application, 'api.cjs');
  await build({ stdin: { contents: "export * from './src/core/readOnlyJobs.ts';export {runAction} from './src/core/actions.ts';export {REMOTE_ACTIONS} from './src/core/gateway/security.ts';export {AuroraStore} from './src/core/store/index.ts';export {desktopInfo} from './src/core/injector.ts';export {detectAllAsync,detectDesktopAsync} from './src/core/agents/detectionAsync.ts';export {configureDesktopPath,detectReset} from './src/core/agents/adapters.ts';", resolveDir: base, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  for (const [input, output] of [['src/core/readOnlyWorker.ts', 'read-only-worker.cjs'], ['src/core/agents/detectionWorker.ts', 'detection-worker.cjs']]) {
    await build({ entryPoints: [path.join(base, input)], outfile: path.join(application, output), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  }
  process.env.AURORA_CLIENT_HOME = home;
  process.env.AURORA_HOME = process.env.YUNQIAO_HOME = path.join(root, 'store');
  process.env.PATH = path.join(root, 'empty-bin');
  process.env.APPDATA = path.join(root, 'appdata'); process.env.LOCALAPPDATA = path.join(root, 'localappdata');
  const codex = path.join(home, '.codex'), sessions = path.join(codex, 'sessions');
  write(path.join(codex, 'config.toml'), 'model="fixture"\n[mcp_servers.fixture]\ncommand="fixture-never-run"\n');
  write(path.join(codex, 'skills', 'fixture', 'SKILL.md'), '# Fixture skill\nSafe resource fixture');
  const sample = path.join(sessions, 'rollout-0.jsonl');
  for (let i = 0; i < 260; i++) {
    const lines = [{ type: 'session_meta', payload: { id: `fixture-${i}`, cwd: 'D:/fixture' } }, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `用户问题 ${i}` }] } }, { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回答'.repeat(15000) }] } }];
    write(path.join(sessions, `rollout-${i}.jsonl`), lines.map(JSON.stringify).join('\n'));
  }
  write(path.join(home, '.codex', 'archived_sessions', 'archived.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'archived-fixture', cwd: 'D:/fixture' } }));
  const outside = path.join(root, 'outside.jsonl'); write(outside, JSON.stringify({ text: 'OUTSIDE_SECRET' }));
  const executable = desktopFixture(home);

  let asynchronousProcessProbes = 0;
  const fakeExecFile = () => { throw new Error('Unexpected callback subprocess'); };
  fakeExecFile[promisify.custom] = async () => { asynchronousProcessProbes++; await new Promise(resolve => setTimeout(resolve, 60)); return { stdout: '', stderr: '' }; };
  childProcess.execFile = fakeExecFile;
  childProcess.execFileSync = () => { throw new Error('Main-thread synchronous process probe is prohibited'); };
  globalThis.fetch = async () => ({ ok: false });
  const api = require(bundle);
  const store = new api.AuroraStore(path.join(root, 'actions-store'));
  const deps = { store, dataDir: store.dir, platform: process.platform, gatewayStatus: () => ({ running: false }), gatewayUrl: () => 'http://127.0.0.1:3425',
    historyContext: { home: codex, sqliteHome: codex, blockingProcesses: async () => [] } };

  class FakeWorker extends EventEmitter { terminate() { return Promise.resolve(0); } }
  await check('Concurrent scans coalesce; worker concurrency is bounded and completed reads are refreshed', async () => {
    const workers = [];
    const scheduler = new api.ReadOnlyJobScheduler({ context: () => 'fixture', concurrency: 2, worker: (job, input) => { const worker = new FakeWorker(); workers.push({ worker, job, input }); return worker; } });
    const first = scheduler.run('sessions.scan'), duplicate = scheduler.run('sessions.scan');
    const second = scheduler.run('sessions.read', { path: 'a' }), third = scheduler.run('codex.assets');
    assert.equal(workers.length, 2);
    workers[0].worker.emit('message', { ok: true, value: [{ id: 'same' }] });
    await new Promise(setImmediate);
    assert.equal(workers.length, 3); workers[1].worker.emit('message', { ok: true, value: [] }); workers[2].worker.emit('message', { ok: true, value: [] });
    const a = await first, b = await duplicate; assert.deepEqual(a, b); a[0].id = 'changed'; assert.equal(b[0].id, 'same'); await Promise.all([second, third]);
    const refreshed = scheduler.run('sessions.scan'); assert.equal(workers.length, 4); workers[3].worker.emit('message', { ok: true, value: [] }); await refreshed;
  });
  await check('Timeouts return promptly while slots stay reserved until worker termination', async () => {
    const workers = [], scheduler = new api.ReadOnlyJobScheduler({ context: () => 'fixture', concurrency: 1, timeoutMs: 30, worker: () => { const worker = new FakeWorker(); worker.terminate = () => new Promise(resolve => { worker.release = resolve; }); workers.push(worker); return worker; } });
    await assert.rejects(scheduler.run('sessions.scan'), /超时/);
    const queued = scheduler.run('codex.assets'); assert.equal(workers.length, 1);
    workers[0].release(0); await new Promise(setImmediate);
    assert.equal(workers.length, 2); workers[1].emit('message', { ok: true, value: [] }); await queued;
    workers[1].release(0); await new Promise(setImmediate);
    const failed = assert.rejects(scheduler.run('sessions.scan'), /不可用/); workers[2].emit('error', new Error('SECRET')); await failed;
    workers[2].release(0); await new Promise(setImmediate);
    const exited = assert.rejects(scheduler.run('sessions.scan'), /提前结束/); workers[3].emit('exit', 1); await exited;
    const queueTimeout = assert.rejects(scheduler.run('codex.assets'), /超时/); await queueTimeout;
    workers[3].release(0); await new Promise(setImmediate); assert.equal(workers.length, 4);
  });
  await check('Timed-out synchronous child probes cannot exceed the real live-worker limit', async () => {
    const slow = path.join(root, 'sync-probe-worker.cjs'), child = path.join(root, 'sync-probe-child.cjs');
    const ready = path.join(root, 'sync-probe-started'), release = path.join(root, 'sync-probe-release');
    write(child, `
      const fs = require('node:fs'), wait = new Int32Array(new SharedArrayBuffer(4));
      fs.writeFileSync(process.argv[2], 'started');
      while (!fs.existsSync(process.argv[3])) Atomics.wait(wait, 0, 0, 20);
    `);
    write(slow, `
      const { execFileSync } = require('node:child_process');
      execFileSync(process.execPath, ${JSON.stringify([child, ready, release])}, { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    `);
    // Start the real synchronous probe before timing the scheduler, so Windows
    // process startup under load cannot consume the fixture's short job deadline.
    const firstWorker = new Worker(slow), workers = [];
    try {
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert(fs.existsSync(ready), 'Synchronous child probe actually started');
      const scheduler = new api.ReadOnlyJobScheduler({ context: () => 'fixture', concurrency: 1, timeoutMs: 250, worker: () => {
        const worker = workers.length ? new Worker(slow) : firstWorker;
        workers.push(worker); return worker;
      } });
      await Promise.all([assert.rejects(scheduler.run('sessions.scan'), /超时/), assert.rejects(scheduler.run('codex.assets'), /超时/), assert.rejects(scheduler.run('sessions.read', { path: 'fixture' }), /超时/)]);
      assert.equal(workers.length, 1, 'Queued callers must time out without spawning more workers');
      assert.notEqual(firstWorker.threadId, -1, 'The synchronous probe still owns its worker slot');
    } finally {
      const stopped = [firstWorker, ...workers.slice(1)].filter(worker => worker.threadId !== -1).map(worker => once(worker, 'exit'));
      write(release, 'stop');
      await Promise.all(stopped);
    }
    assert.equal(firstWorker.threadId, -1); assert.equal(workers.length, 1);
  });
  await check('A genuinely blocked worker leaves main-thread timers and unrelated page actions responsive', async () => {
    const slow = path.join(root, 'slow-worker.cjs'); write(slow, "const {parentPort}=require('node:worker_threads');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);parentPort.postMessage({ok:true,value:[]});");
    const scheduler = new api.ReadOnlyJobScheduler({ context: () => 'fixture', worker: () => new Worker(slow) });
    let ticks = 0; const timer = setInterval(() => { ticks++; }, 10);
    try {
      const pending = scheduler.run('sessions.scan');
      const started = performance.now();
      assert.equal(await api.runAction(deps, 'gateway.url', {}), 'http://127.0.0.1:3425');
      assert(performance.now() - started < 100);
      await pending; assert(ticks >= 12, `Main heartbeat only ran ${ticks} times`);
    } finally { clearInterval(timer); }
  });
  await check('Actual concurrent navigation reads use isolated workers and preserve native history semantics', async () => {
    let ticks = 0; const timer = setInterval(() => { ticks++; }, 5);
    const before = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
    try {
      const [scan, duplicate, assets, messages] = await Promise.all([
        api.runAction(deps, 'sessions.scan', {}), api.runAction(deps, 'sessions.scan', {}), api.runAction(deps, 'codex.assets', {}), api.runAction(deps, 'sessions.read', { path: sample }),
      ]);
      assert.equal(scan.length, 261); assert.deepEqual(scan, duplicate); assert(scan.find(item => item.id === 'archived-fixture').archived);
      assert(assets.assets.some(item => item.id === 'skill:fixture')); assert(assets.assets.some(item => item.id === 'mcp:fixture'));
      assert.equal(messages[0].text, '用户问题 0'); assert(ticks >= 3, `Main heartbeat only ran ${ticks} times`);
      const markdown = await api.runAction(deps, 'sessions.export', { summary: scan.find(item => item.id === 'fixture-0') }); assert(markdown.markdown.includes('用户问题 0'));
      assert.equal(fs.readFileSync(path.join(codex, 'config.toml'), 'utf8'), before);
      write(path.join(sessions, 'fresh.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'fresh-fixture' } }));
      assert.equal((await api.scanSessionsAsync()).length, 262);
    } finally { clearInterval(timer); }
  });
  await check('Claude tool results survive missing output, preserve long text and never become extra user prompts', async () => {
    const isolated = path.join(root, 'tool-clients');
    const file = path.join(isolated, '.claude', 'projects', 'fixture', 'tools.jsonl');
    const user = content => ({ type: 'user', message: { role: 'user', content } });
    const result = { type: 'tool_result', tool_use_id: 'fixture' };
    const long = '测'.repeat(2200) + 'TOOL_END';
    const before = [user('Original prompt'), user([result]), user([{ ...result, content: [{ type: 'text', text: long }] }]),
      user([{ ...result, content: 'Short result' }, { type: 'text', text: 'Continue' }]),
      { type: 'assistant', message: { role: 'assistant', content: 'Final answer' } }].map(JSON.stringify).join('\n');
    write(file, before);
    process.env.AURORA_CLIENT_HOME = isolated;
    try {
      const [summary] = await api.runAction(deps, 'sessions.scan', {});
      assert.equal(summary?.messageCount, 5); assert.equal(summary.title, 'Original prompt');
      const messages = await api.runAction(deps, 'sessions.read', { path: file });
      assert.deepEqual(messages.map(m => m.role), ['user', 'tool', 'tool', 'user', 'assistant']);
      assert.match(messages[1].text, /工具结果/); assert(messages[2].text.includes(long));
      const { markdown } = await api.runAction(deps, 'sessions.export', { summary });
      assert.equal(markdown.match(/^## 工具$/gm)?.length, 2);
      assert(markdown.includes(long) && markdown.includes('Continue') && markdown.includes('Final answer'));
      assert(!markdown.includes('导出范围')); assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally { process.env.AURORA_CLIENT_HOME = home; }
  });
  await check('Codex pairs only adjacent user mirrors and preserves separate turns and repeated prompts', async () => {
    const isolated = path.join(root, 'mirror-clients');
    const file = path.join(isolated, '.codex', 'sessions', 'mirrors.jsonl');
    const event = (message, turn_id) => ({ type: 'event_msg', payload: { type: 'user_message', message, turn_id } });
    const item = (text, turn_id) => ({ type: 'response_item', payload: { type: 'message', role: 'user', turn_id, content: [{ type: 'input_text', text }] } });
    const before = [{ type: 'session_meta', payload: { id: 'fixture-mirror' } },
      item('Repeat'), event('Repeat'), item('Repeat'), event('Repeat'),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'Answer' } },
      event('Reverse'), item('Reverse'), item('Again'), item('Again'), event('Different turn', 'a'), item('Different turn', 'b'),
      event('Intervening'), { type: 'turn_context' }, item('Intervening'),
      { ...event('Later'), timestamp: '2026-12-31T10:00:00Z' }, { ...item('Later'), timestamp: '2026-12-31T10:05:00Z' }]
      .map(JSON.stringify).join('\n');
    write(file, before);
    process.env.AURORA_CLIENT_HOME = isolated;
    try {
      const [summary] = await api.runAction(deps, 'sessions.scan', {});
      const messages = await api.runAction(deps, 'sessions.read', { path: file });
      assert.deepEqual(messages.map(m => m.text), ['Repeat', 'Repeat', 'Answer', 'Reverse', 'Again', 'Again',
        'Different turn', 'Different turn', 'Intervening', 'Intervening', 'Later', 'Later']);
      assert.equal(summary.messageCount, messages.length);
      const { markdown } = await api.runAction(deps, 'sessions.export', { summary });
      assert.equal(markdown.match(/^## /gm)?.length, messages.length);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally { process.env.AURORA_CLIENT_HOME = home; }
  });
  await check('Path and summary exports exceed preview length and disclose actual message and byte cutoffs', async () => {
    const isolated = path.join(root, 'export-clients');
    const file = path.join(isolated, '.codex', 'sessions', 'long.jsonl');
    const record = text => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: text } });
    const rows = Array.from({ length: 2001 }, (_, i) => record('Reply-' + (i + 1)));
    process.env.AURORA_CLIENT_HOME = isolated;
    try {
      write(file, rows.slice(0, 401).join('\n'));
      const [summary] = await api.runAction(deps, 'sessions.scan', {});
      const preview = await api.runAction(deps, 'sessions.read', { path: file });
      assert.equal(preview.length, 400); assert.equal(preview.at(-1).previewLimit, 'messages');
      write(file, rows.slice(0, 400).join('\n'));
      assert.equal((await api.runAction(deps, 'sessions.read', { path: file })).at(-1).previewLimit, undefined);
      for (const [contents, last, truncated] of [[rows.slice(0, 401).join('\n'), 'Reply-401', false],
        [rows.slice(0, 2000).join('\n'), 'Reply-2000', false], [rows.join('\n'), 'Reply-2000', true],
        [record('FIRST') + '\n' + record('X'.repeat(4 * 1024 * 1024)), 'FIRST', true]]) {
        write(file, contents);
        if (last === 'FIRST') assert.equal((await api.runAction(deps, 'sessions.read', { path: file })).at(-1).previewLimit, 'bytes');
        for (const payload of [{ summary }, { path: file }]) {
          const { markdown } = await api.runAction(deps, 'sessions.export', payload);
          assert(markdown.includes(last)); assert(!markdown.includes('Reply-2001'));
          assert.equal(markdown.includes('导出范围'), truncated);
        }
        assert.equal(fs.readFileSync(file, 'utf8'), contents);
      }
      write(file, record('X'.repeat(4 * 1024 * 1024)));
      assert.deepEqual(await api.runAction(deps, 'sessions.read', { path: file }), []);
      assert.match((await api.runAction(deps, 'sessions.export', { summary })).markdown, /文件读取上限，仅导出前 0 条/);
    } finally { process.env.AURORA_CLIENT_HOME = home; }
  });
  await check('Codex usage runs in a desktop-only worker with trusted roots and bounded date ranges', async () => {
    const tempHome = path.join(root, 'usage-clients'), untrusted = path.join(root, 'untrusted-store');
    const instance = dir => path.join(dir, 'codex-instances', 'f357e60d-6c9f-43d4-8e15-943699278341', 'codex', 'archived_sessions', 'instance.jsonl');
    function fixture(id, daysAgo, input) {
      const date = new Date(); date.setDate(date.getDate() - daysAgo);
      return [{ type: 'session_meta', payload: { id, cwd: 'PRIVATE_PATH', model: 'fixture' } },
        { type: 'event_msg', timestamp: date.toISOString(), payload: { type: 'token_count',
          info: { last_token_usage: { input_tokens: input, output_tokens: 1 } } } }].map(JSON.stringify).join('\n');
    }
    write(path.join(tempHome, '.codex', 'sessions', 'main.jsonl'), fixture('private-main', 1, 4));
    write(instance(store.dir), fixture('private-instance', 8, 8));
    write(instance(untrusted), fixture('private-injected', 1, 9000));
    const open = fs.opendirSync;
    let mainThreadCalls = 0;
    fs.opendirSync = function (...args) { mainThreadCalls++; return open.apply(this, args); };
    process.env.AURORA_CLIENT_HOME = tempHome;
    try {
      assert.equal(api.REMOTE_ACTIONS.has('usage.codexLocal'), false);
      assert(api.REMOTE_ACTIONS.has('usage.today') && api.REMOTE_ACTIONS.has('usage.yesterday'));
      const request = days => api.runAction(deps, 'usage.codexLocal', { days, dir: untrusted, storeDir: untrusted });
      const [short, yesterday, fallback] = await Promise.all([request(7), request('yesterday'), request({ days: 7 })]);
      assert.equal(short.totals.inputTokens, 4);
      assert.equal(yesterday.totals.inputTokens, 4);
      assert.equal((await request('today')).totals.inputTokens, 0);
      assert.equal(fallback.totals.inputTokens, 12);
      assert.equal(fallback.readIncomplete, false);
      assert.doesNotMatch(JSON.stringify(fallback), /private-|PRIVATE_PATH|jsonl|codex-instances/);
      assert.equal(mainThreadCalls, 0);
    } finally { fs.opendirSync = open; process.env.AURORA_CLIENT_HOME = home; }
  });
  await check('Worker reads retain the session path boundary and reject an unlisted worker operation', async () => {
    await assert.rejects(api.readSessionAsync(outside), /路径|目录/);
    await assert.rejects(api.exportSessionAsync({ summary: { path: outside } }), /路径|目录/);
    const worker = new Worker(path.join(application, 'read-only-worker.cjs'), { workerData: { job: 'sessions.delete', input: { path: sample } } });
    const reply = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    assert.equal(reply.ok, false); assert.match(reply.error, /不支持/); assert(fs.existsSync(sample));
  });
  await check('Plugin desktop status shares client detection and uses asynchronous process probes', async () => {
    api.detectReset();
    const detections = await api.detectAllAsync(); assert.equal(detections['chatgpt-desktop'].installed, true);
    assert.equal(detections['chatgpt-desktop'].desktopDetails.executable, executable);
    const [info, detection] = await Promise.all([api.desktopInfo(), api.detectDesktopAsync()]);
    assert.equal(info.executable, executable); assert.equal(detection.executable, executable); assert.equal(info.running, false); assert(asynchronousProcessProbes >= 1);
    const changed = desktopFixture(home, true);
    assert.equal((await api.detectDesktopAsync(changed)).executable, changed);
    assert.equal((await api.desktopInfo(undefined, changed, 9222, true)).executable, changed);
  });
  await check('Desktop preview and apply use a trusted fresh snapshot without redoing installation probes on main', async () => {
    const provider = store.saveProvider({ name: 'Fixture', format: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', models: [{ id: 'fixture' }], apiKeys: [{ id: 'fixture', key: 'fixture-key', enabled: true, weight: 1 }] });
    // Keep the intentionally simplified scan fixtures intact. Native history
    // switching is tested separately against valid UUIDs and SQLite indexes.
    const actionHome = path.join(root, 'action-client'), actionCodex = path.join(actionHome, '.codex');
    const actionExecutable = desktopFixture(actionHome), originalConfig = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
    write(path.join(actionCodex, 'config.toml'), originalConfig);
    const actionDeps = { ...deps, historyContext: { home: actionCodex, sqliteHome: actionCodex, blockingProcesses: async () => [] } };
    process.env.AURORA_CLIENT_HOME = actionHome; api.detectReset();
    const stat = fs.statSync; let mainExecutableReads = 0;
    fs.statSync = function(file, ...args) { if (path.resolve(String(file)) === path.resolve(actionExecutable)) { mainExecutableReads++; throw new Error('Executable probe must run in worker'); } return stat.call(this, file, ...args); };
    try {
      const payload = { agentId: 'chatgpt-desktop', providerId: provider.id, model: 'fixture', mode: 'direct', desktopDetection: { installed: true, supportsCodexConfig: true } };
      const preview = await api.runAction(actionDeps, 'agent.preview', payload); assert.equal(preview.ok, true, preview.message);
      assert(preview.warnings.some(value => value.includes('尚未完成实际请求验证')), 'Untrusted renderer snapshot must not suppress the actual capability notice');
      const connected = await api.runAction(actionDeps, 'agent.connect', { ...payload, revision: preview.revision }); assert.equal(connected.ok, true, connected.message);
      assert.equal(mainExecutableReads, 0); assert(fs.readFileSync(path.join(actionCodex, 'config.toml'), 'utf8').includes('fixture.invalid'));
      assert.equal(fs.readFileSync(path.join(codex, 'config.toml'), 'utf8'), originalConfig);
    } finally { fs.statSync = stat; process.env.AURORA_CLIENT_HOME = home; api.detectReset(); }
  });
  await check('A packaged Electron ASAR loads the read-only worker and keeps history readable', async () => {
    const output = path.join(root, 'electron-result.json'), profile = path.join(root, 'electron-profile');
    write(path.join(application, 'package.json'), JSON.stringify({ name: 'isolated-navigation-fixture', version: '1.0.0', main: 'main.cjs' }));
    write(path.join(application, 'main.cjs'), `const {app}=require('electron');app.setPath('userData',${JSON.stringify(profile)});const fs=require('original-fs'),api=require('./api.cjs');app.whenReady().then(async()=>{try{let ticks=0;const timer=setInterval(()=>ticks++,5);const [sessions,assets]=await Promise.all([api.scanSessionsAsync(),api.listCodexAssetsAsync()]);clearInterval(timer);const messages=await api.readSessionAsync(${JSON.stringify(sample)});fs.writeFileSync(${JSON.stringify(output)},JSON.stringify({count:sessions.length,assets:assets.map(v=>v.id),text:messages[0].text,ticks}));app.exit(0);}catch(e){fs.writeFileSync(${JSON.stringify(output)},JSON.stringify({error:e.message}));app.exit(1);}});`);
    const builderRequire = createRequire(require.resolve('electron-builder')), appBuilderRequire = createRequire(builderRequire.resolve('app-builder-lib'));
    const archive = path.join(root, 'app.asar'); await appBuilderRequire('@electron/asar').createPackage(application, archive);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require('electron'), [archive], { env, windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = JSON.parse(fs.readFileSync(output, 'utf8')); assert.equal(result.count, 262); assert(result.assets.includes('skill:fixture')); assert.equal(result.text, '用户问题 0'); assert(result.ticks >= 3);
  });
  console.log(`Navigation read workers: ${passed} checks passed.`);
} finally {
  childProcess.execFile = originalExecFile; childProcess.execFileSync = originalExecFileSync; globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, environment);
  assert.equal(fs.realpathSync(path.dirname(root)), fs.realpathSync(os.tmpdir())); assert(path.basename(root).startsWith('yunqiao-navigation-workers-'));
  fs.rmSync(root, { recursive: true, force: true });
}
