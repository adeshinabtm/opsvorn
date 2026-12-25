/**
 * Dev server for Cloud Cost Management: Opsvorn in memory with the cost demo (scripts/demo-cost.ts):
 * 90 days of Acme bills from AWS, Google Cloud and OpenAI, allocation rules, budgets, the
 * search-reindex anomaly and unit metrics, plus 30 days of telemetry intake usage, the host fleet
 * and a sample of stored spans and logs so that the observability bill (/cost/observability) has
 * numbers. Budget and anomaly notices go to a local webhook that prints what it receives.
 *
 *   PORT   port for the UI/API (default 4027)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { hosts, logs, spans } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { IntakeSource } from '../src/shared/intake';
import type { TelemetrySignal } from '../src/shared/telemetry';
import { usageMeter } from '../src/telemetry/intake/usage';
import { describeCostSeed, seedCost } from './demo-cost';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const USAGE_DAYS = 30;
const SERVICES = ['Storefront', 'Checkout', 'Payments', 'Search', 'Infrastructure', 'AI assistants'];

const port = Number(process.env.PORT?.trim() || 4027);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// ------------------------------------------------------------------ webhook sink

const sink = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => (body += chunk.toString()));
  req.on('end', () => {
    try {
      const msg = JSON.parse(body) as { title?: string; text?: string; url?: string };
      console.log(`  [ops webhook] ${msg.title ?? '(no title)'}${msg.url ? `  ${msg.url}` : ''}`);
    } catch {
      console.log(`  [ops webhook] ${body.slice(0, 200)}`);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/ops`;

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

/** Paths without /api/ get the /api/v1 prefix (like the demo's api helper). */
async function api<T = Record<string, any>>(method: string, url: string, body?: unknown): Promise<T> {
  const full = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${full} -> ${res.status} ${text.slice(0, 300)}`);
  if (full === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

/** 30 days of intake usage (what the telemetry pipelines would have counted), hour by hour. */
async function seedUsage(): Promise<void> {
  const meter = usageMeter(ctx);
  const flows: Array<[TelemetrySignal, IntakeSource, number, number]> = [
    // signal, source, records per hour, bytes per record
    ['logs', 'otlp', 42_000, 620],
    ['logs', 'datadog', 18_000, 540],
    ['logs', 'syslog', 3_500, 310],
    ['spans', 'otlp', 160_000, 880],
    ['metrics', 'prometheus', 240_000, 64],
    ['metrics', 'datadog', 90_000, 72],
  ];
  const now = Date.now();
  for (let h = USAGE_DAYS * 24; h >= 1; h--) {
    const at = now - h * HOUR;
    const hourOfDay = new Date(at).getUTCHours();
    const daytime = 0.55 + 0.45 * Math.sin(((hourOfDay - 8) / 24) * 2 * Math.PI) ** 2;
    for (const [signal, source, perHour, size] of flows) {
      const count = Math.round(perHour * daytime);
      meter.record(signal, source, count, count * size, 0, at);
    }
    if (h % 24 === 0) await meter.flush();
  }
  await meter.flush();
}

const hostNames = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-0${i + 1}`);

/** Acme's services as their telemetry names them, the hosts they run on and their share of spans and logs. */
const FLEET = [
  { service: 'storefront-web', hosts: hostNames('web', 4), spans: 0.34, logs: 0.28 },
  { service: 'search-api', hosts: hostNames('search-api', 6), spans: 0.24, logs: 0.18 },
  { service: 'checkout-api', hosts: hostNames('checkout', 3), spans: 0.22, logs: 0.26 },
  { service: 'payments-api', hosts: hostNames('payments-api', 2), spans: 0.12, logs: 0.18 },
  { service: 'ai-assistant', hosts: hostNames('gpu-inference', 2), spans: 0.08, logs: 0.1 },
];

async function insertChunked<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += 1_000) await insert(rows.slice(i, i + 1_000));
}

/**
 * The hosts Opsvorn watches and a small sample of stored spans and logs: the observability bill prices
 * the hosts and splits the metered volume by each service's share of what is stored.
 */
async function seedFleet(): Promise<void> {
  const now = Date.now();
  const names = [...FLEET.flatMap((f) => f.hosts), 'kafka-1', 'tools-1'];
  const seen = new Date(now - 20_000);
  await ctx.db
    .insert(hosts)
    .values(names.map((name) => ({ name, tags: { env: 'prod' }, sources: ['opsvorn-agent'], firstSeenAt: new Date(now - 90 * DAY), lastSeenAt: seen, lastReportAt: seen })))
    .onConflictDoNothing();
  const spanRows: (typeof spans.$inferInsert)[] = [];
  const logRows: (typeof logs.$inferInsert)[] = [];
  for (let day = 0; day < USAGE_DAYS; day++) {
    for (const f of FLEET) {
      for (let i = 0; i < Math.round(f.spans * 200); i++) {
        const host = f.hosts[i % f.hosts.length]!;
        const startTime = new Date(now - day * DAY - ((i * 7_919) % 86_400) * 1_000);
        spanRows.push({
          traceId: randomBytes(16).toString('hex'),
          spanId: randomBytes(8).toString('hex'),
          service: f.service,
          name: 'http.server.request',
          resource: 'GET /',
          kind: 'server',
          startTime,
          durationMs: 18 + (i % 40),
          status: 'ok',
          isEntry: true,
          env: 'prod',
          host,
        });
      }
      for (let i = 0; i < Math.round(f.logs * 120); i++) {
        const host = f.hosts[i % f.hosts.length]!;
        const ts = new Date(now - day * DAY - ((i * 6_007) % 86_400) * 1_000);
        logRows.push({ ts, status: i % 25 === 0 ? 'warn' : 'info', service: f.service, host, env: 'prod', source: 'otlp', message: 'request completed' });
      }
    }
  }
  await insertChunked(spanRows, (chunk) => ctx.db.insert(spans).values(chunk));
  await insertChunked(logRows, (chunk) => ctx.db.insert(logs).values(chunk));
}

async function seed(): Promise<string[]> {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  for (const name of SERVICES) await api('POST', '/services', { name });
  const channel = await api<{ id: string }>('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: sinkUrl } });
  await seedUsage();
  await seedFleet();
  const result = await seedCost({ ctx, api, channelId: channel.id, log: (m) => console.warn(`  ${m}`) });
  console.log(`  Seeded in ${(result.ms / 1000).toFixed(1)} s`);
  return describeCostSeed(result, `${baseUrl}/cost`);
}

console.log('\n  Seeding 90 days of cloud bills …');
let summary: string[];
try {
  summary = await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Cloud Cost Management dev) is running at ${baseUrl}/cost

  Sign in:      ${EMAIL} / ${PASSWORD}
  Cloud cost:   ${summary[0]}
                ${summary[1]}
  Ops webhook:  ${sinkUrl} (notices are printed here)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
