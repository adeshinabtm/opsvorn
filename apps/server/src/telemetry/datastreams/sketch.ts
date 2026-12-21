/**
 * Mergeable log-bucket sketches for data streams latencies and payload sizes.
 *
 * Bucket i holds values in (γ^(i−1), γ^i] with γ = (1+α)/(1−α), so every quantile is returned within a
 * relative error of α = 1%. A sketch is a plain object of bucket index → (weighted) count, plus "z" for
 * zeros, so it can be stored as jsonb and merged in SQL by adding counts per key (see SKETCH_MERGE_SQL).
 */

export const SKETCH_ALPHA = 0.01;
export const SKETCH_GAMMA = (1 + SKETCH_ALPHA) / (1 - SKETCH_ALPHA);
const LOG_GAMMA = Math.log(SKETCH_GAMMA);
/** Values at or below this go to the zero bucket. */
const MIN_POSITIVE = 1e-6;
const MAX_VALUE = 1e12;
const ZERO = 'z';

export type Sketch = Record<string, number>;

export function sketchIndex(value: number): number {
  return Math.ceil(Math.log(Math.min(value, MAX_VALUE)) / LOG_GAMMA);
}

/** The value a bucket stands for: within α of every value it can hold. */
export function sketchBucketValue(index: number): number {
  return (2 * Math.pow(SKETCH_GAMMA, index)) / (1 + SKETCH_GAMMA);
}

export function sketchAddValue(sketch: Sketch, value: number, weight = 1): void {
  if (!Number.isFinite(value) || !(weight > 0)) return;
  const key = value <= MIN_POSITIVE ? ZERO : String(sketchIndex(value));
  sketch[key] = (sketch[key] ?? 0) + weight;
}

export function sketchMerge(into: Sketch, from: Sketch | null | undefined): Sketch {
  if (!from) return into;
  for (const [k, v] of Object.entries(from)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) into[k] = (into[k] ?? 0) + n;
  }
  return into;
}

export function sketchCount(sketch: Sketch | null | undefined): number {
  let n = 0;
  for (const v of Object.values(sketch ?? {})) n += Number(v) || 0;
  return n;
}

interface Bucket {
  index: number;
  value: number;
  count: number;
}

function buckets(sketch: Sketch): Bucket[] {
  const out: Bucket[] = [];
  for (const [k, v] of Object.entries(sketch)) {
    const count = Number(v);
    if (!(count > 0)) continue;
    if (k === ZERO) out.push({ index: -Infinity, value: 0, count });
    else {
      const index = Number(k);
      if (Number.isInteger(index)) out.push({ index, value: sketchBucketValue(index), count });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The q-quantile (0..1), or null for an empty sketch. */
export function sketchQuantile(sketch: Sketch | null | undefined, q: number): number | null {
  const bs = buckets(sketch ?? {});
  if (!bs.length) return null;
  const total = bs.reduce((s, b) => s + b.count, 0);
  const rank = Math.max(0, Math.min(1, q)) * (total - 1);
  let cum = 0;
  for (const b of bs) {
    cum += b.count;
    if (cum > rank) return b.value;
  }
  return bs[bs.length - 1]!.value;
}

export function sketchQuantiles(sketch: Sketch | null | undefined, qs: number[]): (number | null)[] {
  const bs = buckets(sketch ?? {});
  if (!bs.length) return qs.map(() => null);
  const total = bs.reduce((s, b) => s + b.count, 0);
  return qs.map((q) => {
    const rank = Math.max(0, Math.min(1, q)) * (total - 1);
    let cum = 0;
    for (const b of bs) {
      cum += b.count;
      if (cum > rank) return b.value;
    }
    return bs[bs.length - 1]!.value;
  });
}

export function sketchMean(sketch: Sketch | null | undefined): number | null {
  let n = 0;
  let sum = 0;
  for (const b of buckets(sketch ?? {})) {
    n += b.count;
    sum += b.count * b.value;
  }
  return n > 0 ? sum / n : null;
}

/** Fraction of the weight at or below `value` (0..1), or null for an empty sketch. */
export function sketchRankOf(sketch: Sketch | null | undefined, value: number): number | null {
  const bs = buckets(sketch ?? {});
  if (!bs.length) return null;
  const total = bs.reduce((s, b) => s + b.count, 0);
  let below = 0;
  for (const b of bs) if (b.value <= value) below += b.count;
  return below / total;
}

/**
 * Explicit-bucket histogram for the metrics store: counts[i] holds the weight in (bounds[i−1], bounds[i]],
 * counts[0] the zeros and the last entry nothing. Gaps between non-adjacent buckets get an empty bucket.
 */
export function sketchHistogram(sketch: Sketch | null | undefined): {
  bounds: number[];
  counts: number[];
  count: number;
  sum: number;
  min: number;
  max: number;
} | null {
  const bs = buckets(sketch ?? {});
  if (!bs.length) return null;
  const bounds: number[] = [];
  const counts: number[] = [];
  let zeros = 0;
  let count = 0;
  let sum = 0;
  let prev: number | null = null;
  for (const b of bs) {
    count += b.count;
    sum += b.count * b.value;
    if (b.index === -Infinity) {
      zeros += b.count;
      continue;
    }
    if (prev === null) {
      bounds.push(Math.pow(SKETCH_GAMMA, b.index - 1));
      counts.push(zeros);
    } else if (b.index !== prev + 1) {
      bounds.push(Math.pow(SKETCH_GAMMA, b.index - 1));
      counts.push(0);
    }
    bounds.push(Math.pow(SKETCH_GAMMA, b.index));
    counts.push(b.count);
    prev = b.index;
  }
  if (prev === null) {
    bounds.push(MIN_POSITIVE);
    counts.push(zeros);
  }
  counts.push(0);
  return { bounds, counts, count, sum, min: bs[0]!.value, max: bs[bs.length - 1]!.value };
}

/** Rounds counts so stored sketches stay compact (weights are sampling-adjusted counts). */
export function sketchCompact(sketch: Sketch): Sketch {
  const out: Sketch = {};
  for (const [k, v] of Object.entries(sketch)) if (v > 0) out[k] = Math.round(v * 1000) / 1000;
  return out;
}

/** SQL expression merging two jsonb sketches by adding counts per bucket. */
export function sketchMergeSql(a: string, b: string): string {
  return `case when ${a} is null or ${a} = '{}'::jsonb then coalesce(${b}, '{}'::jsonb)
    when ${b} is null or ${b} = '{}'::jsonb then ${a}
    else (select coalesce(jsonb_object_agg(k, n), '{}'::jsonb) from (
      select k, sum(v::float8) as n from (
        select key as k, value as v from jsonb_each_text(${a})
        union all select key, value from jsonb_each_text(${b})
      ) u group by k
    ) g) end`;
}
