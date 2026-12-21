// The fault lease: every running fault renews a short lease with the server and reverts itself when
// the server says stop or when no renewal succeeds within the TTL, even if the server vanished.
import { errorMessage } from '../lib/util';
import type { LeaseReply } from './local';

export interface LeaseClient {
  renew(): Promise<LeaseReply>;
}

export interface LeaseOptions {
  client: LeaseClient;
  renewMs: number;
  ttlMs: number;
  /** Called once when the lease is lost or the server asks for a halt. */
  onExpire(reason: string): void;
  log?(message: string, level?: 'info' | 'warn' | 'error'): void;
}

export class LeaseWatchdog {
  private renewTimer: NodeJS.Timeout | null = null;
  private expiryTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private expired = false;
  private ttlMs: number;
  private failures = 0;

  constructor(private opts: LeaseOptions) {
    this.ttlMs = opts.ttlMs;
  }

  /** Starts with a fresh lease (the task was just handed out). */
  start(): void {
    this.armExpiry();
    this.scheduleRenew();
  }

  stop(): void {
    this.stopped = true;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.renewTimer = this.expiryTimer = null;
  }

  get lost(): boolean {
    return this.expired;
  }

  private expire(reason: string): void {
    if (this.stopped || this.expired) return;
    this.expired = true;
    this.stop();
    this.opts.onExpire(reason);
  }

  private armExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.expire(`Lease expired: no successful renewal for ${Math.round(this.ttlMs / 1000)}s`), this.ttlMs);
  }

  private scheduleRenew(): void {
    if (this.stopped) return;
    this.renewTimer = setTimeout(() => void this.renew(), this.opts.renewMs);
  }

  private async renew(): Promise<void> {
    if (this.stopped) return;
    try {
      const reply = await this.opts.client.renew();
      if (this.stopped) return;
      if (reply.halt) return this.expire(reply.reason || 'The server asked to stop the fault');
      if (reply.ok) {
        this.failures = 0;
        if (reply.ttlMs && reply.ttlMs > 0) this.ttlMs = reply.ttlMs;
        this.armExpiry();
      }
    } catch (err) {
      this.failures++;
      if (this.failures === 1 || this.failures % 5 === 0) this.opts.log?.(`Lease renewal failed: ${errorMessage(err)}`, 'warn');
    }
    this.scheduleRenew();
  }
}

/** Renews over HTTP from a runner (POST /api/v1/chaos/lease with the runner token). */
export function httpLeaseClient(baseUrl: string, runnerToken: string, leaseToken: string, timeoutMs = 5000): LeaseClient {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/chaos/lease`;
  return {
    async renew() {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: leaseToken }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 200) return (await res.json()) as LeaseReply;
      // A token the server no longer accepts (expired, other instance secret) means the run is gone.
      if (res.status === 404 || res.status === 410) return { ok: false, halt: true, reason: `The server no longer knows this run (HTTP ${res.status})` };
      throw new Error(`HTTP ${res.status}`);
    },
  };
}
