/**
 * Runs Opsvorn in memory with a fake shop and load test history for working on load testing:
 *
 *   PORT=4013 pnpm --filter @opsvorn/server exec tsx scripts/dev-loadtest.ts
 *
 * - a small shop on a random loopback port (home page, login, cart, checkout, search) with
 *   realistic latencies, allowlisted, so every test can really run from the UI;
 * - the load testing demo story (scripts/demo-loadtest.ts): a checkout test with five runs (the
 *   2.14.3 baseline, a failed post-deploy gate on 2.15.0, a breakpoint search), a nightly smoke test
 *   on a schedule that pages checkout's on-call, a search spike someone stopped early and a k6
 *   script imported unchanged (k6 scripts are allowed on this server here; the default is off);
 * - the APM overlay on run charts answered by a synthetic span query (checkout and search entry
 *   spans: the shop's own traffic plus whatever the load tests sent), since nothing traces the shop.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4013)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { and, eq, gte, lt } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { loadTestPoints, loadTestRuns, loadTests } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { Point } from '../src/shared/query';
import { queryStores, setTelemetryQueryOverride, type QueryRunner } from '../src/telemetry/query';
import { seedLoadTests } from './demo-loadtest';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4013);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const T0 = Date.now();

// ------------------------------------------------------------------ the shop

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

const shop = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://shop');
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    void (async () => {
      const send = (status: number, body: unknown, type = 'application/json') => {
        if (res.destroyed) return;
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
        res.end(text);
      };
      const authed = /^Bearer demo-/.test(req.headers.authorization ?? '');
      const route = `${req.method} ${url.pathname}`;
      if (route === 'GET /') {
        await sleep(between(60, 140));
        return send(200, '<!doctype html><title>Acme Outfitters</title><h1>Acme Outfitters</h1><p>Tents, boots and jackets.</p>', 'text/html; charset=utf-8');
      }
      if (route === 'GET /api/health') return send(200, { ok: true });
      if (route === 'POST /api/login') {
        await sleep(between(30, 70));
        return send(200, { token: `demo-${Math.random().toString(36).slice(2, 12)}` });
      }
      if (route === 'POST /api/cart') {
        await sleep(between(25, 60));
        return authed ? send(201, { cartId: 'cart_7f3a', items: 1 }) : send(401, { error: 'Sign in first' });
      }
      if (route === 'POST /api/checkout') {
        await sleep(between(80, 160));
        let cartId = '';
        try {
          cartId = String((JSON.parse(Buffer.concat(chunks).toString() || '{}') as Json).cartId ?? '');
        } catch {
          // Not JSON: treated as a missing cart.
        }
        if (!authed) return send(401, { error: 'Sign in first' });
        return cartId ? send(200, { status: 'confirmed', orderId: `ord_${Math.random().toString(36).slice(2, 10)}` }) : send(400, { error: 'cartId is required' });
      }
      if (route === 'GET /api/search') {
        await sleep(between(460, 640));
        return send(200, { query: url.searchParams.get('q') ?? '', results: [{ sku: 'TENT-2P', name: 'Two-person tent' }] });
      }
      if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
        res.writeHead(204).end();
        return;
      }
      send(404, { error: 'Not found' });
    })();
  });
});
await new Promise<void>((resolve) => shop.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ the APM overlay

/** checkout and search entry spans: steady background traffic plus the requests load tests sent. */
const syntheticSpans: QueryRunner = async (ctx, q, range) => {
  const service = q.source === 'spans' && q.entryOnly ? /^service:(checkout|search)$/.exec(q.query.trim())?.[1] : undefined;
  if (!service || !q.measure || q.groupBy?.length) return queryStores(ctx, q, range);
  const rows = await ctx.db
    .select({ at: loadTestPoints.at, data: loadTestPoints.data })
    .from(loadTestPoints)
    .innerJoin(loadTestRuns, eq(loadTestRuns.id, loadTestPoints.runId))
    .innerJoin(loadTests, eq(loadTests.id, loadTestRuns.testId))
    .where(and(eq(loadTests.apmService, service), gte(loadTestPoints.at, new Date(range.from)), lt(loadTestPoints.at, new Date(range.to))));
  const buckets = new Map<number, { reqs: number; failed: number; p95w: number }>();
  for (const row of rows) {
    const t = range.from + Math.floor((row.at.getTime() - range.from) / range.step) * range.step;
    const d = row.data as { reqs?: number; failed?: number; p95?: number | null };
    const b = buckets.get(t) ?? { reqs: 0, failed: 0, p95w: 0 };
    b.reqs += d.reqs ?? 0;
    b.failed += d.failed ?? 0;
    b.p95w += (d.p95 ?? 0) * (d.reqs ?? 0);
    buckets.set(t, b);
  }
  const points: Point[] = [];
  for (let t = range.from; t < range.to; t += range.step) {
    const hour = (t / HOUR) % 24;
    const bgRps = (service === 'search' ? 2.5 : 4.5) + 1.5 * Math.sin((hour / 24) * 2 * Math.PI) + 0.4 * Math.sin(t / 97_000);
    const bg = Math.max(0, bgRps * (range.step / 1000));
    const bgP95 = (service === 'search' ? 540 : 92) + 8 * Math.sin(t / 61_000);
    const load = buckets.get(t) ?? { reqs: 0, failed: 0, p95w: 0 };
    const count = bg + load.reqs;
    let v: number | null;
    if (q.measure.agg === 'count') v = Math.round(count);
    else if (q.measure.agg === 'error_rate') v = count ? ((load.failed + bg * 0.001) / count) * 100 : null;
    // Server time is the client time minus the network: about 90% of what the load generator saw.
    else if (q.measure.agg === 'p95') v = count ? (load.p95w * 0.9 + bg * bgP95) / count : null;
    else return queryStores(ctx, q, range);
    points.push([t, v === null ? null : Math.round(v * 100) / 100]);
  }
  return { series: [{ group: {}, label: `service:${service}`, points }], warnings: [] };
};

// ------------------------------------------------------------------ Opsvorn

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
  shop.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;
setTelemetryQueryOverride(syntheticSpans);

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const person = async (name: string, email: string, role: string) =>
    (await api('POST', '/users', { name, email, role, timezone: 'UTC', password: PASSWORD })).user as { id: string; name: string };
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder');

  const schedule = await api('POST', '/schedules', {
    name: 'Checkout on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(T0 - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Checkout paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const channel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });
  return {
    services: { checkout: await service('Checkout', 'Cart and order APIs.'), search: await service('Search', 'Product search.') },
    channelId: channel.id as string,
    people: { grace, katherine },
  };
}

let seeded: Awaited<ReturnType<typeof seedLoadTests>>;
try {
  const ws = await seedWorkspace();
  const began = Date.now();
  seeded = await seedLoadTests({ ctx, api, shopUrl, start: T0, ...ws, log: (m) => console.warn(m) });
  // Only this loopback shop is allowlisted and nothing outlives the process, so the k6 script test
  // can run here too (owners turn this off under Load tests → Settings).
  await api('PUT', '/load-tests/settings', { allowScriptsOnServer: true });
  if (process.env.OPSVORN_SEED_TIMING) console.log(`  Seeded load tests in ${Date.now() - began} ms`);
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  setTelemetryQueryOverride(null);
  shop.close();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  setTelemetryQueryOverride(null);
  shop.close();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (load testing dev) is running at ${baseUrl}/load-tests

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
${seeded.lines.map((l) => `  ${l}`).join('\n')}

  The tests target a fake shop at ${shopUrl} (allowlisted): start any of them from the UI.

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  shop.closeAllConnections();
  shop.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
