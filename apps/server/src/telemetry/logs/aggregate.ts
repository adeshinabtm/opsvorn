// Log analytics: measures (count, cardinality, sum/avg/min/max, percentiles) over matching logs,
// optionally grouped by up to three fields and bucketed into a timeseries. Used by the Analytics
// view, dashboards and log monitors.
import { sql, type SQL } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { LOG_GROUP_MISSING, LOG_LIMITS, type LogAggregateResponse, type LogAggregation, type LogMeasure, type LogSeries } from '../../shared/logs';
import { chartRange, chartTopSeries, shareChartQuery } from '../chart-cache';
import { chartAttempt, chartGroupFilter, chartManyGroups, chartTempFileError } from '../chart-groups';
import { bucketMs, bucketSql, bucketStarts, checkFieldName, clampRange, logFieldExpr, logWhere, parseLogQuery, pickStep } from './fields';
import { rows } from './sqlrows';

/** The Analytics measures plus error_rate: the percentage of logs with status error or critical. */
export type AggregateMeasure = LogMeasure | { agg: 'error_rate'; field?: string };

/** Hard cap for callers that raise `maxBuckets` (the query seam allows up to 1,500 points). */
const MAX_BUCKETS_CAP = 2000;
const LOW_GROUPS = new Set(['service', 'status', 'env', 'source']);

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
  /** Monitor evaluations bypass chart sharing and range rounding. */
  fresh?: boolean;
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

type Group = { field: string; text: SQL };
type Row = Record<string, unknown> & { kind: number; value: unknown; b?: unknown };

const field = (i: number) => sql.raw(`g${i}`);
const dim = (i: number) => sql`c.${field(i)}`;
const list = (items: SQL[]) => sql.join(items, sql`, `);

/** Mergeable states for a single raw scan: n is the weight of v (for an average), or the count. */
function states(measure: AggregateMeasure): { n: SQL; v: SQL; cell: SQL; total: SQL } | null {
  switch (measure.agg) {
    case 'count': {
      const count = measure.field?.trim() ? sql`count(m)` : sql`count(*)`;
      return { n: count, v: count, cell: sql`c.v`, total: sql`coalesce(sum(c.v), 0)` };
    }
    case 'sum':
      return { n: sql`count(m)`, v: sql`sum(m)`, cell: sql`c.v`, total: sql`sum(c.v)` };
    case 'avg':
    case 'error_rate':
      return { n: sql`count(m)`, v: sql`sum(m)`, cell: sql`c.v / nullif(c.n, 0)`, total: sql`sum(c.v) / nullif(sum(c.n), 0)` };
    case 'min':
      return { n: sql`count(m)`, v: sql`min(m)`, cell: sql`c.v`, total: sql`min(c.v)` };
    case 'max':
      return { n: sql`count(m)`, v: sql`max(m)`, cell: sql`c.v`, total: sql`max(c.v)` };
    default:
      return null;
  }
}

