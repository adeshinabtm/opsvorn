// Pure transformations of grid-aligned series: fills, the function library (rates, smoothing,
// ranking, algorithms) and per-series statistics. Everything here is synchronous and side-effect
// free so it can be unit tested on known data.
import type { FillMode, FunctionParamValue, RankReducer } from '../../shared/metrics-query';
import { functionParams } from '../../shared/metrics-query';
import type { MetricBand, MetricSeriesStats } from '../../shared/metrics';

export type Values = (number | null)[];

export interface EvalSeries {
  group: Record<string, string>;
  values: Values;
  unit: string | null;
  band?: MetricBand;
  /** Points past the end of the grid (forecasts), one per step. */
  extension?: Values;
}

export interface FnContext {
  /** Grid step in seconds. */
  stepSec: number;
  /** Unix time of the first point, in seconds. */
  startSec: number;
  warn(message: string): void;
}

// ---------------------------------------------------------------- fill

/**
 * Fills runs of missing points no longer than `limitPoints` (Infinity: any length). With
 * `interiorOnly`, runs at either end (before the first or after the last point) stay empty.
 */
export function applyFill(values: Values, mode: FillMode, limitPoints: number, interiorOnly = false): Values {
  if (mode === 'null') return values;
  const out = values.slice();
  const n = out.length;
  let i = 0;
  while (i < n) {
    if (out[i] !== null) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && out[j] === null) j++;
    const len = j - i;
    const before = i > 0 ? (out[i - 1] as number) : null;
    const after = j < n ? (out[j] as number) : null;
    if (len <= limitPoints && (!interiorOnly || (before !== null && after !== null))) {
      if (mode === 'zero') {
        if (before !== null || after !== null) for (let k = i; k < j; k++) out[k] = 0;
      } else if (mode === 'last') {
        if (before !== null) for (let k = i; k < j; k++) out[k] = before;
      } else if (mode === 'linear') {
        if (before !== null && after !== null) {
          for (let k = i; k < j; k++) out[k] = before + ((after - before) * (k - i + 1)) / (len + 1);
        }
      }
    }
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------- helpers

/** Applies `f` to every present point (forecast extensions included). */
const map = (s: EvalSeries, f: (v: number) => number | null): EvalSeries => ({
  ...s,
  values: s.values.map((v) => (v === null ? null : finite(f(v)))),
  extension: s.extension?.map((v) => (v === null ? null : finite(f(v)))),
});

const mapAll = (series: EvalSeries[], f: (v: number) => number | null, unit?: (u: string | null) => string | null): EvalSeries[] =>
  series.map((s) => ({ ...map(s, f), unit: unit ? unit(s.unit) : s.unit }));

function finite(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? null : v;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function present(values: Values): number[] {
  const out: number[] = [];
  for (const v of values) if (v !== null) out.push(v);
  return out;
}

/** Appends "/second" (or another period) to a unit, e.g. "request" → "request/second". */
export function perUnit(unit: string | null, period: 'second' | 'minute' | 'hour' = 'second'): string | null {
  if (!unit) return null;
  if (/\/(second|minute|hour)$/.test(unit)) return null;
  return `${unit}/${period}`;
}

/** "request/second" → "request" (rate × interval). */
export function stripPerSecond(unit: string | null): string | null {
  if (!unit) return null;
  return unit.endsWith('/second') ? unit.slice(0, -'/second'.length) : null;
}

export function reduceSeries(values: Values, by: RankReducer): number | null {
  const xs = present(values);
  if (!xs.length) return null;
  switch (by) {
    case 'mean':
      return xs.reduce((a, b) => a + b, 0) / xs.length;
    case 'max':
      return Math.max(...xs);
    case 'min':
      return Math.min(...xs);
    case 'last':
      return xs[xs.length - 1]!;
    case 'area':
      return xs.reduce((a, b) => a + b, 0);
    case 'norm':
      return Math.sqrt(xs.reduce((a, b) => a + b * b, 0));
  }
}

export function seriesStats(values: Values): MetricSeriesStats {
  let min: number | null = null;
  let max: number | null = null;
  let sum = 0;
  let count = 0;
  let last: number | null = null;
  for (const v of values) {
    if (v === null) continue;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
    sum += v;
    count++;
    last = v;
  }
  return { min, max, avg: count ? sum / count : null, last, sum: count ? sum : null, count };
}

// ---------------------------------------------------------------- the function library

type Impl = (series: EvalSeries[], params: FunctionParamValue[], ctx: FnContext) => EvalSeries[];


function running(values: Values, f: (v: number, acc: number) => number): Values {
  let acc = 0;
  return values.map((v) => (v === null ? null : (acc = f(v, acc))));
}

/** Change against the previous present point; `onReset` handles negative deltas. */
function delta(values: Values, perSecond: number | null, onReset?: (v: number, d: number) => number): Values {
  let prev: number | null = null;
  let prevIdx = -1;
  return values.map((v, i) => {
    if (v === null) return null;
    let out: number | null = null;
    if (prev !== null) {
      let d = v - prev;
      if (onReset && d < 0) d = onReset(v, d);
      out = perSecond === null ? d : d / ((i - prevIdx) * perSecond);
    }
    prev = v;
    prevIdx = i;
    return out;
  });
}

function movingRollup(values: Values, points: number, agg: string): Values {
  const out: Values = [];
  for (let i = 0; i < values.length; i++) {
    const win: number[] = [];
    for (let k = Math.max(0, i - points + 1); k <= i; k++) if (values[k] !== null) win.push(values[k] as number);
    if (!win.length) {
      out.push(agg === 'count' ? 0 : null);
      continue;
    }
    switch (agg) {
      case 'sum':
        out.push(win.reduce((a, b) => a + b, 0));
        break;
      case 'min':
        out.push(Math.min(...win));
        break;
      case 'max':
        out.push(Math.max(...win));
        break;
      case 'count':
        out.push(win.length);
        break;
      case 'median':
        out.push(median(win));
        break;
      default:
        out.push(win.reduce((a, b) => a + b, 0) / win.length);
    }
  }
  return out;
}

function ewma(values: Values, span: number): Values {
  const alpha = 2 / (span + 1);
  let s: number | null = null;
  return values.map((v) => {
    if (v === null) return null;
    s = s === null ? v : alpha * v + (1 - alpha) * s;
    return s;
  });
}

function rollingMedian(values: Values, span: number): Values {
  const half = Math.floor(span / 2);
  return values.map((v, i) => {
    if (v === null) return null;
    const win: number[] = [];
    for (let k = Math.max(0, i - half); k <= Math.min(values.length - 1, i + half); k++) if (values[k] !== null) win.push(values[k] as number);
    return median(win);
  });
}

function rank(series: EvalSeries[], n: number, by: RankReducer, order: 'asc' | 'desc'): EvalSeries[] {
  const scored = series.map((s, i) => ({ s, i, score: reduceSeries(s.values, by) }));
  scored.sort((a, b) => {
    if (a.score === null) return b.score === null ? a.i - b.i : 1;
    if (b.score === null) return -1;
    return order === 'desc' ? b.score - a.score || a.i - b.i : a.score - b.score || a.i - b.i;
  });
  return scored.slice(0, n).map((x) => x.s);
}

/** Rolling mean ± bounds × standard deviation of the previous points. */
export function anomalyBands(values: Values, bounds: number): { upper: Values; lower: Values } {
  const window = Math.min(60, Math.max(5, Math.round(values.length / 12)));
  const upper: Values = [];
  const lower: Values = [];
  for (let i = 0; i < values.length; i++) {
    const win: number[] = [];
    for (let k = Math.max(0, i - window); k < i; k++) if (values[k] !== null) win.push(values[k] as number);
    if (win.length < 3) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    const mean = win.reduce((a, b) => a + b, 0) / win.length;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - mean) ** 2, 0) / win.length);
    upper.push(mean + bounds * sd);
    lower.push(mean - bounds * sd);
  }
  return { upper, lower };
}

