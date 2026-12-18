import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../core/agents/configFiles.js';
import { codexHome } from '../core/codex.js';
import { repairRoot } from '../core/historyRepairIO.js';
import type { AuroraStore } from '../core/store/index.js';

// The desktop process parses the complete JSON in memory. Apply the same byte
// budget to manual exports, pre-import snapshots and selected input files.
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
function checkBackupSize(bytes: number): void {
  if (bytes > MAX_BACKUP_BYTES) throw new Error('配置备份超过 64 MiB，无法作为单个文件导出或导入。');
}

const storeFiles = new Set([
  'settings.json', 'providers.json', 'groups.json', 'plugins.json', 'agents.json', 'pricing.json',
  'extensions.json', 'extension-native.json', 'extension-work-view.json', 'extension-session-undo.json',
  'extension-catalog-public.json', 'extension-catalog-full.json', 'codex-model-catalog.json',
  'codex-official-models.json', 'inject-scripts.json', 'local-client-imports.json', 'provider-balances.json',
]);

/** Resolve junction/symlink parents even when the proposed file does not exist yet. */
function canonicalPath(file: string): string {
  try { return fs.realpathSync.native(file); }
  catch (error: any) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = path.dirname(file);
    return parent === file ? file : path.join(canonicalPath(parent), path.basename(file));
  }
}

export function writeManualConfigBackup(file: string, store: AuroraStore, protectedFiles: string[]): void {
  const absolute = path.resolve(file);
  // Atomic replacement writes the selected directory entry even if the entry itself is a symlink.
  const destination = path.join(canonicalPath(path.dirname(absolute)), path.basename(absolute));
  const storeRoot = canonicalPath(path.resolve(store.dir));
  const relative = path.relative(storeRoot, destination);
  // macOS also supports case-sensitive volumes. Probe only the existing live settings.
  const upperSettings = process.platform === 'darwin' && fs.statSync(path.join(storeRoot, 'SETTINGS.JSON'), { throwIfNoEntry: false });
  const lowerSettings = upperSettings && fs.statSync(path.join(storeRoot, 'settings.json'), { throwIfNoEntry: false });
  const ignoreCase = process.platform === 'win32' || (upperSettings && lowerSettings && upperSettings.ino === lowerSettings.ino && upperSettings.dev === lowerSettings.dev);
  const name = ignoreCase ? relative.toLowerCase() : relative;
  const reserved = storeFiles.has(name) || /^(?:catalog-[\da-f]{20}|codex-api-model-catalog(?:-\d+)?|models_[a-z\d]{8}|before-import-\d+(?:-[\da-f-]+)?)\.json$/i.test(name);
  const directories = ['usage', 'extensions', 'codex-plus-plugin-market', 'codex-instances', 'client-configuration-switches', 'client-history-switches', 'client-configuration-locks'];
  const candidates = [...protectedFiles, ...Array.from(storeFiles, name => path.join(storeRoot, name))];
  const selectedStat = fs.statSync(absolute, { throwIfNoEntry: false });
  const isManagedFile = candidates.some(candidate => {
    const absoluteCandidate = path.resolve(candidate);
    if (path.relative(absoluteCandidate, absolute) === '') return true;
    try {
      const candidateEntry = path.join(canonicalPath(path.dirname(absoluteCandidate)), path.basename(absoluteCandidate));
      if (path.relative(candidateEntry, destination) === '' || path.relative(canonicalPath(absoluteCandidate), destination) === '') return true;
      const current = selectedStat && fs.statSync(absoluteCandidate, { throwIfNoEntry: false });
      return !!(current && selectedStat && current.ino === selectedStat.ino && current.dev === selectedStat.dev);
    }
    catch { return false; } // An inaccessible optional client directory must not block exports elsewhere.
  });
  const backupDirectories = [
    repairRoot({ home: codexHome() }),
    ...protectedFiles.map(candidate => path.resolve(path.dirname(candidate), '.aurora-backups')),
  ];
  const backupDir = backupDirectories.some(candidate => {
    try {
      const directory = canonicalPath(path.resolve(candidate));
      const nested = path.relative(directory, destination);
      return nested === '' || (nested !== '..' && !nested.startsWith('..' + path.sep) && !path.isAbsolute(nested));
    } catch { return false; }
  });
  if (reserved || isManagedFile || backupDir || directories.includes(name.split(path.sep)[0])) {
    throw new Error('所选位置用于正在使用的配置或恢复记录，请另选备份文件名或目录。');
  }
  writeConfigBackup(file, store.exportAll());
}

export function writeConfigBackup(file: string, snapshot: unknown): void {
  const text = JSON.stringify(snapshot, null, 2);
  checkBackupSize(Buffer.byteLength(text, 'utf8'));
  atomicWrite(file, text);
}

export function readConfigBackup(file: string): unknown {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('请选择 JSON 配置备份文件。');
    checkBackupSize(stat.size);
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw new Error('读取期间配置备份已变化，请重新选择文件。');
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('读取期间配置备份已变化，请重新选择文件。');
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
    catch { throw new Error('配置备份不是有效的 UTF-8 JSON 文件，请重新选择文件。'); }
  } finally { fs.closeSync(fd); }
}
