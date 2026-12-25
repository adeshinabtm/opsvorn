/**
 * Dev server for Notebooks: Opsvorn in memory with the demo's story and its notebooks
 * (scripts/demo-notebooks.ts), for working on and reviewing the notebook pages:
 *
 * - Ada, Grace, Alan and Katherine, their rotations and escalation policies, the shop's services,
 *   HTTP monitors against a small fake shop (its payments API is failing on purpose), the public
 *   status page and the SLOs,
 * - the shop's telemetry feed (OTLP traces, logs and metrics, Datadog Agent host metrics and
 *   deploy events; the last 24 hours fill in after startup) with the demo's telemetry monitors and
 *   dashboards, so live notebook cells have data,
 * - the demo incidents: last week's "Slow search results" and the live Stripe incident, and
 * - the notebooks: Grace's search postmortem (five versions, snapshots, comments, a public link),
 *   Katherine's live Stripe investigation started from the team's "Payment processor outage"
 *   template, the weekly Checkout review with its Monday report, and Alan's on-call handoff.
 *
 *   PORT=4021 pnpm --filter @opsvorn/server exec tsx scripts/dev-notebooks.ts
 *
 *   PORT                   port for the Opsvorn UI/API (default 4021)
 *   HOST                   interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *   OPSVORN_DEV_TELEMETRY=0  skip the telemetry feed (faster start; live graphs stay empty, snapshots still show)
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), or as grace@, alan@ or katherine@example.com.
 * Every password is opsvorn-dev-pass. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { setTelemetryRetention } from '../src/telemetry/retention';
import type { DemoPillar } from './demo-kit';
import { seedIncidents } from './demo-incidents';
import { seed as seedNotebooks } from './demo-notebooks';
import { type DemoApi, seedObservability } from './demo-observability';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4021);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const TELEMETRY = process.env.OPSVORN_DEV_TELEMETRY?.trim() !== '0';

// ------------------------------------------------------------------ the fake shop

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const signedIn = /^Bearer demo-/.test(req.headers.authorization ?? '');
  // Pages and channel notifications are delivered here.
  if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
    await readBody(req);
    res.writeHead(204).end();
    return;
  }
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /':
      await sleep(between(60, 140));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme Shop</title></head><body><h1>Acme Shop</h1></body></html>');
      return;
    case 'GET /api/health':
      await sleep(between(35, 90));
      return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
    case 'GET /api/search':
      await sleep(between(460, 640));
      return json(200, { query: url.searchParams.get('q'), results: 24 });
    case 'GET /api/payments/health':
      // The card processor is having a bad day: the live Stripe incident.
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

/** The shop's telemetry feed (null until set up, or with OPSVORN_DEV_TELEMETRY=0). */
let telemetry: DemoTelemetry | null = null;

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
  socket.on('error', () => {});
  socket.end('+PONG\r\n');
});
await new Promise<void>((resolve) => cacheServer.listen(0, '127.0.0.1', resolve));
const cachePort = (cacheServer.address() as AddressInfo).port;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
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

async function signIn(email: string): Promise<DemoApi> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
  if (res.statusCode !== 200) throw new Error(`sign-in as ${email} failed: ${res.body.slice(0, 300)}`);
  const session = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return <T = Json>(method: string, url: string, body?: unknown) => api<T>(method, url, body, session);
}

