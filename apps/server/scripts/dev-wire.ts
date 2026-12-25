/**
 * Dev server for Opsvorn's wire protocols and Ingestion control. It runs Opsvorn in memory with the
 * OTLP/gRPC, APM agent port and Fluent Forward listeners on, sets up sampling rules, and sends a
 * small fleet's telemetry through the real protocols, sampled the way each client samples: the last
 * hour first, then live every 5 seconds.
 *
 *   storefront-api   dd-trace-js → APM agent port (v0.4); follows rate_by_service (rule: fixed 25%)
 *   billing-worker   dd-trace-py → /datadog/<key>/v0.5/traces; follows rate_by_service (adaptive rule, 1 trace/s)
 *   ledger-svc       dd-trace-go → Datadog Agent → /api/v0.2/traces (dual shipping), plus the Agent's host metadata
 *   inventory-svc    OpenTelemetry Go → OTLP/gRPC; its jaegerremote sampler polls GET /sampling (rule: 10%, health checks 1%)
 *   search-indexer   OpenTelemetry Java → OTLP/gRPC; polls the gRPC SamplingManager like jaeger_remote (default target:
 *                    2 traces/s) and records its rate in tracestate, which the stock jaeger_remote sampler does not do
 *   email-sender     OpenTelemetry Python → OTLP/gRPC; no sampling
 *   Fluent Bit       the pods' container logs → Fluent Forward, with trace ids
 *
 *   pnpm build   (once, so the server can serve the web UI)
 *   PORT=4004 pnpm --filter @opsvorn/server exec tsx scripts/dev-wire.ts
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. The listeners use 127.0.0.1:14004 (OTLP/gRPC), 14104
 * (APM agent port) and 14204 (Fluent Forward) unless OPSVORN_OTLP_GRPC_PORT, OPSVORN_APM_AGENT_PORT or
 * OPSVORN_FLUENT_PORT say otherwise. Nothing is written to disk; stop it with Ctrl+C.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import zlib from 'node:zlib';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DdChunk, DdSpan } from '../src/telemetry/wire/dd-traces';
import { ProtoReader } from '../src/telemetry/intake/protobuf';
import { frameMessage } from '../src/telemetry/wire/grpc';
import { OTLP_GRPC_PATHS } from '../src/telemetry/wire/grpc-otlp';
import { decodeMsgpackSequence, encodeMsgpack, MsgpackExt } from '../src/telemetry/wire/msgpack';
import { cat, otlp, pb } from '../test/intake-helpers';
import { encodeAgentPayload, tracerPayload } from '../test/wire-helpers';
import { seedOf, wobble } from './demo-otel';
import { MINUTE, Random, seeded } from './demo-shop';

type Json = Record<string, any>;
type Attrs = Record<string, string | number | boolean>;

const PASSWORD = 'opsvorn-dev-pass';
const port = Number(process.env.PORT ?? 4004);
const host = '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const local = `http://127.0.0.1:${port}`;
process.env.OPSVORN_OTLP_GRPC_PORT ||= '14004';
process.env.OPSVORN_APM_AGENT_PORT ||= '14104';
process.env.OPSVORN_FLUENT_PORT ||= '14204';
const GRPC_PORT = Number(process.env.OPSVORN_OTLP_GRPC_PORT);
const AGENT_PORT = Number(process.env.OPSVORN_APM_AGENT_PORT);
const FLUENT_PORT = Number(process.env.OPSVORN_FLUENT_PORT);

const ENV = 'prod';
const NAMESPACE = 'shop';
const HISTORY_MS = 60 * MINUTE;
const STEP_MS = 10_000;
const LIVE_MS = 5_000;
/** The simulated Datadog Agent's priority sampler target (apm_config.target_traces_per_second). */
const AGENT_TARGET_TPS = 0.6;
const AGENT_HOST = 'ip-10-0-3-17';

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const log = (msg: string) => console.log(`[dev-wire ${elapsed()}] ${msg}`);
const rand = new Random(seeded(0x3e1));

// ------------------------------------------------------------------ the fleet

interface Pod {
  name: string;
  node: string;
  ip: string;
  containerId: string;
}

interface Svc {
  name: string;
  version: string;
  image: string;
  /** Requests (traces) per second. */
  tps: number;
  pods: Pod[];
}

const pod = (svc: string, rs: string, id: string, node: string, ip: string): Pod => ({
  name: `${svc}-${rs}-${id}`,
  node,
  ip,
  containerId: crypto.createHash('sha256').update(`${svc}/${id}`).digest('hex'),
});

const FLEET = {
  storefront: {
    name: 'storefront-api',
    version: '3.14.2',
    image: 'registry.acme.dev/shop/storefront-api:3.14.2',
    tps: 3,
    pods: [pod('storefront-api', '7d9f8b6c4', 'x2x9q', 'ip-10-0-1-21', '10.0.1.84'), pod('storefront-api', '7d9f8b6c4', 'h7m2c', 'ip-10-0-1-37', '10.0.1.112')],
  },
  billing: {
    name: 'billing-worker',
    version: '5.2.0',
    image: 'registry.acme.dev/payments/billing-worker:5.2.0',
    tps: 3,
    pods: [pod('billing-worker', '59c7f6d8b', 'p8w2k', 'ip-10-0-2-14', '10.0.2.66'), pod('billing-worker', '59c7f6d8b', 'z5n4v', 'ip-10-0-2-44', '10.0.2.93')],
  },
  ledger: {
    name: 'ledger-svc',
    version: '4.1.0',
    image: 'registry.acme.dev/payments/ledger-svc:4.1.0',
    tps: 1.5,
    pods: [pod('ledger-svc', '6b8d5f9c7', 'r4t8n', AGENT_HOST, '10.0.3.41')],
  },
  inventory: {
    name: 'inventory-svc',
    version: '2.8.0',
    image: 'registry.acme.dev/shop/inventory-svc:2.8.0',
    tps: 2,
    pods: [pod('inventory-svc', '5f6c9d7b8', 'kq2lp', 'ip-10-0-2-44', '10.0.2.71')],
  },
  search: {
    name: 'search-indexer',
    version: '1.19.3',
    image: 'registry.acme.dev/search/search-indexer:1.19.3',
    tps: 5,
    pods: [pod('search-indexer', '8c4b7d6f5', 'm9x3t', 'ip-10-0-3-52', '10.0.3.88')],
  },
  email: {
    name: 'email-sender',
    version: '0.9.4',
    image: 'registry.acme.dev/shop/email-sender:0.9.4',
    tps: 0.4,
    pods: [pod('email-sender', '74d9c8b5f', 'c2j6r', 'ip-10-0-1-37', '10.0.1.140')],
  },
} satisfies Record<string, Svc>;
type SvcKey = keyof typeof FLEET;
/** Kubelet probes of inventory-svc, per second. */
const HEALTHZ_TPS = 1;
const INGRESS = pod('ingress-nginx-controller', '5c8d6f7b9', 'tw4zq', 'ip-10-0-1-21', '10.0.1.9');

let historyStart = 0;

/** Traces per second of a service at `t`: some noise, and a promotion 30 minutes into the history. */
function traffic(key: SvcKey, t: number): number {
  const svc = FLEET[key];
  const promoStart = historyStart + 30 * MINUTE;
  const promo = key === 'storefront' || key === 'billing' || key === 'email' ? 0.6 * Math.sin(Math.PI * Math.min(1, Math.max(0, (t - promoStart) / (12 * MINUTE)))) : 0;
  return svc.tps * (1 + 0.15 * wobble(seedOf(svc.name), t, 7 * MINUTE)) * (1 + promo);
}

// ------------------------------------------------------------------ ids and sampling

const MASK63 = (1n << 63n) - 1n;
const MASK64 = (1n << 64n) - 1n;
const ddId = (): bigint => BigInt(`0x${rand.hex(16)}`) & MASK63 || 1n;
const hex16 = (n: bigint) => n.toString(16).padStart(16, '0');
const ns = (ms: number) => BigInt(Math.round(ms * 1000)) * 1000n;
const iso = (ms: number) => new Date(ms).toISOString();

/** Datadog tracers keep a trace at `rate` when (trace id × Knuth's factor) mod 2^64 is below rate × 2^64. */
function ddSampled(traceId: bigint, rate: number): boolean {
  if (rate >= 1) return true;
  return ((traceId * 1111111111111111111n) & MASK64) < BigInt(Math.floor(rate * 2 ** 64));
}

/** OpenTelemetry consistent probability sampling: keep when the trace id's 56 random bits reach the threshold. */
function otSample(traceId: string, rate: number): { keep: boolean; traceState: string } {
  const threshold = rate >= 1 ? 0n : (1n << 56n) - BigInt(Math.max(1, Math.round(rate * 2 ** 56)));
  const th = threshold === 0n ? '0' : threshold.toString(16).padStart(14, '0').replace(/0+$/, '');
  return { keep: BigInt(`0x${traceId.slice(18)}`) >= threshold, traceState: `ot=th:${th}` };
}

// ------------------------------------------------------------------ span trees

interface ErrInfo {
  type: string;
  message: string;
  stack: string;
}

/** One operation of a request: its own time, attributes and the calls it makes in order. */
interface Op {
  name: string;
  resource?: string;
  type?: string;
  kind: 'server' | 'client' | 'internal' | 'producer' | 'consumer';
  /** OpenTelemetry instrumentation scope [name, version]. */
  scope?: [string, string];
  self: number;
  attrs: Attrs;
  error?: ErrInfo;
  /** OpenTelemetry status message for errors without an exception. */
  status?: string;
  kids?: Op[];
}

interface Laid {
  op: Op;
  parent: number | null;
  start: number;
  dur: number;
}

