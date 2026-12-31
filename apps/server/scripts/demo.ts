/**
 * `pnpm demo` runs Opsvorn with an in-memory database, a small fake "Acme Shop" to monitor and a
 * realistic sample workspace: a team with on-call rotations, escalation policies, services,
 * monitors of every type (including multi-step API and browser journeys), SLOs, a public status
 * page, alerts from integrations and 90 days of backfilled history.
 *
 * The shop's services also stream telemetry the way production does (see demo-telemetry.ts): an
 * OpenTelemetry Collector sends OTLP traces, logs and metrics, a Datadog Agent on every host sends
 * host metrics, check runs and logs, and the CD pipeline posts deployment events. The last 24 hours
 * are backfilled in the background after startup; synthetic checks hitting the shop show up as
 * end-to-end traces. web-frontend, order-worker and search also send continuous profiles (see
 * demo-profiling.ts), and Opsvorn profiles itself (service "opsvorn").
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 *
 *   PORT                    port for the Opsvorn UI/API (default 3000)
 *   HOST                    interface to bind (default 127.0.0.1, so the demo login is not exposed to your network)
 *   OPSVORN_DEMO_TELEMETRY=0  skip the telemetry feed (monitoring and on-call only)
 *   OPSVORN_DEMO_PROFILES=0   skip the continuous profiles
 *   OPSVORN_DEMO_FREEZE=7     stop everything, clocks included, that many minutes after the history is in, so
 *                           scripts/record-demo.ts always gets the same answer to the same question
 *   OPSVORN_DEMO_DATA=<dir>   keep the data in that new directory instead of memory
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import {
  alertLogs,
  alerts,
  checkResults,
  monitorDailyStats,
  monitorEvents,
  monitors,
  notifications,
} from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { CheckDetails, StepResult } from '../src/shared/types';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { startEdge } from './demo-edge';
import { seedIncidents } from './demo-incidents';
import { type DemoApi, seedObservability } from './demo-observability';
import { demoAlertSource } from './demo-paging';
import { type SeededPillars, seedPillars } from './demo-pillars';
import { createDemoProfiles, type DemoProfiles } from './demo-profiling';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';
import type { SimTrace } from './demo-shop';
import { createLlmTraffic, type LlmTraffic } from './llm-traffic';

type Json = Record<string, any>;

const DEMO_EMAIL = 'demo@example.com';
const DEMO_PASSWORD = 'opsvorn-demo';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 90;

const port = Number(process.env.PORT?.trim() || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the fake shop

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

function shopPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
body{font-family:system-ui,sans-serif;margin:0;background:#f6f8fa;color:#1f2328}
header{background:#24292f;color:#fff;padding:14px 32px;display:flex;justify-content:space-between;align-items:center}
header a{color:#fff}main{padding:32px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:16px}
form{display:grid;gap:12px;max-width:320px}input,button{padding:8px;font-size:14px}
</style></head><body><header><strong>Acme Shop</strong><a id="login" href="/login">Sign in</a></header><main>${body}</main></body></html>`;
}

/** Counts webhook deliveries (pages and channel notifications) per receiver. */
const deliveries: Record<string, number> = {};

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const html = (title: string, body: string) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(shopPage(title, body));
  };
  const signedIn = /^Bearer demo-/.test(req.headers.authorization ?? '');

  if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
    await readBody(req);
    const name = url.pathname.slice('/hooks/'.length);
    deliveries[name] = (deliveries[name] ?? 0) + 1;
    res.writeHead(204).end();
    return;
  }
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /': {
      await sleep(between(60, 140));
      const products = ['Trail runners', 'Rain shell', 'Daypack']
        .map((p) => `<div class="card"><h3>${p}</h3><p>In stock</p></div>`)
        .join('');
      return html('Acme Shop', `<h1>Acme Shop</h1><div class="grid">${products}</div>`);
    }
    case 'GET /login':
      return html(
        'Sign in - Acme Shop',
        `<h1>Sign in</h1><form method="post" action="/login"><input id="email" name="email" type="email" placeholder="Email">` +
          `<input id="password" name="password" type="password" placeholder="Password"><button type="submit">Sign in</button></form>`,
      );
    case 'POST /login': {
      const form = new URLSearchParams(await readBody(req));
      return html('Account - Acme Shop', `<h1>Welcome back, ${escapeHtml(form.get('email') || 'shopper')}</h1><p>Your cart is waiting.</p>`);
    }
    case 'GET /api/health':
      await sleep(between(35, 90));
      return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
    case 'GET /api/search':
      // Slower than the monitor's 400ms "degraded" threshold.
      await sleep(between(460, 640));
      return json(200, { query: url.searchParams.get('q'), results: 24 });
    case 'GET /api/payments/health':
      // The payment provider is having a bad day: this is what pages the on-call engineer.
      await sleep(between(900, 1300));
      return json(503, { status: 'unavailable', error: 'card processor timed out' });
    case 'POST /api/login':
      await readBody(req);
      await sleep(between(40, 80));
      return json(200, { token: `demo-${Date.now().toString(36)}` });
    case 'POST /api/cart':
      await readBody(req);
      await sleep(between(30, 70));
      return signedIn ? json(201, { cartId: 'cart_7f3a', items: 1 }) : json(401, { error: 'unauthorized' });
    case 'POST /api/checkout': {
      const body = JSON.parse((await readBody(req)) || '{}') as { cartId?: string };
      await sleep(between(80, 160));
      if (!signedIn) return json(401, { error: 'unauthorized' });
      if (!body.cartId) return json(400, { error: 'cartId is required' });
      return json(200, { status: 'confirmed', orderId: `ord_${Math.floor(Math.random() * 1e6)}` });
    }
    default:
      return json(404, { error: 'not found' });
  }
}

