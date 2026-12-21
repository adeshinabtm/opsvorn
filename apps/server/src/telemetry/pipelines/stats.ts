// Counters for the pipelines overview, written as metrics (pipelines.*) every 10 seconds. Hot paths
// count into plain per-batch maps (BatchStats); a batch is merged here once, building tags once.
// Events count when they happened rather than when they arrive, so backfills and agents catching up
// fill in the charts instead of showing as a burst, and the charts line up with the explorers.
import type { Ctx } from '../../engine/context';
import { METRIC_LIMITS, RAW_BUCKET_MS } from '../../shared/metrics';
import type { PipelineSignal } from '../../shared/pipelines';
import { type IngestOptions, ingestMetrics, type MetricSampleInput } from '../metrics/store';

type Tags = Record<string, string>;

const MINUTE = 60_000;
/** Events from this recently count in the 10 seconds they happened; older ones in their minute. */
const RECENT_MS = 5 * MINUTE;
/** Events older than this (or from the future) count when they arrive. */
const MAX_AGE_MS = 30 * 24 * 60 * MINUTE;
/** Pending counters; past this, events count when they are written rather than grow the map. */
const MAX_CELLS = 50_000;

interface Cell {
  name: string;
  tags: Tags;
  value: number;
  /** When the events happened (a 10-second or minute bucket); unset for counts dated when written. */
  at?: number;
}

export type DropStage = 'pipeline' | 'quota';
export type ErrorStage = 'config' | 'sds' | 'pipeline' | 'quota' | 'destination' | 'archive' | 'rehydrate' | 'flush';

/** Per-batch counts keyed by ids (no tag objects on the hot path). */
export class BatchStats {
  received = 0;
  stored = 0;
  droppedPipeline = 0;
  droppedQuota = 0;
  redacted = 0;
  /** Events with at least one scanner finding. */
  scanned = 0;
  findings = 0;
  errors = 0;
  /** pipeline id → counts */
  pipelines = new Map<string, { name: string; in: number; out: number; dropped: number }>();
  /** pipeline id/processor id → counts */
  processors = new Map<string, { pipelineId: string; pipeline: string; id: string; name: string; type: string; matched: number; dropped: number }>();
  /** rule id → [name, count] */
  rules = new Map<string, { name: string; count: number }>();
  /** quota id → [name, dropped] */
  quotas = new Map<string, { name: string; dropped: number }>();

  pipeline(id: string, name: string) {
    let c = this.pipelines.get(id);
    if (!c) this.pipelines.set(id, (c = { name, in: 0, out: 0, dropped: 0 }));
    return c;
  }

  processor(pipelineId: string, pipeline: string, id: string, name: string, type: string) {
    const key = `${pipelineId}/${id}`;
    let c = this.processors.get(key);
    if (!c) this.processors.set(key, (c = { pipelineId, pipeline, id, name, type, matched: 0, dropped: 0 }));
    return c;
  }
}

/** One batch's counts, by when the events happened. */
export class TimedBatchStats {
  /** Events dated when they are written: no usable time, from the future or older than 30 days. */
  readonly current = new BatchStats();
  private readonly timed = new Map<number, BatchStats>();

  constructor(private readonly now: number) {}

  /** The counts an event that happened at `eventMs` adds to. */
  at(eventMs: number): BatchStats {
    if (!(eventMs <= this.now && eventMs > this.now - MAX_AGE_MS)) return this.current;
    const unit = eventMs > this.now - RECENT_MS ? RAW_BUCKET_MS : MINUTE;
    const bucket = Math.floor(eventMs / unit) * unit;
    let b = this.timed.get(bucket);
    if (!b) this.timed.set(bucket, (b = new BatchStats()));
    return b;
  }

  mergeInto(stats: PipelineStats, signal: PipelineSignal): void {
    stats.merge(signal, this.current);
    for (const [at, b] of this.timed) stats.merge(signal, b, at);
  }
}

export class PipelineStats {
  private counters = new Map<string, Cell>();
  private gauges = new Map<string, Cell>();

