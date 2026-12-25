/**
 * Runs Opsvorn in memory with Workflow Automation data, for working on and reviewing the workflow
 * pages:
 *
 *   PORT=4017 pnpm --filter @opsvorn/server exec tsx scripts/dev-workflows.ts
 *
 * - a team of four (Ada the owner, Grace an admin, Alan and Katherine responders) paged through
 *   webhooks, two on-call rotations, escalation policies, five services and two channels;
 * - four HTTP monitors against a small fake shop whose card payments API is failing right now, a
 *   month of monitor outages and alerts, last week's resolved search incident and the live
 *   card-payments incident (scripts/demo-incidents.ts);
 * - two hours of service logs (card payments have been failing for 34 minutes), kept up to date
 *   while it runs, and synthetic metric and APM numbers answered through the telemetry query seam;
 * - the workflows demo (scripts/demo-workflows.ts): six connections to a fake platform API, ten
 *   automations and runbooks, weeks of run history and a runbook run waiting for approval on the
 *   live incident.
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), grace@example.com (admin), or
 * alan@example.com and katherine@example.com (responders). Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4017)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, monitorEvents, monitors, notifications } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { Point, SeriesResult } from '../src/shared/query';
import { writeLogs } from '../src/telemetry/logs/store';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type QueryRunner } from '../src/telemetry/query';
import type { LogInput } from '../src/telemetry/types';
import { seedIncidents, type DemoPerson } from './demo-incidents';
import type { DemoKit, DemoPillar } from './demo-kit';
import type { DemoApi } from './demo-observability';
import { seed as seedWorkflows } from './demo-workflows';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4017);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

/** The story's clock: the card processor started timing out 34 minutes before this. */
const START = Date.now();
const OUTAGE = START - 34 * MINUTE;

