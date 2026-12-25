// Evaluation math for query monitors: windows, detection modes (change, anomaly, forecast,
// outlier), the per-group state machine with hysteresis and no-data handling, and the summary
// wording. Pure functions: the engine (engine/querymonitor.ts) fetches data and persists results.
import { formatDurationSeconds } from './metrics-query';
import {
  breaches,
  DETAIL_GROUPS,
  formatMonitorValue,
  GROUP_STATUS_RANK,
  groupNoun,
  MAX_MONITOR_GROUPS,
  SEASON_SECONDS,
  type ChangeType,
  type Comparator,
  type Detection,
  type DetectionMode,
  type EvaluatedGroup,
  type GroupStatus,
  type MonitorBand,
  type MonitorThresholds,
  type NoDataPolicy,
  type QueryEvaluationDetails,
  type QueryMonitorConfig,
  type TemplateContext,
  type TemplateState,
} from './monitorquery';
import { groupKey, groupLabel, pickStep, reducePoints, type Point, type RangeReducer, type Reducer, type SeriesResult } from './query';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type AnomalyDetection = Extract<Detection, { mode: 'anomaly' }>;
export type ForecastDetection = Extract<Detection, { mode: 'forecast' }>;
export type OutlierDetection = Extract<Detection, { mode: 'outlier' }>;

// ---------------------------------------------------------------- windows

export interface EvalWindow {
  from: number;
  to: number;
  /** Bucket size in ms. */
  step: number;
}

/**
 * pickStep without its 15 s step: the metrics store buckets in whole 10 s granules and would widen
 * 15 s to 20 s (with a warning), so monitors ask for 20 s directly.
 */
export function monitorStep(rangeMs: number, maxPoints: number): number {
  const step = pickStep(rangeMs, maxPoints);
  return step === 15 * SECOND ? 20 * SECOND : step;
}

/**
 * Smallest bucket anomaly detection compares with past seasons. Exporters and scrapers commonly report
 * every 60 s (the OpenTelemetry SDK default): finer buckets would be full or empty depending on when a
 * report landed, so counts would look anomalous by phase alone.
 */
export const ANOMALY_MIN_STEP_MS = MINUTE;

/**
 * The window an evaluation at `now` looks at: `[now - delay - window, now - delay)`, with the end
 * aligned down to a whole bucket so partially filled buckets are not evaluated.
 */
export function evaluationWindow(c: Pick<QueryMonitorConfig, 'window' | 'evaluationDelaySeconds'> & { detection?: Detection }, now: number): EvalWindow {
  const windowMs = c.window * SECOND;
  const step = Math.max(monitorStep(windowMs, 300), c.detection?.mode === 'anomaly' ? ANOMALY_MIN_STEP_MS : 0);
  const to = Math.floor((now - (c.evaluationDelaySeconds || 0) * SECOND) / step) * step;
  return { from: to - windowMs, to, step };
}

export interface FetchRange {
  from: number;
  to: number;
  step: number;
  maxPoints: number;
}

/** History anomaly detection needs before the first evaluated point. */
export function anomalyHistoryMs(d: AnomalyDetection, step: number): number {
  const season = SEASON_SECONDS[d.seasonality] * SECOND;
  if (d.algorithm === 'basic') return Math.max(HOUR, 30 * step);
  return (d.algorithm === 'agile' ? 3 : 4) * season + HOUR;
}

