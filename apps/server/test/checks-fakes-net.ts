// Datagram (UDP echo, NTP, SNMP, RADIUS, Steam, Bedrock), HTTP/2 gRPC, WebSocket, DNS (UDP, TCP, DoH)
// and HTTP-side (echo/redirect, mTLS, forward/CONNECT proxy, SOCKS5, OAuth2) fakes for the checks tests
// and the checks demo seed. Server framing is written here independently of the client helpers.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';
import { children, decodeInteger, decodeOid, integer, nul, octets, oid, readTlv, sequence, tlv } from '../src/checks/protocols/ber';
import { pki, serve, Wire, type Creds, type Fake } from './checks-fakes';

const debug = (err: unknown) => {
  if (process.env.OPSVORN_FAKE_DEBUG) console.error('[fake]', err);
};

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as net.AddressInfo).port;
}

function closeHttp(server: http.Server, extra: Iterable<net.Socket> = []): Promise<void> {
  return new Promise<void>((resolve) => {
    for (const s of extra) s.destroy();
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

// ---- UDP plumbing

export interface UdpFake extends Fake {
  /** Every datagram received, in order. */
  received: Buffer[];
}

/** A udp4 socket on 127.0.0.1; `reply` answers the sender of the datagram being handled. */
export async function udpServe(onMessage: (msg: Buffer, reply: (b: Buffer) => void) => unknown): Promise<UdpFake> {
  const sock = dgram.createSocket('udp4');
  const received: Buffer[] = [];
  let closed = false;
  sock.on('error', debug);
  sock.on('message', (msg, rinfo) => {
    received.push(msg);
    const reply = (b: Buffer) => {
      if (!closed) sock.send(b, rinfo.port, rinfo.address, (e) => e && debug(e));
    };
    void Promise.resolve()
      .then(() => onMessage(msg, reply))
      .catch(debug);
  });
  await new Promise<void>((resolve) => sock.bind(0, '127.0.0.1', () => resolve()));
  return {
    host: '127.0.0.1',
    port: sock.address().port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) return resolve();
        closed = true;
        sock.close(() => resolve());
      }),
  };
}

/** Replies with `prefix + datagram` (prefix defaults to "echo: "), or stays silent. */
export function fakeUdpEcho(o: { prefix?: string; silent?: boolean } = {}): Promise<UdpFake> {
  return udpServe((msg, reply) => {
    if (!o.silent) reply(Buffer.concat([Buffer.from(o.prefix ?? 'echo: ', 'utf8'), msg]));
  });
}

