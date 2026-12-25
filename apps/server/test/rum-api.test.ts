// The RUM read and management API over a fixed set of sessions: applications and roles, the
// performance summary (exact percentiles), views, breakdowns, facets, error issues, sessions, trace
// links, resources, the derived rum.* metrics, the route cap and retention.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rumApps } from '../src/db/schema';
import type { MetricQueryResult } from '../src/shared/metrics';
import type {
  RumApp,
  RumAppsResponse,
  RumBreakdownRow,
  RumFacets,
  RumIssue,
  RumIssueDetail,
  RumPerformance,
  RumResourceRow,
  RumSessionDetail,
  RumSessionList,
  RumTraceEvent,
  RumViewRow,
  VitalKey,
} from '../src/shared/rum';
import { pruneRum } from '../src/telemetry/rum/retention';
import { batch, bootRum, type Json, newSessionId, page, type RumHarness, stack, traceId, UA } from './rum-helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Hour-aligned, so a one-hour metric step puts every fixture in one bucket. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR;
const ago = (minutes: number) => NOW - Math.round(minutes * MINUTE);
const RANGE = `from=${NOW - HOUR}&to=${NOW}`;

const TRACE_A = traceId();
const TRACE_B = traceId();
const geckoStack = (fn: string, file: string) => `${fn}@${file}:12:5\nonclick@${file}:1:200`;

let h: RumHarness;
let store: RumApp;
let admin: RumApp;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };
/** Sessions: A (Chrome, US, errors + frustration), B (Safari iPhone, DE, errors), C (Firefox, staging, one error), F (Chrome, no vitals), D (synthetic). */
const S = { a: newSessionId(), b: newSessionId(), c: newSessionId(), d: newSessionId(), e: newSessionId(), f: newSessionId() };

/** Vitals of the real (non-synthetic) Storefront views, for exact percentile expectations. */
const VIEW_VITALS: Array<Partial<Record<VitalKey | 'loading', number>>> = [
  { loading: 800, lcp: 1000, fcp: 400, ttfb: 100, cls: 0.01, inp: 80 },
  { loading: 1500, lcp: 2000, fcp: 700, ttfb: 200, cls: 0.05, inp: 150 },
  { loading: 2500, lcp: 3000, fcp: 1200, ttfb: 600, cls: 0.2, inp: 300 },
  { loading: 4500, lcp: 5000, fcp: 2000, ttfb: 900, cls: 0.3, inp: 600 },
  { loading: 1200, lcp: 1500, fcp: 500, ttfb: 300, cls: 0 },
  {},
];
const wire = (v: Partial<Record<VitalKey | 'loading', number>>) => {
  const { loading, ...rest } = v;
  return { ...rest, ...(loading === undefined ? {} : { loading_time: loading }) };
};

/** Postgres percentile_cont: linear interpolation between the closest ranks. */
function percentileCont(values: number[], p: number): number {
  const s = [...values].sort((x, y) => x - y);
  const pos = p * (s.length - 1);
  const lo = Math.floor(pos);
  return s[lo]! + (s[Math.ceil(pos)]! - s[lo]!) * (pos - lo);
}
const valuesOf = (key: VitalKey | 'loading') => VIEW_VITALS.map((v) => v[key]).filter((v): v is number => v !== undefined);

async function load(app: RumApp, events: Json[], extra: Json, userAgent: string, country: string | null = null) {
  const res = await h.ingest(app, batch(events, extra), { now: NOW, userAgent, country });
  if (res.accepted !== events.length) throw new Error(`fixture not stored: ${JSON.stringify(res)}`);
}

