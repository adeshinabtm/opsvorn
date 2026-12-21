// Small statistics for cost series: daily forecasts (linear trend with an optional weekly pattern)
// and robust baselines (median / MAD) for anomaly detection.
import type { CostForecastMethod } from '../../shared/cost';

export interface Forecast {
  method: CostForecastMethod;
  /** One value per future day, starting the day after the history. */
  values: number[];
  /** Standard deviation of one day's residual. */
  sigma: number;
}

/** Days of history the forecast looks at. */
const WINDOW = 56;
const MIN_TREND = 10;
const MIN_SEASONAL = 21;
/** The weekly model is used only when it explains clearly more than the straight line. */
const SEASONAL_GAIN = 0.8;

interface Line {
  a: number;
  b: number;
}

function fitLine(ys: number[]): Line {
  const n = ys.length;
  const mx = (n - 1) / 2;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (i - mx) * (ys[i]! - my);
    sxx += (i - mx) ** 2;
  }
  const b = sxx ? sxy / sxx : 0;
  return { a: my - b * mx, b };
}

const at = (l: Line, x: number) => l.a + l.b * x;

function sse(ys: number[], predict: (i: number) => number): number {
  let s = 0;
  for (let i = 0; i < ys.length; i++) s += (ys[i]! - predict(i)) ** 2;
  return s;
}

/**
 * Weekday factors (mean 1): each day's ratio to the centered 7-day moving average, averaged per
 * weekday. The moving average holds one of each weekday, so the factors do not absorb the trend.
 */
function weekdayFactors(ys: number[]): number[] | null {
  const sums = new Array<number>(7).fill(0);
  const counts = new Array<number>(7).fill(0);
  let window = 0;
  for (let i = 0; i < 7 && i < ys.length; i++) window += ys[i]!;
  for (let c = 3; c + 3 < ys.length; c++) {
    if (c > 3) window += ys[c + 3]! - ys[c - 4]!;
    const avg = window / 7;
    if (avg <= 0) continue;
    sums[c % 7]! += ys[c]! / avg;
    counts[c % 7]! += 1;
  }
  if (counts.some((c) => c < 2)) return null;
  const raw = sums.map((s, i) => s / counts[i]!);
  const mean = raw.reduce((s, v) => s + v, 0) / 7;
  if (!(mean > 0)) return null;
  return raw.map((f) => f / mean);
}

/**
 * Forecasts the next `horizon` days from a dense daily history (oldest first, zeros included).
 * Under 10 days the mean is projected flat; otherwise a least-squares line over the last 8 weeks,
 * multiplied by weekday factors when that fits much better (weekend dips of dev environments).
 */
export function forecastDaily(history: number[], horizon: number): Forecast {
  const h = Math.max(0, Math.floor(horizon));
  const ys = history.slice(-WINDOW);
  const n = ys.length;
  if (!n) return { method: 'none', values: new Array<number>(h).fill(0), sigma: 0 };
  const mean = ys.reduce((s, v) => s + v, 0) / n;
  const max = Math.max(...ys.map((v) => Math.abs(v)));
  const clamp = (v: number) => Math.min(Math.max(v, 0), 3 * max);
  if (n < MIN_TREND) {
    const sigma = n > 1 ? Math.sqrt(ys.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : 0;
    return { method: 'flat', values: new Array<number>(h).fill(clamp(mean)), sigma };
  }
  const line = fitLine(ys);
  const lineSse = sse(ys, (i) => at(line, i));
  let method: CostForecastMethod = 'linear';
  let predict = (x: number) => at(line, x);
  let best = lineSse;
  if (n >= MIN_SEASONAL) {
    const factors = weekdayFactors(ys);
    if (factors) {
      const deseasoned = fitLine(ys.map((v, i) => v / factors[i % 7]!));
      const seasonal = (x: number) => at(deseasoned, x) * factors[x % 7]!;
      const seasonalSse = sse(ys, seasonal);
      if (seasonalSse < SEASONAL_GAIN * lineSse) {
        method = 'seasonal';
        predict = seasonal;
        best = seasonalSse;
      }
    }
  }
  const values: number[] = [];
  for (let k = 0; k < h; k++) values.push(clamp(predict(n + k)));
  return { method, values, sigma: Math.sqrt(best / Math.max(1, n - 2)) };
}

/** Half-width of the ~80% interval of a sum of `days` forecast days. */
export const forecastBand = (sigma: number, days: number) => 1.28 * sigma * Math.sqrt(Math.max(0, days));

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Median absolute deviation from `center`. */
export function mad(values: number[], center = median(values)): number {
  return median(values.map((v) => Math.abs(v - center)));
}
