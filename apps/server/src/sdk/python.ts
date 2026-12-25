/**
 * Builds the `opsvorn_sdk` wheel from `sdks/python` at runtime, so every Opsvorn server can hand out the
 * Python SDK that matches it with no Python toolchain or package index involved.
 *
 * A wheel (PEP 427) is a zip of the package plus a `.dist-info` directory: METADATA, WHEEL,
 * entry_points.txt and RECORD (urlsafe-base64 sha256 and size of every file). Timestamps are fixed
 * and entries sorted, so the same sources always produce byte-identical wheels (and ETags).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const serverRoot = fileURLToPath(new URL('../..', import.meta.url));
const PACKAGE = 'opsvorn_sdk';

/** `OPSVORN_SDK_PYTHON_DIR`, or `sdks/python` in the repository (the Docker image keeps that layout). */
export function pythonSdkDir(): string {
  return process.env.OPSVORN_SDK_PYTHON_DIR?.trim() || path.resolve(serverRoot, '../../sdks/python');
}

export interface PythonProject {
  name: string;
  version: string;
  description?: string;
  requiresPython?: string;
  readme?: string;
  keywords: string[];
  classifiers: string[];
  dependencies: string[];
  scripts: Record<string, string>;
}

export interface PythonWheel {
  /** Normalized distribution name used in file names (`opsvorn_sdk`). */
  distribution: string;
  version: string;
  requiresPython?: string;
  filename: string;
  data: Buffer;
  /** Hex sha256 of the whole wheel. */
  sha256: string;
  /** Strong validator for HTTP caching. */
  etag: string;
  /** Archive entries in order (RECORD last). */
  files: string[];
}

/** The SDK sources are not on this server (an image built without them, or a wrong env override). */
export class PythonSdkUnavailable extends Error {}

// ------------------------------------------------------------------------------- pyproject.toml

type TomlValue = string | string[] | boolean;
const TOML_STRING = /"(?:[^"\\]|\\.)*"|'[^']*'/g;

/** Drops a trailing comment and reports the bracket depth, both ignoring quoted text. */
function scan(line: string): { text: string; depth: number } {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') depth++;
    else if (ch === ']') depth--;
    else if (ch === '#') return { text: line.slice(0, i), depth };
  }
  return { text: line, depth };
}

function tomlString(raw: string): string {
  if (raw.startsWith("'")) return raw.slice(1, -1);
  return JSON.parse(raw.replace(/\\U([0-9a-fA-F]{8})/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))) as string;
}

function tomlValue(raw: string): TomlValue | undefined {
  const v = raw.trim();
  if (v === 'true' || v === 'false') return v === 'true';
  if (v.startsWith('[') && !v.includes('{')) return [...v.matchAll(TOML_STRING)].map((m) => tomlString(m[0]));
  if (/^("(?:[^"\\]|\\.)*"|'[^']*')$/.test(v)) return tomlString(v);
  return undefined; // numbers, dates, inline tables: nothing the wheel needs
}

/**
 * Reads the keys the wheel needs from `pyproject.toml`. A small TOML subset (tables, basic and
 * literal strings, booleans, string arrays across lines) covers PEP 621 metadata as used here.
 */
