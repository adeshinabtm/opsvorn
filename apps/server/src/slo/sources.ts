// SLI sources: turn an SLO definition into good / valid counts per time bucket, for the whole SLO
// (grp '') and per group. Monitor SLIs read check results and status changes; ratio and time-slice
// SLIs go through the shared telemetry query seam (metrics, spans, logs) or RUM page views.
import { and, asc, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { checkResults, locations, monitorDailyStats, monitorEvents, monitors, rumApps, rumEvents, type slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { formatMetricExpr, tryParseMetricExpression, type MetricExpr, type MetricQueryNode } from '../shared/metrics-query';
import { groupKey, MEASURE_AGGS, type Measure, type Point, type TelemetryQuery } from '../shared/query';
import { parseSearch, tryParseSearch } from '../shared/search';
import { RUM_SLI_FIELDS, type SliQuery, type SliceOp } from '../shared/slo';
import { runTelemetryQuery } from '../telemetry/query';
import { compileSearchSql, type SqlSearchField, type SqlSearchSchema } from '../telemetry/search/sql';
import { mergeIntervals, type Interval } from './corrections';
import { n, rows } from './db';
import { DAY, floorTo, HOUR, MINUTE } from './window';

export type SloRow = typeof slos.$inferSelect;

/** What point computation needs; unsaved drafts (previews) satisfy it too. */
export type SliDefinition = Pick<SloRow, 'sliType' | 'sli' | 'monitorIds' | 'groupBy' | 'groupLimit'>;

export interface SliPoint {
  grp: string;
  ts: number;
  good: number;
  total: number;
}

export interface SourceOutput {
  points: SliPoint[];
  /** Display names for group keys ("monitor:<id>" → "Checkout API"). */
  labels: Record<string, string>;
  warnings: string[];
}

export const MAX_GROUP_LIMIT = 100;

class PointSink {
  private map = new Map<string, SliPoint>();
  add(grp: string, ts: number, good: number, total: number): void {
    if (!(total > 0)) return;
    const key = `${grp}\u0000${ts}`;
    const p = this.map.get(key);
    if (p) {
      p.good += good;
      p.total += total;
    } else this.map.set(key, { grp, ts, good, total });
  }
  /** Keeps the `limit` groups with the most valid events; the overall series is always kept. */
  list(limit: number): SliPoint[] {
    const all = [...this.map.values()];
    const volume = new Map<string, number>();
    for (const p of all) if (p.grp) volume.set(p.grp, (volume.get(p.grp) ?? 0) + p.total);
    if (volume.size <= limit) return all;
    const keep = new Set(
      [...volume.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([g]) => g),
    );
    return all.filter((p) => !p.grp || keep.has(p.grp));
  }
}

const groupLimitOf = (def: SliDefinition) => Math.max(1, Math.min(MAX_GROUP_LIMIT, def.groupLimit || 20));

/** Group-by keys sorted like `groupKey` sorts tag names, so keys match across sources. */
const sortedGroupBy = (def: SliDefinition) => [...new Set((def.groupBy ?? []).map((g) => g.trim()).filter(Boolean))].sort();

/** Points of [from, to) at `resMs` (60 000 or 3 600 000); `from` must be aligned to `resMs`. */
export async function computePoints(ctx: Ctx, def: SliDefinition, from: number, to: number, resMs: number, now = Date.now()): Promise<SourceOutput> {
  if (!(to > from)) return { points: [], labels: {}, warnings: [] };
  switch (def.sliType) {
    case 'monitor_slice':
      return monitorSlicePoints(ctx, def, from, to, resMs);
    case 'ratio':
      return ratioPoints(ctx, def, from, to, resMs);
    case 'time_slice':
      return timeSlicePoints(ctx, def, from, to, resMs);
    default:
      return monitorCheckPoints(ctx, def, from, to, resMs, now);
  }
}

// ---------------------------------------------------------------- monitor checks

const iso = (ms: number) => new Date(ms).toISOString();

async function monitorLabels(ctx: Ctx, monitorIds: string[], grps: Iterable<string>): Promise<Record<string, string>> {
  const labels: Record<string, string> = {};
  const keys = [...new Set(grps)].filter(Boolean);
  if (!keys.length) return labels;
  const mons = monitorIds.length ? await ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(inArray(monitors.id, monitorIds)) : [];
  const locIds = [...new Set(keys.flatMap((k) => k.split(',').filter((p) => p.startsWith('location:')).map((p) => p.slice(9))))];
  const locs = locIds.length ? await ctx.db.select({ id: locations.id, name: locations.name }).from(locations).where(inArray(locations.id, locIds)) : [];
  const names = new Map<string, string>([...mons.map((m) => [`monitor:${m.id}`, m.name] as const), ...locs.map((l) => [`location:${l.id}`, l.name] as const)]);
  for (const k of keys) labels[k] = k.split(',').map((p) => names.get(p) ?? p.replace(/^location:/, '')).join(' · ');
  return labels;
}

/**
 * Good checks / all checks. Past UTC days whose check results are incomplete (deleted by the
 * retention, or history imported as daily stats only) are topped up from monitor_daily_stats at the
 * start of the day.
 */
async function monitorCheckPoints(ctx: Ctx, def: SliDefinition, from: number, to: number, res: number, now: number): Promise<SourceOutput> {
  const ids = def.monitorIds ?? [];
  if (!ids.length) return { points: [], labels: {}, warnings: [] };
  const by = sortedGroupBy(def).filter((g) => g === 'monitor' || g === 'location');
  const sink = new PointSink();
  const warnings: string[] = [];
  await dailyTopUp(ctx, ids, by, from, to, now, sink);
  const bucket = sql.raw(`(floor(extract(epoch from "check_results"."created_at") / ${res / 1000}) * ${res})::float8`);
  const where = and(inArray(checkResults.monitorId, ids), gte(checkResults.createdAt, new Date(from)), lt(checkResults.createdAt, new Date(to)));
  const counts = {
    total: sql<number>`count(*)::float8`,
    good: sql<number>`(count(*) filter (where ${checkResults.status} = 'up'))::float8`,
  };
  if (!by.length) {
    const list = await ctx.db
      .select({ t: sql<number>`${bucket}`, ...counts })
      .from(checkResults)
      .where(where)
      .groupBy(sql`1`);
    for (const r of list) sink.add('', n(r.t), n(r.good), n(r.total));
  } else {
    const parts = by.map((g) => (g === 'monitor' ? `'monitor:' || "check_results"."monitor_id"::text` : `'location:' || "check_results"."location_id"`));
    const grp = sql.raw(parts.join(` || ',' || `));
    const list = await ctx.db
      .select({ t: sql<number>`${bucket}`, g: sql<string>`${grp}`, ...counts })
      .from(checkResults)
      .where(where)
      .groupBy(sql`1`, sql`2`);
    for (const r of list) {
      sink.add('', n(r.t), n(r.good), n(r.total));
      sink.add(String(r.g), n(r.t), n(r.good), n(r.total));
    }
  }
  const points = sink.list(groupLimitOf(def));
  return { points, labels: await monitorLabels(ctx, ids, points.map((p) => p.grp)), warnings };
}

/** Daily stats minus the check results still stored, for each whole past day starting in [from, to). */
async function dailyTopUp(ctx: Ctx, ids: string[], by: string[], from: number, to: number, now: number, sink: PointSink): Promise<void> {
  const first = Math.ceil(from / DAY) * DAY;
  // a day is topped up once it is over, by the pass whose range holds its start
  const last = Math.min(to, floorTo(now, DAY));
  if (first >= last) return;
  const end = Math.ceil(last / DAY) * DAY;
  const stats = await ctx.db
    .select({ monitorId: monitorDailyStats.monitorId, day: monitorDailyStats.day, total: monitorDailyStats.total, up: monitorDailyStats.up })
    .from(monitorDailyStats)
    .where(and(inArray(monitorDailyStats.monitorId, ids), gte(monitorDailyStats.day, iso(first).slice(0, 10)), lt(monitorDailyStats.day, iso(end).slice(0, 10))));
  if (!stats.length) return;
  const stored = await ctx.db
    .select({
      monitorId: checkResults.monitorId,
      d: sql<number>`floor(extract(epoch from ${checkResults.createdAt}) / 86400)::float8`,
      total: sql<number>`count(*)::float8`,
      good: sql<number>`(count(*) filter (where ${checkResults.status} = 'up'))::float8`,
    })
    .from(checkResults)
    .where(and(inArray(checkResults.monitorId, ids), gte(checkResults.createdAt, new Date(first)), lt(checkResults.createdAt, new Date(end))))
    .groupBy(sql`1`, sql`2`);
  const have = new Map(stored.map((r) => [`${r.monitorId}\u0000${n(r.d) * DAY}`, r] as const));
  for (const s of stats) {
    const ts = Date.parse(`${s.day}T00:00:00Z`);
    if (!(ts >= first && ts < last)) continue;
    const got = have.get(`${s.monitorId}\u0000${ts}`);
    const total = n(s.total) - n(got?.total);
    if (!(total > 0)) continue;
    const good = Math.min(total, Math.max(0, n(s.up) - n(got?.good)));
    sink.add('', ts, good, total);
    if (by.length === 1 && by[0] === 'monitor') sink.add(`monitor:${s.monitorId}`, ts, good, total);
  }
}

// ---------------------------------------------------------------- monitor uptime slices

/** Subtracts the (merged, sorted) intervals `b` from the merged, sorted intervals `a`. */
export function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  let j = 0;
  for (const [s0, e] of a) {
    let s = s0;
    while (j < b.length && b[j]![1] <= s) j++;
    let k = j;
    while (k < b.length && b[k]![0] < e) {
      const [bs, be] = b[k]!;
      if (bs > s) out.push([s, bs]);
      s = Math.max(s, be);
      if (s >= e) break;
      k++;
    }
    if (s < e) out.push([s, e]);
  }
  return out;
}

/** Walks sorted, merged intervals with non-decreasing queries: does [s, e) overlap any of them? */
class Overlap {
  private i = 0;
  constructor(private list: Interval[]) {}
  test(s: number, e: number): boolean {
    while (this.i < this.list.length && this.list[this.i]![1] <= s) this.i++;
    const cur = this.list[this.i];
    return !!cur && cur[0] < e;
  }
}

interface Timeline {
  down: Interval[];
  up: Interval[];
}

/** Down and up intervals of monitors over [from, to), from their status changes (degraded counts as up). */
async function monitorTimelines(ctx: Ctx, ids: string[], from: number, to: number): Promise<Map<string, Timeline & { name: string }>> {
  const out = new Map<string, Timeline & { name: string }>();
  if (!ids.length) return out;
  const mons = await ctx.db
    .select({ id: monitors.id, name: monitors.name, status: monitors.status, createdAt: monitors.createdAt })
    .from(monitors)
    .where(inArray(monitors.id, ids));
  const prior = await rows<{ monitor_id: string; to_status: string }>(
    ctx,
    sql`select distinct on (monitor_id) monitor_id, to_status from monitor_events
        where ${inArray(monitorEvents.monitorId, ids)} and created_at < ${iso(from)}::timestamptz
        order by monitor_id, created_at desc`,
  );
  const priorStatus = new Map(prior.map((r) => [r.monitor_id, r.to_status]));
  const events = await ctx.db
    .select({ monitorId: monitorEvents.monitorId, fromStatus: monitorEvents.fromStatus, toStatus: monitorEvents.toStatus, createdAt: monitorEvents.createdAt })
    .from(monitorEvents)
    .where(and(inArray(monitorEvents.monitorId, ids), gte(monitorEvents.createdAt, new Date(from)), lt(monitorEvents.createdAt, new Date(to))))
    .orderBy(asc(monitorEvents.createdAt));
  for (const m of mons) {
    const evs = events.filter((e) => e.monitorId === m.id);
    let status = priorStatus.get(m.id) ?? evs[0]?.fromStatus ?? m.status;
    let cursor = Math.max(from, m.createdAt.getTime());
    const tl: Timeline & { name: string } = { down: [], up: [], name: m.name };
    const push = (s: string, a: number, b: number) => {
      if (b <= a) return;
      if (s === 'down') tl.down.push([a, b]);
      else if (s === 'up' || s === 'degraded') tl.up.push([a, b]);
    };
    for (const e of evs) {
      const t = e.createdAt.getTime();
      if (t > cursor) {
        push(status, cursor, t);
        cursor = t;
      }
      status = e.toStatus;
    }
    push(status, cursor, to);
    out.set(m.id, tl);
  }
  return out;
}

/** Good slices / known slices: a slice is bad when the monitors were down during it (any or all of them). */
async function monitorSlicePoints(ctx: Ctx, def: SliDefinition, from: number, to: number, res: number): Promise<SourceOutput> {
  const spec = def.sli.monitorSlice ?? { sliceMinutes: 1, mode: 'any' };
  const slice = (spec.sliceMinutes === 5 ? 5 : 1) * MINUTE;
  const ids = def.monitorIds ?? [];
  const start = floorTo(from, slice);
  const timelines = await monitorTimelines(ctx, ids, start, to);
  const sink = new PointSink();
  const bucketOf = (s: number) => (res <= MINUTE ? s : floorTo(s, res));
  const evaluate = (grp: string, list: Timeline[], mode: 'any' | 'all') => {
    const down = mergeIntervals(list.flatMap((t) => t.down));
    const up = mergeIntervals(list.flatMap((t) => t.up));
    const bad = new Overlap(mode === 'all' ? subtractIntervals(down, up) : down);
    const known = new Overlap(mergeIntervals([...down, ...up]));
    for (let s = start; s < to; s += slice) {
      const e = s + slice;
      const isBad = bad.test(s, e);
      if (!isBad && !known.test(s, e)) continue;
      if (s < from) continue;
      sink.add(grp, bucketOf(s), isBad ? 0 : 1, 1);
    }
  };
  evaluate('', [...timelines.values()], spec.mode === 'all' ? 'all' : 'any');
  if (sortedGroupBy(def).includes('monitor')) for (const [id, tl] of timelines) evaluate(`monitor:${id}`, [tl], 'any');
  const labels: Record<string, string> = {};
  for (const [id, tl] of timelines) labels[`monitor:${id}`] = tl.name;
  return { points: sink.list(groupLimitOf(def)), labels, warnings: [] };
}

// ---------------------------------------------------------------- telemetry series

interface SeriesSet {
  series: { key: string; points: Point[] }[];
  /** Bucket size of the returned points (metrics may come back coarser than asked). */
  step: number;
  warnings: string[];
}

function mapQueryNodes(e: MetricExpr, fn: (q: MetricQueryNode) => MetricQueryNode): MetricExpr {
  switch (e.type) {
    case 'query':
      return fn(e);
    case 'neg':
      return { ...e, arg: mapQueryNodes(e.arg, fn) };
    case 'binary':
      return { ...e, left: mapQueryNodes(e.left, fn), right: mapQueryNodes(e.right, fn) };
    case 'call':
      return { ...e, arg: mapQueryNodes(e.arg, fn) };
    default:
      return e;
  }
}

/**
 * Rewrites a metric expression for an SLI: grouped SLOs add their group-by to every query, and
 * count queries read counts per bucket (`.as_count()`, so per-second rates sum correctly).
 */
export function sliMetricExpression(text: string, opts: { groupBy?: string[]; counts?: boolean }): string {
  const parsed = tryParseMetricExpression(text);
  if (!parsed.ok) throw Object.assign(new Error(`Metric query: ${parsed.error}`), { statusCode: 400 });
  const by = opts.groupBy ?? [];
  if (!by.length && !opts.counts) return text;
  return formatMetricExpr(
    mapQueryNodes(parsed.expr, (q) => ({
      ...q,
      by: by.length ? [...new Set([...q.by, ...by])] : q.by,
      as: opts.counts && q.as === null ? 'count' : q.as,
    })),
  );
}

/** Points spacing of the returned series (the smallest gap), at least `step`. */
function spacingOf(series: { points: Point[] }[], step: number): number {
  let gap = Infinity;
  for (const s of series)
    for (let i = 1; i < s.points.length; i++) {
      const d = s.points[i]![0] - s.points[i - 1]![0];
      if (d > 0 && d < gap) gap = d;
    }
  return Number.isFinite(gap) ? Math.max(step, gap) : step;
}

type SeriesOptions = { groupBy: string[]; limit: number; counts: boolean; measure?: Measure };

/** Steps per query: stores coarsen longer series (metrics past 1500 points), which would blur slices. */
const MAX_QUERY_STEPS = 1440;

/** Series of [from, to) at `step` (from aligned to it), queried in parts of at most MAX_QUERY_STEPS steps. */
async function querySeries(ctx: Ctx, q: SliQuery, range: { from: number; to: number; step: number }, opts: SeriesOptions): Promise<SeriesSet> {
  const span = MAX_QUERY_STEPS * range.step;
  if (range.to - range.from <= span) return querySeriesPart(ctx, q, range, opts);
  const merged = new Map<string, Point[]>();
  const warnings = new Set<string>();
  let step = Infinity;
  // the query grids are half-open and aligned, so consecutive parts never share a bucket
  for (let from = range.from; from < range.to; from += span) {
    const part = await querySeriesPart(ctx, q, { from, to: Math.min(range.to, from + span), step: range.step }, opts);
    for (const s of part.series) {
      const list = merged.get(s.key);
      if (list) list.push(...s.points);
      else merged.set(s.key, [...s.points]);
    }
    for (const w of part.warnings) warnings.add(w);
    if (part.series.length) step = Math.min(step, part.step);
  }
  return { series: [...merged].map(([key, points]) => ({ key, points })), step: Number.isFinite(step) ? step : range.step, warnings: [...warnings] };
}

async function querySeriesPart(ctx: Ctx, q: SliQuery, range: { from: number; to: number; step: number }, opts: SeriesOptions): Promise<SeriesSet> {
  if (q.source === 'rum') return rumSeries(ctx, q.query, range, opts);
  const tq: TelemetryQuery =
    q.source === 'metrics'
      ? { source: 'metrics', query: sliMetricExpression(q.query, { groupBy: opts.groupBy, counts: opts.counts }), limit: opts.limit }
      : {
          source: q.source,
          query: q.query,
          ...(opts.groupBy.length ? { groupBy: opts.groupBy } : {}),
          measure: opts.measure ?? { agg: 'count' },
          ...(q.source === 'spans' && q.entryOnly ? { entryOnly: true } : {}),
          limit: Math.min(opts.limit, 100),
        };
  const res = await runTelemetryQuery(ctx, tq, { from: range.from, to: range.to, step: range.step, maxPoints: Math.ceil((range.to - range.from) / range.step) + 1 });
  const series = res.series.map((s) => ({ key: groupKey(s.group), points: s.points }));
  return { series, step: spacingOf(series, res.step), warnings: res.warnings };
}

/** Sums every series into one map (ts → value); used for the whole-SLO numbers. */
function sumSeries(set: SeriesSet): Map<number, number | null> {
  const out = new Map<number, number | null>();
  for (const s of set.series)
    for (const [t, v] of s.points) {
      if (v === null || !Number.isFinite(v)) {
        if (!out.has(t)) out.set(t, null);
        continue;
      }
      out.set(t, (out.get(t) ?? 0) + v);
    }
  return out;
}

function seriesMaps(set: SeriesSet): Map<string, Map<number, number | null>> {
  const out = new Map<string, Map<number, number | null>>();
  for (const s of set.series) out.set(s.key, new Map(s.points));
  return out;
}

// ---------------------------------------------------------------- ratio

async function ratioPoints(ctx: Ctx, def: SliDefinition, from: number, to: number, res: number): Promise<SourceOutput> {
  const r = def.sli.ratio;
  if (!r) return { points: [], labels: {}, warnings: ['The SLO has no good / valid queries'] };
  const by = sortedGroupBy(def);
  const limit = groupLimitOf(def);
  const range = { from, to, step: res };
  const runs = await Promise.all([
    querySeries(ctx, r.numerator, range, { groupBy: [], limit, counts: true }),
    querySeries(ctx, r.total, range, { groupBy: [], limit, counts: true }),
    ...(by.length
      ? [querySeries(ctx, r.numerator, range, { groupBy: by, limit, counts: true }), querySeries(ctx, r.total, range, { groupBy: by, limit, counts: true })]
      : []),
  ]);
  const sink = new PointSink();
  const add = (grp: string, num: Map<number, number | null>, tot: Map<number, number | null>) => {
    for (const [t, v] of tot) {
      const total = v ?? 0;
      if (!(total > 0) || t < from) continue;
      const x = Math.max(0, num.get(t) ?? 0);
      const good = r.mode === 'bad' ? Math.max(0, total - x) : Math.min(total, x);
      sink.add(grp, floorTo(t, res), good, total);
    }
  };
  add('', sumSeries(runs[0]!), sumSeries(runs[1]!));
  if (by.length) {
    const nums = seriesMaps(runs[2]!);
    for (const [key, tot] of seriesMaps(runs[3]!)) if (key !== '*') add(key, nums.get(key) ?? new Map(), tot);
  }
  return { points: sink.list(limit), labels: {}, warnings: [...new Set(runs.flatMap((x) => x.warnings))] };
}

// ---------------------------------------------------------------- time slices

export function sliceGood(v: number, op: SliceOp, threshold: number): boolean {
  switch (op) {
    case '<':
      return v < threshold;
    case '<=':
      return v <= threshold;
    case '>':
      return v > threshold;
    default:
      return v >= threshold;
  }
}

async function timeSlicePoints(ctx: Ctx, def: SliDefinition, from: number, to: number, res: number): Promise<SourceOutput> {
  const spec = def.sli.timeSlice;
  if (!spec) return { points: [], labels: {}, warnings: ['The SLO has no time-slice query'] };
  const slice = (spec.sliceMinutes === 5 ? 5 : 1) * MINUTE;
  const by = sortedGroupBy(def);
  const limit = groupLimitOf(def);
  const start = floorTo(from, slice);
  const range = { from: start, to, step: slice };
  const opts = { limit, counts: false, ...(spec.query.measure ? { measure: spec.query.measure } : {}) };
  const runs = await Promise.all([
    querySeries(ctx, spec.query, range, { ...opts, groupBy: [] }),
    ...(by.length ? [querySeries(ctx, spec.query, range, { ...opts, groupBy: by })] : []),
  ]);
  const sink = new PointSink();
  const evaluate = (grp: string, values: Map<number, number | null>, step: number, fillGaps: boolean) => {
    const weight = Math.max(1, Math.round(step / slice));
    const grid = floorTo(start, step);
    for (let s = grid; s < to; s += step) {
      if (s < from) continue;
      const v = values.get(s);
      const has = v !== null && v !== undefined && Number.isFinite(v);
      if (!has && !fillGaps && !values.has(s)) continue;
      let good: boolean;
      if (has) good = sliceGood(v, spec.op, spec.threshold);
      else if (spec.noData === 'skip') continue;
      else good = spec.noData === 'good';
      sink.add(grp, res <= MINUTE ? s : floorTo(s, res), good ? weight : 0, weight);
    }
  };
  // the whole SLO walks every slice (so "no data counts as bad" works without any series)
  if (runs[0]!.series.length > 1) {
    // an expression returning several series: a slice is good only when every series meets the condition
    const maps = seriesMaps(runs[0]!);
    const merged = new Map<number, number | null>();
    for (const m of maps.values())
      for (const [t, v] of m) {
        if (v === null || !Number.isFinite(v)) {
          if (!merged.has(t)) merged.set(t, null);
          continue;
        }
        const cur = merged.get(t);
        const worse = cur === null || cur === undefined ? v : sliceGood(v, spec.op, spec.threshold) ? cur : v;
        merged.set(t, worse);
      }
    evaluate('', merged, runs[0]!.step, true);
  } else evaluate('', new Map(runs[0]!.series[0]?.points ?? []), runs[0]!.step, true);
  if (by.length) for (const [key, values] of seriesMaps(runs[1]!)) if (key !== '*') evaluate(key, values, runs[1]!.step, false);
  return { points: sink.list(limit), labels: {}, warnings: [...new Set(runs.flatMap((x) => x.warnings))] };
}

// ---------------------------------------------------------------- RUM page views

const text = (s: SQL, lowercase = false): SqlSearchField => ({ sql: s, type: 'text', ...(lowercase ? { lowercase } : {}) });
const duration = (s: SQL): SqlSearchField => ({ sql: s, type: 'duration_ms' });

const RUM_MEASURE_COLUMNS: Record<string, SQL> = {
  '@lcp': sql`${rumEvents.lcpMs}`,
  '@fcp': sql`${rumEvents.fcpMs}`,
  '@inp': sql`${rumEvents.inpMs}`,
  '@ttfb': sql`${rumEvents.ttfbMs}`,
  '@cls': sql`${rumEvents.cls}`,
  '@loading_time': sql`${rumEvents.loadingTimeMs}`,
  '@duration': sql`${rumEvents.durationMs}`,
};

const RUM_GROUP_COLUMNS: Record<(typeof RUM_SLI_FIELDS)[number], SQL> = {
  service: sql`${rumApps.service}`,
  app: sql`${rumApps.name}`,
  env: sql`coalesce(${rumEvents.env}, ${rumApps.env})`,
  version: sql`${rumEvents.version}`,
  route: sql`${rumEvents.route}`,
  path: sql`${rumEvents.path}`,
  host: sql`${rumEvents.host}`,
  country: sql`${rumEvents.country}`,
  device: sql`${rumEvents.device}`,
  browser: sql`${rumEvents.browser}`,
  os: sql`${rumEvents.os}`,
  kind: sql`${rumEvents.kind}`,
};

/** Page-view fields usable in RUM SLI searches ("service:shop route:/checkout @lcp:<2500"). */
export const RUM_SLI_SEARCH: SqlSearchSchema = {
  fields: {
    ...Object.fromEntries(Object.entries(RUM_GROUP_COLUMNS).map(([k, v]) => [k, text(v)])),
    url: text(sql`${rumEvents.url}`),
    name: text(sql`${rumEvents.name}`),
    status: { sql: sql`${rumEvents.status}`, type: 'number' },
    synthetic: { sql: sql`${rumEvents.synthetic}`, type: 'boolean' },
    ...Object.fromEntries(
      Object.entries(RUM_MEASURE_COLUMNS).flatMap(([k, v]) => {
        const f: SqlSearchField = k === '@cls' ? { sql: v, type: 'number' } : duration(v);
        return [
          [k, f],
          [k.slice(1), f],
        ];
      }),
    ),
  },
  attributes: [sql`${rumEvents.attributes}`],
  text: { columns: [sql`${rumEvents.name}`, sql`${rumEvents.url}`] },
};

function rumMeasureSql(measure: Measure | undefined): SQL {
  if (!measure || measure.agg === 'count') return sql`count(*)::float8`;
  const col = RUM_MEASURE_COLUMNS[measure.field ?? '@loading_time'];
  if (!col) throw Object.assign(new Error(`RUM measure field must be one of ${Object.keys(RUM_MEASURE_COLUMNS).join(', ')}`), { statusCode: 400 });
  const pct: Record<string, number> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };
  if (pct[measure.agg] !== undefined) return sql`(percentile_cont(${sql.raw(String(pct[measure.agg]))}) within group (order by ${col}))::float8`;
  if (measure.agg === 'avg' || measure.agg === 'min' || measure.agg === 'max' || measure.agg === 'sum') return sql`${sql.raw(measure.agg)}(${col})::float8`;
  throw Object.assign(new Error(`RUM SLIs support count, avg, min, max, sum and percentiles, not ${measure.agg}`), { statusCode: 400 });
}