/**
 * Least-squares line through the recent trend (the newest third of the present points, at least
 * 10), projected `horizon` steps past the grid with a ± `deviations` prediction interval.
 */
export function linearForecast(values: Values, horizon: number, deviations: number) {
  const all: Array<[number, number]> = [];
  values.forEach((v, i) => v !== null && all.push([i, v]));
  if (all.length < 3) return null;
  const pts = all.slice(-Math.max(10, Math.ceil(all.length / 3)));
  const m = pts.length;
  const mx = pts.reduce((a, p) => a + p[0], 0) / m;
  const my = pts.reduce((a, p) => a + p[1], 0) / m;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - mx) ** 2;
    sxy += (x - mx) * (y - my);
  }
  const slope = sxx ? sxy / sxx : 0;
  const intercept = my - slope * mx;
  const resid = pts.reduce((a, [x, y]) => a + (y - (intercept + slope * x)) ** 2, 0);
  const sigma = m > 2 ? Math.sqrt(resid / (m - 2)) : 0;
  const at = (x: number) => intercept + slope * x;
  const spread = (x: number) => deviations * sigma * Math.sqrt(1 + 1 / m + (sxx ? (x - mx) ** 2 / sxx : 0));
  const n = values.length;
  const lastIdx = n - 1;
  const xs = Array.from({ length: horizon }, (_, j) => n + j);
  const anchor = (v: number): Values => values.map((_, i) => (i === lastIdx ? v : null));
  return {
    forecast: { values: anchor(at(lastIdx)), extension: xs.map(at) },
    upper: { values: anchor(at(lastIdx) + spread(lastIdx)), extension: xs.map((x) => at(x) + spread(x)) },
    lower: { values: anchor(at(lastIdx) - spread(lastIdx)), extension: xs.map((x) => at(x) - spread(x)) },
  };
}

