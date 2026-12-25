/**
 * Runs Opsvorn with an in-memory database and the Data explorer demo, for working on and reviewing the
 * explorer pages (editor, saved queries, reference tables and views, reports and SQL monitors):
 *
 * - the demo team: Ada Lovelace (owner), Grace Hopper (admin), Alan Turing and Katherine Johnson
 *   (responders), their rotations and escalation policies, and the Storefront, Checkout, Payments,
 *   Search and Infrastructure services, so `oncall_now`, `services` and the SQL monitor's pages work;
 * - five incidents over the last four weeks (one ongoing), for the incident tables;
 * - the explorer demo data from scripts/demo-sql.ts: customers.csv and service_owners.csv, the API
 *   gateway's access logs (90 minutes, then live), shared saved queries, a materialized view, a weekly
 *   report to the ops channel and a SQL monitor that pages Checkout on enterprise checkout 5xx;
 * - in the background once it listens: the demo shop's OpenTelemetry and Datadog Agent telemetry
 *   (24 hours, then live) and the AI apps' LLM calls (2 hours, then live), so every telemetry table
 *   has data. OPSVORN_DEV_TELEMETRY=0 skips them.
 *
 *   PORT=4050 pnpm --filter @opsvorn/server exec tsx scripts/dev-sql.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), or as grace@, alan@ or katherine@example.com.
 * Every password is opsvorn-dev-pass. Pages, notices and reports go to a local sink that accepts them.
 *
 *   PORT  port for the Opsvorn UI/API (default 4050)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { incidents } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { setTelemetryRetention } from '../src/telemetry/retention';
import type { DemoKit } from './demo-kit';
import { seedSqlDemo } from './demo-sql';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';
import { createLlmTraffic, type LlmTraffic } from './llm-traffic';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4050);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const withTelemetry = process.env.OPSVORN_DEV_TELEMETRY?.trim() !== '0';

/** Accepts every page, notice and report delivery. */
const sink = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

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

interface Team {
  story: DemoKit['story'];
  storefront: string;
}

/** The core demo's team, rotations, policies and services (as scripts/demo.ts creates them). */
async function setupTeam(): Promise<Team> {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode >= 400) throw new Error(`setup -> ${setup.statusCode} ${setup.body.slice(0, 300)}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  const ada = (me.user ?? me) as Json;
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
    // New users get an email contact method, but there is no mail server here: page them by webhook.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const now = Date.now();
  const today = now - (now % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > now) monday -= 7 * DAY;
  const platform = await api('POST', '/schedules', {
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
  const paymentsChannel = await api('POST', '/channels', { name: 'Payments webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/payments` } });
  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platform.id }, { type: 'channel', id: ops.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }, { type: 'channel', id: paymentsChannel.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platform.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: ada.id }] },
    ],
  });
  const service = (name: string, description: string, policy: Json) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  const storefront = await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy);

  const who = (u: Json) => ({ id: String(u.id), name: u.name as string, email: u.email as string });
  return {
    story: {
      people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
      services: { checkout: checkout.id, payments: payments.id, search: search.id },
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    storefront: storefront.id,
  };
}

/** Incidents of the last four weeks, backdated so durations and "last 30 days" queries have something to show. */
async function pastIncidents(team: Team): Promise<number> {
  const { services } = team.story;
  const list = [
    { title: 'Product images not loading', severity: 'SEV-4', serviceIds: [team.storefront], ago: 24 * DAY, minutes: 25 },
    { title: 'Refunds stuck in the payments queue', severity: 'SEV-3', serviceIds: [services.payments], ago: 19 * DAY, minutes: 130 },
    { title: 'Checkout latency after the cart deploy', severity: 'SEV-2', serviceIds: [services.checkout], ago: 12 * DAY, minutes: 85 },
    { title: 'Slow search results', severity: 'SEV-3', serviceIds: [services.search], ago: 6 * DAY, minutes: 47 },
    { title: 'Card payments failing for some customers', severity: 'SEV-1', serviceIds: [services.payments, services.checkout], ago: 30 * MINUTE, minutes: null },
  ];
  const now = Date.now();
  for (const i of list) {
    const inc = await api('POST', '/incidents', { title: i.title, severity: i.severity, serviceIds: i.serviceIds, customerImpact: true });
    if (i.minutes !== null) await api('PATCH', `/incidents/${inc.id}`, { state: 'resolved' });
    const createdAt = new Date(now - i.ago);
    await ctx.db
      .update(incidents)
      .set({
        createdAt,
        detectedAt: createdAt,
        updatedAt: new Date(now - i.ago + (i.minutes ?? 0) * MINUTE),
        ...(i.minutes !== null ? { resolvedAt: new Date(now - i.ago + i.minutes * MINUTE) } : {}),
      })
      .where(eq(incidents.id, String(inc.id)));
  }
  return list.length;
}

