import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVigil, type Vigil } from '../src/app';
import type { MetricQueryRequest, MetricSeries } from '../src/shared/metrics';
import { applyFill, applyFunction, seriesStats, type EvalSeries } from '../src/telemetry/metrics/functions';
import { MetricRequestError, planStep, queryMetricSeries, runMetricQuery } from '../src/telemetry/metrics/query';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';

let vigil: Vigil;
const S = 1000;
const MIN = 60_000;
const H = 3_600_000;
/** Start of the tested hour: a whole hour 3–4 hours ago (inside raw retention). */
const T0 = Math.floor((Date.now() - 3 * H) / H) * H;
const HOSTS = [
  { host: 'h1', env: 'prod', svc: 'web', gauge: 10 },
  { host: 'h2', env: 'prod', svc: 'api', gauge: 20 },
  { host: 'h3', env: 'staging', svc: 'web', gauge: 30 },
];
const GAPPY_MINUTES = [...Array.from({ length: 10 }, (_, i) => i), 12, 13, ...Array.from({ length: 10 }, (_, i) => 20 + i)];
/** A whole minute about 20 minutes ago: `test.live` reports every 10 seconds up to 20 s after it. */
const L0 = Math.floor((Date.now() - 20 * MIN) / MIN) * MIN;

beforeAll(async () => {
  vigil = await createVigil({ dataDir: ':memory:', engine: false, logLevel: 'error' });
  const samples: MetricSampleInput[] = [];
  for (let t = T0; t < T0 + H; t += 10 * S) {
    for (const h of HOSTS) {
      const tags = { env: h.env, svc: h.svc };
      samples.push({ name: 'test.gauge', kind: 'gauge', timestamp: t, value: h.gauge, tags, host: h.host, unit: 'percent' });
      samples.push({ name: 'test.count', kind: 'count', timestamp: t, value: 1, tags, host: h.host, unit: 'request' });
    }
    samples.push({ name: 'test.rate', kind: 'rate', timestamp: t, value: 2, tags: {}, host: 'h1', unit: 'request/second' });
  }
  for (let m = 0; m < 60; m++) {
    const observations = Array.from({ length: 100 }, (_, i) => i + 1);
    samples.push({ name: 'test.dist', kind: 'distribution', timestamp: T0 + m * MIN + 5 * S, value: 0, observations, tags: { svc: 'web' }, unit: 'millisecond' });
  }
  for (const m of GAPPY_MINUTES) {
    samples.push({ name: 'test.gappy', kind: 'gauge', timestamp: T0 + m * MIN + S, value: m, tags: {} });
    samples.push({ name: 'test.sparse', kind: 'count', timestamp: T0 + m * MIN + S, value: 1, tags: {} });
  }
  for (let t = L0 - 30 * MIN; t <= L0 + 20 * S; t += 10 * S) samples.push({ name: 'test.live', kind: 'count', timestamp: t, value: 10, tags: {} });
  for (let t = T0 - H; t < T0 + H; t += MIN) samples.push({ name: 'test.shift', kind: 'gauge', timestamp: t, value: t < T0 ? 1 : 2, tags: {} });
  const res = await ingestMetrics(vigil.ctx, samples, { maxPastMs: 6 * H });
  expect(res).toEqual({ accepted: samples.length, rejected: 0 });
}, 60_000);

afterAll(async () => {
  await vigil?.close();
});

async function run(req: Partial<MetricQueryRequest>) {
  return runMetricQuery(vigil.ctx, { from: T0, to: T0 + H, step: MIN, ...req });
}

/** Series of a single-expression query, keyed by label. */
async function q(query: string, req: Partial<MetricQueryRequest> = {}) {
  const res = await run({ query, ...req });
  return { res, byLabel: Object.fromEntries(res.series.map((s) => [s.label, s])) as Record<string, MetricSeries> };
}

const values = (s: MetricSeries | undefined) => s?.points.map((p) => p[1]) ?? [];
const all = (s: MetricSeries | undefined, v: number) => values(s).length > 0 && values(s).every((x) => x !== null && Math.abs(x - v) < 1e-9);
const only = async (query: string, req: Partial<MetricQueryRequest> = {}) => {
  const { res } = await q(query, req);
  expect(res.series).toHaveLength(1);
  return res.series[0]!;
};

