// HTTP client for API test steps: per-phase timings, manual redirects with a cookie jar, mutual TLS,
// digest authentication and cached OAuth 2.0 client-credentials tokens. No database imports: this
// runs on private locations too.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import type { TLSSocket } from 'node:tls';
import type { ApiClientCert, CertInfo, Timings } from '../../shared/types';
import { USER_AGENT } from '../../checks/http';
import { timeoutText } from '../../lib/util';

export const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 10;

// ------------------------------------------------------------------ cookies

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt?: number;
}

/** A small RFC 6265 cookie jar shared by the steps of one test run. */
export class CookieJar {
  private cookies = new Map<string, StoredCookie>();

  /** Stores the Set-Cookie headers of a response. */
  store(url: URL, setCookies: readonly string[]): void {
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(';');
      const eq = pair!.indexOf('=');
      if (eq <= 0) continue;
      const cookie: StoredCookie = {
        name: pair!.slice(0, eq).trim(),
        value: pair!.slice(eq + 1).trim(),
        domain: url.hostname.toLowerCase(),
        hostOnly: true,
        path: url.pathname.replace(/\/[^/]*$/, '') || '/',
        secure: false,
      };
      for (const attr of attrs) {
        const [k, ...v] = attr.split('=');
        const key = k!.trim().toLowerCase();
        const val = v.join('=').trim();
        if (key === 'domain' && val) {
          const domain = val.replace(/^\./, '').toLowerCase();
          if (cookie.domain === domain || cookie.domain.endsWith(`.${domain}`)) {
            cookie.domain = domain;
            cookie.hostOnly = false;
          }
        } else if (key === 'path' && val.startsWith('/')) cookie.path = val;
        else if (key === 'secure') cookie.secure = true;
        else if (key === 'max-age' && /^-?\d+$/.test(val)) cookie.expiresAt = Date.now() + Number(val) * 1000;
        else if (key === 'expires' && cookie.expiresAt === undefined) {
          const t = Date.parse(val);
          if (Number.isFinite(t)) cookie.expiresAt = t;
        }
      }
      const id = `${cookie.domain}|${cookie.path}|${cookie.name}`;
      if (cookie.expiresAt !== undefined && cookie.expiresAt <= Date.now()) this.cookies.delete(id);
      else this.cookies.set(id, cookie);
    }
  }

  /** Adds cookies for every host ("a=1; b=2"), e.g. from a CI override. */
  addAll(header: string): void {
    for (const part of header.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      this.cookies.set(`*|/|${name}`, { name, value: part.slice(eq + 1).trim(), domain: '*', hostOnly: false, path: '/', secure: false });
    }
  }

  /** The Cookie header to send to a URL. */
  header(url: URL): string {
    const host = url.hostname.toLowerCase();
    const now = Date.now();
    const out: string[] = [];
    for (const c of this.cookies.values()) {
      if (c.expiresAt !== undefined && c.expiresAt <= now) continue;
      if (c.secure && url.protocol !== 'https:') continue;
      const domainOk = c.domain === '*' || (c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`));
      if (!domainOk) continue;
      if (!(url.pathname === c.path || url.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`) || c.path === '/')) continue;
      out.push(`${c.name}=${c.value}`);
    }
    return out.join('; ');
  }

  get(name: string): string | undefined {
    let found: string | undefined;
    for (const c of this.cookies.values()) if (c.name === name) found = c.value;
    return found;
  }

  get size() {
    return this.cookies.size;
  }
}

// ------------------------------------------------------------------ requests

export interface SynthRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
  followRedirects?: boolean;
  ignoreTls?: boolean;
  clientCert?: ApiClientCert;
  /** Answer a Digest challenge with these credentials. */
  digest?: { username: string; password: string };
  jar?: CookieJar;
  signal?: AbortSignal;
}

export interface SynthResponse {
  statusCode: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: string;
  /** Size of the whole body in bytes (`body` is capped at 1 MB). */
  size: number;
  timings: Timings;
  cert?: CertInfo;
  finalUrl: string;
  redirects: number;
  /** Headers of the last request actually sent. */
  sentHeaders: Record<string, string>;
  httpVersion: string;
}

function certFromSocket(socket: TLSSocket): CertInfo | undefined {
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.valid_to) return undefined;
  const validTo = new Date(cert.valid_to);
  const subject = cert.subject as unknown as Record<string, string> | undefined;
  const issuer = cert.issuer as unknown as Record<string, string> | undefined;
  return {
    subject: subject?.CN ?? subject?.O,
    issuer: issuer?.O ?? issuer?.CN,
    validFrom: new Date(cert.valid_from).toISOString(),
    validTo: validTo.toISOString(),
    daysRemaining: Math.floor((validTo.getTime() - Date.now()) / 86_400_000),
    authorized: socket.authorized,
    authorizationError: socket.authorizationError ? String(socket.authorizationError) : undefined,
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

export function lowerKeys(record?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record ?? {})) out[k.toLowerCase()] = String(v);
  return out;
}

