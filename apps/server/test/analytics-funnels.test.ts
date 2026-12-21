// Funnels: the step matchers, the API (orders, windows, breakdowns, timings, people) and the
// "why did they drop?" analysis.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { matchAny, matchOrdered, matchStrict, type SeqEvent } from '../src/telemetry/analytics/funnels';
import type { FunnelPerson, FunnelResult, WhyResult } from '../src/telemetry/analytics/types';
import { bootAnalytics, DAY, dayStart, HOUR, identify, MIN, track, type AnalyticsHarness, type Json } from './analytics-helpers';

const seq = (...events: Array<[mask: number, ts: number]>): SeqEvent[] => events.map(([mask, ts], id) => ({ mask, ts, id }));

describe('funnel matchers', () => {
  const W = 100;
  it('ordered: steps in order within the window, restarting from the latest first step', () => {
    expect(matchOrdered(seq([1, 0], [2, 10], [4, 20]), 3, W, 0, 1000)).toMatchObject({ level: 3, times: [0, 10, 20] });
    // Too slow: the order lands after the window.
    expect(matchOrdered(seq([1, 0], [2, 10], [4, 150]), 3, W, 0, 1000).level).toBe(2);
    // A later first step starts a fresh chain that still converts.
    expect(matchOrdered(seq([1, 0], [1, 120], [2, 130], [4, 140]), 3, W, 0, 1000)).toMatchObject({ level: 3, times: [120, 130, 140] });
    // Out of order steps do not count.
    expect(matchOrdered(seq([2, 0], [1, 10], [4, 20]), 3, W, 0, 1000).level).toBe(1);
    // Entry only counts inside the range.
    expect(matchOrdered(seq([1, 0], [2, 10]), 2, W, 5, 1000).level).toBe(0);
    // One event matching two steps advances one step at a time.
    expect(matchOrdered(seq([3, 0]), 2, W, 0, 1000).level).toBe(1);
    expect(matchOrdered(seq([3, 0], [3, 5]), 2, W, 0, 1000).level).toBe(2);
  });

  it('strict: any other event in between breaks the chain, repeats of the current step do not', () => {
    expect(matchStrict(seq([1, 0], [0, 5], [2, 10]), 2, W, 0, 1000).level).toBe(1);
    expect(matchStrict(seq([1, 0], [1, 5], [2, 10]), 2, W, 0, 1000)).toMatchObject({ level: 2, times: [0, 10] });
    // A later attempt can still convert.
    expect(matchStrict(seq([1, 0], [0, 5], [1, 20], [2, 30]), 2, W, 0, 1000)).toMatchObject({ level: 2, times: [20, 30] });
  });

  it('any order: every step within the window of the first matching event', () => {
    expect(matchAny(seq([2, 0], [1, 10], [4, 20]), 3, W, 0, 1000)).toMatchObject({ level: 3, times: [10, 10, 20] });
    expect(matchAny(seq([4, 0], [1, 10], [2, 200]), 3, W, 0, 1000).level).toBe(1);
  });
});

