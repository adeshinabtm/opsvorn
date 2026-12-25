// Usage metering through the API: collection and attribution (team, ingest key), the estimated bill
// and CSV exports, the price list, budgets that page and resolve, usage anomalies, query recording,
// Metrics without Limits (explorer, detail, recommendations, previews, tag configurations, unused
// metrics, series caps), the fail-open write hook and roles.
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, hosts, ingestKeys, metricCapHits, metricPoints, metricQueryUsage, metricSeries, usageEvents, users } from '../src/db/schema';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeUsage } from '../src/telemetry/metering/collect';
import { flushMeter } from '../src/telemetry/metering/flush';
import { drainMeterState, injectMeteringFault, meteringHookStats, withIngestKey } from '../src/telemetry/metering/hooks';
import { writeMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const HOUR = 3_600_000;
let h: Harness;
let keyId: string;
let serviceId: string;
let viewer: string;
let responder: string;

const gauge = (name: string, tags: Record<string, string>, extra: Partial<MetricSampleInput> = {}): MetricSampleInput => ({
  name,
  kind: 'gauge',
  timestamp: Date.now() - 1000,
  value: 1,
  tags,
  ...extra,
});

const seriesOf = (name: string) => h.opsvorn.ctx.db.select().from(metricSeries).where(eq(metricSeries.name, name));
const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;

/** Largest hourly quantity per first dimension value (gauge products repeat across hours). */
function peakBy(rows: Array<{ keys: string[]; quantity: number }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.keys[0]] = Math.max(out[r.keys[0]] ?? 0, r.quantity);
  return out;
}

beforeAll(async () => {
  h = await bootIntake();
  const ctx = h.opsvorn.ctx;
  [{ id: keyId }] = await ctx.db.select({ id: ingestKeys.id }).from(ingestKeys);
  serviceId = (await h.api('POST', '/services', { name: 'finops' })).id;
  viewer = (await h.addUser('Vera', 'viewer')).cookie;
  responder = (await h.addUser('Remy', 'responder')).cookie;

  const since = new Date(Date.now() - 2 * 86_400_000);
  await ctx.db.insert(users).values([
    { email: 'left@example.com', name: 'Left Lee', role: 'admin', createdAt: new Date(Date.now() - 9 * 86_400_000), deactivatedAt: since },
    { email: 'robot@example.com', name: 'Robot', role: 'admin', kind: 'service' },
  ]);
  const host = (name: string, team: string, service: string) => ({ name, tags: { team, service, env: 'prod' }, firstSeenAt: since, lastSeenAt: new Date() });
  await ctx.db.insert(hosts).values([host('pay-1', 'payments', 'checkout'), host('pay-2', 'payments', 'checkout'), host('pay-3', 'payments', 'checkout'), host('search-1', 'search', 'search')]);

  const samples: MetricSampleInput[] = [];
  for (let i = 0; i < 50; i++) samples.push(gauge('app.checkout.latency', { team: 'payments', service: 'checkout', env: 'prod', user_id: `u${i}` }));
  for (let i = 0; i < 10; i++) samples.push(gauge('app.search.hits', { team: 'search', service: 'search', env: 'prod', shard: `s${i}` }));
  samples.push(gauge('system.cpu.user', { env: 'prod' }, { host: 'pay-1' }));
  const res = await withIngestKey(keyId, () => writeMetrics(ctx, samples));
  expect(res.accepted).toBe(61);

  await writeLogs(
    ctx,
    Array.from({ length: 20 }, (_, i) => ({ timestamp: Date.now() - 1000, status: 'info' as const, message: `paid ${i}`, service: 'checkout', env: 'prod', attributes: {}, tags: { team: 'payments' } })),
  );
  const refresh = await h.api('POST', '/usage/refresh');
  expect(refresh.collectors.length).toBeGreaterThan(0);
}, 60_000);

afterAll(async () => {
  await h?.close();
});