describe('space aggregation and filters', () => {
  it('aggregates across series per bucket', async () => {
    const a = await only('avg:test.gauge{*}');
    expect(a.points).toHaveLength(60);
    expect(a.points[0]![0]).toBe(T0);
    expect(a.points[1]![0]).toBe(T0 + MIN);
    expect(all(a, 20)).toBe(true);
    expect(a.unit).toBe('percent');
    expect(a.stats).toMatchObject({ min: 20, max: 20, avg: 20, last: 20, count: 60 });
    expect(all(await only('sum:test.gauge{*}'), 60)).toBe(true);
    expect(all(await only('min:test.gauge{*}'), 10)).toBe(true);
    expect(all(await only('max:test.gauge{*}'), 30)).toBe(true);
    const count = await only('count:test.gauge{*}');
    expect(all(count, 3)).toBe(true);
    expect(count.unit).toBeNull();
  });

  it('applies tag filters', async () => {
    expect(all(await only('avg:test.gauge{env:prod}'), 15)).toBe(true);
    expect(all(await only('avg:test.gauge{!env:prod}'), 30)).toBe(true);
    expect(all(await only('avg:test.gauge{host IN (h1, h3)}'), 20)).toBe(true);
    expect(all(await only('avg:test.gauge{host NOT IN (h1)}'), 25)).toBe(true);
    expect(all(await only('avg:test.gauge{svc:a*}'), 20)).toBe(true);
    expect(all(await only('avg:test.gauge{env:staging OR svc:api}'), 25)).toBe(true);
    expect(all(await only('avg:test.gauge{env:prod, svc:web}'), 10)).toBe(true);
    const none = await q('avg:test.gauge{env:nope}');
    expect(none.res.series).toHaveLength(0);
    expect(none.res.warnings.join(' ')).toMatch(/No data for test\.gauge/);
  });

  it('groups by tags', async () => {
    const { res, byLabel } = await q('avg:test.gauge{*} by {env}');
    expect(res.series.map((s) => s.label).sort()).toEqual(['env:prod', 'env:staging']);
    expect(all(byLabel['env:prod'], 15)).toBe(true);
    expect(all(byLabel['env:staging'], 30)).toBe(true);
    expect(byLabel['env:prod']!.group).toEqual({ env: 'prod' });
    const multi = await q('max:test.gauge{*} by {env,svc}');
    expect(multi.res.series).toHaveLength(3);
    expect(all(multi.byLabel['env:prod, svc:api'], 20)).toBe(true);
    const missing = await q('avg:test.gauge{*} by {region}');
    expect(missing.res.series.map((s) => s.label)).toEqual(['region:N/A']);
  });

  it('warns about unknown metrics', async () => {
    const { res } = await q('avg:does.not.exist{*}');
    expect(res.series).toEqual([]);
    expect(res.warnings).toContain('Unknown metric "does.not.exist".');
  });
});

