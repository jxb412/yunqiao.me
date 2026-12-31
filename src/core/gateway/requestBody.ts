import type { IncomingMessage } from 'node:http';
import * as zlib from 'node:zlib';

export class GatewayRequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export const SHORTEN_REQUEST = '请减少附件或工具输出，压缩上下文或新开会话后再试。';

/** Read requests without destroying the response socket on a size error.
 * Apply the same bound before and after decompression, including chunked uploads. */
export async function readGatewayJson(req: IncomingMessage, kind: 'model' | 'rpc' = 'model'): Promise<unknown> {
  const maxMiB = kind === 'rpc' ? 4 : 32;
  const limit = maxMiB * 1024 * 1024;
  const tooLarge = () => new GatewayRequestError(413, '请求体超过本地网关的 ' + maxMiB + ' MiB 限制。' +
    (kind === 'rpc' ? '请减少单次提交的数据量。' : SHORTEN_REQUEST));
  const encoding = String(req.headers['content-encoding'] || 'identity').trim().toLowerCase();
  if (!['identity', 'zstd', 'gzip'].includes(encoding)) {
    req.resume();
    throw new GatewayRequestError(415, '不支持此请求压缩格式，请使用 gzip、zstd 或不压缩。');
  }
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > limit) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(data);
  }
  let body: Buffer<ArrayBufferLike> = Buffer.concat(chunks, bytes);
  if (encoding !== 'identity') {
    const decompress = encoding === 'gzip' ? zlib.gunzip : (zlib as any).zstdDecompress;
    if (!decompress) throw new GatewayRequestError(415, '当前运行环境不支持此请求压缩，请更新桌面运行环境。');
    try {
      body = await new Promise<Buffer>((resolve, reject) => decompress(body, { maxOutputLength: limit },
        (error: Error | null, value: Buffer) => error ? reject(error) : resolve(value)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
      throw new GatewayRequestError(400, '压缩请求无效，请检查请求内容和压缩格式。');
    }
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); }
  catch { throw new GatewayRequestError(400, '请求体不是合法 UTF-8 JSON'); }
}
