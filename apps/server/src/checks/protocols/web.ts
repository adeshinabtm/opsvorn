// gRPC health checks (HTTP/2) and WebSocket checks.
import { createHash, randomBytes } from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import type tls from 'node:tls';
import type { CheckOutcome } from '../../shared/types';
import { USER_AGENT } from '../http';
import { cleanHost, fail, num, printable, runProtocol, str, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;

const GRPC_CODES = [
  'OK',
  'CANCELLED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED',
];
const SERVING_STATUS = ['UNKNOWN', 'SERVING', 'NOT_SERVING', 'SERVICE_UNKNOWN'];

export function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

export function readVarint(b: Buffer, off: number): [value: number, next: number] {
  let v = 0;
  let mul = 1;
  for (let i = off; i < b.length && i < off + 10; i++) {
    v += (b[i]! & 0x7f) * mul;
    mul *= 128;
    if (!(b[i]! & 0x80)) return [v, i + 1];
  }
  return [v, -1];
}

/** grpc.health.v1.HealthCheckRequest { string service = 1; } framed for gRPC. */
export function grpcHealthRequest(service: string): Buffer {
  const name = Buffer.from(service, 'utf8');
  const msg = name.length ? Buffer.concat([Buffer.from([0x0a]), varint(name.length), name]) : Buffer.alloc(0);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(msg.length, 1);
  return Buffer.concat([head, msg]);
}

/** Reads the `status` (field 1, varint) of a framed HealthCheckResponse; proto3 defaults to 0 (UNKNOWN). */
export function grpcHealthStatus(body: Buffer): number {
  if (body.length < 5) return 0;
  const len = body.readUInt32BE(1);
  const msg = body.subarray(5, 5 + len);
  for (let off = 0; off < msg.length; ) {
    const [key, next] = readVarint(msg, off);
    if (next < 0) break;
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      const [value, after] = readVarint(msg, next);
      if (field === 1) return value;
      off = after;
    } else if (wire === 2) {
      const [len2, after] = readVarint(msg, next);
      off = after + len2;
    } else break;
  }
  return 0;
}