/** A single raw scan; for mergeable measures the bucket/group cells also supply top groups and total. */
function aggregateSql(opts: {
  groups: Group[];
  limit: number;
  step: number | null;
  where: SQL;
  value: SQL;
  agg: SQL;
  measure: AggregateMeasure;
}): SQL {
  const { groups, limit, step, where, value, agg, measure } = opts;
  const names = groups.map((_, i) => field(i));
  const cols = groups.map((_, i) => dim(i));
  const groupCols = groups.map((g, i) => sql`coalesce(${g.text}, ${LOG_GROUP_MISSING}::text) as ${field(i)}`);
  const bucket = step ? bucketSql(step) : sql`timestamptz 'epoch'`;
  const base = sql`(select ${list([...groupCols, sql`${bucket} as b`, sql`${value} as m`])} from ${logs} where ${where}) s`;
  // Every field aggregation ignores nulls in the global total; grouped queries also omit groups
  // with no measured values. error_rate is a value for every matching log, even when a field is set.
  const valuedOnly = measure.agg !== 'error_rate' && Boolean(measure.field?.trim());
  const only = valuedOnly ? sql`where s.m is not null` : sql``;
  const selected = groups.length ? sql`${list(names)}, ` : sql``;
  const nullGroups = groups.length ? sql`${list(groups.map((_, i) => sql`null::text as ${field(i)}`))}, ` : sql``;
  const topWhere = groups.length ? sql`exists (select 1 from top t where ${sql.join(groups.map((_, i) => sql`c.${field(i)} = t.${field(i)}`), sql` and `)})` : sql`true`;
  const order = sql`order by kind, value desc nulls last${groups.length ? sql`, ${list(names)}` : sql``}, b`;

  const state = states(measure);
  if (state) {
    const cgroups = groups.map((_, i) => sql`s.${field(i)}`);
    const cells = sql`
      select ${groups.length ? sql`${list(cgroups)}, ` : sql``}${bucketMs(sql`s.b`)} as b, (${state.n})::float8 as n, (${state.v})::float8 as v
      from ${base} ${only} group by ${list([...cgroups, sql`s.b`])}`;
    const totals = sql`
      select ${groups.length ? sql`${list(cols)}, grouping(${cols[0]}) as overall, ` : sql`1::int as overall, `}
        (${state.total})::float8 as value
      from cells c${groups.length ? sql` group by grouping sets ((${list(cols)}), ())` : sql``}`;
    const top = groups.length ? sql`, top as (
      select ${list(names)}, value from totals where overall = 0 order by value desc nulls last, ${list(names)} limit ${limit}
    )` : sql``;
    const parts = [sql`select 0::int as kind, ${nullGroups}null::float8 as b, value from totals where overall = 1`];
    if (groups.length) parts.push(sql`select 1::int as kind, ${selected}null::float8 as b, value from top`);
    if (step) parts.push(sql`select 2::int as kind, ${selected}c.b, (${state.cell})::float8 as value from cells c where ${topWhere}`);
    return sql`with cells as materialized (${cells}), totals as (${totals})${top} select * from (${sql.join(parts, sql` union all `)}) r ${order}`;
  }

  // Exact percentiles and distinct counts cannot be merged from per-bucket values. Grouping sets
  // computes each required grouping from the same raw scan; only top groups' buckets leave SQL.
  if (!groups.length && !step) return sql`select 0::int as kind, null::float8 as b, (${agg})::float8 as value from ${base} ${only}`;
  const d = groups.map((_, i) => sql`s.${field(i)}`);
  const b = sql`s.b`;
  const sets = [
    ...(groups.length ? [sql`(${list(d)})`] : []),
    ...(step ? [sql`(${list([...d, b])})`] : []),
    sql`()`,
  ];
  const kind = groups.length
    ? step ? sql`case when grouping(${d[0]}) = 1 then 0 when grouping(${b}) = 1 then 1 else 2 end`
      : sql`case when grouping(${d[0]}) = 1 then 0 else 1 end`
    : sql`case when grouping(${b}) = 1 then 0 else 2 end`;
  const grouped = sql`
    select ${groups.length ? sql`${list(d)}, ` : sql``}${step ? sql`${bucketMs(b)} as b, ` : sql`null::float8 as b, `}
      ${kind} as kind, (${agg})::float8 as value
    from ${base} ${only} group by grouping sets (${list(sets)})`;
  const top = groups.length ? sql`, top as (
    select ${list(names)} from grouped where kind = 1 order by value desc nulls last, ${list(names)} limit ${limit}
  )` : sql``;
  return sql`with grouped as materialized (${grouped})${top}
    select * from grouped c where ${groups.length ? sql`kind = 0 or ${topWhere}` : sql`true`} ${order}`;
}

