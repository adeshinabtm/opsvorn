// Demo data for usage metering (/usage), seeded by `pnpm demo` (scripts/demo-pillars.ts) and by
// scripts/dev-metering.ts:
//
// - hourly usage of every product since the start of last month, per team, service, cost center
//   and ingest key, with daily and weekly rhythms, twice-weekly load tests, and the search team's
//   log volume up 80% for the last nine days,
// - three budgets: custom metrics forecast to go over, the whole bill (fine), and the search team's
//   logs (over),
// - ~62k metric series: http.request.duration went from 2,000 to 48,000 series in six days after a
//   user_id tag shipped (with the cardinality spike events it raised), three other large custom
//   metrics carry a tag nobody queries, and 120 metrics nobody has queried for a month,
// - a month of query, ingest-key and cardinality history behind the explorer and recommendations,
// - the edge collector's ingest key held at a 1,000-series cap that folds a new beta client's
//   series into an overflow series.
//
// While the demo runs the seeded series stay active and the edge collector keeps writing.
import { eq, sql } from 'drizzle-orm';
import { rows as queryRows } from '../src/api/helpers';
import { metricCapHits, metricCardinalityDaily, metricKeyUsage, metricMetadata, metricQueryUsage, metricSeriesCaps, usageEvents } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { DAY_MS, dayOf, formatCost, HOUR_MS, monthOf } from '../src/shared/metering';
import { ingestKeyNames, monthModel, sharesBy } from '../src/telemetry/metering/billing';
import { recommendTags, unusedMetrics } from '../src/telemetry/metering/cardinality';
import { writeCursor } from '../src/telemetry/metering/collect';
import { getSettings } from '../src/telemetry/metering/config';
import { flushMeter } from '../src/telemetry/metering/flush';
import { withIngestKey } from '../src/telemetry/metering/hooks';
import { chunk } from '../src/telemetry/metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

export const seed: DemoSeed = (kit) => seedMetering(kit);

// ---------------------------------------------------------------- the story

interface Team {
  team: string;
  /** Main service (hosts, logs, spans and most custom metrics). */
  service: string;
  costCenter: string;
  /** Subsystems with a handful of internal metrics each (nobody queries them). */
  subsystems: string[];
}

const TEAMS = {
  checkout: { team: 'checkout', service: 'checkout', costCenter: 'cc-1002', subsystems: ['inventory', 'cart', 'promo'] },
  payments: { team: 'payments', service: 'payments', costCenter: 'cc-1001', subsystems: ['ledger', 'fraud', 'payouts'] },
  search: { team: 'search', service: 'search', costCenter: 'cc-1003', subsystems: ['indexer', 'ranking', 'suggest'] },
  platform: { team: 'platform', service: 'api-gateway', costCenter: 'cc-1004', subsystems: ['batch', 'scheduler', 'webhooks'] },
} satisfies Record<string, Team>;
type TeamId = keyof typeof TEAMS;
const TEAM_IDS = Object.keys(TEAMS) as TeamId[];

const KEY_NAMES = { k8s: 'k8s-prod-agents', otel: 'checkout-otel-collector', edge: 'edge-collector' } as const;
type Keys = Record<keyof typeof KEY_NAMES, string>;

type Dims = Array<[key: string, values: string[]]>;

interface DemoMetric {
  name: string;
  team: Team;
  /** Tag dimensions: the series are every combination of their values. */
  dims: Dims;
  description: string;
  /** Queries per weekday, the share of them filtering or grouping by each tag, and the aggregations used. */
  queries: number;
  tags: Record<string, number>;
  aggregations: Record<string, number>;
}

