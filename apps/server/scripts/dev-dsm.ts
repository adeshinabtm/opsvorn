/**
 * Dev server for Data Streams Monitoring: Opsvorn in memory with hours of messaging traffic whose
 * pathways come from the traces (Kafka, SQS, RabbitMQ), a Datadog-instrumented pair that only reports
 * pipeline_stats, broker lag metrics, a Kafka cluster (two fake brokers on 127.0.0.1) that Opsvorn polls
 * for consumer offsets, monitors that page, and a live feed. The data comes from `demo-dsm.ts` (the
 * demo seeds it too) except for the polled cluster:
 *
 *   checkout ─orders─▶ payments ─payments.completed─┬▶ notifications ─email-jobs (SQS)─▶ email-sender
 *                                                   └▶ search-indexer ─▶ Elasticsearch
 *   inventory ─inventory.updates (RabbitMQ)─▶ catalog
 *   ledger ─ledger.entries─▶ reporting        (Datadog pipeline_stats)
 *   orders ─▶ fraud-detector                   (kafka.consumer_group.lag metrics only)
 *   clickstream ─▶ sessionizer, warehouse-loader (offsets polled from the brokers, nothing traced)
 *
 * search-indexer fell six minutes behind during a reindex about two hours ago (paged, acknowledged and
 * resolved), and email-sender is falling behind now because the SMTP relay throttles it.
 *
 *   PORT       port for the UI/API (default 4036)
 *   DSM_HOURS  hours of history (default 6, at most 23)
 *   DSM_LIVE   0 disables the live feed
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; webhooks go to a local sink.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { kafkaBacklogPoints, type KafkaLagSnapshot } from '../src/telemetry/datastreams/kafka';
import { HOUR_MS, MINUTE_MS } from '../src/telemetry/datastreams/sql';
import { writeBacklog, type BacklogPoint } from '../src/telemetry/datastreams/write';
import { FakeKafka } from '../test/dsm-fake-kafka';
import { seedDataStreams, type DataStreamsSeed } from './demo-dsm';
import { ENV } from './demo-shop';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4036);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const hoursSetting = Number(process.env.DSM_HOURS?.trim() || 6);
const HOURS = Math.min(23, Math.max(0.5, Number.isFinite(hoursSetting) ? hoursSetting : 6));
const LIVE = process.env.DSM_LIVE?.trim() !== '0';
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// ------------------------------------------------------------------ webhook sink

let webhooks = 0;
const sink = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.method === 'POST') webhooks++;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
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
  sink.close();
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
  const full = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const headers: Record<string, string> = cookie ? { cookie } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${full} -> ${res.status} ${text.slice(0, 300)}`);
  if (full === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

/** An owner, a weekly rotation that pages them, the Checkout, Payments and Search services and an ops webhook. */
async function seedWorkspace() {
  await api('POST', '/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  await api('POST', `/users/${me.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/pager` } });
  const schedule = await api('POST', '/schedules', {
    name: 'Platform on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Platform paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const services = {
    checkout: await service('Checkout', 'Cart and order APIs.'),
    payments: await service('Payments', 'Card capture and refunds.'),
    search: await service('Search', 'Product search and the indexing pipeline.'),
  };
  const channel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/ops` } });
  return { services, channelIds: [String(channel.id)] };
}

// ------------------------------------------------------------------ a Kafka cluster to poll

/**
 * Two brokers on 127.0.0.1 that Opsvorn polls for consumer lag (the dsm.kafka loop). clickstream is read
 * by sessionizer, which keeps up, and by warehouse-loader, an untraced batch job that loads and
 * commits every five minutes: its lag only comes from the brokers. The history before the dev server
 * started is written as if it had been polled.
 */
const kafka = new FakeKafka();
await kafka.start([1, 2]);
const CLICK_RATES = [42, 37, 29]; // messages per second, per partition
const LOADER_BATCH_MS = 5 * 60_000;
const KAFKA_EPOCH = Date.now() - 24 * HOUR_MS;
const clickOffset = (p: number, at: number) => 3_000_000 + p * 250_000 + Math.floor((CLICK_RATES[p]! * (at - KAFKA_EPOCH)) / 1000);

function clickstream(at: number): KafkaLagSnapshot {
  const loaded = Math.floor(at / LOADER_BATCH_MS) * LOADER_BATCH_MS;
  const behindMs = 300 + (Math.floor(at / MINUTE_MS) % 5) * 100;
  return {
    highWatermarks: CLICK_RATES.map((_, p) => ({ topic: 'clickstream', partition: p, offset: clickOffset(p, at), at })),
    committed: CLICK_RATES.flatMap((_, p) => [
      { group: 'sessionizer', topic: 'clickstream', partition: p, offset: clickOffset(p, at - behindMs), at },
      { group: 'warehouse-loader', topic: 'clickstream', partition: p, offset: clickOffset(p, loaded), at },
    ]),
    errors: [],
  };
}

function tickKafka() {
  const s = clickstream(Date.now());
  kafka.topics = new Map([['clickstream', s.highWatermarks.map((h) => ({ leader: h.partition % 2 ? 2 : 1, hw: h.offset }))]]);
  const commits = new Map<string, Map<string, number>>();
  for (const c of s.committed) commits.set(c.group, (commits.get(c.group) ?? new Map<string, number>()).set(`${c.topic}|${c.partition}`, c.offset));
  kafka.commits = commits;
  kafka.seen.length = 0;
  for (const v of kafka.violations.splice(0)) console.warn(`  Fake Kafka could not answer: ${v}`);
}
tickKafka();
const kafkaTicker = setInterval(tickKafka, 1000);
const kafkaBrokers = [...kafka.ports.values()].map((p) => `127.0.0.1:${p}`).join(',');

async function seedKafka() {
  const now = Date.now();
  // A minute keeps its latest poll, which the dsm.kafka loop (every 10 s, drifting) makes in the minute's
  // last 10 s: written in the middle of them, the history joins the live polls within 5 s.
  const points: BacklogPoint[] = [];
  for (let m = Math.floor((now - HOURS * HOUR_MS) / MINUTE_MS) * MINUTE_MS; m + MINUTE_MS <= now; m += MINUTE_MS) {
    points.push(...kafkaBacklogPoints(clickstream(m + 55_000), ENV));
  }
  await writeBacklog(ctx.db, points, 'poller');
  const cluster = await api('POST', '/data-streams/kafka-clusters', {
    name: 'clickstream-prod',
    brokers: kafkaBrokers,
    env: ENV,
    groups: ['sessionizer', 'warehouse-loader'],
    intervalSeconds: 10,
  });
  const { result } = await api('POST', `/data-streams/kafka-clusters/${cluster.id}/poll`);
  if (!result.ok) throw new Error(`the Kafka poll failed: ${result.errors.join('; ')}`);
}

let feed: DataStreamsSeed | undefined;

console.log(`\n  Seeding ${HOURS} hours of data streams …`);
const began = Date.now();
try {
  const workspace = await seedWorkspace();
  feed = await seedDataStreams(ctx, api, { ...workspace, hours: HOURS, log: (m) => console.log(m), verbose: true });
  await seedKafka();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  clearInterval(kafkaTicker);
  await kafka.stop();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
if (LIVE) feed.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Seeded in ${((Date.now() - began) / 1000).toFixed(1)} s. ${feed.lines.join('\n  ')}

  Opsvorn (Data Streams dev) is running at ${baseUrl}/data-streams

  Sign in:     ${EMAIL} / ${PASSWORD}
  Live:        ${LIVE ? 'a traced order every 20 s, broker metrics and Datadog stats every minute (DSM_LIVE=0 disables it)' : 'off'}
  Kafka:       clickstream-prod, brokers ${kafkaBrokers.split(',').join(' and ')}, polled every 10 s (Setup page)
  Webhooks:    ${sinkUrl} (${webhooks} received so far)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await feed?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  clearInterval(kafkaTicker);
  await kafka.stop().catch(() => undefined);
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
