// Live destinations: one sink and delivery queue per enabled destination, rebuilt when its row
// changes. Replaced queues are flushed in the background and kept until their counters are saved.
import { sql } from 'drizzle-orm';
import { pipelineDestinations } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import { DESTINATION_INFO, type DestinationKind, type DestinationType, type PipelineSignal } from '../../../shared/pipelines';
import type { WorkingLog } from '../../logs/processors';
import { archiveSink } from '../archives/writer';
import { storeFor } from '../archives/store';
import { adapterFor, type Matcher, type SpanWork } from '../fields';
import type { PipelineStats } from '../stats';
import { batchingOf, bufferOf, loadDestinationConfig, openSecrets, retriesOf } from './config';
import { BatchQueue, errorText, PermanentError, type QueueStats } from './queue';
import { datadogSink, elasticSink, httpSink, otlpSink, type Sink, splunkSink, syslogSink } from './transports';

export type DestinationRow = typeof pipelineDestinations.$inferSelect;

export function buildSink(ctx: Ctx, row: Pick<DestinationRow, 'id' | 'type' | 'signal' | 'config' | 'secrets'>): Sink {
  const type = row.type as DestinationType;
  const signal = row.signal as PipelineSignal;
  const info = DESTINATION_INFO[type];
  if (!info) throw new PermanentError(`Unknown destination type ${row.type}`);
  if (!info.signals.includes(signal)) throw new PermanentError(`${info.label} does not accept ${signal}`);
  const secrets = openSecrets(ctx.secret, row.secrets);
  switch (type) {
    case 'local':
    case 's3': {
      const config = loadDestinationConfig(type, row.config);
      return archiveSink(ctx, row.id, config, storeFor(ctx, { type, config }, secrets));
    }
    case 'http':
      return httpSink(signal, loadDestinationConfig('http', row.config), secrets);
    case 'splunk_hec':
      return splunkSink(signal, loadDestinationConfig('splunk_hec', row.config), secrets);
    case 'elasticsearch':
      return elasticSink(signal, loadDestinationConfig('elasticsearch', row.config), secrets);
    case 'datadog':
      return datadogSink(loadDestinationConfig('datadog', row.config), secrets);
    case 'syslog':
      return syslogSink(loadDestinationConfig('syslog', row.config));
    case 'otlp':
      return otlpSink(signal, loadDestinationConfig('otlp', row.config), secrets);
  }
}

export interface LiveDestination {
  id: string;
  name: string;
  type: DestinationType;
  kind: DestinationKind;
  signal: PipelineSignal;
  includeDropped: boolean;
  updatedAt: number;
  matcher: Matcher<WorkingLog> | Matcher<SpanWork> | null;
  sink: Sink;
  queue: BatchQueue;
}

export interface DestinationStatsBatch {
  id: string;
  name: string;
  type: string;
  stats: QueueStats;
}

const BLOCK_WAIT_MS = 5000;

export class DestinationManager {
  private entries = new Map<string, LiveDestination>();
  private retired: LiveDestination[] = [];
  /** Destinations that could not be started: id → updatedAt and the reason. */
  readonly errors = new Map<string, { updatedAt: number; message: string }>();
  private closed = false;

  constructor(private readonly ctx: Ctx) {}

  private build(row: DestinationRow): LiveDestination {
    const type = row.type as DestinationType;
    const signal = row.signal as PipelineSignal;
    const sink = buildSink(this.ctx, row);
    let matcher: LiveDestination['matcher'];
    try {
      matcher = adapterFor(signal).compile(row.query);
    } catch (err) {
      sink.close?.();
      throw new PermanentError(`Query: ${errorText(err)}`);
    }
    const config = row.config ?? {};
    return {
      id: row.id,
      name: row.name,
      type,
      kind: DESTINATION_INFO[type].kind,
      signal,
      includeDropped: row.includeDropped,
      updatedAt: row.updatedAt.getTime(),
      matcher,
      sink,
      queue: new BatchQueue({ batching: batchingOf(type, config), buffer: bufferOf(config), maxRetries: retriesOf(config), send: sink.send.bind(sink) }),
    };
  }

  private retire(e: LiveDestination): void {
    this.retired.push(e);
    void e.queue.close(5000).finally(() => e.sink.close?.());
  }

