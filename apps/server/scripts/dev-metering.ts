/**
 * Runs Opsvorn with an in-memory database and the usage metering demo data (scripts/demo-metering.ts),
 * for working on and reviewing the usage pages (/usage):
 *
 * - hourly usage of every product since the start of last month, per team, service, cost center and
 *   ingest key, priced with a committed rate for hosts and indexed logs,
 * - three budgets: log indexing forecast to go over, the whole bill (fine) and the search team's
 *   logs (over its soft limit after their log volume went up 80%),
 * - ~62k metric series: http.request.duration grew from 2,000 to 48,000 series in six days after a
 *   user_id tag shipped (with the cardinality spike events it raised), large metrics with tags
 *   nobody queries, and 120 metrics nobody has queried for a month,
 * - an ingest key held at a 1,000-series cap that folds a new client's series into an overflow series.
 *
 * The seeded series stay active and the edge collector keeps writing while it runs.
 *
 *   PORT=4046 pnpm --filter @opsvorn/server exec tsx scripts/dev-metering.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), grace@example.com (an admin), or
 * alan@example.com and katherine@example.com (responders). Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4046)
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
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed } from './demo-metering';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const START = Date.now();

const port = Number(process.env.PORT?.trim() || 4046);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ webhook sink

/** Accepts every webhook (budget and cardinality notifications go to the ops channel). */
const sink = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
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

/** The people, services and channel the usage demo refers to (pnpm demo has many more). */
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

  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description })).id as string;
  const services = {
    checkout: await service('Checkout', 'Cart, checkout and order placement'),
    payments: await service('Payments', 'Card payments through the payment gateway'),
    search: await service('Search', 'Product search and autocomplete'),
  };

  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  return { people, services, statusPage: { id: '', component: () => '' }, opsChannelId: ops.id as string };
}

// ------------------------------------------------------------------ run

let pillar: DemoPillar;
try {
  const started = Date.now();
  const story = await createStory();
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
  pillar = (await seed(kit)) ?? {};
  console.log(`Seeded the usage metering demo data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Could not seed the usage metering demo data: ${errorMessage(err)}`);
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
      ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-metering.ts`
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
  Opsvorn usage metering dev data is running at ${baseUrl}/usage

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
  await Promise.resolve(pillar.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