/**
 * The quantile of cumulative histogram buckets, interpolated within a bucket as Prometheus does. Null
 * without observations or without the +Inf bucket, which holds the total.
 */
function bucketQuantile(q: number, buckets: Array<[le: number, count: number]>): number | null {
  buckets.sort((a, b) => a[0] - b[0]);
  const last = buckets.length - 1;
  if (last < 1 || buckets[last]![0] !== Infinity) return null;
  // Buckets are summed separately, so a late one can hold less than the bucket below it.
  for (let i = 1; i <= last; i++) buckets[i]![1] = Math.max(buckets[i]![1], buckets[i - 1]![1]);
  const total = buckets[last]![1];
  if (!(total > 0)) return null;
  const rank = q * total;
  const i = buckets.findIndex(([, count]) => count >= rank);
  if (i === last) return buckets[last - 1]![0];
  const [end, count] = buckets[i]!;
  if (i === 0) return end <= 0 || count === 0 ? end : end * (rank / count);
  const [start, below] = buckets[i - 1]!;
  return count === below ? end : start + (end - start) * ((rank - below) / (count - below));
}

function histogramQuantile(series: EvalSeries[], q: number, ctx: FnContext): EvalSeries[] {
  const groups = new Map<string, { group: Record<string, string>; buckets: Array<{ le: number; values: Values }> }>();
  for (const s of series) {
    const { le, ...group } = s.group;
    const bound = le === undefined ? NaN : /^\+?inf$/i.test(le) ? Infinity : Number(le);
    if (Number.isNaN(bound)) continue;
    const key = groupKey(group);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { group, buckets: [] }));
    g.buckets.push({ le: bound, values: s.values });
  }
  if (!groups.size && series.length) ctx.warn('histogram_quantile() needs the buckets of a histogram, grouped by le.');
  return [...groups.values()].map(({ group, buckets }) => ({
    group,
    unit: null,
    values: buckets[0]!.values.map((_, i) =>
      bucketQuantile(
        q,
        buckets.flatMap((b): Array<[number, number]> => {
          const v = b.values[i];
          return v === null || v === undefined ? [] : [[b.le, v]];
        }),
      ),
    ),
  }));
}

/** Unix times beyond this are in milliseconds: as seconds it is the year 5138. */
const MILLIS_FROM = 1e11;

function age(series: EvalSeries[], ctx: FnContext): EvalSeries[] {
  return series.map((s) => ({
    ...s,
    unit: 'second',
    values: s.values.map((v, i) => (v === null || v === undefined ? null : ctx.startSec + i * ctx.stepSec - (v > MILLIS_FROM ? v / 1000 : v))),
    extension: undefined,
  }));
}

