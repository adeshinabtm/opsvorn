// Test-only builders for the wire tests: a Datadog AgentPayload protobuf encoder (proto3 style: zero
// values are omitted, like the Agent's generated code) and a sample payload covering the Agent's
// samplers, 128-bit trace ids, span links and span events. It has no dependency on the app, so the
// fixture scripts can import it too. Also a self-signed TLS certificate made in memory.
import crypto from 'node:crypto';
import type { DdChunk, DdSpan, DdSpanEvent, DdSpanLink, DdTracerPayload } from '../src/telemetry/wire/dd-traces';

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

const tag = (field: number, wire: number) => varint((field << 3) | wire);

const enc = {
  uint: (field: number, n: number | bigint | boolean): Buffer => {
    const v = typeof n === 'boolean' ? Number(n) : n;
    return v === 0 || v === 0n ? Buffer.alloc(0) : Buffer.from([...tag(field, 0), ...varint(v)]);
  },
  double: (field: number, n: number): Buffer => {
    if (n === 0) return Buffer.alloc(0);
    const b = Buffer.alloc(8);
    b.writeDoubleLE(n);
    return Buffer.from([...tag(field, 1), ...b]);
  },
  fixed64: (field: number, n: bigint): Buffer => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, n));
    return Buffer.from([...tag(field, 1), ...b]);
  },
  bytes: (field: number, data: Uint8Array): Buffer => Buffer.concat([Buffer.from([...tag(field, 2), ...varint(data.length)]), data]),
  string: (field: number, s: string): Buffer => (s ? enc.bytes(field, Buffer.from(s, 'utf8')) : Buffer.alloc(0)),
  msg: (field: number, ...parts: Buffer[]): Buffer => enc.bytes(field, Buffer.concat(parts)),
  /** map<string, V>: one entry message per key. */
  map: <V>(field: number, m: Record<string, V>, value: (field: number, v: V) => Buffer): Buffer =>
    Buffer.concat(Object.entries(m).map(([k, v]) => enc.msg(field, enc.string(1, k), value(2, v)))),
};

function anyValue(field: number, v: unknown, nested = false): Buffer {
  if (typeof v === 'boolean') return enc.msg(field, enc.uint(1, 1), enc.uint(3, v));
  if (typeof v === 'number' && Number.isInteger(v)) return enc.msg(field, enc.uint(1, 2), enc.uint(4, v));
  if (typeof v === 'number') return enc.msg(field, enc.uint(1, 3), enc.double(5, v));
  if (Array.isArray(v) && !nested) return enc.msg(field, enc.uint(1, 4), enc.msg(6, ...v.map((x) => anyValue(1, x, true))));
  return enc.msg(field, enc.string(2, String(v)));
}

const link = (l: DdSpanLink) =>
  enc.msg(14, enc.uint(1, l.traceId), enc.uint(2, l.traceIdHigh), enc.uint(3, l.spanId), enc.map(4, l.attributes, enc.string), enc.string(5, l.tracestate), enc.uint(6, l.flags));

const event = (e: DdSpanEvent) => enc.msg(15, enc.fixed64(1, e.timeUnixNano), enc.string(2, e.name), enc.map(3, e.attributes, (f, v) => anyValue(f, v)));

export function encodeSpan(s: DdSpan): Buffer {
  return Buffer.concat([
    enc.string(1, s.service),
    enc.string(2, s.name),
    enc.string(3, s.resource),
    enc.uint(4, s.traceId),
    enc.uint(5, s.spanId),
    enc.uint(6, s.parentId),
    enc.uint(7, s.start),
    enc.uint(8, s.duration),
    enc.uint(9, s.error),
    enc.map(10, s.meta, enc.string),
    // Like the Agent's encoder, metrics are written even when 0.
    Buffer.concat(Object.entries(s.metrics).map(([k, v]) => enc.msg(11, enc.string(1, k), v === 0 ? Buffer.from([...tag(2, 1), 0, 0, 0, 0, 0, 0, 0, 0]) : enc.double(2, v)))),
    enc.string(12, s.type),
    ...s.links.map(link),
    ...s.events.map(event),
  ]);
}

export function encodeChunk(c: DdChunk): Buffer {
  return Buffer.concat([
    enc.uint(1, c.priority ?? -128),
    enc.string(2, c.origin),
    ...c.spans.map((s) => enc.msg(3, encodeSpan(s))),
    enc.map(4, c.tags, enc.string),
    enc.uint(5, c.droppedTrace),
  ]);
}

export function encodeTracerPayload(p: DdTracerPayload): Buffer {
  return Buffer.concat([
    enc.string(1, p.containerId),
    enc.string(2, p.languageName),
    enc.string(3, p.languageVersion),
    enc.string(4, p.tracerVersion),
    enc.string(5, p.runtimeId),
    ...p.chunks.map((c) => enc.msg(6, encodeChunk(c))),
    enc.map(7, p.tags, enc.string),
    enc.string(8, p.env),
    enc.string(9, p.hostname),
    enc.string(10, p.appVersion),
  ]);
}

