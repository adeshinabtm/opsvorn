// Demo data for protocol checks: small local stand-ins for the Acme back end (PostgreSQL, Redis, Kafka,
// RabbitMQ, MongoDB, gRPC, SMTP, MQTT, NTP and DNS over HTTPS), real monitors against them, and 30 days of
// history so uptime bars and response-time percentiles have something to show. The engine keeps checking
// the stand-ins live once the demo runs; they are closed in `stop`.
import { eq } from 'drizzle-orm';
import { runCheck } from '../src/checks';
import { checkResults, monitorDailyStats, monitorEvents, monitorLocationState, monitors } from '../src/db/schema';
import type { MonitorType, Timings } from '../src/shared/types';
import { fakeKafka, fakeMongo, fakeMqtt, fakePostgres, fakeRabbit, fakeRedis, type Fake } from '../test/checks-fakes';
import { fakeSmtp } from '../test/checks-fakes-mail';
import { fakeDns, fakeGrpc, fakeNtp } from '../test/checks-fakes-net';
import type { DemoKit, DemoSeed } from './demo-kit';

const MINUTE = 60_000;
const DAY = 86_400_000;
const HISTORY_DAYS = 30;

interface Plan {
  name: string;
  type: MonitorType;
  service?: 'checkout' | 'payments' | 'search';
  severity?: 'critical' | 'high' | 'warning' | 'info';
  tags: string[];
  intervalSeconds: number;
  config: Record<string, unknown>;
  /** Typical latency (ms) for the history. */
  latency: number;
  /** A past outage: days ago, duration and the message the check gave. */
  outage?: { daysAgo: number; minutes: number; message: string };
}

type Stand = () => Promise<{ fake: Fake; plan: (port: number) => Plan }>;