/** Deterministic noise in [0, 1) for a key and a step number. */
function noise(key: string, n: number): number {
  let h = (0x811c9dc5 ^ n) >>> 0;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

// ------------------------------------------------------------------ the fake shop

const shopServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const reply = (status: number, body: unknown, ms: number, type = 'application/json') =>
    setTimeout(() => {
      res.writeHead(status, { 'content-type': type });
      res.end(status === 204 ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    }, ms);
  req.resume();
  const jitter = Math.random();
  // Pages and channel notifications are webhooks to /hooks/<name>.
  if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) return void reply(204, '', 0);
  switch (url.pathname) {
    case '/':
      return void reply(200, '<!doctype html><html><head><title>Acme Shop</title></head><body><h1>Acme Shop</h1></body></html>', 40 + jitter * 80, 'text/html; charset=utf-8');
    case '/api/health':
      return void reply(200, { status: 'ok', version: '2.14.0', database: 'ok' }, 35 + jitter * 55);
    case '/api/search':
      return void reply(200, { query: url.searchParams.get('q'), results: 24 }, 460 + jitter * 180);
    case '/api/payments/health':
      // The card processor is timing out: this is what pages the on-call engineer.
      return void reply(503, { status: 'unavailable', error: 'card processor timed out' }, 900 + jitter * 400);
    default:
      return void reply(404, { error: 'not found' }, 5);
  }
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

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
const { app, ctx } = opsvorn;

// ------------------------------------------------------------------ telemetry

/** Services of the shop, the host they log from and what a normal log line of theirs says. */
const SHOP_SERVICES: Array<{ name: string; host: string; info: (r: number) => string }> = [
  { name: 'web-frontend', host: 'web-1', info: (r) => `GET / 200 in ${Math.round(60 + r * 90)} ms` },
  { name: 'checkout', host: 'web-2', info: (r) => `Order ord_${Math.floor(r * 1e6)} created` },
  { name: 'cart', host: 'web-2', info: (r) => `Cart updated (${1 + Math.floor(r * 4)} items)` },
  { name: 'payments', host: 'pay-1', info: (r) => `Charge succeeded via stripe in ${Math.round(300 + r * 500)} ms` },
  { name: 'order-worker', host: 'worker-1', info: (r) => `Processed order ord_${Math.floor(r * 1e6)} from the queue` },
  { name: 'search', host: 'search-1', info: (r) => `GET /api/search 200 in ${Math.round(420 + r * 260)} ms` },
  { name: 'recommendations', host: 'web-3', info: (r) => `Served ${8 + Math.floor(r * 8)} recommendations` },
];
const LOG_STEP = 20_000;

/** Log lines of the shop between two times: payments and checkout fail since the outage began. */
function shopLogs(from: number, to: number): LogInput[] {
  const out: LogInput[] = [];
  const line = (t: number, service: string, hostName: string, status: LogInput['status'], message: string, attributes: Json = {}): LogInput => ({
    timestamp: t,
    status,
    message,
    service,
    host: hostName,
    source: 'nodejs',
    env: 'prod',
    attributes,
    tags: { env: 'prod', cluster: 'shop-prod' },
  });
  for (let step = Math.ceil(from / LOG_STEP); step * LOG_STEP < to; step++) {
    const t = step * LOG_STEP;
    for (const s of SHOP_SERVICES) {
      const r = noise(s.name, step);
      if (r < 0.6) out.push(line(t + Math.floor(r * 9000), s.name, s.host, 'info', s.info(noise(`${s.name}:v`, step))));
      if (t >= OUTAGE && s.name === 'payments') {
        for (const k of [0, 1]) {
          out.push(
            line(t + 3000 + k * 7000, s.name, s.host, 'error', 'Charge failed: POST api.stripe.com/v1/charges timed out after 10000 ms', {
              error: { kind: 'processor_timeout' },
              processor: 'stripe',
              http: { method: 'POST', status_code: 504 },
            }),
          );
        }
        if (r > 0.5) out.push(line(t + 15_000, s.name, s.host, 'warn', 'Retrying the charge once with the same idempotency key', { processor: 'stripe' }));
      } else if (t >= OUTAGE + 2 * MINUTE && s.name === 'checkout') {
        out.push(line(t + 12_000, s.name, s.host, 'error', 'Order failed: payments answered 502 (card processor timeout)', { http: { method: 'POST', status_code: 502 } }));
      } else if (r > 0.985) {
        out.push(line(t + 11_000, s.name, s.host, 'error', 'Upstream connection reset by peer', { error: { kind: 'ECONNRESET' } }));
      }
      if (s.name === 'search' && r > 0.92) out.push(line(t + 17_000, s.name, s.host, 'warn', `Slow query on products: ${Math.round(700 + r * 300)} ms`, { db: { statement: 'select … from products' } }));
    }
  }
  return out;
}

/** Per-minute value of a synthetic signal of one service at `t`. */
function signal(kind: 'errors' | 'requests' | 'latency' | 'cpu', service: string, t: number): number {
  const r = noise(`${kind}:${service}`, Math.floor(t / 10_000));
  const failing = t >= OUTAGE && (service === 'payments' || service === 'checkout');
  switch (kind) {
    case 'errors':
      return failing ? (service === 'payments' ? 6 : 3) + r * 2 : r * 0.6;
    case 'requests':
      return 120 + r * 40;
    case 'latency':
      return failing && service === 'payments' ? 9000 + r * 1500 : service === 'search' ? 480 + r * 160 : 80 + r * 60;
    case 'cpu':
      return 25 + r * 20 + (failing ? 15 : 0);
  }
}

/** Metrics and spans are synthetic (nothing stores them here); logs come from the real store. */
const syntheticQueries: QueryRunner = async (c, q, range: QueryRange) => {
  if (q.source === 'logs') return queryStores(c, q, range);
  const text = q.query.toLowerCase();
  const kind = /error|5xx|fail|status:error/.test(text) ? 'errors' : /latency|duration|p9\d|\.time/.test(text) ? 'latency' : /cpu/.test(text) ? 'cpu' : 'requests';
  const named = SHOP_SERVICES.map((s) => s.name).filter((n) => text.includes(n));
  const grouped = /by\s*\{[^}]*service/.test(text) || Boolean(q.groupBy?.includes('service'));
  const groups = grouped ? (named.length ? named : SHOP_SERVICES.map((s) => s.name)) : [null];
  const perBucket = kind === 'errors' || kind === 'requests' ? range.step / MINUTE : 1;
  const series: SeriesResult[] = groups.map((g) => {
    const members = g ? [g] : named.length ? named : SHOP_SERVICES.map((s) => s.name);
    const points: Point[] = [];
    for (let t = Math.ceil(range.from / range.step) * range.step; t <= range.to; t += range.step) {
      const values = members.map((m) => signal(kind, m, t));
      const total = kind === 'latency' || kind === 'cpu' ? values.reduce((a, b) => a + b, 0) / values.length : values.reduce((a, b) => a + b, 0);
      points.push([t, Math.round(total * perBucket * 100) / 100]);
    }
    const group: Record<string, string> = g ? { service: g } : {};
    return { group, label: g ? `service:${g}` : q.query || kind, points, ...(kind === 'latency' ? { unit: 'ms' } : {}) };
  });
  return { series, warnings: [] };
};
setTelemetryQueryOverride(syntheticQueries);

// ------------------------------------------------------------------ API helpers

let cookie = '';
async function call<T = Json>(session: string, method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: session ? { cookie: session } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}
const api: DemoApi = <T = Json>(method: string, url: string, body?: unknown) => call<T>(cookie, method, url, body);

async function signIn(email: string): Promise<DemoApi> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
  if (res.statusCode !== 200) throw new Error(`sign-in as ${email} failed: ${res.body.slice(0, 300)}`);
  const session = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return <T = Json>(method: string, url: string, body?: unknown) => call<T>(session, method, url, body);
}

