// Demo data of the Data explorer (team "sql"), seeded by `pnpm demo` (scripts/demo-pillars.ts) and by
// scripts/dev-sql.ts:
//   - reference.customers (customers.csv: 24 API customers with tier, plan, region, ARR and account
//     manager) and reference.service_owners (telemetry service → on-call service and team);
//   - the API gateway's access logs, which carry the customer id: 90 minutes of history written
//     through the logs store, then a live trickle. Since the Stripe outage began (34 minutes before
//     the story start), enterprise checkouts, which charge the card on file through Stripe, time out
//     with 504s;
//   - shared saved queries that join telemetry with the reference tables and on-call data, a
//     materialized view, a weekly report to the ops channel (run once now), and a SQL monitor on the
//     checkout 5xx rate per customer tier that pages Checkout (enterprise alerts while the outage lasts).
// Under 5 s, and it never throws: a failing step is logged and skipped.
import { writeLogs } from '../src/telemetry/logs/store';
import type { LogInput } from '../src/telemetry/types';
import type { DemoKit, DemoSeed } from './demo-kit';

type Json = Record<string, any>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Requests are drawn per 10-second slot, so the backfill and the live feed write the same data. */
const SLOT = 10 * SECOND;
const HISTORY = 90 * MINUTE;
const LIVE_EVERY = 15 * SECOND;
/** The Stripe outage of the demo story began this long before the start (see DemoKit.start). */
const OUTAGE_LEAD = 34 * MINUTE;
/** Gateway timeout of a checkout waiting on Stripe. */
const TIMEOUT_MS = 9_000;

type Tier = 'enterprise' | 'business' | 'starter';

interface Customer {
  id: string;
  name: string;
  tier: Tier;
  plan: string;
  region: string;
  arr: number;
  manager: string;
  since: string;
  /** Requests per minute. */
  rpm: number;
  /** Latency multiplier (big catalogs and carts are slower). */
  slow: number;
}

const customer = (id: number, name: string, tier: Tier, region: string, arr: number, manager: string, since: string, rpm: number, slow = 1): Customer => ({
  id: `cus_${id}`,
  name,
  tier,
  plan: tier === 'enterprise' ? 'Enterprise (annual)' : tier === 'business' ? 'Business (monthly)' : 'Starter',
  region,
  arr,
  manager,
  since,
  rpm,
  slow,
});

const CUSTOMERS: Customer[] = [
  customer(1001, 'Bluefin Logistics', 'enterprise', 'us-east', 420_000, 'Maya Chen', '2019-04-02', 6.2),
  customer(1002, 'Granite Peak Outfitters', 'enterprise', 'us-west', 310_000, 'Maya Chen', '2020-01-15', 5.1, 1.6),
  customer(1003, 'Copperleaf Health', 'enterprise', 'eu-west', 515_000, 'Luis Ortega', '2018-09-30', 4.8),
  customer(1004, 'Tidewater Marine', 'enterprise', 'us-east', 268_000, 'Luis Ortega', '2021-06-11', 4.4),
  customer(1005, 'Saffron Kitchens', 'enterprise', 'ap-southeast', 240_000, 'Priya Nair', '2021-11-03', 4.9),
  customer(1006, 'Redwood Furniture', 'enterprise', 'us-west', 355_000, 'Priya Nair', '2020-08-21', 5.0, 1.3),
  customer(1101, 'Harbor Lane Books', 'business', 'us-east', 48_000, 'Tom Becker', '2022-02-14', 2.4),
  customer(1102, 'Ironwood Tools', 'business', 'us-west', 61_000, 'Tom Becker', '2021-09-09', 2.8, 2.4),
  customer(1103, 'Kestrel Travel', 'business', 'eu-west', 39_000, 'Tom Becker', '2022-07-19', 1.9),
  customer(1104, 'Lumen Home', 'business', 'eu-west', 52_000, 'Ana Ruiz', '2023-01-05', 2.2),
  customer(1105, 'Nimbus Fitness', 'business', 'us-east', 44_000, 'Ana Ruiz', '2022-10-27', 2.0),
  customer(1106, 'Orchid Beauty', 'business', 'ap-southeast', 36_000, 'Ana Ruiz', '2023-03-12', 1.7),
  customer(1107, 'Quarry Hardware', 'business', 'us-west', 57_000, 'Tom Becker', '2021-12-01', 2.5, 1.4),
  customer(1108, 'Verdant Gardens', 'business', 'eu-west', 41_000, 'Ana Ruiz', '2023-05-23', 2.1),
  customer(1201, 'Driftwood Media', 'starter', 'us-east', 6_000, 'Self-serve', '2024-01-08', 0.8),
  customer(1202, 'Evergreen Grocers', 'starter', 'us-west', 7_200, 'Self-serve', '2023-11-17', 0.9),
  customer(1203, 'Foxglove Apparel', 'starter', 'eu-west', 4_800, 'Self-serve', '2024-03-02', 0.6),
  customer(1204, 'Juniper Pet Supply', 'starter', 'us-east', 5_400, 'Self-serve', '2024-02-20', 0.7),
  customer(1205, 'Maple & Rye Bakery', 'starter', 'eu-west', 3_600, 'Self-serve', '2024-05-14', 0.5),
  customer(1206, 'Pinecone Toys', 'starter', 'us-west', 6_600, 'Self-serve', '2023-12-09', 0.8, 1.8),
  customer(1207, 'Umber Coffee', 'starter', 'ap-southeast', 4_200, 'Self-serve', '2024-04-28', 0.6),
  customer(1208, 'Willow Baby', 'starter', 'us-east', 5_000, 'Self-serve', '2024-06-03', 0.7),
  customer(1209, 'Yarrow Wellness', 'starter', 'eu-west', 3_900, 'Self-serve', '2024-07-22', 0.5),
  customer(1210, 'Zephyr Cycles', 'starter', 'us-west', 4_500, 'Self-serve', '2024-08-30', 0.6),
];

