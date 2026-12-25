/**
 * Runs Opsvorn in memory with one monitor for every protocol check, each against a small local stand-in
 * server (the same fakes the tests use, on random ports), for working on monitor types:
 *
 *   PORT=4018 pnpm --filter @opsvorn/server exec tsx scripts/dev-checks.ts
 *
 * - every protocol type (gRPC, WebSocket, UDP, NTP, SMTP, IMAP, POP3, SSH, FTP, LDAP, SNMP, RADIUS,
 *   Docker, PostgreSQL, MySQL, SQL Server, MongoDB, Redis, Kafka, RabbitMQ, MQTT, Steam, Minecraft);
 * - HTTP through an authenticating proxy, with OAuth2 client credentials and with a client certificate;
 * - DNS over UDP, TCP and DNS over HTTPS with a DNSSEC check;
 * - a few that fail on purpose (wrong MySQL password, a leaderless Kafka partition, an OOM-killed
 *   container, a drifting NTP clock) so down states and their messages are visible;
 * - an "Ops webhook" channel, so importing an Uptime Kuma backup can link notifications to it.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4018)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { runCheck } from '../src/checks';
import { errorMessage } from '../src/lib/util';
import type { MonitorType } from '../src/shared/types';
import { fakeKafka, fakeMongo, fakeMqtt, fakeMssql, fakeMysql, fakePostgres, fakeRabbit, fakeRedis, pki, type Fake } from '../test/checks-fakes';
import { container, fakeDocker, fakeFtp, fakeImap, fakeLdap, fakeMinecraftJava, fakePop3, fakeSmtp, fakeSsh } from '../test/checks-fakes-mail';
import {
  fakeBedrock,
  fakeDns,
  fakeGrpc,
  fakeHttp,
  fakeHttpProxy,
  fakeNtp,
  fakeOAuth,
  fakeRadius,
  fakeSnmp,
  fakeSteam,
  fakeUdpEcho,
  fakeWebSocket,
  SNMP_SYS_NAME,
} from '../test/checks-fakes-net';
import { backfillHistory, type HistoryItem } from './demo-checks';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4018);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

interface Planned {
  name: string;
  type: MonitorType;
  tags: string[];
  config: Record<string, unknown>;
  intervalSeconds?: number;
  outage?: HistoryItem['outage'];
}

/** Typical production latencies for the backfilled history (the stand-ins answer in a millisecond or two). */
const TYPICAL_MS: Partial<Record<MonitorType, number>> = {
  http: 140,
  grpc: 12,
  websocket: 35,
  dns: 18,
  udp: 4,
  ntp: 9,
  snmp: 6,
  radius: 8,
  ssh: 24,
  smtp: 45,
  imap: 38,
  pop3: 30,
  postgres: 6,
  mysql: 5,
  mssql: 7,
  mongodb: 5,
  redis: 2,
  kafka: 11,
  rabbitmq: 9,
  mqtt: 7,
  docker: 15,
  ldap: 8,
  ftp: 26,
  steam: 40,
  minecraft: 55,
};

const fakes: Array<{ close(): Promise<void> }> = [];
async function up<T extends { close(): Promise<void> }>(f: Promise<T>): Promise<T> {
  const fake = await f;
  fakes.push(fake);
  return fake;
}

