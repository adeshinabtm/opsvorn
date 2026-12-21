// Ingest key checks for the socket listeners (syslog, Graphite), which have no request headers:
// keys come from the listener configuration or from each message.
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { authenticateKey } from '../intake/keys';
import { LruMap } from './common';
import { type ListenerAuthConfig, type ListenerAuthMode, listenerAuthMode } from './config';

export type KeyVerdict = 'ok' | 'invalid' | 'unavailable';

const OK_TTL_MS = 60_000;
const BAD_TTL_MS = 30_000;
/** Lookups of keys not seen recently, per window (UDP senders can be spoofed: protect the database). */
const MISS_BUDGET = 50;
const MISS_WINDOW_MS = 10_000;

export const KEY_TOKEN_RE = /^vg[il]_[A-Za-z0-9_-]{16,128}$/;

export class KeyGate {
  readonly mode: ListenerAuthMode;
  private cache = new LruMap<string, { verdict: KeyVerdict; expires: number }>(2_000);
  private inflight = new Map<string, Promise<KeyVerdict>>();
  private windowStart = 0;
  private misses = 0;

  constructor(
    private readonly ctx: Ctx,
    host: string,
    private readonly cfg: ListenerAuthConfig,
  ) {
    this.mode = listenerAuthMode(host, cfg);
  }

  /** The key a message must be checked against (null: no check needed). */
  keyFor(messageKey: string | null): string | null | 'missing' {
    if (this.mode === 'open') return null;
    if (this.mode === 'listener-key') return this.cfg.ingestKey;
    return messageKey ?? 'missing';
  }

  /** Verifies the listener key at startup; throws when it is invalid or revoked. */
  async verifyListenerKey(label: string): Promise<void> {
    if (this.mode !== 'listener-key' || !this.cfg.ingestKey) return;
    try {
      await authenticateKey(this.ctx, this.cfg.ingestKey);
    } catch (err) {
      if (err instanceof HttpError && err.statusCode < 500) throw new Error(`${label}: ${err.message}`);
      this.ctx.log.warn(`${label}: could not verify the ingest key yet (${errorMessage(err)}); it is checked again per batch`);
    }
  }

  /** Cached verdict, or a promise when the key must be looked up. */
  check(key: string, now = Date.now()): KeyVerdict | Promise<KeyVerdict> {
    const hit = this.cache.get(key);
    if (hit && hit.expires > now) return hit.verdict;
    if (!KEY_TOKEN_RE.test(key)) return 'invalid';
    const running = this.inflight.get(key);
    if (running) return running;
    if (now - this.windowStart >= MISS_WINDOW_MS) {
      this.windowStart = now;
      this.misses = 0;
    }
    if (++this.misses > MISS_BUDGET) return 'unavailable';
    const p = authenticateKey(this.ctx, key)
      .then(
        (): KeyVerdict => 'ok',
        (err: unknown): KeyVerdict => (err instanceof HttpError && err.statusCode < 500 ? 'invalid' : 'unavailable'),
      )
      .then((verdict) => {
        if (verdict !== 'unavailable') this.cache.set(key, { verdict, expires: Date.now() + (verdict === 'ok' ? OK_TTL_MS : BAD_TTL_MS) });
        return verdict;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** Verdicts for a set of keys (one lookup per distinct key). */
  async checkAll(keys: Iterable<string>): Promise<Map<string, KeyVerdict>> {
    const out = new Map<string, KeyVerdict>();
    const waits: Array<Promise<void>> = [];
    for (const k of keys) {
      if (out.has(k)) continue;
      const v = this.check(k);
      if (typeof v === 'string') out.set(k, v);
      else {
        out.set(k, 'unavailable');
        waits.push(v.then((r) => void out.set(k, r)));
      }
    }
    if (waits.length) await Promise.all(waits);
    return out;
  }
}
