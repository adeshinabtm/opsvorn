// Turns an uploaded or downloaded export (CSV, CSV.GZ, UTF-8 or UTF-16) into text chunks while
// enforcing size limits, without buffering the file.
import { pipeline, Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { badRequest } from '../../lib/util';

export interface DecodeLimits {
  /** Largest accepted transfer (compressed) in bytes. */
  maxBytes: number;
  /** Largest accepted decompressed size in bytes. */
  maxDecompressed: number;
}

export const DEFAULT_DECODE_LIMITS: DecodeLimits = { maxBytes: 512 * 1024 * 1024, maxDecompressed: 4 * 1024 * 1024 * 1024 };

export interface DecodeStats {
  bytes: number;
  decompressed: number;
  gzip: boolean;
}

const mib = (n: number) => `${Math.round(n / 1024 / 1024)} MiB`;

function sniff(first: Uint8Array): 'gzip' | 'utf16le' | 'utf16be' | 'text' {
  if (first[0] === 0x1f && first[1] === 0x8b) return 'gzip';
  if (first[0] === 0x50 && first[1] === 0x4b && first[2] === 0x03 && first[3] === 0x04) {
    throw badRequest('ZIP archives are not supported: upload the CSV or CSV.GZ files inside it');
  }
  if (first[0] === 0x50 && first[1] === 0x41 && first[2] === 0x52 && first[3] === 0x31) {
    throw badRequest('Parquet exports are not supported yet: choose CSV (optionally GZIP) as the export format');
  }
  if (first[0] === 0xff && first[1] === 0xfe) return 'utf16le';
  if (first[0] === 0xfe && first[1] === 0xff) return 'utf16be';
  return 'text';
}

async function* counted(first: Uint8Array, rest: AsyncIterator<Uint8Array>, stats: DecodeStats, limits: DecodeLimits) {
  stats.bytes += first.length;
  yield first;
  for (;;) {
    const next = await rest.next();
    if (next.done) return;
    stats.bytes += next.value.length;
    if (stats.bytes > limits.maxBytes) throw badRequest(`Export larger than ${mib(limits.maxBytes)}`);
    yield next.value;
  }
}

/** Decompresses (when gzip) and decodes a byte stream to text chunks. */
export async function* decodeExport(
  input: AsyncIterable<Uint8Array>,
  stats: DecodeStats,
  limits: DecodeLimits = DEFAULT_DECODE_LIMITS,
): AsyncGenerator<string> {
  const iterator = input[Symbol.asyncIterator]();
  let first: Uint8Array | undefined;
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.length) {
      first = next.value;
      break;
    }
  }
  if (!first) return;
  let kind = sniff(first);
  let bytes: AsyncIterable<Uint8Array> = counted(first, iterator, stats, limits);
  if (kind === 'gzip') {
    stats.gzip = true;
    const gunzip = createGunzip();
    bytes = pipeline(Readable.from(bytes), gunzip, () => undefined) as AsyncIterable<Uint8Array>;
    kind = 'text';
  }
  let decoder: TextDecoder | null = kind === 'text' ? null : new TextDecoder(kind === 'utf16le' ? 'utf-16le' : 'utf-16be');
  for await (const chunk of bytes) {
    if (!chunk.length) continue;
    stats.decompressed += chunk.length;
    if (stats.decompressed > limits.maxDecompressed) throw badRequest(`Export larger than ${mib(limits.maxDecompressed)} once decompressed`);
    if (!decoder) {
      // A gzip member may hold UTF-16 text; decide on the first decompressed bytes.
      decoder = new TextDecoder(chunk[0] === 0xff && chunk[1] === 0xfe ? 'utf-16le' : chunk[0] === 0xfe && chunk[1] === 0xff ? 'utf-16be' : 'utf-8');
    }
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const tail = decoder?.decode() ?? '';
  if (tail) yield tail;
}

/** Wraps a buffer or string as a one-chunk byte stream. */
export async function* bytesOf(data: Uint8Array | string): AsyncGenerator<Uint8Array> {
  yield typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
}