async function rumSeries(
  ctx: Ctx,
  search: string,
  range: { from: number; to: number; step: number },
  opts: { groupBy: string[]; limit: number; measure?: Measure },
): Promise<SeriesSet> {
  const node = parseSearch(search);
  const cond = compileSearchSql(node, RUM_SLI_SEARCH);
  const fields = opts.groupBy.filter((g): g is keyof typeof RUM_GROUP_COLUMNS => g in RUM_GROUP_COLUMNS);
  const warnings = opts.groupBy.length !== fields.length ? [`RUM SLIs group by ${RUM_SLI_FIELDS.join(', ')}`] : [];
  const bucket = sql.raw(`(floor(extract(epoch from "rum_events"."ts") / ${range.step / 1000}) * ${range.step})::float8`);
  const grp = fields.length ? sql.join(fields.map((f) => sql`${`${f}:`}::text || coalesce(${RUM_GROUP_COLUMNS[f]}, '')`), sql` || ',' || `) : sql`'*'::text`;
  const list = await ctx.db
    .select({ t: sql<number>`${bucket}`, g: sql<string>`${grp}`, v: rumMeasureSql(opts.measure) })
    .from(rumEvents)
    .innerJoin(rumApps, sql`${rumApps.id} = ${rumEvents.appId}`)
    .where(and(sql`${rumEvents.type} = 'view'`, gte(rumEvents.ts, new Date(range.from)), lt(rumEvents.ts, new Date(range.to)), cond))
    .groupBy(sql`1`, sql`2`);
  const byKey = new Map<string, Point[]>();
  const volume = new Map<string, number>();
  for (const r of list) {
    const key = String(r.g);
    const v = r.v === null || r.v === undefined ? null : n(r.v);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push([n(r.t), v]);
    volume.set(key, (volume.get(key) ?? 0) + 1);
  }
  const keys = [...byKey.keys()].sort((a, b) => (volume.get(b) ?? 0) - (volume.get(a) ?? 0)).slice(0, opts.limit);
  return { series: keys.map((key) => ({ key, points: byKey.get(key)!.sort((a, b) => a[0] - b[0]) })), step: range.step, warnings };
}