// ------------------------------------------------------------------ workspace

type Who = 'ada' | 'grace' | 'alan' | 'katherine';
type ServiceKey = 'storefront' | 'checkout' | 'payments' | 'search' | 'infra';

/** Monitor outages of the last month: [monitor, days ago, minutes down, message]. */
const OUTAGES: Array<[ServiceKey, number, number, string]> = [
  ['payments', 27.6, 9, '503 Service Unavailable'],
  ['checkout', 25.3, 2, 'Timeout after 5000ms'],
  ['storefront', 23.4, 2, 'connect ETIMEDOUT'],
  ['search', 21.2, 11, '504 Gateway Timeout'],
  ['payments', 19.1, 4, 'Timeout after 5000ms'],
  ['checkout', 16.7, 7, 'Assertion failed: $.status expected "ok", got "degraded"'],
  ['storefront', 14.9, 6, '500 Internal Server Error'],
  ['payments', 12.4, 18, '503 Service Unavailable'],
  ['storefront', 9.8, 4, 'Keyword "Acme Shop" not found'],
  ['search', 8.5, 5, '504 Gateway Timeout'],
  ['checkout', 4.2, 3, 'connect ECONNREFUSED'],
  ['payments', 2.3, 6, '503 Service Unavailable'],
  ['search', 1.2, 3, '502 Bad Gateway'],
];

interface PastAlert {
  service: ServiceKey;
  summary: string;
  severity: 'critical' | 'error' | 'warning' | 'info';
  source: string;
  /** When it fired, in hours before the start. */
  hoursAgo: number;
  ack?: [Who, number];
  /** Minutes after it fired; open when missing. */
  resolved?: number;
}

