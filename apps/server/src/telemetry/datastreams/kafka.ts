// A minimal Apache Kafka protocol client for consumer lag. It reads high watermarks (Metadata for the
// partition leaders, then ListOffsets) and committed offsets (FindCoordinator, then OffsetFetch), and
// uses ApiVersions to pick a version each broker speaks. It supports PLAINTEXT listeners only and the
// non-flexible protocol versions (Kafka 0.10.1 through 4.x).
//
// It has no database dependency, so a private-location runner next to the brokers can run it and post
// kafkaIntakeBody() to /api/v1/data-streams/backlog. The server's dsm.kafka loop (kafka-poller.ts)
// writes the same points directly.
import net from 'node:net';
import { waitText } from '../../lib/util';
import type { BacklogPoint } from './write';

export interface KafkaBroker {
  host: string;
  port: number;
}

export interface KafkaClientOptions {
  /** Bootstrap brokers; the first reachable one is used for metadata. */
  brokers: readonly KafkaBroker[];
  clientId?: string;
  /** Timeout of each connection attempt and each request (ms, default 10 s). */
  timeoutMs?: number;
}

export interface KafkaLagOptions extends KafkaClientOptions {
  /** Consumer groups to read committed offsets for. */
  groups: readonly string[];
  /** Topics to read high watermarks for. Leave empty to use every topic the groups have committed offsets on. */
  topics?: readonly string[];
}

export interface KafkaLagSnapshot {
  /**
   * The latest offset of each topic partition: the high watermark, which is the offset the next
   * message will get.
   */
  highWatermarks: Array<{ topic: string; partition: number; offset: number; at: number }>;
  /** Committed offsets: the next offset each group will read. */
  committed: Array<{ group: string; topic: string; partition: number; offset: number; at: number }>;
  /** Problems that left some offsets out, for example `group search-indexer: GROUP_AUTHORIZATION_FAILED`. */
  errors: string[];
}

const API = { ListOffsets: 2, Metadata: 3, OffsetFetch: 9, FindCoordinator: 10, ApiVersions: 18 } as const;
const API_NAMES: Record<number, string> = { 2: 'ListOffsets', 3: 'Metadata', 9: 'OffsetFetch', 10: 'FindCoordinator', 18: 'ApiVersions' };
/** The versions this client encodes: the non-flexible ones, all still served by Kafka 4. */
const SPOKEN: Record<number, [number, number]> = { 2: [1, 5], 3: [1, 8], 9: [1, 5], 10: [0, 2] };

const ERROR_NAMES: Record<number, string> = {
  [-1]: 'UNKNOWN_SERVER_ERROR',
  3: 'UNKNOWN_TOPIC_OR_PARTITION',
  5: 'LEADER_NOT_AVAILABLE',
  6: 'NOT_LEADER_OR_FOLLOWER',
  7: 'REQUEST_TIMED_OUT',
  8: 'BROKER_NOT_AVAILABLE',
  9: 'REPLICA_NOT_AVAILABLE',
  14: 'COORDINATOR_LOAD_IN_PROGRESS',
  15: 'COORDINATOR_NOT_AVAILABLE',
  16: 'NOT_COORDINATOR',
  29: 'TOPIC_AUTHORIZATION_FAILED',
  30: 'GROUP_AUTHORIZATION_FAILED',
  31: 'CLUSTER_AUTHORIZATION_FAILED',
  35: 'UNSUPPORTED_VERSION',
  69: 'GROUP_ID_NOT_FOUND',
  74: 'FENCED_LEADER_EPOCH',
  75: 'UNKNOWN_LEADER_EPOCH',
};
/** Coordinator errors worth asking again for (the coordinator moved or is still loading). */
const COORDINATOR_RETRY = new Set([14, 15, 16]);
const MAX_FRAME = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

export const kafkaErrorName = (code: number) => ERROR_NAMES[code] ?? `error ${code}`;

export class KafkaError extends Error {
  readonly code: number;
  constructor(code: number, context: string) {
    super(`${context}: ${kafkaErrorName(code)}`);
    this.code = code;
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const uniq = (xs: readonly string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

/**
 * Parses a broker list such as "kafka-1:9092, kafka-2:9092". The port defaults to 9092, IPv6 hosts go
 * in brackets ([::1]:9092), and a PLAINTEXT:// prefix is accepted.
 */
export function parseBrokers(list: string | readonly string[]): KafkaBroker[] {
  const items = (typeof list === 'string' ? list.split(/[\s,]+/) : [...list]).map((s) => s.trim()).filter(Boolean);
  if (!items.length) throw new Error('Give at least one broker (host:port)');
  return items.map((raw) => {
    const scheme = /^([a-z_]+):\/\//i.exec(raw);
    if (scheme && scheme[1]!.toUpperCase() !== 'PLAINTEXT') throw new Error(`"${raw}": only PLAINTEXT listeners are supported`);
    const item = scheme ? raw.slice(scheme[0].length) : raw;
    const m = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9._-]+))(?::(\d{1,5}))?$/.exec(item);
    if (!m) throw new Error(`"${raw}" is not a host:port broker address`);
    const port = m[3] ? Number(m[3]) : 9092;
    if (port < 1 || port > 65_535) throw new Error(`"${raw}" has an invalid port`);
    return { host: (m[1] ?? m[2])!, port };
  });
}

