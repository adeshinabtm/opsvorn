/**
 * Dev server for Database Monitoring: Opsvorn in memory with the demo's two simulated PostgreSQL 16
 * servers (shop-primary and shop-replica, see demo-dbm.ts), hours of history collected by the real
 * collectors with a walking clock, data monitors on the shop's tables (the ledger stops posting and
 * payment references go missing during the Stripe outage that began 34 minutes ago), and APM client
 * spans for the same statements so that query pages list their callers.
 *
 *   PORT       port for the UI/API (default 4020)
 *   DBM_HOURS  hours of history (default 6, 1 to 24)
 *   DBM_LOCAL  1 also monitors the PostgreSQL at /tmp for real; a postgres:// URL picks another one
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { syntheticStatements, SYNTHETIC_HOSTS, type SyntheticRole } from '../src/telemetry/dbm/synthetic';
import { seedDbm } from './demo-dbm';
import type { DemoPillar } from './demo-kit';
import { kv, nanos } from './demo-otel';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MIN = 60_000;
const HOUR = 60 * MIN;

const port = Number(process.env.PORT?.trim() || 4020);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const hoursSetting = Number(process.env.DBM_HOURS?.trim() || 6);
const HOURS = Math.min(24, Math.max(1, Number.isFinite(hoursSetting) ? hoursSetting : 6));
const localSetting = process.env.DBM_LOCAL?.trim() ?? '';
const LOCAL: boolean | string = /^postgres(ql)?:\/\//i.test(localSetting) ? localSetting : localSetting === '1' || localSetting === 'true';
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// Webhook channels need somewhere to post: a sink that accepts everything.
const sink = createServer((req, res) => {
  req.resume();
  req.on('end', () => res.writeHead(204).end());
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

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
  process.exit(1);
}

let cookie = '';
let ingestToken = '';

async function api<T = Record<string, unknown>>(method: string, url: string, body?: unknown, auth: 'session' | 'key' = 'session'): Promise<T> {
  const headers: Record<string, string> = auth === 'key' ? { authorization: `Bearer ${ingestToken}` } : { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

// ------------------------------------------------------------------ APM spans

/** Entry points of the instrumented apps (the BI tool and the warehouse sync are not traced). */
const ROUTES: Record<string, string> = {
  checkout: 'POST /api/checkout',
  payments: 'POST /api/payments',
  'order-worker': 'orders.fulfil',
  catalog: 'GET /api/products',
  recommendations: 'GET /api/recommendations',
  'web-frontend': 'GET /products/:slug',
};

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

/** One request per statement every few minutes: a server span and its PostgreSQL client span. */
function apmPayload(from: number, to: number, start: number) {
  const outage = { from: start - 34 * MIN, to: start + 30 * MIN };
  const byService = new Map<string, unknown[]>();
  const roles = Object.entries(SYNTHETIC_HOSTS) as Array<[string, SyntheticRole]>;
  for (const [host, role] of roles) {
    for (const s of syntheticStatements(role)) {
      const route = ROUTES[s.app];
      if (!route) continue;
      const every = s.app === 'web-frontend' || s.app === 'catalog' ? 2 * MIN : 4 * MIN;
      for (let t = from + Math.floor(Math.random() * every); t < to; t += every) {
        const slow = s.key.startsWith('payments') && t >= outage.from && t < outage.to;
        const dbMs = (slow ? 40 : 2) + Math.random() * (slow ? 160 : 14);
        const traceId = hex(16);
        const root = hex(8);
        const op = s.query.trimStart().split(/\s+/)[0]!.toUpperCase();
        const table = /\b(?:FROM|INTO|UPDATE)\s+([a-z_]+)/i.exec(s.query)?.[1] ?? 'shop';
        const spans = byService.get(s.app) ?? [];
        byService.set(s.app, spans);
        spans.push(
          {
            traceId,
            spanId: root,
            name: route,
            kind: 2,
            startTimeUnixNano: nanos(t),
            endTimeUnixNano: nanos(t + dbMs + 3 + Math.random() * 20),
            attributes: kv(route.includes(' /') ? { 'http.request.method': route.split(' ')[0]!, 'http.route': route.split(' ')[1]!, 'http.response.status_code': 200 } : { 'messaging.operation': 'process' }),
            status: { code: 0 },
          },
          {
            traceId,
            spanId: hex(8),
            parentSpanId: root,
            name: `${op} shop.${table}`,
            kind: 3,
            startTimeUnixNano: nanos(t + 1),
            endTimeUnixNano: nanos(t + 1 + dbMs),
            attributes: kv({
              'db.system': 'postgresql',
              'db.name': 'shop',
              'db.user': 'shop_app',
              'db.statement': s.query,
              'db.operation': op,
              'db.sql.table': table,
              'server.address': host,
              'server.port': 5432,
            }),
            status: { code: 0 },
          },
        );
      }
    }
  }
  return [...byService].map(([service, spans]) => ({
    resourceSpans: [
      {
        resource: { attributes: kv({ 'service.name': service, 'deployment.environment.name': 'production', 'telemetry.sdk.language': 'nodejs', 'telemetry.sdk.name': 'opentelemetry' }) },
        scopeSpans: [{ scope: { name: '@opentelemetry/instrumentation-pg', version: '0.50.0' }, spans }],
      },
    ],
  }));
}

// ------------------------------------------------------------------ seed

let pillar: DemoPillar | undefined;
const start = Date.now();

async function seed(): Promise<void> {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  ingestToken = (await api<{ token: string }>('POST', '/api/v1/ingest-keys', { name: 'DBM dev spans' })).token;
  const service = async (name: string, description: string) => (await api('POST', '/api/v1/services', { name, description })).id as string;
  const services = {
    checkout: await service('Checkout', 'Cart and order APIs.'),
    payments: await service('Payments', 'Card processing and the ledger.'),
    search: await service('Search', 'Catalog search and recommendations.'),
  };
  const ops = await api('POST', '/api/v1/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  for (const body of apmPayload(start - 2 * HOUR, Date.now(), start)) await api('POST', '/v1/traces', body, 'key');
  pillar = await seedDbm({ ctx, start, services, opsChannelId: ops.id as string, hours: HOURS, local: LOCAL, log: (m) => console.log(`  ${m}`) });
}

console.log(`\n  Seeding Database Monitoring (${HOURS} hours of history) …`);
try {
  await seed();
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
  Opsvorn (Database Monitoring dev) is running at ${baseUrl}/databases

  Sign in:      ${EMAIL} / ${PASSWORD}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  History:      filling in now (a line follows when it is done); live collection continues after it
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
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