/** A local UDP port with nothing bound to it. */
export async function closedUdpPort(): Promise<number> {
  const s = dgram.createSocket('udp4');
  await new Promise<void>((resolve) => s.bind(0, '127.0.0.1', () => resolve()));
  const port = s.address().port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

// ---- NTP (server side of SNTPv4)

const NTP_EPOCH = 2_208_988_800;

function ntpTime(ms: number): Buffer {
  const out = Buffer.alloc(8);
  const secs = Math.floor(ms / 1000);
  out.writeUInt32BE((secs + NTP_EPOCH) % 2 ** 32, 0);
  out.writeUInt32BE(Math.min(0xffffffff, Math.floor(((ms - secs * 1000) / 1000) * 2 ** 32)), 4);
  return out;
}

export interface NtpFakeOptions {
  /** Default 2 (a reference IP is sent); 1 sends `refId` as text. */
  stratum?: number;
  /** Leap indicator; 3 means unsynchronised. */
  leap?: number;
  /** How far the server clock is ahead of ours. */
  offsetMs?: number;
  /** Kiss-of-death code (sent with stratum 0), e.g. RATE or DENY. */
  kiss?: string;
  refId?: string;
}

export function fakeNtp(o: NtpFakeOptions = {}): Promise<UdpFake> {
  return udpServe((msg, reply) => {
    if (msg.length < 48 || (msg[0]! & 7) !== 3) return;
    const res = Buffer.alloc(48);
    const stratum = o.kiss ? 0 : (o.stratum ?? 2);
    res[0] = ((o.leap ?? 0) << 6) | (4 << 3) | 4;
    res[1] = stratum;
    res[2] = 6;
    res[3] = 0xe9;
    const ref = o.kiss ?? (stratum <= 1 ? (o.refId ?? 'GPS') : undefined);
    if (ref) Buffer.from(ref.slice(0, 4).padEnd(4, '\0'), 'latin1').copy(res, 12);
    else Buffer.from([192, 0, 2, 123]).copy(res, 12);
    const t = performance.timeOrigin + performance.now() + (o.offsetMs ?? 0);
    ntpTime(t - 64_000).copy(res, 16);
    msg.copy(res, 24, 40, 48);
    ntpTime(t).copy(res, 32);
    ntpTime(t + 0.05).copy(res, 40);
    reply(res);
  });
}

// ---- SNMP v1/v2c agent (GetRequest only)

export const SNMP_SYS_DESCR = '1.3.6.1.2.1.1.1.0';
export const SNMP_SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
export const SNMP_SYS_NAME = '1.3.6.1.2.1.1.5.0';
export const SNMP_IF_IN_OCTETS = '1.3.6.1.2.1.2.2.1.10.1';

export function snmpDefaultValues(): Record<string, Buffer> {
  return {
    [SNMP_SYS_DESCR]: octets('Opsvorn Fake Switch, firmware 4.2.1'),
    [SNMP_SYS_UPTIME]: integer(8_640_123, 0x43),
    [SNMP_SYS_NAME]: octets('core-sw-01'),
    [SNMP_IF_IN_OCTETS]: integer(3_221_225_472, 0x41),
  };
}

export interface SnmpFakeOptions {
  /** Requests with another community are dropped, like a real agent. Default "public". */
  community?: string;
  /** OID → BER-encoded value; merged over the defaults. */
  values?: Record<string, Buffer>;
  /** Answer every request with this error-status (index 1). */
  errorStatus?: number;
}

export function fakeSnmp(o: SnmpFakeOptions = {}): Promise<UdpFake> {
  const community = o.community ?? 'public';
  const values = { ...snmpDefaultValues(), ...(o.values ?? {}) };
  return udpServe((msg, reply) => {
    const [ver, comm, pdu] = children(readTlv(msg).value);
    if (!ver || !comm || pdu?.tag !== 0xa0) return;
    if (comm.value.toString('utf8') !== community) return;
    const version = decodeInteger(ver.value);
    const [rid, , , list] = children(pdu.value);
    const first = list ? children(list.value)[0] : undefined;
    const name = first ? children(first.value)[0] : undefined;
    if (!rid || !name) return;
    const oidText = decodeOid(name.value);
    let status = o.errorStatus ?? 0;
    let value = values[oidText];
    if (!value) {
      if (version === 0) {
        status = 2;
        value = nul();
      } else value = tlv(0x80, Buffer.alloc(0));
    }
    const varbinds = sequence(sequence(oid(oidText), value));
    reply(sequence(integer(version), octets(comm.value), tlv(0xa2, [integer(decodeInteger(rid.value)), integer(status), integer(status ? 1 : 0), varbinds])));
  });
}

// ---- RADIUS (RFC 2865 Access-Request with RFC 3579 Message-Authenticator)

export interface RadiusFakeOptions {
  /** Default "testing123". */
  secret?: string;
  /** Default { alice: 'wonderland' }. */
  users?: Record<string, string>;
  replyMessage?: string;
  /** Answer with Access-Challenge. */
  challenge?: boolean;
  /** Drop requests whose Message-Authenticator does not verify (default true, like FreeRADIUS). */
  verifyRequests?: boolean;
  /** Sign replies with a Message-Authenticator (default true). */
  messageAuthenticator?: boolean;
  corruptMessageAuthenticator?: boolean;
}

export interface RadiusRequestSeen {
  id: number;
  user: string;
  password: string;
  nasIdentifier: string;
  serviceType: number;
  calledStationId?: string;
  callingStationId?: string;
  verified: boolean;
}

export interface RadiusFake extends UdpFake {
  requests: RadiusRequestSeen[];
  /** Requests dropped because their Message-Authenticator did not verify. */
  readonly dropped: number;
}

const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

function radiusAttributes(packet: Buffer): Array<{ type: number; value: Buffer; at: number }> {
  const out: Array<{ type: number; value: Buffer; at: number }> = [];
  const end = Math.min(packet.length, packet.readUInt16BE(2));
  for (let off = 20; off + 2 <= end; ) {
    const len = packet[off + 1]!;
    if (len < 2 || off + len > end) break;
    out.push({ type: packet[off]!, value: packet.subarray(off + 2, off + len), at: off });
    off += len;
  }
  return out;
}

function unhidePassword(hidden: Buffer, secret: Buffer, authenticator: Buffer): string {
  const out = Buffer.alloc(hidden.length);
  let prev = authenticator;
  for (let i = 0; i < hidden.length; i += 16) {
    const key = md5(secret, prev);
    for (let j = 0; j < 16 && i + j < hidden.length; j++) out[i + j] = hidden[i + j]! ^ key[j]!;
    prev = hidden.subarray(i, i + 16);
  }
  return out.toString('utf8').replace(/\0+$/, '');
}

function radiusAttr(type: number, value: Buffer | string): Buffer {
  const v = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([Buffer.from([type, v.length + 2]), v]);
}

export async function fakeRadius(o: RadiusFakeOptions = {}): Promise<RadiusFake> {
  const secret = Buffer.from(o.secret ?? 'testing123', 'utf8');
  const users = o.users ?? { alice: 'wonderland' };
  const requests: RadiusRequestSeen[] = [];
  let dropped = 0;
  const fake = await udpServe((msg, reply) => {
    if (msg.length < 20 || msg[0] !== 1 || msg.readUInt16BE(2) > msg.length) return;
    const request = msg.subarray(0, msg.readUInt16BE(2));
    const id = request[1]!;
    const reqAuth = Buffer.from(request.subarray(4, 20));
    const attrs = radiusAttributes(request);
    const get = (t: number) => attrs.find((a) => a.type === t)?.value;
    const ma = attrs.find((a) => a.type === 80);
    let verified = false;
    if (ma && ma.value.length === 16) {
      const copy = Buffer.from(request);
      copy.fill(0, ma.at + 2, ma.at + 18);
      verified = createHmac('md5', secret).update(copy).digest().equals(ma.value);
    }
    if (!verified && o.verifyRequests !== false) {
      dropped++;
      return;
    }
    const user = get(1)?.toString('utf8') ?? '';
    const hidden = get(2);
    const password = hidden ? unhidePassword(hidden, secret, reqAuth) : '';
    const service = get(6);
    requests.push({
      id,
      user,
      password,
      nasIdentifier: get(32)?.toString('utf8') ?? '',
      serviceType: service?.length === 4 ? service.readUInt32BE(0) : 0,
      calledStationId: get(30)?.toString('utf8'),
      callingStationId: get(31)?.toString('utf8'),
      verified,
    });
    let code: number;
    const extra: Buffer[] = [];
    if (o.challenge) {
      code = 11;
      extra.push(radiusAttr(24, randomBytes(8)), radiusAttr(18, o.replyMessage ?? 'Enter the code from your authenticator app'));
    } else if (Object.hasOwn(users, user) && users[user] === password) {
      code = 2;
      extra.push(radiusAttr(18, o.replyMessage ?? `Welcome, ${user}`));
    } else {
      code = 3;
      extra.push(radiusAttr(18, o.replyMessage ?? 'Invalid username or password'));
    }
    const withMa = o.messageAuthenticator !== false;
    const packet = Buffer.concat([Buffer.from([code, id, 0, 0]), reqAuth, ...(withMa ? [Buffer.from([80, 18]), Buffer.alloc(16)] : []), ...extra]);
    packet.writeUInt16BE(packet.length, 2);
    if (withMa) {
      // RFC 3579: HMAC over the reply carrying the request authenticator and a zeroed attribute value.
      const mac = createHmac('md5', secret).update(packet).digest();
      if (o.corruptMessageAuthenticator) mac[0] ^= 0xff;
      mac.copy(packet, 22);
    }
    md5(packet.subarray(0, 4), reqAuth, packet.subarray(20), secret).copy(packet, 4);
    reply(packet);
  });
  return {
    ...fake,
    requests,
    get dropped() {
      return dropped;
    },
  };
}

// ---- Steam A2S_INFO (Source engine query)

export interface SteamFakeOptions {
  /** Demand the 4-byte challenge first (servers updated after 2020 do). */
  challenge?: boolean;
  name?: string;
  map?: string;
  folder?: string;
  game?: string;
  appId?: number;
  players?: number;
  maxPlayers?: number;
  bots?: number;
  version?: string;
  passwordProtected?: boolean;
  vac?: boolean;
  goldSource?: boolean;
  split?: boolean;
}

export function fakeSteam(o: SteamFakeOptions = {}): Promise<UdpFake> {
  const challenge = randomBytes(4);
  const query = Buffer.from('Source Engine Query\0', 'latin1');
  const head = Buffer.from([0xff, 0xff, 0xff, 0xff]);
  const z = (s: string) => Buffer.from(`${s}\0`, 'utf8');
  return udpServe((msg, reply) => {
    if (msg.length < 5 || msg.readInt32LE(0) !== -1 || msg[4] !== 0x54) return;
    if (!msg.subarray(5, 5 + query.length).equals(query)) return;
    if (o.split) return reply(Buffer.concat([Buffer.from([0xfe, 0xff, 0xff, 0xff]), randomBytes(12)]));
    if (o.challenge && !msg.subarray(5 + query.length).equals(challenge)) return reply(Buffer.concat([head, Buffer.from([0x41]), challenge]));
    if (o.goldSource) return reply(Buffer.concat([head, Buffer.from([0x6d]), z('127.0.0.1:27015'), z('Old Server')]));
    const app = Buffer.alloc(2);
    app.writeUInt16LE(o.appId ?? 730);
    const counts = Buffer.from([o.players ?? 12, o.maxPlayers ?? 24, o.bots ?? 2, 0x64, 0x6c, o.passwordProtected ? 1 : 0, o.vac === false ? 0 : 1]);
    reply(
      Buffer.concat([
        head,
        Buffer.from([0x49, 17]),
        z(o.name ?? 'Opsvorn Test Server'),
        z(o.map ?? 'de_dust2'),
        z(o.folder ?? 'cs2'),
        z(o.game ?? 'Counter-Strike 2'),
        app,
        counts,
        z(o.version ?? '1.40.2.1'),
      ]),
    );
  });
}

// ---- Minecraft Bedrock (RakNet unconnected ping/pong)

export interface BedrockFakeOptions {
  edition?: string;
  motd?: string;
  subMotd?: string;
  version?: string;
  protocol?: number;
  players?: number;
  maxPlayers?: number;
  gameMode?: string;
}

export function fakeBedrock(o: BedrockFakeOptions = {}): Promise<UdpFake> {
  const magic = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
  const guid = randomBytes(8);
  return udpServe((msg, reply) => {
    if (msg[0] !== 0x01 || msg.length < 25 || !msg.subarray(9, 25).equals(magic)) return;
    const status = [
      o.edition ?? 'MCPE',
      o.motd ?? 'Opsvorn Bedrock',
      o.protocol ?? 686,
      o.version ?? '1.21.2',
      o.players ?? 3,
      o.maxPlayers ?? 10,
      guid.readBigUInt64BE().toString(),
      o.subMotd ?? 'Bedrock level',
      o.gameMode ?? 'Survival',
      1,
      19132,
      19133,
      '',
    ].join(';');
    const text = Buffer.from(status, 'utf8');
    reply(Buffer.concat([Buffer.from([0x1c]), msg.subarray(1, 9), guid, magic, u16(text.length), text]));
  });
}

// ---- gRPC health (grpc.health.v1.Health/Check over h2c or h2)

export interface GrpcFakeOptions {
  /** Service name → serving status (1 SERVING, 2 NOT_SERVING); "" is the whole server. */
  services?: Record<string, number>;
  /** Answer UNIMPLEMENTED, as a server without the health service does. */
  unimplemented?: boolean;
  /** Answer with this HTTP status and an HTML body (not a gRPC server). */
  httpStatus?: number;
  /** Require `authorization: Bearer <token>` metadata. */
  token?: string;
  tls?: Creds;
}

export interface GrpcFake extends Fake {
  requests: Array<{ path: string; service: string; headers: http2.IncomingHttpHeaders }>;
}

function protoVarint(b: Buffer, off: number): [number, number] {
  let value = 0;
  let scale = 1;
  for (let i = off; i < b.length; i++) {
    value += (b[i]! & 0x7f) * scale;
    scale *= 128;
    if (b[i]! < 0x80) return [value, i + 1];
  }
  return [value, b.length];
}

export async function fakeGrpc(o: GrpcFakeOptions = {}): Promise<GrpcFake> {
  const services = o.services ?? { '': 1, 'opsvorn.Orders': 1, 'opsvorn.Billing': 2 };
  const requests: GrpcFake['requests'] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const onSession = (s: http2.ServerHttp2Session) => {
    sessions.add(s);
    s.on('error', debug);
    s.on('close', () => sessions.delete(s));
  };
  const onStream = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on('error', debug);
    const chunks: Buffer[] = [];
    stream.on('data', (d: Buffer) => chunks.push(d));
    stream.on('end', () => {
      const body = Buffer.concat(chunks);
      let service = '';
      if (body.length >= 5) {
        const msg = body.subarray(5, 5 + body.readUInt32BE(1));
        if (msg[0] === 0x0a) {
          const [len, at] = protoVarint(msg, 1);
          service = msg.toString('utf8', at, at + len);
        }
      }
      const path = String(headers[':path'] ?? '');
      requests.push({ path, service, headers });
      const trailersOnly = (code: number, message: string) =>
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': String(code), 'grpc-message': encodeURIComponent(message) }, { endStream: true });
      if (o.httpStatus) {
        stream.respond({ ':status': o.httpStatus, 'content-type': 'text/html' });
        stream.end('<h1>Not a gRPC server</h1>');
        return;
      }
      if (path !== '/grpc.health.v1.Health/Check' || o.unimplemented) return trailersOnly(12, 'unknown service grpc.health.v1.Health');
      if (o.token && headers.authorization !== `Bearer ${o.token}`) return trailersOnly(16, 'missing or invalid bearer token');
      const status = services[service];
      if (status === undefined) return trailersOnly(5, `unknown service ${service}`);
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      const message = status ? Buffer.from([0x08, status]) : Buffer.alloc(0);
      const frame = Buffer.alloc(5);
      frame.writeUInt32BE(message.length, 1);
      stream.end(Buffer.concat([frame, message]));
    });
  };
  let server: net.Server;
  if (o.tls) {
    const secure = http2.createSecureServer({ key: o.tls.key, cert: o.tls.cert });
    secure.on('session', onSession);
    secure.on('stream', onStream);
    server = secure;
  } else {
    const plain = http2.createServer();
    plain.on('session', onSession);
    plain.on('stream', onStream);
    server = plain;
  }
  server.on('error', debug);
  const port = await listen(server);
  return {
    host: '127.0.0.1',
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sessions) s.destroy();
        server.close(() => resolve());
      }),
  };
}

