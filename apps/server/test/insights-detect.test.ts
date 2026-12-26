// Detectors on deterministic synthetic trace metrics: error-rate and latency spikes, no false
// positive under noise or bursty sampled errors, the low-volume guard, faulty deployments and
// auto-resolve.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insights } from '../src/db/schema';
import { BLOCK, estimateStart } from '../src/telemetry/insights/detectors';
import { evaluateRule } from '../src/quality/evaluate';
import { compareDeployments, listDeployments } from '../src/telemetry/insights/deployments';
import { runDetection } from '../src/telemetry/insights/engine';
import { bootApm, type Session } from './apm-fixtures';
import { MIN, writeTraffic } from './insights-fixtures';

// Detection times: T1 sees the anomalies, T2 (30 minutes later, after they ended) resolves them.
const T2 = Math.floor((Date.now() - 2 * MIN) / (2 * MIN)) * 2 * MIN + 30_000;
const T1 = T2 - 30 * MIN;
const FROM = T1 - 140 * MIN;
const spikeFrom = T1 - 8 * MIN;
const spikeTo = T1 + 4 * MIN;
const inSpike = (t: number) => t >= spikeFrom && t < spikeTo;

let s: Session;
type Row = typeof insights.$inferSelect;
let atT1: Row[] = [];

beforeAll(async () => {
  s = await bootApm();
  const ctx = s.opsvorn.ctx;
  // checkout: 1% errors, 30% during the spike.
  await writeTraffic(ctx, { service: 'checkout', route: '/api/checkout', from: FROM, to: T2, perMinute: 10, weight: 3, errorRate: (t) => (inSpike(t) ? 0.3 : 0.01) });
  // search: noisy but normal all along (random errors around 2%, long-tailed latency).
  await writeTraffic(ctx, {
    service: 'search',
    route: '/api/search',
    from: FROM,
    to: T2,
    perMinute: 30,
    noise: true,
    seed: 42,
    errorRate: () => 0.02,
    latencyMs: (_t, r) => (r() < 0.05 ? 200 + 200 * r() : 30 + 60 * r()),
  });
  // tiny: a quarter of the requests fail during the spike, but there are too few of them to tell.
  await writeTraffic(ctx, { service: 'tiny', route: '/api/tiny', from: FROM, to: T2, perMinute: 3, errorRate: (t) => (inSpike(t) ? 0.25 : 0) });
  // ledger: sampled spans (weight 10) whose rare errors come in bursts, one minute every half hour
  // (one of them in the detection window): most 10-minute blocks have no error at all.
  await writeTraffic(ctx, {
    service: 'ledger',
    route: '/api/entries',
    from: FROM,
    to: T2,
    perMinute: 10,
    weight: 10,
    errorRate: (t) => (Math.floor((T1 - t) / MIN) % 30 === 3 ? 0.4 : 0),
  });
  // catalog: 10x slower during the spike.
  await writeTraffic(ctx, {
    service: 'catalog',
    route: '/api/products',
    from: FROM,
    to: T2,
    perMinute: 10,
    weight: 3,
    latencyMs: (t, r) => (inSpike(t) ? 400 + 100 * r() : 40 + 20 * r()),
  });
  // billing: 2.0.0 replaces 1.9.0 25 minutes before T1 and fails 8% of requests.
  const deployAt = T1 - 25 * MIN;
  await writeTraffic(ctx, {
    service: 'billing',
    route: '/api/invoices',
    from: FROM,
    to: T2,
    perMinute: 10,
    weight: 3,
    version: (t) => (t < deployAt ? '1.9.0' : '2.0.0'),
    errorRate: (t) => (t < deployAt ? 0.005 : 0.08),
  });

  const stats = await runDetection(ctx, { now: T1, rca: false });
  expect(stats.errors).toEqual([]);
  atT1 = await ctx.db.select().from(insights);
}, 120_000);

afterAll(async () => {
  await s?.opsvorn.close();
});

const find = (list: Row[], kind: string, service: string) => list.filter((r) => r.kind === kind && r.service === service);

