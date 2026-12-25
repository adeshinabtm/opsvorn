// The metric store: validates samples, resolves series (name + tag set), pre-aggregates points
// into 10-second buckets and upserts them. See docs/telemetry/metrics.md for the data model.
import { createHash } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import { metricMetadata, metricPoints, metricRollupQueue, metricSeries } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { METRIC_LIMITS, RAW_BUCKET_MS, ROLLUP_BUCKET_MS } from '../../shared/metrics';
import { METRIC_KINDS } from '../../shared/telemetry';
import type { MetricKind, MetricSample, WriteResult } from '../types';
import { meterMetricWrite } from '../metering/hooks';
import { chunk, dbState, idList, Lru, type MetricsDb } from './db';
import { addHistogram, addToSketch, compactSketch, type SketchBins } from './sketch';

/**
 * Optional detail a writer may attach to a distribution sample so percentiles (p50…p99) can be
 * computed. Without it, a sample with only a `summary` still counts towards avg/sum/min/max/count.
 */
export interface DistributionDetail {
  /** Individual observations (StatsD timers, Datadog distribution points…). */
  observations?: number[];
  /** Explicit-bucket histogram (OTLP / Prometheus): counts[i] observations in (bounds[i−1], bounds[i]]. */
  histogram?: { bounds: number[]; counts: number[] };
}

export type MetricSampleInput = MetricSample & DistributionDetail;

export interface IngestOptions {
  /** How far in the past a timestamp may be (default 1 hour; raise it for backfills). */
  maxPastMs?: number;
  /** How far in the future a timestamp may be (default 10 minutes). */
  maxFutureMs?: number;
  /** Clock override (tests). */
  now?: number;
}

const SERIES_CACHE_SIZE = 50_000;
/** Cache hits refresh metric_series.last_seen_at at most this often. */
const SEEN_BUMP_MS = 5 * 60_000;
/** Cache entries idle for longer are re-resolved (the series may have been deleted by retention). */
const SERIES_STALE_MS = 60 * 60_000;
const POINT_CHUNK = 1000;
const MAX_ERRORS = 10;
const MAX_OBSERVATIONS = 10_000;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;

/** Stores metric samples (creating series as needed). Never throws for bad samples. */
export async function writeMetrics(ctx: Ctx, samples: MetricSampleInput[]): Promise<WriteResult> {
  return ingestMetrics(ctx, samples);
}

/** writeMetrics with options (backfills accept older timestamps). */
export async function ingestMetrics(ctx: MetricsDb, samples: MetricSampleInput[], opts: IngestOptions = {}): Promise<WriteResult> {
  samples = meterMetricWrite(ctx, samples);
  const now = opts.now ?? Date.now();
  const minTs = now - (opts.maxPastMs ?? METRIC_LIMITS.maxPastMs);
  const maxTs = now + (opts.maxFutureMs ?? METRIC_LIMITS.maxFutureMs);
  const errors = new Set<string>();
  const reject = (name: unknown, reason: string) => {
    if (errors.size < MAX_ERRORS) errors.add(`${typeof name === 'string' && name ? name.slice(0, 80) : 'sample'}: ${reason}`);
  };

  const series = new Map<string, SeriesKey>();
  const points = new Map<string, PendingPoint>();
  const meta = new Map<string, { kind: MetricKind; unit: string | null; description: string | null }>();
  let accepted = 0;
  let rejected = 0;

  for (const s of Array.isArray(samples) ? samples : []) {
    const norm = validate(s, minTs, maxTs);
    if (typeof norm === 'string') {
      rejected++;
      reject(s?.name, norm);
      continue;
    }
    accepted++;
    const contribution = contributionOf(s);
    if (!contribution) continue; // e.g. a summary of zero observations
    const key = seriesKey(norm.name, norm.tags, norm.host);
    if (!series.has(key.hash)) series.set(key.hash, key);
    const ts = Math.floor(s.timestamp / RAW_BUCKET_MS) * RAW_BUCKET_MS;
    const pk = `${key.hash}|${ts}`;
    const existing = points.get(pk);
    if (existing) mergeInto(existing, contribution, s.timestamp);
    else points.set(pk, { hash: key.hash, ts, ...contribution, lastTs: s.timestamp });

    const m = meta.get(norm.name);
    const unit = cleanText(s.unit, 50);
    const description = cleanText(s.description, 500);
    if (!m) meta.set(norm.name, { kind: s.kind, unit, description });
    else {
      m.unit ??= unit;
      m.description ??= description;
    }
  }

  if (points.size) {
    const ids = await resolveSeries(ctx, [...series.values()], now);
    await upsertMetadata(ctx, meta);
    const rowsToWrite = [...points.values()]
      .map((p) => ({ seriesId: ids.get(p.hash)!, p }))
      .sort((a, b) => a.seriesId - b.seriesId || a.p.ts - b.p.ts);
    for (const part of chunk(rowsToWrite, POINT_CHUNK)) {
      await ctx.db
        .insert(metricPoints)
        .values(
          part.map(({ seriesId, p }) => ({
            seriesId,
            ts: new Date(p.ts),
            count: p.count,
            sum: p.sum,
            min: p.min,
            max: p.max,
            last: p.last,
            bins: p.bins ? compactSketch(p.bins) : null,
          })),
        )
        .onConflictDoUpdate({
          target: [metricPoints.seriesId, metricPoints.ts],
          set: {
            count: sql`${metricPoints.count} + excluded.count`,
            sum: sql`${metricPoints.sum} + excluded.sum`,
            min: sql`least(${metricPoints.min}, excluded.min)`,
            max: sql`greatest(${metricPoints.max}, excluded.max)`,
            last: sql`excluded.last`,
            bins: sql`case
              when ${metricPoints.bins} is null then excluded.bins
              when excluded.bins is null then ${metricPoints.bins}
              else (select jsonb_object_agg(k, n) from (
                select k, sum(v::float8) as n from (
                  select key as k, value as v from jsonb_each_text(${metricPoints.bins})
                  union all select key, value from jsonb_each_text(excluded.bins)
                ) u group by k
              ) g)
            end`,
          },
        });
    }
    await markRollupWindows(ctx, rowsToWrite.map((r) => r.p.ts));
  }

  return { accepted, rejected, ...(errors.size ? { errors: [...errors] } : {}) };
}