  /** Matches the live destinations to the saved ones (enabled rows only). */
  sync(rows: DestinationRow[]): void {
    if (this.closed) return;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.enabled) continue;
      seen.add(row.id);
      const updatedAt = row.updatedAt.getTime();
      const live = this.entries.get(row.id);
      if (live?.updatedAt === updatedAt) continue;
      if (this.errors.get(row.id)?.updatedAt === updatedAt) continue;
      if (live) {
        this.retire(live);
        this.entries.delete(row.id);
      }
      this.errors.delete(row.id);
      try {
        this.entries.set(row.id, this.build(row));
      } catch (err) {
        const message = errorText(err);
        this.errors.set(row.id, { updatedAt, message });
        this.ctx.log.warn(`pipelines: destination ${row.name} not started: ${message}`);
      }
    }
    for (const [id, e] of this.entries) {
      if (seen.has(id)) continue;
      this.retire(e);
      this.entries.delete(id);
    }
    for (const id of [...this.errors.keys()]) if (!seen.has(id)) this.errors.delete(id);
  }

  has(signal: PipelineSignal): boolean {
    for (const e of this.entries.values()) if (e.signal === signal) return true;
    return false;
  }

  get(id: string): LiveDestination | undefined {
    return this.entries.get(id);
  }

  /** Queues the event for every destination of its signal whose query matches. */
  dispatch(signal: 'logs', e: WorkingLog, droppedBy: string | null): void;
  dispatch(signal: 'spans', e: SpanWork, droppedBy: string | null): void;
  dispatch(signal: PipelineSignal, e: WorkingLog | SpanWork, droppedBy: string | null): void {
    for (const d of this.entries.values()) {
      if (d.signal !== signal) continue;
      if (droppedBy && !d.includeDropped) continue;
      try {
        if (d.matcher && !(d.matcher as Matcher<WorkingLog | SpanWork>)(e)) continue;
        d.queue.push(d.sink.encode(signal === 'spans' ? (e as SpanWork).span : (e as WorkingLog), droppedBy));
      } catch (err) {
        d.queue.stats.lastErrorAt = Date.now();
        d.queue.stats.lastError = `Could not encode an event: ${errorText(err)}`.slice(0, 500);
        d.queue.stats.droppedEvents++;
      }
    }
  }

  /** Waits (up to 5 s) while a destination of the signal set to "block" is over its buffer size. */
  async backpressure(signal: PipelineSignal): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const d of this.entries.values()) if (d.signal === signal && d.queue.congested) waits.push(d.queue.waitForRoom(BLOCK_WAIT_MS));
    if (waits.length) await Promise.all(waits);
  }

  queued(id: string): number {
    return this.entries.get(id)?.queue.size ?? 0;
  }

  /** Sends what is queued now (tests, shutdown). */
  async flush(timeoutMs = 10_000): Promise<void> {
    await Promise.all([...this.entries.values()].map((d) => d.queue.flush(timeoutMs)));
  }

  async close(timeoutMs = 5000): Promise<void> {
    this.closed = true;
    const all = [...this.entries.values()];
    this.entries.clear();
    this.retired.push(...all);
    await Promise.all(all.map((d) => d.queue.close(timeoutMs).finally(() => d.sink.close?.())));
  }

  /** Counters since the last call, per destination (retired queues included until they close). */
  drainStats(stats: PipelineStats): DestinationStatsBatch[] {
    const out: DestinationStatsBatch[] = [];
    const take = (d: LiveDestination) => {
      const s = d.queue.takeStats();
      const tags = { destination_id: d.id, destination: d.name, type: d.type, signal: d.signal };
      stats.count('pipelines.destination.events', { ...tags, outcome: 'sent' }, s.sentEvents);
      stats.count('pipelines.destination.events', { ...tags, outcome: 'dead_letter' }, s.deadLetterEvents);
      stats.count('pipelines.destination.events', { ...tags, outcome: 'dropped' }, s.droppedEvents);
      stats.count('pipelines.destination.bytes', tags, s.sentBytes);
      stats.count('pipelines.destination.failed_batches', tags, s.failedBatches);
      if (s.sentEvents || s.sentBytes || s.failedBatches || s.deadLetterEvents || s.droppedEvents || s.lastSuccessAt || s.lastErrorAt) {
        out.push({ id: d.id, name: d.name, type: d.type, stats: s });
      }
    };
    for (const d of this.entries.values()) {
      take(d);
      stats.gauge('pipelines.destination.queued', { destination_id: d.id, destination: d.name, type: d.type, signal: d.signal }, d.queue.size);
    }
    this.retired = this.retired.filter((d) => {
      take(d);
      return !d.queue.isClosed;
    });
    return out;
  }
}

const merge = (a: QueueStats, b: QueueStats): QueueStats => ({
  sentEvents: a.sentEvents + b.sentEvents,
  sentBytes: a.sentBytes + b.sentBytes,
  failedBatches: a.failedBatches + b.failedBatches,
  deadLetterEvents: a.deadLetterEvents + b.deadLetterEvents,
  droppedEvents: a.droppedEvents + b.droppedEvents,
  lastSuccessAt: Math.max(a.lastSuccessAt ?? 0, b.lastSuccessAt ?? 0) || null,
  lastErrorAt: Math.max(a.lastErrorAt ?? 0, b.lastErrorAt ?? 0) || null,
  lastError: (b.lastErrorAt ?? 0) >= (a.lastErrorAt ?? 0) ? (b.lastError ?? a.lastError) : a.lastError,
});

/** Adds the counters to the destination rows (without touching updated_at). Returns those not saved. */
export async function saveDestinationStats(ctx: Ctx, batch: DestinationStatsBatch[]): Promise<DestinationStatsBatch[]> {
  const byId = new Map<string, DestinationStatsBatch>();
  for (const b of batch) {
    const prev = byId.get(b.id);
    byId.set(b.id, prev ? { ...prev, stats: merge(prev.stats, b.stats) } : b);
  }
  const failed: DestinationStatsBatch[] = [];
  for (const b of byId.values()) {
    const s = b.stats;
    const t = pipelineDestinations;
    try {
      await ctx.db
        .update(t)
        .set({
          sentEvents: sql`${t.sentEvents} + ${s.sentEvents}`,
          sentBytes: sql`${t.sentBytes} + ${s.sentBytes}`,
          failedBatches: sql`${t.failedBatches} + ${s.failedBatches}`,
          deadLetterEvents: sql`${t.deadLetterEvents} + ${s.deadLetterEvents}`,
          droppedEvents: sql`${t.droppedEvents} + ${s.droppedEvents}`,
          ...(s.lastSuccessAt ? { lastSuccessAt: new Date(s.lastSuccessAt) } : {}),
          ...(s.lastErrorAt ? { lastErrorAt: new Date(s.lastErrorAt), lastError: s.lastError } : {}),
        })
        .where(sql`${t.id} = ${b.id}`);
    } catch {
      failed.push(b);
    }
  }
  return failed;
}

