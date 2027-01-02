// Runs telemetry queries (shared/query.ts) against the metrics, logs and spans stores. Dashboards,
// the query API and query monitors all go through here.
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import { LOG_LIMITS } from '../shared/logs';
import { MetricQueryError } from '../shared/metrics-query';
import { chartRange, shareChartQuery } from './chart-cache';
import { aggregateLogs } from './logs/aggregate';
import { queryMetricSeries, reportStep } from './metrics/query';
import { queryEventSeries } from './insights/events';
import { aggregateSpans, type AggregateSpansOptions } from './traces/query';
import {
  alignRange,
  bucketSeconds,
  evaluateFormula,
  FormulaError,
  groupLabel,
  type Measure,
  parseFormula,
  pickStep,
  QUERY_NAME_RE,
  type QueryRequest,
  type QueryResponse,
  type QueryResultSeries,
  type QuerySource,
  type SeriesResult,
  type TelemetryQuery,
} from '../shared/query';

/** Bucketed range for one query: `from` is aligned to `step`, `to` is exclusive. */
export interface QueryRange {
  from: number;
  to: number;
  step: number;
  /** One value per group over the whole range instead of buckets (`step` is its length). */
  whole?: boolean;
  /** Monitor evaluations bypass chart rounding and sharing. */
  fresh?: boolean;
}

export interface SourceResult {
  series: SeriesResult[];
  warnings: string[];
  /** Counts in it are reported this far apart (ms), which is more than the step. */
  reportEvery?: number;
}

export type QueryRunner = (ctx: Ctx, q: TelemetryQuery, range: QueryRange) => Promise<SourceResult>;

/** Metric expressions carry their own aggregation and grouping (`avg:cpu{env:prod} by {host}`). */
const runMetrics: QueryRunner = async (ctx, q, range) => {
  const warnings: string[] = [];
  if (q.groupBy?.length || q.measure) warnings.push('Metric queries group and aggregate inside the expression (for example "avg:system.cpu.user{*} by {host}"); groupBy and measure were ignored');
  try {
    const res = await queryMetricSeries(ctx, { query: q.query, from: range.from, to: range.to, step: range.step, maxSeries: q.limit, fresh: range.fresh });
    if (res.step !== range.step) warnings.push(`Metric data was bucketed every ${res.step / 1000}s instead of ${range.step / 1000}s`);
    return {
      series: res.series.map((s) => ({ group: s.group, label: s.label, points: s.points, ...(s.unit ? { unit: s.unit } : {}) })),
      warnings: [...warnings, ...res.warnings],
      ...(res.reportEvery ? { reportEvery: res.reportEvery } : {}),
    };
  } catch (err) {
    if (err instanceof MetricQueryError) throw badRequest(err.message);
    throw err;
  }
};

/** "count", "p95(@duration)", "error_rate": the legend for an ungrouped logs or spans series. */
export function measureLabel(measure: Measure | undefined): string {
  if (!measure || (measure.agg === 'count' && !measure.field)) return 'count';
  return measure.field && measure.agg !== 'error_rate' ? `${measure.agg}(${measure.field})` : measure.agg;
}

/** Log searches aggregated per bucket and group (count by default). */
const runLogs: QueryRunner = async (ctx, q, range) => {
  const warnings: string[] = [];
  if (q.entryOnly) warnings.push('entryOnly applies to span queries only; it was ignored');
  if ((q.limit ?? 0) > 100) warnings.push('Log queries return at most 100 groups');
  if (range.to - range.from > LOG_LIMITS.maxQueryRangeMs) warnings.push(`Log queries cover at most the last ${LOG_LIMITS.maxQueryRangeMs / 86_400_000} days of the range`);
  const res = await aggregateLogs(ctx, {
    query: q.query,
    from: range.from,
    to: range.to,
    step: range.whole ? undefined : range.step,
    groupBy: q.groupBy,
    measure: q.measure as Parameters<typeof aggregateLogs>[1]['measure'],
    limit: Math.min(100, q.limit ?? 10),
    maxBuckets: Math.ceil((range.to - range.from) / range.step) + 1,
    fresh: range.fresh,
  });
  if (!range.whole && res.step !== range.step) warnings.push(`Log data was bucketed every ${(res.step ?? 0) / 1000}s instead of ${range.step / 1000}s`);
  const fallback = measureLabel(q.measure);
  return {
    series: res.series.map((s) => ({
      group: s.group,
      label: groupLabel(s.group) || fallback,
      points: s.points,
      overall: s.value,
      ...(q.measure?.agg === 'error_rate' ? { unit: 'percent' } : {}),
    })),
    warnings,
  };
};

const DURATION_FIELDS = new Set(['@duration', 'duration']);

/**
 * Span searches aggregated per bucket and group. Long ranges over entry spans that only filter and
 * group by service, env, version or resource are answered from the trace metrics (every span,
 * beyond span retention); everything else reads the span rows.
 */
