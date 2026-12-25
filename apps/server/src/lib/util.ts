import { EventEmitter } from 'node:events';
import type { StreamEvent } from '../shared/types';

/** In-process event bus feeding the realtime SSE stream. */
export class Bus {
  private ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(0);
  }

  emit(event: StreamEvent): void {
    this.ee.emit('event', event);
  }

  subscribe(fn: (event: StreamEvent) => void): () => void {
    this.ee.on('event', fn);
    return () => this.ee.off('event', fn);
  }
}

type Level = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export interface Logger {
  debug(msg: string, meta?: unknown): void;
  info(msg: string, meta?: unknown): void;
  warn(msg: string, meta?: unknown): void;
  error(msg: string, meta?: unknown): void;
  child(scope: string): Logger;
}

export function createLogger(level: Level = 'info', scope = 'opsvorn'): Logger {
  const min = LEVELS[level];
  const write = (lvl: Exclude<Level, 'silent'>, msg: string, meta?: unknown) => {
    if (LEVELS[lvl] < min) return;
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
    const extra = meta instanceof Error ? meta.stack ?? meta.message : meta !== undefined ? JSON.stringify(meta) : '';
    (lvl === 'error' || lvl === 'warn' ? console.error : console.log)(extra ? `${line} ${extra}` : line);
  };
  return {
    debug: (m, x) => write('debug', m, x),
    info: (m, x) => write('info', m, x),
    warn: (m, x) => write('warn', m, x),
    error: (m, x) => write('error', m, x),
    child: (s) => createLogger(level, `${scope}:${s}`),
  };
}

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new HttpError(400, message);
export const unauthorized = (message = 'Authentication required') => new HttpError(401, message);
export const forbidden = (message = 'Insufficient permissions') => new HttpError(403, message);
export const notFound = (what = 'Resource') => new HttpError(404, `${what} not found`);
export const conflict = (message: string) => new HttpError(409, message);

/** An error's message. fetch only says "fetch failed" and keeps the reason in the cause. */
/** "Timeout after 10 s", or in milliseconds below one second. */
/** A waiting time in words: "10 s", "400 ms". */
export const waitText = (ms: number): string => (ms >= 1000 ? `${Number((ms / 1000).toFixed(1))} s` : `${ms} ms`);

export function timeoutText(ms: number): string {
  return `Timeout after ${ms >= 1000 ? `${Number((ms / 1000).toFixed(1))} s` : `${ms}ms`}`;
}

export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.message === 'fetch failed' ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
  return cause?.message || cause?.code || err.message;
}

/** A moment in readable text: "2026-12-22 18:17 UTC". */
export const utcTime = (at: Date): string => `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Serializes async work per key (e.g. per monitor) inside this process. */
export class KeyedMutex {
  private chains = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }
}
