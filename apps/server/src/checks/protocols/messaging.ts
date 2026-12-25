// Messaging: Kafka (ApiVersions, SASL, Metadata), RabbitMQ (AMQP 0-9-1) and MQTT 3.1.1.
import { randomBytes } from 'node:crypto';
import type { CheckOutcome } from '../../shared/types';
import { ScramClient } from './scram';
import { CheckError, cleanHost, fail, num, printable, runProtocol, str, type Conn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;
const MASK = '••••••••';

// ---- Kafka

export class KWriter {
  private parts: Buffer[] = [];
  i8(n: number) {
    this.parts.push(Buffer.from([n & 0xff]));
    return this;
  }
  i16(n: number) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(n);
    this.parts.push(b);
    return this;
  }
  i32(n: number) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    this.parts.push(b);
    return this;
  }
  str(s: string | null) {
    if (s === null) return this.i16(-1);
    const b = Buffer.from(s, 'utf8');
    this.i16(b.length);
    this.parts.push(b);
    return this;
  }
  bytes(b: Buffer) {
    this.i32(b.length);
    this.parts.push(b);
    return this;
  }
  bool(v: boolean) {
    return this.i8(v ? 1 : 0);
  }
  array<T>(items: T[] | null, each: (w: KWriter, item: T) => void) {
    if (items === null) return this.i32(-1);
    this.i32(items.length);
    for (const it of items) each(this, it);
    return this;
  }
  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

