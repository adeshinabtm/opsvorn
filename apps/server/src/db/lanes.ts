import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpError } from '../lib/util';

export type DbLane = 'core' | 'intake' | 'interactive' | 'background';

interface TransactionScope {
  active: boolean;
  parent?: TransactionScope;
}

type Interval = [number, number];

const union = (intervals: Interval[]): Interval[] => {
  const out: Interval[] = [];
  for (const [start, end] of intervals.slice().sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
};

const duration = (intervals: Interval[]): number => intervals.reduce((n, [start, end]) => n + end - start, 0);

/** Query and connection-wait intervals for one evaluation; overlapping concurrent queries are counted once. */
export class DbTiming {
  private readonly started = Date.now();
  private readonly waits: Interval[] = [];
  private readonly queries: Interval[] = [];
  private hasQuery = false;

  wait(start: number, end = Date.now()): void { if (end > start) this.waits.push([start, end]); }
  query(start: number, end = Date.now()): void { this.hasQuery = true; if (end > start) this.queries.push([start, end]); }

  result(): { queryMs: number; waitMs: number } {
    const waits = union(this.waits), queries = union(this.queries);
    const waitMs = duration(waits);
    if (!this.hasQuery) return { queryMs: Math.max(0, Date.now() - this.started - waitMs), waitMs };
    const overlap = queries.flatMap(([q0, q1]) => waits.map(([w0, w1]): Interval => [Math.max(q0, w0), Math.min(q1, w1)]).filter(([a, b]) => b > a));
    return { queryMs: Math.max(0, duration(queries) - duration(union(overlap))), waitMs };
  }
}

export interface DbScope {
  lane: DbLane;
  read: boolean;
  signal?: AbortSignal;
  transaction?: TransactionScope;
  timeout?: number;
  timing?: DbTiming;
}

const scopes = new AsyncLocalStorage<DbScope>();

export const dbScope = (): DbScope | undefined => scopes.getStore();
export const currentLane = (): DbLane => dbScope()?.lane ?? 'core';
export const currentRead = (): boolean => dbScope()?.read ?? false;

const thenable = (value: unknown): value is PromiseLike<unknown> => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function';

function inScope(scope: DbScope, fn: () => unknown): unknown {
  return scopes.run(scope, () => {
    const value = fn();
    if (!thenable(value)) return value;
    return new Promise<unknown>((resolve, reject) => {
      queueMicrotask(() => {
        try { scopes.run(scope, () => { void value.then(resolve, reject); }); }
        catch (err) { reject(err); }
      });
    });
  });
}

/** A core operation stays core even when a query monitor or an HTTP read called it. */
export function withDbLane<R>(lane: DbLane, read: boolean, fn: () => PromiseLike<R>, signal?: AbortSignal): Promise<R>;
export function withDbLane<T>(lane: DbLane, read: boolean, fn: () => T, signal?: AbortSignal): T;
export function withDbLane(lane: DbLane, read: boolean, fn: () => unknown, signal?: AbortSignal): unknown {
  const parent = dbScope();
  return inScope({ lane, read, signal: signal ?? (read ? parent?.signal : undefined), transaction: parent?.transaction, timeout: parent?.timeout, timing: parent?.timing }, fn);
}

export function withDbTimeout<R>(timeout: number, fn: () => PromiseLike<R>): Promise<R>;
export function withDbTimeout<T>(timeout: number, fn: () => T): T;
export function withDbTimeout(timeout: number, fn: () => unknown): unknown {
  const parent = dbScope();
  return inScope({ lane: parent?.lane ?? 'core', read: parent?.read ?? false, signal: parent?.signal, transaction: parent?.transaction, timeout, timing: parent?.timing }, fn);
}

export function withDbTiming<R>(timing: DbTiming, fn: () => PromiseLike<R>): Promise<R>;
export function withDbTiming<T>(timing: DbTiming, fn: () => T): T;
export function withDbTiming(timing: DbTiming, fn: () => unknown): unknown {
  const parent = dbScope();
  return inScope({ lane: parent?.lane ?? 'core', read: parent?.read ?? false, signal: parent?.signal, transaction: parent?.transaction, timeout: parent?.timeout, timing }, fn);
}

export function coreOperation<A extends unknown[], R>(fn: (...args: A) => PromiseLike<R>): (...args: A) => Promise<R> {
  return (...args) => withDbLane('core', false, () => fn(...args));
}

export function withDbTransaction<R>(fn: () => PromiseLike<R>): Promise<R>;
export function withDbTransaction<T>(fn: () => T): T;
export function withDbTransaction(fn: () => unknown): unknown {
  const parent = dbScope();
  return inScope({ lane: parent?.lane ?? 'core', read: parent?.read ?? false, signal: parent?.signal, transaction: { active: false, parent: parent?.transaction }, timeout: parent?.timeout, timing: parent?.timing }, fn);
}

export function dbTransaction(): TransactionScope | undefined { return dbScope()?.transaction; }
export function holdsDbConnection(scope = dbTransaction()): boolean {
  return Boolean(scope?.active || (scope?.parent && holdsDbConnection(scope.parent)));
}

export const READ_TIMEOUT = 120_000;
export function monitorReadTimeout(): number { return 120_000; }
export function readTimeout(): number {
  const value = [process.env.OPSVORN_QUERY_TIMEOUT_MS, process.env.OPSVORN_READ_TIMEOUT_MS, process.env.OPSVORN_SEARCH_TIMEOUT_MS].find((v) => v?.trim());
  if (value === undefined) return READ_TIMEOUT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 120_000) throw new Error('OPSVORN_QUERY_TIMEOUT_MS must be between 0 and 120000 (0 disables it).');
  return n;
}