// ---- WebSocket (RFC 6455) echo server

export interface WsFakeOptions {
  /** Answer the upgrade with this HTTP status instead of 101. */
  refuse?: number;
  /** Subprotocols the server is willing to speak. */
  subprotocols?: string[];
  badAccept?: boolean;
  /** Text message sent right after the handshake. */
  greet?: string;
  /** Close right after the handshake (and greeting) with this code. */
  closeCode?: number;
  /** Ping the client right after the handshake. */
  ping?: boolean;
  /** Send echoes as two fragments. */
  fragment?: boolean;
  /** Read messages but never answer. */
  silent?: boolean;
  tls?: Creds;
}

export interface WsFake extends Fake {
  url: string;
  requests: Array<{ path: string; headers: Record<string, string> }>;
  messages: string[];
  readonly pongs: number;
}

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsServerFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const first = (fin ? 0x80 : 0) | opcode;
  if (payload.length < 126) return Buffer.concat([Buffer.from([first, payload.length]), payload]);
  if (payload.length < 65_536) return Buffer.concat([Buffer.from([first, 126]), u16(payload.length), payload]);
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(payload.length));
  return Buffer.concat([Buffer.from([first, 127]), len, payload]);
}

function wsFrameLength(b: Buffer): number {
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
  return off + (b[1]! & 0x80 ? 4 : 0) + len;
}

