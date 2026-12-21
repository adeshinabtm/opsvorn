// The Acme Shop's application telemetry, shaped the way OpenTelemetry SDKs (through a Collector)
// send it: OTLP/JSON traces, logs and delta metrics, one resource per (pod, version).
// Used by demo-telemetry.ts for the 24-hour history and the live feed.
import { CLUSTER, ENV, REGION, type Attrs, type Lang, type Pod, type Service, type Shop, type SimSpan, type SimTrace } from './demo-shop';

// ------------------------------------------------------------------ noise helpers

/** Deterministic hash of (seed, n) to [0, 1). */
export function hash(seed: number, n: number): number {
  let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(n | 0, 0xc2b2ae35);
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) / 4_294_967_296;
}

/** Smooth noise in [-1, 1] that changes over about `period`. */
export function wobble(seed: number, t: number, period: number): number {
  const i = Math.floor(t / period);
  const f = t / period - i;
  const k = f * f * (3 - 2 * f);
  return (hash(seed, i) * (1 - k) + hash(seed, i + 1) * k) * 2 - 1;
}

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
export const ramp = (t: number, from: number, over: number) => clamp((t - from) / over, 0, 1);
/** Stable small integer for a string (per-pod and per-host noise seeds). */
export const seedOf = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 17);

// ------------------------------------------------------------------ OTLP/JSON building blocks

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
export interface KeyValue {
  key: string;
  value: AnyValue;
}

export const av = (v: string | number | boolean): AnyValue =>
  typeof v === 'boolean' ? { boolValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: v };
export const kv = (o: Attrs): KeyValue[] => Object.entries(o).map(([key, v]) => ({ key, value: av(v) }));
export const nanos = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();

const SDK: Record<Lang, { version: string; runtime: [string, string]; instrumentation: string }> = {
  nodejs: { version: '1.28.0', runtime: ['nodejs', '20.18.1'], instrumentation: '0.56.0' },
  go: { version: '1.32.0', runtime: ['go', 'go1.23.4'], instrumentation: '0.57.0' },
  python: { version: '1.29.0', runtime: ['cpython', '3.12.8'], instrumentation: '0.50b0' },
  java: { version: '1.45.0', runtime: ['OpenJDK Runtime Environment', '21.0.5+11-LTS'], instrumentation: '2.11.0' },
};

/** The resource of one pod running one version: lean for metrics and logs, full for spans. */
export function resourceOf(svc: Service, pod: Pod, version: string, full = false): Attrs {
  const lean: Attrs = {
    'service.name': svc.name,
    'service.version': version,
    'deployment.environment.name': ENV,
    'k8s.cluster.name': CLUSTER,
    'k8s.namespace.name': 'shop',
    'k8s.pod.name': pod.name,
    'k8s.node.name': pod.host.name,
    'cloud.availability_zone': pod.host.zone,
  };
  if (!full) return lean;
  const sdk = SDK[svc.lang];
  return {
    ...lean,
    'service.namespace': 'acme-shop',
    'k8s.deployment.name': svc.name,
    'cloud.provider': 'aws',
    'cloud.platform': 'aws_eks',
    'cloud.region': REGION,
    'telemetry.sdk.name': 'opentelemetry',
    'telemetry.sdk.language': svc.lang,
    'telemetry.sdk.version': sdk.version,
    'process.runtime.name': sdk.runtime[0],
    'process.runtime.version': sdk.runtime[1],
  };
}

type Library = 'http-server' | 'http-client' | 'pg' | 'redis' | 'es' | 'grpc' | 'kafka';

const SCOPES: Record<Lang, Partial<Record<Library, string>>> = {
  nodejs: { 'http-server': '@opentelemetry/instrumentation-http', 'http-client': '@opentelemetry/instrumentation-http', pg: '@opentelemetry/instrumentation-pg', redis: '@opentelemetry/instrumentation-ioredis' },
  go: {
    'http-server': 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp',
    'http-client': 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp',
    grpc: 'go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc',
    pg: 'github.com/exaring/otelpgx',
    redis: 'github.com/redis/go-redis/extra/redisotel',
  },
  python: {
    'http-server': 'opentelemetry.instrumentation.fastapi',
    'http-client': 'opentelemetry.instrumentation.httpx',
    es: 'opentelemetry.instrumentation.elasticsearch',
    redis: 'opentelemetry.instrumentation.redis',
    pg: 'opentelemetry.instrumentation.psycopg',
  },
  java: {
    'http-server': 'io.opentelemetry.spring-webmvc-6.0',
    'http-client': 'io.opentelemetry.java-http-client',
    pg: 'io.opentelemetry.jdbc',
    redis: 'io.opentelemetry.lettuce-5.1',
    grpc: 'io.opentelemetry.grpc-1.6',
    kafka: 'io.opentelemetry.kafka-clients-0.11',
  },
};

