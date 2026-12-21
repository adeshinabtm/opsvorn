// Metering pure logic: billing blocks and billable quantities, the month projection, budget crossing
// days and spike detection, plus the write and query hooks (re-aggregation, series caps, fail-open).
import { afterEach, describe, expect, it } from 'vitest';
import { billableQuantity, billBlocks, crossingDay, detectSpike, projectMonth } from '../src/shared/metering';
import { metricQueryNodes } from '../src/telemetry/metering/cardinality';
import {
  drainMeterState,
  injectMeteringFault,
  meteringHookStats,
  meterMetricWrite,
  noteMetricQuery,
  queryTagKeys,
  seriesIdentity,
  setWriteRules,
  withIngestKey,
} from '../src/telemetry/metering/hooks';
import type { MetricSampleInput } from '../src/telemetry/metrics/store';

const T = Date.UTC(2026, 2, 10, 12);

function sample(name: string, tags: Record<string, string>, extra: Partial<MetricSampleInput> = {}): MetricSampleInput {
  return { name, kind: 'count', timestamp: T, value: 1, tags, ...extra };
}

describe('billing math', () => {
  it('bills the commitment in full and usage above it at the on-demand rate', () => {
    const price = { product: 'custom_metrics', unitPrice: 5, onDemandPrice: 7, committed: 10 };
    expect(billBlocks(14, price)).toEqual({ blocks: 14, committedCost: 50, onDemandCost: 28, total: 78 });
    // Month to date at half the month: half the commitment, the rest on demand.
    expect(billBlocks(14, price, 0.5)).toMatchObject({ committedCost: 25, onDemandCost: 63, total: 88 });
    expect(billBlocks(3, { ...price, committed: 0, onDemandPrice: null }).total).toBe(15);
  });

  it('computes billable quantities per aggregation', () => {
    const hours = [...new Array<number>(720).fill(10), ...new Array<number>(7).fill(100)];
    // Peak: the top 1% of a 730-hour month (7 hours) is discarded.
    expect(billableQuantity('peak', hours, 730)).toBe(10);
    expect(billableQuantity('peak', [...hours, 100], 730)).toBe(100);
    expect(billableQuantity('average', [10, 20, 30], 6)).toBe(10);
    expect(billableQuantity('sum', [10, 20, 30], 6)).toBe(60);
  });

  it('projects a month from its history and the hours so far', () => {
    const history = Array.from({ length: 14 }, (_, i) => ({ day: `2026-02-${String(i + 10).padStart(2, '0')}`, value: 240 }));
    const remaining = [
      { day: '2026-03-03', hours: 24 },
      { day: '2026-03-04', hours: 24 },
    ];
    const sum = projectMonth({ aggregation: 'sum', history, actualHourly: new Array<number>(48).fill(10), remaining, monthHours: 96 });
    expect(sum.accrued).toBe(480);
    expect(sum.forecast).toBeCloseTo(960, 6);
    expect(sum.days.map((d) => Math.round(d.value))).toEqual([240, 240]);

    const peakHistory = history.map((h) => ({ ...h, value: 40 }));
    const actual = new Array<number>(48).fill(20);
    actual[30] = 50;
    const peak = projectMonth({ aggregation: 'peak', history: peakHistory, actualHourly: actual, remaining, monthHours: 96 });
    // Prorated to the elapsed half of the month; the forecast keeps the highest hour.
    expect(peak.accrued).toBe(25);
    expect(peak.forecast).toBe(50);
  });

  it('finds the day a cost curve crosses a limit', () => {
    expect(crossingDay([10, 10, 10, 10], 40, 25)).toBe(3);
    // The curve is scaled to the month total: 80 in total reaches 25 on the 2nd.
    expect(crossingDay([10, 10, 10, 10], 80, 25)).toBe(2);
    expect(crossingDay([10, 10, 10, 10], 40, 50)).toBeNull();
  });

  it('detects hourly spikes against the median of the previous hours', () => {
    const base = new Array<number>(48).fill(100);
    expect(detectSpike(base, 400, 3)).toEqual({ spike: true, baseline: 100 });
    expect(detectSpike(base, 250, 3).spike).toBe(false);
    expect(detectSpike(base, 400, 3, 500).spike).toBe(false);
    // Too little history, or mostly empty history: never a spike.
    expect(detectSpike(base.slice(0, 20), 4000, 3).spike).toBe(false);
    expect(detectSpike([...new Array<number>(30).fill(0), ...new Array<number>(18).fill(100)], 4000, 3).spike).toBe(false);
  });
});

