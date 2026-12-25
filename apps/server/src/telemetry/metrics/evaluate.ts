// Evaluates a parsed metric expression on a time grid: metric queries are read from the store,
// then arithmetic, functions and time shifts are applied in memory.
import { formatMetricQuery, isPercentileAggregator, MetricQueryError, type MetricExpr, type MetricQueryNode } from '../../shared/metrics-query';
import { RAW_BUCKET_MS, ROLLUP_BUCKET_MS } from '../../shared/metrics';
import type { MetricsDb } from './db';
import { fetchQueryNode, type FetchedGroup, type Grid, type MetricInfo, type StorePlan } from './fetch';
import { applyFill, applyFunction, perUnit, stripPerSecond, TIMESHIFT_FUNCTIONS, type EvalSeries, type Values } from './functions';

export type EvalValue = { kind: 'scalar'; value: number | null } | { kind: 'series'; series: EvalSeries[] };

export interface Evaluator {
  ctx: MetricsDb;
  grid: Grid;
  plan: StorePlan;
  /** Metadata of every metric referenced by the request. */
  info: Map<string, MetricInfo>;
  /** Named queries that formulas reference. */
  refs: Map<string, MetricExpr>;
  warnings: Set<string>;
  resolutions: Set<'raw' | 'rollup' | 'mixed'>;
  /** How far apart regularly reported counts are, in ms, when that is more than a step. */
  reportEvery: number;
  memo: Map<string, Promise<EvalValue>>;
}

/** Most series produced by one arithmetic operation. */
const MAX_PAIRS = 1000;
/** Default gap interpolation for gauges: max(5 minutes, 2 steps). */
const DEFAULT_FILL_MS = 5 * 60_000;

export function evaluateExpr(ev: Evaluator, e: MetricExpr, shiftMs = 0): Promise<EvalValue> {
  switch (e.type) {
    case 'number':
      return Promise.resolve({ kind: 'scalar', value: e.value });
    case 'ref': {
      const target = ev.refs.get(e.name);
      if (!target) throw new MetricQueryError(`Unknown query "${e.name}"`, e.start);
      return memo(ev, `ref:${e.name}|${shiftMs}`, () => evaluateExpr(ev, target, shiftMs));
    }
    case 'query':
      return memo(ev, `q:${formatMetricQuery(e)}|${shiftMs}`, () => evalQuery(ev, e, shiftMs));
    case 'neg':
      return evaluateExpr(ev, e.arg, shiftMs).then((v) => scale(v, -1, true));
    case 'binary':
      return Promise.all([evaluateExpr(ev, e.left, shiftMs), evaluateExpr(ev, e.right, shiftMs)]).then(([l, r]) => binary(ev, e.op, l, r));
    case 'call':
      return evalCall(ev, e, shiftMs);
  }
}

function memo(ev: Evaluator, key: string, run: () => Promise<EvalValue>): Promise<EvalValue> {
  let p = ev.memo.get(key);
  if (!p) {
    p = run();
    ev.memo.set(key, p);
  }
  return p;
}

async function evalCall(ev: Evaluator, e: Extract<MetricExpr, { type: 'call' }>, shiftMs: number): Promise<EvalValue> {
  if (e.name in TIMESHIFT_FUNCTIONS) {
    const seconds = TIMESHIFT_FUNCTIONS[e.name] ?? Number(e.params[0] ?? 0);
    const offset = Math.round((seconds * 1000) / ev.grid.step) * ev.grid.step;
    return evaluateExpr(ev, e.arg, shiftMs + offset);
  }
  const arg = await evaluateExpr(ev, e.arg, shiftMs);
  const series = arg.kind === 'scalar' ? [constantSeries(arg.value, ev.grid.n)] : arg.series;
  return {
    kind: 'series',
    series: applyFunction(e.name, series, e.params, {
      stepSec: ev.grid.step / 1000,
      startSec: (ev.grid.start + shiftMs) / 1000,
      warn: (m) => ev.warnings.add(m),
    }),
  };
}

export function constantSeries(value: number | null, n: number): EvalSeries {
  return { group: {}, values: new Array<number | null>(n).fill(value), unit: null };
}