const STANDS: Stand[] = [
  async () => ({
    fake: await fakePostgres({ password: 'orders-monitor', version: '16.4', value: '37' }),
    plan: (port) => ({
      name: 'Orders DB (PostgreSQL)',
      type: 'postgres',
      service: 'checkout',
      severity: 'critical',
      tags: ['database', 'postgres'],
      intervalSeconds: 60,
      latency: 6,
      config: {
        host: '127.0.0.1',
        port,
        database: 'orders',
        username: 'opsvorn_monitor',
        password: 'orders-monitor',
        query: "select count(*) as pending from orders where status = 'pending'",
        condition: 'lt',
        expected: '500',
      },
    }),
  }),
  async () => ({
    fake: await fakeRedis({ password: 'cart-cache', version: '7.2.4', keys: { 'feature:checkout-v2': 'on' } }),
    plan: (port) => ({
      name: 'Cart cache (Redis)',
      type: 'redis',
      service: 'checkout',
      severity: 'high',
      tags: ['cache', 'redis'],
      intervalSeconds: 30,
      latency: 2,
      config: { host: '127.0.0.1', port, password: 'cart-cache', key: 'feature:checkout-v2', condition: 'eq', expected: 'on' },
    }),
  }),
  async () => ({
    fake: await fakeKafka(),
    plan: (port) => ({
      name: 'Payment events (Kafka)',
      type: 'kafka',
      service: 'payments',
      severity: 'high',
      tags: ['streaming', 'kafka'],
      intervalSeconds: 60,
      latency: 14,
      config: { brokers: `127.0.0.1:${port}`, topic: 'payments' },
      outage: { daysAgo: 9, minutes: 7, message: 'Partition(s) 4 of payments have no leader' },
    }),
  }),
  async () => ({
    fake: await fakeRabbit({ user: 'opsvorn', password: 'queue-pass', vhosts: ['/shop'], queues: { 'orders.created': { messages: 14, consumers: 3 } } }),
    plan: (port) => ({
      name: 'Order queue (RabbitMQ)',
      type: 'rabbitmq',
      service: 'checkout',
      severity: 'high',
      tags: ['queue', 'rabbitmq'],
      intervalSeconds: 60,
      latency: 11,
      config: { host: '127.0.0.1', port, username: 'opsvorn', password: 'queue-pass', vhost: '/shop', queue: 'orders.created', maxMessages: 1000 },
      outage: { daysAgo: 16, minutes: 11, message: 'Queue orders.created has 1240 ready messages (max 1000)' },
    }),
  }),
  async () => ({
    fake: await fakeMongo({ setName: 'catalog-rs', version: '7.0.12' }),
    plan: (port) => ({
      name: 'Catalog DB (MongoDB)',
      type: 'mongodb',
      service: 'search',
      tags: ['database', 'mongodb'],
      intervalSeconds: 60,
      latency: 5,
      config: { host: '127.0.0.1', port, requirePrimary: true },
    }),
  }),
  async () => ({
    fake: await fakeGrpc({ services: { 'acme.search.v1.Indexer': 1 } }),
    plan: (port) => ({
      name: 'Search indexer (gRPC health)',
      type: 'grpc',
      service: 'search',
      tags: ['grpc', 'search'],
      intervalSeconds: 30,
      latency: 4,
      config: { host: '127.0.0.1', port, service: 'acme.search.v1.Indexer' },
    }),
  }),
  async () => ({
    fake: await fakeSmtp({ starttls: true, user: 'receipts', password: 'smtp-pass' }),
    plan: (port) => ({
      name: 'Receipt mail relay (SMTP)',
      type: 'smtp',
      service: 'payments',
      tags: ['email', 'smtp'],
      intervalSeconds: 300,
      latency: 38,
      config: { host: '127.0.0.1', port, security: 'starttls', ignoreTls: true, username: 'receipts', password: 'smtp-pass' },
    }),
  }),
  async () => ({
    fake: await fakeMqtt({ retained: { 'acme/stores/berlin/status': 'online' } }),
    plan: (port) => ({
      name: 'Store devices broker (MQTT)',
      type: 'mqtt',
      tags: ['iot', 'mqtt'],
      intervalSeconds: 60,
      latency: 9,
      config: { host: '127.0.0.1', port, topic: 'acme/stores/berlin/status', expect: 'online' },
    }),
  }),
  async () => ({
    fake: await fakeNtp({ offsetMs: 14 }),
    plan: (port) => ({
      name: 'Warehouse time sync (NTP)',
      type: 'ntp',
      tags: ['infra', 'ntp'],
      intervalSeconds: 300,
      latency: 3,
      config: { host: '127.0.0.1', port, maxOffsetMs: 250 },
    }),
  }),
  async () => {
    const dns = await fakeDns({ records: [{ name: 'shop.acme.test', type: 'A', value: '203.0.113.10', ttl: 300 }], validated: true });
    return {
      fake: dns,
      plan: () => ({
        name: 'shop.acme.test (DNS over HTTPS)',
        type: 'dns',
        service: 'checkout',
        tags: ['dns', 'dnssec'],
        intervalSeconds: 300,
        latency: 21,
        config: { hostname: 'shop.acme.test', recordType: 'A', transport: 'doh', dohUrl: dns.dohUrl, dnssec: true, expected: '203.0.113.10' },
      }),
    };
  },
];

/** Wraps a banner line at ~100 columns, indenting continuation lines under the text after the label. */
function wrap(text: string, width = 100, indent = 14): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = ' '.repeat(indent) + word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Small deterministic PRNG so the history looks the same every run. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Created {
  id: string;
  plan: Plan;
  message: string;
  details: (typeof checkResults.$inferInsert)['details'];
}

/** A monitor to give history to (also used by scripts/dev-checks.ts). */
export interface HistoryItem {
  id: string;
  /** Typical latency (ms). */
  latency: number;
  intervalSeconds: number;
  outage?: Plan['outage'];
  /** Message and details of a successful run, repeated through the history. */
  message: string;
  details: (typeof checkResults.$inferInsert)['details'];
}