describe('metric kinds and time aggregation', () => {
  it('sums counts and converts them with as_rate / as_count', async () => {
    expect(all(await only('sum:test.count{*}'), 18)).toBe(true);
    expect(all(await only('test.count{*}'), 18)).toBe(true);
    expect(all(await only('sum:test.count{*}.as_count()'), 18)).toBe(true);
    const rate = await only('sum:test.count{*}.as_rate()');
    expect(all(rate, 0.3)).toBe(true);
    expect(rate.unit).toBe('request/second');
    // the time aggregation of a count is its sum; the space aggregation can still be avg
    expect(all(await only('avg:test.count{*}'), 6)).toBe(true);
    const byEnv = await q('sum:test.count{*} by {env}');
    expect(all(byEnv.byLabel['env:prod'], 12)).toBe(true);
    expect(all(byEnv.byLabel['env:staging'], 6)).toBe(true);
  });

  it('turns rates into counts per interval', async () => {
    expect(all(await only('avg:test.rate{*}'), 2)).toBe(true);
    const counted = await only('avg:test.rate{*}.as_count()');
    expect(all(counted, 120)).toBe(true);
    expect(counted.unit).toBe('request');
    const { res } = await q('avg:test.gauge{*}.as_count()');
    expect(res.warnings.join(' ')).toMatch(/no effect on gauge/);
  });

  it('honours .rollup() methods and intervals', async () => {
    const rolled = await q('sum:test.count{*}.rollup(sum, 300)');
    expect(rolled.res.step).toBe(300_000);
    expect(rolled.res.series[0]!.points).toHaveLength(12);
    expect(all(rolled.res.series[0], 90)).toBe(true);
    const byHost = await q('avg:test.gauge{*} by {host}.rollup(max)');
    expect(all(byHost.byLabel['host:h3'], 30)).toBe(true);
    const counts = await only('sum:test.gauge{*}.rollup(count)');
    expect(all(counts, 18)).toBe(true); // 6 submissions per minute × 3 series
    expect(counts.unit).toBeNull();
  });

  it('aggregates distributions exactly and percentiles from sketches', async () => {
    expect(all(await only('avg:test.dist{*}'), 50.5)).toBe(true);
    expect(all(await only('count:test.dist{*}'), 100)).toBe(true);
    expect(all(await only('sum:test.dist{*}'), 5050)).toBe(true);
    expect(all(await only('max:test.dist{*}'), 100)).toBe(true);
    expect(all(await only('min:test.dist{*}'), 1)).toBe(true);
    const p50 = values(await only('p50:test.dist{*}'));
    const p99 = values(await only('p99:test.dist{*}'));
    for (const v of p50) expect(Math.abs((v ?? 0) - 50.5) / 50.5).toBeLessThan(0.04);
    for (const v of p99) expect(Math.abs((v ?? 0) - 99) / 99).toBeLessThan(0.04);
    const perSecond = await only('count:test.dist{*}.as_rate()');
    expect(values(perSecond)[0]).toBeCloseTo(100 / 60, 9);
  });
});