function outliers(series: EvalSeries[], tolerance: number, pct: number, ctx: FnContext): EvalSeries[] {
  if (series.length < 3) {
    ctx.warn('outliers() needs at least 3 series to compare.');
    return [];
  }
  const n = series[0]?.values.length ?? 0;
  const outlying = series.map(() => 0);
  const presentCount = series.map((s) => present(s.values).length);
  for (let i = 0; i < n; i++) {
    const vals: Array<[number, number]> = [];
    series.forEach((s, si) => s.values[i] !== null && s.values[i] !== undefined && vals.push([si, s.values[i] as number]));
    if (vals.length < 3) continue;
    const med = median(vals.map((v) => v[1]));
    const mad = median(vals.map((v) => Math.abs(v[1] - med))) * 1.4826;
    for (const [si, v] of vals) if (Math.abs(v - med) > tolerance * mad && Math.abs(v - med) > 1e-12) outlying[si]!++;
  }
  return series.filter((_, si) => presentCount[si]! > 0 && (outlying[si]! / presentCount[si]!) * 100 > pct);
}

function countSeries(series: EvalSeries[], test: (v: number) => boolean): EvalSeries[] {
  if (!series.length) return [];
  const n = series[0]!.values.length;
  const values: Values = [];
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (const s of series) {
      const v = s.values[i];
      if (v !== null && v !== undefined && test(v)) c++;
    }
    values.push(c);
  }
  return [{ group: {}, values, unit: null }];
}

const COMBINE: Record<string, (vs: number[]) => number> = {
  sum: (vs) => vs.reduce((a, b) => a + b, 0),
  avg: (vs) => vs.reduce((a, b) => a + b, 0) / vs.length,
  min: (vs) => vs.reduce((a, b) => Math.min(a, b)),
  max: (vs) => vs.reduce((a, b) => Math.max(a, b)),
  count: (vs) => vs.length,
  median,
};

/** One series per value of `tags` (all series together when there are none), from the values present at each point. */
function combine(series: EvalSeries[], method: string, tags: string[]): EvalSeries[] {
  const groups = new Map<string, EvalSeries[]>();
  const kept = (s: EvalSeries) => Object.fromEntries(tags.flatMap((t) => (s.group[t] === undefined ? [] : [[t, s.group[t]]])));
  for (const s of series) {
    const key = groupKey(kept(s));
    const members = groups.get(key);
    if (members) members.push(s);
    else groups.set(key, [s]);
  }
  return [...groups.values()].map((members) => ({
    group: kept(members[0]!),
    unit: method === 'count' || members.some((s) => s.unit !== members[0]!.unit) ? null : members[0]!.unit,
    values: members[0]!.values.map((_, i) => {
      const present = members.flatMap((s) => (s.values[i] === null || s.values[i] === undefined ? [] : [s.values[i]!]));
      return present.length || method === 'count' ? COMBINE[method]!(present) : null;
    }),
  }));
}