  /** Adds to a counter, dated `at` (when the events happened) or, without it, when it is written. */
  count(name: string, tags: Tags, value = 1, at?: number): void {
    if (!value) return;
    const series = `${name}\u0000${JSON.stringify(tags)}`;
    let key = at === undefined ? series : `${at}\u0000${series}`;
    let c = this.counters.get(key);
    if (!c && at !== undefined && this.counters.size >= MAX_CELLS) {
      at = undefined;
      key = series;
      c = this.counters.get(key);
    }
    if (c) c.value += value;
    else this.counters.set(key, { name, tags, value, at });
  }

  gauge(name: string, tags: Tags, value: number): void {
    this.gauges.set(`${name}\u0000${JSON.stringify(tags)}`, { name, tags, value });
  }

  error(stage: ErrorStage, n = 1): void {
    this.count('pipelines.errors', { stage }, n);
  }

  /** Adds a batch's counts, dated `at` (see count). */
  merge(signal: PipelineSignal, b: BatchStats, at?: number): void {
    this.count('pipelines.events.received', { signal }, b.received, at);
    this.count('pipelines.events.stored', { signal }, b.stored, at);
    this.count('pipelines.events.dropped', { signal, stage: 'pipeline' }, b.droppedPipeline, at);
    this.count('pipelines.events.dropped', { signal, stage: 'quota' }, b.droppedQuota, at);
    this.count('pipelines.events.redacted', { signal }, b.redacted, at);
    this.count('pipelines.sds.events', { signal }, b.scanned, at);
    this.count('pipelines.errors', { stage: 'pipeline' }, b.errors, at);
    for (const [id, c] of b.pipelines) {
      const tags = { pipeline_id: id, pipeline: c.name, signal };
      this.count('pipelines.pipeline.events_in', tags, c.in, at);
      this.count('pipelines.pipeline.events_out', tags, c.out, at);
      this.count('pipelines.pipeline.events_dropped', tags, c.dropped, at);
    }
    for (const c of b.processors.values()) {
      const tags = { pipeline_id: c.pipelineId, processor_id: c.id, processor: c.name, type: c.type };
      this.count('pipelines.processor.matched', tags, c.matched, at);
      this.count('pipelines.processor.dropped', tags, c.dropped, at);
    }
    for (const [id, c] of b.rules) this.count('pipelines.sds.findings', { signal, rule_id: id, rule: c.name }, c.count, at);
    for (const [id, c] of b.quotas) this.count('pipelines.quota.dropped', { quota_id: id, quota: c.name, signal }, c.dropped, at);
  }

  /** Takes the pending samples, dated `now` unless they have a time (counters are reset; gauges are reported once). */
  drain(now: number): MetricSampleInput[] {
    const out: MetricSampleInput[] = [];
    for (const c of this.counters.values()) out.push({ name: c.name, kind: 'count', timestamp: c.at ?? now, value: c.value, tags: c.tags });
    for (const c of this.gauges.values()) out.push({ name: c.name, kind: 'gauge', timestamp: now, value: c.value, tags: c.tags });
    this.counters.clear();
    this.gauges.clear();
    return out;
  }

  /** Puts samples drained at `drainedAt` back after a failed write (counters only; gauges are refreshed anyway). */
  restore(samples: MetricSampleInput[], drainedAt: number): void {
    for (const s of samples) if (s.kind === 'count') this.count(s.name, s.tags, s.value, s.timestamp === drainedAt ? undefined : s.timestamp);
  }
}

/** Write options that accept samples dated `at`, also when that is more than an hour ago (backfills). */
export function datedAt(at: number): IngestOptions {
  return { maxPastMs: Math.max(METRIC_LIMITS.maxPastMs, Date.now() - at + 60_000) };
}

/** Writes the pending counters; those without a time of their own are dated `at`. */
export async function writeStats(ctx: Ctx, stats: PipelineStats, at = Date.now()): Promise<void> {
  const samples = stats.drain(at);
  if (!samples.length) return;
  const oldest = samples.reduce((min, s) => Math.min(min, s.timestamp), at);
  try {
    await ingestMetrics(ctx, samples, datedAt(oldest));
  } catch (err) {
    stats.restore(samples, at);
    throw err;
  }
}