const REGIONS = ['us-east-1', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-1'];
const range = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

/** Until six days ago http.request.duration had 2,000 series; then a user_id tag shipped. */
const HTTP_BASE = 2000;
const HTTP_GROWTH = 46_000;
const GROWTH_DAYS = 6;
const USER_IDS = 41_000;

const HTTP: DemoMetric = {
  name: 'http.request.duration',
  team: TEAMS.checkout,
  dims: [
    ['service', ['checkout', 'cart']],
    [
      'endpoint',
      [
        '/cart',
        '/cart/items',
        '/cart/items/{id}',
        '/cart/promo',
        '/cart/merge',
        '/checkout',
        '/checkout/address',
        '/checkout/shipping',
        '/checkout/payment',
        '/checkout/review',
        '/checkout/confirm',
        '/checkout/session',
        '/orders',
        '/orders/{id}',
        '/orders/{id}/receipt',
        '/orders/{id}/cancel',
        '/gift-cards/redeem',
        '/tax/estimate',
        '/shipping/quote',
        '/health',
      ],
    ],
    ['method', ['GET', 'POST']],
    ['status_code', ['200', '201', '400', '404', '500']],
    ['region', REGIONS],
  ],
  description: 'Server-side request latency (OpenTelemetry SDK in the checkout and cart services)',
  queries: 1200,
  tags: { service: 0.9, endpoint: 0.6, status_code: 0.5, method: 0.2, region: 0.3, env: 0.95 },
  aggregations: { p95: 0.5, p99: 0.2, avg: 0.2, count: 0.1 },
};

const LARGE: DemoMetric[] = [
  {
    name: 'acme.payments.gateway_latency',
    team: TEAMS.payments,
    dims: [
      ['gateway', ['stripe', 'adyen', 'braintree', 'paypal']],
      ['card_brand', ['visa', 'mastercard', 'amex', 'discover', 'jcb']],
      ['region', REGIONS],
      ['status', ['approved', 'declined', 'error', 'timeout']],
      ['pod', range(12, (i) => `payments-api-${i + 1}`)],
    ],
    description: 'Payment gateway round trip per gateway, card brand and outcome',
    queries: 300,
    tags: { gateway: 0.8, card_brand: 0.3, status: 0.6, region: 0.2 },
    aggregations: { p95: 0.6, avg: 0.3, p99: 0.1 },
  },
  {
    name: 'acme.search.query_latency',
    team: TEAMS.search,
    dims: [
      ['index', ['products', 'categories', 'brands', 'reviews', 'articles', 'suggestions']],
      ['query_class', ['navigational', 'keyword', 'long_tail', 'typo', 'zero_result']],
      ['region', REGIONS.slice(0, 3)],
      ['shard', range(24, (i) => `shard-${String(i + 1).padStart(2, '0')}`)],
    ],
    description: 'Search query latency per index and query class',
    queries: 240,
    tags: { index: 0.7, query_class: 0.4, region: 0.2 },
    aggregations: { p95: 0.5, p50: 0.3, avg: 0.2 },
  },
  {
    name: 'acme.gateway.upstream_latency',
    team: TEAMS.platform,
    dims: [
      [
        'route',
        [
          '/v1/cart',
          '/v1/cart/items',
          '/v1/checkout',
          '/v1/checkout/confirm',
          '/v1/orders',
          '/v1/orders/{id}',
          '/v1/orders/{id}/cancel',
          '/v1/payments',
          '/v1/payments/{id}',
          '/v1/payments/refund',
          '/v1/search',
          '/v1/search/suggest',
          '/v1/products',
          '/v1/products/{id}',
          '/v1/products/{id}/reviews',
          '/v1/categories',
          '/v1/brands',
          '/v1/users/me',
          '/v1/users/me/addresses',
          '/v1/users/me/orders',
          '/v1/auth/login',
          '/v1/auth/refresh',
          '/v1/auth/logout',
          '/v1/inventory',
          '/v1/shipping/quote',
          '/v1/tax/estimate',
          '/v1/promo/apply',
          '/v1/gift-cards',
          '/v1/wishlist',
          '/v1/health',
        ],
      ],
      ['upstream', ['checkout', 'payments', 'search', 'catalog']],
      ['status_class', ['2xx', '4xx', '5xx']],
    ],
    description: 'API gateway time spent waiting on each upstream',
    queries: 180,
    tags: { route: 0.6, upstream: 0.5, status_class: 0.7 },
    aggregations: { p99: 0.5, avg: 0.5 },
  },
];

/** The edge proxy's request counter, written for real through the edge collector's ingest key. */
const EDGE = 'edge.request.count';
const EDGE_CAP = 1000;
const EDGE_CLIENTS = ['ios', 'android', 'web', 'partner-api', 'android-beta'];
const EDGE_POPS = ['iad', 'ord', 'dfw', 'sjc', 'sea', 'lhr', 'fra', 'ams', 'nrt', 'sin'];
const EDGE_ROUTES = [
  '/',
  '/products',
  '/product/:slug',
  '/cart',
  '/checkout',
  '/search',
  '/account',
  '/orders',
  '/login',
  '/static/app.js',
  '/static/app.css',
  '/static/vendor.js',
  '/images/:id',
  '/api/cart',
  '/api/checkout',
  '/api/search',
  '/api/products',
  '/api/session',
  '/api/recommendations',
  '/api/reviews',
  '/favicon.ico',
  '/robots.txt',
  '/sitemap.xml',
  '/manifest.json',
  '/health',
];
const EDGE_TAGS = { service: 'edge-proxy', env: 'prod', team: 'platform', 'cost-center': TEAMS.platform.costCenter };
const EDGE_QUERY = { queries: 90, tags: { pop: 0.7, route: 0.5 }, aggregations: { sum: 1 } };

/** One sample per client, PoP and route; android-beta comes last, so the cap folds its series. */
function edgeSamples(t: number): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  let i = 0;
  for (const client of EDGE_CLIENTS) {
    for (const pop of EDGE_POPS) {
      for (const route of EDGE_ROUTES) {
        out.push({ name: EDGE, kind: 'count', timestamp: t, value: 20 + ((i++ * 7919) % 400), tags: { ...EDGE_TAGS, pop, route, client }, unit: 'request' });
      }
    }
  }
  return out;
}

const UNUSED_THINGS = ['queue_depth', 'retry_total', 'lag_seconds', 'cache_ratio', 'batch_size', 'worker_busy', 'gc_pause_ms', 'pool_wait_ms', 'dlq_messages', 'sync_errors'];

