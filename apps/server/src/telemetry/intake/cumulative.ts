// Cumulative → delta conversion for counters and histograms (OTLP cumulative sums/histograms,
// Prometheus counters from remote write and scraping).
//
// Opsvorn stores counts as deltas, so a cumulative series is turned into the increase between
// consecutive points, remembered in memory per series:
// - First point of a series: no delta is emitted (the increase before it is unknown), unless the
//   point carries a start time within the last 5 minutes (a freshly started process), in which
//   case the whole value is the increase.
// - Reset (the start time changed, or the value went down): the new raw value is emitted, as the
//   increase since the reset.
// - Points not newer than the previous one are dropped (duplicates / out of order).
// State expires after two hours without updates, after which the next point counts as a first one.

const FRESH_START_MS = 5 * 60_000;

/** A histogram's state: cumulative or (after subtraction) delta. */
export interface HistSnapshot {
  count: number;
  /** NaN when unknown. */
  sum: number;
  /** NaN when unknown. */
  min: number;
  max: number;
  /** Explicit bucket upper bounds, or null for an exponential histogram. */
  bounds: number[] | null;
  /** Exponential histogram scale. */
  scale: number;
  /** Bucket counts: explicit histograms key by index ("0", "1"…), exponential ones "z", "p<i>", "n<i>". */
  buckets: Map<string, number>;
}

export function explicitSnapshot(p: { count: number; sum: number | null; min: number | null; max: number | null; bounds: number[]; counts: number[] }): HistSnapshot {
  const buckets = new Map<string, number>();
  // A histogram without bounds has a single (-inf, +inf) bucket; a mismatched layout is unusable.
  if (p.counts.length === p.bounds.length + 1) p.counts.forEach((c, i) => c && buckets.set(String(i), c));
  return { count: p.count, sum: p.sum ?? NaN, min: p.min ?? NaN, max: p.max ?? NaN, bounds: p.bounds, scale: 0, buckets };
}

export function exponentialSnapshot(p: {
  count: number;
  sum: number | null;
  min: number | null;
  max: number | null;
  scale: number;
  zeroCount: number;
  positive: { offset: number; counts: number[] };
  negative: { offset: number; counts: number[] };
}): HistSnapshot {
  const buckets = new Map<string, number>();
  if (p.zeroCount) buckets.set('z', p.zeroCount);
  p.positive.counts.forEach((c, i) => c && buckets.set(`p${p.positive.offset + i}`, c));
  p.negative.counts.forEach((c, i) => c && buckets.set(`n${p.negative.offset + i}`, c));
  return { count: p.count, sum: p.sum ?? NaN, min: p.min ?? NaN, max: p.max ?? NaN, bounds: null, scale: p.scale, buckets };
}

/** Value range covered by a bucket. */
function bucketRange(s: HistSnapshot, key: string): [number, number] {
  if (s.bounds) {
    const i = Number(key);
    return [i === 0 ? -Infinity : s.bounds[i - 1]!, i >= s.bounds.length ? Infinity : s.bounds[i]!];
  }
  if (key === 'z') return [0, 0];
  const idx = Number(key.slice(1));
  // Bucket `idx` covers (base^idx, base^(idx+1)] with base = 2^(2^-scale); negatives mirror it.
  const f = 2 ** -s.scale;
  const lo = 2 ** (idx * f);
  const hi = 2 ** ((idx + 1) * f);
  return key[0] === 'p' ? [lo, hi] : [-hi, -lo];
}

/**
 * A histogram's buckets in the explicit layout the metric store builds percentile sketches from
 * (see rangesLayout); exponential buckets are re-expressed through their edges.
 */
export function histogramLayout(s: HistSnapshot): { bounds: number[]; counts: number[] } | null {
  if (s.bounds) {
    const counts = new Array<number>(s.bounds.length + 1).fill(0);
    let total = 0;
    for (const [key, c] of s.buckets) {
      const i = Number(key);
      if (c > 0 && Number.isInteger(i) && i >= 0 && i < counts.length) {
        counts[i] = c;
        total += c;
      }
    }
    return total > 0 ? { bounds: [...s.bounds], counts } : null;
  }
  return rangesLayout([...s.buckets].map(([key, count]) => {
    const [lo, hi] = bucketRange(s, key);
    return { lo, hi, count };
  }));
}