/** Lays an operation tree out in time: children run one after another inside their parent. */
function layout(op: Op, start: number, parent: number | null = null, out: Laid[] = []): Laid[] {
  const index = out.length;
  const me: Laid = { op, parent, start, dur: 0 };
  out.push(me);
  let cursor = start + (op.kids?.length ? rand.between(0.1, 1.2) : 0);
  for (const kid of op.kids ?? []) {
    const child = out.length;
    layout(kid, cursor, index, out);
    cursor += out[child]!.dur + rand.between(0.05, 0.6);
  }
  me.dur = cursor - start + op.self;
  return out;
}

interface DdTraceOpts {
  svc: Svc;
  pod: Pod;
  traceId: bigint;
  /** High 64 bits of a 128-bit trace id (`_dd.p.tid`), hex. */
  tidHigh?: string;
  priority: number;
  /** The rate the priority came from (`_dd.agent_psr`). */
  rate: number;
  lang: string;
  runtimeId: string;
  rootMetrics?: Record<string, number>;
}

/** Datadog spans of a laid-out tree, as a tracer reports them (sampling decision on the root). */
function ddSpans(laid: Laid[], o: DdTraceOpts): DdSpan[] {
  const ids = laid.map(() => ddId());
  return laid.map((l, i) => {
    const meta: Record<string, string> = { env: ENV, version: o.svc.version, 'span.kind': l.op.kind };
    const metrics: Record<string, number> = {};
    for (const [k, v] of Object.entries(l.op.attrs)) {
      if (typeof v === 'number') metrics[k] = v;
      else meta[k] = String(v);
    }
    if (l.op.error) Object.assign(meta, { 'error.type': l.op.error.type, 'error.message': l.op.error.message, 'error.stack': l.op.error.stack });
    if (l.parent === null) {
      Object.assign(meta, { language: o.lang, 'runtime-id': o.runtimeId, '_dd.hostname': o.pod.node });
      if (o.priority > 0) meta['_dd.p.dm'] = '-1';
      if (o.tidHigh) meta['_dd.p.tid'] = o.tidHigh;
      Object.assign(metrics, { '_dd.top_level': 1, '_sampling_priority_v1': o.priority, '_dd.agent_psr': o.rate, process_id: 1 }, o.rootMetrics);
    }
    if (l.op.kind === 'server' || l.op.kind === 'consumer') metrics['_dd.measured'] = 1;
    return {
      service: o.svc.name,
      name: l.op.name,
      resource: l.op.resource ?? l.op.name,
      type: l.op.type ?? '',
      traceId: o.traceId,
      spanId: ids[i]!,
      parentId: l.parent === null ? 0n : ids[l.parent]!,
      start: ns(l.start),
      duration: ns(l.dur),
      error: l.op.error ? 1 : 0,
      meta,
      metrics,
      links: [],
      events: [],
    };
  });
}

interface OtSpan {
  scope: [string, string];
  traceId: string;
  spanId: string;
  parent: string | null;
  traceState: string;
  name: string;
  kind: number;
  start: number;
  end: number;
  attrs: Attrs;
  error?: ErrInfo;
  status?: string;
}

const OT_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;

function otSpans(laid: Laid[], traceId: string, traceState: string, scope: [string, string]): OtSpan[] {
  const ids = laid.map(() => rand.hex(16));
  return laid.map((l, i) => ({
    scope: l.op.scope ?? scope,
    traceId,
    spanId: ids[i]!,
    parent: l.parent === null ? null : ids[l.parent]!,
    traceState,
    name: l.op.name,
    kind: OT_KIND[l.op.kind],
    start: l.start,
    end: l.start + l.dur,
    attrs: l.op.attrs,
    error: l.op.error,
    status: l.op.status,
  }));
}

function encodeOtSpan(s: OtSpan): Buffer {
  const failed = s.error || s.status;
  return cat(
    pb.hex(1, s.traceId),
    pb.hex(2, s.spanId),
    s.traceState ? pb.string(3, s.traceState) : Buffer.alloc(0),
    s.parent ? pb.hex(4, s.parent) : Buffer.alloc(0),
    pb.string(5, s.name),
    pb.uint(6, s.kind),
    pb.fixed64(7, ns(s.start)),
    pb.fixed64(8, ns(s.end)),
    otlp.attrs(9, s.attrs),
    s.error
      ? pb.msg(11, pb.fixed64(1, ns(s.end - 0.05)), pb.string(2, 'exception'), otlp.attrs(3, { 'exception.type': s.error.type, 'exception.message': s.error.message, 'exception.stacktrace': s.error.stack }))
      : Buffer.alloc(0),
    failed ? pb.msg(15, pb.string(2, s.error?.message ?? s.status ?? ''), pb.uint(3, 2)) : Buffer.alloc(0),
  );
}

/** ExportTraceServiceRequest: one ResourceSpans per pod, one ScopeSpans per instrumentation scope. */
function otlpTraces(byPod: Map<Pod, OtSpan[]>, resource: (p: Pod) => Attrs): Buffer {
  const parts: Buffer[] = [];
  for (const [p, spans] of byPod) {
    const scopes = new Map<string, OtSpan[]>();
    for (const s of spans) {
      const key = s.scope.join('@');
      scopes.set(key, [...(scopes.get(key) ?? []), s]);
    }
    const scopeParts = [...scopes.values()].map((list) => pb.msg(2, otlp.scope(list[0]!.scope[0], list[0]!.scope[1]), ...list.map((s) => pb.msg(2, encodeOtSpan(s)))));
    parts.push(pb.msg(1, otlp.resource(resource(p)), ...scopeParts));
  }
  return cat(...parts);
}

// ------------------------------------------------------------------ requests of each service

const PRODUCTS = [8812, 1204, 3371, 4410, 5099, 6123, 7001, 9930, 1042, 2207, 3150, 7781];
const SEARCHES = ['rain jacket', 'trail runners', 'daypack', 'merino socks', 'headlamp', 'down vest'];
const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
];

function weighted<T>(items: Array<[number, T]>): T {
  const total = items.reduce((s, [w]) => s + w, 0);
  let x = rand.between(0, total);
  for (const [w, v] of items) {
    x -= w;
    if (x <= 0) return v;
  }
  return items.at(-1)![1];
}

const pgSpan = (svc: string, db: string, host: string, sql: string, median: number, error?: ErrInfo): Op => ({
  name: 'pg.query',
  resource: sql,
  type: 'sql',
  kind: 'client',
  self: rand.lat(median, 0.5),
  attrs: { component: 'pg', 'db.type': 'postgres', 'db.system': 'postgresql', 'db.name': db, 'db.user': svc, 'out.host': host, 'network.destination.port': '5432', 'peer.service': `postgres-${db}` },
  error,
});
const redisSpan = (cmd: string, key: string, component: string, name = 'redis.command'): Op => ({
  name,
  resource: cmd,
  type: 'redis',
  kind: 'client',
  self: rand.lat(0.6, 0.4),
  attrs: { component, 'db.type': 'redis', 'db.system': 'redis', 'redis.raw_command': `${cmd} ${key}`, 'out.host': 'redis.shop.svc', 'network.destination.port': '6379', 'peer.service': 'redis-cache' },
});

interface StorefrontReq {
  root: Op;
  method: string;
  path: string;
  status: number;
}

function storefrontRequest(): StorefrontReq {
  const route = weighted<[string, string]>([
    [45, ['GET', '/products/:id']],
    [20, ['GET', '/search']],
    [18, ['POST', '/cart/items']],
    [10, ['POST', '/checkout']],
    [7, ['GET', '/']],
  ]);
  const [method, path] = route;
  const sku = rand.pick(PRODUCTS);
  const kids: Op[] = [];
  let status = 200;
  let error: ErrInfo | undefined;
  let url = path;
  if (path === '/products/:id') {
    url = `/products/${sku}`;
    kids.push(redisSpan('GET', `product:${sku}`, 'ioredis'));
    if (rand.chance(0.35)) kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'SELECT id, name, price_cents, description FROM products WHERE id = $1', 4));
    kids.push({
      name: 'http.request',
      resource: 'GET',
      type: 'http',
      kind: 'client',
      self: rand.lat(12, 0.4),
      attrs: { component: 'fetch', 'http.method': 'GET', 'http.url': `http://pricing.legacy.svc:8080/v2/price/${sku}`, 'http.status_code': '200', 'out.host': 'pricing.legacy.svc', 'peer.service': 'pricing-legacy' },
    });
    if (rand.chance(0.01)) status = 404;
  } else if (path === '/search') {
    url = `/search?q=${encodeURIComponent(rand.pick(SEARCHES))}`;
    kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'SELECT id, name FROM products WHERE search_vector @@ plainto_tsquery($1) ORDER BY ts_rank(search_vector, plainto_tsquery($1)) DESC LIMIT 24', 35));
  } else if (path === '/cart/items') {
    kids.push(redisSpan('HGETALL', 'cart:{id}', 'ioredis'));
    kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'INSERT INTO cart_items (cart_id, product_id, quantity) VALUES ($1, $2, $3) ON CONFLICT (cart_id, product_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity', 3));
    kids.push(redisSpan('HSET', 'cart:{id}', 'ioredis'));
    status = 201;
  } else if (path === '/checkout') {
    const deadlock = rand.chance(0.03);
    if (deadlock) {
      status = 500;
      error = {
        type: 'DatabaseError',
        message: 'deadlock detected',
        stack: [
          'DatabaseError: deadlock detected',
          '    at Parser.parseErrorMessage (/app/node_modules/pg-protocol/dist/parser.js:283:98)',
          '    at Parser.handlePacket (/app/node_modules/pg-protocol/dist/parser.js:122:29)',
          '    at Socket.<anonymous> (/app/node_modules/pg-protocol/dist/index.js:11:42)',
          '    at async OrderRepository.create (/app/dist/orders/repository.js:48:9)',
          '    at async CheckoutController.submit (/app/dist/checkout/controller.js:71:23)',
        ].join('\n'),
      };
    }
    kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'BEGIN', 0.5));
    kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'INSERT INTO orders (customer_id, total_cents, currency) VALUES ($1, $2, $3) RETURNING id', 6, error));
    if (!deadlock) {
      kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'UPDATE stock SET reserved = reserved + $1 WHERE sku = $2', 4));
      kids.push(redisSpan('LPUSH', 'celery', 'ioredis'));
      kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'COMMIT', 1.2));
    } else kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'ROLLBACK', 0.8));
  } else {
    kids.push(redisSpan('GET', 'home:featured', 'ioredis'));
    kids.push(pgSpan('storefront', 'shop', 'postgres-shop.shop.svc', 'SELECT id, name, price_cents FROM products WHERE featured ORDER BY rank LIMIT 12', 5));
  }
  const root: Op = {
    name: 'express.request',
    resource: `${method} ${path}`,
    type: 'web',
    kind: 'server',
    self: rand.lat(3, 0.5),
    attrs: {
      component: 'express',
      'http.method': method,
      'http.route': path,
      'http.url': `http://storefront-api.shop.svc${url}`,
      'http.status_code': String(status),
      'http.useragent': rand.pick(USER_AGENTS),
      'http.client_ip': `10.0.0.${rand.int(10, 250)}`,
    },
    error,
    kids,
  };
  return { root, method, path: url, status };
}

