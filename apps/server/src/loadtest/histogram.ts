// A log-linear histogram (HDR style) for latency percentiles that can be merged across seconds,
// steps and locations without losing accuracy. Values are recorded as integers in `scale` units per
// input unit (microseconds for millisecond inputs): exact below 256 units, then 128 sub-buckets per
// power of two, so any percentile is within ±0.4% of the true value. Up to 2^32 units (71 minutes
// of microseconds) are tracked; larger values are clamped. Counts live in a dense Uint32Array while
// recording and travel as sparse, delta-encoded [index, count] pairs.
import type { TrendStats } from '../shared/loadtest';

const SUB_BITS = 7;
const SUB = 1 << SUB_BITS;
/** Bucket count: every index from 0 up to that of 2^32 − 1. */
export const BUCKETS = (32 - SUB_BITS + 1) << SUB_BITS;
const MAX_UNITS = 0xffffffff;

export function bucketIndex(units: number): number {
  if (units < SUB * 2) return units;
  const shift = 31 - Math.clz32(units) - SUB_BITS;
  return (shift << SUB_BITS) + (units >>> shift);
}

export function bucketLower(index: number): number {
  if (index < SUB * 2) return index;
  return ((index & (SUB - 1)) + SUB) * 2 ** ((index >>> SUB_BITS) - 1);
}

export function bucketWidth(index: number): number {
  return index < SUB * 2 ? 1 : 2 ** ((index >>> SUB_BITS) - 1);
}

/** The sparse wire form. `b` holds (index delta, count) pairs in index order. */
export interface HistJson {
  n: number;
  s: number;
  lo: number | null;
  hi: number | null;
  b: number[];
  /** Units per input unit when not 1000. */
  k?: number;
}

export const EMPTY_TREND: TrendStats = { count: 0, avg: null, min: null, med: null, max: null, p90: null, p95: null, p99: null };

export class Histogram {
  counts: Uint32Array | null = null;
  n = 0;
  sum = 0;
  min = Number.POSITIVE_INFINITY;
  max = Number.NEGATIVE_INFINITY;

  constructor(readonly scale = 1000) {}

  record(value: number): void {
    const x = value > 0 ? value : 0;
    const units = Math.min(MAX_UNITS, Math.round(x * this.scale));
    (this.counts ??= new Uint32Array(BUCKETS))[bucketIndex(units)]!++;
    this.n++;
    this.sum += x;
    if (x < this.min) this.min = x;
    if (x > this.max) this.max = x;
  }

  reset(): void {
    this.counts?.fill(0);
    this.n = 0;
    this.sum = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
  }

  merge(other: Histogram | HistJson | null | undefined): this {
    if (!other || !other.n) return this;
    if (other instanceof Histogram) {
      if (other.scale !== this.scale) return this.merge(other.toJSON());
      const counts = (this.counts ??= new Uint32Array(BUCKETS));
      const src = other.counts!;
      for (let i = 0; i < BUCKETS; i++) if (src[i]) counts[i]! += src[i]!;
      this.n += other.n;
      this.sum += other.sum;
      this.min = Math.min(this.min, other.min);
      this.max = Math.max(this.max, other.max);
      return this;
    }
    const counts = (this.counts ??= new Uint32Array(BUCKETS));
    const ratio = (other.k ?? 1000) / this.scale;
    let index = 0;
    for (let i = 0; i + 1 < other.b.length; i += 2) {
      index += other.b[i]!;
      const target = ratio === 1 ? index : bucketIndex(Math.min(MAX_UNITS, Math.round(midpoint(index) / ratio)));
      if (target >= 0 && target < BUCKETS) counts[target]! += other.b[i + 1]!;
    }
    this.n += other.n;
    this.sum += other.s;
    if (other.lo !== null) this.min = Math.min(this.min, other.lo);
    if (other.hi !== null) this.max = Math.max(this.max, other.hi);
    return this;
  }

  /** The value at or below which `q` percent of the recorded values fall (nearest rank). */
  percentile(q: number): number | null {
    return this.percentiles([q])[0] ?? null;
  }

  /** Several percentiles in one pass; `qs` in any order. */
  percentiles(qs: number[]): Array<number | null> {
    if (!this.n || !this.counts) return qs.map(() => null);
    const order = qs.map((q, i) => ({ q, i })).sort((a, b) => a.q - b.q);
    const out: Array<number | null> = new Array(qs.length).fill(null);
    let cum = 0;
    let index = 0;
    for (const { q, i } of order) {
      if (q <= 0) {
        out[i] = this.min;
        continue;
      }
      if (q >= 100) {
        out[i] = this.max;
        continue;
      }
      const rank = Math.max(1, Math.ceil((q / 100) * this.n));
      while (index < BUCKETS && cum + this.counts[index]! < rank) cum += this.counts[index++]!;
      const value = index < BUCKETS ? midpoint(index) / this.scale : this.max;
      out[i] = Math.min(this.max, Math.max(this.min, value));
    }
    return out;
  }

  mean(): number | null {
    return this.n ? this.sum / this.n : null;
  }

  stats(): TrendStats {
    if (!this.n) return { ...EMPTY_TREND };
    const [med, p90, p95, p99] = this.percentiles([50, 90, 95, 99]);
    return { count: this.n, avg: this.sum / this.n, min: this.min, med: med!, max: this.max, p90: p90!, p95: p95!, p99: p99! };
  }

  toJSON(): HistJson {
    const b: number[] = [];
    if (this.counts && this.n) {
      let last = 0;
      for (let i = 0; i < BUCKETS; i++) {
        const c = this.counts[i]!;
        if (!c) continue;
        b.push(i - last, c);
        last = i;
      }
    }
    const json: HistJson = { n: this.n, s: round6(this.sum), lo: this.n ? this.min : null, hi: this.n ? this.max : null, b };
    if (this.scale !== 1000) json.k = this.scale;
    return json;
  }

  static fromJSON(json: HistJson | null | undefined, scale?: number): Histogram {
    const h = new Histogram(scale ?? json?.k ?? 1000);
    return h.merge(json);
  }

  clone(): Histogram {
    return new Histogram(this.scale).merge(this);
  }
}

function midpoint(index: number): number {
  return bucketLower(index) + (bucketWidth(index) - 1) / 2;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Stats straight from the wire form. */
export function histStats(json: HistJson | null | undefined): TrendStats {
  return json?.n ? Histogram.fromJSON(json).stats() : { ...EMPTY_TREND };
}

/** Merges several wire histograms into one. */
export function mergeHists(list: Array<HistJson | null | undefined>, scale = 1000): Histogram {
  const h = new Histogram(scale);
  for (const j of list) h.merge(j);
  return h;
}