function libraryOf(s: SimSpan): Library {
  const db = s.attrs['db.system'];
  if (db === 'postgresql') return 'pg';
  if (db === 'redis') return 'redis';
  if (db === 'elasticsearch') return 'es';
  if (s.attrs['rpc.system']) return 'grpc';
  if (s.attrs['messaging.system']) return 'kafka';
  return s.kind === 'server' ? 'http-server' : 'http-client';
}

const scopeOf = (s: SimSpan) => SCOPES[s.service.lang][libraryOf(s)] ?? SCOPES[s.service.lang]['http-client']!;

const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;

function otlpSpan(s: SimSpan) {
  const end = s.startMs + s.durationMs;
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
    name: s.name,
    kind: SPAN_KIND[s.kind] ?? 1,
    startTimeUnixNano: nanos(s.startMs),
    endTimeUnixNano: nanos(end),
    attributes: kv(s.attrs),
    events: s.exception
      ? [
          {
            timeUnixNano: nanos(end),
            name: 'exception',
            attributes: kv({ 'exception.type': s.exception.type, 'exception.message': s.exception.message, 'exception.stacktrace': s.exception.stack, 'exception.escaped': true }),
          },
        ]
      : [],
    status: s.error ? { code: 2, ...(s.statusMessage ? { message: s.statusMessage } : {}) } : { code: 0 },
  };
}

/** Groups items by resource (service, pod, version) and scope, as a Collector batch does. */
function group<T, U>(items: T[], resource: (x: T) => [string, Attrs], scope: (x: T) => string, map: (x: T) => U) {
  const out = new Map<string, { attrs: Attrs; scopes: Map<string, U[]> }>();
  for (const x of items) {
    const [key, attrs] = resource(x);
    let r = out.get(key);
    if (!r) out.set(key, (r = { attrs, scopes: new Map() }));
    const name = scope(x);
    let list = r.scopes.get(name);
    if (!list) r.scopes.set(name, (list = []));
    list.push(map(x));
  }
  return [...out.values()];
}

const scopeVersion = (lang: Lang) => SDK[lang].instrumentation;

/** OTLP/JSON ExportTraceServiceRequest. */
export function tracesPayload(spans: SimSpan[]) {
  const groups = group(
    spans,
    (s) => [`${s.service.name}|${s.pod.name}|${s.version}`, resourceOf(s.service, s.pod, s.version, true)],
    scopeOf,
    otlpSpan,
  );
  const langOf = (attrs: Attrs) => String(attrs['telemetry.sdk.language']) as Lang;
  return {
    resourceSpans: groups.map((g) => ({
      resource: { attributes: kv(g.attrs) },
      scopeSpans: [...g.scopes].map(([name, list]) => ({ scope: { name, version: scopeVersion(langOf(g.attrs)) }, spans: list })),
    })),
  };
}

// ------------------------------------------------------------------ logs

export type Level = 'INFO' | 'WARN' | 'ERROR';
const SEVERITY: Record<Level, number> = { INFO: 9, WARN: 13, ERROR: 17 };

export interface AppLog {
  svc: Service;
  pod: Pod;
  version: string;
  /** Logger name (the instrumentation scope of a log bridge or appender). */
  scope: string;
  ms: number;
  level: Level;
  body: string;
  attrs: Attrs;
  traceId?: string;
  spanId?: string;
}

const LOGGER: Record<Lang, string> = {
  nodejs: '@opentelemetry/instrumentation-pino',
  go: 'go.opentelemetry.io/contrib/bridges/otelslog',
  python: 'opentelemetry.sdk._logs',
  java: 'io.opentelemetry.logback-appender-1.0',
};