/** The shop's telemetry feed (null until set up, or when OPSVORN_DEMO_TELEMETRY=0). */
let telemetry: DemoTelemetry | null = null;
/** Set once the pillars are seeded: they tag the shop's traces (e.g. the feature flag variants served). */
let decorateTrace: ((trace: SimTrace) => void) | null = null;

/** Minutes to wait before freezing the demo for a recording. A recording shows nothing of this machine. */
const freezeAfter = Number(process.env.OPSVORN_DEMO_FREEZE) || null;

/** The local servers the demo talks to, by port and by the script that opened them: a recording names them after it. */
const localServers = new Map<number, string>();
if (freezeAfter) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...options: unknown[]) {
    // The first script on the stack is this one: it holds this function.
    const [, ...scripts] = [...(new Error().stack ?? '').matchAll(/scripts\/(?:demo-)?([a-z0-9]+)\.ts/g)].map((m) => m[1]!);
    const script = scripts.find((s) => s !== 'kit');
    if (script)
      this.once('listening', () => {
        const address = this.address();
        if (address && typeof address === 'object') localServers.set(address.port, script === 'demo' ? 'shop' : script);
      });
    return Reflect.apply(listen, this, options) as net.Server;
  } as typeof listen;
}

const shopServer = http.createServer((req, res) => {
  const startMs = Date.now();
  const traceparent = req.headers.traceparent;
  res.on('finish', () =>
    telemetry?.shopRequest({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      status: res.statusCode,
      startMs,
      endMs: Date.now(),
      traceparent: typeof traceparent === 'string' ? traceparent : undefined,
    }),
  );
  handleShop(req, res).catch((err: unknown) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: errorMessage(err) }));
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// A bare TCP listener standing in for a Redis cache.
const cacheServer = net.createServer((socket) => {
  // TCP checks hang up as soon as they connect, so a reset here is expected.
  socket.on('error', () => {});
  socket.end('+PONG\r\n');
});
await new Promise<void>((resolve) => cacheServer.listen(0, '127.0.0.1', resolve));
const cachePort = (cacheServer.address() as AddressInfo).port;
if (freezeAfter) localServers.set(cachePort, 'cache');
const edge = await startEdge();

// ------------------------------------------------------------------ Opsvorn

// The demo profiles itself too: service "opsvorn" in the Continuous Profiler.
process.env.OPSVORN_SELF_PROFILE ??= '1';

if (freezeAfter) Object.assign(process.env, { OPSVORN_SELF_PROFILE: '0', OPSVORN_HOST_METRICS: 'false' });

const opsvorn = await createOpsvorn({
  // Whatever DATABASE_URL or OPSVORN_DATA_DIR say: the demo must never touch real data.
  databaseUrl: undefined,
  dataDir: process.env.OPSVORN_DEMO_DATA || ':memory:',
  databaseThread: true,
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

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown, session = cookie): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: session ? { cookie: session } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

/** An API client signed in as another demo user, so their notes, tasks and acknowledgements are theirs. */
async function signIn(email: string): Promise<DemoApi> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: DEMO_PASSWORD } });
  if (res.statusCode !== 200) throw new Error(`sign-in as ${email} failed: ${res.body.slice(0, 300)}`);
  const session = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return <T = Json>(method: string, url: string, body?: unknown) => api<T>(method, url, body, session);
}