describe('usage collection and attribution', () => {
  it('counts hourly usage per product and team', async () => {
    const cur = Math.floor(Date.now() / HOUR) * HOUR;
    const range = `from=${cur - 30 * HOUR}&to=${cur + HOUR}`;
    const custom = await h.api('GET', `/usage/hourly?product=custom_metrics&by=team&${range}`);
    expect(custom.dims).toEqual(['team']);
    // Standard metrics (system.*) are not custom metrics.
    expect(peakBy(custom.rows)).toEqual({ payments: 50, search: 10 });

    const hostRows = await h.api('GET', `/usage/hourly?product=infra_hosts&by=team&${range}`);
    expect(peakBy(hostRows.rows)).toEqual({ payments: 3, search: 1 });
    // Hosts seen for days are backfilled over the last day.
    expect(new Set(hostRows.rows.map((r: Json) => r.hour)).size).toBeGreaterThanOrEqual(24);

    // Seats are people who can act on alerts: not viewers, service accounts or people who left.
    const seats = await h.api('GET', `/usage/hourly?product=seats&${range}`);
    expect(Math.max(...seats.rows.map((r: Json) => r.quantity))).toBe(2);

    const logs = await h.api('GET', `/usage/hourly?product=logs_indexed&by=team&${range}`);
    expect(logs.rows.reduce((a: number, r: Json) => a + r.quantity, 0)).toBe(20);
    expect(logs.rows[0].keys).toEqual(['payments']);
  });

  it('costs nothing until an admin sets prices', async () => {
    const s = await h.api('GET', '/usage/summary');
    expect(s.products.find((p: Json) => p.product === 'infra_hosts').accrued).toBeGreaterThan(0);
    expect(s).toMatchObject({ cost: 0, forecastCost: 0 });
    for (const [product, unitPrice] of Object.entries({ infra_hosts: 9.15, custom_metrics: 3.05, seats: 12.81 })) await h.api('PUT', `/usage/prices/${product}`, { unitPrice });
  });

  it('summarizes the month with the bill, forecast and team split', async () => {
    const s = await h.api('GET', '/usage/summary');
    expect(s.month).toMatch(/^\d{4}-\d{2}$/);
    const byProduct = Object.fromEntries(s.products.map((p: Json) => [p.product, p]));
    for (const p of ['infra_hosts', 'custom_metrics', 'logs_indexed', 'metric_points']) expect(byProduct[p], p).toBeTruthy();
    expect(byProduct.infra_hosts.cost).toBeGreaterThan(0);
    expect(byProduct.infra_hosts.forecastCost).toBeGreaterThanOrEqual(byProduct.infra_hosts.cost);
    expect(byProduct.metric_points.accrued).toBe(61);
    expect(s.cost).toBeGreaterThan(0);
    expect(s.daily).toHaveLength(s.daysInMonth);
    expect(s.byTeam[0].team).toBe('payments');
    expect(s.byTeam.map((t: Json) => t.team)).toContain('search');
  });

  it('attributes cost by team and by ingest key', async () => {
    const res = await h.api('GET', '/usage/attribution?by=team&product=custom_metrics');
    const share = Object.fromEntries(res.rows.map((r: Json) => [r.keys[0], r.share]));
    expect(share.payments).toBeCloseTo(50 / 60, 3);
    expect(share.search).toBeCloseTo(10 / 60, 3);
    expect(res.unit).toBe('series');

    const byKey = await h.api('GET', '/usage/attribution?by=ingest_key&product=metric_points');
    const row = byKey.rows.find((r: Json) => r.keys[0] === keyId);
    expect(row.quantity).toBe(61);
    expect(byKey.keyNames[keyId]).toMatch(/^Test key/);

    const multi = await h.api('GET', '/usage/attribution?by=team,service');
    expect(multi.dims).toEqual(['team', 'service']);
    expect(multi.rows.some((r: Json) => r.keys[0] === 'payments' && r.keys[1] === 'checkout')).toBe(true);
  });

  it('exports CSV', async () => {
    const hourly = await h.apiRaw('GET', '/usage/hourly?product=logs_indexed&by=team&format=csv');
    expect(hourly.statusCode).toBe(200);
    expect(hourly.headers['content-type']).toMatch(/^text\/csv/);
    expect(hourly.headers['content-disposition']).toMatch(/attachment; filename="opsvorn-usage-hourly-/);
    const lines = hourly.body.trim().split('\r\n');
    expect(lines[0]).toBe('hour,product,team,quantity,unit');
    expect(lines.some((l) => /,logs_indexed,payments,20,events$/.test(l))).toBe(true);

    const bill = await h.apiRaw('GET', '/usage/estimated-cost?format=csv');
    expect(bill.body.split('\r\n')[0]).toMatch(/^product,label,unit,quantity,blocks,/);
    expect(bill.body).toContain('infra_hosts,');

    const attribution = await h.apiRaw('GET', '/usage/attribution?by=team&format=csv');
    expect(attribution.body.split('\r\n')[0]).toBe('team,quantity,cost,forecast_cost,share');
  });

  it('rejects bad parameters', async () => {
    expect(await status('GET', '/usage/attribution?by=planet')).toBe(400);
    expect(await status('GET', '/usage/attribution?product=nope')).toBe(400);
    expect(await status('GET', '/usage/summary?month=2024-13')).toBe(400);
    expect(await status('GET', '/usage/hourly?from=2000&to=1000')).toBe(400);
    expect(await status('GET', `/usage/hourly?from=0&to=${100 * 86_400_000}`)).toBe(400);
  });
});

describe('price list', () => {
  it('overrides and resets a price', async () => {
    const before = await h.api('GET', '/usage/estimated-cost');
    const line = before.lines.find((l: Json) => l.product === 'infra_hosts');
    const updated = await h.api('PUT', '/usage/prices/infra_hosts', { unitPrice: 18.3, committed: 0 });
    expect(updated).toMatchObject({ product: 'infra_hosts', unitPrice: 18.3, custom: true });
    const after = await h.api('GET', '/usage/estimated-cost');
    expect(after.lines.find((l: Json) => l.product === 'infra_hosts').cost).toBeCloseTo(line.cost * 2, 6);

    const reset = await h.api('DELETE', '/usage/prices/infra_hosts');
    expect(reset).toMatchObject({ unitPrice: 0, custom: false });
    expect((await h.api('GET', '/usage/estimated-cost')).lines.find((l: Json) => l.product === 'infra_hosts').cost).toBe(0);
    expect(await status('PUT', '/usage/prices/infra_hosts', { unitPrice: 1 }, viewer)).toBe(403);
    expect(await status('PUT', '/usage/prices/infra_hosts', { unitPrice: -1 })).toBe(400);
  });

  it('bills committed blocks for the elapsed part of the month', async () => {
    await h.api('PUT', '/usage/prices/infra_hosts', { unitPrice: 10, onDemandPrice: 20, committed: 100 });
    const bill = await h.api('GET', '/usage/estimated-cost');
    const line = bill.lines.find((l: Json) => l.product === 'infra_hosts');
    expect(line.committedCost).toBeGreaterThan(0);
    expect(line.onDemandCost).toBe(0);
    expect(line.forecastCost).toBeGreaterThanOrEqual(1000 - 1e-6);
    await h.api('PUT', '/usage/prices/infra_hosts', { unitPrice: 9.15, onDemandPrice: null, committed: 0 });
  });
});

describe('budgets', () => {
  it('pages on a hard limit, once per month, and resolves when back under', async () => {
    const created = await h.api('POST', '/usage/budgets', { name: 'Hosts', product: 'infra_hosts', measure: 'cost', hardLimit: 0.01, pageServiceId: serviceId });
    expect(created.status).toBe('hard');
    expect(created.value).toBeGreaterThan(0.01);

    const open = await h.opsvorn.ctx.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, `metering:${created.id}`)));
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ source: 'metering', severity: 'critical' });
    expect(open[0].summary).toMatch(/Budget "Hosts" exceeded its hard limit/);

    const events = await h.api<Json[]>('GET', `/usage/events?kind=budget_hard&budgetId=${created.id}`);
    expect(events).toHaveLength(1);
    expect(events[0].alertId).toBe(open[0].id);

    // Re-evaluating does not raise a second event or alert.
    const again = await h.api('POST', `/usage/budgets/${created.id}/evaluate`);
    expect(again.status).toBe('hard');
    expect(await h.api<Json[]>('GET', `/usage/events?kind=budget_hard&budgetId=${created.id}`)).toHaveLength(1);

    const raised = await h.api('PATCH', `/usage/budgets/${created.id}`, { hardLimit: 1e9 });
    expect(raised.status).toBe('ok');
    const [after] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, open[0].id));
    expect(after.status).toBe('resolved');
  });

  it('records a soft-limit event without paging', async () => {
    const created = await h.api('POST', '/usage/budgets', { name: 'Logs', product: 'logs_indexed', measure: 'quantity', softLimit: 0.00001, hardLimit: 1000 });
    expect(created.status).toBe('soft');
    expect(created.value).toBeCloseTo(20 / 1_000_000, 9);
    // Past the soft limit and forecast to stay under the hard one: nothing left to cross.
    expect(created.projectedDay).toBeNull();
    const events = await h.api<Json[]>('GET', `/usage/events?budgetId=${created.id}`);
    expect(events.map((e) => e.kind)).toEqual(['budget_soft']);
    expect(events[0].alertId).toBeNull();
  });

  it('scopes budgets to a team', async () => {
    const payments = await h.api('POST', '/usage/budgets', { name: 'Payments', product: '*', measure: 'cost', dimension: 'team', dimensionValue: 'payments', softLimit: 1e6 });
    const search = await h.api('POST', '/usage/budgets', { name: 'Search', product: '*', measure: 'cost', dimension: 'team', dimensionValue: 'search', softLimit: 1e6 });
    const total = await h.api('POST', '/usage/budgets', { name: 'All', product: '*', measure: 'cost', softLimit: 1e6 });
    expect(payments.value).toBeGreaterThan(search.value);
    // Seats belong to nobody in particular, so they are only in the organization's total.
    const bill = await h.api('GET', '/usage/estimated-cost');
    const seats = bill.lines.find((l: Json) => l.product === 'seats')?.cost ?? 0;
    expect(payments.value + search.value + seats).toBeCloseTo(total.value, 6);
    for (const b of [payments, search, total]) expect((await h.apiRaw('DELETE', `/usage/budgets/${b.id}`)).statusCode).toBe(204);
  });

  it('validates budgets', async () => {
    const bad = (body: Json) => status('POST', '/usage/budgets', { name: 'Bad', ...body });
    expect(await bad({ product: '*', measure: 'cost' })).toBe(400);
    expect(await bad({ product: '*', measure: 'quantity', hardLimit: 5 })).toBe(400);
    expect(await bad({ product: 'logs_indexed', softLimit: 10, hardLimit: 5 })).toBe(400);
    expect(await bad({ product: 'nope', hardLimit: 5 })).toBe(400);
    expect(await bad({ hardLimit: 5, dimension: 'team' })).toBe(400);
    expect(await bad({ hardLimit: 5, pageServiceId: '00000000-0000-4000-8000-000000000000' })).toBe(400);
    expect(await status('PATCH', '/usage/budgets/00000000-0000-4000-8000-000000000000', { name: 'x' })).toBe(404);
  });

  it('pages on a usage anomaly', async () => {
    const last = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
    const rows = Array.from({ length: 168 }, (_, i) => ({ hour: last - (i + 1) * HOUR, product: 'logs_indexed', team: 'search', service: 'search', quantity: 1000 }));
    rows.push({ hour: last, product: 'logs_indexed', team: 'search', service: 'search', quantity: 10_000 });
    await writeUsage(h.opsvorn.ctx, rows, 'add', []);

    const created = await h.api('POST', '/usage/budgets', {
      name: 'Search logs',
      product: 'logs_indexed',
      measure: 'quantity',
      dimension: 'team',
      dimensionValue: 'search',
      hardLimit: 5,
      pageServiceId: serviceId,
    });
    expect(created.status).not.toBe('hard');
    const [event] = await h.api<Json[]>('GET', `/usage/events?kind=usage_anomaly&budgetId=${created.id}`);
    expect(event.title).toMatch(/Usage anomaly on budget "Search logs"/);
    expect(event.details.latest).toBeCloseTo(0.01, 9);
    expect(event.details.baseline).toBeCloseTo(0.001, 9);
    const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, event.alertId));
    expect(alert).toMatchObject({ serviceId, source: 'metering', dedupKey: `metering:${created.id}` });
    expect(alert.status).not.toBe('resolved');
  });

  it('lets responders manage budgets but not viewers', async () => {
    const res = await h.apiRaw('POST', '/usage/budgets', { name: 'Mine', softLimit: 100 }, responder);
    expect(res.statusCode).toBe(201);
    expect(await status('DELETE', `/usage/budgets/${res.json().id}`, undefined, responder)).toBe(204);
    expect(await status('POST', '/usage/budgets', { name: 'Nope', softLimit: 100 }, viewer)).toBe(403);
    expect(await status('GET', '/usage/budgets', undefined, viewer)).toBe(200);
  });
});

