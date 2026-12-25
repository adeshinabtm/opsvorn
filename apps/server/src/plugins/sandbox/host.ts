import { Worker } from 'node:worker_threads';
import { waitText } from '../../lib/util';
import { PRELUDE_SOURCE } from './prelude';
import { WORKER_SOURCE } from './worker-source';

export type ContributionKind = 'checks' | 'notifiers' | 'datasources' | 'actions';
export type SandboxErrorCode = 'timeout' | 'crashed' | 'busy' | 'backoff' | 'stopped' | 'start' | 'plugin';

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  constructor(code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
    this.code = code;
  }
}

export interface SandboxExports {
  checks: string[];
  notifiers: string[];
  datasources: string[];
  actions: string[];
}

export type SandboxLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface SandboxEvent {
  type: 'started' | 'crashed' | 'timeout' | 'killed' | 'load-failed';
  message: string;
}

export interface SandboxOptions {
  pluginId: string;
  version: string;
  /** Source of the plugin's entry file. */
  code: string;
  filename?: string;
  settings: Record<string, unknown>;
  /** Old-generation heap limit for the worker (MB). */
  memoryMb?: number;
  startTimeoutMs?: number;
  maxPending?: number;
  maxResultBytes?: number;
  maxHostConcurrency?: number;
  /** Serves the plugin's host API calls (network, storage, secrets, metrics). */
  onHost: (op: string, args: unknown) => Promise<unknown>;
  onLog: (level: SandboxLogLevel, message: string, attrs?: Record<string, unknown>) => void;
  onEvent?: (event: SandboxEvent) => void;
}

export interface SandboxStats {
  state: 'idle' | 'starting' | 'ready' | 'backoff' | 'stopped';
  startedAt: number | null;
  restarts: number;
  crashes: number;
  inFlight: number;
  lastError: string | null;
  retryAt: number | null;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const STABLE_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;

/** JSON.parse that drops prototype-shaped keys from data that came out of a plugin. */
export function safeParse(text: string): unknown {
  return JSON.parse(text, (key, value) => (UNSAFE_KEYS.has(key) ? undefined : value));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, 100) : [];
}

/**
 * One plugin's isolated runtime: a worker thread with its own heap limit, running the plugin in a
 * vm context with no Node globals. Started lazily, restarted after crashes with exponential
 * backoff, and killed when a call times out and the worker stops answering pings.
 */
export class PluginSandbox {
  private worker: Worker | null = null;
  private generation = 0;
  private starting: Promise<SandboxExports> | null = null;
  private exported: SandboxExports | null = null;
  private pending = new Map<number, PendingCall>();
  private seq = 0;
  private hostInFlight = 0;
  private backoffMs = 0;
  private retryAt = 0;
  private startedAt = 0;
  private stopped = false;
  private probing = false;
  private pingSeq = 0;
  private pongWaiters = new Map<number, () => void>();
  private abortStart: ((err: SandboxError) => void) | null = null;
  private restarts = 0;
  private crashes = 0;
  private lastError: string | null = null;
  private readonly memoryMb: number;
  private readonly startTimeoutMs: number;
  private readonly maxPending: number;
  private readonly maxResultBytes: number;
  private readonly maxHostConcurrency: number;

  constructor(private readonly opts: SandboxOptions) {
    this.memoryMb = opts.memoryMb ?? 64;
    this.startTimeoutMs = opts.startTimeoutMs ?? 10_000;
    this.maxPending = opts.maxPending ?? 64;
    this.maxResultBytes = opts.maxResultBytes ?? 5 * 1024 * 1024;
    this.maxHostConcurrency = opts.maxHostConcurrency ?? 32;
  }

  get pluginId(): string {
    return this.opts.pluginId;
  }

  get exports(): SandboxExports | null {
    return this.exported;
  }

  stats(): SandboxStats {
    const now = Date.now();
    const state: SandboxStats['state'] = this.stopped
      ? 'stopped'
      : this.starting
        ? 'starting'
        : this.worker && this.exported
          ? 'ready'
          : now < this.retryAt
            ? 'backoff'
            : 'idle';
    return {
      state,
      startedAt: this.worker && this.startedAt ? this.startedAt : null,
      restarts: this.restarts,
      crashes: this.crashes,
      inFlight: this.pending.size,
      lastError: this.lastError,
      retryAt: now < this.retryAt ? this.retryAt : null,
    };
  }

