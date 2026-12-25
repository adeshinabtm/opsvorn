// Request body handling for the intake endpoints: raw buffers, Content-Encoding (gzip, deflate,
// brotli, snappy, zstd where the runtime supports it), size limits and media types.
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../../lib/util';
import { ProtoError } from './protobuf';
import { SnappyError, SnappyTooLargeError, snappyDecode, snappyFramedDecompress } from './snappy';

const MB = 1024 * 1024;

function envMb(name: string, def: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Math.round((Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : def) * MB);
}

export interface IntakeLimits {
  /** Largest accepted request body as sent (usually compressed). */
  maxBodyBytes: number;
  /** Largest body after decompression. */
  maxDecompressedBytes: number;
}

export function intakeLimits(): IntakeLimits {
  const maxBodyBytes = envMb('OPSVORN_INTAKE_MAX_BODY_MB', 16, 1, 256);
  return { maxBodyBytes, maxDecompressedBytes: Math.max(maxBodyBytes, envMb('OPSVORN_INTAKE_MAX_DECOMPRESSED_MB', 64, 1, 1024)) };
}

/** Makes every request body in this plugin scope arrive as a raw Buffer. */
export function registerRawBodies(app: FastifyInstance, limits: IntakeLimits): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: limits.maxBodyBytes }, (_req, body, done) => done(null, body));
}

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotli = promisify(zlib.brotliDecompress);
type ZstdFn = (buf: Buffer, opts: { maxOutputLength: number }, cb: (err: Error | null, out: Buffer) => void) => void;
const zstdNative = (zlib as unknown as { zstdDecompress?: ZstdFn }).zstdDecompress;
const zstd = zstdNative ? promisify(zstdNative) : null;

export const supportsZstd = Boolean(zstd);

function tooLarge(max: number): HttpError {
  return new HttpError(413, `Decompressed body exceeds ${Math.round(max / MB)} MB`);
}

async function decodeOne(encoding: string, buf: Buffer, max: number): Promise<Buffer> {
  const opts = { maxOutputLength: max };
  try {
    switch (encoding) {
      case 'gzip':
      case 'x-gzip':
        return await gunzip(buf, opts);
      case 'deflate':
        // RFC 9110 "deflate" is zlib-wrapped, but some clients send raw deflate.
        return (buf.length >= 2 && (buf[0]! & 0x0f) === 8 && ((buf[0]! << 8) | buf[1]!) % 31 === 0)
          ? await inflate(buf, opts)
          : await inflateRaw(buf, opts);
      case 'br':
        return await brotli(buf, opts);
      case 'zstd':
        if (!zstd) throw new HttpError(415, 'Content-Encoding zstd is not supported by this server (Node.js 22.15+ is required); use gzip or deflate');
        return await zstd(buf, opts);
      case 'snappy':
        return snappyDecode(buf, max);
      case 'x-snappy-framed':
        return snappyFramedDecompress(buf, max);
      default:
        throw new HttpError(415, `Unsupported Content-Encoding "${encoding}"`);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof SnappyTooLargeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) throw tooLarge(max);
    if (err instanceof SnappyError) throw new HttpError(400, `Invalid ${encoding} body: ${err.message}`);
    throw new HttpError(400, `Invalid ${encoding} body: ${(err as Error).message}`);
  }
}

export interface DecodedBody {
  buffer: Buffer;
  /** Content-Encodings that were removed, e.g. ["gzip"]. */
  encodings: string[];
}

/** The request body with its Content-Encoding removed. */
export async function decodeBody(req: FastifyRequest, limits: IntakeLimits): Promise<DecodedBody> {
  const raw = Buffer.isBuffer(req.body) ? req.body : typeof req.body === 'string' ? Buffer.from(req.body) : Buffer.alloc(0);
  const header = String(req.headers['content-encoding'] ?? '').toLowerCase();
  const encodings = header
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e && e !== 'identity');
  let buffer = raw;
  // Encodings are listed in the order they were applied.
  for (const e of [...encodings].reverse()) buffer = await decodeOne(e, buffer, limits.maxDecompressedBytes);
  if (!encodings.length && buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    // gzip magic without a Content-Encoding header (neither JSON nor protobuf can start with it).
    buffer = await decodeOne('gzip', buffer, limits.maxDecompressedBytes);
    encodings.push('gzip');
  }
  return { buffer, encodings };
}

/**
 * Decodes a protobuf body of a protocol that snappy-compresses without a Content-Encoding header
 * (Loki push, Prometheus remote write). Bodies that already had a Content-Encoding, and senders of
 * uncompressed protobuf, are decoded as they are. `bytes` is the decompressed size.
 */
export function decodeSnappyProtobuf<T>(body: DecodedBody, limits: IntakeLimits, decode: (buf: Buffer) => T): { value: T; bytes: number } {
  if (body.encodings.length) return { value: decode(body.buffer), bytes: body.buffer.length };
  let unpacked: Buffer | null = null;
  let snappyError: Error | null = null;
  try {
    unpacked = snappyDecode(body.buffer, limits.maxDecompressedBytes);
  } catch (err) {
    if (err instanceof SnappyTooLargeError) throw tooLarge(limits.maxDecompressedBytes);
    if (!(err instanceof SnappyError)) throw err;
    snappyError = err;
  }
  let firstError: unknown = null;
  if (unpacked) {
    try {
      return { value: decode(unpacked), bytes: unpacked.length };
    } catch (err) {
      if (!(err instanceof ProtoError)) throw err;
      firstError = err;
    }
  }
  try {
    return { value: decode(body.buffer), bytes: body.buffer.length };
  } catch (err) {
    if (firstError) throw firstError;
    if (snappyError && err instanceof ProtoError) throw new HttpError(400, `Invalid snappy-compressed body: ${snappyError.message}`);
    throw err;
  }
}

/** Lowercase media type without parameters ("application/json"). */
export function mediaType(req: FastifyRequest): string {
  return String(req.headers['content-type'] ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
}

export function isProtobufType(mt: string): boolean {
  return mt === 'application/x-protobuf' || mt === 'application/protobuf' || mt === 'application/vnd.google.protobuf' || mt === 'application/octet-stream';
}

export function isJsonType(mt: string): boolean {
  return mt === 'application/json' || mt === 'text/json' || (mt.startsWith('application/') && mt.endsWith('+json'));
}

/** Whether the first non-whitespace byte opens a JSON object or array. */
export function looksLikeJson(buf: Buffer): boolean {
  for (let i = 0; i < Math.min(buf.length, 64); i++) {
    const c = buf[i]!;
    if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0xef || c === 0xbb || c === 0xbf) continue;
    return c === 0x7b || c === 0x5b;
  }
  return false;
}

export function parseJsonBody(buf: Buffer): unknown {
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) throw new HttpError(400, 'Request body is empty');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new HttpError(400, `Invalid JSON: ${(err as Error).message}`);
  }
}

export function unsupportedType(mt: string, accepted: string): HttpError {
  return new HttpError(415, `Unsupported Content-Type "${mt || '(none)'}"; send ${accepted}`);
}
