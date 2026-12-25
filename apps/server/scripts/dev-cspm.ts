/**
 * Runs Opsvorn in memory with the cloud security (CSPM) demo data, for working on /cloud-security:
 *
 *   PORT=4038 pnpm --filter @opsvorn/server exec tsx scripts/dev-cspm.ts
 *
 * - four fixture clouds (AWS acme-prod, GCP acme-analytics, Azure acme-corp and the prod-eks
 *   cluster) scanned eight days ago and now by the real collectors and rules over the fake cloud
 *   transport (scripts/demo-cspm.ts);
 * - a month of score history, an accepted risk and a failed IaC gate;
 * - an on-call schedule, an escalation policy and the Checkout, Payments and Search services: the
 *   customer PII bucket that went public pages Checkout.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4038)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { postureBanner, seedPosture } from './demo-cspm';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 86_400_000;

const port = Number(process.env.PORT?.trim() || 4038);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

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
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace(): Promise<string> {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const schedule = await api('POST', '/schedules', {
    name: 'Platform on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Platform paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  for (const [name, description] of [
    ['Checkout', 'Cart and order APIs.'],
    ['Payments', 'Card processing and refunds.'],
    ['Search', 'Product search API.'],
  ]) {
    await api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  }
  return me.id as string;
}

try {
  const userId = await seedWorkspace();
  const summary = await seedPosture(ctx, { userId, log: (m) => console.warn(m) });
  console.log(
    `\n  Seeded in ${summary.ms} ms: ${summary.resources} resources, ${summary.open} open findings (${summary.critical} critical), ` +
      `${summary.fixed} fixed and ${summary.opened} new since the first scan, ${summary.paged.length} paged ` +
      `(${summary.paged.map((p) => `${p.resource} → ${p.service}`).join(', ') || 'none'}), ${summary.muted} muted, ` +
      `compliance ${summary.compliance ? `${summary.compliance.min}–${summary.compliance.max}%` : 'n/a'}, ${summary.trendDays} trend days backfilled.`,
  );
  for (const line of postureBanner(summary)) console.log(`  ${line}`);
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (cloud security dev) is running at ${baseUrl}/cloud-security

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