function billingTask(): { root: Op; task: string; invoice: string; amount: string; failed: boolean } {
  const task = weighted<string>([
    [70, 'billing.tasks.charge_invoice'],
    [20, 'billing.tasks.send_receipt'],
    [10, 'billing.tasks.reconcile_payouts'],
  ]);
  const invoice = `in_${rand.hex(12)}`;
  const amount = (rand.int(900, 24_000) / 100).toFixed(2);
  const pg = (sql: string, median: number): Op => ({
    name: 'postgres.query',
    resource: sql,
    type: 'sql',
    kind: 'client',
    self: rand.lat(median, 0.5),
    attrs: { component: 'psycopg', 'db.system': 'postgresql', 'db.name': 'billing', 'db.user': 'billing', 'out.host': 'postgres-billing.payments.svc', 'network.destination.port': '5432', 'peer.service': 'postgres-billing' },
  });
  const stripe = (method: string, path: string, median: number, status: number): Op => ({
    name: 'requests.request',
    resource: `${method} ${path.split('?')[0]}`,
    type: 'http',
    kind: 'client',
    self: rand.lat(median, 0.4),
    attrs: { component: 'requests', 'http.method': method, 'http.url': `https://api.stripe.com${path}`, 'http.status_code': String(status), 'out.host': 'api.stripe.com', 'peer.service': 'stripe' },
    error: status >= 400 ? { type: 'requests.exceptions.HTTPError', message: `402 Client Error: Payment Required for url: https://api.stripe.com${path}`, stack: '' } : undefined,
  });
  let kids: Op[];
  let error: ErrInfo | undefined;
  if (task === 'billing.tasks.charge_invoice') {
    const declined = rand.chance(0.04);
    if (declined) {
      const req = `req_${rand.hex(14)}`;
      error = {
        type: 'stripe._error.CardError',
        message: `Request ${req}: Your card was declined.`,
        stack: [
          'Traceback (most recent call last):',
          '  File "/app/billing/tasks.py", line 88, in charge_invoice',
          '    intent = stripe.PaymentIntent.create(amount=invoice.amount_cents, currency=invoice.currency, customer=invoice.customer_id, confirm=True)',
          '  File "/usr/local/lib/python3.12/site-packages/stripe/_api_requestor.py", line 437, in _interpret_response',
          '    raise err',
          `stripe._error.CardError: Request ${req}: Your card was declined.`,
        ].join('\n'),
      };
    }
    kids = [pg('SELECT id, customer_id, amount_cents, currency FROM invoices WHERE id = %s FOR UPDATE', 3), stripe('POST', '/v1/payment_intents', 180, declined ? 402 : 200)];
    if (!declined) kids.push(pg('UPDATE invoices SET status = %s, paid_at = now() WHERE id = %s', 4));
  } else if (task === 'billing.tasks.send_receipt') {
    kids = [
      pg('SELECT number, lines, total_cents FROM invoices WHERE id = %s', 2),
      { name: 'jinja2.render', resource: 'receipt.html', type: 'template', kind: 'internal', self: rand.lat(2.5, 0.3), attrs: { component: 'jinja2', 'jinja2.template_name': 'receipt.html' } },
      { name: 'kombu.publish', resource: 'notifications', type: 'worker', kind: 'producer', self: rand.lat(1.5, 0.4), attrs: { component: 'kombu', 'kombu.exchange': 'notifications', 'kombu.routing_key': 'email.receipt', 'out.host': 'rabbitmq.shop.svc' } },
    ];
  } else {
    kids = [stripe('GET', '/v1/payouts?limit=100', 350, 200), ...Array.from({ length: 3 }, () => pg('INSERT INTO payouts (id, amount_cents, arrival_date, status) VALUES (%s, %s, %s, %s) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status', 6))];
  }
  const root: Op = {
    name: 'celery.run',
    resource: task,
    type: 'worker',
    kind: 'consumer',
    self: task === 'billing.tasks.reconcile_payouts' ? rand.lat(400, 0.5) : rand.lat(4, 0.4),
    attrs: { component: 'celery', 'celery.action': 'run', 'celery.id': crypto.randomUUID(), 'celery.state': error ? 'FAILURE' : 'SUCCESS', 'celery.routing_key': 'billing' },
    error,
    kids,
  };
  return { root, task, invoice, amount, failed: !!error };
}

function ledgerCall(): { root: Op; method: string; account: string; failed: boolean } {
  const method = rand.chance(0.65) ? 'PostEntry' : 'GetBalance';
  const account = `acct_${rand.hex(8)}`;
  const pg = (sql: string, median: number, error?: ErrInfo): Op => ({
    name: 'postgres.query',
    resource: sql,
    type: 'sql',
    kind: 'client',
    self: rand.lat(median, 0.5),
    attrs: { component: 'jackc/pgx.v5', 'db.system': 'postgresql', 'db.name': 'ledger', 'out.host': 'postgres-ledger.payments.svc', 'network.destination.port': '5432', 'peer.service': 'postgres-ledger' },
    error,
  });
  let kids: Op[];
  let error: ErrInfo | undefined;
  let code = 'OK';
  if (method === 'PostEntry') {
    if (rand.chance(0.02)) {
      code = 'AlreadyExists';
      error = {
        type: '*pgconn.PgError',
        message: 'ERROR: duplicate key value violates unique constraint "entries_ref_key" (SQLSTATE 23505)',
        stack: [
          'goroutine 1847 [running]:',
          'github.com/acme/ledger/internal/store.(*Store).PostEntry(0xc0003a2000, {0x1a2b3c0, 0xc000614300}, 0xc0004e8000)',
          '\t/src/internal/store/entries.go:61 +0x2a4',
          'github.com/acme/ledger/internal/server.(*Server).PostEntry(0xc00012e1e0, {0x1a2b3c0, 0xc000614300}, 0xc0004e8000)',
          '\t/src/internal/server/server.go:142 +0x1c8',
        ].join('\n'),
      };
    }
    kids = [pg('INSERT INTO entries (account_id, amount_cents, currency, ref) VALUES ($1, $2, $3, $4) RETURNING id', 5, error)];
    if (!error) {
      kids.push({
        name: 'kafka.produce',
        resource: 'Produce Topic ledger-entries',
        type: 'queue',
        kind: 'producer',
        self: rand.lat(2, 0.4),
        attrs: { component: 'confluentinc/confluent-kafka-go/kafka.v2', 'messaging.system': 'kafka', 'messaging.destination.name': 'ledger-entries', 'messaging.kafka.partition': rand.int(0, 5), 'peer.service': 'kafka' },
      });
    }
  } else {
    kids = [redisSpan('GET', `balance:${account}`, 'redis/go-redis.v9')];
    if (rand.chance(0.4)) kids.push(pg('SELECT sum(amount_cents) FROM entries WHERE account_id = $1', 9));
  }
  const root: Op = {
    name: 'grpc.server',
    resource: `/ledger.v1.Ledger/${method}`,
    type: 'rpc',
    kind: 'server',
    self: rand.lat(1.2, 0.4),
    attrs: { component: 'google.golang.org/grpc', 'rpc.system': 'grpc', 'rpc.service': 'ledger.v1.Ledger', 'rpc.method': method, 'rpc.grpc.full_method': `/ledger.v1.Ledger/${method}`, 'grpc.code': code },
    error,
    kids,
  };
  return { root, method, account, failed: !!error };
}

const OTELHTTP: [string, string] = ['go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', '0.58.0'];
const OTELSQL: [string, string] = ['github.com/XSAM/otelsql', '0.36.0'];
const REDISOTEL: [string, string] = ['github.com/redis/go-redis/extra/redisotel', 'v9.7.0'];