describe('Metrics without Limits', () => {
  it('records metric queries', async () => {
    const now = Date.now();
    await h.api('POST', '/metrics/query', { query: 'avg:app.checkout.latency{env:prod} by {service}', from: now - HOUR, to: now });
    const flushed = await flushMeter(h.opsvorn.ctx);
    expect(flushed.queries).toBe(1);
    const [row] = await h.opsvorn.ctx.db.select().from(metricQueryUsage).where(eq(metricQueryUsage.metric, 'app.checkout.latency'));
    expect(row.queries).toBe(1);
    expect(row.tags).toEqual({ env: 1, service: 1 });
    expect(row.aggregations).toEqual({ avg: 1 });
  });

  it('explores cardinality', async () => {
    const res = await h.api('GET', '/usage/metrics/cardinality?custom=true');
    expect(res.customSeries).toBe(60);
    expect(res.rows.map((r: Json) => r.metric)).toEqual(['app.checkout.latency', 'app.search.hits']);
    expect(res.rows[0]).toMatchObject({ series: 50, custom: true, configured: false, lastQueriedDays: 0 });
    expect(res.rows[1].lastQueriedDays).toBeNull();
    expect(res.monthlyCost).toBeCloseTo(60 * 0.0305, 6);
    const all = await h.api('GET', '/usage/metrics/cardinality?search=cpu');
    expect(all.rows.map((r: Json) => r.metric)).toEqual(['system.cpu.user']);
  });

  it('shows a metric in detail', async () => {
    const d = await h.api('GET', '/usage/metrics/detail?metric=app.checkout.latency');
    expect(d).toMatchObject({ metric: 'app.checkout.latency', custom: true, series: 50, queries30d: 1, config: null });
    const userId = d.tagKeys.find((t: Json) => t.key === 'user_id');
    expect(userId).toMatchObject({ values: 50, indexed: true, queried: 0 });
    expect(d.tagKeys[0].key).toBe('user_id');
    expect(d.tagKeys.find((t: Json) => t.key === 'env')).toMatchObject({ values: 1, queried: 1 });
    expect(d.keys[0].key).toBe(keyId);
    expect(d.services).toEqual([{ service: 'checkout', series: 50 }]);
    expect(d.monthlyCost).toBeCloseTo(50 * 0.0305, 6);
  });

  it('recommends dropping tags nobody uses', async () => {
    const recs = await h.api<Json[]>('GET', '/usage/metrics/recommendations?minSeries=10');
    expect(recs.map((r) => r.metric)).toEqual(['app.checkout.latency', 'app.search.hits']);
    expect(recs[0]).toMatchObject({ keep: ['env', 'service', 'team'], drop: ['user_id'], series: 50, seriesAfter: 1, saved: 49 });
    expect(recs[0].savedCost).toBeCloseTo(49 * 0.0305, 6);
    expect(recs[0].usedBy.queries).toBe(1);
    expect(recs[1]).toMatchObject({ drop: ['shard'], seriesAfter: 1, saved: 9 });
  });

  it('previews a tag configuration with what it breaks', async () => {
    await h.api('POST', '/monitors', {
      type: 'metric',
      name: 'Slow checkouts per user',
      serviceId,
      config: { queries: [{ name: 'a', source: 'metrics', query: 'avg:app.checkout.latency{env:prod} by {user_id}' }], thresholds: { critical: 900 } },
    });
    const preview = await h.api('POST', '/usage/metrics/tag-configs/preview', { metric: 'app.checkout.latency', tags: ['service', 'env', 'team'] }, viewer);
    expect(preview).toMatchObject({ seriesBefore: 50, seriesAfter: 1, saved: 49, dropped: ['user_id'], brokenQueryTags: [] });
    expect(preview.affected).toEqual([expect.objectContaining({ kind: 'monitor', name: 'Slow checkouts per user', broken: ['user_id'] })]);

    const block = await h.api('POST', '/usage/metrics/tag-configs/preview', { metric: 'app.checkout.latency', mode: 'block', tags: ['service'] });
    expect(block).toMatchObject({ dropped: ['service'], seriesAfter: 50, saved: 0, brokenQueryTags: [{ tag: 'service', queries: 1 }] });
  });

  it('applies a tag allowlist to new writes and warns queries about dropped tags', async () => {
    expect(await status('PUT', '/usage/metrics/tag-configs', { metric: 'app.checkout.latency', tags: ['env'] }, responder)).toBe(403);
    const res = await h.api('PUT', '/usage/metrics/tag-configs', { metric: 'app.checkout.latency', tags: ['service', 'env', 'team'] });
    expect(res.config).toMatchObject({ metric: 'app.checkout.latency', mode: 'allow', tags: ['env', 'service', 'team'], seriesBefore: 50, seriesAfter: 1 });

    await writeMetrics(h.opsvorn.ctx, [100, 101, 102].map((i) => gauge('app.checkout.latency', { team: 'payments', service: 'checkout', env: 'prod', user_id: `u${i}` })));
    const stored = await seriesOf('app.checkout.latency');
    expect(stored).toHaveLength(51);
    expect(stored.filter((s) => !('user_id' in s.tags)).map((s) => s.tags)).toEqual([{ env: 'prod', service: 'checkout', team: 'payments' }]);

    const now = Date.now();
    const q = await h.api('POST', '/metrics/query', { query: 'avg:app.checkout.latency{*} by {user_id}', from: now - HOUR, to: now });
    expect(q.warnings.join(' ')).toMatch(/app\.checkout\.latency: user_id is no longer indexed/);

    const detail = await h.api('GET', '/usage/metrics/detail?metric=app.checkout.latency');
    expect(detail.config.tags).toEqual(['env', 'service', 'team']);
    expect(detail.tagKeys.find((t: Json) => t.key === 'user_id').indexed).toBe(false);
    expect((await h.api<Json[]>('GET', '/usage/metrics/tag-configs')).map((c) => c.metric)).toEqual(['app.checkout.latency']);

    expect(await status('DELETE', '/usage/metrics/tag-configs?metric=app.checkout.latency')).toBe(204);
    expect(await status('DELETE', '/usage/metrics/tag-configs?metric=app.checkout.latency')).toBe(404);
    await writeMetrics(h.opsvorn.ctx, [gauge('app.checkout.latency', { team: 'payments', service: 'checkout', env: 'prod', user_id: 'u200' })]);
    expect((await seriesOf('app.checkout.latency')).some((s) => s.tags.user_id === 'u200')).toBe(true);
  });

  it('lists unused metrics and stops indexing them', async () => {
    const unused = await h.api('GET', '/usage/metrics/unused?custom=true');
    expect(unused.rows.map((r: Json) => r.metric)).toEqual(['app.search.hits']);
    expect(unused.rows[0]).toMatchObject({ series: 10, configured: false, lastQueriedAt: null, dashboards: 0, monitors: 0 });
    expect(await status('GET', '/usage/metrics/unused?days=7')).toBe(400);

    const stopped = await h.api<Json[]>('POST', '/usage/metrics/tag-configs/stop-indexing', { metrics: ['app.search.hits'] });
    expect(stopped).toEqual([expect.objectContaining({ metric: 'app.search.hits', mode: 'allow', tags: [], percentiles: false, seriesBefore: 10, seriesAfter: 1 })]);
    await writeMetrics(h.opsvorn.ctx, [gauge('app.search.hits', { team: 'search', service: 'search', env: 'prod', shard: 's99' }, { host: 'search-1' })]);
    const stored = await seriesOf('app.search.hits');
    expect(stored.find((s) => Object.keys(s.tags).length === 0)).toMatchObject({ host: null });
    await h.apiRaw('DELETE', '/usage/metrics/tag-configs?metric=app.search.hits');
  });

  it('re-aggregates counts, gauges and distributions onto the allowed tags without losing values', async () => {
    const metrics = { count: 'app.reagg.count', gauge: 'app.reagg.gauge', dist: 'app.reagg.dist', summary: 'app.reagg.summary' };
    for (const metric of Object.values(metrics)) {
      await h.api('PUT', '/usage/metrics/tag-configs', { metric, tags: ['service'], percentiles: metric !== metrics.summary });
    }
    const t0 = Math.floor((Date.now() - 60_000) / 10_000) * 10_000;
    const at = (name: string, kind: MetricSampleInput['kind'], user: string, offset: number, extra: Partial<MetricSampleInput>) =>
      gauge(name, { service: 'web', user_id: user }, { kind, timestamp: t0 + offset, host: `h-${user}`, ...extra });
    // Two writes: samples collapse within a batch and onto the point already stored.
    for (const [user, offset, value, observations] of [
      ['u1', 1000, 1, [1, 2]],
      ['u2', 3000, 9, [3]],
    ] as const) {
      await writeMetrics(h.opsvorn.ctx, [
        at(metrics.count, 'count', user, offset, { value }),
        at(metrics.gauge, 'gauge', user, offset, { value: value + 4 }),
        at(metrics.dist, 'distribution', user, offset, { observations: [...observations] }),
        at(metrics.summary, 'distribution', user, offset, { observations: [...observations] }),
      ]);
    }
    await writeMetrics(h.opsvorn.ctx, [
      at(metrics.count, 'count', 'u3', 5000, { value: 3 }),
      at(metrics.gauge, 'gauge', 'u3', 5000, { value: 7 }),
      at(metrics.dist, 'distribution', 'u3', 5000, { observations: [4] }),
      at(metrics.summary, 'distribution', 'u3', 5000, { observations: [4] }),
    ]);

    const pointsOf = (name: string) =>
      h.opsvorn.ctx.db
        .select({ tags: metricSeries.tags, host: metricSeries.host, count: metricPoints.count, sum: metricPoints.sum, min: metricPoints.min, max: metricPoints.max, last: metricPoints.last, bins: metricPoints.bins })
        .from(metricPoints)
        .innerJoin(metricSeries, eq(metricSeries.id, metricPoints.seriesId))
        .where(eq(metricSeries.name, name));
    const one = async (name: string) => {
      const rows = await pointsOf(name);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tags: { service: 'web' }, host: null });
      return rows[0];
    };
    expect(await one(metrics.count)).toMatchObject({ count: 3, sum: 13 });
    expect(await one(metrics.gauge)).toMatchObject({ count: 3, sum: 25, min: 5, max: 13, last: 7 });
    const dist = await one(metrics.dist);
    expect(dist).toMatchObject({ count: 4, sum: 10, min: 1, max: 4 });
    expect(Object.values(dist.bins ?? {}).reduce((a, n) => a + n, 0)).toBe(4);
    expect(await one(metrics.summary)).toMatchObject({ count: 4, sum: 10, min: 1, max: 4, bins: null });

    for (const metric of Object.values(metrics)) await h.apiRaw('DELETE', `/usage/metrics/tag-configs?metric=${metric}`);
  });
});

