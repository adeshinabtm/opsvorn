/**
 * Dev server for the AI assistant: Opsvorn in memory with everything the assistant reads, so its
 * answers, investigations and summaries have real data behind them:
 *
 * - the Acme Shop's telemetry from the demo feed (scripts/demo-telemetry.ts): traces, logs,
 *   metrics, hosts and deployment events of eight services. The last 24 hours are backfilled in the
 *   background (newest first), then it streams live. Card payments have been timing out against
 *   Stripe since 34 minutes before startup.
 * - a team of five, two on-call rotations, escalation policies, four services with service
 *   definitions (owners, runbooks) and firing alerts,
 * - the live SEV-2 "Card payments failing for some customers" and two resolved incidents with root
 *   causes, one of them an earlier Stripe degradation (try "Has this happened before?"),
 * - the assistant's demo data (scripts/demo-ai.ts): instructions, team prompts, conversations,
 *   saved documents, an investigation posted to the live incident and an eval run.
 *
 * The assistant's tools read the telemetry stores directly (log search and patterns, spans, APM
 * stats, change events), so this feeds them real data rather than a synthetic query override.
 *
 *   PORT=4029 pnpm --filter @opsvorn/server exec tsx scripts/dev-ai.ts
 *
 *   PORT  port for the UI/API (default 4029)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass (Ada, the owner). grace@example.com is an admin,
 * katherine@ and alan@ are responders and mary@ is a viewer (same password): the assistant only
 * does what the signed-in user may do. It runs on its built-in offline model; connect a real one in
 * /assistant/settings. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { incidents, incidentTimeline, incidentUpdates } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { seedAssistant } from './demo-ai';
import type { DemoPillar } from './demo-kit';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4029);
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

/** Moves an incident (and everything on its timeline) back in time, as if it had happened then. */
async function backdate(id: string, at: { created: number; acknowledged: number; stabilized: number; resolved: number }) {
  const shift = Date.now() - at.created - 2 * MINUTE;
  const moved = sql`- make_interval(secs => ${shift / 1000})`;
  await ctx.db
    .update(incidentTimeline)
    .set({ createdAt: sql`${incidentTimeline.createdAt} ${moved}`, updatedAt: sql`${incidentTimeline.updatedAt} ${moved}` })
    .where(eq(incidentTimeline.incidentId, id));
  await ctx.db.update(incidentUpdates).set({ createdAt: sql`${incidentUpdates.createdAt} ${moved}` }).where(eq(incidentUpdates.incidentId, id));
  await ctx.db
    .update(incidents)
    .set({
      createdAt: new Date(at.created),
      detectedAt: new Date(at.created),
      impactStartedAt: new Date(at.created - 4 * MINUTE),
      acknowledgedAt: new Date(at.acknowledged),
      stabilizedAt: new Date(at.stabilized),
      impactEndedAt: new Date(at.stabilized),
      resolvedAt: new Date(at.resolved),
      updatedAt: new Date(at.resolved),
    })
    .where(eq(incidents.id, id));
}

// Assigned inside seed(); the casts keep TypeScript from narrowing them to null out here.
let telemetry = null as DemoTelemetry | null;
let assistant = null as DemoPillar | null;
const start = Date.now();