/** Rescale the sample run's phase timings so the request-phase chart agrees with this row's latency. */
function scaleTimings(details: HistoryItem['details'], latency: number): HistoryItem['details'] {
  const timings = details?.timings;
  if (!details || !timings?.total) return details;
  const k = latency / timings.total;
  const scaled: Timings = { total: latency };
  for (const phase of ['dns', 'connect', 'tls', 'ttfb', 'download'] as const) {
    const ms = timings[phase];
    if (typeof ms === 'number') scaled[phase] = Math.round(ms * k * 10) / 10;
  }
  return { ...details, timings: scaled };
}

/** 30 days of daily rollups plus raw results for the last 24 hours, with a realistic latency tail. */
export async function backfillHistory(db: DemoKit['ctx']['db'], items: HistoryItem[]) {
  const now = Date.now();
  const startOfToday = now - (now % DAY);
  const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
  const results: Array<typeof checkResults.$inferInsert> = [];
  const daily: Array<typeof monitorDailyStats.$inferInsert> = [];
  const events: Array<typeof monitorEvents.$inferInsert> = [];
  const finals: Array<{ id: string; upSince: number; last?: (typeof results)[number]; runs: number }> = [];

  items.forEach(({ id, message, details, ...plan }, index) => {
    const rand = prng(index + 101);
    // Mostly close to typical, sometimes slower, rarely a real outlier: p50, p95 and p99 come apart.
    const sample = (hour: number) => {
      const diurnal = 1 + 0.25 * Math.sin((2 * Math.PI * (hour - 15)) / 24);
      const r = rand();
      const tail = r > 0.985 ? 4 + rand() * 6 : r > 0.92 ? 1.6 + rand() : 0.8 + rand() * 0.4;
      return Math.max(1, Math.round(plan.latency * diurnal * tail));
    };
    const perDay = Math.round(86_400 / plan.intervalSeconds);
    let upSince = now - HISTORY_DAYS * DAY;
    for (let d = HISTORY_DAYS - 1; d >= 1; d--) {
      const dayStart = startOfToday - d * DAY;
      const down = plan.outage?.daysAgo === d ? Math.ceil((plan.outage.minutes * 60) / plan.intervalSeconds) : 0;
      const avg = plan.latency * (0.9 + rand() * 0.25);
      daily.push({ monitorId: id, day: dayKey(dayStart), total: perDay, up: perDay - down, down, latencySum: avg * perDay, latencyMax: Math.round(plan.latency * (5 + rand() * 5)) });
      if (down && plan.outage) {
        const at = dayStart + (8 + rand() * 10) * 3_600_000;
        upSince = at + plan.outage.minutes * MINUTE;
        events.push({ monitorId: id, fromStatus: 'up', toStatus: 'down', message: plan.outage.message, createdAt: new Date(at) });
        events.push({ monitorId: id, fromStatus: 'down', toStatus: 'up', message, createdAt: new Date(upSince) });
      }
    }
    events.push({ monitorId: id, fromStatus: 'pending', toStatus: 'up', message, createdAt: new Date(now - HISTORY_DAYS * DAY) });

    const step = Math.max(plan.intervalSeconds, 120) * 1000;
    const today = { total: 0, up: 0, latencySum: 0, latencyMax: 0 };
    let last: (typeof results)[number] | undefined;
    let runs = 0;
    for (let t = now - DAY + step; t < now - step; t += step) {
      const latency = sample(new Date(t).getUTCHours() + new Date(t).getUTCMinutes() / 60);
      // Messages such as "Access-Accept in 3ms" quote the sample run's latency; quote this row's instead.
      const text = message.replace(/\bin \d+ms\b/, `in ${latency}ms`);
      last = { monitorId: id, locationId: 'local', status: 'up', latencyMs: latency, message: text, details: scaleTimings(details, latency), createdAt: new Date(t) };
      results.push(last);
      runs++;
      if (t >= startOfToday) {
        today.total++;
        today.up++;
        today.latencySum += latency;
        today.latencyMax = Math.max(today.latencyMax, latency);
      }
    }
    if (today.total) daily.push({ monitorId: id, day: dayKey(now), down: 0, ...today });
    finals.push({ id, upSince, last, runs });
  });

  for (let i = 0; i < results.length; i += 500) await db.insert(checkResults).values(results.slice(i, i + 500));
  for (let i = 0; i < daily.length; i += 500) await db.insert(monitorDailyStats).values(daily.slice(i, i + 500)).onConflictDoNothing();
  if (events.length) await db.insert(monitorEvents).values(events);
  // Leave each monitor up since its last recovery, so the first live check carries the history on
  // instead of starting again from pending.
  for (const { id, upSince, last, runs } of finals) {
    await db
      .update(monitors)
      .set({
        createdAt: new Date(now - HISTORY_DAYS * DAY),
        status: 'up',
        statusChangedAt: new Date(upSince),
        ...(last && { lastCheckAt: last.createdAt, lastLatencyMs: last.latencyMs, lastMessage: last.message }),
      })
      .where(eq(monitors.id, id));
    if (last) {
      await db
        .insert(monitorLocationState)
        .values({ monitorId: id, locationId: 'local', status: 'up', consecutiveSuccesses: runs, lastResultAt: last.createdAt, lastLatencyMs: last.latencyMs, lastMessage: last.message })
        .onConflictDoNothing();
    }
  }
  return results.length;
}

