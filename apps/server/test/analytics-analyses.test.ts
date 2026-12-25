// Insights, retention, paths, segments, experiments, saved analyses, the overview and table maintenance.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pathGraph } from '../src/telemetry/analytics/paths';
import { ANALYTICS_TABLES, maintainAnalyticsTables } from '../src/telemetry/analytics/prune';
import { cohortTable } from '../src/telemetry/analytics/retention';
import { query } from '../src/telemetry/analytics/sqlutil';
import type {
  AnalyticsOverview,
  AnalyticsSegment,
  ExperimentResult,
  InsightResult,
  LiveEvent,
  PathsResult,
  PersonSummary,
  RetentionResult,
  SavedAnalysis,
  SegmentDetail,
} from '../src/telemetry/analytics/types';
import { bootAnalytics, DAY, dayStart, HOUR, identify, MIN, pageview, track, type AnalyticsHarness, type Json } from './analytics-helpers';

let h: AnalyticsHarness;
// Analysis data is at least two days old, so the only event of the last 24 hours is the recent one.
const D1 = dayStart(4);
const D2 = dayStart(3);
const D3 = dayStart(2);
const RANGE = { from: D1, to: dayStart(1) };

beforeAll(async () => {
  h = await bootAnalytics();
  const msgs: Json[] = [
    identify('u1', { plan: 'pro' }, D1),
    identify('u2', { plan: 'free' }, D1),
    identify('u3', { plan: 'pro' }, D1),
    identify('u4', { plan: 'free' }, D1),
    // Insights: searches (with a result count and engine) and purchases over three days.
    track('u1', 'search', D1 + 10 * HOUR, { results: 10, engine: 'v1' }),
    track('u1', 'search', D1 + 11 * HOUR, { results: 20, engine: 'v1' }),
    track('u2', 'search', D1 + 12 * HOUR, { results: 5, engine: 'v2' }),
    track('u2', 'search', D2 + 10 * HOUR, { results: 1, engine: 'v2' }),
    track('u3', 'search', D2 + 11 * HOUR, { results: 4, engine: 'v1' }),
    track('u4', 'search', D3 + 10 * HOUR, { results: 0, engine: 'v2' }),
    track('u1', 'purchase', D1 + 13 * HOUR),
    track('u3', 'purchase', D2 + 13 * HOUR),
    // The previous period, for comparisons.
    track('u9', 'search', dayStart(6) + 10 * HOUR, { results: 3, engine: 'v1' }),
  ];

  // Retention: two daily cohorts of first-time signups.
  const C0 = dayStart(7) + 9 * HOUR;
  const C1 = dayStart(6) + 9 * HOUR;
  msgs.push(track('r7', 'signup', dayStart(9) + 9 * HOUR));
  for (const u of ['r1', 'r2', 'r3', 'r4', 'r7']) msgs.push(track(u, 'signup', C0));
  msgs.push(track('r1', 'open', C0 + DAY), track('r1', 'open', C0 + 2 * DAY), track('r2', 'open', C0 + DAY), track('r3', 'open', C0 + 3 * DAY));
  for (const u of ['r5', 'r6']) msgs.push(track(u, 'signup', C1));
  msgs.push(track('r5', 'open', C1 + DAY), track('r6', 'open', C1 + 2 * DAY));

  // Paths after landing.
  const journeys: string[][] = [
    ['/pricing', 'signup_done'],
    ['/pricing', 'signup_done'],
    ['/pricing', '/docs'],
    ['/docs', 'signup_done'],
    ['/docs'],
    ['/blog'],
    ['/careers'],
  ];
  journeys.forEach((steps, i) => {
    const user = `q${i + 1}`;
    const t = D2 + i * HOUR;
    msgs.push(track(user, 'landing', t));
    steps.forEach((s, j) => msgs.push(s.startsWith('/') ? pageview(user, s, t + (j + 1) * MIN) : track(user, s, t + (j + 1) * MIN)));
  });

  // Experiment: 100 people per variant.
  for (let i = 0; i < 200; i++) {
    const variant = i < 100 ? 'control' : 'treatment';
    const user = `x${i}`;
    const t = D2 + i * MIN;
    msgs.push(track(user, 'paywall_shown', t, { variant }));
    if ((variant === 'control' && i < 10) || (variant === 'treatment' && i < 125)) msgs.push(track(user, 'subscribed', t + 5 * MIN));
  }
  // Recent activity for the overview.
  msgs.push(track('u1', 'search', Date.now() - HOUR, { results: 2, engine: 'v1' }));
  await h.load(msgs);
});

