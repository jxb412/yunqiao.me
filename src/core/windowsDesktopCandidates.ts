import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { knownPackagePath } from './windowsPackagedLaunch.js';

const names = ['ChatGPT Beta', 'ChatGPT', 'Codex'];
const knownExecutable = /^(?:ChatGPT(?: Beta)?|Codex)\.exe$/i;
const appxName = /^(?:OpenAI[._-])?(?:ChatGPT|Codex)(?:[._-](?:Desktop|Beta))?$/i;
const productName = /^(?:OpenAI\s+)?(?:ChatGPT(?: Beta)?|Codex)(?:\s+Desktop)?(?:\s+[\d.]+)?$/i;
export interface WindowsDesktopCandidateOptions {
  home: string;
  isolated?: boolean;
  environment?: Record<string, string | undefined>;
  /** Trusted test seam. These fixed read-only sources never come from an IPC request. */
  readHost?: (source: 'appx' | 'uninstall' | 'shortcuts') => unknown;
  /** Only set for the exact executable declared by the registered app manifest. */
  packageVersions?: Map<string, string>;
  onIncomplete?: () => void;
}
const scripts = {
  appx: "$ErrorActionPreference='Stop'; $a=@(); Get-AppxPackage | Where-Object {$_.Name -match '^(OpenAI[._-])?(ChatGPT|Codex)([._-](Desktop|Beta))?$'} | Select-Object -First 32 | ForEach-Object { $p=$_; try { $m=Get-AppxPackageManifest -Package $p; if (!$m) {throw 'Manifest unavailable'}; $a+=@{name=$p.Name;root=$p.InstallLocation;version=[string]$m.Package.Identity.Version;executables=@($m.Package.Applications.Application | ForEach-Object {$_.Executable})} } catch { $a+=@{name=$p.Name;manifestUnavailable=$true} } }; $a | ConvertTo-Json -Depth 4 -Compress",
  uninstall: "$a=@(); foreach($root in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')) { Get-ItemProperty -Path $root -ErrorAction SilentlyContinue | Select-Object -First 2048 | Where-Object {$_.DisplayName -match '^(OpenAI\\s+)?(ChatGPT( Beta)?|Codex)(\\s+Desktop)?(\\s+[\\d.]+)?$'} | Select-Object -First 32 | ForEach-Object {$a+=@{name=$_.DisplayName;root=$_.InstallLocation;icon=$_.DisplayIcon}} }; $a | ConvertTo-Json -Depth 3 -Compress",
  shortcuts: "$a=@(); $q=New-Object System.Collections.Queue; foreach($r in @(($env:APPDATA+'\\Microsoft\\Windows\\Start Menu\\Programs'),($env:ProgramData+'\\Microsoft\\Windows\\Start Menu\\Programs'))) {if(Test-Path -LiteralPath $r -PathType Container){$q.Enqueue(@{path=$r;depth=0})}}; $w=New-Object -ComObject WScript.Shell; $visited=0; while($q.Count -gt 0 -and $visited -lt 256 -and $a.Count -lt 128){$item=$q.Dequeue();$visited++; Get-ChildItem -LiteralPath $item.path -ErrorAction SilentlyContinue | Select-Object -First 1024 | ForEach-Object {if(-not($_.Attributes -band [IO.FileAttributes]::ReparsePoint)){if($_.PSIsContainer -and $item.depth -lt 4){$q.Enqueue(@{path=$_.FullName;depth=($item.depth+1)})}elseif($_.Name -match '^(ChatGPT( Beta)?|Codex)(?: Desktop)?\\.lnk$'){try{$s=$w.CreateShortcut($_.FullName);if(-not $s.Arguments){$a+=@{name=$_.BaseName;target=$s.TargetPath}}}catch{}}}}}; $a | ConvertTo-Json -Depth 3 -Compress",
};
export function windowsPowerShellPath(): string {
  return path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
type WindowsSource = keyof typeof scripts | 'binary';
function nativeSources(probes: Partial<Record<WindowsSource, string>> = scripts): Partial<Record<WindowsSource, unknown>> {
  // Keep PowerShell startup costs within the worker's deadline even after a
  // cold start. Emit each independent result before starting the next source.
  const source = '[Console]::OutputEncoding = [Text.Encoding]::UTF8\n' + Object.entries(probes).map(([key, probe]) =>
    `try { $json = & { ${probe} }; if (!$json) { $json = '[]' }; [Console]::WriteLine('${key}:' + $json) } catch {}`
  ).join('\n');
  let raw: string;
  try {
    raw = execFileSync(windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 12000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) { raw = String((error as { stdout?: string }).stdout || ''); }
  const result: Partial<Record<WindowsSource, unknown>> = {};
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^(appx|uninstall|shortcuts|binary):(.+)$/.exec(line);
    if (match) try { result[match[1] as WindowsSource] = JSON.parse(match[2]); } catch { /* Incomplete last source. */ }
  }
  return result;
}
const rows = (value: unknown): any[] => Array.isArray(value) ? value.slice(0, 128) : value && typeof value === 'object' ? [value] : [];
const safeAbsolute = (value: unknown): value is string => typeof value === 'string' && value.length < 4096 && path.isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value);
const inside = (root: string, file: string) => { const relative = path.relative(root, file); return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };

