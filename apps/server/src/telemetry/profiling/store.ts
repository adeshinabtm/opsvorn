// Profile storage: frames and stacks are deduplicated into profile_frames / profile_stacks, each
// profile row stores (stack id, value) pairs (codec.ts), and span-labelled samples go to
// profile_span_samples for code hotspots. A few metrics are derived from every upload.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { profileFrames, profiles, profileSpanSamples, profileStacks } from '../../db/schema';
import { HttpError } from '../../lib/util';
import { profileTypeInfo } from '../../shared/profiling';
import { chunk, dbState, Lru, type MetricsDb } from '../metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { getTelemetryRetention } from '../retention';
import { encodeMap } from './codec';
import type { DecodedUpload, LocalFrame } from './types';

export const DAY = 86_400_000;
const CACHE_SIZE = 250_000;
const INSERT_CHUNK = 500;
/** Uploads may start a little in the future (clock skew); later starts are clamped to now. */
const MAX_FUTURE_MS = 10 * 60_000;
const MAX_TAGS = 64;

export const epochDay = (ms: number) => Math.floor(ms / DAY);
const hash = (s: string) => createHash('sha1').update(s).digest('base64url');

interface CachedId {
  id: number;
  day: number;
}

function idCaches(ctx: MetricsDb) {
  return dbState(ctx, 'profiling.ids', () => ({ frames: new Lru<string, CachedId>(CACHE_SIZE), stacks: new Lru<string, CachedId>(CACHE_SIZE) }));
}

/** Forgets cached frame/stack ids (after garbage collection deleted rows). */
export function resetProfileIdCaches(ctx: MetricsDb): void {
  const c = idCaches(ctx);
  c.frames.clear();
  c.stacks.clear();
}

const frameKey = (f: LocalFrame) => `${f.name}\u0000${f.file}\u0000${f.line}`;

/** Global frame ids for an upload's frames (inserting new ones, refreshing seen_day). */
export async function resolveFrames(ctx: MetricsDb, frames: LocalFrame[], today: number): Promise<number[]> {
  const cache = idCaches(ctx).frames;
  const ids = new Array<number>(frames.length).fill(0);
  const missing = new Map<string, { frame: LocalFrame; idx: number[] }>();
  frames.forEach((raw, i) => {
    const f = { name: raw.name.slice(0, 1000), file: raw.file.slice(0, 500), line: Number.isSafeInteger(raw.line) && raw.line > 0 && raw.line < 2 ** 31 ? raw.line : 0 };
    const h = hash(frameKey(f));
    const hit = cache.get(h);
    if (hit && hit.day === today) {
      ids[i] = hit.id;
      return;
    }
    const m = missing.get(h);
    if (m) m.idx.push(i);
    else missing.set(h, { frame: f, idx: [i] });
  });
  for (const part of chunk([...missing.entries()], INSERT_CHUNK)) {
    const rows = await ctx.db
      .insert(profileFrames)
      .values(part.map(([h, m]) => ({ hash: h, name: m.frame.name, file: m.frame.file, line: m.frame.line, seenDay: today })))
      .onConflictDoUpdate({ target: profileFrames.hash, set: { seenDay: sql`greatest(${profileFrames.seenDay}, excluded.seen_day)` } })
      .returning({ id: profileFrames.id, hash: profileFrames.hash });
    for (const r of rows) {
      cache.set(r.hash, { id: r.id, day: today });
      for (const i of missing.get(r.hash)?.idx ?? []) ids[i] = r.id;
    }
  }
  return ids;
}

/** Global stack ids for stacks of global frame ids (root → leaf). */
export async function resolveStacks(ctx: MetricsDb, stacks: number[][], today: number): Promise<number[]> {
  const cache = idCaches(ctx).stacks;
  const ids = new Array<number>(stacks.length).fill(0);
  const missing = new Map<string, { frames: number[]; idx: number[] }>();
  stacks.forEach((frames, i) => {
    const h = hash(frames.join(','));
    const hit = cache.get(h);
    if (hit && hit.day === today) {
      ids[i] = hit.id;
      return;
    }
    const m = missing.get(h);
    if (m) m.idx.push(i);
    else missing.set(h, { frames, idx: [i] });
  });
  for (const part of chunk([...missing.entries()], INSERT_CHUNK)) {
    const rows = await ctx.db
      .insert(profileStacks)
      .values(part.map(([h, m]) => ({ hash: h, frames: m.frames, seenDay: today })))
      .onConflictDoUpdate({ target: profileStacks.hash, set: { seenDay: sql`greatest(${profileStacks.seenDay}, excluded.seen_day)` } })
      .returning({ id: profileStacks.id, hash: profileStacks.hash });
    for (const r of rows) {
      cache.set(r.hash, { id: r.id, day: today });
      for (const i of missing.get(r.hash)?.idx ?? []) ids[i] = r.id;
    }
  }
  return ids;
}

