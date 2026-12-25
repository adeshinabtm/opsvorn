// Shared plumbing for protocol checks: a deadline, a buffered socket reader with STARTTLS upgrade,
// a UDP exchange, certificate details and the common outcome builder (facts, transcript, assertions).
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import tls from 'node:tls';
import { networkErrorText } from '../../lib/outbound';
import { isProtocolType, PROTOCOL_SPECS } from '../../shared/protocols';
import type { Assertion, CertInfo, CheckFact, CheckOutcome, ProtocolType, Timings } from '../../shared/types';
import { evaluateAssertions, truncate } from '../assertions';
import { timeoutText } from '../../lib/util';

export interface ProtoCtx {
  timeoutMs: number;
}

/** A failure whose message is shown as-is. */
export class CheckError extends Error {}

export function fail(message: string): never {
  throw new CheckError(message);
}

const HOST_RE = /^[a-zA-Z0-9[][a-zA-Z0-9.:_\-\]]*$/;

export function cleanHost(host: unknown): string {
  const h = String(host ?? '').trim();
  if (!h || !HOST_RE.test(h)) fail(`Invalid host "${h}"`);
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

export const str = (v: unknown, def = ''): string => (typeof v === 'string' && v !== '' ? v : v === undefined || v === null || v === '' ? def : String(v));
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_TRANSCRIPT = 80;

export interface ConnectOptions {
  host: string;
  port: number;
  tls?: boolean;
  servername?: string;
  ignoreTls?: boolean;
  alpn?: string[];
}

/** Collects what a check learns; on failure the partial picture is still reported. */
export class Probe {
  readonly start = performance.now();
  readonly deadlineAt: number;
  readonly transcript: string[] = [];
  readonly facts: CheckFact[] = [];
  /** The result document (assertions use `$.key` paths into it). */
  readonly result: Record<string, unknown> = {};
  timings: Partial<Timings> = {};
  cert?: CertInfo;
  private conns = new Set<{ close(): void }>();

  constructor(readonly timeoutMs: number) {
    this.deadlineAt = this.start + timeoutMs;
  }

  remaining(): number {
    return Math.max(0, this.deadlineAt - performance.now());
  }

  elapsed(): number {
    return Math.round(performance.now() - this.start);
  }

  timeoutError(): CheckError {
    return new CheckError(timeoutText(this.timeoutMs));
  }

  /** Adds a fact shown in the check details and stores it in the result document under `key`. */
  fact(label: string, value: unknown, key?: string): void {
    if (key) this.result[key] = value;
    if (value === undefined || value === null || value === '') return;
    const text = Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
    const existing = this.facts.find((f) => f.label === label);
    if (existing) existing.value = truncate(text, 400);
    else this.facts.push({ label, value: truncate(text, 400) });
  }

  sent(line: string): void {
    this.note(`→ ${line}`);
  }

  received(line: string): void {
    this.note(`← ${line}`);
  }

  note(line: string): void {
    if (this.transcript.length < MAX_TRANSCRIPT) this.transcript.push(truncate(line.replace(/\r?\n$/, ''), 300));
    else if (this.transcript.length === MAX_TRANSCRIPT) this.transcript.push('… (truncated)');
  }

  mark(name: 'dns' | 'connect' | 'tls' | 'ttfb', since = this.start): void {
    this.timings[name] = Math.round(performance.now() - since);
  }

  track<T extends { close(): void }>(c: T): T {
    this.conns.add(c);
    return c;
  }

  closeAll(): void {
    for (const c of this.conns) c.close();
    this.conns.clear();
  }

  async connect(o: ConnectOptions): Promise<Conn> {
    const sock = await openSocket(this, o);
    return this.track(new Conn(sock, this));
  }

  /** Records the peer certificate and enforces trust unless invalid certificates are accepted. */
  checkTls(socket: tls.TLSSocket, ignoreTls: boolean | undefined): void {
    this.cert = certInfo(socket) ?? this.cert;
    const proto = socket.getProtocol();
    if (proto) this.fact('TLS', `${proto}${socket.getCipher()?.name ? ` · ${socket.getCipher().name}` : ''}`, 'tlsProtocol');
    if (socket.alpnProtocol) this.result.alpn = socket.alpnProtocol;
    if (!socket.authorized && !ignoreTls) fail(`TLS certificate not trusted: ${String(socket.authorizationError ?? 'unknown error')}`);
  }
}

function openSocket(p: Probe, o: ConnectOptions): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let settled = false;
    const done = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off('error', done);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(sock);
    };
    const servername = o.servername || (net.isIP(o.host) ? undefined : o.host);
    const sock: net.Socket = o.tls
      ? tls.connect({ host: o.host, port: o.port, servername, rejectUnauthorized: false, ALPNProtocols: o.alpn })
      : net.connect({ host: o.host, port: o.port });
    sock.once('lookup', () => p.mark('dns', t0));
    sock.once('connect', () => {
      p.mark('connect', t0);
      if (!o.tls) done(null);
    });
    if (o.tls) {
      sock.once('secureConnect', () => {
        p.timings.tls = Math.round(performance.now() - t0 - (p.timings.connect ?? 0));
        try {
          p.checkTls(sock as tls.TLSSocket, o.ignoreTls);
          done(null);
        } catch (err) {
          done(err as Error);
        }
      });
    }
    sock.once('error', done);
    const timer = setTimeout(() => done(p.timeoutError()), p.remaining());
  });
}