export function grpcCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('grpc', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const secure = c.tls === true;
    const port = num(c.port) ?? (secure ? 443 : 50051);
    const service = str(c.service);
    const urlHost = net.isIPv6(host) ? `[${host}]` : host;
    const t0 = performance.now();
    const session = http2.connect(`${secure ? 'https' : 'http'}://${urlHost}:${port}`, {
      rejectUnauthorized: false,
      servername: net.isIP(host) ? undefined : host,
      ALPNProtocols: ['h2'],
    });
    p.track({ close: () => session.destroy() });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(p.timeoutError()), p.remaining());
      session.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      session.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    p.mark('connect', t0);
    session.on('error', () => {});
    if (secure) p.checkTls(session.socket as tls.TLSSocket, c.ignoreTls === true);
    p.fact('Protocol', secure ? 'h2 (TLS)' : 'h2c (prior knowledge)');

    const metadata: Record<string, string> = {};
    for (const [k, v] of Object.entries((c.metadata as Record<string, string>) ?? {})) {
      const key = k.trim().toLowerCase();
      if (key && !key.startsWith(':') && !['content-type', 'te', 'host', 'connection'].includes(key)) metadata[key] = String(v);
    }
    const path = '/grpc.health.v1.Health/Check';
    const req = session.request({
      ':method': 'POST',
      ':path': path,
      ':authority': str(c.authority) || `${urlHost}:${port}`,
      'content-type': 'application/grpc',
      te: 'trailers',
      'user-agent': `${USER_AGENT} grpc`,
      'grpc-timeout': `${Math.max(1, Math.floor(p.remaining()))}m`,
      ...metadata,
    });
    p.sent(`POST ${path} ${service ? `service="${service}"` : '(whole server)'}`);
    req.end(grpcHealthRequest(service));
    const chunks: Buffer[] = [];
    let headers: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        reject(p.timeoutError());
      }, p.remaining());
      req.on('response', (h) => {
        headers = h;
        p.mark('ttfb');
      });
      req.on('trailers', (t) => (trailers = t));
      req.on('data', (d: Buffer) => chunks.push(d));
      req.on('end', () => {
        clearTimeout(timer);
        resolve();
      });
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    const httpStatus = Number(headers[':status'] ?? 0);
    p.received(`:status ${httpStatus} content-type ${String(headers['content-type'] ?? '')}`);
    if (httpStatus !== 200) fail(`HTTP ${httpStatus} from ${path} (is this a gRPC server?)`);
    const grpcStatus = Number(trailers['grpc-status'] ?? headers['grpc-status'] ?? NaN);
    const grpcMessage = decodeURIComponent(String(trailers['grpc-message'] ?? headers['grpc-message'] ?? ''));
    const code = Number.isFinite(grpcStatus) ? (GRPC_CODES[grpcStatus] ?? String(grpcStatus)) : 'missing';
    p.received(`grpc-status ${Number.isFinite(grpcStatus) ? grpcStatus : '?'} (${code})${grpcMessage ? ` ${grpcMessage}` : ''}`);
    p.fact('grpc-status', `${Number.isFinite(grpcStatus) ? grpcStatus : '?'} ${code}`, 'grpcStatus');
    p.result.grpcStatus = Number.isFinite(grpcStatus) ? grpcStatus : null;
    p.result.grpcMessage = grpcMessage;
    if (grpcStatus !== 0) {
      fail(
        grpcStatus === 12
          ? 'UNIMPLEMENTED: the server does not expose grpc.health.v1.Health'
          : grpcStatus === 5
            ? `NOT_FOUND: unknown service "${service}"`
            : `gRPC error ${code}${grpcMessage ? `: ${grpcMessage}` : ''}`,
      );
    }
    const status = SERVING_STATUS[grpcHealthStatus(Buffer.concat(chunks))] ?? 'UNKNOWN';
    p.fact('Serving status', status, 'status');
    if (status !== 'SERVING') fail(`Health status ${status}${service ? ` for ${service}` : ''}`);
    return `SERVING${service ? ` (${service})` : ''} in ${p.elapsed()}ms`;
  });
}

// ---- WebSocket

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function wsFrameSize(b: Buffer): number {
  if (b.length < 2) return 0;
  let len = b[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    if (b.length < 4) return 0;
    len = b.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (b.length < 10) return 0;
    len = Number(b.readBigUInt64BE(2));
    off = 10;
  }
  if (b[1]! & 0x80) off += 4;
  return off + len;
}

export function wsDecode(frame: Buffer): { fin: boolean; opcode: number; payload: Buffer } {
  let len = frame[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    len = frame.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    len = Number(frame.readBigUInt64BE(2));
    off = 10;
  }
  let payload = frame.subarray(off + (frame[1]! & 0x80 ? 4 : 0), off + (frame[1]! & 0x80 ? 4 : 0) + len);
  if (frame[1]! & 0x80) {
    const mask = frame.subarray(off, off + 4);
    payload = Buffer.from(payload.map((v, i) => v ^ mask[i % 4]!));
  }
  return { fin: (frame[0]! & 0x80) !== 0, opcode: frame[0]! & 0x0f, payload };
}

/** A client (masked) frame. */
export function wsEncode(opcode: number, payload: Buffer, masked = true): Buffer {
  const len = payload.length;
  const maskBit = masked ? 0x80 : 0;
  let head: Buffer;
  if (len < 126) head = Buffer.from([0x80 | opcode, maskBit | len]);
  else if (len < 65_536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = maskBit | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = maskBit | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([head, payload]);
  const mask = randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(payload.map((v, i) => v ^ mask[i % 4]!))]);
}

export function wsAccept(key: string): string {
  return createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
}

