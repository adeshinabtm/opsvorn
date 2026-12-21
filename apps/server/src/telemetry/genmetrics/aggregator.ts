// In-memory aggregation shared by the live taps, previews and backfills: events are summed per
// group and 10-second bucket (counts) or folded into exact count / sum / min / max plus a
// sketch (distributions), then written to the metric store as one sample per group and bucket.
import { GENMETRIC_OTHER } from '../../shared/genmetrics';
import { RAW_BUCKET_MS } from '../../shared/metrics';
import type { MetricSampleInput } from '../metrics/store';
import { addToSketch, binValue, compactSketch, mergeSketch, type SketchBins } from '../metrics/sketch';
import { groupValue } from './fields';

export const BUCKET_MS = RAW_BUCKET_MS;
export const HOUR_MS = 3_600_000;
/** Group key of the series that collects groups beyond the cardinality limit. */
export const OTHER_KEY = '\u0000other';

export const hourOf = (t: number) => t - (((t % HOUR_MS) + HOUR_MS) % HOUR_MS);
export const bucketOf = (t: number) => t - (((t % BUCKET_MS) + BUCKET_MS) % BUCKET_MS);

export interface Cell {
  bucket: number;
  /** Events (weighted); for distributions the number of observations. */
  count: number;
  sum: number;
  min: number;
  max: number;
  bins: SketchBins | null;
}

export interface GroupCells {
  key: string;
  /** Group values in group-by order; null for `other`. */
  values: string[] | null;
  cells: Map<number, Cell>;
}

/** Decides whether a group gets its own series in an (event-time) hour or folds into `other`. */
export interface Guard {
  admit(hour: number, key: string): boolean;
}

/** Cardinality guard of previews and backfills: the first `limit` groups of each hour are admitted. */
export class LocalGuard implements Guard {
  readonly hours = new Map<number, Set<string>>();
  constructor(readonly limit: number) {}

  admit(hour: number, key: string): boolean {
    let set = this.hours.get(hour);
    if (!set) {
      set = new Set();
      this.hours.set(hour, set);
    }
    if (set.has(key)) return true;
    if (set.size >= this.limit) return false;
    set.add(key);
    return true;
  }
}

export class Aggregator {
  readonly groups = new Map<string, GroupCells>();
  /** Events seen (weighted), including folded ones. */
  events = 0;

  constructor(
    readonly distribution: boolean,
    readonly percentiles: boolean,
    readonly guard: Guard | null,
  ) {}

  get empty() {
    return this.groups.size === 0;
  }

  /** Adds one event (weight w) at time t; `value` is the observation for distributions. */
  add(t: number, key: string, values: string[] | null, value: number, w: number): void {
    let g: GroupCells | undefined;
    if (this.guard && key !== '' && !this.guard.admit(hourOf(t), key)) {
      g = this.groups.get(OTHER_KEY);
      if (!g) {
        g = { key: OTHER_KEY, values: null, cells: new Map() };
        this.groups.set(OTHER_KEY, g);
      }
    } else {
      g = this.groups.get(key);
      if (!g) {
        g = { key, values, cells: new Map() };
        this.groups.set(key, g);
      }
    }
    const bucket = bucketOf(t);
    let c = g.cells.get(bucket);
    if (!c) {
      c = { bucket, count: 0, sum: 0, min: Infinity, max: -Infinity, bins: null };
      g.cells.set(bucket, c);
    }
    c.count += w;
    this.events += w;
    if (this.distribution) {
      c.sum += value * w;
      if (value < c.min) c.min = value;
      if (value > c.max) c.max = value;
      if (this.percentiles) addToSketch((c.bins ??= {}), value, w);
    }
  }

  /** Moves the cells of `key` in the given hours (all when omitted) into `other`. */
  fold(key: string, hours?: ReadonlySet<number>): void {
    const g = this.groups.get(key);
    if (!g || key === OTHER_KEY) return;
    let other = this.groups.get(OTHER_KEY);
    for (const [bucket, c] of g.cells) {
      if (hours && !hours.has(hourOf(bucket))) continue;
      if (!other) {
        other = { key: OTHER_KEY, values: null, cells: new Map() };
        this.groups.set(OTHER_KEY, other);
      }
      const into = other.cells.get(bucket);
      if (!into) other.cells.set(bucket, c);
      else mergeCell(into, c);
      g.cells.delete(bucket);
    }
    if (!g.cells.size) this.groups.delete(key);
  }
}

