// Symbol files: uploads (single files, zipped dSYM bundles and symbol archives), compressed storage
// with a size cap, a cached resolver used during symbolication, and re-symbolication of stored
// crashes when a symbol file arrives after the crashes that needed it.
import { gunzipSync, gzipSync } from 'node:zlib';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { mobileCrashes, mobileSymbolFiles, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, HttpError } from '../../lib/util';
import type { BinaryImage, MissingSymbol, SymbolFile, SymbolKind } from '../../shared/mobile';
import { ElfError, isElf, parseElf } from './elf';
import { formatUuid, isMachO, MachOError, parseMachO } from './macho';
import { normalizeArch, normalizeDebugId, type NativeSymbols } from './native';
import { R8Mapping } from './r8';
import { SourceMap, SourceMapError } from './sourcemap';
import type { SymbolResolver } from './stack';
import { isZip, readZip, ZipError } from './zip';

type DbCtx = Pick<Ctx, 'db'>;
type SymbolRow = typeof mobileSymbolFiles.$inferSelect;

const MB = 1024 * 1024;

/** Largest accepted symbol upload (`OPSVORN_MOBILE_SYMBOL_MAX_MB`, default 64). */
export function symbolMaxBytes(): number {
  const n = Number(process.env.OPSVORN_MOBILE_SYMBOL_MAX_MB);
  return Math.round((Number.isFinite(n) && n > 0 ? Math.min(2048, Math.max(1, n)) : 64) * MB);
}

export interface SymbolUploadMeta {
  /** Skips detection (`sourcemap`, `r8`, `macho`, `elf`). */
  kind?: SymbolKind | null;
  platform?: string | null;
  service?: string | null;
  version?: string | null;
  build?: string | null;
  /** File name, library name or the minified file URL/path of a source map. */
  name?: string | null;
  /** R8 build id or ELF build id when the uploader knows it. */
  debugId?: string | null;
  arch?: string | null;
  /** ui | api | datadog-ci */
  source?: string;
  userId?: string | null;
}

interface Extracted {
  kind: SymbolKind;
  name: string;
  platform: string | null;
  debugId: string | null;
  arch: string | null;
  payload: Buffer;
  sizeBytes: number;
  summary: Record<string, unknown>;
}

