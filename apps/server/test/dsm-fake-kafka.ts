// An in-process fake Kafka cluster for the Data Streams tests and the dev server (scripts/dev-dsm.ts):
// brokers on 127.0.0.1 that answer the requests Opsvorn's Kafka lag client sends (ApiVersions, Metadata,
// ListOffsets, FindCoordinator and OffsetFetch, in the versions a broker advertises) from in-memory
// topics and committed offsets, and record every request they serve.
import net from 'node:net';

type Json = Record<string, any>;

class W {
  private readonly parts: Buffer[] = [];
  private put(n: number, f: (b: Buffer) => void): this {
    const b = Buffer.alloc(n);
    f(b);
    this.parts.push(b);
    return this;
  }
  i8(v: number) {
    return this.put(1, (b) => b.writeInt8(v));
  }
  i16(v: number) {
    return this.put(2, (b) => b.writeInt16BE(v));
  }
  i32(v: number) {
    return this.put(4, (b) => b.writeInt32BE(v));
  }
  i64(v: number) {
    return this.put(8, (b) => b.writeBigInt64BE(BigInt(v)));
  }
  str(v: string | null): this {
    if (v === null) return this.i16(-1);
    const s = Buffer.from(v);
    this.i16(s.length);
    this.parts.push(s);
    return this;
  }
  arr<T>(items: readonly T[], f: (w: W, item: T) => void): this {
    this.i32(items.length);
    for (const item of items) f(this, item);
    return this;
  }
  build() {
    return Buffer.concat(this.parts);
  }
}

class R {
  constructor(
    private readonly b: Buffer,
    private p = 0,
  ) {}
  private at(n: number) {
    const at = this.p;
    this.p += n;
    return at;
  }
  i8() {
    return this.b.readInt8(this.at(1));
  }
  i16() {
    return this.b.readInt16BE(this.at(2));
  }
  i32() {
    return this.b.readInt32BE(this.at(4));
  }
  i64() {
    return Number(this.b.readBigInt64BE(this.at(8)));
  }
  str(): string | null {
    const n = this.i16();
    if (n < 0) return null;
    const at = this.at(n);
    return this.b.toString('utf8', at, at + n);
  }
  /** null for a null array (length -1). */
  arr<T>(f: (r: R) => T): T[] | null {
    const n = this.i32();
    return n < 0 ? null : Array.from({ length: n }, () => f(this));
  }
  get left() {
    return this.b.length - this.p;
  }
}

export const API = { ListOffsets: 2, Metadata: 3, OffsetFetch: 9, FindCoordinator: 10, ApiVersions: 18 };
export type Versions = Record<number, [number, number]>;
/** A current broker: newer versions than Opsvorn speaks. */
export const MODERN: Versions = { 2: [1, 9], 3: [0, 12], 9: [1, 9], 10: [0, 5], 18: [0, 4] };
/** A Kafka 0.10.2-era broker. */
export const OLD: Versions = { 2: [0, 1], 3: [0, 2], 9: [0, 1], 10: [0, 0], 18: [0, 0] };

export interface Seen {
  broker: number;
  api: number;
  version: number;
  body: Json;
}
export interface TP {
  name: string;
  parts: number[];
}

/** Kafka brokers on 127.0.0.1 serving `topics` and `commits`; start() them with broker ids. */
export class FakeKafka {
  readonly ports = new Map<number, number>();
  versions: Versions = MODERN;
  /** topic → partitions (index = partition id). */
  topics = new Map<string, Array<{ leader: number; hw: number }>>();
  /** group → "topic|partition" → committed offset. */
  commits = new Map<string, Map<string, number>>();
  coordinator = 2;
  /** FindCoordinator answers COORDINATOR_LOAD_IN_PROGRESS this many times first. */
  loading = 0;
  forbidden = new Set<string>();
  seen: Seen[] = [];
  /** Requests the fake could not serve (a client bug); expected to stay empty. */
  violations: string[] = [];
  private readonly servers: net.Server[] = [];
  private readonly sockets = new Set<net.Socket>();

  async start(ids: number[]) {
    for (const id of ids) {
      const server = net.createServer((s) => this.serve(id, s));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      this.servers.push(server);
      this.ports.set(id, (server.address() as net.AddressInfo).port);
    }
  }