describe('fill', () => {
  const at = (s: MetricSeries, minute: number) => s.points[minute]![1];

  it('interpolates short gaps by default and leaves long ones empty', async () => {
    const s = await only('avg:test.gappy{*}');
    expect(at(s, 9)).toBe(9);
    expect(at(s, 10)).toBeCloseTo(10, 9);
    expect(at(s, 11)).toBeCloseTo(11, 9);
    expect(at(s, 14)).toBeNull();
    expect(at(s, 30)).toBeNull();
  });

  it('supports null, zero, last and linear fills with limits', async () => {
    const none = await only('avg:test.gappy{*}.fill(null)');
    expect(at(none, 10)).toBeNull();
    const zero = await only('avg:test.gappy{*}.fill(zero)');
    expect([at(zero, 10), at(zero, 15), at(zero, 40)]).toEqual([0, 0, 0]);
    const last = await only('avg:test.gappy{*}.fill(last)');
    expect([at(last, 11), at(last, 19), at(last, 59)]).toEqual([9, 13, 29]);
    const linear = await only('avg:test.gappy{*}.fill(linear)');
    expect(at(linear, 16)).toBeCloseTo(16, 9);
    const limited = await only('avg:test.gappy{*}.fill(linear, 120)');
    expect(at(limited, 11)).toBeCloseTo(11, 9);
    expect(at(limited, 16)).toBeNull();
  });

  it('fills counts with zero between reports but not before the first or after the last', async () => {
    const v = values(await only('sum:test.sparse{*}', { from: T0 - 5 * MIN }));
    expect(v).toHaveLength(65);
    expect(v.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect([v[5], v[5 + 10], v[5 + 16], v[5 + 29]]).toEqual([1, 0, 0, 1]);
    expect(v.slice(5 + 30).every((x) => x === null)).toBe(true);
  });

  it('fills distribution counts and sums with zero between reports but interpolates their averages', async () => {
    const range = { from: T0, to: T0 + 5 * MIN, step: 10 * S };
    expect(values(await only('count:test.dist{*}', range)).slice(0, 7)).toEqual([100, 0, 0, 0, 0, 0, 100]);
    expect(values(await only('sum:test.dist{*}', range)).slice(0, 7)).toEqual([5050, 0, 0, 0, 0, 0, 5050]);
    for (const v of values(await only('avg:test.dist{*}', range)).slice(0, 7)) expect(v).toBeCloseTo(50.5, 9);
  });
});

describe('live intervals', () => {
  const now = L0 + 25 * S;
  const live = (query: string, opts: { now?: number } = { now }) => runMetricQuery(vigil.ctx, { query, from: L0 - 10 * MIN, to: now, step: MIN }, opts);

  it('reports the last complete window for sums and counts while the newest interval fills up', async () => {
    const rate = await live('sum:test.live{*}.as_rate()');
    expect(values(rate.series[0])).toHaveLength(11);
    for (const v of values(rate.series[0])) expect(v).toBeCloseTo(1, 9);
    expect(values((await live('sum:test.live{*}.as_count()')).series[0]).at(-1)).toBe(60);
  });

  it('keeps the partial sum of an interval that is over', async () => {
    expect(values((await live('sum:test.live{*}.as_count()', {})).series[0]).at(-1)).toBe(30);
  });
});

describe('arithmetic', () => {
  it('combines series with constants', async () => {
    const div = await q('avg:test.gauge{*} by {host} / 10');
    expect(all(div.byLabel['host:h2'], 2)).toBe(true);
    expect(div.byLabel['host:h2']!.unit).toBe('percent');
    const inv = await q('100 / avg:test.gauge{*} by {host}');
    expect(all(inv.byLabel['host:h1'], 10)).toBe(true);
    expect(inv.byLabel['host:h1']!.unit).toBeNull();
    expect(all(await only('-avg:test.gauge{*}'), -20)).toBe(true);
    const nested = await q('(avg:test.gauge{*} by {host} + 5) * 2');
    expect(all(nested.byLabel['host:h3'], 70)).toBe(true);
    const scalar = await only('2 * 3 + 1');
    expect(all(scalar, 7)).toBe(true);
  });

  it('broadcasts an ungrouped series and matches groups on shared tags', async () => {
    const diff = await q('avg:test.gauge{*} by {host} - avg:test.gauge{*}');
    expect(all(diff.byLabel['host:h1'], -10)).toBe(true);
    expect(all(diff.byLabel['host:h3'], 10)).toBe(true);
    const ratio = await q('sum:test.gauge{*} by {env} / sum:test.count{*} by {env}');
    expect(all(ratio.byLabel['env:prod'], 2.5)).toBe(true);
    expect(all(ratio.byLabel['env:staging'], 5)).toBe(true);
    const partial = await q('avg:test.gauge{*} by {host,env} / sum:test.count{*} by {env}');
    expect(partial.res.series).toHaveLength(3);
    expect(all(partial.byLabel['host:h3, env:staging'], 5)).toBe(true);
    expect(values(partial.byLabel['host:h1, env:prod'])[0]).toBeCloseTo(10 / 12, 9);
  });

  it('evaluates named queries and formulas, hiding queries on request', async () => {
    const res = await run({
      queries: { a: 'sum:test.count{*} by {host}', b: 'avg:test.gauge{*} by {host}' },
      formulas: ['a / b * 100', { expression: 'a * 2', alias: 'Double' }],
      hidden: ['a', 'b'],
    });
    expect(new Set(res.series.map((s) => s.query))).toEqual(new Set(['f1', 'f2']));
    const f1 = Object.fromEntries(res.series.filter((s) => s.query === 'f1').map((s) => [s.label, s]));
    expect(all(f1['host:h1'], 60)).toBe(true);
    expect(all(f1['host:h3'], 20)).toBe(true);
    expect(res.series.find((s) => s.query === 'f2')!.label).toMatch(/^Double · host:h\d$/);
    expect(res.series.find((s) => s.query === 'f1')!.expression).toBe('a / b * 100');

    const shown = await run({ queries: { a: 'sum:test.count{*}' }, formulas: ['a * 2'] });
    expect(shown.series.map((s) => s.query)).toEqual(['a', 'f1']);
    expect(all(shown.series[1], 36)).toBe(true);
  });

  it('reports errors with the failing query and position', async () => {
    const bad = await run({ queries: { a: 'sum:test.count{*}' }, formulas: ['a / c'] }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(MetricRequestError);
    expect((bad as MetricRequestError).query).toBe('f1');
    expect((bad as MetricRequestError).position).toBe(4);
    expect((bad as Error).message).toMatch(/Unknown query "c"/);
    const syntax = await run({ query: 'avg:test.gauge{env:prod' }).catch((e: unknown) => e);
    expect(syntax).toBeInstanceOf(MetricRequestError);
    expect((syntax as MetricRequestError).query).toBe('q');
    await expect(run({ query: 'avg:test.gauge{*}', from: T0 + H, to: T0 })).rejects.toThrow(/to must be after from/);
    await expect(run({})).rejects.toThrow(/Provide a query/);
    await expect(run({ queries: { A: 'x' } })).rejects.toThrow(/Invalid query name/);
    await expect(run({ queries: { f1: 'avg:test.gauge{*}' }, formulas: ['f1 * 2'] })).rejects.toThrow(/name the formulas/);
  });
});

describe('functions on stored data', () => {
  it('ranks series with top and bottom', async () => {
    const top = await q("top(avg:test.gauge{*} by {host}, 2, 'mean', 'desc')");
    expect(top.res.series.map((s) => s.label)).toEqual(['host:h3', 'host:h2']);
    const bottom = await q('bottom(avg:test.gauge{*} by {host}, 1)');
    expect(bottom.res.series.map((s) => s.label)).toEqual(['host:h1']);
    const top5 = await q("top5(avg:test.gauge{*} by {host}, 'max')");
    expect(top5.res.series).toHaveLength(3);
  });

  it('shifts series in time', async () => {
    expect(all(await only('avg:test.shift{*}'), 2)).toBe(true);
    const before = await only('hour_before(avg:test.shift{*})');
    expect(all(before, 1)).toBe(true);
    expect(before.points[0]![0]).toBe(T0);
    expect(all(await only("timeshift(avg:test.shift{*}, '-1h')"), 1)).toBe(true);
    expect(all(await only('timeshift(avg:test.shift{*}, -3600)'), 1)).toBe(true);
    expect(all(await only('avg:test.shift{*} - hour_before(avg:test.shift{*})'), 1)).toBe(true);
  });

  it('adds anomaly bands and forecasts past the end of the range', async () => {
    const { res } = await q('anomalies(avg:test.gauge{*} by {host}, basic, 2)');
    expect(res.series).toHaveLength(9);
    const h1 = res.series.filter((s) => s.group.host === 'h1');
    expect(h1.map((s) => s.band ?? null)).toEqual([null, 'upper', 'lower']);
    expect(h1[1]!.label).toBe('host:h1 · upper bound');
    expect(values(h1[1]).at(-1)).toBeCloseTo(10, 9); // a flat line has a zero-width band
    const fc = await q('forecast(avg:test.shift{*})');
    const projected = fc.res.series.find((s) => s.band === 'forecast')!;
    expect(projected.points.length).toBe(60 + 15);
    expect(projected.points.at(-1)![0]).toBe(T0 + 74 * MIN);
    expect(projected.points.at(-1)![1]).toBeCloseTo(2, 9);
    expect(projected.stats).toMatchObject({ count: 16 });
    expect(projected.stats.last).toBeCloseTo(2, 9);
    // the projection follows the recent trend (flat at 2), not the step up from 1 an hour earlier
    const recent = (await q('forecast(avg:test.shift{*})', { from: T0 - H })).res.series.find((s) => s.band === 'forecast')!;
    expect(recent.points.at(-1)![1]).toBeCloseTo(2, 9);
  });

  it('applies pointwise and rate functions with units', async () => {
    const ps = await only('per_minute(sum:test.count{*}.as_rate())');
    expect(all(ps, 0.3)).toBe(true);
    const abs = await only('abs(-avg:test.gauge{*})');
    expect(all(abs, 20)).toBe(true);
    const cumsum = await only('cumsum(sum:test.count{*})');
    expect(values(cumsum).at(-1)).toBe(18 * 60);
    const deriv = await only('derivative(cumsum(sum:test.count{*}))');
    expect(values(deriv)[0]).toBeNull();
    expect(values(deriv)[1]).toBeCloseTo(18 / 60, 9);
  });
});

describe('store resolution', () => {
  it('reads 5-minute rollups for coarse steps with the same results', async () => {
    const raw = await only('sum:test.count{*}', { step: 300_000 });
    expect(raw.points).toHaveLength(12);
    expect(all(raw, 90)).toBe(true);
    const run1 = await computeMetricRollups(vigil.ctx, { maxWindows: 1000 });
    expect(run1.windows).toBeGreaterThan(0);
    const { res } = await q('sum:test.count{*}', { step: 300_000 });
    expect(res.resolution).toBe('rollup');
    expect(all(res.series[0], 90)).toBe(true);
    expect(all(await only('avg:test.gauge{*}', { step: 300_000 }), 20)).toBe(true);
    expect(all(await only('max:test.dist{*}', { step: 300_000 }), 100)).toBe(true);
    const p99 = values(await only('p99:test.dist{*}', { step: 300_000 }));
    for (const v of p99) expect(Math.abs((v ?? 0) - 99) / 99).toBeLessThan(0.04);
  });

  it('plans steps from the range, rollups and point limits', () => {
    const now = Date.now();
    const rawStart = now - 3 * 86_400_000;
    expect(planStep(now - H, now, undefined, 0, rawStart)).toBe(20_000);
    expect(planStep(now - 86_400_000, now, undefined, 0, rawStart)).toBe(300_000);
    expect(planStep(now - H, now, 15_000, 0, rawStart)).toBe(20_000); // whole 10-second buckets
    expect(planStep(now - H, now, 60_000, 600, rawStart)).toBe(600_000);
    const warnings = new Set<string>();
    expect(planStep(now - 7 * 86_400_000, now, 10_000, 0, rawStart, warnings)).toBe(600_000);
    expect([...warnings][0]).toMatch(/widened from 10s to 10m/);
    expect(planStep(now - 5 * 86_400_000, now - 4 * 86_400_000, 60_000, 0, rawStart)).toBe(300_000);
  });

  it('exposes single expressions through queryMetricSeries', async () => {
    const res = await queryMetricSeries(vigil.ctx, { query: 'avg:test.gauge{*} by {host}', from: T0, to: T0 + H, maxSeries: 2 });
    expect(res.step).toBe(20_000);
    expect(res.series).toHaveLength(2);
    expect(res.series.map((s) => s.label).sort()).toEqual(['host:h2', 'host:h3']);
    expect(res.warnings.join(' ')).toMatch(/showing the top 2/);
    for (const s of res.series) {
      expect(s.query).toBe('q');
      expect(s.points.every((p) => typeof p[0] === 'number')).toBe(true);
    }
  });
});

describe('function library (pure)', () => {
  const ctx = { stepSec: 60, warn: () => undefined };
  const series = (values: (number | null)[], group: Record<string, string> = {}): EvalSeries => ({ group, values, unit: null });
  const apply = (name: string, input: EvalSeries[], params: (number | string)[] = []) => applyFunction(name, input, params, ctx);

  it('fills gaps', () => {
    expect(applyFill([1, null, null, 4], 'linear', Infinity)).toEqual([1, 2, 3, 4]);
    expect(applyFill([1, null, null, 4], 'linear', 1)).toEqual([1, null, null, 4]);
    expect(applyFill([null, 1, null], 'last', Infinity)).toEqual([null, 1, 1]);
    expect(applyFill([null, 1, null], 'zero', Infinity)).toEqual([0, 1, 0]);
    expect(applyFill([null, null], 'zero', Infinity)).toEqual([null, null]);
  });

  it('computes running and difference functions', () => {
    expect(apply('cumsum', [series([1, 2, null, 3])])[0]!.values).toEqual([1, 3, null, 6]);
    expect(apply('integral', [series([1, 1])])[0]!.values).toEqual([60, 120]);
    expect(apply('diff', [series([1, 4, 2])])[0]!.values).toEqual([null, 3, -2]);
    expect(apply('monotonic_diff', [series([5, 8, 2, 4])])[0]!.values).toEqual([null, 3, 2, 2]);
    expect(apply('derivative', [series([0, 60, null, 180])])[0]!.values).toEqual([null, 1, null, 1]);
    expect(apply('per_second', [series([120])])[0]!.values).toEqual([2]);
    expect(apply('per_hour', [series([1])])[0]!.values).toEqual([60]);
  });

  it('clamps, cuts off and defaults', () => {
    expect(apply('clamp_min', [series([1, 5])], [3])[0]!.values).toEqual([3, 5]);
    expect(apply('clamp_max', [series([1, 5])], [3])[0]!.values).toEqual([1, 3]);
    expect(apply('cutoff_min', [series([1, 5])], [3])[0]!.values).toEqual([null, 5]);
    expect(apply('cutoff_max', [series([1, 5])], [3])[0]!.values).toEqual([1, null]);
    expect(apply('default_zero', [series([null, 2])])[0]!.values).toEqual([0, 2]);
    expect(apply('log10', [series([100, 0])])[0]!.values).toEqual([2, null]);
    expect(apply('sqrt', [series([9, -1])])[0]!.values).toEqual([3, null]);
  });

  it('smooths', () => {
    expect(apply('moving_rollup', [series([1, 2, 3, 4])], [120, 'sum'])[0]!.values).toEqual([1, 3, 5, 7]);
    expect(apply('moving_rollup', [series([1, 2, 3, 4])], [180])[0]!.values).toEqual([1, 1.5, 2, 3]);
    expect(apply('median_3', [series([1, 100, 2, 3])])[0]!.values).toEqual([50.5, 2, 3, 2.5]);
    const ewma = apply('ewma_3', [series([0, 10, 10])])[0]!.values;
    expect(ewma).toEqual([0, 5, 7.5]);
  });

  it('ranks, counts and finds outliers', () => {
    const input = [series([1, 1], { host: 'a' }), series([5, 0], { host: 'b' }), series([3, 3], { host: 'c' })];
    expect(apply('top', input, [1, 'max']).map((s) => s.group.host)).toEqual(['b']);
    expect(apply('top', input, [2, 'last']).map((s) => s.group.host)).toEqual(['c', 'a']);
    expect(apply('bottom', input, [1, 'mean']).map((s) => s.group.host)).toEqual(['a']);
    expect(apply('top', input, [3, 'mean', 'asc']).map((s) => s.group.host)).toEqual(['a', 'b', 'c']);
    expect(apply('count_nonzero', input)[0]!.values).toEqual([3, 2]);
    expect(apply('count_not_null', [series([1, null]), series([null, null])])[0]!.values).toEqual([1, 0]);
    const flat = Array.from({ length: 6 }, (_, i) => series([10, 10, 10, 10], { host: `n${i}` }));
    const odd = series([10, 50, 60, 70], { host: 'odd' });
    expect(apply('outliers', [...flat, odd]).map((s) => s.group.host)).toEqual(['odd']);
  });

  it('keeps anomaly bands with ranked series and transforms them pointwise', () => {
    const banded = apply('anomalies', [series([1, 2, 3, 4, 5, 6, 7, 8], { host: 'a' }), series([9, 9, 9, 9, 9, 9, 9, 9], { host: 'b' })]);
    expect(banded).toHaveLength(6);
    const top = apply('top', banded, [1]);
    expect(top.map((s) => [s.group.host, s.band ?? null])).toEqual([
      ['b', null],
      ['b', 'upper'],
      ['b', 'lower'],
    ]);
    const scaled = apply('clamp_max', banded, [0]);
    expect(scaled.every((s) => s.values.every((v) => v === null || v === 0))).toBe(true);
  });

  it('summarizes series', () => {
    expect(seriesStats([null, 1, 3, null])).toEqual({ min: 1, max: 3, avg: 2, last: 3, sum: 4, count: 2 });
    expect(seriesStats([null])).toEqual({ min: null, max: null, avg: null, last: null, sum: null, count: 0 });
  });
});
