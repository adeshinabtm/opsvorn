// Scan intake: JSON file maps, tar / tar.gz uploads and local directories (tests, fixtures and
// allow-listed roots). Applies the size caps and skips dependencies, build output, vendored,
// minified and binary files. Uploaded source only ever lives in memory.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { matchGlob } from './text';

export const LIMITS = {
  /** Largest single file analyzed. */
  fileBytes: 1_000_000,
  /** Largest total of analyzed source per scan. */
  totalBytes: 40_000_000,
  files: 10_000,
  /** Largest tarball after decompression. */
  tarBytes: 120_000_000,
};

export interface IntakeFile {
  path: string;
  text: string;
}

export interface IntakeResult {
  files: IntakeFile[];
  bytes: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  /** `git log -p` output shipped in a tarball at HISTORY_ENTRY (opsvorn-scan --history). */
  history?: string;
}

/** Reserved tarball entry carrying commit history for the history secrets scan; never analyzed as source. */
export const HISTORY_ENTRY = '.opsvorn-scan/history.patch';
export const HISTORY_BYTES = 50_000_000;

const SKIP_DIRS = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  'vendor',
  'vendors',
  'third_party',
  'third-party',
  'thirdparty',
  'external',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  'coverage',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  'site-packages',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.gradle',
  '.idea',
  '.vscode',
  '.terraform',
  '.cache',
  '.turbo',
  '.parcel-cache',
  'Pods',
  'DerivedData',
]);

const GENERATED_DIRS = new Set(['dist', 'build', 'out', 'target', '.next', '.nuxt', '.svelte-kit', '.output', 'coverage']);

const BINARY_EXT = new Set(
  (
    'png jpg jpeg gif bmp ico icns webp avif tif tiff psd svgz heic pdf zip gz tgz bz2 xz 7z rar zst tar jar war ear class dex apk aab ipa ' +
    'so dylib dll exe bin obj o a lib wasm pyc pyo pyd whl egg woff woff2 ttf otf eot mp3 mp4 m4a mov avi mkv webm ogg wav flac ' +
    'sqlite sqlite3 db mdb parquet avro orc pb onnx pt pth h5 pkl npy npz keystore p12 pfx jks der bin dat iso img dmg'
  ).split(' '),
);

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'Cargo.lock', 'Gemfile.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'go.sum', 'gradle.lockfile', 'packages.lock.json', 'mix.lock', 'uv.lock']);

/** Normalizes an uploaded path; null for anything that could escape the repository. */
export function normalizePath(p: string): string | null {
  let s = String(p ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  s = s.replace(/\/{2,}/g, '/');
  if (!s || s.length > 1024 || s.includes('\u0000')) return null;
  const parts = s.split('/');
  if (parts.some((x) => x === '..' || x === '.')) return null;
  if (s.endsWith('/')) return null;
  return s;
}

/** Why a path is not analyzed, or null when it should be. */
export function skipReason(path: string, excludes: string[] = []): string | null {
  const parts = path.split('/');
  const base = parts[parts.length - 1] ?? path;
  for (const dir of parts.slice(0, -1)) {
    if (SKIP_DIRS.has(dir)) return GENERATED_DIRS.has(dir) ? 'generated' : 'vendored';
  }
  if (excludes.some((g) => matchGlob(path, g))) return 'excluded';
  if (LOCKFILES.has(base)) return 'lockfile';
  if (/\.(min|bundle|chunk)\.(js|mjs|cjs|css)$|[-.][0-9a-f]{8,}\.(js|mjs|css)$|\.map$/i.test(base)) return 'generated';
  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  if (BINARY_EXT.has(ext)) return 'binary';
  return null;
}

/** Heuristic: a NUL byte or a high share of control characters in the first 8 KB. */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) ctrl++;
  }
  return n > 0 && ctrl / n > 0.1;
}

/** Collects files while enforcing caps; add() returns false once the scan is full. */
export class Intake {
  readonly result: IntakeResult = { files: [], bytes: 0, skipped: 0, skippedReasons: {} };
  private readonly seen = new Set<string>();

  constructor(private readonly excludes: string[] = []) {}

  skip(reason: string): void {
    this.result.skipped++;
    this.result.skippedReasons[reason] = (this.result.skippedReasons[reason] ?? 0) + 1;
  }

  /** Pre-check by path and size, before reading content. */
  accepts(rawPath: string, size: number): string | null {
    const path = normalizePath(rawPath);
    if (!path) {
      this.skip('invalid_path');
      return null;
    }
    const why = skipReason(path, this.excludes);
    if (why) {
      this.skip(why);
      return null;
    }
    if (size > LIMITS.fileBytes) {
      this.skip('too_large');
      return null;
    }
    if (this.result.files.length >= LIMITS.files || this.result.bytes + size > LIMITS.totalBytes) {
      this.skip('scan_limit');
      return null;
    }
    if (this.seen.has(path)) {
      this.skip('duplicate');
      return null;
    }
    return path;
  }

