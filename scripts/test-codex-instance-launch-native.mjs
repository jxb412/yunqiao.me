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
const children = [];
const common = { absWorkingDir: repo, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' };
const cocoaFixture = process.argv[2] === '--cocoa-fixture';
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
  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(120, 120, 400, 250) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
  [window setTitle:@"Codex multi-instance test"]; [window center]; [window makeKeyAndOrderFront:nil];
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
  const runtime = { ...native, detect: async () => detected, start(...args) {
    const child = native.start(...args);
    children.push(child);
    console.log('Starting disposable window process', child.pid);
    return child;
  } };
  const profiles = ['窗口 A', '窗口 B'].map(name => {
    const root = path.join(temp, name), codexHome = path.join(root, 'codex'), sqliteHome = path.join(codexHome, 'sqlite');
    const userDataDir = path.join(root, 'desktop');
    fs.mkdirSync(sqliteHome, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nsqlite_home = ' + JSON.stringify(sqliteHome) + '\n');
    return { id: randomUUID(), codexHome, userDataDir, sqliteHome, env: {} };
  });
  const results = await Promise.all(profiles.map(profile => launchCodexInstance(profile, () => profile, runtime)));
  for (const result of results) console.log(result.message);
  for (const result of results) assert.ok(result.ok, result.message);
  console.log('Verified independent startup windows');
  assert.equal(children.length, 2);
  assert.notEqual(children[0].pid, children[1].pid);
  // Both actual, distinct PID-owned windows are still present concurrently.
  for (const child of children) assert.ok(await native.window(child.pid, process.platform, new AbortController().signal));
  for (const profile of profiles) {
    assert.ok(fs.existsSync(path.join(profile.userDataDir, 'Local State')) || fs.existsSync(path.join(profile.userDataDir, 'Default')));
    const until = Date.now() + 15000;
    while (Date.now() < until && !fs.readdirSync(profile.sqliteHome).length) await sleep(250);
    assert.ok(fs.readdirSync(profile.sqliteHome).length, 'Codex must write its private SQLite directory');
  }
  let preparedAgain = false;
  const repeated = await launchCodexInstance(profiles[0], () => { preparedAgain = true; return profiles[0]; }, runtime);
  assert.equal(repeated.ok, false); assert.match(repeated.message, /已经打开/); assert.equal(preparedAgain, false);
  console.log('PASS: two simultaneous native desktop windows with separate Chromium profiles and SQLite data; repeated launch preserves running configuration');
  console.log('Window process IDs:', ...children.map(child => child.pid));
} finally {
  // These are the retained handles returned by our own disposable launches.
  for (const child of children) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    child.ref();
    const stopped = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await stopped;
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
}