  /** Starts the worker (if needed) and resolves with the contribution ids the plugin exported. */
  start(): Promise<SandboxExports> {
    if (this.stopped) return Promise.reject(new SandboxError('stopped', 'The plugin has been stopped'));
    if (this.worker && this.exported) return Promise.resolve(this.exported);
    if (this.starting) return this.starting;
    const now = Date.now();
    if (now < this.retryAt) {
      const wait = Math.max(1, Math.ceil((this.retryAt - now) / 1000));
      const reason = this.lastError ? `${this.lastError} ` : '';
      return Promise.reject(new SandboxError('backoff', `${reason}(the plugin restarts in ${wait}s)`.trim()));
    }
    this.starting = this.spawn().finally(() => {
      this.starting = null;
      this.refresh();
    });
    return this.starting;
  }

  /** Calls one contribution (a check, notifier, data source or action) inside the sandbox. */
  async call(kind: ContributionKind, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    await this.start();
    const worker = this.worker;
    if (!worker) throw new SandboxError('crashed', this.lastError ?? 'The plugin is not running');
    if (this.pending.size >= this.maxPending) {
      throw new SandboxError('busy', `The plugin already has ${this.maxPending} calls in flight`);
    }
    let argsText: string;
    try {
      argsText = JSON.stringify(args ?? {});
    } catch {
      throw new TypeError('Plugin call arguments must be JSON-serializable');
    }
    const id = ++this.seq;
    const gen = this.generation;
    const ms = Math.max(1, Math.floor(timeoutMs));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.onTimeout(id, gen, kind, name, ms), ms);
      this.pending.set(id, { resolve, reject, timer });
      this.refresh();
      try {
        worker.postMessage({ type: 'call', id, kind, name, args: argsText });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.refresh();
        reject(new SandboxError('crashed', `Could not reach the plugin: ${errorMessage(err)}`));
      }
    });
  }

  /** Terminates the worker for good; pending calls fail. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.teardown(new SandboxError('stopped', 'The plugin was stopped'));
  }

  /** Terminates the worker so the next call starts a fresh one (used after setting changes). */
  async restart(): Promise<void> {
    if (this.stopped) return;
    await this.teardown(new SandboxError('stopped', 'The plugin was restarted'));
    this.backoffMs = 0;
    this.retryAt = 0;
    this.lastError = null;
  }

  private async teardown(reason: SandboxError): Promise<void> {
    const worker = this.worker;
    this.generation++;
    this.worker = null;
    this.exported = null;
    this.hostInFlight = 0;
    const abort = this.abortStart;
    this.abortStart = null;
    abort?.(reason);
    this.failPending(reason);
    if (worker) await worker.terminate().catch(() => undefined);
  }

  private spawn(): Promise<SandboxExports> {
    const gen = ++this.generation;
    if (this.startedAt) this.restarts++;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        name: `opsvorn-plugin:${this.opts.pluginId}`,
        workerData: {
          pluginId: this.opts.pluginId,
          prelude: PRELUDE_SOURCE,
          code: this.opts.code,
          filename: this.opts.filename ?? `plugin:${this.opts.pluginId}@${this.opts.version}/index.js`,
          meta: { id: this.opts.pluginId, version: this.opts.version, settings: this.opts.settings },
          maxResultBytes: this.maxResultBytes,
        },
        execArgv: ['--experimental-vm-modules', '--no-warnings'],
        env: {},
        resourceLimits: { maxOldGenerationSizeMb: this.memoryMb, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
        stdout: true,
        stderr: true,
      });
    } catch (err) {
      return Promise.reject(new SandboxError('start', `Could not start the plugin worker: ${errorMessage(err)}`));
    }
    worker.stdout.resume();
    worker.stderr.resume();
    this.worker = worker;
    this.exported = null;
    this.startedAt = Date.now();

    return new Promise<SandboxExports>((resolve, reject) => {
      let settled = false;
      const done = () => {
        settled = true;
        clearTimeout(startTimer);
        if (this.abortStart === abort) this.abortStart = null;
      };
      const abort = (err: SandboxError) => {
        if (settled) return;
        done();
        reject(err);
      };
      this.abortStart = abort;
      const startTimer = setTimeout(() => {
        if (settled || gen !== this.generation) return;
        done();
        const err = new SandboxError('start', `The plugin did not finish loading within ${Math.round(this.startTimeoutMs / 1000)}s`);
        this.crash(gen, err.message, 'load-failed');
        reject(err);
      }, this.startTimeoutMs);

      const fail = (err: SandboxError, event: SandboxEvent['type']) => {
        if (settled) return;
        done();
        this.crash(gen, err.message, event);
        reject(err);
      };

      worker.on('message', (msg: unknown) => {
        if (gen !== this.generation || !msg || typeof msg !== 'object') return;
        const m = msg as { type?: unknown; payload?: unknown; n?: unknown };
        if (m.type === 'ready') {
          if (settled) return;
          type ReadyMessage = { ok?: unknown; exports?: Record<string, unknown>; error?: { message?: unknown } };
          let ready: ReadyMessage | null;
          try {
            ready = safeParse(String(m.payload)) as ReadyMessage | null;
          } catch {
            ready = null;
          }
          if (!ready || ready.ok !== true) {
            const detail = ready?.error && typeof ready.error.message === 'string' ? ready.error.message : 'unknown error';
            fail(new SandboxError('start', `The plugin failed to load: ${detail}`.slice(0, 2000)), 'load-failed');
            return;
          }
          done();
          const ex = ready.exports ?? {};
          this.exported = {
            checks: stringList(ex.checks),
            notifiers: stringList(ex.notifiers),
            datasources: stringList(ex.datasources),
            actions: stringList(ex.actions),
          };
          this.opts.onEvent?.({ type: 'started', message: `Plugin worker started (${this.memoryMb} MB heap limit)` });
          resolve(this.exported);
        } else if (m.type === 'result') this.onResult(String(m.payload));
        else if (m.type === 'host') this.onHostRequest(gen, String(m.payload));
        else if (m.type === 'log') this.onLogLine(String(m.payload));
        else if (m.type === 'pong') {
          const waiter = this.pongWaiters.get(Number(m.n));
          if (waiter) waiter();
        }
      });
      worker.on('error', (err: Error & { code?: string }) => {
        if (gen !== this.generation) return;
        const message =
          err.code === 'ERR_WORKER_OUT_OF_MEMORY'
            ? `The plugin ran out of memory (limit ${this.memoryMb} MB) and was stopped`
            : `The plugin worker crashed: ${errorMessage(err)}`;
        if (!settled) fail(new SandboxError('start', message), 'crashed');
        else this.crash(gen, message, 'crashed');
      });
      worker.on('exit', (code) => {
        if (gen !== this.generation) return;
        const message = `The plugin worker exited unexpectedly (code ${code})`;
        if (!settled) fail(new SandboxError('start', message), 'crashed');
        else this.crash(gen, message, 'crashed');
      });
    });
  }

  private onResult(payload: string): void {
    let parsed: { id?: unknown; ok?: unknown; value?: unknown } | null;
    try {
      parsed = safeParse(payload) as typeof parsed;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.id !== 'number') return;
    const call = this.pending.get(parsed.id);
    if (!call) return;
    this.pending.delete(parsed.id);
    clearTimeout(call.timer);
    this.refresh();
    if (parsed.ok === true) call.resolve(parsed.value ?? null);
    else {
      const v = parsed.value as { message?: unknown; code?: unknown } | null;
      const err = new SandboxError('plugin', typeof v?.message === 'string' && v.message ? v.message.slice(0, 4000) : 'The plugin call failed');
      if (typeof v?.code === 'string') (err as SandboxError & { pluginCode?: string }).pluginCode = v.code;
      call.reject(err);
    }
  }

  private onHostRequest(gen: number, payload: string): void {
    let parsed: unknown;
    try {
      parsed = safeParse(payload);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'number' || typeof parsed[1] !== 'string') return;
    const [id, op, args] = parsed as [number, string, unknown];
    const settle = (ok: boolean, value: unknown) => {
      const worker = this.worker;
      if (gen !== this.generation || !worker) return;
      let text: string;
      try {
        text = JSON.stringify(value ?? null);
      } catch {
        ok = false;
        text = JSON.stringify({ message: 'The host returned a value that is not serializable' });
      }
      try {
        worker.postMessage({ type: 'settle', id, ok, payload: text });
      } catch {
        // the worker is gone; its pending promise dies with it
      }
    };
    if (this.hostInFlight >= this.maxHostConcurrency) {
      settle(false, { message: `Too many concurrent host calls (limit ${this.maxHostConcurrency})`, code: 'EBUSY' });
      return;
    }
    this.hostInFlight++;
    this.refresh();
    Promise.resolve()
      .then(() => this.opts.onHost(op, args))
      .then(
        (value) => settle(true, value),
        (err: unknown) => {
          const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined;
          settle(false, { message: errorMessage(err).slice(0, 2000), code });
        },
      )
      .finally(() => {
        if (gen === this.generation) {
          this.hostInFlight = Math.max(0, this.hostInFlight - 1);
          this.refresh();
        }
      });
  }

  private onLogLine(payload: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;
    const level = (LEVELS.has(String(parsed[0])) ? String(parsed[0]) : 'info') as SandboxLogLevel;
    const message = String(parsed[1] ?? '').slice(0, 2000);
    let attrs: Record<string, unknown> | undefined;
    if (typeof parsed[2] === 'string' && parsed[2]) {
      try {
        const a = safeParse(parsed[2]);
        if (a && typeof a === 'object' && !Array.isArray(a)) attrs = a as Record<string, unknown>;
      } catch {
        attrs = undefined;
      }
    }
    this.opts.onLog(level, message, attrs);
  }

  private onTimeout(id: number, gen: number, kind: ContributionKind, name: string, ms: number): void {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    this.refresh();
    const label = kind.replace(/s$/, '');
    call.reject(new SandboxError('timeout', `The plugin ${label} "${name}" did not finish within ${ms} ms`));
    this.opts.onEvent?.({ type: 'timeout', message: `${label} "${name}" timed out after ${waitText(ms)}` });
    if (gen === this.generation && this.worker) this.probe(gen);
  }

  /** After a timeout: a worker that still answers pings is only awaiting something; one that doesn't is stuck. */
  private probe(gen: number): void {
    const worker = this.worker;
    if (this.probing || !worker) return;
    this.probing = true;
    const n = ++this.pingSeq;
    const timer = setTimeout(() => {
      this.pongWaiters.delete(n);
      this.probing = false;
      if (gen === this.generation) this.crash(gen, 'The plugin stopped responding (a busy loop?) and was terminated', 'killed');
    }, 1000);
    this.pongWaiters.set(n, () => {
      clearTimeout(timer);
      this.pongWaiters.delete(n);
      this.probing = false;
    });
    try {
      worker.postMessage({ type: 'ping', n });
    } catch {
      // handled by the timer
    }
  }

  private crash(gen: number, message: string, event: SandboxEvent['type']): void {
    if (gen !== this.generation) return;
    const worker = this.worker;
    const upFor = this.startedAt ? Date.now() - this.startedAt : 0;
    this.generation++;
    this.worker = null;
    this.exported = null;
    this.hostInFlight = 0;
    this.crashes++;
    this.lastError = message;
    this.backoffMs = upFor > STABLE_MS || this.backoffMs === 0 ? 1000 : Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.retryAt = Date.now() + this.backoffMs;
    this.failPending(new SandboxError('crashed', message));
    this.opts.onEvent?.({ type: event, message });
    if (worker) void worker.terminate().catch(() => undefined);
  }

  private failPending(err: SandboxError): void {
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      this.pending.delete(id);
      call.reject(err);
    }
    this.probing = false;
    this.pongWaiters.clear();
  }

  /** Keep the process alive only while the plugin has work in flight. */
  private refresh(): void {
    const worker = this.worker;
    if (!worker) return;
    if (this.pending.size > 0 || this.hostInFlight > 0 || this.starting) worker.ref();
    else worker.unref();
  }
}
