// The demo seed (scripts/demo-genmetrics.ts): five metrics with a day of history that tells the
// shop's story, one over its cardinality limit, a monitor on a generated metric, and the order
// attributes it adds to the shop's checkout spans.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countryOf, decorateShopTrace, DEMO_METRICS, seed } from '../scripts/demo-genmetrics';
import type { DemoKit } from '../scripts/demo-kit';
import { createShop, type SimTrace } from '../scripts/demo-shop';
import type { GenMetricListItem } from '../src/shared/genmetrics';
import { runTelemetryQuery } from '../src/telemetry/query';
import { bootApm, type Session } from './apm-fixtures';
import { HOUR, MIN, totals } from './genmetrics-helpers';

let s: Session;
let kit: DemoKit;
const problems: string[] = [];

beforeAll(async () => {
  s = await bootApm();
  const checkout = await s.ok<{ id: string }>('POST', '/services', { body: { name: 'Checkout' } });
  const person = { id: 'ada' };
  kit = {
    ctx: s.opsvorn.ctx,
    api: (method, url, body) => s.ok(method, url, { body }),
    baseUrl: 'http://opsvorn.test',
    shopUrl: 'http://127.0.0.1:9',
    cachePort: 9,
    start: Date.now(),
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: { checkout: checkout.id, payments: checkout.id, search: checkout.id },
      statusPage: { id: 'acme', component: () => 'checkout' },
      opsChannelId: 'ops',
    },
    ingestKey: async () => 'token',
    log: (message) => problems.push(message),
  };
});

afterAll(async () => {
  await s?.opsvorn.close();
});

/** Averages of each series' non-null points in [from, to). */
async function averages(query: string, from: number, to: number): Promise<Record<string, number>> {
  const res = await runTelemetryQuery(s.opsvorn.ctx, { source: 'metrics', query }, { from, to, step: MIN, maxPoints: 1500 });
  const out: Record<string, number> = {};
  for (const series of res.series) {
    const values = series.points.filter(([t, v]) => t >= from && t < to && v !== null).map(([, v]) => v!);
    if (values.length) out[Object.values(series.group).join(',') || '*'] = values.reduce((a, b) => a + b, 0) / values.length;
  }
  return out;
}