export interface AgentPayloadSpec {
  hostName?: string;
  env?: string;
  tags?: Record<string, string>;
  agentVersion?: string;
  targetTps?: number;
  errorTps?: number;
  rareSamplerEnabled?: boolean;
  tracerPayloads: DdTracerPayload[];
  /** Raw idx (trace v1.0) tracer payloads (field 11). */
  idxPayloads?: Buffer[];
}

export function encodeAgentPayload(a: AgentPayloadSpec): Buffer {
  return Buffer.concat([
    enc.string(1, a.hostName ?? ''),
    enc.string(2, a.env ?? ''),
    ...a.tracerPayloads.map((p) => enc.msg(5, encodeTracerPayload(p))),
    enc.map(6, a.tags ?? {}, enc.string),
    enc.string(7, a.agentVersion ?? ''),
    enc.double(8, a.targetTps ?? 0),
    enc.double(9, a.errorTps ?? 0),
    enc.uint(10, a.rareSamplerEnabled ?? false),
    ...(a.idxPayloads ?? []).map((b) => enc.bytes(11, b)),
  ]);
}

export function ddSpan(s: Partial<DdSpan> & Pick<DdSpan, 'service' | 'name' | 'traceId' | 'spanId' | 'start'>): DdSpan {
  return { resource: '', type: '', parentId: 0n, duration: 1_000_000n, error: 0, meta: {}, metrics: {}, links: [], events: [], ...s };
}

export function tracerPayload(p: Partial<DdTracerPayload> & Pick<DdTracerPayload, 'chunks'>): DdTracerPayload {
  return { containerId: '', languageName: '', languageVersion: '', tracerVersion: '', runtimeId: '', tags: {}, env: '', hostname: '', appVersion: '', ...p };
}

const MS = 1_000_000n;

/** Trace ids of the sample payload's chunks (low 64 bits). */
export const SAMPLE_TRACES = {
  kept: 0x1111_0000_0000_0001n,
  manual: 0x1111_0000_0000_0002n,
  error: 0x1111_0000_0000_0003n,
  singleSpan: 0x1111_0000_0000_0004n,
  noPriority: 0x2222_0000_0000_0005n,
} as const;

/**
 * An AgentPayload like a trace-agent forwards, starting at `baseNs`:
 * - orders (Python): a trace kept at priority 1 by the Agent's priority sampler at 25% (weight 4),
 *   a manual keep (priority 2, weight 1), a priority-0 error trace kept by the error sampler
 *   (`_dd.errors_sr` 0.5 with a 20% priority rate: kept with probability 0.6, weight 2) and a
 *   single span kept from a dropped trace (weight 1);
 * - checkout (Go, env staging, host web-7): a trace without priority kept by the no-priority
 *   sampler at 50% (weight 2), with a 128-bit trace id, a span link and a span event.
 */