/** Alerts from integrations over the last month, oldest first. */
const PAST_ALERTS: PastAlert[] = [
  { service: 'payments', summary: 'Stripe webhook failures above 1%', severity: 'critical', source: 'prometheus', hoursAgo: 27.6 * 24 + 0.1, ack: ['katherine', 3], resolved: 14 },
  { service: 'checkout', summary: 'Checkout API timeouts above 1%', severity: 'error', source: 'prometheus', hoursAgo: 25.3 * 24, ack: ['grace', 5], resolved: 9 },
  { service: 'infra', summary: 'Database connections saturated on db-1', severity: 'critical', source: 'db-1', hoursAgo: 23.4 * 24 - 0.2, ack: ['alan', 2], resolved: 26 },
  { service: 'search', summary: 'Search latency p95 above 1 s', severity: 'error', source: 'prometheus', hoursAgo: 21.2 * 24, ack: ['alan', 4], resolved: 17 },
  { service: 'storefront', summary: 'Certificate for shop.acme.example expires in 13 days', severity: 'warning', source: 'cert-check', hoursAgo: 20.5 * 24, resolved: 26 * 60 },
  { service: 'infra', summary: 'Redis memory above 90% on cache-1', severity: 'warning', source: 'cache-1', hoursAgo: 19.8 * 24, ack: ['grace', 12], resolved: 95 },
  { service: 'payments', summary: 'Payments p99 latency above 3 s', severity: 'error', source: 'prometheus', hoursAgo: 19.1 * 24, ack: ['katherine', 2], resolved: 11 },
  { service: 'checkout', summary: 'Kubernetes pod crash looping: cart-7d9f', severity: 'error', source: 'kube-state-metrics', hoursAgo: 17.3 * 24, ack: ['grace', 6], resolved: 21 },
  { service: 'checkout', summary: 'High error rate on order-worker', severity: 'error', source: 'prometheus', hoursAgo: 15.6 * 24, ack: ['alan', 3], resolved: 34 },
  { service: 'storefront', summary: 'Elevated 5xx errors on web-frontend', severity: 'error', source: 'prometheus', hoursAgo: 14.9 * 24 + 0.05, ack: ['ada', 2], resolved: 12 },
  { service: 'search', summary: 'Search indexer lag above 10 minutes', severity: 'warning', source: 'search-indexer', hoursAgo: 13.3 * 24, resolved: 48 },
  { service: 'payments', summary: 'Payment authorization errors above 5%', severity: 'critical', source: 'prometheus', hoursAgo: 12.4 * 24 + 0.03, ack: ['katherine', 2], resolved: 23 },
  { service: 'search', summary: 'Recommendations error rate above 3%', severity: 'error', source: 'prometheus', hoursAgo: 11.2 * 24, ack: ['alan', 7], resolved: 19 },
  { service: 'checkout', summary: 'Order queue depth above 5000', severity: 'error', source: 'rabbitmq', hoursAgo: 9.1 * 24, ack: ['grace', 4], resolved: 41 },
  { service: 'infra', summary: 'Nightly database backup took longer than 2 hours', severity: 'warning', source: 'backup-cron', hoursAgo: 7.7 * 24, resolved: 180 },
  { service: 'checkout', summary: 'Checkout error rate above 5%', severity: 'critical', source: 'prometheus', hoursAgo: 6.2 * 24, ack: ['katherine', 4], resolved: 31 },
  { service: 'checkout', summary: 'Checkout 5xx errors above 2%', severity: 'critical', source: 'prometheus', hoursAgo: 4.2 * 24 + 0.02, ack: ['grace', 3], resolved: 8 },
  { service: 'search', summary: 'Search 5xx rate above 2%', severity: 'critical', source: 'alertmanager', hoursAgo: 3 * 24 + 5, resolved: 22 },
  { service: 'payments', summary: 'Card payment errors spiking', severity: 'critical', source: 'prometheus', hoursAgo: 2.3 * 24 + 0.03, ack: ['katherine', 2], resolved: 9 },
  { service: 'checkout', summary: 'Cart service error rate above 2%', severity: 'error', source: 'prometheus', hoursAgo: 1.9 * 24, ack: ['alan', 5], resolved: 16 },
  { service: 'search', summary: 'CPU throttling on search-3', severity: 'warning', source: 'search-3', hoursAgo: 26, ack: ['alan', 3], resolved: 18 },
  { service: 'infra', summary: 'Disk usage 91% on db-2', severity: 'warning', source: 'db-2', hoursAgo: 52 / 60, ack: ['alan', 5] },
];

