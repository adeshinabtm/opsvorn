import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

// Builds the npm tarball of packages/sdk-node that `/sdk/node` serves, so `npm install <url>` works
// without a registry. The tarball is deterministic: same files, same bytes, same integrity hash.

const gzip = promisify(zlib.gzip);
const serverRoot = fileURLToPath(new URL('../..', import.meta.url));

/** 1985-10-26T08:15:00Z, npm's fixed timestamp (tar extractors warn about a zero mtime). */
const MTIME = 499162500;
const BLOCK = 512;
/** Never packed, at any depth. */
const IGNORED_NAMES = new Set(['node_modules', '.git', '.svn', '.hg', '.DS_Store', '.npmrc', 'npm-debug.log', 'package-lock.json', 'npm-shrinkwrap.json']);
/** Always packed when present at the package root, like npm does. */
const ALWAYS_PACKED = /^(readme|license|licence)(\.[^/]*)?$/i;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface SdkTarball {
  name: string;
  version: string;
  description?: string;
  /** Supported Node.js versions (`engines.node`). */
  node?: string;
  /** npm's file name for the version, e.g. `opsvorn-sdk-node-0.1.0.tgz`. */
  filename: string;
  data: Buffer;
  /** Strong ETag (quoted). */
  etag: string;
  /** Subresource integrity as written to package-lock.json. */
  integrity: string;
  /** SHA-1 hex, npm's legacy `shasum`. */
  shasum: string;
  files: number;
  unpackedSize: number;
}

/** packages/sdk-node is missing or has no usable package.json. */
export class SdkPackageMissingError extends Error {
  constructor(
    public dir: string,
    reason: string,
  ) {
    super(`Node.js SDK package not found at ${dir}: ${reason}`);
  }
}

/** Where the SDK package lives: `OPSVORN_SDK_NODE_DIR`, else `packages/sdk-node` next to the server. */
export function sdkNodeDir(): string {
  return process.env.OPSVORN_SDK_NODE_DIR?.trim() || path.resolve(serverRoot, '../../packages/sdk-node');
}

interface PackageJson {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  main?: unknown;
  files?: unknown;
  engines?: { node?: unknown };
}

interface PackedFile {
  path: string;
  size: number;
  mtimeMs: number;
}

