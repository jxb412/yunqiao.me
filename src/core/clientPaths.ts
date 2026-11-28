import path from 'node:path';

export interface ClientPathContext {
  platform: NodeJS.Platform;
  home: string;
  environment: Record<string, string | undefined>;
  isolated?: boolean;
}

function environmentValue(ctx: ClientPathContext, name: string): string | undefined {
  if (ctx.environment[name] !== undefined || ctx.platform !== 'win32') return ctx.environment[name];
  // Windows worker_threads receive a case-sensitive copy of process.env.
  // Preserve the OS lookup semantics for common names such as Path.
  const key = Object.keys(ctx.environment).find(value => value.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : ctx.environment[key];
}

/** Pure path construction: these helpers never inspect the host or start a shell. */
export function windowsCliExtensions(ctx: ClientPathContext): string[] {
  const supported = ['.exe', '.bat', '.cmd'];
  const configured = (environmentValue(ctx, 'PATHEXT') || '').toLowerCase().split(';').map(value => value.trim());
  return [...new Set([...configured.filter(extension => supported.includes(extension)), ...supported])];
}

export function cliCandidates(command: string, ctx: ClientPathContext, registeredPath = ''): string[] {
  const paths = ctx.platform === 'win32' ? path.win32 : path.posix;
  const folders = (environmentValue(ctx, 'PATH') || '').split(ctx.platform === 'win32' ? ';' : ':');
  if (ctx.platform === 'win32') {
    if (!ctx.isolated) {
      folders.push(...registeredPath.split(';'));
      for (const key of ['NPM_CONFIG_PREFIX', 'PNPM_HOME', 'UV_TOOL_BIN_DIR']) {
        const prefix = environmentValue(ctx, key);
        if (prefix) folders.push(prefix);
      }
    }
    const roaming = !ctx.isolated && environmentValue(ctx, 'APPDATA') || paths.join(ctx.home, 'AppData', 'Roaming');
    folders.push(paths.join(ctx.home, '.local', 'bin'), paths.join(roaming, 'npm'));
  }
  if (ctx.platform === 'darwin') {
    // Finder does not source shell startup files. Cover the standard native,
    // Homebrew and user npm installations without executing user shell code.
    if (!ctx.isolated) {
      for (const prefix of [ctx.environment.HOMEBREW_PREFIX, ctx.environment.npm_config_prefix, ctx.environment.NPM_CONFIG_PREFIX, ctx.environment.VOLTA_HOME, ctx.environment.BUN_INSTALL]) {
        if (prefix && paths.isAbsolute(prefix)) folders.push(paths.join(prefix, 'bin'));
      }
      if (ctx.environment.NVM_BIN) folders.push(ctx.environment.NVM_BIN);
      if (ctx.environment.PNPM_HOME) folders.push(ctx.environment.PNPM_HOME);
    }
    folders.push(paths.join(ctx.home, '.local', 'bin'), paths.join(ctx.home, '.npm-global', 'bin'),
      paths.join(ctx.home, '.npm', 'bin'), paths.join(ctx.home, '.volta', 'bin'),
      paths.join(ctx.home, '.bun', 'bin'), paths.join(ctx.home, 'Library', 'pnpm'));
    if (command === 'opencode') folders.push(paths.join(ctx.home, '.opencode', 'bin'));
    if (!ctx.isolated) folders.push('/opt/homebrew/bin', '/usr/local/bin');
  }
  const extensions = ctx.platform === 'win32' ? windowsCliExtensions(ctx) : [''];
  const seen = new Set<string>();
  return folders.flatMap(folder => {
    // Windows PATH entries may be quoted. Empty/relative entries must not make
    // the GUI's current working directory an executable discovery location.
    const clean = ctx.platform === 'win32' ? folder.trim().replace(/^"(.*)"$/, '$1') : folder;
    if (ctx.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(clean)) return [];
    if (!clean || !paths.isAbsolute(clean)) return [];
    return extensions.map(ext => paths.join(clean, command + ext));
  }).filter(candidate => {
    const key = ctx.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

export function desktopCandidates(names: readonly string[], ctx: ClientPathContext): string[] {
  // ZCode publishes desktop installers for Windows and macOS. Its Unix CLI is a separate client.
  const desktopNames = ['win32', 'darwin'].includes(ctx.platform) ? names : names.filter(name => name !== 'ZCode');
  const paths = ctx.platform === 'win32' ? path.win32 : path.posix;
  const local = !ctx.isolated && environmentValue(ctx, 'LOCALAPPDATA') || paths.join(ctx.home, 'AppData', 'Local');
  const roaming = !ctx.isolated && environmentValue(ctx, 'APPDATA') || paths.join(ctx.home, 'AppData', 'Roaming');
  const programFiles = ctx.platform === 'win32' && !ctx.isolated
    ? [...new Set(['ProgramFiles', 'ProgramFiles(x86)'].map(key => environmentValue(ctx, key)).filter((root): root is string => !!root && paths.isAbsolute(root)))]
    : [];
  return desktopNames.flatMap(name => ctx.platform === 'win32' ? [
    paths.join(local, 'Programs', name, `${name}.exe`), paths.join(local, name, `${name}.exe`),
    ...(name.toLowerCase() === 'claude' ? [paths.join(local, 'AnthropicClaude', 'claude.exe')] : []),
    paths.join(local, 'OpenAI', name, `${name}.exe`), paths.join(local, 'Microsoft', 'WindowsApps', `${name}.exe`),
    paths.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${name}.lnk`),
    ...programFiles.map(root => paths.join(root, name, `${name}.exe`)),
  ] : ctx.platform === 'darwin' ? [
    ...(!ctx.isolated ? [paths.join('/Applications', `${name}.app`)] : []), paths.join(ctx.home, 'Applications', `${name}.app`),
  ] : [paths.join(ctx.home, '.local', 'bin', name.toLowerCase())]);
}

/** Log files may have been copied from another OS; do not use the host separator. */
export function sessionProjectName(cwd: string): string {
  return (/^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? path.win32 : path.posix).basename(cwd);
}
