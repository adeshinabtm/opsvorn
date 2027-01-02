import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/engine/context';
import { Bus } from '../src/lib/util';
import type { AggregateFn } from '../src/shared/apm';
import type { LogAggregation } from '../src/shared/logs';
import { CHART_CACHE_MAX_BYTES, CHART_CACHE_MAX_ENTRIES, CHART_CACHE_MAX_ENTRY_BYTES, CHART_CACHE_MAX_INFLIGHT, CHART_CACHE_TTL_MS, ChartQueryCache, chartRange, chartScope, shareChartQuery } from '../src/telemetry/chart-cache';
import { dbScope, withDbLane } from '../src/db/lanes';
import { aggregateLogs, type AggregateMeasure } from '../src/telemetry/logs/aggregate';
import { writeLogs } from '../src/telemetry/logs/store';
import { runTelemetryQuery, setTelemetryQueryOverride } from '../src/telemetry/query';
import { aggregateSpans } from '../src/telemetry/traces/query';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput } from '../src/telemetry/types';
import { bootApm, span, type Session } from './apm-fixtures';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const base = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR;
const range = { from: base, to: base + 6 * MINUTE };
const logQuery = 'service:chart-logs';
const spanQuery = 'service:chart-spans';
let session: Session;

type Sample = { group?: string; bucket: number; value?: number | string; id?: string; status?: string; weight?: number };
const samples: Sample[] = [
  { group: 'A', bucket: 0, value: 1, id: 'x', status: 'info', weight: 2 },
  { group: 'A', bucket: 1, value: 3, id: 'y', status: 'error', weight: 2 },
  { group: 'A', bucket: 4, value: 5, id: 'x', status: 'critical', weight: 1 },
  { group: 'B', bucket: 0, value: 10, id: 'x', status: 'warn', weight: 1 },
  { group: 'B', bucket: 2, value: 20, id: 'z', status: 'info', weight: 3 },
  { group: 'C', bucket: 1, id: 'c', status: 'info', weight: 1 },
  { group: 'D', bucket: 2, value: 'bad', id: 'd', status: 'info', weight: 1 },
  { bucket: 3, value: 7, id: 'q', status: 'error', weight: 2 },
];

const logInput = (s: Sample): LogInput => ({
  timestamp: base + s.bucket * MINUTE + 1000,
  status: s.status as LogInput['status'],
  service: 'chart-logs',
  message: 'chart',
  attributes: { ...(s.group ? { group: s.group } : {}), ...(s.value === undefined ? {} : { v: s.value }), ...(s.id ? { id: s.id } : {}) },
  tags: {},
});

beforeAll(async () => {
  session = await bootApm();
  await writeLogs(session.opsvorn.ctx, samples.map(logInput));
  await writeSpans(session.opsvorn.ctx, samples.map((s) => ({ ...span({
    service: 'chart-spans', kind: 'server', startUs: (base + s.bucket * MINUTE + 1000) * 1000,
    durationUs: (typeof s.value === 'number' ? s.value : 30) * 1000,
    status: s.status === 'error' || s.status === 'critical' ? 'error' : 'ok',
    version: s.group ?? null,
    attributes: { ...(s.group ? { group: s.group } : {}), ...(s.value === undefined ? {} : { v: s.value }) },
  }), weight: s.weight })));
});
afterAll(async () => { await session?.opsvorn.close(); });

const fresh = (): Ctx => ({ ...session.opsvorn.ctx, bus: new Bus() });
const fill = (agg: string) => agg === 'count' || agg === 'cardinality' || agg === 'sum' ? 0 : null;
const quantile = (values: number[], p: number) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = p * (sorted.length - 1);
  const lo = Math.floor(pos);
  return sorted[lo]! + (sorted[Math.min(lo + 1, sorted.length - 1)]! - sorted[lo]!) * (pos - lo);
};