describe('generated metrics demo seed', () => {
  it('creates five metrics with a day of history, one over its limit, and a monitor', async () => {
    const began = Date.now();
    const pillar = await seed(kit);
    const took = Date.now() - began;
    expect(problems).toEqual([]);
    expect(took).toBeLessThan(15_000);
    expect(pillar?.lines?.[0]).toMatch(/^Generated: {4}5 metrics/);
    expect(pillar?.decorateTrace).toBe(decorateShopTrace);

    const list = await s.ok<GenMetricListItem[]>('GET', '/generated-metrics');
    expect(list.map((m) => m.name).sort()).toEqual(DEMO_METRICS.map((m) => m.name).sort());
    const byName = new Map(list.map((m) => [m.name, m]));
    for (const name of ['shop.payment.latency', 'shop.orders.value', 'shop.rum.lcp', 'shop.checkout.by_order']) {
      expect(byName.get(name)!.sparkline.filter((n) => n > 0).length, name).toBeGreaterThanOrEqual(23);
    }
    expect(byName.get('shop.checkout.by_order')).toMatchObject({ status: 'over_limit', cardinalityLimit: 50 });
    expect(byName.get('shop.checkout.by_order')!.series).toBe(51);
    expect(byName.get('shop.checkout.errors')!.status).toBe('active');

    const monitors = await s.ok<Array<{ name: string; type: string }>>('GET', '/monitors');
    expect(monitors.find((m) => m.name === 'Checkout errors (generated metric)')).toMatchObject({ type: 'metric' });
  });

  it('tells the story: the coupon bug since the deploy, Stripe timeouts and slowness since the outage', async () => {
    const start = kit.start;
    const errors = await totals(s.opsvorn.ctx, 'sum:shop.checkout.errors{*} by {exception.type}.as_count()', { from: start - 25 * HOUR, to: start + HOUR });
    expect(Object.keys(errors).sort()).toEqual(['exception.type:com.acme.checkout.payments.PaymentException', 'exception.type:java.lang.NullPointerException']);
    // Nothing failed before the checkout deploy (3h07m before the story starts).
    const quiet = await totals(s.opsvorn.ctx, 'sum:shop.checkout.errors{*}.as_count()', { from: start - 25 * HOUR, to: start - 3 * HOUR - 8 * MIN });
    expect(quiet['*'] ?? 0).toBe(0);

    const before = await averages('avg:shop.payment.latency{*} by {peer.service}', start - 4 * HOUR, start - 2 * HOUR);
    const during = await averages('avg:shop.payment.latency{*} by {peer.service}', start - 30 * MIN, start);
    expect(Object.keys(before).sort()).toEqual(['paypal', 'stripe']);
    expect(during.stripe! / before.stripe!).toBeGreaterThan(2);

    const value = await averages('avg:shop.orders.value{*} by {country}', start - 25 * HOUR, start + HOUR);
    expect(Object.keys(value).sort()).toEqual(['AU', 'BR', 'CA', 'DE', 'FR', 'GB', 'JP', 'NL', 'US']);
    for (const v of Object.values(value)) expect(v).toBeGreaterThan(18);

    const lcp = await averages('p50:shop.rum.lcp{*} by {view.name}', start - 25 * HOUR, start + HOUR);
    expect(Object.keys(lcp).sort()).toEqual(['/', '/account', '/cart', '/products/?', '/search']);
    // Release 1.4.2 fixed the product page's 2.3 MB image 17 hours ago (rum-demo/traffic.ts).
    const fixed = Math.floor((start - 17 * HOUR) / HOUR) * HOUR + 32 * MIN;
    const slow = await averages('p50:shop.rum.lcp{*} by {view.name}', start - 24 * HOUR, fixed - 10 * MIN);
    const fast = await averages('p50:shop.rum.lcp{*} by {view.name}', fixed + 10 * MIN, start);
    expect(slow['/products/?']! / fast['/products/?']!).toBeGreaterThan(2);
    expect(lcp['/']!).toBeGreaterThan(1800);
    expect(lcp['/']!).toBeLessThan(3000);

    const orders = await totals(s.opsvorn.ctx, 'sum:shop.checkout.by_order{*} by {order.id}.as_count()', { from: start - 25 * HOUR, to: start + HOUR });
    expect(orders['order.id:other']).toBeGreaterThan(1000);
    expect(Object.keys(orders).length).toBeLessThanOrEqual(25 * 50 + 1);
  });

  it('runs again without duplicating anything', async () => {
    const pillar = await seed(kit);
    expect(problems).toEqual([]);
    expect(pillar?.lines?.length).toBe(2);
    expect((await s.ok<GenMetricListItem[]>('GET', '/generated-metrics')).length).toBe(DEMO_METRICS.length);
    const monitors = await s.ok<Array<{ name: string }>>('GET', '/monitors');
    expect(monitors.filter((m) => m.name === 'Checkout errors (generated metric)').length).toBe(1);
  });

  it('tags placed orders with their value and a stable country', () => {
    const shop = createShop(Date.now(), 5);
    const checkoutSpan = (t: SimTrace) => t.spans.find((x) => x.service.name === 'checkout' && x.kind === 'server' && x.attrs['http.route'] === '/checkout')!;
    let placed = 0;
    let failed = 0;
    for (let i = 0; i < 400; i++) {
      const trace = shop.trace(Date.now() - i * MIN, { flow: 'checkout' });
      decorateShopTrace(trace);
      const span = checkoutSpan(trace);
      if (trace.order!.outcome === 'captured') {
        placed++;
        expect(span.attrs['order.total']).toBe(trace.order!.totalCents / 100);
        expect(span.attrs.country).toBe(countryOf(trace.order!.id));
      } else {
        failed++;
        expect(span.attrs['order.total']).toBeUndefined();
      }
    }
    expect(placed).toBeGreaterThan(300);
    expect(failed).toBeGreaterThan(0);

    const us = Array.from({ length: 4000 }, (_, i) => countryOf(`ord_${i.toString(16).padStart(10, '0')}`)).filter((c) => c === 'US').length;
    expect(us / 4000).toBeGreaterThan(0.33);
    expect(us / 4000).toBeLessThan(0.43);
  });
});
