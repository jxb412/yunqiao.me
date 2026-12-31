import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { parse as parseJsonc } from 'jsonc-parser';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-copilot-'));
const fileText = file => fs.readFileSync(file, 'utf8');
const registryText = '\uFEFF' + JSON.stringify({
  providers: [{ name: 'yunqiao', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'other-key', headers: { 'X-Access': 'other-header' } }],
  models: [{ provider: 'yunqiao', id: 'existing-model' }], version: 1,
});
const settingsText = JSON.stringify({ model: 'yunqiao/existing-model', theme: 'dark' }, null, 4);
const token = randomUUID(), provider = { id: 'fixture', enabled: true, format: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1',
  apiKeys: [{ key: 'other-direct-key', enabled: true }], models: [{ id: 'some/model', contextWindow: 64000, maxOutput: 4000 }, { id: 'next' }] };
const context = { mode: 'gateway', provider, token, model: 'some/model', gatewayUrl: 'http://127.0.0.1:3425' };

async function verifyNative(executable, adapter) {
  const profile = path.join(scratch, 'native-profile'), workspace = path.join(scratch, 'native-workspace');
  for (const dir of [profile, workspace]) fs.mkdirSync(dir);
  process.env.AURORA_CLIENT_HOME = profile;
  const [, settings] = adapter.configPaths();
  const original = '\uFEFF{\r\n  // preferred model\r\n  "model": "old/selection",\r\n}\r\n';
  fs.mkdirSync(path.dirname(settings), { recursive: true }); fs.writeFileSync(settings, original);
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture/some/model', object: 'model', owned_by: 'fixture' }] }));
      return;
    }
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') { response.writeHead(404).end(); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ bearer: request.headers.authorization === 'Bearer ' + token, model: body.model, stream: body.stream, tools: !!body.tools?.length });
    const base = { id: 'chatcmpl-fixture', created: 1, model: body.model };
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const choice of [{ index: 0, delta: { role: 'assistant', content: 'YQ_LOCAL_OK' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' }]) {
        response.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [choice] }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'YQ_LOCAL_OK' }, finish_reason: 'stop' }] }));
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const ctx = { ...context, gatewayUrl: 'http://127.0.0.1:' + server.address().port };
    const connection = adapter.connect(ctx); assert(connection.ok, connection.message);
    const env = { HOME: profile, USERPROFILE: profile, COPILOT_HOME: path.join(profile, '.copilot'), APPDATA: profile, LOCALAPPDATA: profile,
      XDG_CONFIG_HOME: profile, XDG_DATA_HOME: profile, XDG_CACHE_HOME: profile, TEMP: profile, TMP: profile, TMPDIR: profile,
      HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost', GIT_CONFIG_NOSYSTEM: '1', COPILOT_OFFLINE: 'true',
      PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin',
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}) };
    const child = spawn(executable, ['--no-auto-update', '--disable-client-telemetry', '--no-color', '--no-custom-instructions', '-p', 'Reply with YQ_LOCAL_OK.'], {
      env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-5000); });
    const [exitCode] = await once(child, 'close');
    assert.equal(exitCode, 0, output.replaceAll(token, '[redacted]'));
    assert.match(output, /YQ_LOCAL_OK/);
    assert(calls.some(call => call.bearer && call.model === 'fixture/some/model' && call.stream && call.tools), JSON.stringify(calls));
    assert(adapter.matchesConfiguration({ ...ctx, previousBackup: connection.backup }));
    assert(adapter.disconnect(connection.backup).ok); assert.equal(fileText(settings), original);
    console.log('PASS real Copilot CLI selected the saved default and sent the gateway model, Bearer token, tools and stream request to localhost.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

try {
  const bundle = path.join(scratch, 'adapter.cjs');
  await build({ entryPoints: ['src/core/agents/adapters.ts'], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  const adapter = createRequire(import.meta.url)(bundle).getAdapter('copilot-cli');
  // Verify both official override variables without inspecting the actual home directory.
  delete process.env.AURORA_CLIENT_HOME;
  process.env.COPILOT_HOME = path.join(scratch, 'custom-home');
  process.env.COPILOT_PROVIDERS_CONFIG = path.join(scratch, 'custom-catalog.json');
  assert.deepEqual(adapter.configPaths(), [process.env.COPILOT_PROVIDERS_CONFIG, path.join(process.env.COPILOT_HOME, 'settings.json')]);
  process.env.AURORA_CLIENT_HOME = path.join(scratch, 'adapter-profile');
  const [registry, settings] = adapter.configPaths();
  assert.equal(registry, path.join(process.env.AURORA_CLIENT_HOME, '.copilot', 'providers.json'));
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, registryText); fs.writeFileSync(settings, settingsText);
  const preview = adapter.preview(context); assert(preview.ok, preview.message);
  for (const secret of [token, 'other-key', 'other-header']) assert(!JSON.stringify(preview).includes(secret));
  fs.appendFileSync(registry, '\n');
  assert(!adapter.connect({ ...context, expectedRevision: preview.revision }).ok); assert.equal(fileText(settings), settingsText);
  fs.writeFileSync(registry, registryText);
  const first = adapter.connect({ ...context, expectedRevision: preview.revision }); assert(first.ok, first.message);
  const installed = JSON.parse(fileText(registry)), original = JSON.parse(registryText.slice(1));
  assert.deepEqual(installed.providers[0], original.providers[0]); assert.deepEqual(installed.models[0], original.models[0]);
  assert.equal(installed.models[1].maxPromptTokens, 60000);
  assert.equal(installed.providers[1].name, 'yunqiao-2'); assert.equal(installed.models[1].wireModel, 'fixture/some/model');
  assert.deepEqual(JSON.parse(fileText(settings)), { model: 'yunqiao-2/selected', theme: 'dark' });
  const next = { ...context, mode: 'direct', model: 'next', previousBackup: first.backup };
  const second = adapter.connect(next); assert(second.ok, second.message);
  assert.equal(JSON.parse(fileText(registry)).models.length, 2); assert.equal(JSON.parse(fileText(registry)).models[1].wireModel, 'next');
  assert.equal(JSON.parse(fileText(registry)).providers[1].apiKey, 'other-direct-key');
  assert(adapter.matchesConfiguration({ ...next, previousBackup: second.backup }));
  const installedSettings = fileText(settings); fs.appendFileSync(settings, ' ');
  assert(!adapter.disconnect(second.backup).ok); assert(!adapter.connect({ ...context, previousBackup: second.backup }).ok);
  fs.writeFileSync(settings, installedSettings);
  assert(adapter.disconnect(second.backup).ok); assert.equal(fileText(registry), registryText); assert.equal(fileText(settings), settingsText);
  const commented = '\uFEFF/* private-comment */\r\n{\r\n  // default for new sessions\r\n  "model": "user/default",\r\n  "theme": "dark",\r\n  "hooks": { "apiKey": "private-hook-key" },\r\n}\r\n';
  fs.writeFileSync(settings, commented);
  const reviewed = adapter.preview(context); assert(reviewed.ok, reviewed.message);
  for (const secret of ['private-comment', 'private-hook-key', token]) assert(!JSON.stringify(reviewed).includes(secret));
  const connected = adapter.connect({ ...context, expectedRevision: reviewed.revision }); assert(connected.ok, connected.message);
  assert.equal(fileText(settings), commented.replace('user/default', 'yunqiao-2/selected'));
  assert(adapter.matchesConfiguration({ ...context, previousBackup: connected.backup }));
  fs.appendFileSync(settings, '// user edit\r\n');
  assert(!adapter.disconnect(connected.backup).ok);
  assert(!adapter.connect({ ...next, previousBackup: connected.backup }).ok);
  assert(fileText(settings).endsWith('// user edit\r\n'));
  fs.writeFileSync(settings, commented.replace('user/default', 'yunqiao-2/selected'));
  assert(adapter.disconnect(connected.backup).ok);
  assert.equal(fileText(settings), commented); assert.equal(fileText(registry), registryText);

  for (const baseline of ['{}', registryText]) {
    fs.writeFileSync(registry, baseline); fs.writeFileSync(settings, settingsText);
    const initial = adapter.connect(context); assert(initial.ok, initial.message);
    const installedText = fileText(registry), managed = JSON.parse(installedText);
    const expectedName = baseline === '{}' ? 'yunqiao' : 'yunqiao-2';
    let previousBackup = initial.backup;
    for (const edit of ['{"theme":"light"}', '{', '{"model":"user/default","theme":"blue"}']) {
      fs.writeFileSync(settings, edit);
      assert(!adapter.preview({ ...context, previousBackup }).ok);
      const recover = { ...next, previousBackup: undefined, previousRegistryBackup: previousBackup, rebuildConfig: edit === '{' };
      const review = adapter.preview(recover); assert(review.ok, review.message);
      for (const secret of [token, 'other-direct-key', 'other-key']) assert(!JSON.stringify(review).includes(secret));
      const result = adapter.connect({ ...recover, expectedRevision: review.revision }); assert(result.ok, result.message);
      const saved = JSON.parse(fileText(registry));
      assert.deepEqual(saved.providers.slice(0, -1), managed.providers.slice(0, -1));
      assert.deepEqual(saved.models.slice(0, -1), managed.models.slice(0, -1));
      assert.equal(saved.providers.at(-1).name, expectedName); assert.equal(saved.providers.at(-1).apiKey, 'other-direct-key');
      assert.equal(saved.models.at(-1).provider, expectedName); assert.equal(saved.models.at(-1).wireModel, 'next');
      assert(!fileText(registry).includes(token)); assert.equal(JSON.parse(fileText(settings)).model, expectedName + '/selected');
      assert(adapter.matchesConfiguration({ ...next, previousBackup: result.backup }));
      const switched = adapter.connect({ ...context, previousBackup: result.backup }); assert(switched.ok, switched.message);
      assert.equal(fileText(registry), installedText); assert(adapter.matchesConfiguration({ ...context, previousBackup: switched.backup }));
      previousBackup = switched.backup;
    }
    assert(adapter.disconnect(previousBackup).ok);
    assert.equal(fileText(registry), installedText); assert.equal(fileText(settings), '{"model":"user/default","theme":"blue"}');
  }
  console.log('PASS Copilot reuses the verified provider across repeated settings edits, confirmed rebuilds, fresh backups and model switches.');

  fs.writeFileSync(registry, registryText); fs.writeFileSync(settings, settingsText);
  const prior = adapter.connect(context); assert(prior.ok, prior.message);
  const customized = JSON.parse(fileText(registry));
  const unverified = adapter.preview({ ...context, previousRegistryBackup: path.join(path.dirname(prior.backup), 'missing.json') });
  assert(unverified.ok, unverified.message);
  assert.equal(JSON.parse(unverified.files[0].after).providers.at(-1).name, 'yunqiao-3');
  assert.deepEqual(JSON.parse(fileText(registry)), customized);
  // Keep the same name and shape as the installed pair. The external edit alone
  // invalidates proof of ownership, even when settings still selects this model.
  customized.providers.at(-1).apiKey = 'customized-user-key';
  const customizedText = JSON.stringify(customized);
  fs.writeFileSync(registry, customizedText);
  const rebase = { ...context, previousRegistryBackup: prior.backup };
  const check = adapter.preview(rebase); assert(check.ok, check.message);
  assert(!JSON.stringify(check).includes('customized-user-key'));
  const fresh = adapter.connect({ ...rebase, expectedRevision: check.revision }); assert(fresh.ok, fresh.message);
  const reswitched = adapter.connect({ ...next, previousBackup: fresh.backup }); assert(reswitched.ok, reswitched.message);
  const kept = JSON.parse(fileText(registry));
  assert.deepEqual(kept.providers.slice(0, -1), customized.providers); assert.deepEqual(kept.models.slice(0, -1), customized.models);
  assert.equal(kept.providers.at(-1).name, 'yunqiao-3'); assert.equal(kept.models.at(-1).provider, 'yunqiao-3');
  assert(adapter.disconnect(reswitched.backup).ok); assert.equal(fileText(registry), customizedText);
  fs.writeFileSync(registry, registryText);
  console.log('PASS Copilot leaves externally customized same-name entries untouched and restores the reviewed registry exactly.');

  for (const existing of ['{\r\n  /* keep */\r\n  "theme": "dark",\r\n}', '{"model":"earlier","model":"effective" /* keep */}']) {
    fs.writeFileSync(settings, existing);
    const result = adapter.connect(context); assert(result.ok, result.message);
    const saved = fileText(settings), errors = [];
    const parsed = parseJsonc(saved, errors, { allowTrailingComma: true });
    assert.deepEqual(errors, []); assert.equal(parsed.model, 'yunqiao-2/selected'); assert(saved.includes('/* keep */'));
    assert(adapter.matchesConfiguration({ ...context, previousBackup: result.backup }));
    assert(adapter.disconnect(result.backup).ok); assert.equal(fileText(settings), existing); assert.equal(fileText(registry), registryText);
  }
  for (const invalid of ['', '/* comment, no object */', '[]', '{"model":}', '{ /* unclosed']) {
    fs.writeFileSync(settings, invalid);
    assert(!adapter.preview(context).ok); assert(!adapter.connect(context).ok);
    assert.equal(fileText(settings), invalid); assert.equal(fileText(registry), registryText);
  }
  fs.writeFileSync(settings, settingsText);
  for (const invalid of ['{"providers":null}', '{', '{ /* comment */ "models":[] }', '{"models":[],}']) {
    fs.writeFileSync(registry, invalid);
    assert(!adapter.preview(context).ok); assert(!adapter.connect(context).ok);
    assert.equal(fileText(registry), invalid); assert.equal(fileText(settings), settingsText);
  }
  const limit = 4 * 1024 * 1024;
  const data = { records: Array(200).fill('keep'), note: '' };
  data.note = 'a'.repeat(limit - 1024 - Buffer.byteLength(JSON.stringify(data)));
  const nearLimit = JSON.stringify(data);
  fs.writeFileSync(registry, nearLimit);
  const nearPreview = adapter.preview(context); assert(nearPreview.ok, nearPreview.message);
  const large = adapter.connect({ ...context, expectedRevision: nearPreview.revision }); assert(large.ok, large.message);
  assert.equal(JSON.parse(fileText(registry)).records.length, 200);
  assert(fs.statSync(registry).size <= limit);
  assert(adapter.disconnect(large.backup).ok); assert.equal(fileText(registry), nearLimit);
  const atLimit = nearLimit.replace('"note":"', '"note":"' + 'a'.repeat(1024));
  fs.writeFileSync(registry, atLimit);
  for (const result of [adapter.preview(context), adapter.connect(context)]) {
    assert(!result.ok); assert.match(result.message, /4 MiB/);
  }
  assert.equal(fileText(registry), atLimit); assert.equal(fileText(settings), settingsText);
  console.log('PASS Copilot previews and restores a near-limit compact registry; oversized output preserves both original files.');
  console.log('PASS JSONC settings preserve comments, BOM and other preferences through preview, switching and rollback; registry JSON stays strict.');
  console.log('PASS Copilot path overrides, merge and redaction, stale previews, provider-name collisions, switching, external-edit protection, exact rollback and malformed input.');
  if (process.env.AURORA_COPILOT_TEST_BINARY) await verifyNative(path.resolve(process.env.AURORA_COPILOT_TEST_BINARY), adapter);
} finally {
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
