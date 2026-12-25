// Cost explorer: totals per day or month, grouped by any dimension (top N plus "Other"), compared
// with the previous range of the same length; dimension values and tag keys for the filter pickers.
import { inArray, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import {
  addMonths,
  COST_METRICS,
  COST_OTHER_KEY,
  type CostDimensionValue,
  type CostGranularity,
  type CostMetric,
  type CostQueryRequest,
  type CostQueryResponse,
  type CostQuerySeries,
  dayRange,
  isCostDimension,
  monthStart,
  providerLabel,
} from '../../shared/cost';
import { csvCell } from './csv';
import {
  accountNameSql,
  cleanFilter,
  cleanRange,
  dimensionSql,
  filterJoins,
  filterSql,
  fromSql,
  joinsFor,
  mergeJoins,
  num,
  previousRange,
  valueSql,
} from './sqlbase';

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

export function cleanMetric(metric: unknown): CostMetric {
  if (metric === undefined || metric === null || metric === '') return 'effective';
  if (!COST_METRICS.includes(metric as CostMetric)) throw badRequest(`Unknown cost metric "${String(metric)}"`);
  return metric as CostMetric;
}

export function cleanGroupBy(groupBy: unknown): string | null {
  if (groupBy === undefined || groupBy === null || groupBy === '') return null;
  if (typeof groupBy !== 'string' || !isCostDimension(groupBy)) throw badRequest(`Unknown cost dimension "${String(groupBy)}"`);
  return groupBy;
}

/** Bucket start days between two days. */
export function costBuckets(from: string, to: string, granularity: CostGranularity): string[] {
  if (granularity === 'day') return dayRange(from, to);
  const out: string[] = [];
  for (let m = monthStart(from); m <= to; m = addMonths(m, 1)) out.push(m);
  return out;
}

const bucketSql = (g: CostGranularity): SQL => (g === 'month' ? sql`to_char(ci.day, 'YYYY-MM') || '-01'` : sql`ci.day::text`);

function nameSql(dim: string | null): SQL {
  return dim === 'billing_account' || dim === 'account' ? sql`max(${accountNameSql(dim)})` : sql`null::text`;
}

/** Display labels of dimension values. */
export async function labelValues(ctx: Ctx, dim: string | null, values: { key: string; name?: string | null }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let serviceNames = new Map<string, string>();
  if (dim === 'opsvorn_service') {
    const ids = values.map((v) => v.key).filter((k) => /^[0-9a-f-]{36}$/i.test(k));
    if (ids.length) {
      const list = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, ids));
      serviceNames = new Map(list.map((s) => [s.id, s.name]));
    }
  }
  for (const { key, name } of values) {
    let label: string;
    if (key === COST_OTHER_KEY) label = 'Other';
    else if (key === '') label = dim === 'team' || dim === 'opsvorn_service' ? 'Unallocated' : dim?.startsWith('tag:') ? '(untagged)' : '(none)';
    else if (dim === 'provider') label = providerLabel(key);
    else if (dim === 'opsvorn_service') label = serviceNames.get(key) ?? '(deleted service)';
    else if (name && name !== key) label = `${name} (${key})`;
    else label = key;
    out.set(key, label);
  }
  return out;
}

