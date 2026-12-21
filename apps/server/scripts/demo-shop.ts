/**
 * The Acme Shop behind the demo's telemetry: eight microservices on a small Kubernetes cluster plus
 * their data stores, simulated request by request. Every request is a trace with the span shapes
 * OpenTelemetry SDKs produce; request metrics and logs are derived from the same traces, so APM,
 * metrics and logs always agree.
 *
 * The story, relative to the demo start:
 *   - checkout 2.15.0 shipped 3h07m ago: it locks inventory rows one by one (slower checkouts, more
 *     Postgres locks) and a coupon bug throws a NullPointerException on 2.5% of orders;
 *   - web-frontend 1.43.0 shipped 5h22m ago with a rare TypeError on product pages;
 *   - the card processor started timing out 34 minutes ago: about one charge in five hits the 3 s
 *     deadline and the checkout fails with a 502 (the demo's payments monitor pages for this too);
 *   - Elasticsearch has been getting slower for six hours (search latency up 70%);
 *   - order-worker leaks memory: its pod on k8s-node-c1 is OOM-killed every 2h10m.
 */
import type { SpanKind } from '../src/shared/telemetry';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const GIB = 1024 ** 3;

// ------------------------------------------------------------------ randomness

export type Rand = () => number;

/** Small, fast, seedable PRNG (mulberry32): the backfill is the same on every run. */
export function seeded(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Random {
  constructor(readonly next: Rand) {}
  between(a: number, b: number): number {
    return a + this.next() * (b - a);
  }
  int(a: number, b: number): number {
    return Math.floor(this.between(a, b + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)]!;
  }
  gauss(): number {
    let u = 0;
    while (!u) u = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }
  /** Log-normal latency around a median (ms). */
  lat(median: number, spread = 0.35): number {
    return median * Math.exp(this.gauss() * spread);
  }
  /** Poisson-distributed count with the given mean. */
  poisson(mean: number): number {
    if (mean <= 0) return 0;
    if (mean > 50) return Math.max(0, Math.round(mean + Math.sqrt(mean) * this.gauss()));
    const limit = Math.exp(-mean);
    let k = 0;
    let p = this.next();
    while (p > limit) {
      k++;
      p *= this.next();
    }
    return k;
  }
  hex(n: number): string {
    let s = '';
    while (s.length < n) s += Math.floor(this.next() * 0x100000000).toString(16).padStart(8, '0');
    return s.slice(0, n);
  }
}

// ------------------------------------------------------------------ hosts, services and pods

export interface Disk {
  device: string;
  mount: string;
  bytes: number;
  /** Fraction in use 24 hours before the demo start. */
  used: number;
  /** Fraction added per day. */
  growth: number;
}

export interface Host {
  name: string;
  role: string;
  zone: string;
  instanceType: string;
  cores: number;
  memBytes: number;
  ip: string;
  disks: Disk[];
  /** Hours since boot at the demo start. */
  uptimeHours: number;
  /** Kubernetes nodes belong to the cluster. */
  cluster?: string;
}

export type Lang = 'nodejs' | 'go' | 'python' | 'java';

export interface Pod {
  name: string;
  host: Host;
  ip: string;
}

export interface Service {
  name: string;
  lang: Lang;
  pods: Pod[];
  /** [fromMs, version], ascending. */
  versions: Array<[number, string]>;
}

export const REGION = 'us-east-1';
export const CLUSTER = 'shop-prod';
export const ENV = 'prod';

const node = (name: string, zone: string, ip: string, uptimeHours: number): Host => ({
  name,
  role: 'k8s-node',
  zone,
  instanceType: 'm6i.2xlarge',
  cores: 8,
  memBytes: 32 * GIB,
  ip,
  disks: [{ device: '/dev/nvme0n1p1', mount: '/', bytes: 100 * GIB, used: 0.38, growth: 0.002 }],
  uptimeHours,
  cluster: CLUSTER,
});

export const HOSTS: Host[] = [
  node('k8s-node-a1', 'us-east-1a', '10.0.1.21', 412),
  node('k8s-node-a2', 'us-east-1a', '10.0.1.37', 412),
  node('k8s-node-b1', 'us-east-1b', '10.0.2.14', 389),
  node('k8s-node-b2', 'us-east-1b', '10.0.2.52', 389),
  node('k8s-node-c1', 'us-east-1c', '10.0.3.9', 97),
  {
    name: 'pg-primary-1',
    role: 'database',
    zone: 'us-east-1a',
    instanceType: 'r6i.2xlarge',
    cores: 8,
    memBytes: 64 * GIB,
    ip: '10.0.11.5',
    disks: [
      { device: '/dev/nvme0n1p1', mount: '/', bytes: 50 * GIB, used: 0.31, growth: 0.001 },
      { device: '/dev/nvme1n1', mount: '/var/lib/postgresql', bytes: 1000 * GIB, used: 0.71, growth: 0.015 },
    ],
    uptimeHours: 1730,
  },
  {
    name: 'pg-replica-1',
    role: 'database',
    zone: 'us-east-1b',
    instanceType: 'r6i.2xlarge',
    cores: 8,
    memBytes: 64 * GIB,
    ip: '10.0.12.5',
    disks: [
      { device: '/dev/nvme0n1p1', mount: '/', bytes: 50 * GIB, used: 0.29, growth: 0.001 },
      { device: '/dev/nvme1n1', mount: '/var/lib/postgresql', bytes: 1000 * GIB, used: 0.7, growth: 0.015 },
    ],
    uptimeHours: 1730,
  },
  {
    name: 'redis-1',
    role: 'cache',
    zone: 'us-east-1b',
    instanceType: 'r6g.large',
    cores: 2,
    memBytes: 16 * GIB,
    ip: '10.0.12.31',
    disks: [{ device: '/dev/nvme0n1p1', mount: '/', bytes: 50 * GIB, used: 0.22, growth: 0.002 }],
    uptimeHours: 2210,
  },
  {
    name: 'es-search-1',
    role: 'search',
    zone: 'us-east-1c',
    instanceType: 'r6i.xlarge',
    cores: 4,
    memBytes: 32 * GIB,
    ip: '10.0.13.12',
    disks: [
      { device: '/dev/nvme0n1p1', mount: '/', bytes: 50 * GIB, used: 0.27, growth: 0.001 },
      { device: '/dev/nvme1n1', mount: '/var/lib/elasticsearch', bytes: 500 * GIB, used: 0.48, growth: 0.004 },
    ],
    uptimeHours: 1150,
  },
  {
    name: 'kafka-1',
    role: 'queue',
    zone: 'us-east-1a',
    instanceType: 'm6i.xlarge',
    cores: 4,
    memBytes: 16 * GIB,
    ip: '10.0.11.40',
    disks: [
      { device: '/dev/nvme0n1p1', mount: '/', bytes: 50 * GIB, used: 0.25, growth: 0.001 },
      { device: '/dev/nvme1n1', mount: '/var/lib/kafka', bytes: 500 * GIB, used: 0.62, growth: 0.006 },
    ],
    uptimeHours: 1150,
  },
];

const host = (name: string) => HOSTS.find((h) => h.name === name)!;

/** "checkout-7d9f8b6c4-x2k9p"-style pod names (deterministic). */
function pods(rand: Random, service: string, nodes: string[]): Pod[] {
  const consonants = 'bcdfghjklmnpqrstvwxz';
  const word = (n: number) => Array.from({ length: n }, () => rand.pick([...consonants, ...'2456789'])).join('');
  const replicaSet = word(9);
  return nodes.map((n, i) => ({ name: `${service}-${replicaSet}-${word(5)}`, host: host(n), ip: `10.42.${i + 1}.${rand.int(10, 250)}` }));
}

export interface Story {
  /** Demo start (ms): the backfill ends and the live feed begins here. */
  start: number;
  frontendDeploy: number;
  checkoutDeploy: number;
  stripeOutage: number;
  searchDrift: number;
  /** order-worker on k8s-node-c1 is OOM-killed at these times (every OOM_PERIOD). */
  oomPhase: number;
}

const OOM_PERIOD = 2 * HOUR + 10 * MINUTE;

export function storyFor(start: number): Story {
  return {
    start,
    frontendDeploy: start - 5 * HOUR - 22 * MINUTE,
    checkoutDeploy: start - 3 * HOUR - 7 * MINUTE,
    stripeOutage: start - 34 * MINUTE,
    searchDrift: start - 6 * HOUR,
    oomPhase: start - 47 * MINUTE,
  };
}

// ------------------------------------------------------------------ spans

export interface ErrInfo {
  type: string;
  message: string;
  stack: string;
}

export type Attrs = Record<string, string | number | boolean>;

export interface SimSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: Service;
  pod: Pod;
  version: string;
  name: string;
  kind: SpanKind;
  startMs: number;
  durationMs: number;
  error: boolean;
  statusMessage: string | null;
  attrs: Attrs;
  exception: ErrInfo | null;
}