// ---------------------------------------------------------------- validation

interface Normalized {
  name: string;
  tags: Record<string, string>;
  host: string | null;
}

/** Normalizes a metric name ("http-requests/total" → "http_requests_total"); null when unusable. */
export function normalizeMetricName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw
    .trim()
    .replace(/[^A-Za-z0-9_.]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[_.]+|\.+$/g, '');
  if (!name || name.length > METRIC_LIMITS.nameLength || !NAME_RE.test(name)) return null;
  return name;
}

/** Tag keys keep to the characters the query language accepts in `{key:value}`. */
export function normalizeTagKey(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9_.\-/@]/g, '_');
}

function validate(s: MetricSampleInput, minTs: number, maxTs: number): Normalized | string {
  if (!s || typeof s !== 'object') return 'not an object';
  const name = normalizeMetricName(s.name);
  if (!name) {
    return typeof s.name === 'string' && s.name.length > METRIC_LIMITS.nameLength
      ? `name is longer than ${METRIC_LIMITS.nameLength} characters`
      : 'invalid metric name (it must start with a letter)';
  }
  if (!(METRIC_KINDS as readonly string[]).includes(s.kind)) return `unknown metric kind "${String(s.kind)}"`;
  if (typeof s.timestamp !== 'number' || !Number.isFinite(s.timestamp)) return 'invalid timestamp';
  if (s.timestamp < minTs) return 'timestamp is too old';
  if (s.timestamp > maxTs) return 'timestamp is too far in the future';
  if (s.kind === 'distribution' && s.summary) {
    const { count, sum, min, max } = s.summary;
    if (![count, sum, min, max].every((v) => typeof v === 'number' && Number.isFinite(v))) return 'summary values must be finite numbers';
    if (count < 0) return 'summary count must not be negative';
    if (count > 0 && min > max) return 'summary min is greater than max';
  } else if (s.kind === 'distribution' && Array.isArray(s.observations) && s.observations.length) {
    if (s.observations.length > MAX_OBSERVATIONS) return `more than ${MAX_OBSERVATIONS} observations in one sample`;
    if (!s.observations.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'observations must be finite numbers';
  } else if (typeof s.value !== 'number' || !Number.isFinite(s.value)) {
    return 'value must be a finite number';
  }

  const tags: Record<string, string> = {};
  let n = 0;
  const input = s.tags && typeof s.tags === 'object' ? s.tags : {};
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = normalizeTagKey(rawKey);
    if (!key) continue;
    if (key.length > METRIC_LIMITS.tagKeyLength) return `tag key "${key.slice(0, 40)}…" is longer than ${METRIC_LIMITS.tagKeyLength} characters`;
    if (!(key in tags)) n++;
    tags[key] = rawValue === null || rawValue === undefined ? '' : String(rawValue).trim().slice(0, METRIC_LIMITS.tagValueLength);
  }
  const host = cleanText(s.host, METRIC_LIMITS.tagValueLength) ?? (tags.host ? tags.host : null);
  if (host) {
    if (!('host' in tags)) n++;
    tags.host = host;
  }
  if (n > METRIC_LIMITS.tags) return `more than ${METRIC_LIMITS.tags} tags`;
  return { name, tags, host };
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

// ---------------------------------------------------------------- bucket merge

interface Contribution {
  count: number;
  sum: number;
  min: number;
  max: number;
  last: number;
  bins: SketchBins | null;
}

interface PendingPoint extends Contribution {
  hash: string;
  ts: number;
  lastTs: number;
}

function contributionOf(s: MetricSampleInput): Contribution | null {
  if (s.kind !== 'distribution') {
    // gauge / rate: one submission of a value; count: a delta added to the bucket's sum
    return { count: 1, sum: s.value, min: s.value, max: s.value, last: s.value, bins: null };
  }
  const obs = Array.isArray(s.observations) && s.observations.length ? s.observations : null;
  let bins: SketchBins | null = null;
  if (s.summary) {
    const { count, sum, min, max } = s.summary;
    if (count <= 0) return null;
    if (obs) {
      bins = {};
      for (const v of obs) addToSketch(bins, v);
    } else if (s.histogram && Array.isArray(s.histogram.bounds) && Array.isArray(s.histogram.counts)) {
      const bounds = s.histogram.bounds.filter((b) => Number.isFinite(b));
      if (bounds.length === s.histogram.bounds.length && s.histogram.counts.length === bounds.length + 1) {
        bins = {};
        addHistogram(bins, bounds, s.histogram.counts, min, max);
        if (!Object.keys(bins).length) bins = null;
      }
    }
    return { count, sum, min, max, last: sum / count, bins };
  }
  if (obs) {
    bins = {};
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (const v of obs) {
      addToSketch(bins, v);
      sum += v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return { count: obs.length, sum, min, max, last: obs[obs.length - 1]!, bins };
  }
  bins = {};
  addToSketch(bins, s.value);
  return { count: 1, sum: s.value, min: s.value, max: s.value, last: s.value, bins };
}

function mergeInto(p: PendingPoint, c: Contribution, ts: number) {
  p.count += c.count;
  p.sum += c.sum;
  if (c.min < p.min) p.min = c.min;
  if (c.max > p.max) p.max = c.max;
  if (ts >= p.lastTs) {
    p.last = c.last;
    p.lastTs = ts;
  }
  if (c.bins) {
    p.bins ??= {};
    for (const [k, n] of Object.entries(c.bins)) p.bins[k] = (p.bins[k] ?? 0) + n;
  }
}

// ---------------------------------------------------------------- series identity

interface SeriesKey {
  hash: string;
  name: string;
  tags: Record<string, string>;
  host: string | null;
}

/** Canonical identity of a series: sha256 over the name and the sorted tag set. */
export function seriesHash(name: string, tags: Record<string, string>): string {
  const pairs = Object.keys(tags)
    .sort()
    .map((k) => [k, tags[k]]);
  return createHash('sha256').update(JSON.stringify([name, pairs])).digest('hex');
}

function seriesKey(name: string, tags: Record<string, string>, host: string | null): SeriesKey {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(tags).sort()) sorted[k] = tags[k]!;
  return { hash: seriesHash(name, sorted), name, tags: sorted, host };
}

interface CachedSeries {
  id: number;
  touchedAt: number;
}

function seriesCache(ctx: MetricsDb) {
  return dbState(ctx, 'metrics.series', () => new Lru<string, CachedSeries>(SERIES_CACHE_SIZE));
}

/** Forgets cached series ids and metadata (after retention deleted series, or in tests). */
export function resetMetricCaches(ctx: MetricsDb) {
  seriesCache(ctx).clear();
  metadataCache(ctx).clear();
}

async function resolveSeries(ctx: MetricsDb, keys: SeriesKey[], now: number): Promise<Map<string, number>> {
  const cache = seriesCache(ctx);
  const ids = new Map<string, number>();
  const misses: SeriesKey[] = [];
  const bump: number[] = [];
  for (const k of keys) {
    const hit = cache.get(k.hash);
    if (hit && now - hit.touchedAt < SERIES_STALE_MS) {
      ids.set(k.hash, hit.id);
      if (now - hit.touchedAt >= SEEN_BUMP_MS) {
        bump.push(hit.id);
        hit.touchedAt = now;
      }
    } else misses.push(k);
  }
  misses.sort((a, b) => (a.hash < b.hash ? -1 : 1));
  const seenAt = new Date(now);
  for (const part of chunk(misses, 500)) {
    const created = await ctx.db
      .insert(metricSeries)
      .values(part.map((k) => ({ name: k.name, hash: k.hash, tags: k.tags, host: k.host, lastSeenAt: seenAt })))
      .onConflictDoNothing({ target: metricSeries.hash })
      .returning({ id: metricSeries.id, hash: metricSeries.hash });
    for (const r of created) {
      ids.set(r.hash, Number(r.id));
      cache.set(r.hash, { id: Number(r.id), touchedAt: now });
    }
    const existing = part.filter((k) => !ids.has(k.hash)).map((k) => k.hash);
    if (existing.length) {
      const found = await ctx.db.select({ id: metricSeries.id, hash: metricSeries.hash }).from(metricSeries).where(inArray(metricSeries.hash, existing));
      for (const r of found) {
        ids.set(r.hash, Number(r.id));
        cache.set(r.hash, { id: Number(r.id), touchedAt: now });
        bump.push(Number(r.id));
      }
    }
  }
  if (bump.length) {
    bump.sort((a, b) => a - b);
    for (const part of chunk(bump, 5000)) {
      await ctx.db.execute(sql`update metric_series set last_seen_at = ${seenAt} where id = any(string_to_array(${idList(part)}, ',')::bigint[]) and last_seen_at < ${seenAt}`);
    }
  }
  return ids;
}

// ---------------------------------------------------------------- metadata

function metadataCache(ctx: MetricsDb) {
  return dbState(ctx, 'metrics.metadata', () => new Lru<string, { unit: boolean; description: boolean }>(20_000));
}

/** Forgets what the store knows about a metric's metadata (after an admin edit). */
export function forgetMetricMetadata(ctx: MetricsDb, name: string) {
  metadataCache(ctx).delete(name);
}

/** Creates metadata for new metrics and fills a missing unit / description. The first type wins. */
async function upsertMetadata(ctx: MetricsDb, meta: Map<string, { kind: MetricKind; unit: string | null; description: string | null }>) {
  const cache = metadataCache(ctx);
  const pending = [...meta.entries()]
    .filter(([name, m]) => {
      const c = cache.get(name);
      return !c || (m.unit && !c.unit) || (m.description && !c.description);
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const part of chunk(pending, 500)) {
    await ctx.db
      .insert(metricMetadata)
      .values(part.map(([name, m]) => ({ name, type: m.kind, unit: m.unit, description: m.description })))
      .onConflictDoUpdate({
        target: metricMetadata.name,
        set: {
          unit: sql`coalesce(${metricMetadata.unit}, excluded.unit)`,
          description: sql`coalesce(${metricMetadata.description}, excluded.description)`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`(${metricMetadata.unit} is null and excluded.unit is not null) or (${metricMetadata.description} is null and excluded.description is not null)`,
      });
    for (const [name, m] of part) {
      const c = cache.get(name);
      cache.set(name, { unit: !!(c?.unit || m.unit), description: !!(c?.description || m.description) });
    }
  }
}

// ---------------------------------------------------------------- rollup queue

/** Queues the 5-minute windows that received points so the rollup loop recomputes them. */
async function markRollupWindows(ctx: MetricsDb, bucketTimes: number[]) {
  const windows = [...new Set(bucketTimes.map((t) => Math.floor(t / ROLLUP_BUCKET_MS) * ROLLUP_BUCKET_MS))].sort((a, b) => a - b);
  for (const part of chunk(windows, 1000)) {
    await ctx.db
      .insert(metricRollupQueue)
      .values(part.map((b) => ({ bucket: new Date(b), markedAt: sql`now()` })))
      .onConflictDoUpdate({ target: metricRollupQueue.bucket, set: { markedAt: sql`now()` } });
  }
}