export class QueryAbortedError extends HttpError {
  constructor() { super(499, 'The request was stopped.'); }
}

export class QueryBusyError extends HttpError {
  constructor() { super(503, 'The database is temporarily busy. Retry shortly; paging and uptime checks are unaffected.'); }
}

const priority: Record<DbLane, number> = { core: 0, intake: 1, interactive: 2, background: 3 };
const CORE_PREEMPT_MS = 1000;
const PREEMPT_RETRY_MS = 2000;

export function queryAborted(err: unknown): boolean {
  if (err instanceof QueryAbortedError || (err instanceof Error && err.name === 'AbortError')) return true;
  return err instanceof Error && err.cause !== undefined && queryAborted(err.cause);
}

/** The query itself is a read only when it cannot write, including through a CTE or a function. */
export function readStatement(text: string): boolean {
  const plain = text.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, '').replace(/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//g, '');
  return /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:select|with|show|explain|values|table)\b/i.test(text) &&
    !/\b(?:insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|call|do|copy|vacuum|analyze|refresh|comment|set|begin|commit|rollback|savepoint|release|nextval|setval|pg_advisory_\w+|set_config)\b/i.test(plain);
}

export function queryError(err: unknown): unknown {
  if (queryAborted(err)) return new QueryAbortedError();
  if (err instanceof Error && err.cause !== undefined) {
    const cause = queryError(err.cause);
    if (cause instanceof HttpError) return cause;
  }
  const e = err as { code?: string; cause?: { code?: string; message?: string }; message?: string } | null;
  const code = e?.code ?? e?.cause?.code;
  const message = e?.cause?.message ?? e?.message ?? '';
  if (code === '57014' || /statement timeout|query canceled|query cancelled/i.test(message)) {
    return new HttpError(503, 'This query took too long. Narrow the time range or search terms and retry; paging and uptime checks are unaffected.');
  }
  if (code === '53400' || /temp_file_limit|temporary file size/i.test(message)) {
    return new HttpError(503, 'This query exceeded the workspace temporary storage limit. Narrow the time range or search terms and retry.');
  }
  if (code === '53100' || /shared[ _]memory/i.test(message)) {
    const shared = /shared[ _]memory/i.test(message) || !message;
    return new HttpError(503, shared
      ? 'The database ran out of shared memory for this query. Narrow the time range or retry; paging and uptime checks are unaffected.'
      : 'The database ran out of disk space for this query. Narrow the time range or retry; paging and uptime checks are unaffected.');
  }
  if (/timeout exceeded when trying to connect|connection terminated|database system is (?:starting up|shutting down|in recovery)/i.test(message)) {
    return new HttpError(503, 'The database is temporarily busy or recovering. Retry shortly; paging and uptime checks are unaffected.');
  }
  return err;
}