interface Hop {
  statusCode: number;
  headers: Record<string, string>;
  setCookies: string[];
  body: string;
  size: number;
  timings: Timings;
  cert?: CertInfo;
  httpVersion: string;
}

function singleRequest(opts: SynthRequest, url: URL, method: string, headers: Record<string, string>, body: string | Buffer | undefined, deadline: number): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return reject(new Error(timeoutText(opts.timeoutMs)));
    if (opts.signal?.aborted) return reject(new Error('Cancelled'));

    const t0 = performance.now();
    let tLookup: number | undefined;
    let tConnect: number | undefined;
    let tSecure: number | undefined;
    let tResponse: number | undefined;
    let cert: CertInfo | undefined;
    let settled = false;

    const tlsOptions = isHttps
      ? {
          rejectUnauthorized: !opts.ignoreTls,
          servername: url.hostname,
          ...(opts.clientCert?.cert ? { cert: opts.clientCert.cert, key: opts.clientCert.key, passphrase: opts.clientCert.passphrase || undefined } : {}),
          ...(opts.clientCert?.ca ? { ca: opts.clientCert.ca } : {}),
        }
      : {};
    const req = lib.request(url, { method, headers, agent: false, ...tlsOptions }, (res) => {
      tResponse = performance.now();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        if (size < MAX_BODY_BYTES) chunks.push(chunk);
        size += chunk.length;
      });
      res.on('end', () => {
        const tEnd = performance.now();
        if (settled) return;
        settled = true;
        cleanup();
        const outHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined && k !== 'set-cookie') outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        const setCookies = res.headers['set-cookie'] ?? [];
        if (setCookies.length) outHeaders['set-cookie'] = setCookies.join(', ');
        const connectStart = tLookup ?? t0;
        const handshakeEnd = tSecure ?? tConnect ?? t0;
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: outHeaders,
          setCookies,
          body: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('utf8'),
          size,
          cert,
          httpVersion: res.httpVersion,
          timings: {
            dns: tLookup !== undefined ? round(tLookup - t0) : 0,
            connect: tConnect !== undefined ? round(tConnect - connectStart) : 0,
            tls: tSecure !== undefined && tConnect !== undefined ? round(tSecure - tConnect) : undefined,
            ttfb: round(tResponse! - handshakeEnd),
            download: round(tEnd - tResponse!),
            total: round(tEnd - t0),
          },
        });
      });
      res.on('error', fail);
    });

    function fail(err: Error) {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(err);
    }
    const onAbort = () => fail(new Error('Cancelled'));
    function cleanup() {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
    const timer = setTimeout(() => fail(new Error(timeoutText(opts.timeoutMs))), remaining);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('socket', (socket) => {
      socket.on('lookup', () => (tLookup = performance.now()));
      socket.on('connect', () => (tConnect = performance.now()));
      socket.on('secureConnect', () => {
        tSecure = performance.now();
        cert = certFromSocket(socket as TLSSocket);
      });
    });
    req.on('error', fail);
    if (body !== undefined && body.length) req.write(body);
    req.end();
  });
}

/** Parses `Digest realm="x", nonce="y", qop="auth"` (and similar) challenge parameters. */
export function parseChallenge(header: string): { scheme: string; params: Record<string, string> } {
  const m = /^\s*(\w+)\s*(.*)$/s.exec(header);
  const params: Record<string, string> = {};
  if (!m) return { scheme: '', params };
  for (const p of m[2]!.matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) params[p[1]!.toLowerCase()] = p[2] ?? p[3] ?? '';
  return { scheme: m[1]!.toLowerCase(), params };
}