export function parsePyproject(text: string): PythonProject {
  const tables = new Map<string, Map<string, TomlValue>>();
  let table = '';
  let pending = '';
  let depth = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const { text: line, depth: change } = scan(rawLine);
    const trimmed = line.trim();
    if (!pending) {
      if (!trimmed) continue;
      const header = /^\[([^[\]]+)\]$/.exec(trimmed);
      if (header) {
        table = header[1]!.trim();
        continue;
      }
    }
    pending = pending ? `${pending} ${trimmed}` : trimmed;
    depth += change;
    if (depth > 0) continue; // an array that continues on the next line
    depth = 0;
    const eq = pending.indexOf('=');
    if (eq > 0) {
      const key = pending.slice(0, eq).trim().replace(/^"(.*)"$/, '$1');
      const value = tomlValue(pending.slice(eq + 1));
      if (value !== undefined) {
        if (!tables.has(table)) tables.set(table, new Map());
        tables.get(table)!.set(key, value);
      }
    }
    pending = '';
  }
  const project = tables.get('project') ?? new Map<string, TomlValue>();
  const str = (key: string): string | undefined => {
    const v = project.get(key);
    return typeof v === 'string' ? v : undefined;
  };
  const list = (key: string): string[] => {
    const v = project.get(key);
    return Array.isArray(v) ? v : [];
  };
  const name = str('name');
  const version = str('version');
  if (!name || !version) throw new Error('pyproject.toml needs [project] name and version');
  const scripts: Record<string, string> = {};
  for (const [k, v] of tables.get('project.scripts') ?? []) if (typeof v === 'string') scripts[k] = v;
  return {
    name,
    version,
    description: str('description'),
    requiresPython: str('requires-python'),
    readme: str('readme'),
    keywords: list('keywords'),
    classifiers: list('classifiers'),
    dependencies: list('dependencies'),
    scripts,
  };
}

// ------------------------------------------------------------------------------------------ zip

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 1980-01-01 00:00:00, the earliest DOS timestamp, for reproducible archives.
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
const UNIX_FILE_MODE = 0o100644;

/** A zip archive (deflate, or stored when that is not smaller) with entries in the given order. */
export function zipArchive(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const stored = deflated.length >= entry.data.length;
    const body = stored ? entry.data : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);

    const header = Buffer.alloc(46); // extra, comment, disk and internal attributes stay 0
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, zip 2.0: external attributes hold the mode
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(DOS_TIME, 12);
    header.writeUInt16LE(DOS_DATE, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);

    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

// ---------------------------------------------------------------------------------------- wheel

/** File names use the normalized distribution name with `_` (binary distribution format). */
export function normalizeDistribution(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '_');
}

/** RECORD is CSV: quote names that need it (none do today, but a stray comma must not corrupt it). */
const csvField = (s: string): string => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

function recordDigest(data: Buffer): string {
  return `sha256=${createHash('sha256').update(data).digest('base64url')}`;
}

function metadata(project: PythonProject, readme: string | undefined): string {
  const lines = ['Metadata-Version: 2.1', `Name: ${project.name}`, `Version: ${project.version}`];
  if (project.description) lines.push(`Summary: ${project.description.replace(/\s+/g, ' ')}`);
  if (project.keywords.length) lines.push(`Keywords: ${project.keywords.join(',')}`);
  for (const c of project.classifiers) lines.push(`Classifier: ${c}`);
  if (project.requiresPython) lines.push(`Requires-Python: ${project.requiresPython}`);
  for (const d of project.dependencies) lines.push(`Requires-Dist: ${d}`);
  if (readme === undefined) return `${lines.join('\n')}\n`;
  lines.push('Description-Content-Type: text/markdown');
  return `${lines.join('\n')}\n\n${readme.endsWith('\n') ? readme : `${readme}\n`}`;
}

function entryPoints(project: PythonProject): string {
  const scripts = Object.entries(project.scripts);
  if (!scripts.length) return '';
  return `[console_scripts]\n${scripts.map(([k, v]) => `${k} = ${v}`).join('\n')}\n`;
}

/** Package files relative to `root`, without bytecode caches or dotfiles. */
async function packageFiles(root: string, rel: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await packageFiles(root, child)));
    else if (entry.isFile() && !/\.py[cod]$/.test(entry.name)) out.push(child);
  }
  return out;
}

