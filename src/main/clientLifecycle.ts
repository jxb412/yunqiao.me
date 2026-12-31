import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { getAdapter, type AgentDetection } from '../core/agents/adapters.js';
import { additionalDesktops, isEditorExtension } from '../core/manualClientDetection.js';
import { copilotCliPaths } from '../core/agents/copilotCli.js';
import { geminiCliHome } from '../core/clientPaths.js';
import { createMacClientLifecycle, MacLifecycleError } from './clientLifecycleMac.js';

export type ClientKind = 'desktop' | 'cli' | 'service';
export interface ClientLifecycleInfo { ok: true; agentId: string; kind: ClientKind; installed: boolean; supported: boolean; message: string }
export interface ClientLifecycleResult { ok: boolean; agentId: string; kind: ClientKind; operation: 'restarted' | 'started' | 'opened-terminal' | 'unsupported' | 'failed'; message: string }
export interface ClientTarget { agentId: string; kind: ClientKind; executable: string; identity: string; aumid?: string; bundlePath?: string; bundleId?: string }
export interface ClientProcess { pid: number; executable: string; started: string; ownerSid: string; sessionId: number; hasWindow: boolean; protected?: boolean }
/** Trusted launch plan, constructed only in the main process. */
export interface ClientLoginLaunch { args: readonly string[]; unset: readonly string[] }
export interface ClientLifecycleRuntime {
  platform: NodeJS.Platform;
  home(): string;
  detect(agentId: string): AgentDetection;
  resolveTarget(agentId: string, detected: AgentDetection): Promise<ClientTarget | null>;
  validateTarget(target: ClientTarget): boolean;
  listProcesses(target: ClientTarget): Promise<{ processes: ClientProcess[]; uncertain: boolean }>;
  closeProcess(target: ClientTarget, process: ClientProcess): Promise<'requested' | 'gone' | 'blocked' | 'changed'>;
  startDesktop(target: ClientTarget, login?: ClientLoginLaunch): Promise<void>;
  openTerminal(target: ClientTarget, workingDirectory: string, login?: ClientLoginLaunch): Promise<void>;
  now(): number;
  delay(milliseconds: number): Promise<void>;
}