/** Organic flows, plus the endpoints the demo's synthetic monitors call. */
export type Flow = 'product' | 'search' | 'home' | 'cart' | 'checkout' | 'login' | 'health' | 'payments-health';
export type PaymentMethod = 'card' | 'paypal' | 'apple_pay';
export type ChargeOutcome = 'captured' | 'card_declined' | 'insufficient_funds' | 'processor_timeout';

export interface Order {
  id: string;
  items: number;
  totalCents: number;
  method: PaymentMethod;
  /** Null when the checkout failed before charging (the coupon bug). */
  outcome: ChargeOutcome | null;
}

export interface SimTrace {
  traceId: string;
  flow: Flow;
  startMs: number;
  /** Root (web-frontend) span first. */
  spans: SimSpan[];
  order?: Order;
  searchTerm?: string;
  productId?: number;
  /** Elasticsearch time when the search went to the index. */
  searchMs?: number;
}

interface Node {
  svc: Service;
  name: string;
  kind: SpanKind;
  attrs: Attrs;
  self: number;
  kids: Node[];
  /** Children run in parallel. */
  par?: boolean;
  /** Runs `lag` ms after its parent ends (asynchronous consumers). */
  lag?: number;
  err?: ErrInfo;
  error?: boolean;
  msg?: string;
  d?: number;
}

const GAP = 0.1;
const SEARCH_TERMS = ['rain jacket', 'trail runners', 'daypack', 'merino socks', 'headlamp', 'tent 2 person', 'water bottle', 'down vest', 'gaiters', 'trekking poles'];
const PRODUCTS = [8812, 1204, 3371, 4410, 5099, 6123, 7001, 9930, 1042, 2207];

