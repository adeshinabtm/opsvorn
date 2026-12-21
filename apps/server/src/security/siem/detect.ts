// Pure detection math shared by live evaluation and backtests (unit-tested without a database).
import type { SiemBacktestSignal, SiemEntity, SiemSeverity, SiemSeverityCase, ThresholdOperator } from '../../shared/siem';
import { maxSeverity, SIEM_SEVERITY_RANK } from '../../shared/siem';
import type { LogEntry } from '../../shared/logs';
import { countryCentroid, countryCode, haversineKm } from './geo';

export function passes(value: number, op: ThresholdOperator, threshold: number): boolean {
  return op === '>' ? value > threshold : value >= threshold;
}

/** Severity for a measured value: the highest case it reaches, never below the rule's severity. */
export function severityForValue(base: SiemSeverity, value: number, cases: SiemSeverityCase[] = []): SiemSeverity {
  let sev = base;
  for (const c of cases) if (value >= c.threshold) sev = maxSeverity(sev, c.severity);
  return sev;
}

export interface SlidingResult {
  /** Highest measured value of a window ending in the evaluated range. */
  peak: number;
  /** First event of the range at which the window passed the threshold. */
  crossedAt: number;
  /** Events inside the evaluated range. */
  fresh: number;
  first: number;
  last: number;
}

/**
 * Distinct values in a sliding window ending at each event of [from, ∞), for events sorted by time.
 * Returns null when no window passes the threshold.
 */
export function slidingDistinct(events: { t: number; v: string }[], windowMs: number, from: number, op: ThresholdOperator, threshold: number): SlidingResult | null {
  const counts = new Map<string, number>();
  let start = 0;
  let peak = 0;
  let crossedAt = Number.NaN;
  let fresh = 0;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    counts.set(e.v, (counts.get(e.v) ?? 0) + 1);
    while (events[start]!.t < e.t - windowMs) {
      const old = events[start]!.v;
      const n = (counts.get(old) ?? 1) - 1;
      if (n <= 0) counts.delete(old);
      else counts.set(old, n);
      start++;
    }
    if (e.t < from) continue;
    fresh++;
    const distinct = counts.size;
    if (distinct > peak) peak = distinct;
    if (Number.isNaN(crossedAt) && passes(distinct, op, threshold)) crossedAt = e.t;
  }
  if (Number.isNaN(crossedAt) || events.length === 0) return null;
  return { peak, crossedAt, fresh, first: events[0]!.t, last: events[events.length - 1]!.t };
}

export interface AnomalyScore {
  anomalous: boolean;
  mean: number;
  stdDev: number;
  /** Standard deviations above the mean. */
  z: number;
}

/**
 * Compares a bucket with the buckets before it. The deviation is floored by the Poisson noise of the
 * mean (and 1), so a flat or empty history does not turn every small blip into an anomaly.
 */
export function anomalyScore(baseline: number[], value: number, sensitivity: number, minValue: number): AnomalyScore {
  const n = baseline.length;
  const mean = n ? baseline.reduce((a, b) => a + b, 0) / n : 0;
  const variance = n ? baseline.reduce((a, b) => a + (b - mean) ** 2, 0) / n : 0;
  const stdDev = Math.sqrt(variance);
  const floor = Math.max(stdDev, Math.sqrt(Math.max(mean, 0)), 1);
  const z = (value - mean) / floor;
  return { anomalous: value >= minValue && value > mean && z >= sensitivity, mean, stdDev, z };
}

/**
 * Checks that the steps of a sequence happened in order before `at` (the time of a final-step
 * event), all within `withinMs`. `stepTimes` holds the sorted event times of each step for one
 * entity. The latest qualifying events are used, which leaves the most room for earlier steps.
 */
export function matchSequence(stepTimes: number[][], at: number, minCounts: number[], withinMs: number): { start: number; counts: number[] } | null {
  const n = stepTimes.length;
  if (n === 0) return null;
  const lower = at - withinMs;
  const counts: number[] = new Array<number>(n).fill(0);
  const finals = stepTimes[n - 1]!.filter((t) => t <= at && t >= lower);
  const need = Math.max(1, minCounts[n - 1] ?? 1);
  if (finals.length < need) return null;
  counts[n - 1] = finals.length;
  let bound = finals[finals.length - need]!;
  for (let i = n - 2; i >= 0; i--) {
    const k = Math.max(1, minCounts[i] ?? 1);
    const cands = stepTimes[i]!.filter((t) => t < bound && t >= lower);
    if (cands.length < k) return null;
    counts[i] = cands.length;
    bound = cands[cands.length - k]!;
  }
  return { start: bound, counts };
}

