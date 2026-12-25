/**
 * Dev server for the cloud map: Opsvorn in memory with the cloud map demo (scripts/demo-cloudmap.ts)
 * and what it joins with, for working on and reviewing /cloud-map:
 *
 * - Acme's AWS and Google Cloud inventory (an uploaded fixture standing in for polling the cloud
 *   APIs) replayed over six days: the search-reindex fleet, a Terraform apply, two deploys, the
 *   bastion opened to the internet and an untagged debug box, so the catalog has history and diffs,
 * - three infrastructure rules (public exposure pages the Security service, unmanaged changes and
 *   missing tags notify the ops webhook) and a CloudWatch alarm on payments-db paging Payments,
 * - the shop's telemetry feed (OTLP traces, host metrics and deploy events; the last 24 hours fill in
 *   after startup), so services, pods and hosts join the cloud resources they run on,
 * - the database monitoring demo (shop-primary and shop-replica) and 90 days of Acme bills, for the
 *   health and cost overlays,
 * - a saved diagram of the payments data tier with notes and planned resources.
 *
 *   PORT=4052 pnpm --filter @opsvorn/server exec tsx scripts/dev-cloudmap.ts
 *
 *   PORT                   port for the Opsvorn UI/API (default 4052)
 *   OPSVORN_DEV_TELEMETRY=0  skip the telemetry feed (faster start; no services, pods or host metrics)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Rule notices go to a local webhook that prints what
 * it receives. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { DEFAULT_GROUP_BY } from '../src/shared/cloudmap';
import { errorMessage } from '../src/lib/util';
import { collectResources } from '../src/telemetry/cloudmap/collect';
import { importSampleData } from '../src/telemetry/cost/sample';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { seedCloudmap } from './demo-cloudmap';
import { seedDbm } from './demo-dbm';
import type { DemoPillar } from './demo-kit';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SERVICES = ['Checkout', 'Payments', 'Search', 'Infrastructure', 'Security'];
const TELEMETRY = process.env.OPSVORN_DEV_TELEMETRY?.trim() !== '0';

const port = Number(process.env.PORT?.trim() || 4052);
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

const start = Date.now();
// Assigned while seeding (typed this way so that TypeScript does not narrow them to null).
let telemetry = null as DemoTelemetry | null;
let dbm = null as DemoPillar | null;

async function seed(): Promise<string[]> {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const ids: Record<string, string> = {};
  for (const name of SERVICES) ids[name] = (await api<{ id: string }>('POST', '/services', { name })).id;
  const channel = await api<{ id: string }>('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: sinkUrl } });
  const log = (m: string) => console.warn(`  ${m}`);

  if (TELEMETRY) {
    try {
      const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
      const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
      // Raw points for a day; older data is served from rollups. Keeps the in-memory database small.
      await setTelemetryRetention(ctx, { metricsRawDays: 1 });
      const feed = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start, log });
      await feed.registerHosts();
      await feed.announceDeploys();
      telemetry = feed;
    } catch (err) {
      log(`Telemetry disabled: ${errorMessage(err)}`);
    }
  }
  try {
    dbm = await seedDbm({ ctx, start, services: { checkout: ids.Checkout!, payments: ids.Payments!, search: ids.Search! }, opsChannelId: channel.id, local: false, log });
  } catch (err) {
    log(`Database monitoring demo skipped: ${errorMessage(err)}`);
  }
  try {
    await importSampleData(ctx);
  } catch (err) {
    log(`Cloud bills skipped: ${errorMessage(err)}`);
  }
  const result = await seedCloudmap({
    ctx,
    now: start,
    securityServiceId: ids.Security,
    databaseServiceId: ids.Payments,
    channelIds: [channel.id],
    log,
  });
  // Joins the hosts, databases and (once traces arrive) services with the inventory right away.
  const full = await collectResources(ctx, { force: true });
  try {
    await seedDiagram();
  } catch (err) {
    log(`Sample diagram skipped: ${errorMessage(err)}`);
  }
  console.log(`  Seeded in ${((Date.now() - start) / 1000).toFixed(1)} s`);
  return [
    `${full.resources} resources (${result.resources} from the Acme inventory) in 3 accounts, ${result.changes} changes over 6 days`,
    `${result.rules} rules fired ${result.fired} alerts and notices on their first run`,
  ];
}

/**
 * A saved diagram to review: the payments team's resources with a note pinned to payments-db and two
 * planned resources, right of the drawn map so they cover nothing.
 */
async function seedDiagram(): Promise<void> {
  type Node = { id: string; label: string; resourceId: string | null; x: number; y: number; w: number; h: number };
  const map = await api<{ layout: { width: number; nodes: Node[] } }>('GET', '/cloud-map/map?owner=payments');
  const db = map.layout.nodes.find((n) => n.label === 'payments-db');
  const x = map.layout.width + 64;
  const y = db?.y ?? 40;
  const notes = [
    {
      id: 'note-capacity',
      text: 'Hit 96% of max_connections during the Stripe slowdown. Put RDS Proxy in front before the next sale.',
      resourceId: db?.resourceId ?? null,
      // Pinned notes are placed relative to the resource's box.
      ...(db ? { x: x - db.x, y: 0 } : { x, y }),
    },
    { id: 'note-review', text: 'Review with the payments team on Thursday. Replica and cache sizes are first guesses.', resourceId: null, x, y: y + 236 },
  ];
  const planned = [
    { id: 'planned-replica', type: 'aws.rds.instance', name: 'payments-db-replica', x, y: y + 112, monthly: 520 },
    { id: 'planned-cache', type: 'aws.elasticache.cluster', name: 'payments-idempotency', x, y: y + 168, monthly: 180 },
  ];
  await api('POST', '/cloud-map/diagrams', {
    name: 'Payments data tier review',
    description: 'Proposed changes after the payments-db connections alarm: a read replica for reporting and a cache for idempotency keys.',
    config: { view: 'blueprint', groupBy: DEFAULT_GROUP_BY.blueprint, filters: { owner: 'payments' }, overlays: ['changes', 'cost', 'health', 'security'], positions: {}, notes, planned, hidden: [] },
  });
}

console.log('\n  Seeding the cloud map …');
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
dbm?.start?.();
let stopping = false;
if (telemetry) {
  telemetry.startLive();
  void telemetry
    .backfill()
    .then((line) => console.log(`  ${line}`))
    .catch((err: unknown) => {
      if (!stopping) console.warn(`Telemetry backfill failed: ${errorMessage(err)}`);
    });
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Cloud map dev) is running at ${baseUrl}/cloud-map

  Sign in:      ${EMAIL} / ${PASSWORD}
  Cloud map:    ${summary[0]}
                ${summary[1]}
  Telemetry:    ${telemetry ? 'the shop streams traces and host metrics; services and pods join the map within 5 minutes.' : 'off: no services, pods or host metrics.'}
  Ops webhook:  ${sinkUrl} (notices are printed here)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await dbm?.stop?.();
  await telemetry?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