function wsParse(f: Buffer): { fin: boolean; opcode: number; masked: boolean; payload: Buffer } {
  const masked = (f[1]! & 0x80) !== 0;
  let len = f[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    len = f.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    len = Number(f.readBigUInt64BE(2));
    off = 10;
  }
  const key = masked ? f.subarray(off, off + 4) : undefined;
  if (key) off += 4;
  const payload = Buffer.from(f.subarray(off, off + len));
  if (key) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i % 4]!;
  return { fin: (f[0]! & 0x80) !== 0, opcode: f[0]! & 0x0f, masked, payload };
}

function closePayload(code: number, reason: string): Buffer {
  return Buffer.concat([u16(code), Buffer.from(reason, 'utf8')]);
}

export async function fakeWebSocket(o: WsFakeOptions = {}): Promise<WsFake> {
  const requests: WsFake['requests'] = [];
  const messages: string[] = [];
  let pongs = 0;
  const fake = await serve(
    async (w: Wire) => {
      const head = (
        await w.frame((b) => {
          const i = b.indexOf('\r\n\r\n');
          return i < 0 ? 0 : i + 4;
        })
      ).toString('latin1');
      const [requestLine = '', ...lines] = head.trim().split('\r\n');
      const headers: Record<string, string> = {};
      for (const l of lines) headers[l.slice(0, l.indexOf(':')).trim().toLowerCase()] = l.slice(l.indexOf(':') + 1).trim();
      requests.push({ path: requestLine.split(' ')[1] ?? '', headers });
      if (o.refuse) {
        w.write(`HTTP/1.1 ${o.refuse} ${http.STATUS_CODES[o.refuse] ?? 'Refused'}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
        return;
      }
      if (headers.upgrade?.toLowerCase() !== 'websocket' || !headers['sec-websocket-key']) {
        w.write('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const accept = o.badAccept
        ? createHash('sha1').update('not-the-key').digest('base64')
        : createHash('sha1')
            .update(headers['sec-websocket-key'] + WS_MAGIC)
            .digest('base64');
      const offered = (headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const chosen = offered.find((p) => o.subprotocols?.includes(p));
      w.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          ...(chosen ? [`Sec-WebSocket-Protocol: ${chosen}`] : []),
          '',
          '',
        ].join('\r\n'),
      );
      if (o.ping) w.write(wsServerFrame(0x9, Buffer.from('are-you-there')));
      if (o.greet) w.write(wsServerFrame(0x1, Buffer.from(o.greet, 'utf8')));
      if (o.closeCode) {
        w.write(wsServerFrame(0x8, closePayload(o.closeCode, 'server shutting down')));
        return;
      }
      const parts: Buffer[] = [];
      let messageOp = 0;
      for (;;) {
        const f = wsParse(await w.frame(wsFrameLength));
        if (!f.masked) {
          w.write(wsServerFrame(0x8, closePayload(1002, 'client frames must be masked')));
          return;
        }
        if (f.opcode === 0x8) {
          w.write(wsServerFrame(0x8, f.payload.subarray(0, 2)));
          return;
        }
        if (f.opcode === 0x9) {
          w.write(wsServerFrame(0xa, f.payload));
          continue;
        }
        if (f.opcode === 0xa) {
          pongs++;
          continue;
        }
        if (f.opcode === 0x1 || f.opcode === 0x2) {
          parts.length = 0;
          messageOp = f.opcode;
        }
        parts.push(f.payload);
        if (!f.fin) continue;
        const text = Buffer.concat(parts).toString(messageOp === 0x2 ? 'hex' : 'utf8');
        messages.push(text);
        if (o.silent) continue;
        const echo = Buffer.from(`echo: ${text}`, 'utf8');
        if (o.fragment && echo.length > 1) {
          const half = Math.floor(echo.length / 2);
          w.write(wsServerFrame(0x1, echo.subarray(0, half), false));
          w.write(wsServerFrame(0x0, echo.subarray(half)));
        } else w.write(wsServerFrame(0x1, echo));
      }
    },
    { tls: o.tls },
  );
  return {
    ...fake,
    url: `${o.tls ? 'wss' : 'ws'}://127.0.0.1:${fake.port}/socket`,
    requests,
    messages,
    get pongs() {
      return pongs;
    },
  };
}

// ---- DNS resolver (UDP and TCP on one port) plus DNS-over-HTTPS

export interface DnsFakeRecord {
  name: string;
  type: string;
  value: string;
  ttl?: number;
}

export interface DnsFakeOptions {
  records?: DnsFakeRecord[];
  servfail?: boolean;
  refused?: boolean;
  /** Set AD (and add an RRSIG) when the query carries the DO bit. */
  validated?: boolean;
  /** Answer UDP with TC set and no records, forcing a TCP retry. */
  truncateUdp?: boolean;
  silentUdp?: boolean;
  dohStatus?: number;
  dohContentType?: string;
}

export interface DnsQuerySeen {
  transport: 'udp' | 'tcp' | 'doh';
  name: string;
  type: number;
  dnssec: boolean;
  method?: string;
}

export interface DnsFake extends Fake {
  dohUrl: string;
  queries: DnsQuerySeen[];
}

const TLSA_DIGEST = createHash('sha256').update('opsvorn-test-spki').digest('hex').toUpperCase();

export const DNS_FAKE_RECORDS: DnsFakeRecord[] = [
  { name: 'example.test', type: 'A', value: '192.0.2.10' },
  { name: 'example.test', type: 'A', value: '192.0.2.11', ttl: 60 },
  { name: 'example.test', type: 'AAAA', value: '2001:db8::10' },
  { name: 'example.test', type: 'MX', value: '10 mail.example.test' },
  { name: 'example.test', type: 'TXT', value: 'v=spf1 include:_spf.example.test -all' },
  { name: 'example.test', type: 'NS', value: 'ns1.example.test' },
  { name: 'example.test', type: 'CAA', value: '0 issue "letsencrypt.org"' },
  { name: 'example.test', type: 'SOA', value: 'ns1.example.test hostmaster.example.test 2026121401 7200 900 1209600 300' },
  { name: 'example.test', type: 'DS', value: `2371 13 2 ${createHash('sha256').update('opsvorn-test-ksk').digest('hex').toUpperCase()}` },
  { name: 'www.example.test', type: 'CNAME', value: 'edge.example.test' },
  { name: 'edge.example.test', type: 'CNAME', value: 'example.test' },
  { name: '_sip._tcp.example.test', type: 'SRV', value: '10 60 5060 sip.example.test' },
  { name: '_443._tcp.example.test', type: 'TLSA', value: `3 1 1 ${TLSA_DIGEST}` },
  { name: '10.2.0.192.in-addr.arpa', type: 'PTR', value: 'example.test' },
  { name: 'big.example.test', type: 'TXT', value: `k=${'v'.repeat(400)}` },
];

const DNS_CODES: Record<string, number> = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, DS: 43, RRSIG: 46, TLSA: 52, CAA: 257 };

function dnsName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.replace(/\.$/, '').split('.').filter(Boolean)) {
    const b = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function ipv6Bytes(ip: string): Buffer {
  const [head = '', tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
  return out;
}

function rdata(type: string, value: string): Buffer {
  const f = value.trim().split(/\s+/);
  switch (type) {
    case 'A':
      return Buffer.from(value.split('.').map(Number));
    case 'AAAA':
      return ipv6Bytes(value);
    case 'CNAME':
    case 'NS':
    case 'PTR':
      return dnsName(value);
    case 'MX':
      return Buffer.concat([u16(Number(f[0])), dnsName(f[1]!)]);
    case 'SRV':
      return Buffer.concat([u16(Number(f[0])), u16(Number(f[1])), u16(Number(f[2])), dnsName(f[3]!)]);
    case 'SOA':
      return Buffer.concat([dnsName(f[0]!), dnsName(f[1]!), ...f.slice(2, 7).map((v) => u32(Number(v)))]);
    case 'TXT': {
      const b = Buffer.from(value, 'utf8');
      const parts: Buffer[] = [];
      for (let i = 0; i === 0 || i < b.length; i += 255) {
        const chunk = b.subarray(i, i + 255);
        parts.push(Buffer.from([chunk.length]), chunk);
      }
      return Buffer.concat(parts);
    }
    case 'CAA': {
      const m = /^(\d+)\s+(\S+)\s+"?(.*?)"?$/.exec(value.trim());
      if (!m) throw new Error(`Bad CAA value ${value}`);
      const tag = Buffer.from(m[2]!, 'latin1');
      return Buffer.concat([Buffer.from([Number(m[1]), tag.length]), tag, Buffer.from(m[3]!, 'utf8')]);
    }
    case 'DS':
      return Buffer.concat([u16(Number(f[0])), Buffer.from([Number(f[1]), Number(f[2])]), Buffer.from(f[3]!, 'hex')]);
    case 'TLSA':
      return Buffer.concat([Buffer.from([Number(f[0]), Number(f[1]), Number(f[2])]), Buffer.from(f[3]!, 'hex')]);
    default:
      throw new Error(`The fake resolver cannot encode ${type}`);
  }
}

function resourceRecord(name: string, type: number, ttl: number, data: Buffer): Buffer {
  return Buffer.concat([dnsName(name), u16(type), u16(1), u32(ttl), u16(data.length), data]);
}

const normName = (n: string) => n.toLowerCase().replace(/\.$/, '');

function dnsAnswer(query: Buffer, transport: DnsQuerySeen['transport'], records: DnsFakeRecord[], o: DnsFakeOptions, queries: DnsQuerySeen[], method?: string): Buffer {
  const id = query.readUInt16BE(0);
  const qflags = query.readUInt16BE(2);
  const labels: string[] = [];
  let i = 12;
  while (query[i]) {
    labels.push(query.toString('utf8', i + 1, i + 1 + query[i]!));
    i += 1 + query[i]!;
  }
  const qtype = query.readUInt16BE(i + 1);
  const qEnd = i + 5;
  const name = normName(labels.join('.'));
  const hasOpt = query.readUInt16BE(10) > 0 && query.length >= qEnd + 11 && query.readUInt16BE(qEnd + 1) === 41;
  const dnssec = hasOpt && (query.readUInt16BE(qEnd + 7) & 0x8000) !== 0;
  queries.push({ transport, name, type: qtype, dnssec, ...(method ? { method } : {}) });

  const answers: Buffer[] = [];
  let rcode = o.servfail ? 2 : o.refused ? 5 : 0;
  let tc = 0;
  if (!rcode) {
    if (transport === 'udp' && o.truncateUdp) tc = 0x0200;
    else {
      let current = name;
      const visited = new Set<string>();
      while (!visited.has(current) && visited.size < 8) {
        visited.add(current);
        const here = records.filter((r) => normName(r.name) === current);
        const matching = here.filter((r) => qtype === 255 || DNS_CODES[r.type] === qtype);
        if (matching.length) {
          for (const r of matching) answers.push(resourceRecord(r.name, DNS_CODES[r.type] ?? 0, r.ttl ?? 300, rdata(r.type, r.value)));
          if (o.validated && dnssec && qtype !== 255) {
            const now = Math.floor(Date.now() / 1000);
            const zone = current.split('.').slice(-2).join('.');
            const sig = Buffer.concat([u16(qtype), Buffer.from([13, current.split('.').length]), u32(matching[0]!.ttl ?? 300), u32(now + 7 * 86_400), u32(now - 86_400), u16(2371), dnsName(zone), randomBytes(64)]);
            answers.push(resourceRecord(current, 46, matching[0]!.ttl ?? 300, sig));
          }
          break;
        }
        const cname = here.find((r) => r.type === 'CNAME');
        if (cname) {
          answers.push(resourceRecord(cname.name, 5, cname.ttl ?? 300, rdata('CNAME', cname.value)));
          current = normName(cname.value);
          continue;
        }
        if (!here.length) rcode = 3;
        break;
      }
    }
  }
  const ad = o.validated && dnssec && rcode === 0 && !tc ? 0x0020 : 0;
  const header = Buffer.concat([u16(id), u16(0x8000 | (qflags & 0x7900) | 0x0080 | tc | ad | rcode), u16(1), u16(answers.length), u16(0), u16(hasOpt ? 1 : 0)]);
  const opt = hasOpt ? Buffer.concat([Buffer.from([0]), u16(41), u16(1232), Buffer.from([0, 0]), u16(dnssec ? 0x8000 : 0), u16(0)]) : Buffer.alloc(0);
  return Buffer.concat([header, query.subarray(12, qEnd), ...answers, opt]);
}

export async function fakeDns(o: DnsFakeOptions = {}): Promise<DnsFake> {
  const records = o.records ?? DNS_FAKE_RECORDS;
  const queries: DnsQuerySeen[] = [];
  const sockets = new Set<net.Socket>();
  const answer = (q: Buffer, transport: DnsQuerySeen['transport'], method?: string) => dnsAnswer(q, transport, records, o, queries, method);

  const tcp = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => undefined);
    s.on('close', () => sockets.delete(s));
    const w = new Wire(s);
    void (async () => {
      for (;;) {
        const len = (await w.read(2)).readUInt16BE(0);
        const res = answer(await w.read(len), 'tcp');
        w.write(Buffer.concat([u16(res.length), res]));
      }
    })()
      .catch(debug)
      .finally(() => w.end());
  });
  tcp.on('error', debug);

  // UDP and TCP share the port number; retry when the TCP side of a random UDP port is taken.
  const bindPair = async (): Promise<{ udp: dgram.Socket; port: number }> => {
    for (let attempt = 0; ; attempt++) {
      const candidate = dgram.createSocket('udp4');
      await new Promise<void>((resolve) => candidate.bind(0, '127.0.0.1', () => resolve()));
      const port = candidate.address().port;
      try {
        await new Promise<void>((resolve, reject) => {
          tcp.once('error', reject);
          tcp.listen(port, '127.0.0.1', () => {
            tcp.off('error', reject);
            resolve();
          });
        });
        return { udp: candidate, port };
      } catch (err) {
        candidate.close();
        if (attempt >= 9) throw err;
      }
    }
  };
  const { udp, port } = await bindPair();
  udp.on('error', debug);
  udp.on('message', (msg, rinfo) => {
    if (o.silentUdp) return;
    try {
      udp.send(answer(msg, 'udp'), rinfo.port, rinfo.address, (e) => e && debug(e));
    } catch (err) {
      debug(err);
    }
  });

  const doh = http.createServer(async (req, res) => {
    const body = await readBody(req);
    try {
      const url = new URL(req.url ?? '/', 'http://doh.test');
      if (url.pathname !== '/dns-query') {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      if (o.dohStatus && o.dohStatus !== 200) {
        res.writeHead(o.dohStatus, { 'content-type': 'text/plain' }).end('resolver unavailable');
        return;
      }
      const q = req.method === 'GET' ? Buffer.from(url.searchParams.get('dns') ?? '', 'base64url') : body;
      const out = answer(q, 'doh', req.method);
      const type = o.dohContentType ?? 'application/dns-message';
      res.writeHead(200, { 'content-type': type, 'content-length': out.length, 'cache-control': 'max-age=60' }).end(out);
    } catch (err) {
      debug(err);
      res.writeHead(400, { 'content-type': 'text/plain' }).end('bad query');
    }
  });
  const dohPort = await listen(doh);
  return {
    host: '127.0.0.1',
    port,
    dohUrl: `http://127.0.0.1:${dohPort}/dns-query`,
    queries,
    close: async () => {
      udp.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
      await closeHttp(doh);
    },
  };
}

// ---- HTTP origin: echo, redirects, status codes; optionally TLS with required client certificates

export interface HttpSeen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  clientCert?: string;
}