function fromSpan(s: SimSpan, level: Level, body: string, attrs: Attrs = {}, logger?: string, at = s.startMs + s.durationMs): AppLog {
  return {
    svc: s.service,
    pod: s.pod,
    version: s.version,
    scope: LOGGER[s.service.lang],
    ms: at,
    level,
    body,
    attrs: logger ? { 'code.namespace': logger, ...attrs } : attrs,
    traceId: s.traceId,
    spanId: s.spanId,
  };
}

const exceptionAttrs = (s: SimSpan): Attrs =>
  s.exception ? { 'exception.type': s.exception.type, 'exception.message': s.exception.message, 'exception.stacktrace': s.exception.stack } : {};

const ms = (v: number) => `${Math.round(v)}ms`;
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** What the shop's services log while serving one request. */
export function traceLogs(trace: SimTrace): AppLog[] {
  const out: AppLog[] = [];
  const root = trace.spans[0];
  const order = trace.order;
  for (const s of trace.spans) {
    const a = s.attrs;
    const status = Number(a['http.response.status_code']);
    switch (s.service.name) {
      case 'web-frontend':
        if (s === root && s.kind === 'server') {
          const level: Level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
          out.push(fromSpan(s, level, `${a['http.request.method']} ${a['url.path']} ${status} ${ms(s.durationMs)}`, { 'http.request.method': a['http.request.method']!, 'http.route': a['http.route']!, 'url.path': a['url.path']!, 'http.response.status_code': status, duration_ms: Math.round(s.durationMs * 10) / 10 }));
          if (s.exception) out.push(fromSpan(s, 'ERROR', `${s.exception.type}: ${s.exception.message}`, { ...exceptionAttrs(s), 'http.route': a['http.route']! }));
        }
        break;
      case 'api-gateway':
        if (s.kind === 'server' && s.error) out.push(fromSpan(s, 'ERROR', `${a['http.request.method']} ${a['http.route']}: ${s.statusMessage ?? 'upstream error'}`, { 'http.route': a['http.route']!, 'http.response.status_code': status }));
        break;
      case 'search':
        if (a['db.system'] === 'elasticsearch') {
          const q = trace.searchTerm ?? '';
          if (s.error) out.push(fromSpan(s, 'ERROR', `Elasticsearch query on products failed after ${ms(s.durationMs)}: ConnectionTimeout (q="${q}")`, { 'db.system': 'elasticsearch', query: q, ...exceptionAttrs(trace.spans.find((x) => x.service.name === 'search' && x.exception) ?? s) }, 'search.es'));
          else if (s.durationMs > 500) out.push(fromSpan(s, 'WARN', `Slow Elasticsearch query on products: ${ms(s.durationMs)} (q="${q}")`, { 'db.system': 'elasticsearch', query: q, duration_ms: Math.round(s.durationMs) }, 'search.es'));
        }
        break;
      case 'checkout':
        if (s.kind === 'server' && a['http.route'] === '/checkout' && order) {
          const ref = { 'order.id': order.id, 'order.items': order.items, 'payment.method': order.method };
          if (s.exception?.type.includes('NullPointer')) out.push(fromSpan(s, 'ERROR', `Checkout failed for ${order.id}: ${s.exception.type}: ${s.exception.message}`, { ...ref, ...exceptionAttrs(s) }, 'com.acme.checkout.CheckoutController'));
          else if (s.exception) out.push(fromSpan(s, 'ERROR', `Payment failed for ${order.id}: ${s.exception.message}`, { ...ref, ...exceptionAttrs(s) }, 'com.acme.checkout.payments.PaymentClient'));
          else if (status === 402) out.push(fromSpan(s, 'WARN', `Payment declined for ${order.id}: ${order.outcome ?? 'declined'}`, { ...ref, 'payment.outcome': order.outcome ?? 'declined' }, 'com.acme.checkout.payments.PaymentClient'));
          else if (status === 200) out.push(fromSpan(s, 'INFO', `Order ${order.id} placed: ${order.items} item${order.items === 1 ? '' : 's'}, ${usd(order.totalCents)} via ${order.method}`, { ...ref, 'order.total_usd': order.totalCents / 100 }, 'com.acme.checkout.CheckoutController'));
        }
        if (a['db.system'] === 'postgresql' && String(a['db.statement']).includes('FOR UPDATE') && s.durationMs > 1000)
          out.push(fromSpan(s, 'WARN', `Slow inventory lock: waited ${ms(s.durationMs)} for a row lock (${a['db.statement']})`, { 'db.statement': a['db.statement']!, duration_ms: Math.round(s.durationMs) }, 'com.acme.checkout.inventory.InventoryRepository'));
        break;
      case 'payments':
        if (s.kind === 'server' && a['rpc.method'] === 'Charge' && !s.error && order?.outcome === 'captured')
          out.push(fromSpan(s, 'INFO', `charge captured order=${order.id} amount=${usd(order.totalCents)} processor=${order.method === 'paypal' ? 'paypal' : 'stripe'}`, { 'order.id': order.id, 'payment.method': order.method }));
        if (s.kind === 'client' && s.exception && String(a['url.full']).includes('/v1/charges'))
          out.push(fromSpan(s, 'ERROR', `stripe charge failed: ${s.exception.message}`, { 'peer.service': 'stripe', 'url.full': a['url.full']!, ...(order ? { 'order.id': order.id } : {}), ...exceptionAttrs(s) }));
        if (s.kind === 'server' && a['http.route'] === '/health' && s.error) out.push(fromSpan(s, 'WARN', `card processor health probe failed: GET https://api.stripe.com/v1/balance timed out after 1s`, { 'peer.service': 'stripe' }));
        break;
      case 'order-worker':
        if (s.kind === 'consumer')
          out.push(fromSpan(s, 'INFO', `Processed order ${a['messaging.kafka.message.key']} from orders[${a['messaging.kafka.partition']}] in ${ms(s.durationMs)}`, { 'messaging.destination.name': 'orders', 'messaging.kafka.partition': a['messaging.kafka.partition']!, 'order.id': String(a['messaging.kafka.message.key']) }, 'com.acme.worker.OrderConsumer'));
        break;
      case 'catalog':
        if (a['db.system'] === 'postgresql' && s.durationMs > 500) out.push(fromSpan(s, 'WARN', `slow query (${ms(s.durationMs)}): ${a['db.statement']}`, { 'db.statement': a['db.statement']!, duration_ms: Math.round(s.durationMs) }));
        break;
    }
  }
  return out;
}