/**
 * Non-overlapping value ranges with counts as explicit buckets: `counts[i]` observations in
 * (bounds[i−1], bounds[i]], plus an overflow bucket. Gaps between ranges become empty buckets and a
 * zero range (0, 0] keeps its values at exactly 0. Null when no range has a count.
 */
export function rangesLayout(ranges: Array<{ lo: number; hi: number; count: number }>): { bounds: number[]; counts: number[] } | null {
  const populated = ranges.filter((r) => r.count > 0 && r.lo <= r.hi).sort((a, b) => a.hi - b.hi);
  if (!populated.length) return null;
  const bounds: number[] = [];
  const counts: number[] = [];
  for (const { lo, hi, count } of populated) {
    if (!bounds.length || lo > bounds[bounds.length - 1]!) {
      bounds.push(lo);
      counts.push(0);
    }
    bounds.push(hi);
    counts.push(count);
  }
  counts.push(0);
  return { bounds, counts };
}

/** Lowest and highest finite edge among non-empty buckets (NaN when none). */
function bucketExtent(s: HistSnapshot): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const [key, c] of s.buckets) {
    if (c <= 0) continue;
    const [a, b] = bucketRange(s, key);
    lo = Math.min(lo, Number.isFinite(a) ? a : b);
    hi = Math.max(hi, Number.isFinite(b) ? b : a);
  }
  return [Number.isFinite(lo) ? lo : NaN, Number.isFinite(hi) ? hi : NaN];
}

/** Sum estimated from bucket midpoints (for histograms that don't report one). */
function estimateSum(s: HistSnapshot): number {
  let sum = 0;
  for (const [key, c] of s.buckets) {
    const [a, b] = bucketRange(s, key);
    const mid = Number.isFinite(a) && Number.isFinite(b) ? (a + b) / 2 : Number.isFinite(a) ? a : Number.isFinite(b) ? b : 0;
    sum += mid * c;
  }
  return sum;
}

/** Re-expresses an exponential histogram at a lower scale (merging buckets). */
function downscale(s: HistSnapshot, scale: number): HistSnapshot {
  if (s.bounds || scale >= s.scale) return s;
  const shift = s.scale - scale;
  const buckets = new Map<string, number>();
  for (const [key, c] of s.buckets) {
    const k = key === 'z' ? key : `${key[0]}${Math.floor(Number(key.slice(1)) / 2 ** shift)}`;
    buckets.set(k, (buckets.get(k) ?? 0) + c);
  }
  return { ...s, scale, buckets };
}

function sameBounds(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** cur − prev, or 'reset' when the histogram restarted. Min/max of the result are unknown (NaN). */
export function subtractHistogram(cur: HistSnapshot, prev: HistSnapshot): HistSnapshot | 'reset' {
  const count = cur.count - prev.count;
  if (count < 0) return 'reset';
  const out: HistSnapshot = { count, sum: cur.sum - prev.sum, min: NaN, max: NaN, bounds: cur.bounds, scale: cur.scale, buckets: new Map() };
  let a = cur;
  let b = prev;
  let comparable = false;
  if (a.bounds && b.bounds) comparable = sameBounds(a.bounds, b.bounds);
  else if (!a.bounds && !b.bounds) {
    const scale = Math.min(a.scale, b.scale);
    a = downscale(a, scale);
    b = downscale(b, scale);
    out.scale = scale;
    comparable = true;
  }
  if (comparable) {
    for (const [key, c] of a.buckets) {
      const d = c - (b.buckets.get(key) ?? 0);
      if (d < 0) return 'reset';
      if (d > 0) out.buckets.set(key, d);
    }
    for (const [key, c] of b.buckets) if (c > 0 && !a.buckets.has(key)) return 'reset';
  }
  return out;
}

export interface DistributionSummary {
  count: number;
  sum: number;
  min: number;
  max: number;
}

/**
 * Count/sum/min/max for a (delta) histogram. Missing min/max are estimated from the non-empty
 * buckets, bounded by `clamp` (e.g. a cumulative histogram's lifetime min/max) and the mean.
 */
export function summarizeHistogram(s: HistSnapshot, clamp?: { min: number; max: number }): DistributionSummary | null {
  if (!(s.count > 0)) return null;
  const sum = Number.isFinite(s.sum) ? s.sum : estimateSum(s);
  const mean = sum / s.count;
  let { min, max } = s;
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    const [lo, hi] = bucketExtent(s);
    if (!Number.isFinite(min)) min = lo;
    if (!Number.isFinite(max)) max = hi;
    if (clamp && Number.isFinite(clamp.min)) min = Number.isFinite(min) ? Math.max(min, clamp.min) : clamp.min;
    if (clamp && Number.isFinite(clamp.max)) max = Number.isFinite(max) ? Math.min(max, clamp.max) : clamp.max;
  }
  if (!Number.isFinite(min)) min = mean;
  if (!Number.isFinite(max)) max = mean;
  return { count: s.count, sum, min: Math.min(min, mean), max: Math.max(max, mean) };
}

