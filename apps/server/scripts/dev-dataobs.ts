/**
 * Runs Opsvorn in memory with the data observability demo (the Acme analytics stack), for working on
 * /data-observability:
 *
 *   PORT=4037 pnpm --filter @opsvorn/server exec tsx scripts/dev-dataobs.ts
 *
 * - 14 days of OpenLineage runs from Airflow, dbt, Spark, Dagster and Flink. Today's daily_orders_etl
 *   failed: the shop team dropped orders.discount_code and dbt's stg_orders still selects it;
 * - monitors for failed, late and slow jobs, freshness, volume, breaking schema changes, dbt tests and
 *   null rates;
 * - "Acme warehouse": an in-process PGlite behind a local Postgres wire listener (127.0.0.1), with
 *   five checks and two weeks of check history. The schema snapshot and the checks run on the first
 *   engine ticks; "No unflagged negative orders" fails and pages;
 * - an on-call schedule, an escalation policy and services, so failures page someone. Pages and
 *   channel notifications go to a local webhook sink and are printed here.
 *
 * The same data is part of `pnpm demo` (scripts/demo-dataobs.ts).
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4037)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seed } from './demo-dataobs';
import type { DemoKit, DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 24 * 60 * 60 * 1000;

const port = Number(process.env.PORT?.trim() || 4037);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ webhook sink

/** Receives the pages and channel notifications and prints them. */
const sink = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8').replace(/\s+/g, ' ').trim();
    if (body) console.log(`[webhook ${req.url ?? '/'}] ${body.length > 400 ? `${body.slice(0, 400)}…` : body}`);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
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
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace(): Promise<DemoKit> {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: page through the webhook sink instead of email.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const pager = await api('POST', `/users/${me.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/pager` } });
  await api('POST', `/users/${me.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });

  const schedule = await api('POST', '/schedules', {
    name: 'Data platform on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Data platform paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  await service('Infrastructure', 'Warehouse, pipelines and shared data platform.');
  const services = {
    payments: await service('Payments', 'Card processing and refunds.'),
    checkout: await service('Checkout', 'Cart and order APIs.'),
    search: await service('Search', 'Product search.'),
  };
  const channel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/ops` } });

  const person = { id: me.id as string, name: 'Dev Owner', email: EMAIL };
  return {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services,
      statusPage: { id: '', component: () => '' },
      opsChannelId: channel.id,
    },
    ingestKey: () => Promise.reject(new Error('Ingest keys are not part of the data observability dev script')),
    log: (message) => console.warn(message),
  };
}

// ------------------------------------------------------------------ run

let pillar: DemoPillar | undefined;
try {
  const kit = await seedWorkspace();
  const started = Date.now();
  pillar = await seed(kit);
  console.log(`Seeded the data observability demo in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (data observability dev) is running at ${baseUrl}/data-observability

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  ${(pillar?.lines ?? []).join('\n  ')}

  Expected: Pipeline failed (daily_orders_etl), Run much slower than usual (recommendations_training),
  fct_orders is stale, Breaking schema change (acme.raw.orders) and dbt test failures (stg_orders)
  alerting; daily_orders_etl is late, Orders volume anomaly and Null customer ids OK. Within a minute
  the warehouse snapshot runs and the checks run: "No unflagged negative orders" fails and pages.
  Pages and notifications are printed below as [webhook …] lines.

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
