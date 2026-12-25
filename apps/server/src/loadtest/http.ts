// One timed HTTP request on a virtual user's keep-alive agent, with k6-style timing phases:
// blocked (waiting for a socket, including DNS), connecting, TLS handshaking, sending, waiting
// (time to first byte) and receiving. Bytes are counted on the socket.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction, Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';
import { waitText } from '../lib/util';
import type { ErrorClass } from './stats';

export interface Timings {
  duration: number;
  blocked: number;
  connecting: number;
  tls: number;
  sending: number;
  waiting: number;
  receiving: number;
}

export interface HttpRequestSpec {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  agents: VuAgents;
  insecureTls: boolean;
  signal?: AbortSignal;
  /** Keep up to this many body bytes (0 drains the body without keeping it). */
  keepBody: number;
}

export interface HttpResult {
  /** 0 when no response arrived. */
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer | null;
  timings: Timings;
  bytesIn: number;
  bytesOut: number;
  /** The connection was reused from the keep-alive pool. */
  reused: boolean;
  error?: { class: ErrorClass; message: string };
  /** Stopped by the signal (an interrupted iteration), not a real failure. */
  aborted?: boolean;
}

const DNS_TTL_MS = 5 * 60_000;
const dnsCache = new Map<string, { at: number; address: string; family: number }>();

/** Caches lookups for five minutes, like k6, so connection churn doesn't hammer the resolver. */
export const cachedLookup: LookupFunction = (hostname, options, callback) => {
  const opts = typeof options === 'object' && options ? options : {};
  if ((opts as { all?: boolean }).all) {
    dns.lookup(hostname, opts as dns.LookupAllOptions, callback as never);
    return;
  }
  const family = (opts as dns.LookupOneOptions).family ?? 0;
  const key = `${hostname}/${family}`;
  const hit = dnsCache.get(key);
  if (hit && Date.now() - hit.at < DNS_TTL_MS) {
    process.nextTick(() => (callback as (err: null, address: string, family: number) => void)(null, hit.address, hit.family));
    return;
  }
  dns.lookup(hostname, { family: family as 0 | 4 | 6 }, (err, address, fam) => {
    if (!err) dnsCache.set(key, { at: Date.now(), address, family: fam });
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(err, address, fam);
  });
};

/** One virtual user's connection pools (keep-alive, reset between iterations with fresh connections). */
export class VuAgents {
  http: http.Agent;
  https: https.Agent;

  constructor(private readonly insecureTls: boolean) {
    this.http = this.makeHttp();
    this.https = this.makeHttps();
  }

  private makeHttp(): http.Agent {
    return new http.Agent({ keepAlive: true, maxSockets: 8, lookup: cachedLookup } as http.AgentOptions);
  }

  private makeHttps(): https.Agent {
    return new https.Agent({ keepAlive: true, maxSockets: 8, rejectUnauthorized: !this.insecureTls, lookup: cachedLookup } as https.AgentOptions);
  }

  for(url: URL): http.Agent {
    return url.protocol === 'https:' ? this.https : this.http;
  }

  /** Closes every connection so the next request opens a new one. */
  reset(): void {
    this.destroy();
    this.http = this.makeHttp();
    this.https = this.makeHttps();
  }

  destroy(): void {
    this.http.destroy();
    this.https.destroy();
  }
}

export function classifyError(err: unknown): ErrorClass {
  const e = err as NodeJS.ErrnoException & { name?: string };
  const code = e?.code ?? '';
  const msg = String(e?.message ?? '');
  if (e?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return 'timeout';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || /socket hang up/i.test(msg)) return 'connection_reset';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'EAI_NODATA') return 'dns';
  if (/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL)/.test(code) || /certificate|tls|ssl/i.test(msg)) return 'tls';
  return 'other';
}

class RequestTimeout extends Error {
  override name = 'TimeoutError';
  code = 'ETIMEDOUT';
}

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/** Sends one request. Never throws: failures come back with status 0 and an error. */
export async function timedRequest(spec: HttpRequestSpec): Promise<HttpResult> {
  const first = await attempt(spec);
  // A pooled connection the server already closed fails before any response; retry it on a new
  // connection like browsers and Go's transport do (only for idempotent methods).
  if (first.reused && first.status === 0 && !first.aborted && first.error?.class === 'connection_reset' && IDEMPOTENT.has(spec.method)) {
    const retry = await attempt(spec, true);
    retry.timings.blocked += first.timings.blocked + first.timings.duration;
    return retry;
  }
  return first;
}