export interface GeoPoint {
  lat: number;
  lon: number;
  country: string | null;
}

/** Where a login came from: precise coordinates when present, else the centroid of its country. */
export function geoPoint(country: string | null, lat: string | null, lon: string | null): GeoPoint | null {
  const code = countryCode(country);
  const la = lat === null ? Number.NaN : Number(lat);
  const lo = lon === null ? Number.NaN : Number(lon);
  if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0)) {
    return { lat: la, lon: lo, country: code };
  }
  if (!code) return null;
  const c = countryCentroid(code);
  return c ? { ...c, country: code } : null;
}

export interface TravelCheck {
  impossible: boolean;
  distanceKm: number;
  speedKmh: number;
  minutes: number;
}

/** Whether getting from `a` to `b` between the two times needs more than `maxSpeedKmh`. */
export function travelCheck(a: GeoPoint & { t: number }, b: GeoPoint & { t: number }, maxSpeedKmh: number, minDistanceKm: number): TravelCheck {
  const distanceKm = haversineKm(a, b);
  const hours = Math.max(0, b.t - a.t) / 3_600_000;
  // Same-instant logins far apart count as infinitely fast; 1 second avoids dividing by zero.
  const speedKmh = distanceKm / Math.max(hours, 1 / 3600);
  return {
    impossible: distanceKm >= minDistanceKm && speedKmh > maxSpeedKmh,
    distanceKm,
    speedKmh,
    minutes: hours * 60,
  };
}

/** What a detection reports; turned into a signal (or merged into an open one). */
export interface Detection {
  groupValues: Record<string, string>;
  groupKey: string;
  title: string;
  message: string;
  severity: SiemSeverity;
  entities: SiemEntity[];
  matchCount: number;
  firstSeen: number;
  lastSeen: number;
  samples: LogEntry[];
  facts: Record<string, string | number>;
}

export const MAX_SAMPLES = 10;

export function mergeSamples(newer: LogEntry[], older: LogEntry[], max = MAX_SAMPLES): LogEntry[] {
  const seen = new Set<string>();
  const out: LogEntry[] = [];
  for (const s of [...newer, ...older]) {
    const key = s.id || `${s.timestamp}\u0000${s.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  out.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
  return out.slice(0, max);
}

/**
 * Groups detections into the signals they would open, with the same rules as live evaluation:
 * a detection joins the latest signal of its suppression key while that signal is fresh
 * (last seen within `keepAliveMs`) and younger than `maxDurationMs`.
 */
export function simulateSignals(detections: (Detection & { suppressKey: string })[], keepAliveMs: number, maxDurationMs: number, limit = 500): SiemBacktestSignal[] {
  const sorted = [...detections].sort((a, b) => a.firstSeen - b.firstSeen);
  const open = new Map<string, SiemBacktestSignal & { first: number; last: number }>();
  const out: (SiemBacktestSignal & { first: number; last: number })[] = [];
  for (const d of sorted) {
    const cur = open.get(d.suppressKey);
    if (cur && d.firstSeen - cur.last <= keepAliveMs && d.lastSeen - cur.first <= maxDurationMs) {
      cur.count++;
      cur.matchCount += d.matchCount;
      cur.last = Math.max(cur.last, d.lastSeen);
      cur.lastSeen = new Date(cur.last).toISOString();
      if (SIEM_SEVERITY_RANK[d.severity] > SIEM_SEVERITY_RANK[cur.severity]) cur.severity = d.severity;
      cur.samples = mergeSamples(d.samples, cur.samples, 5);
      cur.message = d.message;
      continue;
    }
    const sig = {
      groupKey: d.groupKey,
      groupValues: d.groupValues,
      title: d.title,
      severity: d.severity,
      entities: d.entities,
      count: 1,
      matchCount: d.matchCount,
      firstSeen: new Date(d.firstSeen).toISOString(),
      lastSeen: new Date(d.lastSeen).toISOString(),
      message: d.message,
      samples: d.samples.slice(0, 5),
      first: d.firstSeen,
      last: d.lastSeen,
    };
    open.set(d.suppressKey, sig);
    out.push(sig);
  }
  return out
    .sort((a, b) => b.last - a.last)
    .slice(0, limit)
    .map(({ first: _f, last: _l, ...s }) => s);
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatMinutes(min: number): string {
  if (min < 1) return `${Math.max(1, Math.round(min * 60))} s`;
  if (min < 120) return `${Math.round(min)} min`;
  const h = min / 60;
  return h < 48 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h / 24)} d`;
}