export class KReader {
  off = 0;
  constructor(private readonly b: Buffer) {}
  private need(n: number) {
    if (this.off + n > this.b.length) throw new CheckError('Truncated Kafka response');
  }
  i8() {
    this.need(1);
    return this.b.readInt8(this.off++);
  }
  i16() {
    this.need(2);
    const v = this.b.readInt16BE(this.off);
    this.off += 2;
    return v;
  }
  i32() {
    this.need(4);
    const v = this.b.readInt32BE(this.off);
    this.off += 4;
    return v;
  }
  i64() {
    this.need(8);
    const v = this.b.readBigInt64BE(this.off);
    this.off += 8;
    return v;
  }
  bool() {
    return this.i8() !== 0;
  }
  str(): string | null {
    const n = this.i16();
    if (n < 0) return null;
    this.need(n);
    const v = this.b.toString('utf8', this.off, this.off + n);
    this.off += n;
    return v;
  }
  bytes(): Buffer | null {
    const n = this.i32();
    if (n < 0) return null;
    this.need(n);
    const v = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  array<T>(each: (r: KReader) => T): T[] {
    const n = this.i32();
    if (n > 1_000_000) throw new CheckError('Kafka response array too large');
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(each(this));
    return out;
  }
}

const KAFKA_ERRORS: Record<number, string> = {
  3: 'UNKNOWN_TOPIC_OR_PARTITION',
  5: 'LEADER_NOT_AVAILABLE',
  6: 'NOT_LEADER_OR_FOLLOWER',
  9: 'REPLICA_NOT_AVAILABLE',
  29: 'TOPIC_AUTHORIZATION_FAILED',
  31: 'CLUSTER_AUTHORIZATION_FAILED',
  33: 'UNSUPPORTED_SASL_MECHANISM',
  34: 'ILLEGAL_SASL_STATE',
  35: 'UNSUPPORTED_VERSION',
  58: 'SASL_AUTHENTICATION_FAILED',
};
const kafkaError = (code: number) => `${KAFKA_ERRORS[code] ?? 'error'} (${code})`;

const API = { metadata: 3, saslHandshake: 17, apiVersions: 18, saslAuthenticate: 36 };

export function parseBrokers(list: string): Array<{ host: string; port: number }> {
  return list
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((hp) => {
      const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(hp.trim());
      return { host: cleanHost(m?.[1] ?? hp), port: Number(m?.[2]) || 9092 };
    });
}

export function kafkaRequest(apiKey: number, version: number, correlationId: number, body: Buffer): Buffer {
  const head = new KWriter().i16(apiKey).i16(version).i32(correlationId).str('opsvorn').build();
  const size = Buffer.alloc(4);
  size.writeInt32BE(head.length + body.length);
  return Buffer.concat([size, head, body]);
}

export function metadataRequest(version: number, topic: string | null): Buffer {
  const w = new KWriter();
  if (version < 4) w.array<string>(null, (x, t) => x.str(t));
  else w.array(topic ? [topic] : null, (x, t) => x.str(t));
  if (version >= 4) w.bool(false);
  if (version >= 8) w.bool(false).bool(false);
  return w.build();
}

export interface KafkaMetadata {
  brokers: Array<{ id: number; host: string; port: number; rack: string | null }>;
  clusterId: string | null;
  controllerId: number;
  topics: Array<{ error: number; name: string; internal: boolean; partitions: Array<{ error: number; id: number; leader: number; replicas: number[]; isr: number[]; offline: number[] }> }>;
}

export function parseMetadata(version: number, r: KReader): KafkaMetadata {
  if (version >= 3) r.i32();
  const brokers = r.array((x) => ({ id: x.i32(), host: x.str() ?? '', port: x.i32(), rack: version >= 1 ? x.str() : null }));
  const clusterId = version >= 2 ? r.str() : null;
  const controllerId = version >= 1 ? r.i32() : -1;
  const topics = r.array((x) => {
    const error = x.i16();
    const name = x.str() ?? '';
    const internal = version >= 1 ? x.bool() : false;
    const partitions = x.array((y) => {
      const p = { error: y.i16(), id: y.i32(), leader: y.i32(), replicas: [] as number[], isr: [] as number[], offline: [] as number[] };
      if (version >= 7) y.i32();
      p.replicas = y.array((z) => z.i32());
      p.isr = y.array((z) => z.i32());
      if (version >= 5) p.offline = y.array((z) => z.i32());
      return p;
    });
    if (version >= 8) x.i32();
    return { error, name, internal, partitions };
  });
  return { brokers, clusterId, controllerId, topics };
}

export function kafkaCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('kafka', c, ctx, async (p) => {
    const brokers = parseBrokers(str(c.brokers));
    if (!brokers.length) fail('At least one bootstrap broker is required');
    const useTls = c.tls === true;
    let conn: Conn | undefined;
    let lastErr: unknown;
    let at = '';
    for (const b of brokers) {
      try {
        conn = await p.connect({ host: b.host, port: b.port, tls: useTls, ignoreTls: c.ignoreTls === true });
        at = `${b.host}:${b.port}`;
        break;
      } catch (err) {
        lastErr = err;
        p.note(`· ${b.host}:${b.port} unreachable: ${(err as Error).message}`);
        if (err instanceof CheckError && /^TLS|^Timeout/.test(err.message)) throw err;
      }
    }
    if (!conn) throw lastErr instanceof Error ? lastErr : new CheckError('No broker reachable');
    p.fact('Bootstrap broker', at);
    const k = conn;
    let correlation = 0;
    const call = async (apiKey: number, version: number, body: Buffer, shown: string): Promise<KReader> => {
      const id = ++correlation;
      k.write(kafkaRequest(apiKey, version, id, body));
      p.sent(shown);
      for (;;) {
        const frame = await k.frame((b) => (b.length >= 4 ? 4 + b.readInt32BE(0) : 0));
        const r = new KReader(frame.subarray(4));
        if (r.i32() === id) return r;
      }
    };

    const av = await call(API.apiVersions, 0, Buffer.alloc(0), 'ApiVersions v0');
    const avError = av.i16();
    const versions = new Map<number, [number, number]>();
    for (const e of av.array((x) => [x.i16(), x.i16(), x.i16()] as const)) versions.set(e[0], [e[1], e[2]]);
    if (avError && !versions.size) fail(`ApiVersions failed: ${kafkaError(avError)}`);
    p.received(`ApiVersions: ${versions.size} APIs`);
    p.result.apiVersions = versions.size;
    const pick = (key: number, lo: number, hi: number): number | null => {
      const range = versions.get(key);
      if (!range) return null;
      const v = Math.min(hi, range[1]);
      return v >= Math.max(lo, range[0]) ? v : null;
    };

    const sasl = str(c.sasl, 'none');
    if (sasl !== 'none') {
      const mechanism = sasl.toUpperCase();
      const user = str(c.username);
      const password = str(c.password);
      if (!user) fail('SASL needs a username');
      const hsVersion = pick(API.saslHandshake, 1, 1);
      const authVersion = pick(API.saslAuthenticate, 0, 1);
      if (hsVersion === null || authVersion === null) fail('The broker does not support SaslHandshake v1 / SaslAuthenticate (Kafka 1.0+ required)');
      const hs = await call(API.saslHandshake, hsVersion, new KWriter().str(mechanism).build(), `SaslHandshake ${mechanism}`);
      const hsErr = hs.i16();
      const enabled = hs.array((x) => x.str() ?? '');
      p.received(`mechanisms: ${enabled.join(', ') || 'none'}`);
      if (hsErr) fail(hsErr === 33 ? `The broker does not enable ${mechanism} (enabled: ${enabled.join(', ') || 'none'})` : `SASL handshake failed: ${kafkaError(hsErr)}`);
      const authenticate = async (bytes: Buffer, shown: string): Promise<Buffer> => {
        const r = await call(API.saslAuthenticate, authVersion, new KWriter().bytes(bytes).build(), shown);
        const code = r.i16();
        const message = r.str();
        const data = r.bytes() ?? Buffer.alloc(0);
        if (code) fail(`SASL authentication failed: ${message || kafkaError(code)}`);
        p.received('SaslAuthenticate ok');
        return data;
      };
      if (mechanism === 'PLAIN') await authenticate(Buffer.from(`\0${user}\0${password}`, 'utf8'), `SaslAuthenticate PLAIN ${user} ${MASK}`);
      else {
        const scram = new ScramClient(mechanism === 'SCRAM-SHA-512' ? 'sha512' : 'sha256', user, password);
        const serverFirst = await authenticate(Buffer.from(scram.first()), `SaslAuthenticate ${mechanism} client-first (${user})`);
        const serverFinal = await authenticate(Buffer.from(scram.final(serverFirst.toString('utf8'))), `SaslAuthenticate ${mechanism} client-final`);
        scram.verify(serverFinal.toString('utf8'));
      }
      p.fact('Authenticated', `${user} via ${mechanism}`);
    }

    const topic = str(c.topic).trim() || null;
    const mdVersion = pick(API.metadata, 1, 8);
    if (mdVersion === null) fail('The broker supports no Metadata version between 1 and 8');
    const md = parseMetadata(mdVersion, await call(API.metadata, mdVersion, metadataRequest(mdVersion, topic), `Metadata v${mdVersion}${topic ? ` topic=${topic}` : ''}`));
    p.received(`${md.brokers.length} broker(s), ${md.topics.length} topic(s)`);
    p.fact('Brokers', md.brokers.map((b) => `${b.id}@${b.host}:${b.port}`).join(', '));
    p.result.brokers = md.brokers.length;
    p.fact('Controller', md.controllerId >= 0 ? md.controllerId : 'unknown', 'controllerId');
    p.fact('Cluster ID', md.clusterId);
    const userTopics = md.topics.filter((t) => !t.internal);
    if (!topic) {
      p.fact('Topics', userTopics.length, 'topics');
      p.result.partitions = userTopics.reduce((n, t) => n + t.partitions.length, 0);
      if (!md.brokers.length) fail('The cluster reports no brokers');
      return `${md.brokers.length} broker(s), ${userTopics.length} topic(s)${md.controllerId >= 0 ? `, controller ${md.controllerId}` : ''}`;
    }
    const t = md.topics.find((x) => x.name === topic);
    if (!t || t.error === 3) fail(`Topic ${topic} does not exist`);
    if (t.error === 29) fail(`Not authorized to describe topic ${topic}`);
    if (t.error) fail(`Topic ${topic}: ${kafkaError(t.error)}`);
    p.result.topics = 1;
    p.fact('Partitions', t.partitions.length, 'partitions');
    const leaderless = t.partitions.filter((x) => x.leader < 0).map((x) => x.id);
    const under = t.partitions.filter((x) => x.isr.length < x.replicas.length).length;
    const offline = t.partitions.reduce((n, x) => n + x.offline.length, 0);
    p.fact('Under-replicated', under, 'underReplicated');
    if (offline) p.fact('Offline replicas', offline);
    if (leaderless.length) fail(`Partition(s) ${leaderless.slice(0, 10).join(', ')} of ${topic} have no leader`);
    if (!t.partitions.length) fail(`Topic ${topic} has no partitions`);
    return `Topic ${topic}: ${t.partitions.length} partition(s) with leaders${under ? `, ${under} under-replicated` : ''} · ${md.brokers.length} broker(s)`;
  });
}

