// Output of generate_metrics processors: accumulated per metric and tag set on each node, written
// to the metric store every 10 seconds (counts and sums as count deltas, distributions as summaries
// with a reservoir of observations for percentiles).
import type { Ctx } from '../../engine/context';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import type { MetricMeasure } from './processors';
import { datedAt } from './stats';

const MAX_SERIES = 10_000;
const RESERVOIR = 1000;

interface Cell {
  name: string;
  measure: MetricMeasure;
  tags: Record<string, string>;
  count: number;
  sum: number;
  min: number;
  max: number;
  obs: number[];
  seen: number;
}

export class GeneratedMetrics {
  private cells = new Map<string, Cell>();
  /** Values dropped because too many series were pending. */
  overflow = 0;

  add(name: string, measure: MetricMeasure, tags: Record<string, string>, value: number): void {
    const key = `${name}\u0000${measure}\u0000${JSON.stringify(tags)}`;
    let c = this.cells.get(key);
    if (!c) {
      if (this.cells.size >= MAX_SERIES) {
        this.overflow++;
        return;
      }
      this.cells.set(key, (c = { name, measure, tags, count: 0, sum: 0, min: Infinity, max: -Infinity, obs: [], seen: 0 }));
    }
    c.count++;
    c.sum += value;
    if (measure !== 'distribution') return;
    if (value < c.min) c.min = value;
    if (value > c.max) c.max = value;
    c.seen++;
    if (c.obs.length < RESERVOIR) c.obs.push(value);
    else {
      const j = Math.floor(Math.random() * c.seen);
      if (j < RESERVOIR) c.obs[j] = value;
    }
  }

  get size(): number {
    return this.cells.size;
  }

  private merge(c: Cell): void {
    const key = `${c.name}\u0000${c.measure}\u0000${JSON.stringify(c.tags)}`;
    const cur = this.cells.get(key);
    if (!cur) {
      this.cells.set(key, c);
      return;
    }
    cur.count += c.count;
    cur.sum += c.sum;
    cur.min = Math.min(cur.min, c.min);
    cur.max = Math.max(cur.max, c.max);
    cur.seen += c.seen;
    cur.obs = cur.obs.concat(c.obs).slice(0, RESERVOIR);
  }

  /** Writes what accumulated; puts it back when the write fails. */
  async flush(ctx: Ctx, now = Date.now()): Promise<number> {
    if (!this.cells.size) return 0;
    const cells = [...this.cells.values()];
    this.cells = new Map();
    const samples: MetricSampleInput[] = cells.map((c) =>
      c.measure === 'distribution'
        ? { name: c.name, kind: 'distribution', timestamp: now, value: c.sum / c.count, summary: { count: c.count, sum: c.sum, min: c.min, max: c.max }, observations: c.obs, tags: c.tags }
        : { name: c.name, kind: 'count', timestamp: now, value: c.measure === 'count' ? c.count : c.sum, tags: c.tags },
    );
    try {
      await ingestMetrics(ctx, samples, datedAt(now));
    } catch (err) {
      for (const c of cells) this.merge(c);
      throw err;
    }
    return samples.length;
  }
}