export interface HttpFake extends Fake {
  /** Base URL without a trailing slash, e.g. http://127.0.0.1:1234 */
  url: string;
  requests: HttpSeen[];
}

export interface HttpFakeOptions {
  tls?: Creds;
  /** Require a client certificate signed by the test CA (mutual TLS). */
  requireClientCert?: boolean;
}

/**
 * Routes: `/redirect?to=&code=`, `/loop` (redirects to itself), `/status/<code>`, `/slow?ms=`;
 * anything else answers 200 with JSON `{ method, url, headers, body, clientCert }`.
 */
export async function fakeHttp(o: HttpFakeOptions = {}): Promise<HttpFake> {
  const requests: HttpSeen[] = [];
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const body = (await readBody(req)).toString('utf8');
    const socket = req.socket as tls.TLSSocket;
    const peer = typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate() : undefined;
    const cn = peer?.subject?.CN;
    const clientCert = Array.isArray(cn) ? cn[0] : cn;
    const seen: HttpSeen = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body, ...(clientCert ? { clientCert } : {}) };
    requests.push(seen);
    const u = new URL(req.url ?? '/', 'http://origin.test');
    if (u.pathname === '/redirect') {
      res.writeHead(Number(u.searchParams.get('code') ?? 302), { location: u.searchParams.get('to') ?? '/' }).end();
      return;
    }
    if (u.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' }).end();
      return;
    }
    const status = /^\/status\/(\d{3})$/.exec(u.pathname);
    if (status) {
      res.writeHead(Number(status[1]), { 'content-type': 'text/plain' }).end(`status ${status[1]}`);
      return;
    }
    if (u.pathname === '/slow') await new Promise((r) => setTimeout(r, Number(u.searchParams.get('ms') ?? 1000)));
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'application/json', 'x-fake': 'opsvorn' });
    res.end(JSON.stringify({ method: seen.method, url: seen.url, headers: req.headers, body, clientCert: clientCert ?? null }));
  };
  const server: http.Server = o.tls
    ? https.createServer(
        { key: o.tls.key, cert: o.tls.cert, ...(o.requireClientCert ? { requestCert: true, rejectUnauthorized: true, ca: [pki().ca.cert] } : {}) },
        (req, res) => void handler(req, res),
      )
    : http.createServer((req, res) => void handler(req, res));
  server.on('tlsClientError', () => undefined);
  server.on('clientError', (_err: Error, s: Duplex) => s.destroy());
  const port = await listen(server);
  return { host: '127.0.0.1', port, url: `${o.tls ? 'https' : 'http'}://127.0.0.1:${port}`, requests, close: () => closeHttp(server) };
}

