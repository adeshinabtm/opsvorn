// Robust statistics for the insight detectors: medians, MAD bands and count tests.

/** Median of a list (null when empty). */
export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Median absolute deviation, scaled (×1.4826) to estimate a standard deviation. */
export function mad(xs: readonly number[], med = median(xs)): number {
  if (med === null || !xs.length) return 0;
  return 1.4826 * (median(xs.map((x) => Math.abs(x - med))) ?? 0);
}

export interface Band {
  expected: number;
  /** Robust standard deviation. */
  spread: number;
  lower: number;
  upper: number;
}

/** Expected value and normal range (median ± k·MAD, at least ±`minSpread`), or null without data. */
export function robustBand(xs: readonly number[], k = 3, minSpread = 0): Band | null {
  const med = median(xs);
  if (med === null) return null;
  const spread = Math.max(mad(xs, med), minSpread);
  return { expected: med, spread, lower: Math.max(0, med - k * spread), upper: med + k * spread };
}

/** z-score of k events out of n against an expected proportion p0 (normal approximation). */
export function binomialZ(k: number, n: number, p0: number): number {
  if (n <= 0) return 0;
  const p = Math.min(Math.max(p0, 0.5 / n, 1e-4), 1 - 1e-6);
  return (k - n * p) / Math.sqrt(n * p * (1 - p));
}

/**
 * Robust overdispersion factor (≥ 1) of event counts k out of n around p0: the median squared
 * binomial z-score of the cells, scaled to the median of χ²₁ (0.455). Errors that arrive in bursts, or
 * counts extrapolated from sampled (weighted) spans, vary far more than a binomial and give a large
 * factor; a single past incident does not move the median.
 */
export function dispersion(cells: ReadonlyArray<{ k: number; n: number }>, p0: number): number {
  const z2 = cells.filter((c) => c.n > 0).map((c) => binomialZ(c.k, c.n, p0) ** 2);
  const m = median(z2);
  return m === null ? 1 : Math.max(1, m / 0.455);
}

/** Two-proportion z-score (k1/n1 above k2/n2 is positive). */
export function twoProportionZ(k1: number, n1: number, k2: number, n2: number): number {
  if (n1 <= 0 || n2 <= 0) return 0;
  const p = (k1 + k2) / (n1 + n2);
  const se = Math.sqrt(Math.max(p * (1 - p), 1e-6) * (1 / n1 + 1 / n2));
  return (k1 / n1 - k2 / n2) / se;
}

/** Poisson z-score of an observed count against an expected count. */
export function poissonZ(observed: number, expected: number): number {
  const e = Math.max(expected, 0.5);
  return (observed - e) / Math.sqrt(e);
}

export const round = (v: number, digits = 2): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
