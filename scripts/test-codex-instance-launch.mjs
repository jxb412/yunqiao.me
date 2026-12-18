import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-codex-launch-'));
const repo = path.resolve(import.meta.dirname, '..');
const bundle = path.join(root, 'launch.cjs');
const fake = { id: randomUUID(), codexHome: path.join(root, 'codex'), sqliteHome: path.join(root, 'codex', 'sqlite'),
  userDataDir: path.join(root, '工作区 " A'), env: { YUNQIAO_CODEX_INSTANCE_KEY_TEST: 'fixture-credential' } };
const desktop = path.join(root, 'ChatGPT.exe');
const mac = path.join(root, 'Codex.app'), macMain = path.join(mac, 'Contents', 'MacOS', 'Desktop Main');
fs.mkdirSync(fake.sqliteHome, { recursive: true });
fs.mkdirSync(path.dirname(macMain), { recursive: true });
fs.writeFileSync(desktop, 'fixture'); fs.writeFileSync(macMain, 'fixture');
try {
  await build({ entryPoints: [path.join(repo, 'src/main/codexInstanceLauncher.ts')], outfile: bundle, platform: 'node', bundle: true, format: 'cjs', logLevel: 'silent' });
  const { launchCodexInstance, nativeCodexInstanceRuntime: native } = createRequire(import.meta.url)(bundle);
  const withProfile = (runtime, prepare = () => fake) => launchCodexInstance(fake, prepare, runtime);
  for (const platform of ['win32', 'darwin']) {
    const executable = platform === 'win32' ? desktop : macMain;
    const detected = { installed: true, supportsCodexConfig: true, executable, bundlePath: mac, bundleId: 'fixture.desktop', evidence: ['fixture'] };
    const child = Object.assign(new EventEmitter(), { pid: 42, unref() {}, exitCode: null, signalCode: null });
    const calls = [];
    const runtime = { ...native, platform, detect: async () => detected, running: async () => false,
      window: async pid => { assert.equal(pid, child.pid); return true; }, start(command, args, profile) { calls.push({ command, args, profile }); return child; } };
    assert.equal((await withProfile(runtime)).ok, true);
    assert.deepEqual(calls[0], { command: fs.realpathSync.native(executable), args: ['--yunqiao-codex-instance=' + fake.id, '--user-data-dir=' + fake.userDataDir], profile: fake });
    let writes = 0;
    const prepare = () => { writes++; return fake; };
    assert.match((await withProfile({ ...runtime, running: async () => true }, prepare)).message, /已经打开/);
    assert.match((await withProfile({ ...runtime, running: async () => { throw new Error('private error'); } }, prepare)).message, /无法确认/);
    assert.match((await withProfile({ ...runtime, detect: async () => ({ ...detected, supportsCodexConfig: false }) }, prepare)).message, /编程能力/);
    assert.equal((await withProfile({ ...runtime, platform: 'linux' }, prepare)).ok, false);
    assert.equal(writes, 0); assert.equal(calls.length, 1);
    assert.equal((await withProfile({ ...runtime, window: async () => false })).ok, false);
    const exiting = { ...runtime, start() { setImmediate(() => child.emit('exit', 0)); return child; }, window: async () => new Promise(() => {}) };
    assert.equal((await withProfile(exiting)).ok, false);
  }
  // A real harmless child reports only comparisons, including the absence of inherited credentials.
  const environmentKeys = ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'ELECTRON_RUN_AS_NODE', 'OPENAI_API_KEY', 'YUNQIAO_CODEX_INSTANCE_KEY_OTHER', 'NODE_OPTIONS'];
  const saved = environmentKeys.map(key => process.env[key]);
  try {
    for (const key of environmentKeys) process.env[key] = 'parent-fixture';
    const output = path.join(root, 'verified.json');
    const script = `const env = process.env;
      const safe = !env.OPENAI_API_KEY && !env.ELECTRON_RUN_AS_NODE && !env.NODE_OPTIONS && !env.YUNQIAO_CODEX_INSTANCE_KEY_OTHER;
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify([safe, env.CODEX_HOME, env.CODEX_SQLITE_HOME, env.CODEX_ELECTRON_USER_DATA_PATH, env.YUNQIAO_CODEX_INSTANCE_KEY_TEST === 'fixture-credential']));`;
    const child = native.start(process.execPath, ['-e', script, output], fake);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), [true, fake.codexHome, fake.sqliteHome, fake.userDataDir, true]);
    for (const key of environmentKeys) assert.equal(process.env[key], 'parent-fixture');
  } finally {
    environmentKeys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
  }
  console.log('PASS: Windows/macOS target selection, Classic rejection, duplicate and uncertain launches, exact PID window checks, scoped child environment');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