export function websocketCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('websocket', c, ctx, async (p) => {
    let u: URL;
    try {
      u = new URL(str(c.url));
    } catch {
      fail(`Invalid URL ${str(c.url)}`);
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') fail('URL must start with ws:// or wss://');
    const secure = u.protocol === 'wss:';
    const host = cleanHost(u.hostname);
    const port = Number(u.port) || (secure ? 443 : 80);
    const conn = await p.connect({ host, port, tls: secure, ignoreTls: c.ignoreTls === true, alpn: ['http/1.1'] });
    const key = randomBytes(16).toString('base64');
    const path = `${u.pathname || '/'}${u.search}`;
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${u.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      `User-Agent: ${USER_AGENT}`,
    ];
    const sub = str(c.subprotocol);
    if (sub) lines.push(`Sec-WebSocket-Protocol: ${sub}`);
    for (const [k, v] of Object.entries((c.headers as Record<string, string>) ?? {})) {
      if (/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(k) && !/[\r\n]/.test(String(v))) lines.push(`${k}: ${String(v)}`);
    }
    conn.write(`${lines.join('\r\n')}\r\n\r\n`);
    p.sent(`GET ${path} (Upgrade: websocket)`);
    const head = (
      await conn.frame((b) => {
        const i = b.indexOf('\r\n\r\n');
        if (i < 0 && b.length > 65_536) fail('Response headers too large');
        return i < 0 ? 0 : i + 4;
      })
    ).toString('latin1');
    const [statusLine = '', ...headerLines] = head.trim().split('\r\n');
    p.received(statusLine);
    const code = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)?.[1] ?? 0);
    const hdr = new Map(headerLines.map((l) => [l.slice(0, l.indexOf(':')).trim().toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
    if (code !== 101) fail(`Upgrade refused: ${statusLine || 'no HTTP response'}`);
    if (hdr.get('sec-websocket-accept') !== wsAccept(key)) fail('Invalid Sec-WebSocket-Accept in the handshake');
    p.fact('Handshake', '101 Switching Protocols');
    const negotiated = hdr.get('sec-websocket-protocol') ?? '';
    p.fact('Subprotocol', negotiated, 'subprotocol');
    if (sub && !negotiated) fail(`Server did not accept subprotocol "${sub}"`);

    const send = str(c.send);
    if (send) {
      conn.write(wsEncode(0x1, Buffer.from(send, 'utf8')));
      p.sent(`text ${printable(send)}`);
    }
    const expect = str(c.expect);
    let count = 0;
    p.result.messages = 0;
    if (expect) {
      let pending: Buffer[] = [];
      let pendingOp = 0;
      for (;;) {
        const { fin, opcode, payload } = wsDecode(await conn.frame(wsFrameSize));
        if (opcode === 0x9) {
          conn.write(wsEncode(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x8) {
          const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          p.result.closeCode = closeCode;
          fail(`Server closed the socket (${closeCode}${payload.length > 2 ? ` ${payload.subarray(2).toString('utf8')}` : ''}) before "${expect}" arrived`);
        }
        if (opcode === 0x1 || opcode === 0x2) {
          pending = [payload];
          pendingOp = opcode;
        } else if (opcode === 0x0) pending.push(payload);
        if (!fin) continue;
        const message = Buffer.concat(pending);
        pending = [];
        count++;
        const text = pendingOp === 0x2 ? message.toString('hex') : message.toString('utf8');
        p.received(`${pendingOp === 0x2 ? 'binary' : 'text'} ${printable(text)}`);
        p.result.messages = count;
        if (count === 1) p.result.firstMessage = text.slice(0, 2000);
        if (text.includes(expect)) {
          p.fact('Matched message', text);
          break;
        }
      }
    }
    try {
      const reason = Buffer.alloc(2);
      reason.writeUInt16BE(1000);
      conn.write(wsEncode(0x8, reason));
    } catch {
      // the socket may already be gone
    }
    return expect ? `Upgraded and received "${expect}" in ${p.elapsed()}ms` : `Upgraded in ${p.elapsed()}ms`;
  });
}
