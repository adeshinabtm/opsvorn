import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { genmetricDefinitions, genmetricUsage, logPipelines, logs } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import type { RumApp } from '../src/shared/rum';
import { updateDefinition } from '../src/telemetry/genmetrics/definitions';
import { genMetricsLiveStats, reloadGenMetrics, startGenMetrics, stopGenMetrics } from '../src/telemetry/genmetrics/live';
import { invalidatePipelines } from '../src/telemetry/logs/pipelines';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { newSpanId, newTraceId, span } from './apm-fixtures';
import { define, flush, HOUR, logRec, MIN, single, totals } from './genmetrics-helpers';
import { batch, bootRum, newSessionId, page, type RumHarness, UA } from './rum-helpers';

describe('generated metrics from logs and spans (live)', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let ctx: Ctx;

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    ctx = opsvorn.ctx;
    await startGenMetrics(ctx);
  });

  afterAll(async () => {
    if (ctx) await stopGenMetrics(ctx);
    await opsvorn?.close();
  });

  it('counts logs that exclusion filters drop before storage', async () => {
    await ctx.db.insert(logPipelines).values({
      name: 'Checkout noise',
      filter: 'service:checkout',
      enabled: true,
      position: 0,
      processors: [{ type: 'exclusion', query: 'status:debug', rate: 0 }] as unknown as Record<string, unknown>[],
    });
    invalidatePipelines(ctx);
    await define(ctx, { name: 'gm.checkout.logs', source: 'logs', query: 'service:checkout', groupBy: ['status'] });

    const res = await writeLogs(ctx, [
      logRec({ service: 'checkout', status: 'error' }),
      logRec({ service: 'checkout', status: 'debug' }),
      logRec({ service: 'checkout', status: 'debug' }),
      logRec({ service: 'checkout', status: 'info' }),
      logRec({ service: 'web', status: 'error' }),
    ]);
    await flush(ctx);

    expect(res.accepted).toBe(5);
    expect(await totals(ctx, 'sum:gm.checkout.logs{*} by {status}.as_count()')).toEqual({ 'status:debug': 2, 'status:error': 1, 'status:info': 1 });
    const stored = await ctx.db.select({ status: logs.status, n: count() }).from(logs).where(eq(logs.service, 'checkout')).groupBy(logs.status).orderBy(logs.status);
    expect(stored).toEqual([
      { status: 'error', n: 1 },
      { status: 'info', n: 1 },
    ]);
  });

  it('counts each stored span once and sampled-out spans by their weight', async () => {
    await define(ctx, { name: 'gm.spans.hits', source: 'spans', query: 'service:weights', groupBy: ['resource'] });
    const retried = [span({ service: 'weights', kind: 'server', resource: 'GET /a' }), span({ service: 'weights', kind: 'server', resource: 'GET /b' })];

    await writeSpans(ctx, retried);
    await writeSpans(ctx, retried);
    await writeSpans(ctx, [span({ service: 'weights', kind: 'server', resource: 'GET /a' })], { keep: false, weight: 5 });
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.spans.hits{*} by {resource}.as_count()')).toEqual({ 'resource:GET /a': 6, 'resource:GET /b': 1 });
  });

  it('counts entry span errors only', async () => {
    await define(ctx, { name: 'gm.spans.entry_errors', source: 'spans', query: 'service:entry', measure: { type: 'errors', entryOnly: true } });
    const traceId = newTraceId();
    const root = span({ service: 'entry', kind: 'server', status: 'error', traceId });
    const child = span({ service: 'entry', kind: 'internal', status: 'error', traceId, parentSpanId: root.spanId });
    const fine = span({ service: 'entry', kind: 'server', status: 'ok' });
    const called = span({ service: 'entry', kind: 'server', status: 'error', parentSpanId: newSpanId() });

    await writeSpans(ctx, [root, child, fine, called]);
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.spans.entry_errors{*}.as_count()')).toEqual({ '*': 2 });
  });

  it('filters on attributes and groups by reserved fields, tags and attributes, with n/a for missing values', async () => {
    await define(ctx, { name: 'gm.logs.server_errors', source: 'logs', query: 'service:groups @http.status_code:>=500', groupBy: ['env', 'team', '@region'] });

    await writeLogs(ctx, [
      logRec({ service: 'groups', tags: { team: 'pay' }, attributes: { region: 'eu', http: { status_code: 503 } } }),
      logRec({ service: 'groups', tags: { team: 'pay' }, attributes: { region: 'eu', http: { status_code: 500 } } }),
      logRec({ service: 'groups', attributes: { team: 'pay', region: 'us', 'http.status_code': 502 } }),
      logRec({ service: 'groups', env: 'staging', attributes: { http: { status_code: 504 } } }),
      logRec({ service: 'groups', tags: { team: 'pay' }, attributes: { region: 'eu', http: { status_code: 404 } } }),
      logRec({ service: 'other', tags: { team: 'pay' }, attributes: { region: 'eu', http: { status_code: 500 } } }),
    ]);
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.logs.server_errors{*} by {env,team,region}.as_count()')).toEqual({
      'env:prod,region:eu,team:pay': 2,
      'env:prod,region:us,team:pay': 1,
      'env:staging,region:n/a,team:n/a': 1,
    });
  });

  it('writes distributions with exact count, sum, min and max, and percentiles from the sketch', async () => {
    await define(ctx, { name: 'gm.spans.latency', source: 'spans', query: 'service:dist', measure: { type: 'distribution', field: 'duration' } });
    const startUs = (Date.now() - 2 * MIN) * 1000;

    await writeSpans(
      ctx,
      Array.from({ length: 100 }, (_, i) => span({ service: 'dist', kind: 'server', startUs, durationUs: (i + 1) * 1000 })),
    );
    await flush(ctx);

    expect(await single(ctx, 'count:gm.spans.latency{*}')).toBe(100);
    expect(await single(ctx, 'sum:gm.spans.latency{*}')).toBeCloseTo(5050, 6);
    expect(await single(ctx, 'min:gm.spans.latency{*}')).toBe(1);
    expect(await single(ctx, 'max:gm.spans.latency{*}')).toBe(100);
    expect(await single(ctx, 'avg:gm.spans.latency{*}')).toBeCloseTo(50.5, 6);
    expect(Math.abs((await single(ctx, 'p95:gm.spans.latency{*}')) - 95)).toBeLessThan(95 * 0.03);
  });

  it('folds groups beyond the cardinality limit into other, per hour', async () => {
    const row = await define(ctx, { name: 'gm.logs.by_user', source: 'logs', query: 'service:limits', groupBy: ['@user'], cardinalityLimit: 3 });
    const t = Date.now() - 2 * MIN;
    const users = ['ana', 'ben', 'cat', 'dan', 'eve'];
    const query = 'sum:gm.logs.by_user{*} by {user}.as_count()';

    await writeLogs(
      ctx,
      users.flatMap((user, i) => Array.from({ length: i + 1 }, () => logRec({ service: 'limits', timestamp: t, attributes: { user } }))),
    );
    await flush(ctx);
    expect(await totals(ctx, query)).toEqual({ 'user:ana': 1, 'user:ben': 2, 'user:cat': 3, 'user:other': 9 });

    // Admitted groups keep their series; a new one still folds.
    await writeLogs(ctx, [logRec({ service: 'limits', timestamp: t, attributes: { user: 'ana' } }), logRec({ service: 'limits', timestamp: t, attributes: { user: 'fay' } })]);
    await flush(ctx);
    expect(await totals(ctx, query)).toEqual({ 'user:ana': 2, 'user:ben': 2, 'user:cat': 3, 'user:other': 10 });

    const [def] = await ctx.db.select().from(genmetricDefinitions).where(eq(genmetricDefinitions.id, row.id));
    expect(def!.overLimitAt).not.toBeNull();
    const usage = await ctx.db.select().from(genmetricUsage).where(eq(genmetricUsage.definitionId, row.id));
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ events: 17, series: 4, folded: 10 });
  });

  it('reloads definitions when they change, disable or re-enable', async () => {
    const row = await define(ctx, { name: 'gm.logs.reload', source: 'logs', query: 'service:reload-a' });
    const write = (service: string, n: number, timestamp = Date.now() - MIN) =>
      writeLogs(
        ctx,
        Array.from({ length: n }, () => logRec({ service, timestamp })),
      );

    await write('reload-a', 2);
    await write('reload-b', 1);
    await updateDefinition(ctx, row.id, { query: 'service:reload-b' });
    await reloadGenMetrics(ctx);
    await write('reload-a', 1);
    await write('reload-b', 3);
    await updateDefinition(ctx, row.id, { enabled: false });
    await reloadGenMetrics(ctx);
    await write('reload-b', 2);
    // Re-enabled 30 s ago: counting resumes from then, the disabled gap stays empty.
    await updateDefinition(ctx, row.id, { enabled: true }, Date.now() - 30_000);
    await reloadGenMetrics(ctx);
    await write('reload-b', 4, Date.now() - MIN);
    await write('reload-b', 1, Date.now() - 1000);
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.logs.reload{*}.as_count()')).toEqual({ '*': 6 });
  });

  it('does not count events that arrive more than an hour late, and reports them', async () => {
    await define(ctx, { name: 'gm.logs.late', source: 'logs', query: 'service:late' }, { now: Date.now() - 3 * HOUR });
    const before = genMetricsLiveStats(ctx)!.late;

    await writeLogs(ctx, [logRec({ service: 'late', timestamp: Date.now() - 2 * HOUR }), logRec({ service: 'late' })]);
    await flush(ctx);

    expect(genMetricsLiveStats(ctx)!.late - before).toBe(1);
    expect(await totals(ctx, 'sum:gm.logs.late{*}.as_count()')).toEqual({ '*': 1 });
  });

  it('never mixes two databases', async () => {
    const other = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    try {
      await startGenMetrics(other.ctx);
      await define(ctx, { name: 'gm.logs.scoped', source: 'logs', query: 'service:scoped' });
      await define(other.ctx, { name: 'gm.logs.scoped', source: 'logs', query: 'service:scoped' });

      await writeLogs(ctx, [logRec({ service: 'scoped' }), logRec({ service: 'scoped' })]);
      await writeLogs(other.ctx, [logRec({ service: 'scoped' }), logRec({ service: 'scoped' }), logRec({ service: 'scoped' })]);
      await flush(ctx);
      await flush(other.ctx);

      expect(await totals(ctx, 'sum:gm.logs.scoped{*}.as_count()')).toEqual({ '*': 2 });
      expect(await totals(other.ctx, 'sum:gm.logs.scoped{*}.as_count()')).toEqual({ '*': 3 });
    } finally {
      await stopGenMetrics(other.ctx);
      await other.close();
    }
  });
});

