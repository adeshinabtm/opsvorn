// Outbound HTTP for workflow steps and connection tests: timeouts, cancellation, a response size
// cap and per-connection TLS settings (custom CA, skip verification) that fetch() can't express.
import http from 'node:http';
import https from 'node:https';
import { checkOutboundUrl, isOutboundBlocked, outboundLookup } from '../lib/outbound';

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Buffer | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Responses are cut at this size (default 1 MB). */
  maxBytes?: number;
  ca?: string;
  rejectUnauthorized?: boolean;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  durationMs: number;
}

export class HttpRequestError extends Error {
  constructor(
    message: string,
    readonly code: 'timeout' | 'aborted' | 'network' | 'invalid',
  ) {
    super(message);
  }
}

const DEFAULT_MAX_BYTES = 1024 * 1024;

export function httpRequest(req: HttpRequest): Promise<HttpResponse> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return Promise.reject(new HttpRequestError(`Invalid URL "${req.url}"`, 'invalid'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new HttpRequestError(`Only http and https URLs are supported (got ${url.protocol})`, 'invalid'));
  try {
    checkOutboundUrl(url);
  } catch (err) {
    return Promise.reject(new HttpRequestError((err as Error).message, 'invalid'));
  }
  if (req.signal?.aborted) return Promise.reject(new HttpRequestError('The request was cancelled', 'aborted'));
  const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES;
  const started = Date.now();
  const body = req.body === undefined || req.body === null ? null : Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body, 'utf8');
  const headers: Record<string, string> = { 'user-agent': 'Opsvorn-Workflows/1.0', ...lowerKeys(req.headers ?? {}) };
  if (body && headers['content-length'] === undefined) headers['content-length'] = String(body.length);

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, res?: HttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(res!);
    };
    const mod = url.protocol === 'https:' ? https : http;
    // agent: false so every request resolves through outboundLookup instead of reusing a pooled socket.
    const options: https.RequestOptions = { method: req.method.toUpperCase(), headers, lookup: outboundLookup, agent: false };
    if (url.protocol === 'https:') {
      if (req.ca) options.ca = req.ca;
      if (req.rejectUnauthorized === false) options.rejectUnauthorized = false;
    }
    const r = mod.request(url, options, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        if (truncated) return;
        if (size + chunk.length > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - size));
          size = maxBytes;
          truncated = true;
          res.destroy();
          done();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      const done = () =>
        finish(null, {
          status: res.statusCode ?? 0,
          headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? '')])),
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
          durationMs: Date.now() - started,
        });
      res.on('end', done);
      res.on('error', (err) => finish(new HttpRequestError(err.message, 'network')));
    });
    const timeoutMs = req.timeoutMs ?? 30_000;
    const timer = setTimeout(() => {
      r.destroy();
      finish(new HttpRequestError(`No response within ${formatMs(timeoutMs)}`, 'timeout'));
    }, timeoutMs);
    const onAbort = () => {
      r.destroy();
      finish(new HttpRequestError('The request was cancelled', 'aborted'));
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });
    r.on('error', (err: NodeJS.ErrnoException) =>
      finish(isOutboundBlocked(err) ? new HttpRequestError(err.message, 'invalid') : new HttpRequestError(describeNetworkError(err, url), 'network')),
    );
    if (body) r.write(body);
    r.end();
  });
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && v !== null) out[k.toLowerCase()] = String(v);
  return out;
}

function formatMs(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${ms} ms`;
}

function describeNetworkError(err: NodeJS.ErrnoException, url: URL): string {
  switch (err.code) {
    case 'ECONNREFUSED':
      return `Connection refused by ${url.host}`;
    case 'ENOTFOUND':
      return `Host ${url.hostname} not found`;
    case 'ECONNRESET':
      return `Connection reset by ${url.host}`;
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return `TLS certificate of ${url.host} is not trusted (${err.code}); add its CA certificate to the connection`;
    default:
      return err.message || String(err.code ?? 'Network error');
  }
}

/** Parses a JSON body when it looks like JSON, otherwise returns the text. */
export function parseBody(res: Pick<HttpResponse, 'body' | 'headers'>): unknown {
  const text = res.body;
  const type = res.headers['content-type'] ?? '';
  if (/json/i.test(type) || /^\s*[[{]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/** Matches a status against "2xx", "200", "200-299" or a comma-separated list of those. */
export function statusMatches(status: number, expect: string | null | undefined): boolean {
  const spec = (expect ?? '').trim() || '2xx';
  return spec.split(',').some((raw) => {
    const part = raw.trim().toLowerCase();
    if (!part) return false;
    if (/^[1-5]xx$/.test(part)) return Math.floor(status / 100) === Number(part[0]);
    const range = /^(\d{3})\s*-\s*(\d{3})$/.exec(part);
    if (range) return status >= Number(range[1]) && status <= Number(range[2]);
    return /^\d{3}$/.test(part) && status === Number(part);
  });
}