afterAll(async () => {
  await h?.close();
});

describe('insights', () => {
  const insight = (body: Json) => h.api<InsightResult>('POST', '/analytics/insights', { ...RANGE, interval: 'day', ...body });

  it('counts events, people and property math per day', async () => {
    const r = await insight({
      series: [{ event: 'search' }, { event: 'search', math: 'uniques' }, { event: 'search', math: 'sum', property: 'results' }, { event: 'search', math: 'max', property: 'results' }],
    });
    expect(r.buckets).toEqual([D1, D2, D3]);
    expect(r.series.map((s) => s.values)).toEqual([
      [3, 2, 1],
      [2, 2, 1],
      [35, 5, 0],
      [20, 4, 0],
    ]);
    expect(r.series.map((s) => s.total)).toEqual([6, 4, 40, 20]);
    expect(r.series[1]!.label).toBe('search (unique people)');
  });

  it('breaks down by a property, divides series with a formula and compares with the previous period', async () => {
    const byEngine = await insight({ series: [{ event: 'search' }], breakdown: { scope: 'event', key: 'engine' } });
    const values = Object.fromEntries(byEngine.series.map((s) => [s.breakdown, s.values]));
    expect(values).toEqual({ v1: [2, 1, 0], v2: [1, 1, 1] });

    const byPlan = await insight({ series: [{ event: 'search' }], breakdown: { scope: 'user', key: 'plan' } });
    expect(Object.fromEntries(byPlan.series.map((s) => [s.breakdown, s.total]))).toEqual({ pro: 3, free: 3 });

    const rate = await insight({ series: [{ event: 'search' }, { event: 'purchase' }], formula: 'B / A * 100' });
    const f = rate.series.find((s) => s.seriesIndex === -1)!;
    expect(f.values[0]).toBeCloseTo(33.3333, 3);
    expect(f.values.slice(1)).toEqual([50, 0]);
    expect(f.total).toBeCloseTo(33.3333, 3);

    const cmp = await insight({ series: [{ event: 'search' }], compare: true });
    expect(cmp.series[0]).toMatchObject({ compare: [0, 1, 0], compareTotal: 1 });

    const pro = await insight({ series: [{ event: 'search' }], filters: [{ scope: 'user', key: 'plan', op: 'eq', value: 'pro' }, { key: 'results', op: 'gte', value: 5 }] });
    expect(pro.series[0]!.values).toEqual([2, 0, 0]);
  });

  it('rejects math without a property and bad formulas', async () => {
    expect((await h.apiRaw('POST', '/analytics/insights', { ...RANGE, series: [{ event: 'search', math: 'sum' }] })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/insights', { ...RANGE, series: [{ event: 'search' }], formula: 'A + Z' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/insights', { ...RANGE, series: [{ event: 'search' }], formula: 'process.exit()' })).statusCode).toBe(400);
  });
});

describe('retention', () => {
  const retention = (body: Json = {}) =>
    h.api<RetentionResult>('POST', '/analytics/retention', {
      from: dayStart(7),
      to: dayStart(5),
      startEvent: { event: 'signup' },
      returnEvent: { event: 'open' },
      period: 'day',
      periods: 3,
      ...body,
    });

  it('builds cohorts of first-time users and counts returns in each later day', async () => {
    const r = await retention();
    expect(r.cohorts.map((c) => [c.start, c.size, c.values])).toEqual([
      [dayStart(7), 4, [4, 2, 1, 1]],
      [dayStart(6), 2, [2, 1, 1, 0]],
    ]);
    expect(r.curve[0]).toBe(1);
    expect(r.curve[1]).toBeCloseTo(0.5);
    expect(r.curve[3]).toBeCloseTo(1 / 6);
  });

  it('supports unbounded retention, recurring cohorts and breakdowns', async () => {
    const unbounded = await retention({ bounded: false });
    expect(unbounded.cohorts.map((c) => c.values)).toEqual([
      [4, 3, 2, 1],
      [2, 2, 1, 0],
    ]);
    // r7 signed up before the range, so only recurring cohorts include them.
    expect((await retention({ mode: 'recurring' })).cohorts[0]!.size).toBe(5);
  });

  it('leaves periods that have not ended empty', () => {
    const now = Date.UTC(2026, 0, 10, 12);
    const day0 = Date.UTC(2026, 0, 8);
    const [c] = cohortTable([{ starts: [day0], returns: [day0 + DAY], bd: null }], {
      period: 'day',
      periods: 3,
      from: day0,
      to: day0 + DAY,
      now,
      mode: 'first_time',
      bounded: true,
    });
    expect(c!.values).toEqual([1, 1, null, null]);
  });
});

