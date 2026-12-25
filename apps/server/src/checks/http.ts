import { createHash, X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls, { type TLSSocket } from 'node:tls';
import { performance } from 'node:perf_hooks';
import { newTraceparent } from '../lib/crypto';
import { networkErrorText } from '../lib/outbound';
import type { CertInfo, CheckFact, CheckOutcome, HttpConfig, SyntheticTrace, Timings } from '../shared/types';
import { evaluateAssertions, statusMatches, truncate } from './assertions';
import { timeoutText } from '../lib/util';

export const USER_AGENT = 'Opsvorn-Synthetics/0.1 (+https://opsvorn.com)';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 10;

export interface HttpRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  followRedirects?: boolean;
  ignoreTls?: boolean;
  /** Redirects to follow before failing (default 10); 0 returns the 3xx response as-is. */
  maxRedirects?: number;
  /** Client certificate for mutual TLS, PEM. `ca` is trusted in addition to the system roots. */
  clientTls?: { cert?: string; key?: string; ca?: string; passphrase?: string };
  /** http(s):// proxies use absolute-form requests for http and CONNECT for https; socks5:// tunnels both. */
  proxy?: { url: string; username?: string; password?: string };
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  timings: Timings;
  cert?: CertInfo;
  finalUrl: string;
  redirects: number;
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

/** Reads exact byte counts during a proxy handshake, then hands the socket back untouched. */
class HandshakeReader {
  private buf = Buffer.alloc(0);
  private waiter?: () => void;
  private ended?: Error;
  private readonly onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    this.waiter?.();
  };
  private readonly onEnd = () => {
    this.ended ??= new Error('Proxy closed the connection during the handshake');
    this.waiter?.();
  };
  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
  }
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.ended) throw this.ended;
      await new Promise<void>((r) => (this.waiter = r));
      this.waiter = undefined;
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  release() {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    if (this.buf.length) this.socket.unshift(this.buf);
  }
}

const SOCKS_ERRORS = ['', 'general failure', 'connection not allowed by ruleset', 'network unreachable', 'host unreachable', 'connection refused', 'TTL expired', 'command not supported', 'address type not supported'];

/** Sockets opened while setting up a tunnel, destroyed together when the deadline passes. */
type SocketSet = Set<net.Socket>;

function track<S extends net.Socket>(sockets: SocketSet, socket: S): S {
  sockets.add(socket);
  // Failures surface through the handshake reads or the request; an unheard 'error' event would crash the process.
  socket.on('error', () => {});
  return socket;
}

function rawConnect(host: string, port: number, sockets: SocketSet): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = track(sockets, net.connect({ host, port }));
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function proxyAuthHeader(proxy: NonNullable<HttpRequestOptions['proxy']>, url: URL): string | undefined {
  const user = proxy.username || decodeURIComponent(url.username);
  const pass = proxy.password || decodeURIComponent(url.password);
  return user ? `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` : undefined;
}

async function socksTunnel(proxy: NonNullable<HttpRequestOptions['proxy']>, proxyUrl: URL, host: string, port: number, sockets: SocketSet): Promise<net.Socket> {
  const socket = await rawConnect(proxyUrl.hostname.replace(/^\[|\]$/g, ''), Number(proxyUrl.port) || 1080, sockets);
  const r = new HandshakeReader(socket);
  try {
    const user = proxy.username || decodeURIComponent(proxyUrl.username);
    const pass = proxy.password || decodeURIComponent(proxyUrl.password);
    socket.write(Buffer.from(user ? [5, 2, 0, 2] : [5, 1, 0]));
    const [, method] = await r.read(2);
    if (method === 0xff) throw new Error('SOCKS proxy accepts none of the offered authentication methods');
    if (method === 2) {
      const u = Buffer.from(user, 'utf8');
      const pw = Buffer.from(pass, 'utf8');
      socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([pw.length]), pw]));
      const [, status] = await r.read(2);
      if (status !== 0) throw new Error('SOCKS proxy rejected the username or password');
    } else if (method !== 0) throw new Error(`SOCKS proxy chose unsupported authentication method ${method}`);
    const ipKind = net.isIP(host);
    const addr =
      ipKind === 4
        ? Buffer.from([1, ...host.split('.').map(Number)])
        : ipKind === 6
          ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
          : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, portBuf]));
    const head = await r.read(4);
    if (head[1] !== 0) throw new Error(`SOCKS proxy could not connect to ${host}:${port}: ${SOCKS_ERRORS[head[1]!] ?? `error ${head[1]}`}`);
    const atyp = head[3];
    const skip = atyp === 1 ? 4 : atyp === 4 ? 16 : (await r.read(1))[0]!;
    await r.read(skip + 2);
    r.release();
    return socket;
  } catch (err) {
    r.release();
    socket.destroy();
    throw err;
  }
}

