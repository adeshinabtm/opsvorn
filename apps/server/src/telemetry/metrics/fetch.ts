// Reads one metric query ({metric}{filter} by {tags}) from the store onto a time grid: resolves the
// matching series, groups them and aggregates per bucket in SQL (time aggregation per series,
// then space aggregation per group).
import { sql, type SQL } from 'drizzle-orm';
import { isPercentileAggregator, percentileOf, type MetricQueryNode, type TagFilter } from '../../shared/metrics-query';
import { MAX_SCANNED_SERIES, ROLLUP_BUCKET_MS } from '../../shared/metrics';
import { globToLike } from '../../shared/search';
import type { MetricKind } from '../types';
import { idList, num, numOrNull, query, type MetricsDb } from './db';
import { sketchQuantiles, type SketchBins } from './sketch';

/** Bucket starts: start, start + step, … (n buckets). All values in ms. */
export interface Grid {
  start: number;
  step: number;
  n: number;
}

/** What the planner knows about the store when a request starts. */
export interface StorePlan {
  now: number;
  /** Oldest raw point still kept. */
  rawStart: number;
  /** Start of the oldest 5-minute window whose rollup is not up to date (null when none). */
  pendingStart: number | null;
}

export interface FetchedGroup {
  group: Record<string, string>;
  values: (number | null)[];
}

export interface FetchResult {
  groups: FetchedGroup[];
  resolution: 'raw' | 'rollup' | 'mixed';
  /** Number of series that matched (after the scan cap). */
  seriesCount: number;
}

export interface MetricInfo {
  type: MetricKind;
  unit: string | null;
  description: string | null;
  known: boolean;
}

const LOOKBACK_SLACK_MS = 15 * 60_000;
const MAX_GROUPS = 1000;
/** The most recent minutes are always read from raw points (their rollups may lag behind). */
const RAW_TAIL_MS = 10 * 60_000;

const SPACE_SQL = { avg: 'avg', sum: 'sum', min: 'min', max: 'max' } as const;

/** Time aggregation per series inside a bucket. */
type TimeAgg = 'avg' | 'sum' | 'min' | 'max' | 'count' | 'last';