const GIB = 1024 ** 3;

/** Logs that follow the clock rather than requests: the leaking order-worker's heap warnings and OOMs. */
export function timedLogs(shop: Shop, from: number, to: number): AppLog[] {
  const out: AppLog[] = [];
  const worker = shop.services.worker;
  const pod = worker.pods[0]!;
  const at = (ms: number, level: Level, body: string, attrs: Attrs): AppLog => ({ svc: worker, pod, version: shop.versionAt(worker, ms), scope: LOGGER.java, ms, level, body, attrs: { 'code.namespace': 'com.acme.worker.HeapMonitor', ...attrs } });
  for (let t = Math.ceil(from / 30_000) * 30_000; t < to; t += 30_000) {
    const leak = shop.leak(t);
    if (leak <= 0.85) continue;
    const heap = heapBytes(leak);
    const pause = 180 + 900 * (leak - 0.85) + 60 * hash(7, t / 30_000);
    out.push(at(t, 'WARN', `GC pause (G1 Evacuation Pause) ${Math.round(pause)}ms; heap ${(heap / GIB).toFixed(2)}GB/1.50GB (${Math.round((heap / (1.5 * GIB)) * 100)}%) after collection`, { 'jvm.gc.name': 'G1 Young Generation', 'jvm.gc.pause_ms': Math.round(pause), 'jvm.memory.used': Math.round(heap) }));
  }
  for (const oom of shop.ooms(from + 5000, to + 5000)) {
    out.push(
      at(oom - 5000, 'ERROR', 'java.lang.OutOfMemoryError: Java heap space', {
        'exception.type': 'java.lang.OutOfMemoryError',
        'exception.message': 'Java heap space',
        'exception.stacktrace': [
          'java.lang.OutOfMemoryError: Java heap space',
          '\tat java.base/java.util.Arrays.copyOf(Arrays.java:3537)',
          '\tat java.base/java.util.ArrayList.grow(ArrayList.java:237)',
          '\tat com.acme.worker.fulfilment.ShipmentCache.remember(ShipmentCache.java:58)',
          '\tat com.acme.worker.OrderConsumer.process(OrderConsumer.java:112)',
          '\tat org.springframework.kafka.listener.KafkaMessageListenerContainer$ListenerConsumer.doInvokeRecordListener(KafkaMessageListenerContainer.java:2785)',
        ].join('\n'),
      }),
    );
  }
  return out;
}