const runSpans: QueryRunner = async (ctx, q, range) => {
  const warnings: string[] = [];
  if ((q.limit ?? 0) > 100) warnings.push('Span queries return at most 100 groups');
  const res = await aggregateSpans(ctx, {
    query: q.query,
    from: range.from,
    to: range.to,
    step: range.whole ? undefined : range.step,
    groupBy: q.groupBy,
    measure: q.measure as AggregateSpansOptions['measure'],
    entryOnly: q.entryOnly,
    limit: Math.min(100, q.limit ?? 10),
    fresh: range.fresh,
  });
  const first = res.series.find((s) => s.points.length > 1)?.points;
  const step = first ? first[1]![0] - first[0]![0] : range.step;
  if (step !== range.step) warnings.push(`Span data was bucketed every ${step / 1000}s instead of ${range.step / 1000}s`);
  const agg = q.measure?.agg ?? 'count';
  const unit = agg === 'error_rate' ? 'percent' : agg !== 'count' && DURATION_FIELDS.has(q.measure?.field ?? '@duration') ? 'millisecond' : undefined;
  const fallback = measureLabel(q.measure);
  return {
    series: res.series.map((s) => ({ group: s.group, label: groupLabel(s.group) || fallback, points: s.points, overall: s.value, ...(unit ? { unit } : {}) })),
    warnings,
  };
};

const RUNNERS: Record<QuerySource, QueryRunner> = {
  metrics: runMetrics,
  logs: runLogs,
  spans: runSpans,
  events: queryEventSeries,
};

let override: QueryRunner | null = null;

/** Answers every query with `fn` instead of the stores (tests and fixtures); null restores them. */
export function setTelemetryQueryOverride(fn: QueryRunner | null): void {
  override = fn;
}

/** Runs a query against the real stores, ignoring any override (fixtures can delegate some sources). */
export const queryStores: QueryRunner = (ctx, q, range) => RUNNERS[q.source](ctx, q, range);

export const MAX_QUERIES = 10;
export const MAX_RANGE_MS = 400 * 86_400_000;

/**
 * Runs one query. With `whole`, every series is a single point: the value over exactly the given range.
 * Errors in the query itself are thrown as 400s.
 */
export async function runTelemetryQuery(
  ctx: Ctx,
  q: TelemetryQuery,
  range: { from: number; to: number; step?: number; maxPoints?: number; whole?: boolean; fresh?: boolean },
): Promise<SourceResult & QueryRange> {
  if (!(range.to > range.from)) throw badRequest('"to" must be after "from"');
  if (range.to - range.from > MAX_RANGE_MS) throw badRequest('The time range is too long');
  if (range.whole) {
    const whole = { from: range.from, to: range.to, step: range.to - range.from };
    return { ...(await (override ?? RUNNERS[q.source])(ctx, q, { ...whole, whole: true, fresh: range.fresh })), ...whole };
  }
  const input = override || range.fresh ? range : chartRange(range.from, range.to);
  const step = pickStep(input.to - input.from, range.maxPoints, range.step);
  const { from, to } = range.fresh ? input : alignRange(input, step);
  const run = override ?? RUNNERS[q.source];
  const options = { from, to, step, fresh: range.fresh };
  const res = !override && !range.fresh && (q.source === 'metrics' || q.source === 'events')
    ? await shareChartQuery(ctx, 'query', [q.source, q.query, q.groupBy ?? [], q.measure ?? null, Boolean(q.entryOnly), q.limit ?? null, options], () => run(ctx, q, options))
    : await run(ctx, q, options);
  return { ...res, from, to, step };
}

/** Runs named queries and formulas over a shared, step-aligned range. */
export async function runQueryRequest(ctx: Ctx, req: QueryRequest): Promise<QueryResponse> {
  if (!req.queries.length) throw badRequest('Add at least one query');
  if (req.queries.length > MAX_QUERIES) throw badRequest(`At most ${MAX_QUERIES} queries per request`);
  const names = new Set<string>();
  for (const q of req.queries) {
    if (!QUERY_NAME_RE.test(q.name)) throw badRequest(`Invalid query name "${q.name}"`);
    if (names.has(q.name)) throw badRequest(`Duplicate query name "${q.name}"`);
    names.add(q.name);
  }
  const formulas = (req.formulas ?? []).map((f) => {
    try {
      return { ...f, node: parseFormula(f.formula) };
    } catch (err) {
      throw badRequest(`Formula "${f.formula}": ${(err as Error).message}`);
    }
  });

  const runs = await Promise.all(
    req.queries.map(async (q) => {
      try {
        return await runTelemetryQuery(ctx, q, req);
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        if (e.statusCode && e.statusCode < 500) e.message = `Query ${q.name}: ${e.message}`;
        throw e;
      }
    }),
  );
  const reportEvery = Math.max(0, ...runs.map((r) => r.reportEvery ?? 0));
  if (reportEvery && !req.step) return runQueryRequest(ctx, { ...req, step: reportStep(reportEvery) });
  const { from, to, step } = runs[0];
  const warnings = [...new Set(runs.flatMap((r) => r.warnings))];
  const results: Record<string, SeriesResult[]> = {};
  const series: QueryResultSeries[] = [];
  req.queries.forEach((q, i) => {
    results[q.name] = runs[i].series;
    if (!q.hidden) for (const s of runs[i].series) series.push({ ...s, query: q.name });
  });
  for (const f of formulas) {
    try {
      for (const s of evaluateFormula(f.node, results, f.alias || f.formula, bucketSeconds({ to, step }))) series.push({ ...s, query: f.alias || f.formula });
    } catch (err) {
      if (err instanceof FormulaError) throw badRequest(`Formula "${f.formula}": ${err.message}`);
      throw err;
    }
  }
  return { series, from, to, step, warnings };
}