function expectedLogs(agg: LogAggregation | 'error_rate', list: Sample[], field?: string): number | null {
  if (agg === 'count') return field ? list.filter((s) => s.value !== undefined).length : list.length;
  if (agg === 'cardinality') return new Set(list.flatMap((s) => s.id ? [s.id] : [])).size;
  if (agg === 'error_rate') return list.length ? list.filter((s) => s.status === 'error' || s.status === 'critical').length * 100 / list.length : null;
  const values = list.flatMap((s) => typeof s.value === 'number' ? [s.value] : []);
  if (!values.length) return null;
  if (agg === 'sum') return values.reduce((a, b) => a + b, 0);
  if (agg === 'avg') return values.reduce((a, b) => a + b, 0) / values.length;
  if (agg === 'min') return Math.min(...values);
  if (agg === 'max') return Math.max(...values);
  return quantile(values, Number(agg.slice(1)) / 100);
}

function expectedSpans(agg: AggregateFn, list: Sample[], field = '@v'): number | null {
  const weight = (s: Sample) => s.weight ?? 1;
  if (agg === 'count') return list.reduce((n, s) => n + weight(s), 0);
  if (agg === 'error_rate') {
    const n = list.reduce((a, s) => a + weight(s), 0);
    return n ? list.filter((s) => s.status === 'error' || s.status === 'critical').reduce((a, s) => a + weight(s), 0) * 100 / n : null;
  }
  const present = list.filter((s) => typeof s.value === 'number');
  const values = present.map((s) => s.value as number);
  if (field === '@duration') for (const s of list) if (typeof s.value !== 'number') values.push(30);
  if (!values.length) return null;
  if (agg === 'min') return Math.min(...values);
  if (agg === 'max') return Math.max(...values);
  if (agg === 'avg') {
    const valid = field === '@duration' ? list : present;
    const n = valid.reduce((a, s) => a + weight(s), 0);
    return valid.reduce((a, s) => a + (typeof s.value === 'number' ? s.value : 30) * weight(s), 0) / n;
  }
  return quantile(values, Number(agg.slice(1)) / 100);
}

type Expected = { group: Record<string, string>; points: Array<[number, number | null]>; value: number | null };
function expectedSeries(
  data: Sample[], group: boolean, step: number | null, limit: number, missing: string,
  compute: (list: Sample[]) => number | null, valued: (s: Sample) => boolean = () => true, zero: number | null = null,
): Expected[] {
  const grouped = group ? [...new Set(data.filter(valued).map((s) => s.group ?? missing))] : [null];
  const items = grouped.map((g): { group: Record<string, string>; list: Sample[]; value: number | null } => {
    const list = g === null ? data : data.filter((s) => (s.group ?? missing) === g);
    return { group: g === null ? {} : { '@group': g }, list, value: compute(list) };
  });
  if (group) items.sort((a, b) => (a.value === b.value ? Object.values(a.group)[0]!.localeCompare(Object.values(b.group)[0]!) : a.value === null ? 1 : b.value === null ? -1 : b.value - a.value));
  return items.slice(0, group ? limit : 1).map((item) => ({
    group: item.group,
    value: item.value ?? zero,
    points: step ? Array.from({ length: Math.ceil(6 * MINUTE / step) }, (_, i) => {
      const t = base + i * step;
      const list = item.list.filter((s) => base + s.bucket * MINUTE + 1000 >= t && base + s.bucket * MINUTE + 1000 < t + step);
      return [t, compute(list) ?? zero];
    }) : [[base, item.value ?? zero]],
  }));
}

const scanCount = (spy: { mock: { calls: unknown[][] } }, table: string) => spy.mock.calls
  .map(([query]) => typeof query === 'string' ? query : new PgDialect().sqlToQuery(sql`${query}`).sql)
  .filter((statement) => !statement.includes('chart group probe') && new RegExp(`\\bfrom "${table}"`, 'i').test(statement)).length;