describe('funnel analysis', () => {
  let h: AnalyticsHarness;
  const T0 = dayStart(3) + 8 * HOUR;
  const STEPS = [{ event: 'home' }, { event: 'add_to_cart' }, { event: 'order' }];
  const funnel = (body: Json = {}) => h.api<FunnelResult>('POST', '/analytics/funnels', { range: '7d', steps: STEPS, ...body });
  const counts = (r: FunnelResult) => r.steps.map((s) => s.count);

  beforeAll(async () => {
    h = await bootAnalytics();
    const msgs: Json[] = [];
    const journey = (i: number, plan: string | null, events: Array<[string, number]>, props: Json = {}) => {
      const user = `p${i}`;
      const s = T0 + i * 30 * MIN;
      if (plan) msgs.push(identify(user, { plan }, s - MIN));
      for (const [name, at] of events) msgs.push(track(user, name, s + at, name === 'home' ? props : {}));
    };
    const spring = { campaign: 'spring' };
    journey(1, 'pro', [['home', 0], ['add_to_cart', 2 * MIN], ['order', 5 * MIN]], spring);
    journey(2, 'pro', [['home', 0], ['add_to_cart', 3 * MIN], ['order', 10 * MIN]], spring);
    journey(3, 'pro', [['home', 0], ['search', MIN], ['add_to_cart', 5 * MIN], ['order', 15 * MIN]], spring);
    journey(4, 'pro', [['home', 0], ['add_to_cart', 10 * MIN], ['order', 20 * MIN]], spring);
    journey(5, 'pro', [['home', 0], ['add_to_cart', MIN]]);
    journey(6, 'free', [['home', 0], ['add_to_cart', MIN]]);
    journey(7, 'free', [['home', 0], ['add_to_cart', MIN], ['order', 2 * DAY]]);
    journey(8, 'free', [['add_to_cart', 0], ['home', MIN], ['order', 2 * MIN]]);
    journey(9, 'free', [['home', 0]]);
    journey(10, 'free', [['home', 0]]);
    journey(11, null, [['order', 0]]);
    await h.load(msgs);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('counts each step in order within the conversion window', async () => {
    const r = await funnel();
    expect(counts(r)).toEqual([10, 7, 4]);
    expect(r.people).toBe(10);
    expect(r.steps[1]).toMatchObject({ conversion: 0.7, overall: 0.7, dropped: 3, medianMsFromPrev: 2 * MIN });
    expect(r.steps[2]!.overall).toBeCloseTo(0.4);
    expect(r.timeToConvert.medianMs).toBe(12.5 * MIN);
    expect(r.timeToConvert.bins.reduce((a, b) => a + b.count, 0)).toBe(4);
    expect(r.overTime.entered.reduce((a, b) => a + b, 0)).toBe(10);
  });

  it('supports longer windows, any order and strict order', async () => {
    expect(counts(await funnel({ windowMinutes: 3 * 1440 }))).toEqual([10, 7, 5]);
    expect(counts(await funnel({ order: 'any' }))).toEqual([10, 8, 5]);
    expect(counts(await funnel({ order: 'strict' }))).toEqual([10, 6, 3]);
  });

  it('breaks down by person and event properties', async () => {
    const byPlan = await funnel({ breakdown: { scope: 'user', key: 'plan' } });
    expect(byPlan.breakdowns.find((b) => b.value === 'pro')).toMatchObject({ counts: [5, 5, 4], conversion: 0.8 });
    expect(byPlan.breakdowns.find((b) => b.value === 'free')).toMatchObject({ counts: [5, 2, 0], conversion: 0 });

    const byCampaign = await funnel({ breakdown: { scope: 'event', key: 'campaign' } });
    expect(byCampaign.breakdowns.find((b) => b.value === 'spring')!.counts).toEqual([4, 4, 4]);
    expect(byCampaign.breakdowns.find((b) => b.value === '(none)')!.counts).toEqual([6, 3, 0]);

    expect(counts(await funnel({ filters: [{ scope: 'user', key: 'plan', op: 'eq', value: 'free' }] }))).toEqual([5, 2, 0]);
  });

  it('lists the people who converted or dropped at a step', async () => {
    const people = (step: number, status: string) => h.api<{ total: number; persons: FunnelPerson[] }>('POST', '/analytics/funnels/persons', { range: '7d', steps: STEPS, step, status });
    const dropped = await people(1, 'dropped');
    expect(dropped.total).toBe(3);
    expect(dropped.persons.map((p) => p.userId).sort()).toEqual(['p5', 'p6', 'p7']);
    expect(dropped.persons.every((p) => p.reached === 1)).toBe(true);
    expect((await people(0, 'converted')).total).toBe(7);
    expect((await people(0, 'reached')).total).toBe(10);
    expect((await h.apiRaw('POST', '/analytics/funnels/persons', { range: '7d', steps: STEPS, step: 3, status: 'dropped' })).statusCode).toBe(400);
  });

  it('rejects bad funnels', async () => {
    expect((await h.apiRaw('POST', '/analytics/funnels', { range: '7d', steps: [{ event: 'home' }] })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/funnels', { range: '7d', steps: STEPS, windowMinutes: 0 })).statusCode).toBe(400);
    const tooMany = Array.from({ length: 11 }, (_, i) => ({ event: `s${i}` }));
    expect((await h.apiRaw('POST', '/analytics/funnels', { range: '7d', steps: tooMany })).statusCode).toBe(400);
  });
});

describe('why did they drop?', () => {
  let h: AnalyticsHarness;
  const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15';
  const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const STEPS = [{ event: 'checkout_started' }, { event: 'order_completed' }];

  beforeAll(async () => {
    h = await bootAnalytics();
    const T = dayStart(2) + 10 * HOUR;
    const msgs: Json[] = [];
    for (let i = 0; i < 40; i++) {
      const safari = i < 20;
      const dropped = safari ? i < 15 : i < 23;
      const user = `w${i}`;
      const context = { userAgent: safari ? SAFARI : CHROME, location: { country: i % 2 ? 'US' : 'DE' } };
      msgs.push(track(user, 'checkout_started', T + i * MIN, {}, { context }));
      if (!dropped) msgs.push(track(user, 'order_completed', T + i * MIN + 30_000, {}, { context }));
    }
    await h.load(msgs);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('names the attribute that explains the drop-off, with examples', async () => {
    const why = await h.api<WhyResult>('POST', '/analytics/funnels/why', { range: '7d', steps: STEPS, step: 0 });
    expect(why).toMatchObject({ reached: 40, dropped: 18, from: 'checkout_started', to: 'order_completed' });
    const top = why.factors[0]!;
    expect(top).toMatchObject({ dimension: 'browser', value: 'Safari', reached: 20, dropped: 15 });
    expect(top.dropRate).toBeCloseTo(0.75);
    expect(top.otherDropRate).toBeCloseTo(0.15);
    expect(top.lift).toBeCloseTo(5);
    expect(top.z).toBeGreaterThan(1.96);
    expect(top.examples.length).toBeGreaterThan(0);
    expect(top.examples.every((e) => e.reached === 0)).toBe(true);
    // Country is evenly split, so it is not a factor.
    expect(why.factors.some((f) => f.dimension === 'country')).toBe(false);
    expect(why.summary).toContain('Safari');
  });

  it('needs a step with a next step', async () => {
    expect((await h.apiRaw('POST', '/analytics/funnels/why', { range: '7d', steps: STEPS, step: 1 })).statusCode).toBe(400);
  });
});
