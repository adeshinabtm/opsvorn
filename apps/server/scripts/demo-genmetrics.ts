// Demo data for generated metrics: five metrics computed from the shop's checkout logs, payments
// spans and page views. Each gets 24 hours of history written directly: the shop's own telemetry
// history is stored only after Opsvorn starts, and from the moment a metric is created the live taps
// count every event. One metric is over its cardinality limit and a monitor pages on another.
import { errorMessage } from '../src/lib/util';
import { GENMETRIC_MISSING, type GenMetricInput, type GenMetricListItem } from '../src/shared/genmetrics';
import { Aggregator, HOUR_MS, hourOf, LocalGuard } from '../src/telemetry/genmetrics/aggregator';
import { writeAggregate } from '../src/telemetry/genmetrics/backfill';
import { getRow, resolve, type ResolvedDefinition } from '../src/telemetry/genmetrics/definitions';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import { traceLogs } from './demo-otel';
import { createShop, Random, seeded, type SimTrace } from './demo-shop';

const MINUTE = 60_000;
const DAY = 24 * HOUR_MS;
/** History older than this is written per minute: charts that reach back further step by a minute or more. */
const EXACT_MS = 3 * HOUR_MS;
/** Shop requests per second per unit of traffic (demo-telemetry.ts) and the checkout share of them (demo-shop.ts). */
const REQUESTS_PER_TRAFFIC = 0.5;
const CHECKOUT_SHARE = 0.12;
const OVER_LIMIT = 50;

export const DEMO_METRICS: GenMetricInput[] = [
  {
    name: 'shop.checkout.errors',
    source: 'logs',
    query: 'service:checkout status:error',
    measure: { type: 'count' },
    groupBy: ['@exception.type'],
    owner: 'team:checkout',
    description: 'Failed checkouts by exception, counted from every checkout log, including the ones exclusion filters keep out of the index.',
  },
  {
    name: 'shop.payment.latency',
    source: 'spans',
    query: 'service:payments kind:client @peer.service:(stripe OR paypal)',
    measure: { type: 'distribution', field: '@duration', percentiles: true },
    groupBy: ['@peer.service'],
    unit: 'millisecond',
    owner: 'team:payments',
    description: 'How long the card processor and PayPal take to answer, from every payments client span before sampling.',
  },
  {
    name: 'shop.orders.value',
    source: 'spans',
    query: 'service:checkout @order.total:*',
    measure: { type: 'distribution', field: '@order.total', percentiles: true },
    groupBy: ['@country'],
    unit: 'usd',
    owner: 'team:checkout',
    description: 'Value of placed orders by country, from the order.total and country attributes of the checkout span.',
  },
  {
    name: 'shop.rum.lcp',
    source: 'rum',
    query: 'service:shop-web',
    measure: { type: 'distribution', field: 'lcp', rumEvent: 'view', percentiles: true },
    groupBy: ['@view.name'],
    unit: 'millisecond',
    owner: 'team:web',
    description: 'Largest contentful paint of real visitors by page (synthetic sessions excluded).',
  },
  {
    name: 'shop.checkout.by_order',
    source: 'logs',
    query: 'service:checkout @order.id:*',
    measure: { type: 'count' },
    groupBy: ['@order.id'],
    cardinalityLimit: OVER_LIMIT,
    owner: 'team:checkout',
    description: `Checkout logs by order id, a group-by with a new value for every order: past ${OVER_LIMIT} orders an hour, new ids fold into one "other" series.`,
  },
];

// ---------------------------------------------------------------- order attributes

/** Where orders ship to: a stable pick per order id. */
const COUNTRIES: Array<[string, number]> = [
  ['US', 0.38],
  ['GB', 0.12],
  ['DE', 0.11],
  ['FR', 0.08],
  ['CA', 0.08],
  ['BR', 0.06],
  ['NL', 0.06],
  ['AU', 0.06],
  ['JP', 0.05],
];

