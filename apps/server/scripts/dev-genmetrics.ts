/**
 * Dev server for generated metrics: Opsvorn in memory with the Acme Shop's telemetry (traces, logs
 * and metrics from the demo feed, scripts/demo-telemetry.ts) and its RUM visitors
 * (scripts/rum-demo/traffic.ts), plus the generated metrics of the demo (scripts/demo-genmetrics.ts):
 *
 *   PORT=4064 pnpm --filter @opsvorn/server exec tsx scripts/dev-genmetrics.ts
 *
 *   shop.checkout.errors    logs   failed checkouts by exception (the coupon bug and Stripe timeouts)
 *   shop.payment.latency    spans  Stripe and PayPal latency, with percentiles
 *   shop.orders.value       spans  placed order value by country
 *   shop.rum.lcp            RUM    largest contentful paint by page
 *   shop.checkout.by_order  logs   over its cardinality limit: new order ids fold into "other"
 *
 * Each has a day of history, the live taps count every new log, span and page view, and a monitor
 * pages on shop.checkout.errors. Previews and backfills read the shop's stored telemetry.
 *
 *   PORT  port for the UI/API (default 4064)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { decorateShopTrace, seed as seedGenMetrics } from './demo-genmetrics';
import type { DemoKit } from './demo-kit';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';
import { ShopTraffic } from './rum-demo/traffic';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 86_400_000;

const port = Number(process.env.PORT?.trim() || 4064);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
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

async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

const start = Date.now();
// Assigned inside seed(); the casts keep TypeScript from narrowing them to null out here.
let telemetry = null as DemoTelemetry | null;
let traffic = null as ShopTraffic | null;
let lines: string[] = [];

async function seed() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body.slice(0, 300)}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  const ada = String(me.user?.id ?? me.id);
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${ada}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }

  const schedule = await api('POST', '/schedules', {
    name: 'Checkout on-call',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(start - 2 * DAY).toISOString(), participants: [ada] }],
  });
  const policy = await api('POST', '/escalation-policies', { name: 'Checkout paging', repeat: 1, steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }] });
  const service = async (name: string, description: string) => String((await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id);
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search.');

  // The shop's telemetry: hosts and deploy events now, the 24-hour backfill once Opsvorn listens.
  const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
  const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
  await setTelemetryRetention(ctx, { metricsRawDays: 1 });
  telemetry = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start, log: (m) => console.warn(`  ${m}`), decorate: decorateShopTrace });
  await telemetry.registerHosts();
  await telemetry.announceDeploys();

  const rum = await api<{ clientToken: string }>('POST', '/rum/apps', { name: 'Acme Shop', service: 'shop-web', env: 'prod' });
  traffic = new ShopTraffic(ctx, { token: rum.clientToken, days: 1, rate: 0.6, seed: 20_261_214, log: (m) => console.warn(`  ${m}`) });

  const person = { id: ada, name: 'Ada Lovelace', email: EMAIL };
  const kit: DemoKit = {
    ctx,
    api,
    app,
    baseUrl,
    shopUrl: 'http://127.0.0.1:9',
    cachePort: 9,
    start,
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: { checkout, payments, search },
      statusPage: { id: '', component: () => '' },
      opsChannelId: '',
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (m) => console.warn(`  ${m}`),
  };
  const began = Date.now();
  const pillar = await seedGenMetrics(kit);
  lines = [...(pillar?.lines ?? []), `              seeded in ${((Date.now() - began) / 1000).toFixed(1)}s`];
}

try {
  await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

let stopping = false;
const feed = telemetry as DemoTelemetry | null;
const visitors = traffic as ShopTraffic | null;
if (feed) {
  feed.startLive();
  void feed
    .backfill()
    .then((summary) => console.log(`  ${summary}`))
    .catch((err: unknown) => {
      if (!stopping) console.warn(`Telemetry backfill failed: ${errorMessage(err)}`);
    });
}
if (visitors) {
  void visitors
    .backfill()
    .then(() => {
      if (stopping) return;
      console.log(`  RUM: ${visitors.stats.sessions} shop sessions over the last day, then live`);
      visitors.start();
    })
    .catch((err: unknown) => {
      if (!stopping) console.warn(`RUM backfill failed: ${errorMessage(err)}`);
    });
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (generated metrics dev) is running at ${baseUrl}/generated-metrics

  Sign in:      ${EMAIL} / ${PASSWORD}
${lines.map((l) => `  ${l}`).join('\n')}
  Telemetry:    the shop's last 24 hours of traces, logs and RUM are filling in now, then live
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await visitors?.stop().catch(() => undefined);
  await feed?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