/** Builds the wheel from an `sdks/python` directory. */
export async function buildPythonWheel(dir: string = pythonSdkDir()): Promise<PythonWheel> {
  let pyproject: string;
  try {
    pyproject = await fs.readFile(path.join(dir, 'pyproject.toml'), 'utf8');
  } catch {
    throw new PythonSdkUnavailable(`no pyproject.toml in ${dir}`);
  }
  const project = parsePyproject(pyproject);
  const versionFile = await fs.readFile(path.join(dir, PACKAGE, 'version.py'), 'utf8').catch(() => '');
  const runtimeVersion = /__version__\s*=\s*["']([^"']+)["']/.exec(versionFile)?.[1];
  if (runtimeVersion !== project.version) {
    throw new Error(`${PACKAGE}/version.py (${runtimeVersion ?? 'missing'}) and pyproject.toml (${project.version}) disagree`);
  }
  const readme = project.readme ? await fs.readFile(path.join(dir, project.readme), 'utf8').catch(() => undefined) : undefined;

  const entries: { name: string; data: Buffer }[] = [];
  for (const file of (await packageFiles(dir, PACKAGE)).sort()) {
    entries.push({ name: file, data: await fs.readFile(path.join(dir, file)) });
  }
  const distribution = normalizeDistribution(project.name);
  const distInfo = `${distribution}-${project.version}.dist-info`;
  const wheelInfo = `Wheel-Version: 1.0\nGenerator: opsvorn (${project.version})\nRoot-Is-Purelib: true\nTag: py3-none-any\n`;
  entries.push({ name: `${distInfo}/METADATA`, data: Buffer.from(metadata(project, readme), 'utf8') });
  entries.push({ name: `${distInfo}/WHEEL`, data: Buffer.from(wheelInfo, 'utf8') });
  const scripts = entryPoints(project);
  if (scripts) entries.push({ name: `${distInfo}/entry_points.txt`, data: Buffer.from(scripts, 'utf8') });
  const recordName = `${distInfo}/RECORD`;
  const record = entries.map((e) => `${csvField(e.name)},${recordDigest(e.data)},${e.data.length}`).concat(`${csvField(recordName)},,`);
  entries.push({ name: recordName, data: Buffer.from(`${record.join('\n')}\n`, 'utf8') });

  const data = zipArchive(entries);
  const sha256 = createHash('sha256').update(data).digest('hex');
  return {
    distribution,
    version: project.version,
    requiresPython: project.requiresPython,
    filename: `${distribution}-${project.version}-py3-none-any.whl`,
    data,
    sha256,
    etag: `"${sha256.slice(0, 32)}"`,
    files: entries.map((e) => e.name),
  };
}

// ---------------------------------------------------------------------------------------- cache

/** How long a checked wheel is served before the sources are looked at again. */
const RECHECK_MS = 2000;

let cached: { dir: string; fingerprint: string; checkedAt: number; wheel: PythonWheel } | undefined;
let building: { fingerprint: string; promise: Promise<PythonWheel> } | undefined;

async function fingerprint(dir: string): Promise<string> {
  const names = ['pyproject.toml', 'README.md', ...(await packageFiles(dir, PACKAGE))];
  const stats = await Promise.all(
    names.map((n) => fs.stat(path.join(dir, n)).then((s) => `${n}:${s.size}:${s.mtimeMs}`, () => `${n}:-`)),
  );
  return `${dir}|${stats.join('|')}`;
}

/**
 * The current wheel. Rebuilt only when a source file changes (size or mtime, checked at most every
 * two seconds), so a dev server picks up SDK edits while production builds it once.
 */
export async function pythonWheel(): Promise<PythonWheel> {
  const dir = pythonSdkDir();
  if (cached?.dir === dir && Date.now() - cached.checkedAt < RECHECK_MS) return cached.wheel;
  let print: string;
  try {
    print = await fingerprint(dir);
  } catch {
    throw new PythonSdkUnavailable(`no Python SDK sources in ${dir}`);
  }
  if (cached?.fingerprint === print) {
    cached.checkedAt = Date.now();
    return cached.wheel;
  }
  if (building?.fingerprint !== print) {
    const promise = buildPythonWheel(dir).then((wheel) => {
      cached = { dir, fingerprint: print, checkedAt: Date.now(), wheel };
      return wheel;
    });
    const current = { fingerprint: print, promise };
    building = current;
    void promise
      .finally(() => {
        if (building === current) building = undefined;
      })
      .catch(() => undefined);
  }
  return building!.promise;
}
