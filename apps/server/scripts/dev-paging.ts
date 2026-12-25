/**
 * Dev server for paging (routing rules, inbound sources, grouping, urgency and support hours, interactive acks,
 * contact verification, the paging canary, delivery receipts, the noise report and hotlines): Opsvorn in memory
 * with a small on-call setup (the people, schedules, policies and services of the demo) and the paging demo data
 * from `demo-paging.ts`: 14 days of paging history plus a few live alerts that are acknowledged and resolved over
 * the next minutes. Pages go to webhooks on a local fake receiver, so nothing leaves the machine.
 *
 *   PORT  port for the UI/API (default 4011)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass (Ada Lovelace, on call this week). Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed as seedPaging } from './demo-paging';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4011);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ a local receiver for pages

const deliveries: Record<string, number> = {};
const receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? '/', 'http://receiver');
  req.resume();
  req.on('end', () => {
    if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
      const name = url.pathname.slice('/hooks/'.length);
      deliveries[name] = (deliveries[name] ?? 0) + 1;
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
  });
});
await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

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
  receiver.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  receiver.close();
  process.exit(1);
}

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

/** The on-call setup of the demo story, in brief: four people paged by webhook, two rotations, two policies. */
async function seedOnCall(): Promise<DemoKit['story']> {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body.slice(0, 300)}`);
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
    // New users get an email contact method, but there is no SMTP server here: page them by webhook instead.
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
  await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy);

  const who = (u: Json) => ({ id: String(u.id), name: String(u.name), email: String(u.email) });
  return {
    people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
    services: { checkout: String(checkout.id), payments: String(payments.id), search: String(search.id) },
    // Paging has no status page in it; the full demo (`pnpm demo`) has one.
    statusPage: { id: '', component: () => '' },
    opsChannelId: String(opsChannel.id),
  };
}

let pillar: DemoPillar | undefined;
const started = Date.now();
console.log('\n  Seeding the on-call setup and 14 days of paging history …');
try {
  const story = await seedOnCall();
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl,
    cachePort: 0,
    start: Date.now(),
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.log(`  ${message}`),
  };
  pillar = await seedPaging(kit);
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  receiver.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (paging dev) is running at ${baseUrl}/routing   (seeded in ${((Date.now() - started) / 1000).toFixed(1)} s)

  Sign in:     ${EMAIL} / ${PASSWORD}  (Ada Lovelace)
  ${(pillar?.lines ?? []).join('\n  ')}
  Pages:       webhooks to ${shopUrl}/hooks/<name> (a local receiver; nothing leaves this machine)
  Live:        a few open alerts are acknowledged and resolved over the next 7 minutes; a staging alert or a CPU blip every 10 minutes
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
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
  receiver.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