async function seed() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: DEMO_EMAIL, password: DEMO_PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');

  // --- team and paging -----------------------------------------------------------------
  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: DEMO_PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
    [katherine, 'katherine'],
  ] as const) {
    // New users get an email contact method, but the demo has no SMTP server: page them by webhook instead.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const now = Date.now();
  const today = now - (now % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > now) monday -= 7 * DAY;
  const platformSchedule = await api('POST', '/schedules', {
    name: 'Platform primary',
    description: 'Weekly rotation, hands off Mondays at 09:00 UTC.',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(monday).toISOString(), participants: [ada.id, alan.id, grace.id] }],
  });
  const paymentsSchedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation for the payments team.',
    timezone: 'America/Chicago',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 3 * DAY).toISOString(), participants: [katherine.id, grace.id] }],
  });

  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });
  const paymentsChannel = await api('POST', '/channels', { name: 'Payments webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/payments` } });

  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }, { type: 'channel', id: opsChannel.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }, { type: 'channel', id: paymentsChannel.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: ada.id }] },
    ],
  });

  const service = (name: string, description: string, policy: Json) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  const storefront = await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  const infra = await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy);
  await service('AI assistants', 'Support assistant, ticket triage, sales copilot and docs indexer (LLM apps).', platformPolicy);

  // --- monitors -------------------------------------------------------------------------
  const monitor = (body: Json) => api('POST', '/monitors', body);
  const jsonHeaders = { 'content-type': 'application/json' };
  const m = {
    storefront: await monitor({
      type: 'http',
      name: 'Storefront home page',
      intervalSeconds: 30,
      serviceId: storefront.id,
      severity: 'high',
      tags: ['storefront', 'prod'],
      runbookUrl: 'https://wiki.example.com/runbooks/storefront',
      config: { url: `${shopUrl}/`, keyword: 'Acme Shop' },
    }),
    checkoutApi: await monitor({
      type: 'http',
      name: 'Checkout API health',
      intervalSeconds: 30,
      serviceId: checkout.id,
      severity: 'critical',
      tags: ['checkout', 'api', 'prod'],
      config: {
        url: `${shopUrl}/api/health`,
        expectedStatus: '200-299',
        assertions: [
          { source: 'json', property: '$.status', operator: 'eq', target: 'ok' },
          { source: 'latency', operator: 'lt', target: 1000 },
        ],
      },
    }),
    search: await monitor({
      type: 'http',
      name: 'Search API',
      intervalSeconds: 30,
      degradedThresholdMs: 400,
      serviceId: search.id,
      severity: 'warning',
      tags: ['search', 'api', 'prod'],
      config: { url: `${shopUrl}/api/search?q=boots`, expectedStatus: '200' },
    }),
    payments: await monitor({
      type: 'http',
      name: 'Payments gateway',
      intervalSeconds: 20,
      timeoutMs: 5000,
      failureThreshold: 2,
      serviceId: payments.id,
      severity: 'critical',
      tags: ['payments', 'prod'],
      runbookUrl: 'https://wiki.example.com/runbooks/payments-gateway',
      config: {
        url: `${shopUrl}/api/payments/health`,
        expectedStatus: '200-299',
        assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }],
      },
    }),
    checkoutFlow: await monitor({
      type: 'api',
      name: 'Checkout flow (multi-step API)',
      intervalSeconds: 60,
      serviceId: checkout.id,
      severity: 'critical',
      tags: ['checkout', 'synthetic', 'prod'],
      config: {
        variables: { base: shopUrl },
        steps: [
          {
            name: 'Log in',
            method: 'POST',
            url: '{{base}}/api/login',
            headers: jsonHeaders,
            body: '{"email":"synthetic@example.com"}',
            assertions: [{ source: 'status', operator: 'eq', target: 200 }],
            extract: [{ name: 'token', source: 'json', path: '$.token' }],
          },
          {
            name: 'Add to cart',
            method: 'POST',
            url: '{{base}}/api/cart',
            headers: { ...jsonHeaders, authorization: 'Bearer {{token}}' },
            body: '{"sku":"TRAIL-42","quantity":1}',
            assertions: [{ source: 'status', operator: 'eq', target: 201 }],
            extract: [{ name: 'cartId', source: 'json', path: '$.cartId' }],
          },
          {
            name: 'Check out',
            method: 'POST',
            url: '{{base}}/api/checkout',
            headers: { ...jsonHeaders, authorization: 'Bearer {{token}}' },
            body: '{"cartId":"{{cartId}}"}',
            assertions: [
              { source: 'json', property: '$.status', operator: 'eq', target: 'confirmed' },
              { source: 'latency', operator: 'lt', target: 1500 },
            ],
          },
        ],
      },
    }),
    cache: await monitor({
      type: 'tcp',
      name: 'Session cache (Redis)',
      intervalSeconds: 30,
      serviceId: infra.id,
      severity: 'high',
      tags: ['infra', 'redis'],
      config: { host: '127.0.0.1', port: cachePort },
    }),
    dns: await monitor({
      type: 'dns',
      name: 'Storefront DNS',
      intervalSeconds: 300,
      tags: ['dns', 'edge'],
      config: { hostname: edge.hostname, recordType: 'A', resolver: edge.resolver, expected: edge.address },
    }),
    tls: await monitor({
      type: 'tls',
      name: 'Storefront TLS certificate',
      intervalSeconds: 3600,
      tags: ['tls', 'edge'],
      config: { host: '127.0.0.1', port: edge.tlsPort, servername: edge.hostname, minDaysRemaining: 14, ca: edge.ca },
    }),
    ping: await monitor({
      type: 'ping',
      name: 'Edge load balancer',
      intervalSeconds: 60,
      tags: ['network', 'edge'],
      config: { host: '127.0.0.1', count: 3 },
    }),
    backup: await monitor({
      type: 'heartbeat',
      name: 'Nightly database backup',
      intervalSeconds: 86_400,
      serviceId: infra.id,
      severity: 'high',
      tags: ['infra', 'cron'],
      config: { graceSeconds: 3600 },
    }),
  };
  const journey = await monitor({
    type: 'browser',
    name: 'Storefront sign-in journey',
    intervalSeconds: 300,
    timeoutMs: 60_000,
    serviceId: storefront.id,
    severity: 'high',
    tags: ['storefront', 'synthetic', 'browser'],
    dependsOn: [m.storefront.id],
    config: {
      screenshot: 'always',
      viewport: { width: 1280, height: 800 },
      steps: [
        { action: 'goto', value: `${shopUrl}/`, name: 'Open the home page' },
        { action: 'assert_text', selector: 'h1', value: 'Acme Shop', name: 'Home page renders' },
        { action: 'click', selector: '#login', name: 'Open sign-in' },
        { action: 'fill', selector: '#email', value: 'synthetic@example.com', name: 'Enter email' },
        { action: 'fill', selector: '#password', value: 'correct-horse-battery', name: 'Enter password' },
        { action: 'click', selector: 'button[type=submit]', name: 'Submit' },
        { action: 'assert_text', selector: 'h1', value: 'Welcome back', name: 'Signed in' },
      ],
    },
  });
  await app.inject({ method: 'GET', url: `${new URL(m.backup.pushUrl as string).pathname}?msg=backup+completed&ms=84000` });

  // --- status page, maintenance, SLOs (the incidents are in demo-incidents.ts) ----------------
  const page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    footer: 'Questions? Contact support@example.com',
    components: [
      { name: 'Storefront', description: 'Website and sign-in', monitorIds: [m.storefront.id, journey.id, m.cache.id] },
      { name: 'Checkout', description: 'Cart and orders', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id] },
      { name: 'Search', monitorIds: [m.search.id] },
      { name: 'Payments', description: 'Card payments', monitorIds: [m.payments.id] },
    ],
  });
  const componentId = (name: string) => (page.components as Json[]).find((c) => c.name === name)!.id as string;

  await api('POST', '/maintenance', {
    title: 'Redis 7.2 upgrade',
    description: 'Session cache upgrade. Sign-ins may be slow for a few minutes.',
    monitorIds: [m.cache.id],
    strategy: 'once',
    startsAt: new Date(today + DAY + 2 * HOUR).toISOString(),
    endsAt: new Date(today + DAY + 3 * HOUR).toISOString(),
  });

  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id], target: 99.9, windowDays: 30, serviceId: checkout.id });
  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [m.storefront.id, journey.id], target: 99.5, windowDays: 30, serviceId: storefront.id });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [m.payments.id], target: 99.95, windowDays: 30, serviceId: payments.id, burnAlert: true });

  // --- alerts from integrations -------------------------------------------------------------
  // The API stamps everything "now"; backdating gives the alert timelines and MTTA/MTTR realistic values.
  const backdateAlert = async (id: number, t: { created: number; acknowledged?: number; resolved?: number; source?: string }) => {
    const at = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms));
    await ctx.db
      .update(alerts)
      .set({
        ...(t.source ? { source: t.source } : {}),
        createdAt: at(t.created),
        lastEventAt: at(t.created),
        updatedAt: at(t.resolved ?? t.acknowledged ?? t.created),
        acknowledgedAt: at(t.acknowledged),
        resolvedAt: at(t.resolved),
      })
      .where(eq(alerts.id, id));
    const logs = await ctx.db.select({ id: alertLogs.id, event: alertLogs.event }).from(alertLogs).where(eq(alertLogs.alertId, id)).orderBy(asc(alertLogs.id));
    for (const [i, log] of logs.entries()) {
      const when =
        log.event === 'acknowledged'
          ? t.acknowledged
          : log.event === 'resolved'
            ? t.resolved
            : log.event === 'note'
              ? (t.acknowledged ?? t.created) + 2 * MINUTE
              : t.created + i * 1000;
      await ctx.db.update(alertLogs).set({ createdAt: new Date(when ?? t.created) }).where(eq(alertLogs.id, log.id));
    }
    await ctx.db.update(notifications).set({ createdAt: new Date(t.created), scheduledAt: new Date(t.created) }).where(eq(notifications.alertId, id));
  };
  const findAlert = async (text: string): Promise<Json> => (await api('GET', `/alerts?status=all&q=${encodeURIComponent(text)}`)).items[0];

  const eventsKey = await api('POST', `/services/${infra.id}/integration-keys`, { name: 'Events API', type: 'pagerduty' });
  const alertmanagerKey = await api('POST', `/services/${search.id}/integration-keys`, { name: 'Prometheus Alertmanager', type: 'alertmanager' });
  const enqueue = (body: Json) => api('POST', '/v2/enqueue', { routing_key: eventsKey.token, ...body });

  await enqueue({ event_action: 'trigger', dedup_key: 'disk-db-2', payload: { summary: 'Disk usage 91% on db-2', severity: 'warning', source: 'db-2' } });
  const disk = await findAlert('db-2');
  await api('POST', `/alerts/${disk.id}/ack`);
  await api('POST', `/alerts/${disk.id}/note`, { message: 'Expanding the volume; WAL archive cleanup is running.' });
  await backdateAlert(disk.id, { created: now - 52 * MINUTE, acknowledged: now - 47 * MINUTE, source: demoAlertSource('pagerduty') });

  await enqueue({ event_action: 'trigger', dedup_key: 'cpu-search-3', payload: { summary: 'CPU throttling on search-3', severity: 'warning', source: 'search-3' } });
  const cpu = await findAlert('search-3');
  await api('POST', `/alerts/${cpu.id}/ack`);
  await enqueue({ event_action: 'resolve', dedup_key: 'cpu-search-3' });
  const cpuAt = now - 26 * HOUR;
  await backdateAlert(cpu.id, { created: cpuAt, acknowledged: cpuAt + 3 * MINUTE, resolved: cpuAt + 18 * MINUTE, source: demoAlertSource('pagerduty') });

  const alertmanagerPath = new URL(alertmanagerKey.url as string).pathname;
  const firedAt = now - 3 * DAY - 5 * HOUR;
  const firing = (status: string) => ({
    version: '4',
    status,
    alerts: [
      {
        status,
        labels: { alertname: 'HighErrorRate', severity: 'critical', job: 'search' },
        annotations: { summary: 'Search 5xx rate above 2%' },
        startsAt: new Date(firedAt).toISOString(),
        fingerprint: 'search-5xx',
      },
    ],
  });
  await api('POST', alertmanagerPath, firing('firing'));
  await api('POST', alertmanagerPath, firing('resolved'));
  await backdateAlert((await findAlert('5xx')).id, { created: firedAt, resolved: firedAt + 22 * MINUTE, source: demoAlertSource('alertmanager') });

  await api('POST', '/api-keys', { name: 'Metrics dashboard (read-only)', role: 'viewer' });

  return {
    monitors: { ...m, journey },
    story: {
      people: { ada, grace, alan, katherine },
      statusPage: { id: page.id as string, component: componentId },
      services: { checkout: checkout.id as string, payments: payments.id as string, search: search.id as string },
      monitors: { payments: m.payments.id as string, checkoutApi: m.checkoutApi.id as string, search: m.search.id as string },
      opsChannelId: opsChannel.id as string,
    },
  };
}