beforeAll(async () => {
  h = await bootRum();
  store = await h.createApp({ name: 'Storefront', service: 'storefront-web', traceOrigins: ['https://api.store.test'] });
  admin = await h.createApp({ name: 'Admin console', service: 'admin-web' });
  viewer = await h.addUser('Vera', 'viewer');
  responder = await h.addUser('Rory', 'responder');

  const chromeFile = 'https://store.test/assets/app.1a2b3c4d.js';
  const aHome = page(S.a, 'https://store.test/');
  const aProduct = page(S.a, 'https://store.test/products/1', { referrer: 'https://store.test/' });
  await load(
    store,
    [
      aHome.view(ago(50), { ...wire(VIEW_VITALS[0]!), time_spent: 60_000 }),
      aHome.resource(ago(49.9), { type: 'image', url: 'https://cdn.store.test/img/a.jpg', duration: 200, size: 1000, status: 200 }),
      aProduct.view(ago(49), { ...wire(VIEW_VITALS[1]!), loading_type: 'route_change', time_spent: 120_000 }),
      aProduct.resource(ago(48.6), { url: 'https://api.store.test/cart/123', duration: 300, status: 500, trace_id: TRACE_A, span_id: 'a1b2c3d4e5f60718' }),
      aProduct.action(ago(48.5), { name: 'Add to cart', target: 'button#add', frustration: ['error_click'] }),
      aProduct.error(ago(48.4), { message: 'Cart item 123 not found', type: 'Error', stack: stack('Cart item 123 not found', 'addToCart', chromeFile, 40, 7) }),
      aProduct.error(ago(48.3), {
        source: 'network',
        message: 'GET https://api.store.test/cart/123 failed: 500',
        type: 'HttpError',
        resource: { method: 'GET', url: 'https://api.store.test/cart/123', status: 500 },
      }),
    ],
    { version: '2.0.0', user: { id: 'u-1', name: 'Ada Lovelace', email: 'ada@example.com' }, context: { plan: 'pro' } },
    UA.chromeMac,
    'US',
  );

  const bHome = page(S.b, 'https://store.test/');
  const bProduct = page(S.b, 'https://store.test/products/2');
  await load(
    store,
    [
      bHome.view(ago(40), { ...wire(VIEW_VITALS[2]!), time_spent: 30_000 }),
      bProduct.view(ago(39), { ...wire(VIEW_VITALS[3]!), loading_type: 'route_change', time_spent: 10_000 }),
      bProduct.resource(ago(38.95), { url: 'https://api.store.test/cart/456', duration: 900, status: 503, trace_id: TRACE_B }),
      bProduct.error(ago(38.94), { message: 'Cart item 456 not found', type: 'Error', stack: geckoStack('addToCart', 'https://store.test/assets/app.9f8e7d6c.js') }),
      bProduct.error(ago(38.93), {
        source: 'network',
        message: 'GET https://api.store.test/cart/456 failed: 503',
        type: 'HttpError',
        resource: { method: 'GET', url: 'https://api.store.test/cart/456', status: 503 },
      }),
    ],
    { version: '2.1.0' },
    UA.safariIphone,
    'DE',
  );

  const cHome = page(S.c, 'https://store.test/?utm_source=mail');
  await load(
    store,
    [
      cHome.view(ago(30), { ...wire(VIEW_VITALS[4]!), time_spent: 5000 }),
      cHome.resource(ago(29.99), { type: 'script', url: 'https://cdn.store.test/assets/app.js', duration: 100, size: 50_000, status: 200 }),
      cHome.error(ago(29.95), { message: 'Cart item 789 not found', type: 'Error', stack: geckoStack('addToCart', 'https://store.test/assets/app.5e6f7a8b.js') }),
    ],
    { version: '2.1.0', env: 'staging' },
    UA.firefoxLinux,
  );

  const fCheckout = page(S.f, 'https://store.test/checkout');
  await load(
    store,
    [
      fCheckout.view(ago(10), { ...wire(VIEW_VITALS[5]!), time_spent: 2000 }),
      fCheckout.resource(ago(9.99), { type: 'image', url: 'https://cdn.store.test/img/b.png', duration: 50, size: 500, status: 200 }),
    ],
    { version: '2.1.0' },
    UA.chromeMac,
    'US',
  );

  const dHome = page(S.d, 'https://store.test/');
  await load(store, [dHome.view(ago(20), { loading_time: 9000, lcp: 9000, time_spent: 1000 })], {}, UA.synthetics);

  const eUsers = page(S.e, 'https://admin.test/users');
  await load(
    admin,
    [
      eUsers.view(ago(25), { loading_time: 600, lcp: 700, time_spent: 3000 }),
      eUsers.error(ago(24.99), { message: 'x is not a function', type: 'TypeError', stack: stack('x is not a function', 'renderUsers', 'https://admin.test/assets/admin.js') }),
    ],
    {},
    UA.chromeMac,
    'US',
  );
});

afterAll(async () => {
  await h?.close();
});

const get = <T = Json>(path: string, cookie?: string) => h.api<T>('GET', path, undefined, cookie);
const ids = (list: RumSessionList) => list.sessions.map((s) => s.id);
const metric = (query: string) => h.api<MetricQueryResult>('POST', '/metrics/query', { query, from: NOW - HOUR, to: NOW, step: HOUR });
const sums = (res: MetricQueryResult, key: string) => Object.fromEntries(res.series.map((s) => [s.group[key] ?? '*', s.stats.sum]));

