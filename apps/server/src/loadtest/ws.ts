// A small RFC 6455 WebSocket client (Node 20 has no global WebSocket and Opsvorn adds no deps), plus
// the load test WebSocket step built on it.
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { waitText } from '../lib/util';
import type { WsStep } from '../shared/loadtest';
import type { LoadEngine } from './engine';
import type { StepAgg } from './stats';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 16 * 1024 * 1024;

export const OP = { cont: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;

/** Encodes one frame (clients must mask, servers must not). */
export function encodeFrame(opcode: number, payload: Buffer, mask: boolean): Buffer {
  const len = payload.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.alloc(head + (mask ? 4 : 0) + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = len;
  else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  if (mask) {
    out[1]! |= 0x80;
    const key = crypto.randomBytes(4);
    key.copy(out, head);
    for (let i = 0; i < len; i++) out[head + 4 + i] = payload[i]! ^ key[i & 3]!;
  } else payload.copy(out, head);
  return out;
}

/** Incremental frame decoder; reassembles fragmented messages. */
export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragOp = 0;

  constructor(private readonly onFrame: (opcode: number, payload: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) throw new Error('WebSocket frame too large');
        len = Number(big);
        off = 10;
      }
      const masked = (b1 & 0x80) !== 0;
      if (this.buf.length < off + (masked ? 4 : 0) + len) return;
      let payload: Buffer;
      if (masked) {
        const key = this.buf.subarray(off, off + 4);
        payload = Buffer.alloc(len);
        for (let i = 0; i < len; i++) payload[i] = this.buf[off + 4 + i]! ^ key[i & 3]!;
        off += 4;
      } else payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      if (op >= 8) {
        this.onFrame(op, payload);
        continue;
      }
      if (op !== OP.cont) this.fragOp = op;
      this.fragments.push(payload);
      if (this.fragments.reduce((n, f) => n + f.length, 0) > MAX_MESSAGE) throw new Error('WebSocket message too large');
      if (fin) {
        const all = this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments);
        this.fragments = [];
        this.onFrame(this.fragOp, all);
      }
    }
  }
}

export interface WsConnection {
  send(text: string): void;
  close(code?: number): void;
  onMessage(fn: (text: string, bytes: number) => void): void;
  onClose(fn: (reason: string | null) => void): void;
  readonly bytesIn: () => number;
  readonly bytesOut: () => number;
}

/** Connects and completes the opening handshake. Rejects with a message on failure. */
export function wsConnect(url: URL, headers: Record<string, string>, opts: { timeoutMs: number; insecureTls: boolean; signal: AbortSignal }): Promise<WsConnection> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const secure = url.protocol === 'wss:';
    const mod = secure ? https : http;
    const req = mod.request({
      method: 'GET',
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      headers: {
        ...headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': key,
        'sec-websocket-version': '13',
      },
      agent: false,
      ...(secure ? { rejectUnauthorized: !opts.insecureTls, servername: url.hostname } : {}),
    });
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      req.destroy();
      reject(new Error(message));
    };
    const onAbort = () => fail('aborted');
    const timer = setTimeout(() => fail(`WebSocket handshake timed out after ${waitText(opts.timeoutMs)}`), opts.timeoutMs);
    opts.signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => fail(err.message));
    req.on('response', (res) => {
      fail(`Expected 101 Switching Protocols, got HTTP ${res.statusCode}`);
      res.resume();
    });
    req.on('upgrade', (res, socket: Duplex, head: Buffer) => {
      const expected = crypto.createHash('sha1').update(key + GUID).digest('base64');
      if (res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy();
        return fail('The server sent an invalid Sec-WebSocket-Accept header');
      }
      if (settled) return void socket.destroy();
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      let bytesIn = head.length;
      let bytesOut = 0;
      let closed = false;
      let onMessage: (text: string, bytes: number) => void = () => {};
      let onClose: (reason: string | null) => void = () => {};
      const write = (op: number, payload: Buffer) => {
        if (closed) return;
        const frame = encodeFrame(op, payload, true);
        bytesOut += frame.length;
        socket.write(frame);
      };
      const finish = (reason: string | null) => {
        if (closed) return;
        closed = true;
        socket.destroy();
        onClose(reason);
      };
      const parser = new FrameParser((op, payload) => {
        if (op === OP.text || op === OP.binary) onMessage(op === OP.text ? payload.toString('utf8') : payload.toString('base64'), payload.length);
        else if (op === OP.ping) write(OP.pong, payload);
        else if (op === OP.close) {
          if (!closed) write(OP.close, payload.subarray(0, 2));
          finish(null);
        }
      });
      socket.on('data', (chunk: Buffer) => {
        bytesIn += chunk.length;
        try {
          parser.push(chunk);
        } catch (err) {
          finish(err instanceof Error ? err.message : String(err));
        }
      });
      socket.on('error', (err) => finish(err.message));
      socket.on('close', () => finish(closed ? null : 'The connection closed unexpectedly'));
      if (head.length) {
        try {
          parser.push(head);
        } catch {
          /* handled by the data path */
        }
      }
      resolve({
        send: (text) => write(OP.text, Buffer.from(text)),
        close: (code = 1000) => {
          const p = Buffer.alloc(2);
          p.writeUInt16BE(code);
          write(OP.close, p);
          finish(null);
        },
        onMessage: (fn) => (onMessage = fn),
        onClose: (fn) => (onClose = fn),
        bytesIn: () => bytesIn,
        bytesOut: () => bytesOut,
      });
    });
    req.end();
  });
}

