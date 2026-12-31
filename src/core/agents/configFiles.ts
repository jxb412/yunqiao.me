import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parseTree, getNodeValue, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import { CLAUDE_DESKTOP_PROFILE } from '../claudeDesktopPaths.js';
import { sameConfigPath } from '../clientPaths.js';
import { previewEnv } from './dotenvConfig.js';
import { ConfigFormatError } from './configMerge.js';
import { readProjectTrust, mergeProjectTrust } from './codexProjectTrust.js';
export { patchEnv } from './dotenvConfig.js';

type OwnedJson = 'claude-onboarding-v1';
export interface PermissionScope { kind: 'codex-execution-v1' | 'claude-execution-v1'; profile?: string }
export interface PlannedFile { path: string; before: string; after: string; existed: boolean; ownedJson?: OwnedJson; permissionScope?: PermissionScope | null; rebuilt?: true }
interface BackupEntry { path: string; backup: string | null; installedHash: string; codexRuntimeHash?: string; codexProjectTrustHash?: string; claudePreferencesHash?: string; originalHash?: string; originalAbsent?: true; rebuilt?: true; ownedJson?: OwnedJson; permissionScope?: PermissionScope }
interface BackupManifest { format: 'aurora-client-backup-v1'; agentId: string; files: BackupEntry[] }

export class PartialConfigApplyError extends Error {
  readonly configApplied: boolean;
  constructor(
    message: string,
    readonly backup: string,
    readonly appliedFiles: string[],
    readonly failedFile: string,
  ) { super(message); this.configApplied = appliedFiles.length > 0; }
}

export class PartialConfigRestoreError extends Error {
  readonly configApplied: boolean;
  readonly partialConfig: boolean;
  constructor(
    message: string,
    readonly backup: string,
    readonly appliedFiles: string[],
    readonly failedFile: string,
  ) { super(message); this.configApplied = appliedFiles.length > 0; this.partialConfig = this.configApplied; }
}