function inventoryRequest(healthz: boolean): { root: Op; sku: number; cache: 'hit' | 'miss' | null; failed: boolean } {
  const server = (method: string, route: string, path: string, status: number, ua: string, kids: Op[], error?: ErrInfo): Op => ({
    name: `${method} ${route}`,
    kind: 'server',
    scope: OTELHTTP,
    self: rand.lat(healthz ? 0.3 : 1.5, 0.4),
    attrs: {
      'http.request.method': method,
      'http.route': route,
      'url.path': path,
      'url.scheme': 'http',
      'server.address': 'inventory-svc.shop.svc',
      'server.port': 8080,
      'network.protocol.version': '1.1',
      'user_agent.original': ua,
      'client.address': `10.0.${rand.int(1, 3)}.${rand.int(10, 250)}`,
      'http.response.status_code': status,
    },
    error,
    kids,
  });
  const sql = (op: string, table: string, text: string, median: number, error?: ErrInfo): Op => ({
    name: `${op} ${table}`,
    kind: 'client',
    scope: OTELSQL,
    self: rand.lat(median, 0.5),
    attrs: { 'db.system': 'postgresql', 'db.namespace': 'inventory', 'db.collection.name': table, 'db.operation.name': op, 'db.query.text': text, 'server.address': 'postgres-inventory.shop.svc', 'server.port': 5432 },
    error,
  });
  const redis = (cmd: string, key: string): Op => ({
    name: cmd,
    kind: 'client',
    scope: REDISOTEL,
    self: rand.lat(0.5, 0.4),
    attrs: { 'db.system': 'redis', 'db.operation.name': cmd, 'db.query.text': `${cmd} ${key}`, 'server.address': 'redis.shop.svc', 'server.port': 6379 },
  });
  const sku = rand.pick(PRODUCTS);
  if (healthz) return { root: server('GET', '/healthz', '/healthz', 200, 'kube-probe/1.31', []), sku, cache: null, failed: false };
  if (rand.chance(0.7)) {
    const miss = rand.chance(0.3);
    const kids = [redis('get', `stock:${sku}`)];
    if (miss) kids.push(sql('SELECT', 'stock', 'SELECT sku, on_hand, reserved FROM stock WHERE sku = $1', 3), redis('set', `stock:${sku}`));
    return { root: server('GET', '/v1/stock/{sku}', `/v1/stock/${sku}`, 200, 'Go-http-client/1.1', kids), sku, cache: miss ? 'miss' : 'hit', failed: false };
  }
  const conflict = rand.chance(0.01);
  const error: ErrInfo | undefined = conflict
    ? {
        type: '*pgconn.PgError',
        message: 'ERROR: could not serialize access due to concurrent update (SQLSTATE 40001)',
        stack: 'github.com/acme/inventory/internal/stock.(*Repo).Reserve\n\t/src/internal/stock/repo.go:97\ngithub.com/acme/inventory/internal/api.(*Handler).reserve\n\t/src/internal/api/reservations.go:44',
      }
    : undefined;
  const kids = [sql('BEGIN', 'stock', 'BEGIN ISOLATION LEVEL SERIALIZABLE', 0.4), sql('UPDATE', 'stock', 'UPDATE stock SET reserved = reserved + $1 WHERE sku = $2 AND on_hand - reserved >= $1', 4, error)];
  kids.push(conflict ? sql('ROLLBACK', 'stock', 'ROLLBACK', 0.4) : sql('COMMIT', 'stock', 'COMMIT', 0.9));
  if (!conflict) kids.push(redis('del', `stock:${sku}`));
  return { root: server('POST', '/v1/reservations', '/v1/reservations', conflict ? 500 : 201, 'Go-http-client/1.1', kids, error), sku, cache: null, failed: conflict };
}

function searchRecord(): { root: Op; sku: number; docs: number; failed: boolean } {
  const sku = rand.pick(PRODUCTS);
  const docs = rand.int(1, 6);
  const rejected = rand.chance(0.01);
  const error: ErrInfo | undefined = rejected
    ? {
        type: 'co.elastic.clients.elasticsearch._types.ElasticsearchException',
        message: '[es/bulk] failed: [es_rejected_execution_exception] rejected execution of coordinating operation [shard_detail=[products][2][P]]',
        stack: [
          'co.elastic.clients.elasticsearch._types.ElasticsearchException: [es/bulk] failed: [es_rejected_execution_exception] rejected execution of coordinating operation',
          '\tat co.elastic.clients.transport.ElasticsearchTransportBase.getApiResponse(ElasticsearchTransportBase.java:345)',
          '\tat co.elastic.clients.transport.ElasticsearchTransportBase.performRequest(ElasticsearchTransportBase.java:147)',
          '\tat co.elastic.clients.elasticsearch.ElasticsearchClient.bulk(ElasticsearchClient.java:353)',
          '\tat com.acme.search.CatalogIndexer.flush(CatalogIndexer.java:118)',
          '\tat com.acme.search.CatalogIndexer.onRecord(CatalogIndexer.java:74)',
        ].join('\n'),
      }
    : undefined;
  const root: Op = {
    name: 'catalog-updates process',
    kind: 'consumer',
    scope: ['io.opentelemetry.kafka-clients-0.11', '2.11.0-alpha'],
    self: rand.lat(1.5, 0.4),
    attrs: {
      'messaging.system': 'kafka',
      'messaging.destination.name': 'catalog-updates',
      'messaging.operation.type': 'process',
      'messaging.operation.name': 'process',
      'messaging.consumer.group.name': 'search-indexer',
      'messaging.destination.partition.id': String(rand.int(0, 5)),
      'messaging.kafka.offset': rand.int(18_000_000, 19_000_000),
      'messaging.kafka.message.key': String(sku),
    },
    error,
    kids: [
      {
        name: 'ProductDocumentBuilder.build',
        kind: 'internal',
        scope: ['io.opentelemetry.opentelemetry-instrumentation-annotations-1.16', '2.11.0'],
        self: rand.lat(4, 0.5),
        attrs: { 'code.namespace': 'com.acme.search.ProductDocumentBuilder', 'code.function': 'build' },
      },
      {
        name: 'bulk',
        kind: 'client',
        scope: ['io.opentelemetry.elasticsearch-api-client-7.16', '2.11.0-alpha'],
        self: rand.lat(rejected ? 60 : 14, 0.5),
        attrs: {
          'db.system': 'elasticsearch',
          'db.operation.name': 'bulk',
          'http.request.method': 'POST',
          'url.full': 'http://elasticsearch.search.svc:9200/_bulk',
          'server.address': 'elasticsearch.search.svc',
          'server.port': 9200,
          'http.response.status_code': rejected ? 429 : 200,
        },
        error,
      },
    ],
  };
  return { root, sku, docs, failed: rejected };
}

function emailMessage(): { root: Op; template: string; messageId: string } {
  const template = weighted<string>([
    [60, 'receipt'],
    [25, 'shipping-update'],
    [15, 'password-reset'],
  ]);
  const messageId = rand.hex(22);
  const root: Op = {
    name: 'notifications process',
    kind: 'consumer',
    scope: ['opentelemetry.instrumentation.pika', '0.50b0'],
    self: rand.lat(1, 0.4),
    attrs: { 'messaging.system': 'rabbitmq', 'messaging.destination.name': 'notifications', 'messaging.operation.type': 'process', 'messaging.rabbitmq.destination.routing_key': `email.${template}` },
    kids: [
      { name: 'render_template', kind: 'internal', scope: ['email_sender', '0.9.4'], self: rand.lat(3, 0.4), attrs: { 'email.template': template } },
      {
        name: 'POST',
        kind: 'client',
        scope: ['opentelemetry.instrumentation.requests', '0.50b0'],
        self: rand.lat(140, 0.35),
        attrs: { 'http.request.method': 'POST', 'url.full': 'https://api.sendgrid.com/v3/mail/send', 'server.address': 'api.sendgrid.com', 'server.port': 443, 'http.response.status_code': 202 },
      },
    ],
  };
  return { root, template, messageId };
}

const otResource = (svc: Svc, p: Pod, lang: string, sdk: string, runtime: Attrs): Attrs => ({
  'service.name': svc.name,
  'service.version': svc.version,
  'service.namespace': NAMESPACE,
  'deployment.environment.name': ENV,
  'telemetry.sdk.name': 'opentelemetry',
  'telemetry.sdk.language': lang,
  'telemetry.sdk.version': sdk,
  'k8s.namespace.name': NAMESPACE,
  'k8s.deployment.name': svc.name,
  'k8s.pod.name': p.name,
  'k8s.node.name': p.node,
  'host.name': p.node,
  'container.id': p.containerId,
  ...runtime,
});

// ------------------------------------------------------------------ container logs (Fluent Bit)

interface LogLine {
  tag: string;
  time: number;
  record: Json;
}

