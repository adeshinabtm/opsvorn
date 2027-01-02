// Short-lived, process-local sharing for chart reads. Workspace scope is stable even when a search
// transaction supplies a new db handle; viewer identity is intentionally absent (charts are shared).
import type { Ctx } from '../engine/context';
import { currentLane, dbScope, QueryAbortedError, withDbLane } from '../db/lanes';
import { badRequest } from '../lib/util';

export const CHART_RANGE_QUANTUM_MS = 10_000;
export const CHART_CACHE_TTL_MS = 12_000;
export const CHART_CACHE_MAX_ENTRIES = 128;
export const CHART_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const CHART_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const CHART_CACHE_MAX_INFLIGHT = 64;

/** Outward rounding includes the requested interval, without letting the first viewer choose its edges. */
export function chartRange(from: number, to: number): { from: number; to: number } {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw badRequest('from and to must be epoch milliseconds');
  if (to <= from) throw badRequest('to must be after from');
  return {
    from: Math.floor(from / CHART_RANGE_QUANTUM_MS) * CHART_RANGE_QUANTUM_MS,
    to: Math.ceil(to / CHART_RANGE_QUANTUM_MS) * CHART_RANGE_QUANTUM_MS,
  };
}

/** Top lists share rounded queries but still label their single point with each caller's start. */
export function chartTopSeries<T extends { points: Array<[number, number | null]> }>(series: T[], from: number): T[] {
  return series.map((s) => ({ ...s, points: s.points.map((point, i) => i === 0 ? [from, point[1]] : point) }));
}

const scopes = new WeakMap<object, number>();
let nextScope = 0;

/** Each app has its own bus, retained by Ctx clones (including transaction clones). */
export function chartScope(ctx: Pick<Ctx, 'bus' | 'config'>): string {
  let id = scopes.get(ctx.bus);
  if (id === undefined) scopes.set(ctx.bus, (id = ++nextScope));
  return JSON.stringify([id, ctx.config.organization?.slug ?? null]);
}

interface Entry {
  key: string;
  size: number;
  expires: number;
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
}

interface Limits {
  ttl?: number;
  entries?: number;
  bytes?: number;
  entryBytes?: number;
  inFlight?: number;
  now?: () => number;
}

/** Coalesces in-flight work; completed results are an LRU bounded by entries and estimated bytes. */
export class ChartQueryCache {
  private readonly ready = new Map<string, Entry>();
  private readonly pending = new Map<string, Entry>();
  private used = 0;
  private readonly ttl: number;
  private readonly entries: number;
  private readonly bytes: number;
  private readonly entryBytes: number;
  private readonly inFlight: number;
  private readonly now: () => number;

  constructor(limits: Limits = {}) {
    this.ttl = limits.ttl ?? CHART_CACHE_TTL_MS;
    this.entries = limits.entries ?? CHART_CACHE_MAX_ENTRIES;
    this.bytes = limits.bytes ?? CHART_CACHE_MAX_BYTES;
    this.entryBytes = limits.entryBytes ?? CHART_CACHE_MAX_ENTRY_BYTES;
    this.inFlight = limits.inFlight ?? CHART_CACHE_MAX_INFLIGHT;
    this.now = limits.now ?? Date.now;
  }

  private remove(entry: Entry): void {
    this.ready.delete(entry.key);
    this.used -= entry.size;
  }

  private prune(now: number): void {
    for (const e of this.ready.values()) if (e.expires <= now) this.remove(e);
  }

  private trim(): void {
    for (const e of this.ready.values()) {
      if (this.ready.size <= this.entries && this.used <= this.bytes) break;
      this.remove(e);
    }
  }

  private size(value: unknown, key: string): number {
    const json = JSON.stringify(value);
    return Buffer.byteLength(key) + (json === undefined ? 0 : Buffer.byteLength(json)) + 256;
  }

  async get<T>(key: string, run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new QueryAbortedError();
    const now = this.now();
    this.prune(now);
    const hit = this.ready.get(key);
    if (hit) {
      this.ready.delete(key);
      this.ready.set(key, hit);
      return structuredClone(await hit.promise as T);
    }
    const active = this.pending.get(key);
    if (active) return this.subscribe(active, signal);
    if (this.pending.size >= this.inFlight) return structuredClone(await run(signal ?? new AbortController().signal));

    const entry: Entry = { key, size: 0, expires: 0, promise: Promise.resolve(), controller: new AbortController(), waiters: 0 };
    // Deferring to a microtask lets us register before run() can synchronously throw or reenter.
    entry.promise = Promise.resolve().then(() => run(entry.controller.signal)).then((value) => {
      if (this.pending.get(key) !== entry) return value;
      this.pending.delete(key);
      const size = this.size(value, key);
      if (size <= this.entryBytes && size <= this.bytes && this.entries > 0) {
        entry.size = size;
        entry.expires = this.now() + this.ttl;
        this.ready.set(key, entry);
        this.used += size;
        this.trim();
      }
      return value;
    }, (err) => {
      if (this.pending.get(key) === entry) this.pending.delete(key);
      throw err;
    });
    this.pending.set(key, entry);
    return this.subscribe(entry, signal);
  }

  private subscribe<T>(entry: Entry, signal?: AbortSignal): Promise<T> {
    entry.waiters++;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        entry.waiters--;
        if (signal) signal.removeEventListener('abort', abort);
        return true;
      };
      const abort = () => {
        if (!finish()) return;
        if (entry.waiters === 0 && this.pending.get(entry.key) === entry) {
          this.pending.delete(entry.key);
          entry.controller.abort();
        }
        reject(new QueryAbortedError());
      };
      if (signal) signal.addEventListener('abort', abort, { once: true });
      entry.promise.then((value) => {
        if (!finish()) return;
        resolve(structuredClone(value as T));
      }, (err) => {
        if (!finish()) return;
        reject(err);
      });
    });
  }
}

export const chartQueryCache = new ChartQueryCache();

/** The query-specific part is serialized separately to keep scopes, options and SQL sources distinct. */
export function shareChartQuery<T>(ctx: Pick<Ctx, 'bus' | 'config'>, kind: string, options: unknown, run: () => Promise<T>): Promise<T> {
  return chartQueryCache.get(JSON.stringify([chartScope(ctx), kind, options]), (signal) =>
    withDbLane(currentLane(), true, run, signal), dbScope()?.signal);
}