async function evalQuery(ev: Evaluator, node: MetricQueryNode, shiftMs: number): Promise<EvalValue> {
  const info = ev.info.get(node.metric) ?? { type: 'gauge' as const, unit: null, description: null, known: false };
  const fetched = await fetchQueryNode(ev.ctx, node, info, ev.grid, shiftMs, ev.plan, ev.warnings);
  if (fetched.seriesCount) ev.resolutions.add(fetched.resolution);
  if (!fetched.groups.length) {
    ev.warnings.add(info.known ? `No data for ${node.metric}${node.filter ? ' matching the filter' : ''} in this time range.` : `Unknown metric "${node.metric}".`);
    return { kind: 'series', series: [] };
  }
  if (accumulates(node, info)) await completeLastInterval(ev, node, info, fetched.groups, shiftMs);

  const stepSec = ev.grid.step / 1000;
  const agg = node.aggregator;
  const pct = isPercentileAggregator(agg);
  let unit = info.unit;
  let factor = 1;
  if ((agg === 'count' && !pct) || node.rollup?.method === 'count') unit = null;
  if (node.as) {
    if (info.type === 'count') {
      if (node.as === 'rate') {
        factor = 1 / stepSec;
        unit = perUnit(unit);
      }
    } else if (info.type === 'rate') {
      if (node.as === 'count') {
        factor = stepSec;
        unit = stripPerSecond(unit);
      }
    } else if (info.type === 'distribution' && (agg === 'count' || agg === 'sum')) {
      if (node.as === 'rate') {
        factor = 1 / stepSec;
        unit = agg === 'count' ? null : perUnit(unit);
      }
    } else {
      ev.warnings.add(`.as_${node.as}() has no effect on ${info.type} metric ${node.metric}.`);
    }
  }

  // counts (and the counts and sums of distributions) default to zero between reports (no report =
  // nothing counted) but stay empty before the first and after the last one; gauges interpolate short gaps
  const zeroFill = info.type === 'count' || (info.type === 'distribution' && (agg === 'count' || agg === 'sum'));
  const fill = node.fill ?? (zeroFill ? { mode: 'zero' as const, limit: null } : { mode: 'linear' as const, limit: Math.max(DEFAULT_FILL_MS, 2 * ev.grid.step) / 1000 });
  const limitPoints = fill.limit === null ? Infinity : Math.max(1, Math.floor((fill.limit * 1000) / ev.grid.step));
  const interiorOnly = !node.fill && zeroFill;
  return {
    kind: 'series',
    series: fetched.groups.map((g) => {
      const gap = interiorOnly ? reportInterval(g.values, ev.grid.step) / ev.grid.step : 0;
      let scale = factor;
      let values: Values;
      if (gap) {
        ev.reportEvery = Math.max(ev.reportEvery, gap * ev.grid.step);
        values = fillMissedReports(g.values, gap);
        if (node.as === 'rate') scale = factor / gap; // each report counts a whole interval, not one step
      } else {
        values = applyFill(g.values, fill.mode, limitPoints, interiorOnly);
      }
      if (scale !== 1) values = values.map((v) => (v === null ? null : v * scale));
      return { group: g.group, values, unit };
    }),
  };
}

/** How often agents, SDKs and cloud providers report, in seconds. */
const REPORT_INTERVALS = [15, 20, 30, 60, 120, 300, 600, 900, 1800, 3600];

/**
 * How far apart (ms) the reports of a count are when it is reported regularly but not in every
 * step, or 0. Cloud providers report once a minute or less: on a finer grid such a count would drop
 * to zero between reports although nothing stopped.
 */
export function reportInterval(values: Values, stepMs: number): number {
  const gaps: number[] = [];
  let last = -1;
  values.forEach((v, i) => {
    if (v === null) return;
    if (last >= 0) gaps.push(i - last);
    last = i;
  });
  if (gaps.length < 6) return 0;
  const middle = [...gaps].sort((a, b) => a - b)[gaps.length >> 1]!;
  const regular = gaps.filter((g) => Math.abs(g - middle) <= 1);
  if (regular.length < gaps.length * 0.9) return 0;
  const every = (regular.reduce((sum, g) => sum + g, 0) / regular.length) * stepMs;
  if (every < stepMs * 1.3) return 0;
  const known = REPORT_INTERVALS.find((s) => Math.abs(every - s * 1000) <= s * 40);
  return known ? known * 1000 : 0;
}

/** Zeros where a report every `gap` steps is missing; the steps in between stay empty. */
export function fillMissedReports(values: Values, gap: number): Values {
  const out = values.slice();
  let last = -1;
  values.forEach((v, i) => {
    if (v === null) return;
    if (last >= 0) {
      const missed = Math.round((i - last) / gap) - 1;
      for (let k = 1; k <= missed; k++) out[last + Math.round((k * (i - last)) / (missed + 1))] = 0;
    }
    last = i;
  });
  return out;
}

/** Whether points add values up over their interval (sums and counts) rather than summarize them. */
function accumulates(node: MetricQueryNode, info: MetricInfo): boolean {
  if (info.type === 'distribution') return node.aggregator === 'sum' || node.aggregator === 'count';
  const timeAgg = node.rollup?.method ?? (info.type === 'count' ? 'sum' : 'avg');
  return timeAgg === 'sum' || timeAgg === 'count';
}

/**
 * The newest interval of a live query is still filling up, so sums and counts over it read low
 * (the dip at the right edge of live graphs, and false "too low" alerts). Its value is replaced by
 * the same aggregate over the last complete window of one step: the window ending at the newest
 * complete 10-second bucket (5-minute window for steps served by rollups).
 */