// ---- Proxies

export interface ProxySeen {
  kind: 'forward' | 'connect' | 'socks';
  target: string;
  auth?: string;
}

export interface ProxyFake extends Fake {
  /** Proxy URL without credentials. */
  url: string;
  seen: ProxySeen[];
}

function splitHostPort(target: string): [string, number] {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(target) ?? /^([^:]+):(\d+)$/.exec(target);
  return m ? [m[1]!, Number(m[2])] : [target, 443];
}

/** HTTP forward proxy (absolute-form requests) with CONNECT tunnelling and optional Basic proxy auth. */
export async function fakeHttpProxy(o: { user?: string; password?: string; refuseConnect?: number } = {}): Promise<ProxyFake> {
  const seen: ProxySeen[] = [];
  const tunnels = new Set<net.Socket>();
  const expected = o.user ? `Basic ${Buffer.from(`${o.user}:${o.password ?? ''}`).toString('base64')}` : undefined;
  const server = http.createServer((req, res) => {
    const auth = req.headers['proxy-authorization'];
    seen.push({ kind: 'forward', target: req.url ?? '', ...(auth ? { auth } : {}) });
    if (expected && auth !== expected) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="opsvorn-proxy"', 'content-type': 'text/plain' }).end('proxy authentication required');
      return;
    }
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('absolute-form request required');
      return;
    }
    const headers = { ...req.headers, via: '1.1 opsvorn-fake-proxy' };
    delete headers['proxy-authorization'];
    const upstream = http.request(target, { method: req.method, headers, agent: false }, (up) => {
      res.writeHead(up.statusCode ?? 502, { ...up.headers, 'x-proxied-by': 'opsvorn-fake-proxy' });
      up.pipe(res);
    });
    upstream.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end(`upstream error: ${e.message}`);
      else res.destroy();
    });
    req.pipe(upstream);
  });
  server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const client = socket as net.Socket;
    tunnels.add(client);
    client.on('error', () => undefined);
    client.on('close', () => tunnels.delete(client));
    const auth = req.headers['proxy-authorization'];
    seen.push({ kind: 'connect', target: req.url ?? '', ...(auth ? { auth } : {}) });
    if (expected && auth !== expected) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="opsvorn-proxy"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (o.refuseConnect) {
      client.end(`HTTP/1.1 ${o.refuseConnect} ${http.STATUS_CODES[o.refuseConnect] ?? 'Refused'}\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const [host, port] = splitHostPort(req.url ?? '');
    const upstream = net.connect(port, host);
    tunnels.add(upstream);
    upstream.on('close', () => {
      tunnels.delete(upstream);
      client.destroy();
    });
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  });
  server.on('clientError', (_err: Error, s: Duplex) => s.destroy());
  const port = await listen(server);
  return { host: '127.0.0.1', port, url: `http://127.0.0.1:${port}`, seen, close: () => closeHttp(server, tunnels) };
}

/** SOCKS5 (RFC 1928) CONNECT with optional username/password (RFC 1929); `reply` forces an error code. */
export async function fakeSocks5(o: { user?: string; password?: string; reply?: number } = {}): Promise<ProxyFake> {
  const seen: ProxySeen[] = [];
  const failure = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  const fake = await serve(async (w) => {
    const readN = (n: number) => (n ? w.read(n) : Promise.resolve(Buffer.alloc(0)));
    const [version, count] = await w.read(2);
    if (version !== 5) return;
    const methods = [...(await readN(count!))];
    const want = o.user ? 2 : 0;
    if (!methods.includes(want)) {
      w.write(Buffer.from([5, 0xff]));
      return;
    }
    w.write(Buffer.from([5, want]));
    let auth: string | undefined;
    if (want === 2) {
      const [, ulen] = await w.read(2);
      const user = (await readN(ulen!)).toString('utf8');
      const [plen] = await w.read(1);
      const pass = (await readN(plen!)).toString('utf8');
      auth = `${user}:${pass}`;
      const ok = user === o.user && pass === (o.password ?? '');
      w.write(Buffer.from([1, ok ? 0 : 1]));
      if (!ok) return;
    }
    const [, cmd, , atyp] = await w.read(4);
    let host: string;
    if (atyp === 1) host = [...(await w.read(4))].join('.');
    else if (atyp === 3) host = (await readN((await w.read(1))[0]!)).toString('utf8');
    else if (atyp === 4) {
      const b = await w.read(16);
      host = Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':');
    } else {
      w.write(failure(8));
      return;
    }
    const port = (await w.read(2)).readUInt16BE(0);
    seen.push({ kind: 'socks', target: `${host}:${port}`, ...(auth ? { auth } : {}) });
    if (cmd !== 1) {
      w.write(failure(7));
      return;
    }
    if (o.reply) {
      w.write(failure(o.reply));
      return;
    }
    const upstream = net.connect(port, host);
    const connected = await new Promise<boolean>((resolve) => {
      upstream.once('connect', () => resolve(true));
      upstream.once('error', () => resolve(false));
    });
    if (!connected) {
      w.write(failure(5));
      return;
    }
    upstream.on('error', () => undefined);
    const { sock, head } = w.takeover();
    if (head.length) upstream.write(head);
    sock.pipe(upstream);
    upstream.pipe(sock);
    const bound = Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]);
    bound.writeUInt16BE(upstream.localPort ?? 0, 8);
    sock.write(bound);
    await new Promise<void>((resolve) => {
      sock.once('close', () => resolve());
      upstream.once('close', () => resolve());
    });
    upstream.destroy();
    sock.destroy();
  });
  return { ...fake, url: `socks5://127.0.0.1:${fake.port}`, seen };
}

