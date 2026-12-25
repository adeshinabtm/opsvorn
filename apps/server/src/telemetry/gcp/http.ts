// A small JSON client for cloud provider APIs (Google, Azure), shared by both pollers: per-account
// pacing (token bucket), retries with backoff on 429/5xx (honouring Retry-After), timeouts, and
// error messages that name the host and what was being done.
import { z } from 'zod';
import { errorMessage } from '../../lib/util';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export class CloudApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'CloudApiError';
  }
}

export interface CloudHttpOptions {
  /** Average request rate (requests per minute). */
  ratePerMinute: number;
  /** Requests that may be sent at once before pacing starts (default rate / 10). */
  burst?: number;
  maxRetries?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Sees every response (rate limit headers). */
  onResponse?(res: Response): void;
}

export interface CloudRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal: AbortSignal;
  /** Named in error messages ("list metric descriptors"). */
  what?: string;
  /** Skips pacing (token endpoints). */
  unpaced?: boolean;
}

export interface CloudResponse<T> {
  status: number;
  headers: Headers;
  body: T | null;
  /** Length of the response body (characters). */
  bytes: number;
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 20_000;

/** Retry-After in ms (seconds or an HTTP date). */
export function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  return reason instanceof Error ? reason : new Error('The request was aborted');
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Message and code of an error answer (Google `{error: {message, status}}`, Azure `{error: {code, message}}`, OAuth `{error, error_description}`). */
export function describeApiError(status: number, text: string): { message: string; code: string | null } {
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  const obj = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  const err = obj?.error;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    const message = typeof e.message === 'string' ? e.message : '';
    const code = typeof e.status === 'string' ? e.status : typeof e.code === 'string' ? e.code : null;
    if (message) return { message, code };
  }
  if (typeof err === 'string') {
    const desc = typeof obj?.error_description === 'string' ? obj.error_description.split(/\r?\n/)[0]! : '';
    return { message: desc ? `${err}: ${desc}` : err, code: err };
  }
  if (typeof obj?.message === 'string') return { message: obj.message, code: typeof obj.code === 'string' ? obj.code : null };
  const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return { message: plain ? plain.slice(0, 300) : `HTTP ${status}`, code: null };
}

/** Paced, retrying JSON client for one account. */
export class CloudHttp {
  /** Requests sent (including retries) since resetCounters(). */
  calls = 0;
  /** 429 answers since resetCounters(). */
  throttled = 0;
  private tokens: number;
  private refilledAt = Date.now();
  private readonly burst: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(private options: CloudHttpOptions) {
    this.burst = Math.max(1, options.burst ?? Math.ceil(options.ratePerMinute / 10));
    this.tokens = this.burst;
  }

  setRate(ratePerMinute: number): void {
    this.options = { ...this.options, ratePerMinute };
  }

  resetCounters(): void {
    this.calls = 0;
    this.throttled = 0;
  }