/** The Authorization header answering an RFC 7616 Digest challenge (MD5 or SHA-256, qop=auth). */
export function digestAuthorization(challenge: Record<string, string>, creds: { username: string; password: string }, method: string, uri: string, cnonce = crypto.randomBytes(8).toString('hex')): string {
  const algorithm = (challenge.algorithm ?? 'MD5').toUpperCase();
  const hashName = algorithm.startsWith('SHA-256') ? 'sha256' : 'md5';
  const h = (s: string) => crypto.createHash(hashName).update(s).digest('hex');
  const realm = challenge.realm ?? '';
  const nonce = challenge.nonce ?? '';
  let ha1 = h(`${creds.username}:${realm}:${creds.password}`);
  if (algorithm.endsWith('-SESS')) ha1 = h(`${ha1}:${nonce}:${cnonce}`);
  const ha2 = h(`${method}:${uri}`);
  const qops = (challenge.qop ?? '').split(',').map((q) => q.trim());
  const nc = '00000001';
  const useQop = qops.includes('auth');
  const response = useQop ? h(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`) : h(`${ha1}:${nonce}:${ha2}`);
  const parts = [`username="${creds.username}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`, `algorithm=${challenge.algorithm ?? 'MD5'}`, `response="${response}"`];
  if (useQop) parts.push('qop=auth', `nc=${nc}`, `cnonce="${cnonce}"`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  return `Digest ${parts.join(', ')}`;
}

/** Performs a request with redirects, cookies and digest auth, under one overall deadline. */
export async function synthRequest(opts: SynthRequest): Promise<SynthResponse> {
  const deadline = performance.now() + opts.timeoutMs;
  const start = performance.now();
  let url = new URL(opts.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported protocol ${url.protocol}`);
  let method = (opts.method ?? 'GET').toUpperCase();
  let body = opts.body;
  const baseHeaders: Record<string, string> = { 'user-agent': USER_AGENT, accept: '*/*', ...lowerKeys(opts.headers) };
  let redirects = 0;
  let digestTried = false;
  let digestHeader: string | undefined;
  let firstCert: CertInfo | undefined;
  const timings: Timings[] = [];
  for (;;) {
    const headers = { ...baseHeaders };
    if (body !== undefined && body.length) headers['content-length'] = String(Buffer.byteLength(body));
    else if (opts.body?.length) delete headers['content-type'];
    const cookie = opts.jar?.header(url);
    if (cookie) headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie;
    if (digestHeader) headers.authorization = digestHeader;
    const res = await singleRequest(opts, url, method, headers, body, deadline);
    timings.push(res.timings);
    firstCert ??= res.cert;
    opts.jar?.store(url, res.setCookies);

    if (res.statusCode === 401 && opts.digest && !digestTried) {
      const challenge = parseChallenge(res.headers['www-authenticate'] ?? '');
      if (challenge.scheme === 'digest') {
        digestTried = true;
        digestHeader = digestAuthorization(challenge.params, opts.digest, method, `${url.pathname}${url.search}`);
        continue;
      }
    }
    const location = res.headers.location;
    if (opts.followRedirects !== false && location && res.statusCode >= 300 && res.statusCode < 400) {
      if (++redirects > MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
      const next = new URL(location, url);
      if (next.host !== url.host) {
        delete baseHeaders.authorization;
        digestHeader = undefined;
      }
      url = next;
      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    const last = res.timings;
    // A digest retry or redirects count once in dns/connect/tls (first hop) and fully in the total.
    const first = timings[0]!;
    return {
      ...res,
      cert: res.cert ?? firstCert,
      timings: { ...last, dns: first.dns, connect: first.connect, tls: first.tls ?? last.tls, total: round(performance.now() - start) },
      finalUrl: url.toString(),
      redirects,
      sentHeaders: headers,
    };
  }
}

// ------------------------------------------------------------------ OAuth 2.0

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

export interface OAuthClient {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
  audience?: string;
  clientAuth?: 'body' | 'basic';
  ignoreTls?: boolean;
}

/** Client-credentials access token, cached until 30 seconds before it expires. */
export async function oauthToken(client: OAuthClient, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<{ token: string; cached: boolean }> {
  const key = crypto
    .createHash('sha256')
    .update([client.tokenUrl, client.clientId, client.clientSecret, client.scope ?? '', client.audience ?? '', client.clientAuth ?? 'body'].join('\n'))
    .digest('hex');
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { token: hit.token, cached: true };
  const form = new URLSearchParams({ grant_type: 'client_credentials' });
  if (client.scope) form.set('scope', client.scope);
  if (client.audience) form.set('audience', client.audience);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (client.clientAuth === 'basic') {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString('base64')}`;
  } else {
    form.set('client_id', client.clientId);
    form.set('client_secret', client.clientSecret);
  }
  const res = await synthRequest({ url: client.tokenUrl, method: 'POST', headers, body: form.toString(), timeoutMs: opts.timeoutMs, signal: opts.signal, ignoreTls: client.ignoreTls });
  let parsed: { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } = {};
  try {
    parsed = JSON.parse(res.body);
  } catch {
    // reported below
  }
  if (res.statusCode >= 400 || typeof parsed.access_token !== 'string') {
    const reason = typeof parsed.error_description === 'string' ? parsed.error_description : typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.statusCode}`;
    throw new Error(`OAuth token request failed: ${reason}`);
  }
  const ttl = Number(parsed.expires_in);
  const lifetimeMs = (Number.isFinite(ttl) && ttl > 0 ? ttl : 300) * 1000;
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(key, { token: parsed.access_token, expiresAt: Date.now() + Math.max(lifetimeMs - 30_000, 0) });
  return { token: parsed.access_token, cached: false };
}

export function clearOAuthCache() {
  tokenCache.clear();
}