/** customers.csv, quoted like a CRM export. */
function customersCsv(): string {
  const cell = (v: string | number) => (typeof v === 'string' && /[",\s]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v));
  const lines = ['customer_id,name,tier,plan,region,arr_usd,account_manager,customer_since'];
  for (const c of CUSTOMERS) lines.push([c.id, c.name, c.tier, c.plan, c.region, c.arr, c.manager, c.since].map(cell).join(','));
  return `${lines.join('\n')}\n`;
}

/** Telemetry service → the on-call service that is paged for it, and the owning team. */
const SERVICE_OWNERS_CSV = `service,oncall_service,team,slack_channel
web-frontend,Storefront,Web,#storefront
catalog,Storefront,Web,#storefront
recommendations,Search,Discovery,#search-team
search,Search,Discovery,#search-team
checkout,Checkout,Commerce,#commerce-oncall
order-worker,Checkout,Commerce,#commerce-oncall
payments,Payments,Payments,#payments-oncall
api-gateway,Infrastructure,Platform,#platform
`;

// ------------------------------------------------------------------ gateway access logs

interface Route {
  method: 'GET' | 'POST';
  route: string;
  share: number;
  ms: number;
}

const ROUTES: Route[] = [
  { method: 'GET', route: '/v2/products', share: 0.42, ms: 38 },
  { method: 'GET', route: '/v2/search', share: 0.23, ms: 95 },
  { method: 'POST', route: '/v2/cart', share: 0.15, ms: 55 },
  { method: 'POST', route: '/v2/checkout', share: 0.2, ms: 320 },
];
const GATEWAY_HOSTS = ['k8s-node-a2', 'k8s-node-b2'];

function seedOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Uniform in [0, 1) for (seed, index): the same slot always gets the same requests. */
function uniform(seed: number, index: number): number {
  let h = (Math.imul(seed, 0x9e3779b1) ^ (index >>> 0)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13) ^ Math.floor(index / 4_294_967_296), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4_294_967_296;
}

function poisson(lambda: number, seed: number, index: number): number {
  const limit = Math.exp(-lambda);
  let p = 1;
  let n = -1;
  do {
    n++;
    p *= uniform(seed, index * 64 + n);
  } while (p > limit && n < 60);
  return n;
}

/** Share of enterprise checkouts that time out, `since` ms into the Stripe outage (ramps up over 12 minutes). */
function timeoutShare(since: number): number {
  return since < 0 ? 0 : 0.06 + 0.24 * Math.min(1, since / (12 * MINUTE));
}

/** The access logs of the gateway in slot `k` (requests in [k * SLOT, (k + 1) * SLOT)). */
function slotLogs(k: number, outageAt: number): LogInput[] {
  const out: LogInput[] = [];
  for (const c of CUSTOMERS) {
    const seed = seedOf(c.id);
    const n = poisson((c.rpm * SLOT) / MINUTE, seed, k);
    for (let j = 0; j < n; j++) {
      const u = (salt: number) => uniform(seed ^ salt, k * 64 + j);
      const at = k * SLOT + Math.floor(u(0x11) * SLOT);
      let pick = u(0x22);
      const route = ROUTES.find((r) => (pick -= r.share) < 0) ?? ROUTES[0]!;
      // log-normal around the route's median
      const z = Math.sqrt(-2 * Math.log(Math.max(u(0x33), 1e-9))) * Math.cos(2 * Math.PI * u(0x44));
      let ms = Math.round(route.ms * c.slow * Math.exp(0.45 * z));
      let status = 200;
      if (u(0x55) < 0.02) {
        status = route.method === 'GET' ? 404 : 422;
        ms = Math.round(ms * 0.3) + 2;
      } else if (route.route !== '/v2/checkout' && u(0x66) < 0.003) {
        status = 500;
      } else if (route.route === '/v2/checkout' && c.tier === 'enterprise' && u(0x77) < timeoutShare(at - outageAt)) {
        status = 504;
        ms = TIMEOUT_MS + Math.round(u(0x88) * 400);
      } else if (route.method === 'POST' && status === 200) {
        status = route.route === '/v2/checkout' ? 201 : 200;
      }
      out.push({
        timestamp: at,
        status: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
        message: `${route.method} ${route.route} ${status} ${ms}ms${status === 504 ? ' upstream checkout timed out waiting for payments' : ''}`,
        service: 'api-gateway',
        host: GATEWAY_HOSTS[(k + j) % GATEWAY_HOSTS.length]!,
        source: 'envoy',
        env: 'prod',
        attributes: {
          'customer.id': c.id,
          'http.method': route.method,
          'http.route': route.route,
          'http.status_code': status,
          duration_ms: ms,
          'client.region': c.region,
        },
        tags: { team: 'platform', kind: 'access-log' },
      });
    }
  }
  return out;
}

/** Writes the gateway logs of the slots in [fromSlot, toSlot) in batches; returns how many were written. */
async function writeSlots(kit: DemoKit, fromSlot: number, toSlot: number, outageAt: number): Promise<number> {
  let batch: LogInput[] = [];
  let written = 0;
  for (let k = fromSlot; k < toSlot; k++) {
    batch.push(...slotLogs(k, outageAt));
    if (batch.length >= 2000 || k === toSlot - 1) {
      await writeLogs(kit.ctx, batch);
      written += batch.length;
      batch = [];
    }
  }
  return written;
}

// ------------------------------------------------------------------ saved queries

const sql = (s: TemplateStringsArray) => s[0]!.trim().replace(/^ {4}/gm, '');

interface DemoQuery {
  key: string;
  name: string;
  description: string;
  sql: string;
  params?: Record<string, string>;
  view: Json;
}

const QUERIES: DemoQuery[] = [
  {
    key: 'errors',
    name: 'Error rate by service with the on-call owner',
    description: 'Error logs per service (50 logs or more) joined with reference.service_owners and who is on call for it right now.',
    sql: sql`
    WITH errors AS (
      SELECT service, count(*) AS logs, count_if(status IN ('error', 'critical')) AS errors
      FROM logs
      GROUP BY service
      HAVING count(*) >= 50
    )
    SELECT e.service, o.team, e.logs, e.errors,
           round(100.0 * e.errors / e.logs, 2) AS error_pct,
           o.oncall_service AS paged_service,
           n.user_name AS on_call_now
    FROM errors e
    LEFT JOIN reference.service_owners o ON o.service = e.service
    LEFT JOIN oncall_now n ON n.service_name = o.oncall_service AND n.level = 1 AND n.user_id IS NOT NULL
    ORDER BY error_pct DESC`,
    view: { chart: 'bar', x: 'service', y: ['error_pct'] },
  },
  {
    key: 'customers',
    name: 'Top customers by p95 latency',
    description: 'API gateway access logs joined with reference.customers (customers.csv): the customers with the slowest requests.',
    sql: sql`
    SELECT c.name AS customer, c.tier, c.account_manager,
           count(*) AS requests,
           round(p95(CAST(l.attributes['duration_ms'] AS number))) AS p95_ms,
           count_if(CAST(l.attributes['http.status_code'] AS number) >= 500) AS errors_5xx
    FROM logs l
    JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
    WHERE l.service = 'api-gateway'
    GROUP BY c.name, c.tier, c.account_manager
    ORDER BY p95_ms DESC
    LIMIT 10`,
    view: { chart: 'toplist', x: 'customer', y: ['p95_ms'] },
  },
  {
    key: 'tiers',
    name: 'Checkout 5xx rate by customer tier',
    description: 'Every 5 minutes: the share of POST /v2/checkout requests that failed on our side, by customer tier.',
    sql: sql`
    SELECT time_bucket(interval '5 minutes', l.ts) AS bucket, c.tier,
           count(*) AS checkouts,
           round(100.0 * count_if(CAST(l.attributes['http.status_code'] AS number) >= 500)
                 / count(*), 2) AS error_pct
    FROM logs l
    JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
    WHERE l.service = 'api-gateway' AND l.attributes['http.route'] = '/v2/checkout'
    GROUP BY bucket, c.tier
    ORDER BY bucket`,
    view: { chart: 'line', x: 'bucket', y: ['error_pct'], series: 'tier' },
  },
  {
    key: 'mix',
    name: 'Gateway requests by tier and status',
    description: 'A pivot: requests per customer tier (rows) and HTTP status class (columns).',
    sql: sql`
    SELECT c.tier, c.region,
           CASE WHEN CAST(l.attributes['http.status_code'] AS number) >= 500 THEN '5xx'
                WHEN CAST(l.attributes['http.status_code'] AS number) >= 400 THEN '4xx'
                ELSE '2xx' END AS class,
           count(*) AS requests
    FROM logs l
    JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
    WHERE l.service = 'api-gateway'
    GROUP BY 1, 2, 3`,
    view: { chart: 'table', pivot: { rows: ['tier'], cols: ['class'], value: 'requests', agg: 'sum' } },
  },
  {
    key: 'incidents',
    name: 'Incidents per team, last 30 days',
    description: 'Incidents by owning team (reference.service_owners) and severity, with the average time to resolve.',
    sql: sql`
    WITH teams AS (
      SELECT DISTINCT oncall_service, team FROM reference.service_owners
    )
    SELECT coalesce(t.team, 'unowned') AS team, i.severity,
           count(DISTINCT i.id) AS incidents,
           round(avg(i.duration_seconds) / 60, 1) AS avg_minutes_to_resolve
    FROM incidents i
    JOIN incident_services s ON s.incident_id = i.id
    LEFT JOIN teams t ON t.oncall_service = s.service_name
    WHERE i.created_at > now() - interval '30 days'
    GROUP BY 1, 2
    ORDER BY incidents DESC`,
    view: { chart: 'bar', x: 'team', y: ['incidents'], series: 'severity', stacked: true },
  },
  {
    key: 'llm',
    name: 'LLM cost by model',
    description: 'Calls, tokens and cost per model of the AI apps (pick a longer time range for the whole day).',
    sql: sql`
    SELECT coalesce(model, request_model) AS model, provider,
           count(*) AS calls,
           sum(total_tokens) AS tokens,
           round(sum(cost_usd), 4) AS cost_usd,
           round(p95(duration_ms)) AS p95_ms
    FROM llm_spans
    WHERE kind = 'llm'
    GROUP BY 1, provider
    ORDER BY cost_usd DESC NULLS LAST`,
    view: { chart: 'pie', x: 'model', y: ['cost_usd'] },
  },
];

/** The monitor's query: one row per tier over the monitor's range. */
const MONITOR_SQL = sql`
    SELECT c.tier,
           count(*) AS checkouts,
           round(100.0 * count_if(CAST(l.attributes['http.status_code'] AS number) >= 500)
                 / count(*), 2) AS error_pct
    FROM logs l
    JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
    WHERE l.service = 'api-gateway' AND l.attributes['http.route'] = '/v2/checkout'
    GROUP BY c.tier
    HAVING count(*) >= 10`;

const VIEW_SQL = sql`
    SELECT date_trunc('hour', ts) AS hour,
           CAST(attributes['customer.id'] AS text) AS customer_id,
           count(*) AS requests,
           count_if(CAST(attributes['http.status_code'] AS number) >= 500) AS errors_5xx,
           round(p95(CAST(attributes['duration_ms'] AS number))) AS p95_ms
    FROM logs
    WHERE service = 'api-gateway'
    GROUP BY 1, 2`;

// ------------------------------------------------------------------ seed

export interface SqlDemoOptions {
  /** Gateway access log history in ms (default 90 minutes). */
  historyMs?: number;
}

export async function seedSqlDemo(kit: DemoKit, opts: SqlDemoOptions = {}) {
  const t0 = Date.now();
  const outageAt = kit.start - OUTAGE_LEAD;
  const done: string[] = [];
  const step = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`SQL explorer demo: ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  await step('reference tables', async () => {
    await kit.api('POST', '/explorer/tables', {
      name: 'customers',
      description: 'API customers exported from the CRM (customers.csv): tier, plan, region, ARR and account manager.',
      csv: customersCsv(),
    });
    await kit.api('POST', '/explorer/tables', {
      name: 'service_owners',
      description: 'Which on-call service is paged for each telemetry service, and the team that owns it.',
      csv: SERVICE_OWNERS_CSV,
    });
    done.push('2 reference tables');
  });

  const now = Date.now();
  let lastSlot = Math.floor(now / SLOT);
  const logs = await step('gateway access logs', () => writeSlots(kit, Math.floor((now - (opts.historyMs ?? HISTORY)) / SLOT), lastSlot, outageAt));

  const ids: Record<string, string> = {};
  await step('saved queries', async () => {
    for (const q of QUERIES) {
      const saved = await kit.api('POST', '/explorer/queries', { name: q.name, description: q.description, sql: q.sql, params: q.params, view: q.view, shared: true });
      ids[q.key] = String(saved.id);
    }
  });

  await step('materialized view', () =>
    kit.api('POST', '/explorer/views', {
      name: 'gateway_usage_hourly',
      description: 'Requests, 5xx and p95 latency per customer and hour, from the API gateway access logs (refreshed every 15 minutes).',
      sql: VIEW_SQL,
      rangeMinutes: 24 * 60,
      refreshMinutes: 15,
    }),
  );

  const report = await step('weekly report', async () => {
    if (!ids.customers) return undefined;
    const r = await kit.api('POST', '/explorer/reports', {
      name: 'Weekly customer latency',
      queryId: ids.customers,
      cron: '0 9 * * 1',
      timezone: 'America/New_York',
      rangeMinutes: 7 * 24 * 60,
      format: 'table',
      maxRows: 10,
      channelIds: [kit.story.opsChannelId],
    });
    // one delivery now, so the report has a run in its history
    await kit.api('POST', `/explorer/reports/${r.id}/run`);
    return r;
  });

  const monitor = await step('SQL monitor', async () => {
    const m = await kit.api('POST', '/explorer/monitors', {
      name: 'Checkout 5xx rate by customer tier',
      description: 'Pages Checkout when more than 5% of a customer tier\'s checkouts fail on our side (gateway access logs joined with customers.csv).',
      sql: MONITOR_SQL,
      queryId: ids.tiers ?? null,
      valueColumn: 'error_pct',
      groupColumns: ['tier'],
      op: '>',
      threshold: 5,
      rangeMinutes: 15,
      intervalSeconds: 60,
      serviceId: kit.story.services.checkout,
      severity: 'critical',
    });
    const evaluated = await kit.api('POST', `/explorer/monitors/${m.id}/evaluate`);
    if (evaluated.status !== 'alert') kit.log(`SQL explorer demo: the checkout monitor is ${evaluated.status}${evaluated.error ? ` (${evaluated.error})` : ''}, not alerting`);
    return m;
  });

  const elapsed = Date.now() - t0;
  if (elapsed > 5000) kit.log(`SQL explorer demo: seeding took ${(elapsed / 1000).toFixed(1)} s`);

  let timer: ReturnType<typeof setInterval> | undefined;
  let writing = false;
  return {
    logs: logs ?? 0,
    queries: Object.keys(ids).length,
    report: report?.id as string | undefined,
    monitor: monitor?.id as string | undefined,
    lines: [
      `SQL explorer: one SQL query over logs, spans, metrics, RUM, LLM calls, incidents and on-call; ${Object.keys(ids).length} saved`,
      `              queries, customers.csv joined to the gateway's access logs, a weekly report and a SQL`,
      `              monitor paging Checkout on enterprise checkout 5xx (${kit.baseUrl}/explorer)`,
    ],
    start() {
      if (timer || logs === undefined) return;
      timer = setInterval(() => {
        if (writing) return;
        const until = Math.floor((Date.now() - 2 * SECOND) / SLOT);
        if (until <= lastSlot) return;
        writing = true;
        writeSlots(kit, lastSlot, until, outageAt)
          .then(() => {
            lastSlot = until;
          })
          .catch((err: unknown) => kit.log(`SQL explorer demo: gateway logs failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => {
            writing = false;
          });
      }, LIVE_EVERY);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

export const seed: DemoSeed = async (kit) => {
  try {
    const demo = await seedSqlDemo(kit);
    return { lines: demo.lines, start: demo.start, stop: demo.stop };
  } catch (err) {
    kit.log(`SQL explorer demo failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
};
