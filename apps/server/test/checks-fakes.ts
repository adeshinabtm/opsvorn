// In-process protocol fakes for the checks tests and the checks demo seed. Each fake speaks just enough of
// its wire protocol to drive the real client through success and failure paths. Server-side framing is
// written independently of the client helpers where that matters (auth tokens, SCRAM, certificates).
import { constants as cryptoConstants, createHash, createHmac, generateKeyPairSync, pbkdf2Sync, privateDecrypt, randomBytes, sign, type KeyObject } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { boolean, integer, octets, oid, sequence, tlv } from '../src/checks/protocols/ber';
import { AMQP_HEADER, AmqpReader, KReader, KWriter, amqpFrameSize, amqpMethod, amqpTable, mqttPacket, mqttPacketSize, parsePublish } from '../src/checks/protocols/messaging';
import { opMsg, opMsgSize, parseOpMsg, type BsonValue } from '../src/checks/protocols/nosql';
import { parseScram } from '../src/checks/protocols/scram';
import { mysqlPacket, mysqlPacketSize } from '../src/checks/protocols/sql';

export interface Creds {
  key: string;
  cert: string;
}

export interface Fake {
  host: string;
  port: number;
  close(): Promise<void>;
}

const debug = (err: unknown) => {
  if (process.env.OPSVORN_FAKE_DEBUG) console.error('[fake]', err);
};

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A server-side connection with promise-based framing and in-place STARTTLS. */
export class Wire {
  sock: net.Socket;
  ended = false;
  private buf: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;

  constructor(readonly raw: net.Socket) {
    this.sock = raw;
    this.attach(raw);
  }

  private readonly onData = (d: Buffer) => {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    this.wake();
  };

  private readonly onEnd = () => {
    this.ended = true;
    this.wake();
  };

  private attach(s: net.Socket) {
    s.on('data', this.onData);
    s.on('end', this.onEnd);
    s.on('close', this.onEnd);
    s.on('error', this.onEnd);
  }

  private detach(s: net.Socket) {
    s.off('data', this.onData);
    s.off('end', this.onEnd);
    s.off('close', this.onEnd);
    s.off('error', this.onEnd);
  }

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  private wait(): Promise<void> {
    if (this.ended) return Promise.reject(new Error('Connection closed'));
    return new Promise((resolve) => (this.waiter = resolve));
  }

  /** Resolves with the next frame once `size` (called on a non-empty buffer) reports a complete one. */
  async frame(size: (b: Buffer) => number): Promise<Buffer> {
    for (;;) {
      if (this.buf.length) {
        const n = size(this.buf);
        if (n > 0 && this.buf.length >= n) {
          const out = Buffer.from(this.buf.subarray(0, n));
          this.buf = this.buf.subarray(n);
          return out;
        }
      }
      await this.wait();
    }
  }

  read(n: number): Promise<Buffer> {
    return this.frame(() => n);
  }

  async line(): Promise<string> {
    const b = await this.frame((x) => {
      const i = x.indexOf(10);
      return i < 0 ? 0 : i + 1;
    });
    return b.toString('utf8').replace(/\r?\n$/, '');
  }

  /** Waits until the peer closes, discarding anything it sends. */
  async closed(): Promise<void> {
    while (!this.ended) {
      this.buf = Buffer.alloc(0);
      await this.wait().catch(() => undefined);
    }
  }

  write(data: Buffer | string) {
    if (!this.sock.destroyed && this.sock.writable) this.sock.write(data);
  }

  end() {
    if (!this.sock.destroyed) this.sock.end();
  }

  destroy() {
    this.sock.destroy();
    if (this.raw !== this.sock) this.raw.destroy();
  }

  /** Upgrades the connection to TLS (server side). Call right after writing the go-ahead reply. */
  async startTls(creds: Creds): Promise<void> {
    const raw = this.sock;
    this.detach(raw);
    const head = this.buf;
    this.buf = Buffer.alloc(0);
    raw.pause();
    // A pipelined ClientHello already read by us is handed back so the TLS layer sees it.
    if (head.length) raw.unshift(head);
    const secure = new tls.TLSSocket(raw, { isServer: true, secureContext: tls.createSecureContext({ key: creds.key, cert: creds.cert }) });
    secure.on('error', () => undefined);
    this.sock = secure;
    this.attach(secure);
    await new Promise<void>((resolve, reject) => {
      secure.once('secure', () => resolve());
      secure.once('close', () => reject(new Error('Closed during the TLS handshake')));
    });
  }

  /** Detaches the framing layer and returns the socket plus any bytes already buffered. */
  takeover(): { sock: net.Socket; head: Buffer } {
    this.detach(this.sock);
    const head = this.buf;
    this.buf = Buffer.alloc(0);
    return { sock: this.sock, head };
  }
}

export async function serve(handler: (w: Wire) => unknown, opts: { tls?: Creds } = {}): Promise<Fake> {
  const wires = new Set<Wire>();
  const sockets = new Set<net.Socket>();
  const onSocket = (s: net.Socket) => {
    s.on('error', () => undefined);
    const w = new Wire(s);
    wires.add(w);
    void Promise.resolve()
      .then(() => handler(w))
      .catch(debug)
      .finally(() => w.end());
  };
  const server = opts.tls ? tls.createServer({ key: opts.tls.key, cert: opts.tls.cert }, onSocket) : net.createServer(onSocket);
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('error', () => undefined);
    s.on('close', () => sockets.delete(s));
  });
  server.on('tlsClientError', () => undefined);
  server.on('error', debug);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    host: '127.0.0.1',
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const w of wires) w.destroy();
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Accepts connections and never answers (for timeout tests). */
export function fakeSilent(opts: { tls?: Creds } = {}): Promise<Fake> {
  return serve((w) => w.closed(), opts);
}