export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export class UnverifiedOriginalBackupError extends Error {
  constructor() { super('旧版备份缺少原始配置校验记录，无法确认首次接入前的权限；未单独恢复权限。请先核对原始备份并在客户端中手动设置权限。'); }
}
const MAX_CLIENT_CONFIG_BYTES = 4 * 1024 * 1024;
function checkConfigSize(file: string, bytes: number): void {
  if (bytes > MAX_CLIENT_CONFIG_BYTES) throw new Error(`配置文件超过 4 MiB，请精简后重新预览：${file}`);
}
export function checkPlannedConfigSize(file: Pick<PlannedFile, 'path' | 'after'>): void {
  checkConfigSize(file.path, Buffer.byteLength(file.after, 'utf8'));
}
type ConfigSnapshot = Pick<PlannedFile, 'path' | 'before' | 'existed'>;
export function snapshotConfigText(file: string): ConfigSnapshot {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path: file, before: '', existed: false };
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`配置路径不是普通文件：${file}`);
  checkConfigSize(file, stat.size);
  const bytes = fs.readFileSync(file);
  checkConfigSize(file, bytes.length);
  if (!isUtf8(bytes)) throw new Error(`配置文件包含无效的 UTF-8 字节，请确认文件编码后重新预览：${file}`);
  return { path: file, before: bytes.toString('utf8'), existed: true };
}
export function readText(file: string): string {
  return snapshotConfigText(file).before;
}
export function jsonObject(file: string, snapshot?: Pick<PlannedFile, 'before' | 'existed'>): Record<string, any> {
  const { before: text, existed } = snapshot ?? snapshotConfigText(file);
  if (!text && !existed) return {};
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new ConfigFormatError(`配置不是有效的 JSON 对象，已停止写入：${file}`); }
}
export function planned(file: string, after: string): PlannedFile {
  return { ...snapshotConfigText(file), after };
}
function configJson(value: unknown): string {
  const formatted = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(formatted, 'utf8') <= MAX_CLIENT_CONFIG_BYTES) return formatted;
  return JSON.stringify(value);
}
export function plannedJson(file: string | ConfigSnapshot, value: unknown): PlannedFile {
  return { ...(typeof file === 'string' ? snapshotConfigText(file) : file), after: configJson(value) };
}
export function configWriteReason(error: unknown): string | undefined {
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'EBUSY': return '配置文件正在使用，请关闭正在使用它的程序后重新预览';
    case 'EPERM': case 'EACCES': return '无法替换配置文件，请检查文件占用和目录写入权限后重新预览';
    case 'EROFS': return '配置目录只读，请检查写入权限后重新预览';
    case 'EISDIR': case 'ENOTDIR': case 'EEXIST': return '配置路径被同名文件或目录占用，请检查路径后重新预览';
    case 'ENOSPC': case 'EDQUOT': return '配置目录的可用空间或配额不足，请释放空间后重新预览';
  }
}
export function atomicWrite(file: string, content: string, expected?: { existed: boolean; content: string }): void {
  if (expected) checkConfigSize(file, Buffer.byteLength(content, 'utf8'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.aurora-${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // Windows readers can allow reads while briefly denying rename. Recheck the reviewed bytes after each wait.
    for (let delay = 20; ; delay *= 2) {
      if (expected && (fs.existsSync(file) !== expected.existed || readText(file) !== expected.content)) throw new Error('配置在写入期间被其他程序修改，已停止替换');
      try { fs.renameSync(tmp, file); break; }
      catch (error) {
        if (process.platform !== 'win32' || !expected?.existed || delay > 80 ||
            !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function backupRoot(paths: string[]): string { return path.join(path.dirname(paths[0]), '.aurora-backups'); }
function isWithin(root: string, file: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function checkBackupDirectory(root: string): void {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`备份目录不能是链接或普通文件：${root}`);
}
function checkBackupFile(root: string, file: string): void {
  if (!isWithin(root, file)) throw new Error('备份路径不属于此客户端目录');
  checkBackupDirectory(root);
  if (fs.existsSync(file) && !isWithin(fs.realpathSync(root), fs.realpathSync(file))) throw new Error('备份文件实际位置不属于此客户端目录');
}
function validateOwnership(agentId: string, file: { path: string; ownedJson?: OwnedJson }, allowed: string[]): void {
  if (file.ownedJson === undefined) return;
  if (file.ownedJson !== 'claude-onboarding-v1' || agentId !== 'claude-code'
    || path.basename(allowed[0]) !== 'settings.json' || path.basename(file.path) !== '.claude.json'
    || !allowed.some(candidate => path.resolve(candidate) === path.resolve(file.path))) throw new Error('备份中的受管字段范围无效');
  const directory = path.dirname(allowed[0]);
  const parent = path.dirname(directory);
  const candidates = [path.join(directory, '.claude.json'), ...(sameConfigPath(directory, path.join(parent, '.claude')) ? [path.join(parent, '.claude.json')] : [])];
  if (!candidates.some(candidate => sameConfigPath(candidate, file.path))) throw new Error('引导设置不属于此 Claude 配置目录');
}
function validatePermissionScope(agentId: string, file: { path: string; permissionScope?: PermissionScope | null }, allowed: string[]): void {
  const scope = file.permissionScope;
  if (scope == null) return;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).some(key => !['kind', 'profile'].includes(key))
    || path.resolve(file.path) !== path.resolve(allowed[0])
    || (scope.profile !== undefined && (typeof scope.profile !== 'string' || !scope.profile || scope.profile.length > 200 || /[\u0000-\u001f]/.test(scope.profile)))
    || !(agentId === 'codex-cli' && path.basename(file.path) === 'config.toml' && scope.kind === 'codex-execution-v1'
      || agentId === 'claude-code' && path.basename(file.path) === 'settings.json' && scope.kind === 'claude-execution-v1' && scope.profile === undefined))
    throw new Error('备份中的执行权限范围无效');
}
function onboardingObject(text: string): Record<string, any> {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('Claude 引导配置不是有效的 JSON 对象，已停止修改'); }
}
function withoutOnboarding(value: Record<string, any>): Record<string, any> { const { hasCompletedOnboarding: _, ...rest } = value; return rest; }
/** Verify the source span before masking or replacing the desktop-managed pipe value. */
function codexRuntimePipe(file: string, text: string) {
  if (path.basename(file) !== 'config.toml') return undefined;
  try {
    const parsed: any = parseToml(text.replace(/^\uFEFF/, ''));
    const value = parsed.mcp_servers?.node_repl?.env?.SKY_CUA_NATIVE_PIPE_DIRECTORY;
    const prefix = '\\\\.\\pipe\\codex-computer-use-';
    if (typeof value !== 'string' || !value.startsWith(prefix) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.slice(prefix.length))) return undefined;
    const scan = tomlLineScanner(), envTable = JSON.stringify(['mcp_servers', 'node_repl', 'env']);
    let inEnv = false, offset = 0;
    for (const line of text.split(/(?<=\n)/)) {
      const lineStart = offset, { table, array, key } = scan(line);
      offset += line.length;
      if (table !== undefined) inEnv = !array && table === envTable;
      if (!inEnv || key !== 'SKY_CUA_NATIVE_PIPE_DIRECTORY') continue;
      const match = /^([^=]+=\s*)(["'])([^\r\n]*?)\2(?=\s*(?:#.*)?\r?\n?$)/.exec(line);
      if (!match) return undefined;
      const start = lineStart + match[1].length + 1, end = start + match[3].length;
      // Keep the normalization used by existing backup manifests.
      const normalized = text.slice(0, start) + '__CODEX_RUNTIME_PIPE_UUID__' + text.slice(end);
      if ((parseToml(normalized) as any).mcp_servers?.node_repl?.env?.SKY_CUA_NATIVE_PIPE_DIRECTORY !== '__CODEX_RUNTIME_PIPE_UUID__') return undefined;
      return { value, normalized, start, end };
    }
  } catch { return undefined; }
}
export function codexRuntimeHash(file: string, text: string): string | undefined {
  const pipe = codexRuntimePipe(file, text);
  return pipe && digest(pipe.normalized);
}
const desktopPreferenceKeys = ['preferences', 'coworkUserFilesPath'] as const;
function claudePreferencesHash(text: string): string | undefined {
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!value || Array.isArray(value) || value.deploymentMode !== '3p') return undefined;
    if (Object.hasOwn(value, 'preferences') && (!value.preferences || typeof value.preferences !== 'object' || Array.isArray(value.preferences))) return undefined;
    if (Object.hasOwn(value, 'coworkUserFilesPath') && typeof value.coworkUserFilesPath !== 'string') return undefined;
    for (const key of desktopPreferenceKeys) delete value[key];
    return digest(JSON.stringify(value));
  } catch { return undefined; }
}
function isClaudePreferencesFile(agentId: string, file: string, paths: string[]): boolean {
  return agentId === 'claude-desktop' && path.basename(paths[0]) === 'claude_desktop_config.json'
    && path.basename(path.dirname(paths[0])) === 'Claude'
    && path.resolve(file) === path.resolve(path.dirname(paths[0]), '..', 'Claude-3p', 'claude_desktop_config.json');
}
function matchesCodexSnapshot(entry: BackupEntry, text: string): boolean {
  return digest(text) === entry.installedHash || !!entry.codexRuntimeHash && codexRuntimeHash(entry.path, text) === entry.codexRuntimeHash;
}
function codexProjectHash(file: string, withoutTables: string): string {
  const pipe = codexRuntimeHash(file, withoutTables);
  // Distinguish a real runtime pipe from a user writing the literal normalization marker.
  return digest(pipe ? 'pipe:' + pipe : 'bytes:' + digest(withoutTables));
}
function installedMatches(agentId: string, entry: BackupEntry, current: string): boolean {
  if (entry.ownedJson) return onboardingObject(current).hasCompletedOnboarding === true;
  if (matchesCodexSnapshot(entry, current) || entry.claudePreferencesHash && claudePreferencesHash(current) === entry.claudePreferencesHash) return true;
  if (agentId !== 'codex-cli' || path.basename(entry.path) !== 'config.toml') return false;
  if (entry.backup ? !entry.originalHash : !entry.originalAbsent) return false;
  const latest = readProjectTrust(current, tomlLineScanner);
  if (!latest) return false;
  if (entry.codexProjectTrustHash) return codexProjectHash(entry.path, latest.withoutTables) === entry.codexProjectTrustHash;
  // Old manifests contain an exact installed hash. Reconstruct original trust data and require that same checksum.
  const baseline = entry.backup ? readText(entry.backup) : '';
  if (entry.originalHash && digest(baseline) !== entry.originalHash) return false;
  const original = readProjectTrust(baseline, tomlLineScanner);
  return !!original && matchesCodexSnapshot(entry, mergeProjectTrust(latest, original));
}
function desktopSealedConflict(agentId: string, file: string, current: string): string | undefined {
  if (agentId !== 'claude-desktop' || path.basename(file) !== CLAUDE_DESKTOP_PROFILE + '.json') return;
  try {
    const key = JSON.parse(current.replace(/^\uFEFF/, '')).inferenceGatewayApiKey;
    if (typeof key === 'string' && key.startsWith('__sealed__:v1:')) return 'Claude 桌面版的网关配置已变化，当前密钥由客户端加密保存。云桥无法核实它与接入时的密钥一致，已保留此配置。请在 Claude 桌面版的第三方配置中核对或切换网关，原始备份仍可供核对。';
  } catch { /* Use the standard conflict message for an unreadable profile. */ }
}
function restoredContent(agentId: string, entry: BackupEntry, current: string): string | null {
  let originalText = entry.backup ? readText(entry.backup) : null;
  if (entry.originalHash && digest(originalText!) !== entry.originalHash) throw new Error('原始配置备份校验失败，已停止恢复');
  if (entry.codexRuntimeHash && originalText !== null) {
    const original = codexRuntimePipe(entry.path, originalText), live = codexRuntimePipe(entry.path, current);
    if (original && live && original.value !== live.value) {
      const value = originalText[original.start - 1] === '"' ? JSON.stringify(live.value).slice(1, -1) : live.value;
      originalText = originalText.slice(0, original.start) + value + originalText.slice(original.end);
    }
  }
  if (agentId === 'codex-cli' && path.basename(entry.path) === 'config.toml' && (entry.originalHash || entry.originalAbsent)) {
    const original = readProjectTrust(originalText ?? '', tomlLineScanner), latest = readProjectTrust(current, tomlLineScanner);
    if (original && latest) {
      // A fresh configuration started without any of the original trust tables.
      // Their absence does not mean the user deliberately removed them later.
      const result = mergeProjectTrust(original, latest, entry.rebuilt);
      return originalText === null && !result ? null : result;
    }
  }
  if (entry.claudePreferencesHash) {
    let original;
    try { original = originalText === null ? {} : JSON.parse(originalText.replace(/^\uFEFF/, '')); }
    catch { return originalText; } // A confirmed rebuild may have backed up malformed JSON.
    if (!original || typeof original !== 'object' || Array.isArray(original)) return originalText;
    const latest = JSON.parse(current.replace(/^\uFEFF/, ''));
    if (desktopPreferenceKeys.some(key => JSON.stringify(latest[key]) !== JSON.stringify(original[key]))) {
      for (const key of desktopPreferenceKeys) {
        if (Object.hasOwn(latest, key)) original[key] = latest[key]; else delete original[key];
      }
      return configJson(original);
    }
  }
  if (!entry.ownedJson) return originalText;
  const value = onboardingObject(current), original = originalText === null ? {} : onboardingObject(originalText);
  if (value.hasCompletedOnboarding !== true) throw new Error('Claude 引导标记已被其他程序修改，已停止恢复');
  // If no unrelated fields changed, preserve the first original bytes exactly.
  if (JSON.stringify(withoutOnboarding(value)) === JSON.stringify(withoutOnboarding(original))) return originalText;
  if (Object.hasOwn(original, 'hasCompletedOnboarding')) value.hasCompletedOnboarding = original.hasCompletedOnboarding;
  else delete value.hasCompletedOnboarding;
  if (originalText === null && !Object.keys(value).length) return null;
  return configJson(value);
}
function loadManifest(file: string, agentId: string, allowed: string[]): BackupManifest {
  const root = backupRoot(allowed);
  checkBackupFile(root, file);
  let manifest: BackupManifest;
  try { manifest = JSON.parse(readText(file)); } catch { throw new Error(`无法读取有效的配置备份，请检查备份文件：${file}`); }
  if (!manifest || manifest.format !== 'aurora-client-backup-v1' || manifest.agentId !== agentId || !Array.isArray(manifest.files) || !manifest.files.length)
    throw new Error('备份格式不匹配；请手动检查旧版备份');
  for (const e of manifest.files) {
    const allowedPath = e && typeof e.path === 'string' && allowed.find(p => sameConfigPath(p, e.path));
    if (!allowedPath || !/^[a-f0-9]{64}$/.test(e.installedHash) || (e.originalHash !== undefined && (e.backup === null || !/^[a-f0-9]{64}$/.test(e.originalHash))) || (e.backup !== null && typeof e.backup !== 'string') || (e.backup !== null && !isWithin(root, e.backup)))
      throw new Error('备份包含不属于此客户端的文件');
    e.path = allowedPath;
    if (e.codexRuntimeHash !== undefined && (agentId !== 'codex-cli' || path.basename(e.path) !== 'config.toml' || !/^[a-f0-9]{64}$/.test(e.codexRuntimeHash))) throw new Error('运行时配置校验记录无效');
    if (e.codexProjectTrustHash !== undefined && (agentId !== 'codex-cli' || path.basename(e.path) !== 'config.toml' || typeof e.codexProjectTrustHash !== 'string' || !/^[a-f0-9]{64}$/.test(e.codexProjectTrustHash))) throw new Error('Codex 项目信任配置校验记录无效');
    if (e.claudePreferencesHash !== undefined && (!isClaudePreferencesFile(agentId, e.path, allowed) || !/^[a-f0-9]{64}$/.test(e.claudePreferencesHash))) throw new Error('Claude 桌面偏好校验记录无效');
    if (e.originalAbsent !== undefined && (e.originalAbsent !== true || e.backup !== null)) throw new Error('备份中的原始配置不存在记录无效');
    if (e.rebuilt !== undefined && (e.rebuilt !== true || e.backup === null || e.ownedJson || !e.originalHash)) throw new Error('备份清单中的重建记录无效');
    if (e.backup !== null) checkBackupFile(root, e.backup);
    // Older manifests have only a byte hash. Reconstruct the original adapter
    // write and grant preference merging only when that exact write is proven.
    if (!e.claudePreferencesHash && isClaudePreferencesFile(agentId, e.path, allowed)) {
      const original = e.backup === null ? null : readText(e.backup);
      if (original === null ? e.originalAbsent === true : digest(original) === e.originalHash) {
        const data = original === null ? {} : JSON.parse(original.replace(/^\uFEFF/, ''));
        const installed = JSON.stringify({ ...data, deploymentMode: '3p' }, null, 2) + '\n';
        if (digest(installed) === e.installedHash) e.claudePreferencesHash = claudePreferencesHash(installed);
      }
    }
    validateOwnership(agentId, e, allowed);
    validatePermissionScope(agentId, e, allowed);
  }
  if (new Set(manifest.files.map(e => path.resolve(e.path))).size !== manifest.files.length) throw new Error('备份存在重复路径');
  return manifest;
}

/** Validated snapshots for selective edits. Contents stay in the main process. */
export function managedPlanSnapshot(agentId: string, backup: string, allowed: string[]): { revision: string; files: Array<PlannedFile & { original: string | null }> } {
  const manifestText = readText(backup), manifest = loadManifest(backup, agentId, allowed);
  const files = manifest.files.map(entry => {
    if (entry.backup === null ? entry.originalAbsent !== true : !entry.originalHash) throw new UnverifiedOriginalBackupError();
    const before = readText(entry.path);
    if (!fs.existsSync(entry.path) || !installedMatches(agentId, entry, before)) throw new Error('客户端配置已被其他程序修改，请先处理冲突；未恢复权限');
    if (entry.backup && !fs.existsSync(entry.backup)) throw new Error('首次接入前备份已丢失，无法单独恢复权限');
    const original = entry.backup ? readText(entry.backup) : null;
    if (entry.originalHash && digest(original!) !== entry.originalHash) throw new Error('原始配置备份校验失败，未恢复权限');
    return { path: entry.path, before, after: before, existed: true, original, ...(entry.ownedJson ? { ownedJson: entry.ownedJson } : {}), ...(entry.permissionScope ? { permissionScope: entry.permissionScope } : {}) };
  });
  return { revision: digest(JSON.stringify([manifestText, files])), files };
}

/** Read only validated managed paths when an optional file must remain restorable. */
export function backupPlanFiles(agentId: string, backup: string, allowed: string[]): Pick<BackupEntry, 'path' | 'ownedJson'>[] {
  return loadManifest(backup, agentId, allowed).files.map(({ path, ownedJson }) => ({ path, ownedJson }));
}

/** Match one installed file without reading other credentials or the original backup contents. */
export function matchesInstalledFile(agentId: string, backup: string, allowed: string[], file: ConfigSnapshot): boolean {
  const entry = loadManifest(backup, agentId, allowed).files.find(item => sameConfigPath(item.path, file.path));
  return file.existed && !!entry && entry.installedHash === digest(file.before);
}

/** The action layer uses the same validated manifest and merged restore bytes as the adapter. */
export function expectedPlanFiles(agentId: string, backup: string | undefined, files: { path: string; existed: boolean; content: string }[], restoring = false): Map<string, { existed: boolean; hash: string }> {
  if (!backup || !files.length) throw new Error('缺少可核验的客户端备份');
  const manifest = loadManifest(backup, agentId, files.map(file => file.path));
  const expected = new Map(files.map(file => [file.path, { existed: file.existed, hash: digest(file.content) }]));
  for (const entry of manifest.files) {
    const file = files.find(file => path.resolve(file.path) === path.resolve(entry.path))!;
    if (restoring) {
      if (entry.backup !== null && !fs.existsSync(entry.backup)) throw new Error('客户端原始备份丢失');
      const content = restoredContent(agentId, entry, file.content);
      expected.set(file.path, { existed: content !== null, hash: digest(content ?? '') });
    } else expected.set(file.path, { existed: true, hash: entry.installedHash });
  }
  if (!restoring && manifest.files.length !== files.length) throw new Error('客户端备份记录不完整');
  return expected;
}

// Preserve the original recovery point when the user explicitly saves the
// same multi-file plan again after a partial write. Keep only checksums and
// paths in memory. Never retry a write automatically.
const partialPlans = new Map<string, { manifest: string; hash: string; revision: string }>();
const partialKey = (agentId: string, files: PlannedFile[], previousBackup?: string) =>
  JSON.stringify([agentId, previousBackup, files.map(f => f.path)]);
function partialRevision(files: PlannedFile[], written: string[] = []) {
  return digest(JSON.stringify(files.map(file => {
    const applied = written.includes(file.path);
    return [file.path, applied || file.existed, digest(applied ? file.after : file.before), digest(file.after), file.ownedJson, file.permissionScope];
  })));
}

/** Back up every file before writing any file, and preserve the first connection's originals. */
export function applyPlan(agentId: string, files: PlannedFile[], previousBackup?: string): string {
  if (!files.length) throw new Error('没有可应用的配置');
  const allowed = files.map(f => f.path);
  for (const file of files) {
    checkPlannedConfigSize(file);
    validateOwnership(agentId, file, allowed);
    validatePermissionScope(agentId, file, allowed);
    if (file.ownedJson) {
      const before = file.existed ? onboardingObject(file.before) : {}, after = onboardingObject(file.after);
      if (after.hasCompletedOnboarding !== true || JSON.stringify(withoutOnboarding(before)) !== JSON.stringify(withoutOnboarding(after))) throw new Error('引导设置计划只能更新 hasCompletedOnboarding 字段');
    }
  }
  const key = partialKey(agentId, files, previousBackup);
  const pending = partialPlans.get(key);
  const resume = pending && pending.revision === partialRevision(files) ? pending : undefined;
  const priorManifest = resume?.manifest ?? previousBackup;
  const previous = priorManifest ? loadManifest(priorManifest, agentId, allowed) : undefined;
  if (resume && digest(readText(resume.manifest)) !== resume.hash) throw new Error('部分写入时的备份清单已变化，请先核对原件再保存');
  const root = backupRoot(allowed);
  const stamp = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const manifest: BackupManifest = { format: 'aurora-client-backup-v1', agentId, files: [] };
  const originals = new Map<string, string>();
  // Detect edits since preview/build, before creating backups or changing the configuration.
  for (const f of files) {
    if (fs.existsSync(f.path) !== f.existed || readText(f.path) !== f.before) throw new Error('配置刚被其他程序修改，请重新预览');
    const old = previous?.files.find(e => e.path === f.path);
    if (old && !resume && (!f.existed || !installedMatches(agentId, old, f.before))) throw new Error(desktopSealedConflict(agentId, f.path, f.before) ?? `配置在上次接入后有外部修改，请先处理冲突：${f.path}`);
    if (old?.ownedJson && f.ownedJson !== old.ownedJson) throw new Error('不能丢弃引导设置的受管字段备份');
    let backup = old?.backup;
    let originalHash = old?.originalHash;
    let originalAbsent = old?.originalAbsent;
    if (old && backup !== null) {
      if (!backup || !fs.existsSync(backup)) throw new Error('首次接入前的备份已丢失，已停止切换');
      const original = readText(backup);
      if (originalHash && digest(original) !== originalHash) throw new Error('首次接入前备份校验失败，已停止切换');
      // Legacy originals remain usable for full restore, but reading them now
      // cannot establish that they still contain the first connection's bytes.
    }
    if (!old) {
      backup = f.existed ? path.join(root, `${stamp}-${manifest.files.length}.original`) : null;
      if (backup) { originals.set(backup, f.before); originalHash = digest(f.before); }
      else originalAbsent = true;
    }
    const permissionScope = f.permissionScope === undefined ? old?.permissionScope : f.permissionScope;
    const runtimeHash = agentId === 'codex-cli' ? codexRuntimeHash(f.path, f.after) : undefined;
    const trust = agentId === 'codex-cli' && path.basename(f.path) === 'config.toml' ? readProjectTrust(f.after, tomlLineScanner) : undefined;
    const trustHash = trust ? codexProjectHash(f.path, trust.withoutTables) : undefined;
    const preferencesHash = isClaudePreferencesFile(agentId, f.path, allowed) ? claudePreferencesHash(f.after) : undefined;
    manifest.files.push({ path: f.path, backup: backup ?? null, installedHash: digest(f.after),
      ...(f.rebuilt || old?.rebuilt ? { rebuilt: true } : {}),
      ...(runtimeHash ? { codexRuntimeHash: runtimeHash } : {}), ...(trustHash ? { codexProjectTrustHash: trustHash } : {}),
      ...(preferencesHash ? { claudePreferencesHash: preferencesHash } : {}), ...(originalHash ? { originalHash } : {}),
      ...(originalAbsent ? { originalAbsent } : {}), ...(f.ownedJson ? { ownedJson: f.ownedJson } : {}), ...(permissionScope ? { permissionScope } : {}) });
  }
  const manifestPath = path.join(root, `${agentId}-${stamp}.json`);
  const created: string[] = [];
  const serialized = JSON.stringify(manifest, null, 2);
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    checkBackupDirectory(root);
    // mkdir's mode is ignored for directories created by older builds.
    if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
    for (const [file, content] of originals) {
      const fd = fs.openSync(file, 'wx', 0o600);
      created.push(file);
      try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      const saved = snapshotConfigText(file);
      if (!saved.existed || saved.before !== content) throw new Error('原配置备份写入校验失败，未修改客户端配置');
    }
    atomicWrite(manifestPath, serialized);
    created.push(manifestPath);
    if (readText(manifestPath) !== serialized) throw new Error('备份清单写入校验失败，未修改客户端配置');
  } catch (error) {
    const remaining: string[] = [];
    for (const file of created) {
      try { fs.rmSync(file, { force: true }); } catch { remaining.push(file); }
    }
    if (remaining.length) throw new Error(`创建接入备份失败，请检查未清除的备份文件：${remaining.join('、')}`);
    const reason = configWriteReason(error);
    if (reason) throw new Error('无法完成原配置备份，尚未替换客户端文件。' + reason + '。备份目录 ' + root);
    throw error;
  }
  const written: PlannedFile[] = [];
  let attempted = '';
  let writing: PlannedFile | undefined;
  try {
    for (const f of files) {
      attempted = f.path;
      if (fs.existsSync(f.path) !== f.existed || readText(f.path) !== f.before) throw new Error('配置刚被其他程序修改，请重新预览');
      if (f.existed && f.before === f.after) continue;
      writing = f;
      atomicWrite(f.path, f.after, { existed: f.existed, content: f.before });
      written.push(f);
      writing = undefined;
    }
  } catch (error) {
    // Every completed atomic rename is reported as applied, even when another
    // process changed the file immediately afterwards. This keeps the manual
    // recovery list complete and avoids suggesting that an external replacement
    // can safely be overwritten by an automatic rollback.
    const appliedFiles = written.map(f => f.path);
    // Some filesystems report a late error after replacing the destination.
    // Check only the in-flight write, never an unrelated future plan entry.
    if (writing) {
      try {
        const visible = snapshotConfigText(writing.path);
        if (visible.existed && visible.before === writing.after) appliedFiles.push(writing.path);
      } catch { /* The failed path remains in the manual recovery message. */ }
    }
    const reason = configWriteReason(error) ?? '配置写入失败或遇到外部修改';
    if (appliedFiles.length && files.length > 1) {
      while (partialPlans.size >= 64) partialPlans.delete(partialPlans.keys().next().value!);
      partialPlans.set(key, { manifest: manifestPath, hash: digest(serialized), revision: partialRevision(files, appliedFiles) });
    }
    const message = appliedFiles.length
      ? `${reason}：${attempted}；已有部分配置写入，已保留，不会自动恢复。已写入路径：${appliedFiles.join('、')}。请先检查客户端配置，需要恢复时根据备份清单手动还原：${manifestPath}`
      : `${reason}：${attempted}；客户端配置尚未写入。原始备份已保留：${manifestPath}`;
    throw new PartialConfigApplyError(message, manifestPath, appliedFiles, attempted);
  }
  partialPlans.delete(key);
  return manifestPath;
}

export function restorePlan(agentId: string, backup: string | undefined, allowed: string[]): void {
  if (!backup) throw new Error('没有接入前备份，未修改客户端配置');
  const manifest = loadManifest(backup, agentId, allowed);
  const before = manifest.files.map(e => {
    const current = readText(e.path);
    if (!fs.existsSync(e.path) || !installedMatches(agentId, e, current)) throw new Error(desktopSealedConflict(agentId, e.path, current) ?? `配置在接入后有修改，已停止恢复以保留你的改动：${e.path}`);
    if (e.backup && !fs.existsSync(e.backup)) throw new Error(`原始备份丢失：${e.backup}`);
    const restored = restoredContent(agentId, e, current);
    if (restored !== null) checkConfigSize(e.path, Buffer.byteLength(restored, 'utf8'));
    return { entry: e, current, restored };
  });
  const restored: typeof before = [];
  let attempted = '';
  let restoring: typeof before[number] | undefined;
  try {
    for (const f of before) {
      attempted = f.entry.path;
      if (!fs.existsSync(f.entry.path) || readText(f.entry.path) !== f.current) throw new Error('恢复过程中配置被其他程序修改');
      if (f.restored === f.current) continue;
      restoring = f;
      if (f.restored === null) fs.unlinkSync(f.entry.path);
      else atomicWrite(f.entry.path, f.restored, { existed: true, content: f.current });
      restored.push(f);
      restoring = undefined;
    }
  } catch (error) {
    // A failed restore must leave every completed restore in place. A second
    // write here could overwrite a client's newer configuration or fail again.
    // Include paths known to have been restored, plus a path whose atomic
    // rename completed before the operation reported its error. Keep external
    // edits in place and let the failed path identify the point of conflict.
    const applied = restored.map(file => file.entry.path);
    if (restoring) {
      try {
        const visible = snapshotConfigText(restoring.entry.path);
        if (visible.existed === (restoring.restored !== null) && visible.before === (restoring.restored ?? '')) applied.push(restoring.entry.path);
      } catch { /* The attempted path below is enough to direct manual inspection. */ }
    }
    const reason = configWriteReason(error) ?? '恢复配置失败或遇到外部修改';
    const message = applied.length
      ? `${reason}：${attempted}；原配置已有部分恢复，已保留，不会自动撤回。已恢复的路径：${applied.join('、')}。请先检查客户端配置，需要继续恢复时按备份清单手动处理：${backup}`
      : `${reason}：${attempted}；原始配置尚未写入。原始备份仍保留：${backup}`;
    throw new PartialConfigRestoreError(message, backup, applied, attempted);
  }
}

/** Full restoration uses the same validated bytes as restorePlan, including supported legacy backups. */
export function restorePlanSnapshot(agentId: string, backup: string, allowed: string[]): { revision: string; files: Array<PlannedFile & { afterExisted: boolean }> } {
  const manifestText = readText(backup), manifest = loadManifest(backup, agentId, allowed);
  const files = manifest.files.map(entry => {
    const before = readText(entry.path);
    if (!fs.existsSync(entry.path) || !installedMatches(agentId, entry, before)) throw new Error('客户端配置在接入后已变化，未恢复');
    if (entry.backup && !fs.existsSync(entry.backup)) throw new Error('原始配置备份已丢失');
    const after = restoredContent(agentId, entry, before);
    return { path: entry.path, before, after: after ?? '', existed: true, afterExisted: after !== null };
  });
  return { revision: digest(JSON.stringify([manifestText, files])), files };
}

/** Read-only verification. No config content, credentials or paths escape this result. */
export function inspectAppliedPlan(agentId: string, backup: string, allowed: string[]): { backupReadable: boolean; unchanged: boolean } {
  if (!allowed.length) throw new Error('无法确定配置目录');
  const manifest = loadManifest(backup, agentId, allowed);
  let backupReadable = true, unchanged = true;
  for (const entry of manifest.files) {
    try {
      if (entry.backup !== null) {
        if (!fs.existsSync(entry.backup)) backupReadable = false;
        else { const original = readText(entry.backup); if (entry.originalHash && digest(original) !== entry.originalHash) backupReadable = false; if (entry.ownedJson) onboardingObject(original); }
      }
    } catch { backupReadable = false; }
    try {
      if (!fs.existsSync(entry.path) || !installedMatches(agentId, entry, readText(entry.path))) unchanged = false;
    } catch { unchanged = false; }
  }
  return { backupReadable, unchanged };
}

type TomlValue = string | number | boolean | null;
function toml(value: Exclude<TomlValue, null>): string { return typeof value === 'string' ? JSON.stringify(value) : String(value); }
function tableIdentity(section: string): string {
  if (!section) return '';
  let value: any = parseToml(`[${section}]\n__yunqiao_edit_marker = true`);
  const parts: string[] = [];
  while (value && typeof value === 'object' && value.__yunqiao_edit_marker !== true) {
    const keys = Object.keys(value);
    if (keys.length !== 1 || Array.isArray(value[keys[0]])) throw new Error('不支持修改此 TOML 表');
    parts.push(keys[0]); value = value[keys[0]];
  }
  return JSON.stringify(parts);
}
/** Track TOML continuations so table-like text inside strings and arrays stays data. */
export function tomlLineScanner() {
  let multiline = '', depth = 0;
  return (line: string) => {
    const continuation = !!multiline || depth > 0;
    const headerText = line.replace(/("(?:[^"\\]|\\.)*"|'[^']*')|#.*/g, (match, quoted) => quoted || '');
    const header = !continuation && /^\s*\[(.+)\]\s*$/.exec(headerText);
    const array = !!header && header[1].startsWith('[');
    const table = header ? tableIdentity(array ? header[1].slice(1, -1).trim() : header[1].trim()) : undefined;
    const assignment = !continuation && /^\s*([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*=/.exec(line);
    const key = assignment ? Object.keys(parseToml(`${assignment[1]} = true`))[0] : undefined;
    for (let i = 0; i < line.length; i++) {
      if (multiline) {
        if (multiline === '"' && line[i] === '\\') { i++; continue; }
        if (line.slice(i, i + 3) === multiline.repeat(3)) {
          const quote = multiline; multiline = ''; i += 2;
          while (line[i + 1] === quote) i++;
        }
        continue;
      }
      const c = line[i];
      if (c === '#') break;
      if (c === '"' || c === "'") {
        if (line.slice(i, i + 3) === c.repeat(3)) { multiline = c; i += 2; continue; }
        for (i++; i < line.length; i++) {
          if (c === '"' && line[i] === '\\') { i++; continue; }
          if (line[i] === c) break;
        }
      } else if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') depth--;
    }
    return { table, array, key, continuation, continues: !!multiline || depth > 0 };
  };
}
// TOML forbids extending an inline table with a section header. Only expand a
// direct ancestor of the target, and verify the whole document before editing it.
function expandInlineAncestor(src: string, target: string): string | undefined {
  const parts: string[] = JSON.parse(target);
  const scan = tomlLineScanner(), lines = src.replace(/^\uFEFF/, '').split(/\r?\n/);
  // The parser's Date representation can lose fractional seconds when serialized.
  const containsDate = (node: unknown): boolean => node instanceof Date
    || (!!node && typeof node === 'object' && Object.values(node).some(containsDate));
  let parent: string[] | undefined = [];
  for (const [i, line] of lines.entries()) {
    const { table, array, continuation, continues } = scan(line);
    if (table !== undefined) parent = array ? undefined : JSON.parse(table);
    if (!parent || continuation || continues || table !== undefined || parent.length >= parts.length
      || !parent.every((part, index) => parts[index] === part) || !/=\s*\{/.test(line)) continue;
    const unquoted = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, match => ' '.repeat(match.length));
    const equal = unquoted.indexOf('='), comment = unquoted.indexOf('#');
    if (equal < 0 || (comment >= 0 && comment < equal) || !/^\s*\{/.test(unquoted.slice(equal + 1))) continue;
    const keyPath: string[] = JSON.parse(tableIdentity(line.slice(0, equal).trim()));
    const remaining = parts.slice(parent.length);
    if (!keyPath.every((part, index) => remaining[index] === part)) continue;
    const options = { integersAsBigInt: true } as const;
    const inline = parseToml(line, options);
    if (containsDate(inline)) return;
    let nested = inline;
    for (const part of parent.slice().reverse()) nested = { [part]: nested };
    const expanded = stringifyToml(nested, { numbersAsFloat: true });
    lines[i] = comment < 0 ? '' : line.slice(comment);
    const result = lines.join('\n') + '\n' + expanded;
    if (isDeepStrictEqual(parseToml(src.replace(/^\uFEFF/, ''), options), parseToml(result, options))) return result;
    return;
  }
}

/** Edits only the named table; unrelated tables and comments retain their original text. */
export function patchToml(src: string, section: string, values: Record<string, TomlValue>): string {
  try { parseToml(src.replace(/^\uFEFF/, '')); } catch { throw new ConfigFormatError('原配置不是有效的 TOML，已停止修改'); }
  const lines = src.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out: string[] = [];
  const target = tableIdentity(section);
  let current = '';
  let found = section === '', skipping = false;
  const written = new Set<string>();
  const scan = tomlLineScanner();
  const appendMissing = () => {
    for (const [key, value] of Object.entries(values)) {
      if (!written.has(key) && value !== null) out.push(`${key} = ${toml(value)}`);
      written.add(key);
    }
  };
  for (const line of lines) {
    const { table, array, key, continues } = scan(line);
    if (table !== undefined) {
      if (current === target) appendMissing();
      current = array ? '@array:' + table : table;
      if (current === target) found = true;
    }
    const replace = current === target && key !== undefined && Object.hasOwn(values, key);
    if (replace) {
      if (!written.has(key) && values[key] !== null) out.push(`${key} = ${toml(values[key]!)}`);
      written.add(key);
    } else if (!skipping) out.push(line);
    skipping = (skipping || replace) && continues;
  }
  if (current === target) appendMissing();
  if (!found) { out.push('', `[${section}]`); appendMissing(); }
  const result = out.join('\n').trimEnd() + '\n';
  try { parseToml(result); } catch {
    let expanded: string | undefined;
    if (!found && target) {
      try { expanded = expandInlineAncestor(src, target); }
      catch { /* Unsupported representations must not be rewritten. */ }
    }
    if (expanded) return patchToml(expanded, section, values);
    throw new ConfigFormatError('此 TOML 结构无法安全修改，原配置已保留，请检查内联表或重复键');
  }
  return result;
}

/** Preview must not disclose previous provider credentials or arbitrary MCP env secrets. */
export function redactConfig(text: string, file?: string): string {
  if (file && path.basename(file) === '.env') return previewEnv(text);
    const visit = (v: any, key = ''): any => {
      if (typeof v === 'string' && /key|token|secret|password|authorization|credential/i.test(key)) return v ? '••••••••' : '';
      if (key.toLowerCase() === 'headers' && v && typeof v === 'object') return Object.fromEntries(Object.keys(v).map(name => [name, '••••••••']));
      if (Array.isArray(v)) return v.map(x => visit(x, key));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, k)]));
      return v;
    };
  const source = text.replace(/^\uFEFF/, '');
  try {
    return JSON.stringify(visit(JSON.parse(source)), null, 2);
  } catch {
    // Comments may themselves contain credentials. Preview only the parsed settings.
    if (/^\s*(?:\{|\/\/|\/\*)/.test(source)) {
      const errors: ParseError[] = [], root = parseTree(source, errors, { allowTrailingComma: true });
      if (!errors.length && root?.type === 'object') return JSON.stringify(visit(getNodeValue(root)), null, 2);
    }
    try { return stringifyToml(visit(parseToml(text))); } catch { /* Legacy env snippets use the line fallback below. */ }
    return text.replace(/^(\s*[\w-]*(?:key|token|secret|password|authorization|credential)[\w-]*\s*=).*$/gim, '$1 "••••••••"');
  }
}