// ---- RabbitMQ (AMQP 0-9-1)

export const AMQP_HEADER = Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 0, 9, 1]);
export const amqpFrameSize = (b: Buffer) => (b.length >= 7 ? 8 + b.readUInt32BE(3) : 0);

export type AmqpValue = string | number | boolean | bigint | null | Buffer | Date | AmqpValue[] | { [k: string]: AmqpValue };

export class AmqpReader {
  off = 0;
  constructor(readonly b: Buffer) {}
  private need(n: number) {
    if (this.off + n > this.b.length) throw new CheckError('Truncated AMQP frame');
  }
  u8() {
    this.need(1);
    return this.b[this.off++]!;
  }
  u16() {
    this.need(2);
    const v = this.b.readUInt16BE(this.off);
    this.off += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.b.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }
  shortstr() {
    const n = this.u8();
    this.need(n);
    const v = this.b.toString('utf8', this.off, this.off + n);
    this.off += n;
    return v;
  }
  longstr() {
    const n = this.u32();
    this.need(n);
    const v = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  value(depth: number): AmqpValue {
    const t = String.fromCharCode(this.u8());
    const b = this.b;
    const at = this.off;
    const take = (n: number) => {
      this.need(n);
      this.off += n;
      return at;
    };
    switch (t) {
      case 't':
        return this.u8() !== 0;
      case 'b':
        return b.readInt8(take(1));
      case 'B':
        return b.readUInt8(take(1));
      case 's':
        return b.readInt16BE(take(2));
      case 'u':
        return b.readUInt16BE(take(2));
      case 'I':
        return b.readInt32BE(take(4));
      case 'i':
        return b.readUInt32BE(take(4));
      case 'l':
        return Number(b.readBigInt64BE(take(8)));
      case 'f':
        return b.readFloatBE(take(4));
      case 'd':
        return b.readDoubleBE(take(8));
      case 'D': {
        const scale = this.u8();
        return this.u32() / 10 ** scale;
      }
      case 'S':
        return this.longstr().toString('utf8');
      case 'x':
        return this.longstr();
      case 'T':
        return new Date(Number(b.readBigUInt64BE(take(8))) * 1000);
      case 'F':
        return this.table(depth + 1);
      case 'A': {
        const end = this.u32() + this.off;
        const out: AmqpValue[] = [];
        while (this.off < end) out.push(this.value(depth + 1));
        return out;
      }
      case 'V':
        return null;
      default:
        throw new CheckError(`Unsupported AMQP field type ${t}`);
    }
  }
  table(depth = 0): Record<string, AmqpValue> {
    if (depth > 8) throw new CheckError('AMQP table nested too deeply');
    const end = this.u32() + this.off;
    const out: Record<string, AmqpValue> = {};
    while (this.off < end) {
      const k = this.shortstr();
      out[k] = this.value(depth);
    }
    return out;
  }
}

function shortstr(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  if (b.length > 255) throw new CheckError(`"${s.slice(0, 40)}…" is too long`);
  return Buffer.concat([Buffer.from([b.length]), b]);
}

function longstr(b: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
}

export function amqpTable(t: Record<string, string | boolean | Record<string, boolean>>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(t)) {
    parts.push(shortstr(k));
    if (typeof v === 'string') parts.push(Buffer.from('S'), longstr(Buffer.from(v, 'utf8')));
    else if (typeof v === 'boolean') parts.push(Buffer.from('t'), Buffer.from([v ? 1 : 0]));
    else parts.push(Buffer.from('F'), amqpTable(v));
  }
  return longstr(Buffer.concat(parts));
}