async function seedWorkspace() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');

  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const users: Record<Who, Json> = {
    ada,
    grace: await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York'),
    alan: await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London'),
    katherine: await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago'),
  };
  for (const [slug, user] of Object.entries(users)) {
    // There is no SMTP server here: page everyone by webhook to the fake shop instead.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
  const people: Record<Who, DemoPerson> = {
    ada: { id: String(ada.id), api },
    grace: { id: String(users.grace.id), api: await signIn('grace@example.com') },
    alan: { id: String(users.alan.id), api: await signIn('alan@example.com') },
    katherine: { id: String(users.katherine.id), api: await signIn('katherine@example.com') },
  };

  const today = START - (START % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > START) monday -= 7 * DAY;
  const platformSchedule = await api('POST', '/schedules', {
    name: 'Platform primary',
    description: 'Weekly rotation, hands off Mondays at 09:00 UTC.',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(monday - 35 * DAY).toISOString(), participants: [ada.id, users.alan.id, users.grace.id] }],
  });
  const paymentsSchedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation for the payments team.',
    timezone: 'America/Chicago',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 35 * DAY).toISOString(), participants: [users.katherine.id, users.grace.id] }],
  });
  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });
  const paymentsChannel = await api('POST', '/channels', { name: 'Payments webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/payments` } });
  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }, { type: 'channel', id: opsChannel.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: users.grace.id }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }, { type: 'channel', id: paymentsChannel.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
    ],
  });
  const service = (name: string, description: string, policy: Json) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  const svc: Record<ServiceKey, Json> = {
    storefront: await service('Storefront', 'Public website and sign-in.', platformPolicy),
    checkout: await service('Checkout', 'Cart and order APIs.', paymentsPolicy),
    payments: await service('Payments', 'Card processing and refunds.', paymentsPolicy),
    search: await service('Search', 'Product search API.', platformPolicy),
    infra: await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy),
  };

  const httpMonitor = (key: Exclude<ServiceKey, 'infra'>, name: string, url: string, severity: string, extra: Json = {}) =>
    api('POST', '/monitors', { type: 'http', name, intervalSeconds: 60, serviceId: svc[key].id, severity, tags: [key, 'prod'], config: { url: `${shopUrl}${url}`, expectedStatus: '200-299' }, ...extra });
  const mon: Record<Exclude<ServiceKey, 'infra'>, Json> = {
    storefront: await httpMonitor('storefront', 'Storefront home page', '/', 'high'),
    checkout: await httpMonitor('checkout', 'Checkout API health', '/api/health', 'critical'),
    search: await httpMonitor('search', 'Search API', '/api/search?q=boots', 'warning', { degradedThresholdMs: 400 }),
    payments: await httpMonitor('payments', 'Payments gateway', '/api/payments/health', 'critical', { intervalSeconds: 30, failureThreshold: 2 }),
  };
  const page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    components: [
      { name: 'Storefront', monitorIds: [mon.storefront.id] },
      { name: 'Checkout', monitorIds: [mon.checkout.id] },
      { name: 'Search', monitorIds: [mon.search.id] },
      { name: 'Payments', monitorIds: [mon.payments.id] },
    ],
  });

  // A month of outages, as the monitors would have recorded them.
  const history: Array<typeof monitorEvents.$inferInsert> = Object.values(mon).map((m) => ({ monitorId: m.id, fromStatus: 'pending', toStatus: 'up', message: '200 OK', createdAt: new Date(START - 40 * DAY) }));
  for (const [key, daysAgo, minutes, message] of OUTAGES) {
    const m = mon[key as Exclude<ServiceKey, 'infra'>];
    const at = START - daysAgo * DAY;
    history.push({ monitorId: m.id, fromStatus: 'up', toStatus: 'down', message, createdAt: new Date(at) });
    history.push({ monitorId: m.id, fromStatus: 'down', toStatus: 'up', message: '200 OK', createdAt: new Date(at + minutes * MINUTE) });
  }
  await ctx.db.insert(monitorEvents).values(history);
  await ctx.db.update(monitors).set({ createdAt: new Date(START - 40 * DAY) }).where(inArray(monitors.id, Object.values(mon).map((m) => m.id as string)));

  // Alerts from integrations, moved back to when they fired.
  const routingKeys = new Map<ServiceKey, string>();
  for (const key of Object.keys(svc) as ServiceKey[]) {
    routingKeys.set(key, (await api('POST', `/services/${svc[key].id}/integration-keys`, { name: 'Events API', type: 'pagerduty' })).token as string);
  }
  for (const [i, a] of PAST_ALERTS.entries()) {
    const dedup = `dev-${i}`;
    const routing = routingKeys.get(a.service)!;
    await api('POST', '/v2/enqueue', { routing_key: routing, event_action: 'trigger', dedup_key: dedup, payload: { summary: a.summary, severity: a.severity, source: a.source } });
    const [row] = await ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.dedupKey, dedup));
    if (!row) throw new Error(`alert "${a.summary}" was not created`);
    if (a.ack) await people[a.ack[0]].api('POST', `/alerts/${row.id}/ack`, {});
    if (a.resolved !== undefined) await api('POST', '/v2/enqueue', { routing_key: routing, event_action: 'resolve', dedup_key: dedup });
    const created = START - a.hoursAgo * HOUR;
    await backdateAlert(row.id, created, a.ack ? created + a.ack[1] * MINUTE : undefined, a.resolved !== undefined ? created + a.resolved * MINUTE : undefined);
  }

  return {
    people,
    users,
    opsChannelId: String(opsChannel.id),
    services: { checkout: String(svc.checkout.id), payments: String(svc.payments.id), search: String(svc.search.id) },
    monitors: { payments: String(mon.payments.id), checkoutApi: String(mon.checkout.id), search: String(mon.search.id) },
    statusPage: { id: String(page.id), component: (name: string) => String((page.components as Json[]).find((c) => c.name === name)!.id) },
  };
}

