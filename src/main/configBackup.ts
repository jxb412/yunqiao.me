import fs from 'node:fs';
import { atomicWrite } from '../core/agents/configFiles.js';

// The desktop process parses the complete JSON in memory. Apply the same byte
// budget to manual exports, pre-import snapshots and selected input files.
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
function checkBackupSize(bytes: number): void {
  if (bytes > MAX_BACKUP_BYTES) throw new Error('配置备份超过 64 MiB，无法作为单个文件导出或导入。');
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
