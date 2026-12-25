/**
 * Runs Opsvorn in memory with the chaos engineering demo for working on /chaos:
 *
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-chaos.ts
 *
 * - the Acme on-call setup from `pnpm demo` (four people paged by webhook, two schedules, the Platform
 *   default and Payments critical escalation policies, the shop's services, HTTP monitors and SLOs);
 * - a fake shop and a fake Redis on 127.0.0.1, and a fake Kubernetes API with three payments-api pods;
 * - everything scripts/demo-chaos.ts seeds: proxy routes in front of the shop and the cache, three
 *   production experiments with a month of runs, a fire drill and two game days.
 *
 * Experiments run for real against the local fakes only: "Checkout latency +300 ms" slows calls through
 * the Shop API route and the gateway latency check should page Katherine within 2 minutes; "Kill 1 of 3
 * payments pods" deletes a fake pod (weekdays 09:00-18:00 UTC only); "Redis blackhole" swallows traffic
 * to the fake cache. Pages land on the fake shop and are printed here.
 *
 * Sign in as demo@example.com / opsvorn-demo (Ada Lovelace). Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4040)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seed } from './demo-chaos';
import type { DemoKit, DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const EMAIL = 'demo@example.com';
const PASSWORD = 'opsvorn-demo';
const DAY = 24 * 60 * 60 * 1000;

const port = Number(process.env.PORT?.trim() || 4040);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ local fakes

const time = () => new Date().toISOString().slice(11, 19);

const shopServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://shop.local');
    const html = (title: string, body: string) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`);
    };
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
      let summary = '';
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
        summary = String(body.title ?? body.summary ?? body.alert?.summary ?? body.message ?? '').slice(0, 120);
      } catch {
        // Not JSON: the page itself still counts.
      }
      console.log(`  ${time()} page → ${url.pathname.slice('/hooks/'.length)}${summary ? `: ${summary}` : ''}`);
      return json(200, { ok: true });
    }
    if (url.pathname === '/') return html('Acme Shop', '<h1>Acme Shop</h1><p>Everything for your kitchen.</p>');
    if (url.pathname === '/login') return html('Sign in - Acme Shop', '<h1>Sign in</h1><form><input name="email"><input name="password" type="password"></form>');
    if (url.pathname === '/api/health') return json(200, { status: 'ok' });
    if (url.pathname === '/api/payments/health') return json(200, { status: 'ok', processor: 'reachable' });
    json(404, { error: 'not found' });
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// A bare TCP listener standing in for a Redis cache.
const cacheServer = net.createServer((socket) => {
  socket.on('error', () => {});
  socket.end('+PONG\r\n');
});
await new Promise<void>((resolve) => cacheServer.listen(0, '127.0.0.1', resolve));
const cachePort = (cacheServer.address() as AddressInfo).port;

const closeFakes = () => {
  shopServer.closeAllConnections();
  shopServer.close();
  cacheServer.close();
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
  closeFakes();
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

/** The on-call setup of `pnpm demo` that the chaos demo builds on. */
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
    // There is no SMTP server here: page by webhook (to the fake shop) instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const now = Date.now();
  const today = now - (now % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * 60 * 60 * 1000;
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
  const storefront = await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy);

  const httpMonitor = (name: string, serviceId: string, severity: string, tags: string[], config: Json) =>
    api('POST', '/monitors', { type: 'http', name, intervalSeconds: 30, serviceId, severity, tags, config: { expectedStatus: '200-299', ...config } });
  const healthy = [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }];
  const checkoutApi = await httpMonitor('Checkout API health', checkout.id, 'high', ['team:checkout', 'prod'], { url: `${shopUrl}/api/health`, assertions: healthy });
  const gateway = await httpMonitor('Payments gateway', payments.id, 'critical', ['team:payments', 'prod'], { url: `${shopUrl}/api/payments/health`, assertions: healthy });
  const home = await httpMonitor('Storefront home page', storefront.id, 'high', ['team:storefront', 'prod'], { url: `${shopUrl}/`, keyword: 'Acme Shop' });
  const signIn = await httpMonitor('Storefront sign-in journey', storefront.id, 'high', ['team:storefront', 'prod'], { url: `${shopUrl}/login`, keyword: 'Sign in' });
  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [checkoutApi.id], target: 99.9, windowDays: 30, serviceId: checkout.id });
  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [home.id, signIn.id], target: 99.5, windowDays: 30, serviceId: storefront.id });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [gateway.id], target: 99.95, windowDays: 30, serviceId: payments.id, burnAlert: true });

  const who = (u: Json) => ({ id: String(u.id), name: u.name as string | undefined, email: u.email as string | undefined });
  return {
    people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
    services: { checkout: checkout.id, payments: payments.id, search: search.id },
    // There is no status page here; the chaos demo does not use one.
    statusPage: { id: '', component: () => '' },
    opsChannelId: opsChannel.id,
  };
}

let pillar: DemoPillar | undefined;
try {
  const story = await seedWorkspace();
  pillar = await seed({
    ctx,
    api,
    baseUrl,
    shopUrl,
    cachePort,
    start: Date.now(),
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  });
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  closeFakes();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  closeFakes();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (chaos engineering dev) is running at ${baseUrl}/chaos

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}

  Faults only reach the fake shop (${shopUrl}), the fake Redis (127.0.0.1:${cachePort}) and the
  fake Kubernetes API. Pages are printed below as they arrive.

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  closeFakes();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
