const clientDirectories = ['AURORA_CLIENT_HOME', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME', 'CODEBUDDY_CONFIG_DIR'];
const windowsDirectories = ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'SystemRoot'];

export function clientWorkerPaths(): NodeJS.ProcessEnv {
  const keys = process.platform === 'win32' ? [...clientDirectories, ...windowsDirectories] : clientDirectories;
  return Object.fromEntries(keys.map(key => [key, process.env[key]]));
}

export function clientWorkerEnvironment(paths: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Windows' main process resolves names case-insensitively, but workers receive
  // a case-sensitive copy. Keep exactly one spelling, including for queued jobs.
  if (process.platform === 'win32') {
    const keys = new Set(Object.keys(paths).map(key => key.toUpperCase()));
    for (const key of Object.keys(env)) if (keys.has(key.toUpperCase())) delete env[key];
  }
  for (const [key, value] of Object.entries(paths)) {
    if (value === undefined) delete env[key]; else env[key] = value;
  }
  return env;
}
