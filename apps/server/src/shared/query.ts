// One query shape for every telemetry source, used by dashboards and query monitors. A request
// holds named queries (a, b, …) against metrics, logs or spans plus optional formulas over them
// ("a / b * 100"), so widgets and monitors can mix sources without knowing which store answers.
import type { TimeRange } from './telemetry';

export const QUERY_SOURCES = ['metrics', 'logs', 'spans', 'events'] as const;
export type QuerySource = (typeof QUERY_SOURCES)[number];

/** What a logs or spans query computes per time bucket and group. */
export const MEASURE_AGGS = ['count', 'cardinality', 'sum', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99', 'error_rate'] as const;
export type MeasureAgg = (typeof MEASURE_AGGS)[number];

export interface Measure {
  agg: MeasureAgg;
  /** Field to aggregate ("@duration", "@http.status_code"…); required except for count and error_rate. */
  field?: string;
}

/** [epoch ms, value]; null where a bucket has no data. */
export type Point = [number, number | null];

export interface SeriesResult {
  /** Tag values identifying the series; empty for an ungrouped query. */
  group: Record<string, string>;
  /** Display label, e.g. "avg:system.cpu.user{host:web-1}" or "service:checkout". */
  label: string;
  points: Point[];
  unit?: string;
  /**
   * The value over the whole range at once (log, span and event queries). Percentiles, averages and
   * unique counts of a range don't follow from the values of its buckets.
   */
  overall?: number | null;
}

export interface TelemetryQuery {
  source: QuerySource;
  /** metrics: a metric expression ("avg:system.cpu.user{env:prod} by {host}"); logs and spans: a search ("" matches everything). */
  query: string;
  /** logs and spans: tags or attributes to group by (metric expressions use "by {…}"). */
  groupBy?: string[];
  /** logs and spans: defaults to count. */
  measure?: Measure;
  /** spans: only service entry spans (one per request), as APM metrics use. */
  entryOnly?: boolean;
  /** Maximum groups returned (top by volume). */
  limit?: number;
}

export interface NamedQuery extends TelemetryQuery {
  /** Name used in formulas: a lowercase letter followed by letters, digits or "_". */
  name: string;
  /** Leave the query's own series out of the response (it is still usable in formulas). */
  hidden?: boolean;
}

export interface QueryFormula {
  formula: string;
  alias?: string;
}

export interface QueryRequest extends TimeRange {
  queries: NamedQuery[];
  formulas?: QueryFormula[];
  /** Bucket size in ms; picked from the range when omitted. */
  step?: number;
  /** Upper bound on buckets per series when choosing the step (default 300). */
  maxPoints?: number;
}

export interface QueryResultSeries extends SeriesResult {
  /** The query name or formula that produced the series. */
  query: string;
}

export interface QueryResponse {
  series: QueryResultSeries[];
  /** The range actually queried: `from` is aligned down to a multiple of `step`. */
  from: number;
  to: number;
  step: number;
  warnings: string[];
}

export const QUERY_NAME_RE = /^[a-z][a-z0-9_]{0,19}$/;

// ---------------------------------------------------------------- steps

const SECOND = 1000;
/** The metrics store keeps 10 s buckets, so nothing finer is offered. */
export const MIN_STEP_MS = 10 * SECOND;
/** Metric rollups are 5 minutes wide; longer steps are whole multiples of them. */
const ROLLUP_STEP_MS = 300 * SECOND;
// Every step is a whole number of metric buckets, so metrics, logs and spans share one grid.
const NICE_STEPS = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * SECOND);

/** A round bucket size giving at most `maxPoints` buckets over the range. */
export function pickStep(rangeMs: number, maxPoints = 300, requested?: number): number {
  const floor = Math.max(MIN_STEP_MS, rangeMs / Math.max(1, maxPoints));
  if (requested && requested >= floor) {
    const granule = requested >= ROLLUP_STEP_MS ? ROLLUP_STEP_MS : MIN_STEP_MS;
    return Math.ceil(requested / granule) * granule;
  }
  return NICE_STEPS.find((s) => s >= floor) ?? Math.ceil(floor / 86_400_000) * 86_400_000;
}

/** Aligns `from` down to the step so every query in a request shares bucket timestamps. */
export function alignRange(range: TimeRange, step: number): TimeRange {
  return { from: Math.floor(range.from / step) * step, to: range.to };
}

// ---------------------------------------------------------------- series helpers

/** Stable identity for a group: "env:prod,host:web-1" (sorted), or "*" when ungrouped. */
export function groupKey(group: Record<string, string>): string {
  const keys = Object.keys(group).sort();
  return keys.length ? keys.map((k) => `${k}:${group[k]}`).join(',') : '*';
}

/** "host:web-1, env:prod" for display; empty string when ungrouped. */
export function groupLabel(group: Record<string, string>): string {
  return Object.entries(group)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
}

