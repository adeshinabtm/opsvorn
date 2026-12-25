/**
 * App security dev server: Opsvorn in memory with only the app security demo data (scripts/demo-appsec.ts)
 * and the bits of the demo story it pages through: the shop's dependency manifests matched against a
 * curated OSV snapshot, IaC and secret scans, the checkout and payments API specs, five hours of traffic
 * with nine attack campaigns, the security on-call's triage, and a live feed of new attack attempts.
 *
 *   PORT=4031 pnpm --filter @opsvorn/server exec tsx scripts/dev-appsec.ts
 *
 *   PORT  port for the Opsvorn UI/API (default 4031)
 *   HOST  interface to bind (default 127.0.0.1)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { ServiceDefinitionInput } from '../src/shared/insights';
import { upsertServiceDefinition } from '../src/telemetry/insights/ownership';
import { seed } from './demo-appsec';
import type { DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4031);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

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
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// Pages and the weekly digest go to webhooks: this sink accepts and counts them.
let delivered = 0;
const sink = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.method === 'POST') delivered++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

let pillar: DemoPillar | undefined;
let summary: string[] = [];
const started = Date.now();
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const people = {
    ada: ada as Json,
    grace: await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York'),
    alan: await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London'),
    katherine: await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago'),
  };
  for (const [slug, user] of Object.entries(people)) {
    // There is no SMTP server: page everyone by webhook instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', { name: 'Platform default', repeat: 1, steps: [{ delayMinutes: 10, targets: [{ type: 'user', id: ada.id }] }] });
  const service = async (name: string, description: string) => String((await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id);
  const services = { checkout: await service('Checkout', 'Cart and order APIs.'), payments: await service('Payments', 'Card processing and refunds.'), search: await service('Search', 'Product search API.') };

  // The service catalog gives findings and the overview their owning team (pnpm demo leaves this to the catalog's own seed).
  const catalog: Array<[string, ServiceDefinitionInput]> = [
    ['checkout', { team: 'Commerce', tier: 'critical', oncallServiceId: services.checkout, description: 'Cart, checkout and order APIs (Spring Boot).' }],
    ['order-worker', { team: 'Commerce', tier: 'high', oncallServiceId: services.checkout, description: 'Order fulfilment queue consumer.' }],
    ['payments', { team: 'Payments', tier: 'critical', oncallServiceId: services.payments, description: 'Card processing and refunds (Go).' }],
    ['web-frontend', { team: 'Storefront', tier: 'critical', oncallServiceId: services.checkout, description: 'Next.js storefront and BFF.' }],
    ['api-gateway', { team: 'Platform', tier: 'critical', description: 'Public API edge (Go).' }],
    ['search', { team: 'Discovery', tier: 'high', oncallServiceId: services.search, description: 'Product search API (FastAPI).' }],
  ];
  for (const [name, def] of catalog) await upsertServiceDefinition(ctx, name, def);

  pillar = await seed({
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: started,
    story: {
      people: Object.fromEntries(Object.entries(people).map(([k, u]) => [k, { id: String(u.id), name: u.name as string, email: u.email as string }])) as Record<
        'ada' | 'grace' | 'alan' | 'katherine',
        { id: string; name?: string; email?: string }
      >,
      services,
      statusPage: { id: '', component: () => '' },
      opsChannelId: String(ops.id),
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(`  ${message}`),
  });
  summary = pillar?.lines ?? [];
} catch (err) {
  console.error(`Could not seed the app security dev server: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn app security dev server is running at ${baseUrl} (seeded in ${((Date.now() - started) / 1000).toFixed(1)}s)

  Sign in:       ${EMAIL} / ${PASSWORD}
  App security:  ${baseUrl}/app-security
${summary.map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  New attack attempts arrive every 45 seconds; the runtime scanner picks them up about two minutes later.
  Pages and digests go to a local webhook sink. Everything lives in memory (Ctrl+C to stop).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  if (delivered) console.log(`  ${delivered} webhook deliveries received.`);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
