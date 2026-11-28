import path from 'node:path';
import { execFile } from 'node:child_process';

// An already-running GUI can predate a CLI or Node installation. Read only the
// current registered PATH and append it after the GUI's own explicit entries.
export async function registeredWindowsCliPath(): Promise<string> {
  if (process.platform !== 'win32' || process.env.AURORA_CLIENT_HOME) return '';
  const shell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const source = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write(([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')))";
  return new Promise(resolve => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', source],
      { windowsHide: true, timeout: 12000, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (err, stdout) => resolve(err ? '' : stdout.replace(/^\uFEFF/, '')));
  });
}