// ------------------------------------------------------------------ history

/** Small deterministic PRNG so the demo history looks the same every run. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Outage {
  daysAgo: number;
  /** UTC time of day the outage started, in hours. */
  atHour: number;
  minutes: number;
  message: string;
}

interface Profile {
  monitor: Json;
  /** Typical latency in ms. */
  latency: number;
  outages?: Outage[];
  /** Days with elevated latency but no downtime. */
  slowDays?: number[];
  /** Latency multiplier reached at the end of the last 24h (the Search API is slowing down right now). */
  driftTo?: number;
  message: (latency: number) => string;
  details?: (latency: number, rand: () => number) => CheckDetails;
}

const httpDetails = (latency: number, rand: () => number): CheckDetails => {
  const dns = Math.round(1 + rand() * 2);
  const connect = Math.round(1 + rand() * 3);
  const download = Math.round(latency * 0.08);
  return { statusCode: 200, timings: { dns, connect, ttfb: Math.max(1, latency - dns - connect - download), download, total: latency } };
};

const stepNames = (monitor: Json): string[] =>
  ((monitor.config?.steps ?? []) as Json[]).map((s, i) => String(s.name ?? `Step ${i + 1}`));

function stepDetails(monitor: Json) {
  return (latency: number, rand: () => number): CheckDetails => {
    const names = stepNames(monitor);
    const weights = names.map(() => 0.5 + rand());
    const sum = weights.reduce((a, b) => a + b, 0);
    const steps: StepResult[] = names.map((name, i) => ({ name, status: 'passed', durationMs: Math.round((latency * weights[i]!) / sum) }));
    return { steps };
  };
}

