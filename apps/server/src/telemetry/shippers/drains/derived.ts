// Aggregates metrics derived from request logs within one delivery: counts are summed and
// distributions collect their observations per (name, tags, host, 10 s bucket).
import { RAW_BUCKET_MS } from '../../../shared/metrics';
import type { MetricSampleInput } from '../../metrics/store';
import type { MetricKind } from '../../types';

const MAX_OBSERVATIONS = 10_000;

type TagInput = Record<string, string | number | null | undefined>;

interface Agg {
  sample: MetricSampleInput;
  obs: number[] | null;
}

export class DerivedMetrics {
  private aggs = new Map<string, Agg>();
  private full: MetricSampleInput[] = [];

  constructor(private base: Record<string, string> = {}) {}

  get size(): number {
    return this.aggs.size + this.full.length;
  }

  count(name: string, ts: number, tags: TagInput, value = 1, unit?: string, host?: string | null): void {
    if (!Number.isFinite(value)) return;
    const a = this.agg('count', name, ts, tags, unit, host);
    a.sample.value += value;
  }

  gauge(name: string, ts: number, tags: TagInput, value: number, unit?: string, host?: string | null): void {
    if (!Number.isFinite(value)) return;
    const a = this.agg('gauge', name, ts, tags, unit, host);
    a.sample.value = value;
    a.sample.timestamp = Math.max(a.sample.timestamp, ts);
  }

  dist(name: string, ts: number, tags: TagInput, value: number, unit?: string, host?: string | null): void {
    if (!Number.isFinite(value) || value < 0) return;
    const a = this.agg('distribution', name, ts, tags, unit, host);
    a.obs!.push(value);
  }

  samples(): MetricSampleInput[] {
    const out = [...this.full];
    for (const a of this.aggs.values()) out.push(this.finish(a));
    return out;
  }

  private finish(a: Agg): MetricSampleInput {
    if (a.obs) {
      a.sample.observations = a.obs;
      a.sample.value = a.obs[a.obs.length - 1] ?? 0;
    }
    return a.sample;
  }

  private agg(kind: MetricKind, name: string, ts: number, tagsIn: TagInput, unit?: string, host?: string | null): Agg {
    const tags: Record<string, string> = { ...this.base };
    for (const [k, v] of Object.entries(tagsIn)) {
      if (v === null || v === undefined || v === '') continue;
      tags[k] = String(v).slice(0, 200);
    }
    const bucket = Math.floor(ts / RAW_BUCKET_MS);
    const tagKey = Object.keys(tags)
      .sort()
      .map((k) => `${k}=${tags[k]}`)
      .join('\u0001');
    const key = `${kind}\u0000${name}\u0000${bucket}\u0000${host ?? ''}\u0000${tagKey}`;
    let a = this.aggs.get(key);
    if (a && a.obs && a.obs.length >= MAX_OBSERVATIONS) {
      this.full.push(this.finish(a));
      a = undefined;
    }
    if (!a) {
      a = {
        sample: { name, kind, timestamp: ts, value: 0, tags, ...(host ? { host } : {}), ...(unit ? { unit } : {}) },
        obs: kind === 'distribution' ? [] : null,
      };
      this.aggs.set(key, a);
    }
    return a;
  }
}
