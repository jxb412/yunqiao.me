import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AgentDetection } from './agents/adapters.js';
import { cliCandidates, environmentValue, type ClientPathContext } from './clientPaths.js';
import { resolveMacApplication, type MacApplicationOptions } from './desktopDetection.js';

export const additionalDesktops: Record<string, { name: string; bundleId: string; binaries: string[] }> = {
  'antigravity-ide': { name: 'Antigravity IDE', bundleId: 'com.google.antigravity-ide', binaries: ['Antigravity IDE'] },
  'copilot-app': { name: 'GitHub Copilot', bundleId: 'com.github.githubapp', binaries: ['github'] },
  'trae-cn': { name: 'Trae CN', bundleId: 'cn.trae.app', binaries: ['Trae CN'] },
  'qoder-desktop': { name: 'Qoder', bundleId: 'com.qoder.app', binaries: ['Qoder'] },
  'cherry-studio': { name: 'Cherry Studio', bundleId: 'com.kangfenmao.CherryStudio', binaries: ['Cherry Studio'] },
};
const extensions: Record<string, string> = {
  'vscode-copilot': 'github.copilot-chat',
  cline: 'saoudrizwan.claude-dev',
};
export const isEditorExtension = (id: string) => Object.hasOwn(extensions, id) || id === 'jetbrains-ai';

function regular(file: string) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}
function names(folder: string): string[] {
  try { return fs.readdirSync(folder); } catch { return []; }
}
function readJson(file: string) {
  try {
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size <= 2 * 1024 * 1024) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* A missing or incomplete manifest does not identify an installation. */ }
  return undefined;
}
function appRoots(ctx: ClientPathContext): string[] {
  if (ctx.platform === 'darwin') return [...(ctx.isolated ? [] : ['/Applications']), path.join(ctx.home, 'Applications')];
  const local = (!ctx.isolated && environmentValue(ctx, 'LOCALAPPDATA')) || path.join(ctx.home, 'AppData', 'Local');
  return [path.join(local, 'Programs'), local, ...(!ctx.isolated ? [environmentValue(ctx, 'ProgramFiles'), environmentValue(ctx, 'ProgramFiles(x86)')].filter((x): x is string => !!x && path.isAbsolute(x)) : [])];
}
function extensionEvidence(root: string, folder: string, expected: string) {
  const manifest = path.join(root, folder, 'package.json'), metadata = readJson(manifest);
  if (!metadata || `${metadata.publisher}.${metadata.name}`.toLowerCase() !== expected || typeof metadata.version !== 'string') return;
  const main = metadata.main || metadata.browser;
  if (typeof main !== 'string' || path.isAbsolute(main)) return;
  const entry = path.resolve(root, folder, main), relative = path.relative(path.join(root, folder), entry);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || ![entry, entry + '.js', entry + '.cjs'].some(regular)) return;
  return { installed: true, configured: false, version: metadata.version, evidence: [manifest] };
}
function detectVsExtension(id: string, ctx: ClientPathContext): AgentDetection {
  const expected = extensions[id];
  const override = !ctx.isolated && environmentValue(ctx, 'VSCODE_EXTENSIONS');
  const portable = !ctx.isolated && environmentValue(ctx, 'VSCODE_PORTABLE');
  const defaults = ['.vscode', '.vscode-insiders'].map(d => path.join(ctx.home, d, 'extensions'));
  // VS Code chooses one user extension directory. A stale extension in the
  // default profile must not identify an installation when a replacement is set.
  const roots = override && path.isAbsolute(override) ? [override] : portable && path.isAbsolute(portable) ? [path.join(portable, 'extensions')] : defaults;
  for (const root of roots) {
    const obsolete = readJson(path.join(root, '.obsolete')) || {};
    for (const folder of names(root)) {
      if (!folder.toLowerCase().startsWith(expected + '-') || obsolete[folder]) continue;
      const found = extensionEvidence(root, folder, expected);
      if (found) return found;
    }
  }
  if (id === 'vscode-copilot') {
    for (const root of appRoots(ctx)) {
      const products = ctx.platform === 'darwin' ? ['Visual Studio Code.app', 'Visual Studio Code - Insiders.app'] : ['Microsoft VS Code', 'Microsoft VS Code Insiders'];
      for (const product of products) {
        const app = path.join(root, product);
        const layouts = ctx.platform === 'darwin' ? [path.join(app, 'Contents', 'Resources', 'app')] :
          [app, ...names(app).filter(n => /^[a-f\d]{7,40}$/i.test(n)).map(n => path.join(app, n))].map(d => path.join(d, 'resources', 'app'));
        for (const layout of layouts) for (const folder of ['copilot', 'github.copilot-chat']) {
          const found = extensionEvidence(path.join(layout, 'extensions'), folder, expected);
          if (found) return found;
        }
      }
    }
  }
  return { installed: false, configured: false, evidence: ['请在当前编辑器的扩展页面确认安装与启用状态。'] };
}