export interface Shop {
  story: Story;
  services: Record<'frontend' | 'gateway' | 'catalog' | 'search' | 'recs' | 'checkout' | 'payments' | 'worker', Service>;
  rand: Random;
  /** Requests (traces) per second at `t`. */
  traffic(t: number): number;
  /** Share of card charges hitting the processor deadline at `t`. */
  stripeTimeouts(t: number): number;
  /** Elasticsearch slowdown factor at `t`. */
  searchFactor(t: number): number;
  versionAt(svc: Service, t: number): string;
  /** order-worker heap growth on k8s-node-c1: 0 right after an OOM kill, 1 just before the next. */
  leak(t: number): number;
  /** OOM kill times in [from, to). */
  ooms(from: number, to: number): number[];
  /** One request starting at `t`. */
  trace(t: number, opts?: TraceOptions): SimTrace;
}

/** Continue a caller's trace (W3C traceparent) and pick the request instead of sampling it. */
export interface TraceOptions {
  flow?: Flow;
  traceId?: string;
  parentSpanId?: string;
  searchTerm?: string;
  method?: PaymentMethod;
  /** Rename the root span's route (the API path a synthetic check called). */
  root?: { method: string; route: string; path: string };
}

/**
 * The shop at `start`. Shops with different seeds share the same pods (the topology has its own
 * seed) but see different requests: the demo uses one for the backfill and one for the live feed.
 */