describe('series caps', () => {
  it('drops series over a metric cap and reports the hits', async () => {
    const res = await h.apiRaw('POST', '/usage/metrics/caps', { scope: 'metric', target: 'app.noisy', maxSeries: 5 });
    expect(res.statusCode).toBe(201);
    const cap = res.json();
    expect(cap).toMatchObject({ scope: 'metric', target: 'app.noisy', maxSeries: 5, policy: 'drop', enabled: true });
    expect(await status('POST', '/usage/metrics/caps', { scope: 'metric', target: 'app.noisy', maxSeries: 9 })).toBe(409);
    expect(await status('POST', '/usage/metrics/caps', { scope: 'metric', target: 'app.other', maxSeries: 9 }, responder)).toBe(403);

    const written = await writeMetrics(
      h.opsvorn.ctx,
      Array.from({ length: 8 }, (_, i) => gauge('app.noisy', { service: 'api', request_id: `r${i}` })),
    );
    expect(written.accepted).toBe(5);
    expect(await seriesOf('app.noisy')).toHaveLength(5);

    await flushMeter(h.opsvorn.ctx);
    const [hits] = await h.opsvorn.ctx.db.select().from(metricCapHits).where(eq(metricCapHits.capId, cap.id));
    expect(hits).toMatchObject({ dropped: 3, aggregated: 0, blockedSeries: 3 });
    const [event] = await h.opsvorn.ctx.db.select().from(usageEvents).where(and(eq(usageEvents.kind, 'cap_hit'), eq(usageEvents.capId, cap.id)));
    expect(event.title).toMatch(/app\.noisy/);

    const caps = await h.api<Json[]>('GET', '/usage/metrics/caps');
    expect(caps.find((c) => c.id === cap.id)).toMatchObject({ hits24h: 3, liveSeries: 5 });
  });

  it('folds overflow series into one when the policy is aggregate', async () => {
    const [cap] = (await h.api<Json[]>('GET', '/usage/metrics/caps')).filter((c) => c.target === 'app.noisy');
    expect(await h.api('PATCH', `/usage/metrics/caps/${cap.id}`, { policy: 'aggregate' })).toMatchObject({ policy: 'aggregate' });
    const written = await writeMetrics(
      h.opsvorn.ctx,
      Array.from({ length: 4 }, (_, i) => gauge('app.noisy', { service: 'api', request_id: `late${i}` })),
    );
    expect(written.accepted).toBe(4);
    const stored = await seriesOf('app.noisy');
    expect(stored).toHaveLength(6);
    expect(stored.filter((s) => s.tags.overflow === 'true').map((s) => s.tags)).toEqual([{ overflow: 'true', service: 'api' }]);
    expect(await status('DELETE', `/usage/metrics/caps/${cap.id}`)).toBe(204);
    expect(await status('DELETE', `/usage/metrics/caps/${cap.id}`)).toBe(404);
  });

  it('fails open: a broken hook never loses data', async () => {
    await h.api('POST', '/usage/metrics/caps', { scope: 'metric', target: 'app.failopen', maxSeries: 1 });
    const errors = meteringHookStats().errors;
    injectMeteringFault(h.opsvorn.ctx.db, new Error('injected metering fault'));
    try {
      const written = await writeMetrics(
        h.opsvorn.ctx,
        Array.from({ length: 4 }, (_, i) => gauge('app.failopen', { i: String(i) })),
      );
      expect(written.accepted).toBe(4);
    } finally {
      injectMeteringFault(h.opsvorn.ctx.db, null);
    }
    expect(await seriesOf('app.failopen')).toHaveLength(4);
    expect(meteringHookStats().errors).toBe(errors + 1);
    expect(meteringHookStats().lastError).toBe('injected metering fault');
  });
});

