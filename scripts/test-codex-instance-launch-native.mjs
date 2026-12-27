// Opt-in test: launches two real, disposable Codex desktop windows without accounts or API keys.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

if (!['win32', 'darwin'].includes(process.platform)) {
  console.log('SKIP: real desktop window verification requires Windows or macOS');
  process.exit(0);
}
const repo = path.resolve(import.meta.dirname, '..');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-codex-windows-')));
const profiles = [];
let launchAttempted = false;
const common = { absWorkingDir: repo, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' };
const cocoaFixture = process.argv[2] === '--cocoa-fixture';
function fixtureProcesses(close = false) {
  const ids = profiles.map(profile => profile.id);
  if (!ids.length) return [];
  // Only children of this Node process with one of our freshly generated UUIDs qualify.
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$owner=${process.pid}
$ids=@('${ids.join("','")}')
$found=@(foreach($row in @(Get-CimInstance Win32_Process -Filter ("ParentProcessId="+$owner))) {
  if ($row.CommandLine -notmatch '--yunqiao-codex-instance=([a-f0-9-]{36})(?=$|[\\s"])' -or $ids -notcontains $Matches[1]) { continue }
  $p=Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
  if (!$p -or $p.HasExited) { continue }
  $null=$p.Handle
  $check=Get-CimInstance Win32_Process -Filter ("ProcessId="+$p.Id+" AND ParentProcessId="+$owner)
  if (!$check -or $check.CommandLine -cne $row.CommandLine -or $p.HasExited) { continue }
  [int]$p.Id
  ${close ? '$p.Kill(); $null=$p.WaitForExit(10000)' : ''}
})
ConvertTo-Json -InputObject $found -Compress`;
    const binary = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return JSON.parse(execFileSync(binary, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 120000, windowsHide: true }));
  }
  const result = [];
  for (const id of ids) {
    const args = ['-P', String(process.pid), '-f', '(^|[[:space:]])--yunqiao-codex-instance=' + id + '([[:space:]]|$)'];
    try {
      const pids = execFileSync('/usr/bin/pgrep', args, { encoding: 'utf8' }).trim();
      result.push(...pids.split(/\s+/).map(Number));
      if (close) execFileSync('/usr/bin/pkill', ['-TERM', ...args]);
    } catch (error) { if (error.status !== 1) throw error; }
  }
  return result;
}
function removeFixtureDirectory() {
  if (process.platform === 'win32') {
    // Codex installs bundled skills and Git marks the copied packfiles read-only.
    // Node 24's native recursive rm can return EPERM on their parent directory.
    const directories = [temp];
    while (directories.length) {
      const dir = directories.pop();
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, item.name);
        if (item.isDirectory() && !item.isSymbolicLink()) directories.push(file);
        else if (item.isFile() && !(fs.lstatSync(file).mode & 0o200)) fs.chmodSync(file, 0o600);
      }
    }
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
}
function buildCocoaFixture() {
  assert.equal(process.platform, 'darwin');
  const bundle = path.join(temp, 'Codex.app'), contents = path.join(bundle, 'Contents');
  const executable = path.join(contents, 'MacOS', 'Fixture Desktop');
  const resource = path.join(contents, 'Resources', 'app');
  fs.mkdirSync(path.dirname(executable), { recursive: true }); fs.mkdirSync(resource, { recursive: true });
  fs.writeFileSync(path.join(resource, 'package.json'), '{"main":"index.js"}');
  fs.writeFileSync(path.join(resource, 'index.js'), 'const home = process.env.CODEX_HOME, method = "thread/start";');
  fs.writeFileSync(path.join(contents, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Fixture Desktop</string><key>CFBundleIdentifier</key><string>io.yunqiao.fixture.codex-instance</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleName</key><string>Codex</string></dict></plist>');
  const source = path.join(temp, 'window.m');
  fs.writeFileSync(source, `#import <Cocoa/Cocoa.h>
int main(int argc, const char **argv) { @autoreleasepool {
  NSProcessInfo *info = NSProcessInfo.processInfo;
  NSDictionary *env = info.environment;
  NSString *desktop = env[@"CODEX_ELECTRON_USER_DATA_PATH"];
  NSString *home = env[@"CODEX_HOME"], *sqlite = env[@"CODEX_SQLITE_HOME"];
  if (![info.arguments containsObject:[@"--user-data-dir=" stringByAppendingString:desktop]] ||
      ![[NSFileManager defaultManager] fileExistsAtPath:[home stringByAppendingPathComponent:@"config.toml"]]) return 2;
  NSString *pid = [NSString stringWithFormat:@"%d", info.processIdentifier];
  if (![pid writeToFile:[desktop stringByAppendingPathComponent:@"Local State"] atomically:YES encoding:NSUTF8StringEncoding error:nil] ||
      ![pid writeToFile:[sqlite stringByAppendingPathComponent:@"fixture-pid"] atomically:YES encoding:NSUTF8StringEncoding error:nil]) return 3;
  NSApplication *app = [NSApplication sharedApplication];
  [app setActivationPolicy:NSApplicationActivationPolicyRegular];
  [app finishLaunching];
  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(120, 120, 400, 250) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
  [window setTitle:@"Codex multi-instance test"]; [window center]; [window makeKeyAndOrderFront:nil]; [window orderFrontRegardless];
  NSDictionary *observation = @{@"number": @(window.windowNumber), @"visible": @(window.visible), @"pid": @(info.processIdentifier)};
  [observation writeToFile:[sqlite stringByAppendingPathComponent:@"window.plist"] atomically:YES];
  [app activateIgnoringOtherApps:YES];
  [NSTimer scheduledTimerWithTimeInterval:180 repeats:NO block:^(NSTimer *timer) { [app terminate:nil]; }];
  [app run];
  return 0;
} }`);
  execFileSync('/usr/bin/clang', ['-fobjc-arc', '-framework', 'Cocoa', source, '-o', executable]);
  return bundle;
}
try {
  await Promise.all([
    build({ ...common, entryPoints: ['src/core/readOnlyWorker.ts'], outfile: path.join(temp, 'read-only-worker.cjs') }),
    build({ ...common, stdin: { contents: "export * from './src/main/codexInstanceLauncher.ts'; export { configureDesktopPath } from './src/core/agents/adapters.ts';", resolveDir: repo, loader: 'ts' }, outfile: path.join(temp, 'api.cjs') }),
  ]);
  const { launchCodexInstance, nativeCodexInstanceRuntime: native, configureDesktopPath } = createRequire(import.meta.url)(path.join(temp, 'api.cjs'));
  if (cocoaFixture) configureDesktopPath(buildCocoaFixture());
  else if (process.argv[2]) configureDesktopPath(path.resolve(process.argv[2]));
  const detected = await native.detect();
  assert.ok(detected.installed && detected.supportsCodexConfig, 'Install Codex desktop or pass its verified .exe / .app path');
  console.log('Detected desktop main executable:', detected.executable);
  for (const name of ['窗口 A', '窗口 B']) {
    const root = path.join(temp, name), codexHome = path.join(root, 'codex'), sqliteHome = path.join(codexHome, 'sqlite');
    const userDataDir = path.join(root, 'desktop');
    fs.mkdirSync(sqliteHome, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nsqlite_home = ' + JSON.stringify(sqliteHome) + '\n');
    // Desktop can start background Git clones for optional extensions. These may
    // outlive the two test windows and lock their disposable profiles on Windows.
    // Limit Git to local files and avoid consulting the user's Git configuration.
    const env = process.platform === 'win32' ? {
      GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
      GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
    } : {};
    profiles.push({ id: randomUUID(), codexHome, userDataDir, sqliteHome, env });
  }
  const results = await Promise.all(profiles.map(profile => launchCodexInstance(profile, () => { launchAttempted = true; return profile; })));
  for (const result of results) console.log(result.message);
  if (cocoaFixture && results.some(result => !result.ok)) {
    const pids = fixtureProcesses();
    for (const profile of profiles) {
      const report = path.join(profile.sqliteHome, 'window.plist');
      console.log('Fixture AppKit window:', fs.existsSync(report) ? fs.readFileSync(report, 'utf8').slice(0, 650) : 'did not reach AppKit window creation');
    }
    const diagnostic = `ObjC.import('CoreGraphics');
function run(argv) {
  var pids = JSON.parse(argv[0]), output = {};
  [16, 17].forEach(function(option) {
    var data = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(option, 0)));
    output[option] = data.filter(function(w) { return pids.indexOf(w.kCGWindowOwnerPID) >= 0; })
      .map(function(w) { return {pid: w.kCGWindowOwnerPID, layer: w.kCGWindowLayer, bounds: w.kCGWindowBounds}; });
  });
  return JSON.stringify(output);
}`;
    try { console.log('Cocoa fixture windows:', pids, execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', diagnostic, JSON.stringify(pids)], { encoding: 'utf8', timeout: 5000 }).trim()); }
    catch (error) { console.log('Cocoa fixture window probe:', String(error.stderr || error.message).slice(0, 1200)); }
  }
  for (const result of results) assert.ok(result.ok, result.message);
  console.log('Verified independent startup windows');
  const pids = fixtureProcesses();
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  // Both actual, distinct PID-owned windows are still present concurrently.
  for (const pid of pids) assert.ok(await native.window(pid, process.platform, new AbortController().signal));
  for (const profile of profiles) {
    assert.ok(fs.existsSync(path.join(profile.userDataDir, 'Local State')) || fs.existsSync(path.join(profile.userDataDir, 'Default')));
    const until = Date.now() + 15000;
    while (Date.now() < until && !fs.readdirSync(profile.sqliteHome).length) await sleep(250);
    assert.ok(fs.readdirSync(profile.sqliteHome).length, 'Codex must write its private SQLite directory');
  }
  let preparedAgain = false;
  const repeated = await launchCodexInstance(profiles[0], () => { preparedAgain = true; return profiles[0]; });
  assert.equal(repeated.ok, false); assert.match(repeated.message, /已经打开/); assert.equal(preparedAgain, false);
  console.log('PASS: two simultaneous native desktop windows with separate Chromium profiles and SQLite data; repeated launch preserves running configuration');
  console.log('Window process IDs:', ...pids);
} finally {
  if (launchAttempted) {
    fixtureProcesses(true);
    const deadline = Date.now() + 15000;
    let remaining = fixtureProcesses();
    while (remaining.length && Date.now() < deadline) { await sleep(100); remaining = fixtureProcesses(); }
    assert.equal(remaining.length, 0, 'Timed out waiting for disposable windows to close');
  }
  removeFixtureDirectory();
}