export interface ProfileMeta {
  service: string;
  env?: string | null;
  version?: string | null;
  host?: string | null;
  runtime?: string | null;
  tags?: Record<string, string>;
  /** datadog | pyroscope | pprof | self */
  source: string;
  /** Upload start (epoch ms); defaults to the payload's time, else now - duration. */
  startMs?: number | null;
  durationMs?: number | null;
  sizeBytes?: number;
  uploadId?: string;
}

export interface WriteOptions {
  /** Clock override (tests, backfills). */
  now?: number;
  /** Derive profiling.* metrics (default true). */
  metrics?: boolean;
}

export interface StoredProfile {
  id: number;
  type: string;
  unit: string;
  total: number;
  stacks: number;
  samples: number;
}

export interface WriteProfilesResult {
  uploadId: string;
  start: number;
  durationMs: number;
  profiles: StoredProfile[];
  spanSamples: number;
  skippedTypes: string[];
  warnings: string[];
}

const clean = (v: string | null | undefined, max = 200) => (v ?? '').trim().slice(0, max);

/** Service names follow the APM rules loosely: trimmed, at most 200 characters, never empty. */
export function cleanService(raw: string | null | undefined): string {
  const s = clean(raw);
  if (!s) throw new HttpError(400, 'Missing service name');
  return s;
}

function cleanTags(tags: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(tags ?? {})) {
    const key = k.trim().slice(0, 100);
    if (!key || n >= MAX_TAGS) continue;
    out[key] = String(v ?? '').slice(0, 200);
    n++;
  }
  return out;
}

const retentionCache = new WeakMap<object, { at: number; days: number }>();

async function retentionDays(ctx: MetricsDb): Promise<number> {
  const hit = retentionCache.get(ctx.db);
  if (hit && Date.now() - hit.at < 60_000) return hit.days;
  const days = (await getTelemetryRetention(ctx)).profilesDays;
  retentionCache.set(ctx.db, { at: Date.now(), days });
  return days;
}

/** Drops the cached retention (after the setting changed). */
export function forgetProfileRetention(ctx: MetricsDb): void {
  retentionCache.delete(ctx.db);
}

/**
 * Stores the profiles of one upload (one row per type, sharing an upload id and start time) and
 * their span-labelled samples. Throws HttpError 400 for uploads outside the retention window.
 */
