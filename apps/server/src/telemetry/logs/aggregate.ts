// Log analytics: measures (count, cardinality, sum/avg/min/max, percentiles) over matching logs,
// optionally grouped by up to three fields and bucketed into a timeseries. Used by the Analytics
// view, dashboards and log monitors.
import { sql, type SQL } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { LOG_GROUP_MISSING, LOG_LIMITS, type LogAggregateResponse, type LogAggregation, type LogMeasure, type LogSeries } from '../../shared/logs';
import { bucketMs, bucketSql, bucketStarts, checkFieldName, clampRange, logFieldExpr, logWhere, parseLogQuery, pickStep } from './fields';
import { rows } from './sqlrows';

/** The Analytics measures plus error_rate: the percentage of logs with status error or critical. */
export type AggregateMeasure = LogMeasure | { agg: 'error_rate'; field?: string };

/** Hard cap for callers that raise `maxBuckets` (the query seam allows up to 1,500 points). */
const MAX_BUCKETS_CAP = 2000;

export interface AggregateLogsOptions {
  /** Search query ('' or '*' for every log). */
  query?: string | null;
  /** Epoch ms, inclusive. */
  from: number;
  /** Epoch ms, exclusive. */
  to: number;
  /** Bucket size (ms) for a timeseries; omit for one point per group covering the whole range. */
  step?: number | null;
  /** Up to 3 fields: reserved fields ("service"), tags ("team") or attributes ("@http.method"). */
  groupBy?: string[];
  /** Default: count of logs. */
  measure?: AggregateMeasure;
  /** Top groups by value (default 10, max 100). */
  limit?: number;
  /** Most buckets allowed before the step is raised (default LOG_LIMITS.maxHistogramBuckets). */
  maxBuckets?: number;
}

const PERCENTILES: Partial<Record<LogAggregation, number>> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };

/** Count-like measures are 0 (not missing) in buckets without logs. */
const zeroFilled = (agg: LogAggregation | 'error_rate') => agg === 'count' || agg === 'cardinality' || agg === 'sum';

function measureParts(measure: AggregateMeasure): { value: SQL; agg: SQL } {
  if (measure.agg === 'error_rate') return { value: sql`case when ${logs.status} in ('error', 'critical') then 100.0 else 0.0 end`, agg: sql`avg(m)` };
  const field = measure.field?.trim();
  if (measure.agg === 'count' && !field) return { value: sql`1`, agg: sql`count(*)` };
  if (!field) throw badRequest(`The ${measure.agg} measure needs a field`);
  const problem = checkFieldName(field);
  if (problem) throw badRequest(problem);
  const expr = logFieldExpr(field);
  switch (measure.agg) {
    case 'count':
      return { value: expr.text, agg: sql`count(m)` };
    case 'cardinality':
      return { value: expr.text, agg: sql`count(distinct m)` };
    case 'sum':
      return { value: expr.number, agg: sql`sum(m)` };
    case 'avg':
      return { value: expr.number, agg: sql`avg(m)` };
    case 'min':
      return { value: expr.number, agg: sql`min(m)` };
    case 'max':
      return { value: expr.number, agg: sql`max(m)` };
    default: {
      const p = PERCENTILES[measure.agg];
      if (p === undefined) throw badRequest(`Unknown aggregation ${String(measure.agg)}`);
      return { value: expr.number, agg: sql`percentile_cont(${sql.raw(String(p))}) within group (order by m)` };
    }
  }
}

