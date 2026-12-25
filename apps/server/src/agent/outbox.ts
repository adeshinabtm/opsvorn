import { gzipSync } from 'node:zlib';

/** Sending the same thing again would not help. */
export class Unacceptable extends Error {}

const MAX_BATCH_BYTES = 1024 * 1024;

/**
 * Batches of received data on their way to the workspace. They wait here while it cannot be reached,
 * as the senders cannot repeat them. The oldest go first when there are too many.
 */
export class Outbox<T> {
  private items: T[] = [];
  private size = 0;
  private readonly waiting: Array<{ data: Buffer<ArrayBuffer>; count: number }> = [];
  private waitingBytes = 0;
  private dropped = 0;
  private sending: Promise<void> = Promise.resolve();

  constructor(
    private readonly what: string,
    private readonly payload: (items: T[]) => object,
    private readonly maxItems = 1000,
    private readonly maxWaitingBytes = 32 * 1024 * 1024,
  ) {}

  add(item: T, bytes: number) {
    this.items.push(item);
    this.size += bytes;
    if (this.items.length >= this.maxItems || this.size >= MAX_BATCH_BYTES) this.close();
  }

  private close() {
    if (!this.items.length) return;
    const data = gzipSync(JSON.stringify(this.payload(this.items)));
    this.waiting.push({ data, count: this.items.length });
    this.waitingBytes += data.length;
    this.items = [];
    this.size = 0;
    while (this.waitingBytes > this.maxWaitingBytes) this.dropped += this.next()?.count ?? 0;
  }

  private next() {
    const batch = this.waiting.shift();
    this.waitingBytes -= batch?.data.length ?? 0;
    return batch;
  }

  send(post: (data: Buffer<ArrayBuffer>) => Promise<void>) {
    // One at a time, or a batch could arrive twice.
    this.sending = this.sending.catch(() => undefined).then(() => this.sendAll(post));
    return this.sending;
  }

  private async sendAll(post: (data: Buffer<ArrayBuffer>) => Promise<void>) {
    this.close();
    for (let batch = this.waiting[0]; batch; batch = this.waiting[0]) {
      let done = true;
      try {
        await post(batch.data);
      } catch (err) {
        done = err instanceof Unacceptable;
        throw err;
      } finally {
        if (done && this.waiting[0] === batch) this.next();
      }
    }
    if (this.dropped) console.warn(`${this.dropped} ${this.what} were lost while the workspace could not be reached.`);
    this.dropped = 0;
  }
}
