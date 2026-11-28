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
await build({ stdin: { contents: `export * from './src/core/clientPaths.ts'; export { getAdapter, exportEnvScript } from './src/core/agents/adapters.ts';`, resolveDir: workspace, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
const api = createRequire(import.meta.url)(bundle);
let passed = 0;
const check = (label, fn) => { fn(); passed++; console.log(`PASS ${label}`); };
const original = Object.fromEntries(['AURORA_CLIENT_HOME', 'PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'LOCALAPPDATA', 'APPDATA'].map(key => [key, process.env[key]]));
const write = (file, content = 'fixture') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
function writeMacApp(bundlePath) {
  const executable = path.join(bundlePath, 'Contents', 'MacOS', 'Fixture Client');
  write(executable, '#!/bin/sh\nexit 0\n'); fs.chmodSync(executable, 0o700);
  write(path.join(bundlePath, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture Client</string><key>CFBundleIdentifier</key><string>io.yunqiao.client-path-fixture</string></dict></plist>');
}

try {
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
  check('Linux CLI programs are not installation evidence for a desktop client', () => {
    const environment = {};
    assert(api.desktopCandidates(['ZCode'], { platform: 'darwin', home: '/Users/a', environment }).includes('/Applications/ZCode.app'));
    const linux = { platform: 'linux', home: '/home/a', environment: { PATH: '.:/usr/bin:relative' } };
    assert.deepEqual(api.desktopCandidates(['Claude', 'ZCode', 'CodeBuddy', 'Antigravity'], linux), []);
    assert.deepEqual(api.cliCandidates('claude', linux), ['/usr/bin/claude', '/home/a/.local/bin/claude']);
    assert.deepEqual(api.cliCandidates('claude', { ...linux, home: 'relative' }), ['/usr/bin/claude']);
  });
  check('Finder PATH fallback includes native, Homebrew and configured npm/nvm installations', () => {
    const candidates = api.cliCandidates('claude', { platform: 'darwin', home: '/Users/a', environment: { PATH: '/usr/bin:/bin', npm_config_prefix: '/Users/a/npm custom', HOMEBREW_PREFIX: '/opt/custom-brew', NVM_BIN: '/Users/a/.nvm/versions/node/v22.0.0/bin' } });
    for (const prefix of ['/Users/a/.local/bin', '/Users/a/.npm-global/bin', '/Users/a/.volta/bin', '/opt/homebrew/bin', '/usr/local/bin', '/Users/a/npm custom/bin', '/opt/custom-brew/bin', '/Users/a/.nvm/versions/node/v22.0.0/bin']) assert(candidates.includes(`${prefix}/claude`));
    assert(candidates.indexOf('/usr/bin/claude') < candidates.indexOf('/opt/homebrew/bin/claude'));
  });
  check('A Finder-launched app discovers OpenCode standalone, Bun and pnpm bin directories', () => {
    const ctx = { platform: 'darwin', home: '/Users/测试 用户', environment: {
      PATH: '/usr/bin:/bin', BUN_INSTALL: '/opt/Bun 安装', PNPM_HOME: '/Volumes/tools/pnpm',
    } };
    const paths = api.cliCandidates('opencode', ctx);
    for (const prefix of ['/Users/测试 用户/.opencode/bin', '/Users/测试 用户/.bun/bin', '/Users/测试 用户/Library/pnpm', '/opt/Bun 安装/bin', '/Volumes/tools/pnpm']) {
      assert(paths.includes(prefix + '/opencode'), prefix);
    }
    assert(paths.indexOf('/usr/bin/opencode') < paths.indexOf('/opt/Bun 安装/bin/opencode'));
    assert(paths.indexOf('/opt/Bun 安装/bin/opencode') < paths.indexOf('/Users/测试 用户/.bun/bin/opencode'));
    assert(paths.indexOf('/Volumes/tools/pnpm/opencode') < paths.indexOf('/Users/测试 用户/Library/pnpm/opencode'));
    assert(!api.cliCandidates('codex', ctx).includes('/Users/测试 用户/.opencode/bin/codex'));
    const isolated = api.cliCandidates('opencode', { ...ctx, isolated: true });
    assert(!isolated.includes('/Volumes/tools/pnpm/opencode') && !isolated.includes('/opt/Bun 安装/bin/opencode'));
  });
  check('Finder can use stable version-manager entries and only an exact nvm default version', () => {
    const cwd = process.cwd();
    try {
      // A drive-rooted POSIX spelling also resolves on Windows when the current drive matches the fixture.
      process.chdir(scratch);
      const home = process.platform === 'win32' ? scratch.slice(path.parse(scratch).root.length - 1).split(path.sep).join('/') : scratch;
      const nvm = home + '/nvm root', alias = nvm + '/alias/default';
      const ctx = { platform: 'darwin', home, environment: {
        PATH: '/explicit/bin', NVM_DIR: nvm, MISE_DATA_DIR: '/custom/mise', ASDF_DATA_DIR: '/custom/asdf',
      } };
      const command = 'codex', defaults = ['/.local/share/mise/shims/', '/.asdf/shims/'];
      write(alias, 'v22.12.0\n');
      const paths = api.cliCandidates(command, ctx), pinned = nvm + '/versions/node/v22.12.0/bin/codex';
      assert.equal(paths[0], '/explicit/bin/codex');
      for (const [i, name] of ['mise', 'asdf'].entries()) {
        const explicit = paths.indexOf('/custom/' + name + '/shims/codex');
        assert(explicit > 0 && explicit < paths.indexOf(home + defaults[i] + command));
      }
      assert(paths.includes(nvm + '/current/bin/codex')); assert(paths.includes(pinned));
      const other = nvm + '/versions/node/v99.0.0/bin/codex'; write(other);
      for (const value of ['node', 'lts/*', '22', '../../outside', 'v22.12.0\n\necho x', '1'.repeat(100)]) {
        write(alias, value);
        const paths = api.cliCandidates(command, ctx);
        assert(!paths.some(file => file.includes('/versions/node/')), value);
      }
      write(alias, '22.12.0');
      assert(!api.cliCandidates(command, { ...ctx, isolated: true }).includes(pinned));
    } finally { process.chdir(cwd); }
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
  check('PATH ignores empty/relative entries and deduplicates Windows directories case-insensitively', () => {
    const windows = api.cliCandidates('codex', { platform: 'win32', home: 'C:\\Users\\a', environment: { Path: ';.;relative;\\cwd-only; "C:\\Tools" ;c:\\tools;', PathExt: '.CMD;.EXE;.BAT;.JS' } });
    assert.deepEqual(windows.slice(0, 3), ['C:\\Tools\\codex.cmd', 'C:\\Tools\\codex.exe', 'C:\\Tools\\codex.bat']);
    assert.equal(windows.filter(p => p.toLowerCase().startsWith('c:\\tools\\')).length, 3);
    assert(windows.every(p => /^[A-Z]:\\/i.test(p) && !p.endsWith('.js') && !p.endsWith('\\codex')));
    const candidates = api.cliCandidates('codex', { platform: 'darwin', home: '/Users/a', isolated: true, environment: { PATH: ':.:relative:/custom/bin:/custom/bin:' } });
    assert.equal(candidates.filter(value => value === '/custom/bin/codex').length, 1);
    assert(candidates.every(value => value.startsWith('/')));
  });
  check('Windows keeps explicit PATH ahead of registered PATH, native and package-manager locations', () => {
    const context = { platform: 'win32', home: 'C:\\Users\\用户', environment: {
      Path: 'D:\\First', AppData: 'E:\\Roaming', npm_config_prefix: 'E:\\Custom NPM', PNPM_HOME: 'E:\\pnpm',
    } };
    const candidates = api.cliCandidates('claude', context, 'D:\\First;F:\\Kimi and Node');
    assert.equal(candidates[0], 'D:\\First\\claude.exe');
    for (const folder of ['F:\\Kimi and Node', 'E:\\Custom NPM', 'E:\\pnpm', 'C:\\Users\\用户\\.local\\bin', 'E:\\Roaming\\npm']) {
      assert(candidates.includes(path.win32.join(folder, 'claude.cmd')));
    }
    const isolated = api.cliCandidates('claude', { ...context, isolated: true }, 'F:\\Kimi and Node');
    assert(isolated.every(file => !/^[EF]:/i.test(file)));
  });
  check('Windows detects machine-wide desktop installs in redirected Program Files directories', () => {
    const context = { platform: 'win32', home: 'C:\\Users\\fixture', environment: { PROGRAMFILES: 'E:\\Apps', 'ProgramFiles(x86)': 'F:\\32 位应用' } };
    const files = api.desktopCandidates(['ZCode'], context);
    assert(files.includes('E:\\Apps\\ZCode\\ZCode.exe'));
    assert(files.includes('F:\\32 位应用\\ZCode\\ZCode.exe'));
    assert(api.desktopCandidates(['ZCode'], { ...context, isolated: true }).every(file => file.startsWith(context.home)));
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
  if (process.platform === 'win32') check('A POSIX-only shim on PATH cannot hide a working Windows command in a later folder', () => {
    const saved = process.env.PATH;
    try {
      const first = path.join(scratch, 'POSIX bin'), last = path.join(scratch, '命令 bin');
      write(path.join(first, 'qwen')); write(path.join(last, 'qwen.cmd'));
      process.env.PATH = first + ';' + last;
      assert.equal(api.getAdapter('qwen-code').detect().command, path.join(last, 'qwen.cmd'));
      process.env.PATH = first;
      assert.equal(api.getAdapter('qwen-code').detect().installed, false);
    } finally { process.env.PATH = saved; }
  });
  if (process.platform === 'darwin') check('Finder detects an executable SDK shim or the selected nvm release without shell startup scripts', () => {
    const adapter = api.getAdapter('gemini-cli');
    const mise = path.join(scratch, '.local/share/mise/shims/gemini'), asdf = path.join(scratch, '.asdf/shims/gemini');
    const pinned = path.join(scratch, '.nvm/versions/node/v22.12.0/bin/gemini');
    write(path.join(scratch, '.nvm/alias/default'), '22.12.0\n');
    write(mise); fs.chmodSync(mise, 0o600);
    write(asdf); fs.chmodSync(asdf, 0o700);
    write(pinned); fs.chmodSync(pinned, 0o700);
    assert.equal(adapter.detect().command, asdf);
    fs.chmodSync(asdf, 0o600); assert.equal(adapter.detect().command, pinned);
    fs.chmodSync(pinned, 0o600); assert.equal(adapter.detect().installed, false);
    fs.chmodSync(mise, 0o700); assert.equal(adapter.detect().command, mise);
    fs.chmodSync(mise, 0o600);
    const current = path.join(scratch, '.nvm/current'), other = path.join(scratch, '.nvm/versions/node/v23.0.0');
    write(path.join(other, 'bin/gemini')); fs.chmodSync(path.join(other, 'bin/gemini'), 0o700);
    assert.equal(adapter.detect().installed, false);
    fs.symlinkSync(other, current);
    assert.equal(adapter.detect().command, path.join(current, 'bin/gemini'));
    const explicit = path.join(scratch, 'bin/gemini'); write(explicit); fs.chmodSync(explicit, 0o700);
    assert.equal(adapter.detect().command, explicit);
  });
  if (process.platform === 'linux') check('Claude Code installed in ~/.local/bin is detected only as a CLI', () => {
    const cli = path.join(scratch, '.local/bin/claude'), saved = process.env.PATH;
    try {
      process.env.PATH = path.join(scratch, 'minimal bin');
      write(cli); fs.chmodSync(cli, 0o600);
      const code = api.getAdapter('claude-code'), desktop = api.getAdapter('claude-desktop');
      assert.equal(code.detect().installed, false);
      fs.chmodSync(cli, 0o700);
      assert.equal(code.detect().command, cli);
      const explicit = path.join(process.env.PATH, 'claude'); write(explicit); fs.chmodSync(explicit, 0o700);
      assert.equal(code.detect().command, explicit);
      const configuration = desktop.configPaths()[0];
      assert.equal(desktop.detect().installed, false); assert.equal(desktop.detect().configured, false);
      assert(!fs.existsSync(configuration));
      write(configuration, '{}\n');
      const existing = desktop.detect();
      assert.equal(existing.configured, true); assert.equal(existing.installed, false); assert.equal(existing.command, undefined);
    } finally { process.env.PATH = saved; }
  });
  if (['win32', 'darwin'].includes(process.platform)) check('ZCode desktop and CLI are discovered independently', () => {
    const desktop = api.getAdapter('zcode-desktop'), cli = api.getAdapter('zcode');
    assert.equal(desktop.category, 'desktop');
    assert.equal(cli.category, 'cli');
    assert.equal(desktop.detect().installed, false);
    const file = process.platform === 'win32' ? path.join(scratch, 'AppData', 'Local', 'Programs', 'ZCode', 'ZCode.exe') : path.join(scratch, 'Applications', 'ZCode.app');
    if (process.platform === 'win32') write(file);
    else {
      fs.mkdirSync(file, { recursive: true }); assert.equal(desktop.detect().installed, false);
      writeMacApp(file);
    }
    assert.equal(desktop.detect().command, file);
    assert.equal(cli.detect().installed, false);
    const shim = path.join(scratch, 'bin', process.platform === 'win32' ? 'zcode.cmd' : 'zcode');
    write(shim); fs.chmodSync(shim, 0o700);
    assert.equal(cli.detect().command, shim);
    assert.equal(desktop.detect().command, file);
  });
  for (const name of process.platform === 'win32' ? ['CodeBuddy CN', 'CodeBuddy'] : process.platform === 'darwin' ? ['CodeBuddy'] : []) check(`native ${process.platform} ${name} installation is detected`, () => {
    const candidate = process.platform === 'darwin' ? path.join(scratch, 'Applications', name + '.app')
      : path.join(scratch, 'AppData', 'Local', 'Programs', name, name + '.exe');
    if (process.platform === 'darwin') writeMacApp(candidate); else write(candidate);
    assert.equal(api.getAdapter('workbuddy').detect().command, candidate);
  });
  console.log(`\nClient platform paths: ${passed} checks passed. Path parameterization covers Windows/macOS/Linux; filesystem and shell checks ran on ${process.platform}.`);
} finally {
  for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert(path.basename(scratch).startsWith('aurora-client-platforms-'));
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir()));
  fs.rmSync(scratch, { recursive: true, force: true });
}
