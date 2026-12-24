import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const contentHash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function decodeJsonBytes<T>(bytes: Buffer, file: string): T {
  let text: string;
  try { text = utf8.decode(bytes); }
  catch { throw new Error(`配置文件含无效的 UTF-8 字节，请检查编码或从备份恢复：${file}`); }
  try { return JSON.parse(text) as T; }
  catch { throw new Error(`无法读取配置 ${file}：JSON 格式无效，请从备份恢复`); }
}

/**
 * JSON 存储：保存成功前完成原子写，避免退出时丢失最后一次配置。
 * 备份就是把 data 目录拷走。
 */
export class JsonFile<T> {
  private cache: T | null = null;
  private cachedRevision: string | null | undefined;
  private dirty = false;
  private expectedRevision: string | null | undefined;

  constructor(
    private file: string,
    private fallback: () => T,
  ) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  read(): T {
    if (this.cachedRevision !== undefined) return this.cache as T;
    let bytes: Buffer;
    try { bytes = fs.readFileSync(this.file); }
    catch (error: any) {
      if (error?.code !== 'ENOENT') throw new Error(`无法读取配置 ${this.file}：请检查文件权限和磁盘状态`);
      this.cache = this.fallback();
      this.cachedRevision = null;
      return this.cache;
    }
    this.cache = decodeJsonBytes<T>(bytes, this.file);
    this.cachedRevision = contentHash(bytes);
    return this.cache;
  }

  write(value: T): void {
    this.cache = value;
    this.dirty = true;
    try { this.flush(); }
    catch (error) { this.invalidate(); this.dirty = false; throw error; }
  }

  update(fn: (cur: T) => T): T {
    const next = fn(this.read());
    this.write(next);
    return next;
  }

  flush(): void {
    if (!this.dirty) return;
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const text = JSON.stringify(this.cache, null, 2);
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      const expected = this.expectedRevision !== undefined ? this.expectedRevision : this.cachedRevision;
      if (expected !== undefined && this.revision() !== expected) throw new Error(`配置已变化，保留当前文件：${this.file}`);
      fs.renameSync(tmp, this.file);
      this.cachedRevision = contentHash(text);
      this.dirty = false;
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }

  /** 外部改动后丢弃缓存 */
  invalidate(): void {
    this.cache = null;
    this.cachedRevision = undefined;
  }

  revision(expected?: T): string | null {
    let bytes: Buffer;
    try { bytes = fs.readFileSync(this.file); }
    catch (error: any) {
      if (error?.code !== 'ENOENT') throw new Error(`无法核对配置文件：${this.file}`);
      if (expected !== undefined && typeof this.cachedRevision === 'string') {
        this.invalidate();
        throw new Error(`配置文件在读取期间已变化，请刷新后重试：${this.file}`);
      }
      return null;
    }
    if (expected !== undefined) {
      let current: T;
      try { current = decodeJsonBytes<T>(bytes, this.file); }
      catch (error) { this.invalidate(); throw error; }
      if (this.cachedRevision === null || JSON.stringify(current) !== JSON.stringify(expected)) {
        this.invalidate();
        throw new Error(`配置已变化，请刷新后重试：${this.file}`);
      }
    }
    return contentHash(bytes);
  }

  writeIfUnchanged(value: T, revision: string | null): void {
    if (this.revision() !== revision) { this.invalidate(); throw new Error(`配置已变化，保留当前文件：${this.file}`); }
    this.expectedRevision = revision;
    try { this.write(value); }
    catch (error) { this.invalidate(); throw error; }
    finally { this.expectedRevision = undefined; }
  }

  /** Roll back only our committed value; preserve any subsequent external edits. */
  restoreIfUnchanged(previous: T, expected: T, originalRevision?: string | null): void {
    const revision = this.revision(expected);
    if (revision === null) throw new Error(`配置已变化，保留当前文件：${this.file}`);
    try {
      if (originalRevision === null) {
        fs.unlinkSync(this.file);
        this.invalidate();
      } else this.writeIfUnchanged(previous, revision);
    }
    catch { throw new Error(`无法恢复配置文件：${this.file}`); }
  }

  verifyCachedValue(): void {
    this.revision(this.read());
  }
}

/** 追加式 JSONL 日志，用于用量记录 */
export class JsonLines {
  constructor(private file: string) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }
  append(rec: unknown): void {
    try {
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n', 'utf8');
    } catch {
      /* 磁盘满/权限不足时静默，不影响网关主流程 */
    }
  }
  readWithStatus(limit = 500, accepts: (record: any) => boolean = () => true): { records: any[]; error?: Error } {
    let descriptor: number | undefined;
    let records: any[] = [];
    let error: Error | undefined;
    try {
      if (limit > 0) {
        const maximum = Math.max(1, Math.floor(limit));
        descriptor = fs.openSync(this.file, 'r');
        let offset = fs.fstatSync(descriptor).size, carry = Buffer.alloc(0);
        const maxLineBytes = 1024 * 1024;
        let skippingOversizedLine = false;
        records = [];
        const append = (line: Buffer) => {
          if (!line.length || line.length > maxLineBytes) return;
          try { const parsed = JSON.parse(line.toString('utf8')); if (parsed && accepts(parsed)) records.push(parsed); } catch { /* Ignore incomplete log lines. */ }
        };
        while (offset > 0 && records.length < maximum) {
          const size = Math.min(offset, 64 * 1024); offset -= size;
          const chunk = Buffer.allocUnsafe(size), read = fs.readSync(descriptor, chunk, 0, size, offset);
          let bytes = chunk.subarray(0, read);
          if (skippingOversizedLine) {
            const boundary = bytes.lastIndexOf(10);
            if (boundary < 0) continue;
            bytes = bytes.subarray(0, boundary + 1); skippingOversizedLine = false;
          }
          const data = Buffer.concat([bytes, carry]);
          let end = data.length;
          for (let i = data.length - 1; i >= 0 && records.length < maximum; i--) {
            if (data[i] === 10) { append(data.subarray(i + 1, end)); end = i; }
          }
          carry = data.subarray(0, end);
          if (carry.length > maxLineBytes) { carry = Buffer.alloc(0); skippingOversizedLine = true; }
          if (offset === 0 && records.length < maximum && !skippingOversizedLine) append(carry);
        }
        records.reverse();
      } else {
        const txt = fs.readFileSync(this.file, 'utf8');
        const lines = txt.split('\n').filter(Boolean);
        records = lines.map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        }).filter(record => record && accepts(record));
      }
    } catch (cause) {
      // A missing daily file is the normal empty state. Any other failure means
      // the caller must not treat this file as a successfully read empty log.
      if ((cause as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        error = cause instanceof Error ? cause : new Error(String(cause));
      }
    } finally {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); }
        catch (cause) { error ??= cause instanceof Error ? cause : new Error(String(cause)); }
      }
    }
    return { records, ...(error ? { error } : {}) };
  }
  read(limit = 500, accepts: (record: any) => boolean = () => true): any[] {
    return this.readWithStatus(limit, accepts).records;
  }
  listFiles(dir: string): string[] {
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort()
        .map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  }
}