function manifestExecutables(packages: unknown, onIncomplete?: () => void): Array<{ file: string; version?: string }> {
  const targets = [];
  for (const item of rows(packages)) {
    if (!item || !appxName.test(item.name)) continue;
    if (item.manifestUnavailable === true) { onIncomplete?.(); continue; }
    if (!safeAbsolute(item.root)) continue;
    for (const relative of (Array.isArray(item.executables) ? item.executables : []).slice(0, 32)) {
      if (typeof relative !== 'string' || !relative || path.win32.isAbsolute(relative) || /[\u0000-\u001f]/.test(relative)) continue;
      const file = path.resolve(item.root, ...relative.split(/[\\/]/));
      if (inside(path.resolve(item.root), file) && knownExecutable.test(path.basename(file))) {
        const version = typeof item.version === 'string' && /^\d+(?:\.\d+){3}$/.test(item.version) ? item.version : undefined;
        targets.push({ file, version });
      }
    }
  }
  return targets;
}

/** An automatic scan supplies its existing manifest results. A selected executable needs its own exact match. */
export function windowsDesktopFileMetadata(executable: string, registeredVersions?: ReadonlyMap<string, string>) {
  const encodedPath = Buffer.from(executable, 'utf8').toString('base64');
  const probes: Partial<Record<WindowsSource, string>> = {
    binary: "$file=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encodedPath + "')); $v=(Get-Item -LiteralPath $file).VersionInfo; @{version=$v.FileVersion;name=$v.ProductName}|ConvertTo-Json -Compress",
  };
  let selected = path.resolve(executable);
  if (!registeredVersions && knownExecutable.test(path.basename(selected))) try {
    selected = fs.realpathSync.native(selected);
    if (knownPackagePath(selected)) probes.appx = scripts.appx;
  } catch { /* Package identity is optional when directory metadata is inaccessible. */ }
  const sources = nativeSources(probes);
  const binary = sources.binary as { name?: string; version?: string } | undefined;
  const key = selected.toLowerCase();
  const packageVersion = registeredVersions ? registeredVersions.get(key)
    : manifestExecutables(sources.appx).find(item => {
      if (item.file.toLowerCase() === key) return true;
      try { return fs.realpathSync.native(item.file).toLowerCase() === key; } catch { return false; }
    })?.version;
  return { version: binary?.version || undefined, productName: binary?.name || undefined, packageVersion };
}