export function sampleAgentPayload(baseNs: bigint): Buffer {
  const at = (ms: number) => baseNs + BigInt(ms) * MS;
  const orders = tracerPayload({
    languageName: 'python',
    languageVersion: '3.12.1',
    tracerVersion: '2.14.0',
    runtimeId: 'f3b1c2d4-0000-4000-8000-000000000001',
    containerId: '',
    env: 'prod',
    appVersion: '1.4.2',
    chunks: [
      {
        priority: 1,
        origin: '',
        tags: {},
        droppedTrace: false,
        spans: [
          ddSpan({
            service: 'orders',
            name: 'flask.request',
            resource: 'GET /orders/<id>',
            type: 'web',
            traceId: SAMPLE_TRACES.kept,
            spanId: 0x100n,
            start: at(0),
            duration: 50n * MS,
            meta: { 'http.method': 'GET', 'http.status_code': '200', 'http.route': '/orders/<id>', 'http.url': 'http://orders.internal/orders/42', component: 'flask' },
            metrics: { _sampling_priority_v1: 1, '_dd.agent_psr': 0.25, '_dd.top_level': 1, process_id: 4242 },
          }),
          ddSpan({
            service: 'orders',
            name: 'postgres.query',
            resource: 'SELECT * FROM orders WHERE id = %s',
            type: 'sql',
            traceId: SAMPLE_TRACES.kept,
            spanId: 0x101n,
            parentId: 0x100n,
            start: at(5),
            duration: 12n * MS,
            meta: { 'db.system': 'postgresql', 'db.name': 'shop', 'out.host': 'db-1', component: 'psycopg', 'span.kind': 'client' },
          }),
        ],
      },
      {
        priority: 2,
        origin: '',
        tags: {},
        droppedTrace: false,
        spans: [
          ddSpan({
            service: 'orders',
            name: 'flask.request',
            resource: 'POST /orders',
            type: 'web',
            traceId: SAMPLE_TRACES.manual,
            spanId: 0x200n,
            start: at(100),
            duration: 80n * MS,
            meta: { 'http.method': 'POST', 'http.status_code': '201', 'http.route': '/orders' },
            metrics: { _sampling_priority_v1: 2, '_dd.rule_psr': 0.1, '_dd.top_level': 1 },
          }),
        ],
      },
      {
        priority: 0,
        origin: '',
        tags: {},
        droppedTrace: false,
        spans: [
          ddSpan({
            service: 'orders',
            name: 'flask.request',
            resource: 'GET /orders/<id>',
            type: 'web',
            traceId: SAMPLE_TRACES.error,
            spanId: 0x300n,
            start: at(200),
            duration: 30n * MS,
            error: 1,
            meta: {
              'http.method': 'GET',
              'http.status_code': '500',
              'http.route': '/orders/<id>',
              'error.type': 'ValueError',
              'error.message': 'invalid order id',
              'error.stack': 'Traceback (most recent call last):\n  File "app.py", line 12, in get_order\nValueError: invalid order id',
            },
            metrics: { _sampling_priority_v1: 0, '_dd.agent_psr': 0.2, '_dd.errors_sr': 0.5, '_dd.top_level': 1 },
          }),
        ],
      },
      {
        priority: 0,
        origin: '',
        tags: {},
        droppedTrace: true,
        spans: [
          ddSpan({
            service: 'orders',
            name: 'payment.authorize',
            resource: 'authorize',
            traceId: SAMPLE_TRACES.singleSpan,
            spanId: 0x400n,
            parentId: 0x3ffn,
            start: at(300),
            duration: 7n * MS,
            metrics: { '_dd.span_sampling.mechanism': 8, '_dd.span_sampling.rule_rate': 1 },
          }),
        ],
      },
    ],
  });
  const checkout = tracerPayload({
    languageName: 'go',
    languageVersion: 'go1.23.4',
    tracerVersion: 'v1.70.0',
    runtimeId: 'a1a1a1a1-0000-4000-8000-000000000002',
    containerId: 'abc123def456',
    env: 'staging',
    hostname: 'web-7',
    chunks: [
      {
        priority: null,
        origin: 'lambda',
        tags: { '_dd.p.tid': '6789abcd00000000' },
        droppedTrace: false,
        spans: [
          ddSpan({
            service: 'checkout',
            name: 'http.request',
            resource: 'GET',
            type: 'web',
            traceId: SAMPLE_TRACES.noPriority,
            spanId: 0x500n,
            start: at(400),
            duration: 20n * MS,
            meta: { 'http.method': 'GET', 'http.status_code': '200', 'http.url': 'https://shop.example.com/cart?item=1' },
            metrics: { '_dd.no_p_sr': 0.5, '_dd.top_level': 1 },
            links: [
              {
                traceId: SAMPLE_TRACES.kept,
                traceIdHigh: 0x0102030405060708n,
                spanId: 0x100n,
                attributes: { 'link.kind': 'follows_from' },
                tracestate: 'dd=s:1;t.dm:-1',
                flags: 0x80000001,
              },
            ],
            events: [
              {
                timeUnixNano: at(405),
                name: 'cache.miss',
                attributes: { key: 'cart:1', hits: 3, ratio: 0.5, warm: true, tiers: ['l1', 'l2'] },
              },
            ],
          }),
        ],
      },
    ],
  });
  return encodeAgentPayload({
    hostName: 'dd-agent-1',
    env: 'prod',
    agentVersion: '7.75.0',
    targetTps: 10,
    errorTps: 10,
    tags: { '_dd.apm_mode': 'full' },
    tracerPayloads: [orders, checkout],
  });
}

// ---------------------------------------------------------------- TLS

/** A DER TLV (lengths up to 64 KiB). */
function der(tagByte: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tagByte, ...len]), body]);
}

function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const bytes = [a! * 40 + b!];
  for (const n of rest) {
    const sub = [n & 0x7f];
    for (let v = n >>> 7; v; v >>>= 7) sub.unshift((v & 0x7f) | 0x80);
    bytes.push(...sub);
  }
  return der(0x06, Buffer.from(bytes));
}

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const utcTime = (ms: number) => der(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
const pem = (label: string, data: Buffer) => `-----BEGIN ${label}-----\n${data.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END ${label}-----\n`;

/**
 * A self-signed P-256 certificate for "localhost" and 127.0.0.1, valid for a day either side of now,
 * made in memory (no openssl, no key files in the repository). Clients trust it with `ca: cert`.
 */
export function selfSignedCert(): { cert: string; key: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('localhost')))));
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const san = seq(oid('2.5.29.17'), der(0x04, seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))));
  const basicConstraints = seq(oid('2.5.29.19'), der(0x04, seq(der(0x01, Buffer.from([0xff])))));
  const day = 86_400_000;
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(8)])),
    ecdsaSha256,
    name,
    seq(utcTime(Date.now() - day), utcTime(Date.now() + day)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(basicConstraints, san)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), signature));
  return { cert: pem('CERTIFICATE', cert), key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
