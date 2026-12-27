/** Purely local detector conformance and loopback HTTP tests, with isolated credentials. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-fingerprint-')));
const appDir = path.join(root, 'app');
const bundle = path.join(appDir, 'api.cjs'), worker = path.join(appDir, 'model-fingerprint-worker.cjs');
const vector = require('../third_party/dubias/test-vector.json');
const secret = 'fixture-private-value';
const requests = [];
let passed = 0;
let respond;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const record = { path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  requests.push(record);
  respond(record, res, requests.length - 1);
});
function json(res, value) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }
function chat(res, text, model = 'fixture-upstream') {
  json(res, { model, choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: {
    prompt_tokens: 46, completion_tokens: 610, completion_tokens_details: { reasoning_tokens: 0 } } });
}
async function check(name, fn) {
  requests.length = 0;
  respond = (_, res, i) => chat(res, vector.outputs[i].text);
  await fn();
  console.log('PASS ' + name); passed++;
}
try {
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port;
  const options = { format: 'cjs', platform: 'node', bundle: true, logLevel: 'silent' };
  await build({ ...options, stdin: { contents: "export { runAction } from './src/core/actions.ts';export * from './src/core/store/index.ts';export * from './src/core/gateway/security.ts';",
    resolveDir: path.resolve(import.meta.dirname, '..'), loader: 'ts' }, outfile: bundle });
  const api = require(bundle);
  const store = new api.AuroraStore(path.join(root, 'store'));
  const provider = (format = 'openai-chat', changes = {}) => store.saveProvider({
    name: 'test-' + format, format, baseUrl, headers: { 'x-test': 'fixture-header-secret' },
    apiKeys: [{ enabled: true, id: 'cooling', key: 'unused', weight: 1, cooldownUntil: new Date(Date.now() + 120000).toISOString() },
      { enabled: true, id: 'active', key: secret, weight: 1 }],
    models: [{ id: 'gpt-5.4' }], ...changes,
  });
  const p = provider();
  const run = (selected = p, payload = {}) => api.runAction({ store, platform: process.platform }, 'model.fingerprint', { providerId: selected.id,
    model: selected.models[0].id, providerUpdatedAt: selected.updatedAt, confirmed: true, ...payload });
  await check('No remote action, unconfirmed requests, subscription accounts, absent slots or changed target', async () => {
    assert(!api.REMOTE_ACTIONS.has('model.fingerprint'));
    await assert.rejects(api.runAction({ store, platform: 'web' }, 'model.fingerprint', { providerId: p.id, model: p.models[0].id, confirmed: true }), /桌面端/);
    for (const payload of [{ confirmed: 'yes' }, { confirmed: false }, { providerId: 'unknown' }, { model: 'unknown' },
      { providerUpdatedAt: 'stale' }, { effort: 'not-supported' }]) await assert.rejects(run(p, payload), /确认|不支持/);
    for (const changes of [{ enabled: false }, { official: true }, { apiKeys: [] }]) await assert.rejects(run(provider('openai-chat', changes)), /不可用/);
    await assert.rejects(run(provider('gemini'), { effort: 'high' }), /不支持/);
    await assert.rejects(run(provider('openai-chat', { models: [{ id: 'bool', thinkingField: 'enable_thinking' }] }), { effort: 'high' }), /不支持/);
    assert.equal(requests.length, 0);
  });
  await check('Missing worker or local detector fails before any paid request', async () => {
    await assert.rejects(run(), /指纹参考库/);
    assert.equal(requests.length, 0);
  });
  await build({ ...options, entryPoints: [path.resolve(import.meta.dirname, '../src/core/modelFingerprintWorker.ts')],
    loader: { '.bin': 'binary' }, outfile: worker });
  const { scoreFingerprint } = require(worker);
  await check('Pinned dubias conformance vector exactly recovers top three candidates and calibrated scores', () => {
    const result = scoreFingerprint(vector.outputs);
    assert.equal(result.decision, 'scored');
    assert.equal(result.matches.length, 3);
    for (const [i, expected] of vector.expected.entries()) {
      assert.equal(result.matches[i].id, expected.model);
      assert(Math.abs(result.matches[i].score - expected.score) < 1e-10);
      assert(Math.abs(result.matches[i].probability - expected.probability) < 1e-10);
    }
  });
  await check('Repeated samples, sorted numbers, apologies and partial evidence cannot yield three-sample confidence', () => {
    const same = scoreFingerprint(Array(3).fill(vector.outputs[0]));
    assert.equal(same.decision, 'partial');
    assert.equal(same.checks.filter(item => item.accepted).length, 1);
    assert(same.matches.every(m => m.probability == null));
    const series = { expected_count: 300, text: Array.from({ length: 300 }, (_, i) => i + 1).join(',') };
    assert.equal(scoreFingerprint([series]).decision, 'unknown');
    for (const text of ['No answer', '4, '.repeat(310)]) assert.equal(scoreFingerprint([{ expected_count: 300, text }]).decision, 'unscorable');
  });
  await check('One confirmed probe uses only the saved key and target for three distinct synthetic challenges', async () => {
    const before = fs.readFileSync(path.join(store.dir, 'providers.json'));
    const first = run(p, { effort: 'high', token: 'ignored', url: 'ignored', prompt: 'never-forward-this', count: 8 });
    await assert.rejects(run(), /正在探测/);
    const result = await first;
    assert.equal(requests.length, 3);
    assert.equal(result.decision, 'scored');
    assert.equal(result.matches[0].id, 'claude-haiku-4.5');
    assert.deepEqual(result.reportedModels, ['fixture-upstream']);
    assert.equal(new Set(result.samples.map(s => s.expected)).size, 3);
    requests.forEach(({ path, headers, body }, i) => {
      assert.equal(path, '/v1/chat/completions'); assert.equal(headers.authorization, 'Bearer ' + secret);
      assert.equal(headers['x-test'], 'fixture-header-secret');
      assert.equal(body.model, 'gpt-5.4'); assert.equal(body.reasoning_effort, 'high');
      assert.equal(body.max_completion_tokens, 4096); assert.equal(body.messages.length, 1);
      assert(!JSON.stringify(body).includes('never-forward-this'));
      const sample = result.samples[i];
      assert(sample.expected >= 292 && sample.expected <= 332); assert(JSON.stringify(body).includes(String(sample.expected)));
      assert(sample.accepted); assert.equal(sample.reasoningTokens, 0);
    });
    assert(!JSON.stringify(result).includes(secret)); assert(!JSON.stringify(result).includes(vector.outputs[0].text.slice(0, 24)));
    assert.deepEqual(fs.readFileSync(path.join(store.dir, 'providers.json')), before);
    assert.deepEqual(store.recentRequests(1), []);
  });
  await check('Responses SSE terminal-only text and reasoning usage work without exposing echoed credentials', async () => {
    respond = (_, res, i) => {
      const response = { status: 'completed', model: 'echo-' + secret, output: [{ type: 'message', content: [{ type: 'output_text', text: vector.outputs[i].text }] }],
        usage: { input_tokens: 107, output_tokens: 812, output_tokens_details: { reasoning_tokens: 14 } } };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
    };
    const result = await run(provider('openai-responses'), { effort: 'xhigh' });
    assert.equal(result.decision, 'scored'); assert.deepEqual(result.reportedModels, []);
    assert(result.samples.every(row => row.inputTokens === 107 && row.outputTokens === 812 && row.reasoningTokens === 14));
    assert(requests.every(({ body }) => body.stream && !body.store && body.reasoning.effort === 'xhigh' && body.max_output_tokens === 4096));
  });
  await check('Anthropic respects smaller model output limits and Gemini sends no unsupported effort', async () => {
    respond = (_, res, i) => json(res, { type: 'message', model: 'fixture', content: [{ type: 'text', text: vector.outputs[i].text }] });
    const claude = await run(provider('anthropic', { models: [{ id: 'claude', maxOutput: 2400 }] }), { effort: 'low' });
    assert.equal(claude.decision, 'scored'); assert(claude.samples.every(s => s.outputTokens === undefined));
    assert(requests.every(({ body, headers }) => headers['x-api-key'] === secret && body.max_tokens === 2400 && body.thinking.budget_tokens === 2048));
    requests.length = 0;
    respond = (_, res, i) => json(res, { modelVersion: 'gemini', candidates: [{ content: { parts: [{ text: vector.outputs[i].text }] } }] });
    const google = await run(provider('gemini', { models: [{ id: 'gemini' }] }));
    assert.equal(google.decision, 'scored');
    assert(requests.every(({ body, headers }) => headers['x-goog-api-key'] === secret && body.generationConfig.maxOutputTokens === 4096 && !body.reasoning));
  });
  await check('HTTP failures, malformed responses and truncated data stop further spend without leaking raw details', async () => {
    for (const mode of ['rate', 'redirect', 'invalid', 'truncated', 'oversize']) {
      requests.length = 0;
      respond = (_, res) => {
        if (mode === 'rate') res.writeHead(429);
        if (mode === 'redirect') res.writeHead(302, { location: baseUrl + '/never' });
        if (mode === 'truncated') res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(mode === 'oversize' ? 'x'.repeat(520 * 1024) : 'private-error:' + secret);
      };
      const result = await run();
      assert.equal(requests.length, 1);
      assert.equal(result.decision, 'unscorable'); assert(result.samples[0].error);
      assert(!JSON.stringify(result).includes(secret)); assert(!JSON.stringify(result).includes('private-error'));
    }
  });
  await check('A failure after one reply keeps a partial comparison and no probability', async () => {
    respond = (_, res, i) => i ? res.writeHead(503).end('untrusted') : chat(res, vector.outputs[0].text, 'fixture-header-secret');
    const result = await run();
    assert.equal(requests.length, 2); assert.equal(result.decision, 'partial'); assert.equal(result.samples[1].accepted, false);
    assert.match(result.samples[1].error, /503/); assert.deepEqual(result.reportedModels, []); assert(result.matches.every(m => m.probability == null));
  });
  await check('A changed provider immediately halts a multi-sample run', async () => {
    const other = provider();
    const secondInstance = new api.AuroraStore(store.dir);
    respond = (_, res) => { secondInstance.saveProvider({ id: other.id, enabled: false }); chat(res, vector.outputs[0].text); };
    await assert.rejects(run(other), /不可用/);
    assert.equal(requests.length, 1);
  });
  await check('Packaged Electron ASAR loads the offline worker including detector and numerical reranker', async () => {
    const output = path.join(root, 'result.json'), profile = path.join(root, 'electron-user');
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'yq-fingerprint-fixture', version: '1.0.0', main: 'main.cjs' }));
    fs.writeFileSync(path.join(appDir, 'main.cjs'), `
      const { app } = require('electron'), path = require('node:path'), { Worker } = require('node:worker_threads');
      app.setPath('userData', ${JSON.stringify(profile)});
      app.whenReady().then(() => {
        const worker = new Worker(path.join(__dirname, 'model-fingerprint-worker.cjs'), {env:{}});
        worker.once('message', questions => {
          if (questions.length !== 3) app.exit(2);
          worker.once('message', result => {
            require('original-fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(result));
            app.exit(0);
          });
          worker.postMessage(${JSON.stringify(vector.outputs.map(output => output.text))});
        });
        worker.once('error', () => app.exit(3));
      });`);
    const builderRequire = createRequire(require.resolve('electron-builder'));
    const asar = createRequire(builderRequire.resolve('app-builder-lib'))('@electron/asar');
    const archive = path.join(root, 'app.asar'); await asar.createPackage(appDir, archive);
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require('electron'), [archive], { env, windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(result.decision, 'scored'); assert.equal(result.matches[0].id, vector.expected[0].model);
  });
  console.log('Model fingerprint: ' + passed + ' checks passed.');
} finally {
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir())); assert(path.basename(root).startsWith('yunqiao-fingerprint-'));
  fs.rmSync(root, { recursive: true, force: true });
}