/** order-worker heap on k8s-node-c1: 400 MB after a restart, about 1.45 GB just before the OOM kill. */
export const heapBytes = (leak: number) => 400 * 1024 ** 2 + leak * 1.05 * GIB;

/** OTLP/JSON ExportLogsServiceRequest. */
export function logsPayload(logs: AppLog[]) {
  const groups = group(
    logs,
    (l) => [`${l.svc.name}|${l.pod.name}|${l.version}`, resourceOf(l.svc, l.pod, l.version)],
    (l) => l.scope,
    (l) => ({
      timeUnixNano: nanos(l.ms),
      observedTimeUnixNano: nanos(l.ms + 3),
      severityNumber: SEVERITY[l.level],
      severityText: l.level,
      body: { stringValue: l.body },
      attributes: kv(l.attrs),
      ...(l.traceId ? { traceId: l.traceId, spanId: l.spanId, flags: 1 } : {}),
    }),
  );
  return {
    resourceLogs: groups.map((g) => ({
      resource: { attributes: kv(g.attrs) },
      scopeLogs: [...g.scopes].map(([name, logRecords]) => ({ scope: { name }, logRecords })),
    })),
  };
}

// ------------------------------------------------------------------ metrics

const HTTP_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];
const RPC_BOUNDS = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000];

interface Hist {
  kind: 'hist';
  bounds: number[];
  count: number;
  sum: number;
  min: number;
  max: number;
  buckets: number[];
}
interface Sum {
  kind: 'sum';
  value: number;
}
interface Instrument {
  name: string;
  unit: string;
  description: string;
  attrs: Attrs;
  acc: Hist | Sum;
}
interface ResourceAcc {
  attrs: Attrs;
  instruments: Map<string, Instrument>;
}

/** Delta metrics accumulated per time window, like a periodic metric reader with delta temporality. */
export class MetricWindows {
  private windows = new Map<number, Map<string, ResourceAcc>>();

  private instrument(win: number, s: SimSpan, name: string, unit: string, description: string, attrs: Attrs, make: () => Hist | Sum): Instrument {
    let w = this.windows.get(win);
    if (!w) this.windows.set(win, (w = new Map()));
    const rkey = `${s.service.name}|${s.pod.name}|${s.version}`;
    let r = w.get(rkey);
    if (!r) w.set(rkey, (r = { attrs: resourceOf(s.service, s.pod, s.version), instruments: new Map() }));
    const ikey = `${name}|${JSON.stringify(attrs)}`;
    let i = r.instruments.get(ikey);
    if (!i) r.instruments.set(ikey, (i = { name, unit, description, attrs, acc: make() }));
    return i;
  }

  private record(win: number, s: SimSpan, name: string, unit: string, description: string, bounds: number[], attrs: Attrs, value: number) {
    const h = this.instrument(win, s, name, unit, description, attrs, () => ({ kind: 'hist', bounds, count: 0, sum: 0, min: Infinity, max: -Infinity, buckets: new Array(bounds.length + 1).fill(0) })).acc as Hist;
    h.count++;
    h.sum += value;
    h.min = Math.min(h.min, value);
    h.max = Math.max(h.max, value);
    let b = h.bounds.findIndex((x) => value <= x);
    if (b < 0) b = h.bounds.length;
    h.buckets[b]!++;
  }

  private add(win: number, s: SimSpan, name: string, unit: string, description: string, attrs: Attrs, value: number) {
    (this.instrument(win, s, name, unit, description, attrs, () => ({ kind: 'sum', value: 0 })).acc as Sum).value += value;
  }