describe('APM detectors', () => {
  it('opens an error-rate insight for a spike, with its start, observed and expected values', () => {
    const [i] = find(atT1, 'error_rate', 'checkout').filter((r) => r.resource === null);
    expect(i).toBeDefined();
    expect(i!.status).toBe('open');
    expect(i!.env).toBe('prod');
    expect(i!.observed!).toBeGreaterThan(20);
    expect(i!.expected!).toBeLessThan(2);
    expect(Math.abs(i!.startedAt.getTime() - spikeFrom)).toBeLessThanOrEqual(4 * MIN);
    expect(['high', 'critical']).toContain(i!.severity);
    expect(i!.title).toContain('checkout');
    const ev = i!.evidence as { points: Array<[number, number | null]>; upper: number | null; expected: number | null };
    expect(ev.points.length).toBeGreaterThan(10);
    expect(ev.upper).not.toBeNull();
  });

  it('opens a latency insight for a regression', () => {
    const list = find(atT1, 'latency', 'catalog');
    expect(list.length).toBeGreaterThan(0);
    const service = list.find((r) => r.resource === null) ?? list[0]!;
    expect(service.observed!).toBeGreaterThan(300);
    expect(service.expected!).toBeLessThan(100);
    expect(service.unit).toBe('ms');
  });

  it('stays quiet on noisy but normal traffic, bursty sampled errors and low volume', () => {
    expect(atT1.filter((r) => r.service === 'search')).toEqual([]);
    expect(atT1.filter((r) => r.service === 'ledger')).toEqual([]);
    expect(atT1.filter((r) => r.service === 'tiny')).toEqual([]);
  });

  it('flags the faulty deployment, naming the new and previous versions', () => {
    const [d] = find(atT1, 'deployment', 'billing');
    expect(d).toBeDefined();
    expect(d!.title).toContain('2.0.0');
    expect(d!.details).toMatchObject({ version: '2.0.0', previousVersion: '1.9.0' });
    expect(d!.summary).toMatch(/Error rate/);
  });

  it('gives deployment verdicts per version', async () => {
    const res = await listDeployments(s.opsvorn.ctx, { service: 'billing', env: 'prod', from: FROM, to: T1, now: T1 });
    const byVersion = new Map(res.versions.map((v) => [v.version, v]));
    expect(byVersion.get('2.0.0')?.verdict).toBe('regressed');
    expect(byVersion.get('2.0.0')?.previous).toBe('1.9.0');
    expect(byVersion.get('2.0.0')?.reasons.join(' ')).toMatch(/Error rate/);
    // Judged on the new version's first two hours at most.
    const judged = byVersion.get('2.0.0')!;
    expect(judged.verdictWindow?.from).toBe(judged.firstSeen);
    expect(judged.verdictWindow!.to - judged.verdictWindow!.from).toBeLessThanOrEqual(2 * 60 * MIN);
    expect(byVersion.get('1.9.0')?.verdict).not.toBe('regressed');
    // A quality gate rule on versions follows the same verdict.
    const gate = (version: string, config = {}) =>
      evaluateRule(s.opsvorn.ctx, { kind: 'version', config } as never, { subject: { repo: null, sha: null, branch: null, base: null, pr: null, service: 'billing', env: 'prod', version }, startedAt: T1, now: T1 });
    expect(await gate('2.0.0')).toMatchObject({ outcome: 'failed', summary: '2.0.0 is worse than 1.9.0', items: [expect.stringMatching(/Error rate/)], link: '/apm/services/billing?tab=deployments&env=prod' });
    expect(await gate('2.0.0', { errors: false, latency: true })).toMatchObject({ outcome: 'passed' });
    expect(await gate('9.9.9')).toMatchObject({ outcome: 'no_data' });
    // A healthy deploy: checkout never changed version, catalog neither → nothing listed.
    const none = await listDeployments(s.opsvorn.ctx, { service: 'catalog', env: 'prod', from: FROM, to: T1, now: T1 });
    expect(none.versions).toEqual([]);
  });

  it('compares two versions with the verdict of the versions table, down to a single endpoint', async () => {
    const ctx = s.opsvorn.ctx;
    // invoices: 3.1.0 fails 8% of POST /api/pay, too few requests to move the service's error rate 1 point.
    const deployAt = T1 - 40 * MIN;
    const version = (t: number) => (t < deployAt ? '3.0.0' : '3.1.0');
    await writeTraffic(ctx, { service: 'invoices', route: '/api/list', from: FROM, to: T1, perMinute: 40, weight: 3, version, seed: 11 });
    await writeTraffic(ctx, { service: 'invoices', route: '/api/pay', from: FROM, to: T1, perMinute: 5, weight: 3, version, seed: 12, errorRate: (t) => (t < deployAt ? 0 : 0.08) });
    const [list, c] = await Promise.all([
      listDeployments(ctx, { service: 'invoices', env: 'prod', from: FROM, to: T1, now: T1 }),
      compareDeployments(ctx, { service: 'invoices', env: 'prod', a: '3.0.0', b: '3.1.0' }),
    ]);
    const judged = list.versions.find((v) => v.version === '3.1.0')!;
    expect(judged.verdict).toBe('regressed');
    expect(c.verdict).toBe('regressed');
    expect(c.b.stats.errorRate - c.a.stats.errorRate).toBeLessThan(1);
    expect(c.reasons).toEqual([expect.stringMatching(/^GET \/api\/pay: Error rate/)]);
    expect(judged.reasons).toEqual(c.reasons);
    // The end of 3.0.0's life against the start of 3.1.0's.
    expect(c.b.window.from).toBe(judged.firstSeen);
    expect(c.a.window.to).toBeLessThanOrEqual(c.b.window.from + MIN);
  });

  it('starts the values over when a deployment turns from a latency into an error regression', async () => {
    const ctx = s.opsvorn.ctx;
    const [d] = find(atT1, 'deployment', 'billing');
    // As if an earlier run had judged the deploy on its p95 latency.
    await ctx.db.update(insights).set({ unit: 'ms', observed: 900, peak: 900, expected: 120 }).where(eq(insights.id, d!.id));
    await runDetection(ctx, { now: T1 + 2 * MIN, rca: false });
    const [after] = await ctx.db.select().from(insights).where(eq(insights.id, d!.id));
    expect(after!.unit).toBe('percent');
    expect(after!.peak).toBe(after!.observed);
    expect(after!.expected).toBeLessThan(5);
  });

  it('keeps the unit of an open deployment insight while that regression lasts', async () => {
    const ctx = s.opsvorn.ctx;
    // orders: 5.1.0 is three times slower and fails 1.5 points more requests, short of the +2 pp
    // that would make it an error regression on its own.
    const deployAt = T1 - 30 * MIN;
    await writeTraffic(ctx, {
      service: 'orders',
      from: FROM,
      to: T1 + 2 * MIN,
      perMinute: 20,
      weight: 3,
      version: (t) => (t < deployAt ? '5.0.0' : '5.1.0'),
      errorRate: (t) => (t < deployAt ? 0.005 : 0.02),
      latencyMs: (t, r) => (t < deployAt ? 40 + 20 * r() : 150 + 60 * r()),
    });
    const unitOf = async () => (await ctx.db.select().from(insights).where(eq(insights.key, 'deployment:orders:prod:5.1.0')))[0]?.unit;
    await runDetection(ctx, { now: T1 + 2 * MIN, rca: false });
    expect(await unitOf()).toBe('ms');
    // As if an earlier run had judged it on its error rate: it stays one while errors stay up.
    await ctx.db.update(insights).set({ unit: 'percent' }).where(eq(insights.key, 'deployment:orders:prod:5.1.0'));
    await runDetection(ctx, { now: T1 + 2 * MIN, rca: false });
    expect(await unitOf()).toBe('percent');
  });

  it('reopens an anomaly that flaps back instead of opening a duplicate', async () => {
    const ctx = s.opsvorn.ctx;
    const [r] = find(atT1, 'error_rate', 'checkout').filter((x) => x.resource === null);
    // As if the run at T1 + 2 minutes had found it back to normal.
    await ctx.db.update(insights).set({ active: false, status: 'resolved', resolvedAt: new Date(T1 + 2 * MIN) }).where(eq(insights.id, r!.id));
    await runDetection(ctx, { now: T1 + 4 * MIN, rca: false });
    const same = await ctx.db.select().from(insights).where(eq(insights.key, r!.key));
    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({ id: r!.id, active: true, status: 'open', resolvedAt: null });
    expect((same[0]!.activity as Array<{ type: string }>).at(-1)?.type).toBe('reopened');
  });

  it('keeps an insight open while the anomaly lasts and resolves it once normal', async () => {
    const ctx = s.opsvorn.ctx;
    const [before] = find(atT1, 'error_rate', 'checkout').filter((r) => r.resource === null);
    await runDetection(ctx, { now: T1 + 6 * MIN, rca: false });
    const [still] = await ctx.db.select().from(insights).where(eq(insights.id, before!.id));
    expect(still!.status).toBe('open');
    expect(still!.lastSeenAt.getTime()).toBe(T1 + 6 * MIN);

    await runDetection(ctx, { now: T2, rca: false });
    const [after] = await ctx.db.select().from(insights).where(eq(insights.id, before!.id));
    expect(after!.status).toBe('resolved');
    expect(after!.active).toBe(false);
    expect(after!.resolvedAt!.getTime()).toBe(T2);
    const activity = (after!.activity as Array<{ type: string; message: string }>).map((a) => a.type);
    expect(activity[0]).toBe('detected');
    expect(activity.at(-1)).toBe('resolved');
    // Nothing new opened on the quiet services.
    const all = await ctx.db.select().from(insights);
    expect(all.filter((r) => r.service === 'search' || r.service === 'tiny')).toEqual([]);
  });
});

describe('estimateStart', () => {
  const end = 100 * MIN;
  const series = (values: Array<number | null>): Array<[number, number | null]> => values.map((v, i) => [end - (values.length - i) * 2 * MIN, v]);

  it('starts a noisy step change where the sustained increase begins, not at an earlier blip', () => {
    // Baseline around 1% with blips to 4%, then a sustained ~7% from the 9th point on.
    const points = series([0, 1.7, 0, 4, 0, 4.4, 3.4, 0, 3.1, 8, 2.8, 4.8, 4.8, 8.8, 4, 8.3, 8.5]);
    expect(estimateStart(points, 2.7, { end })).toBe(points[8]![0]);
  });

  it('keeps the earliest point of a clean increase and defaults to the window start without one', () => {
    const points = series([1, 1, 1, 6, 7, 6, 7]);
    expect(estimateStart(points, 3, { end })).toBe(points[3]![0]);
    expect(estimateStart(series([1, 1, 1, 1]), 3, { end })).toBe(end - BLOCK);
  });
});