async function seed() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body.slice(0, 300)}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  const ada = String(me.user?.id ?? me.id);

  // --- team and paging (no SMTP here, so nobody keeps an email contact method) ----------------
  const person = async (name: string, email: string, role: string, timezone: string) =>
    String((await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user.id);
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  await person('Mary Jackson', 'mary@example.com', 'viewer', 'America/New_York');
  for (const user of [ada, grace, katherine, alan]) {
    for (const cm of await api<Json[]>('GET', `/users/${user}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
  }

  const today = start - (start % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > start) monday -= 7 * DAY;
  const platformSchedule = await api('POST', '/schedules', {
    name: 'Platform primary',
    description: 'Weekly rotation, hands off Mondays at 09:00 UTC.',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(monday).toISOString(), participants: [ada, alan, grace] }],
  });
  const paymentsSchedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation for the payments team.',
    timezone: 'America/Chicago',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 3 * DAY).toISOString(), participants: [katherine, grace] }],
  });
  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: ada }] },
    ],
  });

  const service = async (name: string, description: string, policy: Json) =>
    String((await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id);
  const storefront = await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing (Stripe, Adyen as backup) and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);

  // Telemetry service name -> owner, on-call service and runbook (what "who owns payments?" reads).
  const definitions: Array<[string, string, string, string, string]> = [
    ['payments', 'Payments API', 'Payments', payments, 'critical'],
    ['checkout', 'Checkout API', 'Payments', checkout, 'critical'],
    ['search', 'Search API', 'Discovery', search, 'high'],
    ['frontend', 'Storefront', 'Web', storefront, 'high'],
  ];
  for (const [svc, displayName, team, oncallServiceId, tier] of definitions) {
    await api('POST', '/service-definitions', {
      service: svc,
      displayName,
      team,
      tier,
      oncallServiceId,
      runbookUrl: `https://runbooks.example.com/${svc}`,
      repoUrl: `https://github.com/acme/${svc === 'frontend' ? 'web-frontend' : svc}`,
      chatChannel: `#${svc}-oncall`,
    });
  }

  // --- telemetry: hosts and deploy events now, the 24-hour backfill once Opsvorn listens --------------
  try {
    const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
    const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
    await setTelemetryRetention(ctx, { metricsRawDays: 1 });
    const feed = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start, log: (m) => console.warn(m) });
    await feed.registerHosts();
    await feed.announceDeploys();
    telemetry = feed;
  } catch (err) {
    console.warn(`Telemetry feed disabled: ${errorMessage(err)}`);
  }

  // --- alerts ---------------------------------------------------------------------------------
  const alert = async (serviceId: string, severity: string, summary: string, details: string, dedupKey: string) =>
    Number((await api('POST', '/alerts', { serviceId, severity, summary, details, dedupKey })).id);
  const searchAlert = await alert(search, 'warning', 'Search p95 latency above 800 ms', 'p95:trace.http.server.duration{service:search} > 800 ms for 10 minutes.', 'search-p95');
  await api('POST', `/alerts/${searchAlert}/resolve`, {});
  const paymentsAlert = await alert(
    payments,
    'critical',
    'Payments API error rate above 20%',
    'Error rate of POST /api/payments is 31% over the last 5 minutes (threshold 20%). Most errors: "Post https://api.stripe.com/v1/charges: context deadline exceeded".',
    'payments-error-rate',
  );
  const checkoutAlert = await alert(checkout, 'high', 'Checkout p95 latency above 2 s', 'p95 of POST /api/checkout is 3.4 s over the last 10 minutes (threshold 2 s).', 'checkout-p95');
  await api('POST', `/alerts/${checkoutAlert}/ack`, {});

  // --- incidents: two resolved ones (backdated), then the live one -------------------------------
  const pastStripe = await api('POST', '/incidents', {
    title: 'Card payments declined during a Stripe API degradation',
    severity: 'SEV-2',
    serviceIds: [payments, checkout],
    tags: ['team:payments', 'vendor:stripe'],
    commanderId: katherine,
    customerImpact: true,
    summary: 'About 20% of card payments failed for 47 minutes while Stripe returned timeouts and 503s in us-east-1.',
  });
  await api('PATCH', `/incidents/${pastStripe.id}`, {
    state: 'resolved',
    rootCause:
      'Stripe API degradation in us-east-1 (Stripe incident #8841): charges timed out after 10 s and the payments client retried each one for up to 30 s, so checkout requests piled up. Mitigated by failing over to Adyen with the payments.failover feature flag 31 minutes in; follow-ups cut the Stripe client timeout to 3 s and added a timeout-rate alert.',
  });
  const t1 = start - 23 * DAY + 2 * HOUR;
  await backdate(pastStripe.id, { created: t1, acknowledged: t1 + 3 * MINUTE, stabilized: t1 + 43 * MINUTE, resolved: t1 + 58 * MINUTE });

  const pastSearch = await api('POST', '/incidents', {
    title: 'Slow search results',
    severity: 'SEV-3',
    serviceIds: [search],
    tags: ['team:discovery'],
    commanderId: grace,
    customerImpact: true,
    summary: 'Category pages and search took 4 to 9 seconds for about 90 minutes.',
  });
  await api('PATCH', `/incidents/${pastSearch.id}`, {
    state: 'resolved',
    rootCause: 'Migration 0042 dropped products_category_updated_idx, so category queries fell back to sequential scans. Recreated the index concurrently.',
  });
  const t2 = start - 6 * DAY - 5 * HOUR;
  await backdate(pastSearch.id, { created: t2, acknowledged: t2 + 6 * MINUTE, stabilized: t2 + 84 * MINUTE, resolved: t2 + 95 * MINUTE });

  const live = await api('POST', '/incidents', {
    title: 'Card payments failing for some customers',
    severity: 'SEV-2',
    serviceIds: [payments, checkout],
    tags: ['team:payments', 'vendor:stripe'],
    commanderId: ada,
    customerImpact: true,
    impactStartedAt: new Date(start - 34 * MINUTE).toISOString(),
    detectedAt: new Date(start - 29 * MINUTE).toISOString(),
    summary: 'Card payments time out for roughly a third of customers. Stripe calls hit the 10 s deadline; PayPal and saved wallets still work.',
    alertIds: [paymentsAlert, checkoutAlert],
  });
  await api('POST', `/incidents/${live.id}/timeline`, { body: 'Stripe status page shows "Elevated API errors" in us-east-1. Holding the Adyen failover until we see the error rate trend.' });

  assistant = await seedAssistant({ ctx, api, baseUrl, start, log: (m) => console.warn(m) });
  return { liveKey: String(live.key ?? '') };
}

let seeded: Awaited<ReturnType<typeof seed>>;
try {
  seeded = await seed();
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
assistant?.start?.();

let stopping = false;
if (telemetry) {
  const feed: DemoTelemetry = telemetry;
  feed.startLive();
  void feed
    .backfill()
    .then((summary) => console.log(`  ${summary}`))
    .catch((err: unknown) => {
      if (!stopping) console.warn(`Telemetry backfill failed: ${errorMessage(err)}`);
    });
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (AI assistant dev) is running at ${baseUrl}/assistant

  Sign in:      ${EMAIL} / ${PASSWORD}  (grace@ admin, katherine@ and alan@ responders, mary@ viewer)
  Live:         ${seeded.liveKey ? `${seeded.liveKey} ` : ''}"Card payments failing for some customers" (${baseUrl}/incidents/${seeded.liveKey})
  Telemetry:    ${telemetry ? 'the last 24 hours are filling in now (newest first), then live' : 'off'}
${(assistant?.lines ?? []).map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await assistant?.stop?.();
  await telemetry?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