const toNumber = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Timeseries or per-group values of a measure over matching logs. */
export async function aggregateLogs(ctx: Ctx, opts: AggregateLogsOptions): Promise<LogAggregateResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const measure: AggregateMeasure = opts.measure ?? { agg: 'count' };
  const { value, agg } = measureParts(measure);
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(opts.limit ?? 10)) || 10));
  const groupBy = [...new Set((opts.groupBy ?? []).map((g) => g.trim()).filter(Boolean))];
  if (groupBy.length > 3) throw badRequest('Group by at most 3 fields');
  for (const g of groupBy) {
    const problem = checkFieldName(g);
    if (problem) throw badRequest(problem);
  }
  const groups = groupBy.map((g) => logFieldExpr(g));
  const names = groups.map((_, i) => sql.raw(`g${i}`));
  const where = logWhere(node, range);
  const groupCols = groups.map((g, i) => sql`coalesce(${g.text}, ${LOG_GROUP_MISSING}::text) as ${names[i]!}`);
  const base = (extra: SQL[] = []) => sql.join([...extra, ...groupCols, sql`${value} as m`], sql`, `);
  // A measure over a field only considers logs that have it: groups without any value are left out.
  const valuedOnly = measure.agg !== 'error_rate' && Boolean(measure.field?.trim());

  const totalQuery = ctx.db.execute(sql`select (${agg})::float8 as value from (select ${value} as m from ${logs} where ${where}) s`);
  let top: Array<{ group: Record<string, string>; key: string[]; value: number | null }> = [];
  if (groups.length > 0) {
    const res = await ctx.db.execute(sql`
      select ${sql.join(names, sql`, `)}, (${agg})::float8 as value
      from (select ${base()} from ${logs} where ${where}) s
      ${valuedOnly ? sql`where m is not null` : sql``}
      group by ${sql.join(names, sql`, `)}
      order by value desc nulls last, ${sql.join(names, sql`, `)}
      limit ${limit}`);
    top = rows<Record<string, unknown>>(res).map((r) => {
      const key = groups.map((_, i) => String(r[`g${i}`] ?? LOG_GROUP_MISSING));
      return { key, group: Object.fromEntries(groups.map((g, i) => [g.field, key[i]!])), value: toNumber(r.value) };
    });
  }
  const total = toNumber(rows<{ value: unknown }>(await totalQuery)[0]?.value);
  if (groups.length === 0) top = [{ key: [], group: {}, value: total ?? (zeroFilled(measure.agg) ? 0 : null) }];

  const fill = zeroFilled(measure.agg) ? 0 : null;
  if (!opts.step) {
    const series: LogSeries[] = top.map((t) => ({ group: t.group, points: [[range.from, t.value ?? fill]], value: t.value ?? fill }));
    return { series, step: null, total: total ?? fill };
  }

  const step = pickStep(range, opts.step, undefined, Math.min(MAX_BUCKETS_CAP, opts.maxBuckets ?? LOG_LIMITS.maxHistogramBuckets));
  const buckets = bucketStarts(range, step);
  const index = new Map(buckets.map((t, i) => [t, i]));
  const byKey = new Map<string, Array<number | null>>(top.map((t) => [JSON.stringify(t.key), new Array<number | null>(buckets.length).fill(fill)]));
  if (top.length > 0) {
    const filters: SQL[] = valuedOnly ? [sql`m is not null`] : [];
    if (groups.length === 1) filters.push(sql`g0 in (${sql.join(top.map((t) => sql`${t.key[0]!}`), sql`, `)})`);
    else if (groups.length > 1) {
      const tuples = top.map((t) => sql`(${sql.join(t.key.map((k) => sql`${k}`), sql`, `)})`);
      filters.push(sql`(${sql.join(names, sql`, `)}) in (${sql.join(tuples, sql`, `)})`);
    }
    const only = filters.length ? sql`where ${sql.join(filters, sql` and `)}` : sql``;
    const res = await ctx.db.execute(sql`
      select ${bucketMs(sql`s.b`)} as b${groups.length ? sql`, ${sql.join(names, sql`, `)}` : sql``}, (${agg})::float8 as value
      from (select ${base([sql`${bucketSql(step)} as b`])} from ${logs} where ${where}) s
      ${only}
      group by s.b${groups.length ? sql`, ${sql.join(names, sql`, `)}` : sql``}`);
    for (const r of rows<Record<string, unknown>>(res)) {
      const i = index.get(Number(r.b));
      if (i === undefined) continue;
      const key = JSON.stringify(groups.map((_, g) => String(r[`g${g}`] ?? LOG_GROUP_MISSING)));
      const arr = byKey.get(key);
      if (arr) arr[i] = toNumber(r.value) ?? fill;
    }
  }
  const series: LogSeries[] = top.map((t) => {
    const values = byKey.get(JSON.stringify(t.key))!;
    return { group: t.group, points: buckets.map((b, i) => [b, values[i] ?? null]), value: t.value ?? fill };
  });
  return { series, step, total: total ?? fill };
}

/** A single value of a measure over every matching log (e.g. a log monitor's "count of errors in 5m"). */
export async function aggregateLogsTotal(ctx: Ctx, opts: Pick<AggregateLogsOptions, 'query' | 'from' | 'to' | 'measure'>): Promise<number | null> {
  const res = await aggregateLogs(ctx, { query: opts.query, from: opts.from, to: opts.to, measure: opts.measure });
  return res.total;
}