describe('paths', () => {
  it('draws the journeys after a start event, grouping rare steps as Other', async () => {
    const r = await h.api<PathsResult>('POST', '/analytics/paths', { range: '14d', start: { event: 'landing' }, depth: 3, nodesPerStep: 2 });
    expect(r.people).toBe(7);
    const node = (id: string) => r.nodes.find((n) => n.id === id);
    expect(node('0:landing')).toMatchObject({ count: 7 });
    expect(node('1:/pricing')).toMatchObject({ count: 3 });
    expect(node('1:/docs')).toMatchObject({ count: 2, dropOff: 1 });
    expect(node('1:Other')).toMatchObject({ count: 2, dropOff: 2 });
    expect(node('2:signup_done')).toMatchObject({ count: 3 });
    expect(r.links.find((l) => l.source === '0:landing' && l.target === '1:/pricing')!.count).toBe(3);
    expect(r.links.find((l) => l.source === '1:/pricing' && l.target === '2:signup_done')!.count).toBe(2);
    expect(r.topPaths[0]).toEqual({ path: ['landing', '/pricing', 'signup_done'], count: 2 });
  });

  it('can show pages only', async () => {
    const r = await h.api<PathsResult>('POST', '/analytics/paths', { range: '14d', include: 'pageviews', depth: 3 });
    expect(r.nodes.every((n) => n.name.startsWith('/') || n.name === 'Other')).toBe(true);
    expect(r.people).toBe(7);
  });

  it('breaks ties by name, so the graph does not depend on the order people come in', () => {
    // Step 2 ties /y and /z for the last kept node.
    const journeys = [['a', '/x'], ['a', '/x'], ['a', '/z'], ['a', '/y', 'b']];
    const opts = { nodesPerStep: 2, depth: 3 };
    const graph = pathGraph(journeys, opts);
    expect(pathGraph([...journeys].reverse(), opts)).toEqual(graph);
    expect(graph.nodes.filter((n) => n.step === 1).map((n) => n.name)).toEqual(['/x', '/y', 'Other']);
  });
});

describe('segments', () => {
  const searchers = { match: 'all', conditions: [{ type: 'event', event: 'search', op: 'gte', count: 2, days: 30 }] };
  const pro = { type: 'property', filter: { scope: 'user', key: 'plan', op: 'eq', value: 'pro' } };

  it('previews behavioral and property segments', async () => {
    const preview = (definition: Json) => h.api<{ size: number; total: number; sample: PersonSummary[] }>('POST', '/analytics/segments/preview', { definition });
    const s = await preview(searchers);
    expect(s.size).toBe(2);
    expect(s.sample.map((p) => p.userId).sort()).toEqual(['u1', 'u2']);
    expect((await preview({ match: 'all', conditions: [...searchers.conditions, pro] })).size).toBe(1);
    expect((await preview({ match: 'any', conditions: [...searchers.conditions, pro] })).size).toBe(3);
    expect((await h.apiRaw('POST', '/analytics/segments/preview', { definition: { conditions: [{ type: 'nope' }] } })).statusCode).toBe(400);
  });

  it('saves a segment and uses it to filter people and analyses', async () => {
    const seg = await h.api<AnalyticsSegment>('POST', '/analytics/segments', { name: 'Power searchers', definition: searchers });
    expect(seg.size).toBe(2);
    const detail = await h.api<SegmentDetail>('GET', `/analytics/segments/${seg.id}`);
    expect(detail.members.map((m) => m.userId).sort()).toEqual(['u1', 'u2']);

    const users = await h.api<{ total: number; users: PersonSummary[] }>('GET', `/analytics/users?segmentId=${seg.id}`);
    expect(users.total).toBe(2);
    const r = await h.api<InsightResult>('POST', '/analytics/insights', { ...RANGE, interval: 'day', series: [{ event: 'search' }], segmentId: seg.id });
    expect(r.series[0]!.values).toEqual([3, 1, 0]);

    const renamed = await h.api<AnalyticsSegment>('PATCH', `/analytics/segments/${seg.id}`, { name: 'Searchers' });
    expect(renamed.name).toBe('Searchers');
    expect((await h.apiRaw('DELETE', `/analytics/segments/${seg.id}`)).statusCode).toBe(204);
    expect((await h.apiRaw('GET', `/analytics/segments/${seg.id}`)).statusCode).toBe(404);
  });
});