/** Paths (relative, `/`-separated) of the regular files under `root`, skipping ignored names and symlinks. */
async function walk(root: string, rel = '', out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(rel ? path.join(root, rel) : root, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(root, child, out);
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i++;
      if (pattern[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A pattern naming a directory packs everything below it.
  return new RegExp(`^${re}(?:/.*)?$`);
}

function cleanEntry(entry: string): string {
  return entry.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

/** The files `npm pack` would include (`files` globs and `!` exclusions), as package-relative paths, sorted. */
function selectFiles(all: string[], pkg: PackageJson): string[] {
  const present = new Set(all);
  const selected = new Set<string>(['package.json']);
  for (const file of all) if (!file.includes('/') && ALWAYS_PACKED.test(file)) selected.add(file);
  if (typeof pkg.main === 'string') {
    const main = cleanEntry(pkg.main);
    for (const candidate of [main, `${main}.js`, `${main}/index.js`]) if (present.has(candidate)) selected.add(candidate);
  }
  const entries = Array.isArray(pkg.files) ? pkg.files.filter((e): e is string => typeof e === 'string') : ['**'];
  const include: RegExp[] = [];
  const exclude: RegExp[] = [];
  for (const raw of entries) {
    const negated = raw.trim().startsWith('!');
    const entry = cleanEntry(negated ? raw.trim().slice(1) : raw.trim());
    if (!entry || entry.split('/').includes('..')) continue;
    (negated ? exclude : include).push(globToRegExp(entry));
  }
  for (const file of all) if (include.some((re) => re.test(file)) && !exclude.some((re) => re.test(file))) selected.add(file);
  return [...selected].filter((f) => present.has(f)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function readPackageJson(dir: string): Promise<PackageJson> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
  } catch (err) {
    throw new SdkPackageMissingError(dir, (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no package.json' : String(err));
  }
  try {
    const pkg = JSON.parse(text) as PackageJson;
    if (!pkg || typeof pkg !== 'object') throw new Error('not an object');
    return pkg;
  } catch (err) {
    throw new SdkPackageMissingError(dir, `invalid package.json (${(err as Error).message})`);
  }
}

async function listPackage(dir: string): Promise<{ pkg: PackageJson; files: PackedFile[] }> {
  const pkg = await readPackageJson(dir);
  if (typeof pkg.name !== 'string' || !pkg.name) throw new SdkPackageMissingError(dir, 'package.json has no name');
  if (typeof pkg.version !== 'string' || !VERSION_RE.test(pkg.version)) throw new SdkPackageMissingError(dir, 'package.json has no valid version');
  const paths = selectFiles(await walk(dir), pkg);
  const files = await Promise.all(
    paths.map(async (p) => {
      const st = await fs.stat(path.join(dir, p));
      return { path: p, size: st.size, mtimeMs: st.mtimeMs };
    }),
  );
  return { pkg, files };
}

function octal(value: number, digits: number): string {
  const s = Math.trunc(value).toString(8);
  if (s.length > digits) throw new Error(`value ${value} does not fit a tar header field`);
  return s.padStart(digits, '0');
}

/** Splits a path into the ustar `prefix` (<= 155 bytes) and `name` (<= 100 bytes) fields. */
function splitTarPath(p: string): [prefix: string, name: string] {
  if (Buffer.byteLength(p) <= 100) return ['', p];
  for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && name && Buffer.byteLength(name) <= 100) return [prefix, name];
  }
  throw new Error(`path too long for a tar header: ${p}`);
}

function tarHeader(p: string, size: number, mode: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  const [prefix, name] = splitTarPath(p);
  h.write(name, 0, 100, 'utf8');
  h.write(`${octal(mode, 7)}\0`, 100, 'ascii');
  h.write('0000000\0', 108, 'ascii');
  h.write('0000000\0', 116, 'ascii');
  h.write(`${octal(size, 11)}\0`, 124, 'ascii');
  h.write(`${octal(MTIME, 11)}\0`, 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write('0', 156, 'ascii');
  h.write('ustar\0', 257, 'ascii');
  h.write('00', 263, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(`${octal(sum, 6)}\0 `, 148, 'ascii');
  return h;
}

/** A ustar archive of regular files, in the given order. */
export function tarArchive(entries: Array<{ path: string; data: Buffer; mode?: number }>): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(tarHeader(entry.path, entry.data.length, entry.mode ?? 0o644), entry.data);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

/** A .tgz whose bytes depend only on the entries, so its ETag is the same on every server. */
export async function tarGz(entries: Parameters<typeof tarArchive>[0]): Promise<Buffer> {
  const data = await gzip(tarArchive(entries), { level: 9 });
  // The OS byte of the gzip header differs between platforms; pin it to Unix.
  data[9] = 3;
  return data;
}

/** npm's tarball file name: `@opsvorn/sdk-node` 0.1.0 -> `opsvorn-sdk-node-0.1.0.tgz`. */
export function tarballFilename(name: string, version: string): string {
  return `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`;
}

async function pack(dir: string, pkg: PackageJson, files: PackedFile[]): Promise<SdkTarball> {
  const entries = await Promise.all(files.map(async (f) => ({ path: `package/${f.path}`, data: await fs.readFile(path.join(dir, f.path)) })));
  const data = await tarGz(entries);
  const name = pkg.name as string;
  const version = pkg.version as string;
  return {
    name,
    version,
    description: typeof pkg.description === 'string' ? pkg.description : undefined,
    node: typeof pkg.engines?.node === 'string' ? pkg.engines.node : undefined,
    filename: tarballFilename(name, version),
    data,
    etag: `"${createHash('sha256').update(data).digest('base64url')}"`,
    integrity: `sha512-${createHash('sha512').update(data).digest('base64')}`,
    shasum: createHash('sha1').update(data).digest('hex'),
    files: entries.length,
    unpackedSize: entries.reduce((n, e) => n + e.data.length, 0),
  };
}

/** Builds the tarball of the package in `dir` (uncached). */
export async function buildSdkTarball(dir: string): Promise<SdkTarball> {
  const { pkg, files } = await listPackage(dir);
  return pack(dir, pkg, files);
}

/**
 * Keeps the built tarball in memory. The package is listed again at most every `revalidateMs` and
 * rebuilt only when a packed file changed, so SDK edits show up without restarting the server.
 */
export class SdkTarballCache {
  private current?: { key: string; tarball: SdkTarball };
  private checkedAt = 0;
  private pending?: Promise<SdkTarball>;

  constructor(
    private readonly dir: () => string = sdkNodeDir,
    private readonly revalidateMs = 2000,
  ) {}

  get(): Promise<SdkTarball> {
    if (this.current && Date.now() - this.checkedAt < this.revalidateMs) return Promise.resolve(this.current.tarball);
    this.pending ??= this.refresh().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async refresh(): Promise<SdkTarball> {
    const dir = this.dir();
    let listing: Awaited<ReturnType<typeof listPackage>>;
    try {
      listing = await listPackage(dir);
    } catch (err) {
      this.current = undefined;
      if (err instanceof SdkPackageMissingError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new SdkPackageMissingError(dir, code);
      throw err;
    }
    const key = [dir, ...listing.files.map((f) => `${f.path}:${f.size}:${f.mtimeMs}`)].join('\n');
    if (this.current?.key !== key) this.current = { key, tarball: await pack(dir, listing.pkg, listing.files) };
    this.checkedAt = Date.now();
    return this.current.tarball;
  }
}
