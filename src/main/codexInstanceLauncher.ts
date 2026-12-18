import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { getDetectionContext } from '../core/agents/adapters.js';
import type { CodingDesktopDetection } from '../core/desktopDetection.js';
import { inspectDesktopAsync } from '../core/readOnlyJobs.js';
import type { prepareCodexInstance } from '../core/codexInstances.js';

type Prepared = ReturnType<typeof prepareCodexInstance>;
type Identity = Pick<Prepared, 'id' | 'userDataDir'>;
type Result = { ok: boolean; message: string };
const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const marker = (id: string) => '--yunqiao-codex-instance=' + id;
const alreadyOpen = '此实例已经打开。请先在该实例中退出，再重新打开以加载最新配置。';
const normalizedImage = (file: string) => path.win32.normalize(file).toLowerCase();
class LaunchError extends Error {}
const system32 = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

async function powershell(source: string, data: unknown, timeout = 20000, signal?: AbortSignal): Promise<string> {
  const input = Buffer.from(JSON.stringify(data)).toString('base64');
  const script = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$d = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}')) | ConvertFrom-Json
${source}`;
  const binary = path.win32.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await exec(binary, ['-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout, signal });
  return stdout.trim();
}

// Use only the registered execution alias for this exact main executable. App activation
// through Explorer uses the default environment and can route back to another open window.
const packageAliasScript = `
$rows = @(foreach ($p in @(Get-AppxPackage | Where-Object { $_.InstallLocation -and $d.exe.StartsWith($_.InstallLocation.TrimEnd('\\') + '\\', [StringComparison]::OrdinalIgnoreCase) })) {
  $manifest = Get-AppxPackageManifest -Package $p.PackageFullName
  foreach ($app in $manifest.Package.Applications.Application) {
    if (!$app.Executable -or [IO.Path]::GetFullPath((Join-Path $p.InstallLocation $app.Executable)) -ine $d.exe) { continue }
    foreach ($extension in $app.Extensions.Extension) {
      if ($extension.Category -ne 'windows.appExecutionAlias' -or ($extension.Executable -and [IO.Path]::GetFullPath((Join-Path $p.InstallLocation $extension.Executable)) -ine $d.exe)) { continue }
      foreach ($item in $extension.AppExecutionAlias.ExecutionAlias) {
        if ($item.Alias -match '^[a-z0-9._-]+[.]exe$') {
          [pscustomobject]@{ family=$p.PackageFamilyName; appId=$app.Id; alias=$item.Alias }
        }
      }
    }
  }
})
ConvertTo-Json -InputObject $rows -Compress
`;

function windowsAliasTarget(command: string): string | undefined {
  // libuv exposes an AppExecLink's registered executable via readlink. stat/exists
  // can follow the protected package entry and report an installed alias as missing.
  try {
    const target = fs.readlinkSync(command);
    if (path.win32.isAbsolute(target) && /^(?:ChatGPT(?: Beta)?|Codex)\.exe$/i.test(path.win32.basename(target))) return target;
  } catch { return undefined; }
}

function officialStoreAliases() {
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.win32.isAbsolute(local)) return [];
  const family = 'OpenAI.Codex_2p2nqsd0c76g0';
  const folder = path.win32.join(local, 'Microsoft', 'WindowsApps', family);
  // The alias directory is user writable. Only this system-protected installation
  // root qualifies for discovery without an AppX manifest lookup.
  const roots = new Set<string>();
  for (const programs of [process.env.ProgramW6432, process.env.ProgramFiles]) {
    if (!programs || !path.win32.isAbsolute(programs)) continue;
    try { roots.add(normalizedImage(fs.realpathSync.native(path.win32.join(programs, 'WindowsApps')))); } catch { /* An architecture-specific root may be absent. */ }
  }
  const aliases = [];
  for (const name of ['chatgpt-desktop.exe', 'codex.exe', 'codex-desktop.exe']) {
    const command = path.win32.join(folder, name);
    const target = windowsAliasTarget(command);
    // Do not trust an arbitrary executable from a user-writable alias folder.
    if (!target) continue;
    let real: string;
    try { real = fs.realpathSync.native(target); } catch { continue; }
    const packageDir = path.win32.dirname(path.win32.dirname(real));
    if (roots.has(normalizedImage(path.win32.dirname(packageDir))) &&
        /^OpenAI\.Codex_[\d.]+_(?:x64|x86|arm64|neutral)__2p2nqsd0c76g0$/i.test(path.win32.basename(packageDir))) aliases.push({ command, target: real });
  }
  return aliases;
}

async function detectDesktop(): Promise<CodingDesktopDetection> {
  const configured = getDetectionContext().exePath;
  if (!configured && process.platform === 'win32' && !process.env.AURORA_CLIENT_HOME) {
    // The official package-specific entry avoids a full AppX/registry/shortcut scan.
    for (const { target } of officialStoreAliases()) {
      const detected = await inspectDesktopAsync(target);
      if (detected.supportsCodexConfig) return detected;
    }
  }
  return inspectDesktopAsync(configured);
}

async function windowsCommand(executable: string): Promise<string> {
  if (!executable.split(/[\\/]/).some(segment => segment.toLowerCase() === 'windowsapps')) return executable;
  const official = officialStoreAliases().find(alias => normalizedImage(alias.target) === normalizedImage(executable));
  if (official) return official.command;
  const failure = new LaunchError('此商店安装的桌面执行别名不可用，请在 Windows 设置的“应用执行别名”中启用官方桌面程序，或重新安装客户端。');
  try {
    const aliases = JSON.parse(await powershell(packageAliasScript, { exe: executable }));
    const local = process.env.LOCALAPPDATA;
    if (!local || !path.win32.isAbsolute(local) || !Array.isArray(aliases)) throw failure;
    for (const { family, appId, alias } of aliases) {
      if (!/^[a-z0-9_.-]+$/i.test(family) || !/^[a-z0-9_.-]+$/i.test(appId) || !/^[a-z0-9_.-]+\.exe$/i.test(alias)) continue;
      const command = path.win32.join(local, 'Microsoft', 'WindowsApps', family, alias);
      const target = windowsAliasTarget(command);
      if (target && normalizedImage(target) === normalizedImage(executable)) return command;
    }
  } catch { /* Only registered aliases with matching native data can receive credentials. */ }
  throw failure;
}

async function resolveCommand(found: CodingDesktopDetection, platform: NodeJS.Platform): Promise<string> {
  if (!found.installed || !found.executable) throw new LaunchError('未找到 Codex 桌面版，请先安装，或在客户端设置中选择桌面主程序。');
  if (!found.supportsCodexConfig) throw new LaunchError('所选桌面版未检测到 Codex 编程能力，请选择 Codex 桌面版或支持编程的新版 ChatGPT。');
  const exe = fs.realpathSync.native(found.executable);
  if (exe === fs.realpathSync.native(process.execPath)) throw new LaunchError('请选择 Codex 桌面主程序。');
  if (platform === 'darwin') {
    if (!found.bundlePath || !/^(?:ChatGPT(?: Beta)?|Codex)\.app$/i.test(path.basename(found.bundlePath)) || !found.bundleId ||
      path.dirname(exe) !== path.join(fs.realpathSync.native(found.bundlePath), 'Contents', 'MacOS')) throw new LaunchError('未能确认 Codex 应用包的桌面主程序。');
    return exe;
  }
  if (!/^(?:ChatGPT(?: Beta)?|Codex)\.exe$/i.test(path.basename(exe))) throw new LaunchError('请选择 Codex 桌面主程序。');
  return windowsCommand(exe);
}

async function isRunning(id: string, platform: NodeJS.Platform): Promise<boolean> {
  const switchName = marker(id);
  if (platform === 'win32') {
    const result = await powershell(`
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$names = "SessionId=$session AND (Name='ChatGPT.exe' OR Name='ChatGPT Beta.exe' OR Name='Codex.exe')"
$pattern = '(?:^|[\\s"])' + [Regex]::Escape($d.marker) + '(?=$|[\\s"])'
foreach ($p in @(Get-CimInstance Win32_Process -Filter $names -Property SessionId,CommandLine)) {
  if ($p.SessionId -eq $session -and $p.CommandLine -match $pattern) { 'running'; exit }
}
'closed'`, { marker: switchName }, 60000);
    if (result === 'running') return true;
    if (result === 'closed') return false;
    throw new Error();
  }
  // The UUID marker survives toolbox restarts and version changes. pgrep emits only PIDs.
  try {
    await exec('/usr/bin/pgrep', ['-U', String(process.getuid!()), '-f', '(^|[[:space:]])' + switchName + '([[:space:]]|$)'], { timeout: 5000 });
    return true;
  } catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
}

const macWindowScript = `ObjC.import('Foundation'); ObjC.import('CoreGraphics');
function run(argv) {
  const pid = Number(argv[0]);
  var deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    // Include windows on other Spaces and inactive displays. No title, pixels or
    // accessibility data is needed; the owner PID, level and bounds identify a window.
    // CoreGraphics returns CFArrayRef as an opaque JXA Ref; bridge it explicitly
    // before accessing NSArray.count or NSDictionary rows.
    var windows = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(16, 0));
    var count = Number(windows.count);
    for (var j = 0; j < count; j++) {
      var row = windows.objectAtIndex(j);
      if (Number(ObjC.unwrap(row.objectForKey('kCGWindowOwnerPID'))) !== pid ||
          Number(ObjC.unwrap(row.objectForKey('kCGWindowLayer'))) !== 0) continue;
      var bounds = row.objectForKey('kCGWindowBounds');
      if (Number(ObjC.unwrap(bounds.objectForKey('Width'))) > 100 && Number(ObjC.unwrap(bounds.objectForKey('Height'))) > 100) return 'ready';
    }
    $.NSThread.sleepForTimeInterval(0.25);
  }
  return 'timeout';
}`;

async function waitForWindow(pid: number, platform: NodeJS.Platform, signal: AbortSignal): Promise<boolean> {
  if (platform === 'darwin') {
    const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', macWindowScript, String(pid)], { timeout: 110000, signal });
    return stdout.trim() === 'ready';
  }
  const source = `
