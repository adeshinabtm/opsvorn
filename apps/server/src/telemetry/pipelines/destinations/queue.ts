// A bounded, batching delivery queue with retries: one batch in flight at a time, exponential
// backoff with jitter, dead-lettering after the retry limit (or at once for permanent errors).
import type { DestinationBatching } from '../../../shared/pipelines';
import type { BufferSettings } from './config';
import type { EncodedItem } from './encode';

/** The destination refused the batch for good (4xx, bad credentials…): retrying will not help. */
export class PermanentError extends Error {}

export interface SendOutcome {
  /** Events delivered. */
  sent: number;
  /** Bytes sent (request body). */
  bytes: number;
  /** Events to send again (transient per-event failures). */
  retry?: EncodedItem[];
  /** Events the destination rejected for good. */
  rejected?: number;
  error?: string;
}

export type Sender = (items: EncodedItem[], signal: AbortSignal) => Promise<SendOutcome>;

export interface QueueStats {
  sentEvents: number;
  sentBytes: number;
  failedBatches: number;
  deadLetterEvents: number;
  droppedEvents: number;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
}

export const emptyQueueStats = (): QueueStats => ({
  sentEvents: 0,
  sentBytes: 0,
  failedBatches: 0,
  deadLetterEvents: 0,
  droppedEvents: 0,
  lastSuccessAt: null,
  lastErrorAt: null,
  lastError: null,
});

export interface QueueOptions {
  batching: DestinationBatching;
  buffer: BufferSettings;
  maxRetries: number;
  send: Sender;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** First retry delay (doubles per attempt, capped at maxBackoffMs). */
  backoffMs?: number;
  maxBackoffMs?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return 'request timed out';
  if (cause && (cause.code || cause.message)) return `${err.message}: ${cause.code ?? cause.message}`;
  return err.message;
};

export class BatchQueue {
  private items: EncodedItem[] = [];
  private bytes = 0;
  private inflight = 0;
  private sending = false;
  private attempt = 0;
  private retryAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = 0;
  private flushing = 0;
  private flushFailed = false;
  private closed = false;
  private controller: AbortController | null = null;
  private readonly maxBytes: number;
  stats: QueueStats = emptyQueueStats();

  constructor(private readonly opts: QueueOptions) {
    this.maxBytes = Math.max(4 * opts.batching.maxBytes, 8_000_000);
  }

  /** Events waiting or being sent. */
  get size(): number {
    return this.items.length + this.inflight;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private over(factor: number): boolean {
    return this.items.length >= this.opts.buffer.maxEvents * factor || this.bytes >= this.maxBytes * factor;
  }

  /** A 'block' queue over its buffer size: callers wait (briefly) before adding more. */
  get congested(): boolean {
    return this.opts.buffer.whenFull === 'block' && this.over(1);
  }

  /** Queues an event. Returns false when the buffer is full (the event is dropped and counted). */
  push(item: EncodedItem): boolean {
    // 'block' queues accept up to twice their size while callers are made to wait.
    if (this.closed || this.over(this.opts.buffer.whenFull === 'block' ? 2 : 1)) {
      this.stats.droppedEvents++;
      return false;
    }
    item.at = Date.now();
    this.items.push(item);
    this.bytes += item.bytes;
    this.kick();
    return true;
  }

  /** Waits until a 'block' queue has room again (or the timeout passes). */
  async waitForRoom(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.congested && !this.closed && Date.now() < deadline) await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
  }

