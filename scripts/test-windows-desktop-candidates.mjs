import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { build } from 'esbuild';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-win-candidates-')));
const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'private fixture'); };
let checks = 0, sequence = 0;
const check = (label, fn) => { fn(); checks++; console.log('PASS ' + label); };
try {
  const output = path.join(scratch, 'candidates.cjs');
  await build({ entryPoints: ['src/core/windowsDesktopCandidates.ts'], outfile: output, platform: 'node', format: 'cjs', bundle: true, logLevel: 'silent' });
  const { windowsDesktopCandidates, windowsDesktopFileMetadata, windowsPowerShellPath } = createRequire(import.meta.url)(output);
  const fixture = () => { const home = path.join(scratch, `home-${++sequence}`); fs.mkdirSync(home); return { home, environment: { LOCALAPPDATA: path.join(home, 'Local') }, readHost: () => [] }; };
  check('Standard installations retain exact main executable candidates without CLI/runtime directories', () => {
    const f = fixture(), paths = windowsDesktopCandidates(f), root = f.environment.LOCALAPPDATA;
    assert(paths.includes(path.join(root, 'OpenAI', 'Codex', 'app', 'Codex.exe')));
    assert(paths.includes(path.join(root, 'Programs', 'ChatGPT Beta', 'ChatGPT.exe')));
    assert(!paths.some(file => /[\\/](?:bin|runtimes|\.vscode)[\\/]/.test(file)));
    assert.equal(paths.length, new Set(paths.map(file => file.toLowerCase())).size);
  });
  check('Store manifest executable paths support a nonstandard nested layout without guessing filenames', () => {
    const f = fixture(), root = path.join(f.home, 'Store', 'OpenAI.ChatGPT-Desktop');
    f.readHost = source => source === 'appx' ? [{ name: 'OpenAI.ChatGPT-Desktop', root, executables: ['client\\desktop\\ChatGPT.exe', 'support\\helper.exe'] }] : [];
    const paths = windowsDesktopCandidates(f); assert(paths.includes(path.join(root, 'client', 'desktop', 'ChatGPT.exe'))); assert(!paths.some(file => file.endsWith('helper.exe'))); assert(!paths.includes(path.join(root, 'ChatGPT.exe')));
  });
  check('Appx display versions are associated only with contained manifest desktop executables', () => {
    const f = fixture(), root = path.join(f.home, '已安装 Codex'), versions = new Map();
    f.readHost = source => source === 'appx' ? [{ name: 'OpenAI.Codex', root, version: '26.1120.6357.0',
      executables: ['app/ChatGPT.exe', '../outside/Codex.exe', 'app/resources/codex-command-runner.exe'] }] : [];
    windowsDesktopCandidates({ ...f, packageVersions: versions });
    assert.deepEqual([...versions], [[path.join(root, 'app', 'ChatGPT.exe').toLowerCase(), '26.1120.6357.0']]);
    assert.equal(windowsPowerShellPath(), path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  });
  check('Only relevant package identities and contained executable paths become candidates', () => {
    const f = fixture(), root = path.join(f.home, 'Store', 'ChatGPT');
    f.readHost = source => source === 'appx' ? [
      { name: 'Unrelated.OpenAI', root, executables: ['ChatGPT.exe'] },
      { name: 'OpenAI.ChatGPT', root, executables: ['..\\outside\\ChatGPT.exe', 'C:\\outside\\ChatGPT.exe', '\\outside\\ChatGPT.exe', 'app\\cmd.exe', 'app\\ChatGPT.exe\n'] },
      { name: 'ChatGPT', root, executables: ['verified\\ChatGPT.exe'] },
    ] : [];
    const paths = windowsDesktopCandidates(f).filter(file => file.startsWith(path.join(f.home, 'Store'))); assert.deepEqual(paths, [path.join(root, 'verified', 'ChatGPT.exe')]);
  });
  check('Appx discovery failure still permits verified registry and shortcut locations', () => {
    const f = fixture(), installed = path.join(f.home, 'Custom installation'), linked = path.join(f.home, 'Other installation', 'Codex.exe'), calls = [];
    let incomplete = false;
    f.onIncomplete = () => { incomplete = true; };
    f.readHost = source => { calls.push(source); if (source === 'appx') throw new Error('Appx unavailable'); return source === 'uninstall' ? [{ name: 'ChatGPT', root: installed }] : [{ name: 'Codex', target: linked }]; };
    const paths = windowsDesktopCandidates(f); assert.deepEqual(calls, ['appx', 'uninstall', 'shortcuts']); assert(incomplete); assert(paths.includes(path.join(installed, 'ChatGPT.exe'))); assert(paths.includes(linked));
  });
  check('An empty completed scan is distinct from an interrupted registration query', () => {
    const f = fixture(); let incomplete = false;
    f.onIncomplete = () => { incomplete = true; };
    windowsDesktopCandidates(f); assert.equal(incomplete, false);
    f.readHost = () => { throw new Error('system discovery unavailable'); };
    windowsDesktopCandidates(f); assert.equal(incomplete, true);
  });
  check('Registered application targets are considered before old version-directory leftovers', () => {
    const f = fixture(), old = path.join(f.environment.LOCALAPPDATA, 'Programs', 'ChatGPT', 'app-1.0.0', 'ChatGPT.exe'), current = path.join(f.home, 'Store', 'app', 'ChatGPT.exe');
    write(old); f.readHost = source => source === 'appx' ? [{ name: 'OpenAI.ChatGPT', root: path.join(f.home, 'Store'), executables: ['app\\ChatGPT.exe'] }] : [];
    const paths = windowsDesktopCandidates(f); assert(paths.indexOf(current) >= 0); assert(paths.indexOf(current) < paths.indexOf(old));
  });
  check('A registered executable takes priority over version folders in its own installation', () => {
    const f = fixture(), root = path.join(f.home, 'Registered installation');
    const old = path.join(root, 'app-1.0.0', 'ChatGPT.exe'), active = path.join(root, 'app-2.0.0', 'ChatGPT.exe'), staged = path.join(root, 'app-3.0.0', 'ChatGPT.exe');
    for (const file of [old, active, staged]) write(file);
    f.readHost = source => source === 'uninstall' ? [{ name: 'ChatGPT', root, icon: '"' + active + '",0' }] : [];
    assert.deepEqual(windowsDesktopCandidates(f).filter(file => fs.existsSync(file)), [active, staged, old]);
    write(path.join(root, 'Update.exe'));
    f.readHost = source => source === 'uninstall' ? [{ name: 'ChatGPT', root, icon: path.join(root, 'Update.exe') }]
      : source === 'shortcuts' ? [{ name: 'ChatGPT', target: old }] : [];
    assert.deepEqual(windowsDesktopCandidates(f).filter(file => fs.existsSync(file)), [old, staged, active]);
  });
  for (const registered of [false, true]) check('Newest usable version is selected in a ' + (registered ? 'registered' : 'default') + ' installation', () => {
    const f = fixture(), root = registered ? path.join(f.home, 'Custom') : path.join(f.environment.LOCALAPPDATA, 'Programs', 'ChatGPT');
    const versions = ['1.9.0', '1.10.0-beta.2', '1.10.0-beta.10', '1.10.0', '1.10.0.1'];
    const files = versions.map(version => path.join(root, 'app-' + version, 'ChatGPT.exe'));
    for (const file of files) write(file);
    for (let minor = 0; minor < 20; minor++) fs.mkdirSync(path.join(root, 'app-2.' + minor));
    if (registered) f.readHost = source => source === 'uninstall' ? [{ name: 'ChatGPT', root, icon: path.join(root, 'Update.exe') }] : [];
    assert.deepEqual(windowsDesktopCandidates(f).filter(file => fs.existsSync(file)), files.reverse());
  });
  check('A failed Store manifest marks the scan incomplete and preserves working packages and other sources', () => {
    const f = fixture(), versions = new Map(), current = path.join(f.home, 'Store', 'app', 'Codex.exe'), shortcut = path.join(f.home, 'Other', 'ChatGPT.exe');
    const failed = { name: 'OpenAI.ChatGPT', manifestUnavailable: true }, good = { name: 'OpenAI.Codex', root: path.join(f.home, 'Store'), executables: ['app/Codex.exe'], version: '1.2.3.4' };
    let incomplete = false;
    f.onIncomplete = () => { incomplete = true; };
    f.readHost = source => source === 'appx' ? [failed, good] : source === 'shortcuts' ? [{ name: 'ChatGPT', target: shortcut }] : [];
    const paths = windowsDesktopCandidates({ ...f, packageVersions: versions });
    assert(incomplete); assert(paths.includes(current)); assert(paths.includes(shortcut)); assert.equal(versions.get(current.toLowerCase()), '1.2.3.4');
    incomplete = false;
    f.readHost = source => source === 'appx' ? [failed] : [];
    windowsDesktopCandidates(f); assert(incomplete);
  });
  if (process.platform === 'win32') check('Windows PowerShell preserves healthy manifests when another registered package is unreadable', () => {
    const f = fixture(), goodRoot = path.join(f.home, '已安装 Store'), current = path.join(goodRoot, 'app', 'Codex.exe');
    write(current); delete f.readHost;
    const execute = childProcess.execFileSync;
    // Run the actual discovery script. Replace host inventories with private fixtures and an empty Start Menu.
    const fixtureCommands = [
      'function Get-AppxPackage { if ($env:YQ_TEST_BROKEN -eq "1") { [pscustomobject]@{Name="OpenAI.ChatGPT"} }; [pscustomobject]@{Name="OpenAI.Codex";InstallLocation=$env:YQ_TEST_STORE} }',
      'function Get-AppxPackageManifest($Package) { if ($Package.Name -eq "OpenAI.ChatGPT") { throw "fixture manifest unreadable" }; @{Package=@{Identity=@{Version="1.2.3.4"};Applications=@{Application=@(@{Executable="app\\Codex.exe"})}}} }',
      'function Get-ItemProperty($Path,$ErrorAction) {}',
      'function New-Object($TypeName,$ComObject) { if ($TypeName -eq "System.Collections.Queue") { return ,([System.Collections.Queue]::new()) } }',
    ].join('\n');
    let broken = false;
    const powershell = mock.method(childProcess, 'execFileSync', (file, args, options) => {
      assert.equal(file, windowsPowerShellPath()); assert.equal(args.at(-2), '-EncodedCommand');
      const script = fixtureCommands + '\n' + Buffer.from(args.at(-1), 'base64').toString('utf16le');
      return execute(file, [...args.slice(0, -1), Buffer.from(script, 'utf16le').toString('base64')], {
        ...options, env: { ...process.env, APPDATA: f.home, ProgramData: f.home, YQ_TEST_STORE: goodRoot, YQ_TEST_BROKEN: broken ? '1' : '0' },
      });
    });
    try {
      for (broken of [false, true]) {
        let incomplete = false;
        const versions = new Map();
        const paths = windowsDesktopCandidates({ ...f, packageVersions: versions, onIncomplete: () => { incomplete = true; } });
        assert(paths.includes(current)); assert.equal(versions.get(current.toLowerCase()), '1.2.3.4'); assert.equal(incomplete, broken);
      }
    } finally { powershell.mock.restore(); }
  });
  if (process.platform === 'win32') check('Windows reads the binary file version from a literal Unicode path with quotation marks', () => {
    const f = fixture(), copy = path.join(f.home, "O’Neil's ‘中文’ [x] &", 'ChatGPT.exe');
    fs.mkdirSync(path.dirname(copy)); fs.copyFileSync(windowsPowerShellPath(), copy);
    const result = windowsDesktopFileMetadata(copy);
    assert.match(result.version, /\d+\.\d+/); assert.equal(result.packageVersion, undefined);
  });
  check('Registry metadata never evaluates arguments and unrelated products are excluded', () => {
    const f = fixture(), executable = path.join(f.home, 'Custom folder', 'ChatGPT.exe');
    f.readHost = source => source === 'uninstall' ? [{ name: 'ChatGPT Desktop', icon: `"${executable}",0` }, { name: 'Other editor', root: path.join(f.home, 'unrelated') }, { name: 'Codex', icon: `${executable} --launch` }] : [];
    const paths = windowsDesktopCandidates(f); assert.equal(paths.filter(file => file === executable).length, 1); assert(!paths.some(file => file.includes('unrelated') || file.includes('--launch')));
  });
  check('Versioned installation directories are shallow, bounded, and limited to recognized app versions', () => {
    const f = fixture(), root = path.join(f.environment.LOCALAPPDATA, 'Programs', 'ChatGPT');
    write(path.join(root, 'app-1.2.3', 'ChatGPT.exe')); write(path.join(root, 'app-1.3.0-beta.1', 'ChatGPT.exe')); write(path.join(root, 'app-arbitrary', 'ChatGPT.exe')); write(path.join(root, 'bin', 'app-1.0.0', 'Codex.exe'));
    const paths = windowsDesktopCandidates(f); assert(paths.includes(path.join(root, 'app-1.2.3', 'ChatGPT.exe'))); assert(paths.includes(path.join(root, 'app-1.3.0-beta.1', 'ChatGPT.exe'))); assert(!paths.some(file => file.includes('app-arbitrary') || file.includes(path.join('bin', 'app-1.0.0'))));
    for (let index = 0; index < 30; index++) fs.mkdirSync(path.join(root, `app-2.0.${index}`));
    assert(windowsDesktopCandidates(f).filter(file => /[\\/]app-/.test(file)).length <= 16 * 3);
  });
  check('Linked version directories cannot import candidate paths from outside the installation', () => {
    const f = fixture(), root = path.join(f.environment.LOCALAPPDATA, 'Programs', 'ChatGPT'), outside = path.join(f.home, 'outside'); fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'app-1.2.3'), process.platform === 'win32' ? 'junction' : 'dir');
    assert(!windowsDesktopCandidates(f).some(file => file.includes('app-1.2.3')));
  });
  check('An isolated profile never reads host metadata or ambient installation roots', () => {
    const f = fixture(); f.isolated = true; f.environment = { LOCALAPPDATA: path.join(scratch, 'foreign'), ProgramFiles: path.join(scratch, 'foreign-programs') }; f.readHost = () => { throw new Error('Host must not be inspected'); };
    const paths = windowsDesktopCandidates(f); assert(paths.length); assert(paths.every(file => file.startsWith(f.home + path.sep))); assert(!paths.some(file => file.includes('foreign')));
  });
  check('Malformed source records and individual source errors leave standard candidates available', () => {
    const f = fixture(); f.readHost = source => { if (source !== 'appx') throw new Error('Unavailable'); return [null, 7, { name: 'ChatGPT', root: 'relative', executables: ['ChatGPT.exe'] }, { name: 'Codex', root: f.home, executables: 'Codex.exe' }]; };
    const paths = windowsDesktopCandidates(f); assert(paths.includes(path.join(f.environment.LOCALAPPDATA, 'Programs', 'ChatGPT', 'ChatGPT.exe'))); assert(!paths.includes(path.join(f.home, 'Codex.exe')));
  });
  console.log(`Windows desktop candidate discovery: ${checks} checks passed (isolated metadata/filesystem fixtures; no client launched)`);
} finally {
  assert.equal(fs.realpathSync(path.dirname(scratch)), fs.realpathSync(os.tmpdir())); assert(path.basename(scratch).startsWith('yunqiao-win-candidates-')); fs.rmSync(scratch, { recursive: true, force: true });
}