const IMPLS: Record<string, Impl> = {
  abs: (series) => mapAll(series, Math.abs),
  log2: (series) => mapAll(series, (v) => (v > 0 ? Math.log2(v) : null), () => null),
  log10: (series) => mapAll(series, (v) => (v > 0 ? Math.log10(v) : null), () => null),
  sqrt: (series) => mapAll(series, (v) => (v >= 0 ? Math.sqrt(v) : null), () => null),
  cumsum: (series) => series.map((s) => ({ ...s, values: running(s.values, (v, acc) => acc + v), extension: undefined })),
  integral: (series, _p, ctx) => series.map((s) => ({ ...s, values: running(s.values, (v, acc) => acc + v * ctx.stepSec), extension: undefined })),
  diff: (series) => series.map((s) => ({ ...s, values: delta(s.values, null), extension: undefined })),
  monotonic_diff: (series) => series.map((s) => ({ ...s, values: delta(s.values, null, (v) => v), extension: undefined })),
  derivative: (series, _p, ctx) => series.map((s) => ({ ...s, values: delta(s.values, ctx.stepSec), unit: perUnit(s.unit), extension: undefined })),
  per_second: (series, _p, ctx) => mapAll(series, (v) => v / ctx.stepSec, (u) => perUnit(u)),
  per_minute: (series, _p, ctx) => mapAll(series, (v) => (v * 60) / ctx.stepSec, (u) => perUnit(u, 'minute')),
  per_hour: (series, _p, ctx) => mapAll(series, (v) => (v * 3600) / ctx.stepSec, (u) => perUnit(u, 'hour')),
  clamp_min: (series, [min]) => mapAll(series, (v) => Math.max(v, Number(min))),
  clamp_max: (series, [max]) => mapAll(series, (v) => Math.min(v, Number(max))),
  cutoff_min: (series, [t]) => mapAll(series, (v) => (v < Number(t) ? null : v)),
  cutoff_max: (series, [t]) => mapAll(series, (v) => (v > Number(t) ? null : v)),
  default_zero: (series) => series.map((s) => ({ ...s, values: s.values.map((v) => v ?? 0) })),
  moving_rollup: (series, [window, agg], ctx) => {
    const points = Math.max(1, Math.round(Number(window) / ctx.stepSec));
    return series.map((s) => ({ ...s, values: movingRollup(s.values, points, String(agg)), extension: undefined }));
  },
  top: (series, [n, by, order]) => rank(series, Number(n), by as RankReducer, order === 'asc' ? 'asc' : 'desc'),
  bottom: (series, [n, by]) => rank(series, Number(n), by as RankReducer, 'asc'),
  anomalies: (series, [, bounds]) =>
    series.flatMap((s) => {
      const band = anomalyBands(s.values, Number(bounds));
      return [
        { ...s, extension: undefined },
        { group: s.group, unit: s.unit, values: band.upper, band: 'upper' as const },
        { group: s.group, unit: s.unit, values: band.lower, band: 'lower' as const },
      ];
    }),
  forecast: (series, [, deviations]) =>
    series.flatMap((s) => {
      const horizon = Math.max(1, Math.round(s.values.length / 4));
      const f = linearForecast(s.values, horizon, Number(deviations));
      if (!f) return [{ ...s, extension: undefined }];
      return [
        { ...s, extension: undefined },
        { group: s.group, unit: s.unit, band: 'forecast' as const, ...f.forecast },
        { group: s.group, unit: s.unit, band: 'upper' as const, ...f.upper },
        { group: s.group, unit: s.unit, band: 'lower' as const, ...f.lower },
      ];
    }),
  outliers: (series, [, tolerance, pct], ctx) => outliers(series, Number(tolerance), Number(pct), ctx),
  histogram_quantile: (series, [q], ctx) => histogramQuantile(series, Number(q), ctx),
  age: (series, _p, ctx) => age(series, ctx),
  count_nonzero: (series) => countSeries(series, (v) => v !== 0),
  count_not_null: (series) => countSeries(series, () => true),
  combine: (series, [method, tags]) => combine(series, String(method), String(tags).split(',').filter(Boolean)),
};
for (const n of [3, 5, 10, 20]) IMPLS[`ewma_${n}`] = (series) => series.map((s) => ({ ...s, values: ewma(s.values, n), extension: undefined }));
for (const n of [3, 5, 7, 9]) IMPLS[`median_${n}`] = (series) => series.map((s) => ({ ...s, values: rollingMedian(s.values, n), extension: undefined }));
for (const n of [5, 10, 15, 20]) {
  IMPLS[`top${n}`] = (series, [by]) => rank(series, n, by as RankReducer, 'desc');
  IMPLS[`bottom${n}`] = (series, [by]) => rank(series, n, by as RankReducer, 'asc');
}

const RANKING = /^(top|bottom)(\d+)?$/;
/** Functions that only make sense on the measured series: they drop anomaly / forecast bands. */
const BASE_ONLY = new Set(['anomalies', 'forecast', 'outliers', 'histogram_quantile', 'count_nonzero', 'count_not_null', 'combine']);

const groupKey = (g: Record<string, string>) => JSON.stringify(Object.entries(g).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Applies a library function (not the time-shift family, which needs the store). */
export function applyFunction(name: string, series: EvalSeries[], params: readonly FunctionParamValue[], ctx: FnContext): EvalSeries[] {
  const impl = IMPLS[name];
  if (!impl) throw new Error(`unknown function ${name}`);
  const all = functionParams(name, params);
  const base = series.filter((s) => !s.band);
  if (RANKING.test(name)) {
    // rank the measured series; each kept series keeps its bands
    const kept = impl(base, all, ctx);
    return kept.flatMap((k) => [k, ...series.filter((s) => s.band && groupKey(s.group) === groupKey(k.group))]);
  }
  return BASE_ONLY.has(name) ? impl(base, all, ctx) : impl(series, all, ctx);
}

export const TIMESHIFT_FUNCTIONS: Readonly<Record<string, number | null>> = {
  timeshift: null,
  hour_before: -3600,
  day_before: -86_400,
  week_before: -604_800,
  month_before: -28 * 86_400,
};