export const REDUCERS = ['avg', 'sum', 'min', 'max', 'last', 'count'] as const;
export type Reducer = (typeof REDUCERS)[number];

/** Reducers of monitor windows and widget values: `overall` is the query's value over the whole range. */
export const RANGE_REDUCERS = [...REDUCERS, 'overall'] as const;
export type RangeReducer = (typeof RANGE_REDUCERS)[number];

/** The reducer that gives a measure's value over a range: counts and sums add up, a p95 has to be computed from all of it. */
export function reducerFor(measure: Measure | undefined): RangeReducer {
  switch (measure?.agg) {
    case undefined:
    case 'count':
    case 'sum':
      return 'sum';
    case 'min':
    case 'max':
      return measure.agg;
    default:
      return 'overall';
  }
}

/** Collapses a series to one number. Metric series have no overall value: they use their average. */
export function reduceSeries(s: Pick<SeriesResult, 'points' | 'overall'>, reducer: RangeReducer): number | null {
  if (reducer !== 'overall') return reducePoints(s.points, reducer);
  return s.overall === undefined ? reducePoints(s.points, 'avg') : s.overall;
}

/** Collapses a series to one number (query value widgets, monitor windows); null with no data. */
export function reducePoints(points: Point[], reducer: Reducer): number | null {
  const values: number[] = [];
  for (const [, v] of points) if (v !== null && Number.isFinite(v)) values.push(v);
  if (reducer === 'count') return values.length;
  if (!values.length) return null;
  switch (reducer) {
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
    case 'last':
      return values[values.length - 1];
  }
}

// ---------------------------------------------------------------- formulas

export type FormulaNode =
  | { kind: 'num'; value: number }
  | { kind: 'ref'; name: string }
  | { kind: 'neg'; arg: FormulaNode }
  | { kind: 'bin'; op: '+' | '-' | '*' | '/'; left: FormulaNode; right: FormulaNode }
  | { kind: 'call'; fn: FormulaFn; args: FormulaNode[] };

const FORMULA_FNS = {
  abs: 1,
  sqrt: 1,
  log2: 1,
  log10: 1,
  default_zero: 1,
  min: 2,
  max: 2,
  per_second: 1,
  per_minute: 1,
  per_hour: 1,
} as const;
export type FormulaFn = keyof typeof FORMULA_FNS;

const RATE_SECONDS: Partial<Record<FormulaFn, number>> = { per_second: 1, per_minute: 60, per_hour: 3600 };

/** How many seconds a query's value at a time was counted over: what per_second() and the like divide by. */
export type CountedSeconds = (query: string, time: number) => number;

/** The seconds behind each point of a series with buckets. The last bucket may have only just begun. */
export function bucketSeconds(range: { to: number; step: number }): CountedSeconds {
  return (_query, time) => Math.min(range.step, Math.max(range.to - time, range.step / 10)) / 1000;
}

export class FormulaError extends Error {}

/** Parses arithmetic over query names: numbers, + - * /, parentheses and FORMULA_FNS. */
export function parseFormula(text: string): FormulaNode {
  const tokens = text.match(/\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|[-+*/(),]|\S)/g) ?? [];
  const toks = tokens.map((t) => t.trim());
  let i = 0;
  const peek = () => toks[i];
  const take = (expected?: string) => {
    const t = toks[i];
    if (expected !== undefined && t !== expected) throw new FormulaError(t === undefined ? `Expected "${expected}" at the end of the formula` : `Expected "${expected}" but found "${t}"`);
    i++;
    return t;
  };
  const expr = (): FormulaNode => {
    let left = term();
    while (peek() === '+' || peek() === '-') {
      const op = take() as '+' | '-';
      left = { kind: 'bin', op, left, right: term() };
    }
    return left;
  };
  const term = (): FormulaNode => {
    let left = unary();
    while (peek() === '*' || peek() === '/') {
      const op = take() as '*' | '/';
      left = { kind: 'bin', op, left, right: unary() };
    }
    return left;
  };
  const unary = (): FormulaNode => {
    if (peek() === '-') {
      take();
      return { kind: 'neg', arg: unary() };
    }
    if (peek() === '+') take();
    return primary();
  };
  const primary = (): FormulaNode => {
    const t = take();
    if (t === undefined) throw new FormulaError('The formula ends unexpectedly');
    if (t === '(') {
      const inner = expr();
      take(')');
      return inner;
    }
    if (/^\d/.test(t)) return { kind: 'num', value: Number(t) };
    if (/^[A-Za-z_]/.test(t)) {
      if (peek() === '(') {
        if (!(t in FORMULA_FNS)) throw new FormulaError(`Unknown function "${t}"`);
        const fn = t as FormulaFn;
        take('(');
        const args: FormulaNode[] = [expr()];
        while (peek() === ',') {
          take();
          args.push(expr());
        }
        take(')');
        if (args.length !== FORMULA_FNS[fn]) throw new FormulaError(`${fn}() takes ${FORMULA_FNS[fn]} argument${FORMULA_FNS[fn] === 1 ? '' : 's'}`);
        if (RATE_SECONDS[fn] && !formulaRefs(args[0]!).length) throw new FormulaError(`${fn}() needs a query`);
        return { kind: 'call', fn, args };
      }
      return { kind: 'ref', name: t };
    }
    throw new FormulaError(`Unexpected "${t}"`);
  };
  if (!toks.length) throw new FormulaError('The formula is empty');
  const node = expr();
  if (i < toks.length) throw new FormulaError(`Unexpected "${toks[i]}"`);
  return node;
}

