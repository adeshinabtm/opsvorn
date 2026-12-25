/** Outbound HTTP for the ticketing and chat connectors: JSON in and out, a timeout and readable errors. */
import { httpRequest, HttpRequestError, type HttpResponse } from '../workflows/httpclient';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export class RemoteError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly body: unknown = null,
  ) {
    super(message);
  }
}

export interface CallOptions {
  method?: string;
  headers?: Record<string, string>;
  /** Sent as JSON unless it is already a string (form bodies). */
  body?: unknown;
  query?: Record<string, string | number | undefined | null>;
  timeoutMs?: number;
}

function describe(body: unknown): string {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 200);
  const b = body as Record<string, any>;
  // Jira: {errorMessages: [], errors: {field: msg}}; ServiceNow: {error: {message, detail}}; Slack: {error}
  const parts = [
    ...(Array.isArray(b.errorMessages) ? b.errorMessages : []),
    ...(b.errors && typeof b.errors === 'object' ? Object.entries(b.errors).map(([k, v]) => `${k}: ${String(v)}`) : []),
    typeof b.error === 'string' ? b.error : b.error?.message,
    b.error?.detail,
    typeof b.message === 'string' ? b.message : undefined,
  ].filter(Boolean);
  return (parts.length ? parts.join('; ') : JSON.stringify(body)).slice(0, 200);
}

export async function callJson<T = any>(url: string, opts: CallOptions = {}): Promise<T> {
  const u = new URL(url);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const isString = typeof opts.body === 'string';
  let res: HttpResponse;
  try {
    // Redirects are not followed: a 3xx is reported below with a hint to fix the URL.
    res = await httpRequest({
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      url: u.toString(),
      headers: {
        'user-agent': 'Opsvorn/1.0',
        accept: 'application/json',
        ...(opts.body !== undefined && !isString ? { 'content-type': 'application/json; charset=utf-8' } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body === undefined ? null : isString ? (opts.body as string) : JSON.stringify(opts.body),
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxBytes: MAX_RESPONSE_BYTES,
    });
  } catch (err) {
    if (err instanceof HttpRequestError && err.code === 'invalid') throw new RemoteError(err.message, null);
    const reason = err instanceof HttpRequestError && err.code === 'timeout' ? 'timed out' : err instanceof Error ? err.message : String(err);
    throw new RemoteError(`Could not reach ${u.host}: ${reason}`, null);
  }
  const text = res.body;
  let body: unknown = text;
  if (text && /json/.test(res.headers['content-type'] ?? '')) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } else if (!text) body = null;
  if (res.status >= 300) {
    const hint = res.status === 401 || res.status === 403 ? ' (check the credentials)' : res.status < 400 ? ' (redirected: check the URL)' : '';
    throw new RemoteError(`HTTP ${res.status} from ${u.host}${hint}${describe(body) ? `: ${describe(body)}` : ''}`, res.status, body);
  }
  if (res.truncated) throw new RemoteError(`The response from ${u.host} is larger than ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`, null);
  return body as T;
}

/** Whether retrying can't help: the remote object (ticket, webhook, channel) no longer exists. */
export const isGone = (err: unknown) => err instanceof RemoteError && (err.status === 404 || err.status === 410);

export const basicAuth = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

export const trimUrl = (s: unknown) => String(s ?? '').trim().replace(/\/+$/, '');
