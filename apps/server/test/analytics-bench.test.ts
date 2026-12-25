// Opt-in benchmark for the target "queries stay interactive on 1M events and 50k users in PGlite".
// It loads the Acme shop simulation from the demo (about 19 events per shopper over 30 days) through
// the ingest pipeline into in-memory PGlite, then times each analysis through the HTTP API (median
// of 3 runs) and prints a table. PGlite runs in this process, so the table also shows the process CPU
// time of each request: close to the time on an idle machine when other work loads this one.
// Skipped unless OPSVORN_ANALYTICS_BENCH is set to the number of shoppers (1 means 52,000, about 1M events):
//   cd apps/server && OPSVORN_ANALYTICS_BENCH=1 pnpm exec vitest run test/analytics-bench.test.ts --reporter=default
// (--reporter=default keeps the table: the agent reporter Vitest picks for AI agents hides the
// console output of passing tests.)
// Set OPSVORN_ANALYTICS_BENCH_DATABASE_URL to an empty Postgres database to time Postgres instead.
// docs/product-analytics.md lists the latest results.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcmeSim, ingestAcme } from '../scripts/demo-analytics';
import { maintainAnalyticsTables } from '../src/telemetry/analytics/prune';
import { num, query } from '../src/telemetry/analytics/sqlutil';
import type { AnalyticsMonitor, PersonSummary } from '../src/telemetry/analytics/types';
import { bootAnalytics, type AnalyticsHarness, type Json } from './analytics-helpers';

const RAW = Number(process.env.OPSVORN_ANALYTICS_BENCH ?? 0);
const SHOPPERS = !Number.isFinite(RAW) || RAW <= 0 ? 0 : RAW === 1 ? 52_000 : Math.round(RAW);
/** Shoppers simulated per round, so the generated messages never all sit in memory at once. */
const ROUND = 5_200;
const RUNS = 3;
const DATABASE_URL = process.env.OPSVORN_ANALYTICS_BENCH_DATABASE_URL || undefined;

const FUNNEL = {
  steps: [{ event: 'product_viewed' }, { event: 'add_to_cart' }, { event: 'checkout_started' }, { event: 'order_completed' }],
  windowMinutes: 1440,
  range: '30d',
};
const CONVERSION_MONITOR = {
  name: 'Checkout conversion',
  query: { kind: 'funnel', steps: [{ event: 'checkout_started' }, { event: 'order_completed' }], windowMinutes: 30 },
  condition: { type: 'threshold', op: 'below', value: 70 },
  windowMinutes: 30,
  lagMinutes: 5,
  minSample: 15,
};
const REVENUE_MONITOR = {
  name: 'Revenue vs last week',
  query: { kind: 'insight', series: { event: 'order_completed', math: 'sum', property: 'revenue' } },
  condition: { type: 'change', op: 'drop', pct: 60, compareTo: '1w' },
  windowMinutes: 1440,
  lagMinutes: 15,
};

