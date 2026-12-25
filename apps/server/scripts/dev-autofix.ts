/**
 * Runs Opsvorn with an in-memory database and the autofix demo data (scripts/demo-autofix.ts), for
 * working on and reviewing the autofix pages:
 *
 * - a fake GitHub on 127.0.0.1 with three Acme repositories (acme/checkout-api, acme/shop-backend and
 *   acme/deploy) and a demo connection to it, so every pull request, commit, file and check link opens,
 * - a checkout TypeError fixed two days ago: evidence, root cause, null guard, approval, draft pull
 *   request, CI and merge,
 * - database monitoring's missing index on orders, fixed with a Flyway migration whose draft pull
 *   request is open with the integration tests still running (it opens once the database history
 *   backfill is in, about a minute after start, and its CI passes a few minutes later), and
 * - the checkout rightsizing recommendation, a manifest patch awaiting approval: approve it to watch
 *   the draft pull request open.
 *
 *   PORT=4081 pnpm --filter @opsvorn/server exec tsx scripts/dev-autofix.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), grace@example.com (an admin), or
 * alan@example.com and katherine@example.com (responders). Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4081)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * No model is needed: the offline fixers write every patch. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seed as seedAutofix } from './demo-autofix';
import { seedDbm } from './demo-dbm';
import type { DemoKit, DemoPillar } from './demo-kit';
import { describeRightsizingSeed, seedRightsizing, type RightsizingSeedResult } from './demo-rightsizing';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
/** When the story starts: the payments gateway has been failing for the 34 minutes before it. */
const START = Date.now();

const port = Number(process.env.PORT?.trim() || 4081);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ webhook sink

/** Accepts every webhook (the ops channel). */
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

/** The people, services and channel the fix sessions refer to (pnpm demo has many more). */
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

const pillars: DemoPillar[] = [];
let rightsizing: RightsizingSeedResult | null = null;
const lines: string[] = [];
const stopPillars = async () => {
  for (const p of [...pillars].reverse()) await Promise.resolve(p.stop?.()).catch(() => undefined);
  rightsizing?.restore();
};

try {
  const started = Date.now();
  const story = await createStory();
  const log = (message: string) => console.warn(message);
  const kit: DemoKit = {
    ctx,
    api,
    app,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: START,
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log,
  };
  // Database monitoring recommends the orders index and rightsizing the checkout resize; autofix fixes both.
  const dbm = await seedDbm({ ctx, start: START, services: story.services, opsChannelId: story.opsChannelId, hours: 4, local: false, log });
  pillars.push(dbm);
  const ada = story.people.ada;
  rightsizing = await seedRightsizing({ ctx, userId: ada.id, userName: ada.name ?? 'Ada', channelIds: [story.opsChannelId], log });
  const [first, second] = describeRightsizingSeed(rightsizing, `${baseUrl}/optimization`);
  const autofix = await seedAutofix(kit);
  if (autofix) pillars.push(autofix);
  lines.push(...(autofix?.lines ?? []), ...(dbm.lines ?? []), `Rightsizing:  ${first}`, `              ${second}`);
  console.log(`Seeded the autofix demo data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Could not seed the autofix demo data: ${errorMessage(err)}`);
  await stopPillars();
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
      ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-autofix.ts`
      : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
  );
  await stopPillars();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
for (const p of pillars) p.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn autofix dev data is running at ${baseUrl}/autofix

  Sign in:      dev@example.com / ${PASSWORD}  (Ada Lovelace, the owner); grace@ is an admin,
                alan@ and katherine@ are responders; same password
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
  await stopPillars();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