async function main() {
  const started = Date.now();
  const team = await setupTeam();
  const count = await pastIncidents(team);
  const demo = await seedSqlDemo({
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story: team.story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.log(`  ${message}`),
  });
  console.log(`  Seeded ${demo.queries} saved queries, ${demo.logs} gateway access logs and ${count} incidents in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return demo;
}

/** The demo shop's telemetry and the AI apps' LLM calls, written in the background once Opsvorn listens. */
async function telemetry(stopped: () => boolean): Promise<{ feed: DemoTelemetry; llm: LlmTraffic } | null> {
  try {
    const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
    const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
    const llmToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme AI apps (OpenTelemetry SDKs)' })).token;
    await setTelemetryRetention(ctx, { metricsRawDays: 1 });
    const feed = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start: Date.now(), log: (m) => console.warn(m) });
    await feed.registerHosts();
    await feed.announceDeploys();
    const llm = createLlmTraffic({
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
      historyMs: 2 * HOUR,
      log: (m) => console.warn(m),
    });
    feed.startLive();
    void feed
      .backfill()
      .then((summary) => console.log(`  ${summary}`))
      .catch((err: unknown) => console.warn(`Telemetry backfill failed: ${errorMessage(err)}`))
      .then(async () => {
        if (stopped()) return;
        console.log(`  ${await llm.backfill({ emitMetrics: false })}`);
        llm.startLive();
      })
      .catch((err: unknown) => console.warn(`LLM traffic failed: ${errorMessage(err)}`));
    return { feed, llm };
  } catch (err) {
    console.warn(`Telemetry disabled: ${errorMessage(err)}`);
    return null;
  }
}

async function serve(demo: Awaited<ReturnType<typeof seedSqlDemo>>) {
  try {
    await app.listen({ port, host });
  } catch (err) {
    const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    console.error(
      busy
        ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-sql.ts`
        : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
    );
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(1);
  }
  await opsvorn.start();
  demo.start();

  let stopping = false;
  const background = withTelemetry ? await telemetry(() => stopping) : null;

  const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
  console.log(`
  Opsvorn Data explorer dev data is running at ${baseUrl}

  Sign in:      dev@example.com / ${PASSWORD}  (Ada Lovelace, the owner)
                or grace@ (admin), alan@ or katherine@example.com (responders); same password
  Editor:       ${baseUrl}/explorer  (examples, schema browser, charts, pivots)
  Queries:      ${baseUrl}/explorer/queries  (${demo.queries} shared queries joining telemetry, CSVs and on-call)
  Tables:       ${baseUrl}/explorer/tables  (customers.csv, service_owners.csv, a materialized view)
  Reports:      ${baseUrl}/explorer/reports  (weekly customer latency, delivered once already)
  Monitors:     ${baseUrl}/explorer/monitors  (checkout 5xx by tier, alerting for enterprise)
  Telemetry:    ${withTelemetry ? 'the shop (24 h) and LLM calls (2 h) are being written in the background' : 'only the gateway access logs (OPSVORN_DEV_TELEMETRY=0)'}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    demo.stop();
    background?.llm.stop();
    await background?.feed.stop().catch(() => undefined);
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const demo = await main().catch(async (err: unknown) => {
  console.error(`Could not seed the Data explorer data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
});
await serve(demo);