function ipv6Bytes(ip: string): Buffer {
  const [head = '', tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
  return out;
}

function connectTunnel(proxy: NonNullable<HttpRequestOptions['proxy']>, proxyUrl: URL, host: string, port: number, sockets: SocketSet, ignoreTls?: boolean): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
    const auth = proxyAuthHeader(proxy, proxyUrl);
    const lib = proxyUrl.protocol === 'https:' ? https : http;
    const req = lib.request({
      host: proxyUrl.hostname.replace(/^\[|\]$/g, ''),
      port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 8080),
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, 'user-agent': USER_AGENT, ...(auth ? { 'proxy-authorization': auth } : {}) },
      agent: false,
      rejectUnauthorized: !ignoreTls,
    });
    req.once('socket', (socket) => track(sockets, socket));
    req.once('connect', (res, socket, head) => {
      track(sockets, socket);
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`Proxy refused the tunnel: ${res.statusCode} ${res.statusMessage ?? ''}`.trim()));
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once('response', (res) => {
      res.resume();
      reject(new Error(`Proxy refused the tunnel: ${res.statusCode} ${res.statusMessage ?? ''}`.trim()));
    });
    req.once('error', reject);
    req.end();
  });
}

function clientTlsOptions(opts: HttpRequestOptions): tls.ConnectionOptions {
  const c = opts.clientTls;
  if (!c) return {};
  return {
    ...(c.cert ? { cert: c.cert } : {}),
    ...(c.key ? { key: c.key } : {}),
    ...(c.passphrase ? { passphrase: c.passphrase } : {}),
    ...(c.ca ? { ca: [...tls.rootCertificates, c.ca] } : {}),
  };
}

interface Tunnel {
  socket: net.Socket;
  connected: number;
  secured?: number;
  cert?: CertInfo;
}