/** The demo's workspace (scripts/demo.ts), without its browser and external monitors and its 90 days of check history. */
async function seedWorkspace() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');

  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
    [katherine, 'katherine'],
  ] as const) {
    // No SMTP server here: page everyone by webhook instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const DAY = 86_400_000;
  const now = Date.now();
  const today = now - (now % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * 3_600_000;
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
  // The telemetry monitors (demo-observability.ts) are created for these six services.
  await service('AI assistants', 'Support assistant, ticket triage, sales copilot and docs indexer (LLM apps).', platformPolicy);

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
            assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'confirmed' }],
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
  };

  const page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    components: [
      { name: 'Storefront', description: 'Website and sign-in', monitorIds: [m.storefront.id, m.cache.id] },
      { name: 'Checkout', description: 'Cart and orders', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id] },
      { name: 'Search', monitorIds: [m.search.id] },
      { name: 'Payments', description: 'Card payments', monitorIds: [m.payments.id] },
    ],
  });
  const componentId = (name: string) => (page.components as Json[]).find((c) => c.name === name)!.id as string;

  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id], target: 99.9, windowDays: 30, serviceId: checkout.id });
  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [m.storefront.id], target: 99.5, windowDays: 30, serviceId: storefront.id });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [m.payments.id], target: 99.95, windowDays: 30, serviceId: payments.id, burnAlert: true });

  return {
    people: { ada, grace, alan, katherine },
    statusPage: { id: page.id as string, component: componentId },
    services: { checkout: checkout.id as string, payments: payments.id as string, search: search.id as string },
    monitors: { payments: m.payments.id as string, checkoutApi: m.checkoutApi.id as string, search: m.search.id as string },
    opsChannelId: opsChannel.id as string,
  };
}

// ------------------------------------------------------------------ run

async function fail(what: string, err: unknown): Promise<never> {
  console.error(`${what}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(1);
}

console.log('\n  Seeding the Notebooks dev workspace …');
const story = await seedWorkspace().catch((err: unknown) => fail('Could not seed the workspace', err));

// The live Stripe incident started 34 minutes before this (see demo-incidents.ts and demo-shop.ts).
const start = Date.now();
let observability: { monitors: number; dashboards: number } | null = null;
if (TELEMETRY) {
  try {
    const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
    const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
    // Raw points for a day; older data is served from rollups. Keeps the in-memory database small.
    await setTelemetryRetention(ctx, { metricsRawDays: 1 });
    const feed = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start, log: (m) => console.warn(m) });
    await feed.registerHosts();
    await feed.announceDeploys();
    telemetry = feed;
  } catch (err) {
    console.warn(`Telemetry disabled: ${errorMessage(err)}`);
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
    ada: { id: String(story.people.ada.id), api },
    grace: { id: String(story.people.grace.id), api: await signIn('grace@example.com') },
    alan: { id: String(story.people.alan.id), api: await signIn('alan@example.com') },
    katherine: { id: String(story.people.katherine.id), api: await signIn('katherine@example.com') },
  };
  await seedIncidents({ ctx, ...story, people, start });
} catch (err) {
  await fail('Could not seed the incidents', err);
}

const person = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
let notebooks: DemoPillar | undefined;
try {
  notebooks = await seedNotebooks({
    ctx,
    api,
    baseUrl,
    shopUrl,
    cachePort,
    start,
    story: {
      people: { ada: person(story.people.ada), grace: person(story.people.grace), alan: person(story.people.alan), katherine: person(story.people.katherine) },
      services: story.services,
      statusPage: story.statusPage,
      opsChannelId: story.opsChannelId,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  });
} catch (err) {
  await fail('Could not seed the notebooks', err);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  await fail(`Could not listen on ${host}:${port}`, busy ? new Error(`port ${port} is already in use; try another PORT`) : err);
}
await opsvorn.start();
notebooks?.start?.();
let stopping = false;
if (telemetry) {
  telemetry.startLive();
  void telemetry
    .backfill()
    .then((summary) => console.log(`  ${summary}`))
    .catch((err: unknown) => {
      if (!stopping) console.warn(`Telemetry backfill failed: ${errorMessage(err)}`);
    });
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const lines = notebooks?.lines ?? [];
console.log(`
  Opsvorn (Notebooks dev) is running at ${baseUrl}/notebooks

  Sign in:      ${EMAIL} / ${PASSWORD}  (Ada Lovelace; grace@, alan@ and katherine@example.com too)
${lines.map((l) => `  ${l}`).join('\n')}
  Telemetry:    ${
    telemetry
      ? `the shop's services stream traces, logs and metrics; the last 24 hours are filling in now.${
          observability ? `\n                ${observability.monitors} telemetry monitors and ${observability.dashboards} dashboards.` : ''
        }`
      : 'off (OPSVORN_DEV_TELEMETRY=0): live cells stay empty, snapshots still show.'
  }
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await notebooks?.stop?.();
  await telemetry?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