/** A buffered, deadline-bound reader over a TCP (or TLS) socket. */
export class Conn {
  private buf: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private err: Error | null = null;
  private ended = false;
  private timer: NodeJS.Timeout;
  private firstByte = false;

  constructor(
    public socket: net.Socket,
    private probe: Probe,
  ) {
    this.attach(socket);
    this.timer = setTimeout(() => this.abort(probe.timeoutError()), probe.remaining());
  }

  get buffered(): number {
    return this.buf.length;
  }

  private onData = (d: Buffer) => {
    if (!this.firstByte) {
      this.firstByte = true;
      if (this.probe.timings.ttfb === undefined) this.probe.mark('ttfb');
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    if (this.buf.length > MAX_BUFFER) this.abort(new CheckError('Response too large'));
    this.wake();
  };

  private onEnd = () => {
    this.ended = true;
    this.wake();
  };

  private onError = (e: Error) => {
    this.err ??= e;
    this.wake();
  };

  private attach(s: net.Socket) {
    s.on('data', this.onData);
    s.on('end', this.onEnd);
    s.on('close', this.onEnd);
    s.on('error', this.onError);
  }

  private detach(s: net.Socket) {
    s.off('data', this.onData);
    s.off('end', this.onEnd);
    s.off('close', this.onEnd);
    s.off('error', this.onError);
  }

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  private abort(err: Error) {
    this.err ??= err;
    this.socket.destroy();
    this.wake();
  }

  private async more(): Promise<void> {
    if (this.err) throw this.err;
    if (this.ended) throw new CheckError('Connection closed by the server');
    await new Promise<void>((r) => (this.waiter = r));
  }

  write(data: Buffer | string): void {
    if (this.err) throw this.err;
    this.socket.write(data);
  }

  /**
   * Reads one frame: `size(buf)` returns the full frame length once the buffered bytes say so, else 0.
   */
  async frame(size: (buf: Buffer) => number): Promise<Buffer> {
    for (;;) {
      const n = this.buf.length ? size(this.buf) : 0;
      if (n > 0 && this.buf.length >= n) {
        const out = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        return out;
      }
      await this.more();
    }
  }

  read(n: number): Promise<Buffer> {
    return this.frame(() => n);
  }

  /** Reads up to and including `\n`; returns the line without the line ending. */
  async line(max = 16_384): Promise<string> {
    const raw = await this.frame((b) => {
      const i = b.indexOf(0x0a);
      if (i < 0 && b.length > max) throw new CheckError('Line too long');
      return i < 0 ? 0 : i + 1;
    });
    return raw.toString('utf8').replace(/\r?\n$/, '');
  }

  /** Waits until a predicate over everything buffered so far matches, then consumes it all. */
  async until(done: (buf: Buffer) => boolean): Promise<Buffer> {
    return this.frame((b) => (done(b) ? b.length : 0));
  }

  /** Upgrades the connection in place (STARTTLS and friends). */
  async startTls(o: { servername?: string; host: string; ignoreTls?: boolean; alpn?: string[] }): Promise<void> {
    if (this.buf.length) fail('Unexpected data before the TLS handshake');
    const raw = this.socket;
    this.detach(raw);
    const t0 = performance.now();
    const servername = o.servername || (net.isIP(o.host) ? undefined : o.host);
    const secure = tls.connect({ socket: raw, servername, rejectUnauthorized: false, ALPNProtocols: o.alpn });
    this.socket = secure;
    this.attach(secure);
    await new Promise<void>((resolve, reject) => {
      const onErr = (e: Error) => reject(e);
      secure.once('error', onErr);
      secure.once('secureConnect', () => {
        secure.off('error', onErr);
        resolve();
      });
      const timer = setTimeout(() => reject(this.probe.timeoutError()), this.probe.remaining());
      secure.once('close', () => clearTimeout(timer));
      secure.once('secureConnect', () => clearTimeout(timer));
    });
    this.probe.timings.tls = Math.round(performance.now() - t0);
    this.probe.checkTls(secure, o.ignoreTls);
  }

  close(): void {
    clearTimeout(this.timer);
    this.detach(this.socket);
    this.socket.on('error', () => {});
    this.socket.destroy();
  }
}

/** A connected UDP socket with a deadline-bound receive queue. */
export class UdpConn {
  private queue: Buffer[] = [];
  private waiter: (() => void) | null = null;
  private err: Error | null = null;
  private timer: NodeJS.Timeout;

