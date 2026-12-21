// Request bodies for the wire protocols: the intake Content-Encoding handling plus zstd on every
// Node.js version (the Datadog Agent compresses trace payloads with zstd by default, and
// node:zlib only decodes zstd from Node.js 22.15).
import type { FastifyRequest } from 'fastify';
import { HttpError } from '../../lib/util';
import { type DecodedBody, decodeBody, type IntakeLimits, supportsZstd } from '../intake/body';
import { ZstdError, zstdDecompress } from './zstd';

const ZSTD_MAGIC = 0xfd2fb528;

/** The HTTP error for a failed zstd decode (413 over the size limit, 415 for dictionaries, 400 otherwise). */
export function zstdHttpError(err: unknown, maxBytes: number): unknown {
  if (!(err instanceof ZstdError)) return err;
  if (err.code === 'too_large') return new HttpError(413, `Decompressed body exceeds ${Math.round(maxBytes / 1048576)} MB`);
  if (err.code === 'unsupported') return new HttpError(415, `Unsupported zstd body: ${err.message}`);
  return new HttpError(400, `Invalid zstd body: ${err.message}`);
}

/** Decompresses one content coding (gzip, x-gzip, deflate, br, zstd, snappy...); throws HttpError 400/413/415. */
export async function decodeEncoding(encoding: string, buf: Buffer, limits: IntakeLimits): Promise<Buffer> {
  const e = encoding.trim().toLowerCase();
  if (!e || e === 'identity') return buf;
  if (e === 'zstd' && !supportsZstd) {
    try {
      return zstdDecompress(buf, limits.maxDecompressedBytes);
    } catch (err) {
      throw zstdHttpError(err, limits.maxDecompressedBytes);
    }
  }
  const one = { body: buf, headers: { 'content-encoding': e } } as unknown as FastifyRequest;
  return (await decodeBody(one, limits)).buffer;
}

/**
 * decodeBody (see intake/body.ts) with zstd support on every Node.js version, and zstd frames
 * recognised without a Content-Encoding header (JSON, msgpack trace lists and the Agent's
 * protobuf payloads cannot start with the zstd magic number).
 */
export async function decodeWireBody(req: FastifyRequest, limits: IntakeLimits): Promise<DecodedBody> {
  const header = String(req.headers['content-encoding'] ?? '').toLowerCase();
  if (!header.includes('zstd')) {
    const decoded = await decodeBody(req, limits);
    const b = decoded.buffer;
    if (decoded.encodings.length || b.length < 4 || b.readUInt32LE(0) !== ZSTD_MAGIC) return decoded;
    return { buffer: await decodeEncoding('zstd', b, limits), encodings: ['zstd'] };
  }
  if (supportsZstd) return decodeBody(req, limits);
  const raw = Buffer.isBuffer(req.body) ? req.body : typeof req.body === 'string' ? Buffer.from(req.body) : Buffer.alloc(0);
  const encodings = header
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e && e !== 'identity');
  let buffer = raw;
  // Encodings are listed in the order they were applied.
  for (const e of [...encodings].reverse()) buffer = await decodeEncoding(e, buffer, limits);
  return { buffer, encodings };
}