export function inspectJetBrainsPlugins(plugins: string): AgentDetection | undefined {
  // Both files ship together in the official JetBrains Marketplace archive (plugin 22282).
  const lib = path.join(plugins, 'ml-llm', 'lib'), core = path.join(lib, 'ml-llm.jar');
  if (regular(core) && regular(path.join(lib, 'modules', 'intellij.ml.llm.tokenizer.jar'))) {
    return { installed: true, configured: false, evidence: [core] };
  }
}
function detectJetBrains(ctx: ClientPathContext): AgentDetection {
  const roaming = !ctx.isolated && environmentValue(ctx, 'APPDATA') || path.join(ctx.home, 'AppData', 'Roaming');
  const root = ctx.platform === 'darwin' ? path.join(ctx.home, 'Library', 'Application Support', 'JetBrains') : path.join(roaming, 'JetBrains');
  for (const product of names(root).filter(n => /\d{4}\.\d/.test(n))) {
    const plugin = inspectJetBrainsPlugins(path.join(root, product, 'plugins'));
    if (plugin) return plugin;
  }
  return { installed: false, configured: false, evidence: ['请在当前 JetBrains IDE 的 Plugins 中核对 AI Assistant；不同版本和自定义插件目录可能无法自动识别。'] };
}

function githubCliFileVersion(file: string, ctx: ClientPathContext): string | undefined {
  if (ctx.platform !== 'win32' || process.platform !== 'win32' || !/\.exe$/i.test(file)) return;
  const system = process.env.SystemRoot || 'C:\\Windows';
  try {
    const script = `$v=(Get-Item -LiteralPath '${file.replace(/'/g, "''")}').VersionInfo; if($v.ProductName -eq 'GitHub Copilot CLI' -and $v.CompanyName -eq 'GitHub Inc.'){ $v.ProductVersion }`;
    const result = execFileSync(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 3500, maxBuffer: 4096 }).trim();
    return /^\d+[.\d]+(?:[-+][a-z\d.-]+)?$/i.test(result) ? result : undefined;
  } catch { return; }
}