interface Waiter {
  lane: DbLane;
  signal?: AbortSignal;
  resolve(): void;
  reject(err: Error): void;
  at: number;
}

interface Active {
  lane: DbLane;
  running?: { read: boolean; cancel(): void };
  preempted?: boolean;
}

/** Admission for the existing pool: two physical connections are never taken by non-core work. */
export class LaneGate {
  private readonly waiters: Waiter[] = [];
  private readonly active = new Set<Active>();
  private readonly held = new Map<DbLane, number>();
  private readonly cap: number;
  private readonly intakeCap: number;
  private readonly backgroundCap: number;
  private readonly interactiveCap: number;
  private readonly shares: boolean;
  private preemption?: NodeJS.Timeout;
  private preempting?: { slot: Active; at: number };

  constructor(readonly max: number) {
    this.cap = Math.max(1, max - 2);
    this.shares = max >= 5;
    this.intakeCap = Math.min(3, this.cap);
    this.backgroundCap = Math.min(3, this.cap);
    this.interactiveCap = Math.max(1, this.cap - (this.shares ? 2 : 0));
  }

  private count(lane?: DbLane): number {
    if (lane) return this.held.get(lane) ?? 0;
    return (this.held.get('intake') ?? 0) + (this.held.get('interactive') ?? 0) + (this.held.get('background') ?? 0);
  }

  canAcquire(lane: DbLane): boolean {
    if (lane === 'core') return this.active.size < this.max;
    if (this.active.size >= this.max || this.count() >= this.cap) return false;
    const limit = lane === 'intake' ? this.intakeCap : lane === 'interactive' ? this.interactiveCap : this.backgroundCap;
    if (this.count(lane) >= limit) return false;
    if (!this.shares) return true;
    const reserved = (['intake', 'interactive', 'background'] as const).filter((other) => other !== lane && this.count(other) === 0).length;
    return this.count() + reserved < this.cap;
  }

  /** A higher-priority waiter only blocks work when it could use a slot right now. */
  private yields(lane: DbLane, waiter?: Waiter): boolean {
    const position = waiter ? this.waiters.indexOf(waiter) : this.waiters.length;
    return this.waiters.some((w, i) => i < position && (priority[w.lane] < priority[lane] || w.lane === lane) && this.canAcquire(w.lane));
  }

  acquire(lane: DbLane, signal?: AbortSignal, nested = false): Promise<Active> {
    if (signal?.aborted) return Promise.reject(new QueryAbortedError());
    if (nested) {
      if (this.max <= 2 && this.active.size >= this.max) return Promise.reject(new QueryBusyError());
      lane = 'core';
    }
    if (this.canAcquire(lane) && !this.yields(lane)) return Promise.resolve(this.enter(lane));
    return new Promise((resolve, reject) => {
      const w: Waiter = { lane, signal, at: Date.now(), resolve: () => resolve(this.enter(lane)), reject };
      if (signal) {
        const abort = () => {
          const i = this.waiters.indexOf(w);
          if (i < 0) return;
          this.waiters.splice(i, 1);
          signal.removeEventListener('abort', abort);
          w.reject(new QueryAbortedError());
          this.drain();
        };
        signal.addEventListener('abort', abort, { once: true });
        const resolve = w.resolve, reject = w.reject;
        w.resolve = () => { signal.removeEventListener('abort', abort); resolve(); };
        w.reject = (err) => { signal.removeEventListener('abort', abort); reject(err); };
      }
      this.waiters.push(w);
      this.waiters.sort((a, b) => priority[a.lane] - priority[b.lane] || a.at - b.at);
      this.schedulePreemption();
    });
  }

  private enter(lane: DbLane): Active {
    const slot: Active = { lane };
    this.active.add(slot);
    this.held.set(lane, this.count(lane) + 1);
    return slot;
  }

