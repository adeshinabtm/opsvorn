// Ingest taps: in-process observers of the logs, spans, metrics and RUM events being ingested, for features
// that derive data from the raw stream (generated metrics). Callbacks are synchronous and must be
// cheap and read-only: aggregate in memory and flush from a runtime loop. A failing tap is skipped,
// so a tap can never fail ingestion. With no tap registered the call sites cost one size check.
import type { Ctx } from '../engine/context';
import type { WorkingLog } from './logs/processors';
import type { MetricSampleInput } from './metrics/store';
import type { RumWireEvent } from './rum/wire';
import type { NormalizedSpan } from './traces/derive';

type Db = Ctx['db'];

export interface LogTapBatch {
  /**
   * Logs after the log pipelines, including logs then dropped by exclusion processors (as for
   * log-based metrics on excluded logs). Timestamps are not yet checked against retention.
   */
  logs: WorkingLog[];
}

export interface SpanTapBatch {
  /** Spans newly counted by this write: stored ones, or all of them when `kept` is false. */
  spans: Array<{ span: NormalizedSpan; isEntry: boolean }>;
  /** Adjusted count: each span stands for this many spans. */
  weight: number;
  /** false for spans dropped by ingestion sampling, which update metrics without being stored. */
  kept: boolean;
}

export interface MetricTapBatch {
  /** Samples that arrived through the intake, as sent. Metrics Opsvorn derives itself are not included. */
  samples: MetricSampleInput[];
}

export interface RumTapBatch {
  appId: string;
  appName: string;
  service: string | null;
  env: string | null;
  version: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
  /** Sampled-in events with their corrected timestamp `t`. Views are re-sent as they update. */
  events: Array<{ ev: RumWireEvent; t: number }>;
}

export interface IngestTap {
  /** Registering another tap with the same name replaces it. */
  name: string;
  /** Only batches written to this database are delivered (all of them when omitted). */
  db?: Db;
  logs?(batch: LogTapBatch): void;
  spans?(batch: SpanTapBatch): void;
  metrics?(batch: MetricTapBatch): void;
  rum?(batch: RumTapBatch): void;
}

const taps = new Map<string, IngestTap>();

/** Registers a tap and returns a function that removes it. */
export function registerIngestTap(tap: IngestTap): () => void {
  taps.set(tap.name, tap);
  return () => {
    if (taps.get(tap.name) === tap) taps.delete(tap.name);
  };
}

export function hasIngestTaps(): boolean {
  return taps.size > 0;
}

function emit<K extends 'logs' | 'spans' | 'metrics' | 'rum'>(db: Db, kind: K, batch: Parameters<NonNullable<IngestTap[K]>>[0]): void {
  for (const tap of taps.values()) {
    const fn = tap[kind] as ((b: typeof batch) => void) | undefined;
    if (!fn || (tap.db && tap.db !== db)) continue;
    try {
      fn.call(tap, batch);
    } catch {
      // A broken tap must not fail ingestion.
    }
  }
}

export function tapLogs(db: Db, batch: LogTapBatch): void {
  if (taps.size > 0 && batch.logs.length > 0) emit(db, 'logs', batch);
}

export function tapSpans(db: Db, batch: SpanTapBatch): void {
  if (taps.size > 0 && batch.spans.length > 0) emit(db, 'spans', batch);
}

export function tapMetrics(db: Db, batch: MetricTapBatch): void {
  if (taps.size > 0 && batch.samples.length > 0) emit(db, 'metrics', batch);
}

export function tapRum(db: Db, batch: RumTapBatch): void {
  if (taps.size > 0 && batch.events.length > 0) emit(db, 'rum', batch);
}
