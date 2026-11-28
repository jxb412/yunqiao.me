import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { windowsPowerShellPath } from './windowsDesktopCandidates.js';
import type { AgentDetection } from './agents/adapters.js';

const family = 'Claude_pzs8sxrjxfjjc';
const squirrelId = 'com.squirrel.AnthropicClaude.claude';
const query = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$apps = @()
$complete = $true
function Add-SquirrelTarget($target) {
  if ($target -and (Test-Path -LiteralPath $target -PathType Leaf)) {
    $version = (Get-Item -LiteralPath $target).VersionInfo
    if ($version.ProductName -ieq 'Claude' -and $version.CompanyName -match '^Anthropic( PBC)?$') {
      return @{ id = '${squirrelId}'; executable = $target; product = $version.ProductName; company = $version.CompanyName }
    }
  }
}
try {
  $key = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AnthropicClaude' -ErrorAction SilentlyContinue
  if ($key) {
    $registration = Get-ItemProperty -LiteralPath $key.PSPath
    if ($registration.DisplayName -eq 'Claude' -and $registration.Publisher -match '^Anthropic( PBC)?$' -and $registration.InstallLocation) {
      $row = Add-SquirrelTarget (Join-Path $registration.InstallLocation 'claude.exe')
      if ($row) { @{ apps = @($row); complete = $true } | ConvertTo-Json -Compress; exit }
    }
  }
} catch { $complete = $false }
try {
  if ($candidate -and [IO.Path]::GetExtension($candidate) -ieq '.lnk' -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($candidate)
    if (!$link.Arguments -and $link.TargetPath -and [IO.Path]::GetFileName($link.TargetPath) -ieq 'claude.exe') {
      $row = Add-SquirrelTarget $link.TargetPath
      if ($row) { @{ apps = @($row); complete = $true } | ConvertTo-Json -Compress; exit }
    }
  }
} catch { $complete = $false }
try {
  foreach ($pkg in @(Get-AppxPackage -Name 'Claude' | Where-Object { $_.PackageFamilyName -eq '${family}' })) {
    $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName
    foreach ($app in @($manifest.Package.Applications.Application)) {
      $apps += @{ family = $pkg.PackageFamilyName; root = $pkg.InstallLocation; executable = [string]$app.Executable }
    }
  }
} catch { $complete = $false }
try {
  $folder = (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder')
  if (!$folder) { throw 'AppsFolder unavailable' }
  $app = $folder.ParseName('${squirrelId}')
  if ($app) {
    $id = $app.ExtendedProperty('System.AppUserModel.ID')
    $target = [string]$app.ExtendedProperty('System.Link.TargetParsingPath')
    if ($id -eq '${squirrelId}' -and $target -and (Test-Path -LiteralPath $target -PathType Leaf)) {
      $row = Add-SquirrelTarget $target
      if ($row) { $apps += $row }
    }
  }
} catch { $complete = $false }
@{ apps = $apps; complete = $complete } | ConvertTo-Json -Depth 4 -Compress
`;

async function readRegistration(candidate?: string): Promise<unknown> {
  const input = Buffer.from(candidate || '', 'utf8').toString('base64');
  const source = `$candidate = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}'))\n` + query;
  return new Promise((resolve, reject) => execFile(windowsPowerShellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 12000, windowsHide: true, maxBuffer: 64 * 1024 },
    (error, result) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(result.replace(/^\uFEFF/, ''))); } catch (parseError) { reject(parseError); }
    }));
}

/** Slow fallback only for an explicitly requested scan; configuration paths never come from this probe. */
export async function registeredClaudeDesktop(detected: AgentDetection, read = readRegistration): Promise<AgentDetection> {
  if (process.platform !== 'win32' || process.env.AURORA_CLIENT_HOME) return detected;
  const indirect = detected.command && (/\.lnk$/i.test(detected.command) || /[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(detected.command));
  if (detected.installed && !indirect) return detected;
  const fallback = { ...detected, installed: false, command: undefined };
  const incomplete = () => ({ ...fallback, detectionError: detected.detectionError || 'Windows 的 Claude 安装登记暂时无法完整读取，请重新检测。' });
  try {
    const reply = await read(detected.command) as { apps?: Record<string, unknown>[]; complete?: boolean } | null;
    if (!Array.isArray(reply?.apps) || typeof reply.complete !== 'boolean') return incomplete();
    let complete = reply.complete && reply.apps.length <= 32;
    for (const app of reply.apps.slice(0, 32)) {
      const exe = app?.executable;
      if (typeof exe !== 'string' || /[\x00-\x1f]/.test(exe) || path.win32.basename(exe).toLowerCase() !== 'claude.exe') continue;
      let file: string;
      if (app.family === family && typeof app.root === 'string' && path.win32.isAbsolute(app.root) && !path.win32.parse(exe).root) {
        file = path.resolve(app.root, exe);
        if (!file.toLowerCase().startsWith(path.resolve(app.root).toLowerCase() + path.sep)) continue;
      } else if (app.id === squirrelId && path.win32.isAbsolute(exe) && typeof app.product === 'string' && /^Claude$/i.test(app.product)
        && typeof app.company === 'string' && /^Anthropic(?: PBC)?$/i.test(app.company)) file = exe;
      else continue;
      try {
        if (fs.statSync(file).isFile()) return { ...detected, installed: true, command: file };
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) complete = false;
      }
    }
    return complete ? fallback : incomplete();
  } catch { return incomplete(); }
}
