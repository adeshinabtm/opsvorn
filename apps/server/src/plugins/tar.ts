// A small ustar reader and writer for .vgp packages. The writer is deterministic (sorted paths,
// zero mtime and owner) so the same files always produce the same bytes. The reader only accepts
// regular files and directories with safe relative paths: no links, devices, absolute paths or "..".

const BLOCK = 512;

export class TarError extends Error {}

export interface TarEntry {
  path: string;
  data: Buffer;
}

export interface TarLimits {
  maxFiles: number;
  maxBytes: number;
}

const DEFAULT_LIMITS: TarLimits = { maxFiles: 500, maxBytes: 10 * 1024 * 1024 };

function readString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  // GNU base-256 sizes (high bit set) only appear above 8 GB, far beyond our limit.
  if (buf[offset]! & 0x80) throw new TarError('Entry is too large');
  const text = readString(buf, offset, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarError('Corrupt tar header');
  return parseInt(text, 8);
}

function headerChecksum(header: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
  return sum;
}

/** "./a/b" → "a/b"; throws on anything that could leave the package root. */
export function safePath(raw: string): string {
  let p = raw.replace(/^(\.\/)+/, '');
  if (p.endsWith('/')) p = p.slice(0, -1);
  if (!p) throw new TarError('Empty path in package');
  if (p.length > 255) throw new TarError(`Path too long: ${p.slice(0, 60)}…`);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new TarError(`Absolute path in package: ${p}`);
  if (p.includes('\\') || p.includes('\0')) throw new TarError(`Invalid path in package: ${p}`);
  if (p.split('/').some((s) => s === '..' || s === '.' || s === '')) throw new TarError(`Path escapes the package: ${p}`);
  return p;
}

/** Pax extended headers: "<len> key=value\n" records; only `path` matters to us. */
function paxPath(data: Buffer): string | undefined {
  let pos = 0;
  let path: string | undefined;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = Number(data.subarray(pos, space).toString('ascii'));
    if (!Number.isInteger(len) || len <= 0 || pos + len > data.length) throw new TarError('Corrupt pax header');
    const record = data.subarray(space + 1, pos + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0 && record.slice(0, eq) === 'path') path = record.slice(eq + 1);
    pos += len;
  }
  return path;
}

/** Ignored macOS metadata (AppleDouble files and Finder state). */
const isJunk = (p: string) => {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return base.startsWith('._') || base === '.DS_Store';
};

export function readTar(buf: Buffer, limits: Partial<TarLimits> = {}): TarEntry[] {
  const { maxFiles, maxBytes } = { ...DEFAULT_LIMITS, ...limits };
  const entries: TarEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let offset = 0;
  let nextPath: string | undefined;
  while (offset + BLOCK <= buf.length) {
    const header = buf.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;
    const stored = readOctal(header, 148, 8);
    if (stored !== headerChecksum(header)) throw new TarError('Corrupt tar header (checksum mismatch)');
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const dataStart = offset + BLOCK;
    if (dataStart + size > buf.length) throw new TarError('Truncated package');
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') {
      nextPath = paxPath(data);
      continue;
    }
    if (type === 'g') continue;
    const magic = readString(header, 257, 6);
    const prefix = magic.startsWith('ustar') ? readString(header, 345, 155) : '';
    const name = readString(header, 0, 100);
    const rawPath = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    nextPath = undefined;
    if (type === '5') {
      const dir = rawPath.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
      if (dir && dir !== '.') safePath(dir);
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '7') {
      const kind = type === '1' ? 'hard link' : type === '2' ? 'symbolic link' : `entry of type "${type}"`;
      throw new TarError(`Packages may only contain regular files (found a ${kind}: ${rawPath})`);
    }
    const path = safePath(rawPath);
    if (isJunk(path)) continue;
    if (seen.has(path)) throw new TarError(`Duplicate file in package: ${path}`);
    seen.add(path);
    total += size;
    if (entries.length + 1 > maxFiles) throw new TarError(`Packages may contain at most ${maxFiles} files`);
    if (total > maxBytes) throw new TarError(`Packages may be at most ${Math.round(maxBytes / 1024 / 1024)} MB uncompressed`);
    entries.push({ path, data: Buffer.from(data) });
  }
  return entries;
}

function writeString(header: Buffer, value: string, offset: number, length: number) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) throw new TarError(`Value too long for tar header: ${value}`);
  bytes.copy(header, offset);
}

function writeOctal(header: Buffer, value: number, offset: number, length: number) {
  writeString(header, value.toString(8).padStart(length - 1, '0'), offset, length - 1);
}

function splitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: '' };
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== '/') continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new TarError(`Path too long for a package: ${path}`);
}

/** Deterministic ustar: entries sorted by path, mode 0644, owner 0, mtime 0. */
export function writeTar(entries: TarEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const chunks: Buffer[] = [];
  for (const entry of sorted) {
    const path = safePath(entry.path);
    const header = Buffer.alloc(BLOCK);
    const { name, prefix } = splitName(path);
    writeString(header, name, 0, 100);
    writeOctal(header, 0o644, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, entry.data.length, 124, 12);
    writeOctal(header, 0, 136, 12);
    header[156] = 0x30; // '0': regular file
    writeString(header, 'ustar\0', 257, 6);
    writeString(header, '00', 263, 2);
    writeString(header, prefix, 345, 155);
    const sum = headerChecksum(header);
    writeString(header, `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    chunks.push(header, entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}