export function amqpMethod(channel: number, classId: number, methodId: number, args: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from([classId >> 8, classId & 0xff, methodId >> 8, methodId & 0xff]), args]);
  const head = Buffer.alloc(7);
  head[0] = 1;
  head.writeUInt16BE(channel, 1);
  head.writeUInt32BE(payload.length, 3);
  return Buffer.concat([head, payload, Buffer.from([0xce])]);
}

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

const AMQP_METHODS: Record<string, string> = {
  '10.10': 'Connection.Start',
  '10.30': 'Connection.Tune',
  '10.41': 'Connection.Open-Ok',
  '10.50': 'Connection.Close',
  '10.51': 'Connection.Close-Ok',
  '20.11': 'Channel.Open-Ok',
  '20.40': 'Channel.Close',
  '50.11': 'Queue.Declare-Ok',
};

async function amqpExpect(conn: Conn, p: Probe, classId: number, methodId: number, what: string): Promise<AmqpReader> {
  for (;;) {
    let frame: Buffer;
    try {
      frame = await conn.frame((b) => {
        if (b.length >= 8 && b.subarray(0, 4).equals(AMQP_HEADER.subarray(0, 4))) return 8;
        return amqpFrameSize(b);
      });
    } catch (err) {
      if (err instanceof CheckError && err.message.startsWith('Connection closed') && what === 'Connection.Tune') fail('The broker closed the connection during login (wrong credentials?)');
      throw err;
    }
    if (frame.subarray(0, 4).toString('latin1') === 'AMQP') fail(`The broker only speaks AMQP ${frame[5]}-${frame[6]}-${frame[7]}`);
    if (frame[frame.length - 1] !== 0xce) fail('Malformed AMQP frame (is this an AMQP broker?)');
    if (frame[0] === 8) continue;
    if (frame[0] !== 1) continue;
    const r = new AmqpReader(frame.subarray(7, frame.length - 1));
    const cls = r.u16();
    const method = r.u16();
    const name = AMQP_METHODS[`${cls}.${method}`] ?? `method ${cls}.${method}`;
    if ((cls === 10 && method === 50) || (cls === 20 && method === 40)) {
      const code = r.u16();
      const text = r.shortstr();
      p.received(`${name} ${code} ${text}`);
      if (cls === 10) conn.write(amqpMethod(0, 10, 51, Buffer.alloc(0)));
      fail(`${code} ${text}`);
    }
    if (cls === 10 && (method === 60 || method === 61)) continue;
    if (cls === classId && method === methodId) {
      p.received(name);
      return r;
    }
  }
}