describe.skipIf(!SHOPPERS)('product analytics benchmark', () => {
  let h: AnalyticsHarness;
  const results: Array<{ name: string; median: number; first: number; cpu: number; note: string }> = [];
  const setup: string[] = [];

  beforeAll(async () => {
    h = await bootAnalytics(DATABASE_URL ? { databaseUrl: DATABASE_URL } : {});
    const source = async (name: string, kind: string) => (await h.createSource({ name, kind })).id;
    const ids = { web: await source('Acme web', 'browser'), ios: await source('Acme iOS', 'mobile'), backend: await source('Acme backend', 'server') };
    const now = Date.now();
    let events = 0;
    let generateMs = 0;
    let ingestMs = 0;
    for (let round = 0; round * ROUND < SHOPPERS; round++) {
      const t0 = performance.now();
      const data = new AcmeSim({ start: now, now, people: Math.min(ROUND, SHOPPERS - round * ROUND), seed: 7_000 + round }).generate();
      const t1 = performance.now();
      const stored = await ingestAcme(h.opsvorn.ctx, data, ids);
      events += stored;
      generateMs += t1 - t0;
      ingestMs += performance.now() - t1;
      console.log(`round ${round + 1}: ${stored} events in ${((performance.now() - t1) / 1000).toFixed(1)} s (total ${events})`);
    }
    // PGlite has no autovacuum: its maintenance loop vacuums and analyzes the tables every 5 minutes, so
    // a long-running server has done this by the time anyone asks. Postgres' autovacuum does the same.
    const m0 = performance.now();
    const maintained = DATABASE_URL ? null : await maintainAnalyticsTables(h.opsvorn.ctx);
    const maintainMs = performance.now() - m0;
    const [counts] = await query<Json>(
      h.opsvorn.ctx,
      sql`select (select count(*) from analytics_events) as events, (select count(*) from analytics_users) as people,
            (select count(*) from analytics_users where identified) as identified, (select count(*) from analytics_sessions) as sessions`,
    );
    const [size] = await query<Json>(h.opsvorn.ctx, sql`select pg_database_size(current_database()) as bytes`).catch(() => []);
    setup.push(
      `${num(counts?.events).toLocaleString('en-US')} events (${events.toLocaleString('en-US')} stored), ${num(counts?.people).toLocaleString('en-US')} people ` +
        `(${num(counts?.identified).toLocaleString('en-US')} identified), ${num(counts?.sessions).toLocaleString('en-US')} sessions` +
        (size ? `, database ${Math.round(num(size.bytes) / 1024 / 1024)} MB` : ''),
      `generated in ${(generateMs / 1000).toFixed(1)} s; ingested in ${(ingestMs / 1000).toFixed(1)} s (${Math.round(events / (ingestMs / 1000)).toLocaleString('en-US')} events/s)`,
    );
    if (maintained) setup.push(`maintenance (vacuumed ${maintained.vacuumed.length} and analyzed ${maintained.analyzed.length} tables) in ${(maintainMs / 1000).toFixed(1)} s`);
  }, 3_600_000);

  afterAll(async () => {
    const width = Math.max(...results.map((r) => r.name.length), 8);
    console.log(
      [
        '',
        `Product analytics benchmark: ${SHOPPERS.toLocaleString('en-US')} shoppers on ${DATABASE_URL ? 'Postgres' : 'in-memory PGlite'}`,
        ...setup.map((line) => `  ${line}`),
        '',
        `  ${'Query'.padEnd(width)}  ${'median'.padStart(8)} ${'first'.padStart(8)}${DATABASE_URL ? '' : ` ${'CPU'.padStart(8)}`}  result`,
        ...results.map(
          (r) =>
            `  ${r.name.padEnd(width)}  ${`${r.median}`.padStart(5)} ms ${`${r.first}`.padStart(5)} ms` +
            `${DATABASE_URL ? '' : ` ${`${r.cpu}`.padStart(5)} ms`}  ${r.note}`,
        ),
        '',
      ].join('\n'),
    );
    await h?.close();
  });

  async function time<T>(name: string, run: () => Promise<T>, note: (r: T) => string = () => ''): Promise<T> {
    const ms: number[] = [];
    const cpu: number[] = [];
    let last: T | undefined;
    for (let i = 0; i < RUNS; i++) {
      const c = process.cpuUsage();
      const t = performance.now();
      last = await run();
      ms.push(Math.round(performance.now() - t));
      const used = process.cpuUsage(c);
      cpu.push(Math.round((used.user + used.system) / 1000));
    }
    const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
    results.push({ name, median: median(ms), first: ms[0]!, cpu: median(cpu), note: note(last as T) });
    return last as T;
  }

  it('times every analysis', async () => {
    const post = (path: string, body: unknown) => () => h.api<Json>('POST', path, body);
    const get = (path: string) => () => h.api<Json>('GET', path);

    await time('Overview (30 days)', get('/analytics/overview'));
    const trend = await time('Insight: pageviews per day', post('/analytics/insights', { series: [{ event: '$pageview' }], interval: 'day', range: '30d' }));
    expect(trend.series.length).toBe(1);
    await time('Insight: unique viewers vs previous period', post('/analytics/insights', { series: [{ event: '$pageview', math: 'uniques' }], compare: true, range: '30d' }));
    await time('Insight: pageviews by browser', post('/analytics/insights', { series: [{ event: '$pageview' }], breakdown: { scope: 'event', key: '$browser' }, range: '30d' }));
    await time('Insight: revenue p90 by plan (user property)', post('/analytics/insights', { series: [{ event: 'order_completed', math: 'p90', property: 'revenue' }], breakdown: { scope: 'user', key: 'plan' }, range: '30d' }));
    await time(
      'Insight: hourly, 3 series and a formula',
      post('/analytics/insights', {
        series: [{ event: 'checkout_started' }, { event: 'order_completed' }, { event: 'order_completed', math: 'sum', property: 'revenue' }],
        formula: 'B / A * 100',
        interval: 'hour',
        range: '7d',
      }),
    );
    const funnel = await time('Funnel: 4 steps, 30 days', post('/analytics/funnels', FUNNEL), (r) => `${r.people} entered`);
    expect(funnel.people).toBeGreaterThan(0);
    await time('Funnel: 4 steps by browser', post('/analytics/funnels', { ...FUNNEL, breakdown: { scope: 'event', key: '$browser' } }));
    await time('Funnel: strict order', post('/analytics/funnels', { ...FUNNEL, order: 'strict' }));
    await time('Funnel: people who dropped at checkout', post('/analytics/funnels/persons', { ...FUNNEL, step: 2, status: 'dropped', limit: 100 }));
    await time('Why did they drop? (checkout, 30 days)', post('/analytics/funnels/why', { ...FUNNEL, step: 2 }), (r) => `${r.factors.length} factors; ${r.factors[0]?.label ?? ''}`);
    await time(
      'Retention: new users, daily',
      post('/analytics/retention', { startEvent: { event: '$pageview' }, returnEvent: { event: '$pageview' }, period: 'day', mode: 'first_time', range: '30d' }),
    );
    await time(
      'Retention: recurring, weekly',
      post('/analytics/retention', { startEvent: { event: 'product_viewed' }, returnEvent: { event: 'order_completed' }, period: 'week', mode: 'recurring', range: '30d' }),
    );
    await time('Paths: after a search', post('/analytics/paths', { start: { event: 'search' }, depth: 5, include: 'all', nodesPerStep: 6, range: '30d' }));
    await time('Paths: from the first event', post('/analytics/paths', { depth: 5, include: 'pageviews', range: '7d' }));
    await time(
      'Experiment: one-page checkout',
      post('/analytics/experiments', {
        exposure: { event: 'experiment_viewed', filters: [{ key: 'experiment_id', op: 'eq', value: 'one_page_checkout' }] },
        variantProperty: 'variation_id',
        goal: { event: 'order_completed' },
        control: 'control',
        windowMinutes: 1440,
        range: '14d',
      }),
    );
    const list = await time('People: most recent 50', get('/analytics/users?limit=50'), (r) => `${r.total} people`);
    await time('People: search', get('/analytics/users?q=usr_a&limit=50'));
    const someone = (list.users as PersonSummary[])[0]!;
    await time('Profile', get(`/analytics/users/${encodeURIComponent(someone.personId)}`));
    await time('Profile: event timeline', get(`/analytics/users/${encodeURIComponent(someone.personId)}/events?limit=100`));
    await time(
      'Segment preview: 3+ orders in 30 days',
      post('/analytics/segments/preview', { definition: { match: 'all', conditions: [{ type: 'event', event: 'order_completed', op: 'gte', count: 3, days: 30 }] } }),
    );
    await time(
      'Segment preview: pro and carted, no order',
      post('/analytics/segments/preview', {
        definition: {
          match: 'all',
          conditions: [
            { type: 'property', filter: { scope: 'user', key: 'plan', op: 'eq', value: 'pro' } },
            { type: 'event', event: 'add_to_cart', op: 'gte', count: 1, days: 7 },
            { type: 'event', event: 'order_completed', op: 'eq', count: 0, days: 7 },
          ],
        },
      }),
    );
    await time('Event catalog', get('/analytics/defs/events'));
    await time('Property values (utm_source)', get('/analytics/defs/values?key=utm_source'));
    await time('Live events', get('/analytics/events/live?limit=100'));
    const conversion = await h.api<AnalyticsMonitor>('POST', '/analytics/monitors', CONVERSION_MONITOR);
    const revenue = await h.api<AnalyticsMonitor>('POST', '/analytics/monitors', REVENUE_MONITOR);
    await time('Monitor: checkout conversion (30 min)', post(`/analytics/monitors/${conversion.id}/evaluate`, {}));
    await time('Monitor: revenue vs last week (1 day)', post(`/analytics/monitors/${revenue.id}/evaluate`, {}));
    await time('Monitor preview: 24 points of 1 day', post('/analytics/monitors/preview', REVENUE_MONITOR));
  }, 3_600_000);
});