interface Entry {
  start: number;
  time: number;
  seen: number;
  value: number;
  hist: HistSnapshot | null;
}

const isFresh = (startMs: number, timeMs: number) => startMs > 0 && timeMs >= startMs && timeMs - startMs <= FRESH_START_MS;

type Journal = Map<string, { before: Entry | undefined; after: Entry }>;

export class CumulativeTracker {
  private entries = new Map<string, Entry>();
  private writes = 0;
  private journal: Journal | null = null;

  constructor(
    private readonly maxEntries = 200_000,
    private readonly ttlMs = 2 * 3_600_000,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  private previous(key: string, timeMs: number): Entry | null | 'stale' {
    const prev = this.entries.get(key);
    if (!prev) return null;
    if (Date.now() - prev.seen > this.ttlMs) return null;
    return timeMs <= prev.time ? 'stale' : prev;
  }

  /**
   * Runs a synchronous conversion and returns, with its result, an undo function that restores the
   * entries it changed (unless they were updated again since). Undoing after a failed store keeps
   * the increments: a retried request, or the next scrape, yields the same deltas again.
   */
  record<T>(convert: () => T): { result: T; undo: () => void } {
    const journal: Journal = new Map();
    this.journal = journal;
    try {
      return { result: convert(), undo: () => this.undo(journal) };
    } finally {
      this.journal = null;
    }
  }

  private undo(journal: Journal): void {
    for (const [key, { before, after }] of journal) {
      if (this.entries.get(key) !== after) continue;
      this.entries.delete(key);
      if (before) this.entries.set(key, before);
    }
    journal.clear();
  }

  private put(key: string, entry: Entry): void {
    if (this.journal) {
      const j = this.journal.get(key);
      if (j) j.after = entry;
      else this.journal.set(key, { before: this.entries.get(key), after: entry });
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (++this.writes % 1000 === 0 || this.entries.size > this.maxEntries) this.sweep();
  }

  private sweep(): void {
    const cutoff = Date.now() - this.ttlMs;
    // Entries are kept in update order, so the stalest come first.
    for (const [k, e] of this.entries) {
      if (e.seen >= cutoff && this.entries.size <= this.maxEntries * 0.9) break;
      this.entries.delete(k);
    }
  }

  /** Increase of a cumulative counter since its previous point, or null when unknown. */
  counter(key: string, value: number, timeMs: number, startMs = 0): number | null {
    const prev = this.previous(key, timeMs);
    if (prev === 'stale') return null;
    this.put(key, { start: startMs, time: timeMs, seen: Date.now(), value, hist: null });
    if (!prev) return isFresh(startMs, timeMs) ? value : null;
    if ((startMs && prev.start && startMs !== prev.start) || value < prev.value) return value;
    return value - prev.value;
  }

  /** Delta of a cumulative histogram since its previous point, or null when unknown. */
  histogram(key: string, cur: HistSnapshot, timeMs: number, startMs = 0): HistSnapshot | null {
    const prev = this.previous(key, timeMs);
    if (prev === 'stale') return null;
    this.put(key, { start: startMs, time: timeMs, seen: Date.now(), value: cur.count, hist: cur });
    // After a (re)start the cumulative window is the delta window, so min/max stay valid.
    if (!prev || !prev.hist) return isFresh(startMs, timeMs) ? cur : null;
    if (startMs && prev.start && startMs !== prev.start) return cur;
    const d = subtractHistogram(cur, prev.hist);
    return d === 'reset' ? cur : d;
  }
}