describe('chart aggregation', () => {
  it('uses one raw log scan for every measure and preserves totals, top groups, missing values and empty buckets', async () => {
    const measures: Array<AggregateMeasure> = [
      { agg: 'count' }, { agg: 'count', field: '@v' }, { agg: 'cardinality', field: '@id' },
      { agg: 'sum', field: '@v' }, { agg: 'avg', field: '@v' }, { agg: 'min', field: '@v' }, { agg: 'max', field: '@v' },
      { agg: 'error_rate' }, { agg: 'p50', field: '@v' }, { agg: 'p75', field: '@v' },
      { agg: 'p90', field: '@v' }, { agg: 'p95', field: '@v' }, { agg: 'p99', field: '@v' },
    ];
    for (const measure of measures) {
      for (const group of [false, true]) {
        for (const step of [null, MINUTE]) {
          const ctx = fresh();
          const spy = vi.spyOn(ctx.db, 'execute');
          try {
            const opts = { ...range, query: logQuery, measure, ...(group ? { groupBy: ['@group'], limit: 2 } : {}), ...(step ? { step } : {}) };
            const result = await aggregateLogs(ctx, opts);
            const compute = (list: Sample[]) => expectedLogs(measure.agg, list, measure.field);
            const valued = (s: Sample) => measure.agg === 'error_rate' || !measure.field ? true : measure.agg === 'cardinality' ? Boolean(s.id) : measure.agg === 'count' ? s.value !== undefined : typeof s.value === 'number';
            expect(result).toEqual({ series: expectedSeries(samples, group, step, 2, '(none)', compute, valued, fill(measure.agg)), total: compute(samples) ?? fill(measure.agg), step });
            expect(scanCount(spy, 'logs')).toBe(1);
          } finally { spy.mockRestore(); }
        }
      }
    }
    const coarse = await aggregateLogs(fresh(), { ...range, query: logQuery, groupBy: ['@group'], limit: 1, step: MINUTE, maxBuckets: 3, measure: { agg: 'sum', field: '@v' } });
    expect(coarse.step).toBe(2 * MINUTE);
    expect(coarse.series).toEqual(expectedSeries(samples, true, 2 * MINUTE, 1, '(none)', (list) => expectedLogs('sum', list), (s) => typeof s.value === 'number', 0));
    const missing = await aggregateLogs(fresh(), { ...range, query: logQuery, groupBy: ['@group'], limit: 100 });
    expect(missing.series.find((s) => s.group['@group'] === '(none)')?.value).toBe(1);
    const tuple = await aggregateLogs(fresh(), { ...range, query: logQuery, groupBy: ['@group', '@missing'], limit: 100 });
    expect(tuple.series.every((s) => s.group['@missing'] === '(none)')).toBe(true);
    expect((await aggregateLogs(fresh(), { ...range, query: 'service:chart-no-logs', groupBy: ['@group'], step: MINUTE })).series).toEqual([]);
    const empty = await aggregateLogs(fresh(), { ...range, query: 'service:chart-no-logs', step: MINUTE, measure: { agg: 'avg', field: '@v' } });
    expect(empty.series[0]!.points.every(([, v]) => v === null)).toBe(true);
    expect(empty.total).toBeNull();
  });

  it('uses one raw span scan and preserves weighted totals, unweighted percentiles, missing groups and limits', async () => {
    const measures: AggregateFn[] = ['count', 'error_rate', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99'];
    for (const agg of measures) {
      for (const group of [false, true]) {
        for (const step of [undefined, MINUTE]) {
          const ctx = fresh();
          const spy = vi.spyOn(ctx.db, 'execute');
          try {
            const result = await aggregateSpans(ctx, { ...range, query: spanQuery, source: 'spans', measure: { agg, field: '@v' }, ...(group ? { groupBy: ['@group'], limit: 3 } : {}), ...(step ? { step } : {}) });
            expect(result).toEqual({ source: 'spans', series: expectedSeries(samples, group, step ?? null, 3, 'N/A', (list) => expectedSpans(agg, list), () => true, fill(agg)) });
            expect(scanCount(spy, 'spans')).toBe(1);
          } finally { spy.mockRestore(); }
        }
      }
    }
    const ctx = fresh();
    const spy = vi.spyOn(ctx.db, 'execute');
    try {
      const result = await aggregateSpans(ctx, { ...range, query: spanQuery, entryOnly: true, source: 'metrics', groupBy: ['version'], step: MINUTE, measure: { agg: 'avg' } });
      expect(result.source).toBe('metrics');
      expect(result.series).toHaveLength(5);
      expect(scanCount(spy, 'apm_stats')).toBe(1);
    } finally { spy.mockRestore(); }
    expect((await aggregateSpans(fresh(), { ...range, query: 'service:chart-no-spans', groupBy: ['@group'], step: MINUTE, source: 'spans' })).series).toEqual([]);
    const empty = await aggregateSpans(fresh(), { ...range, query: 'service:chart-no-spans', step: MINUTE, source: 'spans' });
    expect(empty.series[0]!.points.every(([, v]) => v === 0)).toBe(true);
    expect(empty.series[0]!.value).toBe(0);
    const tuple = await aggregateSpans(fresh(), { ...range, query: spanQuery, groupBy: ['@group', '@missing'], limit: 100, source: 'spans' });
    expect(tuple.series.every((s) => s.group['@missing'] === 'N/A')).toBe(true);
  });

  it('keeps monitor ranges exact and bypasses chart sharing', async () => {
    const ctx = session.opsvorn.ctx;
    const service = 'chart-fresh';
    await writeLogs(ctx, [1000, 2000, 61_000].map((offset) => ({ timestamp: base + offset, service, message: 'exact', status: 'info', attributes: {}, tags: {} })));
    const spy = vi.spyOn(ctx.db, 'execute');
    try {
      const opts = { from: base + 1500, to: base + 60_500, query: `service:${service}`, step: 10_000, fresh: true };
      expect((await aggregateLogs(ctx, opts)).total).toBe(1);
      expect((await aggregateLogs(ctx, opts)).total).toBe(1);
      expect(scanCount(spy, 'logs')).toBe(2);
      setTelemetryQueryOverride(async (_ctx, _q, range) => {
        expect(range).toMatchObject({ from: opts.from, to: opts.to, fresh: true });
        return { series: [], warnings: [] };
      });
      await runTelemetryQuery(ctx, { source: 'logs', query: opts.query }, opts);
    } finally { spy.mockRestore(); setTelemetryQueryOverride(null); }
  });

  it('keeps caller top-list timestamps while sharing rounded log and span queries', async () => {
    const ctx = fresh();
    const spy = vi.spyOn(ctx.db, 'execute');
    try {
      const first = { from: base + 100, to: base + 6 * MINUTE + 100 };
      const second = { from: base + 900, to: base + 6 * MINUTE + 900 };
      const [a, b] = await Promise.all([
        aggregateLogs(ctx, { ...first, query: logQuery }),
        aggregateLogs(ctx, { ...second, query: logQuery }),
      ]);
      expect(a.series[0]!.points).toEqual([[first.from, 8]]);
      expect(b.series[0]!.points).toEqual([[second.from, 8]]);
      expect(scanCount(spy, 'logs')).toBe(1);
      const [c, d] = await Promise.all([
        aggregateSpans(ctx, { ...first, query: spanQuery, source: 'spans' }),
        aggregateSpans(ctx, { ...second, query: spanQuery, source: 'spans' }),
      ]);
      expect(c.series[0]!.points).toEqual([[first.from, 13]]);
      expect(d.series[0]!.points).toEqual([[second.from, 13]]);
      expect(scanCount(spy, 'spans')).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it('shares identical work across viewers and rounded ranges without leaking results or workspace scope', async () => {
    const viewer1 = await session.addUser('chart-viewer-one', 'viewer');
    const viewer2 = await session.addUser('chart-viewer-two', 'viewer');
    const ctx = session.opsvorn.ctx;
    const spy = vi.spyOn(ctx.db, 'execute');
    try {
      const first = { from: base + 100, to: base + 6 * MINUTE + 100, step: MINUTE, groupBy: ['@group'], query: logQuery };
      const second = { ...first, from: base + 900, to: base + 6 * MINUTE + 900 };
      const [a, b] = await Promise.all([
        session.call('POST', '/logs/aggregate', { cookie: viewer1.cookie, body: first }),
        session.call('POST', '/logs/aggregate', { cookie: viewer2.cookie, body: second }),
      ]);
      expect(a.statusCode).toBe(200);
      expect(b.statusCode).toBe(200);
      expect(a.json()).toEqual(b.json());
      expect(scanCount(spy, 'logs')).toBe(1);
      const again = await session.call('POST', '/logs/aggregate', { cookie: viewer2.cookie, body: first });
      expect(again.json()).toEqual(a.json());
      expect(scanCount(spy, 'logs')).toBe(1);

      const firstSpan = { ...first, query: spanQuery, source: 'spans' };
      const [c, d] = await Promise.all([
        session.call('POST', '/apm/spans/aggregate', { cookie: viewer1.cookie, body: firstSpan }),
        session.call('POST', '/apm/spans/aggregate', { cookie: viewer2.cookie, body: { ...firstSpan, from: second.from, to: second.to } }),
      ]);
      expect(c.statusCode).toBe(200);
      expect(d.statusCode).toBe(200);
      expect(c.json()).toEqual(d.json());
      expect(scanCount(spy, 'spans')).toBe(1);

      const value = await aggregateLogs(ctx, { ...range, query: 'service:chart-logs', groupBy: ['@group'] });
      value.series[0]!.group['@group'] = 'mutated';
      value.series[0]!.points[0]![1] = 999;
      const clean = await aggregateLogs({ ...ctx, db: ctx.db }, { ...range, query: 'service:chart-logs', groupBy: ['@group'] });
      expect(clean.series[0]!.group['@group']).not.toBe('mutated');
      expect(clean.series[0]!.points[0]![1]).not.toBe(999);
    } finally { spy.mockRestore(); }

    const clone = { ...ctx, db: ctx.db };
    const other = { ...ctx, bus: new Bus() };
    const org = { ...ctx, config: { ...ctx.config, organization: { slug: 'different', createdAt: new Date().toISOString() } } };
    expect(chartScope(clone)).toBe(chartScope(ctx));
    expect(chartScope(other)).not.toBe(chartScope(ctx));
    expect(chartScope(org)).not.toBe(chartScope(ctx));
    const run = vi.fn(async () => ({ n: 1 }));
    await Promise.all([shareChartQuery(ctx, 'scope-test', [], run), shareChartQuery(other, 'scope-test', [], run), shareChartQuery(org, 'scope-test', [], run)]);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('bounds cached work by TTL, LRU entries, bytes and in-flight entries, and never caches failures', async () => {
    expect([CHART_CACHE_TTL_MS, CHART_CACHE_MAX_ENTRIES, CHART_CACHE_MAX_BYTES, CHART_CACHE_MAX_ENTRY_BYTES, CHART_CACHE_MAX_INFLIGHT]).toEqual([12_000, 128, 8 * 1024 * 1024, 2 * 1024 * 1024, 64]);
    expect(chartRange(10_001, 20_001)).toEqual({ from: 10_000, to: 30_000 });
    expect(chartRange(10_000, 20_000)).toEqual({ from: 10_000, to: 20_000 });
    expect(() => chartRange(10_000, 10_000)).toThrow(/after/);
    let now = 0;
    const cache = new ChartQueryCache({ now: () => now, ttl: 12_000, entries: 2, bytes: 800, entryBytes: 400, inFlight: 2 });
    const run = vi.fn(async () => ({ value: 1 }));
    const a = await cache.get('a', run);
    a.value = 99;
    expect(await cache.get('a', run)).toEqual({ value: 1 });
    await cache.get('b', run);
    await cache.get('a', run);
    await cache.get('c', run);
    await cache.get('b', run);
    expect(run).toHaveBeenCalledTimes(4);
    now = 12_000;
    await cache.get('b', run);
    expect(run).toHaveBeenCalledTimes(5);

    const oversized = vi.fn(async () => 'x'.repeat(500));
    await cache.get('large', oversized);
    await cache.get('large', oversized);
    expect(oversized).toHaveBeenCalledTimes(2);
    const failure = vi.fn(async () => { throw new Error('failed'); });
    await expect(cache.get('bad', failure)).rejects.toThrow('failed');
    await expect(cache.get('bad', failure)).rejects.toThrow('failed');
    expect(failure).toHaveBeenCalledTimes(2);

    const follower = new ChartQueryCache();
    const first = new AbortController();
    const second = new AbortController();
    let releaseValue!: (value: number) => void;
    let internal: AbortSignal | undefined;
    const work = vi.fn((signal: AbortSignal) => { internal = signal; return new Promise<number>((resolve) => { releaseValue = resolve; }); });
    const initiator = follower.get('aborted', work, first.signal);
    const survivor = follower.get('aborted', work, second.signal);
    await Promise.resolve();
    const failed = expect(initiator).rejects.toMatchObject({ statusCode: 499 });
    first.abort();
    await failed;
    expect(internal?.aborted).toBe(false);
    releaseValue(7);
    expect(await survivor).toBe(7);
    expect(work).toHaveBeenCalledTimes(1);
    const left = new AbortController(), right = new AbortController();
    let finish!: (value: number) => void;
    const never = vi.fn((signal: AbortSignal) => { internal = signal; return new Promise<number>((resolve) => { finish = resolve; }); });
    const pLeft = follower.get('all-left', never, left.signal);
    const pRight = follower.get('all-left', never, right.signal);
    await Promise.resolve();
    const pa = expect(pLeft).rejects.toMatchObject({ statusCode: 499 });
    const pb = expect(pRight).rejects.toMatchObject({ statusCode: 499 });
    left.abort(); right.abort();
    await Promise.all([pa, pb]);
    expect(internal?.aborted).toBe(true);
    expect(await follower.get('all-left', async () => 8)).toBe(8);
    finish(9);
    expect(await follower.get('all-left', async () => 10)).toBe(8);

    const firstViewer = new AbortController();
    let sharedSignal: AbortSignal | undefined;
    let complete!: () => void;
    const firstShared = withDbLane('interactive', true, () => shareChartQuery(session.opsvorn.ctx, 'viewer-signal', [], async () => {
      sharedSignal = dbScope()?.signal;
      await new Promise<void>((resolve) => { complete = resolve; });
      return 1;
    }), firstViewer.signal);
    const joined = shareChartQuery(session.opsvorn.ctx, 'viewer-signal', [], async () => 2);
    await vi.waitFor(() => expect(sharedSignal).toBeDefined());
    firstViewer.abort();
    await expect(firstShared).rejects.toMatchObject({ statusCode: 499 });
    expect(sharedSignal?.aborted).toBe(false);
    complete();
    expect(await joined).toBe(1);

    const busy = new ChartQueryCache({ inFlight: 1 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = vi.fn(async () => { await gate; return 1; });
    const p = busy.get('same', waiting);
    const shared = busy.get('same', waiting);
    await Promise.resolve();
    const bypass = vi.fn(async () => 2);
    expect(await busy.get('different', bypass)).toBe(2);
    release();
    expect(await Promise.all([p, shared])).toEqual([1, 1]);
    expect(waiting).toHaveBeenCalledTimes(1);
  });
});