describe('experiments', () => {
  it('compares conversion of each variant against control', async () => {
    const r = await h.api<ExperimentResult>('POST', '/analytics/experiments', {
      range: '14d',
      exposure: { event: 'paywall_shown' },
      variantProperty: 'variant',
      goal: { event: 'subscribed' },
      control: 'control',
    });
    expect(r.control).toBe('control');
    const t = r.variants.find((v) => v.variant === 'treatment')!;
    expect(t).toMatchObject({ exposed: 100, converted: 25, significant: true });
    expect(t.lift).toBeCloseTo(1.5);
    expect(t.pValue!).toBeLessThan(0.05);
    expect(r.variants.find((v) => v.variant === 'control')).toMatchObject({ exposed: 100, converted: 10 });
    expect(r.winner).toBe('treatment');
  });
});

describe('saved analyses', () => {
  it('lets owners and admins edit, everyone read', async () => {
    const responder = await h.addUser('Rita', 'responder');
    const viewer = await h.addUser('Vic', 'viewer');
    const query = { range: '30d', series: [{ event: 'search' }] };

    const mine = await h.api<SavedAnalysis>('POST', '/analytics/saved', { kind: 'insight', name: 'Searches', query }, responder.cookie);
    expect(mine).toMatchObject({ kind: 'insight', name: 'Searches', createdBy: responder.id, createdByName: 'Rita', pinned: false });
    const ownerOne = await h.api<SavedAnalysis>('POST', '/analytics/saved', { kind: 'funnel', name: 'Checkout', query: { steps: [] }, pinned: true });

    const { saved } = await h.api<{ saved: SavedAnalysis[] }>('GET', '/analytics/saved', undefined, viewer.cookie);
    expect(saved.map((s) => s.name)).toEqual(['Checkout', 'Searches']);
    expect((await h.api<{ saved: SavedAnalysis[] }>('GET', '/analytics/saved?kind=insight')).saved).toHaveLength(1);

    expect((await h.apiRaw('POST', '/analytics/saved', { kind: 'insight', name: 'Nope', query }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PATCH', `/analytics/saved/${ownerOne.id}`, { name: 'Mine now' }, responder.cookie)).statusCode).toBe(403);
    expect((await h.api<SavedAnalysis>('PATCH', `/analytics/saved/${mine.id}`, { pinned: true }, responder.cookie)).pinned).toBe(true);
    // The owner of the org is an admin.
    expect((await h.api<SavedAnalysis>('PATCH', `/analytics/saved/${mine.id}`, { name: 'Search volume' })).name).toBe('Search volume');
    expect((await h.apiRaw('POST', '/analytics/saved', { kind: 'chart', name: 'x', query })).statusCode).toBe(400);
    expect((await h.apiRaw('DELETE', `/analytics/saved/${ownerOne.id}`, undefined, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/analytics/saved/${ownerOne.id}`)).statusCode).toBe(204);
  });
});

describe('overview and live events', () => {
  it('summarizes activity', async () => {
    const o = await h.api<AnalyticsOverview>('GET', '/analytics/overview');
    expect(o.events24h).toBe(1);
    expect(o.dau).toBe(1);
    expect(o.people).toBeGreaterThan(200);
    expect(o.topEvents.map((e) => e.name)).toContain('paywall_shown');
    // D1: u1 searched twice and bought, u2 searched, r3 and r6 opened the app.
    expect(o.daily.find((d) => d.day === D1)).toEqual({ day: D1, events: 6, users: 4 });
    expect(o.daily.find((d) => d.day === D3)).toEqual({ day: D3, events: 1, users: 1 });
    const { events } = await h.api<{ events: LiveEvent[] }>('GET', '/analytics/events/live?limit=5&name=search');
    expect(events).toHaveLength(5);
    expect(events.every((e) => e.name === 'search' && e.receivedAt)).toBe(true);
  });
});

describe('table maintenance', () => {
  it('analyzes the analytics tables on PGlite, then waits until they change enough', async () => {
    for (const table of ANALYTICS_TABLES) {
      const [row] = await query<{ ok: unknown }>(h.opsvorn.ctx, sql`select to_regclass(${table}) is not null as ok`);
      expect(row?.ok, table).toBe(true);
    }
    const first = await maintainAnalyticsTables(h.opsvorn.ctx);
    expect(first.analyzed).toEqual(expect.arrayContaining(['analytics_events', 'analytics_users', 'analytics_identities']));
    expect(await maintainAnalyticsTables(h.opsvorn.ctx)).toEqual({ vacuumed: [], analyzed: [] });
  });
});