const GROUP_SEP = '\u0001';
const NO_VALUES: string[] = [];

/** Adds an event under its group (the group-by values read from the record). */
export function addGrouped<R>(agg: Aggregator, groupBy: string[], r: R, read: (r: R, f: string) => unknown, t: number, value: number, w: number): void {
  if (!groupBy.length) {
    agg.add(t, '', NO_VALUES, value, w);
    return;
  }
  if (groupBy.length === 1) {
    const v = groupValue(read(r, groupBy[0]!));
    agg.add(t, v, [v], value, w);
    return;
  }
  const values = groupBy.map((f) => groupValue(read(r, f)));
  agg.add(t, values.join(GROUP_SEP), values, value, w);
}

export function mergeCell(into: Cell, c: Cell): void {
  into.count += c.count;
  into.sum += c.sum;
  if (c.min < into.min) into.min = c.min;
  if (c.max > into.max) into.max = c.max;
  if (c.bins) mergeSketch((into.bins ??= {}), c.bins);
}

export interface SampleTarget {
  name: string;
  tagKeys: string[];
  unit: string | null;
  description: string | null;
}

/**
 * Explicit-bucket histogram that reproduces sketch bins exactly in the metric store: each bin
 * becomes a zero-width bucket (v, v] whose midpoint is the bin's own value.
 */
export function sketchHistogram(bins: SketchBins): { bounds: number[]; counts: number[] } | null {
  const entries = Object.entries(compactSketch(bins))
    .filter(([, n]) => n > 0)
    .map(([k, n]) => [binValue(k), n] as const)
    .sort((a, b) => a[0] - b[0]);
  if (!entries.length) return null;
  const bounds: number[] = [];
  const counts: number[] = [0];
  for (const [v, n] of entries) {
    bounds.push(v, v);
    counts.push(n, 0);
  }
  return { bounds, counts };
}

export function groupTags(target: SampleTarget, values: string[] | null): Record<string, string> {
  const tags: Record<string, string> = {};
  target.tagKeys.forEach((k, i) => {
    tags[k] = values ? (values[i] ?? GENMETRIC_OTHER) : GENMETRIC_OTHER;
  });
  return tags;
}

/** Metric samples for every non-empty cell. */
export function toSamples(target: SampleTarget, agg: Aggregator): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  for (const g of agg.groups.values()) {
    const tags = groupTags(target, g.values);
    for (const c of g.cells.values()) {
      if (!(c.count > 0)) continue;
      if (!agg.distribution) {
        out.push({ name: target.name, kind: 'count', timestamp: c.bucket, value: c.count, tags, unit: target.unit, description: target.description });
        continue;
      }
      const sample: MetricSampleInput = {
        name: target.name,
        kind: 'distribution',
        timestamp: c.bucket,
        value: c.sum / c.count,
        summary: { count: c.count, sum: c.sum, min: c.min, max: c.max },
        tags,
        unit: target.unit,
        description: target.description,
      };
      const hist = c.bins ? sketchHistogram(c.bins) : null;
      if (hist) sample.histogram = hist;
      out.push(sample);
    }
  }
  return out;
}

export interface HourUsage {
  events: number;
  samples: number;
  folded: number;
  groups: number;
}

/** Events, samples and folded events per hour, for genmetric_usage. */
export function usageByHour(agg: Aggregator): Map<number, HourUsage> {
  const out = new Map<number, HourUsage>();
  for (const g of agg.groups.values()) {
    const seen = new Set<number>();
    for (const c of g.cells.values()) {
      const hour = hourOf(c.bucket);
      let u = out.get(hour);
      if (!u) {
        u = { events: 0, samples: 0, folded: 0, groups: 0 };
        out.set(hour, u);
      }
      u.events += c.count;
      u.samples++;
      if (g.key === OTHER_KEY) u.folded += c.count;
      if (!seen.has(hour)) {
        seen.add(hour);
        u.groups++;
      }
    }
  }
  return out;
}