/** The API stamps everything "now": move an alert, its log and its pages back to when they happened. */
async function backdateAlert(id: number, created: number, acknowledged?: number, resolved?: number) {
  const at = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms));
  await ctx.db
    .update(alerts)
    .set({ createdAt: new Date(created), lastEventAt: new Date(created), updatedAt: new Date(resolved ?? acknowledged ?? created), acknowledgedAt: at(acknowledged), resolvedAt: at(resolved) })
    .where(eq(alerts.id, id));
  const logs = await ctx.db.select({ id: alertLogs.id, event: alertLogs.event }).from(alertLogs).where(eq(alertLogs.alertId, id)).orderBy(asc(alertLogs.id));
  for (const [i, log] of logs.entries()) {
    const when = log.event === 'acknowledged' ? acknowledged : log.event === 'resolved' ? resolved : created + i * 1000;
    await ctx.db.update(alertLogs).set({ createdAt: new Date(when ?? created) }).where(eq(alertLogs.id, log.id));
  }
  // Pages of the past were delivered back then; none should go out when the engine starts.
  await ctx.db
    .update(notifications)
    .set({ createdAt: new Date(created), scheduledAt: new Date(created), sentAt: new Date(created), status: 'sent', attempts: 1 })
    .where(eq(notifications.alertId, id));
}

// ------------------------------------------------------------------ run

let pillar: DemoPillar | undefined;
let liveLogs: NodeJS.Timeout | undefined;
try {
  const story = await seedWorkspace();
  await writeLogs(ctx, shopLogs(START - 2 * HOUR, START));
  await seedIncidents({ ctx, people: story.people, statusPage: story.statusPage, services: story.services, monitors: story.monitors, opsChannelId: story.opsChannelId, start: START });
  const who = (key: Who) => ({ id: String(story.users[key].id), name: story.users[key].name as string, email: story.users[key].email as string });
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl,
    // No fake cache here: the workflows demo does not use it.
    cachePort: 0,
    start: START,
    story: {
      people: { ada: who('ada'), grace: who('grace'), alan: who('alan'), katherine: who('katherine') },
      services: story.services,
      statusPage: story.statusPage,
      opsChannelId: story.opsChannelId,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  };
  pillar = await seedWorkflows(kit);
} catch (err) {
  console.error(`Could not seed the workflows dev data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();
let logsUntil = START;
liveLogs = setInterval(() => {
  const to = Date.now();
  const batch = shopLogs(logsUntil, to);
  logsUntil = to;
  void writeLogs(ctx, batch).catch((err: unknown) => console.warn(`Could not write the shop logs: ${errorMessage(err)}`));
}, LOG_STEP);

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (workflows dev) is running at ${baseUrl}/workflows

  Sign in:      ${EMAIL} / ${PASSWORD} (Ada Lovelace, owner); grace@, alan@ and katherine@example.com
                use the same password
  Fake shop:    ${shopUrl} (its card payments API is failing on purpose)
${pillar?.lines?.length ? `${pillar.lines.map((l) => `  ${l}`).join('\n')}\n` : ''}${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  clearInterval(liveLogs);
  await pillar?.stop?.();
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
