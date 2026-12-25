// The StatsD / DogStatsD listener of the server: aggregates datagrams and writes each window.
import dgram from 'node:dgram';
import net from 'node:net';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { eventFromInput, writeChangeEvent, type ChangeEventWrite } from '../insights/events';
import type { MetricSample } from '../types';
import { deliver } from './deliver';
import { MAX_EVENTS, parseStatsd, StatsdAggregator, type StatsdEvent, type StatsdFlush } from './statsd';
import { statsdConfig, type StatsdConfig } from './statsd-config';

/** A DogStatsD event as a change event, mapped like the HTTP events API (`s:` becomes the source); future times are clamped to now. */
export function statsdChangeEvent(e: StatsdEvent, now = Date.now()): ChangeEventWrite {
  const write = eventFromInput(
    {
      title: e.title,
      text: e.text,
      date_happened: Math.min(e.timestamp ?? now, now) / 1000,
      priority: e.priority,
      host: e.host ?? undefined,
      tags: e.tags,
      alert_type: e.alertType,
      aggregation_key: e.aggregationKey ?? undefined,
      source_type_name: e.sourceTypeName ?? undefined,
      source: e.sourceTypeName ? undefined : 'dogstatsd',
    },
    { now, author: null, viaSession: false, retentionDays: Number.POSITIVE_INFINITY },
  );
  return { ...write, meta: { ...write.meta, intake: 'dogstatsd' } };
}

/** Records kept for one more attempt when the store is unavailable (UDP senders cannot retry). */
const MAX_RETRY = 50_000;
const RECV_BUFFER = 4 * 1024 * 1024;

export class StatsdListener {
  readonly aggregator: StatsdAggregator;
  /** Datagrams received since start. */
  packets = 0;
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retry: MetricSample[] = [];
  private retryEvents: StatsdEvent[] = [];
  private flushing: Promise<void> = Promise.resolve();
  private stopping: Promise<void> | null = null;

  constructor(
    private readonly ctx: Ctx,
    readonly config: StatsdConfig,
  ) {
    this.aggregator = new StatsdAggregator({ flushMs: config.flushMs, percentiles: config.percentiles });
  }

  /** The bound UDP port (useful with port 0), or null when not listening. */
  get port(): number | null {
    return this.socket ? this.socket.address().port : null;
  }

  async start(): Promise<void> {
    if (this.socket) return;
    if (this.stopping) await this.stopping;
    const { host, port } = this.config;
    const socket = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4' });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, host, () => {
          socket.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      try {
        socket.close();
      } catch {
        // never bound
      }
      throw new Error(`cannot listen on udp://${host}:${port}: ${errorMessage(err)}`);
    }
    socket.on('error', (err) => this.ctx.log.warn(`intake: StatsD socket error: ${errorMessage(err)}`));
    socket.on('message', (msg) => this.receive(msg));
    try {
      socket.setRecvBufferSize(RECV_BUFFER);
    } catch {
      // The OS limit applies.
    }
    this.socket = socket;
    this.stopping = null;
    this.schedule();
    this.ctx.log.info(`StatsD listening on udp://${host}:${this.port} (flush every ${this.config.flushMs / 1000}s)`);
  }

  /** Handles one datagram. */
  receive(msg: Buffer, now = Date.now()): void {
    this.packets++;
    this.aggregator.add(parseStatsd(msg.toString('utf8'), { relativeGauges: this.config.relativeGauges }), msg.length, now);
  }

  private schedule(): void {
    if (!this.socket) return;
    const every = this.config.flushMs;
    // Flush just after each wall-clock window boundary so points line up across instances.
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().finally(() => this.schedule());
    }, every - (Date.now() % every) + 20);
    this.timer.unref();
  }

  /** Writes the current window (flushes never overlap). */
  flush(): Promise<void> {
    const run = this.flushing.then(() => this.flushOnce());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(): Promise<void> {
    const f = this.aggregator.flush();
    await this.storeEvents(f);
    const records = this.retry.length ? [...this.retry, ...f.records] : f.records;
    this.retry = [];
    if (f.dropped) this.ctx.log.warn(`intake: StatsD dropped ${f.dropped} samples (too many distinct series)`);
    if (!records.length && !f.invalid && !f.bytes) return;
    try {
      await deliver(this.ctx, 'metrics', 'statsd', { records, invalid: f.invalid, errors: f.errors }, f.bytes);
    } catch (err) {
      // Only this window's points are kept, so a long outage cannot grow the buffer.
      this.retry = f.records.slice(0, MAX_RETRY);
      this.ctx.log.warn(`intake: storing ${records.length} StatsD points failed (${errorMessage(err)}); retrying with the next flush`);
    }
  }

  /** Writes the window's events as change events; those not written get one more attempt with the next flush. */
  private async storeEvents(f: StatsdFlush): Promise<void> {
    if (f.droppedEvents) this.ctx.log.warn(`intake: StatsD dropped ${f.droppedEvents} events (more than ${MAX_EVENTS} in one window)`);
    const events = this.retryEvents.length ? [...this.retryEvents, ...f.events] : f.events;
    this.retryEvents = [];
    const now = Date.now();
    let i = 0;
    try {
      for (; i < events.length; i++) await writeChangeEvent(this.ctx, statsdChangeEvent(events[i]!, now));
    } catch (err) {
      this.retryEvents = events.slice(i, i + MAX_EVENTS);
      this.ctx.log.warn(`intake: storing ${events.length - i} StatsD events failed (${errorMessage(err)}); retrying with the next flush`);
    }
  }

  /** Closes the socket and writes what is pending (idempotent). */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const socket = this.socket;
    if (!socket) return Promise.resolve();
    this.socket = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopping = (async () => {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
      await this.flush().catch((err: unknown) => this.ctx.log.warn(`intake: final StatsD flush failed: ${errorMessage(err)}`));
    })();
    return this.stopping;
  }
}

const listeners = new WeakMap<Ctx, StatsdListener | null>();

/** The instance's StatsD listener, or null when OPSVORN_STATSD_PORT is not set. */
export function statsdListener(ctx: Ctx): StatsdListener | null {
  if (!listeners.has(ctx)) {
    const config = statsdConfig();
    listeners.set(ctx, config ? new StatsdListener(ctx, config) : null);
  }
  return listeners.get(ctx) ?? null;
}
