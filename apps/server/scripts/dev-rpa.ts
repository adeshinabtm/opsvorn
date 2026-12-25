/**
 * Dev server for RPA: Opsvorn in memory with the RPA demo data (scripts/demo-rpa.ts) and the local
 * "Acme back office" its bots drive:
 *
 *   Daily payouts export   browser bot, weekdays 06:00 UTC with a 07:00 SLA; the portal outage that
 *                          paged Grace (retry, SLA alert, rerun) and a self-healed selector
 *   Orders reconciliation  API bot every 4 hours; one mismatch yesterday
 *   Restock low inventory  browser bot with a manager approval; one request is waiting now
 *   Vendor invoice entry   API bot fed by the "Vendor invoices" queue; a new item every 4 minutes
 *
 *   PORT  port for the UI/API (default 4016)
 *
 * Browser bots need Chromium (`pnpm exec playwright install chromium`); without it their schedules
 * stay off. Sign in as dev@example.com / opsvorn-dev-pass (Grace, Alan and Katherine use the same
 * password at grace@, alan@ and katherine@example.com). Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed as seedRpa } from './demo-rpa';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 86_400_000;

const port = Number(process.env.PORT?.trim() || 4016);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

// Webhook channels and pagers deliver here, so notifications have somewhere local to go.
const sink = createServer((req, res) => {
  req.resume();
  req.on('end', () => res.writeHead(204).end());
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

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
  sink.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  if (url === '/auth/setup') cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return (res.body ? res.json() : {}) as T;
}

/** The people, on-call and services of the main demo, in miniature. */
async function world(): Promise<DemoKit['story']> {
  await api('POST', '/auth/setup', { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const ada = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: string, timezone: string) => (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
    [katherine, 'katherine'],
  ] as const) {
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
  const today = Date.now() - (Date.now() % DAY);
  // Grace is on call on even days ago, like the main demo: today and the day of the RPA portal outage.
  const schedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation for the payments team.',
    timezone: 'UTC',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 10 * DAY).toISOString(), participants: [grace.id, katherine.id] }],
  });
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 2,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: schedule.id }, { type: 'channel', id: ops.id }] },
      { delayMinutes: 10, targets: [{ type: 'user', id: ada.id }] },
    ],
  });
  const service = async (name: string, description: string) => String((await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id);
  const user = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
  return {
    people: { ada: user(ada), grace: user(grace), alan: user(alan), katherine: user(katherine) },
    services: { checkout: await service('Checkout', 'Cart and order APIs.'), payments: await service('Payments', 'Card processing and refunds.'), search: await service('Search', 'Product search API.') },
    statusPage: { id: '', component: () => '' },
    opsChannelId: String(ops.id),
  };
}

let pillar: DemoPillar | undefined;
console.log('\n  Seeding the RPA demo …');
try {
  const story = await world();
  pillar = await seedRpa({
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  });
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (RPA dev) is running at ${baseUrl}/rpa

  Sign in:      ${EMAIL} / ${PASSWORD}
${pillar?.lines?.length ? `${pillar.lines.map((l) => `  ${l}`).join('\n')}\n` : '  No RPA demo data (the seed was skipped).\n'}${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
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
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