  async stop() {
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(r))));
  }

  private serve(broker: number, socket: net.Socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readInt32BE(0)) {
        const frame = buf.subarray(4, 4 + buf.readInt32BE(0));
        buf = buf.subarray(4 + frame.length);
        try {
          const r = new R(frame);
          const api = r.i16();
          const version = r.i16();
          const correlation = r.i32();
          r.str(); // client id
          const range = this.versions[api];
          if (!range || version < range[0] || version > range[1]) throw new Error(`api ${api} v${version} is not advertised`);
          const body = this.handle(broker, api, version, r);
          if (r.left !== 0) throw new Error(`api ${api} v${version}: ${r.left} request bytes left over`);
          const payload = Buffer.concat([new W().i32(correlation).build(), body]);
          socket.write(Buffer.concat([new W().i32(payload.length).build(), payload]));
        } catch (err) {
          this.violations.push(`broker ${broker}: ${(err as Error).message}`);
          socket.destroy();
          return;
        }
      }
    });
  }

  private handle(broker: number, api: number, v: number, r: R): Buffer {
    const w = new W();
    switch (api) {
      case API.ApiVersions:
        return w
          .i16(0)
          .arr(Object.entries(this.versions), (w, [k, [lo, hi]]) => w.i16(Number(k)).i16(lo).i16(hi))
          .build();

      case API.Metadata: {
        const topics = r.arr((x) => x.str()!);
        const allowAuto = v >= 4 ? r.i8() !== 0 : null;
        if (v >= 8) r.i8() + r.i8();
        this.seen.push({ broker, api, version: v, body: { topics, allowAuto } });
        const names = topics ?? [...this.topics.keys(), '__consumer_offsets'];
        if (v >= 3) w.i32(0);
        w.arr([...this.ports], (w, [id, port]) => {
          w.i32(id).str('127.0.0.1').i32(port);
          if (v >= 1) w.str(null);
        });
        if (v >= 2) w.str('fake-cluster');
        if (v >= 1) w.i32(1);
        w.arr(names, (w, name) => {
          const parts = name === '__consumer_offsets' ? [{ leader: 1, hw: 0 }] : this.topics.get(name);
          w.i16(parts ? 0 : 3).str(name);
          if (v >= 1) w.i8(name.startsWith('__') ? 1 : 0);
          w.arr(
            (parts ?? []).map((p, i) => ({ ...p, i })),
            (w, p) => {
              w.i16(0).i32(p.i).i32(p.leader);
              if (v >= 7) w.i32(0);
              w.arr([p.leader], (w, n) => w.i32(n)).arr([p.leader], (w, n) => w.i32(n));
              if (v >= 5) w.arr([], () => undefined);
            },
          );
          if (v >= 8) w.i32(-2147483648);
        });
        if (v >= 8) w.i32(-2147483648);
        return w.build();
      }

      case API.ListOffsets: {
        r.i32(); // replica id
        const isolation = v >= 2 ? r.i8() : null;
        const topics = r.arr((x) => ({
          name: x.str()!,
          parts: x.arr((p) => {
            const partition = p.i32();
            if (v >= 4) p.i32();
            return { partition, timestamp: p.i64() };
          })!,
        }))!;
        this.seen.push({ broker, api, version: v, body: { isolation, topics } });
        if (v >= 2) w.i32(0);
        w.arr(topics, (w, t) =>
          w.str(t.name).arr(t.parts, (w, p) => {
            const part = this.topics.get(t.name)?.[p.partition];
            const error = !part ? 3 : part.leader !== broker ? 6 : 0;
            w.i32(p.partition).i16(error).i64(-1).i64(part && !error ? part.hw : -1);
            if (v >= 4) w.i32(0);
          }),
        );
        return w.build();
      }

      case API.FindCoordinator: {
        const key = r.str()!;
        if (v >= 1) r.i8();
        this.seen.push({ broker, api, version: v, body: { key } });
        const error = this.loading > 0 ? 14 : 0;
        if (error) this.loading--;
        if (v >= 1) w.i32(0);
        w.i16(error);
        if (v >= 1) w.str(error ? 'loading' : null);
        return w
          .i32(error ? -1 : this.coordinator)
          .str(error ? '' : '127.0.0.1')
          .i32(error ? -1 : this.ports.get(this.coordinator)!)
          .build();
      }

      case API.OffsetFetch: {
        const group = r.str()!;
        const topics = r.arr((x): TP => ({ name: x.str()!, parts: x.arr((p) => p.i32())! }));
        if (topics === null && v < 2) throw new Error('OffsetFetch v1 cannot ask for all topics');
        this.seen.push({ broker, api, version: v, body: { group, topics } });
        const commits = this.commits.get(group) ?? new Map<string, number>();
        const error = broker !== this.coordinator ? 16 : this.forbidden.has(group) ? 30 : 0;
        const committedTopics = (): TP[] => {
          const byTopic = new Map<string, number[]>();
          for (const key of commits.keys()) {
            const [name, p] = key.split('|') as [string, string];
            byTopic.set(name, [...(byTopic.get(name) ?? []), Number(p)]);
          }
          return [...byTopic].map(([name, parts]) => ({ name, parts }));
        };
        if (v >= 3) w.i32(0);
        w.arr(error && v >= 2 ? [] : (topics ?? committedTopics()), (w, t) =>
          w.str(t.name).arr(t.parts, (w, p) => {
            w.i32(p).i64(error ? -1 : (commits.get(`${t.name}|${p}`) ?? -1));
            if (v >= 5) w.i32(-1);
            w.str('').i16(error);
          }),
        );
        if (v >= 2) w.i16(error);
        return w.build();
      }
    }
    throw new Error(`api ${api} is not implemented by the fake`);
  }
}