  private clearPreemption(slot: Active): void {
    if (this.preempting?.slot !== slot) return;
    this.preempting = undefined;
    if (this.preemption) clearTimeout(this.preemption);
    this.preemption = undefined;
  }

  release(slot: Active): void {
    if (!this.active.delete(slot)) return;
    this.clearPreemption(slot);
    this.held.set(slot.lane, this.count(slot.lane) - 1);
    this.drain();
  }

  query(slot: Active, read: boolean, cancel: () => void): () => void {
    const running = { read, cancel };
    slot.running = running;
    this.drain();
    return () => {
      if (slot.running !== running) return;
      slot.running = undefined;
      slot.preempted = false;
      if (this.preempting?.slot === slot) { this.clearPreemption(slot); this.schedulePreemption(); }
    };
  }

  private drain(): void {
    for (const w of [...this.waiters]) {
      const i = this.waiters.indexOf(w);
      if (i < 0 || !this.canAcquire(w.lane) || this.yields(w.lane, w)) continue;
      this.waiters.splice(i, 1);
      w.resolve();
    }
    this.schedulePreemption();
  }

  private schedulePreemption(): void {
    const core = this.waiters.find((w) => w.lane === 'core');
    if (!core || this.active.size < this.max) {
      if (this.preemption) clearTimeout(this.preemption);
      this.preemption = undefined;
      return;
    }
    if (this.preempting && this.active.has(this.preempting.slot)) {
      const wait = PREEMPT_RETRY_MS - (Date.now() - this.preempting.at);
      if (wait > 0) {
        if (this.preemption) clearTimeout(this.preemption);
        this.preemption = setTimeout(() => { this.preemption = undefined; this.schedulePreemption(); }, wait);
        this.preemption.unref();
        return;
      }
      this.preempting = undefined;
    }
    if (this.preemption) return;
    this.preemption = setTimeout(() => {
      this.preemption = undefined;
      const oldest = this.waiters.find((w) => w.lane === 'core');
      if (!oldest || this.active.size < this.max) return;
      if (Date.now() - oldest.at < CORE_PREEMPT_MS) { this.schedulePreemption(); return; }
      const candidate = [...this.active].find((s) => s.lane === 'interactive' && s.running?.read && !s.preempted);
      if (!candidate) return;
      candidate.preempted = true;
      this.preempting = { slot: candidate, at: Date.now() };
      candidate.running!.cancel();
      this.schedulePreemption();
    }, Math.max(0, CORE_PREEMPT_MS - (Date.now() - core.at)));
    this.preemption.unref();
  }
}

/** Priority FIFO: at most the currently running embedded query can precede a core request. */
export class PriorityLock {
  private readonly waits: Array<{ lane: DbLane; signal?: AbortSignal; run(): void; reject(err: Error): void }> = [];
  private running = false;

  run<T>(fn: () => Promise<T>, lane = currentLane(), signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new QueryAbortedError());
    const timing = dbScope()?.timing;
    const at = Date.now();
    const queued = this.running;
    return new Promise<T>((resolve, reject) => {
      const work = {
        lane, signal,
        run: () => {
          this.running = true;
          if (queued) timing?.wait(at);
          if (signal?.aborted) { this.finish(); reject(new QueryAbortedError()); return; }
          Promise.resolve().then(fn).then(resolve, reject).finally(() => this.finish());
        },
        reject,
      };
      if (signal) {
        const abort = () => {
          const i = this.waits.indexOf(work);
          if (i < 0) return;
          if (queued) timing?.wait(at);
          this.waits.splice(i, 1);
          signal.removeEventListener('abort', abort);
          reject(new QueryAbortedError());
        };
        signal.addEventListener('abort', abort, { once: true });
        const cleanup = () => signal.removeEventListener('abort', abort);
        const original = work.run;
        work.run = () => { cleanup(); original(); };
      }
      this.waits.push(work);
      this.drain();
    });
  }

  private drain(): void {
    if (this.running) return;
    this.waits.sort((a, b) => priority[a.lane] - priority[b.lane]);
    const next = this.waits.shift();
    if (next) next.run();
  }

  private finish(): void { this.running = false; this.drain(); }
}