$p = Get-Process -Id $d.pid -ErrorAction SilentlyContinue
if (!$p) { 'gone'; exit }
$null = $p.Handle
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($clock.ElapsedMilliseconds -lt 100000) {
  $p.Refresh()
  if ($p.HasExited) { 'gone'; exit }
  if ($p.MainWindowHandle -ne 0) { 'ready'; exit }
  Start-Sleep -Milliseconds 250
}
'timeout'`;
  return (await powershell(source, { pid }, 110000, signal)) === 'ready';
}

function nativeStart(command: string, args: string[], profile: Prepared) {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(?:ELECTRON_|CODEX_|OPENAI_|CHATGPT_|YUNQIAO_|VSCODE_|NODE_OPTIONS$|NODE_PATH$)/i.test(name)) env[name] = value;
  }
  Object.assign(env, profile.env, {
    CODEX_HOME: profile.codexHome, CODEX_SQLITE_HOME: profile.sqliteHome, CODEX_ELECTRON_USER_DATA_PATH: profile.userDataDir,
  });
  return spawn(command, args, { env, cwd: profile.codexHome, detached: true, shell: false, stdio: 'ignore', windowsHide: false });
}

export const nativeCodexInstanceRuntime = {
  platform: process.platform,
  detect: detectDesktop,
  command: resolveCommand,
  running: isRunning,
  start: nativeStart,
  window: waitForWindow,
};

/** Only the main process supplies the identity, configuration callback and optional test runtime. */
export async function launchCodexInstance(identity: Identity, prepare: () => Prepared, runtime = nativeCodexInstanceRuntime): Promise<Result> {
  try {
    if (!uuid.test(identity.id) || !path.isAbsolute(identity.userDataDir)) throw new LaunchError('实例标识无效。');
    if (!['win32', 'darwin'].includes(runtime.platform)) throw new LaunchError('桌面多开支持 Windows 和 macOS。');
    const command = await runtime.command(await runtime.detect(), runtime.platform);
    try {
      if (await runtime.running(identity.id, runtime.platform)) return { ok: false, message: alreadyOpen };
    } catch { throw new LaunchError('无法确认此实例是否已经打开，请检查客户端进程后重试。'); }
    const profile = prepare();
    if (profile.id !== identity.id || profile.userDataDir !== identity.userDataDir) throw new LaunchError('实例目录已变化，请重新打开实例列表。');
    const child = runtime.start(command, [marker(identity.id), '--user-data-dir=' + profile.userDataDir], profile);
    const controller = new AbortController();
    const exited = new Promise<false>(resolve => { child.once('error', () => resolve(false)); child.once('exit', () => resolve(false)); });
    try {
      const ready = child.pid && await Promise.race([exited, runtime.window(child.pid, runtime.platform, controller.signal)]);
      if (!ready || child.exitCode !== null || child.signalCode !== null) throw new LaunchError('未确认此实例的独立桌面窗口。请检查客户端是否已退出、仍在启动，或此版本是否限制多开。');
      return { ok: true, message: '已打开此实例的独立桌面窗口。' };
    } finally { controller.abort(); child.unref(); }
  } catch (error) {
    return { ok: false, message: error instanceof LaunchError ? error.message : '实例启动失败，请检查桌面程序、实例配置、供应商密钥和目录权限。' };
  }
}