  /** Records what one request's instrumentation measures into the window starting at `win`. */
  observe(win: number, trace: SimTrace): void {
    for (const s of trace.spans) {
      const a = s.attrs;
      if (s.kind === 'server' && a['http.route']) {
        const status = Number(a['http.response.status_code']);
        this.record(win, s, 'http.server.request.duration', 's', 'Duration of HTTP server requests.', HTTP_BOUNDS, {
          'http.request.method': a['http.request.method']!,
          'http.route': a['http.route']!,
          'http.response.status_code': status,
          ...(status >= 500 ? { 'error.type': String(status) } : {}),
        }, s.durationMs / 1000);
      } else if (s.kind === 'client' && a['peer.service']) {
        const status = a['http.response.status_code'];
        this.record(win, s, 'http.client.request.duration', 's', 'Duration of HTTP client requests.', HTTP_BOUNDS, {
          'http.request.method': a['http.request.method']!,
          'server.address': a['server.address']!,
          ...(status === undefined ? { 'error.type': 'timeout' } : { 'http.response.status_code': Number(status) }),
        }, s.durationMs / 1000);
      } else if (s.kind === 'server' && a['rpc.system']) {
        this.record(win, s, 'rpc.server.duration', 'ms', 'Measures the duration of inbound RPC.', RPC_BOUNDS, {
          'rpc.system': a['rpc.system']!,
          'rpc.service': a['rpc.service']!,
          'rpc.method': a['rpc.method']!,
          'rpc.grpc.status_code': Number(a['rpc.grpc.status_code']),
        }, s.durationMs);
      } else if (s.kind === 'consumer') {
        this.record(win, s, 'messaging.process.duration', 's', 'Duration of processing operation.', HTTP_BOUNDS, {
          'messaging.system': a['messaging.system']!,
          'messaging.destination.name': a['messaging.destination.name']!,
          'messaging.operation.name': 'process',
        }, s.durationMs / 1000);
      }
      if (s.service.name === 'checkout' && s.kind === 'server' && a['http.route'] === '/checkout' && trace.order) {
        const o = trace.order;
        if (o.outcome === 'captured') {
          this.add(win, s, 'acme.orders.created', '{order}', 'Orders placed and paid.', { 'payment.method': o.method }, 1);
          this.add(win, s, 'acme.orders.revenue', 'USD', 'Revenue of paid orders.', { 'payment.method': o.method }, o.totalCents / 100);
        } else {
          this.add(win, s, 'acme.orders.failed', '{order}', 'Checkouts that did not produce a paid order.', { reason: o.outcome ?? 'internal_error' }, 1);
        }
      }
    }
  }

  /** Window starts with data, oldest first. */
  starts(): number[] {
    return [...this.windows.keys()].sort((a, b) => a - b);
  }

  /** OTLP/JSON for one window (points at its end minus 1 ms), removing it; null when empty. */
  take(win: number, sizeMs: number) {
    const w = this.windows.get(win);
    this.windows.delete(win);
    if (!w) return null;
    const start = nanos(win);
    const time = nanos(win + sizeMs - 1);
    return {
      resourceMetrics: [...w.values()].map((r) => {
        const byName = new Map<string, Instrument[]>();
        for (const i of r.instruments.values()) {
          const list = byName.get(i.name) ?? [];
          list.push(i);
          byName.set(i.name, list);
        }
        return {
          resource: { attributes: kv(r.attrs) },
          scopeMetrics: [
            {
              scope: { name: r.attrs['service.name'] === 'checkout' ? 'com.acme.checkout' : 'io.opentelemetry.sdk.metrics', version: '1.0.0' },
              metrics: [...byName.values()].map((list) => metricJson(list, start, time)),
            },
          ],
        };
      }),
    };
  }
}

function metricJson(list: Instrument[], start: string, time: string) {
  const first = list[0]!;
  if (first.acc.kind === 'sum') {
    return {
      name: first.name,
      unit: first.unit,
      description: first.description,
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: list.map((i) => {
          const v = (i.acc as Sum).value;
          return { attributes: kv(i.attrs), startTimeUnixNano: start, timeUnixNano: time, ...(Number.isInteger(v) ? { asInt: String(v) } : { asDouble: v }) };
        }),
      },
    };
  }
  return {
    name: first.name,
    unit: first.unit,
    description: first.description,
    histogram: {
      aggregationTemporality: 1,
      dataPoints: list.map((i) => {
        const h = i.acc as Hist;
        return { attributes: kv(i.attrs), startTimeUnixNano: start, timeUnixNano: time, count: String(h.count), sum: h.sum, min: h.min, max: h.max, bucketCounts: h.buckets.map(String), explicitBounds: h.bounds };
      }),
    },
  };
}