/** Proxy tunnel to the origin (CONNECT or SOCKS5), with the origin TLS handshake done here so it can be timed. */
async function openTunnel(opts: HttpRequestOptions, url: URL, sockets: SocketSet): Promise<Tunnel> {
  const proxy = opts.proxy!;
  const proxyUrl = new URL(proxy.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  const raw = proxyUrl.protocol.startsWith('socks')
    ? await socksTunnel(proxy, proxyUrl, host, port, sockets)
    : await connectTunnel(proxy, proxyUrl, host, port, sockets, opts.ignoreTls);
  const connected = performance.now();
  if (url.protocol !== 'https:') return { socket: raw, connected };
  return new Promise((resolve, reject) => {
    const socket = track(sockets, tls.connect({ socket: raw, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: !opts.ignoreTls, ALPNProtocols: ['http/1.1'], ...clientTlsOptions(opts) }));
    socket.once('secureConnect', () => {
      resolve({ socket, connected, secured: performance.now(), cert: certFromSocket(socket) });
    });
    socket.once('error', (err) => {
      raw.destroy();
      reject(err);
    });
  });
}

async function tunnelWithin(opts: HttpRequestOptions, url: URL, ms: number, message: string): Promise<Tunnel> {
  const sockets: SocketSet = new Set();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      for (const s of sockets) s.destroy();
      reject(new Error(message));
    }, ms);
  });
  try {
    return await Promise.race([openTunnel(opts, url, sockets), expired]);
  } catch (err) {
    for (const s of sockets) s.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function singleRequest(opts: HttpRequestOptions, url: URL, deadline: number): Promise<Omit<HttpResponse, 'finalUrl' | 'redirects'>> {
  const t0 = performance.now();
  const timeoutMessage = timeoutText(opts.timeoutMs);
  if (deadline - t0 <= 0) throw new Error(timeoutMessage);
  const isHttps = url.protocol === 'https:';
  const proxyUrl = opts.proxy?.url ? new URL(opts.proxy.url) : undefined;
  const absoluteForm = Boolean(proxyUrl && !isHttps && !proxyUrl.protocol.startsWith('socks'));
  const tunnel = proxyUrl && !absoluteForm ? await tunnelWithin(opts, url, deadline - t0, timeoutMessage) : undefined;
  return new Promise((resolve, reject) => {
    const lib = absoluteForm ? (proxyUrl!.protocol === 'https:' ? https : http) : isHttps ? https : http;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      tunnel?.socket.destroy();
      return reject(new Error(timeoutMessage));
    }

    let tLookup: number | undefined;
    let tConnect: number | undefined = tunnel?.connected;
    let tSecure: number | undefined = tunnel?.secured;
    let tResponse: number | undefined;
    let cert: CertInfo | undefined = tunnel?.cert;
    let settled = false;

    const headers: Record<string, string> = { 'user-agent': USER_AGENT, accept: '*/*', ...lowerKeys(opts.headers) };
    if (opts.body !== undefined && opts.body !== '') {
      headers['content-length'] = String(Buffer.byteLength(opts.body));
      if (!headers['content-type']) {
        headers['content-type'] = /^\s*[[{]/.test(opts.body) ? 'application/json' : 'text/plain';
      }
    }
    const method = (opts.method ?? 'GET').toUpperCase();
    let request: https.RequestOptions;
    if (absoluteForm) {
      const auth = proxyAuthHeader(opts.proxy!, proxyUrl!);
      headers.host = url.host;
      if (auth) headers['proxy-authorization'] = auth;
      request = {
        host: proxyUrl!.hostname.replace(/^\[|\]$/g, ''),
        port: Number(proxyUrl!.port) || (proxyUrl!.protocol === 'https:' ? 443 : 8080),
        path: url.href,
        method,
        headers,
        agent: false,
        rejectUnauthorized: !opts.ignoreTls,
      };
    } else if (tunnel) {
      request = {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: { host: url.host, ...headers },
        createConnection: () => tunnel.socket,
      };
    } else {
      request = {
        method,
        headers,
        agent: false,
        rejectUnauthorized: !opts.ignoreTls,
        servername: isHttps && !net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ? url.hostname : undefined,
        ...(isHttps ? clientTlsOptions(opts) : {}),
      };
    }

    let req: http.ClientRequest;
    try {
      req = tunnel ? lib.request(request) : absoluteForm ? lib.request(request) : lib.request(url, request);
    } catch (err) {
      tunnel?.socket.destroy();
      return reject(err);
    }
    req.on('response', (res) => {
      tResponse = performance.now();
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        if (size < MAX_BODY_BYTES) {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      res.on('end', () => {
        const tEnd = performance.now();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        tunnel?.socket.destroy();
        const outHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) outHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        const connectStart = tLookup ?? t0;
        const handshakeEnd = tSecure ?? tConnect ?? t0;
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: outHeaders,
          body: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('utf8'),
          cert,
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
      clearTimeout(timer);
      req.destroy();
      tunnel?.socket.destroy();
      reject(err);
    }

    const timer = setTimeout(() => fail(new Error(timeoutMessage)), remaining);

    if (!tunnel) {
      req.on('socket', (socket) => {
        socket.on('lookup', () => (tLookup = performance.now()));
        socket.on('connect', () => (tConnect = performance.now()));
        socket.on('secureConnect', () => {
          tSecure = performance.now();
          if (!absoluteForm) cert = certFromSocket(socket as TLSSocket);
        });
      });
    }
    req.on('error', fail);
    if (opts.body !== undefined && opts.body !== '') req.write(opts.body);
    req.end();
  });
}

function lowerKeys(record?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record ?? {})) out[k.toLowerCase()] = String(v);
  return out;
}

/** Performs an HTTP request with per-phase timings, manual redirect handling and an overall deadline. */
export async function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  const deadline = performance.now() + opts.timeoutMs;
  const start = performance.now();
  let url = new URL(opts.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported protocol ${url.protocol}`);
  const maxRedirects = Math.max(0, opts.maxRedirects ?? MAX_REDIRECTS);
  let method = opts.method ?? 'GET';
  let body = opts.body;
  let headers = opts.headers;
  let redirects = 0;
  let firstCert: CertInfo | undefined;
  for (;;) {
    const res = await singleRequest({ ...opts, method, body, headers }, url, deadline);
    firstCert ??= res.cert;
    const location = res.headers.location;
    if (opts.followRedirects !== false && maxRedirects > 0 && location && res.statusCode >= 300 && res.statusCode < 400) {
      if (++redirects > maxRedirects) throw new Error(`Too many redirects (>${maxRedirects})`);
      const next = new URL(location, url);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`Redirected to unsupported protocol ${next.protocol}`);
      // Like browsers and curl: credentials are not forwarded to another origin.
      if (next.origin !== url.origin && headers) {
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !['authorization', 'cookie', 'proxy-authorization'].includes(k.toLowerCase())));
      }
      url = next;
      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method !== 'GET' && method !== 'HEAD')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    const total = round(performance.now() - start);
    return { ...res, cert: res.cert ?? firstCert, timings: { ...res.timings, total }, finalUrl: url.toString(), redirects };
  }
}

const CONTENT_TYPES = { json: 'application/json', form: 'application/x-www-form-urlencoded', xml: 'application/xml', text: 'text/plain; charset=utf-8' } as const;

/** Applies `bodyEncoding`: sets Content-Type unless a header already does; a JSON object body is form-encoded for `form`. */
export function encodeBody(config: Pick<HttpConfig, 'body' | 'bodyEncoding'>, headers: Record<string, string>): string | undefined {
  const body = config.body;
  if (!config.bodyEncoding || body === undefined || body === '') return body;
  const hasType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  if (!hasType) headers['content-type'] = CONTENT_TYPES[config.bodyEncoding];
  if (config.bodyEncoding === 'form' && /^\s*\{/.test(body)) {
    try {
      const obj = JSON.parse(body) as Record<string, unknown>;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return new URLSearchParams(Object.entries(obj).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])).toString();
      }
    } catch {
      // Not JSON: sent as written.
    }
  }
  return body;
}

interface CachedToken {
  token: string;
  type: string;
  expiresAt: number;
}
const tokenCache = new Map<string, CachedToken>();
const TOKEN_CACHE_MAX = 500;

/** Exposed for tests. */
export function clearOAuthTokenCache() {
  tokenCache.clear();
}

/** OAuth2 client-credentials grant; tokens are reused until 30s before they expire. */
export async function oauthToken(
  o: NonNullable<HttpConfig['oauth2']>,
  req: Pick<HttpRequestOptions, 'timeoutMs' | 'ignoreTls' | 'proxy' | 'clientTls'>,
  fresh = false,
): Promise<CachedToken & { cached: boolean }> {
  const key = createHash('sha256').update(JSON.stringify([o.tokenUrl, o.clientId, o.clientSecret, o.scope ?? '', o.audience ?? '', o.authStyle ?? 'body'])).digest('hex');
  const hit = tokenCache.get(key);
  if (hit && !fresh && hit.expiresAt - 30_000 > Date.now()) return { ...hit, cached: true };
  const form = new URLSearchParams({ grant_type: 'client_credentials' });
  if (o.scope) form.set('scope', o.scope);
  if (o.audience) form.set('audience', o.audience);
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (o.authStyle === 'basic') {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.clientId)}:${encodeURIComponent(o.clientSecret)}`).toString('base64')}`;
  } else {
    form.set('client_id', o.clientId);
    form.set('client_secret', o.clientSecret);
  }
  let res: HttpResponse;
  try {
    res = await httpRequest({ url: o.tokenUrl, method: 'POST', headers, body: form.toString(), ...req });
  } catch (err) {
    throw new Error(`OAuth2 token request failed: ${(err as Error).message}`);
  }
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(res.body) as Record<string, unknown>;
  } catch {
    // reported below
  }
  if (res.statusCode < 200 || res.statusCode >= 300 || typeof json.access_token !== 'string') {
    const reason = [json.error, json.error_description].filter((v) => typeof v === 'string').join(': ');
    throw new Error(`OAuth2 token request failed: HTTP ${res.statusCode}${reason ? ` (${reason})` : typeof json.access_token !== 'string' && res.statusCode < 300 ? ' (no access_token in the response)' : ''}`);
  }
  const ttl = Number(json.expires_in);
  const token: CachedToken = {
    token: json.access_token,
    type: typeof json.token_type === 'string' && json.token_type.toLowerCase() !== 'bearer' ? json.token_type : 'Bearer',
    expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 3600) * 1000,
  };
  if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.delete(tokenCache.keys().next().value!);
  tokenCache.set(key, token);
  return { ...token, cached: false };
}

/** Turns OpenSSL and handshake errors about client certificates into something a person can act on. */
export function explainTlsError(message: string, hasClientCert = false): string {
  if (/bad decrypt/i.test(message)) return 'Client key could not be decrypted: wrong passphrase';
  if (/key values mismatch/i.test(message)) return 'Client certificate and private key do not match';
  // Base64 that decodes to garbage fails in the ASN.1 or key decoders rather than the PEM reader.
  if (/no start line|bad base64|PEM/i.test(message) || (hasClientCert && /asn1|DECODER routines/i.test(message))) return 'Client certificate or key is not valid PEM';
  if (/alert certificate required|alert number 116/i.test(message)) return 'Server requires a client certificate (mutual TLS)';
  const alert = /alert (unknown ca|bad certificate|certificate unknown|certificate expired|certificate revoked|access denied|handshake failure)/i.exec(message);
  if (alert) return `Server rejected the TLS handshake: ${alert[1]!.toLowerCase()}`;
  return message;
}

function clientCertFact(pem: string): CheckFact | undefined {
  try {
    const x = new X509Certificate(pem);
    const days = Math.floor((new Date(x.validTo).getTime() - Date.now()) / 86_400_000);
    const cn = /CN=([^\n,]+)/.exec(x.subject)?.[1] ?? x.subject.split('\n')[0];
    return { label: 'Client certificate', value: `${cn}, ${days < 0 ? `expired ${-days} day(s) ago` : `expires in ${days} day(s)`}` };
  } catch {
    return undefined;
  }
}

function redactProxy(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

export async function httpCheck(config: HttpConfig, ctx: { timeoutMs: number }): Promise<CheckOutcome> {
  const headers: Record<string, string> = { ...(config.headers ?? {}) };
  const hasTraceparent = Object.keys(headers).some((k) => k.toLowerCase() === 'traceparent');
  const trace = newTraceparent();
  if (!hasTraceparent) headers.traceparent = trace.header;
  if (config.basicAuth?.username) {
    headers.authorization = `Basic ${Buffer.from(`${config.basicAuth.username}:${config.basicAuth.password ?? ''}`).toString('base64')}`;
  }
  const body = encodeBody(config, headers);
  const startUs = Date.now() * 1000;
  const t0 = performance.now();
  const facts: CheckFact[] = [];
  const transport = {
    ignoreTls: config.ignoreTls,
    proxy: config.proxy?.url ? config.proxy : undefined,
    clientTls: config.mtls?.cert ? config.mtls : undefined,
  };
  if (transport.proxy) facts.push({ label: 'Proxy', value: redactProxy(transport.proxy.url) });
  if (transport.clientTls) {
    const fact = clientCertFact(transport.clientTls.cert);
    if (fact) facts.push(fact);
  }
  const span = (durationMs: number, extra: Partial<SyntheticTrace>): SyntheticTrace | undefined =>
    hasTraceparent ? undefined : { spanId: trace.spanId, startUs, durationUs: Math.round(durationMs * 1000), method: config.method ?? 'GET', url: config.url, ...extra };
  const request = (timeoutMs: number) =>
    httpRequest({
      url: config.url,
      method: config.method,
      headers,
      body,
      timeoutMs,
      followRedirects: config.followRedirects,
      maxRedirects: config.maxRedirects,
      ...transport,
    });
  let res: HttpResponse;
  try {
    if (config.oauth2?.tokenUrl) {
      const left = () => Math.max(1000, ctx.timeoutMs - (performance.now() - t0));
      let token = await oauthToken(config.oauth2, { timeoutMs: left(), ...transport });
      headers.authorization = `${token.type} ${token.token}`;
      res = await request(left());
      if (res.statusCode === 401 && token.cached) {
        // The cached token may have been revoked: fetch a new one and try once more.
        token = await oauthToken(config.oauth2, { timeoutMs: left(), ...transport }, true);
        headers.authorization = `${token.type} ${token.token}`;
        res = await request(left());
      }
      facts.push({ label: 'OAuth2 token', value: `${token.cached ? 'cached' : 'fetched'}, expires in ${Math.max(0, Math.round((token.expiresAt - Date.now()) / 60_000))} min` });
    } else {
      res = await request(ctx.timeoutMs);
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const raw = networkErrorText(e) || 'Check failed';
    const message = explainTlsError(raw, Boolean(transport.clientTls));
    if (hasTraceparent && message === raw && !facts.length) throw err;
    // Same outcome runCheck would produce, plus the trace: a timed-out request often has a backend trace.
    const elapsed = performance.now() - t0;
    return {
      status: 'down',
      latencyMs: Math.round(elapsed),
      message,
      traceId: hasTraceparent ? undefined : trace.traceId,
      details: { url: config.url, trace: span(elapsed, { error: message }), facts: facts.length ? facts : undefined },
    };
  }
  const latencyMs = Math.round(res.timings.total);
  const failures: string[] = [];

  if (!statusMatches(res.statusCode, config.expectedStatus || '200-299')) {
    failures.push(`Unexpected status ${res.statusCode} (expected ${config.expectedStatus || '200-299'})`);
  }
  if (config.keyword) {
    const found = res.body.includes(config.keyword);
    if (found === Boolean(config.keywordInvert)) {
      failures.push(config.keywordInvert ? `Keyword "${config.keyword}" was found` : `Keyword "${config.keyword}" not found`);
    }
  }
  const assertions = config.assertions?.length
    ? evaluateAssertions(config.assertions, { statusCode: res.statusCode, headers: res.headers, body: res.body, latencyMs })
    : undefined;
  for (const a of assertions ?? []) if (!a.passed) failures.push(`Assertion failed: ${a.message}`);
  if (res.redirects) facts.push({ label: 'Redirects', value: String(res.redirects) });

  return {
    status: failures.length ? 'down' : 'up',
    latencyMs,
    message: failures.length ? failures[0]! : `${res.statusCode} OK in ${latencyMs}ms`,
    traceId: hasTraceparent ? undefined : trace.traceId,
    details: {
      url: res.finalUrl,
      statusCode: res.statusCode,
      timings: res.timings,
      headers: pickHeaders(res.headers),
      bodySnippet: truncate(res.body, 2048),
      assertions,
      cert: res.cert,
      trace: span(res.timings.total, { statusCode: res.statusCode, error: failures[0] }),
      facts: facts.length ? facts : undefined,
    },
  };
}

function pickHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers).slice(0, 40)) out[k] = truncate(v, 300);
  return out;
}
