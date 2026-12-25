/**
 * Runs Opsvorn in memory with the error-tracking demo data, for working on error tracking:
 *
 *   PORT=4043 pnpm --filter @opsvorn/server exec tsx scripts/dev-errors.ts
 *
 * - the Acme team (Ada, Grace, Alan and Katherine) with an on-call schedule, the Checkout, Payments
 *   and Search services, and an ops webhook channel; every page and webhook goes to a local sink;
 * - the errors demo seed (scripts/demo-errors.ts): projects with DSNs, ownership rules and CODEOWNERS,
 *   fingerprint rules, releases with commits and source maps, twelve days of errors from APM, RUM,
 *   logs and Sentry SDKs, triage history, a regression that notifies ops, a spike that pages
 *   payments on-call, and release health;
 * - its live feed: new events and sessions every 20 seconds.
 *
 * Sign in as demo@example.com / opsvorn-demo (Ada; grace@, alan@ and katherine@example.com use the same
 * password). GET <sink>/hooks lists what the sink received. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4043)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seed } from './demo-errors';
import type { DemoKit, DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const EMAIL = 'demo@example.com';
const PASSWORD = 'opsvorn-demo';
const DAY = 24 * 60 * 60 * 1000;

const port = Number(process.env.PORT?.trim() || 4043);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the hook sink

/** Counts by path, and by error-tracking webhook event for /hooks/errors. */
const received = new Map<string, number>();
const count = (key: string) => received.set(key, (received.get(key) ?? 0) + 1);

const sink = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/hooks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Object.fromEntries([...received].sort(([a], [b]) => a.localeCompare(b))), null, 2));
      return;
    }
    if (req.method === 'POST' && url.startsWith('/hooks/')) {
      count(url);
      if (url === '/hooks/errors') {
        const signed = /^sha256=[0-9a-f]{64}$/.test(String(req.headers['x-opsvorn-signature'] ?? ''));
        count(`errors:${String(req.headers['x-opsvorn-event'] ?? 'unknown')}${signed ? '' : ' (unsigned)'}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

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
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace(): Promise<DemoKit['story']> {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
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
    // There is no SMTP server here: page everyone by webhook to the sink instead.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const schedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(Date.now() - 3 * DAY).toISOString(), participants: [katherine.id, grace.id] }],
  });
  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Acme paging',
    repeat: 1,
    steps: [{ delayMinutes: 10, targets: [{ type: 'schedule', id: schedule.id }, { type: 'channel', id: opsChannel.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const ref = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
  return {
    people: { ada: ref(ada), grace: ref(grace), alan: ref(alan), katherine: ref(katherine) },
    services: {
      checkout: await service('Checkout', 'Cart and order APIs.'),
      payments: await service('Payments', 'Card processing and refunds.'),
      search: await service('Search', 'Product search API.'),
    },
    // The errors seed does not use the status page; `pnpm demo` provides a real one.
    statusPage: { id: '', component: () => '' },
    opsChannelId: opsChannel.id as string,
  };
}

let pillar: DemoPillar | undefined;
let seedMs = 0;
const closeAll = async () => {
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  sink.close();
};
try {
  const story = await seedWorkspace();
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    // No fake cache here: the errors seed does not use it.
    cachePort: 0,
    start: Date.now(),
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  };
  const started = performance.now();
  pillar = await seed(kit);
  seedMs = performance.now() - started;
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await closeAll();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await closeAll();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (error tracking dev) is running at ${baseUrl}/errors

  Sign in:  ${EMAIL} / ${PASSWORD}  (also grace@, alan@ and katherine@example.com)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Seeded in ${(seedMs / 1000).toFixed(1)} s:
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}

  Pages and webhooks go to ${sinkUrl}/hooks/*; GET ${sinkUrl}/hooks lists what arrived.
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await closeAll();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