/** A local port with nothing listening on it. */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// ---- Test PKI: an EC P-256 CA and leaf certificates built with the BER helpers.

export interface Pki {
  ca: Creds;
  server: Creds;
  expired: Creds;
  short: Creds;
  client: Creds;
}

const ECDSA_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));
const DAY = 86_400_000;

function pem(label: string, der: Buffer): string {
  const body = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

const utcTime = (d: Date) => tlv(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'latin1'));

const distinguishedName = (cn: string) =>
  sequence(tlv(0x31, [sequence(oid('2.5.4.10'), tlv(0x0c, Buffer.from('Opsvorn Test', 'utf8')))]), tlv(0x31, [sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))]));

function certificate(o: { cn: string; serial: number; publicKey: KeyObject; issuer: string; issuerKey: KeyObject; notBefore: number; notAfter: number; ca?: boolean }): string {
  const ext = o.ca
    ? sequence(oid('2.5.29.19'), boolean(true), octets(sequence(boolean(true))))
    : sequence(oid('2.5.29.17'), octets(sequence(tlv(0x82, Buffer.from('localhost', 'latin1')), tlv(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = sequence(
    tlv(0xa0, [integer(2)]),
    integer(o.serial),
    ECDSA_SHA256,
    distinguishedName(o.issuer),
    sequence(utcTime(new Date(o.notBefore)), utcTime(new Date(o.notAfter))),
    distinguishedName(o.cn),
    o.publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, [sequence(ext)]),
  );
  const signature = sign('sha256', tbs, o.issuerKey);
  return pem('CERTIFICATE', sequence(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))));
}

let pkiCache: Pki | undefined;

/** Memoised test PKI. Leaf certificates carry SANs for localhost and 127.0.0.1. */
export function pki(): Pki {
  if (pkiCache) return pkiCache;
  const now = Date.now();
  const ec = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const caKeys = ec();
  const keyPem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string;
  let serial = 4096;
  const leaf = (cn: string, notBefore: number, notAfter: number): Creds => {
    const keys = ec();
    return { key: keyPem(keys.privateKey), cert: certificate({ cn, serial: serial++, publicKey: keys.publicKey, issuer: 'Opsvorn Test CA', issuerKey: caKeys.privateKey, notBefore, notAfter }) };
  };
  pkiCache = {
    ca: {
      key: keyPem(caKeys.privateKey),
      cert: certificate({ cn: 'Opsvorn Test CA', serial: serial++, publicKey: caKeys.publicKey, issuer: 'Opsvorn Test CA', issuerKey: caKeys.privateKey, notBefore: now - DAY, notAfter: now + 3650 * DAY, ca: true }),
    },
    server: leaf('localhost', now - DAY, now + 200 * DAY),
    expired: leaf('localhost', now - 60 * DAY, now - 2 * DAY - 3_600_000),
    short: leaf('localhost', now - DAY, now + 2 * DAY - 3_600_000),
    client: leaf('opsvorn-client', now - DAY, now + 90 * DAY),
  };
  return pkiCache;
}

let rsaCache: { publicPem: string; privateKey: KeyObject } | undefined;
function rsaKeys() {
  if (!rsaCache) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    rsaCache = { publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string, privateKey };
  }
  return rsaCache;
}

// ---- SCRAM (RFC 5802 / 7677) server side.

export class ScramServer {
  private bare = '';
  private serverFirst = '';
  private readonly salt = randomBytes(16);

  constructor(
    private readonly hash: 'sha1' | 'sha256' | 'sha512',
    private readonly user: string,
    private readonly secret: string,
  ) {}

  /** Returns the server-first message, or null when the user name does not match. */
  first(clientFirst: string): string | null {
    this.bare = clientFirst.replace(/^[^,]*,[^,]*,/, '');
    const a = parseScram(this.bare);
    if (a.n !== this.user.replace(/=/g, '=3D').replace(/,/g, '=2C') || !a.r) return null;
    this.serverFirst = `r=${a.r}${randomBytes(12).toString('hex')},s=${this.salt.toString('base64')},i=4096`;
    return this.serverFirst;
  }

  /** Returns `v=<server signature>` when the proof is valid, else `e=invalid-proof`. */
  final(clientFinal: string): string {
    const m = /^(.*),p=([^,]+)$/.exec(clientFinal);
    if (!m || !this.serverFirst) return 'e=invalid-encoding';
    const withoutProof = m[1]!;
    const len = this.hash === 'sha1' ? 20 : this.hash === 'sha256' ? 32 : 64;
    const hmac = (key: Buffer, data: string) => createHmac(this.hash, key).update(data).digest();
    const h = (data: Buffer) => createHash(this.hash).update(data).digest();
    const salted = pbkdf2Sync(this.secret, this.salt, 4096, len, this.hash);
    const storedKey = h(hmac(salted, 'Client Key'));
    const authMessage = `${this.bare},${this.serverFirst},${withoutProof}`;
    const signature = hmac(storedKey, authMessage);
    const proof = Buffer.from(m[2]!, 'base64');
    if (proof.length !== len) return 'e=invalid-proof';
    const clientKey = Buffer.alloc(len);
    for (let i = 0; i < len; i++) clientKey[i] = proof[i]! ^ signature[i]!;
    if (!h(clientKey).equals(storedKey)) return 'e=invalid-proof';
    return `v=${hmac(hmac(salted, 'Server Key'), authMessage).toString('base64')}`;
  }
}