/** Starts the stand-ins and returns the monitors to create against them. */
async function plan(): Promise<Planned[]> {
  const local = '127.0.0.1';
  const certs = pki();
  const [pg, my, myBad, ms, mongo, redis, kafka, kafkaBad, rabbit, mqtt] = await Promise.all([
    up(fakePostgres({ password: 'orders-pass', version: '16.4', value: '37' })),
    up(fakeMysql({ user: 'app', password: 'pw', value: '7' })),
    up(fakeMysql({ user: 'billing', password: 'correct-horse' })),
    up(fakeMssql()),
    up(fakeMongo({ user: 'ops', password: 'pa55', setName: 'rs0' })),
    up(fakeRedis({ password: 's3cret', keys: { 'queue:depth': '12' } })),
    up(fakeKafka()),
    up(fakeKafka({ topics: { payments: { partitions: 6, leaderless: [2, 4] } } })),
    up(fakeRabbit({ queues: { 'orders.created': { messages: 14, consumers: 3 } } })),
    up(fakeMqtt({ user: 'iot', password: 'pw', retained: { 'sensors/freezer-2/temp': '-18.5' } })),
  ]);
  const [smtp, imap, pop3, ftp, ldap, ssh, docker, java, bedrock] = await Promise.all([
    up(fakeSmtp({ starttls: true, user: 'mailer', password: 'pw' })),
    up(fakeImap({ user: 'ana', password: 'pw', mailboxes: { INBOX: 3, Alerts: 0 } })),
    up(fakePop3({ user: 'ana', password: 'pw', messages: 4, bytes: 8192, stls: true })),
    up(fakeFtp({ user: 'deploy', password: 'pw', authTls: true })),
    up(fakeLdap({ binds: { 'cn=opsvorn,dc=example,dc=org': 'pw' }, entries: { 'dc=example,dc=org': {}, 'ou=people,dc=example,dc=org': {} } })),
    up(fakeSsh({ hostKeys: ['ed25519', 'rsa'] })),
    up(
      fakeDocker({
        containers: {
          web: container({ name: 'web', health: 'healthy' }),
          worker: container({ name: 'worker', status: 'exited', exitCode: 137, oomKilled: true }),
        },
      }),
    ),
    up(fakeMinecraftJava()),
    up(fakeBedrock()),
  ]);
  const [grpc, ws, udp, ntp, ntpBad, snmp, radius, steam, dns, web, mtlsWeb, proxy, oauth] = await Promise.all([
    up(fakeGrpc({ services: { 'acme.inventory.v1.Inventory': 1 } })),
    up(fakeWebSocket({ subprotocols: ['v2.opsvorn'], ping: true })),
    up(fakeUdpEcho()),
    up(fakeNtp({ offsetMs: 12 })),
    up(fakeNtp({ offsetMs: -900 })),
    up(fakeSnmp({ community: 'n0c' })),
    up(fakeRadius()),
    up(fakeSteam({ challenge: true, players: 9 })),
    up(fakeDns({ records: [{ name: 'shop.acme.test', type: 'A', value: '203.0.113.10' }, { name: 'acme.test', type: 'MX', value: '10 mx.acme.test' }], validated: true })),
    up(fakeHttp()),
    up(fakeHttp({ tls: certs.server, requireClientCert: true })),
    up(fakeHttpProxy({ user: 'ops', password: 'proxy-pass' })),
    up(fakeOAuth()),
  ]);
  const at = (f: Fake) => ({ host: f.host, port: f.port });

  return [
    // Web
    { name: 'Partner API (OAuth2)', type: 'http', tags: ['web', 'oauth2'], config: { url: oauth.apiUrl, oauth2: { tokenUrl: oauth.tokenUrl, clientId: 'opsvorn-client', clientSecret: 's3cret!' } } },
    {
      name: 'Health via egress proxy',
      type: 'http',
      tags: ['web', 'proxy'],
      config: { url: `${web.url}/health`, proxy: { url: proxy.url, username: 'ops', password: 'proxy-pass' }, keyword: '"method":"GET"' },
    },
    {
      name: 'Internal API (mTLS)',
      type: 'http',
      tags: ['web', 'mtls'],
      config: { url: `${mtlsWeb.url}/v1/ping`, mtls: { cert: certs.client.cert, key: certs.client.key, ca: certs.ca.cert } },
    },
    { name: 'Inventory gRPC health', type: 'grpc', tags: ['web', 'grpc'], config: { ...at(grpc), service: 'acme.inventory.v1.Inventory' } },
    { name: 'Live prices (WebSocket)', type: 'websocket', tags: ['web', 'websocket'], config: { url: ws.url, send: 'hello', expect: 'echo: hello', subprotocol: 'v2.opsvorn' } },
    // Network
    { name: 'shop.acme.test (UDP DNS)', type: 'dns', tags: ['network', 'dns'], config: { hostname: 'shop.acme.test', recordType: 'A', transport: 'udp', resolver: local, port: dns.port, expected: '203.0.113.10' } },
    { name: 'acme.test MX (TCP DNS)', type: 'dns', tags: ['network', 'dns'], config: { hostname: 'acme.test', recordType: 'MX', transport: 'tcp', resolver: local, port: dns.port } },
    { name: 'shop.acme.test (DoH + DNSSEC)', type: 'dns', tags: ['network', 'dns'], config: { hostname: 'shop.acme.test', recordType: 'A', transport: 'doh', dohUrl: dns.dohUrl, dnssec: true } },
    { name: 'Game telemetry (UDP)', type: 'udp', tags: ['network', 'udp'], config: { ...at(udp), payload: 'status', expect: 'echo: status' } },
    { name: 'Office time server (NTP)', type: 'ntp', tags: ['network', 'ntp'], config: { ...at(ntp), maxOffsetMs: 250 } },
    { name: 'Warehouse clock (NTP)', type: 'ntp', tags: ['network', 'ntp', 'failing'], config: { ...at(ntpBad), maxOffsetMs: 500 } },
    { name: 'Core switch (SNMP)', type: 'snmp', tags: ['network', 'snmp'], config: { ...at(snmp), community: 'n0c', oid: SNMP_SYS_NAME, condition: 'eq', expected: 'core-sw-01' } },
    { name: 'Wi-Fi auth (RADIUS)', type: 'radius', tags: ['network', 'radius'], config: { ...at(radius), secret: 'testing123', username: 'alice', password: 'wonderland', nasIdentifier: 'opsvorn-probe' } },
    { name: 'Bastion (SSH)', type: 'ssh', tags: ['network', 'ssh'], config: { ...at(ssh), expectBanner: 'OpenSSH' } },
    // Email
    { name: 'Outbound mail (SMTP)', type: 'smtp', tags: ['email'], config: { ...at(smtp), security: 'starttls', ignoreTls: true, username: 'mailer', password: 'pw' } },
    { name: 'Support inbox (IMAP)', type: 'imap', tags: ['email'], config: { ...at(imap), security: 'none', username: 'ana', password: 'pw', mailbox: 'INBOX' } },
    { name: 'Legacy mailbox (POP3)', type: 'pop3', tags: ['email'], config: { ...at(pop3), security: 'starttls', ignoreTls: true, username: 'ana', password: 'pw' } },
    // Data stores
    {
      name: 'Orders DB (PostgreSQL)',
      type: 'postgres',
      tags: ['data'],
      config: { ...at(pg), database: 'orders', username: 'opsvorn', password: 'orders-pass', query: "select count(*) from orders where status = 'pending'", condition: 'lt', expected: '500' },
      outage: { daysAgo: 4, minutes: 12, message: 'Value "612" is not < "500"' },
    },
    { name: 'Catalog DB (MySQL)', type: 'mysql', tags: ['data'], config: { ...at(my), username: 'app', password: 'pw', query: 'SELECT 7', condition: 'eq', expected: '7' } },
    { name: 'Billing DB (MySQL)', type: 'mysql', tags: ['data', 'failing'], config: { ...at(myBad), username: 'billing', password: 'stale-password' } },
    { name: 'Reporting (SQL Server)', type: 'mssql', tags: ['data'], config: at(ms) },
    { name: 'Sessions (MongoDB)', type: 'mongodb', tags: ['data'], config: { ...at(mongo), username: 'ops', password: 'pa55', requirePrimary: true } },
    { name: 'Job queue depth (Redis)', type: 'redis', tags: ['data'], config: { ...at(redis), password: 's3cret', key: 'queue:depth', condition: 'lt', expected: '100' } },
    // Messaging
    {
      name: 'Order events (Kafka)',
      type: 'kafka',
      tags: ['messaging'],
      config: { brokers: `${kafka.host}:${kafka.port}`, topic: 'orders' },
      outage: { daysAgo: 9, minutes: 7, message: 'Partition(s) 1 of orders have no leader' },
    },
    { name: 'Payment events (Kafka)', type: 'kafka', tags: ['messaging', 'failing'], config: { brokers: `${kafkaBad.host}:${kafkaBad.port}`, topic: 'payments' } },
    { name: 'Order queue (RabbitMQ)', type: 'rabbitmq', tags: ['messaging'], config: { ...at(rabbit), username: 'guest', password: 'guest', queue: 'orders.created', maxMessages: 1000 } },
    { name: 'Freezer sensors (MQTT)', type: 'mqtt', tags: ['messaging'], config: { ...at(mqtt), username: 'iot', password: 'pw', topic: 'sensors/freezer-2/temp' } },
    // Infrastructure
    { name: 'Web container (Docker)', type: 'docker', tags: ['infra'], config: { endpoint: docker.endpoint, container: 'web' } },
    { name: 'Worker container (Docker)', type: 'docker', tags: ['infra', 'failing'], config: { endpoint: docker.endpoint, container: 'worker' } },
    { name: 'Directory (LDAP)', type: 'ldap', tags: ['infra'], config: { ...at(ldap), bindDn: 'cn=opsvorn,dc=example,dc=org', password: 'pw', baseDn: 'ou=people,dc=example,dc=org' } },
    { name: 'Release uploads (FTP)', type: 'ftp', tags: ['infra'], config: { ...at(ftp), security: 'explicit', ignoreTls: true, username: 'deploy', password: 'pw' } },
    { name: 'Community server (Steam)', type: 'steam', tags: ['games'], config: at(steam) },
    { name: 'Survival realm (Minecraft Java)', type: 'minecraft', tags: ['games'], config: at(java) },
    { name: 'Pocket realm (Minecraft Bedrock)', type: 'minecraft', tags: ['games'], config: { ...at(bedrock), edition: 'bedrock' } },
  ];
}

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
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function closeFakes() {
  await Promise.all(fakes.map((f) => f.close().catch(() => undefined)));
}