async function backfill(m: Awaited<ReturnType<typeof seed>>['monitors']) {
  const now = Date.now();
  const profiles: Profile[] = [
    {
      monitor: m.storefront,
      latency: 95,
      outages: [{ daysAgo: 23, atHour: 9.2, minutes: 4, message: 'Keyword "Acme Shop" not found' }],
      message: (l) => `200 OK in ${l}ms`,
      details: httpDetails,
    },
    {
      monitor: m.checkoutApi,
      latency: 62,
      outages: [{ daysAgo: 61, atHour: 22.6, minutes: 9, message: 'connect ECONNREFUSED' }],
      message: (l) => `200 OK in ${l}ms`,
      details: httpDetails,
    },
    { monitor: m.search, latency: 310, slowDays: [5], driftTo: 1.7, message: (l) => `200 OK in ${l}ms`, details: httpDetails },
    {
      monitor: m.payments,
      latency: 180,
      outages: [
        { daysAgo: 12, atHour: 14.5, minutes: 18, message: '503 Service Unavailable' },
        { daysAgo: 37, atHour: 3.2, minutes: 6, message: 'Timeout after 5000ms' },
      ],
      message: (l) => `200 OK in ${l}ms`,
      details: httpDetails,
    },
    {
      monitor: m.checkoutFlow,
      latency: 240,
      outages: [{ daysAgo: 44, atHour: 16.1, minutes: 12, message: 'Step "Check out" failed: $.status expected "confirmed"' }],
      message: (l) => `3 step(s) passed in ${l}ms`,
      details: stepDetails(m.checkoutFlow),
    },
    { monitor: m.journey, latency: 2300, message: (l) => `7 step(s) passed in ${l}ms`, details: stepDetails(m.journey) },
    { monitor: m.cache, latency: 2, message: (l) => `Connected in ${l}ms` },
    { monitor: m.dns, latency: 3, message: (l) => `1 A record(s) in ${l}ms` },
    { monitor: m.tls, latency: 8, message: () => 'Certificate valid for 74 more day(s)' },
    { monitor: m.ping, latency: 1, message: (l) => `${l.toFixed(1)}ms avg, 0% loss`, details: () => ({ packetLoss: 0 }) },
  ];

  const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
  const startOfToday = now - (now % DAY);
  const results: Array<typeof checkResults.$inferInsert> = [];
  const daily: Array<typeof monitorDailyStats.$inferInsert> = [];
  const events: Array<typeof monitorEvents.$inferInsert> = [];

  profiles.forEach((p, index) => {
    const rand = prng(index + 1);
    const monitorId = p.monitor.id as string;
    const interval = Number(p.monitor.intervalSeconds) || 60;
    const perDay = Math.round(86_400 / interval);
    const wobble = (scale = 0.3) => 1 - scale / 2 + rand() * scale;

    // Daily rollups for the days before today (the 90-day uptime bars and SLO windows).
    for (let d = HISTORY_DAYS - 1; d >= 1; d--) {
      const dayStart = startOfToday - d * DAY;
      const outages = (p.outages ?? []).filter((o) => o.daysAgo === d);
      let down = outages.reduce((sum, o) => sum + Math.ceil((o.minutes * 60) / interval), 0);
      if (!outages.length && rand() < 0.03) down = 1;
      const slow = p.slowDays?.includes(d) ? 1.9 : 1;
      const avg = p.latency * slow * wobble(0.2);
      daily.push({ monitorId, day: dayKey(dayStart), total: perDay, up: perDay - down, down, latencySum: avg * perDay, latencyMax: Math.round(avg * (2.5 + rand() * 2)) });
      for (const o of outages) {
        const start = dayStart + o.atHour * HOUR;
        events.push({ monitorId, fromStatus: 'up', toStatus: 'down', message: o.message, createdAt: new Date(start) });
        events.push({ monitorId, fromStatus: 'down', toStatus: 'up', message: p.message(Math.round(p.latency)), createdAt: new Date(start + o.minutes * MINUTE) });
      }
    }
    events.push({ monitorId, fromStatus: 'pending', toStatus: 'up', message: p.message(Math.round(p.latency)), createdAt: new Date(now - HISTORY_DAYS * DAY) });

    // Raw results for the last 24 hours, every 5 minutes (charts, recent checks, 24h uptime).
    const step = Math.max(interval, 300) * 1000;
    const todays = { total: 0, up: 0, latencySum: 0, latencyMax: 0 };
    for (let t = now - DAY + step; t < now - step; t += step) {
      const hour = new Date(t).getUTCHours() + new Date(t).getUTCMinutes() / 60;
      const progress = (t - (now - DAY)) / DAY;
      const drift = p.driftTo ? 1 + (p.driftTo - 1) * Math.max(0, (progress - 0.85) / 0.15) : 1;
      const latency = Math.max(1, Math.round(p.latency * (1 + 0.18 * Math.sin((2 * Math.PI * (hour - 15)) / 24)) * wobble() * drift));
      results.push({
        monitorId,
        locationId: 'local',
        status: 'up',
        latencyMs: latency,
        message: p.message(latency),
        details: p.details?.(latency, rand) ?? null,
        createdAt: new Date(t),
      });
      if (t >= startOfToday) {
        todays.total++;
        todays.up++;
        todays.latencySum += latency;
        todays.latencyMax = Math.max(todays.latencyMax, latency);
      }
    }
    if (todays.total) daily.push({ monitorId, day: dayKey(now), down: 0, ...todays });
  });

  // The nightly backup checks in once a day.
  for (let d = HISTORY_DAYS - 1; d >= 1; d--) {
    daily.push({ monitorId: m.backup.id, day: dayKey(startOfToday - d * DAY), total: 1, up: 1, down: 0, latencySum: 84_000, latencyMax: 84_000 });
  }

  for (let i = 0; i < results.length; i += 500) await ctx.db.insert(checkResults).values(results.slice(i, i + 500));
  for (let i = 0; i < daily.length; i += 500) {
    await ctx.db
      .insert(monitorDailyStats)
      .values(daily.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [monitorDailyStats.monitorId, monitorDailyStats.day],
        set: {
          total: sql`${monitorDailyStats.total} + excluded.total`,
          up: sql`${monitorDailyStats.up} + excluded.up`,
          down: sql`${monitorDailyStats.down} + excluded.down`,
          latencySum: sql`${monitorDailyStats.latencySum} + excluded.latency_sum`,
          latencyMax: sql`greatest(${monitorDailyStats.latencyMax}, excluded.latency_max)`,
        },
      });
  }
  await ctx.db.insert(monitorEvents).values(events);
  const ids = Object.values(m).map((x) => x.id as string);
  await ctx.db.update(monitors).set({ createdAt: new Date(now - HISTORY_DAYS * DAY) }).where(inArray(monitors.id, ids));
  return results.length;
}