// ---- small encoders

const be32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const be16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const ube32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const le16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const le32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const cstr = (s: string) => Buffer.from(`${s}\0`, 'utf8');
const sha1 = (...parts: Buffer[]) => createHash('sha1').update(Buffer.concat(parts)).digest();
const sha256 = (...parts: Buffer[]) => createHash('sha256').update(Buffer.concat(parts)).digest();
const xor = (a: Buffer, b: Buffer) => {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i % b.length]!;
  return out;
};

// ---- PostgreSQL

export interface PgFakeOptions {
  /** Require this password (cleartext auth). */
  password?: string;
  /** Accept SSLRequest and upgrade to TLS. */
  ssl?: boolean;
  standby?: boolean;
  version?: string;
  /** Value returned by any query (int4 when numeric, else text). */
  value?: string;
  queryDelayMs?: number;
}

function pgMsg(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

const pgError = (code: string, message: string, severity = 'ERROR') =>
  pgMsg('E', Buffer.from('S'), cstr(severity), Buffer.from('V'), cstr(severity), Buffer.from('C'), cstr(code), Buffer.from('M'), cstr(message), Buffer.from([0]));

export function fakePostgres(o: PgFakeOptions = {}): Promise<Fake> {
  return serve(async (w) => {
    let startup: Buffer;
    for (;;) {
      startup = await w.frame((b) => (b.length >= 4 ? b.readInt32BE(0) : 0));
      const code = startup.readInt32BE(4);
      if (code === 80877103) {
        if (o.ssl) {
          w.write('S');
          await w.startTls(pki().server);
        } else w.write('N');
        continue;
      }
      if (code !== 196608) return;
      break;
    }
    const kv = startup.subarray(8).toString('utf8').split('\0');
    const params: Record<string, string> = {};
    for (let i = 0; i + 1 < kv.length; i += 2) if (kv[i]) params[kv[i]!] = kv[i + 1]!;
    const next = () => w.frame((b) => (b.length >= 5 ? 1 + b.readInt32BE(1) : 0));
    if (o.password !== undefined) {
      w.write(pgMsg('R', be32(3)));
      const msg = await next();
      const given = msg.subarray(5, msg.length - 1).toString('utf8');
      if (msg[0] !== 0x70 || given !== o.password) {
        w.write(pgError('28P01', `password authentication failed for user "${params.user ?? ''}"`, 'FATAL'));
        return;
      }
    }
    w.write(pgMsg('R', be32(0)));
    const status: Array<[string, string]> = [
      ['server_version', o.version ?? '16.2'],
      ['in_hot_standby', o.standby ? 'on' : 'off'],
      ['server_encoding', 'UTF8'],
      ['client_encoding', 'UTF8'],
      ['DateStyle', 'ISO, MDY'],
      ['integer_datetimes', 'on'],
      ['standard_conforming_strings', 'on'],
    ];
    for (const [k, v] of status) w.write(pgMsg('S', cstr(k), cstr(v)));
    w.write(pgMsg('K', be32(4242), be32(1717)));
    w.write(pgMsg('Z', Buffer.from('I')));
    for (;;) {
      const msg = await next();
      const type = String.fromCharCode(msg[0]!);
      if (type === 'X') return;
      if (type !== 'Q') continue;
      const sql = msg.subarray(5, msg.length - 1).toString('utf8');
      if (o.queryDelayMs) await delay(o.queryDelayMs);
      if (/\bnope\b/i.test(sql)) {
        w.write(pgError('42P01', 'relation "nope" does not exist'));
        w.write(pgMsg('Z', Buffer.from('I')));
        continue;
      }
      const value = Buffer.from(o.value ?? '1', 'utf8');
      const numeric = /^-?\d+$/.test(o.value ?? '1');
      const field = Buffer.concat([cstr('?column?'), be32(0), be16(0), be32(numeric ? 23 : 25), Buffer.from(numeric ? [0, 4] : [0xff, 0xff]), be32(-1), be16(0)]);
      w.write(pgMsg('T', be16(1), field));
      w.write(pgMsg('D', be16(1), be32(value.length), value));
      w.write(pgMsg('C', cstr('SELECT 1')));
      w.write(pgMsg('Z', Buffer.from('I')));
    }
  });
}

// ---- MySQL / MariaDB

type MyPlugin = 'mysql_native_password' | 'caching_sha2_password' | 'mysql_clear_password';

export interface MysqlFakeOptions {
  user?: string;
  password?: string;
  /** Plugin announced in the handshake (default caching_sha2_password). */
  plugin?: MyPlugin;
  /** Send an AuthSwitchRequest to this plugin when the client used another one. */
  switchTo?: MyPlugin;
  /** caching_sha2 fast path (default true); false forces full authentication. */
  fastAuth?: boolean;
  tls?: boolean;
  version?: string;
  value?: string;
}

function lenenc(b: Buffer, off: number): [value: number, next: number] {
  const first = b[off]!;
  if (first < 0xfb) return [first, off + 1];
  if (first === 0xfc) return [b.readUInt16LE(off + 1), off + 3];
  if (first === 0xfd) return [b.readUIntLE(off + 1, 3), off + 4];
  return [Number(b.readBigUInt64LE(off + 1)), off + 9];
}

const lenencStr = (s: string) => {
  const b = Buffer.from(s, 'utf8');
  if (b.length >= 0xfb) throw new Error('fake: string too long');
  return Buffer.concat([Buffer.from([b.length]), b]);
};

const scrambleBytes = () => Buffer.from(randomBytes(20).map((x) => 33 + (x % 90)));

function verifyNative(token: Buffer, scramble: Buffer, password: string): boolean {
  if (!password) return token.length === 0;
  if (token.length !== 20) return false;
  const stage2 = sha1(sha1(Buffer.from(password, 'utf8')));
  const stage1 = xor(token, sha1(scramble, stage2));
  return sha1(stage1).equals(stage2);
}

function verifySha2(token: Buffer, scramble: Buffer, password: string): boolean {
  if (!password) return token.length === 0;
  if (token.length !== 32) return false;
  const stage2 = sha256(sha256(Buffer.from(password, 'utf8')));
  const stage1 = xor(token, sha256(stage2, scramble));
  return sha256(stage1).equals(stage2);
}

export function fakeMysql(o: MysqlFakeOptions = {}): Promise<Fake> {
  const wantUser = o.user ?? 'root';
  const wantPassword = o.password ?? '';
  return serve(async (w) => {
    let seq = 0;
    let secured = false;
    const send = (payload: Buffer) => {
      seq = (seq + 1) & 0xff;
      w.write(mysqlPacket(seq, payload));
    };
    const recv = async () => {
      const pkt = await w.frame(mysqlPacketSize);
      seq = pkt[3]!;
      return pkt.subarray(4);
    };
    const ok = () => send(Buffer.from([0, 0, 0, 2, 0, 0, 0]));
    const err = (code: number, state: string, message: string) => send(Buffer.concat([Buffer.from([0xff]), le16(code), Buffer.from(`#${state}`, 'latin1'), Buffer.from(message, 'utf8')]));

    const plugin = o.plugin ?? 'caching_sha2_password';
    let scramble = scrambleBytes();
    const caps = 0x1 | 0x4 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x20000 | 0x80000 | 0x200000 | (o.tls ? 0x800 : 0);
    const handshake = Buffer.concat([
      Buffer.from([10]),
      cstr(o.version ?? '8.0.36'),
      le32(42),
      scramble.subarray(0, 8),
      Buffer.from([0]),
      le16(caps & 0xffff),
      Buffer.from([0xff]),
      le16(2),
      le16(caps >>> 16),
      Buffer.from([21]),
      Buffer.alloc(10),
      scramble.subarray(8),
      Buffer.from([0]),
      cstr(plugin),
    ]);
    w.write(mysqlPacket(0, handshake));
    let p = await recv();
    if (o.tls && p.length === 32) {
      await w.startTls(pki().server);
      secured = true;
      p = await recv();
    }
    const flags = p.readUInt32LE(0);
    let off = 32;
    const userEnd = p.indexOf(0, off);
    const user = p.toString('utf8', off, userEnd);
    off = userEnd + 1;
    let token: Buffer;
    if (flags & 0x200000) {
      const [len, at] = lenenc(p, off);
      token = p.subarray(at, at + len);
      off = at + len;
    } else if (flags & 0x8000) {
      token = p.subarray(off + 1, off + 1 + p[off]!);
      off += 1 + p[off]!;
    } else {
      const end = p.indexOf(0, off);
      token = p.subarray(off, end);
      off = end + 1;
    }
    if (flags & 0x8) off = p.indexOf(0, off) + 1;
    let used: string = plugin;
    if (flags & 0x80000 && off < p.length) {
      const end = p.indexOf(0, off);
      used = p.toString('utf8', off, end < 0 ? p.length : end) || plugin;
    }
    if (o.switchTo && o.switchTo !== used) {
      scramble = scrambleBytes();
      send(Buffer.concat([Buffer.from([0xfe]), cstr(o.switchTo), scramble, Buffer.from([0])]));
      token = await recv();
      used = o.switchTo;
    }
    const denied = () => err(1045, '28000', `Access denied for user '${user}'@'127.0.0.1' (using password: ${token.length ? 'YES' : 'NO'})`);
    const userOk = user === wantUser;
    const untilNul = (b: Buffer) => b.subarray(0, b.indexOf(0) < 0 ? b.length : b.indexOf(0)).toString('utf8');
    if (used === 'mysql_native_password') {
      if (!userOk || !verifyNative(token, scramble, wantPassword)) return denied();
    } else if (used === 'mysql_clear_password') {
      if (!userOk || untilNul(token) !== wantPassword) return denied();
    } else if (o.fastAuth !== false && userOk && verifySha2(token, scramble, wantPassword)) {
      if (wantPassword) send(Buffer.from([0x01, 0x03]));
    } else {
      send(Buffer.from([0x01, 0x04]));
      let given: string;
      const r = await recv();
      if (secured) given = untilNul(r);
      else if (r.length === 1 && r[0] === 0x02) {
        send(Buffer.concat([Buffer.from([0x01]), Buffer.from(rsaKeys().publicPem, 'latin1')]));
        const sealed = await recv();
        const opened = privateDecrypt({ key: rsaKeys().privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, sealed);
        given = untilNul(xor(opened, scramble));
      } else given = '\0invalid';
      if (!userOk || given !== wantPassword) return denied();
    }
    ok();
    for (;;) {
      const cmd = await recv();
      if (cmd[0] === 0x01) return;
      if (cmd[0] === 0x0e) {
        ok();
        continue;
      }
      if (cmd[0] !== 0x03) {
        err(1047, '08S01', 'Unknown command');
        continue;
      }
      const sql = cmd.subarray(1).toString('utf8');
      if (/\bnope\b/i.test(sql)) {
        err(1146, '42S02', "Table 'app.nope' doesn't exist");
        continue;
      }
      const name = sql.replace(/^\s*select\s+/i, '').slice(0, 60) || 'value';
      const eof = Buffer.from([0xfe, 0, 0, 2, 0]);
      send(Buffer.from([1]));
      send(Buffer.concat([lenencStr('def'), lenencStr(''), lenencStr(''), lenencStr(''), lenencStr(name), lenencStr(name), Buffer.from([0x0c]), le16(63), le32(21), Buffer.from([8]), le16(0x81), Buffer.from([0]), Buffer.alloc(2)]));
      send(eof);
      send(lenencStr(o.value ?? '1'));
      send(eof);
    }
  });
}

// ---- SQL Server (TDS pre-login only)

export interface MssqlFakeOptions {
  /** 0 off, 1 on (default), 2 not supported, 3 required. */
  encryption?: number;
  noVersion?: boolean;
}

export function fakeMssql(o: MssqlFakeOptions = {}): Promise<Fake> {
  return serve(async (w) => {
    await w.frame((b) => (b.length >= 4 ? b.readUInt16BE(2) : 0));
    const options: Array<[number, Buffer]> = [];
    if (!o.noVersion) options.push([0, Buffer.from([16, 0, 0x03, 0xe8, 0, 0])]);
    options.push([1, Buffer.from([o.encryption ?? 1])], [2, Buffer.from('MSSQLSERVER\0', 'latin1')], [3, Buffer.alloc(0)], [4, Buffer.from([0])]);
    const heads: Buffer[] = [];
    const data: Buffer[] = [];
    let at = options.length * 5 + 1;
    for (const [token, value] of options) {
      heads.push(Buffer.concat([Buffer.from([token]), be16(at), be16(value.length)]));
      data.push(value);
      at += value.length;
    }
    const payload = Buffer.concat([...heads, Buffer.from([0xff]), ...data]);
    const packet = (status: number, id: number, body: Buffer) => Buffer.concat([Buffer.from([0x04, status]), be16(body.length + 8), Buffer.from([0, 0, id, 0]), body]);
    const half = Math.floor(payload.length / 2);
    // Two packets so the client has to reassemble the message.
    w.write(packet(0x00, 1, payload.subarray(0, half)));
    await delay(5);
    w.write(packet(0x01, 2, payload.subarray(half)));
    await w.closed();
  });
}

// ---- Redis (RESP2)

export interface RedisFakeOptions {
  password?: string;
  /** ACL user; AUTH must name it when set. */
  user?: string;
  version?: string;
  role?: 'master' | 'slave';
  linkDown?: boolean;
  loading?: boolean;
  keys?: Record<string, string | string[]>;
}

async function readCommand(w: Wire): Promise<string[]> {
  const head = await w.line();
  if (!head.startsWith('*')) return head.trim().split(/\s+/);
  const n = Number(head.slice(1));
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const len = Number((await w.line()).slice(1));
    out.push((await w.read(len + 2)).subarray(0, len).toString('utf8'));
  }
  return out;
}

const bulk = (s: string | null) => (s === null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`);

export function fakeRedis(o: RedisFakeOptions = {}): Promise<Fake> {
  const keys = o.keys ?? {};
  return serve(async (w) => {
    let authed = o.password === undefined;
    for (;;) {
      const [cmd = '', ...args] = await readCommand(w);
      const verb = cmd.toUpperCase();
      if (verb === 'QUIT') {
        w.write('+OK\r\n');
        return;
      }
      if (verb === 'AUTH') {
        const [user, pass] = args.length >= 2 ? [args[0]!, args[1]!] : ['default', args[0] ?? ''];
        if (o.password !== undefined && pass === o.password && user === (o.user ?? 'default')) {
          authed = true;
          w.write('+OK\r\n');
        } else if (o.password === undefined) w.write('-ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?\r\n');
        else w.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n');
        continue;
      }
      if (!authed) {
        w.write('-NOAUTH Authentication required.\r\n');
        continue;
      }
      switch (verb) {
        case 'PING':
          w.write('+PONG\r\n');
          break;
        case 'SELECT':
          w.write(Number(args[0]) < 16 ? '+OK\r\n' : '-ERR DB index is out of range\r\n');
          break;
        case 'INFO': {
          const role = o.role ?? 'master';
          const info = [
            '# Server',
            `redis_version:${o.version ?? '7.2.4'}`,
            'redis_mode:standalone',
            'uptime_in_seconds:86400',
            '',
            '# Clients',
            'connected_clients:3',
            '',
            '# Memory',
            'used_memory:1258291',
            'used_memory_human:1.20M',
            '',
            '# Persistence',
            `loading:${o.loading ? 1 : 0}`,
            '',
            '# Replication',
            `role:${role}`,
            ...(role === 'slave' ? ['master_host:10.0.0.1', `master_link_status:${o.linkDown ? 'down' : 'up'}`] : ['connected_slaves:0']),
            '',
          ].join('\r\n');
          w.write(bulk(info));
          break;
        }
        case 'GET': {
          const v = keys[args[0] ?? ''];
          if (Array.isArray(v)) w.write('-WRONGTYPE Operation against a key holding the wrong kind of value\r\n');
          else w.write(bulk(v ?? null));
          break;
        }
        case 'TYPE': {
          const v = keys[args[0] ?? ''];
          w.write(`+${v === undefined ? 'none' : Array.isArray(v) ? 'list' : 'string'}\r\n`);
          break;
        }
        case 'LLEN': {
          const v = keys[args[0] ?? ''];
          w.write(`:${Array.isArray(v) ? v.length : 0}\r\n`);
          break;
        }
        default:
          w.write(`-ERR unknown command '${cmd}'\r\n`);
      }
    }
  });
}

// ---- MongoDB (OP_MSG)

export interface MongoFakeOptions {
  user?: string;
  password?: string;
  /** Mechanisms the server advertises (default both SCRAM variants). */
  mechanisms?: string[];
  setName?: string;
  secondary?: boolean;
  /** Reject `hello` like servers older than 4.4.2, forcing the isMaster fallback. */
  noHello?: boolean;
  version?: string;
}

export function fakeMongo(o: MongoFakeOptions = {}): Promise<Fake> {
  const hello = (): Record<string, BsonValue> => ({
    helloOk: true,
    isWritablePrimary: !o.secondary,
    ...(o.secondary ? { secondary: true } : {}),
    ...(o.setName ? { setName: o.setName, hosts: ['mongo-a:27017', 'mongo-b:27017'], primary: 'mongo-a:27017' } : {}),
    maxBsonObjectSize: 16777216,
    maxWireVersion: 21,
    minWireVersion: 0,
    ...(o.user ? { saslSupportedMechs: o.mechanisms ?? ['SCRAM-SHA-256', 'SCRAM-SHA-1'] } : {}),
    ok: 1,
  });
  const authFailed: Record<string, BsonValue> = { ok: 0, errmsg: 'Authentication failed.', code: 18, codeName: 'AuthenticationFailed' };
  return serve(async (w) => {
    let scram: ScramServer | undefined;
    for (;;) {
      const frame = await w.frame(opMsgSize);
      const requestId = frame.readInt32LE(4);
      const doc = parseOpMsg(frame).doc;
      const cmd = Object.keys(doc)[0] ?? '';
      let reply: Record<string, BsonValue>;
      switch (cmd) {
        case 'hello':
          reply = o.noHello ? { ok: 0, errmsg: "no such command: 'hello'", code: 59, codeName: 'CommandNotFound' } : hello();
          break;
        case 'isMaster':
        case 'ismaster': {
          const { isWritablePrimary, ...rest } = hello();
          reply = { ismaster: isWritablePrimary ?? false, ...rest };
          break;
        }
        case 'saslStart': {
          const mechanism = String(doc.mechanism);
          const hash = mechanism === 'SCRAM-SHA-1' ? 'sha1' : 'sha256';
          const secret = hash === 'sha1' ? createHash('md5').update(`${o.user ?? ''}:mongo:${o.password ?? ''}`).digest('hex') : (o.password ?? '');
          scram = new ScramServer(hash, o.user ?? '', secret);
          const first = o.user ? scram.first(Buffer.from(doc.payload as Buffer).toString('utf8')) : null;
          reply = first ? { conversationId: 1, done: false, payload: Buffer.from(first, 'utf8'), ok: 1 } : authFailed;
          break;
        }
        case 'saslContinue': {
          const fin = scram ? scram.final(Buffer.from(doc.payload as Buffer).toString('utf8')) : 'e=no-conversation';
          reply = fin.startsWith('v=') ? { conversationId: 1, done: true, payload: Buffer.from(fin, 'utf8'), ok: 1 } : authFailed;
          break;
        }
        case 'buildInfo':
        case 'buildinfo':
          reply = { version: o.version ?? '7.0.5', gitVersion: 'fake', ok: 1 };
          break;
        case 'ping':
        case 'endSessions':
          reply = { ok: 1 };
          break;
        default:
          reply = { ok: 0, errmsg: `no such command: '${cmd}'`, code: 59, codeName: 'CommandNotFound' };
      }
      const out = opMsg(0, reply);
      out.writeInt32LE(requestId, 8);
      w.write(out);
    }
  });
}

// ---- Kafka

export interface KafkaFakeTopic {
  partitions: number;
  leaderless?: number[];
  /** Number of partitions (from 0) whose ISR is smaller than the replica set. */
  underReplicated?: number;
  /** Topic-level error code (e.g. 29 TOPIC_AUTHORIZATION_FAILED). */
  error?: number;
}

export interface KafkaFakeOptions {
  sasl?: { mechanism: 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512'; user: string; password: string };
  topics?: Record<string, KafkaFakeTopic>;
  brokers?: number;
}

export async function fakeKafka(o: KafkaFakeOptions = {}): Promise<Fake> {
  const topics = o.topics ?? { orders: { partitions: 3 }, payments: { partitions: 6 }, __consumer_offsets: { partitions: 2 } };
  let port = 0;
  const fake = await serve(async (w) => {
    let authed = !o.sasl;
    let mechanism = '';
    let scram: ScramServer | undefined;
    for (;;) {
      const frame = await w.frame((b) => (b.length >= 4 ? 4 + b.readInt32BE(0) : 0));
      const r = new KReader(frame.subarray(4));
      const apiKey = r.i16();
      const version = r.i16();
      const correlation = r.i32();
      r.str();
      const reply = (body: Buffer) => w.write(Buffer.concat([be32(body.length + 4), be32(correlation), body]));
      if (apiKey === 18) {
        const apis: Array<[number, number, number]> = [
          [3, 0, 8],
          [17, 0, 1],
          [18, 0, 3],
          [36, 0, 2],
        ];
        reply(new KWriter().i16(0).array(apis, (x, [k, lo, hi]) => x.i16(k).i16(lo).i16(hi)).build());
        continue;
      }
      if (apiKey === 17) {
        mechanism = r.str() ?? '';
        const enabled = o.sasl ? [o.sasl.mechanism] : [];
        reply(new KWriter().i16(enabled.includes(mechanism as 'PLAIN') ? 0 : 33).array(enabled, (x, m) => x.str(m)).build());
        continue;
      }
      if (apiKey === 36) {
        const bytes = r.bytes() ?? Buffer.alloc(0);
        const answer = (code: number, message: string | null, data: Buffer) => {
          const out = new KWriter().i16(code).str(message).bytes(data);
          if (version >= 1) out.i32(0).i32(0);
          reply(out.build());
        };
        const rejected = `Authentication failed during authentication due to invalid credentials with SASL mechanism ${mechanism}`;
        if (!o.sasl) answer(34, 'Unexpected SASL request', Buffer.alloc(0));
        else if (mechanism === 'PLAIN') {
          const [, user, pass] = bytes.toString('utf8').split('\0');
          authed = user === o.sasl.user && pass === o.sasl.password;
          answer(authed ? 0 : 58, authed ? null : 'Authentication failed: Invalid username or password', Buffer.alloc(0));
        } else if (!scram) {
          scram = new ScramServer(mechanism === 'SCRAM-SHA-512' ? 'sha512' : 'sha256', o.sasl.user, o.sasl.password);
          const first = scram.first(bytes.toString('utf8'));
          if (first) answer(0, null, Buffer.from(first, 'utf8'));
          else answer(58, rejected, Buffer.alloc(0));
        } else {
          const fin = scram.final(bytes.toString('utf8'));
          authed = fin.startsWith('v=');
          answer(authed ? 0 : 58, authed ? null : rejected, authed ? Buffer.from(fin, 'utf8') : Buffer.alloc(0));
        }
        continue;
      }
      // Brokers drop unauthenticated connections that skip SASL.
      if (!authed) return;
      if (apiKey !== 3) return;
      const count = r.i32();
      const requested: string[] | null = count < 0 ? null : Array.from({ length: count }, () => r.str() ?? '');
      const brokers = Array.from({ length: o.brokers ?? 3 }, (_, i) => ({ id: i + 1, host: '127.0.0.1', port }));
      const names = requested ?? Object.keys(topics);
      const out = new KWriter();
      if (version >= 3) out.i32(0);
      out.array(brokers, (x, b) => {
        x.i32(b.id).str(b.host).i32(b.port);
        if (version >= 1) x.str(null);
      });
      if (version >= 2) out.str('opsvorn-fake-cluster');
      if (version >= 1) out.i32(1);
      out.array(names, (x, name) => {
        const t = topics[name];
        x.i16(t ? (t.error ?? 0) : 3).str(name);
        if (version >= 1) x.bool(name.startsWith('__'));
        const ids = t && !t.error ? Array.from({ length: t.partitions }, (_, i) => i) : [];
        x.array(ids, (y, id) => {
          const leader = t!.leaderless?.includes(id) ? -1 : (id % brokers.length) + 1;
          const replicas = brokers.slice(0, Math.min(3, brokers.length)).map((b) => b.id);
          const isr = id < (t!.underReplicated ?? 0) ? replicas.slice(0, 1) : replicas;
          y.i16(leader < 0 ? 5 : 0).i32(id).i32(leader);
          if (version >= 7) y.i32(0);
          y.array(replicas, (z, n) => z.i32(n)).array(isr, (z, n) => z.i32(n));
          if (version >= 5) y.array([] as number[], (z, n) => z.i32(n));
        });
        if (version >= 8) x.i32(-2147483648);
      });
      if (version >= 8) out.i32(-2147483648);
      reply(out.build());
    }
  });
  port = fake.port;
  return fake;
}

// ---- RabbitMQ (AMQP 0-9-1)

export interface AmqpFakeOptions {
  user?: string;
  password?: string;
  vhosts?: string[];
  queues?: Record<string, { messages: number; consumers: number }>;
}

const shortstr = (s: string) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([b.length]), b]);
};
const longstr = (s: string) => {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([ube32(b.length), b]);
};

export function fakeRabbit(o: AmqpFakeOptions = {}): Promise<Fake> {
  return serve(async (w) => {
    const header = await w.read(8);
    if (!header.equals(AMQP_HEADER)) {
      w.write(AMQP_HEADER);
      return;
    }
    const method = (channel: number, cls: number, m: number, args: Buffer) => w.write(amqpMethod(channel, cls, m, args));
    const next = async () => {
      for (;;) {
        const f = await w.frame(amqpFrameSize);
        if (f[0] !== 1) continue;
        const r = new AmqpReader(f.subarray(7, f.length - 1));
        return { channel: f.readUInt16BE(1), cls: r.u16(), m: r.u16(), r };
      }
    };
    method(
      0,
      10,
      10,
      Buffer.concat([
        Buffer.from([0, 9]),
        amqpTable({ product: 'RabbitMQ', version: '3.13.0', cluster_name: 'rabbit@fake', platform: 'Erlang/OTP 26.2', capabilities: { publisher_confirms: true, authentication_failure_close: true } }),
        longstr('PLAIN AMQPLAIN'),
        longstr('en_US'),
      ]),
    );
    const startOk = await next();
    startOk.r.table();
    startOk.r.shortstr();
    const [, user, pass] = startOk.r.longstr().toString('utf8').split('\0');
    if (user !== (o.user ?? 'guest') || pass !== (o.password ?? 'guest')) {
      w.destroy();
      return;
    }
    method(0, 10, 30, Buffer.concat([be16(2047), ube32(131072), be16(60)]));
    await next();
    const open = await next();
    const vhost = open.r.shortstr();
    if (!(o.vhosts ?? ['/']).includes(vhost)) {
      method(0, 10, 50, Buffer.concat([be16(530), shortstr(`NOT_ALLOWED - vhost ${vhost} not found`), be16(10), be16(40)]));
      await next().catch(() => undefined);
      return;
    }
    method(0, 10, 41, shortstr(''));
    for (;;) {
      const f = await next();
      if (f.cls === 20 && f.m === 10) method(f.channel, 20, 11, ube32(0));
      else if (f.cls === 50 && f.m === 10) {
        f.r.u16();
        const name = f.r.shortstr();
        const q = o.queues?.[name];
        if (q) method(f.channel, 50, 11, Buffer.concat([shortstr(name), ube32(q.messages), ube32(q.consumers)]));
        else method(f.channel, 20, 40, Buffer.concat([be16(404), shortstr(`NOT_FOUND - no queue '${name}' in vhost '${vhost}'`), be16(50), be16(10)]));
      } else if (f.cls === 10 && f.m === 50) {
        method(0, 10, 51, Buffer.alloc(0));
        return;
      }
    }
  });
}

// ---- MQTT 3.1.1

export interface MqttFakeOptions {
  user?: string;
  password?: string;
  /** Topic filters whose SUBSCRIBE is refused (SUBACK 0x80). */
  deny?: string[];
  /** Retained messages delivered right after a matching SUBSCRIBE. */
  retained?: Record<string, string>;
  /** Echo PUBLISH packets back to matching subscriptions (default true). */
  echo?: boolean;
}

export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

const mqttStr = (s: string | Buffer) => {
  const b = typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
  return Buffer.concat([be16(b.length), b]);
};

export function fakeMqtt(o: MqttFakeOptions = {}): Promise<Fake> {
  return serve(async (w) => {
    const next = () => w.frame(mqttPacketSize);
    const connect = await next();
    if (connect[0]! >> 4 !== 1) return;
    let i = 1;
    while (connect[i]! & 0x80) i++;
    i++;
    i += 2 + connect.readUInt16BE(i);
    i++;
    const flags = connect[i++]!;
    i += 2;
    const readStr = () => {
      const n = connect.readUInt16BE(i);
      const s = connect.toString('utf8', i + 2, i + 2 + n);
      i += 2 + n;
      return s;
    };
    readStr();
    if (flags & 0x04) {
      readStr();
      readStr();
    }
    const user = flags & 0x80 ? readStr() : '';
    const pass = flags & 0x40 ? readStr() : '';
    if (o.user !== undefined && (user !== o.user || pass !== (o.password ?? ''))) {
      w.write(Buffer.from([0x20, 2, 0, 4]));
      return;
    }
    w.write(Buffer.from([0x20, 2, 0, 0]));
    const subscriptions: string[] = [];
    for (;;) {
      const pkt = await next();
      const type = pkt[0]! >> 4;
      if (type === 12) w.write(Buffer.from([0xd0, 0]));
      else if (type === 14) return;
      else if (type === 8) {
        let j = 1;
        while (pkt[j]! & 0x80) j++;
        j++;
        const id = pkt.readUInt16BE(j);
        j += 2;
        const n = pkt.readUInt16BE(j);
        const filter = pkt.toString('utf8', j + 2, j + 2 + n);
        const denied = o.deny?.includes(filter) ?? false;
        w.write(Buffer.from([0x90, 3, id >> 8, id & 0xff, denied ? 0x80 : 0]));
        if (denied) continue;
        subscriptions.push(filter);
        for (const [topic, payload] of Object.entries(o.retained ?? {})) if (topicMatches(filter, topic)) w.write(mqttPacket(0x31, Buffer.concat([mqttStr(topic), Buffer.from(payload, 'utf8')])));
      } else if (type === 3) {
        const msg = parsePublish(pkt);
        if (msg.qos === 1) w.write(Buffer.from([0x40, 2, msg.id >> 8, msg.id & 0xff]));
        if (o.echo !== false && subscriptions.some((s) => topicMatches(s, msg.topic))) w.write(mqttPacket(0x30, Buffer.concat([mqttStr(msg.topic), msg.payload])));
      }
    }
  });
}
