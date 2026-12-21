// Small statistics helpers for rightsizing: percentiles, summaries and startup-window exclusion.
import type { UsageSummary } from '../../shared/optimization';

export type Sample = [number, number];

/** Percentile of ascending values with linear interpolation (p in 0-100); null when empty. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0]!;
  const rank = (Math.min(100, Math.max(0, p)) / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const a = sorted[lo]!;
  const b = sorted[hi]!;
  return a + (b - a) * (rank - lo);
}

/** Summary of a sample set; coverage is the share of expected steps that had data. */
export function summarize(values: readonly number[], coverage: number): UsageSummary {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return emptySummary(coverage);
  const sum = sorted.reduce((s, v) => s + v, 0);
  return {
    samples: sorted.length,
    coverage: clamp01(coverage),
    avg: sum / sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1]!,
  };
}

export const emptySummary = (coverage = 0): UsageSummary => ({
  samples: 0,
  coverage: clamp01(coverage),
  avg: null,
  p50: null,
  p90: null,
  p95: null,
  p99: null,
  max: null,
});

export const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/**
 * Splits samples into the ones inside a startup window (the first `windowMs` after any start) and
 * the rest. A sample at t covers [t, t + stepMs), so a bucket that overlaps the window counts.
 */
export function splitStartup(samples: readonly Sample[], starts: readonly number[], windowMs: number, stepMs: number) {
  if (!starts.length || windowMs <= 0) return { steady: samples.slice(), startup: [] as Sample[] };
  const sortedStarts = starts.slice().sort((a, b) => a - b);
  const steady: Sample[] = [];
  const startup: Sample[] = [];
  for (const s of samples) {
    const t = s[0];
    const inWindow = sortedStarts.some((start) => t < start + windowMs && t + stepMs > start);
    (inWindow ? startup : steady).push(s);
  }
  return { steady, startup };
}

/** Number of distinct step buckets present in the samples. */
export function distinctSteps(samples: Iterable<Sample>, stepMs: number): number {
  const seen = new Set<number>();
  for (const [t] of samples) seen.add(Math.floor(t / Math.max(1, stepMs)));
  return seen.size;
}

/** Sums values that share a timestamp (pods of a workload at one step). */
export function sumByTime(series: Iterable<readonly Sample[]>): Sample[] {
  const acc = new Map<number, number>();
  for (const s of series) for (const [t, v] of s) acc.set(t, (acc.get(t) ?? 0) + v);
  return [...acc.entries()].sort((a, b) => a[0] - b[0]);
}

/** Averages and maxima per hour bucket, used for profile charts and sparklines. */
export function hourly(samples: readonly Sample[], from: number, to: number, bucketMs = 3_600_000) {
  const start = Math.floor(from / bucketMs) * bucketMs;
  const n = Math.max(1, Math.ceil((to - start) / bucketMs));
  const sums = new Array<number>(n).fill(0);
  const counts = new Array<number>(n).fill(0);
  const maxes = new Array<number>(n).fill(-Infinity);
  for (const [t, v] of samples) {
    const i = Math.floor((t - start) / bucketMs);
    if (i < 0 || i >= n) continue;
    sums[i]! += v;
    counts[i]! += 1;
    if (v > maxes[i]!) maxes[i] = v;
  }
  const out: Array<[number, number | null, number | null]> = [];
  for (let i = 0; i < n; i++) {
    out.push([start + i * bucketMs, counts[i] ? sums[i]! / counts[i]! : null, counts[i] ? maxes[i]! : null]);
  }
  return out;
}

export const round = (v: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
