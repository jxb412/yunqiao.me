/** Native picker boundary with isolated files and injected dialog/disconnect; never launches a client. */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { build } from 'esbuild';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-desktop-select-')));
const root = path.resolve(import.meta.dirname, '..'), originalHome = process.env.AURORA_CLIENT_HOME;
const original = { connection: { port: 9333, lastVersion: '1.0' }, entries: { fixture: { installed: true, enabled: false } }, settings: { fixturePreference: true } };
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log('PASS ' + name); };
try {
  const bundle = path.join(scratch, 'api.cjs');
  await build({ stdin: { contents: "export * from './src/main/clientDesktopSelection.ts'; export * from './src/core/store/index.ts'; export * from './src/core/gateway/security.ts'; export { getAdapter } from './src/core/agents/adapters.ts'; export { inspectCodingDesktop, detectCodingDesktop } from './src/core/desktopDetection.ts';", loader: 'ts', resolveDir: root }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
  const api = createRequire(import.meta.url)(bundle);
  let serial = 0;
  function fixture(platform = 'win32') {
    const folder = path.join(scratch, String(++serial)); fs.mkdirSync(folder);
    process.env.AURORA_CLIENT_HOME = folder;
    const store = new api.AuroraStore(path.join(folder, 'store')); store.writeExtra('extensions.json', original);
    const own = path.join(folder, 'yunqiao.exe'), executable = path.join(folder, 'ChatGPT.exe');
    fs.writeFileSync(own, 'self'); fs.writeFileSync(executable, 'fixture program; never execute');
    const selected = platform === 'darwin' ? path.join(folder, 'ChatGPT.app') : executable;
    if (platform === 'darwin') fs.mkdirSync(selected);
    let calls = 0, disconnects = 0, options;
    const runtime = { platform, ownExecutable: own, choose: async request => { calls++; options = request; return { canceled: false, filePaths: [selected] }; },
      inspect: file => ({ installed: true, executable, exePath: file, supportsCodexConfig: true, productName: 'ChatGPT', version: '1.2', evidence: ['Fixture desktop resources'] }),
      disconnect: async () => { disconnects++; } };
    const snapshot = () => fs.readFileSync(path.join(store.dir, 'extensions.json'), 'utf8');
    return { folder, store, executable, selected, runtime, snapshot, calls: () => calls, disconnects: () => disconnects, options: () => options };
  }
  await check('renderer paths, process IDs and non-desktop clients are rejected before opening a dialog', async () => {
    const f = fixture(), before = f.snapshot();
    for (const payload of [null, [], { agentId: 'codex-cli' }, { agentId: 'chatgpt-desktop', path: f.executable }, { agentId: 'chatgpt-desktop', pid: 1 }])
      assert.equal((await api.selectClientDesktop(f.store, payload, f.runtime)).ok, false);
    assert.equal(f.calls(), 0); assert.equal(f.snapshot(), before); assert.equal(api.REMOTE_ACTIONS.has('agent.desktop.select'), false);
  });
  await check('cancel does not disconnect, persist or inspect anything', async () => {
    const f = fixture(), before = f.snapshot();
    f.runtime.choose = async () => ({ canceled: true, filePaths: [] });
    f.runtime.inspect = () => { throw new Error('must not inspect'); };
    assert.deepEqual(await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime), { ok: false, canceled: true });
    assert.equal(f.disconnects(), 0); assert.equal(f.snapshot(), before);
  });
  await check('native selection stores one shared path, preserving plugin choices and requiring a later preview', async () => {
    const f = fixture();
    const result = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
    assert(result.ok); assert.equal(result.detected.command, f.executable); assert.equal(result.detected.supportsCodexConfig, true);
    const state = JSON.parse(f.snapshot()); assert.equal(state.connection.exePath, f.selected); assert.equal(state.connection.port, 9333); assert.equal(state.connection.lastVersion, undefined);
    assert.deepEqual(state.entries, original.entries); assert.deepEqual(state.settings, original.settings);
    assert.equal(f.disconnects(), 1); assert.equal(fs.existsSync(path.join(f.folder, '.codex', 'config.toml')), false);
    assert.deepEqual(f.options().filters[0].extensions, ['exe']);
    await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime); assert.equal(f.disconnects(), 1);
  });
  await check('Windows selection shows the registered package version and falls back to the executable version', async () => {
    const f = fixture('win32'), inspect = f.runtime.inspect;
    const packageVersion = '26.1120.6357.0', executableVersion = '1.2.0';
    for (const [registered, binary, expected] of [
      [packageVersion, executableVersion, packageVersion],
      [packageVersion, undefined, packageVersion],
      [undefined, executableVersion, executableVersion],
      [undefined, undefined, undefined],
    ]) {
      f.runtime.inspect = file => ({ ...inspect(file), packageVersion: registered, version: binary });
      const result = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
      assert.equal(result.ok, true); assert.equal(result.detected.version, expected);
    }
  });
  if (process.platform === 'win32') await check('The default picker and saved adapter only use a manifest for its exact executable', async () => {
    const f = fixture(), packageRoot = path.join(f.folder, '自定义 O’Neil Store'), current = path.join(packageRoot, 'app', 'ChatGPT.exe');
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'AppxManifest.xml'), 'private marker'); fs.writeFileSync(current, 'private fixture');
    const other = path.join(packageRoot, 'ChatGPT.exe'); fs.writeFileSync(other, 'private fixture');
    delete f.runtime.inspect; delete process.env.AURORA_CLIENT_HOME;
    const oldCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(f.folder, '.codex');
    const queries = [];
    const powershell = mock.method(childProcess, 'execFileSync', (file, args) => {
      assert.equal(path.basename(file).toLowerCase(), 'powershell.exe');
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert(script.includes('Get-Item -LiteralPath $file')); assert(!script.includes('CurrentVersion\\Uninstall'));
      const encoded = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1];
      const literal = Buffer.from(encoded, 'base64').toString('utf8');
      assert([current, other, f.executable].includes(literal)); assert(!script.includes(literal));
      const appx = script.includes('Get-AppxPackageManifest');
      queries.push(appx);
      return 'binary:{"version":"1.2.0","name":"ChatGPT"}\n' + (appx ? 'appx:' + JSON.stringify({
        name: 'OpenAI.Codex', root: packageRoot, version: '26.1120.6357.0', executables: ['app/ChatGPT.exe'],
      }) : '');
    });
    try {
      for (const [target, expected, registered] of [[current, '26.1120.6357.0', true], [other, '1.2.0', true], [f.executable, '1.2.0', false]]) {
        f.runtime.choose = async () => ({ canceled: false, filePaths: [target] });
        const selected = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
        assert(selected.ok); assert.equal(selected.detected.version, expected);
        assert.equal(api.getAdapter('chatgpt-desktop').detect().version, expected);
        assert.deepEqual(queries.splice(0), [registered, registered]);
      }
      const registeredVersions = new Map([[current.toLowerCase(), '26.1120.6357.0']]);
      assert.equal(api.inspectCodingDesktop(current, {}, registeredVersions).packageVersion, '26.1120.6357.0');
      assert.deepEqual(queries, [false], 'automatic detection already supplied the registration inventory');
    } finally {
      powershell.mock.restore(); process.env.AURORA_CLIENT_HOME = f.folder;
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
    }
  });
  await check('Automatic discovery skips an incomplete newer version and stops at the first coding desktop', () => {
    const f = fixture(), installation = path.join(f.folder, 'AppData', 'Local', 'Programs', 'ChatGPT');
    const shells = ['3.0', '2.0', '1.0'].map(version => path.join(installation, 'app-' + version, 'ChatGPT.exe'));
    for (const shell of shells) { fs.mkdirSync(path.dirname(shell), { recursive: true }); fs.writeFileSync(shell, 'private fixture'); }
    const resources = path.join(path.dirname(shells[1]), 'resources');
    fs.mkdirSync(path.join(resources, 'app'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'app', 'package.json'), '{"main":"index.js"}');
    fs.writeFileSync(path.join(resources, 'app', 'index.js'), 'require("electron");');
    fs.writeFileSync(path.join(resources, 'app-server.exe'), 'private fixture');
    const inspected = [], stat = fs.statSync;
    const files = mock.method(fs, 'statSync', (file, options) => {
      if (options === undefined && shells.includes(file)) inspected.push(file);
      return stat(file, options);
    });
    try {
      const detect = () => api.detectCodingDesktop(undefined, { platform: 'win32', isolatedHome: f.folder });
      assert.equal(detect().executable, shells[1]); assert.deepEqual(inspected.splice(0), shells.slice(0, 2));
      fs.unlinkSync(path.join(resources, 'app-server.exe'));
      assert.equal(detect().executable, shells[0]); assert.deepEqual(inspected, shells);
    } finally { files.mock.restore(); }
  });
  await check('macOS picker accepts the .app bundle as a single file without selecting an internal helper', async () => {
    const f = fixture('darwin');
    assert((await api.selectClientDesktop(f.store, { agentId: 'codex-desktop' }, f.runtime)).ok);
    assert.deepEqual(f.options().properties, ['openFile']); assert.deepEqual(f.options().filters[0].extensions, ['app']);
    const before = f.snapshot(); f.runtime.choose = async () => ({ canceled: false, filePaths: [f.executable] });
    assert.equal((await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime)).ok, false); assert.equal(f.snapshot(), before);
  });
  await check('own application, missing programs and inspection failures keep the original selection', async () => {
    for (const mode of ['self', 'missing', 'fault']) {
      const f = fixture(), before = f.snapshot();
      f.runtime.inspect = file => {
        if (mode === 'fault') throw new Error('PRIVATE-INTERNAL-FAULT');
        return { installed: mode !== 'missing', executable: mode === 'self' ? f.runtime.ownExecutable : f.executable, exePath: file, supportsCodexConfig: false, evidence: [] };
      };
      const result = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
      assert.equal(result.ok, false); assert(!JSON.stringify(result).includes('PRIVATE-INTERNAL-FAULT')); assert.equal(f.snapshot(), before); assert.equal(f.disconnects(), 0);
    }
  });
  await check('installed but unconfirmed capabilities are reported honestly without applying config', async () => {
    const f = fixture(); const inspect = f.runtime.inspect; f.runtime.inspect = file => ({ ...inspect(file), supportsCodexConfig: false, evidence: [] });
    const result = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
    assert.equal(result.ok, true); assert.equal(result.detected.supportsCodexConfig, false); assert.match(result.message, /未应用/);
    assert.equal(fs.existsSync(path.join(f.folder, '.codex', 'config.toml')), false);
  });
  await check('failed persistence preserves stored choices and does not claim success', async () => {
    const f = fixture(), before = f.snapshot(); f.store.writeExtra = () => { throw new Error('PRIVATE-WRITE-FAULT'); };
    const result = await api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
    assert.equal(result.ok, false); assert(!JSON.stringify(result).includes('PRIVATE-WRITE-FAULT')); assert.equal(f.snapshot(), before);
  });
  await check('parallel selection cannot open a second picker or interleave extension writes', async () => {
    const f = fixture(); let release; f.runtime.choose = () => new Promise(resolve => { release = resolve; });
    const first = api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime);
    await assert.rejects(api.selectClientDesktop(f.store, { agentId: 'chatgpt-desktop' }, f.runtime), /另一个扩展操作/);
    release({ canceled: true, filePaths: [] }); assert.equal((await first).canceled, true);
  });
  console.log(`Desktop selection: ${passed} checks passed.`);
} finally {
  if (originalHome === undefined) delete process.env.AURORA_CLIENT_HOME; else process.env.AURORA_CLIENT_HOME = originalHome;
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir())); assert(path.basename(scratch).startsWith('yunqiao-desktop-select-'));
  fs.rmSync(scratch, { recursive: true, force: true });
}