describe('settings and roles', () => {
  it('saves settings as an admin', async () => {
    expect(await status('PUT', '/usage/settings', { currency: 'EUR' }, responder)).toBe(403);
    expect(await status('PUT', '/usage/settings', { currency: 'euro' })).toBe(400);
    const saved = await h.api('PUT', '/usage/settings', { currency: 'EUR', attributionTags: ['cost_center'] });
    expect(saved).toMatchObject({ currency: 'EUR', attributionTags: ['cost_center'] });
    expect((await h.api('GET', '/usage/settings', undefined, viewer)).currency).toBe('EUR');
    expect((await h.api('GET', '/usage/summary', undefined, viewer)).currency).toBe('EUR');
  });

  it('requires a session', async () => {
    const res = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/usage/summary' });
    expect(res.statusCode).toBe(401);
  });
});

describe('ingest key attribution through HTTP intake', () => {
  it('counts concurrent requests against the key that authenticated each one', async () => {
    const second = await h.api<{ key: Json; token: string }>('POST', '/ingest-keys', { name: 'Second key' });
    drainMeterState(h.opsvorn.ctx.db);
    const now = Math.floor(Date.now() / 1000);
    const series = (n: number, src: string) =>
      JSON.stringify({ series: [{ metric: 'app.attributed', type: 'gauge', points: Array.from({ length: n }, (_, i) => [now - 60 - i, 1]), tags: [`src:${src}`] }] });
    const json = { 'content-type': 'application/json' };
    const sends = [];
    for (let i = 0; i < 5; i++) {
      sends.push(h.send('POST', '/api/v1/series', series(3, 'first'), { headers: json }));
      sends.push(h.send('POST', '/api/v1/series', series(2, 'second'), { key: second.token, headers: json }));
    }
    for (const res of await Promise.all(sends)) expect(res.statusCode, res.body).toBe(202);
    const points = Object.fromEntries(drainMeterState(h.opsvorn.ctx.db).keyPoints.map((k) => [k.key, k.points]));
    expect(points[keyId]).toBe(15);
    expect(points[second.key.id]).toBe(10);
  });
});
