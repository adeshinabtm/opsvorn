// Relative-error histogram ("sketch") for distribution metrics.
//
// A positive value v falls into bin i = ceil(log(v) / log(γ)) with γ = (1 + α) / (1 − α), so the
// bin covers (γ^(i−1), γ^i]. Reporting the bin's representative 2·γ^i / (γ + 1) is within α of
// every value in it, which bounds the relative error of any quantile computed from the bins.
// Negative values use the mirrored bins "n<i>"; values near zero share the bin "z". Bins are
// stored as a jsonb object (bin key → observation count) on metric_points / metric_rollups and
// merge by adding counts, so sketches combine across buckets, series and rollups exactly.

export const SKETCH_RELATIVE_ACCURACY = 0.02;
const GAMMA = (1 + SKETCH_RELATIVE_ACCURACY) / (1 - SKETCH_RELATIVE_ACCURACY);
const LOG_GAMMA = Math.log(GAMMA);
const ZERO_THRESHOLD = 1e-9;
/** Bins kept per stored sketch; beyond it the lowest bins are merged (keeps high quantiles exact). */
export const MAX_SKETCH_BINS = 512;

export type SketchBins = Record<string, number>;

export function binKey(v: number): string {
  const abs = Math.abs(v);
  if (abs < ZERO_THRESHOLD) return 'z';
  const i = Math.ceil(Math.log(abs) / LOG_GAMMA);
  return v < 0 ? `n${i}` : String(i);
}

/** The value a bin stands for. */
export function binValue(key: string): number {
  if (key === 'z') return 0;
  const negative = key.startsWith('n');
  const i = Number(negative ? key.slice(1) : key);
  const v = (2 * GAMMA ** i) / (GAMMA + 1);
  return negative ? -v : v;
}

export function addToSketch(bins: SketchBins, value: number, count = 1) {
  const k = binKey(value);
  bins[k] = (bins[k] ?? 0) + count;
}

export function mergeSketch(into: SketchBins, from: SketchBins) {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + n;
}

/** Number of observations in a sketch. */
export function sketchCount(bins: SketchBins): number {
  let n = 0;
  for (const v of Object.values(bins)) n += v;
  return n;
}

/** Caps the number of bins by folding the lowest ones together. */
export function compactSketch(bins: SketchBins, max = MAX_SKETCH_BINS): SketchBins {
  const keys = Object.keys(bins);
  if (keys.length <= max) return bins;
  const sorted = keys.map((k) => [k, binValue(k)] as const).sort((a, b) => a[1] - b[1]);
  const out: SketchBins = {};
  const fold = sorted.length - max + 1;
  const target = sorted[fold - 1]![0];
  for (let i = 0; i < sorted.length; i++) {
    const [k] = sorted[i]!;
    const dest = i < fold ? target : k;
    out[dest] = (out[dest] ?? 0) + bins[k]!;
  }
  return out;
}

/**
 * Adds observations described by explicit histogram buckets (OTLP / Prometheus style): `counts[i]`
 * observations fell in (bounds[i−1], bounds[i]], with an open first and last bucket. Each bucket is
 * represented by its midpoint (or the known min / max for the open ends).
 */
export function addHistogram(bins: SketchBins, bounds: number[], counts: number[], min: number, max: number) {
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i]!;
    if (!(n > 0)) continue;
    const lo = i === 0 ? min : Math.max(min, bounds[i - 1]!);
    const hi = i >= bounds.length ? max : Math.min(max, bounds[i]!);
    const mid = Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : Number.isFinite(hi) ? hi : lo;
    if (Number.isFinite(mid)) addToSketch(bins, mid, n);
  }
}

/**
 * Estimates quantiles (0–1) from a sketch, clamped to the known min / max of the observations.
 * Returns null for an empty sketch.
 */
export function sketchQuantiles(bins: SketchBins, qs: number[], min?: number | null, max?: number | null): (number | null)[] {
  const entries = Object.entries(bins)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => [binValue(k), n] as const)
    .sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (!total) return qs.map(() => null);
  return qs.map((q) => {
    if (q <= 0 && min !== undefined && min !== null) return min;
    if (q >= 1 && max !== undefined && max !== null) return max;
    // the rank of the q-quantile among `total` ordered observations (0-based)
    const rank = q * (total - 1);
    let seen = 0;
    let v = entries[entries.length - 1]![0];
    for (const [value, n] of entries) {
      seen += n;
      if (seen > rank) {
        v = value;
        break;
      }
    }
    if (min !== undefined && min !== null && v < min) v = min;
    if (max !== undefined && max !== null && v > max) v = max;
    return v;
  });
}