// ---------------------------------------------------------------- validation

/** Checks a query of an SLI; returns an error message or null. */
export function sliQueryError(q: SliQuery | undefined, label: string, needsMeasure: boolean): string | null {
  if (!q || typeof q.query !== 'string') return `${label}: enter a query`;
  if (q.source === 'metrics') {
    if (!q.query.trim()) return `${label}: enter a metric query`;
    const parsed = tryParseMetricExpression(q.query);
    return parsed.ok ? null : `${label}: ${parsed.error}`;
  }
  const parsed = tryParseSearch(q.query);
  if (parsed.error) return `${label}: ${parsed.error.message}`;
  if (q.measure) {
    if (!(MEASURE_AGGS as readonly string[]).includes(q.measure.agg)) return `${label}: unknown aggregation ${q.measure.agg}`;
    if (q.measure.agg !== 'count' && q.measure.agg !== 'error_rate' && !q.measure.field) return `${label}: pick a field to aggregate`;
    if (q.source === 'rum' && q.measure.agg !== 'count' && !RUM_MEASURE_COLUMNS[q.measure.field ?? '']) return `${label}: RUM measures are ${Object.keys(RUM_MEASURE_COLUMNS).join(', ')}`;
  } else if (needsMeasure) return `${label}: pick what to measure per slice (for example p95 of @duration)`;
  return null;
}