// ---------------------------------------------------------------- encoding

class Writer {
  private readonly parts: Buffer[] = [];
  private fixed(size: number, write: (b: Buffer) => void): this {
    const b = Buffer.alloc(size);
    write(b);
    this.parts.push(b);
    return this;
  }
  int8(v: number): this {
    return this.fixed(1, (b) => b.writeInt8(v));
  }
  int16(v: number): this {
    return this.fixed(2, (b) => b.writeInt16BE(v));
  }
  int32(v: number): this {
    return this.fixed(4, (b) => b.writeInt32BE(v));
  }
  int64(v: number): this {
    return this.fixed(8, (b) => b.writeBigInt64BE(BigInt(v)));
  }
  bool(v: boolean): this {
    return this.int8(v ? 1 : 0);
  }
  string(v: string | null): this {
    if (v === null) return this.int16(-1);
    const bytes = Buffer.from(v, 'utf8');
    this.int16(bytes.length);
    this.parts.push(bytes);
    return this;
  }
  /** A null array is encoded as length -1. */
  array<T>(items: readonly T[] | null, each: (w: Writer, item: T) => void): this {
    if (items === null) return this.int32(-1);
    this.int32(items.length);
    for (const item of items) each(this, item);
    return this;
  }
  build(): Buffer {
    return Buffer.concat(this.parts);
  }
}

class Reader {
  private pos: number;
  constructor(
    private readonly buf: Buffer,
    start = 0,
  ) {
    this.pos = start;
  }
  private take(n: number): number {
    if (this.pos + n > this.buf.length) throw new Error('truncated response');
    const at = this.pos;
    this.pos += n;
    return at;
  }
  int8(): number {
    return this.buf.readInt8(this.take(1));
  }
  int16(): number {
    return this.buf.readInt16BE(this.take(2));
  }
  int32(): number {
    return this.buf.readInt32BE(this.take(4));
  }
  int64(): number {
    return Number(this.buf.readBigInt64BE(this.take(8)));
  }
  bool(): boolean {
    return this.int8() !== 0;
  }
  nullableString(): string | null {
    const n = this.int16();
    if (n < 0) return null;
    const at = this.take(n);
    return this.buf.toString('utf8', at, at + n);
  }
  string(): string {
    const s = this.nullableString();
    if (s === null) throw new Error('unexpected null string in response');
    return s;
  }
  array<T>(each: (r: Reader) => T): T[] {
    const n = this.int32();
    if (n <= 0) return [];
    if (n > this.buf.length - this.pos) throw new Error('corrupt response (array too long)');
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(each(this));
    return out;
  }
  skipInt32Array(): void {
    this.array((r) => r.int32());
  }
}

// ---------------------------------------------------------------- connection

interface Pending {
  resolve: (r: Reader) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One TCP connection to a broker: size-prefixed frames matched to requests by correlation id. */
class Connection {
  readonly label: string;
  readonly versions = new Map<number, [number, number]>();
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private failure: Error | null = null;