export function rabbitmqCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('rabbitmq', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const useTls = c.tls === true;
    const conn = await p.connect({ host, port: num(c.port) ?? (useTls ? 5671 : 5672), tls: useTls, ignoreTls: c.ignoreTls === true });
    conn.write(AMQP_HEADER);
    p.sent('AMQP 0-9-1 protocol header');
    const start = await amqpExpect(conn, p, 10, 10, 'Connection.Start');
    start.u8();
    start.u8();
    const props = start.table();
    const mechanisms = start.longstr().toString('utf8').split(' ');
    const product = typeof props.product === 'string' ? props.product : 'AMQP broker';
    const version = typeof props.version === 'string' ? props.version : undefined;
    p.fact('Broker', `${product}${version ? ` ${version}` : ''}`);
    p.result.product = product;
    p.result.version = version ?? null;
    p.fact('Cluster', typeof props.cluster_name === 'string' ? props.cluster_name : undefined, 'clusterName');
    if (!mechanisms.includes('PLAIN')) fail(`The broker does not offer PLAIN authentication (offers ${mechanisms.join(', ')})`);
    const user = str(c.username, 'guest');
    const password = c.username || c.password ? str(c.password) : 'guest';
    conn.write(
      amqpMethod(
        0,
        10,
        11,
        Buffer.concat([
          amqpTable({ product: 'Opsvorn', platform: 'Node.js', information: 'Opsvorn monitoring check', capabilities: { authentication_failure_close: true, 'connection.blocked': true } }),
          shortstr('PLAIN'),
          longstr(Buffer.from(`\0${user}\0${password}`, 'utf8')),
          shortstr('en_US'),
        ]),
      ),
    );
    p.sent(`Connection.Start-Ok PLAIN ${user} ${MASK}`);
    const tune = await amqpExpect(conn, p, 10, 30, 'Connection.Tune');
    const channelMax = tune.u16();
    const frameMax = tune.u32();
    conn.write(amqpMethod(0, 10, 31, Buffer.concat([u16(channelMax), u32(frameMax), u16(0)])));
    p.sent('Connection.Tune-Ok');
    const vhost = str(c.vhost, '/');
    conn.write(amqpMethod(0, 10, 40, Buffer.concat([shortstr(vhost), shortstr(''), Buffer.from([0])])));
    p.sent(`Connection.Open vhost=${vhost}`);
    await amqpExpect(conn, p, 10, 41, 'Connection.Open-Ok');
    p.fact('Virtual host', vhost);

    const queue = str(c.queue).trim();
    let summary = `${product}${version ? ` ${version}` : ''}, vhost ${vhost} open`;
    if (queue) {
      conn.write(amqpMethod(1, 20, 10, shortstr('')));
      p.sent('Channel.Open 1');
      await amqpExpect(conn, p, 20, 11, 'Channel.Open-Ok');
      conn.write(amqpMethod(1, 50, 10, Buffer.concat([u16(0), shortstr(queue), Buffer.from([0x01]), u32(0)])));
      p.sent(`Queue.Declare ${queue} (passive)`);
      let ok: AmqpReader;
      try {
        ok = await amqpExpect(conn, p, 50, 11, 'Queue.Declare-Ok');
      } catch (err) {
        if (err instanceof CheckError && err.message.startsWith('404')) fail(`Queue ${queue} does not exist in vhost ${vhost}`);
        throw err;
      }
      ok.shortstr();
      const messages = ok.u32();
      const consumers = ok.u32();
      p.fact('Ready messages', messages, 'messages');
      p.fact('Consumers', consumers, 'consumers');
      const max = num(c.maxMessages);
      if (max !== undefined && messages > max) fail(`Queue ${queue} has ${messages} ready messages (max ${max})`);
      summary = `Queue ${queue}: ${messages} ready, ${consumers} consumer(s)`;
    }
    try {
      conn.write(amqpMethod(0, 10, 50, Buffer.concat([u16(200), shortstr('Goodbye'), u16(0), u16(0)])));
      p.sent('Connection.Close');
    } catch {
      // closed
    }
    return summary;
  });
}