async function completeLastInterval(ev: Evaluator, node: MetricQueryNode, info: MetricInfo, groups: FetchedGroup[], shiftMs: number) {
  const { start, step, n } = ev.grid;
  const now = ev.plan.now;
  const last = n - 1;
  const lastStart = start + last * step + shiftMs;
  if (lastStart + step <= now || lastStart > now) return;
  const granule = step >= ROLLUP_BUCKET_MS && step % ROLLUP_BUCKET_MS === 0 ? ROLLUP_BUCKET_MS : RAW_BUCKET_MS;
  const windowEnd = Math.floor(now / granule) * granule;
  const tail = await fetchQueryNode(ev.ctx, node, info, { start: windowEnd - step - shiftMs, step, n: 1 }, shiftMs, ev.plan, new Set());
  const complete = new Map(tail.groups.map((g) => [JSON.stringify(g.group), g.values[0] ?? null]));
  for (const g of groups) g.values[last] = complete.get(JSON.stringify(g.group)) ?? null;
}

// ---------------------------------------------------------------- arithmetic

function combine(op: '+' | '-' | '*' | '/', a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  let v: number;
  switch (op) {
    case '+':
      v = a + b;
      break;
    case '-':
      v = a - b;
      break;
    case '*':
      v = a * b;
      break;
    case '/':
      if (b === 0) return null;
      v = a / b;
      break;
  }
  return Number.isFinite(v) ? v : null;
}

function scale(v: EvalValue, k: number, keepUnit: boolean): EvalValue {
  if (v.kind === 'scalar') return { kind: 'scalar', value: v.value === null ? null : v.value * k };
  return {
    kind: 'series',
    series: v.series.map((s) => ({
      ...s,
      unit: keepUnit ? s.unit : null,
      values: s.values.map((x) => (x === null ? null : x * k)),
      extension: s.extension?.map((x) => (x === null ? null : x * k)),
    })),
  };
}

function binary(ev: Evaluator, op: '+' | '-' | '*' | '/', l: EvalValue, r: EvalValue): EvalValue {
  // scaling by a constant keeps the unit (a * -1, a / 2); `100 / a` does not
  const broadcast = (xs: EvalSeries[], f: (x: number | null) => number | null, keepUnit: boolean): EvalValue => ({
    kind: 'series',
    series: xs.map((s) => ({ ...s, unit: keepUnit ? s.unit : null, values: s.values.map(f), extension: s.extension?.map(f) })),
  });
  if (l.kind === 'scalar') {
    if (r.kind === 'scalar') return { kind: 'scalar', value: combine(op, l.value, r.value) };
    return broadcast(r.series, (x) => combine(op, l.value, x), op !== '/');
  }
  if (r.kind === 'scalar') return broadcast(l.series, (x) => combine(op, x, r.value), true);
  return { kind: 'series', series: matchSeries(ev, op, l.series, r.series) };
}

const keySet = (g: Record<string, string>) => Object.keys(g).sort().join('\u0000');

/**
 * Pairs series from both sides of an operation: an ungrouped single series broadcasts to every
 * series on the other side; otherwise series pair up when they agree on the tags both sides share.
 */
function matchSeries(ev: Evaluator, op: '+' | '-' | '*' | '/', left: EvalSeries[], right: EvalSeries[]): EvalSeries[] {
  const L = left.filter((s) => !s.band);
  const R = right.filter((s) => !s.band);
  if (!L.length || !R.length) return [];
  const pair = (a: EvalSeries, b: EvalSeries, group: Record<string, string>): EvalSeries => ({
    group,
    unit: (op === '+' || op === '-') && a.unit === b.unit ? a.unit : null,
    values: a.values.map((x, i) => combine(op, x, b.values[i] ?? null)),
  });
  const ungrouped = (xs: EvalSeries[]) => xs.length === 1 && Object.keys(xs[0]!.group).length === 0;
  if (ungrouped(R)) return L.map((a) => pair(a, R[0]!, a.group));
  if (ungrouped(L)) return R.map((b) => pair(L[0]!, b, b.group));

  const out: EvalSeries[] = [];
  const add = (a: EvalSeries, b: EvalSeries) => {
    if (out.length < MAX_PAIRS) out.push(pair(a, b, { ...a.group, ...b.group }));
  };
  const homogeneous = new Set(L.map((s) => keySet(s.group))).size === 1 && new Set(R.map((s) => keySet(s.group))).size === 1;
  if (homogeneous) {
    const common = Object.keys(L[0]!.group).filter((k) => k in R[0]!.group);
    const sig = (g: Record<string, string>) => JSON.stringify(common.map((k) => g[k]));
    const index = new Map<string, EvalSeries[]>();
    for (const b of R) {
      const k = sig(b.group);
      const list = index.get(k);
      if (list) list.push(b);
      else index.set(k, [b]);
    }
    for (const a of L) for (const b of index.get(sig(a.group)) ?? []) add(a, b);
  } else {
    for (const a of L) {
      for (const b of R) {
        const common = Object.keys(a.group).filter((k) => k in b.group);
        if (common.every((k) => a.group[k] === b.group[k])) add(a, b);
      }
    }
  }
  if (out.length >= MAX_PAIRS) ev.warnings.add(`An arithmetic operation produced more than ${MAX_PAIRS} series; the rest were dropped.`);
  if (!out.length) ev.warnings.add('The two sides of an arithmetic operation have no matching groups; group both sides by the same tags.');
  return out;
}
