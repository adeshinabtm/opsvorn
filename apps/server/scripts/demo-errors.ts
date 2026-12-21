// Demo data for /errors. `pnpm demo` runs it (through demo-pillars) before Vigil listens: two
// Sentry-style projects, releases with commits for the shop's services, ownership rules and
// CODEOWNERS, a fingerprint rule, a source map, alert rules, twelve days of error events from SDKs,
// RUM, logs and the Sentry store endpoint, triage history (a fix that regressed, resolved and ignored
// issues, an assignment, a linked ticket, comments), release health sessions and a live feed. The
// Stripe outage trips the payments spike rule, which pages payments on-call. APM and RUM errors from
// the telemetry backfill join these issues through the same fingerprints.
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { etActivity, etAlertRules, etAlertState, etIssues, etSavedFilters } from '../src/db/schema';
import { evaluateAlertRules } from '../src/telemetry/errors/alerts';
import { upsertRelease, type CommitInfo } from '../src/telemetry/errors/commits';
import { ingestErrorEvents } from '../src/telemetry/errors/ingest';
import { linkIssue } from '../src/telemetry/errors/integrations';
import { rescorePriorities } from '../src/telemetry/errors/maintenance';
import { addComment, updateIssue } from '../src/telemetry/errors/issues';
import { recordSessions, type SessionUpdate } from '../src/telemetry/errors/releases';
import type { ErrorEventInput, ErrorFrameInput, ErrorUser } from '../src/telemetry/errors/types';
import { fingerprintError } from '../src/telemetry/traces/errors';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import type { DemoSeed } from './demo-kit';
import { createShop, DAY, ENV, HOUR, MINUTE, type Service } from './demo-shop';

const SHOP = 'https://shop.acme.example';
const iso = (t: number) => new Date(t).toISOString();
const newEventId = () => randomBytes(16).toString('hex');

type Ev = ErrorEventInput & { ts: number };

/** mulberry32: small, fast and deterministic. */
class Rng {
  private a: number;
  constructor(seed: number) {
    this.a = seed >>> 0;
  }
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Integer in [lo, hi]. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)]!;
  }
  hex(n: number): string {
    let s = '';
    for (let i = 0; i < n; i++) s += Math.floor(this.next() * 16).toString(16);
    return s;
  }
}

/** `n` times in [from, to): one per equal slot, jittered, ascending. */
function spread(r: Rng, n: number, from: number, to: number): number[] {
  const step = (to - from) / n;
  return Array.from({ length: n }, (_, i) => Math.round(from + (i + 0.1 + 0.8 * r.next()) * step));
}

function shuffle<T>(r: Rng, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r.next() * (i + 1));
    const x = out[i]!;
    out[i] = out[j]!;
    out[j] = x;
  }
  return out;
}

/** Rounds up with a probability equal to the fraction, so sums stay unbiased. */
const pround = (r: Rng, x: number) => Math.floor(x) + (r.next() < x - Math.floor(x) ? 1 : 0);

// ---------------------------------------------------------------- source maps

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

/** One mapping segment (each field relative to the previous segment, as the spec says). */
const seg = (...fields: number[]) => fields.map(vlq).join('');

// ---------------------------------------------------------------- people and clients

function commit(repo: string, pr: number, message: string, author: string, files: string[], at: number): CommitInfo {
  const sha = createHash('sha1').update(`${repo}#${pr}`).digest('hex');
  return { sha, message: `${message} (#${pr})`, author, files, url: `https://github.com/acme/${repo}/commit/${sha}`, ts: iso(at) };
}

const FIRST = ['olivia', 'liam', 'emma', 'noah', 'ava', 'mateo', 'sofia', 'lucas', 'mia', 'ethan', 'amara', 'kenji', 'priya', 'diego', 'leila', 'tomas', 'ingrid', 'kwame', 'yuki', 'marta'];
const LAST = ['smith', 'garcia', 'chen', 'okafor', 'muller', 'rossi', 'novak', 'silva', 'kim', 'haddad', 'jensen', 'dubois', 'tanaka', 'kowalski', 'oconnor', 'reyes', 'nakamura', 'patel', 'andersen', 'moreau'];
const CUSTOMERS: Array<{ id: string; email: string }> = FIRST.flatMap((f, i) => LAST.map((l, j) => ({ id: `u_${10000 + i * 20 + j}`, email: `${f}.${l}@example.com` })));

/** Documentation ranges only (RFC 5737). */
const ipAt = (i: number) => (i < 254 ? `203.0.113.${i + 1}` : `198.51.100.${((i - 254) % 254) + 1}`);
const randomIp = (r: Rng) => ipAt(r.int(0, 507));

const CLIENTS = [
  { browser: 'Chrome 131', os: 'Windows 11', device: 'desktop' },
  { browser: 'Chrome 131', os: 'macOS 15.1', device: 'desktop' },
  { browser: 'Safari 18.1', os: 'macOS 15.1', device: 'desktop' },
  { browser: 'Mobile Safari 18.1', os: 'iOS 18.1', device: 'mobile' },
  { browser: 'Chrome Mobile 131', os: 'Android 15', device: 'mobile' },
  { browser: 'Firefox 133', os: 'Windows 11', device: 'desktop' },
  { browser: 'Edge 131', os: 'Windows 11', device: 'desktop' },
  { browser: 'Samsung Internet 26', os: 'Android 14', device: 'mobile' },
] as const;
const COUNTRIES = ['US', 'US', 'US', 'GB', 'DE', 'CA', 'FR', 'NL', 'AU', 'JP', 'BR', 'IN'];
const PRODUCTS = [8812, 1204, 3371, 4410, 5099, 6123, 7001, 9930, 1042, 2207];
const SEARCH_TERMS = ['rain jacket', 'trail runners', 'daypack', 'merino socks', 'headlamp', 'tent 2 person', 'water bottle', 'down vest', 'gaiters', 'trekking poles'];
const COUPONS = ['SPRING25', 'WELCOME10', 'FREESHIP', 'TRAIL15', 'VIP20'];
const productId = (r: Rng) => r.pick(PRODUCTS) + r.int(0, 3) * 10000;

// ---------------------------------------------------------------- the shop's errors (as its spans carry them)