const versionDirectory = /^app-(\d+(?:\.\d+){1,5})(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/i;
interface VersionDirectory { name: string; core: bigint[]; prerelease: string[] }
function compareVersions(left: VersionDirectory, right: VersionDirectory): number {
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const a = left.core[i] ?? 0n, b = right.core[i] ?? 0n;
    if (a !== b) return a < b ? -1 : 1;
  }
  if (!left.prerelease.length) return right.prerelease.length ? 1 : 0;
  if (!right.prerelease.length) return -1;
  for (let i = 0; i < Math.min(left.prerelease.length, right.prerelease.length); i++) {
    const a = left.prerelease[i], b = right.prerelease[i];
    if (a === b) continue;
    const numericA = /^\d+$/.test(a), numericB = /^\d+$/.test(b);
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (!numericA) return a < b ? -1 : 1;
    const x = BigInt(a), y = BigInt(b);
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.prerelease.length - right.prerelease.length;
}

/** Only candidate paths are returned. The caller must independently verify a desktop shell and coding capability. */
export function windowsDesktopCandidates(options: WindowsDesktopCandidateOptions): string[] {
  const environment = options.environment ?? process.env;
  const roots = options.isolated ? [path.join(options.home, 'AppData', 'Local')]
    : [environment.LOCALAPPDATA || path.join(options.home, 'AppData', 'Local'), environment.ProgramFiles, environment.PROGRAMFILES, environment['ProgramFiles(x86)']].filter(safeAbsolute);
  const result: string[] = [], seen = new Set<string>(), installationRoots = new Set<string>();
  const add = (value: unknown) => {
    if (!safeAbsolute(value) || !knownExecutable.test(path.basename(value))) return;
    const file = path.resolve(value);
    if (options.isolated && !inside(path.resolve(options.home), file)) return;
    const key = file.toLowerCase();
    if (!seen.has(key)) { seen.add(key); result.push(file); }
  };
  const installation = (root: string) => {
    if (!safeAbsolute(root)) return;
    for (const executable of ['ChatGPT.exe', 'ChatGPT Beta.exe', 'Codex.exe']) { add(path.join(root, executable)); add(path.join(root, 'app', executable)); }
    // Squirrel-style versions are only inspected under an already identified installation directory.
    let directory: fs.Dir | undefined;
    try {
      const stat = fs.lstatSync(root); if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      directory = fs.opendirSync(root); let inspected = 0;
      const versions: VersionDirectory[] = [];
      for (let entry = directory.readSync(); entry && inspected++ < 256; entry = directory.readSync()) {
        const match = entry.isDirectory() && versionDirectory.exec(entry.name);
        if (match) versions.push({ name: entry.name, core: match[1].split('.').map(BigInt), prerelease: match[2]?.split('.') || [] });
      }
      let usable = 0;
      for (const version of versions.sort((a, b) => compareVersions(b, a))) {
        const folder = path.join(root, version.name);
        try {
          if (!fs.lstatSync(folder).isDirectory()) continue;
          const files = ['ChatGPT.exe', 'ChatGPT Beta.exe', 'Codex.exe'].map(name => path.join(folder, name))
            .filter(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
          if (!files.length) continue;
          files.forEach(add);
          if (++usable === 16) break;
        } catch { /* An inaccessible or disappearing version must not hide other installed versions. */ }
      }
    } catch { /* Standard exact paths remain candidates when a version directory cannot be enumerated. */ }
    finally { directory?.closeSync(); }
  };
  if (!options.isolated && (process.platform === 'win32' || options.readHost)) {
    const native = options.readHost ? {} : nativeSources();
    const readHost = options.readHost ?? (source => {
      if (!Object.hasOwn(native, source)) options.onIncomplete?.();
      return native[source];
    });
    try {
      for (const item of manifestExecutables(readHost('appx'), options.onIncomplete)) {
        add(item.file);
        if (item.version) options.packageVersions?.set(item.file.toLowerCase(), item.version);
      }
    } catch { options.onIncomplete?.(); }
    try {
      for (const item of rows(readHost('uninstall'))) {
        if (!item || !productName.test(item.name)) continue;
        if (safeAbsolute(item.root)) installationRoots.add(item.root);
        if (typeof item.icon === 'string') {
          const match = /^\s*(?:"([^"]+)"|([^",]+?))(?:,\s*-?\d+)?\s*$/.exec(item.icon);
          if (match) add(match[1] || match[2]);
        }
      }
    } catch { options.onIncomplete?.(); }
    try {
      for (const item of rows(readHost('shortcuts'))) if (item && productName.test(item.name)) add(item.target);
    } catch { options.onIncomplete?.(); }
  }
  // Exact registered targets precede every directory guess, including guesses under their own InstallLocation.
  for (const root of roots) for (const name of names) for (const relative of [path.join('Programs', name), path.join('OpenAI', name), name]) installationRoots.add(path.join(root, relative));
  for (const root of installationRoots) installation(root);
  return result;
}