export function countryOf(orderId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < orderId.length; i++) h = Math.imul(h ^ orderId.charCodeAt(i), 0x01000193);
  let u = (h >>> 0) / 4_294_967_296;
  for (const [country, share] of COUNTRIES) if ((u -= share) < 0) return country;
  return COUNTRIES[0]![0];
}

/** Tags the checkout span of a placed order with its value and country (shop.orders.value reads them). */
export function decorateShopTrace(trace: SimTrace): void {
  const order = trace.order;
  if (order?.outcome !== 'captured') return;
  for (const s of trace.spans) {
    if (s.kind === 'server' && s.service.name === 'checkout' && s.attrs['http.route'] === '/checkout') {
      s.attrs = { ...s.attrs, 'order.total': order.totalCents / 100, country: countryOf(order.id) };
      return;
    }
  }
}

// ---------------------------------------------------------------- history

/** A metric's history over the day before it was created: exact for the last 3 hours, per minute before. */
class History {
  readonly agg: Aggregator;
  readonly from: number;
  private readonly exactFrom: number;

  constructor(readonly def: ResolvedDefinition) {
    this.agg = new Aggregator(def.shape.kind === 'distribution', def.shape.percentiles, new LocalGuard(def.limit));
    this.from = def.liveFrom - DAY;
    this.exactFrom = def.liveFrom - EXACT_MS;
  }

  add(t: number, key: string, value = 0): void {
    if (t < this.from || t >= this.def.liveFrom) return;
    this.agg.add(t >= this.exactFrom ? t : t - (t % MINUTE), key, [key], value, 1);
  }
}

/** The shop's checkouts in [from, to): the same requests, logs and story as the shop's telemetry. */
function checkouts(start: number, from: number, to: number, visit: (trace: SimTrace) => void): void {
  const shop = createShop(start, 110);
  const gap = (t: number) => (-Math.log(1 - shop.rand.next()) / (REQUESTS_PER_TRAFFIC * CHECKOUT_SHARE * shop.traffic(t))) * 1000;
  for (let t = from + gap(from); t < to; t += gap(t)) {
    const trace = shop.trace(t, { flow: 'checkout' });
    decorateShopTrace(trace);
    visit(trace);
  }
}

/** Shop visitor sessions an hour by UTC hour of day (rum-demo/traffic.ts), at the demo's rate. */
const SESSIONS = [5, 4, 3, 3, 3, 4, 6, 9, 12, 14, 15, 15, 16, 18, 21, 23, 24, 23, 21, 19, 16, 12, 9, 7].map((n) => n * 0.6);
/** The replay demo's live visitor: one every 90 to 150 seconds. */
const REPLAY_VISITORS = 30;
/**
 * Landing pages: share of sessions and LCP (log-normal median in ms and spread), measured on the
 * shop's RUM traffic. `slow` is the product page under release 1.4.1 and its 2.3 MB image.
 */
const LANDINGS: Array<{ view: string; share: number; median: number; spread: number; slow?: number }> = [
  { view: '/', share: 0.5, median: 2350, spread: 0.4 },
  { view: '/products/?', share: 0.36, median: 1600, spread: 0.45, slow: 4300 },
  { view: '/search', share: 0.09, median: 2750, spread: 0.25 },
  { view: '/account', share: 0.035, median: 1450, spread: 0.3 },
  { view: '/cart', share: 0.015, median: 950, spread: 0.35 },
];

/** When release 1.4.2 fixed the product image (rum-demo/traffic.ts: 17 hours ago, at 32 past). */
const imageFixedAt = (now: number) => hourOf(now - 17 * HOUR_MS) + 32 * MINUTE;

function pageViews(h: History): void {
  const r = new Random(seeded(0x6e11));
  const fixed = imageFixedAt(h.def.liveFrom);
  for (let hour = hourOf(h.from); hour < h.def.liveFrom; hour += HOUR_MS) {
    for (let n = r.poisson(SESSIONS[new Date(hour).getUTCHours()]! + REPLAY_VISITORS); n > 0; n--) {
      let u = r.next();
      const landing = LANDINGS.find((l) => (u -= l.share) < 0) ?? LANDINGS[0]!;
      const t = hour + r.next() * HOUR_MS;
      const median = landing.slow && t < fixed ? landing.slow : landing.median;
      h.add(t, landing.view, Math.round(r.lat(median, landing.spread)));
    }
  }
}