/** Ten internal metrics per subsystem, 10 to 80 series each, that no query, dashboard or monitor uses. */
function unusedMetricList(): Array<{ name: string; thing: string; team: Team; n: number }> {
  const out: Array<{ name: string; thing: string; team: Team; n: number }> = [];
  TEAM_IDS.forEach((id, ti) =>
    TEAMS[id].subsystems.forEach((sub, si) =>
      UNUSED_THINGS.forEach((thing, k) => {
        const i = 30 * ti + 10 * si + k;
        out.push({ name: `acme.${sub}.${thing}`, thing, team: TEAMS[id], n: 10 + ((i * 37) % 71) });
      }),
    ),
  );
  return out;
}

function thingMeta(thing: string): { type: string; unit: string | null } {
  if (thing === 'retry_total' || thing === 'sync_errors') return { type: 'count', unit: null };
  if (thing === 'lag_seconds') return { type: 'gauge', unit: 'second' };
  if (thing.endsWith('_ms')) return { type: 'gauge', unit: 'millisecond' };
  if (thing === 'cache_ratio') return { type: 'gauge', unit: 'fraction' };
  if (thing === 'queue_depth' || thing === 'dlq_messages') return { type: 'gauge', unit: 'message' };
  return { type: 'gauge', unit: null };
}

const seriesOf = (m: DemoMetric) => m.dims.reduce((n, [, values]) => n * values.length, 1);

// ---------------------------------------------------------------- hourly usage

type Shape = 'flow' | 'steady' | 'level' | 'host' | 'burst';

/** One row of the recordset the usage insert expands into hours (snake_case: jsonb_to_recordset). */
interface UsageSpec {
  product: string;
  ingest_key: string;
  service: string;
  env: string;
  team: string;
  cc: string;
  shape: Shape;
  /** flow/steady/burst: per day; level/host: per hour. */
  base: number;
  /** level: times the active http.request.duration series. */
  extra: number;
  jitter: number;
  spike_days: number;
  spike_factor: number;
  /** Scaled down in the current hour (sums accrue during the hour). */
  partial: boolean;
  seed: number;
}

function usageSpecs(keys: Keys, k8sSeries: Record<TeamId, number>, seats: number): UsageSpec[] {
  const specs: UsageSpec[] = [];
  const add = (
    product: string,
    shape: Shape,
    base: number,
    o: { team?: TeamId; key?: string; service?: string; env?: string; extra?: number; jitter?: number; spikeDays?: number; spikeFactor?: number } = {},
  ) => {
    const team = o.team ? TEAMS[o.team] : undefined;
    specs.push({
      product,
      ingest_key: o.key ?? '',
      service: o.service ?? team?.service ?? '',
      env: o.env ?? (team ? 'prod' : ''),
      team: team?.team ?? '',
      cc: team?.costCenter ?? '',
      shape,
      base,
      extra: o.extra ?? 0,
      jitter: o.jitter ?? (shape === 'flow' ? 0.08 : shape === 'steady' ? 0.03 : 0.01),
      spike_days: o.spikeDays ?? 0,
      spike_factor: o.spikeFactor ?? 1,
      partial: shape === 'flow' || shape === 'steady' || shape === 'burst' || product === 'metric_points',
      seed: specs.length + 1,
    });
  };

  add('seats', 'level', seats, { jitter: 0 });

  // Hosts bill on the busiest hour, so a few more run during the day.
  const hosts: Record<TeamId, number> = { checkout: 14, payments: 10, search: 18, platform: 12 };
  const apm: Record<TeamId, number> = { checkout: 10, payments: 8, search: 12, platform: 6 };
  for (const t of TEAM_IDS) add('infra_hosts', 'host', hosts[t], { team: t });
  add('infra_hosts', 'host', 8, { team: 'platform', env: 'staging' });
  for (const t of TEAM_IDS) add('apm_hosts', 'host', apm[t], { team: t });

  // Custom metrics bill on the average hour; points are one per series every ten seconds.
  for (const t of TEAM_IDS) add('custom_metrics', 'level', k8sSeries[t], { team: t, key: keys.k8s });
  for (const service of ['checkout', 'cart']) add('custom_metrics', 'level', 0, { team: 'checkout', service, key: keys.otel, extra: 0.5 });
  add('custom_metrics', 'level', EDGE_CAP, { team: 'platform', service: 'edge-proxy', key: keys.edge });
  const k8sTotal = TEAM_IDS.reduce((n, t) => n + k8sSeries[t], 0);
  add('metric_points', 'level', k8sTotal * 360, { key: keys.k8s, jitter: 0.02 });
  add('metric_points', 'level', 0, { key: keys.otel, extra: 360, jitter: 0.02 });
  add('metric_points', 'level', EDGE_CAP * 360, { key: keys.edge, jitter: 0.02 });

  // Logs and spans per team, per day; search's logs went up 80% nine days ago.
  const flows: Array<[product: string, perDay: Record<TeamId, number>, spike?: boolean]> = [
    ['logs_indexed', { checkout: 18e6, payments: 11e6, search: 16.7e6, platform: 25e6 }, true],
    ['logs_ingested', { checkout: 9e9, payments: 6e9, search: 14e9, platform: 11e9 }, true],
    ['spans_indexed', { checkout: 5e6, payments: 3e6, search: 4e6, platform: 6e6 }],
    ['spans_ingested', { checkout: 6e9, payments: 4e9, search: 5e9, platform: 7e9 }],
    ['traces', { checkout: 5e6 / 12, payments: 3e6 / 12, search: 4e6 / 12, platform: 6e6 / 12 }],
  ];
  for (const [product, perDay, spike] of flows) {
    for (const t of TEAM_IDS) add(product, 'flow', perDay[t], spike && t === 'search' ? { team: t, spikeDays: 9, spikeFactor: 1.8 } : { team: t });
  }

  add('rum_sessions', 'flow', 18_000, { team: 'checkout', service: 'storefront' });
  add('llm_spans', 'flow', 25_000, { team: 'search' });
  add('profiles', 'steady', 700, { team: 'checkout' });
  add('profiles', 'steady', 700, { team: 'payments' });
  add('check_runs', 'steady', 30_000, { team: 'platform' });
  add('check_runs', 'steady', 12_000, { team: 'payments' });
  add('synthetics_api', 'steady', 8_000, { team: 'payments' });
  add('synthetics_api', 'steady', 6_000, { team: 'checkout' });
  add('synthetics_browser', 'steady', 1_200, { team: 'checkout' });
  add('e2e_runs', 'steady', 600, { team: 'checkout' });
  add('rpa_runs', 'steady', 300, { team: 'payments' });
  // Load tests on Tuesday and Thursday afternoons, and a long soak test on Wednesdays.
  add('loadtest_vu_minutes', 'burst', 12_000, { team: 'checkout' });
  return specs;
}