let created = 0;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server for Opsvorn's own mail here: drop the email contact method.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: 'http://127.0.0.1:9/ops' } });
  const made: Array<{ id: string; plan: Planned }> = [];
  for (const m of await plan()) {
    const { id } = await api<{ id: string }>('POST', '/monitors', { name: m.name, type: m.type, intervalSeconds: m.intervalSeconds ?? 30, timeoutMs: 5000, tags: m.tags, config: m.config });
    made.push({ id, plan: m });
  }
  created = made.length;
  // 30 days of history for the ones that pass, so uptime bars and percentiles have something to show; the
  // failing ones start fresh. One real run each gives the history its messages, facts and transcripts.
  const samples = await Promise.all(made.map(({ plan: m }) => runCheck(m.type, m.config, { timeoutMs: 5000 }).catch(() => null)));
  await backfillHistory(
    ctx.db,
    made.flatMap(({ id, plan: m }, i) => {
      const sample = samples[i];
      if (sample?.status !== 'up') return [];
      return [{ id, latency: TYPICAL_MS[m.type] ?? 20, intervalSeconds: m.intervalSeconds ?? 30, outage: m.outage, message: sample.message, details: sample.details ?? null }];
    }),
  );
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await closeFakes();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await closeFakes();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (protocol checks dev) is running at ${baseUrl}/monitors

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  ${created} monitors against local stand-ins, one or more per protocol. Expected down: Warehouse clock
  (NTP offset), Billing DB (wrong MySQL password), Payment events (leaderless Kafka partitions) and
  Worker container (OOM-killed). Try "New monitor" → pick a type → "Test now", or import an Uptime
  Kuma backup from the monitor list.

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  await closeFakes();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