const clients: Record<string, { kind: ClientKind; name: string; binaries: string[]; packagePattern?: string }> = {
  'claude-code': { kind: 'cli', name: 'Claude Code', binaries: ['claude'] },
  'codex-cli': { kind: 'cli', name: 'Codex CLI', binaries: ['codex'] },
  'gemini-cli': { kind: 'cli', name: 'Gemini CLI', binaries: ['gemini'] },
  'copilot-cli': { kind: 'cli', name: 'GitHub Copilot CLI', binaries: ['copilot'] },
  ...Object.fromEntries(Object.entries(additionalDesktops).map(([id, { name, binaries }]) => [id, { kind: 'desktop', name, binaries }])),
  'vscode-copilot': { kind: 'desktop', name: 'VS Code GitHub Copilot', binaries: [] },
  'jetbrains-ai': { kind: 'desktop', name: 'JetBrains AI Assistant', binaries: [] },
  cline: { kind: 'desktop', name: 'Cline', binaries: [] },
  'qwen-code': { kind: 'cli', name: 'Qwen Code', binaries: ['qwen'] },
  'kimi-code': { kind: 'cli', name: 'Kimi Code', binaries: ['kimi'] },
  opencode: { kind: 'cli', name: 'OpenCode', binaries: ['opencode'] },
  zcode: { kind: 'cli', name: 'ZCode CLI', binaries: ['zcode'] },
  'zcode-desktop': { kind: 'desktop', name: 'ZCode 桌面版', binaries: ['ZCode'], packagePattern: 'ZCode' },
  'chatgpt-desktop': { kind: 'desktop', name: 'ChatGPT / Codex 桌面版', binaries: ['ChatGPT', 'ChatGPT Beta', 'Codex'], packagePattern: 'OpenAI|ChatGPT|Codex' },
  'claude-desktop': { kind: 'desktop', name: 'Claude 桌面版', binaries: ['Claude'], packagePattern: 'Anthropic|Claude' },
  workbuddy: { kind: 'desktop', name: 'WorkBuddy / CodeBuddy', binaries: ['WorkBuddy', 'CodeBuddy', 'CodeBuddy CN'], packagePattern: 'WorkBuddy|CodeBuddy' },
  antigravity: { kind: 'desktop', name: 'Antigravity', binaries: ['Antigravity'], packagePattern: 'Antigravity' },
  deepseek: { kind: 'service', name: 'DeepSeek API', binaries: [] },
};
class LifecycleError extends Error {}
function selected(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'agentId') || Reflect.ownKeys(payload).length !== 1) throw new Error('客户端操作参数无效');
  const id = (payload as { agentId?: unknown }).agentId;
  if (typeof id !== 'string' || !Object.hasOwn(clients, id === 'codex-desktop' ? 'chatgpt-desktop' : id)) throw new Error('不支持的客户端标识');
  return id === 'codex-desktop' ? 'chatgpt-desktop' : id;
}
const normalized = (value: string) => path.win32.normalize(value.replace(/^\\\\\?\\/, '')).toLowerCase();
function canonical(file: string): string { return fs.realpathSync.native(file); }
function fileIdentity(file: string): string {
  const stats = fs.statSync(file);
  if (!stats.isFile()) throw new LifecycleError('检测到的客户端路径不是可执行文件，请重新安装或检查程序路径');
  return `${normalized(canonical(file))}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}
function powershell(): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  if (!path.win32.isAbsolute(root) || /[\x00-\x1f]/.test(root)) throw new LifecycleError('无法确定 Windows 系统目录');
  const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.statSync(executable).isFile()) throw new LifecycleError('Windows PowerShell 不可用');
  return executable;
}
function encoded(source: string): string { return Buffer.from(source, 'utf16le').toString('base64'); }
function input(value: unknown): string { return `$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}')) | ConvertFrom-Json\n`; }
const windowsPowerShellTimeoutMs = 45000;
function childEnvironment(login?: ClientLoginLaunch): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    // Windows environment variable names are case insensitive.
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE' || login?.unset.includes(key.toUpperCase())) delete env[key];
  }
  return env;
}
function script(source: string, data: unknown, login?: ClientLoginLaunch): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded("$ErrorActionPreference='Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\n" + input(data) + source)],
      { windowsHide: true, timeout: windowsPowerShellTimeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', env: login && childEnvironment(login) }, (error, stdout) => {
        if (error) { reject(new LifecycleError('无法安全读取或操作客户端进程，请手动退出后重试')); return; }
        try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())); } catch { reject(new LifecycleError('系统返回的客户端信息不完整，请手动退出后重试')); }
      });
  });
}
function detached(executable: string, args: string[], cwd?: string, login?: ClientLoginLaunch): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = childEnvironment(login);
    const child = spawn(executable, args, { shell: false, detached: true, stdio: 'ignore', windowsHide: false, cwd, env });
    child.once('error', () => reject(new LifecycleError('客户端启动失败，请检查安装是否完整或手动打开')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// A libuv detached process has no interactive console. In particular, Windows
// PowerShell can exit successfully before executing its command when stdio is
// ignored. Let Windows create the console, then require the new shell itself to
// acknowledge usable terminal handles; the helper's spawn event proves neither.
const openTerminalScript = `
$terminal = Start-Process -FilePath $inputData.shell -ArgumentList @('-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand', [string]$inputData.command) -WorkingDirectory $inputData.workingDirectory -WindowStyle Normal -PassThru
@{ pid = $terminal.Id } | ConvertTo-Json -Compress
`;
const terminalReadyScript = `
$ErrorActionPreference = 'Stop'
try {
  if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { throw 'Terminal handles are redirected' }
  Set-Location -LiteralPath $inputData.workingDirectory
  if ($inputData.codexHome) { $env:CODEX_HOME = $inputData.codexHome }
  if ($inputData.claudeHome) { $env:CLAUDE_CONFIG_DIR = $inputData.claudeHome }
  if ($inputData.copilotHome) { $env:COPILOT_HOME = $inputData.copilotHome; $env:COPILOT_PROVIDERS_CONFIG = $inputData.copilotProviders }
  if ($inputData.geminiHome) { $env:GEMINI_CLI_HOME = $inputData.geminiHome }
  if (!(Test-Path -LiteralPath $inputData.executable -PathType Leaf)) { throw 'Client executable is unavailable' }
  $reply = @{ nonce = $inputData.nonce; pid = $PID; ready = $true } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($inputData.reply, $reply, (New-Object Text.UTF8Encoding($false)))
} catch {
  try { [IO.File]::WriteAllText($inputData.reply, (@{ nonce = $inputData.nonce; pid = $PID; ready = $false } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false))) } catch { }
  Write-Host 'The client was not started. Please open a new terminal and try again.' -ForegroundColor Red
  return
}
if ($inputData.loginArgs) {
  $clientArgs = @($inputData.loginArgs)
  & $inputData.executable @clientArgs
} else {
  & $inputData.executable
}
`;

async function openWindowsTerminal(target: ClientTarget, workingDirectory: string, login?: ClientLoginLaunch): Promise<void> {
  if (!path.win32.isAbsolute(workingDirectory) || /[\x00-\x1f\x7f]/.test(workingDirectory)) throw new LifecycleError('终端工作目录无效，请重新检查客户端配置');
  try { if (!fs.statSync(workingDirectory).isDirectory()) throw new Error(); }
  catch { throw new LifecycleError('终端工作目录不存在，请重新检查客户端配置'); }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yunqiao-terminal-'));
  const reply = path.join(directory, 'ready.json'), nonce = randomBytes(24).toString('hex');
  try {
    const isolated = process.env.AURORA_CLIENT_HOME;
    const paths = target.agentId === 'copilot-cli' ? copilotCliPaths(isolated || os.homedir(), isolated ? {} : process.env) : undefined;
    const geminiHome = target.agentId === 'gemini-cli' ? geminiCliHome(isolated || os.homedir(), isolated ? undefined : process.env.GEMINI_CLI_HOME) : undefined;
    const codexHome = isolated && target.agentId === 'codex-cli' ? path.join(isolated, '.codex') : undefined;
    const claudeHome = isolated && target.agentId === 'claude-code' ? path.join(isolated, '.claude') : undefined;
    const source = input({ executable: target.executable, workingDirectory, reply, nonce, loginArgs: login?.args, codexHome, claudeHome, geminiHome, ...(paths ? { copilotHome: path.dirname(paths[1]), copilotProviders: paths[0] } : {}) }) + terminalReadyScript;
    let started: { pid?: number };
    try { started = await script(openTerminalScript, { shell: powershell(), command: encoded(source), workingDirectory }, login); }
    catch { throw new LifecycleError('Windows 未能打开交互终端，请从开始菜单打开终端后重试'); }
    if (!Number.isInteger(started?.pid) || started.pid! <= 0) throw new LifecycleError('Windows 未确认新终端进程，请检查终端窗口后重试');
    // A new interactive PowerShell can take as long to initialize as the launcher.
    const deadline = Date.now() + windowsPowerShellTimeoutMs;
    while (Date.now() < deadline) {
      let response: { nonce?: string; pid?: number; ready?: boolean } | undefined;
      try {
        const stat = fs.lstatSync(reply);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4096) response = JSON.parse(fs.readFileSync(reply, 'utf8'));
      } catch { /* A write may still be in progress. */ }
      if (response?.nonce === nonce && response.pid === started.pid) {
        if (response.ready === true) return;
        if (response.ready === false) throw new LifecycleError('新终端未能建立交互环境，客户端尚未启动，请手动打开终端后重试');
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new LifecycleError('未收到新终端的启动确认，请检查是否有终端窗口或系统拦截提示，再重新尝试');
  } finally {
    // Remove only this launch's acknowledgement; never recurse over temp paths.
    try { fs.unlinkSync(reply); } catch { }
    try { fs.rmdirSync(directory); } catch { }
  }
}

const resolveDesktopScript = `
$candidate = [string]$inputData.candidate
$shortcutAumid = ''
if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) {
  $queue = New-Object 'Collections.Generic.Queue[string]'; $visited = 0
  foreach ($root in @($inputData.startMenuRoots)) { if (Test-Path -LiteralPath $root -PathType Container) { $queue.Enqueue($root) } }
  while ($queue.Count -gt 0 -and $visited -lt 512) {
    $directory = $queue.Dequeue(); $visited++
    $rootInfo = Get-Item -LiteralPath $directory -ErrorAction SilentlyContinue
    if (!$rootInfo -or ($rootInfo.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    foreach ($entry in @(Get-ChildItem -LiteralPath $directory -Force -ErrorAction SilentlyContinue | Select-Object -First 2048)) {
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      if ($entry.PSIsContainer) { $queue.Enqueue($entry.FullName); continue }
      if ($entry.Extension -ieq '.lnk' -and $inputData.shortcutNames -contains $entry.BaseName) { $candidate = $entry.FullName; break }
    }
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { break }
  }
}
if ($candidate -and [IO.Path]::GetExtension($candidate) -ieq '.lnk' -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
  $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($candidate)
  if ($shortcut.Arguments) { @{ unsupported = 'shortcut-arguments' } | ConvertTo-Json -Compress; exit }
  $folder = (New-Object -ComObject Shell.Application).Namespace([IO.Path]::GetDirectoryName($candidate))
  if ($folder) { $entry = $folder.ParseName([IO.Path]::GetFileName($candidate)); if ($entry) { $shortcutAumid = [string]$entry.ExtendedProperty('System.AppUserModel.ID') } }
  $candidate = [string]$shortcut.TargetPath
}
$applications = @()
$packages = @()
if (!$inputData.isolated) { $packages = @(Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $inputData.packagePattern }) }
foreach ($package in $packages) {
  try {
    $manifest = Get-AppxPackageManifest -Package $package.PackageFullName -ErrorAction Stop
    foreach ($application in @($manifest.Package.Applications.Application)) {
      $relative = [string]$application.Executable
      if (!$relative -or [IO.Path]::IsPathRooted($relative)) { continue }
      $exe = [IO.Path]::GetFullPath((Join-Path $package.InstallLocation $relative))
      if (!$exe.StartsWith($package.InstallLocation.TrimEnd('\\') + '\\', [StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($inputData.names -notcontains [IO.Path]::GetFileName($exe)) { continue }
      if (Test-Path -LiteralPath $exe -PathType Leaf) { $applications += @{ executable = $exe; aumid = ($package.PackageFamilyName + '!' + [string]$application.Id) } }
    }
  } catch { }
}
$matchingApplications = @($applications | Where-Object { ($candidate -and $_.executable -ieq $candidate) -or ($shortcutAumid -and $_.aumid -eq $shortcutAumid) })
if ($matchingApplications.Count -gt 1) { @{ unsupported = 'ambiguous-appx' } | ConvertTo-Json -Compress; exit }
if ($matchingApplications.Count -eq 1) { $matchingApplications[0] | ConvertTo-Json -Compress; exit }
if ($candidate -and $candidate -ieq $inputData.claudeLauncher) {
  # Squirrel's stable launcher exits after opening the versioned Claude executable.
  $launcher = Get-Item -LiteralPath $candidate
  $version = $launcher.VersionInfo.ProductVersion
  if ($version -match '^[0-9]+(?:[.][0-9]+){2,3}$') {
    $directory = Get-Item -LiteralPath (Join-Path $launcher.DirectoryName ('app-' + $version)) -ErrorAction SilentlyContinue
    if ($directory -and $directory.PSIsContainer -and !(($launcher.Attributes -bor $launcher.Directory.Attributes -bor $directory.Attributes) -band [IO.FileAttributes]::ReparsePoint)) {
      $main = Get-Item -LiteralPath (Join-Path $directory.FullName 'claude.exe') -ErrorAction SilentlyContinue
      if ($main -and !$main.PSIsContainer -and !($main.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $main.VersionInfo.ProductVersion -eq $version) {
        @{ executable = $main.FullName } | ConvertTo-Json -Compress; exit
      }
    }
  }
  @{ unsupported = 'claude-version' } | ConvertTo-Json -Compress; exit
}
if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and [IO.Path]::GetExtension($candidate) -ieq '.exe' -and $candidate -notmatch '\\\\WindowsApps\\\\') {
  @{ executable = $candidate } | ConvertTo-Json -Compress; exit
}
if ($applications.Count -gt 1) { @{ unsupported = 'ambiguous-appx' } | ConvertTo-Json -Compress; exit }
if ($applications.Count -eq 1) { $applications[0] | ConvertTo-Json -Compress; exit }
foreach ($fallback in @($inputData.fallbacks)) { if (Test-Path -LiteralPath $fallback -PathType Leaf) { @{ executable = $fallback } | ConvertTo-Json -Compress; exit } }
@{ missing = $true } | ConvertTo-Json -Compress
`;
const processContextScript = `
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$currentSession = [Diagnostics.Process]::GetCurrentProcess().SessionId
$parents = @{}
foreach ($row in @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId -ErrorAction Stop)) {
  $parents[[int]$row.ProcessId] = [int]$row.ParentProcessId
}
$protectedIds = @{}; $ancestorId = [Diagnostics.Process]::GetCurrentProcess().Id
for ($depth = 0; $depth -lt 64 -and $ancestorId -gt 0 -and !$protectedIds.ContainsKey($ancestorId); $depth++) {
  $protectedIds[$ancestorId] = $true
  if (!$parents.ContainsKey($ancestorId)) { break }; $ancestorId = $parents[$ancestorId]
}
`;
/** Keep command lines private to the Windows helper. Compare only the exact default
 * Electron directories for this installation, including packaged profile redirection. */
function windowsProfileScope(target: ClientTarget) {
  if (target.agentId !== 'chatgpt-desktop') return { excludeCodexInstances: false };
  const isolated = process.env.AURORA_CLIENT_HOME;
  const roaming = isolated ? path.join(isolated, 'AppData', 'Roaming') : process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const local = isolated ? path.join(isolated, 'AppData', 'Local') : process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const family = target.aumid?.split('!')[0];
  const roots = [roaming];
  if (family && /^[a-z0-9._-]+$/i.test(family)) roots.push(path.join(local, 'Packages', family, 'LocalCache', 'Roaming'));
  return { excludeCodexInstances: true, roots, product: path.basename(target.executable, path.extname(target.executable)) };
}

const codexProfilesScript = String.raw`
function Test-IndependentCodexProfile([string]$line) {
  if ($line -match '(?:^|[\s"])--yunqiao-codex-instance=[a-f0-9-]{36}(?:$|[\s"])') { return $true }
  if ($line -notmatch 'user-data-dir') { return $false }
  # Handle quoted switches and values using the native Windows argument parser.
  if (!('YunQiaoProfile' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class YunQiaoProfile {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int count);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder buffer, uint length, uint flags);
  public static string[] Parse(string line) {
    int count;
    IntPtr data = CommandLineToArgvW(line, out count);
    if (data == IntPtr.Zero) throw new InvalidOperationException();
    try {
      var args = new string[count];
      for (int i=0; i<count; i++) args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, i * IntPtr.Size));
      return args;
    } finally { LocalFree(data); }
  }
  public static string Resolve(string path) {
    using (var file = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (file.IsInvalid) return null;
      var buf = new StringBuilder(32768);
      uint n = GetFinalPathNameByHandleW(file, buf, (uint)buf.Capacity, 0);
      return n > 0 && n < buf.Capacity ? buf.ToString() : null;
    }
  }
}
'@
  }
  $argv = [YunQiaoProfile]::Parse($line)
  for ($i = 1; $i -lt $argv.Length; $i++) {
    if ($argv[$i] -ieq '--user-data-dir') { $i++; $dir = $argv[$i] }
    elseif ($argv[$i].StartsWith('--user-data-dir=', [StringComparison]::OrdinalIgnoreCase)) { $dir = $argv[$i].Substring(16) }
    else { continue }
    if (!$dir -or $dir -notmatch '^[a-z]:[\\/]') { return $true }
    try { $dir = [IO.Path]::GetFullPath($dir).TrimEnd('\') } catch { return $true }
    $defaults = @(foreach ($root in $inputData.roots) {
      Join-Path $root 'Codex'
      Join-Path $root 'Codex\web\Codex'
      if ($inputData.product -match '^ChatGPT( Beta)?$') { Join-Path $root $inputData.product }
    })
    if ($defaults -contains $dir) { continue }
    # Local aliases (junctions and short paths) must resolve to precisely the same directory.
    $resolved = [YunQiaoProfile]::Resolve($dir)
    if (!$resolved -or !($defaults | Where-Object { [YunQiaoProfile]::Resolve($_) -eq $resolved })) { return $true }
  }
  return $false
}
`;
const listProcessesScript = processContextScript + codexProfilesScript + `
$items = @(); $uncertain = $false
$query = 'Name=''' + ([IO.Path]::GetFileName($inputData.executable)).Replace("'", "''") + ''''
$properties = @('ProcessId','Name','SessionId','ExecutablePath')
if ($inputData.excludeCodexInstances) { $properties += 'CommandLine' }
$rows = @(Get-CimInstance Win32_Process -Filter $query -Property $properties)
$instances = @{}
if ($inputData.excludeCodexInstances) {
  foreach ($row in $rows) {
    if ($row.SessionId -eq $currentSession -and (Test-IndependentCodexProfile $row.CommandLine)) {
      $instances[[int]$row.ProcessId] = $true
    }
  }
}
foreach ($row in $rows) {
  if ($row.SessionId -ne $currentSession) { continue }
  # Electron helpers share the binary and may not repeat the main process arguments.
  if ($instances.Count) {
    $ancestor = [int]$row.ProcessId
    for ($depth = 0; $depth -lt 64 -and $ancestor -gt 0 -and !$instances.ContainsKey($ancestor); $depth++) {
      if (!$parents.ContainsKey($ancestor)) { break }; $ancestor = $parents[$ancestor]
    }
    if ($instances.ContainsKey($ancestor)) { continue }
  }
  try {
    $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid -ErrorAction Stop
    if ($owner.ReturnValue -ne 0) { throw 'Owner unavailable' }
    if ($owner.Sid -ne $currentSid) { continue }
    if ($inputData.excludeCodexInstances -and !$row.CommandLine) { throw 'Instance identity unavailable' }
    $process = Get-Process -Id $row.ProcessId -ErrorAction Stop
    $null = $process.Handle
    if (!$process.Path) { throw 'Path unavailable' }
    $items += @{ pid = [int]$row.ProcessId; executable = [string]$process.Path; started = $process.StartTime.ToUniversalTime().Ticks.ToString(); ownerSid = [string]$owner.Sid; sessionId = [int]$process.SessionId; hasWindow = ($process.MainWindowHandle -ne 0); protected = $protectedIds.ContainsKey([int]$row.ProcessId) }
  } catch {
    if (Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue) {
      if ($row.ExecutablePath) { $items += @{ pathOnly = [string]$row.ExecutablePath } }
      else { $uncertain = $true }
    }
  }
}
@{ processes = @($items); uncertain = $uncertain } | ConvertTo-Json -Depth 4 -Compress
`;
const closeProcessScript = processContextScript + codexProfilesScript + `
$expected = $inputData.process
$process = Get-Process -Id ([int]$expected.pid) -ErrorAction SilentlyContinue
if (!$process) { @{ result = 'gone' } | ConvertTo-Json -Compress; exit }
try {
# Retain this process handle through identity checks and termination; never kill by image name or a newly looked-up PID.
$null = $process.Handle
if ($process.HasExited) { @{ result = 'gone' } | ConvertTo-Json -Compress; exit }
$row = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$expected.pid) -Property ProcessId,SessionId,CommandLine -ErrorAction Stop
if (!$row) { @{ result = 'gone' } | ConvertTo-Json -Compress; exit }
if ($inputData.excludeCodexInstances -and (!$row.CommandLine -or (Test-IndependentCodexProfile $row.CommandLine))) {
  @{ result = 'changed' } | ConvertTo-Json -Compress; exit
}
$owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid -ErrorAction Stop
if ($protectedIds.ContainsKey([int]$expected.pid) -or $owner.ReturnValue -ne 0 -or $owner.Sid -ne $currentSid -or $owner.Sid -ne $expected.ownerSid -or $process.SessionId -ne $currentSession -or $process.SessionId -ne $expected.sessionId -or $process.StartTime.ToUniversalTime().Ticks.ToString() -ne $expected.started -or $process.Path -ine $expected.executable) {
  @{ result = 'changed' } | ConvertTo-Json -Compress; exit
}
$process.Kill()
@{ result = 'requested' } | ConvertTo-Json -Compress
} catch {
  $hasExited = $false
  try { $hasExited = $process.HasExited } catch { }
  if ($hasExited) { @{ result = 'gone' } | ConvertTo-Json -Compress }
  else { @{ result = 'blocked' } | ConvertTo-Json -Compress }
}
`;

const macLifecycle = createMacClientLifecycle();
export const nativeClientLifecycleRuntime: ClientLifecycleRuntime = {
  platform: process.platform,
  home: () => os.homedir(),
  detect: agentId => getAdapter(agentId)?.detect() || { installed: false, configured: false },
  async resolveTarget(agentId, detected) {
    const definition = clients[agentId];
    const additional = Object.hasOwn(additionalDesktops, agentId);
    if (isEditorExtension(agentId) || (additional && !detected.command)) return null;
    if (process.platform === 'darwin') return macLifecycle.resolveTarget(agentId, additional ? { ...definition, binaries: [additionalDesktops[agentId].name], bundleId: additionalDesktops[agentId].bundleId } : definition, detected);
    let executable = detected.command, aumid: string | undefined;
    if (executable && (typeof executable !== 'string' || !path.win32.isAbsolute(executable) || /[\x00-\x1f]/.test(executable))) throw new LifecycleError('未找到可验证的客户端程序路径');
    const detectedFilename = executable ? path.basename(executable).toLowerCase() : '';
    if (executable && path.extname(executable).toLowerCase() === '.exe' && !definition.binaries.some(name => name.toLowerCase() + '.exe' === detectedFilename)) throw new LifecycleError('检测到的启动目标与此客户端不匹配，请检查安装路径');
    if (definition.kind === 'desktop' && !additional) {
      const isolated = process.env.AURORA_CLIENT_HOME;
      const roots = (isolated ? [path.join(isolated, 'AppData', 'Local')] : [process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), process.env.ProgramFiles, process.env['ProgramFiles(x86)']]).filter(Boolean) as string[];
      const fallbacks = roots.flatMap(root => definition.binaries.flatMap(name => [path.join(root, name, `${name}.exe`), path.join(root, 'Programs', name, `${name}.exe`)]));
      const menuSuffix = path.join('Microsoft', 'Windows', 'Start Menu', 'Programs');
      const startMenuRoots = isolated ? [path.join(isolated, 'AppData', 'Roaming', menuSuffix), path.join(isolated, 'ProgramData', menuSuffix)]
        : [path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), menuSuffix), path.join(process.env.ProgramData || 'C:\\ProgramData', menuSuffix)];
      const claudeLauncher = agentId === 'claude-desktop' ? path.join(roots[0], 'AnthropicClaude', 'claude.exe') : undefined;
      const found = await script(resolveDesktopScript, { candidate: executable || '', names: definition.binaries.map(name => name + '.exe'), shortcutNames: definition.binaries, packagePattern: definition.packagePattern, fallbacks, startMenuRoots, claudeLauncher, isolated: !!isolated });
      if (found.unsupported === 'claude-version') throw new LifecycleError('无法核对 Claude 启动器对应的安装版本，请从开始菜单手动打开');
      if (found.unsupported) throw new LifecycleError(found.unsupported === 'ambiguous-appx' ? '检测到多个商店客户端入口，无法确定重启目标，请从开始菜单手动重新打开' : '客户端快捷方式包含额外启动参数，请从客户端或开始菜单手动重新打开');
      if (found.missing) return null;
      executable = found.executable; aumid = found.aumid;
    } else if (!executable) return null;
    if (typeof executable !== 'string' || !path.win32.isAbsolute(executable) || /[\x00-\x1f]/.test(executable)) throw new LifecycleError('未找到可验证的客户端程序路径');
    if (definition.kind === 'cli' && !path.extname(executable)) executable = ['.exe', '.cmd', '.bat'].map(extension => executable + extension).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
    if (!executable) throw new LifecycleError('未找到可直接启动的 Windows 命令，请在终端手动运行客户端');
    const extension = path.extname(executable).toLowerCase(), basename = path.basename(executable).slice(0, -extension.length).toLowerCase();
    if (!definition.binaries.some(name => name.toLowerCase() === basename) || !(definition.kind === 'desktop' ? ['.exe'] : ['.exe', '.cmd', '.bat']).includes(extension)) throw new LifecycleError('检测到的启动目标与此客户端不匹配，请检查安装路径');
    if (aumid && !/^[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+$/.test(aumid)) throw new LifecycleError('商店客户端的启动标识无效，请从开始菜单手动打开');
    const real = canonical(executable);
    if (additional && normalized(real) !== normalized(executable)) throw new LifecycleError('桌面程序路径已变化，请重新检测后再打开');
    const realExtension = path.extname(real).toLowerCase(), realBasename = path.basename(real).slice(0, -realExtension.length).toLowerCase();
    if (!definition.binaries.some(name => name.toLowerCase() === realBasename) || !(definition.kind === 'desktop' ? ['.exe'] : ['.exe', '.cmd', '.bat']).includes(realExtension)) throw new LifecycleError('客户端链接的实际目标与此客户端不匹配，请检查安装路径');
    if (normalized(real) === normalized(canonical(process.execPath))) throw new LifecycleError('此路径是云桥自身程序，不能作为外部客户端重新启动');
    return { agentId, kind: definition.kind, executable: real, identity: fileIdentity(real), ...(aumid ? { aumid } : {}) };
  },
  validateTarget(target) { if (process.platform === 'darwin') return macLifecycle.validateTarget(target); try { return normalized(target.executable) !== normalized(canonical(process.execPath)) && fileIdentity(target.executable) === target.identity; } catch { return false; } },
  async listProcesses(target) {
    if (process.platform === 'darwin') return macLifecycle.listProcesses(target);
    const found = await script(listProcessesScript, { executable: target.executable, ...windowsProfileScope(target) });
    if (!Array.isArray(found.processes) || typeof found.uncertain !== 'boolean') throw new LifecycleError('无法确认客户端进程身份，请手动退出后重试');
    let uncertain = found.uncertain;
    const processes = found.processes.filter((entry: ClientProcess & { pathOnly?: string }) => {
      if (typeof entry?.pathOnly === 'string') {
        // A short path or a junction can still refer to this installation.
        try { if (normalized(canonical(entry.pathOnly)) === normalized(target.executable)) uncertain = true; }
        catch { uncertain = true; }
        return false;
      }
      if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0 || typeof entry.executable !== 'string' || typeof entry.started !== 'string' || !/^\d+$/.test(entry.started) || typeof entry.ownerSid !== 'string' || !Number.isInteger(entry.sessionId) || typeof entry.hasWindow !== 'boolean') { uncertain = true; return false; }
      try { return normalized(canonical(entry.executable)) === normalized(target.executable); } catch { uncertain = true; return false; }
    });
    return { processes, uncertain };
  },
  async closeProcess(target, clientProcess) {
    if (process.platform === 'darwin') return macLifecycle.closeProcess(target, clientProcess);
    if (!this.validateTarget(target) || clientProcess.protected || clientProcess.pid === process.pid || clientProcess.pid === process.ppid) return 'changed';
    try { if (normalized(canonical(clientProcess.executable)) !== normalized(target.executable)) return 'changed'; } catch { return 'changed'; }
    // Electron helpers often exit with the main window. Avoid starting PowerShell
    // for a PID that has already disappeared. A live PID still needs all native checks.
    try { process.kill(clientProcess.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'gone'; }
    const result = await script(closeProcessScript, { process: clientProcess, ...windowsProfileScope(target) });
    if (!['requested', 'gone', 'blocked', 'changed'].includes(result.result)) throw new LifecycleError('客户端强制结束请求未被系统确认');
    return result.result;
  },
  async startDesktop(target, login) {
    if (process.platform === 'darwin') return macLifecycle.startDesktop(target, login);
    if (target.aumid) await detached(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), ['shell:AppsFolder\\' + target.aumid], undefined, login);
    else await detached(target.executable, [], path.dirname(target.executable), login);
  },
  async openTerminal(target, workingDirectory, login) {
    if (process.platform === 'darwin') return macLifecycle.openTerminal(target, workingDirectory, login);
    if (target.kind !== 'cli' || !this.validateTarget(target)) throw new LifecycleError('命令行客户端程序已变化，请重新检测后再打开');
    await openWindowsTerminal(target, workingDirectory, login);
  },
  now: () => Date.now(),
  delay: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
};

