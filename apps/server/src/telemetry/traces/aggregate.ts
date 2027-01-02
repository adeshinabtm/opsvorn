// aggregateSpans: span analytics (count, error rate, duration stats) grouped by span fields, for the
// trace explorer, dashboards and monitors. Requests over entry spans that only filter and group by
// service, env, version and resource can also be answered from the trace metrics (apm_stats): they
// count every entry span, stay cheap over long ranges and outlive span retention. Counts, error
// rates, averages, minimums and maximums are the same either way (up to the partial minutes at the
// edges of the range); percentiles come from the latency sketches (±3.125 %).
import { sql, type SQL } from 'drizzle-orm';
import { apmStats as statsTable } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { AGGREGATE_FNS, type AggregateFn, type AggregateSeries, type Point, type SpanAggregateResponse } from '../../shared/apm';
import { tryParseSearch, type SearchNode } from '../../shared/search';
import { chartRange, chartTopSeries, shareChartQuery } from '../chart-cache';
import { getTelemetryRetention } from '../retention';
import { compileSearchSql, type SqlSearchSchema } from '../search/sql';
import { sketchQuantiles } from './sketch';
import { MAX_AGGREGATE_BUCKETS, MISSING_GROUP, aggregateSpanRows, spanAggregateStep, type AggregateSpansOptions } from './spans';
import { DAY, HOUR, bucketList, loadStats, mergeCells, mergeHists, statWindow, type Cell } from './stats';
import { SERVICE_ROLLUP } from './store';

/** With source 'auto', ranges at least this long (or reaching past span retention) use the trace metrics. */
export const METRICS_MIN_RANGE = 3 * HOUR;

const statText = (expr: SQL) => ({ sql: expr, type: 'text' as const });
const statResource = statText(sql`${statsTable.resource}`);

/** Span search fields that the trace metrics keep; missing env/version are '' there and NULL on spans. */
const STATS_SEARCH_SQL: SqlSearchSchema = {
  fields: {
    service: statText(sql`${statsTable.service}`),
    env: statText(sql`nullif(${statsTable.env}, '')`),
    version: statText(sql`nullif(${statsTable.version}, '')`),
    resource: statResource,
    resource_name: statResource,
  },
  attributes: [],
  text: { columns: [] },
};

const statsField = (field: string) => STATS_SEARCH_SQL.fields[field] ?? STATS_SEARCH_SQL.fields[field.toLowerCase()];
const isResource = (field: string) => statsField(field) === statResource;

/** Whether a query only uses field:value terms and existence checks on trace-metric fields. */
function metricsQuery(node: SearchNode): boolean {
  switch (node.type) {
    case 'all':
      return true;
    case 'and':
    case 'or':
      return node.children.every(metricsQuery);
    case 'not':
      return metricsQuery(node.child);
    case 'term':
    case 'exists':
      return statsField(node.field) !== undefined;
    default:
      return false;
  }
}

function usesResource(node: SearchNode): boolean {
  switch (node.type) {
    case 'and':
    case 'or':
      return node.children.some(usesResource);
    case 'not':
      return usesResource(node.child);
    case 'term':
    case 'exists':
      return isResource(node.field);
    default:
      return false;
  }
}

interface MetricsPlan {
  node: SearchNode;
  /** Per-resource rows (resource in the query or the group-by), else the service rollup rows. */
  perResource: boolean;
}

/** How to answer from the trace metrics, or null when the request needs span rows. */
function metricsPlan(opts: AggregateSpansOptions, groupBy: string[]): MetricsPlan | null {
  if (!opts.entryOnly) return null;
  const field = opts.measure?.field;
  if (field && field !== '@duration' && field !== 'duration') return null;
  if (!groupBy.every((g) => statsField(g))) return null;
  const q = (opts.query ?? '').trim();
  const parsed = q ? tryParseSearch(q) : { node: { type: 'all' } as SearchNode, error: null };
  if (parsed.error || !metricsQuery(parsed.node)) return null;
  return { node: parsed.node, perResource: usesResource(parsed.node) || groupBy.some(isResource) };
}

const QUANTILE: Partial<Record<AggregateFn, number>> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };

function measureValue(agg: AggregateFn, cell: Cell | undefined, hist: Map<number, number> | undefined): number | null {
  if (agg === 'count') return cell?.hits ?? 0;
  if (!cell || cell.hits <= 0) return null;
  if (agg === 'error_rate') return (100 * cell.errors) / cell.hits;
  if (agg === 'avg') return cell.durSum / cell.hits;
  if (agg === 'min') return cell.durMin;
  if (agg === 'max') return cell.durMax;
  const q = QUANTILE[agg];
  return q === undefined || !hist ? null : (sketchQuantiles(hist, [q], cell.durMin, cell.durMax)[0] ?? null);
}

