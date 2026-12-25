import { gunzipSync, gzipSync } from 'node:zlib';

// A small tar reader/writer (ustar, pax and GNU long names) for Git tarballs and exports.

export interface TarEntry {
  path: string;
  content: Buffer;
}

export interface TarReadResult {
  files: TarEntry[];
  /** Commit id from a pax global header (GitHub tarballs carry it as `comment`). */
  comment?: string;
}

export interface TarLimits {
  maxBytes?: number;
  maxFiles?: number;
  /** Keep only paths this returns true for (others are skipped without buffering). */
  filter?: (path: string) => boolean;
}

const BLOCK = 512;

function str(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function octal(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  if (slice[0]! & 0x80) {
    // GNU base-256 for large values.
    let n = 0;
    for (let i = 1; i < slice.length; i++) n = n * 256 + slice[i]!;
    return n;
  }
  const s = str(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(data.subarray(i, sp).toString('utf8'), 10);
    if (!len || len < 0) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Reads a tar archive (gzipped or not). Throws on corrupt archives or when a limit is exceeded. */
export function readTar(input: Buffer, limits: TarLimits = {}): TarReadResult {
  const maxBytes = limits.maxBytes ?? 64 * 1024 * 1024;
  const buf = input[0] === 0x1f && input[1] === 0x8b ? gunzipSync(input, { maxOutputLength: maxBytes }) : input;
  const out: TarReadResult = { files: [] };
  let offset = 0;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  while (offset + BLOCK <= buf.length) {
    const header = buf.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    const stored = octal(header, 148, 8);
    if (stored !== sum) throw new Error('The archive is corrupt (bad tar header checksum)');
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156]!) || '0';
    const magic = str(header, 257, 6);
    const prefix = magic.startsWith('ustar') ? str(header, 345, 155) : '';
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error('The archive is truncated');
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'g') {
      const rec = paxRecords(data);
      if (rec.comment) out.comment = rec.comment.trim();
      continue;
    }
    if (type === 'x') {
      pax = paxRecords(data);
      continue;
    }
    if (type === 'L') {
      longName = str(data, 0, data.length);
      continue;
    }
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100));
    pax = {};
    longName = null;
    if (type !== '0' && type !== '\0' && type !== '7') continue;
    const path = name.replace(/^\.\//, '');
    if (!path || path.split('/').some((p) => p === '..')) continue;
    if (limits.filter && !limits.filter(path)) continue;
    if (out.files.length >= (limits.maxFiles ?? 10_000)) throw new Error(`The archive has more than ${limits.maxFiles ?? 10_000} files`);
    out.files.push({ path, content: Buffer.from(data) });
  }
  return out;
}

function header(path: string, size: number, mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = path.lastIndexOf('/', path.length - 1);
    prefix = path.slice(0, cut);
    name = path.slice(cut + 1);
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`Path too long for tar: ${path}`);
  }
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write(`${Math.floor(mtime / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write('opsvorn', 265, 32, 'ascii');
  h.write('opsvorn', 297, 32, 'ascii');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

/** Writes files into a gzipped tar archive. */
export function writeTarGz(files: Array<{ path: string; content: string | Buffer }>, mtime = Date.now()): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const data = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : f.content;
    parts.push(header(f.path, data.length, mtime), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return gzipSync(Buffer.concat(parts));
}
