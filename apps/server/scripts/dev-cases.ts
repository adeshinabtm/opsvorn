/**
 * Runs Opsvorn with an in-memory database and the case management demo data, for working on and
 * reviewing the case pages:
 *
 * - Ada (the owner), Grace, Alan and Katherine, paged by webhook, with the demo's services, monitors
 *   against a small fake shop (its payments API is failing), the public status page and three alerts,
 * - the demo incidents (scripts/demo-incidents.ts): last week's slow search incident and the live
 *   card payments SEV-2, and
 * - the case data of scripts/demo-cases.ts: three projects with rules, SLAs, saved views and
 *   templates, 34 cases with a month of history, and Jira, ServiceNow, Slack and Teams connections
 *   that talk to local stand-ins (the banner links to their pages).
 *
 *   PORT=4023 pnpm --filter @opsvorn/server exec tsx scripts/dev-cases.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), or as grace@, alan@ or katherine@example.com.
 * Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4023)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Case pages run no telemetry queries, so no synthetic telemetry is installed. Nothing is written to
 * disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { alertLogs, alerts, notifications } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { seed as seedCases } from './demo-cases';
import { seedIncidents } from './demo-incidents';
import type { DemoPillar } from './demo-kit';
import type { DemoApi } from './demo-observability';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4023);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the fake shop and webhook sink

/** Serves the monitored endpoints (card payments are failing) and accepts every webhook and page. */
const shop = http.createServer((req, res) => {
  const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();
    req.on('end', () => json(200, { ok: true }));
    return;
  }
  const url = req.url ?? '/';
  if (url.startsWith('/api/payments/health')) json(503, { status: 'degraded', error: 'card processor timeout' });
  else if (url.startsWith('/api/')) json(200, { status: 'ok' });
  else res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Acme Shop</title><h1>Acme Shop</h1>');
});
await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;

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
  shop.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

const sessionOf = (headers: Json) => String(headers['set-cookie'] ?? '').split(';')[0]!;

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

let ownerSession = '';
const api: DemoApi = <T = Json>(method: string, url: string, body?: unknown) => call<T>(ownerSession, method, url, body);

/** An API client signed in as another person, so their notes and acknowledgements are theirs. */
async function signIn(email: string): Promise<DemoApi> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
  if (res.statusCode !== 200) throw new Error(`sign-in as ${email} failed: ${res.body.slice(0, 300)}`);
  const session = sessionOf(res.headers);
  return <T = Json>(method: string, url: string, body?: unknown) => call<T>(session, method, url, body);
}

// ------------------------------------------------------------------ the demo's core story