// ------------------------------------------------------------------ run

let created: Awaited<ReturnType<typeof seed>>;
try {
  created = await seed();
  await backfill(created.monitors);
} catch (err) {
  console.error(`Could not seed the demo: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

// The Stripe outage in the telemetry and the live incident started 34 minutes before this.
const storyStart = Date.now();
let otlpToken = '';
let observability: { monitors: number; dashboards: number } | null = null;
let llm: LlmTraffic | null = null;
let profiles: DemoProfiles | null = null;
if (process.env.OPSVORN_DEMO_TELEMETRY?.trim() !== '0') {
  try {
    otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
    const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop host telemetry (shop-prod)' })).token;
    // Raw points for a day; older data is served from rollups. Keeps the in-memory database small.
    await setTelemetryRetention(ctx, { metricsRawDays: 1 });
    const feed = createDemoTelemetry({
      ctx,
      app,
      otlpToken,
      datadogToken,
      start: storyStart,
      log: (m) => console.warn(m),
      decorate: (trace) => decorateTrace?.(trace),
    });
    await feed.registerHosts();
    await feed.announceDeploys();
    telemetry = feed;
    // Acme's AI apps (support assistant, ticket triage, docs indexer, sales copilot) export their own OTLP.
    const llmToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme AI apps (OpenTelemetry SDKs)' })).token;
    llm = createLlmTraffic({
      ctx,
      ingest: async <T>(url: string, body: unknown): Promise<T> => {
        const res = await app.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${llmToken}`, 'content-type': 'application/json' },
          payload: JSON.stringify(body),
        });
        if (res.statusCode >= 300) throw new Error(`POST ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
        return (res.body ? JSON.parse(res.body) : {}) as T;
      },
      historyMs: 6 * HOUR,
      log: (m) => console.warn(m),
    });
    if (process.env.OPSVORN_DEMO_PROFILES?.trim() !== '0') {
      // Continuous profilers in three of the shop's pods (Node, Java and Python).
      const profilesToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Continuous profilers (shop-prod)' })).token;
      profiles = createDemoProfiles({
        ctx,
        start: storyStart,
        token: profilesToken,
        post: async (r) => {
          const res = await app.inject({ method: 'POST', url: r.path, headers: r.headers, payload: r.body });
          return { status: res.statusCode, body: res.body };
        },
        log: (m) => console.warn(m),
      });
    }
  } catch (err) {
    console.warn(`Telemetry demo disabled: ${errorMessage(err)}`);
    otlpToken = '';
    llm = null;
    profiles = null;
  }
  if (telemetry) {
    observability = await seedObservability(api).catch((err: unknown) => {
      console.warn(`Could not create the telemetry monitors and dashboards: ${errorMessage(err)}`);
      return null;
    });
  }
}

try {
  const people = {
    ada: { id: created.story.people.ada.id as string, api },
    grace: { id: created.story.people.grace.id as string, api: await signIn('grace@example.com') },
    alan: { id: created.story.people.alan.id as string, api: await signIn('alan@example.com') },
    katherine: { id: created.story.people.katherine.id as string, api: await signIn('katherine@example.com') },
  };
  await seedIncidents({ ctx, ...created.story, people, start: storyStart });
} catch (err) {
  console.error(`Could not seed the demo incidents: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

// Demo data of the other pillars (scripts/demo-<team>.ts); a failing one is skipped.
const person = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
const pillars: SeededPillars = await seedPillars({
  ctx,
  api,
  app,
  baseUrl,
  shopUrl,
  cachePort,
  start: storyStart,
  story: {
    ...created.story,
    people: {
      ada: person(created.story.people.ada),
      grace: person(created.story.people.grace),
      alan: person(created.story.people.alan),
      katherine: person(created.story.people.katherine),
    },
  },
  ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
  log: (message) => console.warn(message),
});
decorateTrace = (trace) => pillars.decorateTrace(trace);
await api('POST', '/search/onboarding/dismiss');

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm demo` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
pillars.start();
let history: Promise<void> = Promise.resolve();
if (telemetry) {
  telemetry.startLive();
  // One backfill at a time; the engine's llm.metrics loop turns the LLM history into llm.* metrics.
  history = telemetry
    .backfill()
    .then((summary) => console.log(`  ${summary}`))
    .catch((err: unknown) => console.warn(`Telemetry backfill failed: ${errorMessage(err)}`))
    .then(async () => {
      if (!llm || stopping) return;
      console.log(`  ${await llm.backfill({ emitMetrics: false })}`);
      llm.startLive();
    })
    .catch((err: unknown) => console.warn(`LLM traffic failed: ${errorMessage(err)}`))
    .then(async () => {
      if (!profiles || stopping) return;
      console.log(`  ${await profiles.backfill()}`);
      profiles.startLive();
    })
    .catch((err: unknown) => console.warn(`Continuous profiles failed: ${errorMessage(err)}`));
}
if (freezeAfter) void history.then(() => new Promise((resolve) => setTimeout(resolve, freezeAfter * MINUTE))).then(freeze);

/** From here on nothing changes and no time passes, neither in this process nor for the database's now(). */
async function freeze() {
  await stopFeeds();
  await opsvorn.engine.stop();
  const at = Date.now();
  await ctx.db.execute(sql.raw(`create function public.now() returns timestamptz language sql stable as $$ select '${new Date(at).toISOString()}'::timestamptz $$`));
  await ctx.db.execute(sql.raw('set search_path = public, pg_catalog'));
  Date.now = () => at;
  globalThis.Date = new Proxy(Date, {
    construct: (target, args: unknown[], self) => Reflect.construct(target, args.length ? args : [at], self) as object,
    apply: () => new Date(at).toString(),
  });
  console.log(`  Frozen at ${at} ${[...localServers].map(([port, name]) => `${port}=${name}`).join(' ')}`);
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn demo is running at ${baseUrl}

  Sign in:      ${DEMO_EMAIL} / ${DEMO_PASSWORD}
  Status page:  ${baseUrl}/status/acme
  Demo target:  ${shopUrl}  (a fake shop; its payments API is failing on purpose)
${
  otlpToken
    ? `
  Telemetry:    the shop's 8 services stream traces, logs and metrics (OTLP + Datadog Agent);
                the last 24 hours are filling in now.${
                  llm
                    ? `
  LLM apps:     a support assistant, ticket triage, a docs indexer and a sales copilot send GenAI
                traces and evaluations (${baseUrl}/llm); 6 hours of history follow the backfill.`
                    : ''
                }${
                  profiles
                    ? `
  Profiles:     web-frontend (Node), order-worker (Java) and search (Python) send continuous profiles,
                and Opsvorn profiles itself; compare versions in ${baseUrl}/profiling (6 hours, after the backfills).`
                    : ''
                }${
                  observability
                    ? `
  Monitors:     ${observability.monitors} metric, APM, log, error-tracking and composite monitors page on-call;
                ${observability.dashboards} dashboards, starting with "Acme Shop overview" (${baseUrl}/dashboards)`
                    : ''
                }
  Send yours:   OTEL_EXPORTER_OTLP_ENDPOINT=${baseUrl}
                OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${otlpToken}"
`
    : ''
}${pillars.lines.length ? `\n${pillars.lines.map((l) => `  ${l}`).join('\n')}\n` : ''}${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop the demo (Ctrl+C).
`);

async function stopFeeds() {
  llm?.stop();
  profiles?.stop();
  await pillars.stop();
  await telemetry?.stop().catch(() => undefined);
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await stopFeeds();
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