async function aggregateMetrics(ctx: Ctx, opts: AggregateSpansOptions, plan: MetricsPlan, groupBy: string[], limit: number): Promise<AggregateSeries[]> {
  const from = Math.floor(opts.from);
  const to = Math.max(from + 1, Math.ceil(opts.to));
  const agg = opts.measure?.agg ?? 'count';
  let step: number | null = null;
  if (opts.step && opts.step > 0) {
    step = Math.max(Math.ceil(opts.step), Math.ceil((to - from) / MAX_AGGREGATE_BUCKETS));
    if (step >= HOUR) step = Math.ceil(step / HOUR) * HOUR;
  }
  // Whole minutes (whole hours past the minute-stats retention) so buckets line up with stored rows.
  const win = await statWindow(ctx, from, to, { step });
  const rollup = plan.perResource ? sql`${statsTable.resource} <> ${SERVICE_ROLLUP}` : sql`${statsTable.resource} = ${SERVICE_ROLLUP}`;
  const groups = groupBy.map((g) => sql`coalesce((${statsField(g)!.sql})::text, ${MISSING_GROUP})`);
  const loaded = await loadStats(ctx, win, sql`${rollup} and ${compileSearchSql(plan.node, STATS_SEARCH_SQL)}`, {
    group: groups.length ? sql`concat_ws(chr(31), ${sql.join(groups, sql`, `)})` : undefined,
    hist: QUANTILE[agg] === undefined ? 'none' : 'bucket',
  });

  const ranked: Array<{ key: string; v: number | null }> = [];
  for (const [key, cells] of loaded.cells) {
    const hists = loaded.hists.get(key);
    ranked.push({ key, v: measureValue(agg, mergeCells(cells.values()), hists ? mergeHists(hists.values()) : undefined) });
  }
  ranked.sort((a, b) => (a.v === b.v ? a.key.localeCompare(b.key) : a.v === null ? 1 : b.v === null ? -1 : b.v - a.v));
  const keys = groups.length ? ranked.slice(0, limit).map((r) => r.key) : [''];
  const overall = new Map(ranked.map((r) => [r.key, r.v]));
  const buckets = win.step === null ? null : bucketList(win);
  return keys.map((key) => {
    const cells = loaded.cells.get(key);
    const hists = loaded.hists.get(key);
    const points: Point[] = buckets ? buckets.map((b) => [b, measureValue(agg, cells?.get(b), hists?.get(b))]) : [[from, measureValue(agg, cells?.get(0), hists?.get(0))]];
    const values = key.split('\u001f');
    const value = overall.get(key) ?? (agg === 'count' ? 0 : null);
    return { group: Object.fromEntries(groupBy.map((g, i) => [g, values[i] ?? MISSING_GROUP])), points, value };
  });
}

/**
 * Aggregates spans matching a query into series per group: a timeseries when `step` is given (empty
 * buckets are 0 for count and null otherwise), else one point per group at `from` (top list).
 * Groups are the top `limit` by the measure over the whole range, in descending order. With the
 * trace metrics the step is rounded up to whole minutes (whole hours from one hour up).
 */
export async function aggregateSpans(ctx: Ctx, opts: AggregateSpansOptions): Promise<SpanAggregateResponse> {
  const agg = opts.measure?.agg ?? 'count';
  if (!AGGREGATE_FNS.includes(agg)) throw badRequest(`Unknown aggregation: ${agg}`);
  if ((opts.groupBy ?? []).length > 4) throw badRequest('At most 4 group-by fields');
  const range = opts.fresh ? { from: opts.from, to: opts.to } : chartRange(opts.from, opts.to);
  const source = opts.source ?? 'auto';
  const groupBy = (opts.groupBy ?? []).filter((g) => g && g.trim());
  const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 10)));
  const step = spanAggregateStep(range.from, range.to, opts.step);
  const query = (opts.query ?? '').trim();
  const parsed = query ? tryParseSearch(query) : { node: { type: 'all' } as SearchNode, error: null };
  const run = async (): Promise<SpanAggregateResponse> => {
    const normalized = { ...opts, ...range, ...(step ? { step } : { step: undefined }) };
    if (source !== 'spans') {
      const plan = metricsPlan(normalized, groupBy);
      if (plan) {
        let use = source === 'metrics' || range.to - range.from >= METRICS_MIN_RANGE;
        // Span retention is at least a day, so only older ranges need the setting.
        if (!use && range.from < Date.now() - DAY) use = range.from < Date.now() - (await getTelemetryRetention(ctx)).spansDays * DAY;
        if (use) return { series: await aggregateMetrics(ctx, normalized, plan, groupBy, limit), source: 'metrics' };
      }
    }
    return { ...(await aggregateSpanRows(ctx, normalized)), source: 'spans' };
  };
  const result = opts.fresh ? run() : shareChartQuery(ctx, 'spans', [parsed.error ? query : parsed.node, range, step, groupBy, agg, opts.measure?.field ?? null, Boolean(opts.entryOnly), source, groupBy.length ? limit : null], run);
  if (step) return result;
  return result.then((res) => ({ ...res, series: chartTopSeries(res.series, Math.floor(opts.from)) }));
}