// ---------------------------------------------------------------- seed

async function create(kit: DemoKit): Promise<void> {
  const histories = new Map<string, History>();
  for (const input of DEMO_METRICS) {
    const { id } = await kit.api<GenMetricListItem>('POST', '/generated-metrics', input);
    const row = await getRow(kit.ctx, id);
    const def = row && resolve(row);
    if (def) histories.set(def.name, new History(def));
  }
  const all = [...histories.values()];
  const errors = histories.get('shop.checkout.errors');
  const byOrder = histories.get('shop.checkout.by_order');
  const latency = histories.get('shop.payment.latency');
  const value = histories.get('shop.orders.value');
  const lcp = histories.get('shop.rum.lcp');

  const from = Math.min(...all.map((h) => h.from));
  const to = Math.max(...all.map((h) => h.def.liveFrom));
  checkouts(kit.start, from, to, (trace) => {
    for (const s of trace.spans) {
      const peer = s.attrs['peer.service'];
      if (s.service.name === 'payments' && s.kind === 'client' && (peer === 'stripe' || peer === 'paypal')) latency?.add(s.startMs, peer, s.durationMs);
      const total = s.attrs['order.total'];
      if (typeof total === 'number') value?.add(s.startMs, String(s.attrs.country), total);
    }
    for (const l of traceLogs(trace)) {
      if (l.svc.name !== 'checkout') continue;
      if (l.attrs['order.id'] !== undefined) byOrder?.add(l.ms, String(l.attrs['order.id']));
      if (l.level === 'ERROR') errors?.add(l.ms, String(l.attrs['exception.type'] ?? GENMETRIC_MISSING));
    }
  });
  if (lcp) pageViews(lcp);

  const now = Date.now();
  for (const h of all) await writeAggregate(kit.ctx.db, h.def, h.agg, { now, from: h.from });

  await kit.api('POST', '/monitors', {
    type: 'metric',
    name: 'Checkout errors (generated metric)',
    description: 'Failed checkouts by exception, from the generated metric shop.checkout.errors: it counts every checkout log, including the ones exclusion filters keep out of the index.',
    serviceId: kit.story.services.checkout,
    severity: 'high',
    tags: ['team:checkout', 'genmetrics', 'prod'],
    intervalSeconds: 60,
    autoResolve: true,
    config: {
      queries: [{ name: 'a', source: 'metrics', query: 'sum:shop.checkout.errors{*} by {exception.type}.as_count()' }],
      window: 600,
      aggregation: 'sum',
      thresholds: { critical: 6, warning: 4 },
      multiAlert: true,
      notifyOnWarn: false,
      message:
        '{{#is_alert}}{{value}} checkouts failed with {{group.exception.type}} in the last {{window}} (critical above {{threshold}}).{{/is_alert}}' +
        '{{#is_warning}}{{value}} checkouts failed with {{group.exception.type}} in the last {{window}}.{{/is_warning}}' +
        '{{#is_recovery}}Checkouts failing with {{group.exception.type}} are back to {{value}}.{{/is_recovery}}\n\n{{monitor.url}}',
    },
  });
}

export const seed: DemoSeed = async (kit) => {
  const pillar: DemoPillar = { decorateTrace: decorateShopTrace };
  try {
    const existing = await kit.api<GenMetricListItem[]>('GET', '/generated-metrics');
    if (!existing.some((m) => m.name.startsWith('shop.'))) await create(kit);
    pillar.lines = [
      `Generated:    ${DEMO_METRICS.length} metrics from every checkout log, payments span and shop page view, with 24h of history (/generated-metrics)`,
      `              shop.checkout.by_order is over its ${OVER_LIMIT}-series limit; "Checkout errors (generated metric)" pages on shop.checkout.errors`,
    ];
  } catch (err) {
    kit.log(`Generated metrics demo failed: ${errorMessage(err)}`);
  }
  return pillar;
};