/** A record as Fluent Bit's tail input and kubernetes filter send it (Merge_Log On, Keep_Log Off). */
function k8sLog(svc: Svc | null, p: Pod, container: string, image: string, time: number, body: Json | string, namespace = NAMESPACE, stream = 'stdout'): LogLine {
  const kubernetes = {
    pod_name: p.name,
    namespace_name: namespace,
    pod_id: crypto.createHash('md5').update(p.name).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
    labels: {
      'pod-template-hash': p.name.split('-').at(-2)!,
      ...(svc
        ? { app: svc.name, 'tags.datadoghq.com/service': svc.name, 'tags.datadoghq.com/env': ENV, 'tags.datadoghq.com/version': svc.version }
        : { 'app.kubernetes.io/name': 'ingress-nginx', 'app.kubernetes.io/instance': 'ingress-nginx', 'app.kubernetes.io/component': container }),
    },
    host: p.node,
    pod_ip: p.ip,
    container_name: container,
    docker_id: p.containerId,
    container_image: image,
  };
  const base = { stream, logtag: 'F', kubernetes };
  return {
    tag: `kube.var.log.containers.${p.name}_${namespace}_${container}-${p.containerId}.log`,
    time,
    record: typeof body === 'string' ? { ...base, log: body } : { ...base, ...body },
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');
const clfTime = (ms: number) => {
  const d = new Date(ms);
  return `${two(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
};

function ingressLog(r: StorefrontReq, start: number, dur: number, upstream: Pod): LogLine {
  const bytes = rand.int(400, 9000);
  const line = `10.0.0.${rand.int(10, 250)} - - [${clfTime(start)}] "${r.method} ${r.path} HTTP/1.1" ${r.status} ${bytes} "-" "${rand.pick(USER_AGENTS)}" ${rand.int(300, 900)} ${(dur / 1000 + 0.001).toFixed(3)} [shop-storefront-api-80] [] ${upstream.ip}:3000 ${bytes} ${(dur / 1000).toFixed(3)} ${r.status} ${rand.hex(32)}`;
  return k8sLog(null, INGRESS, 'controller', 'registry.k8s.io/ingress-nginx/controller:v1.12.0', start + dur, line, 'ingress-nginx');
}

// ------------------------------------------------------------------ clients

interface HttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 8 });

function request(method: string, url: string, headers: Record<string, string>, body?: Buffer): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: keepAlive, headers: body ? { ...headers, 'content-length': String(body.length) } : headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.setTimeout(30_000, () => req.destroy(new Error(`${method} ${url} timed out`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function ok(what: string, reply: Promise<HttpReply>): Promise<HttpReply> {
  const res = await reply;
  if (res.status >= 300 && res.status !== 304) throw new Error(`${what}: HTTP ${res.status} ${res.body.toString('utf8').slice(0, 200)}`);
  return res;
}

/** A Datadog tracing library's view of the agent: the rates from the last trace payload response. */
class DdTracer {
  rates: Record<string, number> = {};

  constructor(
    readonly service: string,
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}

  rate(): number {
    return this.rates[`service:${this.service},env:${ENV}`] ?? this.rates['service:,env:'] ?? 1;
  }

  async send(body: Buffer, traces: number): Promise<void> {
    const res = await ok(`${this.service} traces`, request('PUT', this.url, { ...this.headers, 'content-type': 'application/msgpack', 'x-datadog-trace-count': String(traces) }, body));
    const json = JSON.parse(res.body.toString('utf8') || '{}') as { rate_by_service?: Record<string, number> };
    if (json.rate_by_service) this.rates = json.rate_by_service;
  }
}

/** A Jaeger remote sampler's current strategy: the default rate and the per-operation rates. */
class RemoteStrategy {
  rate = 1;
  operations = new Map<string, number>();

  rateFor(operation: string): number {
    return this.operations.get(operation) ?? this.rate;
  }
}

/**
 * OpenTelemetry Go's jaegerremote sampler: GET /sampling?service=<name> (no environment, the key in
 * the URL since it sends no headers). On an error or a 404 it keeps the strategy it has.
 */
class HttpRemoteSampler extends RemoteStrategy {
  constructor(
    readonly service: string,
    readonly key: string,
  ) {
    super();
  }

  async poll(): Promise<void> {
    const reply = await request('GET', `${local}/sampling?api_key=${this.key}&service=${encodeURIComponent(this.service)}`, {});
    if (reply.status === 404) return;
    const res = await ok(`${this.service} sampling strategy`, Promise.resolve(reply));
    const s = JSON.parse(res.body.toString('utf8')) as {
      probabilisticSampling?: { samplingRate?: number };
      operationSampling?: { defaultSamplingProbability?: number; perOperationStrategies?: Array<{ operation: string; probabilisticSampling: { samplingRate?: number } }> };
    };
    // Like jaegerremote: per-operation sampling when the response has operation strategies.
    const ops = s.operationSampling?.perOperationStrategies ?? [];
    this.rate = ops.length ? (s.operationSampling?.defaultSamplingProbability ?? 0) : (s.probabilisticSampling?.samplingRate ?? 0);
    this.operations = new Map(ops.map((o) => [o.operation, o.probabilisticSampling.samplingRate ?? 0]));
  }
}

/** jaeger.api_v2.SamplingStrategyResponse (protobuf): the probabilistic rate and the per-operation strategies. */
function decodeSamplingStrategy(message: Buffer): { rate: number; defaultRate: number; operations: Map<string, number> } {
  const rateOf = (r: ProtoReader) => {
    let v = 0;
    while (!r.done) {
      const [f, w] = r.tag();
      if (f === 1) v = r.double();
      else r.skip(w, f);
    }
    return v;
  };
  const out = { rate: 0, defaultRate: 0, operations: new Map<string, number>() };
  const r = new ProtoReader(message);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 2) out.rate = rateOf(r.message());
    else if (f === 4) {
      const ops = r.message();
      while (!ops.done) {
        const [of, ow] = ops.tag();
        if (of === 1) out.defaultRate = ops.double();
        else if (of === 3) {
          const op = ops.message();
          let name = '';
          let rate = 0;
          while (!op.done) {
            const [xf, xw] = op.tag();
            if (xf === 1) name = op.string();
            else if (xf === 2) rate = rateOf(op.message());
            else op.skip(xw, xf);
          }
          out.operations.set(name, rate);
        } else ops.skip(ow, of);
      }
    } else r.skip(w, f);
  }
  return out;
}

/** OpenTelemetry Java's jaeger_remote sampler: SamplingManager/GetSamplingStrategy on the OTLP/gRPC port, keyless. */
class GrpcRemoteSampler extends RemoteStrategy {
  constructor(
    readonly service: string,
    readonly grpc: GrpcExporter,
  ) {
    super();
  }

  async poll(): Promise<void> {
    const reply = await this.grpc.call('Sampling strategy poll', OTLP_GRPC_PATHS.jaegerSampling, pb.string(1, this.service), { 'user-agent': 'grpc-java-okhttp/1.68.1' });
    const s = decodeSamplingStrategy(reply);
    this.rate = s.operations.size ? s.defaultRate : s.rate;
    this.operations = s.operations;
  }
}

/** OTLP/gRPC exporter: unary TraceService/Export calls over one HTTP/2 connection, gzip-compressed. */
class GrpcExporter {
  private session: http2.ClientHttp2Session | null = null;

  constructor(
    readonly target: string,
    readonly key: string,
  ) {}

  private connect(): http2.ClientHttp2Session {
    if (!this.session || this.session.closed || this.session.destroyed) {
      this.session = http2.connect(this.target);
      this.session.on('error', () => undefined);
    }
    return this.session;
  }

  async export(message: Buffer, userAgent: string): Promise<void> {
    await this.call('OTLP/gRPC export', OTLP_GRPC_PATHS.traces, zlib.gzipSync(message), { 'user-agent': userAgent, authorization: `Bearer ${this.key}`, 'grpc-encoding': 'gzip' });
  }

  /** A unary call (the message gzip-compressed when the headers say so); resolves with the reply message. */
  call(what: string, path: string, message: Buffer, headers: http2.OutgoingHttpHeaders): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const stream = this.connect().request({ ':method': 'POST', ':path': path, 'content-type': 'application/grpc', te: 'trailers', 'grpc-accept-encoding': 'gzip', ...headers });
      let status: string | undefined;
      let detail = '';
      const parts: Buffer[] = [];
      const read = (h: http2.IncomingHttpHeaders) => {
        if (h['grpc-status'] === undefined) return;
        status = String(h['grpc-status']);
        detail = decodeURIComponent(String(h['grpc-message'] ?? ''));
      };
      stream.on('response', read);
      stream.on('trailers', read);
      stream.on('data', (chunk: Buffer) => parts.push(chunk));
      stream.on('error', reject);
      stream.on('close', () => {
        if (status !== '0') return reject(new Error(`${what} failed: status ${status ?? 'missing'}${detail ? ` (${detail})` : ''}`));
        // One length-prefixed reply message (Opsvorn does not compress replies).
        const body = Buffer.concat(parts);
        resolve(body.length >= 5 ? body.subarray(5, 5 + body.readUInt32BE(1)) : Buffer.alloc(0));
      });
      stream.end(frameMessage(message, headers['grpc-encoding'] === 'gzip'));
    });
  }

  close(): void {
    this.session?.close();
  }
}

/** Fluent Forward output (like Fluent Bit's): PackedForward messages with a chunk id, acknowledged by the server. */
class FluentForward {
  private socket: net.Socket | null = null;
  private pending = Buffer.alloc(0);
  private waiting = new Map<string, { resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();

  constructor(readonly port: number) {}

  private connect(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: this.port });
      socket.once('connect', () => {
        this.socket = socket;
        resolve(socket);
      });
      socket.once('error', reject);
      socket.on('data', (data: Buffer) => this.onData(data));
      socket.on('close', () => {
        this.socket = null;
        this.pending = Buffer.alloc(0);
        for (const w of this.waiting.values()) {
          clearTimeout(w.timer);
          w.reject(new Error('Fluent Forward connection closed before the ack'));
        }
        this.waiting.clear();
      });
    });
  }

  private onData(data: Buffer): void {
    this.pending = Buffer.concat([this.pending, data]);
    let replies;
    try {
      replies = decodeMsgpackSequence(this.pending);
    } catch {
      return; // a partial reply: wait for the rest
    }
    this.pending = Buffer.alloc(0);
    for (const reply of replies) {
      const ack = reply && typeof reply === 'object' && !Array.isArray(reply) && !Buffer.isBuffer(reply) && !(reply instanceof MsgpackExt) ? reply.ack : undefined;
      const w = typeof ack === 'string' ? this.waiting.get(ack) : undefined;
      if (!w) continue;
      clearTimeout(w.timer);
      this.waiting.delete(String(ack));
      w.resolve();
    }
  }

  async send(tag: string, entries: Array<{ time: number; record: Json }>): Promise<void> {
    const socket = await this.connect();
    const chunk = crypto.randomBytes(16).toString('base64');
    const packed = Buffer.concat(
      entries.map((e) => {
        const time = Buffer.alloc(8);
        const sec = Math.floor(e.time / 1000);
        time.writeUInt32BE(sec, 0);
        time.writeUInt32BE(Math.min(999_999_999, Math.round((e.time - sec * 1000) * 1e6)), 4);
        return encodeMsgpack([new MsgpackExt(0, time), e.record]);
      }),
    );
    const acked = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(chunk);
        reject(new Error('Fluent Forward ack timed out'));
      }, 30_000);
      this.waiting.set(chunk, { resolve, reject, timer });
    });
    socket.write(encodeMsgpack([tag, packed, { size: entries.length, chunk, fluent_signal: 0 }]));
    await acked;
  }

  close(): void {
    this.socket?.end();
  }
}

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

const keys = { collector: '', tracer: '', agent: '', fluent: '', ddAgent: '' };

async function setup(): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dana Whitfield', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' } });
  if (res.statusCode !== 200) throw new Error(`setup failed: ${res.body}`);
  cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  const key = async (name: string) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token;
  keys.collector = await key('OpenTelemetry SDKs (OTLP/gRPC)');
  keys.tracer = await key('billing-worker tracer');
  keys.agent = await key('APM agent port');
  keys.fluent = await key('Fluent Bit (kube)');
  keys.ddAgent = await key('Datadog Agent (dual shipping)');
  // The listeners start with the engine and attribute their traffic to these keys.
  process.env.OPSVORN_APM_AGENT_KEY = keys.agent;
  process.env.OPSVORN_FLUENT_INGEST_KEY = keys.fluent;

  const rule = (body: Json) => api('POST', '/sampling/rules', body);
  await rule({
    service: 'storefront-api',
    env: ENV,
    mode: 'fixed',
    sampleRate: 0.25,
    priority: 10,
    description: 'Browse traffic is steady: one request in four is plenty for latency and error trends.',
  });
  await rule({ service: 'billing-*', env: '*', mode: 'adaptive', targetTps: 1, priority: 20, description: 'Billing jobs follow queue volume: keep about one trace per second.' });
  await rule({ service: 'inventory-svc', env: ENV, mode: 'fixed', sampleRate: 0.1, priority: 30, description: 'Stock lookups are cheap and repetitive.' });
  await rule({ service: 'inventory-svc', env: ENV, operation: 'GET /healthz', mode: 'fixed', sampleRate: 0.01, priority: 5, description: 'Kubelet probes.' });
  await rule({ service: 'storefront-api', env: 'staging', mode: 'fixed', sampleRate: 1, priority: 40, enabled: false, description: 'Load tests: keep everything while a test runs.' });
  await api('PUT', '/sampling/settings', { defaultTargetTps: 2 });
}

// ------------------------------------------------------------------ traffic

const storefront = new DdTracer('storefront-api', `http://127.0.0.1:${AGENT_PORT}/v0.4/traces`, {
  'datadog-meta-lang': 'nodejs',
  'datadog-meta-lang-version': 'v20.18.1',
  'datadog-meta-lang-interpreter': 'v8',
  'datadog-meta-tracer-version': '5.42.0',
});
let billing: DdTracer;
let inventorySampler: HttpRemoteSampler;
let searchSampler: GrpcRemoteSampler;
let grpc: GrpcExporter;
const fluent = new FluentForward(FLUENT_PORT);
const runtimeIds = Object.fromEntries((Object.keys(FLEET) as SvcKey[]).map((k) => [k, crypto.randomUUID()])) as Record<SvcKey, string>;

const totals = { spans: 0, logs: 0, errors: 0 };
const failures = new Map<string, number>();
function failed(what: string, err: unknown): void {
  totals.errors++;
  const n = (failures.get(what) ?? 0) + 1;
  failures.set(what, n);
  if (n <= 3 || n % 100 === 0) log(`${what} failed (${n}x): ${errorMessage(err)}`);
}

/** Request start times in [from, to) for a Poisson process at `tps(t)`. */
function arrivals(from: number, to: number, tps: (t: number) => number): number[] {
  const n = rand.poisson((tps((from + to) / 2) * (to - from)) / 1000);
  return Array.from({ length: n }, () => rand.between(from, to)).sort((a, b) => a - b);
}

/**
 * One window of traffic. In the backfill every client uses the rate it would have had at the time
 * (the rules' steady state); live, the Datadog tracers use the rates of their last response and the
 * OpenTelemetry samplers the strategies they polled.
 */
async function sendWindow(from: number, to: number, live: boolean): Promise<void> {
  const logs: LogLine[] = [];
  const steady = (key: SvcKey, target: number, t: number) => Math.min(1, target / traffic(key, t));

  // storefront-api: dd-trace-js, priority sampling at the agent rate; priority-0 traces are sent too.
  const v04: DdSpan[][] = [];
  for (const t of arrivals(from, to, (x) => traffic('storefront', x))) {
    const req = storefrontRequest();
    const laid = layout(req.root, t);
    const p = rand.pick(FLEET.storefront.pods);
    const traceId = ddId();
    const tidHigh = `${Math.floor(t / 1000).toString(16).padStart(8, '0')}00000000`;
    const rate = live ? storefront.rate() : 0.25;
    const priority = ddSampled(traceId, rate) ? 1 : 0;
    const spans = ddSpans(laid, { svc: FLEET.storefront, pod: p, traceId, tidHigh, priority, rate, lang: 'javascript', runtimeId: runtimeIds.storefront });
    v04.push(spans);
    const root = spans[0]!;
    const end = laid[0]!.start + laid[0]!.dur;
    logs.push(ingressLog(req, t, laid[0]!.dur, p));
    if (priority > 0) {
      logs.push(
        k8sLog(FLEET.storefront, p, 'storefront-api', FLEET.storefront.image, end, {
          level: req.status >= 500 ? 50 : 30,
          time: Math.round(end),
          pid: 1,
          hostname: p.name,
          req: { method: req.method, url: req.path },
          res: { statusCode: req.status },
          responseTime: Math.round(laid[0]!.dur),
          msg: req.status >= 500 ? `request errored: ${req.root.error?.message ?? 'internal error'}` : 'request completed',
          dd: { trace_id: `${tidHigh}${hex16(traceId)}`, span_id: root.spanId.toString(), service: FLEET.storefront.name, version: FLEET.storefront.version, env: ENV },
        }),
      );
    }
  }

  // billing-worker: dd-trace-py, same priority sampling, v0.5 to the main port.
  const v05: DdSpan[][] = [];
  for (const t of arrivals(from, to, (x) => traffic('billing', x))) {
    const job = billingTask();
    const laid = layout(job.root, t);
    const p = rand.pick(FLEET.billing.pods);
    const traceId = ddId();
    const rate = live ? billing.rate() : steady('billing', 1, t);
    const priority = ddSampled(traceId, rate) ? 1 : 0;
    const spans = ddSpans(laid, { svc: FLEET.billing, pod: p, traceId, priority, rate, lang: 'python', runtimeId: runtimeIds.billing });
    v05.push(spans);
    if (priority > 0) {
      const end = laid[0]!.start + laid[0]!.dur;
      const message =
        job.task === 'billing.tasks.charge_invoice'
          ? job.failed
            ? `Task ${job.task}[${String(job.root.attrs['celery.id'])}] raised unexpected: CardError('Your card was declined.')`
            : `charged invoice ${job.invoice} (${job.amount} USD)`
          : job.task === 'billing.tasks.send_receipt'
            ? `queued receipt for invoice ${job.invoice}`
            : `reconciled ${rand.int(20, 100)} payouts`;
      logs.push(
        k8sLog(FLEET.billing, p, 'billing-worker', FLEET.billing.image, end, {
          asctime: iso(end),
          levelname: job.failed ? 'ERROR' : 'INFO',
          name: 'billing.tasks',
          message,
          ...(job.failed ? { exc_info: job.root.error?.stack } : {}),
          'dd.trace_id': traceId.toString(),
          'dd.span_id': spans[0]!.spanId.toString(),
          'dd.service': FLEET.billing.name,
          'dd.env': ENV,
          'dd.version': FLEET.billing.version,
        }),
      );
    }
  }

  // ledger-svc: dd-trace-go behind a Datadog Agent that drops priority-0 traces (its error sampler keeps errors).
  const chunks: DdChunk[] = [];
  for (const t of arrivals(from, to, (x) => traffic('ledger', x))) {
    const call = ledgerCall();
    const traceId = ddId();
    const rate = Math.min(1, AGENT_TARGET_TPS / traffic('ledger', t));
    const priority = ddSampled(traceId, rate) ? 1 : 0;
    if (!priority && !call.failed) continue;
    const laid = layout(call.root, t);
    const p = FLEET.ledger.pods[0]!;
    // Error traces the priority sampler dropped were kept by the Agent's error sampler, which marks its rate.
    const spans = ddSpans(laid, { svc: FLEET.ledger, pod: p, traceId, priority, rate, lang: 'go', runtimeId: runtimeIds.ledger, rootMetrics: priority ? {} : { '_dd.errors_sr': 1 } });
    chunks.push({ priority, origin: '', spans, tags: {}, droppedTrace: false });
    const end = laid[0]!.start + laid[0]!.dur;
    logs.push(
      k8sLog(FLEET.ledger, p, 'ledger-svc', FLEET.ledger.image, end, {
        level: call.failed ? 'error' : 'info',
        ts: end / 1000,
        caller: call.method === 'PostEntry' ? 'server/server.go:142' : 'server/server.go:188',
        msg: call.failed ? `post entry failed: ${call.root.error?.message}` : call.method === 'PostEntry' ? 'entry posted' : 'balance read',
        account_id: call.account,
        'dd.trace_id': traceId.toString(),
        'dd.span_id': spans[0]!.spanId.toString(),
      }),
    );
  }

  // inventory-svc: OpenTelemetry Go, jaegerremote at the polled rates. The sampler decides on the
  // trace id (TraceIDRatioBased) and tags the root span with jaeger.sampler.type / .param.
  const inventory = new Map<Pod, OtSpan[]>();
  const inventoryRequests = [...arrivals(from, to, (x) => traffic('inventory', x)).map((t) => [t, false] as const), ...arrivals(from, to, () => HEALTHZ_TPS).map((t) => [t, true] as const)];
  for (const [t, healthz] of inventoryRequests) {
    const reqInfo = inventoryRequest(healthz);
    const traceId = rand.hex(32);
    const rate = live ? inventorySampler.rateFor(reqInfo.root.name) : healthz ? 0.01 : 0.1;
    if (BigInt(`0x${traceId.slice(16)}`) >> 1n >= BigInt(Math.floor(rate * 2 ** 63))) continue;
    const laid = layout(reqInfo.root, t);
    const p = FLEET.inventory.pods[0]!;
    const spans = otSpans(laid, traceId, '', OTELHTTP);
    const root = spans.find((s) => s.parent === null)!;
    root.attrs = { ...root.attrs, 'jaeger.sampler.type': 'probabilistic', 'jaeger.sampler.param': rate };
    inventory.set(p, [...(inventory.get(p) ?? []), ...spans]);
    if (!healthz) {
      const end = laid[0]!.start + laid[0]!.dur;
      logs.push(
        k8sLog(FLEET.inventory, p, 'inventory-svc', FLEET.inventory.image, end, {
          time: iso(end),
          level: reqInfo.failed ? 'ERROR' : 'INFO',
          msg: reqInfo.failed ? 'reservation failed' : reqInfo.cache ? 'stock lookup' : 'stock reserved',
          sku: String(reqInfo.sku),
          ...(reqInfo.cache ? { cache: reqInfo.cache } : {}),
          ...(reqInfo.failed ? { error: reqInfo.root.error?.message } : {}),
          trace_id: traceId,
          span_id: spans[0]!.spanId,
        }),
      );
    }
  }

  // search-indexer: OpenTelemetry Java at the default target's adaptive rate, polled over gRPC. It
  // records the rate in tracestate (ot=th); stock jaeger_remote records nothing, so its spans weigh 1.
  const search = new Map<Pod, OtSpan[]>();
  for (const t of arrivals(from, to, (x) => traffic('search', x))) {
    const rec = searchRecord();
    const traceId = rand.hex(32);
    const rate = live ? searchSampler.rateFor(rec.root.name) : steady('search', 2, t);
    const { keep, traceState } = otSample(traceId, rate);
    if (!keep) continue;
    const laid = layout(rec.root, t);
    const p = FLEET.search.pods[0]!;
    const spans = otSpans(laid, traceId, traceState, ['io.opentelemetry.kafka-clients-0.11', '2.11.0-alpha']);
    search.set(p, [...(search.get(p) ?? []), ...spans]);
    const end = laid[0]!.start + laid[0]!.dur;
    logs.push(
      k8sLog(FLEET.search, p, 'search-indexer', FLEET.search.image, end, {
        '@timestamp': iso(end),
        level: rec.failed ? 'ERROR' : 'INFO',
        logger_name: 'com.acme.search.CatalogIndexer',
        thread_name: 'kafka-consumer-catalog-updates-1',
        message: rec.failed ? `bulk request rejected for product ${rec.sku}; will retry` : `indexed product ${rec.sku} (${rec.docs} variants) in ${Math.round(laid[0]!.dur)} ms`,
        ...(rec.failed ? { stack_trace: rec.root.error?.stack } : {}),
        trace_id: traceId,
        span_id: spans[0]!.spanId,
        trace_flags: '01',
      }),
    );
  }

  // email-sender: OpenTelemetry Python with the always_on sampler (no sampling information).
  const email = new Map<Pod, OtSpan[]>();
  for (const t of arrivals(from, to, (x) => traffic('email', x))) {
    const msg = emailMessage();
    const traceId = rand.hex(32);
    const laid = layout(msg.root, t);
    const p = FLEET.email.pods[0]!;
    const spans = otSpans(laid, traceId, '', ['opentelemetry.instrumentation.pika', '0.50b0']);
    email.set(p, [...(email.get(p) ?? []), ...spans]);
    const end = laid[0]!.start + laid[0]!.dur;
    logs.push(
      k8sLog(FLEET.email, p, 'email-sender', FLEET.email.image, end, {
        timestamp: iso(end),
        level: 'info',
        message: `email sent (${msg.template})`,
        template: msg.template,
        message_id: msg.messageId,
        trace_id: traceId,
        span_id: spans[0]!.spanId,
      }),
    );
  }

  // Send everything the way each client would, in parallel.
  const jobs: Array<Promise<void>> = [];
  const count = (spans: number) => {
    totals.spans += spans;
  };
  if (v04.length) {
    count(v04.flat().length);
    jobs.push(storefront.send(encodeMsgpack(v04.map((trace) => trace.map(v04Span))), v04.length).catch((err: unknown) => failed('storefront-api v0.4 traces', err)));
  }
  if (v05.length) {
    count(v05.flat().length);
    jobs.push(billing.send(encodeV05(v05), v05.length).catch((err: unknown) => failed('billing-worker v0.5 traces', err)));
  }
  if (chunks.length) {
    count(chunks.reduce((n, c) => n + c.spans.length, 0));
    const body = encodeAgentPayload({
      hostName: AGENT_HOST,
      env: ENV,
      agentVersion: '7.62.2',
      targetTps: AGENT_TARGET_TPS,
      errorTps: 10,
      tracerPayloads: [
        tracerPayload({
          containerId: FLEET.ledger.pods[0]!.containerId,
          languageName: 'go',
          languageVersion: 'go1.23.4',
          tracerVersion: 'v1.72.1',
          runtimeId: runtimeIds.ledger,
          env: ENV,
          appVersion: FLEET.ledger.version,
          chunks,
        }),
      ],
    });
    jobs.push(
      ok(
        'Datadog Agent traces',
        request(
          'POST',
          `${local}/api/v0.2/traces`,
          { 'dd-api-key': keys.ddAgent, 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip', 'x-datadog-reported-languages': 'go', 'user-agent': 'Datadog Trace Agent/7.62.2/1b0c9c4' },
          zlib.gzipSync(body),
        ),
      )
        .then(() => undefined)
        .catch((err: unknown) => failed('Datadog Agent traces', err)),
    );
  }
  const exportOt = (byPod: Map<Pod, OtSpan[]>, resource: (p: Pod) => Attrs, userAgent: string, what: string) => {
    const n = [...byPod.values()].reduce((s, list) => s + list.length, 0);
    if (!n) return;
    count(n);
    jobs.push(grpc.export(otlpTraces(byPod, resource), userAgent).catch((err: unknown) => failed(what, err)));
  };
  exportOt(inventory, (p) => otResource(FLEET.inventory, p, 'go', '1.33.0', { 'process.runtime.name': 'go', 'process.runtime.version': 'go1.23.4' }), 'OTel OTLP Exporter Go/1.33.0 grpc-go/1.69.2', 'inventory-svc OTLP/gRPC');
  exportOt(
    search,
    (p) => otResource(FLEET.search, p, 'java', '1.45.0', { 'telemetry.distro.name': 'opentelemetry-java-instrumentation', 'telemetry.distro.version': '2.11.0', 'process.runtime.name': 'OpenJDK Runtime Environment', 'process.runtime.version': '21.0.5+11-LTS' }),
    'OTel-OTLP-Exporter-Java/1.45.0',
    'search-indexer OTLP/gRPC',
  );
  exportOt(email, (p) => otResource(FLEET.email, p, 'python', '1.29.0', { 'process.runtime.name': 'cpython', 'process.runtime.version': '3.12.8' }), 'OTel-OTLP-Exporter-Python/1.29.0', 'email-sender OTLP/gRPC');

  jobs.push(sendAgentSeries(from, to).catch((err: unknown) => failed('Datadog Agent series', err)));

  const byTag = new Map<string, LogLine[]>();
  for (const line of logs.sort((a, b) => a.time - b.time)) byTag.set(line.tag, [...(byTag.get(line.tag) ?? []), line]);
  for (const [tag, lines] of byTag) {
    totals.logs += lines.length;
    jobs.push(fluent.send(tag, lines).catch((err: unknown) => failed('Fluent Forward logs', err)));
  }
  await Promise.all(jobs);
}

const v04Span = (s: DdSpan) => ({
  trace_id: s.traceId,
  span_id: s.spanId,
  parent_id: s.parentId,
  name: s.name,
  resource: s.resource,
  service: s.service,
  type: s.type,
  start: s.start,
  duration: s.duration,
  error: s.error,
  meta: s.meta,
  metrics: s.metrics,
});

/** v0.5: [string table, traces], each span a 12-element array of string indexes and numbers. */
function encodeV05(traces: DdSpan[][]): Buffer {
  const strings: string[] = [''];
  const index = new Map<string, number>([['', 0]]);
  const ix = (s: string) => {
    let i = index.get(s);
    if (i === undefined) {
      i = strings.length;
      strings.push(s);
      index.set(s, i);
    }
    return i;
  };
  const body = traces.map((trace) =>
    trace.map((s) => [
      ix(s.service),
      ix(s.name),
      ix(s.resource),
      s.traceId,
      s.spanId,
      s.parentId,
      s.start,
      s.duration,
      s.error,
      new Map(Object.entries(s.meta).map(([k, v]) => [ix(k), ix(v)])),
      new Map(Object.entries(s.metrics).map(([k, v]) => [ix(k), v])),
      ix(s.type),
    ]),
  );
  return encodeMsgpack([strings, body]);
}

/** The Datadog Agent's host metadata (the v5 payload it posts to /intake/ at start and then every few minutes). */
async function sendHostMetadata(): Promise<void> {
  const gohai = {
    cpu: { cpu_cores: '4', cpu_logical_processors: '8', model_name: 'Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz', mhz: '2900.000' },
    memory: { swap_total: '0kB', total: '33280385024' },
    network: { interfaces: [{ name: 'ens5', ipv4: ['10.0.3.17'] }], ipaddress: '10.0.3.17' },
    platform: { GOOARCH: 'amd64', GOOS: 'linux', hostname: AGENT_HOST, kernel_name: 'Linux', kernel_release: '6.1.119-129.201.amzn2023.x86_64', machine: 'x86_64', os: 'GNU/Linux' },
  };
  const payload = {
    apiKey: keys.ddAgent,
    agentVersion: '7.62.2',
    internalHostname: AGENT_HOST,
    os: 'linux',
    systemStats: { cpuCores: 4, machine: 'amd64', platform: 'linux', processor: gohai.cpu.model_name, macV: ['', '', ''], nixV: ['amzn', '2023', ''], winV: ['', '', ''] },
    meta: { 'socket-hostname': AGENT_HOST, hostname: AGENT_HOST, 'instance-id': 'i-0f3a9c2b7d14e6a58', 'cluster-name': 'shop-prod', 'host_aliases': ['i-0f3a9c2b7d14e6a58'] },
    'host-tags': { system: AGENT_TAGS },
    gohai: JSON.stringify(gohai),
  };
  await ok(
    'Datadog Agent host metadata',
    request('POST', `${local}/intake/`, { 'dd-api-key': keys.ddAgent, 'content-type': 'application/json', 'content-encoding': 'deflate' }, zlib.deflateSync(JSON.stringify(payload))),
  );
}

const AGENT_TAGS = ['env:prod', 'team:payments', 'kube_cluster_name:shop-prod', 'availability-zone:us-east-1c', 'instance-type:m6i.2xlarge', 'region:us-east-1'];

/** The Agent's system checks and its heartbeat (the datadog.agent.up service check), dual-shipped every 15 seconds. */
async function sendAgentSeries(from: number, to: number): Promise<void> {
  const series = new Map<string, { metric: string; type: string; device?: string; points: Array<[number, number]> }>();
  const add = (metric: string, t: number, value: number, type = 'gauge', device?: string) => {
    const key = `${metric}|${device ?? ''}`;
    const s = series.get(key) ?? { metric, type, device, points: [] };
    s.points.push([Math.floor(t / 1000), Math.round(value * 1000) / 1000]);
    series.set(key, s);
  };
  const checks: unknown[] = [];
  for (let t = Math.ceil(from / 15_000) * 15_000; t < to; t += 15_000) {
    checks.push({ check: 'datadog.agent.up', host_name: AGENT_HOST, timestamp: Math.floor(t / 1000), status: 0, message: '', tags: [] });
    const busy = traffic('ledger', t) / FLEET.ledger.tps;
    const user = 14 * busy + 3 * wobble(11, t, 3 * MINUTE) + rand.between(0, 2);
    const system = 4.5 + rand.between(0, 1.5);
    const iowait = 0.8 + rand.between(0, 0.6);
    const load1 = (8 * (user + system + iowait)) / 100 + rand.between(0, 0.4);
    const usable = 0.58 - 0.02 * wobble(12, t, 20 * MINUTE);
    add('system.cpu.user', t, user);
    add('system.cpu.system', t, system);
    add('system.cpu.iowait', t, iowait);
    add('system.cpu.idle', t, 100 - user - system - iowait);
    add('system.cpu.num_cores', t, 8);
    add('system.load.1', t, load1);
    add('system.load.5', t, load1 * 0.92);
    add('system.load.15', t, load1 * 0.85);
    add('system.load.norm.1', t, load1 / 8);
    add('system.mem.total', t, 33_280_385_024);
    add('system.mem.usable', t, 33_280_385_024 * usable);
    add('system.mem.used', t, 33_280_385_024 * (1 - usable));
    add('system.mem.pct_usable', t, usable);
    add('system.disk.in_use', t, 0.47 + (t - historyStart) / (400 * MINUTE) / 100, 'gauge', '/dev/nvme0n1p1');
    add('system.io.r_s', t, 18 * busy * rand.between(0.8, 1.2), 'gauge', 'nvme0n1');
    add('system.io.w_s', t, 85 * busy * rand.between(0.8, 1.2), 'gauge', 'nvme0n1');
    add('system.io.rkb_s', t, 260 * busy * rand.between(0.8, 1.2), 'gauge', 'nvme0n1');
    add('system.io.wkb_s', t, 940 * busy * rand.between(0.8, 1.2), 'gauge', 'nvme0n1');
    add('system.io.util', t, 3.5 * busy + rand.between(0, 1), 'gauge', 'nvme0n1');
    add('system.net.bytes_rcvd', t, 2_400_000 * busy * rand.between(0.9, 1.1), 'rate', 'ens5');
    add('system.net.bytes_sent', t, 1_700_000 * busy * rand.between(0.9, 1.1), 'rate', 'ens5');
    add('datadog.agent.running', t, 1);
  }
  if (!series.size) return;
  const body = {
    series: [...series.values()].map((s) => ({ metric: s.metric, type: s.type, points: s.points, host: AGENT_HOST, tags: AGENT_TAGS, ...(s.device ? { device: s.device } : {}), ...(s.type === 'rate' ? { interval: 15 } : {}) })),
  };
  const headers = { 'dd-api-key': keys.ddAgent, 'content-type': 'application/json', 'content-encoding': 'deflate' };
  await Promise.all([
    ok('Datadog Agent series', request('POST', `${local}/api/v1/series`, headers, zlib.deflateSync(JSON.stringify(body)))),
    ok('Datadog Agent check runs', request('POST', `${local}/api/v1/check_run`, headers, zlib.deflateSync(JSON.stringify(checks)))),
  ]);
}

// ------------------------------------------------------------------ run

try {
  await setup();
} catch (err) {
  console.error(`Could not set up the wire dev data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const setupInfo = await api<{ listeners: Record<string, { enabled: boolean; host: string; port: number | null; error?: string }> }>('GET', '/telemetry/setup');
const down = Object.entries(setupInfo.listeners).filter(([, l]) => !l.enabled || l.error);
if (down.length) {
  for (const [name, l] of down) console.error(`Listener ${name} is not running${l.error ? `: ${l.error}` : ''}`);
  console.error('Free the ports or set OPSVORN_OTLP_GRPC_PORT, OPSVORN_APM_AGENT_PORT and OPSVORN_FLUENT_PORT.');
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

billing = new DdTracer('billing-worker', `${local}/datadog/${keys.tracer}/v0.5/traces`, {
  'datadog-meta-lang': 'python',
  'datadog-meta-lang-version': '3.12.8',
  'datadog-meta-lang-interpreter': 'CPython',
  'datadog-meta-tracer-version': '2.18.1',
});
grpc = new GrpcExporter(`http://127.0.0.1:${GRPC_PORT}`, keys.collector);
inventorySampler = new HttpRemoteSampler('inventory-svc', keys.collector);
searchSampler = new GrpcRemoteSampler('search-indexer', grpc);

// The history, then whatever passed meanwhile, so the live feed starts without a gap.
let last = Date.now() - HISTORY_MS;
historyStart = last;
try {
  await sendHostMetadata();
  log(`sending the last hour through the wire protocols (OTLP/gRPC :${GRPC_PORT}, APM agent port :${AGENT_PORT}, Fluent Forward :${FLUENT_PORT}, main port :${port})`);
  let report = historyStart + 10 * MINUTE;
  while (Date.now() - last > LIVE_MS) {
    const to = Math.min(Date.now(), last + STEP_MS);
    await sendWindow(last, to, false);
    last = to;
    if (last >= report) {
      log(`  ${Math.round((report - historyStart) / MINUTE)} minutes sent (${totals.spans} spans, ${totals.logs} log lines)`);
      report += 10 * MINUTE;
    }
  }
  log(`history sent: ${totals.spans} spans and ${totals.logs} log lines${totals.errors ? `, ${totals.errors} failed requests` : ''}`);
} catch (err) {
  console.error(`Could not send the wire dev history: ${errorMessage(err)}`);
  if (err instanceof Error && err.stack) console.error(err.stack);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

// Live: clients pick up Opsvorn's rates as real ones do (tracers from each response, SDKs every 30 s).
let lastPoll = 0;
let lastMetadata = Date.now();
let feeding = false;
async function feed(): Promise<void> {
  const now = Date.now();
  if (now - lastPoll >= 30_000) {
    lastPoll = now;
    await Promise.all([inventorySampler.poll(), searchSampler.poll()]).catch((err: unknown) => failed('sampling strategy poll', err));
  }
  if (now - lastMetadata >= 5 * MINUTE) {
    lastMetadata = now;
    await sendHostMetadata().catch((err: unknown) => failed('host metadata', err));
  }
  await sendWindow(last, now, true);
  last = now;
}
await feed();
const ticker = setInterval(() => {
  if (feeding) return;
  feeding = true;
  feed()
    .catch((err: unknown) => log(`live feed failed: ${errorMessage(err)}`))
    .finally(() => {
      feeding = false;
    });
}, LIVE_MS);

console.log(`
  Opsvorn wire dev server is ready at ${baseUrl}  (seeded in ${elapsed()})

  Sign in:            dev@example.com / ${PASSWORD}
  Ingestion control:  ${baseUrl}/apm/ingestion
  Services:           ${baseUrl}/apm   (storefront-api, billing-worker, ledger-svc, inventory-svc, search-indexer, email-sender)
  Logs:               ${baseUrl}/logs   (Fluent Bit container logs, linked to traces)
  Hosts:              ${baseUrl}/infrastructure   (${AGENT_HOST} reports Datadog Agent metadata)
  Guides:             ${baseUrl}/data-sources

  Listeners:          OTLP/gRPC 127.0.0.1:${GRPC_PORT} · APM agent port 127.0.0.1:${AGENT_PORT} · Fluent Forward 127.0.0.1:${FLUENT_PORT}
  Ingest key:         ${keys.collector}   (send your own data with it, e.g. an OpenTelemetry Collector)
  Live:               every 5 s; edit a rule in Ingestion control and the clients follow it (tracers at once, SDKs within 30 s).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  grpc.close();
  fluent.close();
  keepAlive.destroy();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
