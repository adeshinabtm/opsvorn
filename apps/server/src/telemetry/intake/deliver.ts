// Hands normalized records to the telemetry stores and records usage.
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import type { IntakeSource } from '../../shared/intake';
import type { TelemetrySignal } from '../../shared/telemetry';
import { writeLogs } from '../logs/store';
import { type MetricSampleInput, writeMetrics } from '../metrics/store';
import { tapMetrics } from '../taps';
import { writeSpans } from '../traces/store';
import type { LogInput, SpanInput, WriteResult } from '../types';
import { samplingStatsTracker } from '../wire/sampling-stats';
import { CumulativeTracker } from './cumulative';
import type { Converted } from './otlp-convert';
import { usageMeter } from './usage';

export interface SignalRecords {
  metrics: MetricSampleInput;
  logs: LogInput;
  spans: SpanInput;
}

export interface Delivery {
  /** Records received (decoded), including invalid ones. */
  received: number;
  accepted: number;
  /** Invalid records plus records the store rejected. */
  rejected: number;
  /** First few reasons for rejected records. */
  errors: string[];
}

const MAX_ERRORS = 5;

/** Thrown when a store fails: the client should retry the whole request. */
export class StoreUnavailableError extends HttpError {
  constructor(signal: TelemetrySignal) {
    super(503, `Telemetry storage for ${signal} is temporarily unavailable; retry later`);
  }
}

async function write<S extends keyof SignalRecords>(ctx: Ctx, signal: S, records: Array<SignalRecords[S]>): Promise<WriteResult> {
  switch (signal) {
    case 'metrics': {
      const samples = records as MetricSampleInput[];
      const res = await writeMetrics(ctx, samples);
      tapMetrics(ctx.db, { samples });
      return res;
    }
    case 'logs':
      return writeLogs(ctx, records as LogInput[]);
    default:
      return writeSpans(ctx, records as SpanInput[]);
  }
}

/**
 * Stores converted records and records usage. `received` defaults to records + invalid (OTLP
 * metrics pass their data point count, since cumulative points may yield no record).
 * Throws StoreUnavailableError (503) when the store throws, after calling `converted.undo` (which
 * rolls back cumulative → delta state, see CumulativeTracker.record).
 */
export async function deliver<S extends keyof SignalRecords>(
  ctx: Ctx,
  signal: S,
  source: IntakeSource,
  converted: Converted<SignalRecords[S]> & { undo?: () => void },
  bytes: number,
  received = converted.records.length + converted.invalid,
): Promise<Delivery> {
  let result: WriteResult = { accepted: 0, rejected: 0 };
  if (converted.records.length) {
    try {
      result = await write(ctx, signal, converted.records);
    } catch (err) {
      converted.undo?.();
      ctx.log.error(`intake: storing ${converted.records.length} ${signal} from ${source} failed: ${errorMessage(err)}`);
      throw new StoreUnavailableError(signal);
    }
  }
  // Ingestion control statistics (spans received, stored and estimated before sampling).
  if (signal === 'spans' && converted.records.length) {
    try {
      samplingStatsTracker(ctx).record(converted.records as SpanInput[], bytes);
    } catch {
      // Statistics are best effort; they never fail a delivery.
    }
  }
  const total = Math.max(received, converted.records.length + converted.invalid);
  const storeRejected = Math.max(0, Math.min(converted.records.length, Number(result.rejected) || 0));
  const rejected = Math.min(total, converted.invalid + storeRejected);
  const errors = [...converted.errors];
  for (const e of result.errors ?? []) if (errors.length < MAX_ERRORS && e && !errors.includes(e)) errors.push(e);
  usageMeter(ctx).record(signal, source, total, bytes, rejected);
  return { received: total, accepted: Math.max(0, total - rejected), rejected, errors: errors.slice(0, MAX_ERRORS) };
}

const trackers = new WeakMap<Ctx, CumulativeTracker>();

/** Per-instance cumulative → delta state shared by OTLP, remote write and scraping (keys are source-prefixed). */
export function cumulativeTracker(ctx: Ctx): CumulativeTracker {
  let t = trackers.get(ctx);
  if (!t) {
    t = new CumulativeTracker();
    trackers.set(ctx, t);
  }
  return t;
}
