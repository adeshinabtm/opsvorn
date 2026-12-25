/**
 * Synthetics dev server: Opsvorn in memory with the "Acme Shop" demo shop, the synthetics demo
 * (scripts/demo-e2e.ts): an API test and a two-device browser test, global variables with a TOTP
 * seed, suites, a week of scheduled results and three days of CI batches. With Chromium installed
 * it also runs the smoke suite at startup, accepts its screenshots as visual baselines and runs a
 * pull request's preview deploy whose visual check fails.
 *
 *   PORT=4015 pnpm --filter @opsvorn/server exec tsx scripts/dev-e2e.ts
 *
 *   PORT   port for the Opsvorn UI/API (default 4015)
 *   HOST   interface to bind (default 127.0.0.1)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed } from './demo-e2e';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4015);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the shop (as in scripts/demo.ts)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

function shopPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>
body{font-family:system-ui,sans-serif;margin:0;background:#f6f8fa;color:#1f2328}
header{background:#24292f;color:#fff;padding:14px 32px;display:flex;justify-content:space-between;align-items:center}
header a{color:#fff}main{padding:32px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:16px}
form{display:grid;gap:12px;max-width:320px}input,button{padding:8px;font-size:14px}
</style></head><body><header><strong>Acme Shop</strong><a id="login" href="/login">Sign in</a></header><main>${body}</main></body></html>`;
}

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const html = (title: string, body: string) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(shopPage(title, body));
  };
  const signedIn = /^Bearer demo-/.test(req.headers.authorization ?? '');

  if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
    await readBody(req);
    res.writeHead(204).end();
    return;
  }
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /': {
      await sleep(between(60, 140));
      const products = ['Trail runners', 'Rain shell', 'Daypack'].map((p) => `<div class="card"><h3>${p}</h3><p>In stock</p></div>`).join('');
      return html('Acme Shop', `<h1>Acme Shop</h1><div class="grid">${products}</div>`);
    }
    case 'GET /login':
      return html(
        'Sign in - Acme Shop',
        `<h1>Sign in</h1><form method="post" action="/login"><input id="email" name="email" type="email" placeholder="Email">` +
          `<input id="password" name="password" type="password" placeholder="Password"><button type="submit">Sign in</button></form>`,
      );
    case 'POST /login': {
      const form = new URLSearchParams(await readBody(req));
      return html('Account - Acme Shop', `<h1>Welcome back, ${escapeHtml(form.get('email') || 'shopper')}</h1><p>Your cart is waiting.</p>`);
    }
    case 'GET /api/health':
      await sleep(between(35, 90));
      return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
    case 'GET /api/search':
      await sleep(between(460, 640));
      return json(200, { query: url.searchParams.get('q'), results: 24 });
    case 'GET /api/payments/health':
      await sleep(between(900, 1300));
      return json(503, { status: 'unavailable', error: 'card processor timed out' });
    case 'POST /api/login':
      await readBody(req);
      await sleep(between(40, 80));
      return json(200, { token: `demo-${Date.now().toString(36)}` });
    case 'POST /api/cart':
      await readBody(req);
      await sleep(between(30, 70));
      return signedIn ? json(201, { cartId: 'cart_7f3a', items: 1 }) : json(401, { error: 'unauthorized' });
    case 'POST /api/checkout': {
      const body = JSON.parse((await readBody(req)) || '{}') as { cartId?: string };
      await sleep(between(80, 160));
      if (!signedIn) return json(401, { error: 'unauthorized' });
      if (!body.cartId) return json(400, { error: 'cartId is required' });
      return json(200, { status: 'confirmed', orderId: `ord_${Math.floor(Math.random() * 1e6)}` });
    }
    default:
      return json(404, { error: 'not found' });
  }
}

const shopServer = http.createServer((req, res) => {
  handleShop(req, res).catch((err: unknown) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: errorMessage(err) }));
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// The demo kit promises a fake Redis; nothing here uses it, but keep the contract.
const cacheServer = net.createServer((socket) => socket.on('data', () => socket.write('+PONG\r\n')));
await new Promise<void>((resolve) => cacheServer.listen(0, '127.0.0.1', resolve));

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
async function api<T = Record<string, unknown>>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as object, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

let pillar: DemoPillar | undefined;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api<{ id: string; name: string; email: string }>('GET', '/auth/me');
  const person = async (name: string, email: string, role: string) =>
    (await api<{ user: { id: string; name: string; email: string } }>('POST', '/users', { name, email, role, password: PASSWORD })).user;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder');

  const service = async (name: string, description: string) => (await api<{ id: string }>('POST', '/services', { name, description })).id;
  const services = {
    checkout: await service('Checkout', 'Cart, payment and order confirmation'),
    payments: await service('Payments', 'Card processing through the payment gateway'),
    search: await service('Search', 'Catalog search'),
  };
  const ops = await api<{ id: string }>('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });

  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl,
    cachePort: (cacheServer.address() as AddressInfo).port,
    start: Date.now(),
    story: {
      people: { ada, grace, alan, katherine },
      services,
      // No status page in this dev server; the synthetics demo does not use it.
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(`  ${message}`),
  };
  const started = Date.now();
  pillar = await seed(kit);
  console.log(`  Seeded the synthetics demo in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`\nCould not seed the synthetics dev server: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn synthetics dev server is running at ${baseUrl}${hasUi ? '' : '  (no UI build: run pnpm build first)'}

  Sign in:      ${EMAIL} / ${PASSWORD}
  Synthetics:   ${baseUrl}/synthetics   CI batches: ${baseUrl}/synthetics/ci
  Demo shop:    ${shopUrl}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
`);

// ------------------------------------------------------------------ shutdown

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  cacheServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
