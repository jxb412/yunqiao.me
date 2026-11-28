import path from 'node:path';
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { windowsPowerShellPath } from './windowsDesktopCandidates.js';

const runFile = promisify(execFile);
export type DesktopProcessState = 'selected-desktop' | 'other-client' | 'none' | 'unknown';
type ProcessScope = 'all-clients' | 'selected-desktop';
/** comm contains only executable names/paths; never request args or command lines. */
export function parseCodingClientProcesses(output: string, platform: NodeJS.Platform, executables: string[] = [], scope: ProcessScope = 'all-clients'): string[] {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const expected = new Set(executables.map(file => paths.basename(file).toLowerCase()));
  if (platform === 'win32' && scope === 'selected-desktop') {
    if (!executables.length) return [];
    // tasklist supplies image names, not paths. A namesake needs corroboration.
    if (output.split(/\r?\n/).some(line => expected.has((/^"([^"]+)"/.exec(line)?.[1] || '').toLowerCase()))) throw failure();
    return [];
  }
  const selectedMac = platform === 'darwin' && scope === 'selected-desktop';
  const expectedBundles = platform === 'darwin' ? executables.flatMap(file => /^(.*\.app)\/Contents\/MacOS\/[^/]+$/i.exec(file)?.[1] || []) : [];
  return [...new Set(output.split(/\r?\n/).flatMap(line => {
    const command = platform === 'win32' ? /^"([^"]+)"/.exec(line)?.[1] || '' : line.trim();
    const name = paths.basename(command);
    if (selectedMac && !expected.has(name.toLowerCase())) return [];
    let actual = command;
    if (platform === 'darwin' && path.posix.isAbsolute(command)) try { actual = fs.realpathSync(command); } catch { /* Keep the kernel-reported path when the process exits during inspection. */ }
    // The plugin status belongs to the selected bundle's main executable.
    // A separate CLI, another installed copy, or a surviving helper may still use history.
    if (selectedMac) return executables.includes(actual) ? [name] : [];
    const codingBundle = platform === 'darwin' && (/\/(?:ChatGPT(?: Beta)?|Codex)\.app\/Contents\/(?:MacOS|Frameworks|Resources)\//i.test(command) || expectedBundles.some(bundle => actual.startsWith(bundle + '/Contents/')));
    return /^(?:codex|chatgpt(?: beta)?)(?:\.exe)?$/i.test(name) || expected.has(name.toLowerCase()) || codingBundle ? [name] : [];
  }))];
}
export function codingProcessCommand(platform: NodeJS.Platform): { command: string; args: string[] } {
  return platform === 'win32' ? { command: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe'), args: ['/FO', 'CSV', '/NH'] } : { command: '/bin/ps', args: ['-ww', '-axo', 'comm='] };
}
const failure = () => new Error('无法确认 ChatGPT / Codex 客户端是否已退出，请手动检查后重试');
export function selectedWindowsProcesses(observations: unknown, executables: string[]): string[] {
  if (!Array.isArray(observations)) throw failure();
  const canonical = (file: string) => {
    try { return fs.realpathSync.native(file).toLowerCase(); }
    catch { return path.win32.normalize(file).toLowerCase(); }
  };
  const expected = new Set(executables.map(canonical)), result = new Set<string>();
  let uncertain = false;
  for (const item of observations) {
    if (typeof item !== 'string' || !path.win32.isAbsolute(item)) uncertain = true;
    else if (expected.has(canonical(item))) result.add(path.win32.basename(item));
  }
  if (!result.size && uncertain) throw failure();
  return [...result];
}
export async function runningCodingClients(executables: string[] = [], scope: ProcessScope = 'all-clients'): Promise<string[]> {
  const { command, args } = codingProcessCommand(process.platform);
  try {
    const { stdout } = await runFile(command, args, { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    if (process.platform === 'win32' && scope === 'selected-desktop') {
      const names = [...new Set(executables.map(file => path.win32.basename(file).toLowerCase()))];
      if (!stdout.split(/\r?\n/).some(line => names.includes((/^"([^"]+)"/.exec(line)?.[1] || '').toLowerCase()))) return [];
      const input = Buffer.from(JSON.stringify(names), 'utf8').toString('base64');
      const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8
$names = @(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}'))))
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$paths = New-Object 'Collections.Generic.List[string]'
foreach ($name in $names) {
  foreach ($p in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($name))) {
    try { if ($p.SessionId -eq $session) { $paths.Add([string]$p.MainModule.FileName) } } catch { $paths.Add('') } finally { $p.Dispose() }
  }
}
ConvertTo-Json -InputObject @($paths.ToArray()) -Compress`;
      const rows = await runFile(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024 });
      return selectedWindowsProcesses(JSON.parse(rows.stdout.replace(/^\uFEFF/, '')), executables);
    }
    return parseCodingClientProcesses(stdout, process.platform, executables, scope);
  }
  catch { throw failure(); }
}

/** Classify the existing all-client observation without treating a CLI or namesake as the selected desktop. */
export async function desktopProcessState(
  executable: string | undefined, related: string[], platform: NodeJS.Platform = process.platform,
  readSelected: typeof runningCodingClients = runningCodingClients,
): Promise<DesktopProcessState> {
  if (!related.length) return 'none';
  if (!executable) return 'unknown';
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const name = paths.basename(executable).toLowerCase();
  if (!related.some(image => image.toLowerCase() === name)) return 'other-client';
  if (platform !== 'win32' && platform !== 'darwin') return 'unknown';
  try { return (await readSelected([executable], 'selected-desktop')).length ? 'selected-desktop' : 'other-client'; }
  catch { return 'unknown'; }
}
export function runningCodingClientsSync(executables: string[] = []): string[] {
  const { command, args } = codingProcessCommand(process.platform);
  try { return parseCodingClientProcesses(execFileSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }), process.platform, executables); }
  catch { throw failure(); }
}