function attempt(spec: HttpRequestSpec, fresh = false): Promise<HttpResult> {
  return new Promise<HttpResult>((resolve) => {
    const t0 = performance.now();
    let tSocket = 0;
    let tLookup = 0;
    let tConnect = 0;
    let tSecure = 0;
    let tFinish = 0;
    let tResponse = 0;
    let socket: Socket | null = null;
    let inAt = 0;
    let outAt = 0;
    let reused = false;
    let status = 0;
    let headers: http.IncomingHttpHeaders = {};
    const chunks: Buffer[] = [];
    let kept = 0;
    let settled = false;
    const isHttps = spec.url.protocol === 'https:';

    const done = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener('abort', onAbort);
      const tEnd = performance.now();
      const connStart = tLookup || tSocket || tEnd;
      const ready = reused ? tSocket : tSecure || tConnect || connStart;
      const sentAt = Math.max(tFinish || ready, ready);
      const respAt = tResponse || tEnd;
      const timings: Timings = {
        blocked: Math.max(0, connStart - t0),
        connecting: reused || !tConnect ? 0 : Math.max(0, tConnect - connStart),
        tls: reused || !tSecure ? 0 : Math.max(0, tSecure - (tConnect || connStart)),
        sending: Math.max(0, Math.min(sentAt, respAt) - ready),
        waiting: tResponse ? Math.max(0, tResponse - sentAt) : 0,
        receiving: tResponse ? Math.max(0, tEnd - tResponse) : 0,
        duration: 0,
      };
      timings.duration = timings.sending + timings.waiting + timings.receiving;
      if (!tResponse && error) timings.duration = Math.max(0, tEnd - (ready || t0));
      const s = socket as (Socket & { bytesRead: number; bytesWritten: number }) | null;
      const result: HttpResult = {
        status: error ? 0 : status,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : null,
        timings,
        bytesIn: s ? Math.max(0, s.bytesRead - inAt) : 0,
        bytesOut: s ? Math.max(0, s.bytesWritten - outAt) : 0,
        reused,
      };
      if (error) {
        const aborted = spec.signal?.aborted && !(error instanceof RequestTimeout);
        if (aborted) result.aborted = true;
        result.error = { class: error instanceof RequestTimeout ? 'timeout' : classifyError(error), message: error instanceof Error ? error.message : String(error) };
      }
      resolve(result);
    };

    const agent = fresh ? undefined : spec.agents.for(spec.url);
    let req: http.ClientRequest;
    try {
      const options: https.RequestOptions = {
        method: spec.method,
        headers: spec.headers,
        agent: agent ?? false,
        lookup: cachedLookup,
      };
      if (isHttps) options.rejectUnauthorized = !spec.insecureTls;
      req = (isHttps ? https : http).request(spec.url, options);
    } catch (err) {
      done(err);
      return;
    }
    const timer = setTimeout(() => req.destroy(new RequestTimeout(`Request timed out after ${waitText(spec.timeoutMs)}`)), spec.timeoutMs);
    const onAbort = () => req.destroy(spec.signal?.reason instanceof Error ? spec.signal.reason : new Error('Interrupted'));
    if (spec.signal?.aborted) {
      done(new Error('Interrupted'));
      req.destroy();
      return;
    }
    spec.signal?.addEventListener('abort', onAbort, { once: true });

    req.once('socket', (sock: Socket) => {
      tSocket = performance.now();
      socket = sock;
      const s = sock as Socket & { bytesRead: number; bytesWritten: number };
      inAt = s.bytesRead;
      outAt = s.bytesWritten;
      if (sock.connecting) {
        sock.once('lookup', () => {
          tLookup = performance.now();
        });
        sock.once('connect', () => {
          tConnect = performance.now();
        });
        if (isHttps) {
          sock.once('secureConnect', () => {
            tSecure = performance.now();
          });
        }
      } else {
        reused = true;
      }
    });
    req.once('finish', () => {
      tFinish = performance.now();
    });
    req.once('response', (res) => {
      tResponse = performance.now();
      status = res.statusCode ?? 0;
      headers = res.headers;
      res.on('data', (chunk: Buffer) => {
        if (kept < spec.keepBody) {
          const take = chunk.length <= spec.keepBody - kept ? chunk : chunk.subarray(0, spec.keepBody - kept);
          chunks.push(take);
          kept += take.length;
        }
      });
      res.once('end', () => done());
      res.once('error', (err) => done(err));
      res.once('aborted', () => done(new Error('The response was aborted')));
    });
    req.once('error', (err) => done(err));
    if (spec.body?.length) req.end(spec.body);
    else req.end();
  });
}

/** The response body's bytes, decompressed when the server compressed it. */
export function bodyBytes(result: Pick<HttpResult, 'body' | 'headers'>): Buffer {
  if (!result.body?.length) return Buffer.alloc(0);
  const encoding = String(result.headers['content-encoding'] ?? '').toLowerCase();
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(result.body, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    if (encoding === 'deflate') return zlib.inflateSync(result.body, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    if (encoding === 'br') return zlib.brotliDecompressSync(result.body);
  } catch {
    /* a truncated body: fall back to the raw bytes */
  }
  return result.body;
}

/** The response body as text, decompressed when the server compressed it. */
export function bodyText(result: Pick<HttpResult, 'body' | 'headers'>): string {
  return bodyBytes(result).toString('utf8');
}

/** Lower-cased single-value headers (for checks and extractions). */
export function flatHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  return out;
}
