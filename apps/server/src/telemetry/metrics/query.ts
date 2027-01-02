// Metric query requests: validates and plans a request (step, grid, store tables), evaluates every
// named query and formula, and shapes the series for the API, dashboards and monitors.
import { sql } from 'drizzle-orm';
import {
  DEFAULT_MAX_SERIES,
  MAX_POINTS_PER_SERIES,
  MAX_RETURNED_SERIES,
  type MetricBand,
  type MetricKind,
  type MetricQueryRequest,
  type MetricQueryResult,
  type MetricSeries,
} from '../../shared/metrics';
import { formatDurationSeconds, MetricQueryError, metricQueries, parseMetricExpression, type MetricExpr } from '../../shared/metrics-query';
import { noteMetricQuery } from '../metering/hooks';
import { getTelemetryRetention } from '../retention';
import { query, type MetricsDb } from './db';
import { evaluateExpr, constantSeries, type EvalValue, type Evaluator } from './evaluate';
import { storePlan, type Grid, type MetricInfo } from './fetch';
import { seriesStats, type EvalSeries } from './functions';

/** A request that cannot be evaluated; `query` names the failing query or formula ("q", "a", "f1"). */
export class MetricRequestError extends MetricQueryError {
  constructor(
    message: string,
    position: number,
    readonly query: string | null = null,
  ) {
    super(message, position);
    this.name = 'MetricRequestError';
  }
}

export interface MetricSeriesQuery {
  /** One expression: metric queries, arithmetic and functions. */
  query: string;
  /** Epoch milliseconds. */
  from: number;
  to: number;
  /** Bucket width in milliseconds (widened when needed). */
  step?: number;
  /** Most series returned (default 100, max 500). */
  maxSeries?: number;
  /** Monitor evaluations preserve their exact range. */
  fresh?: boolean;
}

/**
 * Evaluates one metric expression over [from, to). This is the entry point for dashboards and
 * query monitors. Throws MetricRequestError (a MetricQueryError with a character position) for
 * invalid expressions or ranges; database failures propagate.
 */
export function queryMetricSeries(ctx: MetricsDb, req: MetricSeriesQuery): Promise<MetricQueryResult> {
  return runMetricQuery(ctx, { query: req.query, from: req.from, to: req.to, step: req.step, maxSeries: req.maxSeries }, { fresh: req.fresh });
}

export const QUERY_NAME = /^[a-z][a-z0-9_]{0,20}$/;
export const MAX_NAMED_QUERIES = 10;
export const MAX_FORMULAS = 10;
/** Metric queries (store reads) per request. */
export const MAX_METRIC_QUERIES = 30;
export const MAX_QUERY_RANGE_MS = 800 * 86_400_000;

const STEP_GRANULE_MS = 10_000;
const ROLLUP_MS = 300_000;
/** Auto steps aim for about this many points. */
const TARGET_POINTS = 300;
const NICE_STEPS_S = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400, 172_800, 604_800];

interface Output {
  name: string;
  text: string;
  alias: string | null;
  expr: MetricExpr;
}