  private constructor(
    private sock: dgram.Socket,
    private probe: Probe,
  ) {
    sock.on('message', (m) => {
      if (this.probe.timings.ttfb === undefined) this.probe.mark('ttfb');
      this.queue.push(m);
      this.wake();
    });
    sock.on('error', (e) => {
      this.err ??= e;
      this.wake();
    });
    this.timer = setTimeout(() => {
      this.err ??= probe.timeoutError();
      this.wake();
    }, probe.remaining());
  }

  static async open(p: Probe, host: string, port: number): Promise<UdpConn> {
    const t0 = performance.now();
    const address = net.isIP(host) ? host : (await lookup(host)).address;
    if (!net.isIP(host)) p.mark('dns', t0);
    const sock = dgram.createSocket(net.isIPv6(address) ? 'udp6' : 'udp4');
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.connect(port, address, () => {
        sock.off('error', reject);
        resolve();
      });
    });
    return p.track(new UdpConn(sock, p));
  }

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  send(data: Buffer): void {
    this.sock.send(data);
  }

  async recv(): Promise<Buffer> {
    for (;;) {
      const next = this.queue.shift();
      if (next) return next;
      if (this.err) throw this.err;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }

  /** Like recv, but resolves null when nothing arrives within `ms` (errors such as ICMP unreachable still throw). */
  async recvWithin(ms: number): Promise<Buffer | null> {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      this.wake();
    }, ms);
    try {
      for (;;) {
        const next = this.queue.shift();
        if (next) return next;
        if (this.err) throw this.err;
        if (expired) return null;
        await new Promise<void>((r) => (this.waiter = r));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    clearTimeout(this.timer);
    try {
      this.sock.close();
    } catch {
      // already closed
    }
  }
}

export function certInfo(socket: tls.TLSSocket): CertInfo | undefined {
  const peer = socket.getPeerCertificate();
  if (!peer?.valid_to) return undefined;
  const validTo = new Date(peer.valid_to);
  const subject = peer.subject as unknown as Record<string, string> | undefined;
  const issuer = peer.issuer as unknown as Record<string, string> | undefined;
  return {
    subject: subject?.CN,
    issuer: issuer?.O ?? issuer?.CN,
    validFrom: new Date(peer.valid_from).toISOString(),
    validTo: validTo.toISOString(),
    daysRemaining: Math.floor((validTo.getTime() - Date.now()) / 86_400_000),
    authorized: socket.authorized,
    authorizationError: socket.authorizationError ? String(socket.authorizationError) : undefined,
  };
}

