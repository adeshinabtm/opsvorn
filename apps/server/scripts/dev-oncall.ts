/**
 * Runs Opsvorn with an in-memory database and a realistic on-call setup, for working on and reviewing
 * the on-call pages (My on-call, schedules, swaps, handoffs, time off, reports and coverage):
 *
 * - the demo team: Ada Lovelace (owner), Grace Hopper (admin, New York), Alan Turing (responder,
 *   London) and Katherine Johnson (responder, Chicago), paged through webhooks,
 * - the demo's "Platform primary" (weekly) and "Payments primary" (daily) rotations, their escalation
 *   policies and services, plus the on-call demo data from scripts/demo-oncall.ts: five weeks of
 *   rotation history, four weeks of pages, handoff reports with notes, a trainee shadowing Payments,
 *   a follow-the-sun database rotation, a covered shift, an open swap request, time off with cover
 *   requests, a company holiday and a coverage gap coming up.
 *
 *   PORT=4012 pnpm --filter @opsvorn/server exec tsx scripts/dev-oncall.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), or as grace@, alan@ or katherine@example.com.
 * Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4012)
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
import type { DemoKit } from './demo-kit';
import { seed as seedOnCall } from './demo-oncall';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4012);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

/** Accepts every page, notice and channel message. */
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

/** The core demo's team, rotations, policies and services (as scripts/demo.ts creates them). */
async function setupTeam(): Promise<DemoKit['story']> {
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
  await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy);

  const who = (u: Json) => ({ id: String(u.id), name: u.name as string, email: u.email as string });
  return {
    people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
    services: { checkout: checkout.id, payments: payments.id, search: search.id },
    statusPage: { id: '', component: () => '' },
    opsChannelId: ops.id,
  };
}

async function main() {
  const started = Date.now();
  const story = await setupTeam();
  const pillar = await seedOnCall({
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story,
    ingestKey: async () => '',
    log: (message) => console.log(`  ${message}`),
  });
  if (!pillar) throw new Error('the on-call demo data was not created (see above)');
  console.log(`  Seeded in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return pillar;
}

async function serve(lines: string[]) {
  try {
    await app.listen({ port, host });
  } catch (err) {
    const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    console.error(
      busy
        ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-oncall.ts`
        : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
    );
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(1);
  }
  await opsvorn.start();

  const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
  console.log(`
  Opsvorn on-call dev data is running at ${baseUrl}

  Sign in:      dev@example.com / ${PASSWORD}  (Ada Lovelace, the owner)
                or grace@ (admin), alan@ or katherine@example.com (responders); same password
  My on-call:   ${baseUrl}/on-call  (a swap request and cover requests are waiting for Ada)
  Schedules:    ${baseUrl}/schedules  (Payments has a trainee shadow layer and a gap coming up)
  Reports:      ${baseUrl}/on-call/reports  (four weeks of pages, burden and fairness)
${lines.map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const pillar = await main().catch(async (err: unknown) => {
  console.error(`Could not seed the on-call data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
});
await serve(pillar.lines ?? []);