/** Evaluates a full request: an inline `query` and/or named `queries` combined by `formulas`. */
export async function runMetricQuery(ctx: MetricsDb, req: MetricQueryRequest, opts: { now?: number; fresh?: boolean } = {}): Promise<MetricQueryResult> {
  const started = Date.now();
  const { from, to } = req;
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new MetricRequestError('from and to must be epoch milliseconds', 0);
  if (to <= from) throw new MetricRequestError('to must be after from', 0);
  if (to - from > MAX_QUERY_RANGE_MS) throw new MetricRequestError(`The time range is too long (max ${MAX_QUERY_RANGE_MS / 86_400_000} days)`, 0);

  const { outputs, refs } = parseRequest(req);
  const nodes = [...refs.values(), ...outputs.map((o) => o.expr)].flatMap((e) => metricQueries(e));
  if (nodes.length > MAX_METRIC_QUERIES) throw new MetricRequestError(`Too many metric queries in one request (max ${MAX_METRIC_QUERIES})`, 0);

  const retention = await getTelemetryRetention(ctx);
  const plan = await storePlan(ctx, retention.metricsRawDays, opts.now);
  const warnings = new Set<string>();
  noteMetricQuery(ctx, nodes, warnings);
  const rollupSeconds = Math.max(0, ...nodes.map((n) => n.rollup?.seconds ?? 0));
  const step = planStep(from, to, req.step, rollupSeconds, plan.rawStart, warnings);
  const start = opts.fresh ? from : Math.floor(from / step) * step;
  const grid: Grid = { start, step, n: Math.max(1, Math.ceil((to - start) / step)) };

  const ev: Evaluator = {
    ctx,
    grid,
    plan,
    info: await loadMetricInfo(ctx, [...new Set(nodes.map((n) => n.metric))]),
    refs,
    warnings,
    resolutions: new Set(),
    reportEvery: 0,
    memo: new Map(),
  };

  const hidden = new Set(req.hidden ?? []);
  const visible = outputs.filter((o) => !hidden.has(o.name));
  const perOutput = Math.max(1, Math.min(clampSeries(req.maxSeries), Math.floor(MAX_RETURNED_SERIES / Math.max(1, visible.length))));
  const series: MetricSeries[] = [];
  const ids = new Set<string>();
  for (const out of visible) {
    let value: EvalValue;
    try {
      value = await evaluateExpr(ev, out.expr);
    } catch (err) {
      if (err instanceof MetricQueryError && !(err instanceof MetricRequestError)) throw new MetricRequestError(err.message, err.position, out.name);
      throw err;
    }
    const produced = value.kind === 'scalar' ? [constantSeries(value.value, grid.n)] : value.series;
    const kept = truncate(produced, perOutput);
    if (kept.length < produced.length) {
      warnings.add(`${out.name === 'q' ? 'The query' : `Query ${out.name}`} returned ${produced.length} series; showing the top ${kept.length} by average. Narrow the filter or group by fewer tags.`);
    }
    for (const s of kept) series.push(toApiSeries(s, out, grid, ids));
  }

  // minute counts on a finer grid are mostly gaps: a graph that lets us choose gets whole reports
  if (ev.reportEvery > step && !(req.step && req.step > 0)) return runMetricQuery(ctx, { ...req, step: reportStep(ev.reportEvery) }, opts);

  return {
    from,
    to,
    step,
    ...(ev.reportEvery > step ? { reportEvery: ev.reportEvery } : {}),
    series,
    warnings: [...warnings],
    resolution: ev.resolutions.has('mixed') || (ev.resolutions.has('raw') && ev.resolutions.has('rollup')) ? 'mixed' : ev.resolutions.has('rollup') ? 'rollup' : 'raw',
    tookMs: Date.now() - started,
  };
}

function parseRequest(req: MetricQueryRequest): { outputs: Output[]; refs: Map<string, MetricExpr> } {
  const outputs: Output[] = [];
  const refs = new Map<string, MetricExpr>();
  const parse = (name: string, text: unknown, refNames?: string[]): MetricExpr => {
    if (typeof text !== 'string' || !text.trim()) throw new MetricRequestError(`${label(name)} is empty`, 0, name);
    try {
      return parseMetricExpression(text, refNames ? { refs: refNames, formula: true } : {});
    } catch (err) {
      if (err instanceof MetricQueryError) throw new MetricRequestError(err.message, err.position, name);
      throw err;
    }
  };

  if (req.query !== undefined && req.query !== null) {
    outputs.push({ name: 'q', text: req.query, alias: null, expr: parse('q', req.query) });
  }
  const named = Object.entries(req.queries ?? {});
  if (named.length > MAX_NAMED_QUERIES) throw new MetricRequestError(`Too many queries (max ${MAX_NAMED_QUERIES})`, 0);
  for (const [name, text] of named) {
    if (!QUERY_NAME.test(name) || name === 'q') throw new MetricRequestError(`Invalid query name "${name}": use a lowercase letter followed by letters, digits or _`, 0, name);
    if (FORMULA_NAME.test(name)) throw new MetricRequestError(`Invalid query name "${name}": f1, f2… name the formulas`, 0, name);
    const expr = parse(name, text);
    refs.set(name, expr);
    outputs.push({ name, text: text as string, alias: null, expr: { type: 'ref', name, start: 0, end: 0 } });
  }
  const formulas = req.formulas ?? [];
  if (formulas.length > MAX_FORMULAS) throw new MetricRequestError(`Too many formulas (max ${MAX_FORMULAS})`, 0);
  formulas.forEach((f, i) => {
    const name = `f${i + 1}`;
    const text = typeof f === 'string' ? f : f?.expression;
    const alias = typeof f === 'string' ? null : f?.alias?.trim() || null;
    outputs.push({ name, text: String(text ?? ''), alias, expr: parse(name, text, [...refs.keys()]) });
  });
  if (!outputs.length) throw new MetricRequestError('Provide a query (or named queries and formulas)', 0);
  return { outputs, refs };
}

const FORMULA_NAME = /^f\d+$/;
const label = (name: string) => (name === 'q' ? 'The query' : FORMULA_NAME.test(name) ? `Formula ${name}` : `Query ${name}`);

function clampSeries(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return DEFAULT_MAX_SERIES;
  return Math.min(MAX_RETURNED_SERIES, Math.max(1, Math.floor(n)));
}

/**
 * Picks the bucket width: the requested step (or one aiming at ~300 points), widened to cover
 * `.rollup(…, seconds)`, to stay under MAX_POINTS_PER_SERIES and to whole 5-minute rollups when
 * the range reaches past raw retention or the step is 5 minutes or more.
 */
