/**
 * `scripts/dev-network.ts` runs Opsvorn in memory for working on the Network area, with the demo's
 * network pillar (scripts/demo-network.ts):
 *
 * - nine simulated SNMP devices (routers, firewalls, switches) answering on loopback and polled every
 *   30 seconds: office-sw-1 is down, lab-fw-1 paused, tor-b1 lost an uplink and tor-c1's lab uplink flaps;
 * - three flow exporters (NetFlow v9, IPFIX, sFlow) whose datagrams go through the real collector every
 *   ten seconds, with six hours of minute flows and a week of hourly flows behind them;
 * - a day of traps (BGP, OSPF, link, HA failover, config changes) and live syslog traps from core-rtr-1;
 * - four path tests with a day of runs (the Stripe one follows the demo's Stripe outage);
 * - a discovery scan of 10.0.0.0/24.
 *
 * The UDP collectors (NetFlow, IPFIX, sFlow and SNMP traps) all listen on 127.0.0.1 at the HTTP port
 * number, so you can send your own datagrams there too (trap community "acme-traps"):
 *
 *   snmptrap -v 2c -c acme-traps 127.0.0.1:4026 '' 1.3.6.1.6.3.1.1.5.3 1.3.6.1.2.1.2.2.1.1.7 i 7
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 *
 *   PORT                  port for the UI/API and the UDP collectors (default 4026)
 *   HOST                  interface to bind (default 127.0.0.1)
 *   OPSVORN_NETFLOW_PORT…   a collector's own port, as in production (OPSVORN_IPFIX_PORT, OPSVORN_SFLOW_PORT,
 *                         OPSVORN_SNMP_TRAP_PORT)
 *
 * Build the web app first (`pnpm build`), then:
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-network.ts
 */
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { COLLECTOR_ENV } from '../src/telemetry/network/settings';
import type { DemoKit, DemoPillar } from './demo-kit';
import { seed } from './demo-network';
import { COMMUNITY, TRAP_COMMUNITY } from './demo-network-topology';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT || 4026);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number (got "${process.env.PORT}").`);
  process.exit(1);
}

// The collectors share the HTTP port number (UDP and TCP don't clash) unless told otherwise.
for (const variable of Object.values(COLLECTOR_ENV)) process.env[variable] ||= String(port);
process.env.OPSVORN_NETWORK_LISTEN_HOST ||= host;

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
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

let pillar: DemoPillar | undefined;
let seedMs = 0;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api<{ id: string; name: string; email: string }>('GET', '/auth/me');
  const service = async (name: string, description: string) => (await api<{ id: string }>('POST', '/services', { name, description })).id;
  const person = { id: me.id, name: me.name, email: me.email };
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    // the network pillar doesn't use the demo's fake shop, cache or status page
    shopUrl: baseUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: {
        checkout: await service('Checkout', 'Cart, checkout and order placement'),
        payments: await service('Payments', 'Card payments through Stripe'),
        search: await service('Search', 'Product search (Elasticsearch)'),
      },
      statusPage: { id: '', component: () => '' },
      opsChannelId: '',
    },
    ingestKey: () => Promise.reject(new Error('ingest keys are not part of the network dev workspace')),
    log: (message) => console.log(`  ${message}`),
  };
  console.log('  Seeding the network workspace…');
  const started = Date.now();
  pillar = await seed(kit);
  seedMs = Date.now() - started;
} catch (err) {
  console.error(`Could not seed the dev workspace: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();

const udp = Object.entries(COLLECTOR_ENV)
  .map(([kind, variable]) => `${kind} ${process.env[variable]}`)
  .join(', ');
console.log(`
  Opsvorn (network dev) is running at ${baseUrl}/network

  Sign in:     ${EMAIL} / ${PASSWORD}
${(pillar?.lines ?? []).map((line) => `  ${line}`).join('\n')}
  Seeded in:   ${(seedMs / 1000).toFixed(1)} s; history (traps, path runs, SNMP metrics, flows) fills in over the next minute
  Collectors:  UDP on ${process.env.OPSVORN_NETWORK_LISTEN_HOST}: ${udp}
  Communities: SNMP "${COMMUNITY}" (simulated devices), traps "${TRAP_COMMUNITY}"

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
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
