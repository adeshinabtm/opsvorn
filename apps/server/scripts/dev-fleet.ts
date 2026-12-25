/**
 * Dev server for fleet automation: Opsvorn in memory with the fleet demo (`demo-fleet.ts`): three
 * OpenTelemetry Collectors speaking OpAMP (two DaemonSet agents and a gateway), the storefront's SDKs
 * polling for remote settings and a private runner in Frankfurt, with a week of configuration history
 * ending in a paused tail-sampling rollout. A local webhook sink stands in for the ops channel and
 * prints every notice and page it receives.
 *
 *   PORT  port for the UI/API (default 4045). Browsers block 4045 as an unsafe port: allow it
 *         (Chrome: --explicitly-allowed-ports=4045) or pick another PORT.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { recordSightings, refreshSignals, SIGNAL_BUCKET_MS, type Sighting } from '../src/fleet/discovery';
import { errorMessage } from '../src/lib/util';
import { seed } from './demo-fleet';
import type { DemoKit, DemoPillar } from './demo-kit';
import { createShop, ENV } from './demo-shop';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const port = Number(process.env.PORT?.trim() || 4045);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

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

let pillar: DemoPillar | undefined;
let seconds = '';

/** The full demo counts the storefront's stored spans and logs; here an hour of traffic is made up. */
async function storefrontTraffic(): Promise<void> {
  const now = Date.now();
  const shop = createShop(now).services;
  const traffic: Array<[service: string, pods: string[], sdkVersion: string, spans: number, logs: number]> = [
    ['checkout', shop.checkout.pods.map((p) => p.name), '1.4.0', 1800, 420],
    ['payments', shop.payments.pods.map((p) => p.name), '1.5.0', 950, 260],
    ['search', shop.search.pods.map((p) => p.name), '1.5.0', 3100, 180],
  ];
  for (let i = 11; i >= 0; i--) {
    const at = now - i * SIGNAL_BUCKET_MS;
    const wave = 0.8 + 0.4 * Math.sin(i / 2);
    const list: Sighting[] = traffic.map(([service, pods, sdkVersion, spans, logs]) => ({
      service,
      env: ENV,
      host: pods[0] ?? null,
      spans: Math.round(spans * wave),
      logs: Math.round(logs * wave),
      metrics: Math.round(logs * wave * 0.6),
      at,
      attributes: { 'telemetry.sdk.name': 'opsvorn', 'telemetry.sdk.language': 'nodejs', 'telemetry.sdk.version': sdkVersion },
    }));
    await recordSightings(ctx, list, at);
  }
  await refreshSignals(ctx, Date.now());
}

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
  // The "Collectors silent" rule pages it.
  await service('Infrastructure', 'Kubernetes, the telemetry pipeline and the collectors.');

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
  pillar = await seed(kit);
  await storefrontTraffic();
  seconds = ((performance.now() - t0) / 1000).toFixed(1);
}

console.log('\n  Seeding the fleet demo …');
try {
  await setup();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Fleet dev) is running at ${baseUrl}/fleet   (seeded in ${seconds} s)

  Sign in:     ${EMAIL} / ${PASSWORD}${port === 4045 ? '\n  Browsers:    block port 4045 as unsafe: allow it (Chrome: --explicitly-allowed-ports=4045) or set PORT' : ''}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Webhooks:    notices and pages for the "Ops webhook" channel are printed below
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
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
  sink.closeAllConnections();
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