describe('generated metrics from RUM (live)', () => {
  let h: RumHarness;
  let ctx: Ctx;
  let app: RumApp;
  const shop = (path: string) => `https://shop.example.com${path}`;

  beforeAll(async () => {
    h = await bootRum();
    ctx = h.opsvorn.ctx;
    await startGenMetrics(ctx);
    app = await h.createApp({ name: 'Storefront', service: 'storefront-web' });
  });

  afterAll(async () => {
    if (ctx) await stopGenMetrics(ctx);
    await h?.close();
  });

  it('counts each view once while the SDK re-sends it', async () => {
    await define(ctx, { name: 'gm.rum.views', source: 'rum', query: 'path:/home OR path:/cart', measure: { type: 'count', rumEvent: 'view' }, groupBy: ['app', 'view'] });
    const sid = newSessionId();
    const t = Date.now() - 2 * MIN;
    const home = page(sid, shop('/home'), { name: 'Home' });
    const cart = page(sid, shop('/cart'));
    const send = async (events: Array<Record<string, unknown>>) => {
      const res = await h.intake(app.clientToken, batch(events), { headers: { 'user-agent': UA.chromeMac } });
      expect(res.statusCode).toBe(202);
    };

    await send([home.view(t), cart.view(t + 1000)]);
    await send([home.view(t, { time_spent: 5000 }), cart.view(t + 1000, { time_spent: 100 })]);
    await flush(ctx);
    await send([cart.view(t + 1000, { time_spent: 9000 })]);
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.rum.views{*} by {app,view}.as_count()')).toEqual({ 'app:Storefront,view:Home': 1, 'app:Storefront,view:/cart': 1 });
  });

  it('counts sessions once by browser and leaves synthetic sessions out', async () => {
    await define(ctx, { name: 'gm.rum.sessions', source: 'rum', measure: { type: 'count', rumEvent: 'session' }, groupBy: ['browser'] });
    const t = Date.now() - 3 * MIN;
    const chrome = newSessionId();
    const firefox = newSessionId();
    const bot = newSessionId();

    await h.ingest(app, batch([page(chrome, shop('/')).view(t), page(chrome, shop('/cart')).view(t + 1000)]), { userAgent: UA.chromeMac });
    await h.ingest(app, batch([page(firefox, shop('/')).view(t)]), { userAgent: UA.firefoxLinux });
    await h.ingest(app, batch([page(bot, shop('/')).view(t)]), { userAgent: UA.synthetics });
    await flush(ctx);
    await h.ingest(app, batch([page(chrome, shop('/checkout')).view(t + 2000)]), { userAgent: UA.chromeMac });
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.rum.sessions{*} by {browser}.as_count()')).toEqual({ 'browser:Chrome': 1, 'browser:Firefox': 1 });
  });

  it('measures a vital once per view, at the first value reported', async () => {
    await define(ctx, { name: 'gm.rum.lcp', source: 'rum', query: 'path:/vitals', measure: { type: 'distribution', field: 'lcp', rumEvent: 'view' } });
    const t = Date.now() - 2 * MIN;
    const a = page(newSessionId(), shop('/vitals'));
    const b = page(newSessionId(), shop('/vitals'));

    await h.ingest(app, batch([a.view(t), b.view(t, { lcp: 1200 })]), { userAgent: UA.chromeMac });
    await h.ingest(app, batch([a.view(t, { lcp: 800 })]), { userAgent: UA.chromeMac });
    await flush(ctx);
    await h.ingest(app, batch([a.view(t, { lcp: 900 }), b.view(t, { lcp: 1300 })]), { userAgent: UA.chromeMac });
    await flush(ctx);

    expect(await single(ctx, 'count:gm.rum.lcp{*}')).toBe(2);
    expect(await single(ctx, 'sum:gm.rum.lcp{*}')).toBe(2000);
    expect(await single(ctx, 'min:gm.rum.lcp{*}')).toBe(800);
    expect(await single(ctx, 'max:gm.rum.lcp{*}')).toBe(1200);
  });

  it('counts actions matching an attribute filter, grouped by name', async () => {
    await define(ctx, { name: 'gm.rum.cart_actions', source: 'rum', query: '@cart:full', measure: { type: 'count', rumEvent: 'action' }, groupBy: ['name'] });
    const p = page(newSessionId(), shop('/cart'));
    const t = Date.now() - 2 * MIN;

    await h.ingest(
      app,
      batch([
        p.action(t, { name: 'checkout' }, { cart: 'full' }),
        p.action(t + 1, { name: 'checkout' }, { cart: 'full' }),
        p.action(t + 2, { name: 'remove item' }, { cart: 'full' }),
        p.action(t + 3, { name: 'checkout' }, { cart: 'empty' }),
      ]),
      { userAgent: UA.chromeMac },
    );
    await flush(ctx);

    expect(await totals(ctx, 'sum:gm.rum.cart_actions{*} by {name}.as_count()')).toEqual({ 'name:checkout': 2, 'name:remove item': 1 });
  });
});