// ---- MQTT 3.1.1

export function mqttLength(n: number): Buffer {
  const out: number[] = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0 && out.length < 4);
  return Buffer.from(out);
}

/** Full packet size once the fixed header is buffered, else 0. */
export function mqttPacketSize(b: Buffer): number {
  let mult = 1;
  let len = 0;
  for (let i = 1; i < Math.min(b.length, 5); i++) {
    len += (b[i]! & 0x7f) * mult;
    if (!(b[i]! & 0x80)) return 1 + i + len;
    mult *= 128;
  }
  if (b.length >= 5) throw new CheckError('Malformed MQTT packet length');
  return 0;
}

const mqttStr = (s: string | Buffer) => {
  const b = typeof s === 'string' ? Buffer.from(s, 'utf8') : s;
  return Buffer.concat([u16(b.length), b]);
};

export function mqttPacket(first: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([first]), mqttLength(body.length), body]);
}

export function mqttConnect(clientId: string, username: string, password: string, keepAlive = 60): Buffer {
  let flags = 0x02;
  if (username) flags |= 0x80;
  if (password) flags |= 0x40;
  return mqttPacket(
    0x10,
    Buffer.concat([mqttStr('MQTT'), Buffer.from([4, flags]), u16(keepAlive), mqttStr(clientId), username ? mqttStr(username) : Buffer.alloc(0), password ? mqttStr(password) : Buffer.alloc(0)]),
  );
}

const CONNACK_CODES = ['accepted', 'unacceptable protocol version', 'client identifier rejected', 'server unavailable', 'bad user name or password', 'not authorized'];

export function parsePublish(pkt: Buffer): { topic: string; payload: Buffer; qos: number; id: number } {
  const qos = (pkt[0]! >> 1) & 3;
  let i = 1;
  while (pkt[i]! & 0x80) i++;
  i++;
  const tlen = pkt.readUInt16BE(i);
  const topic = pkt.toString('utf8', i + 2, i + 2 + tlen);
  i += 2 + tlen;
  let id = 0;
  if (qos > 0) {
    id = pkt.readUInt16BE(i);
    i += 2;
  }
  return { topic, payload: pkt.subarray(i), qos, id };
}

