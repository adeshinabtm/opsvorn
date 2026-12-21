// Buffers records from the socket listeners (syslog, Graphite) and hands them to deliver() in
// batches, with backpressure watermarks for TCP and a bounded retry buffer for store outages.
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { IntakeSource } from '../../shared/intake';
import { recordHosts } from '../hosts/store';
import { deliver, type SignalRecords } from '../intake/deliver';

type Signal = 'logs' | 'metrics';

interface Group {
  signal: Signal;
  source: IntakeSource;
  records: Array<SignalRecords[Signal]>;
  invalid: number;
  errors: string[];
  bytes: number;
}

export interface BatcherOptions {
  /** Flush as soon as this many records are buffered. */
  maxBatch?: number;
  /** Otherwise flush this long after the first buffered record. */
  flushMs?: number;
  /** Listeners pause their TCP sockets while more records than this are pending… */
  high?: number;
  /** …and resume them below this. */
  low?: number;
  /** Records kept across failed writes (older ones are dropped first). */
  maxRetry?: number;
  /** Log prefix, e.g. "syslog". */
  label: string;
}

export interface BatcherStats {
  accepted: number;
  rejected: number;
  /** Records dropped after a store outage outlasted the retry buffer. */
  dropped: number;
  failedWrites: number;
}

const MAX_ERRORS = 5;
const DELIVER_CHUNK = 5_000;

export class IntakeBatcher {
  readonly stats: BatcherStats = { accepted: 0, rejected: 0, dropped: 0, failedWrites: 0 };
  private groups = new Map<string, Group>();
  private buffered = 0;
  private inflight = 0;
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private saturatedNow = false;
  private drainListeners = new Set<() => void>();
  private closed = false;
  private readonly opts: Required<BatcherOptions>;

  constructor(
    private readonly ctx: Ctx,
    opts: BatcherOptions,
  ) {
    this.opts = { maxBatch: 1_000, flushMs: 1_000, high: 20_000, low: 5_000, maxRetry: 50_000, ...opts };
  }

  /** Records buffered or being written. */
  get pending(): number {
    return this.buffered + this.inflight;
  }

  /** True while senders should be slowed down (TCP sockets paused, UDP datagrams dropped). */
  get saturated(): boolean {
    return this.saturatedNow;
  }

  /** Called once each time the backlog falls below the low watermark after being saturated. */
  onDrain(fn: () => void): () => void {
    this.drainListeners.add(fn);
    return () => this.drainListeners.delete(fn);
  }

  add<S extends Signal>(signal: S, source: IntakeSource, records: Array<SignalRecords[S]>, bytes: number, invalid = 0, errors: string[] = []): void {
    if (!records.length && !invalid && !bytes) return;
    const key = `${signal}:${source}`;
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = { signal, source, records: [], invalid: 0, errors: [] as string[], bytes: 0 }));
    for (const r of records) g.records.push(r);
    g.invalid += invalid;
    g.bytes += bytes;
    for (const e of errors) if (g.errors.length < MAX_ERRORS && !g.errors.includes(e)) g.errors.push(e);
    this.buffered += records.length;
    if (this.pending >= this.opts.high) this.saturatedNow = true;
    if (this.buffered >= this.opts.maxBatch) void this.flush();
    else if (!this.timer && !this.closed) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.opts.flushMs);
      this.timer.unref();
    }
  }

  /** Writes everything buffered (flushes never overlap). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const run = this.flushing.then(() => this.flushOnce());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  /** Final flush; later records are still accepted and written by an explicit flush(). */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async flushOnce(): Promise<void> {
    if (!this.groups.size) return;
    const groups = [...this.groups.values()];
    this.groups = new Map();
    this.inflight += this.buffered;
    this.buffered = 0;
    for (const g of groups) {
      for (let i = 0; i < Math.max(1, g.records.length); i += DELIVER_CHUNK) {
        const chunk = g.records.slice(i, i + DELIVER_CHUNK);
        const first = i === 0;
        try {
          const d = await deliver(
            this.ctx,
            g.signal,
            g.source,
            { records: chunk, invalid: first ? g.invalid : 0, errors: first ? g.errors : [] },
            first ? g.bytes : 0,
          );
          this.stats.accepted += d.accepted;
          this.stats.rejected += d.rejected;
        } catch (err) {
          this.stats.failedWrites++;
          this.requeue(g, chunk, first, err);
        } finally {
          this.inflight -= chunk.length;
        }
      }
    }
    this.checkDrain();
    if (this.buffered && !this.timer && !this.closed) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.opts.flushMs);
      this.timer.unref();
    }
  }

  private requeue(g: Group, chunk: Array<SignalRecords[Signal]>, first: boolean, err: unknown): void {
    const room = Math.max(0, this.opts.maxRetry - this.buffered);
    const kept = chunk.length > room ? chunk.slice(chunk.length - room) : chunk;
    const dropped = chunk.length - kept.length;
    if (dropped) this.stats.dropped += dropped;
    this.ctx.log.warn(
      `intake: storing ${chunk.length} ${g.signal} from ${this.opts.label} failed (${errorMessage(err)}); ` +
        (dropped ? `dropped ${dropped}, ` : '') +
        `retrying ${kept.length} with the next batch`,
    );
    const key = `${g.signal}:${g.source}`;
    let target = this.groups.get(key);
    if (!target) this.groups.set(key, (target = { signal: g.signal, source: g.source, records: [], invalid: 0, errors: [], bytes: 0 }));
    target.records.unshift(...kept);
    if (first) {
      target.invalid += g.invalid;
      target.bytes += g.bytes;
    }
    this.buffered += kept.length;
  }

  private checkDrain(): void {
    if (!this.saturatedNow || this.pending >= this.opts.low) return;
    this.saturatedNow = false;
    for (const fn of [...this.drainListeners]) {
      try {
        fn();
      } catch (err) {
        this.ctx.log.warn(`intake: ${this.opts.label} drain listener failed: ${errorMessage(err)}`);
      }
    }
  }
}

/** Reports the hosts that send to a listener, at most once per host per interval. */
export class HostReporter {
  private lastReported = new Map<string, number>();
  private pending = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: Ctx,
    private readonly source: string,
    private readonly everyMs = 60_000,
    private readonly maxHosts = 10_000,
  ) {}

  seen(name: string | null | undefined, now = Date.now()): void {
    if (!name) return;
    const last = this.lastReported.get(name);
    if (last !== undefined && now - last < this.everyMs) return;
    if (this.lastReported.size >= this.maxHosts) {
      for (const [k, t] of this.lastReported) if (now - t >= this.everyMs) this.lastReported.delete(k);
      if (this.lastReported.size >= this.maxHosts) return;
    }
    this.lastReported.set(name, now);
    this.pending.set(name, now);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, 2_000);
      this.timer.unref();
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending.size) return this.writing;
    const reports = [...this.pending].map(([name, seenAt]) => ({ name, source: this.source, seenAt, agent: false }));
    this.pending = new Map();
    this.writing = this.writing
      .then(() => recordHosts(this.ctx, reports))
      .then(
        () => undefined,
        (err: unknown) => {
          for (const r of reports) this.lastReported.delete(r.name);
          this.ctx.log.warn(`intake: recording ${reports.length} ${this.source} hosts failed: ${errorMessage(err)}`);
        },
      );
    return this.writing;
  }
}