/** Runs one explorer query. */
export async function queryCost(ctx: Ctx, input: CostQueryRequest): Promise<CostQueryResponse> {
  const { from, to } = cleanRange(input.from, input.to);
  const filter = cleanFilter(input.filter);
  const metric = cleanMetric(input.metric);
  const granularity: CostGranularity = input.granularity === 'month' ? 'month' : 'day';
  const groupBy = cleanGroupBy(input.groupBy);
  const limit = Math.min(Math.max(Math.floor(Number(input.limit ?? DEFAULT_LIMIT)) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const joins = mergeJoins(filterJoins(filter), joinsFor(groupBy));
  const value = valueSql(metric, joins);
  const source = fromSql(joins);
  const group = groupBy ? dimensionSql(groupBy) : sql`''`;
  const bucket = bucketSql(granularity);
  const inRange = (f: string, t: string) => sql`ci.day between ${f}::date and ${t}::date and ${filterSql(filter)}`;
  const prev = previousRange(from, to);
  const buckets = costBuckets(from, to, granularity);
  const index = new Map(buckets.map((b, i) => [b, i]));

  const top = rows<{ key: string; total: number | string; name: string | null; groups: number | string }>(
    await ctx.db.execute(sql`
      select ${group} as key, sum(${value}) as total, ${nameSql(groupBy)} as name, count(*) over () as groups
      from ${source} where ${inRange(from, to)}
      group by 1 order by 2 desc, 1 limit ${limit}`),
  );
  const totals = rows<{ b: string; v: number | string }>(
    await ctx.db.execute(sql`select ${bucket} as b, sum(${value}) as v from ${source} where ${inRange(from, to)} group by 1`),
  );
  const [previousRow] = rows<{ v: number | string | null }>(
    await ctx.db.execute(sql`select sum(${value}) as v from ${source} where ${inRange(prev.from, prev.to)}`),
  );
  const [currencyRow] = rows<{ currency: string }>(
    await ctx.db.execute(sql`select ci.currency from ${source} where ${inRange(from, to)} group by 1 order by count(*) desc limit 1`),
  );

  const keys = top.map((t) => t.key);
  const cells = new Map<string, number[]>(keys.map((k) => [k, new Array<number>(buckets.length).fill(0)]));
  const previous = new Map<string, number>();
  if (groupBy && keys.length) {
    const keyList = sql.join(
      keys.map((k) => sql`${k}`),
      sql`, `,
    );
    const grid = rows<{ key: string; b: string; v: number | string }>(
      await ctx.db.execute(sql`
        select ${group} as key, ${bucket} as b, sum(${value}) as v
        from ${source} where ${inRange(from, to)} and ${group} in (${keyList})
        group by 1, 2`),
    );
    for (const g of grid) {
      const i = index.get(g.b);
      if (i !== undefined) cells.get(g.key)![i] = num(g.v);
    }
    const prevRows = rows<{ key: string; v: number | string }>(
      await ctx.db.execute(sql`
        select ${group} as key, sum(${value}) as v
        from ${source} where ${inRange(prev.from, prev.to)} and ${group} in (${keyList})
        group by 1`),
    );
    for (const p of prevRows) previous.set(p.key, num(p.v));
  }

  const bucketTotals = new Array<number>(buckets.length).fill(0);
  for (const t of totals) {
    const i = index.get(t.b);
    if (i !== undefined) bucketTotals[i] = num(t.v);
  }
  const total = bucketTotals.reduce((a, b) => a + b, 0);
  const previousTotal = num(previousRow?.v);
  const groups = top.length ? num(top[0]!.groups) : 0;
  const labels = await labelValues(ctx, groupBy, top.map((t) => ({ key: t.key, name: t.name })));

  const series: CostQuerySeries[] = [];
  if (!groupBy) {
    if (keys.length) series.push({ key: '', label: 'Total', total, previous: previousTotal, values: bucketTotals });
  } else {
    for (const t of top) {
      series.push({ key: t.key, label: labels.get(t.key) ?? t.key, total: num(t.total), previous: previous.get(t.key) ?? 0, values: cells.get(t.key)! });
    }
    const otherGroups = Math.max(0, groups - keys.length);
    if (otherGroups) {
      const values = bucketTotals.map((v, i) => v - series.reduce((s, x) => s + x.values[i]!, 0));
      series.push({
        key: COST_OTHER_KEY,
        label: 'Other',
        total: total - series.reduce((s, x) => s + x.total, 0),
        previous: previousTotal - series.reduce((s, x) => s + x.previous, 0),
        values: values.map((v) => (Math.abs(v) < 1e-9 ? 0 : v)),
      });
    }
  }
  return {
    from,
    to,
    granularity,
    metric,
    groupBy,
    currency: currencyRow?.currency ?? 'USD',
    buckets,
    series,
    total,
    previousTotal,
    otherGroups: groupBy ? Math.max(0, groups - keys.length) : 0,
  };
}

/** The explorer result as a wide CSV: one row per group, one column per bucket. */
export function costQueryCsv(res: CostQueryResponse): string {
  const head = ['Group', ...res.buckets.map((b) => (res.granularity === 'month' ? b.slice(0, 7) : b)), 'Total', 'Previous period'];
  const lines = [head.map(csvCell).join(',')];
  const fmt = (v: number) => (Math.round(v * 100) / 100).toFixed(2);
  for (const s of res.series) lines.push([s.label, ...s.values.map(fmt), fmt(s.total), fmt(s.previous)].map(csvCell).join(','));
  if (res.series.length > 1) {
    const totals = res.buckets.map((_, i) => res.series.reduce((a, s) => a + s.values[i]!, 0));
    lines.push(['Total', ...totals.map(fmt), fmt(res.total), fmt(res.previousTotal)].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** Values of a dimension in a range, most expensive first (for filter pickers). */
export async function dimensionValues(
  ctx: Ctx,
  input: { dimension: string; from: string; to: string; search?: string; filter?: unknown; metric?: unknown; limit?: number },
): Promise<CostDimensionValue[]> {
  const dim = cleanGroupBy(input.dimension);
  if (!dim) throw badRequest('dimension is required');
  const { from, to } = cleanRange(input.from, input.to);
  const filter = cleanFilter(input.filter);
  delete filter[dim];
  delete filter[`-${dim}`];
  const metric = cleanMetric(input.metric);
  const joins = mergeJoins(filterJoins(filter), joinsFor(dim));
  const group = dimensionSql(dim);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 100), 1), 500);
  const search = input.search?.trim().slice(0, 100);
  let searchSql = sql`true`;
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    if (dim === 'opsvorn_service') searchSql = sql`exists (select 1 from services s where s.id::text = ${group} and s.name ilike ${pattern})`;
    else if (dim === 'billing_account' || dim === 'account') searchSql = sql`(${group} ilike ${pattern} or coalesce(${accountNameSql(dim)}, '') ilike ${pattern})`;
    else searchSql = sql`${group} ilike ${pattern}`;
  }
  const list = rows<{ key: string; cost: number | string; name: string | null }>(
    await ctx.db.execute(sql`
      select ${group} as key, sum(${valueSql(metric, joins)}) as cost, ${nameSql(dim)} as name
      from ${fromSql(joins)}
      where ci.day between ${from}::date and ${to}::date and ${filterSql(filter)} and ${searchSql}
      group by 1 order by 2 desc, 1 limit ${limit}`),
  );
  const labels = await labelValues(ctx, dim, list);
  return list.map((r) => ({ value: r.key, label: labels.get(r.key) ?? r.key, cost: num(r.cost) }));
}

/** Tag keys present in a range with how many rows carry them. */
export async function tagKeys(ctx: Ctx, input: { from: string; to: string; limit?: number }): Promise<{ key: string; rows: number }[]> {
  const { from, to } = cleanRange(input.from, input.to);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 200), 1), 1000);
  return rows<{ key: string; rows: number }>(
    await ctx.db.execute(sql`
      select k.key, count(*)::int as rows
      from cost_items ci join cost_imports imp on imp.id = ci.import_id and imp.status = 'ok'
      cross join lateral jsonb_object_keys(ci.tags) as k(key)
      where ci.day between ${from}::date and ${to}::date
      group by 1 order by 2 desc, 1 limit ${limit}`),
  );
}