export function mqttCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('mqtt', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const useTls = c.tls === true;
    const conn = await p.connect({ host, port: num(c.port) ?? (useTls ? 8883 : 1883), tls: useTls, ignoreTls: c.ignoreTls === true });
    const clientId = str(c.clientId).trim() || `opsvorn-${randomBytes(6).toString('hex')}`;
    const username = str(c.username);
    const password = str(c.password);
    conn.write(mqttConnect(clientId, username, password));
    p.sent(`CONNECT client=${clientId}${username ? ` user=${username}` : ''}${password ? ` ${MASK}` : ''}`);
    const next = () => conn.frame(mqttPacketSize);
    const ack = await next();
    if (ack[0] !== 0x20 || ack.length < 4) fail(`Expected CONNACK, got packet type ${(ack[0]! >> 4).toString()} (is this an MQTT broker?)`);
    const code = ack[3]!;
    const sessionPresent = (ack[2]! & 1) === 1;
    p.received(`CONNACK ${CONNACK_CODES[code] ?? `code ${code}`}`);
    p.result.sessionPresent = sessionPresent;
    if (code !== 0) fail(`Connection refused: ${CONNACK_CODES[code] ?? `return code ${code}`}`);

    const topic = str(c.topic).trim();
    const expect = str(c.expect);
    const publish = str(c.publish);
    let messages = 0;
    let summary = `Connected as ${clientId}`;
    if (!topic) {
      conn.write(Buffer.from([0xc0, 0x00]));
      p.sent('PINGREQ');
      for (;;) {
        const pkt = await next();
        if (pkt[0] === 0xd0) break;
      }
      p.received('PINGRESP');
    } else {
      if (publish && /[+#]/.test(topic)) fail('Cannot publish to a wildcard topic');
      conn.write(mqttPacket(0x82, Buffer.concat([u16(1), mqttStr(topic), Buffer.from([0])])));
      p.sent(`SUBSCRIBE ${topic} (QoS 0)`);
      let subscribed = false;
      let matched = false;
      const wanted = expect || publish;
      let published = false;
      while (!matched) {
        if (subscribed && !wanted) break;
        let pkt: Buffer;
        try {
          pkt = await next();
        } catch (err) {
          if (subscribed && err instanceof CheckError && err.message.startsWith('Timeout'))
            fail(expect ? `No message containing "${printable(expect, 40)}" on ${topic} within ${p.timeoutMs}ms (${messages} other message(s))` : `The published message did not come back through ${topic} within ${p.timeoutMs}ms`);
          throw err;
        }
        const type = pkt[0]! >> 4;
        if (type === 9) {
          const rc = pkt[pkt.length - 1]!;
          p.received(`SUBACK ${rc === 0x80 ? 'failure' : `QoS ${rc}`}`);
          if (rc === 0x80) fail(`Subscription to ${topic} was refused (check the broker ACL)`);
          subscribed = true;
          if (publish && !published) {
            conn.write(mqttPacket(0x30, Buffer.concat([mqttStr(topic), Buffer.from(publish, 'utf8')])));
            p.sent(`PUBLISH ${topic} ${printable(publish, 80)}`);
            published = true;
          }
          continue;
        }
        if (type === 3) {
          const msg = parsePublish(pkt);
          if (msg.qos === 1) conn.write(Buffer.from([0x40, 0x02, msg.id >> 8, msg.id & 0xff]));
          messages++;
          const text = msg.payload.toString('utf8');
          p.received(`PUBLISH ${msg.topic} ${printable(text, 80)}`);
          p.result.lastMessage = text.slice(0, 500);
          p.result.lastTopic = msg.topic;
          matched = expect ? text.includes(expect) : text === publish;
        }
      }
      p.result.messages = messages;
      if (messages) p.fact('Last message', `${String(p.result.lastTopic)}: ${printable(String(p.result.lastMessage), 160)}`);
      summary = expect ? `Message containing "${printable(expect, 40)}" received on ${String(p.result.lastTopic)}` : publish ? `Round trip through ${topic} completed` : `Subscribed to ${topic}`;
    }
    p.result.messages = messages;
    try {
      conn.write(Buffer.from([0xe0, 0x00]));
      p.sent('DISCONNECT');
    } catch {
      // closed
    }
    return summary;
  });
}
