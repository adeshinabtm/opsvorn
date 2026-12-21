// Source maps: uploaded per service, release and minified file. JavaScript frames of events from that
// release are translated to their original file, line and function before grouping, so minified
// builds group (and show stack traces) by source code.
import { and, desc, eq } from 'drizzle-orm';
import { etSourceMaps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { isLibrary, normalizeFile, normalizeFn } from '../traces/errors';
import type { ErrorFrame, NormalizedErrorEvent } from './types';
import { isObj } from './util';

export const MAX_SOURCE_MAP_BYTES = 20 * 1024 * 1024;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** One mapping segment: generated column, source index, original line, original column, name index. */
type Segment = [number, number, number, number, number];

interface ParsedMap {
  sources: string[];
  names: string[];
  lines: Segment[][];
}

/** Decodes the "mappings" string of a version 3 source map (base64 VLQ, columns relative per line). */
export function decodeMappings(mappings: string): Segment[][] {
  const out: Segment[][] = [];
  let src = 0;
  let oLine = 0;
  let oCol = 0;
  let name = 0;
  for (const rawLine of mappings.split(';')) {
    const segs: Segment[] = [];
    let col = 0;
    for (const raw of rawLine.split(',')) {
      if (!raw) continue;
      const fields: number[] = [];
      let i = 0;
      while (i < raw.length) {
        let value = 0;
        let shift = 0;
        let digit: number;
        do {
          const d = B64_INDEX.get(raw[i++]!);
          if (d === undefined) throw new Error('invalid mappings');
          digit = d;
          value += (digit & 31) * 2 ** shift;
          shift += 5;
        } while (digit & 32 && i < raw.length);
        fields.push(value % 2 ? -Math.floor(value / 2) : Math.floor(value / 2));
      }
      col += fields[0] ?? 0;
      if (fields.length >= 4) {
        src += fields[1]!;
        oLine += fields[2]!;
        oCol += fields[3]!;
        if (fields.length >= 5) name += fields[4]!;
        segs.push([col, src, oLine, oCol, fields.length >= 5 ? name : -1]);
      } else segs.push([col, -1, -1, -1, -1]);
    }
    segs.sort((a, b) => a[0] - b[0]);
    out.push(segs);
  }
  return out;
}

export function parseSourceMap(text: string): ParsedMap {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badRequest('Source map is not valid JSON');
  }
  if (!isObj(raw) || raw.version !== 3 || typeof raw.mappings !== 'string' || !Array.isArray(raw.sources)) throw badRequest('Not a version 3 source map (sections are not supported)');
  const root = typeof raw.sourceRoot === 'string' && raw.sourceRoot ? raw.sourceRoot.replace(/\/?$/, '/') : '';
  try {
    return {
      sources: raw.sources.map((s) => (typeof s === 'string' ? (root && !/^[a-z]+:\/\//i.test(s) ? root + s : s) : '')),
      names: Array.isArray(raw.names) ? raw.names.map((s) => String(s)) : [],
      lines: decodeMappings(raw.mappings),
    };
  } catch {
    throw badRequest('Source map mappings are invalid');
  }
}

/** Original position of a generated position (1-based line and column, like stack traces). */
export function lookup(map: ParsedMap, line: number, column: number): { source: string; line: number; column: number; name: string | null } | null {
  const segs = map.lines[line - 1];
  if (!segs?.length) return null;
  const col = Math.max(0, column - 1);
  let lo = 0;
  let hi = segs.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid]![0] <= col) {
      hit = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const seg = segs[Math.max(0, hit)]!;
  if (seg[1] < 0) return null;
  return { source: map.sources[seg[1]] ?? '', line: seg[2] + 1, column: seg[3] + 1, name: seg[4] >= 0 ? (map.names[seg[4]] ?? null) : null };
}

// ---------------------------------------------------------------- storage

interface MapIndexEntry {
  id: string;
  service: string;
  release: string;
  file: string;
}

const indexCache = new WeakMap<object, { at: number; version: number; list: MapIndexEntry[] }>();
const parsedCache = new Map<string, ParsedMap>();
let indexVersion = 0;

function invalidate(): void {
  indexVersion++;
  parsedCache.clear();
}

async function mapIndex(ctx: Pick<Ctx, 'db'>): Promise<MapIndexEntry[]> {
  const hit = indexCache.get(ctx.db);
  if (hit && hit.version === indexVersion && Date.now() - hit.at < 30_000) return hit.list;
  const list = await ctx.db.select({ id: etSourceMaps.id, service: etSourceMaps.service, release: etSourceMaps.release, file: etSourceMaps.file }).from(etSourceMaps);
  indexCache.set(ctx.db, { at: Date.now(), version: indexVersion, list });
  return list;
}

async function loadMap(ctx: Pick<Ctx, 'db'>, id: string): Promise<ParsedMap | null> {
  const hit = parsedCache.get(id);
  if (hit) return hit;
  const [row] = await ctx.db.select({ map: etSourceMaps.map }).from(etSourceMaps).where(eq(etSourceMaps.id, id));
  if (!row) return null;
  let parsed: ParsedMap;
  try {
    parsed = parseSourceMap(row.map);
  } catch {
    return null;
  }
  if (parsedCache.size >= 20) parsedCache.delete(parsedCache.keys().next().value!);
  parsedCache.set(id, parsed);
  return parsed;
}

/** "~/assets/app.js", "/assets/app.js" or "app.js" matches a frame URL or path ending with it. */
const cleanFile = (f: string) => f.replace(/^~\//, '/').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '').replace(/[?#].*$/, '');

function fileMatches(uploaded: string, frameFile: string): boolean {
  const u = cleanFile(uploaded).replace(/^\/+/, '');
  const f = cleanFile(frameFile);
  return !!u && (f === u || f.endsWith(`/${u}`));
}

export interface SourceMapUpload {
  service: string;
  release: string;
  file: string;
  map: string;
}

export async function uploadSourceMap(ctx: Pick<Ctx, 'db'>, input: SourceMapUpload): Promise<{ id: string; file: string; sources: number; size: number }> {
  if (Buffer.byteLength(input.map) > MAX_SOURCE_MAP_BYTES) throw badRequest('Source map is larger than 20 MB');
  const parsed = parseSourceMap(input.map);
  const file = input.file.trim().replace(/\.map$/, '');
  const [row] = await ctx.db
    .insert(etSourceMaps)
    .values({ service: input.service, release: input.release, file, map: input.map, size: Buffer.byteLength(input.map) })
    .onConflictDoUpdate({ target: [etSourceMaps.service, etSourceMaps.release, etSourceMaps.file], set: { map: input.map, size: Buffer.byteLength(input.map), createdAt: new Date() } })
    .returning({ id: etSourceMaps.id });
  invalidate();
  return { id: row!.id, file, sources: parsed.sources.length, size: Buffer.byteLength(input.map) };
}

export async function listSourceMaps(ctx: Pick<Ctx, 'db'>, service?: string | null) {
  return ctx.db
    .select({ id: etSourceMaps.id, service: etSourceMaps.service, release: etSourceMaps.release, file: etSourceMaps.file, size: etSourceMaps.size, createdAt: etSourceMaps.createdAt })
    .from(etSourceMaps)
    .where(service ? eq(etSourceMaps.service, service) : undefined)
    .orderBy(desc(etSourceMaps.createdAt))
    .limit(500);
}

export async function deleteSourceMap(ctx: Pick<Ctx, 'db'>, id: string): Promise<boolean> {
  const out = await ctx.db.delete(etSourceMaps).where(eq(etSourceMaps.id, id)).returning({ id: etSourceMaps.id });
  invalidate();
  return out.length > 0;
}

export async function deleteReleaseSourceMaps(ctx: Pick<Ctx, 'db'>, service: string, release: string): Promise<number> {
  const out = await ctx.db
    .delete(etSourceMaps)
    .where(and(eq(etSourceMaps.service, service), eq(etSourceMaps.release, release)))
    .returning({ id: etSourceMaps.id });
  invalidate();
  return out.length;
}

function remapFrame(f: ErrorFrame, pos: { source: string; line: number; column: number }, callerName: string | null): void {
  const fn = callerName ?? f.function;
  f.mapped = { file: pos.source || null, line: pos.line, column: pos.column, function: fn };
  const raw = `${fn ?? ''} ${pos.source}`;
  f.inApp = !isLibrary(raw, pos.source, fn);
  f.normalized = [normalizeFn(fn), normalizeFile(pos.source)].filter(Boolean).join(' @ ') || f.normalized;
}

/**
 * Translates minified JavaScript frames of events that have a release with uploaded source maps.
 * The name of a frame's function comes from its caller's call site (the outer frame), like Sentry.
 */
export async function symbolicate(ctx: Pick<Ctx, 'db'>, events: NormalizedErrorEvent[]): Promise<number> {
  const candidates = events.filter((e) => e.release && e.frames.some((f) => f.file && f.line && f.column && /\.(m|c)?js(\?|#|$)/i.test(f.file)));
  if (!candidates.length) return 0;
  const index = await mapIndex(ctx);
  if (!index.length) return 0;
  let mapped = 0;
  for (const e of candidates) {
    const maps = index.filter((m) => m.service === e.service && m.release === e.release);
    if (!maps.length) continue;
    const positions: Array<{ source: string; line: number; column: number; name: string | null } | null> = [];
    for (const f of e.frames) {
      const entry = f.file && f.line && f.column ? maps.find((m) => fileMatches(m.file, f.file!)) : undefined;
      const map = entry ? await loadMap(ctx, entry.id) : null;
      positions.push(map && f.line && f.column ? lookup(map, f.line, f.column) : null);
    }
    e.frames.forEach((f, i) => {
      const pos = positions[i];
      if (!pos) return;
      remapFrame(f, pos, positions[i + 1]?.name ?? null);
      mapped++;
    });
  }
  return mapped;
}