/** Value comparison used by `condition` + `expected` fields (SNMP, SQL, Redis); returns the problem or null. */
export function compareValue(actual: unknown, condition: string | undefined, expected: unknown): string | null {
  const cond = condition || 'exists';
  if (actual === undefined || actual === null) return cond === 'neq' || cond === 'not_contains' ? null : 'No value returned';
  if (cond === 'exists') return null;
  const a = typeof actual === 'string' ? actual : typeof actual === 'object' ? JSON.stringify(actual) : String(actual);
  const e = str(expected);
  const an = Number(a);
  const en = Number(e);
  const numeric = a.trim() !== '' && e.trim() !== '' && Number.isFinite(an) && Number.isFinite(en);
  let ok: boolean;
  switch (cond) {
    case 'eq':
      ok = numeric ? an === en : a === e;
      break;
    case 'neq':
      ok = numeric ? an !== en : a !== e;
      break;
    case 'contains':
      ok = a.includes(e);
      break;
    case 'not_contains':
      ok = !a.includes(e);
      break;
    case 'matches':
      try {
        ok = new RegExp(e).test(a);
      } catch {
        return `Invalid regex ${e}`;
      }
      break;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      if (!numeric) return `Value "${truncate(a, 80)}" is not a number`;
      ok = cond === 'gt' ? an > en : cond === 'gte' ? an >= en : cond === 'lt' ? an < en : an <= en;
      break;
    default:
      return `Unknown condition ${cond}`;
  }
  const phrase: Record<string, string> = {
    eq: 'is not equal to',
    neq: 'equals',
    contains: 'does not contain',
    not_contains: 'contains',
    matches: 'does not match',
    gt: 'is not >',
    gte: 'is not ≥',
    lt: 'is not <',
    lte: 'is not ≤',
  };
  return ok ? null : `Value "${truncate(a, 120)}" ${phrase[cond]} "${truncate(e, 80)}"`;
}

/**
 * Runs a protocol check: `fn` returns the success message (or throws). Assertions and the certificate
 * threshold are applied afterwards; everything learned so far is reported either way.
 */
export async function runProtocol(type: ProtocolType, config: Record<string, unknown>, ctx: ProtoCtx, fn: (p: Probe) => Promise<string>): Promise<CheckOutcome> {
  const p = new Probe(Math.max(250, ctx.timeoutMs));
  let message: string;
  let status: 'up' | 'down' = 'up';
  try {
    message = await fn(p);
  } catch (err) {
    status = 'down';
    const e = err as NodeJS.ErrnoException;
    message = e instanceof CheckError ? e.message : networkErrorText(e) || 'Check failed';
  } finally {
    p.closeAll();
  }
  const latencyMs = p.elapsed();
  const assertionList = (Array.isArray(config.assertions) ? config.assertions : []) as Assertion[];
  const assertionResults = status === 'up' && assertionList.length ? evaluateAssertions(assertionList, { statusCode: 0, headers: {}, body: JSON.stringify(p.result), latencyMs }) : undefined;
  const failed = assertionResults?.find((a) => !a.passed);
  if (failed) {
    status = 'down';
    message = `Assertion failed: ${failed.message}`;
  }
  const minDays = num(config.minDaysRemaining);
  if (status === 'up' && minDays !== undefined && p.cert?.daysRemaining !== undefined && p.cert.daysRemaining < minDays) {
    status = 'down';
    message = p.cert.daysRemaining < 0 ? `Certificate expired ${-p.cert.daysRemaining} day(s) ago` : `Certificate expires in ${p.cert.daysRemaining} day(s) (threshold ${minDays})`;
  }
  const label = isProtocolType(type) ? PROTOCOL_SPECS[type].label : type;
  return {
    status,
    latencyMs,
    message: message || `${label} check passed`,
    details: {
      timings: { ...p.timings, total: latencyMs },
      facts: p.facts.length ? p.facts : undefined,
      transcript: p.transcript.length ? p.transcript : undefined,
      cert: p.cert,
      assertions: assertionResults,
      bodySnippet: Object.keys(p.result).length ? truncate(JSON.stringify(p.result, null, 2), 4000) : undefined,
    },
  };
}

/** Rejects with the probe's timeout error when `work` outlives the deadline. */
export function withDeadline<T>(p: Probe, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(p.timeoutError()), p.remaining());
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Escapes control characters for the transcript. */
export function printable(b: Buffer | string, max = 200): string {
  const s = typeof b === 'string' ? b : b.toString('latin1');
  return truncate(s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`), max);
}