  private pace(signal: AbortSignal): Promise<void> {
    const next = this.queue.then(async () => {
      const perMs = Math.max(1, this.options.ratePerMinute) / 60_000;
      for (;;) {
        const now = Date.now();
        this.tokens = Math.min(this.burst, this.tokens + (now - this.refilledAt) * perMs);
        this.refilledAt = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await delay(Math.ceil((1 - this.tokens) / perMs), signal);
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  async request<T = unknown>(url: string, req: CloudRequest): Promise<CloudResponse<T>> {
    const fetchFn: FetchLike = this.options.fetch ?? ((u, init) => fetch(u, init));
    const maxRetries = this.options.maxRetries ?? 3;
    const what = req.what ? ` (${req.what})` : '';
    const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
    let body: string | undefined;
    if (req.body !== undefined) {
      body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
    for (let attempt = 0; ; attempt++) {
      if (!req.unpaced) await this.pace(req.signal);
      this.calls++;
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: req.method ?? 'GET',
          headers,
          body,
          signal: AbortSignal.any([req.signal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]),
        });
      } catch (err) {
        if (req.signal.aborted) throw abortError(req.signal);
        if (attempt < maxRetries) {
          await delay(backoff(attempt), req.signal);
          continue;
        }
        const name = (err as Error)?.name;
        const message = name === 'TimeoutError' ? 'the request timed out' : errorMessage((err as { cause?: unknown })?.cause ?? err);
        throw new CloudApiError(`Could not reach ${hostOf(url)}${what}: ${message}`, 0, 'network');
      }
      this.options.onResponse?.(res);
      if (res.status === 429) this.throttled++;
      if (RETRY_STATUS.has(res.status) && attempt < maxRetries) {
        const wait = Math.min(MAX_RETRY_DELAY_MS, retryAfterMs(res.headers.get('retry-after')) ?? backoff(attempt));
        await res.body?.cancel().catch(() => undefined);
        await delay(wait, req.signal);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        const { message, code } = describeApiError(res.status, text);
        throw new CloudApiError(`${hostOf(url)} answered ${res.status}${what}: ${message}`, res.status, code);
      }
      let json: unknown = null;
      if (text.trim()) {
        try {
          json = JSON.parse(text);
        } catch {
          throw new CloudApiError(`${hostOf(url)} returned invalid JSON${what}`, res.status, 'invalid_json');
        }
      }
      return { status: res.status, headers: res.headers, body: json as T, bytes: text.length };
    }
  }
}

function backoff(attempt: number): number {
  const base = Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** attempt);
  return Math.round(base / 2 + Math.random() * (base / 2));
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the provider API';
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** Runs `fn` over `items` with at most `limit` in flight; stops starting new items once `signal` aborts. */
export async function runLimited<T>(items: T[], limit: number, signal: AbortSignal, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
}

/** "PT1M" → 60000, "PT1H" → 3600000, "P1D" → 86400000 (null when not a day/time duration). */
export function isoDurationMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value.trim());
  if (!m || value.trim().toUpperCase() === 'P' || /T$/i.test(value.trim())) return null;
  const ms = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000 + Number(m[4] ?? 0) * 1000;
  return ms > 0 ? ms : null;
}

/** 60000 → "PT1M", 3600000 → "PT1H", 86400000 → "P1D". */
export function msToIsoDuration(ms: number): string {
  if (ms % 86_400_000 === 0) return `P${ms / 86_400_000}D`;
  if (ms % 3_600_000 === 0) return `PT${ms / 3_600_000}H`;
  if (ms % 60_000 === 0) return `PT${ms / 60_000}M`;
  return `PT${Math.round(ms / 1000)}S`;
}

/** Per-account state (HTTP clients, token sources, caches), dropped when an account goes idle. */
export class AccountStates<T> {
  private states = new Map<string, { state: T; usedAt: number }>();

  constructor(private readonly factory: (id: string) => T) {}

  get(id: string): T {
    let s = this.states.get(id);
    if (!s) {
      s = { state: this.factory(id), usedAt: Date.now() };
      this.states.set(id, s);
    }
    s.usedAt = Date.now();
    return s.state;
  }

  delete(id: string): void {
    this.states.delete(id);
  }

  prune(maxIdleMs: number): void {
    const cutoff = Date.now() - maxIdleMs;
    for (const [id, s] of this.states) if (s.usedAt < cutoff) this.states.delete(id);
  }
}

/** Accepts endpoint overrides only in tests and development (they would receive credentials). */
export const cloudEndpointOverrideAllowed = () => process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE === '1';

/** Blank form fields are "not set". */
export const blank = (v: unknown) => (v === '' || v === null ? undefined : v);

/** The account setting that points every API host at a fake (tests and development only). */
export const endpointUrlSchema = z.preprocess(
  blank,
  z
    .string()
    .trim()
    .max(500)
    .regex(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/, 'endpointUrl must be an http(s) URL')
    .refine(cloudEndpointOverrideAllowed, 'endpointUrl is only accepted when OPSVORN_CLOUD_ENDPOINT_OVERRIDE=1 (tests and development)')
    .optional(),
);
