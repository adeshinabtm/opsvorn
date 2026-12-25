/**
 * `scripts/dev-pipelines.ts` runs Opsvorn in memory for working on Observability Pipelines, log
 * archives and rehydration, and the Sensitive Data Scanner:
 *
 * - the pipelines demo (scripts/demo-pipelines.ts): an Envoy edge proxy, a PHP billing app and a
 *   notification service with 75 minutes of logs through 6 pipelines, 2 ingest quotas, a PCI
 *   archive, a Splunk HEC and an NDJSON forwarder (both answered by a local receiver) and 9 scanner
 *   rules; then a live feed through the Datadog logs intake, and a rehydration of the billing app's
 *   503 spike once the archive holds it;
 * - the Acme shop's telemetry (scripts/demo-telemetry.ts), live and, in the background, its last 24
 *   hours as in the full demo, so the checkout and payments pipelines and the per-service quota see
 *   real traffic too;
 * - an "Ops" webhook channel whose notices (quota warnings) are printed here.
 *
 * Nothing is written to disk, archives included. Stop it with Ctrl+C.
 *
 *   PORT                port for the UI/API (default 4028)
 *   HOST                interface to bind (default 127.0.0.1)
 *   DEV_PIPELINES_SHOP  set to 0 to leave out the shop's telemetry
 *
 * Build the web app first (`pnpm build`), then:
 *   PORT=4028 pnpm --filter @opsvorn/server exec tsx scripts/dev-pipelines.ts
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed } from './demo-pipelines';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT || 4028);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;
const withShop = !['0', 'false', 'no'].includes((process.env.DEV_PIPELINES_SHOP ?? '').trim().toLowerCase());

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number (got "${process.env.PORT}").`);
  process.exit(1);
}

// ------------------------------------------------------------------ the ops channel's webhook

const hooks = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      console.log(`  [ops channel] ${new Date().toISOString().slice(11, 19)} ${body.title ?? body.event ?? 'notice'}`);
    } catch {
      // Not a notice (a check against the fake shop URL, for instance).
    }
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve, reject) => {
  hooks.once('error', reject);
  hooks.listen(0, '127.0.0.1', () => resolve());
});
const hooksUrl = `http://127.0.0.1:${(hooks.address() as AddressInfo).port}`;

function closeHooks() {
  hooks.closeAllConnections();
  hooks.close();
}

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
  closeHooks();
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
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

let pillar: DemoPillar | undefined;
let shop: DemoTelemetry | null = null;
let seededIn = 0;
let seededCpu = 0;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = (setup.json() as Json).user as Json;
  const ops = await api<Json>('POST', '/channels', { name: 'Ops (webhook)', type: 'webhook', config: { url: `${hooksUrl}/ops` } });
  const service = async (name: string, description: string) => String((await api<Json>('POST', '/services', { name, description })).id);
  const services = {
    checkout: await service('Checkout', 'Cart, checkout and order placement'),
    payments: await service('Payments', 'Card payments and refunds'),
    search: await service('Search', 'Product search'),
  };
  const person = { id: String(me.id), name: String(me.name), email: EMAIL };
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: hooksUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services,
      statusPage: { id: '', component: () => '' },
      opsChannelId: String(ops.id),
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(`  ${message}`),
  };
  console.log('  Seeding pipelines, quotas, archives and scanner rules with 75 minutes of logs…');
  const started = Date.now();
  const cpu = process.cpuUsage();
  pillar = await seed(kit);
  seededIn = Date.now() - started;
  const used = process.cpuUsage(cpu);
  seededCpu = (used.user + used.system) / 1000;
  if (withShop) {
    const otlpToken = await kit.ingestKey('Acme Shop OTel Collector');
    const datadogToken = await kit.ingestKey('Datadog Agent (shop-prod)');
    shop = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start: Date.now(), log: (m) => console.warn(`  ${m}`) });
    await shop.registerHosts();
  }
} catch (err) {
  console.error(`Could not seed the dev workspace: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  closeHooks();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  closeHooks();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();
shop?.startLive();
void shop
  ?.backfill()
  .then((summary) => console.log(`  ${summary}`))
  .catch((err: unknown) => console.warn(`  The shop's backfill failed: ${errorMessage(err)}`));

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (pipelines dev) is running at ${baseUrl}

  Sign in:      ${EMAIL} / ${PASSWORD}
  Seeded in:    ${(seededIn / 1000).toFixed(1)} s (${(seededCpu / 1000).toFixed(1)} s of CPU)
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Shop:         ${shop ? "the Acme shop's services stream live traces, logs and metrics, and their last 24 hours are written in the background (DEV_PIPELINES_SHOP=0 leaves them out)" : 'left out (DEV_PIPELINES_SHOP=0)'}
  Ops channel:  a webhook to ${hooksUrl}/ops; its notices (quota warnings) are printed below
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.allSettled([pillar?.stop?.(), shop?.stop()]);
  await opsvorn.close().catch(() => undefined);
  closeHooks();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