const openaiOverrides = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'CODEX_API_KEY', 'OPENAI_API_BASE'];
const claudeOverrides = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];
const loginPlans: Record<string, ClientLoginLaunch & { hint: string }> = {
  'codex-cli': { args: ['login'], unset: openaiOverrides, hint: '请在新终端按 codex login 提示使用 ChatGPT 账号登录。' },
  'claude-code': { args: ['auth', 'login', '--claudeai'], unset: claudeOverrides, hint: '请按终端提示登录 Claude。若版本不支持 --claudeai，可运行 claude auth login 并选择 Claude 账号。' },
  'copilot-cli': { args: ['login'], unset: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_API_KEY'], hint: '请按 copilot login 提示完成 GitHub 授权。旧版可在 Copilot CLI 内输入 /login。' },
  'gemini-cli': { args: [], unset: ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_GENAI_API_VERSION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS'], hint: '请在 Gemini CLI 内输入 /auth，选择使用 Google 账号登录。' },
  'chatgpt-desktop': { args: [], unset: openaiOverrides, hint: '请在 ChatGPT / Codex 桌面版中完成登录。' },
  'claude-desktop': { args: [], unset: claudeOverrides, hint: '请在 Claude 桌面版中完成登录。桌面版与 Claude Code 的登录相互独立。' },
};

/** Launch the official client only. Never restart an app or treat launch as proof of sign-in. */
export async function openClientLogin(payload: unknown, runtime: ClientLifecycleRuntime = nativeClientLifecycleRuntime): Promise<ClientLifecycleResult> {
  const agentId = selected(payload), { kind, name } = clients[agentId];
  const result = (ok: boolean, operation: ClientLifecycleResult['operation'], message: string) => ({ ok, agentId, kind, operation, message });
  if (!Object.hasOwn(loginPlans, agentId) || !['win32', 'darwin'].includes(runtime.platform)) {
    return result(false, 'unsupported', '暂不支持在此环境打开该客户端的登录，请在官方客户端中登录。');
  }
  const { args, unset, hint } = loginPlans[agentId];
  try {
    const target = await runtime.resolveTarget(agentId, runtime.detect(agentId));
    if (!target) return result(false, 'failed', `未检测到 ${name}，请先安装，或在官方客户端中手动登录。`);
    if (target.agentId !== agentId || target.kind !== kind || !runtime.validateTarget(target)) return result(false, 'failed', '客户端程序已变化，请重新检测后再操作。');
    if (kind === 'cli') {
      await runtime.openTerminal(target, runtime.home(), { args, unset });
      return result(true, 'opened-terminal', '已提交启动命令。' + hint);
    }
    await runtime.startDesktop(target, { args, unset });
    return result(true, 'started', '已请求打开客户端。' + hint);
  } catch (error) {
    return result(false, 'failed', error instanceof LifecycleError || error instanceof MacLifecycleError ? error.message : '无法打开登录窗口，请检查安装或在官方客户端中手动登录。');
  }
}

/** Runtime injection is for trusted main-process code and isolated tests, never IPC payloads. */
export function createClientLifecycle(runtime: ClientLifecycleRuntime) {
  const flights = new Map<string, Promise<ClientLifecycleResult>>();
  async function describeClientLifecycle(payload: unknown): Promise<ClientLifecycleInfo> {
    const agentId = selected(payload), definition = clients[agentId], base = { ok: true as const, agentId, kind: definition.kind };
    if (isEditorExtension(agentId)) return { ...base, installed: runtime.detect(agentId).installed, supported: false, message: '请在当前编辑器中打开扩展并选择模型。' };
    if (definition.kind === 'service') return { ...base, installed: false, supported: false, message: '这是模型 API 服务，无需重新启动本机程序' };
    if (!['win32', 'darwin'].includes(runtime.platform)) return { ...base, installed: runtime.detect(agentId).installed, supported: false, message: '此系统暂不支持自动重启，请保存工作后手动退出并打开客户端' };
    const detected = runtime.detect(agentId);
    try {
      const target = await runtime.resolveTarget(agentId, detected);
      return { ...base, installed: !!target, supported: !!target, message: !target ? `未检测到 ${definition.name}，请先完成安装并重新检测` : definition.kind === 'cli' ? '在新的终端窗口打开客户端；原终端会话保留，请自行结束旧会话后加载新配置' : '强制结束客户端进程后重新打开，包含托盘和后台运行的客户端；未运行时直接启动。当前会话会中断，未保存内容可能丢失，请先保存工作' };
    } catch (error) { return { ...base, installed: detected.installed, supported: false, message: error instanceof LifecycleError || error instanceof MacLifecycleError ? error.message : '无法确认客户端安装位置，请重新检测或手动打开' }; }
  }
  async function restartClient(payload: unknown): Promise<ClientLifecycleResult> {
    const agentId = selected(payload), definition = clients[agentId], existing = flights.get(agentId);
    if (existing) return existing;
    const run = (async (): Promise<ClientLifecycleResult> => {
      const result = (ok: boolean, operation: ClientLifecycleResult['operation'], message: string): ClientLifecycleResult => ({ ok, agentId, kind: definition.kind, operation, message });
      if (isEditorExtension(agentId)) return result(false, 'unsupported', '请在当前编辑器中打开扩展并选择模型。');
      if (!['win32', 'darwin'].includes(runtime.platform) || definition.kind === 'service') return result(false, 'unsupported', definition.kind === 'service' ? '模型 API 服务无需重启本机程序' : '此系统暂不支持自动重启，请手动退出并打开客户端');
      try {
        const target = await runtime.resolveTarget(agentId, runtime.detect(agentId));
        if (!target) return result(false, 'failed', `未检测到 ${definition.name}，请先完成安装并重新检测`);
        if (!runtime.validateTarget(target)) return result(false, 'failed', '客户端程序已变化，请重新检测后再操作');
        if (definition.kind === 'cli') {
          await runtime.openTerminal(target, runtime.home());
          return result(true, 'opened-terminal', '已打开新终端并提交客户端启动命令，请在新窗口查看启动结果。原终端会话仍保留；要加载新配置，请自行结束旧会话后使用新窗口');
        }
        const initial = await runtime.listProcesses(target);
        if (initial.uncertain) return result(false, 'failed', '无法完整确认客户端进程身份，请手动退出客户端后重试');
        if (initial.processes.some(process => process.protected || process.pid === globalThis.process.pid || process.pid === globalThis.process.ppid)) return result(false, 'failed', '目标包含云桥自身或启动云桥的进程，已停止操作，请在客户端中手动处理');
        if (initial.processes.length) {
          const deadline = runtime.now() + (runtime.platform === 'win32' ? 90000 : 10000), requested = new Set<string>();
          let remaining = initial;
          let sawEmpty = false;
          while (true) {
            if (remaining.uncertain) return result(false, 'failed', '无法确认客户端是否完全退出，请手动检查后重试');
            if (!remaining.processes.length && sawEmpty) break;
            sawEmpty = remaining.processes.length === 0;
            if (remaining.processes.some(process => process.protected || process.pid === globalThis.process.pid || process.pid === globalThis.process.ppid)) return result(false, 'failed', '目标包含云桥自身或启动云桥的进程，已停止操作，请在客户端中手动处理');
            if (!sawEmpty && runtime.now() >= deadline) return result(false, 'failed', '客户端进程尚未完全结束，已停止重新打开，请检查系统权限或后台自动启动程序后重试');
            for (const process of remaining.processes) {
              const identity = `${process.pid}:${process.started}`;
              if (requested.has(identity)) continue;
              if (!runtime.validateTarget(target)) return result(false, 'failed', '客户端程序在退出期间已变化，请重新检测后再打开');
              const outcome = await runtime.closeProcess(target, process);
              if (outcome === 'changed') return result(false, 'failed', '客户端进程已变化，为避免影响其他程序已停止操作，请重试');
              if (outcome === 'blocked') return result(false, 'failed', '系统未允许结束客户端进程，请检查客户端是否以管理员身份运行，或手动结束后重试');
              requested.add(identity);
            }
            await runtime.delay(300);
            remaining = await runtime.listProcesses(target);
          }
        } else {
          // An app launched by the user after the initial check must not be terminated.
          const beforeStart = await runtime.listProcesses(target);
          if (beforeStart.uncertain) return result(false, 'failed', '无法完整确认客户端进程身份，请重新检测后重试');
          if (beforeStart.processes.length) return result(false, 'failed', '客户端已在检查期间启动。如需重启，请保存工作后再次确认');
        }
        if (!runtime.validateTarget(target)) return result(false, 'failed', '客户端程序在退出期间已变化，请重新检测后再打开');
        await runtime.startDesktop(target);
        const deadline = runtime.now() + 10000;
        while (true) {
          const started = await runtime.listProcesses(target);
          if (started.uncertain) return result(false, 'failed', '已发出启动请求，但无法确认客户端进程，请检查客户端窗口');
          if (started.processes.length) return result(true, initial.processes.length ? 'restarted' : 'started', initial.processes.length ? '客户端进程已结束并重新启动' : '客户端已启动');
          if (runtime.now() >= deadline) return result(false, 'failed', `已发出启动请求，但未检测到客户端运行，请从${runtime.platform === 'darwin' ? 'Finder' : '开始菜单'}手动打开并检查安装`);
          await runtime.delay(300);
        }
      } catch (error) { return result(false, 'failed', error instanceof LifecycleError || error instanceof MacLifecycleError ? error.message : '客户端操作未完成，请检查安装或手动退出后重新打开'); }
    })();
    flights.set(agentId, run);
    try { return await run; } finally { if (flights.get(agentId) === run) flights.delete(agentId); }
  }
  return { describeClientLifecycle, restartClient };
}
const native = createClientLifecycle(nativeClientLifecycleRuntime);
export const describeClientLifecycle = native.describeClientLifecycle;
export const restartClient = native.restartClient;