  private constructor(
    broker: KafkaBroker,
    private readonly socket: net.Socket,
    private readonly clientId: string,
    private readonly timeoutMs: number,
  ) {
    this.label = `${broker.host.includes(':') ? `[${broker.host}]` : broker.host}:${broker.port}`;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('connection closed by the broker')));
  }

  static open(broker: KafkaBroker, clientId: string, timeoutMs: number): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: broker.host, port: broker.port });
      const onError = (err: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(() => onError(new Error(`connection timed out after ${waitText(timeoutMs)}`)), timeoutMs);
      socket.once('error', onError);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeListener('error', onError);
        socket.setNoDelay(true);
        resolve(new Connection(broker, socket, clientId, timeoutMs));
      });
    });
  }

  request(apiKey: number, version: number, body: Buffer): Promise<Reader> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId;
    this.nextId = this.nextId >= 0x7fffffff ? 1 : this.nextId + 1;
    const header = new Writer().int16(apiKey).int16(version).int32(id).string(this.clientId).build();
    const size = Buffer.alloc(4);
    size.writeInt32BE(header.length + body.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${API_NAMES[apiKey]} timed out after ${waitText(this.timeoutMs)}`));
        this.close();
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(Buffer.concat([size, header, body]));
    });
  }

  close(): void {
    this.fail(new Error('connection closed'));
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const size = this.buffer.readInt32BE(0);
      if (size < 4 || size > MAX_FRAME) {
        this.fail(new Error(`invalid response frame (${size} bytes)`));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < 4 + size) return;
      const frame = this.buffer.subarray(4, 4 + size);
      this.buffer = this.buffer.subarray(4 + size);
      const p = this.pending.get(frame.readInt32BE(0));
      if (!p) continue;
      this.pending.delete(frame.readInt32BE(0));
      clearTimeout(p.timer);
      p.resolve(new Reader(frame, 4));
    }
  }

  private fail(err: Error): void {
    this.failure ??= err;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

/** The version of `api` to use with this broker: the highest one both sides speak. */
function versionFor(c: Connection, api: number): number {
  const [lo, hi] = SPOKEN[api]!;
  const name = API_NAMES[api];
  const range = c.versions.get(api);
  if (!range) throw new Error(`${c.label} does not support ${name}`);
  const v = Math.min(hi, range[1]);
  if (v < Math.max(lo, range[0])) throw new Error(`${c.label} speaks ${name} v${range[0]}-v${range[1]}, Opsvorn speaks v${lo}-v${hi}`);
  return v;
}

// ---------------------------------------------------------------- requests

async function apiVersions(c: Connection): Promise<void> {
  const r = await c.request(API.ApiVersions, 0, Buffer.alloc(0));
  const code = r.int16();
  if (code !== 0) throw new KafkaError(code, 'ApiVersions');
  for (const k of r.array((x) => [x.int16(), x.int16(), x.int16()] as const)) c.versions.set(k[0], [k[1], k[2]]);
}

interface Metadata {
  brokers: Map<number, KafkaBroker>;
  topics: Array<{ name: string; error: number; internal: boolean; partitions: Array<{ partition: number; leader: number }> }>;
}

/** `topics` null asks for every topic. */
async function fetchMetadata(c: Connection, topics: readonly string[] | null): Promise<Metadata> {
  const v = versionFor(c, API.Metadata);
  const w = new Writer().array(topics, (w, t) => w.string(t));
  if (v >= 4) w.bool(false); // allow_auto_topic_creation
  if (v >= 8) w.bool(false).bool(false); // include cluster and topic authorized operations
  const r = await c.request(API.Metadata, v, w.build());
  if (v >= 3) r.int32(); // throttle_time_ms
  const brokers = new Map<number, KafkaBroker>();
  for (const b of r.array((x) => {
    const id = x.int32();
    const host = x.string();
    const port = x.int32();
    x.nullableString(); // rack
    return { id, host, port };
  }))
    brokers.set(b.id, { host: b.host, port: b.port });
  if (v >= 2) r.nullableString(); // cluster_id
  r.int32(); // controller_id
  const list = r.array((x) => {
    const error = x.int16();
    const name = x.string();
    const internal = x.bool();
    const partitions = x.array((p) => {
      p.int16(); // partition error (LEADER_NOT_AVAILABLE comes with leader -1)
      const partition = p.int32();
      const leader = p.int32();
      if (v >= 7) p.int32(); // leader_epoch
      p.skipInt32Array(); // replicas
      p.skipInt32Array(); // isr
      if (v >= 5) p.skipInt32Array(); // offline replicas
      return { partition, leader };
    });
    if (v >= 8) x.int32(); // topic_authorized_operations
    return { name, error, internal, partitions };
  });
  return { brokers, topics: list };
}

type TopicPartitions = Array<{ name: string; partitions: number[] }>;

/** Latest offsets (high watermarks, read_uncommitted) from a partition leader. */
async function listOffsets(c: Connection, topics: TopicPartitions): Promise<Array<{ topic: string; partition: number; error: number; offset: number }>> {
  const v = versionFor(c, API.ListOffsets);
  const w = new Writer().int32(-1); // replica_id: a consumer
  if (v >= 2) w.int8(0); // isolation_level: read_uncommitted, so the high watermark
  w.array(topics, (w, t) =>
    w.string(t.name).array(t.partitions, (w, p) => {
      w.int32(p);
      if (v >= 4) w.int32(-1); // current_leader_epoch: unknown
      w.int64(-1); // timestamp: latest
    }),
  );
  const r = await c.request(API.ListOffsets, v, w.build());
  if (v >= 2) r.int32();
  return r
    .array((x) => {
      const topic = x.string();
      return x.array((p) => {
        const partition = p.int32();
        const error = p.int16();
        p.int64(); // timestamp
        const offset = p.int64();
        if (v >= 4) p.int32(); // leader_epoch
        return { topic, partition, error, offset };
      });
    })
    .flat();
}

async function findCoordinator(c: Connection, group: string): Promise<KafkaBroker> {
  const v = versionFor(c, API.FindCoordinator);
  const w = new Writer().string(group);
  if (v >= 1) w.int8(0); // key_type: group
  const r = await c.request(API.FindCoordinator, v, w.build());
  if (v >= 1) r.int32();
  const error = r.int16();
  const message = v >= 1 ? r.nullableString() : null;
  r.int32(); // node_id
  const host = r.string();
  const port = r.int32();
  if (error !== 0) throw new KafkaError(error, `FindCoordinator${message ? ` (${message})` : ''}`);
  return { host, port };
}

/** Committed offsets of a group; `topics` null asks for every topic it has offsets on (v2+). */
async function offsetFetch(c: Connection, group: string, topics: TopicPartitions | null): Promise<Array<{ topic: string; partition: number; offset: number; error: number }>> {
  const v = versionFor(c, API.OffsetFetch);
  const w = new Writer().string(group).array(topics, (w, t) => w.string(t.name).array(t.partitions, (w, p) => w.int32(p)));
  const r = await c.request(API.OffsetFetch, v, w.build());
  if (v >= 3) r.int32();
  const offsets = r
    .array((x) => {
      const topic = x.string();
      return x.array((p) => {
        const partition = p.int32();
        const offset = p.int64();
        if (v >= 5) p.int32(); // committed_leader_epoch
        p.nullableString(); // metadata
        const error = p.int16();
        return { topic, partition, offset, error };
      });
    })
    .flat();
  const error = v >= 2 ? r.int16() : 0;
  if (error !== 0) throw new KafkaError(error, 'OffsetFetch');
  return offsets;
}

// ---------------------------------------------------------------- client

class KafkaClient {
  private readonly conns = new Map<string, Promise<Connection>>();
  private readonly clientId: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: KafkaClientOptions) {
    this.clientId = opts.clientId ?? 'opsvorn-dsm';
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** A connection whose API versions are known; failures are remembered for the rest of the poll. */
  connect(broker: KafkaBroker): Promise<Connection> {
    const key = `${broker.host}:${broker.port}`;
    let conn = this.conns.get(key);
    if (!conn) {
      conn = (async () => {
        let c: Connection;
        try {
          c = await Connection.open(broker, this.clientId, this.timeoutMs);
        } catch (err) {
          throw new Error(`${key}: ${errorText(err)}`);
        }
        try {
          await apiVersions(c);
        } catch (err) {
          c.close();
          throw new Error(`${key}: ${errorText(err)}`);
        }
        return c;
      })();
      conn.catch(() => undefined);
      this.conns.set(key, conn);
    }
    return conn;
  }

  async bootstrap(): Promise<Connection> {
    const errors: string[] = [];
    for (const b of this.opts.brokers) {
      try {
        return await this.connect(b);
      } catch (err) {
        errors.push(errorText(err));
      }
    }
    throw new Error(`No broker reachable (${errors.join('; ')})`);
  }

  /** Runs `fn` against the group's coordinator, asking again when it moved or is loading. */
  async withCoordinator<T>(boot: Connection, group: string, fn: (c: Connection) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn(await this.connect(await findCoordinator(boot, group)));
      } catch (err) {
        if (!(err instanceof KafkaError) || !COORDINATOR_RETRY.has(err.code) || attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }

  close(): void {
    for (const p of this.conns.values()) void p.then((c) => c.close(), () => undefined);
    this.conns.clear();
  }
}

/**
 * Reads the high watermarks of the topics and the committed offsets of the groups. Throws only when no
 * broker is reachable; partial failures (one group, one topic or one leader) are listed in `errors`.
 */
export async function fetchKafkaLag(opts: KafkaLagOptions): Promise<KafkaLagSnapshot> {
  const client = new KafkaClient(opts);
  const out: KafkaLagSnapshot = { highWatermarks: [], committed: [], errors: [] };
  try {
    const boot = await client.bootstrap();
    const wanted = uniq(opts.topics ?? []);
    const partitionsOf = (m: Metadata): TopicPartitions =>
      m.topics.filter((t) => t.error === 0 && !t.internal).map((t) => ({ name: t.name, partitions: t.partitions.map((p) => p.partition) }));
    const wantedMeta = wanted.length ? await fetchMetadata(boot, wanted) : null;
    let allTopics: Promise<TopicPartitions> | null = null;

    for (const group of uniq(opts.groups)) {
      try {
        const offsets = await client.withCoordinator(boot, group, async (c) => {
          let topics: TopicPartitions | null = null;
          if (wantedMeta) topics = partitionsOf(wantedMeta);
          else if (versionFor(c, API.OffsetFetch) < 2) {
            // OffsetFetch v1 cannot ask for "all topics": list every partition of the cluster instead.
            allTopics ??= fetchMetadata(boot, null).then(partitionsOf);
            topics = await allTopics;
          }
          return offsetFetch(c, group, topics);
        });
        const at = Date.now();
        for (const o of offsets) {
          if (o.error !== 0) out.errors.push(`group ${group}, ${o.topic}[${o.partition}]: ${kafkaErrorName(o.error)}`);
          else if (o.offset >= 0) out.committed.push({ group, topic: o.topic, partition: o.partition, offset: o.offset, at });
        }
      } catch (err) {
        out.errors.push(`group ${group}: ${errorText(err)}`);
      }
    }

    const names = wanted.length ? wanted : uniq(out.committed.map((c) => c.topic));
    if (!names.length) return out;
    const meta = wantedMeta ?? (await fetchMetadata(boot, names));
    const byLeader = new Map<number, Map<string, number[]>>();
    for (const t of meta.topics) {
      if (!names.includes(t.name)) continue;
      if (t.error !== 0) {
        out.errors.push(`topic ${t.name}: ${kafkaErrorName(t.error)}`);
        continue;
      }
      for (const p of t.partitions) {
        if (p.leader < 0) {
          out.errors.push(`topic ${t.name}[${p.partition}]: no leader`);
          continue;
        }
        const topics = byLeader.get(p.leader) ?? byLeader.set(p.leader, new Map()).get(p.leader)!;
        (topics.get(t.name) ?? topics.set(t.name, []).get(t.name)!).push(p.partition);
      }
    }
    for (const [leader, topics] of byLeader) {
      const broker = meta.brokers.get(leader);
      if (!broker) {
        out.errors.push(`broker ${leader} leads partitions but is not in the metadata`);
        continue;
      }
      try {
        const offsets = await listOffsets(await client.connect(broker), [...topics].map(([name, partitions]) => ({ name, partitions })));
        const at = Date.now();
        for (const o of offsets) {
          if (o.error !== 0) out.errors.push(`topic ${o.topic}[${o.partition}]: ${kafkaErrorName(o.error)}`);
          else if (o.offset >= 0) out.highWatermarks.push({ topic: o.topic, partition: o.partition, offset: o.offset, at });
        }
      } catch (err) {
        out.errors.push(`broker ${leader}: ${errorText(err)}`);
      }
    }
    return out;
  } finally {
    client.close();
  }
}

/** The snapshot as backlog points: high watermarks as `produce`, committed offsets as `commit`. */
export function kafkaBacklogPoints(s: KafkaLagSnapshot, env = ''): BacklogPoint[] {
  return [
    ...s.highWatermarks.map((h): BacklogPoint => ({ system: 'kafka', topic: h.topic, partition: h.partition, kind: 'produce', env, value: h.offset, atMs: h.at })),
    ...s.committed.map((c): BacklogPoint => ({ system: 'kafka', topic: c.topic, group: c.group, partition: c.partition, kind: 'commit', env, value: c.offset, atMs: c.at })),
  ];
}

/** The body for POST /api/v1/data-streams/backlog (for pollers that run next to the brokers). */
export function kafkaIntakeBody(s: KafkaLagSnapshot, env?: string) {
  return {
    points: kafkaBacklogPoints(s, env).map((p) => ({
      system: p.system,
      topic: p.topic,
      ...(p.group ? { group: p.group } : {}),
      partition: p.partition,
      kind: p.kind,
      ...(env ? { env } : {}),
      value: p.value,
      timestamp: p.atMs,
    })),
  };
}

/** Offsets behind per group, topic and partition (high watermark minus committed offset, at least 0). */
export function kafkaLag(s: KafkaLagSnapshot): Array<{ group: string; topic: string; partition: number; lag: number }> {
  const hw = new Map(s.highWatermarks.map((h) => [`${h.topic}|${h.partition}`, h.offset]));
  return s.committed.flatMap((c) => {
    const end = hw.get(`${c.topic}|${c.partition}`);
    return end === undefined ? [] : [{ group: c.group, topic: c.topic, partition: c.partition, lag: Math.max(0, end - c.offset) }];
  });
}