/** Timeseries or per-group values of a measure over matching logs. */
export async function aggregateLogs(ctx: Ctx, opts: AggregateLogsOptions): Promise<LogAggregateResponse> {
  const node = parseLogQuery(opts.query);
  const rounded = opts.fresh ? { from: opts.from, to: opts.to } : chartRange(opts.from, opts.to);
  const range = clampRange(rounded.from, rounded.to);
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
  const step = opts.step ? pickStep(range, opts.step, undefined, Math.min(MAX_BUCKETS_CAP, opts.maxBuckets ?? LOG_LIMITS.maxHistogramBuckets)) : null;
  const fieldName = measure.agg === 'error_rate' ? null : measure.field?.trim() ? logFieldExpr(measure.field).field : null;
  const run = async () => {
    const fill = zeroFilled(measure.agg) ? 0 : null;
    const where = logWhere(node, range);
    const groupExprs = groups.map((g) => sql`coalesce(${g.text}, ${LOG_GROUP_MISSING}::text)`);
    const read = async (c: Ctx, where: SQL, step: number | null) => rows<Row>(await c.db.execute(aggregateSql({ groups, limit, step, where, value, agg, measure })));
    const twoScans = async (): Promise<Row[]> => {
      const top = await read(ctx, where, null);
      const keys = top.filter((r) => Number(r.kind) === 1).map((r) => groups.map((_, i) => String(r[`g${i}`] ?? LOG_GROUP_MISSING)));
      if (!keys.length || !step) return top;
      const buckets = await read(ctx, sql`${where} and ${chartGroupFilter(groupExprs, keys)}`, step);
      return [...top, ...buckets.filter((r) => Number(r.kind) === 2)];
    };
    let data: Row[];
    if (step && groups.length) {
      const many = await chartManyGroups(ctx, { table: sql`${logs}`, where, range: logWhere({ type: 'all' }, range), time: sql`${logs.ts}`, tie: sql`${logs.id}`, groups: groupExprs, known: groups.length === 1 && LOW_GROUPS.has(groups[0]!.field) });
      if (many) data = await twoScans();
      else {
        try { data = await chartAttempt(ctx, (c) => read(c, where, step)); }
        catch (err) { if (!chartTempFileError(err)) throw err; data = await twoScans(); }
      }
    } else data = await read(ctx, where, step);
    let total: number | null = null;
    const top: Array<{ group: Record<string, string>; key: string; value: number | null }> = [];
    const buckets = step ? bucketStarts(range, step) : [range.from];
    const index = new Map(buckets.map((t, i) => [t, i]));
    const byKey = new Map<string, Array<number | null>>();
    const keyOf = (r: Row) => JSON.stringify(groups.map((_, i) => String(r[`g${i}`] ?? LOG_GROUP_MISSING)));
    for (const r of data) {
      const kind = Number(r.kind);
      if (kind === 0) total = toNumber(r.value);
      else if (kind === 1) {
        const key = keyOf(r);
        const group = Object.fromEntries(groups.map((g, i) => [g.field, String(r[`g${i}`] ?? LOG_GROUP_MISSING)]));
        top.push({ key, group, value: toNumber(r.value) });
        byKey.set(key, new Array<number | null>(buckets.length).fill(fill));
      } else if (kind === 2) {
        const key = keyOf(r);
        let points = byKey.get(key);
        if (!points) byKey.set(key, (points = new Array<number | null>(buckets.length).fill(fill)));
        const i = index.get(Number(r.b));
        if (i !== undefined) points[i] = toNumber(r.value) ?? fill;
      }
    }
    if (!groups.length) top.push({ key: '[]', group: {}, value: total });
    const series: LogSeries[] = top.map((t) => {
      const values = byKey.get(t.key);
      const value = t.value ?? fill;
      return { group: t.group, points: step ? buckets.map((b, i) => [b, values?.[i] ?? fill]) : [[range.from, value]], value };
    });
    return { series, step, total: total ?? fill };
  };
  const result = opts.fresh ? run() : shareChartQuery(ctx, 'logs', [node, range, step, groups.map((g) => g.field), measure.agg, fieldName, groups.length ? limit : null], run);
  if (step) return result;
  return result.then((res) => ({ ...res, series: chartTopSeries(res.series, clampRange(opts.from, opts.to).from) }));
}

/** A single value of a measure over every matching log (e.g. a log monitor's "count of errors in 5m"). */
export async function aggregateLogsTotal(ctx: Ctx, opts: Pick<AggregateLogsOptions, 'query' | 'from' | 'to' | 'measure' | 'fresh'>): Promise<number | null> {
  const res = await aggregateLogs(ctx, { query: opts.query, from: opts.from, to: opts.to, measure: opts.measure, fresh: opts.fresh });
  return res.total;
}