const TYPE_ERROR = {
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
};
const CART_TYPE_ERROR = {
  type: 'TypeError',
  message: TYPE_ERROR.message,
  stack: [
    "TypeError: Cannot read properties of undefined (reading 'price')",
    '    at formatPrice (/app/src/lib/money.ts:14:22)',
    '    at CartLine (/app/src/cart/CartLine.tsx:22:31)',
    '    at renderWithHooks (/app/node_modules/react-dom/cjs/react-dom-server.node.production.js:4112:18)',
    '    at renderElement (/app/node_modules/react-dom/cjs/react-dom-server.node.production.js:4290:21)',
    '    at async CartPage (/app/src/pages/cart.tsx:28:3)',
  ].join('\n'),
};
const COUPON_NPE = {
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
};
const paymentFailed = (ms: number) => ({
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
const STRIPE_TIMEOUT = {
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
};
const ES_TIMEOUT = {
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
};

/** The APM fingerprint of an error, so SDK events land in the issue that APM spans feed. */
function apmGroup(service: string, e: { type: string; message: string; stack: string }, resource: string): { groupKey: string; culprit: string | null } {
  const f = fingerprintError({ service, type: e.type, message: e.message, stack: e.stack, resource });
  return { groupKey: f.fingerprint, culprit: f.culprit };
}

const CART_JS = `${SHOP}/assets/cart-3f9a1c2e.js`;
const RUNTIME_JS = `${SHOP}/assets/runtime-5b8e0f21.js`;
const MAIN_JS = `${SHOP}/assets/main-1a2b3c4d.js`;
const CHUNKS = [
  { id: 112, fn: 'loadProductPage', column: 18233, route: '/products/[id]' },
  { id: 287, fn: 'loadCheckout', column: 20417, route: '/checkout' },
  { id: 431, fn: 'loadAccount', column: 22871, route: '/account/orders' },
];
const PSQL_FRAMES: ErrorFrameInput[] = [
  { function: 'receiveErrorResponse', module: 'org.postgresql.core.v3.QueryExecutorImpl', file: 'QueryExecutorImpl.java', line: 2725, inApp: false },
  { function: 'executeUpdate', module: 'org.postgresql.jdbc.PgPreparedStatement', file: 'PgPreparedStatement.java', line: 152, inApp: false },
  { function: 'executeUpdate', module: 'com.zaxxer.hikari.pool.HikariProxyPreparedStatement', file: 'HikariProxyPreparedStatement.java', inApp: false },
  { function: 'releaseExpired', module: 'com.acme.orders.sweeper.ReservationSweeper', file: 'ReservationSweeper.java', line: 58, inApp: true },
  { function: 'run', module: 'com.acme.orders.sweeper.ReservationSweeper', file: 'ReservationSweeper.java', line: 33, inApp: true },
  { function: 'runWorker', module: 'java.util.concurrent.ThreadPoolExecutor', file: 'ThreadPoolExecutor.java', line: 1144, inApp: false },
];

// ---------------------------------------------------------------- release health

interface RelHealth {
  version: string;
  at: number;
  /** Shares of sessions that errored (handled errors only) and crashed. */
  errored: number;
  crashed: number;
}

const diurnal = (t: number) => 0.6 + 0.4 * Math.cos(((new Date(t).getUTCHours() - 15) / 24) * 2 * Math.PI);

/** Hourly session counts: the newest release takes over within two hours of its deploy. */
function hourlySessions(r: Rng, service: string, perHour: number, rels: RelHealth[], from: number, now: number): SessionUpdate[] {
  const out: SessionUpdate[] = [];
  for (let h = Math.floor(from / HOUR) * HOUR; h < now; h += HOUR) {
    const mid = h + HOUR / 2;
    let cur = -1;
    for (let i = 0; i < rels.length; i++) if (rels[i]!.at <= mid) cur = i;
    if (cur < 0) continue;
    const n = perHour * diurnal(h) * (0.9 + 0.2 * r.next()) * Math.min(1, (now - h) / HOUR);
    const age = mid - rels[cur]!.at;
    const share = cur === 0 ? 1 : age < HOUR ? 0.4 : age < 2 * HOUR ? 0.85 : 0.97;
    const ts = Math.max(h, Math.min(h + HOUR / 2, now - 1000));
    const add = (rel: RelHealth, k: number) => {
      const started = pround(r, k);
      if (!started) return;
      const crashed = Math.min(started, pround(r, k * rel.crashed));
      const errored = Math.min(started - crashed, pround(r, k * rel.errored));
      out.push({ service, env: ENV, release: rel.version, ts, started, errored, crashed, abnormal: 0 });
    };
    add(rels[cur]!, n * share);
    if (cur > 0 && share < 1) add(rels[cur - 1]!, n * (1 - share));
  }
  return out;
}

/** Carves single-user sessions (with a distinct id) out of a release's hourly counts. */
function carveUsers(r: Rng, entries: SessionUpdate[], count: number, crashShare: number, pool: string[]): SessionUpdate[] {
  const out: SessionUpdate[] = [];
  if (!entries.length) return out;
  for (const did of shuffle(r, pool).slice(0, count)) {
    const crashed = r.chance(crashShare);
    for (let attempt = 0; attempt < 40; attempt++) {
      const e = r.pick(entries);
      if (e.started <= 1) continue;
      if (crashed ? e.crashed < 1 : e.started - e.errored - e.crashed < 1) continue;
      e.started--;
      if (crashed) e.crashed--;
      out.push({ service: e.service, env: e.env, release: e.release, ts: e.ts, started: 1, errored: 0, crashed: crashed ? 1 : 0, abnormal: 0, did });
      break;
    }
  }
  return out;
}

// ---------------------------------------------------------------- the seed

export const seed: DemoSeed = async (kit) => {
  const { ctx } = kit;
  const db = ctx.db;
  const S = kit.start;
  const now = Date.now();
  /** Activity rows at or after this were written by this seed and not backdated yet. */
  const t0 = now - MINUTE;
  const clamp = (t: number) => Math.min(Math.round(t), now - 5000);
  const times = (r: Rng, n: number, from: number, to: number) => spread(r, n, from, to).map(clamp);
  const shop = createShop(S);
  const st = shop.story;
  const r = new Rng(0x0e7707);
  const { ada, grace, alan, katherine } = kit.story.people;
  const as = (p: { id: string; name?: string }, name: string) => ({ userId: p.id, name: p.name ?? name });
  const pod = (g: Rng, s: Service) => g.pick(s.pods).name;
  const frontendRelease = (t: number) => (t < S - 6 * DAY ? '1.41.2' : t < S - 2 * DAY ? '1.42.0' : t < st.frontendDeploy ? '1.42.1' : '1.43.0');

  // ---- event builders (shared with the live feed)

  const typeErrorGroup = apmGroup('web-frontend', TYPE_ERROR, 'GET /products/[id]');
  const typeError = (g: Rng, t: number, release: string): Ev => {
    const pid = productId(g);
    const url = `${SHOP}/products/${pid}`;
    return {
      eventId: newEventId(),
      ts: t,
      source: 'sdk',
      service: 'web-frontend',
      env: ENV,
      release,
      platform: 'node',
      level: 'error',
      errorType: TYPE_ERROR.type,
      message: TYPE_ERROR.message,
      stack: TYPE_ERROR.stack,
      handled: false,
      user: { ...g.pick(CUSTOMERS) },
      url,
      resource: 'GET /products/[id]',
      request: { method: 'GET', url, headers: { accept: 'text/html' } },
      tags: { runtime: 'node 20.18.1', host: pod(g, shop.services.frontend), route: '/products/[id]', 'next.version': '15.0.3' },
      breadcrumbs: [
        { ts: iso(t - 240), type: 'http', category: 'fetch', level: 'info', message: `GET http://catalog.shop.internal:8080/products/${pid}`, data: { method: 'GET', status_code: 200 } },
        { ts: iso(t - 90), type: 'http', category: 'fetch', level: 'info', message: `GET http://recommendations.shop.internal:8000/recs?product=${pid}`, data: { method: 'GET', status_code: 200 } },
      ],
      context: { props: { productId: pid, sku: `SKU-${pid}-${g.pick(['XS', 'S', 'M', 'L', 'XL'])}`, variant: null } },
      ...typeErrorGroup,
    };
  };

  const cartTypeErrorGroup = apmGroup('web-frontend', CART_TYPE_ERROR, 'GET /cart');
  const cartTypeError = (g: Rng, t: number): Ev => {
    const pid = productId(g);
    const cart = `cart_${g.hex(12)}`;
    const url = `${SHOP}/cart`;
    return {
      eventId: newEventId(),
      ts: t,
      source: 'sdk',
      service: 'web-frontend',
      env: ENV,
      release: '1.43.0',
      platform: 'node',
      level: 'error',
      errorType: CART_TYPE_ERROR.type,
      message: CART_TYPE_ERROR.message,
      stack: CART_TYPE_ERROR.stack,
      handled: false,
      user: { ...g.pick(CUSTOMERS) },
      url,
      resource: 'GET /cart',
      request: { method: 'GET', url, headers: { accept: 'text/html' } },
      tags: { runtime: 'node 20.18.1', host: pod(g, shop.services.frontend), route: '/cart', 'next.version': '15.0.3' },
      breadcrumbs: [
        { ts: iso(t - 180), type: 'http', category: 'fetch', level: 'info', message: `GET http://checkout.shop.internal:8080/carts/${cart}`, data: { method: 'GET', status_code: 200 } },
        { ts: iso(t - 70), type: 'http', category: 'fetch', level: 'info', message: `GET http://catalog.shop.internal:8080/products/${pid}`, data: { method: 'GET', status_code: 200 } },
      ],
      context: { props: { productId: pid, quantity: g.int(1, 3), variant: null } },
      ...cartTypeErrorGroup,
    };
  };

  const stripeGroup = apmGroup('payments', STRIPE_TIMEOUT, 'payments.v1.PaymentService/Charge');
  const stripeCustomers = Array.from({ length: 120 }, () => `cus_${r.hex(14)}`);
  /** Payments is instrumented with APM only: its errors arrive as (sampled) error spans, shaped like apm.ts makes them. */
  const stripeTimeout = (g: Rng, t: number, weight: number): Ev => {
    const pod = g.pick(shop.services.payments.pods);
    return {
      eventId: newEventId(),
      ts: t,
      source: 'apm',
      service: 'payments',
      env: ENV,
      release: '1.31.0',
      platform: 'go',
      level: 'error',
      errorType: STRIPE_TIMEOUT.type,
      message: STRIPE_TIMEOUT.message,
      stack: STRIPE_TIMEOUT.stack,
      user: { id: g.pick(stripeCustomers) },
      resource: 'payments.v1.PaymentService/Charge',
      tags: {
        'span.kind': 'server',
        'span.name': 'payments.v1.PaymentService/Charge',
        host: pod.host.name,
        version: '1.31.0',
        'rpc.system': 'grpc',
        'rpc.method': 'Charge',
        'k8s.pod.name': pod.name,
      },
      weight,
      sourceRef: stripeGroup.groupKey,
      ...stripeGroup,
    };
  };
  /** The recent ones still have their traces: written as spans, APM turns the error span into the issue's event. */
  const stripeTrace = (g: Rng, t: number): SpanInput[] => {
    const pod = g.pick(shop.services.payments.pods);
    const traceId = g.hex(32);
    const rootId = g.hex(16);
    const startUs = (t - 10_060) * 1000;
    const resourceAttributes = { 'service.name': 'payments', 'service.version': '1.31.0', 'deployment.environment': ENV, 'telemetry.sdk.language': 'go', 'host.name': pod.host.name, 'k8s.pod.name': pod.name };
    const base = { traceId, env: ENV, host: pod.host.name, version: '1.31.0', service: 'payments', resourceAttributes, links: [] };
    return [
      {
        ...base,
        spanId: rootId,
        name: 'payments.v1.PaymentService/Charge',
        resource: 'payments.v1.PaymentService/Charge',
        kind: 'server',
        startUs,
        durationUs: 10_052_000,
        status: 'error',
        statusMessage: STRIPE_TIMEOUT.message,
        attributes: { 'rpc.system': 'grpc', 'rpc.service': 'payments.v1.PaymentService', 'rpc.method': 'Charge', 'rpc.grpc.status_code': 4, 'enduser.id': g.pick(stripeCustomers) },
        events: [{ timeUs: startUs + 10_049_000, name: 'exception', attributes: { 'exception.type': STRIPE_TIMEOUT.type, 'exception.message': STRIPE_TIMEOUT.message, 'exception.stacktrace': STRIPE_TIMEOUT.stack } }],
      },
      {
        ...base,
        spanId: g.hex(16),
        parentSpanId: rootId,
        name: 'POST',
        kind: 'client',
        startUs: startUs + 41_000,
        durationUs: 10_000_000,
        status: 'error',
        statusMessage: 'context deadline exceeded',
        attributes: { 'http.request.method': 'POST', 'url.full': 'https://api.stripe.com/v1/charges', 'server.address': 'api.stripe.com' },
        events: [],
      },
    ];
  };

  const gtagUsers: ErrorUser[] = (() => {
    const customers = shuffle(r, CUSTOMERS);
    let c = 0;
    let ip = 0;
    return Array.from({ length: 312 }, (_, i) => (i % 5 < 3 ? { ...customers[c++]! } : { ip: ipAt(ip++) }));
  })();
  const gtagError = (g: Rng, t: number, user: ErrorUser): Ev => {
    const client = g.pick(CLIENTS);
    const path = `/products/${productId(g)}`;
    const from = g.pick(['/', `/search?q=${encodeURIComponent(g.pick(SEARCH_TERMS))}`, '/collections/new']);
    return {
      eventId: newEventId(),
      ts: t,
      source: 'rum',
      service: 'web-frontend',
      env: ENV,
      release: '1.43.0',
      platform: 'browser',
      level: 'error',
      errorType: 'ReferenceError',
      message: 'gtag is not defined',
      frames: [
        { function: 'r', file: CART_JS, line: 1, column: 48211, inApp: true },
        { function: 'onClick', file: CART_JS, line: 1, column: 51877, inApp: true },
        { function: 'HTMLButtonElement.i', file: `${SHOP}/assets/vendor-91c2d4e7.js`, line: 2, column: 13377, inApp: false },
      ],
      handled: false,
      user: { ...user },
      url: `${SHOP}${path}`,
      resource: '/products/[id]',
      tags: { 'rum.source': 'source', browser: client.browser, os: client.os, device: client.device, country: g.pick(COUNTRIES), route: '/products/[id]', handling: 'unhandled' },
      breadcrumbs: [
        { ts: iso(t - 41_000), type: 'navigation', category: 'navigation', message: path, data: { from, to: path } },
        { ts: iso(t - 40_200), type: 'debug', category: 'console', level: 'warning', message: '[consent] analytics storage denied; gtag.js not loaded' },
        { ts: iso(t - 30), type: 'user', category: 'ui.click', level: 'info', message: 'button.add-to-cart' },
      ],
      context: { consent: { analytics: false } },
    };
  };

  const resizeObserver = (g: Rng, t: number): Ev => {
    const client = g.pick(CLIENTS);
    const route = g.pick(['/', '/products/[id]', '/search', '/cart']);
    const path = route === '/products/[id]' ? `/products/${productId(g)}` : route === '/search' ? `/search?q=${encodeURIComponent(g.pick(SEARCH_TERMS))}` : route;
    return {
      eventId: newEventId(),
      ts: t,
      source: 'rum',
      service: 'web-frontend',
      env: ENV,
      release: frontendRelease(t),
      platform: 'browser',
      level: 'warning',
      errorType: 'Error',
      message: 'ResizeObserver loop completed with undelivered notifications.',
      handled: true,
      user: { ip: randomIp(g) },
      url: `${SHOP}${path}`,
      tags: { 'rum.source': 'console', browser: client.browser, os: client.os, device: client.device, country: g.pick(COUNTRIES), route },
      weight: 250,
    };
  };

  const esGroup = apmGroup('search', ES_TIMEOUT, 'GET /search');
  const esTimeout = (g: Rng, t: number): Ev => {
    const q = g.pick(SEARCH_TERMS);
    const url = `http://search.shop.internal:8000/search?q=${encodeURIComponent(q)}`;
    return {
      eventId: newEventId(),
      ts: t,
      source: 'sdk',
      service: 'search',
      env: ENV,
      release: '0.19.4',
      platform: 'python',
      level: 'error',
      errorType: ES_TIMEOUT.type,
      message: ES_TIMEOUT.message,
      stack: ES_TIMEOUT.stack,
      handled: false,
      user: { ip: randomIp(g) },
      url,
      resource: 'GET /search',
      request: { method: 'GET', url },
      tags: { runtime: 'CPython 3.12.7', host: pod(g, shop.services.search), 'es.index': 'products', framework: 'django 5.1.3' },
      breadcrumbs: [
        { ts: iso(t - 3020), type: 'default', category: 'query', level: 'info', message: `search "${q}" (size 24)` },
        { ts: iso(t - 3010), type: 'http', category: 'httplib', level: 'info', message: 'POST http://elasticsearch.shop.internal:9200/products/_search', data: { method: 'POST' } },
        { ts: iso(t - 5), type: 'default', category: 'elastic_transport', level: 'warning', message: 'Connection timed out after 3.0s; no retries left' },
      ],
      context: { search: { term: q, size: 24, timeoutSeconds: 3 } },
      ...esGroup,
    };
  };

  const npeGroup = apmGroup('checkout', COUPON_NPE, 'POST /checkout');
  const couponNpe = (g: Rng, t: number): Ev => {
    const code = g.pick(COUPONS);
    const cart = `cart_${g.hex(12)}`;
    const url = 'http://checkout.shop.internal:8080/checkout';
    return {
      eventId: newEventId(),
      ts: t,
      source: 'sdk',
      service: 'checkout',
      env: ENV,
      release: '2.15.0',
      platform: 'java',
      level: 'error',
      errorType: COUPON_NPE.type,
      message: COUPON_NPE.message,
      stack: COUPON_NPE.stack,
      handled: false,
      user: { ...g.pick(CUSTOMERS) },
      url,
      resource: 'POST /checkout',
      request: { method: 'POST', url },
      tags: { 'coupon.code': code, host: pod(g, shop.services.checkout), runtime: 'OpenJDK 21.0.5', 'spring.boot': '3.3.5' },
      breadcrumbs: [
        { ts: iso(t - 180), type: 'http', category: 'http', level: 'info', message: 'POST /checkout', data: { cart } },
        { ts: iso(t - 120), type: 'query', category: 'db.sql.query', level: 'info', message: 'SELECT * FROM coupons WHERE code = ? AND active = true', data: { rows: 0 } },
        { ts: iso(t - 110), type: 'default', category: 'com.acme.checkout.coupons.CouponService', level: 'warning', message: `no active coupon for code ${code}` },
        { ts: iso(t - 100), type: 'default', category: 'com.acme.checkout.pricing.PriceCalculator', level: 'info', message: `applying coupon ${code} to ${cart}` },
      ],
      context: { cart: { id: cart, items: g.int(1, 6), coupon: code } },
      weight: 3,
      ...npeGroup,
    };
  };

  const paymentGroup = apmGroup('checkout', paymentFailed(3000), 'POST /checkout');
  const paymentException = (g: Rng, t: number): Ev => {
    const ms = 3000 + g.int(0, 40);
    const e = paymentFailed(ms);
    const secs = (ms / 1000).toFixed(3);
    const url = 'http://checkout.shop.internal:8080/checkout';
    return {
      eventId: newEventId(),
      ts: t,
      source: 'sdk',
      service: 'checkout',
      env: ENV,
      release: '2.15.0',
      platform: 'java',
      level: 'error',
      errorType: e.type,
      message: e.message,
      frames: [
        { function: 'charge', module: 'com.acme.checkout.payments.PaymentsClient', file: 'PaymentsClient.java', line: 73, inApp: true },
        { function: 'placeOrder', module: 'com.acme.checkout.CheckoutService', file: 'CheckoutService.java', line: 144, inApp: true },
        { function: 'checkout', module: 'com.acme.checkout.api.CheckoutController', file: 'CheckoutController.java', line: 64, inApp: true },
        { function: 'doDispatch', module: 'org.springframework.web.servlet.DispatcherServlet', file: 'DispatcherServlet.java', line: 1089, inApp: false },
        { function: 'run', module: 'java.lang.Thread', file: 'Thread.java', line: 1583, inApp: false },
      ],
      causes: [
        {
          type: 'io.grpc.StatusRuntimeException',
          message: `DEADLINE_EXCEEDED: deadline exceeded after ${secs}s`,
          frames: [{ function: 'toStatusRuntimeException', module: 'io.grpc.stub.ClientCalls', file: 'ClientCalls.java', line: 268, inApp: false }],
        },
      ],
      user: { ...g.pick(CUSTOMERS) },
      url,
      resource: 'POST /checkout',
      request: { method: 'POST', url },
      tags: { host: pod(g, shop.services.checkout), runtime: 'OpenJDK 21.0.5', 'payment.method': 'card', 'grpc.status': 'DEADLINE_EXCEEDED' },
      breadcrumbs: [
        { ts: iso(t - ms - 80), type: 'http', category: 'http', level: 'info', message: 'POST /checkout' },
        { ts: iso(t - ms - 10), type: 'default', category: 'grpc', level: 'info', message: 'payments.v1.PaymentService/Charge (deadline 3s)' },
        { ts: iso(t - 5), type: 'default', category: 'grpc', level: 'error', message: `payments.v1.PaymentService/Charge: DEADLINE_EXCEEDED after ${secs}s` },
      ],
      weight: 2,
      ...paymentGroup,
    };
  };

  const chunkError = (g: Rng, t: number, release: string): Ev => {
    const c = g.pick(CHUNKS);
    const client = g.pick(CLIENTS);
    const hash = createHash('sha1').update(`${release}:${c.id}`).digest('hex').slice(0, 8);
    const file = `${SHOP}/assets/${c.id}.${hash}.js`;
    const path = c.route === '/products/[id]' ? `/products/${productId(g)}` : c.route;
    return {
      eventId: newEventId(),
      ts: t,
      source: 'rum',
      service: 'web-frontend',
      env: ENV,
      release,
      platform: 'browser',
      level: 'error',
      errorType: 'ChunkLoadError',
      message: `Loading chunk ${c.id} failed.\n(error: ${file})`,
      frames: [
        { function: '__webpack_require__.f.j', file: RUNTIME_JS, line: 1, column: 3954 },
        { function: '__webpack_require__.e', file: RUNTIME_JS, line: 1, column: 1203 },
        { function: c.fn, file: MAIN_JS, line: 1, column: c.column },
      ],
      handled: false,
      user: { ip: randomIp(g) },
      url: `${SHOP}${path}`,
      resource: c.route,
      tags: { 'rum.source': 'source', browser: client.browser, os: client.os, device: client.device, country: g.pick(COUNTRIES), route: c.route, handling: 'unhandled' },
      breadcrumbs: [
        { ts: iso(t - 2500), type: 'navigation', category: 'navigation', message: path, data: { from: '/', to: path } },
        { ts: iso(t - 40), type: 'http', category: 'resource.script', level: 'error', message: `GET ${file}`, data: { status_code: release !== frontendRelease(t) ? 404 : 0 } },
      ],
    };
  };

  const deadlock = (g: Rng, t: number): Ev => {
    const a = g.int(41000, 49000);
    const b = a + g.int(1, 400);
    const xa = g.int(9_100_000, 9_300_000);
    const xb = xa + g.int(1, 50);
    return {
      eventId: newEventId(),
      ts: t,
      source: 'logs',
      service: 'order-worker',
      env: ENV,
      release: '2.15.0',
      platform: 'java',
      level: 'error',
      errorType: 'org.postgresql.util.PSQLException',
      message: [
        'ERROR: deadlock detected',
        `  Detail: Process ${a} waits for ShareLock on transaction ${xb}; blocked by process ${b}.`,
        `Process ${b} waits for ShareLock on transaction ${xa}; blocked by process ${a}.`,
        '  Hint: See server log for query details.',
        `  Where: while updating tuple (${g.int(100, 900)},${g.int(1, 60)}) in relation "reservations"`,
      ].join('\n'),
      frames: PSQL_FRAMES,
      handled: true,
      tags: { logger: 'com.acme.orders.sweeper.ReservationSweeper', thread: `sweeper-${g.int(1, 4)}`, host: pod(g, shop.services.worker) },
      breadcrumbs: [
        { ts: iso(t - 900), type: 'default', category: 'com.acme.orders.sweeper.ReservationSweeper', level: 'info', message: `releasing ${g.int(200, 500)} expired reservations (batch ${g.int(1, 9)})` },
        { ts: iso(t - 450), type: 'query', category: 'db.sql.query', level: 'info', message: "UPDATE reservations SET status = 'expired' WHERE id = ANY(?) AND status = 'held'" },
      ],
      context: { job: { name: 'reservation-sweeper', batchSize: 500 } },
      weight: 2,
    };
  };

  /** A Sentry Java SDK event, as posted to the store endpoint. */
  const sentryEvent = (g: Rng, t: number) => {
    const u = g.pick(CUSTOMERS);
    const reservations = 'http://inventory.shop.internal:8080/reservations';
    return {
      event_id: newEventId(),
      timestamp: t / 1000,
      platform: 'java',
      level: 'error',
      logger: 'com.acme.checkout.api.CheckoutController',
      release: 'checkout@2.15.0',
      environment: ENV,
      server_name: pod(g, shop.services.checkout),
      transaction: 'POST /checkout',
      user: { id: u.id, email: u.email },
      request: { method: 'POST', url: 'http://checkout.shop.internal:8080/checkout' },
      tags: { 'inventory.endpoint': '/reservations' },
      contexts: { runtime: { name: 'OpenJDK Runtime Environment', version: '21.0.5' }, os: { name: 'Linux', version: '6.1.112' } },
      breadcrumbs: {
        values: [
          { timestamp: (t - 5300) / 1000, type: 'http', category: 'http', level: 'info', data: { method: 'POST', url: 'http://checkout.shop.internal:8080/checkout' } },
          { timestamp: (t - 5200) / 1000, type: 'http', category: 'http', level: 'info', data: { method: 'POST', url: reservations } },
          { timestamp: (t - 20) / 1000, type: 'default', category: 'org.springframework.web.client.RestTemplate', level: 'error', message: `POST ${reservations}: Read timed out after 5000ms` },
        ],
      },
      exception: {
        values: [
          { type: 'SocketTimeoutException', module: 'java.net', value: 'Read timed out' },
          {
            type: 'ResourceAccessException',
            module: 'org.springframework.web.client',
            value: `I/O error on POST request for "${reservations}": Read timed out`,
            mechanism: { type: 'UncaughtExceptionHandler', handled: false },
            stacktrace: {
              frames: [
                { filename: 'Thread.java', module: 'java.lang.Thread', function: 'run', lineno: 1583, in_app: false },
                { filename: 'DispatcherServlet.java', module: 'org.springframework.web.servlet.DispatcherServlet', function: 'doDispatch', lineno: 1089, in_app: false },
                { filename: 'CheckoutController.java', module: 'com.acme.checkout.api.CheckoutController', function: 'checkout', lineno: 64, in_app: true },
                { filename: 'CheckoutService.java', module: 'com.acme.checkout.CheckoutService', function: 'placeOrder', lineno: 118, in_app: true },
                { filename: 'InventoryClient.java', module: 'com.acme.checkout.inventory.InventoryClient', function: 'reserve', lineno: 58, in_app: true },
                { filename: 'RestTemplate.java', module: 'org.springframework.web.client.RestTemplate', function: 'doExecute', lineno: 905, in_app: false },
              ],
            },
          },
        ],
      },
      sdk: { name: 'sentry.java.spring-boot.jakarta', version: '7.18.0' },
    };
  };

  // ---- helpers over the store

  /** Ingests one issue's events oldest first; returns the issue id. */
  const ingestIssue = async (events: Ev[], projectId?: number | null): Promise<string> => {
    events.sort((a, b) => a.ts - b.ts);
    let issueId: string | null = null;
    for (let i = 0; i < events.length; i += 200) {
      const res = await ingestErrorEvents(ctx, events.slice(i, i + 200), { projectId: projectId ?? null });
      if (!issueId) issueId = res.events[0]?.issueId ?? null;
    }
    if (!issueId) throw new Error(`no issue for ${events[0]?.errorType ?? 'events'}`);
    return issueId;
  };

  /** Moves this seed's (not yet backdated) activity of the given kinds to `at`. */
  const backdate = async (issueId: string, kinds: string[], at: number) => {
    await db
      .update(etActivity)
      .set({ ts: new Date(at) })
      .where(and(eq(etActivity.issueId, issueId), inArray(etActivity.kind, kinds), gte(etActivity.ts, new Date(t0))));
  };

  /** First-seen activity at the first event's time, and ownership's auto-assignment a second later. */
  const fixFirstSeen = async (ids: string[]) => {
    if (!ids.length) return;
    const list = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const since = iso(t0);
    await db.execute(sql`update et_activity set ts = (data->>'at')::timestamptz where kind = 'first_seen' and ts >= ${since}::timestamptz and (data->>'at') is not null and issue_id in (${list})`);
    await db.execute(
      sql`update et_activity a set ts = f.ts + interval '1 second' from et_activity f where f.issue_id = a.issue_id and f.kind = 'first_seen' and a.kind = 'assigned' and a.actor = 'Ownership' and a.ts >= ${since}::timestamptz and a.issue_id in (${list})`,
    );
  };

  // ---- configuration: projects, ownership, grouping, releases, source maps, alerts

  const storefront = await kit.api('POST', '/errors/projects', { name: 'Storefront (Next.js)', service: 'web-frontend', env: ENV, platform: 'javascript' });
  const checkoutProject = await kit.api('POST', '/errors/projects', { name: 'Checkout (Java)', service: 'checkout', env: ENV, platform: 'java' });

  const ownership: Array<[string, string, string]> = [
    ['service', 'payments', 'team:payments'],
    ['module', 'com.acme.checkout.*', 'team:checkout'],
    ['path', '/src/lib/', 'team:storefront'],
    ['path', '/src/analytics/', 'team:growth'],
  ];
  for (const [i, [kind, pattern, owner]] of ownership.entries()) await kit.api('POST', '/errors/ownership-rules', { kind, pattern, owners: [owner], position: i });
  await kit.api('POST', '/errors/ownership-rules/codeowners', {
    text: ['# Storefront', '/src/components/ @acme/storefront', '/src/cart/ @acme/storefront', '', '# Search', '*.py @acme/search', ''].join('\n'),
  });

  await kit.api('POST', '/errors/fingerprint-rules', {
    name: 'Group chunk load failures',
    matchers: [{ field: 'type', pattern: 'ChunkLoadError' }],
    fingerprint: 'chunk-load-error',
    title: 'ChunkLoadError: Loading chunk failed',
  });

  const P = 'checkout/src/main/java/com/acme/checkout';
  const W = 'order-worker/src/main/java/com/acme/orders';
  const releases: Array<{ service: string; version: string; at: number; repo: string; commits: CommitInfo[] }> = [
    { service: 'web-frontend', version: '1.41.2', at: S - 12 * DAY, repo: 'web-frontend', commits: [commit('web-frontend', 2766, 'Show the cart count badge on mobile', 'Margaret Hamilton', ['src/cart/CartBadge.tsx'], S - 12 * DAY - 3 * HOUR)] },
    { service: 'web-frontend', version: '1.42.0', at: S - 6 * DAY, repo: 'web-frontend', commits: [commit('web-frontend', 2790, 'Guard against variants without a price', 'Grace Hopper', ['src/lib/money.ts'], S - 6 * DAY - 2 * HOUR)] },
    { service: 'web-frontend', version: '1.42.1', at: S - 2 * DAY, repo: 'web-frontend', commits: [commit('web-frontend', 2801, 'Disable the checkout button while an order is submitting', 'Frances Allen', ['src/cart/CheckoutButton.tsx'], S - 2 * DAY - 4 * HOUR)] },
    {
      service: 'web-frontend',
      version: '1.43.0',
      at: st.frontendDeploy,
      repo: 'web-frontend',
      commits: [
        commit('web-frontend', 2809, 'Refactor price rounding to use Intl.NumberFormat', 'Alan Turing', ['src/lib/money.ts', 'src/lib/money.test.ts'], st.frontendDeploy - 26 * HOUR),
        commit('web-frontend', 2817, 'Product page redesign with sticky add-to-cart', 'Barbara Liskov', ['src/components/ProductPrice.tsx', 'src/pages/products/[id].tsx', 'src/cart/AddToCartButton.tsx'], st.frontendDeploy - 20 * HOUR),
        commit('web-frontend', 2821, 'Lazy-load product recommendations', 'Margaret Hamilton', ['src/components/Recommendations.tsx', 'src/pages/products/[id].tsx'], st.frontendDeploy - 7 * HOUR),
        commit('web-frontend', 2824, 'Track add-to-cart clicks', 'Frances Allen', ['src/analytics/track.ts', 'src/cart/AddToCartButton.tsx'], st.frontendDeploy - 3 * HOUR),
      ],
    },
    { service: 'checkout', version: '2.14.3', at: S - 4 * DAY, repo: 'shop-backend', commits: [commit('shop-backend', 1172, 'Upgrade to Spring Boot 3.3.5', 'Edsger Dijkstra', ['checkout/build.gradle.kts'], S - 4 * DAY - 5 * HOUR)] },
    {
      service: 'checkout',
      version: '2.15.0',
      at: st.checkoutDeploy,
      repo: 'shop-backend',
      commits: [
        commit('shop-backend', 1187, 'Coupon engine v2', 'Edsger Dijkstra', [`${P}/pricing/PriceCalculator.java`, `${P}/coupons/CouponService.java`, `${P}/model/Coupon.java`], st.checkoutDeploy - 22 * HOUR),
        commit(
          'shop-backend',
          1194,
          'Reserve inventory with SELECT … FOR UPDATE to stop overselling',
          'Grace Hopper',
          [`${P}/inventory/InventoryClient.java`, `${P}/inventory/ReservationRepository.java`, 'checkout/src/main/resources/db/migration/V42__reservation_locks.sql'],
          st.checkoutDeploy - 9 * HOUR,
        ),
      ],
    },
    { service: 'order-worker', version: '2.14.3', at: S - 4 * DAY, repo: 'shop-backend', commits: [commit('shop-backend', 1170, 'Include the delivery window in order emails', 'John Backus', [`${W}/mail/OrderMailer.java`], S - 4 * DAY - 6 * HOUR)] },
    {
      service: 'order-worker',
      version: '2.15.0',
      at: st.checkoutDeploy + 2 * MINUTE,
      repo: 'shop-backend',
      commits: [
        commit('shop-backend', 1199, 'Shared order model 2.15', 'Edsger Dijkstra', [`${W}/model/OrderModel.java`], st.checkoutDeploy - 20 * HOUR),
        commit('shop-backend', 1201, 'Sweep expired reservations in batches', 'Grace Hopper', [`${W}/sweeper/ReservationSweeper.java`], st.checkoutDeploy - 8 * HOUR),
      ],
    },
    { service: 'payments', version: '1.31.0', at: S - 9 * DAY, repo: 'payments', commits: [commit('payments', 431, 'Retry Stripe charges on idempotent errors', 'Donald Knuth', ['internal/stripe/client.go', 'internal/stripe/client_test.go'], S - 9 * DAY - 4 * HOUR)] },
    { service: 'search', version: '0.19.4', at: S - 8 * DAY, repo: 'search', commits: [commit('search', 598, 'Tune Elasticsearch client timeouts', 'Katherine Johnson', ['search/backends/elastic.py'], S - 8 * DAY - 3 * HOUR)] },
  ];
  for (const rel of releases) {
    await upsertRelease(ctx, { service: rel.service, version: rel.version, deployedAt: rel.at, env: ENV, commits: rel.commits, repoUrl: `https://github.com/acme/${rel.repo}` });
  }

  // The minified add-to-cart bundle of 1.43.0: gtag's frames map back to track.ts and AddToCartButton.tsx.
  await kit.api('POST', '/errors/sourcemaps', {
    service: 'web-frontend',
    release: '1.43.0',
    file: '~/assets/cart-3f9a1c2e.js.map',
    map: {
      version: 3,
      file: 'cart-3f9a1c2e.js',
      sources: ['webpack://web-frontend/src/analytics/track.ts', 'webpack://web-frontend/src/cart/AddToCartButton.tsx'],
      names: ['trackAddToCart'],
      mappings: `${seg(48210, 0, 26, 2)},${seg(3666, 1, 15, 4, 0)}`,
    },
  });

  const spikeRule = await kit.api('POST', '/errors/alert-rules', {
    name: 'Payments error spike',
    trigger: 'spike',
    threshold: 3,
    windowMinutes: 15,
    filters: { services: ['payments'], envs: [ENV] },
    page: true,
    serviceId: kit.story.services.payments,
    severity: 'high',
    frequencyMinutes: 60,
  });
  const regressionRule = await kit.api('POST', '/errors/alert-rules', {
    name: 'Regressions',
    trigger: 'regression',
    filters: { envs: [ENV] },
    channelIds: [kit.story.opsChannelId],
    severity: 'warning',
  });

  // ---- twelve days of errors, one issue at a time (oldest first, so short ids follow first sight)

  const typeId = await ingestIssue(
    times(r, 60, S - 11 * DAY, S - 6 * DAY - 10 * MINUTE).map((t) => typeError(r, t, '1.41.2')),
    storefront.id,
  );
  const paymentsId = await ingestIssue([
    ...times(r, 108, S - 9 * DAY, S - 35 * MINUTE).map((t) => stripeTimeout(r, t, r.int(1, 2))),
    ...Array.from({ length: 34 }, (_, i) => clamp(st.stripeOutage + i * MINUTE + r.int(0, 40_000))).map((t) => stripeTimeout(r, t, r.int(4, 8))),
  ]);
  await writeSpans(ctx, [now - 3 * MINUTE, now - 2 * MINUTE, now - 50_000].flatMap((t) => stripeTrace(r, t)), { weight: 4 });
  const esId = await ingestIssue(times(r, 70, S - 8 * DAY, S - 22 * HOUR).map((t) => esTimeout(r, t)));
  const resizeId = await ingestIssue(times(r, 40, S - 6 * DAY, S - HOUR).map((t) => resizeObserver(r, t)));
  const chunkId = await ingestIssue([
    ...times(r, 20, S - 2 * DAY, now - MINUTE).map((t) => chunkError(r, t, frontendRelease(t))),
    ...times(r, 30, st.frontendDeploy, S - 4 * HOUR).map((t) => chunkError(r, t, '1.42.1')),
  ]);
  const gtagId = await ingestIssue(times(r, 420, S - 5 * HOUR - 20 * MINUTE, S - MINUTE).map((t, i) => gtagError(r, t, i < gtagUsers.length ? gtagUsers[i]! : r.pick(gtagUsers))));
  const npeId = await ingestIssue(
    times(r, 40, S - 3 * HOUR - 5 * MINUTE, S - MINUTE).map((t) => couponNpe(r, t)),
    checkoutProject.id,
  );
  const deadlockId = await ingestIssue(times(r, 25, S - 3 * HOUR - 4 * MINUTE, S - 5 * MINUTE).map((t) => deadlock(r, t)));
  const paymentExcId = await ingestIssue(times(r, 30, st.stripeOutage, S - MINUTE).map((t) => paymentException(r, t)));
  await fixFirstSeen([typeId, paymentsId, esId, resizeId, chunkId, gtagId, npeId, deadlockId, paymentExcId]);

  // ---- triage history

  // Grace fixed the TypeError in 1.42.0 (#2790)...
  await updateIssue(ctx, typeId, { resolve: { mode: 'in_version', version: '1.42.0' } }, as(grace, 'Grace Hopper'));
  await addComment(ctx, typeId, 'Fixed by #2790: a variant without a price now renders "Unavailable" instead of crashing the product page. Resolving in 1.42.0.', as(grace, 'Grace Hopper'));
  await backdate(typeId, ['resolved'], S - 6 * DAY + 50 * MINUTE);
  await backdate(typeId, ['comment'], S - 6 * DAY + 52 * MINUTE);
  await db
    .update(etIssues)
    .set({ resolvedAt: new Date(S - 6 * DAY + 50 * MINUTE) })
    .where(eq(etIssues.id, typeId));

  // ...Katherine shipped the Elasticsearch fix for the next search release...
  await updateIssue(ctx, esId, { resolve: { mode: 'next_release' } }, as(katherine, 'Katherine Johnson'));
  await addComment(ctx, esId, 'Raised the client timeout to 5s and added a circuit breaker in acme/search#612. It ships in 0.20.0, so resolving in the next release.', as(katherine, 'Katherine Johnson'));
  await backdate(esId, ['resolved'], S - 20 * HOUR);
  await backdate(esId, ['comment'], S - 20 * HOUR + 2 * MINUTE);
  await db
    .update(etIssues)
    .set({ resolvedAt: new Date(S - 20 * HOUR) })
    .where(eq(etIssues.id, esId));

  // ...and Ada ignored the browser's ResizeObserver noise.
  await updateIssue(ctx, resizeId, { ignore: null }, as(ada, 'Ada Lovelace'));
  await addComment(ctx, resizeId, "Benign: the browser reports it when the sticky header's ResizeObserver can't deliver every notification in one frame. No user impact.", as(ada, 'Ada Lovelace'));
  await backdate(resizeId, ['ignored'], S - 5 * DAY);
  await backdate(resizeId, ['comment'], S - 5 * DAY + 2 * MINUTE);

  // 1.43.0 dropped the guard again: the TypeError regresses.
  const batchB = times(r, 45, S - 5 * HOUR - 20 * MINUTE, S - MINUTE);
  const R = batchB[0]!;
  await ingestIssue(
    batchB.map((t) => typeError(r, t, '1.43.0')),
    storefront.id,
  );

  // A Sentry Java SDK in checkout reports inventory timeouts through the store endpoint.
  for (const t of times(r, 6, S - 2 * HOUR - 50 * MINUTE, S - 12 * MINUTE)) {
    try {
      await kit.api('POST', `/api/${checkoutProject.id}/store/?sentry_key=${checkoutProject.publicKey}`, sentryEvent(r, t));
    } catch (err) {
      kit.log(`Error tracking demo: Sentry store event failed: ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }
  const [inventory] = await db
    .select({ id: etIssues.id })
    .from(etIssues)
    .where(and(eq(etIssues.service, 'checkout'), inArray(etIssues.errorType, ['ResourceAccessException', 'org.springframework.web.client.ResourceAccessException'])));
  if (inventory) await fixFirstSeen([inventory.id]);

  // The dropped guard crashes the cart page too. Its stack differs, so it's a separate issue that
  // ERR-1's similar issues offer to merge. It has its own Rng so the rest of the seed stays as it was.
  const cr = new Rng(0xca47);
  const cartId = await ingestIssue(
    times(cr, 14, S - 4 * HOUR - 30 * MINUTE, S - 3 * MINUTE).map((t) => cartTypeError(cr, t)),
    storefront.id,
  );
  await fixFirstSeen([cartId]);

  // Ada hands the regression to Alan, who links the ticket and explains it.
  await updateIssue(ctx, typeId, { assignee: `user:${alan.id}`, priority: 'high' }, as(ada, 'Ada Lovelace'));
  await linkIssue(
    ctx,
    typeId,
    { kind: 'github', id: 'acme/web-frontend#2833', url: 'https://github.com/acme/web-frontend/issues/2833', title: 'Product page crashes when a variant has no price' },
    as(alan, 'Alan Turing'),
  );
  await addComment(ctx, typeId, '#2809 rewrote formatPrice with Intl.NumberFormat and dropped the guard from #2790, so variants without a price crash the product page again. Fix in #2834.', as(alan, 'Alan Turing'));
  await backdate(typeId, ['assigned', 'priority'], R + 25 * MINUTE);
  await backdate(typeId, ['link'], R + 40 * MINUTE);
  await backdate(typeId, ['comment'], R + 45 * MINUTE);

  // ---- alerts: the regression notifies ops, the Stripe outage's spike pages payments on-call

  try {
    await evaluateAlertRules(ctx);
  } catch (err) {
    kit.log(`Error tracking demo: alert evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const spikeStates = await db.select({ alertId: etAlertState.alertId }).from(etAlertState).where(eq(etAlertState.ruleId, spikeRule.id));
  const paged = spikeStates.some((s) => s.alertId !== null);

  // The regression happened when 1.43.0's first error came in.
  await db
    .update(etIssues)
    .set({ regressedAt: new Date(R) })
    .where(eq(etIssues.id, typeId));
  await backdate(typeId, ['regression'], R);
  await backdate(typeId, ['alert'], R + 30_000);
  await db
    .update(etAlertState)
    .set({ firedAt: new Date(R + 30_000) })
    .where(and(eq(etAlertState.ruleId, regressionRule.id), eq(etAlertState.issueId, typeId)));
  await db
    .update(etAlertRules)
    .set({ lastFiredAt: new Date(R + 30_000) })
    .where(eq(etAlertRules.id, regressionRule.id));
  // What the maintenance loop does every ten minutes, so the demo starts with automatic priorities.
  await rescorePriorities(ctx, now);

  await kit.api('POST', '/errors/alert-rules', { name: 'New issues in prod', trigger: 'new_issue', filters: { envs: [ENV] }, channelIds: [kit.story.opsChannelId], severity: 'info' });
  const opsHook = await kit.api<{ id: string }>('POST', '/errors/webhooks', {
    name: 'Ops automation',
    url: `${kit.shopUrl}/hooks/errors`,
    secret: randomBytes(16).toString('hex'),
    events: ['issue.created', 'issue.regressed', 'issue.alert'],
  });
  // Like pressing Test after adding it, so the webhook starts with a delivery on record.
  await kit.api('POST', `/errors/webhooks/${opsHook.id}/test`);
  await db.insert(etSavedFilters).values([
    { name: 'Unresolved in prod', query: 'is:unresolved env:prod', sort: 'last_seen', createdBy: null },
    { name: 'Regressions', query: 'is:regressed', sort: 'last_seen', createdBy: null },
    { name: 'New today', query: 'is:new is:unresolved', sort: 'first_seen', createdBy: null },
    { name: 'Storefront team', query: 'team:storefront is:unresolved', sort: 'last_seen', createdBy: null },
    { name: 'Unassigned high priority', query: 'is:unassigned priority:high', sort: 'last_seen', createdBy: null },
    { name: 'Payments', query: 'service:payments', sort: 'trend', createdBy: null },
  ]);

  // ---- release health: hourly sessions per release, with distinct users

  const fe: RelHealth[] = [
    { version: '1.41.2', at: S - 12 * DAY, errored: 0.02, crashed: 0.006 },
    { version: '1.42.0', at: S - 6 * DAY, errored: 0.014, crashed: 0.0015 },
    { version: '1.42.1', at: S - 2 * DAY, errored: 0.015, crashed: 0.0025 },
    { version: '1.43.0', at: st.frontendDeploy, errored: 0.04, crashed: 0.011 },
  ];
  const co: RelHealth[] = [
    { version: '2.14.3', at: S - 4 * DAY, errored: 0.004, crashed: 0.0005 },
    { version: '2.15.0', at: st.checkoutDeploy, errored: 0.025, crashed: 0.009 },
  ];
  const sessions = [...hourlySessions(r, 'web-frontend', 1500, fe, S - 12 * DAY, now), ...hourlySessions(r, 'checkout', 2000, co, S - 4 * DAY, now)];
  const pool = [...CUSTOMERS.map((c) => c.id), ...Array.from({ length: 800 }, () => `d_${r.hex(16)}`)];
  const users: Array<[string, number, number]> = [
    ['1.41.2', 300, 0.02],
    ['1.42.0', 300, 0.003],
    ['1.42.1', 600, 0.005],
    ['1.43.0', 500, 0.03],
  ];
  const carved: SessionUpdate[] = [];
  for (const [version, count, crashShare] of users) {
    carved.push(...carveUsers(r, sessions.filter((s) => s.service === 'web-frontend' && s.release === version), count, crashShare, pool));
  }
  await recordSessions(ctx, [...sessions, ...carved]);

  const [counted] = await db.select({ n: sql<number>`count(*)::int` }).from(etIssues);
  const issues = Number(counted?.n ?? 0);

  // ---- live feed: the outage and the regressions keep producing errors and sessions

  const live = new Rng(now & 0x7fffffff);
  const liveSessions = (t: number): SessionUpdate[] => {
    const k = diurnal(t) * (20 / 3600);
    const out: SessionUpdate[] = [];
    const add = (service: string, rel: RelHealth, n: number) => {
      const started = pround(live, n);
      if (!started) return;
      const crashed = Math.min(started, pround(live, n * rel.crashed));
      const errored = Math.min(started - crashed, pround(live, n * rel.errored));
      out.push({ service, env: ENV, release: rel.version, ts: t, started, errored, crashed, abnormal: 0 });
    };
    add('web-frontend', fe[3]!, 1500 * k * 0.97);
    add('web-frontend', fe[2]!, 1500 * k * 0.03);
    add('checkout', co[1]!, 2000 * k);
    return out;
  };
  const tick = async () => {
    const t = Date.now() - 2000;
    const loose: Ev[] = [];
    for (let i = live.int(0, 2); i > 0; i--) loose.push(gtagError(live, t - live.int(0, 15_000), live.pick(gtagUsers)));
    if (live.chance(0.05)) loose.push(chunkError(live, t, frontendRelease(t)));
    await ingestErrorEvents(ctx, loose);
    await writeSpans(ctx, stripeTrace(live, t - live.int(0, 15_000)), { weight: live.int(1, 3) });
    if (live.chance(0.2)) await ingestErrorEvents(ctx, [typeError(live, t, '1.43.0')], { projectId: storefront.id });
    if (live.chance(0.3)) await ingestErrorEvents(ctx, [couponNpe(live, t)], { projectId: checkoutProject.id });
    const s = liveSessions(t);
    if (s.length) await recordSessions(ctx, s);
  };

  let timer: NodeJS.Timeout | null = null;
  return {
    lines: [`Errors:       ${issues} issues from APM, RUM, logs and Sentry SDKs${paged ? '; the payments spike paged on-call' : ', with releases and suspect commits'} (/errors)`],
    start() {
      let busy = false;
      let failed = false;
      timer = setInterval(() => {
        if (busy) return;
        busy = true;
        tick()
          .catch((err: unknown) => {
            if (!failed) kit.log(`Error tracking demo feed failed: ${err instanceof Error ? err.message : String(err)}`);
            failed = true;
          })
          .finally(() => {
            busy = false;
          });
      }, 20_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
};