export async function fetchQueryNode(
  ctx: MetricsDb,
  node: MetricQueryNode,
  info: MetricInfo,
  grid: Grid,
  shiftMs: number,
  plan: StorePlan,
  warnings: Set<string>,
): Promise<FetchResult> {
  const dataStart = grid.start + shiftMs;
  const dataEnd = grid.start + grid.n * grid.step + shiftMs;

  const series = await query<{ id: unknown; tags: Record<string, string> }>(
    ctx,
    sql`select id, tags from metric_series
        where name = ${node.metric} and last_seen_at >= ${new Date(dataStart - LOOKBACK_SLACK_MS)}
        ${node.filter ? sql`and ${filterSql(node.filter)}` : sql``}
        order by last_seen_at desc limit ${MAX_SCANNED_SERIES + 1}`,
  );
  if (series.length > MAX_SCANNED_SERIES) {
    series.length = MAX_SCANNED_SERIES;
    warnings.add(`${node.metric}: more than ${MAX_SCANNED_SERIES.toLocaleString('en-US')} series match; only the most recently active ones were read. Narrow the filter.`);
  }
  if (!series.length) return { groups: [], resolution: 'raw', seriesCount: 0 };

  // groups (in order of first appearance; series are sorted by recent activity)
  const gidOf = new Map<string, number>();
  const groups: Record<string, string>[] = [];
  const ids: number[] = [];
  const gids: number[] = [];
  let droppedGroups = 0;
  for (const s of series) {
    const group: Record<string, string> = {};
    for (const k of node.by) group[k] = s.tags?.[k] ?? 'N/A';
    const key = JSON.stringify(node.by.map((k) => group[k]));
    let gid = gidOf.get(key);
    if (gid === undefined) {
      if (groups.length >= MAX_GROUPS) {
        droppedGroups++;
        continue;
      }
      gid = groups.length;
      gidOf.set(key, gid);
      groups.push(group);
    }
    ids.push(num(s.id));
    gids.push(gid);
  }
  if (droppedGroups) warnings.add(`${node.metric}: more than ${MAX_GROUPS} groups; the rest were dropped. Group by fewer tags.`);

  const { source, resolution } = sourceSql(ids, grid, dataStart, dataEnd, plan, warnings, node.metric);
  const values = groups.map(() => new Array<number | null>(grid.n).fill(null));
  const bucket = bucketSql(dataStart, grid.step);
  const membership = sql`select * from unnest(string_to_array(${idList(ids)}, ',')::bigint[], string_to_array(${gids.join(',')}, ',')::int[]) as m(series_id, gid)`;
  const agg = node.aggregator;

  if (info.type === 'distribution') {
    const totals = await query<{ gid: unknown; b: unknown; c: unknown; s: unknown; mn: unknown; mx: unknown }>(
      ctx,
      sql`with m as (${membership}), src as (${source})
          select m.gid, ${bucket} as b, sum(src.count)::float8 as c, sum(src.sum) as s, min(src.min) as mn, max(src.max) as mx
          from src join m on m.series_id = src.series_id
          group by 1, 2`,
    );
    if (isPercentileAggregator(agg)) {
      const binsRows = await query<{ gid: unknown; b: unknown; k: string; n: unknown }>(
        ctx,
        sql`with m as (${membership}), src as (${source})
            select m.gid, ${bucket} as b, e.key as k, sum(e.value::float8) as n
            from src join m on m.series_id = src.series_id cross join lateral jsonb_each_text(src.bins) e
            where src.bins is not null
            group by 1, 2, 3`,
      );
      const sketches = new Map<string, SketchBins>();
      for (const r of binsRows) {
        const key = `${num(r.gid)}|${num(r.b)}`;
        let bins = sketches.get(key);
        if (!bins) sketches.set(key, (bins = {}));
        bins[r.k] = num(r.n);
      }
      const q = percentileOf(agg);
      let observed = 0;
      let sketched = 0;
      for (const r of totals) {
        const gid = num(r.gid);
        const b = num(r.b);
        if (b < 0 || b >= grid.n) continue;
        observed += num(r.c);
        const bins = sketches.get(`${gid}|${b}`);
        if (!bins) continue;
        let total = 0;
        for (const n of Object.values(bins)) total += n;
        sketched += total;
        values[gid]![b] = sketchQuantiles(bins, [q], numOrNull(r.mn), numOrNull(r.mx))[0] ?? null;
      }
      if (observed > 0 && sketched === 0) {
        warnings.add(`${node.metric}: percentiles need distribution samples sent with observations or histogram buckets; this metric only has summaries.`);
      } else if (observed > 0 && sketched < observed * 0.99) {
        warnings.add(`${node.metric}: ${Math.round((1 - sketched / observed) * 100)}% of observations were sent as summaries only; percentiles reflect the rest.`);
      }
    } else {
      const pick = agg ?? 'avg';
      for (const r of totals) {
        const b = num(r.b);
        if (b < 0 || b >= grid.n) continue;
        const c = num(r.c);
        const s = num(r.s);
        values[num(r.gid)]![b] =
          pick === 'sum' ? s : pick === 'min' ? numOrNull(r.mn) : pick === 'max' ? numOrNull(r.mx) : pick === 'count' ? c : c > 0 ? s / c : null;
      }
    }
  } else {
    const timeAgg: TimeAgg = node.rollup?.method ?? (info.type === 'count' ? 'sum' : 'avg');
    const space = agg ?? (info.type === 'count' ? 'sum' : 'avg');
    const tv = timeValueSql(timeAgg);
    const spaceExpr = isPercentileAggregator(space)
      ? sql`percentile_cont(${percentileOf(space)}::float8) within group (order by ${tv})`
      : space === 'count'
        ? sql`count(${tv})::float8`
        : sql`${sql.raw(SPACE_SQL[space as keyof typeof SPACE_SQL] ?? 'avg')}(${tv})`;
    const rows = await query<{ gid: unknown; b: unknown; v: unknown }>(
      ctx,
      sql`with m as (${membership}), src as (${source}),
          per as (
            select src.series_id, ${bucket} as b, sum(src.count)::float8 as c, sum(src.sum) as s, min(src.min) as mn, max(src.max) as mx
              ${timeAgg === 'last' ? sql`, (array_agg(src.last order by src.ts desc))[1] as l` : sql``}
            from src group by 1, 2
          )
          select m.gid, per.b, ${spaceExpr} as v
          from per join m on m.series_id = per.series_id
          group by 1, 2`,
    );
    for (const r of rows) {
      const b = num(r.b);
      if (b < 0 || b >= grid.n) continue;
      values[num(r.gid)]![b] = numOrNull(r.v);
    }
  }

  return { groups: groups.map((group, i) => ({ group, values: values[i]! })), resolution, seriesCount: ids.length };
}

function timeValueSql(t: TimeAgg): SQL {
  switch (t) {
    case 'avg':
      return sql`(per.s / nullif(per.c, 0))`;
    case 'sum':
      return sql`per.s`;
    case 'min':
      return sql`per.mn`;
    case 'max':
      return sql`per.mx`;
    case 'count':
      return sql`per.c`;
    case 'last':
      return sql`per.l`;
  }
}