  private arm(ms: number): void {
    const at = Date.now() + Math.max(1, ms);
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.kick();
      },
      Math.max(1, ms),
    );
    this.timer.unref?.();
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private kick(): void {
    if (this.sending || this.closed) return;
    if (!this.items.length) return this.disarm();
    const now = Date.now();
    const b = this.opts.batching;
    if ((!this.flushing || this.flushFailed) && now < this.retryAt) return this.arm(this.retryAt - now);
    const first = this.items[0]!;
    const ready = this.flushing > 0 || this.items.length >= b.maxEvents || this.bytes >= b.maxBytes || now - (first.at ?? now) >= b.maxWaitMs;
    if (!ready) return this.arm((first.at ?? now) + b.maxWaitMs - now);
    this.disarm();
    void this.sendNext();
  }

  private take(): EncodedItem[] {
    const b = this.opts.batching;
    let n = 0;
    let bytes = 0;
    while (n < this.items.length && n < b.maxEvents) {
      const size = this.items[n]!.bytes;
      if (n > 0 && bytes + size > b.maxBytes) break;
      bytes += size;
      n++;
    }
    this.bytes -= bytes;
    return this.items.splice(0, n);
  }

  private requeue(items: EncodedItem[]): void {
    this.items.unshift(...items);
    for (const it of items) this.bytes += it.bytes;
  }

  private fail(error: string): void {
    this.stats.lastErrorAt = Date.now();
    this.stats.lastError = error.slice(0, 500);
  }

  private backoff(): number {
    const base = this.opts.backoffMs ?? 1000;
    const max = this.opts.maxBackoffMs ?? 60_000;
    const delay = Math.min(max, base * 2 ** (this.attempt - 1));
    return Math.round(delay * (0.5 + Math.random() * 0.5));
  }

  /** A transient failure of these items: retried with backoff until the retry limit. */
  private retryLater(items: EncodedItem[]): void {
    if (this.attempt < this.opts.maxRetries) {
      this.attempt++;
      this.requeue(items);
      this.retryAt = Date.now() + this.backoff();
      if (this.flushing) this.flushFailed = true;
    } else {
      this.stats.deadLetterEvents += items.length;
      this.attempt = 0;
      this.retryAt = 0;
    }
  }

  private async sendNext(): Promise<void> {
    this.sending = true;
    const batch = this.take();
    this.inflight = batch.length;
    const controller = new AbortController();
    this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 30_000);
    let outcome: SendOutcome | null = null;
    let error: unknown = null;
    try {
      outcome = await this.opts.send(batch, controller.signal);
    } catch (err) {
      error = err;
    } finally {
      clearTimeout(timeout);
      this.controller = null;
      this.inflight = 0;
      this.sending = false;
    }
    if (outcome) {
      this.stats.sentEvents += outcome.sent;
      this.stats.sentBytes += outcome.bytes;
      if (outcome.sent) this.stats.lastSuccessAt = Date.now();
      if (outcome.rejected) {
        this.stats.deadLetterEvents += outcome.rejected;
        this.fail(outcome.error ?? `${outcome.rejected} events rejected`);
      }
      if (outcome.retry?.length) {
        this.stats.failedBatches++;
        this.fail(outcome.error ?? `${outcome.retry.length} events to retry`);
        this.retryLater(outcome.retry);
      } else {
        this.attempt = 0;
        this.retryAt = 0;
      }
    } else {
      this.stats.failedBatches++;
      this.fail(errorText(error));
      if (error instanceof PermanentError) {
        this.stats.deadLetterEvents += batch.length;
        this.attempt = 0;
        this.retryAt = 0;
      } else this.retryLater(batch);
    }
    this.kick();
  }

  /**
   * Sends everything queued now, ignoring batching delays and backoff; stops at the first failed
   * batch (it stays queued). Returns whether the queue is empty.
   */
  async flush(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    this.flushing++;
    this.flushFailed = false;
    try {
      this.kick();
      while ((this.items.length || this.sending) && Date.now() < deadline) {
        if (this.flushFailed && !this.sending) break;
        await sleep(2);
        if (!this.sending) this.kick();
      }
      return !this.items.length && !this.sending;
    } finally {
      this.flushing--;
      if (!this.flushing) this.flushFailed = false;
      this.kick();
    }
  }

  /** Flushes (up to the timeout), then drops what is left (counted as dropped). */
  async close(timeoutMs = 5000): Promise<void> {
    if (this.closed) return;
    await this.flush(timeoutMs);
    this.closed = true;
    this.disarm();
    this.controller?.abort();
    if (this.items.length) {
      this.stats.droppedEvents += this.items.length;
      this.items = [];
      this.bytes = 0;
    }
  }

  /** Takes the counters accumulated since the last call. */
  takeStats(): QueueStats {
    const s = this.stats;
    this.stats = emptyQueueStats();
    return s;
  }
}