/** Runs one WebSocket step for a VU. */
export async function runWsStep(
  engine: LoadEngine,
  step: WsStep,
  agg: StepAgg,
  rawUrl: string,
  headers: Array<[string, string]>,
  messages: string[],
  signal: AbortSignal,
): Promise<void> {
  const stats = engine.stats;
  const ws = stats.wsAgg();
  const url = engine.resolveUrl(rawUrl, true);
  engine.checkAllowed(url);
  await engine.limit(signal);
  const timeoutMs = step.timeoutMs ?? 10_000;
  const start = performance.now();
  const h: Record<string, string> = { 'user-agent': 'Opsvorn-LoadTest/1.0', 'x-opsvorn-loadtest': engine.plan.runId, traceparent: engine.traceparent() };
  for (const [k, v] of headers) h[k.toLowerCase()] = v;
  const failure = (message: string, connectMs: number | null) => {
    ws.sessions++;
    ws.failed++;
    stats.request(agg, {
      status: connectMs === null ? 0 : 101,
      failed: true,
      duration: connectMs ?? performance.now() - start,
      blocked: 0,
      connecting: connectMs ?? 0,
      tls: 0,
      sending: 0,
      waiting: 0,
      receiving: 0,
      bytesIn: 0,
      bytesOut: 0,
    });
    stats.error('ws', step.name, { at: Date.now(), method: 'WS', url: url.href, status: connectMs === null ? null : 101, message });
  };
  let conn: WsConnection;
  try {
    conn = await wsConnect(url, h, { timeoutMs, insecureTls: Boolean(engine.plan.config.options.insecureTls), signal });
  } catch (err) {
    if (signal.aborted) throw new Error('Interrupted');
    return failure(err instanceof Error ? err.message : String(err), null);
  }
  const connectMs = performance.now() - start;
  ws.connecting.record(connectMs);
  const expect = step.expect ?? '';
  const want = step.expectCount ?? messages.length;
  let got = 0;
  let closedReason: string | null | undefined;
  let wake: () => void = () => {};
  conn.onMessage((text) => {
    ws.received++;
    if (!expect || text.includes(expect)) got++;
    wake();
  });
  conn.onClose((reason) => {
    closedReason = reason;
    wake();
  });
  for (const m of messages) {
    conn.send(m);
    ws.sent++;
  }
  const deadline = performance.now() + timeoutMs;
  while (got < want && closedReason === undefined && !signal.aborted && performance.now() < deadline) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.max(1, deadline - performance.now()));
      wake = () => {
        clearTimeout(t);
        resolve();
      };
      signal.addEventListener('abort', wake, { once: true });
    });
  }
  if (!signal.aborted && got >= want && step.holdMs && closedReason === undefined) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, step.holdMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }
  const interrupted = signal.aborted;
  if (closedReason === undefined) conn.close();
  const sessionMs = performance.now() - start;
  stats.bytes(conn.bytesIn(), conn.bytesOut());
  if (interrupted) throw new Error('Interrupted');
  let error: string | null = null;
  if (got < want) error = closedReason ? `The connection closed: ${closedReason}` : `Got ${got} of ${want} expected repl${want === 1 ? 'y' : 'ies'}${expect ? ` containing "${expect}"` : ''} within ${timeoutMs}ms`;
  else if (closedReason) error = closedReason;
  ws.session.record(sessionMs);
  if (error) return failure(error, connectMs);
  ws.sessions++;
  stats.request(agg, {
    status: 101,
    failed: false,
    duration: connectMs,
    blocked: 0,
    connecting: connectMs,
    tls: 0,
    sending: 0,
    waiting: 0,
    receiving: 0,
    bytesIn: conn.bytesIn(),
    bytesOut: conn.bytesOut(),
  });
}