/** The range and bucket size to query for an evaluation over `w` (history included). */
export function fetchRangeFor(c: Pick<QueryMonitorConfig, 'detection'>, w: EvalWindow): FetchRange {
  const d = c.detection;
  let from = w.from;
  if (d.mode === 'anomaly') from = w.from - anomalyHistoryMs(d, w.step);
  else if (d.mode === 'forecast') from = Math.min(w.from, w.to - d.lookbackSeconds * SECOND);
  if (from === w.from) return { from, to: w.to, step: w.step, maxPoints: 300 };
  const step = Math.max(w.step, monitorStep(w.to - from, 1500));
  return { from: Math.floor(from / step) * step, to: w.to, step, maxPoints: 1500 };
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** Bucket size of a series from its point spacing (a store may use coarser buckets than requested). */
export function seriesStep(points: Point[], requested: number): number {
  let min = Infinity;
  for (let i = 1; i < points.length; i++) {
    const d = points[i]![0] - points[i - 1]![0];
    if (d > 0 && d < min) min = d;
  }
  return Number.isFinite(min) ? Math.max(min, requested) : requested;
}

/** Points of the buckets that overlap `[from, to)` (timestamps are bucket starts). */
export function windowPoints(points: Point[], from: number, to: number, step: number): Point[] {
  return points.filter(([t]) => t + step > from && t < to);
}

const median = (values: number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

const mad = (values: number[], m = median(values)): number => median(values.map((v) => Math.abs(v - m)));

export interface WindowValue {
  value: number | null;
  /** Whether the window had data (and, with requireFullWindow, data from its start). */
  hasData: boolean;
}

/**
 * Reduces a series over the window; with `requireFullWindow`, data starting late counts as none. An
 * `overall` window was queried as a whole and holds one point.
 */
export function reduceWindow(points: Point[], w: { from: number; to: number }, step: number, aggregation: RangeReducer, requireFullWindow = false): WindowValue {
  const s = seriesStep(points, step);
  const pts = windowPoints(points, w.from, w.to, s).filter(([, v]) => finite(v));
  if (!pts.length) return { value: null, hasData: false };
  if (requireFullWindow) {
    const gaps: number[] = [];
    for (let i = 1; i < pts.length; i++) gaps.push(pts[i]![0] - pts[i - 1]![0]);
    const gap = gaps.length ? median(gaps) : s;
    if (pts[0]![0] >= w.from + Math.max(s, gap)) return { value: null, hasData: false };
  }
  return { value: reducePoints(pts, aggregation === 'overall' ? 'last' : aggregation), hasData: true };
}

// ---------------------------------------------------------------- change

export function changeValue(current: number | null, past: number | null, type: ChangeType): { value: number | null; reason?: string } {
  if (current === null) return { value: null };
  if (past === null) return { value: null, reason: 'No data in the comparison window' };
  if (type === 'absolute') return { value: current - past };
  if (past === 0) return current === 0 ? { value: 0 } : { value: null, reason: 'The earlier value is 0, so the percent change is undefined' };
  return { value: ((current - past) / Math.abs(past)) * 100 };
}

// ---------------------------------------------------------------- anomaly

export interface BandPoint {
  t: number;
  expected: number;
  lower: number;
  upper: number;
}

function sortedFinite(points: Point[]): { ts: number[]; vs: number[] } {
  const pts = points.filter((p): p is [number, number] => finite(p[1])).sort((a, b) => a[0] - b[0]);
  return { ts: pts.map((p) => p[0]), vs: pts.map((p) => p[1]) };
}

function lowerBound(arr: number[], x: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function std(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
}

/**
 * Expected value and band at each of `times`, from the series' own history:
 * - basic: mean and standard deviation of the last hour (at least 30 buckets);
 * - agile: median of the same time in the previous 3 seasons, shifted by the median recent
 *   deviation from it (so level shifts are absorbed within ~30 minutes); spread from the
 *   history's deviations (median absolute deviation);
 * - robust: median and median absolute deviation of the same time (±2 buckets) in the previous
 *   4 seasons, once at least 3 of them have data; ignores recent level shifts.
 * Null where there is not enough history.
 */
const ROBUST_MIN_SEASONS = 3;

export function anomalyBand(points: Point[], d: AnomalyDetection, step: number, times: number[]): (BandPoint | null)[] {
  const { ts, vs } = sortedFinite(points);
  const scale = std(vs);
  const width = (spread: number, expected: number) => Math.max(spread, Math.abs(expected) * 0.01, scale * 0.02, 1e-9) * d.deviations;
  const band = (t: number, expected: number, spread: number): BandPoint => {
    const w = width(spread, expected);
    return { t, expected, lower: expected - w, upper: expected + w };
  };

  if (d.algorithm === 'basic') {
    const span = Math.max(HOUR, 30 * step);
    const base = vs[0] ?? 0;
    const p1 = [0];
    const p2 = [0];
    for (const v of vs) {
      p1.push(p1[p1.length - 1]! + (v - base));
      p2.push(p2[p2.length - 1]! + (v - base) ** 2);
    }
    return times.map((t) => {
      const lo = lowerBound(ts, t - span);
      const hi = lowerBound(ts, t);
      const n = hi - lo;
      if (n < 5) return null;
      const m = (p1[hi]! - p1[lo]!) / n;
      const spread = Math.sqrt(Math.max(0, (p2[hi]! - p2[lo]!) / n - m * m));
      return band(t, m + base, spread);
    });
  }

  const season = SEASON_SECONDS[d.seasonality] * SECOND;
  const byTime = new Map<number, number>();
  ts.forEach((t, i) => byTime.set(t, vs[i]!));
  const at = (t: number) => byTime.get(Math.round(t / step) * step);

  if (d.algorithm === 'robust') {
    return times.map((t) => {
      const vals: number[] = [];
      let seasons = 0;
      for (let k = 1; k <= 4; k++) {
        const before = vals.length;
        for (let j = -2; j <= 2; j++) {
          const v = at(t - k * season + j * step);
          if (v !== undefined) vals.push(v);
        }
        if (vals.length > before) seasons++;
      }
      // With fewer seasons one unusual season drags the median and widens the band without bound.
      if (seasons < ROBUST_MIN_SEASONS) return null;
      const m = median(vals);
      return band(t, m, 1.4826 * mad(vals, m));
    });
  }

  // agile
  const seasonal = (t: number): number | null => {
    const vals: number[] = [];
    for (let k = 1; k <= 3; k++) {
      const v = at(t - k * season);
      if (v !== undefined) vals.push(v);
    }
    return vals.length ? median(vals) : null;
  };
  const rts: number[] = [];
  const rvs: number[] = [];
  ts.forEach((t, i) => {
    const s = seasonal(t);
    if (s !== null) {
      rts.push(t);
      rvs.push(vs[i]! - s);
    }
  });
  const first = times.length ? Math.min(...times) : Infinity;
  const history = rvs.slice(0, lowerBound(rts, first));
  const spread = history.length >= 5 ? 1.4826 * mad(history) : std(rvs);
  const shiftSpan = Math.max(30 * MINUTE, 6 * step);
  return times.map((t) => {
    const s = seasonal(t);
    if (s === null) return null;
    const recent = rvs.slice(lowerBound(rts, t - shiftSpan), lowerBound(rts, t));
    const shift = recent.length >= 3 ? median(recent) : 0;
    return band(t, s + shift, spread);
  });
}

const outside = (v: number, b: BandPoint, direction: AnomalyDetection['direction']) =>
  direction === 'above' ? v > b.upper : direction === 'below' ? v < b.lower : v > b.upper || v < b.lower;

export interface ScoredValue {
  value: number | null;
  hasData: boolean;
  reason?: string;
}

export function anomalyHistoryLabel(d: AnomalyDetection): string {
  if (d.algorithm === 'basic') return 'an hour of history';
  const unit = d.seasonality === 'hourly' ? 'hour' : d.seasonality === 'daily' ? 'day' : 'week';
  if (d.algorithm === 'robust') return `at least ${ROBUST_MIN_SEASONS} ${unit}s of history`;
  return `at least ${unit === 'hour' ? 'an' : 'a'} ${unit} of history`;
}

/** Percentage of the window's points outside the band (by direction). */
export function anomalyValue(points: Point[], d: AnomalyDetection, step: number, w: { from: number; to: number }): ScoredValue {
  const s = seriesStep(points, step);
  const pts = windowPoints(points, w.from, w.to, s).filter((p): p is [number, number] => finite(p[1]));
  if (!pts.length) return { value: null, hasData: false };
  const bands = anomalyBand(
    points,
    d,
    s,
    pts.map((p) => p[0]),
  );
  let evaluable = 0;
  let out = 0;
  pts.forEach(([, v], i) => {
    const b = bands[i];
    if (!b) return;
    evaluable++;
    if (outside(v, b, d.direction)) out++;
  });
  if (!evaluable) return { value: null, hasData: true, reason: `Not enough history yet (needs ${anomalyHistoryLabel(d)})` };
  return { value: (out / evaluable) * 100, hasData: true };
}

// ---------------------------------------------------------------- forecast

export interface LinearFit {
  /** Value at `origin`. */
  intercept: number;
  /** Change per hour. */
  slope: number;
  origin: number;
  /** Residual standard deviation. */
  sigma: number;
  n: number;
  meanX: number;
  sxx: number;
}

/** Least-squares line through the finite points in `[from, to)` (x in hours from `to`). */
export function linearFit(points: Point[], from: number, to: number): LinearFit | null {
  const pts = points.filter((p): p is [number, number] => finite(p[1]) && p[0] >= from && p[0] < to);
  if (pts.length < 2) return null;
  const xs = pts.map(([t]) => (t - to) / HOUR);
  const ys = pts.map(([, v]) => v);
  const n = pts.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i]! - meanX) ** 2;
    sxy += (xs[i]! - meanX) * (ys[i]! - meanY);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += (ys[i]! - (intercept + slope * xs[i]!)) ** 2;
  return { intercept, slope, origin: to, sigma: Math.sqrt(sse / Math.max(1, n - 2)), n, meanX, sxx };
}

export const forecastAt = (fit: LinearFit, t: number): number => fit.intercept + fit.slope * ((t - fit.origin) / HOUR);

/** The forecast line from `from` to `to` with a 95% prediction interval. */
export function forecastBand(fit: LinearFit, from: number, to: number, count = 24): BandPoint[] {
  const out: BandPoint[] = [];
  for (let i = 0; i <= count; i++) {
    const t = Math.round(from + ((to - from) * i) / count);
    const x = (t - fit.origin) / HOUR;
    const expected = forecastAt(fit, t);
    const w = 2 * fit.sigma * Math.sqrt(1 + 1 / fit.n + (x - fit.meanX) ** 2 / fit.sxx);
    out.push({ t, expected, lower: expected - w, upper: expected + w });
  }
  return out;
}

// ---------------------------------------------------------------- outlier

/**
 * Per timestamp, compares each group with the median of all groups reporting then (at least 3):
 * a point is an outlier when it is more than `tolerance` scaled median absolute deviations from the
 * median and at least `percent`% of the median away from it. A group's value is the percentage of
 * its window points that were outliers.
 */
export function outlierValues(series: SeriesResult[], d: OutlierDetection, step: number, w: { from: number; to: number }): Map<string, ScoredValue> {
  const perGroup = series.map((s) => {
    const st = seriesStep(s.points, step);
    return { key: groupKey(s.group), points: new Map(windowPoints(s.points, w.from, w.to, st).filter((p): p is [number, number] => finite(p[1]))) };
  });
  const times = new Set<number>();
  for (const g of perGroup) for (const t of g.points.keys()) times.add(t);
  const counts = new Map(perGroup.map((g) => [g.key, { evaluable: 0, outliers: 0 }]));
  for (const t of times) {
    const present = perGroup.filter((g) => g.points.has(t));
    if (present.length < 3) continue;
    const vals = present.map((g) => g.points.get(t)!);
    const m = median(vals);
    const scaled = Math.max(1.4826 * mad(vals, m), 1e-9);
    for (const g of present) {
      const dev = Math.abs(g.points.get(t)! - m);
      const c = counts.get(g.key)!;
      c.evaluable++;
      if (dev > d.tolerance * scaled && dev >= (d.percent / 100) * Math.abs(m)) c.outliers++;
    }
  }
  const out = new Map<string, ScoredValue>();
  for (const g of perGroup) {
    const c = counts.get(g.key)!;
    if (!g.points.size) out.set(g.key, { value: null, hasData: false });
    else if (!c.evaluable) out.set(g.key, { value: null, hasData: true, reason: 'Outlier detection needs at least 3 groups reporting at the same time' });
    else out.set(g.key, { value: (c.outliers / c.evaluable) * 100, hasData: true });
  }
  return out;
}

// ---------------------------------------------------------------- samples

/** One group's input to the state machine for one evaluation. */
export interface GroupSample {
  key: string;
  group: Record<string, string>;
  label: string;
  value: number | null;
  /** Whether the window had data for the group (drives no-data handling). */
  hasData: boolean;
  /** Why `value` is null although there is data, e.g. "Not enough history yet". */
  reason?: string | null;
  /** Fixed state (error tracking and composites), bypassing the thresholds. */
  status?: GroupStatus;
}

export interface EvaluationData {
  /** Evaluated output series (formula or visible query), covering the fetched range. */
  series: SeriesResult[];
  step: number;
  /** change: the output over the comparison window. */
  past?: SeriesResult[];
}

export interface SampledGroups {
  samples: GroupSample[];
  /** Anomaly band or forecast line per group key (only where computed). */
  bands: Map<string, BandPoint[]>;
}

/** Group values for an evaluation over window `w` (ungrouped monitors always get a "*" sample). */
export function sampleGroups(c: QueryMonitorConfig, data: EvaluationData, w: EvalWindow, grouped: boolean): SampledGroups {
  const d = c.detection;
  const bands = new Map<string, BandPoint[]>();
  const samples: GroupSample[] = [];
  const base = (s: SeriesResult) => ({ key: groupKey(s.group), group: s.group, label: groupLabel(s.group) });
  const outliers = d.mode === 'outlier' ? outlierValues(data.series, d, data.step, w) : null;
  const pastByKey = new Map((data.past ?? []).map((s) => [groupKey(s.group), s]));

  for (const s of data.series) {
    const b = base(s);
    switch (d.mode) {
      case 'threshold': {
        samples.push({ ...b, ...reduceWindow(s.points, w, data.step, c.aggregation, c.requireFullWindow) });
        break;
      }
      case 'change': {
        const cur = reduceWindow(s.points, w, data.step, c.aggregation, c.requireFullWindow);
        const shift = d.compareToSeconds * SECOND;
        const pastSeries = pastByKey.get(b.key);
        const past = pastSeries ? reduceWindow(pastSeries.points, { from: w.from - shift, to: w.to - shift }, data.step, c.aggregation) : { value: null, hasData: false };
        const ch = changeValue(cur.value, past.value, d.changeType);
        samples.push({ ...b, value: ch.value, hasData: cur.hasData, reason: cur.hasData ? (ch.reason ?? null) : null });
        break;
      }
      case 'anomaly': {
        const r = anomalyValue(s.points, d, data.step, w);
        if (c.requireFullWindow && r.hasData && !reduceWindow(s.points, w, data.step, 'count', true).hasData) {
          samples.push({ ...b, value: null, hasData: false });
          break;
        }
        samples.push({ ...b, value: r.value, hasData: r.hasData, reason: r.reason ?? null });
        break;
      }
      case 'forecast': {
        const fresh = reduceWindow(s.points, w, data.step, 'count', c.requireFullWindow);
        const fit = linearFit(s.points, w.to - d.lookbackSeconds * SECOND, w.to);
        if (!fit) {
          samples.push({ ...b, value: null, hasData: fresh.hasData, reason: fresh.hasData ? 'Not enough points to fit a trend' : null });
          break;
        }
        const horizonEnd = w.to + d.horizonSeconds * SECOND;
        bands.set(b.key, forecastBand(fit, w.to, horizonEnd));
        samples.push({ ...b, value: forecastAt(fit, horizonEnd), hasData: fresh.hasData });
        break;
      }
      case 'outlier': {
        const r = outliers!.get(b.key) ?? { value: null, hasData: false };
        const fresh = c.requireFullWindow ? reduceWindow(s.points, w, data.step, 'count', true).hasData : r.hasData;
        samples.push({ ...b, value: fresh ? r.value : null, hasData: fresh, reason: fresh ? (r.reason ?? null) : null });
        break;
      }
    }
  }
  if (!grouped && !samples.some((s) => s.key === '*')) {
    // An ungrouped monitor watches one series; without data it still has its "*" group.
    const only = samples.length === 1 ? samples[0]! : null;
    samples.length = 0;
    samples.push(only ? { ...only, key: '*', group: {}, label: '' } : { key: '*', group: {}, label: '', value: null, hasData: false });
  }
  return { samples, bands };
}

// ---------------------------------------------------------------- state machine

export interface GroupState {
  key: string;
  group: Record<string, string>;
  label: string;
  status: GroupStatus;
  reason: string | null;
  value: number | null;
  /** When the status last changed (epoch ms). */
  since: number;
  lastEvaluatedAt: number | null;
  lastDataAt: number | null;
  lastNotifiedAt: number | null;
}

export const NO_DATA_REASON = 'No data';
/** The group has no data but keeps its state (no-data action "ignore"/"last", or not silent long enough). */
export const NO_DATA_KEPT_REASON = 'No data (state kept)';
/** Groups held in a state by the no-data policy are dropped after this long without data. */
export const NO_DATA_HOLD_MS = DAY;

export interface StepConfig {
  thresholds: MonitorThresholds;
  comparator: Comparator;
  noData: NoDataPolicy;
  windowSeconds: number;
  /** Ungrouped monitors keep their single "*" group however long it has no data. */
  grouped: boolean;
  maxGroups?: number;
}

/** Next status for a value, with hysteresis: a state is left only past its recovery value. */
export function classifyValue(value: number, prev: GroupStatus | null, t: MonitorThresholds, c: Comparator): GroupStatus {
  const warning = finite(t.warning) ? t.warning : null;
  const critRecovery = finite(t.criticalRecovery) ? t.criticalRecovery : t.critical;
  const warnRecovery = finite(t.warningRecovery) ? t.warningRecovery : warning;
  if (prev === 'alert') {
    if (breaches(value, critRecovery, c)) return 'alert';
    if (warnRecovery !== null && breaches(value, warnRecovery, c)) return 'warn';
    return 'ok';
  }
  if (breaches(value, t.critical, c)) return 'alert';
  if (prev === 'warn') return warnRecovery !== null && breaches(value, warnRecovery, c) ? 'warn' : 'ok';
  return warning !== null && breaches(value, warning, c) ? 'warn' : 'ok';
}

export interface StepResult {
  groups: GroupState[];
  removed: GroupState[];
  /** Status changes in this evaluation (new groups have `from: null`). */
  changes: { key: string; from: GroupStatus | null; to: GroupStatus }[];
  /** Keys of groups without data in this evaluation. */
  silent: Set<string>;
  warnings: string[];
}

const valueDriven = (g: GroupState) => g.reason === null || g.reason === NO_DATA_KEPT_REASON;

/** Applies one evaluation's samples to the previous group states. */
export function stepGroups(c: StepConfig, prev: GroupState[], samples: GroupSample[], now: number): StepResult {
  const byKey = new Map(prev.map((g) => [g.key, g]));
  const groups: GroupState[] = [];
  const removed: GroupState[] = [];
  const changes: StepResult['changes'] = [];
  const silent = new Set<string>();
  const warnings: string[] = [];
  const seen = new Set<string>();
  const max = c.maxGroups ?? MAX_MONITOR_GROUPS;
  let room = Math.max(0, max - prev.length);
  let dropped = 0;
  const afterMs = Math.max(0, c.noData.afterSeconds) * SECOND;

  const push = (p: GroupState | undefined, next: GroupState) => {
    if (!p || p.status !== next.status) {
      next.since = now;
      changes.push({ key: next.key, from: p?.status ?? null, to: next.status });
    }
    groups.push(next);
  };

  /** A group without data in this evaluation. */
  const quiet = (p: GroupState, sample?: GroupSample) => {
    silent.add(p.key);
    const lastData = p.lastDataAt ?? p.since;
    const silentFor = now - lastData;
    const next: GroupState = { ...p, group: sample?.group ?? p.group, label: sample?.label || p.label, value: null, lastEvaluatedAt: now };
    const held = (status: GroupStatus) => status !== 'ok' && (p.reason === NO_DATA_REASON || c.noData.action === 'last');
    if (silentFor >= afterMs) {
      switch (c.noData.action) {
        case 'alert':
          next.status = 'alert';
          next.reason = NO_DATA_REASON;
          break;
        case 'warn':
          next.status = 'warn';
          next.reason = NO_DATA_REASON;
          break;
        case 'resolve':
          next.status = 'ok';
          next.reason = NO_DATA_REASON;
          break;
        default:
          if (p.status !== 'no_data') next.reason = NO_DATA_KEPT_REASON;
      }
    } else if (p.status !== 'no_data' && p.reason !== NO_DATA_REASON) next.reason = NO_DATA_KEPT_REASON;
    const keep = !c.grouped && p.key === '*';
    const limit = held(next.status) ? Math.max(afterMs, 2 * c.windowSeconds * SECOND, NO_DATA_HOLD_MS) : Math.max(afterMs, 2 * c.windowSeconds * SECOND);
    if (!keep && silentFor >= limit) {
      removed.push(p);
      return;
    }
    push(p, next);
  };

  for (const s of samples) {
    if (seen.has(s.key)) continue;
    seen.add(s.key);
    const p = byKey.get(s.key);
    if (!p && (c.grouped ? s.key === '*' && samples.length > 1 : s.key !== '*')) continue;
    if (!p) {
      if (room <= 0) {
        dropped++;
        continue;
      }
      room--;
    }
    if (!s.hasData) {
      if (p) quiet(p, s);
      else {
        silent.add(s.key);
        push(undefined, {
          key: s.key,
          group: s.group,
          label: s.label,
          status: 'no_data',
          reason: NO_DATA_REASON,
          value: null,
          since: now,
          lastEvaluatedAt: now,
          lastDataAt: null,
          lastNotifiedAt: null,
        });
      }
      continue;
    }
    const base = { key: s.key, group: s.group, label: s.label, since: p?.since ?? now, lastEvaluatedAt: now, lastDataAt: now, lastNotifiedAt: p?.lastNotifiedAt ?? null };
    if (s.status) {
      push(p, { ...base, status: s.status, reason: s.reason ?? null, value: s.value });
    } else if (s.value === null) {
      // Data, but nothing to compare yet (e.g. no history for anomaly detection): keep a value-driven state.
      const status = p && valueDriven(p) && p.status !== 'no_data' ? p.status : 'ok';
      push(p, { ...base, status, reason: s.reason ?? null, value: null });
    } else {
      const prevStatus = p && valueDriven(p) ? p.status : null;
      push(p, { ...base, status: classifyValue(s.value, prevStatus, c.thresholds, c.comparator), reason: null, value: s.value });
    }
  }

  for (const p of prev) {
    if (seen.has(p.key)) continue;
    if (c.grouped ? p.key === '*' : p.key !== '*') {
      // The monitor's grouping changed: groups of the old shape are dropped.
      removed.push(p);
      continue;
    }
    quiet(p);
  }
  if (dropped) warnings.push(`Only ${max} groups are tracked per monitor; ${dropped} more were ignored`);
  return { groups, removed, changes, silent, warnings };
}

// ---------------------------------------------------------------- monitor level and wording

export function groupCounts(groups: Pick<EvaluatedGroup, 'status'>[]): Record<GroupStatus, number> {
  const counts: Record<GroupStatus, number> = { ok: 0, warn: 0, alert: 0, no_data: 0 };
  for (const g of groups) counts[g.status]++;
  return counts;
}

/** The worst group status (no groups counts as no data). */
export function monitorLevel(groups: Pick<EvaluatedGroup, 'status'>[]): GroupStatus {
  let level: GroupStatus = groups.length ? 'ok' : 'no_data';
  let rank = -1;
  for (const g of groups) {
    if (GROUP_STATUS_RANK[g.status] > rank) {
      rank = GROUP_STATUS_RANK[g.status];
      level = g.status;
    }
  }
  if (level === 'no_data' && groups.some((g) => g.status === 'ok')) return 'ok';
  return level;
}

/** Monitor status implied by the group states: pending while every group lacks data. */
export function levelStatus(level: GroupStatus): 'up' | 'degraded' | 'down' | 'pending' {
  return level === 'alert' ? 'down' : level === 'warn' ? 'degraded' : level === 'no_data' ? 'pending' : 'up';
}

const higherIsWorse = (c: Comparator) => c === '>' || c === '>=';

/** Sorts worst first: by status, then by value in the alerting direction. */
export function sortGroups<T extends Pick<EvaluatedGroup, 'status' | 'value' | 'label'>>(groups: T[], comparator: Comparator = '>'): T[] {
  const dir = higherIsWorse(comparator) ? -1 : 1;
  return [...groups].sort((a, b) => {
    const r = GROUP_STATUS_RANK[b.status] - GROUP_STATUS_RANK[a.status];
    if (r) return r;
    if (a.value === null || b.value === null) return a.value === null ? (b.value === null ? a.label.localeCompare(b.label) : 1) : -1;
    return a.value === b.value ? a.label.localeCompare(b.label) : (a.value - b.value) * dir;
  });
}

export interface SummaryOptions {
  comparator: Comparator;
  thresholds: MonitorThresholds;
  detection: Detection;
  unit?: string | null;
  /** Group-by keys (for "hosts", "services"...); empty when ungrouped. */
  groupBy: string[];
}

/** "2 of 12 hosts alerting; max 97.2% > 90%", "All 12 hosts OK; max 42%", "No data". */
export function summarizeGroups(groups: EvaluatedGroup[], o: SummaryOptions): string {
  const fmt = (v: number) => formatMonitorValue(v, o.detection, o.unit);
  const counts = groupCounts(groups);
  const total = groups.length;
  const sorted = sortGroups(groups, o.comparator);
  const values = groups.map((g) => g.value).filter(finite);
  const extreme = values.length ? (higherIsWorse(o.comparator) ? Math.max(...values) : Math.min(...values)) : null;
  const word = higherIsWorse(o.comparator) ? 'max' : 'min';
  const warning = finite(o.thresholds.warning) ? o.thresholds.warning : null;
  if (!o.groupBy.length || (total === 1 && groups[0]!.key === '*')) {
    const g = groups[0];
    if (!g || (g.value === null && (g.status === 'no_data' || g.reason === NO_DATA_REASON || g.reason === NO_DATA_KEPT_REASON))) {
      return g && g.status !== 'no_data' && g.status !== 'ok' ? `No data (${g.status === 'alert' ? 'alerting' : 'warning'})` : 'No data';
    }
    if (g.value === null) return g.reason ?? 'No value';
    if (g.status === 'alert') return `${fmt(g.value)} ${o.comparator} ${fmt(o.thresholds.critical)}`;
    if (g.status === 'warn' && warning !== null) return `${fmt(g.value)} ${o.comparator} ${fmt(warning)} (warning)`;
    return `${fmt(g.value)} (OK)`;
  }
  const noun = groupNoun(o.groupBy, total);
  if (!total) return `No data`;
  const noData = groups.filter((g) => g.value === null).length;
  const tail = noData && noData < total ? `; ${noData} without data` : '';
  if (counts.alert || counts.warn) {
    const level = counts.alert ? 'alert' : 'warn';
    const n = counts[level];
    const worst = sorted[0]!;
    const threshold = level === 'alert' ? o.thresholds.critical : warning;
    const cond =
      worst.value !== null && threshold !== null ? `; ${word} ${fmt(worst.value)} ${o.comparator} ${fmt(threshold)}` : worst.reason ? ` (${worst.reason.toLowerCase()})` : '';
    return `${n} of ${total} ${noun} ${level === 'alert' ? 'alerting' : 'warning'}${cond}${tail}`;
  }
  if (noData === total) return `No data from ${total} ${noun}`;
  return `All ${total} ${noun} OK${extreme !== null ? `; ${word} ${fmt(extreme)}` : ''}${tail}`;
}

/** `details.query` for one evaluation: worst groups first, capped. */
export function buildEvaluationDetails(
  groups: GroupState[],
  o: Partial<SummaryOptions> & { window?: { from: number; to: number }; warnings: string[]; level?: GroupStatus },
): QueryEvaluationDetails {
  const evaluated = sortGroups(groups.map(toEvaluatedGroup), o.comparator ?? '>');
  const level = o.level ?? monitorLevel(evaluated);
  return {
    level,
    value: evaluated[0]?.value ?? null,
    unit: o.unit ?? null,
    ...(o.comparator ? { comparator: o.comparator } : {}),
    ...(o.thresholds ? { thresholds: o.thresholds } : {}),
    ...(o.detection ? { detection: o.detection.mode as DetectionMode } : {}),
    ...(o.window ? { window: o.window } : {}),
    counts: groupCounts(evaluated),
    total: evaluated.length,
    groups: evaluated.slice(0, DETAIL_GROUPS),
    warnings: o.warnings,
  };
}

export const toEvaluatedGroup = (g: GroupState): EvaluatedGroup => ({ key: g.key, group: g.group, label: g.label, status: g.status, value: g.value, reason: g.reason });

/** Series for charts: the anomaly band or forecast line of a group. */
export function toMonitorBand(kind: 'anomaly' | 'forecast', group: Record<string, string>, label: string, band: BandPoint[]): MonitorBand {
  return {
    group,
    label,
    kind,
    expected: band.map((b) => [b.t, b.expected]),
    upper: band.map((b) => [b.t, b.upper]),
    lower: band.map((b) => [b.t, b.lower]),
  };
}

/** "5m window, 10s buckets": a short note for warnings about coarse windows. */
export function coarseWindowWarning(windowSeconds: number, step: number): string | null {
  const buckets = Math.floor((windowSeconds * SECOND) / step);
  if (buckets >= 3) return null;
  return `The ${formatDurationSeconds(windowSeconds)} window holds only ${buckets || 1} ${formatDurationSeconds(step / SECOND)} bucket${buckets === 1 ? '' : 's'} at this resolution; use a longer window for steadier results`;
}

/**
 * What an evaluation would have compared with the thresholds at the end of each bucket in `range`:
 * the window ending there, reduced like `reduceWindow`. Points are bucket starts, and a bucket ending
 * after `range.to` is left out like the partial bucket an evaluation skips. Buckets coarser than the
 * evaluation's `evalStep` approximate it: sums cover the window's length even when a bucket overruns
 * it, and counts are in `evalStep` buckets.
 */
export function rollingWindowPoints(points: Point[], range: { from: number; to: number }, step: number, windowMs: number, aggregation: Reducer, evalStep: number): Point[] {
  const s = seriesStep(points, step);
  const ts: number[] = [];
  const sums = [0];
  const vs: number[] = [];
  for (const [t, v] of points) {
    if (!finite(v)) continue;
    ts.push(t);
    vs.push(v);
    sums.push(sums[sums.length - 1]! + v);
  }
  const covered = Math.ceil(windowMs / s) * s;
  const out: Point[] = [];
  let lo = 0;
  let hi = 0;
  for (let t = Math.ceil(range.from / s) * s; t + s <= range.to; t += s) {
    while (hi < ts.length && ts[hi]! < t + s) hi++;
    while (lo < hi && ts[lo]! + s <= t + s - windowMs) lo++;
    const n = hi - lo;
    if (!n) {
      out.push([t, null]);
      continue;
    }
    let v: number;
    if (aggregation === 'sum') v = ((sums[hi]! - sums[lo]!) * windowMs) / covered;
    else if (aggregation === 'avg') v = (sums[hi]! - sums[lo]!) / n;
    else if (aggregation === 'count') v = (n * s * windowMs) / (covered * evalStep);
    else if (aggregation === 'last') v = vs[hi - 1]!;
    else {
      v = vs[lo]!;
      for (let i = lo + 1; i < hi; i++) v = aggregation === 'max' ? Math.max(v, vs[i]!) : Math.min(v, vs[i]!);
    }
    out.push([t, v]);
  }
  return out;
}

/** The worst point of each `step` bucket (the highest when higher values breach), so a short breach stays visible on a coarse chart. */
export function worstPerBucket(points: Point[], step: number, comparator: Comparator): Point[] {
  const high = higherIsWorse(comparator);
  const out: Point[] = [];
  for (const [t, v] of points) {
    const b = Math.floor(t / step) * step;
    const last = out[out.length - 1];
    if (!last || last[0] !== b) out.push([b, v]);
    else if (v !== null && (last[1] === null || (high ? v > last[1] : v < last[1]))) last[1] = v;
  }
  return out;
}

// ---------------------------------------------------------------- notification templates

export interface TemplateInput {
  state: TemplateState;
  value: number | null;
  thresholds: MonitorThresholds;
  comparator: Comparator;
  detection: Detection;
  unit?: string | null;
  monitorName: string;
  monitorUrl: string;
  label: string;
  group: Record<string, string>;
  windowSeconds: number;
  /** When the group (or monitor) last started alerting or warning (epoch ms). */
  lastTriggeredAt?: number | null;
}

/** Values for renderMonitorMessage. */
export function templateContext(i: TemplateInput): TemplateContext {
  const fmt = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '' : formatMonitorValue(v, i.detection, i.unit));
  return {
    state: i.state,
    values: {
      value: i.value === null ? 'no data' : fmt(i.value),
      threshold: fmt(i.thresholds.critical),
      warn_threshold: fmt(i.thresholds.warning),
      comparator: i.comparator,
      'monitor.name': i.monitorName,
      'monitor.url': i.monitorUrl,
      group: i.label,
      window: formatDurationSeconds(i.windowSeconds),
      last_triggered_at: i.lastTriggeredAt ? new Date(i.lastTriggeredAt).toISOString() : '',
    },
    tags: i.group,
  };
}

/** Template state of a group status (`recovery` for ok, used when a group recovers). */
export function templateState(status: GroupStatus, reason?: string | null): TemplateState {
  if (status === 'no_data' || (reason === NO_DATA_REASON && status !== 'ok')) return 'no_data';
  return status === 'alert' ? 'alert' : status === 'warn' ? 'warning' : 'recovery';
}