/** Grid index of a row: floor((epoch(ts) − start) / step), including millisecond-exact monitor grids. */
function bucketSql(dataStartMs: number, stepMs: number): SQL {
  if (!Number.isSafeInteger(dataStartMs) || !Number.isSafeInteger(stepMs) || stepMs <= 0) throw new Error('invalid grid');
  const start = Math.floor(dataStartMs / 1000), offset = dataStartMs - start * 1000;
  return sql.raw(`floor(((date_part('epoch', src.ts) - ${start}) * 1000 - ${offset}) / ${stepMs})::int`);
}

/**
 * Raw points and/or 5-minute rollups covering [dataStart, dataEnd). Rollups serve everything
 * before the cutoff (steps of 5 minutes or more, or ranges older than raw retention); raw points
 * serve the rest, including windows whose rollups are still pending.
 */
function sourceSql(ids: number[], grid: Grid, dataStart: number, dataEnd: number, plan: StorePlan, warnings: Set<string>, metric: string) {
  const idArray = sql`string_to_array(${idList(ids)}, ',')::bigint[]`;
  const coarse = grid.step >= ROLLUP_BUCKET_MS && grid.step % ROLLUP_BUCKET_MS === 0;
  const useRollups = coarse || dataStart < plan.rawStart;
  let cutoff = dataStart;
  if (useRollups) {
    const floor5 = (t: number) => Math.floor(t / ROLLUP_BUCKET_MS) * ROLLUP_BUCKET_MS;
    let c = floor5(plan.now - RAW_TAIL_MS);
    if (plan.pendingStart !== null) c = Math.min(c, plan.pendingStart);
    c = Math.max(c, Math.ceil(plan.rawStart / ROLLUP_BUCKET_MS) * ROLLUP_BUCKET_MS);
    cutoff = Math.min(Math.max(c, dataStart), dataEnd);
    if (!coarse && cutoff > dataStart) warnings.add(`${metric}: data older than the raw retention comes from 5-minute rollups.`);
  }
  const cols = sql`series_id, ts, count, sum, min, max, last, bins`;
  const parts: SQL[] = [];
  if (cutoff > dataStart) {
    parts.push(sql`select ${cols} from metric_rollups where series_id = any(${idArray}) and ts >= ${new Date(dataStart)} and ts < ${new Date(cutoff)}`);
  }
  if (dataEnd > cutoff) {
    parts.push(sql`select ${cols} from metric_points where series_id = any(${idArray}) and ts >= ${new Date(cutoff)} and ts < ${new Date(dataEnd)}`);
  }
  const resolution: FetchResult['resolution'] = cutoff <= dataStart ? 'raw' : cutoff >= dataEnd ? 'rollup' : 'mixed';
  return { source: sql.join(parts, sql` union all `), resolution };
}

const GLOB = /[*?]/;

/** A tag filter as SQL over `metric_series.tags`. Leaves never yield NULL, so `not` includes series without the tag. */
export function filterSql(f: TagFilter): SQL {
  switch (f.type) {
    case 'and':
      return sql`(${sql.join(f.items.map(filterSql), sql` and `)})`;
    case 'or':
      return sql`(${sql.join(f.items.map(filterSql), sql` or `)})`;
    case 'not':
      return sql`not ${filterSql(f.item)}`;
    case 'tag':
      if (f.value === null) return sql`((tags ->> ${f.key}) is not null)`;
      return valueMatch(f.key, f.value);
    case 'in':
      if (!f.values.length) return sql`false`;
      if (f.values.some((v) => GLOB.test(v))) return sql`(${sql.join(f.values.map((v) => valueMatch(f.key, v)), sql` or `)})`;
      return sql`coalesce((tags ->> ${f.key}) in (${sql.join(
        f.values.map((v) => sql`${v}`),
        sql`, `,
      )}), false)`;
  }
}

function valueMatch(key: string, value: string): SQL {
  if (GLOB.test(value)) {
    if (/^\*+$/.test(value)) return sql`((tags ->> ${key}) is not null)`;
    return sql`coalesce((tags ->> ${key}) like ${globToLike(value)}, false)`;
  }
  return sql`coalesce((tags ->> ${key}) = ${value}, false)`;
}

/** The store plan for a request: retention boundary and pending rollup windows. */
export async function storePlan(ctx: MetricsDb, rawDays: number, now = Date.now()): Promise<StorePlan> {
  const [row] = await query<{ b: Date | string | null }>(ctx, sql`select min(bucket) as b from metric_rollup_queue`);
  return { now, rawStart: now - rawDays * 86_400_000, pendingStart: row?.b ? new Date(row.b).getTime() : null };
}