async function story() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body.slice(0, 300)}`);
  ownerSession = sessionOf(setup.headers);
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
    // There is no SMTP server here: page everyone by webhook instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const now = Date.now();
  const schedule = await api('POST', '/schedules', {
    name: 'Platform primary',
    description: 'Weekly rotation.',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(now - 2 * DAY).toISOString(), participants: [ada.id, alan.id, grace.id] }],
  });
  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 1,
    steps: [{ delayMinutes: 10, targets: [{ type: 'schedule', id: schedule.id }, { type: 'channel', id: opsChannel.id }] }],
  });
  const service = (name: string, description: string) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  const storefront = await service('Storefront', 'Public website and sign-in.');
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search API.');
  const infra = await service('Infrastructure', 'Databases, caches and scheduled jobs.');

  const monitor = (body: Json) => api('POST', '/monitors', body);
  const m = {
    storefront: await monitor({ type: 'http', name: 'Storefront home page', intervalSeconds: 60, serviceId: storefront.id, severity: 'high', config: { url: `${shopUrl}/`, keyword: 'Acme Shop' } }),
    checkoutApi: await monitor({ type: 'http', name: 'Checkout API health', intervalSeconds: 60, serviceId: checkout.id, severity: 'critical', config: { url: `${shopUrl}/api/health` } }),
    search: await monitor({ type: 'http', name: 'Search API', intervalSeconds: 60, serviceId: search.id, severity: 'warning', config: { url: `${shopUrl}/api/search?q=boots` } }),
    payments: await monitor({
      type: 'http',
      name: 'Payments gateway',
      intervalSeconds: 30,
      failureThreshold: 2,
      serviceId: payments.id,
      severity: 'critical',
      config: { url: `${shopUrl}/api/payments/health`, expectedStatus: '200-299' },
    }),
  };
  const page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    components: [
      { name: 'Storefront', description: 'Website and sign-in', monitorIds: [m.storefront.id] },
      { name: 'Checkout', description: 'Cart and orders', monitorIds: [m.checkoutApi.id] },
      { name: 'Search', monitorIds: [m.search.id] },
      { name: 'Payments', description: 'Card payments', monitorIds: [m.payments.id] },
    ],
  });
  const component = (name: string) => (page.components as Json[]).find((c) => c.name === name)!.id as string;

  // The same three alerts as the demo, backdated so their timelines read like real ones.
  const backdate = async (id: number, t: { created: number; acknowledged?: number; resolved?: number }) => {
    const at = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms));
    await ctx.db
      .update(alerts)
      .set({ createdAt: at(t.created), lastEventAt: at(t.created), updatedAt: at(t.resolved ?? t.acknowledged ?? t.created), acknowledgedAt: at(t.acknowledged), resolvedAt: at(t.resolved) })
      .where(eq(alerts.id, id));
    const logs = await ctx.db.select({ id: alertLogs.id, event: alertLogs.event }).from(alertLogs).where(eq(alertLogs.alertId, id)).orderBy(asc(alertLogs.id));
    for (const [i, log] of logs.entries()) {
      const when =
        log.event === 'acknowledged' ? t.acknowledged : log.event === 'resolved' ? t.resolved : log.event === 'note' ? (t.acknowledged ?? t.created) + 2 * MINUTE : t.created + i * 1000;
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
  await backdate(disk.id, { created: now - 52 * MINUTE, acknowledged: now - 47 * MINUTE });

  await enqueue({ event_action: 'trigger', dedup_key: 'cpu-search-3', payload: { summary: 'CPU throttling on search-3', severity: 'warning', source: 'search-3' } });
  const cpu = await findAlert('search-3');
  await api('POST', `/alerts/${cpu.id}/ack`);
  await enqueue({ event_action: 'resolve', dedup_key: 'cpu-search-3' });
  const cpuAt = now - 26 * HOUR;
  await backdate(cpu.id, { created: cpuAt, acknowledged: cpuAt + 3 * MINUTE, resolved: cpuAt + 18 * MINUTE });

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
  await backdate((await findAlert('5xx')).id, { created: firedAt, resolved: firedAt + 22 * MINUTE });

  return {
    people: { ada, grace, alan, katherine },
    statusPage: { id: page.id as string, component },
    services: { checkout: checkout.id as string, payments: payments.id as string, search: search.id as string },
    monitors: { payments: m.payments.id as string, checkoutApi: m.checkoutApi.id as string, search: m.search.id as string },
    opsChannelId: opsChannel.id as string,
  };
}

// The live incident (and the Stripe outage behind it) started 34 minutes before this.
const start = Date.now();
let pillar: DemoPillar | undefined;
try {
  const core = await story();
  const signedIn = {
    ada: { id: String(core.people.ada.id), api },
    grace: { id: String(core.people.grace.id), api: await signIn('grace@example.com') },
    alan: { id: String(core.people.alan.id), api: await signIn('alan@example.com') },
    katherine: { id: String(core.people.katherine.id), api: await signIn('katherine@example.com') },
  };
  await seedIncidents({ ctx, ...core, people: signedIn, start });
  const person = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
  pillar = await seedCases({
    ctx,
    api,
    baseUrl,
    shopUrl,
    cachePort: 0,
    start,
    story: {
      ...core,
      people: { ada: person(core.people.ada), grace: person(core.people.grace), alan: person(core.people.alan), katherine: person(core.people.katherine) },
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  });
} catch (err) {
  console.error(`Could not seed the dev data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shop.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  shop.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (cases) is running at ${baseUrl}/cases

  Sign in:      ${EMAIL} / ${PASSWORD} (Ada Lovelace, the owner)
                grace@, alan@ or katherine@example.com with the same password
${pillar?.lines?.length ? `${pillar.lines.map((l) => `  ${l}`).join('\n')}\n` : ''}${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  shop.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