export async function writeProfiles(ctx: MetricsDb, upload: DecodedUpload, meta: ProfileMeta, opts: WriteOptions = {}): Promise<WriteProfilesResult> {
  const now = opts.now ?? Date.now();
  const service = cleanService(meta.service);
  const durationMs = Math.max(0, meta.durationMs ?? upload.durationMs ?? 0);
  let start = meta.startMs ?? upload.startMs ?? now - durationMs;
  if (!Number.isFinite(start)) start = now - durationMs;
  if (start > now + MAX_FUTURE_MS) start = now;
  const days = await retentionDays(ctx);
  if (start < now - days * DAY) throw new HttpError(400, `Profile start ${new Date(start).toISOString()} is older than the ${days}-day profile retention`);
  const uploadId = meta.uploadId ?? randomUUID();
  const result: WriteProfilesResult = { uploadId, start, durationMs, profiles: [], spanSamples: 0, skippedTypes: upload.skippedTypes, warnings: upload.warnings };
  if (!upload.profiles.length) return result;

  const today = epochDay(now);
  const frameIds = await resolveFrames(ctx, upload.frames, today);
  const stackIds = await resolveStacks(
    ctx,
    upload.stacks.map((s) => s.map((f) => frameIds[f]!)),
    today,
  );

  const base = {
    uploadId,
    service,
    env: clean(meta.env),
    version: clean(meta.version),
    host: clean(meta.host),
    runtime: clean(meta.runtime, 32),
    start: new Date(start),
    durationMs,
    tags: cleanTags(meta.tags),
    source: meta.source,
    sizeBytes: Math.max(0, Math.min(2 ** 31 - 1, Math.round(meta.sizeBytes ?? 0))),
  };
  const rows = upload.profiles.map((p) => {
    const map = new Map<number, number>();
    let total = 0;
    let stacks = 0;
    p.values.forEach((v, s) => {
      const value = Math.round(v);
      if (!value) return;
      const id = stackIds[s]!;
      const cur = map.get(id);
      map.set(id, (cur ?? 0) + value);
      if (cur === undefined) stacks++;
      total += value;
    });
    return { ...base, type: p.type, unit: p.unit, period: Number.isFinite(p.period) ? p.period : 0, total, stacks, samples: p.samples, data: Buffer.from(encodeMap(map)) };
  });

  let spanSamples = 0;
  await ctx.db.transaction(async (tx) => {
    const inserted = await tx.insert(profiles).values(rows).returning({ id: profiles.id, type: profiles.type });
    const idByType = new Map(inserted.map((r) => [r.type, r.id]));
    const spanRows: Array<typeof profileSpanSamples.$inferInsert> = [];
    for (const g of upload.spanGroups) {
      g.values.forEach((m, t) => {
        const prof = upload.profiles[t];
        if (!prof || !m.size) return;
        const map = new Map<number, number>();
        let total = 0;
        for (const [s, v] of m) {
          const value = Math.round(v);
          if (!value) continue;
          const id = stackIds[s]!;
          map.set(id, (map.get(id) ?? 0) + value);
          total += value;
        }
        if (!map.size) return;
        spanRows.push({
          profileId: idByType.get(prof.type)!,
          service,
          type: prof.type,
          ts: base.start,
          spanId: g.spanId,
          rootSpanId: g.rootSpanId,
          endpoint: g.endpoint,
          total,
          data: Buffer.from(encodeMap(map)),
        });
      });
    }
    for (const part of chunk(spanRows, INSERT_CHUNK)) await tx.insert(profileSpanSamples).values(part);
    spanSamples = spanRows.length;
    result.profiles = rows.map((r) => ({ id: idByType.get(r.type)!, type: r.type, unit: r.unit, total: r.total, stacks: r.stacks, samples: r.samples }));
  });
  result.spanSamples = spanSamples;

  if (opts.metrics !== false) await emitProfileMetrics(ctx, base, result.profiles, now);
  return result;
}

/** Metrics derived from profiles: CPU cores, allocation rate, live heap, goroutines. */
async function emitProfileMetrics(
  ctx: MetricsDb,
  meta: { service: string; env: string; version: string; host: string; start: Date; durationMs: number },
  stored: StoredProfile[],
  now: number,
): Promise<void> {
  const tags: Record<string, string> = { service: meta.service };
  if (meta.env) tags.env = meta.env;
  if (meta.version) tags.version = meta.version;
  const seconds = meta.durationMs / 1000;
  const timestamp = meta.start.getTime();
  const samples: MetricSampleInput[] = [];
  const gauge = (name: string, value: number, unit: string, description: string) => {
    if (Number.isFinite(value)) samples.push({ name, kind: 'gauge', timestamp, value, tags, host: meta.host || null, unit, description });
  };
  for (const p of stored) {
    const unit = profileTypeInfo(p.type, p.unit).unit;
    if (p.type === 'cpu' && unit === 'nanoseconds' && seconds > 0) gauge('profiling.cpu.cores', p.total / 1e9 / seconds, 'core', 'CPU cores used, from CPU profiles');
    else if (p.type === 'alloc-space' && seconds > 0) gauge('profiling.alloc.bytes_per_second', p.total / seconds, 'byte/second', 'Heap allocation rate, from allocation profiles');
    else if (p.type === 'inuse-space') gauge('profiling.heap.live_bytes', p.total, 'byte', 'Live heap size, from heap profiles');
    else if (p.type === 'goroutines') gauge('profiling.goroutines', p.total, '', 'Goroutines, from goroutine profiles');
  }
  if (!samples.length) return;
  await ingestMetrics(ctx, samples, { now, maxPastMs: DAY });
}
