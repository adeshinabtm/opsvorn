// Latency sketch used by the trace metrics (apm_stats.hist): a sparse log-linear histogram over
// microseconds. Each power of two is split into SUB linear sub-buckets, so a bucket spans at most
// 1/SUB of its lower bound. Reporting the bucket midpoint bounds the relative error of any quantile
// by 1 / (2 · SUB) = 3.125 % (results are additionally clamped to the exact min/max). Sketches merge by
// adding counts per bin, which is what the per-minute → per-hour rollups and range queries do.

/** Linear sub-buckets per power of two. */
export const SKETCH_SUB = 16;
/** Worst-case relative error of a quantile read from the sketch. */
export const SKETCH_RELATIVE_ERROR = 1 / (2 * SKETCH_SUB);

export type Sketch = Record<string, number>;

/** Bin index for a duration in milliseconds. Bin 0 holds sub-microsecond durations. */
export function sketchBin(durationMs: number): number {
  const us = durationMs * 1000;
  if (!(us >= 1)) return 0;
  const e = Math.floor(Math.log2(us));
  let s = Math.floor((us / 2 ** e - 1) * SKETCH_SUB);
  // Guard against floating point edge cases right below a power of two.
  if (s >= SKETCH_SUB) s = SKETCH_SUB - 1;
  if (s < 0) s = 0;
  return e * SKETCH_SUB + s + 1;
}

/** [lower, upper) bounds of a bin in milliseconds. */
export function sketchBinBounds(bin: number): [number, number] {
  if (bin <= 0) return [0, 0.001];
  const e = Math.floor((bin - 1) / SKETCH_SUB);
  const s = (bin - 1) % SKETCH_SUB;
  const base = 2 ** e;
  return [(base * (1 + s / SKETCH_SUB)) / 1000, (base * (1 + (s + 1) / SKETCH_SUB)) / 1000];
}

/** Representative value of a bin (its midpoint) in milliseconds. */
export function sketchBinValue(bin: number): number {
  if (bin <= 0) return 0;
  const [lo, hi] = sketchBinBounds(bin);
  return (lo + hi) / 2;
}

export function sketchAdd(sketch: Map<number, number>, durationMs: number, count = 1): void {
  const bin = sketchBin(durationMs);
  sketch.set(bin, (sketch.get(bin) ?? 0) + count);
}

export function sketchMerge(into: Map<number, number>, from: Sketch | Map<number, number> | null | undefined): Map<number, number> {
  if (!from) return into;
  const entries = from instanceof Map ? from.entries() : Object.entries(from);
  for (const [k, v] of entries) {
    const bin = Number(k);
    const n = Number(v);
    if (!Number.isInteger(bin) || bin < 0 || !Number.isFinite(n) || n <= 0) continue;
    into.set(bin, (into.get(bin) ?? 0) + n);
  }
  return into;
}

export function sketchToJson(sketch: Map<number, number>): Sketch {
  const out: Sketch = {};
  for (const [k, v] of [...sketch.entries()].sort((a, b) => a[0] - b[0])) if (v > 0) out[String(k)] = v;
  return out;
}

export function sketchCount(sketch: Map<number, number>): number {
  let n = 0;
  for (const v of sketch.values()) n += v;
  return n;
}

/**
 * Quantiles (0–1) from a sketch, in milliseconds. `min`/`max` (exact, when known) clamp the result,
 * which also makes p0/p100 exact. Returns nulls for an empty sketch.
 */
export function sketchQuantiles(sketch: Map<number, number>, qs: number[], min?: number | null, max?: number | null): Array<number | null> {
  const total = sketchCount(sketch);
  if (total <= 0) return qs.map(() => null);
  const bins = [...sketch.entries()].filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]);
  const clamp = (v: number) => {
    let out = v;
    if (min !== null && min !== undefined && Number.isFinite(min)) out = Math.max(out, min);
    if (max !== null && max !== undefined && Number.isFinite(max)) out = Math.min(out, max);
    return out;
  };
  const known = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);
  return qs.map((q) => {
    if (q <= 0 && known(min)) return min;
    if (q >= 1 && known(max)) return max;
    // Nearest-rank: the smallest value with at least q·N observations at or below it.
    const target = Math.min(total, Math.max(1, Math.ceil(q * total)));
    let seen = 0;
    for (const [bin, count] of bins) {
      seen += count;
      if (seen >= target) return clamp(sketchBinValue(bin));
    }
    return clamp(sketchBinValue(bins[bins.length - 1]![0]));
  });
}

/**
 * Apdex score for threshold T (ms): (satisfied + tolerating / 2) / total, where satisfied ≤ T and
 * tolerating ≤ 4T. Bins are classified by their midpoint.
 */
export function sketchApdex(sketch: Map<number, number>, thresholdMs: number): number | null {
  let total = 0;
  let score = 0;
  for (const [bin, count] of sketch) {
    const v = sketchBinValue(bin);
    total += count;
    if (v <= thresholdMs) score += count;
    else if (v <= 4 * thresholdMs) score += count / 2;
  }
  return total > 0 ? score / total : null;
}

/** Count of observations at or below `ms` (bins counted by midpoint). */
export function sketchCountBelow(sketch: Map<number, number>, ms: number): number {
  let n = 0;
  for (const [bin, count] of sketch) if (sketchBinValue(bin) <= ms) n += count;
  return n;
}

/**
 * A duration (ms) at or below which at least the `n` largest observations lie: the lower bound of
 * the bin where the count from the top reaches `n` (slightly lowered against rounding at bin edges).
 * Null when the sketch holds fewer than `n` observations.
 */
export function sketchTopFloor(sketch: Map<number, number>, n: number): number | null {
  const bins = [...sketch.entries()].filter(([, v]) => v > 0).sort((a, b) => b[0] - a[0]);
  let seen = 0;
  for (const [bin, count] of bins) {
    seen += count;
    if (seen >= n) return bin <= 0 ? 0 : sketchBinBounds(bin)[0] * 0.999;
  }
  return null;
}
