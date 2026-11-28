import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import http from 'node:http';

const workspace = path.resolve(import.meta.dirname, '..');
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'aurora-client-test-'));
const originalProfile = process.env.AURORA_CLIENT_HOME;
process.env.AURORA_CLIENT_HOME = isolated;
let passed = 0;
function check(label, fn) { fn(); passed++; console.log(`PASS ${label}`); }
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
try {
  const bundle = path.join(isolated, 'test-api.cjs');
  await build({ stdin: { contents: `export * from './src/core/agents/adapters.ts'; export * from './src/core/codex.ts'; export * from './src/core/sessions.ts'; export * from './src/core/store/index.ts'; export * from './src/core/actions.ts'; export * from './src/core/protocol/index.ts';`, resolveDir: workspace, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  for (const [input, output] of [['src/core/readOnlyWorker.ts', 'read-only-worker.cjs'], ['src/core/agents/detectionWorker.ts', 'detection-worker.cjs']]) {
    await build({ entryPoints: [path.join(workspace, input)], outfile: path.join(isolated, output), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  }
  const api = createRequire(import.meta.url)(bundle);
  const provider = { id: 'prov_test', name: '测试供应商', format: 'openai-chat', baseUrl: 'https://example.com/v1', enabled: true, priority: 1, apiKeys: [{ id: 'key_test', label: '测试', key: 'sk-original-secret', enabled: true, weight: 1 }], models: [{ id: 'model-one' }, { id: 'model-two' }], createdAt: '', updatedAt: '' };
  const context = { provider, model: 'model-one', mode: 'gateway', gatewayUrl: 'http://127.0.0.1:3425', token: 'gateway-secret-0123456789' };
  const codex = api.getAdapter('codex-cli'), claude = api.getAdapter('claude-code'), desktop = api.getAdapter('claude-desktop'), gemini = api.getAdapter('gemini-cli');
  const codexFile = codex.configPaths()[0];
  check('Relative profile settings pin the absolute preview and backup, restore in the original profile and never cross into another working directory', () => {
    const cwd = process.cwd(), first = path.join(isolated, 'parent A'), second = path.join(isolated, 'parent B');
    fs.mkdirSync(first); fs.mkdirSync(second);
    const original = { ...process.env }, relative = path.join('~', '用户 profiles');
    try {
      delete process.env.AURORA_CLIENT_HOME;
      process.env.HOME = process.env.USERPROFILE = isolated;
      for (const [key, adapter] of [['CODEX_HOME', codex], ['CLAUDE_CONFIG_DIR', claude], ['GEMINI_CLI_HOME', gemini]]) {
        process.chdir(first); process.env[key] = relative;
        // macOS exposes /var temp paths but reports /private/var after chdir.
        const files = adapter.configPaths(), primary = files[0], root = path.join(fs.realpathSync(first), relative);
        assert(primary.startsWith(root + path.sep)); assert(files.every(file => path.isAbsolute(file)));
        const initial = key === 'CODEX_HOME' ? '# customer defaults\n' : '{}\n'; write(primary, initial);
        const preview = adapter.preview(context); assert(preview.ok, preview.message);
        assert(preview.warnings.some(warning => warning.includes(key) && warning.includes(root)));
        const saved = adapter.connect({ ...context, expectedRevision: preview.revision }); assert(saved.ok, saved.message);
        assert(path.isAbsolute(saved.backup));
        assert(JSON.parse(read(saved.backup)).files.every(file => path.isAbsolute(file.path) && (!file.backup || path.isAbsolute(file.backup))));
        process.chdir(second);
        const alternate = adapter.configPaths()[0]; write(alternate, initial);
        assert(!adapter.disconnect(saved.backup).ok); assert.equal(read(alternate), initial);
        process.env[key] = root;
        const result = adapter.disconnect(saved.backup); assert(result.ok, result.message); assert.equal(read(primary), initial);
      }
    } finally {
      process.chdir(cwd);
      for (const key of ['AURORA_CLIENT_HOME', 'HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME']) {
        if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
      }
    }
  });
  check('Copied environment snippets preserve typographic quotes and spaces in the model ID', () => {
    const model = "x‘quoted’ '中文' model";
    const windows = process.platform === 'win32', script = api.exportEnvScript({ ...context, model }, 'anthropic', process.platform);
    const shell = windows ? path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '/bin/sh';
    const report = windows ? script + '\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($env:ANTHROPIC_MODEL)'
      : script + '\nprintf %s "$ANTHROPIC_MODEL"';
    const args = windows ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(report, 'utf16le').toString('base64')] : ['-c', report];
    const run = spawnSync(shell, args, {windowsHide:true, timeout:15000, encoding:'utf8'});
    assert.equal(run.status, 0, run.stderr); assert.equal(run.stdout, provider.id + '/' + model);
  });
  const original = '# keep this comment\nmodel = "old"\nmodel_reasoning_effort = "high"\n\n[projects."D:/important"]\ntrust_level = "trusted"\nmodel = "project-model"\n\n[mcp_servers.example]\ncommand = "npx"\nargs = ["example"]\n';
  write(codexFile, original);
  const pre = codex.preview(context);
  check('Codex preview has no write and hides credentials', () => { assert(pre.ok, pre.message); assert.equal(read(codexFile), original); assert(pre.revision); assert(!pre.files[0].after.includes(context.token)); assert(!pre.warnings.some(message => message.includes('旧版供应商配置表与历史会话保留'))); });
  const connected = codex.connect({ ...context, expectedRevision: pre.revision });
  check('Codex keeps top-level values, comments and unrelated tables', () => { assert(connected.ok, connected.message); const text = read(codexFile); assert(text.includes('# keep this comment')); assert(text.includes('model_provider = "yunqiao"')); assert(text.indexOf('model_provider = "yunqiao"') < text.indexOf('[projects.')); assert(text.includes('model = "project-model"')); assert(text.includes('requires_openai_auth = false')); assert(text.includes('stream_idle_timeout_ms = 300000')); assert(!text.includes('/v1/v1')); });
  const toml = spawnSync('python', ['-c', 'import sys,tomllib,json; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: read(codexFile), encoding: 'utf8' });
  check('Generated Codex config parses independently as valid TOML', () => { assert.equal(toml.status, 0, toml.stderr); const value = JSON.parse(toml.stdout); assert.equal(value.model, 'prov_test/model-one'); assert.equal(value.model_provider, 'yunqiao'); assert.equal(value.model_providers.yunqiao.requires_openai_auth, false); assert.equal(typeof value.model_providers.yunqiao.stream_idle_timeout_ms, 'number'); assert.equal(value.projects['D:/important'].model, 'project-model'); });
  const second = codex.connect({ ...context, model: 'model-two', previousBackup: connected.backup });
  check('Repeated switches restore the first original configuration', () => { assert(second.ok, second.message); assert(api.getAdapter('codex-desktop').disconnect(second.backup).ok); assert.equal(read(codexFile), original); });
  const stale = codex.preview(context);
  write(codexFile, original + '\n# edited after preview\n');
  check('A stale preview is rejected without overwriting external changes', () => { const r = codex.connect({ ...context, expectedRevision: stale.revision }); assert(!r.ok); assert(read(codexFile).includes('edited after preview')); });
  write(codexFile, original);
  const beforeExternal = codex.connect(context);
  write(codexFile, read(codexFile) + '\n# another app edited\n');
  check('Restore does not erase later edits', () => { assert(!codex.disconnect(beforeExternal.backup).ok); assert(read(codexFile).includes('another app edited')); });
  write(codexFile, original);
  const claudeFile = claude.configPaths()[0];
  const claudeOriginal = JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] }, env: { OTHER: 'keep', ANTHROPIC_API_KEY: 'old-private-key' }, mcpServers: { keep: { env: { PASSWORD: 'another-secret' } } } });
  write(claudeFile, claudeOriginal);
  check('Preview hides old credentials and MCP secrets', () => { const p = claude.preview(context); assert(p.ok); assert(!JSON.stringify(p).includes('old-private-key')); assert(!JSON.stringify(p).includes('another-secret')); });
  const cc = claude.connect(context);
  check('Claude Code preserves permissions and writes all role mappings', () => { assert(cc.ok, cc.message); const settings = JSON.parse(read(claudeFile)); assert.equal(settings.env.OTHER, 'keep'); assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'prov_test/model-one'); assert(!('ANTHROPIC_API_KEY' in settings.env)); assert.deepEqual(settings.permissions.deny, ['Bash(rm:*)']); });
  check('Claude restores original key and file exactly', () => { assert(claude.disconnect(cc.backup).ok); assert.equal(read(claudeFile), claudeOriginal); });
  write(claudeFile, '{ broken json');
  check('Malformed existing JSON is not silently replaced', () => { const r = claude.connect(context); assert(!r.ok); assert.equal(read(claudeFile), '{ broken json'); });
  write(claudeFile, claudeOriginal);
  check('Direct protocol mismatch is rejected', () => assert(!claude.preview({ ...context, mode: 'direct' }).ok));
  check('Compatible base URL does not double append version', () => { const params = api.connectionParameters({ ...context, mode: 'direct' }, 'openai-chat'); assert.equal(params.baseUrl, 'https://example.com/v1'); });
  check('Native SDK operation paths match upstream tests for roots, prefixes and explicit versions', () => {
    const ir = api.parseClientRequest('openai-chat', { model: 'model-one', messages: [{ role: 'user', content: 'fixture' }], stream: false });
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic', 'gemini']) {
      const paths = protocol === 'gemini' ? ['', '/proxy', '/v1beta', '/proxy/v1beta/', '/proxy/v1', '/proxy/v1alpha'] : ['', '/proxy', '/v1', '/proxy/v1/'];
      for (const pathname of paths) {
        const baseUrl = 'https://fixture.invalid' + pathname;
        const ep = api.connectionParameters({ ...context, mode: 'direct', provider: { ...provider, format: protocol, baseUrl } }, protocol);
        // Actual SDK resource paths: Anthropic /v1/messages; Google SDK
        // baseUrl + apiVersion + models/...; OpenAI appends only the operation.
        const operation = protocol === 'anthropic' ? '/v1/messages' : protocol === 'gemini' ? `/${ep.apiVersion}/models/model-one:generateContent` : protocol === 'openai-responses' ? '/responses' : '/chat/completions';
        assert.equal(ep.baseUrl + operation, api.buildUpstreamHttp(ir, { baseUrl, apiKey: 'fixture', format: protocol, model: 'model-one' }, protocol).url, `${protocol}: ${pathname}`);
      }
    }
  });
  check('Unsupported Claude native versions and URL query or fragment are rejected before writing', () => {
    for (const pathname of ['/proxy/v2', '/proxy/v1beta', '/proxy/V1', '/proxy?key=fixture', '/proxy#fragment']) {
      const bad = { ...context, mode: 'direct', provider: { ...provider, format: 'anthropic', baseUrl: 'https://fixture.invalid' + pathname } };
      assert.equal(claude.preview(bad).ok, false); assert.equal(claude.connect(bad).ok, false);
    }
    assert.equal(read(claudeFile), claudeOriginal);
  });
  check('Adapter and exported parameters reject direct custom headers and proxy settings', () => {
    for (const patch of [{ provider: { ...provider, headers: { 'X-Required': 'fixture' } } }, { provider: { ...provider, proxy: 'http://127.0.0.1:1234' } }, { globalProxy: 'http://127.0.0.1:1234' }]) {
      const direct = { ...context, ...patch, mode: 'direct' };
      assert.throws(() => api.connectionParameters(direct, 'openai-chat'), /本地网关/);
      assert.equal(api.getAdapter('workbuddy').preview(direct).ok, false);
      const native = { ...direct, provider: { ...direct.provider, format: 'openai-responses' } };
      assert.equal(codex.preview(native).ok, false); assert.equal(codex.connect(native).ok, false);
    }
    assert.equal(read(codexFile), original);
  });
  check('Shared programming configuration is independent of desktop discovery; WorkBuddy stays manual', () => { const shared = api.getAdapter('chatgpt-desktop'); assert.equal(shared.support, 'automatic'); const planned = shared.preview(context); assert(planned.ok, planned.message); assert.equal(planned.files[0].path, codexFile); assert(planned.warnings.some(w => w.includes('共享编程配置'))); assert.equal(api.getAdapter('codex-desktop').id, 'chatgpt-desktop'); assert.equal(api.AGENT_ADAPTERS.filter(a => ['codex-desktop', 'chatgpt-desktop'].includes(a.id)).length, 1); const manual = api.getAdapter('workbuddy').preview(context); assert(manual.ok); assert.equal(manual.files.length, 0); assert(manual.manual); assert(!api.getAdapter('workbuddy').connect(context).ok); });
  const desktopPaths = desktop.configPaths();
  write(desktopPaths[0], JSON.stringify({ deploymentMode: '1p', userPreference: true }));
  write(desktopPaths[2], JSON.stringify({ appliedId: 'existing', entries: [{ id: 'existing', name: 'Existing profile' }] }));
  const desktopCatalog = ['claude-sonnet-4-6', 'claude-opus-4-5', 'anthropic/claude-haiku-4-5', 'claude-fable-5'];
  const desktopProvider = { ...provider, models: [...provider.models, ...desktopCatalog.map(id => ({ id })), { id: desktopCatalog[2], displayName: 'Haiku' }] };
  const d = desktop.connect({ ...context, provider: desktopProvider, model: 'claude-opus-4-5' });
  check('Claude Desktop writes all distinct models, default first, and preserves other profiles', () => {
    assert(d.ok, d.message);
    const profile = JSON.parse(read(desktopPaths[3]));
    assert.equal(profile.inferenceProvider, 'gateway');
    assert.equal(profile.inferenceGatewayBaseUrl, 'http://127.0.0.1:3425/claude-desktop');
    assert.deepEqual(profile.inferenceModels.map(m => m.name), [desktopCatalog[1], desktopCatalog[0], desktopCatalog[2], desktopCatalog[3]]);
    assert.equal(profile.inferenceModels[2].labelOverride, 'Haiku (anthropic/claude-haiku-4-5)');
    assert.equal(profile.coworkEgressAllowedHosts, undefined);
    assert(JSON.parse(read(desktopPaths[2])).entries.some(x => x.id === 'existing'));
    assert(JSON.parse(read(desktopPaths[0])).userPreference);
  });
  check('Multi-file restore removes only newly created profiles and restores previous selection', () => { assert(desktop.disconnect(d.backup).ok); assert(!fs.existsSync(desktopPaths[1])); assert(!fs.existsSync(desktopPaths[3])); assert.equal(JSON.parse(read(desktopPaths[2])).appliedId, 'existing'); assert.equal(JSON.parse(read(desktopPaths[0])).deploymentMode, '1p'); });
  check('Claude Desktop direct mode filters unrecognized IDs before writing and refuses an unrecognized default', () => {
    const supported = ['claude-sonnet-4-6', 'claude-fable-5', 'claude-mythos-5', 'anthropic/claude-sonnet-4-6',
      'claude-3-5-haiku-20241022', 'claude-3-7-sonnet-20250219', 'claude-opus-4-1-20250805', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'];
    const mixed = { ...provider, format: 'anthropic', models: ['vendor/model-3', ...supported].map(id => ({ id })) };
    const invalid = desktop.connect({ ...context, mode: 'direct', model: 'vendor/model-3', provider: mixed });
    assert(!invalid.ok);
    assert(!desktop.preview({ ...context, model: 'vendor/model-3', provider: mixed }).ok);
    assert(!fs.existsSync(desktopPaths[3]));
    const direct = desktop.connect({ ...context, mode: 'direct', model: 'claude-sonnet-4-6', provider: mixed });
    assert(direct.ok, direct.message);
    const profile = JSON.parse(read(desktopPaths[3]));
    assert.deepEqual(profile.inferenceModels, supported.map(id => ({ name: id, labelOverride: id })));
    assert.equal(profile.inferenceGatewayBaseUrl, 'https://example.com');
    assert(desktop.disconnect(direct.backup).ok);
  });
  const [geminiFile, envFile] = gemini.configPaths();
  check('Gemini preserves JSON comments and unrelated bytes, redacts private settings, and restores both files', () => {
    const original = '\uFEFF{\r\n  // private-comment\r\n  "model": { "name": "old", "other": "http://keep.example" },\r\n  "security": { "auth": { /* keep-auth */ "selectedType": "oauth-personal" } },\r\n  "mcpServers": { "fixture": { "args": ["private-argument"], "env": { "ARBITRARY": "private-value" } } }\r\n}\r\n';
    const originalEnv = 'CUSTOM=preserve\r\n';
    write(geminiFile, original); write(envFile, originalEnv);
    const preview = gemini.preview(context);
    assert(preview.ok, preview.message);
    for (const secret of ['private-comment', 'private-argument', 'private-value']) assert(!JSON.stringify(preview).includes(secret));
    assert.equal(JSON.parse(preview.files[0].before).model.name, 'old');
    const applied = gemini.connect({ ...context, expectedRevision: preview.revision });
    assert(applied.ok, applied.message);
    assert.equal(read(geminiFile), original.replace('"old"', '"prov_test/model-one"').replace('"oauth-personal"', '"gemini-api-key"'));
    assert(gemini.matchesConfiguration(context));
    assert(gemini.disconnect(applied.backup).ok);
    assert.equal(read(geminiFile), original); assert.equal(read(envFile), originalEnv);
  });
  check('Malformed Gemini JSONC and invalid managed sections leave settings and credentials untouched', () => {
    const originalEnv = read(envFile);
    for (const invalid of ['', '{"bad": true,}', '{"bad":true} /* unfinished', '[]', '{"model":3}', '{"model":{"name":"a","name":"b"}}']) {
      write(geminiFile, invalid);
      assert.equal(gemini.preview(context).ok, false);
      assert.equal(gemini.connect(context).ok, false);
      assert.equal(read(geminiFile), invalid); assert.equal(read(envFile), originalEnv);
    }
  });
  check('Gemini uses the native .gemini folder beneath GEMINI_CLI_HOME for preview, apply and restore', () => {
    const previousRoot = process.env.GEMINI_CLI_HOME;
    const custom = path.join(isolated, 'custom-gemini-home');
    try {
      process.env.GEMINI_CLI_HOME = custom;
      assert.deepEqual(gemini.configPaths(), [geminiFile, envFile]);
      delete process.env.AURORA_CLIENT_HOME;
      const expected = ['settings.json', '.env'].map(name => path.join(custom, '.gemini', name));
      assert.deepEqual(gemini.configPaths(), expected);
      const preview = gemini.preview(context);
      assert.deepEqual(preview.files.map(file => file.path), expected);
      assert(preview.warnings.some(line => line.includes('工作区信任')));
      const result = gemini.connect({ ...context, expectedRevision: preview.revision });
      assert(result.ok, result.message);
      assert.match(read(expected[1]), /GEMINI_API_KEY=/);
      assert(gemini.disconnect(result.backup).ok);
      assert(expected.every(file => !fs.existsSync(file)));
    } finally {
      process.env.AURORA_CLIENT_HOME = isolated;
      if (previousRoot === undefined) delete process.env.GEMINI_CLI_HOME; else process.env.GEMINI_CLI_HOME = previousRoot;
    }
  });
  write(geminiFile, JSON.stringify({ security: { other: true }, model: { maxSessionTurns: 20 } })); write(envFile, 'CUSTOM=preserve\nGEMINI_API_KEY=old-secret\n');
  const g = gemini.connect(context);
  check('Gemini uses supported .env and auth settings while preserving others', () => { assert(g.ok, g.message); assert(read(envFile).includes('CUSTOM=preserve')); assert.match(read(envFile), /GOOGLE_GENAI_API_VERSION="v1beta"/); assert.equal(JSON.parse(read(geminiFile)).security.auth.selectedType, 'gemini-api-key'); assert.equal(JSON.parse(read(geminiFile)).model.maxSessionTurns, 20); assert(gemini.disconnect(g.backup).ok); });
  check('Gemini direct config and exported script pin the requested API version and restore it', () => {
    const before = read(envFile), direct = { ...context, mode: 'direct', provider: { ...provider, format: 'gemini', baseUrl: 'https://fixture.invalid/proxy/v1' } };
    const result = gemini.connect(direct); assert.equal(result.ok, true, result.message);
    assert.match(read(envFile), /GOOGLE_GEMINI_BASE_URL="https:\/\/fixture.invalid\/proxy"/);
    assert.match(read(envFile), /GOOGLE_GENAI_API_VERSION="v1"/);
    assert.match(api.exportEnvScript(direct, 'gemini', 'darwin'), /export GOOGLE_GENAI_API_VERSION='v1'/);
    assert.equal(gemini.disconnect(result.backup).ok, true); assert.equal(read(envFile), before);
  });
  write(codexFile, original);
  const store = new api.AuroraStore(path.join(isolated, 'store'));
  check('New profiles start empty and keep the same token across restarts', () => { assert.equal(store.listProviders().length, 0); assert.equal(new api.AuroraStore(store.dir).getSettings().gatewayToken, store.getSettings().gatewayToken); });
  const legacyDir = path.join(isolated, 'legacy-store');
  write(path.join(legacyDir, 'settings.json'), JSON.stringify({ theme: 'light', gatewayPort: 3499, autoCheckUpdate: false, closeToTray: false }));
  check('Partial legacy settings persist a missing token before returning it', () => { const legacy = new api.AuroraStore(legacyDir); const first = legacy.getSettings().gatewayToken; assert(first); assert.equal(legacy.getSettings().gatewayToken, first); assert.equal(new api.AuroraStore(legacyDir).getSettings().gatewayToken, first); assert.equal(JSON.parse(read(path.join(legacyDir, 'settings.json'))).gatewayToken, first); });
  const savedProvider = store.saveProvider({...provider,id:undefined});
  const historyHome = path.join(isolated, '.codex');
  const deps = { store, dataDir: store.dir, gatewayStatus: () => ({ running: true }), gatewayUrl: () => context.gatewayUrl,
    historyContext: { home: historyHome, sqliteHome: historyHome, blockingProcesses: async () => [] } };
  for (const [client, host, keys] of [[gemini, '127.0.0.1', []], [claude, '192.168.1.25', [{ id: 'anonymous', enabled: true, key: ' ', label: '', weight: 1 }]]]) {
    const anonymous = store.saveProvider({ ...provider, id: undefined, format: client.protocol, baseUrl: `http://${host}:8080`, apiKeys: keys });
    const selection = { agentId: client.id, providerId: anonymous.id, model: 'model-one' };
    const snapshots = () => client.configPaths().map(file => fs.existsSync(file) ? read(file) : null);
    const before = snapshots();
    for (const action of ['agent.preview', 'agent.parameters', 'agent.connect']) {
      const result = await api.runAction(deps, action, { ...selection, mode: 'direct' });
      assert.equal(result.ok, false, action); assert.match(result.message, /API Key.*本地网关/);
      assert.equal(result.script, undefined); assert.equal(result.backup, undefined);
    }
    const viaGateway = await api.runAction(deps, 'agent.parameters', { ...selection, mode: 'gateway' });
    check(`${client.name} directs anonymous local services through the gateway and preserves existing files`, () => {
      assert(viaGateway.ok, viaGateway.message); assert.equal(viaGateway.apiKey, store.getSettings().gatewayToken);
      assert.deepEqual(snapshots(), before);
    });
  }
  const savedDesktopProvider = store.saveProvider({ ...provider, id: undefined, name: 'Desktop fixture', models: [...provider.models, ...desktopCatalog.map(id => ({ id }))] });
  store.saveAgent({ id: 'claude-desktop', connected: true, providerId: savedDesktopProvider.id, model: 'model-one', modelMap: { haiku: 'model-two' } });
  const nextDesktop = { agentId: 'claude-desktop', providerId: savedDesktopProvider.id, model: 'claude-fable-5' };
  const desktopPreview = await api.runAction(deps, 'agent.preview', nextDesktop);
  const updatedDesktop = await api.runAction(deps, 'agent.connect', { ...nextDesktop, revision: desktopPreview.revision });
  check('Updating the native default through the wizard keeps every old conversation role on its former upstream', () => {
    assert(updatedDesktop.ok, updatedDesktop.message);
    const { model, modelMap } = store.listAgents()['claude-desktop'];
    assert.equal(model, 'claude-fable-5');
    assert.deepEqual(modelMap, { sonnet: 'model-one', opus: 'model-one', haiku: 'model-two' });
    assert.equal(JSON.parse(read(desktopPaths[3])).inferenceModels[0].name, 'claude-fable-5');
  });
  assert((await api.runAction(deps, 'agent.disconnect', { agentId: 'claude-desktop' })).ok);
  for (const setting of ['headers', 'providerProxy', 'globalProxy']) {
    const blockedProvider = store.saveProvider({ ...provider, id: undefined, format: 'openai-responses', ...(setting === 'headers' ? { headers: { 'X-Required': 'fixture' } } : setting === 'providerProxy' ? { proxy: 'http://127.0.0.1:1234' } : {}) });
    if (setting === 'globalProxy') store.saveSettings({ proxy: 'http://127.0.0.1:1234' });
    const before = read(codexFile), states = JSON.stringify(store.listAgents());
    for (const action of ['agent.preview', 'agent.parameters', 'agent.connect']) {
      const result = await api.runAction(deps, action, { agentId: 'codex-cli', providerId: blockedProvider.id, model: 'model-one', mode: 'direct', globalProxy: '', proxy: '', headers: {} });
      assert.equal(result.ok, false, action); assert.match(result.message, /本地网关/);
    }
    check(`RPC refuses direct ${setting} without config or state writes despite payload overrides`, () => { assert.equal(read(codexFile), before); assert.equal(JSON.stringify(store.listAgents()), states); });
    store.saveSettings({ proxy: '' });
  }
  const rpcPreview = await api.runAction(deps, 'agent.preview', { agentId: 'codex-cli', providerId: savedProvider.id, model: 'model-one' });
  const rpcConnect = await api.runAction(deps, 'agent.connect', { agentId: 'codex-cli', providerId: savedProvider.id, model: 'model-one', revision: rpcPreview.revision });
  check('Shared RPC keeps Codex CLI and desktop state synchronized', () => { assert(rpcConnect.ok, rpcConnect.message); assert(store.listAgents()['codex-cli'].connected); assert(store.listAgents()['codex-desktop'].connected); });
  const rpcDisconnect = await api.runAction(deps, 'agent.disconnect', { agentId: 'codex-desktop' });
  check('Shared RPC restores across Codex entry points', () => { assert(rpcDisconnect.ok, rpcDisconnect.message); assert(!store.listAgents()['codex-cli'].connected); assert.equal(read(codexFile), original); });
  check('Configuration is durable before save returns and built-in plugin IDs survive', () => { store.saveSettings({ theme: 'light' }); store.savePlugin({ id: 'word-guard', builtin: true, enabled: true, name: 'Guard' }); const loaded = new api.AuroraStore(store.dir); assert.equal(loaded.listPlugins()[0].id, 'word-guard'); assert.equal(loaded.getSettings().theme, 'light'); assert(loaded.getSettings().gatewayToken.length >= 16); assert.throws(() => loaded.saveSettings({ gatewayToken: '' })); });
  check('MCP disable preserves TOML table boundaries and toggles back', () => { assert(api.toggleCodexAsset('mcp:example', false).ok); let text = read(codexFile); assert(text.includes('[mcp_servers.example]')); assert(text.includes('enabled = false')); assert.equal(api.listCodexAssets().find(x => x.id === 'mcp:example').enabled, false); assert(api.toggleCodexAsset('mcp:example', true).ok); assert.equal(api.listCodexAssets().find(x => x.id === 'mcp:example').enabled, true); });
  write(path.join(isolated, '.codex', 'skills', 'test-skill', 'SKILL.md'), '# Test skill');
  check('Skill disable uses supported config and never renames skill folders', () => { assert(api.toggleCodexAsset('skill:test-skill', false).ok); assert(fs.existsSync(path.join(isolated, '.codex', 'skills', 'test-skill', 'SKILL.md'))); assert.equal(api.listCodexAssets().find(x => x.id === 'skill:test-skill').enabled, false); assert(api.toggleCodexAsset('skill:test-skill', true).ok); assert.equal(api.listCodexAssets().find(x => x.id === 'skill:test-skill').enabled, true); });
  check('Codex flags validate type, use the correct table and remove empty values', () => { assert(!api.writeCodexFlag('model_context_window', '0').ok); assert(!api.writeCodexFlag('model_reasoning_effort', 'invented').ok); assert(api.writeCodexFlag('sandbox_workspace_write.network_access', 'true').ok); assert.equal(api.readTomlValue('sandbox_workspace_write.network_access'), 'true'); assert(api.writeCodexFlag('model_reasoning_effort', '').ok); assert.equal(api.readTomlValue('model_reasoning_effort'), undefined); });
  const id = '12345678-1234-4234-8234-123456789abc';
  const sessionFile = path.join(isolated, '.codex', 'sessions', '2026', '11', '15', `rollout-2026-11-15-${id}.jsonl`);
  write(sessionFile, [{ type: 'session_meta', payload: { id, cwd: 'D:/demo' } }, { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Build a useful client' }] } }, { type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: '{}' } }].map(x => JSON.stringify(x)).join('\n'));
  write(path.join(isolated, '.gemini', 'tmp', 'project', 'chats', 'session-example.json'), JSON.stringify({ sessionId: 'gemini-session-id', messages: [{ type: 'user', content: [{ text: 'Hello Gemini' }] }, { type: 'gemini', content: 'Hello' }] }));
  check('Session metadata supplies the real resume ID and tool calls are readable', () => { const sessions = api.scanSessions(); const s = sessions.find(x => x.agent === 'Codex'); assert.equal(s.id, id); assert.equal(api.resumeCommand(s), `codex resume ${id}`); assert(api.readSession(sessionFile).some(x => x.toolName === 'read_file')); assert(sessions.some(x => x.agent === 'Gemini CLI' && x.title === 'Hello Gemini')); });
  check('History cannot read arbitrary files or emit shell injection in resume commands', () => { const elsewhere = path.join(isolated, 'outside.jsonl'); write(elsewhere, '{"role":"user","content":"private"}'); assert.throws(() => api.readSession(elsewhere)); assert.equal(api.resumeCommand({ id: 'bad; rm file', agent: 'Codex' }), ''); });
  const flags = await api.runAction(deps, 'codex.flags', {});
  check('codex.flags returns its schema rather than falling through to injection', () => { assert(Array.isArray(flags.schema)); assert(!flags.info); });
  const validBackup = store.exportAll();
  check('Invalid backup imports leave existing data unchanged', () => { assert.throws(() => store.importAll({ ...validBackup, providers: [{ id: 'bad', models: 'invalid' }] })); assert.deepEqual(store.listProviders(), validBackup.providers); });
  check('Imported client choices require reapplication and cannot import arbitrary backup paths', () => { store.importAll({ ...validBackup, agents: { 'codex-cli': { id: 'codex-cli', connected: true, providerId: savedProvider.id, model: 'model-one', backupPath: 'C:/private/other-file' } } }); assert.equal(store.listAgents()['codex-cli'].connected, false); assert.equal(store.listAgents()['codex-cli'].backupPath, undefined); });
  // Scan-only fixtures intentionally have no native SQLite index. Exercise the
  // configuration/import workflow in a separate private client installation.
  const configBeforeImport = read(codexFile), importClient = path.join(isolated, 'import-client'), importHome = path.join(importClient, '.codex');
  const importConfig = path.join(importHome, 'config.toml'); write(importConfig, configBeforeImport);
  const importDeps = { ...deps, historyContext: { home: importHome, sqliteHome: importHome, blockingProcesses: async () => [] } };
  process.env.AURORA_CLIENT_HOME = importClient;
  try {
    const connectedBeforeImport = await api.runAction(importDeps, 'agent.connect', { agentId: 'codex-cli', providerId: savedProvider.id, model: 'model-one' });
    assert(connectedBeforeImport.ok, connectedBeforeImport.message);
    const importWithLocalBackup = store.exportAll();
    store.importAll(importWithLocalBackup);
    const reapply = await api.runAction(importDeps, 'agent.connect', { agentId: 'codex-cli', providerId: savedProvider.id, model: 'model-two' });
    assert(reapply.ok, reapply.message);
    const restoredAfterImport = await api.runAction(importDeps, 'agent.disconnect', { agentId: 'codex-desktop' });
    check('Import and reapply retain this computer’s original undo backup', () => { assert(restoredAfterImport.ok, restoredAfterImport.message); assert.equal(read(importConfig), configBeforeImport); assert.equal(read(codexFile), configBeforeImport); });
  } finally { process.env.AURORA_CLIENT_HOME = isolated; }
  const beforePort = store.getSettings().gatewayPort;
  let restarts = 0;
  await assert.rejects(api.runAction({ ...deps, restartGateway: async () => { if (++restarts === 1) throw new Error('address in use'); } }, 'settings.save', { gatewayPort: beforePort + 1 }), /address in use/);
  check('A failed gateway restart restores previous settings and restarts the old listener', () => { assert.equal(store.getSettings().gatewayPort, beforePort); assert.equal(restarts, 2); });
  const listening = [];
  const serialDeps = { ...deps, restartGateway: async () => { const atStart = store.getSettings().gatewayPort; await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(store.getSettings().gatewayPort, atStart); listening.push(atStart); } };
  await Promise.all([api.runAction(serialDeps, 'settings.save', { gatewayPort: beforePort + 2 }), api.runAction(serialDeps, 'settings.save', { gatewayPort: beforePort + 3 })]);
  check('Concurrent settings saves restart serially with consistent settings', () => { assert.deepEqual(listening, [beforePort + 2, beforePort + 3]); });
  let responseMode = 'html';
  const requests = [];
  const upstream = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    req.resume(); res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'new-model' }] }));
    else if (req.url === '/v1beta/models') res.end(JSON.stringify({ models: [{ name: 'models/new-gemini', inputTokenLimit: 32768 }] }));
    else if (responseMode === 'html') res.end('<html>Not an AI endpoint</html>');
    else if (responseMode === 'error') res.end(JSON.stringify({ error: { message: 'no credit' } }));
    else res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${upstream.address().port}`;
    const probeProvider = store.saveProvider({ ...provider, id: undefined, baseUrl: endpoint + '/v1', headers: { 'x-test': 'custom' } });
    const htmlResult = await api.testProvider(deps, { providerId: probeProvider.id });
    responseMode = 'error'; const errorResult = await api.testProvider(deps, { providerId: probeProvider.id });
    responseMode = 'valid'; const validResult = await api.testProvider(deps, { providerId: probeProvider.id });
    check('Provider probes reject HTTP 200 HTML and API errors, and accept actual completions', () => { assert(!htmlResult.ok); assert(!errorResult.ok); assert(validResult.ok); });
    const discovered = await api.fetchProviderModels(deps, { providerId: probeProvider.id });
    check('Model discovery uses one protocol auth header and keeps unknown capabilities unknown', () => { assert(discovered.ok); const request = requests.find(x => x.url === '/v1/models'); assert.equal(request.headers.authorization, 'Bearer sk-original-secret'); assert.equal(request.headers['x-test'], 'custom'); assert.equal(request.headers['x-api-key'], undefined); assert.equal(request.headers['x-goog-api-key'], undefined); assert.equal(discovered.models.find(x => x.id === 'new-model').capabilities, undefined); });
    const googleProvider = store.saveProvider({ ...provider, id: undefined, format: 'gemini', baseUrl: endpoint });
    const googleModels = await api.fetchProviderModels(deps, { providerId: googleProvider.id });
    check('Gemini discovery uses the native models endpoint and context field', () => { assert(googleModels.ok); assert.equal(googleModels.models.find(x => x.id === 'new-gemini').contextWindow, 32768); const request = requests.find(x => x.url === '/v1beta/models'); assert.equal(request.headers['x-goog-api-key'], 'sk-original-secret'); assert.equal(request.headers.authorization, undefined); });
  } finally { await new Promise(resolve => upstream.close(resolve)); }
  console.log(`\n${passed} client safety and integration checks passed.`);
} finally {
  if (originalProfile === undefined) delete process.env.AURORA_CLIENT_HOME; else process.env.AURORA_CLIENT_HOME = originalProfile;
  const target = path.resolve(isolated);
  if (target.startsWith(path.join(os.tmpdir(), 'aurora-client-test-'))) fs.rmSync(target, { recursive: true, force: true });
}