/** Runtime gauges (heap, goroutines, event loop…) of every pod at `t`, as OTLP/JSON. */
export function runtimePayload(shop: Shop, t: number) {
  const MIB = 1024 ** 2;
  const resourceMetrics: object[] = [];
  const traffic = shop.traffic(t) / 2.2;
  for (const svc of Object.values(shop.services)) {
    for (const pod of svc.pods) {
      const leaky = svc === shop.services.worker && pod === svc.pods[0];
      if (leaky && shop.leak(t) < 0.008) continue;
      const seed = seedOf(pod.name);
      const n = (period: number, k = 0) => wobble(seed + k, t, period);
      const version = shop.versionAt(svc, t);
      const metrics: object[] = [];
      const gauge = (name: string, unit: string, value: number, attrs: Attrs = {}) =>
        metrics.push({ name, unit, gauge: { dataPoints: [{ attributes: kv(attrs), timeUnixNano: nanos(t), ...(Number.isInteger(value) ? { asInt: String(value) } : { asDouble: value }) }] } });
      switch (svc.lang) {
        case 'java': {
          const leak = shop.leak(t);
          const heap = leaky ? heapBytes(leak) : (svc.name === 'checkout' ? 610 : 420) * MIB * (1 + 0.12 * n(7 * 60_000)) * (0.9 + 0.1 * traffic);
          gauge('jvm.memory.used', 'By', Math.round(heap), { 'jvm.memory.type': 'heap' });
          gauge('jvm.memory.limit', 'By', Math.round(1.5 * GIB), { 'jvm.memory.type': 'heap' });
          gauge('jvm.thread.count', '{thread}', Math.round((svc.name === 'checkout' ? 86 : 41) + 6 * n(11 * 60_000, 1)));
          gauge('jvm.cpu.recent_utilization', '1', clamp(0.08 + 0.12 * traffic + 0.03 * n(3 * 60_000, 2) + (leaky ? 0.45 * Math.max(0, leak - 0.6) : 0), 0.01, 0.99));
          break;
        }
        case 'go': {
          const goroutines = svc.name === 'payments' ? 140 + 2600 * shop.stripeTimeouts(t) : svc.name === 'api-gateway' ? 210 * traffic : 95 * traffic;
          gauge('go.goroutine.count', '{goroutine}', Math.round(goroutines * (1 + 0.08 * n(4 * 60_000))));
          gauge('go.memory.used', 'By', Math.round((svc.name === 'catalog' ? 118 : 64) * MIB * (1 + 0.15 * n(9 * 60_000, 1))));
          break;
        }
        case 'nodejs':
          gauge('v8js.memory.heap.used', 'By', Math.round(132 * MIB * (1 + 0.18 * n(6 * 60_000))), { 'v8js.heap.space.name': 'old_space' });
          gauge('nodejs.eventloop.delay.p99', 's', clamp(0.012 + 0.008 * traffic + 0.004 * n(2 * 60_000, 1), 0.002, 1));
          break;
        case 'python': {
          const factor = svc.name === 'search' ? shop.searchFactor(t) : 1;
          gauge('process.memory.usage', 'By', Math.round((svc.name === 'search' ? 286 : 214) * MIB * (1 + 0.1 * n(8 * 60_000))));
          gauge('process.cpu.utilization', '1', clamp((0.11 + 0.14 * traffic) * factor + 0.03 * n(3 * 60_000, 1), 0.01, 0.99));
          break;
        }
      }
      resourceMetrics.push({ resource: { attributes: kv(resourceOf(svc, pod, version)) }, scopeMetrics: [{ scope: { name: `io.opentelemetry.runtime-telemetry.${svc.lang}`, version: SDK[svc.lang].instrumentation }, metrics }] });
    }
  }
  return { resourceMetrics };
}