const basename = (p: string) => p.replace(/[?#].*$/, '').replace(/^.*[\\/]/, '');
const clip = (s: string | null | undefined, max = 300) => (s ? String(s).trim().slice(0, max) || null : null);

function firstChar(buf: Buffer): number {
  for (let i = 0; i < Math.min(buf.length, 64); i++) {
    const c = buf[i]!;
    if (c !== 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09 && c !== 0xef && c !== 0xbb && c !== 0xbf) return c;
  }
  return 0;
}

const R8_HINT = /^(?:# compiler: R8|#\s*pg_map_id:|\S+ -> \S+:\s*$)/m;

function detectKind(buf: Buffer, name: string | null): SymbolKind | null {
  if (isMachO(buf)) return 'macho';
  if (isElf(buf)) return 'elf';
  if (firstChar(buf) === 0x7b) return 'sourcemap';
  const head = buf.subarray(0, 65536).toString('utf8');
  if (R8_HINT.test(head)) return 'r8';
  if (name && /\.map$/i.test(name)) return 'sourcemap';
  return null;
}

function nativeSummary(s: NativeSymbols): Record<string, unknown> {
  return {
    symbols: s.symbols.addr.length,
    lineRows: s.lines?.addr.length ?? 0,
    sourceFiles: s.lines?.files.length ?? 0,
    textVmaddr: `0x${s.textVmaddr.toString(16)}`,
    ...(s.debugId && s.format === 'macho' ? { uuid: formatUuid(s.debugId) } : {}),
    ...(s.debugId && s.format === 'elf' ? { buildId: s.debugId } : {}),
  };
}

function isFlutterElf(s: NativeSymbols, name: string): boolean {
  return /\.symbols$/.test(name) || /^app\.so$/.test(name) || s.symbols.name.some((n) => n.startsWith('_kDart'));
}

/** Parses one file into what gets stored (Mach-O universal binaries give one entry per slice). */
function extractOne(buf: Buffer, path: string | null, meta: SymbolUploadMeta): Extracted[] {
  const kind = meta.kind ?? detectKind(buf, path);
  const name = clip(meta.name) ?? (path ? basename(path) : null);
  try {
    if (kind === 'macho') {
      // dSYM bundles keep the image under Contents/Resources/DWARF/<image name>.
      const image = path ? basename(path) : name;
      return parseMachO(buf, { name: image }).map((s) => ({
        kind: 'macho' as const,
        name: s.name ?? image ?? 'unknown',
        platform: meta.platform ?? 'ios',
        debugId: s.debugId,
        arch: normalizeArch(s.arch),
        payload: Buffer.from(JSON.stringify(s)),
        sizeBytes: buf.length,
        summary: nativeSummary(s),
      }));
    }
    if (kind === 'elf') {
      const lib = path ? basename(path) : name;
      const s = parseElf(buf, { name: lib });
      if (!s.symbols.addr.length && !s.lines) throw new ElfError('The ELF file has no symbol table or line table (upload the unstripped library)');
      const debugId = s.debugId ?? normalizeDebugId(meta.debugId);
      return [
        {
          kind: 'elf',
          name: lib ?? 'unknown',
          platform: meta.platform ?? (isFlutterElf(s, lib ?? '') ? 'flutter' : 'ndk'),
          debugId,
          arch: normalizeArch(meta.arch ?? s.arch),
          payload: Buffer.from(JSON.stringify({ ...s, debugId })),
          sizeBytes: buf.length,
          summary: nativeSummary({ ...s, debugId }),
        },
      ];
    }
    if (kind === 'sourcemap') {
      const text = buf.toString('utf8');
      const map = new SourceMap(text);
      const file = name ?? map.file ?? 'bundle.js';
      return [
        {
          kind: 'sourcemap',
          name: file.replace(/\.map$/i, ''),
          platform: meta.platform ?? null,
          debugId: null,
          arch: null,
          payload: buf,
          sizeBytes: buf.length,
          summary: { sources: map.sources.length, names: map.nameCount, lines: map.lineCount, hasSourcesContent: map.hasSourcesContent, file: map.file },
        },
      ];
    }
    if (kind === 'r8') {
      const text = buf.toString('utf8');
      const mapping = new R8Mapping(text);
      if (!mapping.classCount) throw badRequest('The mapping file has no class mappings');
      return [
        {
          kind: 'r8',
          name: name ?? 'mapping.txt',
          platform: meta.platform ?? 'android',
          debugId: clip(meta.debugId, 100) ?? mapping.mapId,
          arch: null,
          payload: buf,
          sizeBytes: buf.length,
          summary: { classes: mapping.classCount, ...(mapping.mapId ? { mapId: mapping.mapId } : {}) },
        },
      ];
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof MachOError || err instanceof ElfError || err instanceof SourceMapError) throw badRequest(`${path ? `${path}: ` : ''}${err.message}`);
    throw badRequest(`${path ? `${path}: ` : ''}Could not read the symbol file: ${errorMessage(err)}`);
  }
  throw badRequest('Unrecognized symbol file: expected a source map, an R8/ProGuard mapping.txt, a dSYM (Mach-O, zipped or not) or an ELF library');
}

const SKIP_ENTRY = /(?:^|\/)(?:__MACOSX\/|\.[^/]*$)|\.(?:plist|ya?ml|txt\.sha|md|html|json\.sha|png|jpg|xcent|car|nib|storyboardc|strings)$/i;

/** Parses an upload: a single symbol file or a zip archive of them. */
export function extractSymbols(data: Buffer, meta: SymbolUploadMeta, maxBytes = symbolMaxBytes()): Extracted[] {
  if (!data.length) throw badRequest('The symbol file is empty');
  if (data.length > maxBytes) throw new HttpError(413, `Symbol files are limited to ${Math.round(maxBytes / MB)} MB (OPSVORN_MOBILE_SYMBOL_MAX_MB)`);
  if (!isZip(data)) return extractOne(data, meta.name ?? null, meta);
  let entries;
  try {
    entries = readZip(data);
  } catch (err) {
    throw badRequest(`Invalid zip archive: ${err instanceof ZipError ? err.message : errorMessage(err)}`);
  }
  const out: Extracted[] = [];
  const errors: string[] = [];
  let inflated = 0;
  for (const e of entries) {
    if (SKIP_ENTRY.test(e.name) || e.size === 0) continue;
    const inDsym = /\.dSYM\/Contents\/Resources\/DWARF\/[^/]+$/.test(e.name);
    const candidate = inDsym || /\.(?:so|symbols|map|txt|debug|dwarf)$/i.test(e.name) || !/\.[A-Za-z0-9]{1,8}$/.test(basename(e.name));
    if (!candidate) continue;
    if (inflated + e.size > maxBytes * 4) throw new HttpError(413, `The archive inflates to more than ${Math.round((maxBytes * 4) / MB)} MB`);
    let buf: Buffer;
    try {
      buf = e.read(maxBytes * 4 - inflated);
    } catch (err) {
      errors.push(`${e.name}: ${errorMessage(err)}`);
      continue;
    }
    inflated += buf.length;
    const kind = meta.kind && meta.kind !== 'sourcemap' && meta.kind !== 'r8' ? meta.kind : detectKind(buf, e.name);
    if (!kind) continue;
    try {
      out.push(...extractOne(buf, e.name, { ...meta, kind, name: kind === 'sourcemap' ? (meta.name ?? null) : null }));
    } catch (err) {
      errors.push(errorMessage(err));
    }
  }
  if (!out.length) throw badRequest(errors[0] ?? 'The archive contains no symbol files (expected a dSYM bundle, .so libraries, a mapping.txt or source maps)');
  return out;
}

export function toSymbolFile(row: Omit<SymbolRow, 'data'>): SymbolFile {
  return {
    id: row.id,
    kind: row.kind as SymbolKind,
    platform: row.platform,
    service: row.service,
    version: row.version,
    build: row.build,
    debugId: row.debugId,
    arch: row.arch,
    name: row.name,
    sizeBytes: Number(row.sizeBytes),
    storedBytes: Number(row.storedBytes),
    summary: row.summary,
    source: row.source,
    uploadedBy: row.uploadedBy,
    uploadedAt: row.uploadedAt.toISOString(),
  };
}

const LIST_COLUMNS = {
  id: mobileSymbolFiles.id,
  kind: mobileSymbolFiles.kind,
  platform: mobileSymbolFiles.platform,
  service: mobileSymbolFiles.service,
  version: mobileSymbolFiles.version,
  build: mobileSymbolFiles.build,
  debugId: mobileSymbolFiles.debugId,
  arch: mobileSymbolFiles.arch,
  name: mobileSymbolFiles.name,
  sizeBytes: mobileSymbolFiles.sizeBytes,
  storedBytes: mobileSymbolFiles.storedBytes,
  summary: mobileSymbolFiles.summary,
  source: mobileSymbolFiles.source,
  uploadedBy: mobileSymbolFiles.uploadedBy,
  uploadedAt: mobileSymbolFiles.uploadedAt,
};

export interface UploadOutcome {
  files: SymbolFile[];
  /** Files that replaced an earlier upload of the same symbols. */
  replaced: number;
  resymbolication: ResymbolicationProgress;
}

/** Stores the symbols of an upload (replacing earlier uploads of the same build) and re-symbolicates crashes that needed them. */
export async function storeSymbols(ctx: Ctx, data: Buffer, meta: SymbolUploadMeta, opts: { waitMs?: number } = {}): Promise<UploadOutcome> {
  const extracted = extractSymbols(data, meta);
  const service = clip(meta.service, 100);
  const version = clip(meta.version, 100);
  const build = clip(meta.build, 100);
  const stored: SymbolRow[] = [];
  let replaced = 0;
  for (const x of extracted) {
    const same =
      x.kind === 'macho' || x.kind === 'elf'
        ? x.debugId
          ? and(eq(mobileSymbolFiles.kind, x.kind), eq(mobileSymbolFiles.debugId, x.debugId), x.arch ? eq(mobileSymbolFiles.arch, x.arch) : undefined)
          : and(eq(mobileSymbolFiles.kind, x.kind), eq(mobileSymbolFiles.name, x.name), sql`${mobileSymbolFiles.service} is not distinct from ${service}`, sql`${mobileSymbolFiles.version} is not distinct from ${version}`, sql`${mobileSymbolFiles.arch} is not distinct from ${x.arch}`)
        : x.kind === 'r8'
          ? x.debugId
            ? and(eq(mobileSymbolFiles.kind, 'r8'), eq(mobileSymbolFiles.debugId, x.debugId))
            : and(eq(mobileSymbolFiles.kind, 'r8'), sql`${mobileSymbolFiles.debugId} is null`, sql`${mobileSymbolFiles.service} is not distinct from ${service}`, sql`${mobileSymbolFiles.version} is not distinct from ${version}`, sql`${mobileSymbolFiles.build} is not distinct from ${build}`)
          : and(eq(mobileSymbolFiles.kind, 'sourcemap'), eq(mobileSymbolFiles.name, x.name), sql`${mobileSymbolFiles.service} is not distinct from ${service}`, sql`${mobileSymbolFiles.version} is not distinct from ${version}`, sql`${mobileSymbolFiles.platform} is not distinct from ${x.platform}`);
    const gone = await ctx.db.delete(mobileSymbolFiles).where(same).returning({ id: mobileSymbolFiles.id });
    replaced += gone.length;
    for (const g of gone) PARSED.delete(g.id);
    const packed = gzipSync(x.payload, { level: 6 });
    const [row] = await ctx.db
      .insert(mobileSymbolFiles)
      .values({
        kind: x.kind,
        platform: x.platform,
        service,
        version,
        build,
        debugId: x.debugId,
        arch: x.arch,
        name: x.name.slice(0, 500),
        sizeBytes: x.sizeBytes,
        storedBytes: packed.length,
        data: packed,
        summary: x.summary,
        source: meta.source ?? 'api',
        uploadedBy: meta.userId ?? null,
      })
      .returning();
    stored.push(row!);
  }
  const resymbolication = await resymbolicateFor(ctx, stored, opts.waitMs ?? 5000);
  return { files: stored.map(toSymbolFile), replaced, resymbolication };
}

export async function listSymbolFiles(ctx: DbCtx, q: { kind?: string; service?: string; version?: string; q?: string; limit?: number } = {}): Promise<SymbolFile[]> {
  const rowsOut = await ctx.db
    .select(LIST_COLUMNS)
    .from(mobileSymbolFiles)
    .where(
      and(
        q.kind ? eq(mobileSymbolFiles.kind, q.kind) : undefined,
        q.service ? eq(mobileSymbolFiles.service, q.service) : undefined,
        q.version ? eq(mobileSymbolFiles.version, q.version) : undefined,
        q.q ? sql`(${mobileSymbolFiles.name} ilike ${`%${q.q}%`} or ${mobileSymbolFiles.debugId} ilike ${`%${q.q.replace(/-/g, '').toLowerCase()}%`})` : undefined,
      ),
    )
    .orderBy(desc(mobileSymbolFiles.uploadedAt))
    .limit(Math.min(500, q.limit ?? 200));
  return rowsOut.map(toSymbolFile);
}

export async function deleteSymbolFile(ctx: DbCtx, id: string): Promise<SymbolFile | null> {
  const [row] = await ctx.db.delete(mobileSymbolFiles).where(eq(mobileSymbolFiles.id, id)).returning(LIST_COLUMNS);
  PARSED.delete(id);
  return row ? toSymbolFile(row) : null;
}

// ---------------------------------------------------------------------------- parsed-file cache

type Parsed = NativeSymbols | R8Mapping | SourceMap;

/** Parsed symbol files by id, least recently used first, bounded by their uncompressed size. */
class ParsedCache {
  private readonly map = new Map<string, { value: Parsed; weight: number }>();
  private total = 0;
  constructor(private readonly budget: number) {}

  get(id: string): Parsed | undefined {
    const hit = this.map.get(id);
    if (!hit) return undefined;
    this.map.delete(id);
    this.map.set(id, hit);
    return hit.value;
  }

  set(id: string, value: Parsed, weight: number): void {
    this.delete(id);
    this.map.set(id, { value, weight });
    this.total += weight;
    for (const [k, v] of this.map) {
      if (this.total <= this.budget || this.map.size <= 1) break;
      this.map.delete(k);
      this.total -= v.weight;
    }
  }

  delete(id: string): void {
    const hit = this.map.get(id);
    if (!hit) return;
    this.map.delete(id);
    this.total -= hit.weight;
  }
}

const PARSED = new ParsedCache(Math.max(16, Number(process.env.OPSVORN_MOBILE_SYMBOL_CACHE_MB) || 256) * MB);

async function loadParsed(ctx: DbCtx, id: string, kind: SymbolKind): Promise<Parsed | null> {
  const hit = PARSED.get(id);
  if (hit) return hit;
  const [row] = await ctx.db.select({ data: mobileSymbolFiles.data }).from(mobileSymbolFiles).where(eq(mobileSymbolFiles.id, id));
  if (!row) return null;
  try {
    const raw = gunzipSync(Buffer.from(row.data));
    const text = raw.toString('utf8');
    const parsed: Parsed = kind === 'sourcemap' ? new SourceMap(text) : kind === 'r8' ? new R8Mapping(text) : (JSON.parse(text) as NativeSymbols);
    PARSED.set(id, parsed, raw.length * (kind === 'macho' || kind === 'elf' ? 2 : 1));
    return parsed;
  } catch (err) {
    (ctx as Partial<Ctx>).log?.warn(`mobile: unreadable symbol file ${id}: ${errorMessage(err)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------- resolver

export interface ResolverScope {
  service: string | null;
  version: string | null;
  build?: string | null;
  /** ios | android (selects the right React Native bundle). */
  os?: string | null;
}

/** Path suffix match between a frame's file (URL or device path) and an uploaded file name. */
function fileScore(frameFile: string, name: string): number {
  const f = frameFile.replace(/[?#].*$/, '');
  const n = name.replace(/^~/, '');
  if (f === n) return 4;
  const path = (s: string) => s.replace(/^[a-z]+:\/\/[^/]*/i, '');
  if (n.startsWith('/') || /^[a-z]+:\/\//i.test(n)) {
    if (path(f) === path(n) || path(f).endsWith(path(n))) return 3;
  }
  if (basename(f) === basename(n)) return 2;
  return 0;
}

/**
 * A symbol resolver for one crash: native symbols match by UUID / build id (else library name and
 * architecture within the crash's version), R8 mappings by build id (else service and version),
 * source maps by service, version and file.
 */
export function createSymbolResolver(ctx: DbCtx, scope: ResolverScope): SymbolResolver {
  const memo = new Map<string, Promise<Parsed | null>>();
  let mapCandidates: Promise<Array<{ id: string; name: string; platform: string | null }>> | null = null;
  const once = (key: string, find: () => Promise<{ id: string; kind: SymbolKind } | null>) => {
    let p = memo.get(key);
    if (!p) {
      p = find().then((hit) => (hit ? loadParsed(ctx, hit.id, hit.kind) : null));
      memo.set(key, p);
    }
    return p;
  };
  const sameRelease = sql`(${mobileSymbolFiles.service} is not distinct from ${scope.service} and ${mobileSymbolFiles.version} is not distinct from ${scope.version})`;
  return {
    native: async (q) => {
      const debugId = normalizeDebugId(q.debugId);
      const arch = normalizeArch(q.arch);
      const key = `n|${q.format}|${debugId ?? ''}|${q.name ?? ''}|${arch ?? ''}|${q.flutter ? 1 : 0}`;
      const parsed = await once(key, async () => {
        if (debugId) {
          const [row] = await ctx.db
            .select({ id: mobileSymbolFiles.id })
            .from(mobileSymbolFiles)
            .where(and(eq(mobileSymbolFiles.kind, q.format), eq(mobileSymbolFiles.debugId, debugId)))
            .orderBy(desc(mobileSymbolFiles.uploadedAt))
            .limit(1);
          if (row) return { id: row.id, kind: q.format };
        }
        // Without a matching id: the same library (or the Flutter app) built for this release and architecture.
        if (!q.name && !q.flutter) return null;
        const [row] = await ctx.db
          .select({ id: mobileSymbolFiles.id })
          .from(mobileSymbolFiles)
          .where(
            and(
              eq(mobileSymbolFiles.kind, q.format),
              q.flutter ? eq(mobileSymbolFiles.platform, 'flutter') : eq(mobileSymbolFiles.name, basename(q.name!)),
              arch ? sql`(${mobileSymbolFiles.arch} = ${arch} or ${mobileSymbolFiles.arch} is null)` : undefined,
              debugId ? sql`${mobileSymbolFiles.debugId} is null` : undefined,
              sameRelease,
            ),
          )
          .orderBy(desc(mobileSymbolFiles.uploadedAt))
          .limit(1);
        return row ? { id: row.id, kind: q.format } : null;
      });
      return (parsed as NativeSymbols | null) ?? null;
    },
    r8: async (q) => {
      const parsed = await once(`r8|${q.buildId ?? ''}`, async () => {
        if (q.buildId) {
          const [row] = await ctx.db
            .select({ id: mobileSymbolFiles.id })
            .from(mobileSymbolFiles)
            .where(and(eq(mobileSymbolFiles.kind, 'r8'), or(eq(mobileSymbolFiles.debugId, q.buildId), sql`${mobileSymbolFiles.summary}->>'mapId' = ${q.buildId}`)))
            .orderBy(desc(mobileSymbolFiles.uploadedAt))
            .limit(1);
          if (row) return { id: row.id, kind: 'r8' as const };
        }
        if (!scope.service || !scope.version) return null;
        const [row] = await ctx.db
          .select({ id: mobileSymbolFiles.id })
          .from(mobileSymbolFiles)
          .where(and(eq(mobileSymbolFiles.kind, 'r8'), sameRelease))
          .orderBy(sql`(${mobileSymbolFiles.build} is not distinct from ${scope.build ?? null}) desc`, desc(mobileSymbolFiles.uploadedAt))
          .limit(1);
        return row ? { id: row.id, kind: 'r8' as const } : null;
      });
      return (parsed as R8Mapping | null) ?? null;
    },
    sourcemap: async (q) => {
      mapCandidates ??= ctx.db
        .select({ id: mobileSymbolFiles.id, name: mobileSymbolFiles.name, platform: mobileSymbolFiles.platform })
        .from(mobileSymbolFiles)
        .where(and(eq(mobileSymbolFiles.kind, 'sourcemap'), sameRelease))
        .orderBy(desc(mobileSymbolFiles.uploadedAt))
        .limit(200);
      const list = await mapCandidates;
      if (!list.length) return null;
      const os = scope.os?.toLowerCase() ?? null;
      let best: { id: string; score: number } | null = null;
      for (const c of list) {
        let score = fileScore(q.file, c.name) * 2;
        if (os && c.platform && c.platform.toLowerCase() === os) score += 1;
        if (!best || score > best.score) best = { id: c.id, score };
      }
      // A React Native app has one bundle per platform: a lone map for the platform is the right one.
      const platformMaps = os ? list.filter((c) => c.platform?.toLowerCase() === os) : [];
      if (best && best.score < 4) {
        if (platformMaps.length === 1) best = { id: platformMaps[0]!.id, score: 4 };
        else if (list.length === 1) best = { id: list[0]!.id, score: 4 };
        else if (best.score < 2) return null;
      }
      const parsed = await once(`sm|${best!.id}`, async () => ({ id: best!.id, kind: 'sourcemap' as const }));
      return (parsed as SourceMap | null) ?? null;
    },
  };
}

// ---------------------------------------------------------------------------- late symbols

export interface ResymbolicationProgress {
  /** Stored crashes that were waiting for these symbols. */
  matched: number;
  /** Crashes whose frames improved. */
  updated: number;
  /** Crashes that moved to another issue because their fingerprint changed. */
  regrouped: number;
  /** Still running in the background when the upload responded. */
  pending: boolean;
}

const RESYMBOLICATE_MAX = 2000;
const PAGE = 100;

function matchesUpload(m: MissingSymbol, f: SymbolRow, crash: { service: string; version: string | null }): boolean {
  if (m.kind !== f.kind) return false;
  if (f.kind === 'macho' || f.kind === 'elf') {
    if (m.debugId && f.debugId) return m.debugId === f.debugId;
    if (m.arch && f.arch && normalizeArch(m.arch) !== normalizeArch(f.arch)) return false;
    const sameRelease = (!f.service || f.service === crash.service) && (!f.version || f.version === crash.version);
    if (f.platform === 'flutter' && m.name === 'Flutter symbols') return sameRelease;
    return !!m.name && basename(m.name) === f.name && sameRelease;
  }
  if (f.kind === 'r8') {
    if (m.debugId && (m.debugId === f.debugId || m.debugId === f.summary.mapId)) return true;
    return f.service === crash.service && f.version === crash.version;
  }
  return f.service === crash.service && f.version === crash.version;
}

/** Hook set by ingest: re-symbolicates one stored crash with the current symbols. */
type Resymbolicate = (ctx: Ctx, crashId: number) => Promise<{ updated: boolean; regrouped: boolean }>;
let resymbolicateCrash: Resymbolicate | null = null;
export function setCrashResymbolicator(fn: Resymbolicate): void {
  resymbolicateCrash = fn;
}

/** Re-symbolicates stored crashes (newest first) that reported these symbols as missing. */
export async function resymbolicateFor(ctx: Ctx, files: SymbolRow[], waitMs = 5000): Promise<ResymbolicationProgress> {
  const progress: ResymbolicationProgress = { matched: 0, updated: 0, regrouped: 0, pending: false };
  if (!files.length || !resymbolicateCrash) return progress;
  const run = resymbolicateCrash;
  const kinds = [...new Set(files.map((f) => f.kind))];
  const work = (async () => {
    let cursor: { ts: Date; id: number } | null = null;
    let seen = 0;
    while (seen < RESYMBOLICATE_MAX) {
      const page: Array<{ id: number; ts: Date; version: string | null; missing: Array<Record<string, unknown>>; service: string }> = await ctx.db
        .select({ id: mobileCrashes.id, ts: mobileCrashes.ts, version: mobileCrashes.version, missing: mobileCrashes.missingSymbols, service: sql<string>`coalesce(${mobileCrashes.service}, ${rumApps.service})` })
        .from(mobileCrashes)
        .innerJoin(rumApps, eq(rumApps.id, mobileCrashes.appId))
        .where(
          and(
            inArray(mobileCrashes.symbolication, ['missing', 'partial']),
            sql`exists (select 1 from jsonb_array_elements(${mobileCrashes.missingSymbols}) m where m->>'kind' in (${sql.join(
              kinds.map((k) => sql`${k}`),
              sql`, `,
            )}))`,
            cursor ? or(lt(mobileCrashes.ts, cursor.ts), and(eq(mobileCrashes.ts, cursor.ts), lt(mobileCrashes.id, cursor.id))) : undefined,
          ),
        )
        .orderBy(desc(mobileCrashes.ts), desc(mobileCrashes.id))
        .limit(PAGE);
      if (!page.length) break;
      seen += page.length;
      const last = page[page.length - 1]!;
      cursor = { ts: last.ts, id: last.id };
      for (const c of page) {
        const missing = c.missing as unknown as MissingSymbol[];
        if (!files.some((f) => missing.some((m) => matchesUpload(m, f, c)))) continue;
        progress.matched++;
        const res = await run(ctx, c.id);
        if (res.updated) progress.updated++;
        if (res.regrouped) progress.regrouped++;
      }
      if (page.length < PAGE) break;
    }
  })();
  let finished = false;
  const done = work.then(
    () => {
      finished = true;
    },
    (err: unknown) => {
      finished = true;
      ctx.log.warn(`mobile: re-symbolication failed: ${errorMessage(err)}`);
    },
  );
  await Promise.race([done, new Promise((r) => setTimeout(r, waitMs).unref?.())]);
  progress.pending = !finished;
  return progress;
}

/** Marks which binary images have symbols uploaded (for the crash detail). */
export async function imagesWithSymbols(ctx: DbCtx, images: BinaryImage[]): Promise<Set<string>> {
  const ids = [...new Set(images.map((i) => normalizeDebugId(i.uuid)).filter((v): v is string => !!v))];
  if (!ids.length) return new Set();
  const found = await ctx.db
    .select({ debugId: mobileSymbolFiles.debugId })
    .from(mobileSymbolFiles)
    .where(and(eq(mobileSymbolFiles.kind, 'macho'), inArray(mobileSymbolFiles.debugId, ids)));
  return new Set(found.map((r) => r.debugId!));
}