export const seed: DemoSeed = async (kit) => {
  const fakes: Fake[] = [];
  const stop = async () => {
    await Promise.all(fakes.map((f) => f.close().catch(() => undefined)));
  };
  try {
    const started = await Promise.allSettled(STANDS.map((s) => s()));
    const plans: Plan[] = [];
    for (const s of started) {
      if (s.status === 'rejected') {
        kit.log(`Protocol checks: a stand-in server failed to start (${s.reason instanceof Error ? s.reason.message : String(s.reason)})`);
        continue;
      }
      fakes.push(s.value.fake);
      plans.push(s.value.plan(s.value.fake.port));
    }

    // One real run per monitor gives the history its messages, facts and transcripts.
    const samples = await Promise.all(plans.map((p) => runCheck(p.type, p.config, { timeoutMs: 3000 }).catch(() => null)));
    const created: Created[] = [];
    for (const [i, plan] of plans.entries()) {
      try {
        const m = await kit.api<{ id: string }>('POST', '/monitors', {
          name: plan.name,
          type: plan.type,
          intervalSeconds: plan.intervalSeconds,
          timeoutMs: 5000,
          severity: plan.severity ?? 'warning',
          tags: plan.tags,
          serviceId: plan.service ? kit.story.services[plan.service] : undefined,
          channelIds: plan.severity === 'critical' ? [kit.story.opsChannelId] : [],
          config: plan.config,
        });
        const sample = samples[i];
        const ok = sample?.status === 'up';
        created.push({
          id: m.id,
          plan,
          message: ok ? sample.message : `${plan.name.replace(/ \(.*\)$/, '')} check passed`,
          details: ok ? (sample.details ?? null) : null,
        });
      } catch (err) {
        kit.log(`Protocol checks: could not create "${plan.name}" (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (!created.length) {
      await stop();
      return undefined;
    }
    await backfillHistory(
      kit.ctx.db,
      created.map(({ id, plan, message, details }) => ({ id, latency: plan.latency, intervalSeconds: plan.intervalSeconds, outage: plan.outage, message, details })),
    );
    const kinds = created.map((c) => c.plan.name.match(/\(([^)]+)\)$/)?.[1]?.replace(' health', '') ?? c.plan.type);
    return {
      lines: wrap(`Protocols:    ${created.length} monitors on local ${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)} stand-ins, with 30 days of history (/monitors)`),
      stop,
    };
  } catch (err) {
    kit.log(`Protocol checks demo data failed: ${err instanceof Error ? err.message : String(err)}`);
    await stop();
    return undefined;
  }
};