/** Query names a formula refers to, in order of first use. */
export function formulaRefs(node: FormulaNode, out: string[] = []): string[] {
  switch (node.kind) {
    case 'ref':
      if (!out.includes(node.name)) out.push(node.name);
      break;
    case 'neg':
      formulaRefs(node.arg, out);
      break;
    case 'bin':
      formulaRefs(node.left, out);
      formulaRefs(node.right, out);
      break;
    case 'call':
      for (const a of node.args) formulaRefs(a, out);
      break;
  }
  return out;
}

function evalAt(node: FormulaNode, values: Record<string, number | null>, seconds: (query: string) => number): number | null {
  switch (node.kind) {
    case 'num':
      return node.value;
    case 'ref':
      return values[node.name] ?? null;
    case 'neg': {
      const v = evalAt(node.arg, values, seconds);
      return v === null ? null : -v;
    }
    case 'bin': {
      const l = evalAt(node.left, values, seconds);
      const r = evalAt(node.right, values, seconds);
      if (l === null || r === null) return null;
      switch (node.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '/':
          return r === 0 ? null : l / r;
      }
      break;
    }
    case 'call': {
      if (node.fn === 'default_zero') return evalAt(node.args[0], values, seconds) ?? 0;
      const args = node.args.map((a) => evalAt(a, values, seconds));
      if (args.some((a) => a === null)) return null;
      const [a, b] = args as number[];
      const out = (() => {
        switch (node.fn) {
          case 'abs':
            return Math.abs(a);
          case 'sqrt':
            return Math.sqrt(a);
          case 'log2':
            return Math.log2(a);
          case 'log10':
            return Math.log10(a);
          case 'min':
            return Math.min(a, b);
          case 'max':
            return Math.max(a, b);
          case 'per_second':
          case 'per_minute':
          case 'per_hour':
            return (a / seconds(formulaRefs(node.args[0])[0]!)) * RATE_SECONDS[node.fn]!;
        }
      })();
      return Number.isFinite(out) ? out : null;
    }
  }
  return null;
}

/**
 * Evaluates a formula over query results. Series are joined by group: a grouped query's series
 * pair with same-group series of the others, while an ungrouped single series is broadcast to
 * every group. A group missing from a referenced query yields no output for that group.
 */
export function evaluateFormula(node: FormulaNode, results: Record<string, SeriesResult[]>, label: string, seconds: CountedSeconds): SeriesResult[] {
  const refs = formulaRefs(node);
  if (!refs.length) throw new FormulaError('A formula must use at least one query');
  for (const r of refs) if (!results[r]) throw new FormulaError(`Unknown query "${r}"`);
  const scalarLike = (name: string) => results[name].length === 1 && groupKey(results[name][0].group) === '*';
  const grouped = refs.filter((r) => !scalarLike(r));
  const index = new Map<string, Map<string, SeriesResult>>();
  for (const r of refs) index.set(r, new Map(results[r].map((s) => [groupKey(s.group), s])));

  let keys = ['*'];
  if (grouped.length) {
    keys = [...index.get(grouped[0])!.keys()];
    for (const r of grouped.slice(1)) keys = keys.filter((k) => index.get(r)!.has(k));
  }

  const out: SeriesResult[] = [];
  for (const key of keys) {
    const picked: Record<string, SeriesResult> = {};
    for (const r of refs) picked[r] = scalarLike(r) ? results[r][0] : index.get(r)!.get(key)!;
    const times = new Set<number>();
    for (const s of Object.values(picked)) for (const [t] of s.points) times.add(t);
    const lookups = Object.fromEntries(Object.entries(picked).map(([r, s]) => [r, new Map(s.points)]));
    const points: Point[] = [...times]
      .sort((a, b) => a - b)
      .map((t) => {
        const values: Record<string, number | null> = {};
        for (const r of refs) values[r] = lookups[r].get(t) ?? null;
        return [t, evalAt(node, values, (query) => seconds(query, t))];
      });
    const group = grouped.length ? picked[grouped[0]].group : {};
    const suffix = groupLabel(group);
    out.push({ group, label: suffix ? `${label} {${suffix}}` : label, points });
  }
  return out;
}