describe('write hook', () => {
  const db = {} as never;
  afterEach(() => {
    setWriteRules(db, [], []);
    injectMeteringFault(db, null);
    drainMeterState(db);
  });

  it('returns the same batch untouched without rules', () => {
    const batch = [sample('app.requests', { service: 'web', user_id: 'u1' })];
    expect(meterMetricWrite({ db }, batch)).toBe(batch);
  });

  it('re-aggregates onto the allowed tags and turns distributions into summaries', () => {
    setWriteRules(db, [{ metric: 'app.latency', mode: 'allow', tags: ['service', 'env'], percentiles: false }], []);
    const other = sample('app.other', { service: 'web', user_id: 'u1' });
    const batch = [
      sample('app.latency', { service: 'web', env: 'prod', user_id: 'u1' }, { host: 'h1' }),
      sample('app.latency', { service: 'web' }, { kind: 'distribution', observations: [1, 2, 3] }),
      other,
    ];
    const out = meterMetricWrite({ db }, batch);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ tags: { service: 'web', env: 'prod' }, host: null });
    expect(out[0].tags).not.toHaveProperty('user_id');
    expect(out[1].summary).toEqual({ count: 3, sum: 6, min: 1, max: 3 });
    expect(out[1].observations).toBeUndefined();
    expect(out[2]).toBe(other);
    // The caller's samples are never mutated.
    expect(batch[0].tags).toHaveProperty('user_id');
  });

  it('keeps everything but the listed tags in block mode', () => {
    setWriteRules(db, [{ metric: 'app.requests', mode: 'block', tags: ['user_id'], percentiles: true }], []);
    const [s] = meterMetricWrite({ db }, [sample('app.requests', { service: 'web', user_id: 'u1' }, { host: 'h1' })]);
    expect(s).toMatchObject({ tags: { service: 'web' }, host: 'h1' });
  });

  it('drops new series over a metric cap and counts the hits', () => {
    setWriteRules(db, [], [{ id: 'cap-1', scope: 'metric', target: 'app.capped', maxSeries: 3, policy: 'drop' }]);
    const batch = Array.from({ length: 5 }, (_, i) => sample('app.capped', { user_id: `u${i}` }));
    expect(meterMetricWrite({ db }, batch)).toHaveLength(3);
    // Admitted series keep flowing; new ones are still refused.
    expect(meterMetricWrite({ db }, [batch[0], batch[4]])).toEqual([batch[0]]);
    const drained = drainMeterState(db);
    expect(drained.capHits).toEqual([expect.objectContaining({ capId: 'cap-1', dropped: 3, aggregated: 0, blockedSeries: 2, metrics: { 'app.capped': 3 } })]);
  });

  it('folds series over an ingest key cap into an overflow series', () => {
    setWriteRules(db, [], [{ id: 'cap-2', scope: 'key', target: 'key-1', maxSeries: 2, policy: 'aggregate' }]);
    const batch = Array.from({ length: 4 }, (_, i) => sample('app.requests', { service: 'web', env: 'prod', user_id: `u${i}` }, { host: `h${i}` }));
    const out = withIngestKey('key-1', () => meterMetricWrite({ db }, batch));
    expect(out).toHaveLength(4);
    expect(out[2]).toMatchObject({ tags: { overflow: 'true', service: 'web', env: 'prod' }, host: null });
    // Other keys are not capped.
    expect(withIngestKey('key-2', () => meterMetricWrite({ db }, batch))).toBe(batch);
    expect(drainMeterState(db).capHits[0]).toMatchObject({ capId: 'cap-2', aggregated: 2 });
  });

  it('identifies series independently of tag order', () => {
    expect(seriesIdentity('m', { a: '1', b: '2' }, null)).toBe(seriesIdentity('m', { b: '2', a: '1' }, null));
    expect(seriesIdentity('m', { a: '1' }, 'h1')).toBe(seriesIdentity('m', { a: '1', host: 'h1' }, null));
    expect(seriesIdentity('m', { a: '1' }, null)).not.toBe(seriesIdentity('m', { a: '2' }, null));
    expect(seriesIdentity('m', { a: '1' }, null)).not.toBe(seriesIdentity('n', { a: '1' }, null));
  });

  it('fails open: an internal error stores the batch unchanged', () => {
    setWriteRules(db, [{ metric: 'app.latency', mode: 'allow', tags: [], percentiles: true }], []);
    injectMeteringFault(db, new Error('meter exploded'));
    const before = meteringHookStats().errors;
    const batch = [sample('app.latency', { user_id: 'u1' })];
    expect(meterMetricWrite({ db }, batch)).toBe(batch);
    expect(meteringHookStats()).toMatchObject({ errors: before + 1, lastError: 'meter exploded' });
  });
});

describe('query hook', () => {
  const db = {} as never;
  afterEach(() => {
    setWriteRules(db, [], []);
    drainMeterState(db);
  });

  it('records the tags each query filters and groups by', () => {
    const [node] = metricQueryNodes('avg:app.latency{env:prod,region:eu} by {service}');
    expect(queryTagKeys(node).sort()).toEqual(['env', 'region', 'service']);
    const warnings = new Set<string>();
    noteMetricQuery({ db }, metricQueryNodes('sum:app.latency{env:prod} by {service} + p95:app.latency{*}'), warnings);
    expect(warnings.size).toBe(0);
    const [q] = drainMeterState(db).queries;
    expect(q).toMatchObject({ metric: 'app.latency', queries: 2, tags: { env: 1, service: 1 }, aggregations: { sum: 1, p95: 1 } });
  });

  it('warns when a query uses a tag or percentile no longer indexed', () => {
    setWriteRules(db, [{ metric: 'app.latency', mode: 'allow', tags: ['service'], percentiles: false }], []);
    const warnings = new Set<string>();
    noteMetricQuery({ db }, metricQueryNodes('p95:app.latency{env:prod} by {service}'), warnings);
    const text = [...warnings].join('\n');
    expect(text).toContain('env is no longer indexed');
    expect(text).toContain('percentiles are disabled');
    expect(text).not.toContain('service is');
  });
});