describe('applications', () => {
  it('lists applications with the SDK URLs and 24-hour stats', async () => {
    const res = await get<RumAppsResponse>('/rum/apps');
    expect(res.baseUrl).toBe('http://opsvorn.test');
    expect(res.sdk).toMatchObject({ version: '1.0.0', url: 'http://opsvorn.test/rum/v1/sdk.js', moduleUrl: 'http://opsvorn.test/rum/v1/sdk.mjs' });
    expect(res.sdk.bytes).toBeLessThan(13 * 1024);
    expect(res.apps.map((a) => a.name)).toEqual(['Admin console', 'Storefront']);
    const listed = res.apps.find((a) => a.id === store.id)!;
    expect(listed).toMatchObject({ service: 'storefront-web', env: 'prod', sessionSampleRate: 100, traceOrigins: ['https://api.store.test'], allowedOrigins: [] });
    expect(listed.clientToken).toMatch(/^vrc_[A-Za-z0-9_-]{16,64}$/);
    expect(listed.stats).toEqual({ sessions: 5, views: 7, errors: 5 });
    expect(Date.parse(listed.lastEventAt!)).toBe(NOW);
    expect(await get<RumApp>(`/rum/apps/${admin.id}`)).toMatchObject({ name: 'Admin console', stats: { sessions: 1, views: 1, errors: 1 } });
  });

  it('creates, updates, rotates and deletes applications with audit entries', async () => {
    const created = await h.api<RumApp>(
      'POST',
      '/rum/apps',
      { name: 'Temp app', service: 'temp-web', env: 'dev', allowedOrigins: ['https://Temp.test/', 'https://*.temp.test', 'https://temp.test'], sessionSampleRate: 50 },
      responder.cookie,
    );
    expect(created).toMatchObject({ name: 'Temp app', service: 'temp-web', env: 'dev', allowedOrigins: ['https://temp.test', 'https://*.temp.test'], sessionSampleRate: 50 });

    const dup = await h.apiRaw('POST', '/rum/apps', { name: 'temp APP', service: 'x' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('An application named "temp APP" already exists');
    for (const body of [
      { name: 'Bad origin', service: 'x', allowedOrigins: ['ftp://temp.test'] },
      { name: 'Bad origin', service: 'x', allowedOrigins: ['https://temp.test/path'] },
      { name: 'Bad trace', service: 'x', traceOrigins: ['api.temp.test'] },
      { name: 'Bad service', service: 'has spaces' },
      { name: 'Bad rate', service: 'x', sessionSampleRate: 101 },
      { name: '', service: 'x' },
    ]) {
      expect((await h.apiRaw('POST', '/rum/apps', body)).statusCode, JSON.stringify(body)).toBe(400);
    }

    const patched = await h.api<RumApp>('PATCH', `/rum/apps/${created.id}`, { sessionSampleRate: 25, traceOrigins: ['https://api.temp.test/v1/'] }, responder.cookie);
    expect(patched).toMatchObject({ sessionSampleRate: 25, traceOrigins: ['https://api.temp.test/v1'], name: 'Temp app' });
    expect((await h.apiRaw('PATCH', `/rum/apps/${created.id}`, { name: 'Storefront' })).statusCode).toBe(409);

    const event = () => batch([page(newSessionId(), 'https://temp.test/').view(Date.now() - 1000)]);
    expect((await h.intake(created.clientToken, event(), { headers: { origin: 'https://temp.test' } })).statusCode).toBe(202);
    const rotated = await h.api<RumApp>('POST', `/rum/apps/${created.id}/rotate-token`, undefined, responder.cookie);
    expect(rotated.clientToken).not.toBe(created.clientToken);
    const revoked = await h.intake(created.clientToken, event(), { headers: { origin: 'https://temp.test' } });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().error).toBe('Invalid or revoked client token');
    expect((await h.intake(rotated.clientToken, event(), { headers: { origin: 'https://www.temp.test' } })).statusCode).toBe(202);

    expect((await h.apiRaw('DELETE', `/rum/apps/${created.id}`, undefined, responder.cookie)).statusCode).toBe(403);
    expect(await h.api('DELETE', `/rum/apps/${created.id}`)).toEqual({ ok: true });
    expect((await h.apiRaw('GET', `/rum/apps/${created.id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('DELETE', `/rum/apps/${created.id}`)).statusCode).toBe(404);
    expect((await h.intake(rotated.clientToken, event())).statusCode).toBe(401);

    const { entries } = await get<{ entries: Array<{ action: string; entityId: string }> }>('/audit?entityType=rum_app');
    const actions = entries.filter((e) => e.entityId === created.id).map((e) => e.action);
    expect(actions.sort()).toEqual(['rum_app.create', 'rum_app.delete', 'rum_app.rotate_token', 'rum_app.update']);
  });

  it('enforces roles', async () => {
    expect((await h.apiRaw('GET', '/rum/apps', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/rum/performance', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/rum/apps', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('GET', `/rum/sessions/${S.a}`, undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/rum/apps', { name: 'Nope', service: 'nope' }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PATCH', `/rum/apps/${store.id}`, { sessionSampleRate: 1 }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', `/rum/apps/${store.id}/rotate-token`, undefined, viewer.cookie)).statusCode).toBe(403);
    const { issues } = await get<{ issues: RumIssue[] }>(`/rum/errors?app=${store.id}&${RANGE}`);
    expect((await h.apiRaw('PATCH', `/rum/errors/${issues[0]!.id}`, { status: 'ignored' }, viewer.cookie)).statusCode).toBe(403);
  });
});

describe('performance', () => {
  it('summarizes vitals with exact percentiles and good / poor shares', async () => {
    const perf = await get<RumPerformance>(`/rum/performance?app=${store.id}&${RANGE}`);
    expect(perf).toMatchObject({ views: 6, sessions: 4, errors: 5, actions: 1, frustrations: 1, errorSessionRate: 0.75 });

    const loading = valuesOf('loading');
    expect(perf.loading.count).toBe(5);
    for (const [k, p] of [
      ['p50', 0.5],
      ['p75', 0.75],
      ['p90', 0.9],
      ['p99', 0.99],
    ] as const) {
      expect(perf.loading[k]).toBeCloseTo(percentileCont(loading, p), 6);
    }

    const vital = (key: VitalKey) => perf.vitals.find((v) => v.key === key)!;
    expect(perf.vitals.map((v) => v.key)).toEqual(['lcp', 'inp', 'cls', 'fcp', 'ttfb']);
    expect(vital('lcp')).toEqual({ key: 'lcp', p75: 3000, count: 5, good: 0.6, needsImprovement: expect.closeTo(0.2, 9), poor: 0.2 });
    expect(vital('inp')).toEqual({ key: 'inp', p75: 375, count: 4, good: 0.5, needsImprovement: 0.25, poor: 0.25 });
    expect(vital('cls').p75).toBeCloseTo(0.2, 9);
    expect(vital('cls')).toMatchObject({ count: 5, good: 0.6, poor: 0.2 });
    for (const key of ['fcp', 'ttfb'] as const) {
      expect(vital(key).p75).toBeCloseTo(percentileCont(valuesOf(key), 0.75), 6);
      expect(vital(key).poor).toBe(0);
    }
    expect(vital('fcp').good).toBe(0.8);

    expect(perf.trend.length).toBe(Math.ceil(HOUR / perf.step));
    expect(perf.trend.every((p) => p.t % perf.step === 0)).toBe(true);
    expect(perf.trend.reduce((n, p) => n + p.views, 0)).toBe(6);
    expect(perf.trend.reduce((n, p) => n + p.errors, 0)).toBe(5);
    const first = perf.trend.find((p) => p.views > 0)!;
    expect(first).toMatchObject({ t: Math.floor(ago(50) / perf.step) * perf.step, lcp: 1000 });

    expect(perf.slowestViews.map((v) => [v.route, v.loading.p75])).toEqual([
      ['/products/?', percentileCont([1500, 4500], 0.75)],
      ['/', percentileCont([800, 2500, 1200], 0.75)],
    ]);
  });

  it('applies filters, including synthetic sessions on request', async () => {
    const perf = (filters: string) => get<RumPerformance>(`/rum/performance?app=${store.id}&${RANGE}&${filters}`);
    expect(await perf('browser=Safari')).toMatchObject({ views: 2, sessions: 1, errors: 2, errorSessionRate: 1 });
    expect(await perf('country=DE&device=mobile')).toMatchObject({ views: 2, sessions: 1 });
    expect(await perf('version=2.0.0')).toMatchObject({ views: 2, sessions: 1, errors: 2, actions: 1 });
    expect(await perf('env=staging')).toMatchObject({ views: 1, sessions: 1, errors: 1 });
    expect(await perf('view=/products/?'.replace('?', '%3F'))).toMatchObject({ views: 2, sessions: 2, errors: 4 });
    const withSynthetic = await perf('synthetics=include');
    expect(withSynthetic).toMatchObject({ views: 7, sessions: 5 });
    expect(withSynthetic.vitals.find((v) => v.key === 'lcp')!.count).toBe(6);
    expect(await perf('synthetics=only')).toMatchObject({ views: 1, sessions: 1, errors: 0 });
    expect(await get<RumPerformance>(`/rum/performance?app=${admin.id}&${RANGE}`)).toMatchObject({ views: 1, sessions: 1, errors: 1 });
    expect(await get<RumPerformance>(`/rum/performance?${RANGE}`)).toMatchObject({ views: 7, sessions: 5, errors: 6 });
  });

  it('lists views with per-route vitals and sorting', async () => {
    const { views } = await get<{ views: RumViewRow[] }>(`/rum/views?app=${store.id}&${RANGE}`);
    expect(views.map((v) => [v.route, v.views, v.sessions, v.errors])).toEqual([
      ['/', 3, 3, 1],
      ['/products/?', 2, 2, 4],
      ['/checkout', 1, 1, 0],
    ]);
    const home = views[0]!;
    expect(home.avgTimeSpent).toBeCloseTo((60_000 + 30_000 + 5000) / 3, 6);
    expect(home.vitals.lcp).toMatchObject({ p75: percentileCont([1000, 3000, 1500], 0.75), count: 3 });
    expect(views[2]!.vitals.lcp).toMatchObject({ p75: null, count: 0, good: 0 });

    const byLcp = await get<{ views: RumViewRow[] }>(`/rum/views?app=${store.id}&${RANGE}&sort=lcp`);
    expect(byLcp.views.map((v) => v.route)).toEqual(['/products/?', '/', '/checkout']);
    const asc = await get<{ views: RumViewRow[] }>(`/rum/views?app=${store.id}&${RANGE}&sort=lcp&dir=asc&limit=2`);
    expect(asc.views.map((v) => v.route)).toEqual(['/', '/products/?']);
  });

  it('breaks results down by a dimension', async () => {
    const browser = await get<{ by: string; rows: RumBreakdownRow[] }>(`/rum/breakdown?app=${store.id}&${RANGE}&by=browser`);
    expect(browser.by).toBe('browser');
    expect(browser.rows.map((r) => [r.value, r.views, r.sessions, r.errors, r.lcpP75])).toEqual([
      ['Chrome', 3, 2, 2, percentileCont([1000, 2000], 0.75)],
      ['Safari', 2, 1, 2, percentileCont([3000, 5000], 0.75)],
      ['Firefox', 1, 1, 1, 1500],
    ]);
    const country = await get<{ rows: RumBreakdownRow[] }>(`/rum/breakdown?app=${store.id}&${RANGE}&by=country&limit=2`);
    expect(country.rows.map((r) => [r.value, r.views])).toEqual([
      ['US', 3],
      ['DE', 2],
    ]);
    const env = await get<{ rows: RumBreakdownRow[] }>(`/rum/breakdown?app=${store.id}&${RANGE}&by=env`);
    expect(env.rows.map((r) => [r.value, r.views, r.clsP75])).toEqual([
      ['prod', 5, percentileCont([0.01, 0.05, 0.2, 0.3], 0.75)],
      ['staging', 1, 0],
    ]);
  });

  it('returns facet values, each ignoring its own filter', async () => {
    const all = await get<RumFacets>(`/rum/facets?app=${store.id}&${RANGE}`);
    expect(all.browser).toEqual([
      { value: 'Chrome', count: 3 },
      { value: 'Safari', count: 2 },
      { value: 'Firefox', count: 1 },
    ]);
    expect(all.device).toEqual([
      { value: 'desktop', count: 4 },
      { value: 'mobile', count: 2 },
    ]);
    expect(all.country).toEqual([
      { value: 'US', count: 3 },
      { value: 'DE', count: 2 },
    ]);
    expect(all.version).toEqual([
      { value: '2.1.0', count: 4 },
      { value: '2.0.0', count: 2 },
    ]);
    expect(all.env).toEqual([
      { value: 'prod', count: 5 },
      { value: 'staging', count: 1 },
    ]);
    expect(all.view.map((v) => v.value)).toEqual(['/', '/products/?', '/checkout']);

    const safari = await get<RumFacets>(`/rum/facets?app=${store.id}&${RANGE}&browser=Safari`);
    expect(safari.browser).toEqual(all.browser);
    expect(safari.os).toEqual([{ value: 'iOS', count: 2 }]);
    expect(safari.country).toEqual([{ value: 'DE', count: 2 }]);
  });
});

describe('error issues', () => {
  it('groups occurrences across browsers, releases and failing URLs', async () => {
    const { issues } = await get<{ issues: RumIssue[] }>(`/rum/errors?app=${store.id}&${RANGE}`);
    expect(issues).toHaveLength(2);
    const [cart, network] = issues;
    expect(cart).toMatchObject({
      appName: 'Storefront',
      type: 'Error',
      message: 'Cart item 123 not found',
      source: 'source',
      culprit: 'addToCart (/assets/app.js)',
      status: 'open',
      totalCount: 3,
      count: 3,
      sessions: 3,
      firstVersion: '2.0.0',
      lastVersion: '2.1.0',
      firstSeenAt: new Date(ago(48.4)).toISOString(),
      lastSeenAt: new Date(ago(29.95)).toISOString(),
    });
    expect(cart!.sparkline).toHaveLength(24);
    expect(cart!.sparkline.reduce((a, b) => a + b, 0)).toBe(3);
    expect(network).toMatchObject({ type: 'HttpError', source: 'network', culprit: 'GET api.store.test/cart/?', count: 2, sessions: 2 });

    const only = async (query: string) => (await get<{ issues: RumIssue[] }>(`/rum/errors?app=${store.id}&${RANGE}&${query}`)).issues.map((i) => i.id);
    expect(await only('source=network')).toEqual([network!.id]);
    expect(await only('query=ITEM')).toEqual([cart!.id]);
    expect(await only('query=api.store')).toEqual([network!.id]);
    expect(await only('query=addToCart')).toEqual([cart!.id]);
    expect(await only('browser=Firefox')).toEqual([cart!.id]);
    expect(await only('sort=last')).toEqual([cart!.id, network!.id]);
    expect(await only('status=resolved')).toEqual([]);
    expect(await only('limit=1')).toEqual([cart!.id]);
    const everything = await get<{ issues: RumIssue[] }>(`/rum/errors?${RANGE}`);
    expect(everything.issues.map((i) => i.appName).sort()).toEqual(['Admin console', 'Storefront', 'Storefront']);
  });

  it('details an issue with breakdowns and recent occurrences', async () => {
    const { issues } = await get<{ issues: RumIssue[] }>(`/rum/errors?app=${store.id}&${RANGE}&source=source`);
    const detail = await get<RumIssueDetail>(`/rum/errors/${issues[0]!.id}?${RANGE}`);
    expect(detail).toMatchObject({ count: 3, sessions: 3, totalCount: 3 });
    expect(detail.breakdowns.browser).toEqual([
      { value: 'Chrome', count: 1 },
      { value: 'Firefox', count: 1 },
      { value: 'Safari', count: 1 },
    ]);
    expect(detail.breakdowns.view).toEqual([
      { value: '/products/?', count: 2 },
      { value: '/', count: 1 },
    ]);
    expect(detail.breakdowns.version).toEqual([
      { value: '2.1.0', count: 2 },
      { value: '2.0.0', count: 1 },
    ]);
    expect(detail.recent.map((e) => e.sessionId)).toEqual([S.c, S.b, S.a]);
    expect(detail.recent[0]).toMatchObject({ type: 'error', kind: 'source', name: 'Cart item 789 not found', browser: 'Firefox', attributes: { type: 'Error' } });
    expect(detail.occurrences.reduce((n, o) => n + o.count, 0)).toBe(3);
    expect(detail.sample).toMatchObject({ message: 'Cart item 789 not found', sessionId: S.c, browser: 'Firefox', route: '/' });
    expect((await h.apiRaw('GET', '/rum/errors/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('reopens resolved issues on new occurrences but keeps ignored ones quiet', async () => {
    const { issues } = await get<{ issues: RumIssue[] }>(`/rum/errors?app=${admin.id}&${RANGE}`);
    const issue = issues[0]!;
    const statusOf = async () => (await get<RumIssueDetail>(`/rum/errors/${issue.id}`)).status;
    const occur = async () => {
      const p = page(newSessionId(), 'https://admin.test/users');
      const ev = p.error(Date.now(), { message: 'x is not a function', type: 'TypeError', stack: stack('x is not a function', 'renderUsers', 'https://admin.test/assets/admin.js') });
      const res = await h.intake(admin.clientToken, batch([ev]), { headers: { 'user-agent': UA.chromeMac } });
      expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    };

    expect(await h.api('PATCH', `/rum/errors/${issue.id}`, { status: 'resolved' }, responder.cookie)).toEqual({ ok: true, status: 'resolved' });
    expect(await statusOf()).toBe('resolved');
    const open = await get<{ issues: RumIssue[] }>(`/rum/errors?app=${admin.id}&${RANGE}&status=open`);
    expect(open.issues).toEqual([]);

    // a late, backfilled occurrence from before the fix does not reopen it
    const late = page(newSessionId(), 'https://admin.test/users');
    await h.ingest(
      admin,
      batch([late.error(ago(5), { message: 'x is not a function', type: 'TypeError', stack: stack('x is not a function', 'renderUsers', 'https://admin.test/assets/admin.js') })]),
      { now: NOW, userAgent: UA.chromeMac },
    );
    expect(await statusOf()).toBe('resolved');

    await new Promise((r) => setTimeout(r, 20));
    await occur();
    expect(await statusOf()).toBe('open');

    await h.api('PATCH', `/rum/errors/${issue.id}`, { status: 'ignored' }, responder.cookie);
    await occur();
    expect(await statusOf()).toBe('ignored');
    expect((await get<RumIssueDetail>(`/rum/errors/${issue.id}`)).totalCount).toBe(4);
    expect((await h.apiRaw('PATCH', `/rum/errors/${issue.id}`, { status: 'snoozed' })).statusCode).toBe(400);

    const { entries } = await get<{ entries: Array<{ action: string; entityId: string }> }>('/audit?entityType=rum_issue');
    expect(entries.filter((e) => e.entityId === issue.id).map((e) => e.action)).toEqual(['rum_issue.status', 'rum_issue.status']);
  });
});

describe('sessions', () => {
  const list = (query = '') => get<RumSessionList>(`/rum/sessions?app=${store.id}&${query}`);

  it('lists sessions with filters, search, sorting and paging', async () => {
    const recent = await list();
    expect(recent.total).toBe(4);
    expect(ids(recent)).toEqual([S.f, S.c, S.b, S.a]);
    const a = recent.sessions[3]!;
    expect(a).toMatchObject({
      appName: 'Storefront',
      service: 'storefront-web',
      env: 'prod',
      version: '2.0.0',
      user: { id: 'u-1', name: 'Ada Lovelace', email: 'ada@example.com' },
      browser: 'Chrome',
      os: 'macOS',
      device: 'desktop',
      country: 'US',
      synthetic: false,
      startedAt: new Date(ago(50)).toISOString(),
      lastSeenAt: new Date(ago(47)).toISOString(),
      durationMs: 3 * MINUTE,
      viewCount: 2,
      errorCount: 2,
      actionCount: 1,
      frustrationCount: 1,
      resourceCount: 2,
      longTaskCount: 0,
      firstUrl: 'https://store.test/',
      lastUrl: 'https://store.test/products/1',
    });

    expect(ids(await list('sort=duration'))).toEqual([S.a, S.b, S.c, S.f]);
    expect(ids(await list('sort=errors'))).toEqual([S.b, S.a, S.c, S.f]);
    expect(ids(await list('sort=views'))).toEqual([S.b, S.a, S.f, S.c]);
    const paged = await list('limit=2&offset=2');
    expect(ids(paged)).toEqual([S.b, S.a]);
    expect(paged.total).toBe(4);

    const cases: Array<[string, string[]]> = [
      ['hasErrors=true', [S.c, S.b, S.a]],
      ['hasFrustration=1', [S.a]],
      ['minDurationMs=60000', [S.b, S.a]],
      ['query=ada', [S.a]],
      ['query=ADA%40EXAMPLE', [S.a]],
      ['query=u-1', [S.a]],
      [`query=${S.c}`, [S.c]],
      [`query=${TRACE_B.toUpperCase()}`, [S.b]],
      ['query=products%2F2', [S.b]],
      ['query=utm_source', [S.c]],
      ['browser=Safari', [S.b]],
      ['device=mobile&country=DE', [S.b]],
      ['view=%2Fcheckout', [S.f]],
      ['env=staging', [S.c]],
      ['version=2.0.0', [S.a]],
      ['synthetics=only', [S.d]],
    ];
    for (const [query, expected] of cases) {
      const res = await list(query);
      expect(ids(res), query).toEqual(expected);
      expect(res.total, query).toBe(expected.length);
    }
    expect((await list('synthetics=include')).total).toBe(5);
    expect((await list(`from=${NOW - 15 * MINUTE}&to=${NOW}`)).sessions.map((s) => s.id)).toEqual([S.f]);
  });

  it('returns a session timeline', async () => {
    const { session, events, truncated, issues } = await get<RumSessionDetail>(`/rum/sessions/${S.a}?app=${store.id}`);
    expect(truncated).toBe(false);
    expect(session).toMatchObject({ id: S.a, context: { plan: 'pro' }, active: false });
    expect(events.map((e) => [e.type, e.kind])).toEqual([
      ['view', 'initial_load'],
      ['resource', 'image'],
      ['view', 'route_change'],
      ['resource', 'fetch'],
      ['action', 'click'],
      ['error', 'source'],
      ['error', 'network'],
    ]);
    expect(events[0]).toMatchObject({ route: '/', durationMs: 60_000, vitals: { loading: 800, lcp: 1000, fcp: 400, ttfb: 100, cls: 0.01, inp: 80 }, version: '2.0.0' });
    expect(events[2]).toMatchObject({ route: '/products/?', name: '/products/?', path: '/products/1', attributes: { referrer: 'https://store.test/' } });
    expect(events[3]).toMatchObject({ name: 'GET /cart/?', traceId: TRACE_A, status: 500, attributes: { method: 'GET', spanId: 'a1b2c3d4e5f60718' } });
    expect(events[4]).toMatchObject({ name: 'Add to cart', frustration: 'error_click', attributes: { target: 'button#add' } });
    expect(events[5]!.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(events[5]!.attributes.culprit).toBe('addToCart (/assets/app.js)');
    const issueList = (await get<{ issues: RumIssue[] }>(`/rum/errors?app=${store.id}&status=all&${RANGE}`)).issues;
    expect(issues).toEqual(Object.fromEntries(events.filter((e) => e.type === 'error').map((e) => [e.fingerprint, issueList.find((i) => i.fingerprint === e.fingerprint)!.id])));
    expect(Object.keys(issues)).toHaveLength(2);

    expect((await h.apiRaw('GET', `/rum/sessions/${S.a}?app=${admin.id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/rum/sessions/${'f'.repeat(32)}`)).statusCode).toBe(404);
    const bad = await h.apiRaw('GET', '/rum/sessions/not%20an%20id');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('id: Invalid session id');
  });

  it('finds the browser request behind a backend trace', async () => {
    const { events } = await get<{ events: RumTraceEvent[] }>(`/rum/traces/${TRACE_A.toUpperCase()}`, viewer.cookie);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ appId: store.id, appName: 'Storefront', sessionId: S.a, type: 'resource', name: 'GET /cart/?', route: '/products/?', traceId: TRACE_A });
    const timeline = await get<RumSessionDetail>(`/rum/sessions/${S.a}?app=${store.id}`);
    expect(timeline.events.find((e) => e.id === events[0]!.id)?.traceId).toBe(TRACE_A);

    expect((await get<{ events: RumTraceEvent[] }>(`/rum/traces/${'0'.repeat(32)}`)).events).toEqual([]);
    const bad = await h.apiRaw('GET', '/rum/traces/xyz');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('traceId: Trace ids are 32 hex characters');
  });
});

describe('resources', () => {
  const resources = async (query = '') => (await get<{ resources: RumResourceRow[] }>(`/rum/resources?app=${store.id}&${RANGE}&${query}`)).resources;

  it('aggregates endpoints and hosts with latency percentiles and trace links', async () => {
    const all = await resources();
    expect(all).toHaveLength(4);
    expect(all[0]).toMatchObject({
      host: 'api.store.test',
      name: 'GET /cart/?',
      kind: 'fetch',
      count: 2,
      errors: 2,
      errorRate: 1,
      avgSize: null,
      traced: 2,
      sampleTraceId: TRACE_B,
    });
    expect(all[0]!.p50).toBeCloseTo(600, 6);
    expect(all[0]!.p75).toBeCloseTo(750, 6);
    expect(all[0]!.p95).toBeCloseTo(870, 6);
    expect(all[0]!.p99).toBeCloseTo(894, 6);
    expect(all.find((r) => r.name === '/img/a.jpg')).toMatchObject({ host: 'cdn.store.test', kind: 'image', count: 1, errors: 0, p50: 200, avgSize: 1000, traced: 0, sampleTraceId: null });

    expect((await resources('kind=api')).map((r) => r.name)).toEqual(['GET /cart/?']);
    expect((await resources('kind=image&sort=p75')).map((r) => r.name)).toEqual(['/img/a.jpg', '/img/b.png']);
    expect((await resources('sort=p75')).map((r) => r.name)).toEqual(['GET /cart/?', '/img/a.jpg', '/assets/app.js', '/img/b.png']);
    expect((await resources('sort=size')).map((r) => r.name)[0]).toBe('/assets/app.js');
    expect((await resources('query=cart')).map((r) => r.name)).toEqual(['GET /cart/?']);
    expect(await resources('host=cdn.store.test')).toHaveLength(3);
    expect((await resources('browser=Safari')).map((r) => [r.name, r.count])).toEqual([['GET /cart/?', 1]]);

    const hosts = await resources('groupBy=host');
    expect(hosts.map((r) => [r.host, r.name, r.kind, r.count, r.errors])).toEqual([
      ['cdn.store.test', 'cdn.store.test', 'image', 3, 0],
      ['api.store.test', 'api.store.test', 'fetch', 2, 2],
    ]);
  });

  it('validates query parameters', async () => {
    const cases: Array<[string, RegExp]> = [
      [`/rum/performance?from=${NOW}&to=${NOW - 1}`, /^"from" must be before "to"$/],
      ['/rum/views?app=not-a-uuid', /^app: Invalid id$/],
      ['/rum/breakdown?by=planet', /^by: /],
      ['/rum/breakdown', /^by: /],
      ['/rum/sessions?sort=nope', /^sort: /],
      ['/rum/sessions?limit=0', /^limit: /],
      ['/rum/resources?kind=video', /^kind: /],
      ['/rum/errors?status=snoozed', /^status: /],
      ['/rum/facets?synthetics=maybe', /^synthetics: /],
    ];
    for (const [path, message] of cases) {
      const res = await h.apiRaw('GET', path);
      expect(res.statusCode, path).toBe(400);
      expect(res.json().error, path).toMatch(message);
    }
    // empty parameters count as absent
    expect((await h.apiRaw('GET', `/rum/sessions?app=&browser=&sort=&limit=`)).statusCode).toBe(200);
  });
});

describe('derived metrics', () => {
  it('emits rum.* metrics for real users', async () => {
    expect(sums(await metric('sum:rum.view.count{app:Storefront} by {view}.as_count()'), 'view')).toEqual({ '/': 3, '/products/?': 2, '/checkout': 1 });
    expect(sums(await metric('sum:rum.session.count{app:Storefront}.as_count()'), '*')).toEqual({ '*': 4 });
    expect(sums(await metric('sum:rum.error.count{app:Storefront} by {source}.as_count()'), 'source')).toEqual({ source: 3, network: 2 });
    expect(sums(await metric('sum:rum.action.count{app:Storefront} by {action_type}.as_count()'), 'action_type')).toEqual({ click: 1 });
    expect(sums(await metric('sum:rum.frustration.count{*} by {frustration_type}.as_count()'), 'frustration_type')).toEqual({ error_click: 1 });
    expect(sums(await metric('sum:rum.view.count{app:Storefront} by {browser,device}.as_count()'), 'browser')).toEqual({ Chrome: 3, Safari: 2, Firefox: 1 });

    const lcp = await metric('p75:rum.view.lcp{app:Storefront}');
    expect(lcp.series).toHaveLength(1);
    expect(lcp.series[0]!.unit).toBe('millisecond');
    expect(lcp.series[0]!.stats.last).toBeGreaterThan(3000 * 0.97);
    expect(lcp.series[0]!.stats.last).toBeLessThan(3000 * 1.03);

    const resources = await metric('count:rum.resource.duration{app:Storefront} by {resource_type,status_class}');
    const byKey = Object.fromEntries(resources.series.map((s) => [`${s.group.resource_type}/${s.group.status_class}`, s.stats.sum]));
    expect(byKey).toEqual({ 'fetch/5xx': 2, 'image/2xx': 2, 'script/2xx': 1 });
  });

  it('caps the distinct view routes used as tag values', async () => {
    const capped = await h.createApp({ name: 'Capped', service: 'capped-web' });
    const sid = newSessionId();
    const views = Array.from({ length: 205 }, (_, i) => page(sid, `https://capped.test/r/${i}`, { name: `route-${i}` }).view(ago(5) + i, { time_spent: 100 }));
    expect((await h.ingest(capped, batch(views), { now: NOW, userAgent: UA.chromeMac })).accepted).toBe(205);
    await h.ingest(capped, batch([page(sid, 'https://capped.test/late', { name: 'route-late' }).view(ago(4))]), { now: NOW, userAgent: UA.chromeMac });

    const [row] = await h.opsvorn.ctx.db.select({ viewRoutes: rumApps.viewRoutes }).from(rumApps).where(eq(rumApps.id, capped.id));
    expect(row!.viewRoutes).toHaveLength(200);
    expect(row!.viewRoutes).toContain('route-199');
    expect(row!.viewRoutes).not.toContain('route-200');
    expect(sums(await metric('sum:rum.view.count{app:Capped,view:other}.as_count()'), '*')).toEqual({ '*': 6 });
    expect(sums(await metric('sum:rum.view.count{app:Capped}.as_count()'), '*')).toEqual({ '*': 206 });
    // the stored views keep their real routes
    const { views: routes } = await get<{ views: RumViewRow[] }>(`/rum/views?app=${capped.id}&${RANGE}&limit=500`);
    expect(routes).toHaveLength(206);
  });
});

describe('retention', () => {
  it('prunes events, sessions and issues past the retention period', async () => {
    expect(await pruneRum(h.opsvorn.ctx, NOW)).toEqual({ events: 0, sessions: 0, issues: 0 });
    const pruned = await pruneRum(h.opsvorn.ctx, NOW + 31 * DAY, { batchSize: 7 });
    expect(pruned.events).toBeGreaterThan(200);
    expect(pruned.sessions).toBeGreaterThanOrEqual(7);
    expect(pruned.issues).toBe(3);
    expect((await get<RumSessionList>('/rum/sessions?synthetics=include')).total).toBe(0);
    expect((await get<{ issues: RumIssue[] }>('/rum/errors')).issues).toEqual([]);
    expect((await get<RumAppsResponse>('/rum/apps')).apps.map((a) => a.stats.views)).toEqual([0, 0, 0]);
  });
});
