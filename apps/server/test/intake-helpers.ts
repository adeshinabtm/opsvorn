// Shared fixtures for the intake tests: an in-memory Opsvorn with an owner session and an ingest key,
// plus a tiny test-only protobuf encoder and snappy compressor for building wire payloads.
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import { maskedCrc32c } from '../src/telemetry/intake/snappy';

export type Json = Record<string, any>;
type Role = 'admin' | 'responder' | 'viewer';

export interface SendOptions {
  /** Ingest key to send as a bearer token; null sends no key. Defaults to the harness key. */
  key?: string | null;
  headers?: Record<string, string>;
}

export interface Harness {
  opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  /** Owner session cookie. */
  cookie: string;
  /** A valid ingest key. */
  key: string;
  /** JSON call to /api/v1 as the owner (or another session); throws on HTTP errors. */
  api<T = Json>(method: string, path: string, body?: unknown, cookie?: string): Promise<T>;
  apiRaw(method: string, path: string, body?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  /** A request to a root intake endpoint. */
  send(method: string, url: string, payload?: unknown, opts?: SendOptions): Promise<LightMyRequestResponse>;
  addUser(name: string, role: Role): Promise<{ id: string; cookie: string }>;
  close(): Promise<void>;
}

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

export async function bootIntake(): Promise<Harness> {
  const opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.statusCode} ${setup.body}`);
  const ownerCookie = cookieOf(setup);

  const apiRaw = (method: string, path: string, body?: unknown, cookie = ownerCookie) =>
    opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${path}`, payload: body as string | undefined, headers: { cookie } });

  async function api<T = Json>(method: string, path: string, body?: unknown, cookie = ownerCookie): Promise<T> {
    const res = await apiRaw(method, path, body, cookie);
    if (res.statusCode >= 400) throw new Error(`${method} ${path} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return res.json() as T;
  }

  const created = await api<{ token: string }>('POST', '/ingest-keys', { name: 'Test key' });

  return {
    opsvorn,
    cookie: ownerCookie,
    key: created.token,
    api,
    apiRaw,
    send(method, url, payload, opts = {}) {
      const key = opts.key === undefined ? created.token : opts.key;
      return opsvorn.app.inject({
        method: method as 'POST',
        url,
        payload: payload as string | Buffer | undefined,
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...opts.headers },
      });
    },
    async addUser(name, role) {
      const email = `${name.toLowerCase()}@example.com`;
      const password = `${name.toLowerCase()}-password`;
      const { user } = await api<{ user: { id: string } }>('POST', '/users', { name, email, role, password });
      const res = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
      return { id: user.id, cookie: cookieOf(res) };
    },
    close: () => opsvorn.close(),
  };
}

// ------------------------------------------------------------------ protobuf (test-only encoder)

function varint(n: number | bigint): number[] {
  let v = BigInt.asUintN(64, BigInt(n));
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

const key = (field: number, wire: number) => varint((field << 3) | wire);

export const cat = (...parts: Buffer[]): Buffer => Buffer.concat(parts);

export const pb = {
  /** uint32/uint64/int64/enum/bool (negative values as ten-byte two's complement). */
  uint: (field: number, n: number | bigint | boolean) => Buffer.from([...key(field, 0), ...varint(typeof n === 'boolean' ? Number(n) : n)]),
  sint: (field: number, n: number) => Buffer.from([...key(field, 0), ...varint(n >= 0 ? n * 2 : -n * 2 - 1)]),
  fixed32: (field: number, n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return Buffer.from([...key(field, 5), ...b]);
  },
  fixed64: (field: number, n: number | bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(n)));
    return Buffer.from([...key(field, 1), ...b]);
  },
  double: (field: number, n: number) => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(n);
    return Buffer.from([...key(field, 1), ...b]);
  },
  bytes: (field: number, data: Uint8Array) => Buffer.from([...key(field, 2), ...varint(data.length), ...data]),
  string: (field: number, s: string) => pb.bytes(field, Buffer.from(s, 'utf8')),
  hex: (field: number, hex: string) => pb.bytes(field, Buffer.from(hex, 'hex')),
  msg: (field: number, ...parts: Buffer[]) => pb.bytes(field, Buffer.concat(parts)),
  packedUint: (field: number, values: number[]) => pb.bytes(field, Buffer.from(values.flatMap((n) => varint(n)))),
  packedSint: (field: number, values: number[]) => pb.bytes(field, Buffer.from(values.flatMap((n) => varint(n >= 0 ? n * 2 : -n * 2 - 1)))),
  packedDouble: (field: number, values: number[]) => {
    const b = Buffer.alloc(values.length * 8);
    values.forEach((v, i) => b.writeDoubleLE(v, i * 8));
    return pb.bytes(field, b);
  },
  packedFixed64: (field: number, values: number[]) => {
    const b = Buffer.alloc(values.length * 8);
    values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), i * 8));
    return pb.bytes(field, b);
  },
};

/** OTLP common messages. */
export const otlp = {
  /** AnyValue message body. */
  any(v: unknown): Buffer {
    if (typeof v === 'string') return pb.string(1, v);
    if (typeof v === 'boolean') return pb.uint(2, v);
    if (typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v))) return pb.uint(3, v as number);
    if (typeof v === 'number') return pb.double(4, v);
    if (Buffer.isBuffer(v)) return pb.bytes(7, v);
    if (Array.isArray(v)) return pb.msg(5, ...v.map((x) => pb.msg(1, otlp.any(x))));
    if (v && typeof v === 'object') return pb.msg(6, otlp.attrs(1, v as Record<string, unknown>));
    return Buffer.alloc(0);
  },
  kv: (k: string, v: unknown) => cat(pb.string(1, k), pb.msg(2, otlp.any(v))),
  /** Repeated KeyValue in `field`. */
  attrs: (field: number, obj: Record<string, unknown>) => cat(...Object.entries(obj).map(([k, v]) => pb.msg(field, otlp.kv(k, v)))),
  /** Resource* field 1: Resource { attributes = 1 }. */
  resource: (attrs: Record<string, unknown>) => pb.msg(1, otlp.attrs(1, attrs)),
  /** Scope* field 1: InstrumentationScope { name 1, version 2, attributes 3 }. */
  scope: (name: string, version = '', attrs: Record<string, unknown> = {}) => pb.msg(1, pb.string(1, name), pb.string(2, version), otlp.attrs(3, attrs)),
};

export const nanos = (ms: number): bigint => BigInt(ms) * 1_000_000n;

// ------------------------------------------------------------------ snappy (test-only compressor)

function literal(out: number[], data: Buffer): void {
  for (let i = 0; i < data.length; i += 65_536) {
    const chunk = data.subarray(i, i + 65_536);
    const n = chunk.length - 1;
    if (n < 60) out.push(n << 2);
    else if (n < 0x100) out.push(60 << 2, n);
    else if (n < 0x10000) out.push(61 << 2, n & 0xff, n >> 8);
    else out.push(62 << 2, n & 0xff, (n >> 8) & 0xff, n >> 16);
    for (const b of chunk) out.push(b);
  }
}

function copy(out: number[], offset: number, len: number): void {
  while (len > 0) {
    const n = Math.min(len, 64);
    if (n >= 4 && n <= 11 && offset < 2048) out.push(1 | ((n - 4) << 2) | ((offset >> 8) << 5), offset & 0xff);
    else out.push(2 | ((n - 1) << 2), offset & 0xff, offset >> 8);
    len -= n;
  }
}

/** Snappy block compression with greedy 4-byte matching (copies can overlap), or literals only. */
export function snappyCompress(input: Buffer, opts: { literalsOnly?: boolean } = {}): Buffer {
  const out = varint(input.length);
  let lit = 0;
  if (!opts.literalsOnly) {
    const table = new Map<number, number>();
    let i = 0;
    while (i + 4 <= input.length) {
      const k = input.readUInt32LE(i);
      const cand = table.get(k);
      table.set(k, i);
      if (cand !== undefined && i - cand < 65_536) {
        let len = 4;
        while (i + len < input.length && input[cand + len] === input[i + len]) len++;
        literal(out, input.subarray(lit, i));
        copy(out, i - cand, len);
        i += len;
        lit = i;
      } else i++;
    }
  }
  literal(out, input.subarray(lit));
  return Buffer.from(out);
}

/** Snappy framing format: stream identifier + compressed chunks of at most 64 KiB. */
export function snappyFrame(input: Buffer, opts: { uncompressed?: boolean } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0x06, 0x00, 0x00, ...Buffer.from('sNaPpY')])];
  for (let i = 0; i < Math.max(input.length, 1); i += 65_536) {
    const chunk = input.subarray(i, i + 65_536);
    const data = opts.uncompressed ? chunk : snappyCompress(chunk);
    const len = data.length + 4;
    const header = Buffer.from([opts.uncompressed ? 0x01 : 0x00, len & 0xff, (len >> 8) & 0xff, len >> 16]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32LE(maskedCrc32c(chunk));
    parts.push(header, crc, data);
  }
  return Buffer.concat(parts);
}