export function createShop(start: number, seed = 7): Shop {
  const rand = new Random(seeded(seed));
  const topology = new Random(seeded(0x5eed));
  const story = storyFor(start);
  const svc = (name: string, lang: Lang, nodes: string[], versions: Array<[number, string]>): Service => ({ name, lang, pods: pods(topology, name, nodes), versions });
  const S = {
    frontend: svc('web-frontend', 'nodejs', ['k8s-node-a1', 'k8s-node-b1', 'k8s-node-c1'], [
      [0, '1.42.1'],
      [story.frontendDeploy, '1.43.0'],
    ]),
    gateway: svc('api-gateway', 'go', ['k8s-node-a2', 'k8s-node-b2'], [[0, '3.8.2']]),
    catalog: svc('catalog', 'go', ['k8s-node-a1', 'k8s-node-b2'], [[0, '5.2.0']]),
    search: svc('search', 'python', ['k8s-node-a2', 'k8s-node-c1'], [[0, '0.19.4']]),
    recs: svc('recommendations', 'python', ['k8s-node-b1', 'k8s-node-c1'], [[0, '2.3.1']]),
    checkout: svc('checkout', 'java', ['k8s-node-a1', 'k8s-node-b1', 'k8s-node-b2'], [
      [0, '2.14.3'],
      [story.checkoutDeploy, '2.15.0'],
    ]),
    payments: svc('payments', 'go', ['k8s-node-a2', 'k8s-node-b1'], [[0, '1.31.0']]),
    worker: svc('order-worker', 'java', ['k8s-node-c1', 'k8s-node-a2'], [
      [0, '2.14.3'],
      [story.checkoutDeploy + 2 * MINUTE, '2.15.0'],
    ]),
  };

  const versionAt = (s: Service, t: number) => {
    let v = s.versions[0]![1];
    for (const [from, ver] of s.versions) if (t >= from) v = ver;
    return v;
  };

  const traffic = (t: number) => {
    const hour = (t % DAY) / HOUR;
    // Busiest mid-afternoon UTC, quietest before dawn, with a slow wobble.
    return 2.2 * (1 + 0.35 * Math.sin((2 * Math.PI * (hour - 9)) / 24)) * (1 + 0.06 * Math.sin(t / (17 * MINUTE)));
  };
  const stripeTimeouts = (t: number) => {
    const since = t - story.stripeOutage;
    if (since < 0) return 0;
    const ramp = Math.min(1, since / (12 * MINUTE));
    return (0.04 + 0.17 * ramp) * (1 + 0.15 * Math.sin(t / (97 * 1000)));
  };
  const searchFactor = (t: number) => {
    const since = t - story.searchDrift;
    if (since <= 0) return 1;
    return 1 + 0.7 * Math.min(1, since / (story.start - story.searchDrift));
  };
  const leak = (t: number) => {
    const phase = (((t - story.oomPhase) % OOM_PERIOD) + OOM_PERIOD) % OOM_PERIOD;
    return phase / OOM_PERIOD;
  };
  const ooms = (from: number, to: number) => {
    const out: number[] = [];
    let k = Math.ceil((from - story.oomPhase) / OOM_PERIOD);
    for (let t = story.oomPhase + k * OOM_PERIOD; t < to; t = story.oomPhase + ++k * OOM_PERIOD) out.push(t);
    return out;
  };

  // ---------------------------------------------------------------- tree building

  const mk = (s: Service, name: string, kind: SpanKind, attrs: Attrs, self: number, kids: Node[] = [], extra: Partial<Node> = {}): Node => ({ svc: s, name, kind, attrs, self, kids, ...extra });
  const dur = (n: Node): number => {
    if (n.d !== undefined) return n.d;
    const sync = n.kids.filter((k) => k.lag === undefined);
    const ds = sync.map(dur);
    n.d = n.self + (n.par ? Math.max(0, ...ds) : ds.reduce((a, b) => a + b, 0)) + sync.length * GAP;
    return n.d;
  };
  const failed = (n: Node) => Boolean(n.err || n.error);

  const PORT = 8080;
  const httpServer = (s: Service, method: string, route: string, path: string, status: number, self: number, kids: Node[], extra: Partial<Node> = {}) =>
    mk(
      s,
      `${method} ${route}`,
      'server',
      {
        'http.request.method': method,
        'http.route': route,
        'url.path': path,
        'url.scheme': 'http',
        'http.response.status_code': status,
        'server.address': s.name,
        'server.port': PORT,
        'network.protocol.version': '1.1',
        'client.address': `10.42.${rand.int(1, 9)}.${rand.int(2, 250)}`,
      },
      self,
      kids,
      status >= 500 && !extra.err && !extra.msg ? { ...extra, error: true } : extra,
    );
  const callHttp = (from: Service, server: Node, method: string, path: string) => {
    const status = Number(server.attrs['http.response.status_code']);
    return mk(
      from,
      method,
      'client',
      { 'http.request.method': method, 'url.full': `http://${server.svc.name}:${PORT}${path}`, 'server.address': server.svc.name, 'server.port': PORT, 'http.response.status_code': status },
      rand.lat(0.7, 0.4),
      [server],
      status >= 500 ? { error: true, msg: `HTTP ${status}` } : {},
    );
  };
  const pg = (s: Service, op: string, table: string, statement: string, ms: number, replica = false, extra: Partial<Node> = {}) =>
    mk(
      s,
      `${op} shop.${table}`,
      'client',
      {
        'db.system': 'postgresql',
        'db.name': 'shop',
        'db.user': 'shop_app',
        'db.statement': statement,
        'db.operation': op,
        'db.sql.table': table,
        'server.address': replica ? 'pg-replica.shop.internal' : 'pg-primary.shop.internal',
        'server.port': 5432,
      },
      ms,
      [],
      extra,
    );
  const redis = (s: Service, cmd: string, key: string, ms = rand.lat(0.45, 0.4)) =>
    mk(s, cmd, 'client', { 'db.system': 'redis', 'db.statement': `${cmd} ${key}`, 'db.operation': cmd, 'server.address': 'redis-cache.shop.internal', 'server.port': 6379, 'db.redis.database_index': 0 }, ms);

  // ---------------------------------------------------------------- errors

  const frontendTypeError = (): ErrInfo => ({
    type: 'TypeError',
    message: "Cannot read properties of undefined (reading 'price')",
    stack: [
      "TypeError: Cannot read properties of undefined (reading 'price')",
      '    at formatPrice (/app/src/lib/money.ts:14:22)',
      '    at ProductPrice (/app/src/components/ProductPrice.tsx:9:18)',
      '    at renderWithHooks (/app/node_modules/react-dom/cjs/react-dom-server.node.production.js:4112:18)',
      '    at renderElement (/app/node_modules/react-dom/cjs/react-dom-server.node.production.js:4290:21)',
      '    at async ProductPage (/app/src/pages/products/[id].tsx:41:5)',
    ].join('\n'),
  });
  const couponNpe = (): ErrInfo => ({
    type: 'java.lang.NullPointerException',
    message: 'Cannot invoke "com.acme.checkout.model.Coupon.getDiscount()" because "coupon" is null',
    stack: [
      'java.lang.NullPointerException: Cannot invoke "com.acme.checkout.model.Coupon.getDiscount()" because "coupon" is null',
      '\tat com.acme.checkout.pricing.PriceCalculator.applyCoupon(PriceCalculator.java:87)',
      '\tat com.acme.checkout.pricing.PriceCalculator.total(PriceCalculator.java:52)',
      '\tat com.acme.checkout.CheckoutService.placeOrder(CheckoutService.java:131)',
      '\tat com.acme.checkout.api.CheckoutController.checkout(CheckoutController.java:64)',
      '\tat org.springframework.web.servlet.DispatcherServlet.doDispatch(DispatcherServlet.java:1089)',
      '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
    ].join('\n'),
  });
  const paymentFailed = (ms: number): ErrInfo => ({
    type: 'com.acme.checkout.payments.PaymentException',
    message: `payment authorization failed: DEADLINE_EXCEEDED: deadline exceeded after ${(ms / 1000).toFixed(3)}s`,
    stack: [
      `com.acme.checkout.payments.PaymentException: payment authorization failed: DEADLINE_EXCEEDED: deadline exceeded after ${(ms / 1000).toFixed(3)}s`,
      '\tat com.acme.checkout.payments.PaymentsClient.charge(PaymentsClient.java:73)',
      '\tat com.acme.checkout.CheckoutService.placeOrder(CheckoutService.java:144)',
      '\tat com.acme.checkout.api.CheckoutController.checkout(CheckoutController.java:64)',
      `Caused by: io.grpc.StatusRuntimeException: DEADLINE_EXCEEDED: deadline exceeded after ${(ms / 1000).toFixed(3)}s`,
      '\tat io.grpc.stub.ClientCalls.toStatusRuntimeException(ClientCalls.java:268)',
      '\t... 4 more',
    ].join('\n'),
  });
  const stripeTimeout = (): ErrInfo => ({
    type: '*url.Error',
    message: 'Post "https://api.stripe.com/v1/charges": context deadline exceeded',
    stack: [
      'goroutine 1841 [running]:',
      'github.com/acme/payments/internal/stripe.(*Client).Charge(0xc0003a2f00, {0x1a2b3c0, 0xc000512a50}, 0xc0001e4d20)',
      '\t/src/internal/stripe/client.go:118 +0x3c5',
      'github.com/acme/payments/internal/charge.(*Service).Charge(0xc00011c870, {0x1a2b3c0, 0xc000512a50}, 0xc0004b6000)',
      '\t/src/internal/charge/service.go:77 +0x2a4',
      'github.com/acme/payments/internal/grpcapi.(*Server).Charge(0xc0001a6f40, {0x1a2b3c0, 0xc000512a50}, 0xc0004b6000)',
      '\t/src/internal/grpcapi/server.go:41 +0x8c',
    ].join('\n'),
  });
  const esTimeout = (): ErrInfo => ({
    type: 'elasticsearch.ConnectionTimeout',
    message: 'Connection timed out',
    stack: [
      'Traceback (most recent call last):',
      '  File "/app/search/views.py", line 31, in search',
      '    hits = backend.query(term, filters)',
      '  File "/app/search/backends/elastic.py", line 58, in query',
      '    resp = self.client.search(index="products", query=q, size=24)',
      '  File "/usr/local/lib/python3.12/site-packages/elastic_transport/_transport.py", line 342, in perform_request',
      '    raise ConnectionTimeout(',
      'elasticsearch.ConnectionTimeout: Connection timed out',
    ].join('\n'),
  });

  // ---------------------------------------------------------------- handlers

  const catalogProduct = (id: number) => {
    const kids: Node[] = [redis(S.catalog, 'GET', `product:${id}`)];
    if (!rand.chance(0.78)) {
      const slow = rand.chance(0.01);
      kids.push(
        pg(S.catalog, 'SELECT', 'products', `SELECT id, sku, name, price_cents, stock FROM products WHERE id = ${id} AND deleted_at IS NULL`, slow ? rand.between(900, 2600) : rand.lat(2.8, 0.45), true),
        redis(S.catalog, 'SETEX', `product:${id}`),
      );
    }
    return httpServer(S.catalog, 'GET', '/products/{id}', `/products/${id}`, 200, rand.lat(1.4, 0.3), kids);
  };
  const catalogList = () =>
    httpServer(S.catalog, 'GET', '/products', '/products', 200, rand.lat(2.2, 0.3), [
      pg(S.catalog, 'SELECT', 'products', 'SELECT id, sku, name, price_cents FROM products WHERE featured = true ORDER BY rank DESC LIMIT 24', rand.lat(5.5, 0.5), true),
    ]);
  const recommendations = (id: number | null) =>
    httpServer(
      S.recs,
      'GET',
      id ? '/recommendations/{product_id}' : '/recommendations/home',
      id ? `/recommendations/${id}` : '/recommendations/home',
      200,
      rand.lat(7, 0.4),
      [
        redis(S.recs, 'ZREVRANGE', id ? `recs:${id}` : 'recs:home'),
        ...(rand.chance(0.15) ? [pg(S.recs, 'SELECT', 'product_embeddings', `SELECT product_id, vector FROM product_embeddings WHERE product_id IN (${id ?? 1042}, 2207, 3371)`, rand.lat(9, 0.5), true)] : []),
      ],
    );
  const searchServer = (t: number, term: string) => {
    const kids: Node[] = [redis(S.search, 'GET', `search:${term.replace(/ /g, '+')}`)];
    let fail = false;
    let esMs: number | undefined;
    if (rand.chance(0.7)) {
      const factor = searchFactor(t);
      fail = rand.chance(0.004 * factor * factor);
      esMs = fail ? rand.between(1000, 1004) : rand.lat(190 * factor, 0.45);
      kids.push(
        mk(
          S.search,
          'search',
          'client',
          {
            'db.system': 'elasticsearch',
            'db.operation': 'search',
            'db.elasticsearch.path_parts.index': 'products',
            'http.request.method': 'POST',
            'url.full': 'http://es-search.shop.internal:9200/products/_search',
            'server.address': 'es-search.shop.internal',
            'server.port': 9200,
          },
          esMs,
          [],
          fail ? { error: true, msg: 'ConnectionTimeout' } : {},
        ),
      );
      if (!fail) kids.push(redis(S.search, 'SETEX', `search:${term.replace(/ /g, '+')}`));
    }
    const n = httpServer(S.search, 'GET', '/search', `/search?q=${encodeURIComponent(term)}`, fail ? 500 : 200, rand.lat(4, 0.4), kids, fail ? { err: esTimeout() } : {});
    return { node: n, esMs };
  };

  const checkoutServer = (t: number, order: Order) => {
    const v215 = t >= story.checkoutDeploy;
    const session = `sess_${rand.hex(12)}`;
    const kids: Node[] = [
      redis(S.checkout, 'HGETALL', `cart:${session}`),
      pg(S.checkout, 'SELECT', 'carts', `SELECT c.id, i.product_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id WHERE c.session_id = '${session}'`, rand.lat(3.2, 0.4)),
    ];
    if (v215) {
      // 2.15.0 locks each row separately: slower, and lock waits pile up under load.
      for (let i = 0; i < order.items; i++) {
        const wait = rand.chance(0.03) ? rand.between(150, 1400) : rand.lat(11, 0.5);
        kids.push(pg(S.checkout, 'SELECT', 'inventory', `SELECT available FROM inventory WHERE product_id = ${rand.pick(PRODUCTS)} FOR UPDATE`, wait));
      }
    } else {
      const ids = Array.from({ length: order.items }, () => rand.pick(PRODUCTS));
      kids.push(pg(S.checkout, 'SELECT', 'inventory', `SELECT product_id, available FROM inventory WHERE product_id IN (${ids.join(', ')})`, rand.lat(4.5, 0.4)));
    }
    if (v215 && rand.chance(0.025)) {
      order.outcome = null;
      return httpServer(S.checkout, 'POST', '/checkout', '/checkout', 500, rand.lat(9, 0.3), kids, { err: couponNpe() });
    }

    const timeout = order.method === 'card' && rand.chance(stripeTimeouts(t));
    const declined: ChargeOutcome | null = timeout ? null : rand.chance(0.025) ? 'card_declined' : rand.chance(0.008) ? 'insufficient_funds' : null;
    const slowness = t >= story.stripeOutage ? 2.6 : 1;
    const processorMs = timeout ? rand.between(2985, 2999) : rand.lat(260 * slowness, 0.3);
    const processor =
      order.method === 'paypal'
        ? { url: 'https://api-m.paypal.com/v2/checkout/orders', address: 'api-m.paypal.com', peer: 'paypal' }
        : { url: 'https://api.stripe.com/v1/charges', address: 'api.stripe.com', peer: 'stripe' };
    order.outcome = timeout ? 'processor_timeout' : (declined ?? 'captured');
    const grpcCode = timeout ? 4 : declined ? 9 : 0;
    const charge = mk(
      S.payments,
      'payments.v1.PaymentService/Charge',
      'server',
      { 'rpc.system': 'grpc', 'rpc.service': 'payments.v1.PaymentService', 'rpc.method': 'Charge', 'rpc.grpc.status_code': grpcCode, 'server.address': 'payments', 'server.port': 50051 },
      rand.lat(3, 0.3),
      [
        pg(S.payments, 'SELECT', 'payment_methods', `SELECT id, token, brand FROM payment_methods WHERE customer_id = ${rand.int(1000, 99999)} AND is_default`, rand.lat(2.1, 0.4)),
        mk(
          S.payments,
          'POST',
          'client',
          {
            'http.request.method': 'POST',
            'url.full': processor.url,
            'server.address': processor.address,
            'server.port': 443,
            'peer.service': processor.peer,
            ...(timeout ? {} : { 'http.response.status_code': declined ? 402 : 200 }),
          },
          processorMs,
          [],
          timeout ? { err: stripeTimeout() } : {},
        ),
        ...(timeout
          ? []
          : [pg(S.payments, 'INSERT', 'payments', `INSERT INTO payments (order_ref, amount_cents, currency, status) VALUES ('${order.id}', ${order.totalCents}, 'USD', '${declined ? 'declined' : 'captured'}')`, rand.lat(3.4, 0.4))]),
      ],
      timeout ? { error: true, msg: 'DEADLINE_EXCEEDED' } : {},
    );
    kids.push(
      mk(
        S.checkout,
        'payments.v1.PaymentService/Charge',
        'client',
        { 'rpc.system': 'grpc', 'rpc.service': 'payments.v1.PaymentService', 'rpc.method': 'Charge', 'rpc.grpc.status_code': grpcCode, 'server.address': 'payments', 'server.port': 50051 },
        rand.lat(0.8, 0.3),
        [charge],
        timeout ? { error: true, msg: 'DEADLINE_EXCEEDED: deadline exceeded' } : {},
      ),
    );
    if (timeout) return httpServer(S.checkout, 'POST', '/checkout', '/checkout', 502, rand.lat(6, 0.3), kids, { err: paymentFailed(processorMs) });
    if (declined) return httpServer(S.checkout, 'POST', '/checkout', '/checkout', 402, rand.lat(5, 0.3), kids);

    kids.push(pg(S.checkout, 'INSERT', 'orders', `INSERT INTO orders (id, session_id, total_cents, status) VALUES ('${order.id}', '${session}', ${order.totalCents}, 'paid')`, rand.lat(4, 0.4)));
    const consumer = mk(
      S.worker,
      'orders process',
      'consumer',
      {
        'messaging.system': 'kafka',
        'messaging.operation': 'process',
        'messaging.destination.name': 'orders',
        'messaging.kafka.consumer.group': 'order-worker',
        'messaging.kafka.message.key': order.id,
        'messaging.kafka.partition': rand.int(0, 11),
      },
      rand.lat(3, 0.3),
      [
        pg(S.worker, 'UPDATE', 'orders', `UPDATE orders SET status = 'fulfilling', updated_at = now() WHERE id = '${order.id}'`, rand.lat(3.5, 0.4)),
        mk(
          S.worker,
          'POST',
          'client',
          { 'http.request.method': 'POST', 'url.full': 'https://api.sendgrid.com/v3/mail/send', 'server.address': 'api.sendgrid.com', 'server.port': 443, 'peer.service': 'sendgrid', 'http.response.status_code': 202 },
          rand.lat(120, 0.35),
        ),
      ],
      { lag: rand.lat(25, 1.1) },
    );
    kids.push(
      mk(
        S.checkout,
        'orders publish',
        'producer',
        { 'messaging.system': 'kafka', 'messaging.operation': 'publish', 'messaging.destination.name': 'orders', 'messaging.kafka.message.key': order.id, 'server.address': 'kafka-0.shop.internal' },
        rand.lat(1.8, 0.4),
        [consumer],
      ),
    );
    return httpServer(S.checkout, 'POST', '/checkout', '/checkout', 200, v215 ? rand.lat(16, 0.3) : rand.lat(9, 0.3), kids);
  };

  const cartServer = (t: number) => {
    const v215 = t >= story.checkoutDeploy;
    const session = `sess_${rand.hex(12)}`;
    const id = rand.pick(PRODUCTS);
    return httpServer(S.checkout, 'POST', '/cart/items', '/cart/items', 201, v215 ? rand.lat(6, 0.3) : rand.lat(3.5, 0.3), [
      redis(S.checkout, 'HGETALL', `cart:${session}`),
      pg(S.checkout, 'SELECT', 'products', `SELECT price_cents, stock FROM products WHERE id = ${id}`, rand.lat(2.4, 0.4)),
      ...(v215 ? [pg(S.checkout, 'SELECT', 'inventory', `SELECT available FROM inventory WHERE product_id = ${id} FOR UPDATE`, rand.lat(12, 0.5))] : []),
      redis(S.checkout, 'HSET', `cart:${session}`),
    ]);
  };

  /** Deep health check: the checkout service pings its database and cache. */
  const healthServer = () =>
    httpServer(S.checkout, 'GET', '/health', '/health', 200, rand.lat(0.6, 0.3), [pg(S.checkout, 'SELECT', 'health', 'SELECT 1', rand.lat(0.9, 0.3)), redis(S.checkout, 'PING', '')]);

  /** Card processor reachability, with a stricter 1 s deadline than charges: fails for the whole outage. */
  const paymentsHealthServer = (t: number) => {
    const down = t >= story.stripeOutage;
    const ms = down ? rand.between(1000, 1003) : rand.lat(140, 0.3);
    const probe = mk(
      S.payments,
      'GET',
      'client',
      {
        'http.request.method': 'GET',
        'url.full': 'https://api.stripe.com/v1/balance',
        'server.address': 'api.stripe.com',
        'server.port': 443,
        'peer.service': 'stripe',
        ...(down ? {} : { 'http.response.status_code': 200 }),
      },
      ms,
      [],
      down ? { err: stripeTimeout() } : {},
    );
    return httpServer(S.payments, 'GET', '/health', '/health', down ? 503 : 200, rand.lat(0.8, 0.3), [probe], down ? { error: true, msg: 'card processor timed out' } : {});
  };

  const gateway = (method: string, route: string, path: string, inner: Node, innerPath: string) => {
    const innerStatus = Number(inner.attrs['http.response.status_code']);
    const status = innerStatus >= 500 ? 502 : innerStatus;
    return httpServer(S.gateway, method, route, path, status, rand.lat(1.1, 0.3), [callHttp(S.gateway, inner, method, innerPath)], status >= 500 ? { error: true, msg: `upstream ${inner.svc.name} returned ${innerStatus}` } : {});
  };
  const gatewayParallel = (route: string, path: string, calls: Array<[Node, string]>) =>
    httpServer(S.gateway, 'GET', route, path, 200, rand.lat(1.3, 0.3), calls.map(([n, p]) => callHttp(S.gateway, n, 'GET', p)), { par: true });

  const frontend = (method: string, route: string, path: string, gw: Node, gwPath: string, self: number, ok: number, err?: ErrInfo) => {
    const gwStatus = Number(gw.attrs['http.response.status_code']);
    const status = err || gwStatus >= 500 ? 500 : gwStatus >= 400 ? gwStatus : ok;
    return httpServer(S.frontend, method, route, path, status, self, [callHttp(S.frontend, gw, method, gwPath)], err ? { err } : status >= 500 ? { error: true, msg: 'Internal Server Error' } : {});
  };

  // ---------------------------------------------------------------- flows

  const FLOWS: Array<[number, Flow]> = [
    [0.36, 'product'],
    [0.2, 'search'],
    [0.16, 'home'],
    [0.16, 'cart'],
    [0.12, 'checkout'],
  ];

  const emit = (n: Node, startMs: number, parentId: string | null, traceId: string, chosen: Map<string, Pod>, at: number, out: SimSpan[]): void => {
    const spanId = rand.hex(16);
    const d = dur(n);
    let pod = chosen.get(n.svc.name);
    if (!pod) {
      // The leaking worker pod is down for a minute after each OOM kill.
      const candidates = n.svc === S.worker && leak(at) < 0.008 ? n.svc.pods.slice(1) : n.svc.pods;
      pod = rand.pick(candidates);
      chosen.set(n.svc.name, pod);
    }
    out.push({
      traceId,
      spanId,
      parentSpanId: parentId,
      service: n.svc,
      pod,
      version: versionAt(n.svc, startMs),
      name: n.name,
      kind: n.kind,
      startMs,
      durationMs: Math.max(0.001, d),
      error: failed(n),
      statusMessage: n.msg ?? n.err?.message ?? null,
      attrs: n.attrs,
      exception: n.err ?? null,
    });
    let cursor = startMs + n.self * 0.3;
    for (const k of n.kids) {
      if (k.lag !== undefined) continue;
      const s = cursor + rand.between(0.02, GAP);
      emit(k, s, spanId, traceId, chosen, at, out);
      if (!n.par) cursor = s + dur(k);
    }
    for (const k of n.kids) if (k.lag !== undefined) emit(k, startMs + d + k.lag, spanId, traceId, chosen, at, out);
  };

  const pickFlow = (): Flow => {
    let x = rand.next();
    for (const [w, f] of FLOWS) if ((x -= w) <= 0) return f;
    return 'product';
  };

  const trace = (t: number, opts: TraceOptions = {}): SimTrace => {
    const flow = opts.flow ?? pickFlow();
    const traceId = opts.traceId ?? rand.hex(32);
    const result: SimTrace = { traceId, flow, startMs: t, spans: [] };
    let root: Node;
    switch (flow) {
      case 'product': {
        const id = rand.pick(PRODUCTS) + rand.int(0, 3) * 10_000;
        result.productId = id;
        const gw = gatewayParallel('/api/products/{id}', `/api/products/${id}`, [
          [catalogProduct(id), `/products/${id}`],
          [recommendations(id), `/recommendations/${id}`],
        ]);
        const bug = t >= story.frontendDeploy && rand.chance(0.004) ? frontendTypeError() : undefined;
        root = frontend('GET', '/products/[id]', `/products/${id}`, gw, `/api/products/${id}`, rand.lat(16, 0.4), 200, bug);
        break;
      }
      case 'search': {
        const term = opts.searchTerm ?? rand.pick(SEARCH_TERMS);
        result.searchTerm = term;
        const { node: inner, esMs } = searchServer(t, term);
        result.searchMs = esMs;
        const gw = gateway('GET', '/api/search', `/api/search?q=${encodeURIComponent(term)}`, inner, `/search?q=${encodeURIComponent(term)}`);
        root = frontend('GET', '/search', `/search?q=${encodeURIComponent(term)}`, gw, `/api/search?q=${encodeURIComponent(term)}`, rand.lat(11, 0.4), 200);
        break;
      }
      case 'home': {
        const gw = gatewayParallel('/api/home', '/api/home', [
          [catalogList(), '/products'],
          [recommendations(null), '/recommendations/home'],
        ]);
        root = frontend('GET', '/', '/', gw, '/api/home', rand.lat(19, 0.35), 200);
        break;
      }
      case 'cart': {
        const gw = gateway('POST', '/api/cart/items', '/api/cart/items', cartServer(t), '/cart/items');
        root = frontend('POST', '/api/cart', '/api/cart', gw, '/api/cart/items', rand.lat(3, 0.3), 201);
        break;
      }
      case 'login': {
        // The frontend's session API reads users itself and keeps sessions in Redis.
        root = httpServer(S.frontend, 'POST', '/api/login', '/api/login', 200, rand.lat(4, 0.3), [
          pg(S.frontend, 'SELECT', 'users', "SELECT id, password_hash, mfa_enabled FROM users WHERE email = $1 AND disabled_at IS NULL", rand.lat(2.2, 0.4), true),
          redis(S.frontend, 'SETEX', `session:${rand.hex(16)}`),
        ]);
        break;
      }
      case 'health': {
        const inner = healthServer();
        const gw = httpServer(S.gateway, 'GET', '/api/health', '/api/health', 200, rand.lat(0.5, 0.3), [callHttp(S.gateway, inner, 'GET', '/health')]);
        root = frontend('GET', '/api/health', '/api/health', gw, '/api/health', rand.lat(1.2, 0.3), 200);
        break;
      }
      case 'payments-health': {
        const inner = paymentsHealthServer(t);
        const status = Number(inner.attrs['http.response.status_code']);
        // Health endpoints pass the status through instead of answering 502.
        const gw = httpServer(S.gateway, 'GET', '/api/payments/health', '/api/payments/health', status, rand.lat(0.5, 0.3), [callHttp(S.gateway, inner, 'GET', '/health')], status >= 500 ? { error: true, msg: `upstream payments returned ${status}` } : {});
        root = httpServer(S.frontend, 'GET', '/api/payments/health', '/api/payments/health', status, rand.lat(1.2, 0.3), [callHttp(S.frontend, gw, 'GET', '/api/payments/health')], status >= 500 ? { error: true, msg: 'Service Unavailable' } : {});
        break;
      }
      default: {
        const items = rand.int(1, 5);
        const order: Order = {
          id: `ord_${rand.hex(10)}`,
          items,
          totalCents: Math.round(items * rand.between(1800, 9800)),
          method: opts.method ?? (rand.chance(0.72) ? 'card' : rand.chance(0.64) ? 'paypal' : 'apple_pay'),
          outcome: null,
        };
        result.order = order;
        const gw = gateway('POST', '/api/checkout', '/api/checkout', checkoutServer(t, order), '/checkout');
        root = frontend('POST', '/checkout', '/checkout', gw, '/api/checkout', rand.lat(5, 0.3), 200);
      }
    }
    if (opts.root) {
      root.name = `${opts.root.method} ${opts.root.route}`;
      root.attrs = { ...root.attrs, 'http.request.method': opts.root.method, 'http.route': opts.root.route, 'url.path': opts.root.path };
    }
    emit(root, t, opts.parentSpanId ?? null, traceId, new Map(), t, result.spans);
    return result;
  };

  return { story, services: S, rand, traffic, stripeTimeouts, searchFactor, versionAt, leak, ooms, trace };
}
