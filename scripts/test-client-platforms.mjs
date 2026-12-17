import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const workspace = path.resolve(import.meta.dirname, '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aurora-client-platforms-')));
const bundle = path.join(scratch, 'platforms.cjs');
await build({ stdin: { contents: `export * from './src/core/clientPaths.ts'; export * from './src/core/manualClientDetection.ts'; export { getAdapter, exportEnvScript } from './src/core/agents/adapters.ts';`, resolveDir: workspace, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
const api = createRequire(import.meta.url)(bundle);
let passed = 0;
const check = (label, fn) => { fn(); passed++; console.log(`PASS ${label}`); };
const original = Object.fromEntries(['AURORA_CLIENT_HOME', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'LOCALAPPDATA', 'APPDATA'].map(key => [key, process.env[key]]));
const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture'); };

try {
  for (const platform of ['win32', 'darwin']) {
    const home = path.join(scratch, 'additional-' + platform), ctx = { platform, home, isolated: true, environment: {} };
    const detect = (id, options) => api.detectAdditionalClient(id, ctx, options);
    const json = (file, data) => { write(file); fs.writeFileSync(file, JSON.stringify(data)); };
    const programs = path.join(home, 'AppData', 'Local', 'Programs');
    const installs = platform === 'win32' ? programs : path.join(home, 'Applications');
    check(`${platform}: shared editors and similarly named products do not identify a client`, () => {
      for (const name of ['Qoder IDE', 'Microsoft Copilot', 'IntelliJ IDEA', 'Visual Studio Code', 'Trae']) {
        write(platform === 'win32' ? path.join(installs, name, name + '.exe') : path.join(installs, name + '.app', 'Contents', 'MacOS', name));
      }
      for (const id of [...Object.keys(api.additionalDesktops), 'vscode-copilot', 'cline', 'jetbrains-ai']) assert.equal(detect(id).installed, false, id);
    });
    check(`${platform}: desktop detection verifies first-party bundle or installation evidence`, () => {
      for (const [id, desktop] of Object.entries(api.additionalDesktops)) {
        if (platform === 'darwin') {
          const app = path.join(installs, desktop.name + '.app'), contents = path.join(app, 'Contents');
          write(path.join(contents, 'MacOS', 'main')); write(path.join(contents, 'Info.plist'));
          const options = bundleId => ({ readPlist: () => ({ CFBundleExecutable: 'main', CFBundleIdentifier: bundleId }), canExecute: () => true });
          assert.equal(detect(id, options('com.wrong.identity')).installed, false);
          assert.equal(detect(id, options(desktop.bundleId)).command, fs.realpathSync(app));
          continue;
        }
        const app = path.join(installs, desktop.name), exe = path.join(app, desktop.binaries[0] + '.exe'); write(exe);
        assert.equal(detect(id).installed, false, id);
        if (id === 'antigravity-ide') {
          const file = path.join(app, 'resources', 'app', 'product.json');
          json(file, { applicationName: 'antigravity', win32AppUserModelId: 'Google.Antigravity' });
          assert.equal(detect(id).installed, false);
          json(file, { applicationName: 'antigravity-ide', win32AppUserModelId: 'Google.AntigravityIDE' });
        } else if (id === 'qoder-desktop') {
          const file = path.join(app, 'resources', 'product.json');
          json(file, { appId: 'com.qoder.ide', productId: 'qoder' }); assert.equal(detect(id).installed, false);
          json(file, { appId: 'com.qoder.app', productId: 'qoder' });
        } else if (id === 'copilot-app') write(path.join(app, 'copilot-sdk', 'index.js'));
        else if (id === 'trae-cn') json(path.join(app, 'manifest.json'), { name: 'Trae CN', region: 'CN' });
        else write(path.join(app, 'resources', 'app.asar'));
        assert.equal(detect(id).command, fs.realpathSync.native(exe));
      }
    });
    check(`${platform}: VS Code portable and explicit extension directories use the editor's precedence`, () => {
      const profile = path.join(home, 'portable profile'), portable = path.join(profile, 'VS Code Data');
      const override = path.join(profile, 'explicit extensions'), expected = 'saoudrizwan.claude-dev';
      const writeExtension = (root, version) => {
        const directory = path.join(root, expected + '-' + version);
        json(path.join(directory, 'package.json'), { publisher: 'saoudrizwan', name: 'claude-dev', main: './extension.js', version });
        write(path.join(directory, 'extension.js'));
      };
      writeExtension(path.join(profile, '.vscode', 'extensions'), '1.0.0');
      writeExtension(path.join(portable, 'extensions'), '2.0.0');
      const discover = environment => api.detectAdditionalClient('cline', { platform, home: profile, environment });
      assert.equal(discover({ VSCODE_PORTABLE: portable }).version, '2.0.0');
      assert.equal(discover({ VSCODE_PORTABLE: portable, VSCODE_EXTENSIONS: override }).installed, false);
      writeExtension(override, '3.0.0');
      assert.equal(discover({ VSCODE_PORTABLE: portable, VSCODE_EXTENSIONS: override }).version, '3.0.0');
      assert.equal(api.detectAdditionalClient('cline', { platform, home: profile, isolated: true, environment: { VSCODE_PORTABLE: portable } }).version, '1.0.0');
    });
    check(`${platform}: extension identity and runnable entrypoint are both required`, () => {
      const root = path.join(home, '.vscode', 'extensions'), folder = path.join(root, 'saoudrizwan.claude-dev-4.1.28');
      const metadata = { publisher: 'other', name: 'claude-dev', version: '4.1.28', main: './dist/extension.js' };
      json(path.join(folder, 'package.json'), metadata); write(path.join(folder, 'dist', 'extension.js'));
      assert.equal(detect('cline').installed, false);
      json(path.join(folder, 'package.json'), { ...metadata, publisher: 'saoudrizwan' });
      assert.equal(detect('cline').version, metadata.version); assert.equal(detect('cline').command, undefined);
      json(path.join(root, '.obsolete'), { [path.basename(folder)]: true }); assert.equal(detect('cline').installed, false);
      const bundled = platform === 'darwin' ? path.join(installs, 'Visual Studio Code.app', 'Contents', 'Resources', 'app') :
        path.join(installs, 'Microsoft VS Code', '661626d0e7', 'resources', 'app');
      const plugin = path.join(bundled, 'extensions', 'copilot');
      json(path.join(plugin, 'package.json'), { publisher: 'GitHub', name: 'copilot-chat', version: '0.76.0', main: './dist/extension' });
      assert.equal(detect('vscode-copilot').installed, false); write(path.join(plugin, 'dist', 'extension.js'));
      assert.equal(detect('vscode-copilot').version, '0.76.0');
      const jb = platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, 'AppData', 'Roaming');
      const lib = path.join(jb, 'JetBrains', 'IntelliJIdea2026.2', 'plugins', 'ml-llm', 'lib');
      write(path.join(lib, 'ml-llm.jar')); assert.equal(detect('jetbrains-ai').installed, false);
      write(path.join(lib, 'modules', 'intellij.ml.llm.tokenizer.jar')); assert.equal(detect('jetbrains-ai').installed, true);
      for (const id of ['cline', 'vscode-copilot', 'jetbrains-ai']) assert.equal(api.getAdapter(id).manualLaunch, true);
    });
  }
  check('standalone Copilot CLI uses its own package; a VS Code launcher or unrelated PATH tool does not count', () => {
    const home = path.join(scratch, 'cli-packages'), win = process.platform === 'win32';
    const detect = directory => api.detectAdditionalClient('copilot-cli', { platform: process.platform, home, isolated: true, environment: { PATH: directory } });
    const executable = win ? 'copilot.exe' : 'copilot';
    const shim = path.join(home, 'copilot-shim'); write(path.join(shim, executable)); assert.equal(detect(shim).installed, false);
    const bin = path.join(home, 'bin'), cli = path.join(bin, executable); write(cli); fs.chmodSync(cli, 0o755); assert.equal(detect(bin).installed, false);
    const pkg = `copilot-${process.platform}-x64`;
    fs.writeFileSync(path.join(bin, 'package.json'), JSON.stringify({ name: '@github/' + pkg, version: '1.0.117', bin: { [pkg]: executable } }));
    assert.equal(detect(bin).command, cli);
  });
  for (const platform of ['win32', 'darwin']) {
    const windows = platform === 'win32', p = windows ? path.win32 : path.posix;
    const home = windows ? 'C:\\Users\\云桥 用户' : '/Users/云桥 用户';
    const custom = windows ? 'D:\\工具目录' : '/custom tools/bin';
    const ctx = { platform, home, environment: { PATH: custom } };
    check(`${platform}: explicit PATH keeps priority and uses native extensions`, () => {
      const candidates = api.cliCandidates('codex', ctx);
      assert.equal(candidates[0], p.join(custom, windows ? 'codex.exe' : 'codex'));
      assert.equal(candidates.includes(p.join(custom, 'codex.cmd')), windows);
      assert.equal(candidates.includes('/opt/homebrew/bin/codex'), !windows);
      assert.equal(candidates.includes('/usr/local/bin/codex'), !windows);
    });
    check(`${platform}: desktop discovery includes both Tencent names with native paths`, () => {
      const candidates = api.desktopCandidates(['WorkBuddy', 'CodeBuddy'], ctx);
      assert(candidates.includes(windows ? p.join(home, 'AppData', 'Local', 'Programs', 'CodeBuddy', 'CodeBuddy.exe') : '/Applications/CodeBuddy.app'));
      assert(candidates.includes(windows ? p.join(home, 'AppData', 'Local', 'Programs', 'WorkBuddy', 'WorkBuddy.exe') : '/Applications/WorkBuddy.app'));
      assert(candidates.every(value => windows ? !value.endsWith('.app') : value.endsWith('.app')));
    });
    check(`${platform}: isolated home avoids ambient application/config roots`, () => {
      const candidates = api.desktopCandidates(['Claude'], { ...ctx, isolated: true, environment: { ...ctx.environment, LOCALAPPDATA: 'Q:\\foreign-local', APPDATA: 'Q:\\foreign-roaming' } });
      assert(candidates.every(value => value.startsWith(home)));
      assert(!api.cliCandidates('codex', { ...ctx, isolated: true }).includes('/opt/homebrew/bin/codex'));
    });
  }
  check('ZCode desktop candidates match its native releases and exclude the Linux CLI', () => {
    const environment = {};
    assert(api.desktopCandidates(['ZCode'], { platform: 'darwin', home: '/Users/a', environment }).includes('/Applications/ZCode.app'));
    assert.deepEqual(api.desktopCandidates(['ZCode'], { platform: 'linux', home: '/home/a', environment }), []);
  });
  check('Finder PATH fallback includes native, Homebrew and configured npm/nvm installations', () => {
    const candidates = api.cliCandidates('claude', { platform: 'darwin', home: '/Users/a', environment: { PATH: '/usr/bin:/bin', npm_config_prefix: '/Users/a/npm custom', HOMEBREW_PREFIX: '/opt/custom-brew', NVM_BIN: '/Users/a/.nvm/versions/node/v22.0.0/bin' } });
    for (const prefix of ['/Users/a/.local/bin', '/Users/a/.npm-global/bin', '/Users/a/.volta/bin', '/opt/homebrew/bin', '/usr/local/bin', '/Users/a/npm custom/bin', '/opt/custom-brew/bin', '/Users/a/.nvm/versions/node/v22.0.0/bin']) assert(candidates.includes(`${prefix}/claude`));
    assert(candidates.indexOf('/usr/bin/claude') < candidates.indexOf('/opt/homebrew/bin/claude'));
  });
  check('Windows worker environment preserves case-insensitive path and application-root lookup', () => {
    const ctx = { platform: 'win32', home: 'C:\\Users\\fixture', environment: { Path: 'D:\\Tools', LocalAppData: 'E:\\Local', AppData: 'E:\\Roaming' } };
    assert(api.cliCandidates('gemini', ctx).includes('D:\\Tools\\gemini.cmd'));
    const candidates = api.desktopCandidates(['Claude'], ctx);
    assert(candidates.includes('E:\\Local\\Programs\\Claude\\Claude.exe'));
    assert(candidates.includes('E:\\Local\\AnthropicClaude\\claude.exe'));
    assert(!api.desktopCandidates(['CodeBuddy'], ctx).includes('E:\\Local\\AnthropicClaude\\claude.exe'));
    assert(candidates.includes('E:\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Claude.lnk'));
    assert(!api.cliCandidates('gemini', { ...ctx, platform: 'darwin', home: '/Users/fixture', isolated: true, environment: { Path: '/mixed-case' } }).includes('/mixed-case/gemini'));
  });
  for (const platform of ['win32', 'darwin', 'linux']) {
    check(`${platform}: pnpm custom, XDG and platform roots support both shim layouts`, () => {
      const windows = platform === 'win32', paths = windows ? path.win32 : path.posix;
      const home = windows ? 'C:\\Users\\Test' : '/home/test';
      const bin = windows ? 'D:\\custom tools' : '/custom tools';
      const xdg = paths.join(home, 'xdg'), local = paths.join(home, 'redirected local');
      const fallback = windows ? paths.join(home, 'AppData', 'Local', 'pnpm') :
        paths.join(home, platform === 'darwin' ? 'Library' : '.local/share', 'pnpm');
      const env = { PATH: paths.join(home, 'commands'), [windows ? 'Pnpm_Home' : 'PNPM_HOME']: bin, XDG_DATA_HOME: xdg, LOCALAPPDATA: local };
      const name = windows ? 'codex.cmd' : 'codex';
      const detect = (environment, isolated = false) => api.cliCandidates('codex', { platform, home, environment, isolated });
      const candidates = detect(env);
      for (const root of [bin, paths.join(xdg, 'pnpm'), windows ? paths.join(local, 'pnpm') : fallback]) {
        for (const prefix of [root, paths.join(root, 'bin')]) {
          assert(candidates.includes(paths.join(prefix, name)), prefix);
          assert(candidates.indexOf(paths.join(env.PATH, name)) < candidates.indexOf(paths.join(prefix, name)));
        }
      }
      for (const candidates of [detect({ PNPM_HOME: windows ? '\\current-drive' : 'relative', XDG_DATA_HOME: 'relative' }), detect(env, true)]) {
        assert(candidates.includes(paths.join(fallback, name)));
        assert(candidates.includes(paths.join(fallback, 'bin', name)));
        for (const outside of [bin, xdg, local, 'current-drive', 'relative']) assert(!candidates.some(file => file.includes(outside)));
      }
    });
  }
  check('PATH ignores empty/relative entries and deduplicates Windows directories case-insensitively', () => {
    const win = api.cliCandidates('codex', { platform: 'win32', home: 'C:\\Users\\a', environment: { PATH: ';.;relative;"C:\\Tools";c:\\tools;', PNPM_HOME: 'c:\\tools' } });
    assert.deepEqual(win.filter(file => path.win32.dirname(file).toLowerCase() === 'c:\\tools'), ['C:\\Tools\\codex.exe', 'C:\\Tools\\codex.cmd', 'C:\\Tools\\codex.bat']);
    assert(win.every(file => path.win32.isAbsolute(file)));
    const candidates = api.cliCandidates('codex', { platform: 'darwin', home: '/Users/a', isolated: true, environment: { PATH: ':.:relative:/custom/bin:/custom/bin:' } });
    assert.equal(candidates.filter(value => value === '/custom/bin/codex').length, 1);
    assert(candidates.every(value => value.startsWith('/')));
  });
  check('session project labels handle Windows, UNC and POSIX history on either host', () => {
    for (const cwd of ['C:\\work\\中文项目\\', 'C:/work/中文项目/', '\\\\server\\share\\中文项目\\', '/Users/a/中文项目/']) assert.equal(api.sessionProjectName(cwd), '中文项目');
    assert.equal(api.sessionProjectName('/Users/a/project\\with-backslash'), 'project\\with-backslash');
  });

  const secret = "sk-fixture'$(echo SHOULD_NOT_EXECUTE);`literal`";
  const ctx = { mode: 'direct', gatewayUrl: 'http://127.0.0.1:3425', model: "model'quoted", provider: { id: 'fixture', baseUrl: 'https://fixture.test/v1', apiKeys: [{ enabled: true, key: secret }] } };
  for (const platform of ['win32', 'darwin']) check(`${platform}: exported terminal credentials remain literal`, () => {
    const script = api.exportEnvScript(ctx, 'openai-chat', platform);
    const expected = platform === 'win32' ? `$env:OPENAI_API_KEY='${secret.replace(/'/g, "''")}'` : `export OPENAI_API_KEY='${secret.replace(/'/g, `'"'"'`)}'`;
    assert(script.split('\n').includes(expected));
  });
  check(`native ${process.platform} shell evaluates exported credentials without substitution`, () => {
    const script = api.exportEnvScript(ctx, 'openai-chat');
    const windows = process.platform === 'win32';
    const command = windows ? `${script}\n[Console]::Write($env:OPENAI_API_KEY)` : `${script}\nprintf '%s' "$OPENAI_API_KEY"`;
    const result = windows
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8' })
      : spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, secret);
  });

  process.env.AURORA_CLIENT_HOME = scratch;
  process.env.PATH = path.join(scratch, 'bin');
  process.env.CODEX_HOME = path.join(scratch, 'foreign-codex');
  process.env.CLAUDE_CONFIG_DIR = path.join(scratch, 'foreign-claude');
  process.env.LOCALAPPDATA = path.join(scratch, 'foreign-local');
  process.env.APPDATA = path.join(scratch, 'foreign-roaming');
  check(`native ${process.platform}: OpenCode is detected from a pnpm global shim with no PATH entry`, () => {
    const root = process.platform === 'win32' ? path.join(scratch, 'AppData', 'Local', 'pnpm') :
      path.join(scratch, process.platform === 'darwin' ? 'Library' : '.local/share', 'pnpm');
    const command = path.join(root, 'bin', process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
    const adapter = api.getAdapter('opencode');
    assert.equal(adapter.detect().installed, false);
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.writeFileSync(command, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(adapter.detect().command, command);
  });
  if (process.platform === 'win32') {
    check('a Git Bash shim left on PATH cannot hide a runnable Windows CLI in the next folder', () => {
      const first = path.join(scratch, 'old npm'), second = path.join(scratch, 'new npm');
      write(path.join(first, 'gemini'));
      const previousPath = process.env.PATH;
      try {
        process.env.PATH = [first, second].join(path.delimiter);
        const adapter = api.getAdapter('gemini-cli');
        assert.equal(adapter.detect().installed, false);
        const command = path.join(second, 'gemini.cmd');
        write(command);
        assert.equal(adapter.detect().command, command);
      } finally { process.env.PATH = previousPath; }
    });
    check('a machine-wide installation can be detected without a user shortcut', () => {
      const root = path.join(scratch, 'shared applications'), command = path.join(root, 'ZCode', 'ZCode.exe');
      const originalRoot = process.env.ProgramFiles;
      write(command);
      try {
        process.env.ProgramFiles = root;
        assert.equal(api.getAdapter('zcode-desktop').detect().installed, false);
        delete process.env.AURORA_CLIENT_HOME;
        assert(api.desktopCandidates(['ZCode'], { platform: 'win32', home: scratch, environment: { programfiles: root } }).includes(command));
        assert.equal(api.getAdapter('zcode-desktop').detect().command, command);
      } finally {
        process.env.AURORA_CLIENT_HOME = scratch;
        if (originalRoot === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = originalRoot;
      }
    });
  }
  check('native isolated adapter paths ignore ambient profile environment variables', () => {
    assert.equal(api.getAdapter('codex-cli').configPaths()[0], path.join(scratch, '.codex', 'config.toml'));
    assert.equal(api.getAdapter('claude-code').configPaths()[0], path.join(scratch, '.claude', 'settings.json'));
    const desktopRoot = process.platform === 'win32' ? path.join(scratch, 'AppData', 'Local') : process.platform === 'darwin' ? path.join(scratch, 'Library', 'Application Support') : path.join(scratch, '.config');
    assert(api.getAdapter('claude-desktop').configPaths().every(file => file.startsWith(desktopRoot + path.sep)));
  });
  check(process.platform === 'win32' ? 'native Windows CLI discovery resolves cmd entry points' : 'native Unix CLI discovery rejects files without executable permission', () => {
    const executable = path.join(scratch, 'bin', process.platform === 'win32' ? 'codex.cmd' : 'codex');
    write(executable);
    if (process.platform !== 'win32') {
      fs.chmodSync(executable, 0o600); assert.equal(api.getAdapter('codex-cli').detect().installed, false);
      fs.chmodSync(executable, 0o700);
    }
    assert.equal(api.getAdapter('codex-cli').detect().command, executable);
  });
  if (['win32', 'darwin'].includes(process.platform)) check('ZCode desktop and CLI are discovered independently', () => {
    const desktop = api.getAdapter('zcode-desktop'), cli = api.getAdapter('zcode');
    assert.equal(desktop.category, 'desktop');
    assert.equal(cli.category, 'cli');
    assert.equal(desktop.detect().installed, false);
    const file = process.platform === 'win32' ? path.join(scratch, 'AppData', 'Local', 'Programs', 'ZCode', 'ZCode.exe') : path.join(scratch, 'Applications', 'ZCode.app');
    if (process.platform === 'win32') write(file); else fs.mkdirSync(file, { recursive: true });
    assert.equal(desktop.detect().command, file);
    assert.equal(cli.detect().installed, false);
    const shim = path.join(scratch, 'bin', process.platform === 'win32' ? 'zcode.cmd' : 'zcode');
    write(shim); fs.chmodSync(shim, 0o700);
    assert.equal(cli.detect().command, shim);
    assert.equal(desktop.detect().command, file);
  });
  for (const name of process.platform === 'win32' ? ['CodeBuddy CN', 'CodeBuddy'] : ['CodeBuddy']) check(`native ${process.platform} ${name} installation is detected`, () => {
    const candidate = process.platform === 'darwin' ? path.join(scratch, 'Applications', name + '.app')
      : process.platform === 'win32' ? path.join(scratch, 'AppData', 'Local', 'Programs', name, name + '.exe') : path.join(scratch, '.local', 'bin', name.toLowerCase());
    if (process.platform === 'darwin') fs.mkdirSync(candidate, { recursive: true }); else write(candidate);
    assert.equal(api.getAdapter('workbuddy').detect().command, candidate);
  });
  console.log(`\nClient platform paths: ${passed} checks passed. Path parameterization covers Windows/macOS; filesystem and shell checks ran on ${process.platform}.`);
} finally {
  for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert(path.basename(scratch).startsWith('aurora-client-platforms-'));
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