  add(rawPath: string, content: Uint8Array | string): void {
    const size = typeof content === 'string' ? Buffer.byteLength(content) : content.length;
    const path = this.accepts(rawPath, size);
    if (!path) return;
    let text: string;
    if (typeof content === 'string') {
      if (content.includes('\u0000')) {
        this.skip('binary');
        return;
      }
      text = content;
    } else {
      if (looksBinary(content)) {
        this.skip('binary');
        return;
      }
      text = Buffer.from(content.buffer, content.byteOffset, content.length).toString('utf8');
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    this.seen.add(path);
    this.result.files.push({ path, text });
    this.result.bytes += size;
  }
}

export type FileMap = Record<string, string> | Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>;

export function fromFileMap(map: FileMap, excludes: string[] = []): IntakeResult {
  const intake = new Intake(excludes);
  if (Array.isArray(map)) {
    for (const f of map) {
      if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') {
        intake.skip('invalid_entry');
        continue;
      }
      intake.add(f.path, f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : f.content);
    }
  } else {
    for (const [path, content] of Object.entries(map ?? {})) {
      if (typeof content !== 'string') {
        intake.skip('invalid_entry');
        continue;
      }
      intake.add(path, content);
    }
  }
  return intake.result;
}

export class TarError extends Error {}

function octal(buf: Buffer, off: number, len: number): number {
  // GNU base-256 encoding for large sizes.
  if (buf[off]! & 0x80) {
    let n = 0;
    for (let i = off + 1; i < off + len; i++) n = n * 256 + buf[i]!;
    return n;
  }
  const s = buf.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim();
  if (!s) return 0;
  const n = Number.parseInt(s, 8);
  if (!Number.isFinite(n) || n < 0) throw new TarError('corrupt tar header');
  return n;
}

function cstr(buf: Buffer, off: number, len: number): string {
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end === -1 || end > off + len ? off + len : end);
}

function paxPath(data: Buffer): string | null {
  let i = 0;
  let path: string | null = null;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) break;
    const len = Number.parseInt(data.toString('latin1', i, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.toString('utf8', sp + 1, i + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0 && rec.slice(0, eq) === 'path') path = rec.slice(eq + 1);
    i += len;
  }
  return path;
}

/** Reads a tar or tar.gz archive (ustar, pax and GNU long names; regular files only). */
export function fromTarball(input: Buffer, excludes: string[] = []): IntakeResult {
  let buf = input;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = gunzipSync(buf, { maxOutputLength: LIMITS.tarBytes });
    } catch (err) {
      if (err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new TarError(`archive exceeds ${Math.round(LIMITS.tarBytes / 1e6)} MB uncompressed`);
      throw new TarError('invalid gzip data');
    }
  }
  const intake = new Intake(excludes);
  let off = 0;
  let longName: string | null = null;
  let entries = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    if (++entries > LIMITS.files * 4) throw new TarError('too many archive entries');
    const name = cstr(buf, off, 100);
    const size = octal(buf, off + 124, 12);
    const type = String.fromCharCode(buf[off + 156] || 0x30);
    const magic = buf.toString('latin1', off + 257, off + 262);
    const prefix = magic === 'ustar' ? cstr(buf, off + 345, 155) : '';
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new TarError('truncated tar archive');
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = buf.toString('utf8', dataStart, dataEnd).replace(/\0+$/, '');
      continue;
    }
    if (type === 'x') {
      longName = paxPath(buf.subarray(dataStart, dataEnd)) ?? longName;
      continue;
    }
    if (type === 'g') continue;
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = null;
    if (type !== '0' && type !== '\0' && type !== '7') continue;
    if (path.split('/').pop() === 'pax_global_header') continue;
    if (normalizePath(path) === HISTORY_ENTRY) {
      if (size > HISTORY_BYTES) intake.skip('history_too_large');
      else intake.result.history = buf.toString('utf8', dataStart, dataEnd);
      continue;
    }
    intake.add(path, buf.subarray(dataStart, dataEnd));
  }
  return intake.result;
}

/** Writes a gzip-free ustar archive (used by tests and the demo; the CLI has its own copy). */
export function toTar(files: Array<{ path: string; text: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const f of files) {
    const data = Buffer.from(f.text, 'utf8');
    const header = Buffer.alloc(512, 0);
    let name = f.path;
    let prefix = '';
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', 154);
      if (cut > 0) {
        prefix = name.slice(0, cut);
        name = name.slice(cut + 1);
      }
    }
    header.write(name.slice(0, 100), 0, 'utf8');
    header.write('0000644\0', 100, 'latin1');
    header.write('0000000\0', 108, 'latin1');
    header.write('0000000\0', 116, 'latin1');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    header.write('00000000000\0', 136, 'latin1');
    header.write('        ', 148, 'latin1');
    header.write('0', 156, 'latin1');
    header.write('ustar\0', 257, 'latin1');
    header.write('00', 263, 'latin1');
    header.write(prefix.slice(0, 155), 345, 'utf8');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

/** Walks a local directory (fixture repositories and allow-listed roots); never follows symlinks. */
export async function fromDirectory(root: string, excludes: string[] = []): Promise<IntakeResult> {
  const intake = new Intake(excludes);
  const queue: string[] = [root];
  let visited = 0;
  while (queue.length) {
    const dir = queue.shift()!;
    if (++visited > 20_000) break;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      intake.skip('unreadable');
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = relative(root, full).split(sep).join('/');
      if (e.isSymbolicLink()) {
        intake.skip('symlink');
        continue;
      }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) intake.skip(GENERATED_DIRS.has(e.name) ? 'generated' : 'vendored');
        else if (excludes.some((g) => matchGlob(`${rel}/`, g) || matchGlob(rel, g))) intake.skip('excluded');
        else queue.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      let size = 0;
      try {
        size = (await stat(full)).size;
      } catch {
        intake.skip('unreadable');
        continue;
      }
      if (!intake.accepts(rel, size)) continue;
      try {
        intake.add(rel, await readFile(full));
      } catch {
        intake.skip('unreadable');
      }
    }
  }
  return intake.result;
}