// ---- OAuth2 client-credentials token endpoint plus a bearer-protected API

export interface OAuthFakeOptions {
  /** Default "opsvorn-client". */
  clientId?: string;
  /** Default "s3cret!". */
  clientSecret?: string;
  expiresIn?: number;
  /** Require exactly this scope. */
  scope?: string;
  /** Answer 200 without an access_token. */
  omitToken?: boolean;
}

export interface OAuthFake extends Fake {
  url: string;
  tokenUrl: string;
  apiUrl: string;
  tokenRequests: Array<{ auth: 'basic' | 'body'; clientId: string; scope?: string; audience?: string }>;
  /** Tokens rejected by the API so far. */
  readonly rejected: number;
  /** Invalidates every issued token (a cached one now gets 401). */
  revokeAll(): void;
}

export async function fakeOAuth(o: OAuthFakeOptions = {}): Promise<OAuthFake> {
  const clientId = o.clientId ?? 'opsvorn-client';
  const clientSecret = o.clientSecret ?? 's3cret!';
  const valid = new Set<string>();
  const tokenRequests: OAuthFake['tokenRequests'] = [];
  let issued = 0;
  let rejected = 0;
  const server = http.createServer(async (req, res) => {
    const body = (await readBody(req)).toString('utf8');
    const json = (status: number, obj: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }).end(JSON.stringify(obj));
    };
    const u = new URL(req.url ?? '/', 'http://oauth.test');
    if (u.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(body);
      let id = form.get('client_id') ?? '';
      let secret = form.get('client_secret') ?? '';
      let auth: 'basic' | 'body' = 'body';
      const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? '');
      if (basic) {
        const [user = '', ...rest] = Buffer.from(basic[1]!, 'base64').toString('utf8').split(':');
        id = decodeURIComponent(user);
        secret = decodeURIComponent(rest.join(':'));
        auth = 'basic';
      }
      tokenRequests.push({ auth, clientId: id, ...(form.get('scope') ? { scope: form.get('scope')! } : {}), ...(form.get('audience') ? { audience: form.get('audience')! } : {}) });
      if (form.get('grant_type') !== 'client_credentials') return json(400, { error: 'unsupported_grant_type' });
      if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client', error_description: 'Client authentication failed' });
      if (o.scope && form.get('scope') !== o.scope) return json(400, { error: 'invalid_scope', error_description: `scope must be ${o.scope}` });
      if (o.omitToken) return json(200, { token_type: 'Bearer', expires_in: 3600 });
      const token = `opsvorn-token-${++issued}-${randomBytes(4).toString('hex')}`;
      valid.add(token);
      return json(200, { access_token: token, token_type: 'Bearer', expires_in: o.expiresIn ?? 3600, ...(o.scope ? { scope: o.scope } : {}) });
    }
    if (u.pathname === '/api') {
      const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '');
      if (!m || !valid.has(m[1]!)) {
        rejected++;
        return json(401, { error: 'invalid_token' }, { 'www-authenticate': 'Bearer error="invalid_token"' });
      }
      return json(200, { ok: true, token: m[1] });
    }
    return json(404, { error: 'not_found' });
  });
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}`;
  return {
    host: '127.0.0.1',
    port,
    url,
    tokenUrl: `${url}/token`,
    apiUrl: `${url}/api`,
    tokenRequests,
    get rejected() {
      return rejected;
    },
    revokeAll: () => valid.clear(),
    close: () => closeHttp(server),
  };
}