// ---------------------------------------------------------------- helpers

/** SQL string literal of one of our constants. */
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** SQL text[] literal of our constants (drizzle would expand a JS array into separate parameters). */
const arr = (xs: string[]) => `(array[${xs.map(lit).join(', ')}]::text[])`;

/** jsonb tags of series `g`: every dimension cycles through its values (mixed radix), so tag sets are distinct. */
function tagsSql(fixed: Record<string, string>, dims: Dims): string {
  const parts = Object.entries(fixed).map(([k, v]) => `${lit(k)}, ${lit(v)}`);
  let stride = 1;
  for (const [k, values] of dims) {
    parts.push(`${lit(k)}, ${arr(values)}[(g / ${stride}) % ${values.length} + 1]`);
    stride *= values.length;
  }
  return `jsonb_build_object(${parts.join(', ')})`;
}

/** Deterministic pseudo-random numbers in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A round limit between `lo` and `hi`: two significant figures, or three, or the plain midpoint. */
function nice(x: number, lo = -Infinity, hi = Infinity): number {
  for (const digits of [2, 3]) {
    const v = Number(x.toPrecision(digits));
    if (v > lo && v < hi) return v;
  }
  const mid = Math.round(x);
  return mid > lo && mid < hi ? mid : x;
}

/** Budget limits must be positive: null (no limit) otherwise. */
const limit = (x: number) => (x > 0 ? x : null);

// ---------------------------------------------------------------- seed