export function planStep(from: number, to: number, requested: number | undefined, rollupSeconds: number, rawStart: number, warnings?: Set<string>): number {
  const range = to - from;
  const nice = (minMs: number) => (NICE_STEPS_S.find((s) => s * 1000 >= minMs) ?? Math.ceil(minMs / 86_400_000) * 86_400) * 1000;
  const explicit = requested !== undefined && Number.isFinite(requested) && requested > 0;
  let step = explicit ? Math.max(STEP_GRANULE_MS, Math.ceil(requested / STEP_GRANULE_MS) * STEP_GRANULE_MS) : nice(range / TARGET_POINTS);
  let reason: string | null = null;
  if (rollupSeconds * 1000 > step) {
    step = Math.ceil((rollupSeconds * 1000) / STEP_GRANULE_MS) * STEP_GRANULE_MS;
    reason = 'to match .rollup()';
  }
  if (range / step > MAX_POINTS_PER_SERIES) {
    step = nice(range / MAX_POINTS_PER_SERIES);
    reason = `to stay under ${MAX_POINTS_PER_SERIES} points per series`;
  }
  if ((step >= ROLLUP_MS || from < rawStart) && step % ROLLUP_MS !== 0) {
    step = Math.ceil(step / ROLLUP_MS) * ROLLUP_MS;
    reason ??= from < rawStart ? 'because data older than raw retention is stored in 5-minute rollups' : 'to align with 5-minute rollups';
  }
  if (explicit && step > requested && reason && warnings) {
    warnings.add(`The step was widened from ${formatDurationSeconds(Math.round(requested / 1000))} to ${formatDurationSeconds(step / 1000)} ${reason}.`);
  }
  return step;
}

/** The finest round step whose buckets all hold the same number of reports, for counts reported every `everyMs`. */
export function reportStep(everyMs: number): number {
  const s = NICE_STEPS_S.find((n) => n * 1000 >= everyMs && (n * 1000) % everyMs === 0);
  return s ? s * 1000 : everyMs;
}

export async function loadMetricInfo(ctx: MetricsDb, names: string[]): Promise<Map<string, MetricInfo>> {
  const out = new Map<string, MetricInfo>();
  if (!names.length) return out;
  const found = await query<{ name: string; type: MetricKind; unit: string | null; description: string | null }>(
    ctx,
    sql`select name, type, unit, description from metric_metadata where name = any(string_to_array(${names.join('\u0001')}, ${'\u0001'}))`,
  );
  for (const r of found) out.set(r.name, { type: r.type, unit: r.unit, description: r.description, known: true });
  return out;
}

/** Keeps the `limit` series (with their bands) whose average magnitude is largest, in their original order. */
function truncate(series: EvalSeries[], limit: number): EvalSeries[] {
  if (series.length <= limit) return series;
  const clusters = new Map<string, { members: EvalSeries[]; score: number; order: number }>();
  for (const s of series) {
    const key = JSON.stringify(s.group);
    let c = clusters.get(key);
    if (!c) {
      c = { members: [], score: -1, order: clusters.size };
      clusters.set(key, c);
    }
    c.members.push(s);
    if (!s.band) {
      const avg = seriesStats(s.values).avg;
      c.score = Math.max(c.score, avg === null ? -1 : Math.abs(avg));
    }
  }
  const ranked = [...clusters.values()].sort((a, b) => b.score - a.score || a.order - b.order);
  const kept: typeof ranked = [];
  let total = 0;
  for (const c of ranked) {
    if (total + c.members.length > limit) continue;
    kept.push(c);
    total += c.members.length;
  }
  return kept.sort((a, b) => a.order - b.order).flatMap((c) => c.members);
}

const BAND_LABEL: Record<MetricBand, string> = { upper: 'upper bound', lower: 'lower bound', forecast: 'forecast' };

function toApiSeries(s: EvalSeries, out: Output, grid: Grid, ids: Set<string>): MetricSeries {
  const groupText = Object.entries(s.group)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
  const base = out.alias ? [out.alias, groupText].filter(Boolean).join(' · ') : groupText || out.text.trim();
  const label = s.band ? `${base} · ${BAND_LABEL[s.band]}` : base;
  let id = `${out.name}:${groupText}${s.band ? `#${s.band}` : ''}`;
  for (let i = 2; ids.has(id); i++) id = `${out.name}:${groupText}${s.band ? `#${s.band}` : ''}~${i}`;
  ids.add(id);
  const points: [number, number | null][] = s.values.map((v, i) => [grid.start + i * grid.step, v]);
  s.extension?.forEach((v, j) => points.push([grid.start + (grid.n + j) * grid.step, v]));
  return {
    id,
    query: out.name,
    expression: out.text,
    group: s.group,
    label,
    points,
    unit: s.unit,
    band: s.band ?? null,
    // forecasts are summarized over their projection
    stats: seriesStats(s.extension ? [...s.values, ...s.extension] : s.values),
  };
}
