// Fault-injection proxies. A proxy route listens on a local port and forwards to an upstream; users
// point a dependency at the listener (a sidecar or a base-URL change). While no fault is applied the
// proxy is a plain pass-through. No database code here: runners load this too.
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { pipeline, Transform, type TransformCallback } from 'node:stream';

export const PROXY_FAULTS = ['http_latency', 'http_error', 'http_abort', 'http_throttle', 'tcp_latency', 'tcp_blackhole', 'tcp_reset'] as const;
export type ProxyFaultType = (typeof PROXY_FAULTS)[number];

export const INJECTED_HEADER = 'x-opsvorn-chaos-injected';

export interface ProxyFault {
  type: ProxyFaultType;
  params: Record<string, unknown>;
}

export interface FaultableProxy {
  readonly protocol: 'http' | 'tcp';
  port(): number;
  apply(id: string, fault: ProxyFault): void;
  remove(id: string): void;
  stats(id: string): Record<string, number> | null;
  active(): string[];
  setUpstream(upstream: string): void;
  listen(port: number, host: string): Promise<void>;
  close(): Promise<void>;
}

const n = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

/** Parses "http(s)://host:port/base" for HTTP routes or "host:port" / "tcp://host:port" for TCP routes. */
export function parseUpstream(upstream: string, protocol: 'http' | 'tcp'): URL {
  const raw = upstream.trim();
  const url = new URL(protocol === 'tcp' && !raw.includes('://') ? `tcp://${raw}` : raw);
  if (protocol === 'http' && url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('An HTTP upstream must start with http:// or https://');
  if (protocol === 'tcp' && (url.protocol !== 'tcp:' || !url.port)) throw new Error('A TCP upstream must be host:port');
  if (!url.hostname) throw new Error('The upstream needs a host');
  return url;
}

function listenServer(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

// ---------------------------------------------------------------- HTTP

interface HttpRule {
  type: ProxyFaultType;
  percent: number;
  pathPrefix: string;
  method: string;
  header: [string, string] | null;
  latencyMs: number;
  jitterMs: number;
  status: number;
  bytesPerSec: number;
  stats: { matched: number; injected: number };
}

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

/** Paces a response to a fixed number of bytes per second. */
class Throttle extends Transform {
  private sent = 0;
  private readonly start = Date.now();
  constructor(private bytesPerSec: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    const piece = Math.max(1, Math.floor(this.bytesPerSec / 10));
    const run = async () => {
      for (let off = 0; off < chunk.length; off += piece) {
        const part = chunk.subarray(off, off + piece);
        this.sent += part.length;
        const wait = this.start + (this.sent / this.bytesPerSec) * 1000 - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        if (this.destroyed) return;
        this.push(part);
      }
    };
    run().then(() => cb(), cb);
  }
}

function parseHeaderMatch(v: unknown): [string, string] | null {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return null;
  const i = s.indexOf(':');
  return i < 0 ? [s.toLowerCase(), ''] : [s.slice(0, i).trim().toLowerCase(), s.slice(i + 1).trim()];
}

export class HttpFaultProxy implements FaultableProxy {
  readonly protocol = 'http' as const;
  private server: http.Server;
  private rules = new Map<string, HttpRule>();
  private upstream: URL;

  constructor(upstream: string) {
    this.upstream = parseUpstream(upstream, 'http');
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  listen(port: number, host: string): Promise<void> {
    return listenServer(this.server, port, host);
  }

  port(): number {
    return (this.server.address() as AddressInfo | null)?.port ?? 0;
  }

  setUpstream(upstream: string): void {
    this.upstream = parseUpstream(upstream, 'http');
  }

  apply(id: string, fault: ProxyFault): void {
    const p = fault.params;
    this.rules.set(id, {
      type: fault.type,
      percent: Math.min(100, Math.max(0, n(p.percent, 100))),
      pathPrefix: typeof p.pathPrefix === 'string' ? p.pathPrefix.trim() : '',
      method: typeof p.method === 'string' ? p.method.trim().toUpperCase() : '',
      header: parseHeaderMatch(p.header),
      latencyMs: Math.max(0, n(p.latencyMs, 0)),
      jitterMs: Math.max(0, n(p.jitterMs, 0)),
      status: Math.min(599, Math.max(400, Math.round(n(p.status, 503)))),
      bytesPerSec: Math.max(1, n(p.kbps, 64)) * 1024,
      stats: { matched: 0, injected: 0 },
    });
  }

  remove(id: string): void {
    this.rules.delete(id);
  }

  stats(id: string): Record<string, number> | null {
    const r = this.rules.get(id);
    return r ? { ...r.stats } : null;
  }

  active(): string[] {
    return [...this.rules.keys()];
  }

  private matches(r: HttpRule, req: http.IncomingMessage, path: string): boolean {
    if (r.pathPrefix && !path.startsWith(r.pathPrefix)) return false;
    if (r.method && (req.method ?? '').toUpperCase() !== r.method) return false;
    if (r.header) {
      const raw = req.headers[r.header[0]];
      const value = Array.isArray(raw) ? raw.join(',') : raw;
      if (value === undefined || (r.header[1] && value !== r.header[1])) return false;
    }
    return true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const hits: HttpRule[] = [];
    for (const r of this.rules.values()) {
      if (!this.matches(r, req, path)) continue;
      r.stats.matched++;
      if (Math.random() * 100 < r.percent) {
        r.stats.injected++;
        hits.push(r);
      }
    }
    if (hits.length) res.setHeader(INJECTED_HEADER, [...new Set(hits.map((h) => h.type))].join(','));
    if (hits.some((h) => h.type === 'http_abort')) {
      req.socket.resetAndDestroy();
      return;
    }
    const wait = hits.filter((h) => h.type === 'http_latency').reduce((sum, h) => sum + h.latencyMs + Math.random() * h.jitterMs, 0);
    if (wait > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        res.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (res.destroyed || res.writableEnded) return;
    }
    const error = hits.find((h) => h.type === 'http_error');
    if (error) {
      const body = JSON.stringify({ error: `Injected by Opsvorn chaos (HTTP ${error.status})` });
      res.writeHead(error.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      req.resume();
      return;
    }
    this.forward(req, res, hits.find((h) => h.type === 'http_throttle')?.bytesPerSec);
  }

  private forward(req: http.IncomingMessage, res: http.ServerResponse, bytesPerSec?: number): void {
    const target = this.upstream;
    const base = target.pathname.replace(/\/+$/, '');
    const path = base + ((req.url ?? '/').startsWith('/') ? req.url : `/${req.url}`);
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    for (const h of HOP_BY_HOP) delete headers[h];
    headers.host = target.host;
    headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
    if (req.headers.host) headers['x-forwarded-host'] = req.headers.host;
    const mod = target.protocol === 'https:' ? https : http;
    const up = mod.request(
      { protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: req.method, path, headers, timeout: 120_000 },
      (upRes) => {
        const out: http.OutgoingHttpHeaders = { ...upRes.headers };
        for (const h of HOP_BY_HOP) delete out[h];
        res.writeHead(upRes.statusCode ?? 502, out);
        if (bytesPerSec) pipeline(upRes, new Throttle(bytesPerSec), res, () => undefined);
        else pipeline(upRes, res, () => undefined);
      },
    );
    up.on('timeout', () => up.destroy(new Error('the upstream timed out')));
    up.on('error', (err) => {
      if (res.headersSent) return void res.destroy();
      const body = JSON.stringify({ error: `Bad gateway: ${err.message}` });
      res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    pipeline(req, up, () => undefined);
  }

  async close(): Promise<void> {
    this.rules.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }
}

// ---------------------------------------------------------------- TCP

interface TcpRule {
  type: ProxyFaultType;
  latencyMs: number;
  stats: { connections: number; injected: number; bytes: number };
}

/** Held data per direction before the sender is paused (backpressure). */
const MAX_HELD_BYTES = 4 * 1024 * 1024;

class Pipe {
  private queue: Array<{ chunk: Buffer; at: number }> = [];
  private held = 0;
  private timer: NodeJS.Timeout | null = null;
  private ended = false;

  constructor(
    private proxy: TcpFaultProxy,
    private src: net.Socket,
    private dst: () => net.Socket | null,
  ) {
    src.on('data', (chunk: Buffer) => this.push(chunk));
    src.on('end', () => {
      this.ended = true;
      this.pump();
    });
  }

  private push(chunk: Buffer): void {
    const latency = this.proxy.latencyMs();
    if (latency) this.proxy.count('tcp_latency', chunk.length);
    if (this.proxy.blackholed()) this.proxy.count('tcp_blackhole', chunk.length);
    this.queue.push({ chunk, at: Date.now() + latency });
    this.held += chunk.length;
    if (this.held > MAX_HELD_BYTES) this.src.pause();
    this.pump();
  }

  pump(): void {
    const dst = this.dst();
    if (this.timer || !dst || dst.destroyed) return;
    while (this.queue.length) {
      if (this.proxy.blackholed()) return;
      const head = this.queue[0]!;
      const wait = head.at - Date.now();
      if (wait > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, wait);
        return;
      }
      this.queue.shift();
      this.held -= head.chunk.length;
      dst.write(head.chunk);
    }
    if (this.src.isPaused()) this.src.resume();
    if (this.ended) dst.end();
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.held = 0;
  }

  heldBytes(): number {
    return this.held;
  }
}

class TcpConn {
  upstream: net.Socket | null = null;
  private toUpstream: Pipe;
  private toClient: Pipe | null = null;
  private closed = false;

  constructor(
    private proxy: TcpFaultProxy,
    readonly client: net.Socket,
    private onClose: () => void,
  ) {
    this.toUpstream = new Pipe(proxy, client, () => this.upstream);
    client.on('error', () => this.destroy());
    client.on('close', () => this.destroy());
    if (!proxy.blackholed()) this.connect();
  }

  /** Connects to the upstream (deferred while blackholed, so new connections never reach it). */
  connect(): void {
    if (this.upstream || this.closed) return;
    const target = this.proxy.target();
    const up = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port), allowHalfOpen: true });
    this.upstream = up;
    this.toClient = new Pipe(this.proxy, up, () => this.client);
    up.on('error', () => this.destroy());
    up.on('close', () => this.destroy());
    this.toUpstream.pump();
  }

  pump(): void {
    if (!this.upstream && !this.proxy.blackholed()) this.connect();
    this.toUpstream.pump();
    this.toClient?.pump();
  }

  held(): number {
    return this.toUpstream.heldBytes() + (this.toClient?.heldBytes() ?? 0);
  }

  private teardown(reset: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.toUpstream.clear();
    this.toClient?.clear();
    if (reset) this.client.resetAndDestroy();
    else this.client.destroy();
    this.upstream?.destroy();
    this.onClose();
  }

  reset(): void {
    this.teardown(true);
  }

  destroy(): void {
    this.teardown(false);
  }
}

export class TcpFaultProxy implements FaultableProxy {
  readonly protocol = 'tcp' as const;
  private server: net.Server;
  private rules = new Map<string, TcpRule>();
  private conns = new Set<TcpConn>();
  private upstream: URL;

  constructor(upstream: string) {
    this.upstream = parseUpstream(upstream, 'tcp');
    this.server = net.createServer({ allowHalfOpen: true }, (client) => this.accept(client));
  }

  listen(port: number, host: string): Promise<void> {
    return listenServer(this.server, port, host);
  }

  port(): number {
    return (this.server.address() as AddressInfo | null)?.port ?? 0;
  }

  target(): URL {
    return this.upstream;
  }

  setUpstream(upstream: string): void {
    this.upstream = parseUpstream(upstream, 'tcp');
  }

  latencyMs(): number {
    let sum = 0;
    for (const r of this.rules.values()) if (r.type === 'tcp_latency') sum += r.latencyMs;
    return sum;
  }

  blackholed(): boolean {
    for (const r of this.rules.values()) if (r.type === 'tcp_blackhole') return true;
    return false;
  }

  count(type: ProxyFaultType, bytes: number): void {
    for (const r of this.rules.values()) {
      if (r.type !== type) continue;
      r.stats.injected++;
      r.stats.bytes += bytes;
    }
  }

  private accept(client: net.Socket): void {
    for (const r of this.rules.values()) r.stats.connections++;
    const reset = [...this.rules.values()].find((r) => r.type === 'tcp_reset');
    if (reset) {
      reset.stats.injected++;
      client.on('error', () => undefined);
      client.resetAndDestroy();
      return;
    }
    const conn = new TcpConn(this, client, () => this.conns.delete(conn));
    this.conns.add(conn);
  }

  apply(id: string, fault: ProxyFault): void {
    const rule: TcpRule = { type: fault.type, latencyMs: Math.max(0, n(fault.params.latencyMs, 0)), stats: { connections: this.conns.size, injected: 0, bytes: 0 } };
    this.rules.set(id, rule);
    if (fault.type === 'tcp_reset') {
      for (const c of [...this.conns]) {
        rule.stats.injected++;
        c.reset();
      }
    }
  }

  remove(id: string): void {
    if (!this.rules.delete(id)) return;
    for (const c of this.conns) c.pump();
  }

  stats(id: string): Record<string, number> | null {
    const r = this.rules.get(id);
    if (!r) return null;
    let held = 0;
    if (r.type === 'tcp_blackhole') for (const c of this.conns) held += c.held();
    return { ...r.stats, open: this.conns.size, ...(r.type === 'tcp_blackhole' ? { heldBytes: held } : {}) };
  }

  active(): string[] {
    return [...this.rules.keys()];
  }

  async close(): Promise<void> {
    this.rules.clear();
    for (const c of [...this.conns]) c.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export function createProxy(protocol: 'http' | 'tcp', upstream: string): FaultableProxy {
  return protocol === 'tcp' ? new TcpFaultProxy(upstream) : new HttpFaultProxy(upstream);
}
