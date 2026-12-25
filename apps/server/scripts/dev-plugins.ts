/**
 * Dev server for plugins: Opsvorn in memory with the plugins demo (`demo-plugins.ts`): four example
 * plugins installed from the built-in sample registry (a JSON field check on two monitors, a Matrix
 * room channel, a CSV data source and the release notes timeline), six more in the marketplace, and
 * developer mode pointed at examples/plugins so the Developer page can load folders. A local fake
 * stands in for the inventory API and the Matrix homeserver; messages to the room are printed below.
 *
 *   PORT                    port for the UI/API (default 4058)
 *   OPSVORN_PLUGINS_DEV_DIR   folder of plugin folders for developer mode (default examples/plugins)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoKit } from './demo-kit';
import { type PluginsDemo, seedPlugins } from './demo-plugins';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const port = Number(process.env.PORT?.trim() || 4058);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

const examples = fileURLToPath(new URL('../../../examples/plugins', import.meta.url));
if (!process.env.OPSVORN_PLUGINS_DEV_DIR?.trim() && existsSync(examples)) process.env.OPSVORN_PLUGINS_DEV_DIR = examples;

// ------------------------------------------------------------------ webhook sink

const sink = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c: string) => {
    if (body.length < 1_000_000) body += c;
  });
  req.on('end', () => {
    let line = body.replace(/\s+/g, ' ').slice(0, 200);
    try {
      const j = JSON.parse(body) as Json;
      line = String(j.text ?? j.title ?? j.summary ?? j.event ?? j.type ?? line).replace(/\s+/g, ' ').slice(0, 200);
    } catch {
      // not JSON: print the start of the body
    }
    console.log(`  [ops webhook] ${line}`);
    res.writeHead(204).end();
  });
});
const sinkPort = await new Promise<number>((resolve, reject) => {
  sink.once('error', reject);
  sink.listen(0, '127.0.0.1', () => resolve((sink.address() as AddressInfo).port));
});
const sinkUrl = `http://127.0.0.1:${sinkPort}`;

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
  process.exit(1);
});
const { app, ctx } = opsvorn;

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return (res.body ? res.json() : {}) as T;
}

let demo: PluginsDemo | undefined;
let seconds = '';

async function setup(): Promise<void> {
  const owner = await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const ownerId: string = owner.user.id;
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', { name: 'Ops default', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'channel', id: ops.id }] }] });
  const service = (name: string, description: string) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  await service('Storefront', 'Public website and sign-in.');
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search API.');

  const person = { id: ownerId, name: 'Dev Owner', email: EMAIL };
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: { checkout: checkout.id, payments: payments.id, search: search.id },
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (m) => console.log(`  ${m}`),
  };
  const t0 = performance.now();
  demo = await seedPlugins(kit);
  seconds = ((performance.now() - t0) / 1000).toFixed(1);
  if (!demo) throw new Error('the plugins demo did not seed (see above)');
  demo.onMatrixMessage((roomId, text) => console.log(`  [matrix ${roomId}] ${text.replace(/\s+/g, ' ').slice(0, 200)}`));
}

console.log('\n  Seeding the plugins demo …');
try {
  await setup();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await Promise.resolve(demo?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
demo?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const devDir = process.env.OPSVORN_PLUGINS_DEV_DIR;
console.log(`
  Opsvorn (Plugins dev) is running at ${baseUrl}/plugins   (seeded in ${seconds} s)

  Sign in:      ${EMAIL} / ${PASSWORD}
${(demo?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Fake APIs:    ${demo?.fakeUrl}/inventory (JSON), /inventory/stock.csv and a Matrix homeserver
  CSV data:     ${demo?.csvLink}
  Developer:    ${devDir ? `folders in ${devDir} (${baseUrl}/plugins/developer)` : 'off (set OPSVORN_PLUGINS_DEV_DIR)'}
  Messages:     the Matrix room and the "Ops webhook" channel are printed below
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(demo?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.closeAllConnections();
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
