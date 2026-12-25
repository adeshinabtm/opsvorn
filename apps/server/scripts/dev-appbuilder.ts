/**
 * Runs Opsvorn with an in-memory database and the App builder demo data (scripts/demo-appbuilder.ts),
 * for working on and reviewing the App builder pages:
 *
 * - four published apps: the Checkout triage console (alerts, error rate and deploys, offered on
 *   Checkout alerts), the Maintenance scheduler, the On-call override request and the Cost by team
 *   viewer, built from the starter templates,
 * - Alan's request to cover Grace on Platform primary, waiting for an admin's approval, and two
 *   decided requests from last week,
 * - two weeks of usage and run history behind Analytics and Runs, and
 * - what the apps read: open Checkout alerts, two hours of checkout spans with an error spike after
 *   the latest deploy, a day of deploys, schedules, monitors and the cost demo's spend.
 *
 *   PORT=4055 pnpm --filter @opsvorn/server exec tsx scripts/dev-appbuilder.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), grace@example.com (an admin), or
 * alan@example.com and katherine@example.com (responders). Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4055)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { seed as seedAppBuilder } from './demo-appbuilder';
import { seedCost } from './demo-cost';
import type { DemoKit, DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.now();

const port = Number(process.env.PORT?.trim() || 4055);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number, not "${process.env.PORT}"`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the monitored endpoints and webhook sink

/** Serves the monitored endpoints (the payments gateway is failing) and accepts every webhook. */
const sink = http.createServer((req, res) => {
  const json = (status: number, body: string) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();
    req.on('end', () => json(200, '{"ok":true}'));
    return;
  }
  if ((req.url ?? '/').startsWith('/api/payments/health')) json(503, '{"status":"degraded","error":"card processor timeout"}');
  else json(200, '{"status":"ok"}');
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say: dev data must never touch real data.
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
  sink.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
const sessionCookie = (headers: Json) => String(headers['set-cookie'] ?? '').split(';')[0]!;

/** Calls the API as Ada; paths without /api/ get the /api/v1 prefix. */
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

/** The people, teams, schedules, services, monitors and alerts the apps work with (pnpm demo has many more). */
async function createStory(): Promise<DemoKit['story']> {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode >= 400) throw new Error(`setup -> ${setup.statusCode} ${setup.body.slice(0, 300)}`);
  cookie = sessionCookie(setup.headers);
  const me = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: 'admin' | 'responder', timezone: string) => {
    const created = await api('POST', '/users', { name, email, role, timezone, password: PASSWORD });
    return { id: (created.user?.id ?? created.id) as string, name, email };
  };
  const people = {
    ada: { id: (me.user?.id ?? me.id) as string, name: 'Ada Lovelace', email: 'dev@example.com' },
    grace: await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York'),
    alan: await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London'),
    katherine: await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago'),
  };
  const { ada, grace, alan, katherine } = people;
  // New users get an email contact method, but there is no SMTP server here: page them by webhook instead.
  for (const [slug, p] of Object.entries(people)) {
    for (const cm of await api<Json[]>('GET', `/users/${p.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${p.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/${slug}` } });
    await api('POST', `/users/${p.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const team = (name: string, handle: string, color: string, description: string, members: Array<[string, 'admin' | 'member']>) =>
    api('POST', '/teams', { name, handle, color, description, members: members.map(([userId, role]) => ({ userId, role })) });
  await team('Platform', 'platform', 'violet', 'SRE and shared infrastructure.', [
    [ada.id, 'admin'],
    [grace.id, 'admin'],
    [katherine.id, 'member'],
  ]);
  await team('Payments', 'payments', 'emerald', 'Card processing, refunds and payouts.', [
    [katherine.id, 'admin'],
    [grace.id, 'member'],
  ]);
  await team('Checkout', 'checkout', 'sky', 'Storefront, cart and checkout flows.', [[alan.id, 'admin']]);
  await team('Search', 'search', 'amber', 'The search API, indexing and relevance.', [[alan.id, 'admin']]);

  const today = START - (START % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > START) monday -= 7 * DAY;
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
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }, { type: 'channel', id: ops.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }, { type: 'channel', id: ops.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
    ],
  });

  const service = async (name: string, description: string, policy: Json) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const services = {
    checkout: await service('Checkout', 'Cart and order APIs.', paymentsPolicy),
    payments: await service('Payments', 'Card processing and refunds.', paymentsPolicy),
    search: await service('Search', 'Product search API.', platformPolicy),
  };

  const monitor = (name: string, serviceId: string, urlPath: string, severity: string, tags: string[]) =>
    api('POST', '/monitors', { type: 'http', name, intervalSeconds: 30, failureThreshold: 2, serviceId, severity, tags, config: { url: `${sinkUrl}${urlPath}`, expectedStatus: '200-299' } });
  await monitor('Checkout API health', services.checkout, '/api/checkout/health', 'critical', ['checkout', 'prod']);
  await monitor('Cart API', services.checkout, '/api/cart/health', 'high', ['checkout', 'prod']);
  await monitor('Payments gateway', services.payments, '/api/payments/health', 'critical', ['payments', 'prod']);
  await monitor('Search API', services.search, '/api/search/health', 'high', ['search', 'prod']);
  await monitor('Search indexer', services.search, '/api/search/indexer', 'info', ['search', 'staging']);

  for (const [summary, severity, details] of [
    ['Checkout 5xx rate above 2 % for 10 minutes', 'critical', 'POST /api/orders fails with "payment authorization timed out" since the 2.15.0 deploy.'],
    ['Checkout p95 latency above 1.2 s', 'high', 'p95 of POST /api/orders is 1.6 s (threshold 1.2 s).'],
    ['Cart service pods restarting', 'warning', 'cart-7d9f8 restarted 4 times in 15 minutes (OOMKilled).'],
  ] as const) {
    await api('POST', '/alerts', { serviceId: services.checkout, summary, severity, details });
  }
  return { people, services, statusPage: { id: '', component: () => '' }, opsChannelId: ops.id as string };
}

// ------------------------------------------------------------------ checkout telemetry

/** Deterministic noise in [0, 1). */
function noise(n: number, salt: number): number {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(salt + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

const hex = (n: number, salt: number, len: number) => {
  let out = '';
  for (let i = 0; out.length < len; i++) out += Math.floor(noise(n, salt * 31 + i) * 0x100000000).toString(16).padStart(8, '0');
  return out.slice(0, len);
};

const DEPLOYS = [
  { ago: 20 * HOUR, version: '2.14.0', author: 'alan@example.com' },
  { ago: 6 * HOUR + 12 * MINUTE, version: '2.14.1', author: 'alan@example.com' },
  { ago: 26 * MINUTE, version: '2.15.0', author: 'alan@example.com' },
];

/**
 * Two hours of checkout requests (one span stands for five, one a second in the last hour): about
 * 0.6 % fail until the 2.15.0 deploy 26 minutes ago, then about 6 %, mostly placing orders.
 */
async function checkoutTelemetry(): Promise<number> {
  const routes = [
    { name: 'POST /api/orders', weight: 0.35, ms: 420 },
    { name: 'GET /api/cart', weight: 0.4, ms: 90 },
    { name: 'POST /api/cart/items', weight: 0.25, ms: 140 },
  ];
  const latest = START - DEPLOYS[2]!.ago;
  const spans: SpanInput[] = [];
  // Failures are spread evenly (an accumulator, not a coin toss), so the console's 2 min error rate buckets stay readable.
  let owed = 0.5;
  for (let t = START - 2 * HOUR, n = 0; t < START; t += t < START - HOUR ? 4_000 : 1_000, n++) {
    const broken = t >= latest;
    owed += broken ? 0.06 : 0.006;
    const failed = owed >= 1;
    if (failed) owed -= 1;
    const r = noise(n, 1);
    const route = failed && r < 0.8 ? routes[0]! : r < routes[0]!.weight ? routes[0]! : r < routes[0]!.weight + routes[1]!.weight ? routes[1]! : routes[2]!;
    const step = t < START - HOUR ? 4_000 : 1_000;
    const ms = route.ms * (0.5 + noise(n, 3) * (broken ? 2.4 : 1.2)) + (failed ? 900 : 0);
    const version = DEPLOYS.filter((d) => START - d.ago <= t).at(-1)?.version ?? '2.13.4';
    spans.push({
      traceId: hex(n, 4, 32),
      spanId: hex(n, 5, 16),
      service: 'checkout',
      name: route.name,
      kind: 'server',
      startUs: t * 1000 + Math.floor(noise(n, 6) * step * 1000),
      durationUs: Math.round(ms * 1000),
      status: failed ? 'error' : 'ok',
      statusMessage: failed ? 'payment authorization timed out' : null,
      env: 'prod',
      host: `checkout-${1 + (n % 3)}`,
      version,
      attributes: { 'http.method': route.name.split(' ')[0], 'http.route': route.name.split(' ')[1], 'http.status_code': failed ? 502 : 200 },
      resourceAttributes: { 'service.version': version, 'deployment.environment': 'prod' },
      events: [],
      links: [],
    });
  }
  for (let i = 0; i < spans.length; i += 500) await writeSpans(ctx, spans.slice(i, i + 500), { weight: 5 });
  for (const d of DEPLOYS) {
    await writeChangeEvent(ctx, {
      ts: START - d.ago,
      kind: 'deployment',
      title: `Deployed checkout ${d.version} to prod`,
      service: 'checkout',
      env: 'prod',
      version: d.version,
      source: 'argocd',
      author: d.author,
      alertType: 'success',
      aggregationKey: 'deploy:checkout',
    });
  }
  return spans.length;
}

// ------------------------------------------------------------------ run

let pillar: DemoPillar | undefined;
try {
  const started = Date.now();
  const story = await createStory();
  const spans = await checkoutTelemetry();
  const cost = await seedCost({ ctx, api, channelId: story.opsChannelId, log: (m) => console.warn(`  ${m}`) });
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: START,
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  };
  const seeded = Date.now();
  pillar = await seedAppBuilder(kit);
  if (!pillar) throw new Error('the App builder seed wrote nothing (see the messages above)');
  console.log(
    `Seeded the App builder demo data in ${((Date.now() - started) / 1000).toFixed(1)}s (the apps ${((Date.now() - seeded) / 1000).toFixed(1)}s; ${spans} checkout spans, ${cost.days} days of cost)`,
  );
} catch (err) {
  console.error(`Could not seed the App builder demo data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(
    busy
      ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-appbuilder.ts`
      : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
  );
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn App builder dev data is running at ${baseUrl}/app-builder

  Sign in:      dev@example.com / ${PASSWORD}  (Ada Lovelace, the owner); grace@ is an admin,
                alan@ and katherine@ are responders; same password
${(pillar.lines ?? []).map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
