/**
 * Dev server for notification channels: Opsvorn in memory with the channels demo (`demo-notify.ts`):
 * ten channels from the catalog with a week of delivery history (one failing, one degraded, one
 * idle) and an open alert that pages the "Ops webhook" channel, so the real escalation path shows up
 * in delivery health too. A local stand-in for the demo shop accepts every POST to /hooks/... and
 * prints what it received; nothing leaves the machine.
 *
 *   PORT  port for the UI/API (default 4061)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { createAlert } from '../src/engine/alerts';
import { errorMessage } from '../src/lib/util';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type SourceResult } from '../src/telemetry/query';
import type { TelemetryQuery } from '../src/shared/query';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed } from './demo-notify';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const port = Number(process.env.PORT?.trim() || 4061);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the shop's webhook endpoint

/** Answers like the demo shop: 204 for every POST under /hooks/, 404 for anything else. */
const sink = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://sink');
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c: string) => {
    if (body.length < 1_000_000) body += c;
  });
  req.on('end', () => {
    if (req.method !== 'POST' || !url.pathname.startsWith('/hooks/')) {
      res.writeHead(404).end();
      return;
    }
    let line = body.replace(/\s+/g, ' ').slice(0, 160);
    try {
      const j = JSON.parse(body) as Json;
      line = String(j.title ?? j.text ?? j.summary ?? j.subject ?? j.Subject ?? j.event ?? j.type ?? line).replace(/\s+/g, ' ').slice(0, 160);
    } catch {
      // not JSON: print the start of the body
    }
    console.log(`  [${url.pathname.split('/')[2]}] ${line}`);
    res.writeHead(204).end();
  });
});
const sinkPort = await new Promise<number>((resolve, reject) => {
  sink.once('error', reject);
  sink.listen(0, '127.0.0.1', () => resolve((sink.address() as AddressInfo).port));
});
const sinkUrl = `http://127.0.0.1:${sinkPort}`;

// ------------------------------------------------------------------ synthetic telemetry

/** A smooth, repeatable series per query (metrics still come from the store). */
function syntheticSeries(q: TelemetryQuery, range: QueryRange): SourceResult {
  const points: Array<[number, number]> = [];
  const phase = [...JSON.stringify(q)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 997, 7);
  const start = Math.floor(range.from / range.step) * range.step;
  for (let t = start; t <= range.to; t += range.step) points.push([t, Math.round(40 + 25 * Math.sin(t / 3_600_000 + phase) + (phase % 10))]);
  return { series: [{ group: {}, label: q.source, points }], warnings: [] };
}
setTelemetryQueryOverride((c, q, range) => (q.source === 'metrics' ? queryStores(c, q, range) : Promise.resolve(syntheticSeries(q, range))));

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
let paymentsId = '';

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
  paymentsId = payments.id;

  const person = (name: string) => ({ id: ownerId, name, email: EMAIL });
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: person('Ada Lovelace'), grace: person('Grace Hopper'), alan: person('Alan Turing'), katherine: person('Katherine Johnson') },
      services: { checkout: checkout.id, payments: payments.id, search: search.id },
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (m) => console.log(`  ${m}`),
  };
  const t0 = performance.now();
  pillar = await seed(kit);
  seconds = ((performance.now() - t0) / 1000).toFixed(1);
}

console.log('\n  Seeding the notification channels demo …');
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
// A live page through the Ops default policy: the "Ops webhook" delivery lands in its health.
await createAlert(ctx, { serviceId: paymentsId, summary: 'Payments gateway is down', severity: 'critical', source: 'dev-notify', dedupKey: 'notify:dev:payments' }).catch((err: unknown) =>
  console.error(`  Could not open the demo alert: ${errorMessage(err)}`),
);

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (notification channels dev) is running at ${baseUrl}/channels   (seeded in ${seconds} s)

  Sign in:      ${EMAIL} / ${PASSWORD}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Webhooks:     requests to the demo shop's /hooks/ endpoint are printed below
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  setTelemetryQueryOverride(null);
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.closeAllConnections();
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