async function seedMetering(kit: DemoKit): Promise<DemoPillar> {
  const { ctx } = kit;
  const db = ctx.db;
  const started = Date.now();
  const now = started;
  const cur = now - (now % HOUR_MS);
  const today = now - (now % DAY_MS);
  const hourFraction = (now - cur) / HOUR_MS;
  const d = new Date(now);
  const historyFrom = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  const nowSec = now / 1000;
  const rand = mulberry32(20_261_213);
  const timings: string[] = [];

  /** Runs one part of the seed: a failure is logged and the rest of the demo carries on. */
  const step = async (label: string, fn: () => Promise<void>) => {
    const t0 = Date.now();
    try {
      await fn();
    } catch (err) {
      kit.log(`Usage demo: ${label} failed: ${errorMessage(err)}`);
    }
    timings.push(`${label} ${Date.now() - t0}ms`);
  };

  /** Active http.request.duration series at time t. */
  const httpSeries = (t: number) =>
    HTTP_BASE + Math.floor(HTTP_GROWTH * Math.pow(Math.min(1, Math.max(0, (GROWTH_DAYS - (now - t) / DAY_MS) / GROWTH_DAYS)), 0.8));

  const unused = unusedMetricList();
  const largeOf = (team: Team) => LARGE.filter((m) => m.team === team).reduce((n, m) => n + seriesOf(m), 0);
  const k8sSeries = Object.fromEntries(
    TEAM_IDS.map((t) => [t, largeOf(TEAMS[t]) + unused.filter((u) => u.team === TEAMS[t]).reduce((n, u) => n + u.n, 0)]),
  ) as Record<TeamId, number>;

  const keys: Keys = { k8s: '', otel: '', edge: '' };
  await step('ingest keys', async () => {
    for (const k of Object.keys(KEY_NAMES) as Array<keyof Keys>) {
      const created = await kit.api<{ key?: { id?: string } }>('POST', '/ingest-keys', { name: KEY_NAMES[k] });
      keys[k] = created.key?.id ?? '';
    }
  });

  await step('settings', async () => {
    if (kit.story.opsChannelId) await kit.api('PUT', '/usage/settings', { cardinalityChannelIds: [kit.story.opsChannelId] });
  });

  await step('hourly usage', async () => {
    const [people] = queryRows<{ n: number }>(await db.execute(sql`select count(*)::int as n from users where kind = 'human' and role <> 'viewer'`));
    const specs = usageSpecs(keys, k8sSeries, people?.n ?? 0);
    const fromI = historyFrom / HOUR_MS;
    const toI = cur / HOUR_MS;
    const growth = sql.raw(`(${HTTP_BASE} + ${HTTP_GROWTH} * power(greatest(0, least(1, (${GROWTH_DAYS} - t.age) / ${GROWTH_DAYS})), 0.8))`);
    await db.execute(sql`
      insert into usage_hourly (hour, product, ingest_key, service, env, team, tags, tags_key, quantity, updated_at)
      select to_timestamp(h.i * 3600), s.product, s.ingest_key, s.service, s.env, s.team,
        case when s.cc = '' then '{}'::jsonb else jsonb_build_object('cost-center', s.cc) end,
        case when s.cc = '' then '' else 'cost-center:' || s.cc end,
        round(q.v), now()
      from jsonb_to_recordset(${JSON.stringify(specs)}::jsonb) as s(product text, ingest_key text, service text, env text, team text, cc text,
        shape text, base float8, extra float8, jitter float8, spike_days float8, spike_factor float8, partial boolean, seed float8)
      cross join generate_series(${fromI}::bigint, ${toI}::bigint) as h(i)
      cross join lateral (
        select (h.i % 24)::float8 as hod, ((h.i / 24 + 3) % 7 + 1)::int as dow,
          (${nowSec}::float8 - h.i::float8 * 3600) / 86400 as age,
          sin(h.i::float8 * 12.9898 + s.seed * 78.233) * 43758.5453 as x
      ) t
      cross join lateral (select t.x - floor(t.x) as r) n
      cross join lateral (
        select (case s.shape
          when 'flow' then s.base / 24 * (1 + 0.35 * cos(2 * pi() * (t.hod - 15) / 24)) * (case when t.dow >= 6 then 0.8 else 1 end)
            * (1 - s.jitter + 2 * s.jitter * n.r) * (case when t.age < s.spike_days then s.spike_factor else 1 end)
          when 'steady' then s.base / 24 * (1 - s.jitter + 2 * s.jitter * n.r)
          when 'level' then (s.base + s.extra * ${growth}) * (1 - s.jitter + 2 * s.jitter * n.r)
          when 'host' then s.base * (1 + 0.12 * cos(2 * pi() * (t.hod - 15) / 24)) + (n.r - 0.5)
          when 'burst' then (case
            when t.dow in (2, 4) and t.hod = 14 then s.base * (0.9 + 0.2 * n.r)
            when t.dow = 3 and t.hod in (16, 17) then 3 * s.base * (0.9 + 0.2 * n.r)
            else 0 end)
          else 0 end) * (case when s.partial and h.i = ${toI}::bigint then ${hourFraction}::float8 else 1 end) as v
      ) q
      where round(q.v) > 0
      on conflict do nothing`);
  });

  await step('metric series', async () => {
    const insert = (name: string, count: number, tags: string, createdAt: string) =>
      db.execute(
        sql.raw(`insert into metric_series (name, hash, tags, host, created_at, last_seen_at)
          select ${lit(name)}, md5(${lit(`metering-demo:${name}:`)} || g::text), ${tags}, null, ${createdAt}, now()
          from generate_series(0, ${count - 1}) as g
          on conflict do nothing`),
      );
    const fixed = (t: Team, service = true): Record<string, string> => ({
      ...(service ? { service: t.service } : {}),
      env: 'prod',
      team: t.team,
      'cost-center': t.costCenter,
    });
    const daysAgo = (n: number) => `to_timestamp(${Math.round(nowSec - n * 86400)})`;
    // A user id per request: the 2,000 original series plus one per (series, user) seen since the tag shipped.
    const userId = `case when g >= ${HTTP_BASE} then jsonb_build_object('user_id', 'u-' || ((g::bigint * 7919) % ${USER_IDS})::text) else '{}'::jsonb end`;
    const httpCreated = `case when g < ${HTTP_BASE} then ${daysAgo(45)}
      else to_timestamp(${nowSec} - (${GROWTH_DAYS} - ${GROWTH_DAYS} * power((g + 1 - ${HTTP_BASE})::float8 / ${HTTP_GROWTH}, 1.25)) * 86400) end`;
    await insert(HTTP.name, HTTP_BASE + HTTP_GROWTH, `${tagsSql(fixed(HTTP.team, false), HTTP.dims)} || ${userId}`, httpCreated);
    for (const m of LARGE) await insert(m.name, seriesOf(m), tagsSql(fixed(m.team), m.dims), daysAgo(45));
    const list = unused.map((u) => ({ name: u.name, service: u.team.service, team: u.team.team, cc: u.team.costCenter, n: u.n }));
    await db.execute(sql`
      insert into metric_series (name, hash, tags, host, created_at, last_seen_at)
      select m.name, md5('metering-demo:' || m.name || ':' || g::text),
        jsonb_build_object('service', m.service, 'env', 'prod', 'team', m.team, 'cost-center', m.cc, 'worker', 'worker-' || g::text),
        null, ${sql.raw(daysAgo(60))}, now()
      from jsonb_to_recordset(${JSON.stringify(list)}::jsonb) as m(name text, service text, team text, cc text, n int)
      cross join lateral generate_series(0, m.n - 1) as g
      on conflict do nothing`);
    await db
      .insert(metricMetadata)
      .values([
        { name: HTTP.name, type: 'distribution', unit: 'millisecond', description: HTTP.description },
        ...LARGE.map((m) => ({ name: m.name, type: 'distribution', unit: 'millisecond', description: m.description })),
        { name: EDGE, type: 'count', unit: 'request', description: 'Requests served by the edge proxy per PoP, route and client' },
        ...unused.map((u) => ({ name: u.name, ...thingMeta(u.thing), description: null })),
      ])
      .onConflictDoNothing();
  });

  await step('query history', async () => {
    const rows: Array<typeof metricQueryUsage.$inferInsert> = [];
    const queried = [HTTP, ...LARGE, { name: EDGE, ...EDGE_QUERY }];
    for (let ago = 29; ago >= 0; ago--) {
      const dayStart = today - ago * DAY_MS;
      const dow = new Date(dayStart).getUTCDay();
      const weekend = dow === 0 || dow === 6;
      const share = ago === 0 ? Math.max(0.05, (now - today) / DAY_MS) : 1;
      for (const m of queried) {
        const queries = Math.max(1, Math.round(m.queries * (0.8 + 0.4 * rand()) * (weekend ? 0.6 : 1) * share));
        const count = (s: number) => Math.round(queries * s);
        const last = ago === 0 ? now - 5 * 60_000 : dayStart + 17 * HOUR_MS + Math.floor(rand() * 60) * 60_000;
        rows.push({
          day: dayOf(dayStart),
          metric: m.name,
          queries,
          tags: Object.fromEntries(Object.entries(m.tags).map(([k, s]) => [k, count(s)])),
          aggregations: Object.fromEntries(Object.entries(m.aggregations).map(([k, s]) => [k, count(s)])),
          lastQueriedAt: new Date(last),
        });
      }
    }
    await db.insert(metricQueryUsage).values(rows).onConflictDoNothing();
  });

  await step('ingest key history', async () => {
    if (!keys.k8s || !keys.otel || !keys.edge) return;
    const rows: Array<typeof metricKeyUsage.$inferInsert> = [];
    for (let ago = 6; ago >= 0; ago--) {
      const dayStart = today - ago * DAY_MS;
      const day = dayOf(dayStart);
      const share = ago === 0 ? (now - today) / DAY_MS : 1;
      const points = (series: number) => Math.round(series * 8640 * share);
      rows.push({ day, metric: HTTP.name, ingestKey: keys.otel, points: points(httpSeries(Math.min(dayStart + DAY_MS, now))) });
      for (const m of LARGE) rows.push({ day, metric: m.name, ingestKey: keys.k8s, points: points(seriesOf(m)) });
      for (const u of unused) rows.push({ day, metric: u.name, ingestKey: keys.k8s, points: points(u.n) });
      rows.push({ day, metric: EDGE, ingestKey: keys.edge, points: points(EDGE_CAP) });
    }
    for (const part of chunk(rows, 500)) await db.insert(metricKeyUsage).values(part).onConflictDoNothing();
  });

  await step('cardinality history', async () => {
    const rows: Array<typeof metricCardinalityDaily.$inferInsert> = [];
    const ones = { service: 1, env: 1, team: 1, 'cost-center': 1 };
    const dimCounts = (dims: Dims) => Object.fromEntries(dims.map(([k, v]) => [k, v.length]));
    for (let ago = 30; ago >= 1; ago--) {
      const dayStart = today - ago * DAY_MS;
      const day = dayOf(dayStart);
      const series = httpSeries(dayStart + DAY_MS);
      const users = Math.min(series - HTTP_BASE, USER_IDS);
      rows.push({
        day,
        metric: HTTP.name,
        series,
        newSeries: Math.max(0, series - httpSeries(dayStart)),
        tagValues: { ...(users > 0 ? { user_id: users } : {}), ...ones, ...dimCounts(HTTP.dims) },
      });
      for (const m of LARGE) rows.push({ day, metric: m.name, series: seriesOf(m), newSeries: 0, tagValues: { ...ones, ...dimCounts(m.dims) } });
      rows.push({ day, metric: EDGE, series: EDGE_CAP, newSeries: 0, tagValues: { ...ones, pop: EDGE_POPS.length, route: EDGE_ROUTES.length, client: 4 } });
    }
    await db.insert(metricCardinalityDaily).values(rows).onConflictDoNothing();

    // The spike events the hourly cardinality check raised while the user_id tag rolled out.
    const settings = await getSettings(ctx);
    const endOfDay = (ago: number) => httpSeries(Math.min(today - ago * DAY_MS + DAY_MS, now));
    const events: Array<typeof usageEvents.$inferInsert> = [];
    for (let ago = 6; ago >= 2; ago--) {
      const history = Array.from({ length: 7 }, (_, k) => endOfDay(ago + 1 + k)).sort((a, b) => a - b);
      const baseline = history[3];
      const dayStart = today - ago * DAY_MS;
      for (let h = 0; h < 24; h++) {
        // The check runs a few minutes past every hour; one event per metric and day.
        const at = dayStart + h * HOUR_MS + 5 * 60_000;
        const series = httpSeries(at);
        if (series < Math.max(1, baseline) * settings.cardinalitySpikeFactor || series - baseline < settings.cardinalitySpikeMinSeries) continue;
        const day = dayOf(dayStart);
        events.push({
          kind: 'cardinality_spike',
          severity: 'warning',
          title: `Cardinality spike on ${HTTP.name}: ${series.toLocaleString('en-US')} active series, usually ${Math.round(baseline).toLocaleString('en-US')}`,
          product: 'custom_metrics',
          metric: HTTP.name,
          details: { series, baseline, topTag: 'user_id', day },
          dedupKey: `cardinality_spike:${HTTP.name}:${day}`,
          createdAt: new Date(at),
        });
        break;
      }
    }
    if (events.length) await db.insert(usageEvents).values(events).onConflictDoNothing();
  });

  await step('series cap', async () => {
    if (!keys.edge) return;
    const cap = await kit.api<{ id: string }>('POST', '/usage/metrics/caps', { scope: 'key', target: keys.edge, maxSeries: EDGE_CAP, policy: 'aggregate', enabled: true });
    const capSince = new Date(now - 14 * DAY_MS);
    await db.update(metricSeriesCaps).set({ createdAt: capSince, updatedAt: capSince }).where(eq(metricSeriesCaps.id, cap.id));

    // android-beta shipped four hours ago: its 250 new series have been folded since.
    const keyName = (await ingestKeyNames(ctx)).get(keys.edge) ?? KEY_NAMES.edge;
    const examples = Array.from({ length: 5 }, (_, i) => ({
      metric: EDGE,
      ...EDGE_TAGS,
      pop: EDGE_POPS[(i * 3) % EDGE_POPS.length]!,
      route: EDGE_ROUTES[(i * 7) % EDGE_ROUTES.length]!,
      client: 'android-beta',
    }));
    const hits: Array<typeof metricCapHits.$inferInsert> = [];
    const events: Array<typeof usageEvents.$inferInsert> = [];
    for (let ago = 4; ago >= 0; ago--) {
      const hour = new Date(cur - ago * HOUR_MS);
      const aggregated = Math.round(250 * 360 * (0.9 + 0.2 * rand()) * (ago === 0 ? hourFraction : 1));
      hits.push({ capId: cap.id, hour, dropped: 0, aggregated, blockedSeries: 250, metrics: { [EDGE]: aggregated }, examples });
      // The current hour's event comes from the real write below.
      if (ago === 0) continue;
      events.push({
        kind: 'cap_hit',
        severity: 'warning',
        title: `Series cap of ${EDGE_CAP.toLocaleString('en-US')} reached for ingest key ${keyName}: new series are folded into an overflow series`,
        product: 'custom_metrics',
        metric: EDGE,
        capId: cap.id,
        details: { scope: 'key', target: keys.edge, maxSeries: EDGE_CAP, policy: 'aggregate', hour: hour.toISOString(), topMetrics: [EDGE], examples: examples.slice(0, 3) },
        dedupKey: `cap_hit:${cap.id}:${hour.toISOString()}`,
        createdAt: new Date(hour.getTime() + 60_000),
      });
    }
    await db.insert(metricCapHits).values(hits).onConflictDoNothing();
    await db.insert(usageEvents).values(events).onConflictDoNothing();

    // Real writes through the key: 1,000 series are admitted, android-beta's 250 are folded.
    await withIngestKey(keys.edge, () => ingestMetrics(ctx, edgeSamples(Date.now())));
    await flushMeter(ctx);
    await db.execute(sql`update metric_series
      set created_at = case when tags->>'overflow' = 'true' then ${new Date(cur - 4 * HOUR_MS).toISOString()}::timestamptz else ${new Date(now - 30 * DAY_MS).toISOString()}::timestamptz end
      where name = ${EDGE}`);
  });

  await step('prices', async () => {
    // Sample internal rates: Opsvorn has no prices of its own.
    const rates = { infra_hosts: 6, apm_hosts: 9, custom_metrics: 1.5, logs_ingested: 0.08, logs_indexed: 0.5, spans_ingested: 0.05, synthetics_browser: 4 };
    for (const [product, unitPrice] of Object.entries(rates)) await kit.api('PUT', `/usage/prices/${product}`, { unitPrice });
  });

  let forecast = 0;
  let budgetCount = 0;
  await step('budgets', async () => {
    const model = await monthModel(ctx, monthOf(now), { now, previous: false });
    forecast = model.products.reduce((n, p) => n + p.forecastCost, 0);
    const metrics = model.products.find((p) => p.product.id === 'custom_metrics');
    const logs = model.products.find((p) => p.product.id === 'logs_ingested');
    if (!metrics || !logs || !forecast) return;
    const shares = await sharesBy(ctx, model, 'team', { product: 'logs_ingested' });
    const search = shares.get('logs_ingested')?.get('search') ?? 0;
    const channelIds = kit.story.opsChannelId ? [kit.story.opsChannelId] : [];
    const budgets = [
      // Custom metrics are forecast to go over the soft limit before the month ends.
      {
        name: 'Custom metrics',
        product: 'custom_metrics',
        softLimit: limit(nice((metrics.cost + metrics.forecastCost) / 2, metrics.cost, metrics.forecastCost)),
        hardLimit: limit(nice(metrics.forecastCost * 1.25)),
        channelIds,
      },
      { name: 'Monthly bill', product: '*', softLimit: limit(nice(forecast * 1.2)), hardLimit: limit(nice(forecast * 1.5)), channelIds },
      // The search team's logs are already over: its volume went up 80% nine days ago.
      {
        name: 'Search team logs',
        product: 'logs_ingested',
        dimension: 'team',
        dimensionValue: 'search',
        softLimit: limit(nice(logs.cost * search * 0.8)),
        hardLimit: limit(nice(logs.forecastCost * search * 1.5)),
        channelIds,
        pageServiceId: kit.story.services.search || null,
      },
    ];
    for (const b of budgets) {
      await kit.api('POST', '/usage/budgets', { measure: 'cost', ...b });
      budgetCount++;
    }
  });

  await step('collector cursors', async () => {
    // The collectors recount only the last hour or two instead of replacing a day of seeded usage.
    const done = { hour: cur - HOUR_MS };
    for (const name of ['final:seats', 'final:infra_hosts', 'final:custom_metrics', 'recount:spans', 'recount:logs_ingested', 'recount:spans_ingested', 'recount:rum_sessions', 'recount:llm_spans', 'recount:profiles']) {
      await writeCursor(ctx, name, done);
    }
  });

  let recommendations = 0;
  let unusedCount = 0;
  await step('recommendations', async () => {
    const [recs, idle] = await Promise.all([recommendTags(ctx), unusedMetrics(ctx)]);
    recommendations = recs.length;
    unusedCount = idle.rows.length;
  });

  const elapsed = Date.now() - started;
  if (elapsed > 5000) kit.log(`Usage demo: seeding took ${(elapsed / 1000).toFixed(1)}s (${timings.join(', ')})`);

  // ---------------------------------------------------------------- live

  // Seeded series are refreshed once an hour so they stay active, and the edge collector keeps
  // writing (and hitting its cap) every 20 minutes.
  const names = [HTTP.name, ...LARGE.map((m) => m.name), ...unused.map((u) => u.name)];
  let timer: NodeJS.Timeout | null = null;
  let inflight: Promise<void> | null = null;
  let warned = false;
  const refresh = () => {
    if (inflight) return;
    inflight = (async () => {
      try {
        await db.execute(sql`update metric_series set last_seen_at = now() where name = any(${sql.raw(arr(names))}) and last_seen_at < date_trunc('hour', now())`);
        if (keys.edge) await withIngestKey(keys.edge, () => ingestMetrics(ctx, edgeSamples(Date.now())));
      } catch (err) {
        if (!warned) kit.log(`Usage demo: live refresh failed: ${errorMessage(err)}`);
        warned = true;
      } finally {
        inflight = null;
      }
    })();
  };

  const pad = (label: string) => label.padEnd(14);
  const parts = [
    forecast ? `${formatCost(forecast)} forecast this month` : '',
    budgetCount ? `${budgetCount} budgets (custom metrics are forecast to go over)` : '',
    recommendations ? `${recommendations} tag recommendations` : '',
    unusedCount ? `${unusedCount} unused metrics` : '',
  ].filter(Boolean);
  return {
    lines: [`${pad('Usage:')}${parts.length ? `${parts.join(', ')} ` : ''}(/usage)`],
    start: () => {
      if (timer) return;
      timer = setInterval(refresh, 20 * 60_000);
      timer.unref();
    },
    stop: async () => {
      if (timer) clearInterval(timer);
      timer = null;
      await inflight;
    },
  };
}