function detectCopilotCli(ctx: ClientPathContext): AgentDetection {
  for (const candidate of cliCandidates('copilot', ctx)) {
    if (!regular(candidate)) continue;
    // VS Code ships a launcher named copilot.exe too. It may prompt to install
    // the standalone CLI. A generic PATH hit (including WindowsApps) is insufficient.
    try {
      const real = fs.realpathSync.native(candidate);
      if (ctx.isolated) {
        const relative = path.relative(fs.realpathSync.native(ctx.home), real);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
      }
      const paths = [real, candidate].map(file => file.replace(/\\/g, '/'));
      if (paths.some(file => /\/copilot-shim\/|\/Microsoft\/WindowsApps\//i.test(file))) continue;
      const win = ctx.platform === 'win32';
      if (win && !/\.(?:cmd|exe)$/i.test(candidate)) continue;
      if (!win) fs.accessSync(candidate, fs.constants.X_OK);
      const folder = path.dirname(candidate);
      const npm = win ? path.join(folder, 'node_modules', '@github', 'copilot') : path.dirname(real);
      const pkg = readJson(path.join(npm, 'package.json'));
      const bin = pkg?.bin?.copilot;
      const npmInstall = pkg?.name === '@github/copilot' && typeof bin === 'string' && !path.isAbsolute(bin) && !bin.split(/[\\/]/).includes('..') && regular(path.join(npm, bin)) &&
        (win ? /\.cmd$/i.test(candidate) && fs.statSync(candidate).size < 16384 && fs.readFileSync(candidate, 'utf8').replace(/\\/g, '/').toLowerCase().includes('node_modules/@github/copilot/') : fs.realpathSync.native(path.join(npm, bin)) === real);
      const packageInstall = paths[0].match(/\/(?:WinGet\/Packages\/GitHub\.Copilot(?:\.Prerelease)?_[^/]+\/[^\r\n]*copilot\.exe|Caskroom\/copilot-cli(?:@prerelease)?\/[^/]+\/copilot)$/i);
      if (npmInstall || packageInstall) return { installed: true, configured: false, command: candidate, version: npmInstall ? pkg.version : undefined, evidence: [npmInstall ? path.join(npm, 'package.json') : real] };
      const nativePackage = readJson(path.join(path.dirname(real), 'package.json'));
      if (/^@github\/copilot-(darwin|linux|win32)-(arm64|x64)$/.test(nativePackage?.name || '') &&
          nativePackage.name.startsWith('@github/copilot-' + ctx.platform + '-') &&
          nativePackage.bin?.[nativePackage.name.slice('@github/'.length)] === path.basename(real)) {
        return { installed: true, configured: false, command: candidate, version: nativePackage.version, evidence: [real] };
      }
      const version = githubCliFileVersion(real, ctx);
      if (version) return { installed: true, configured: false, command: candidate, version, evidence: [real] };
    } catch { /* Stale shim or incomplete install. */ }
  }
  return { installed: false, configured: false, evidence: ['可在终端使用 copilot --version 核对独立 GitHub Copilot CLI。'] };
}

export function detectAdditionalClient(id: string, ctx: ClientPathContext, macOptions?: MacApplicationOptions): AgentDetection | undefined {
  const desktop = Object.hasOwn(additionalDesktops, id) ? additionalDesktops[id] : undefined;
  if (!desktop && !isEditorExtension(id) && id !== 'copilot-cli') return;
  if (id === 'copilot-cli') return detectCopilotCli(ctx);
  if (!['win32', 'darwin'].includes(ctx.platform)) return { installed: false, configured: false };
  if (id === 'jetbrains-ai') return detectJetBrains(ctx);
  if (Object.hasOwn(extensions, id)) return detectVsExtension(id, ctx);
  if (!desktop) return;
  for (const root of appRoots(ctx)) {
    if (ctx.platform === 'darwin') {
      try {
        const command = path.join(root, desktop.name + '.app'), app = resolveMacApplication(command, macOptions);
        if (app?.bundleId === desktop.bundleId) return { installed: true, configured: false, command: app.bundlePath, version: app.version, evidence: [app.infoPlist] };
      } catch { /* Also check other application roots. */ }
      continue;
    }
    const folder = path.join(root, desktop.name);
    for (const binary of desktop.binaries) {
      const command = path.join(folder, binary + '.exe');
      if (!regular(command)) continue;
      let real: string;
      try {
        real = fs.realpathSync.native(command);
        const expected = path.join(fs.realpathSync.native(root), desktop.name, binary + '.exe');
        if (real.toLowerCase() !== expected.toLowerCase()) continue;
      } catch { continue; }
      if (id === 'antigravity-ide') {
        const product = readJson(path.join(folder, 'resources', 'app', 'product.json'));
        if (product?.applicationName !== 'antigravity-ide' || product?.win32AppUserModelId !== 'Google.AntigravityIDE') continue;
      } else if (id === 'qoder-desktop') {
        const product = readJson(path.join(folder, 'resources', 'product.json'));
        if (product?.appId !== desktop.bundleId || product?.productId !== 'qoder') continue;
      } else if (id === 'trae-cn') {
        const product = readJson(path.join(folder, 'manifest.json'));
        if (product?.name !== 'Trae CN' || product?.region !== 'CN') continue;
      } else if (id === 'copilot-app' && !regular(path.join(folder, 'copilot-sdk', 'index.js'))) continue;
      else if (id === 'cherry-studio' && !regular(path.join(folder, 'resources', 'app.asar'))) continue;
      return { installed: true, configured: false, command: real, evidence: [real] };
    }
  }
  return { installed: false, configured: false };
}
