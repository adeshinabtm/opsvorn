import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { metricMetadata, metricPoints, metricRollupQueue, metricRollups, metricSeries } from '../src/db/schema';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { applyMetricRetention, computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { sketchQuantiles } from '../src/telemetry/metrics/sketch';
import { ingestMetrics, normalizeMetricName, resetMetricCaches, seriesHash, writeMetrics } from '../src/telemetry/metrics/store';
import type { MetricSample } from '../src/telemetry/types';

let opsvorn: Opsvorn;
const MIN = 60_000;
const DAY = 86_400_000;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
});

afterAll(async () => {
  await opsvorn?.close();
});

beforeEach(async () => {
  const db = opsvorn.ctx.db;
  await db.delete(metricSeries);
  await db.delete(metricMetadata);
  await db.delete(metricRollupQueue);
  resetMetricCaches(opsvorn.ctx);
});

/** A timestamp aligned to the start of a 5-minute window, a little in the past. */
function windowStart(minutesAgo = 20) {
  return Math.floor((Date.now() - minutesAgo * MIN) / 300_000) * 300_000;
}

function gauge(name: string, value: number, timestamp: number, tags: Record<string, string> = {}, extra: Partial<MetricSample> = {}): MetricSample {
  return { name, kind: 'gauge', value, timestamp, tags, ...extra };
}

async function pointsOf(name: string) {
  return opsvorn.ctx.db
    .select({ ts: metricPoints.ts, count: metricPoints.count, sum: metricPoints.sum, min: metricPoints.min, max: metricPoints.max, last: metricPoints.last, bins: metricPoints.bins, tags: metricSeries.tags })
    .from(metricPoints)
    .innerJoin(metricSeries, eq(metricSeries.id, metricPoints.seriesId))
    .where(eq(metricSeries.name, name))
    .orderBy(asc(metricPoints.ts));
}

describe('series identity', () => {
  it('maps the same tag set in any order to one series and stores the host as a tag and a column', async () => {
    const t = windowStart();
    const r1 = await writeMetrics(opsvorn.ctx, [gauge('system.cpu.user', 10, t, { env: 'prod', service: 'web' }, { host: 'web-1' })]);
    const r2 = await writeMetrics(opsvorn.ctx, [gauge('system.cpu.user', 20, t + 20_000, { service: 'web', host: 'web-1', env: 'prod' })]);
    resetMetricCaches(opsvorn.ctx); // resolve through the database, not the cache
    await writeMetrics(opsvorn.ctx, [gauge('system.cpu.user', 30, t + 40_000, { host: 'web-1', env: 'prod', service: 'web' })]);
    await writeMetrics(opsvorn.ctx, [gauge('system.cpu.user', 5, t, { env: 'staging', service: 'web' }, { host: 'web-1' })]);
    expect(r1).toEqual({ accepted: 1, rejected: 0 });
    expect(r2).toEqual({ accepted: 1, rejected: 0 });

    const series = await opsvorn.ctx.db.select().from(metricSeries).orderBy(asc(metricSeries.id));
    expect(series).toHaveLength(2);
    expect(series[0]!.host).toBe('web-1');
    expect(series[0]!.tags).toEqual({ env: 'prod', host: 'web-1', service: 'web' });
    expect(series[0]!.hash).toBe(seriesHash('system.cpu.user', { service: 'web', env: 'prod', host: 'web-1' }));
    expect((await pointsOf('system.cpu.user')).filter((p) => p.tags.env === 'prod')).toHaveLength(3);
  });

  it('normalizes metric names and tag keys', async () => {
    expect(normalizeMetricName(' http-requests/total ')).toBe('http_requests_total');
    expect(normalizeMetricName('a..b.')).toBe('a.b');
    expect(normalizeMetricName('1abc')).toBeNull();
    expect(normalizeMetricName('')).toBeNull();
    const t = windowStart();
    await writeMetrics(opsvorn.ctx, [gauge('app-latency', 1, t, { 'region name': 'eu west', empty: null as unknown as string })]);
    const [s] = await opsvorn.ctx.db.select().from(metricSeries);
    expect(s!.name).toBe('app_latency');
    expect(s!.tags).toEqual({ region_name: 'eu west', empty: '' });
  });
});

describe('points', () => {
  it('merges samples into 10-second buckets within and across batches', async () => {
    const t = windowStart();
    await writeMetrics(opsvorn.ctx, [
      gauge('queue.depth', 4, t + 1000),
      gauge('queue.depth', 8, t + 9000),
      gauge('queue.depth', 2, t + 5000), // older than the previous sample: not the bucket's last
      gauge('queue.depth', 100, t + 10_000), // next bucket
    ]);
    await writeMetrics(opsvorn.ctx, [gauge('queue.depth', 1, t + 3000)]);
    const pts = await pointsOf('queue.depth');
    expect(pts).toHaveLength(2);
    expect(pts[0]).toMatchObject({ count: 4, sum: 15, min: 1, max: 8, last: 1 });
    expect(pts[0]!.ts.getTime()).toBe(t);
    expect(pts[1]).toMatchObject({ count: 1, sum: 100, min: 100, max: 100, last: 100 });
  });

  it('adds count deltas and keeps distribution summaries exact', async () => {
    const t = windowStart();
    await writeMetrics(opsvorn.ctx, [
      { name: 'http.server.requests', kind: 'count', value: 5, timestamp: t, tags: {} },
      { name: 'http.server.requests', kind: 'count', value: 7, timestamp: t + 2000, tags: {} },
      { name: 'http.server.duration', kind: 'distribution', value: 0, timestamp: t, tags: {}, summary: { count: 10, sum: 2.5, min: 0.1, max: 0.9 } },
      { name: 'http.server.duration', kind: 'distribution', value: 0, timestamp: t + 1000, tags: {}, summary: { count: 30, sum: 4.5, min: 0.05, max: 0.4 } },
      { name: 'http.server.duration', kind: 'distribution', value: 0, timestamp: t + 2000, tags: {}, summary: { count: 0, sum: 0, min: 0, max: 0 } },
    ]);
    const [requests] = await pointsOf('http.server.requests');
    expect(requests).toMatchObject({ count: 2, sum: 12, min: 5, max: 7, last: 7 });
    const [duration] = await pointsOf('http.server.duration');
    expect(duration).toMatchObject({ count: 40, sum: 7, min: 0.05, max: 0.9 });
    expect(duration!.sum / duration!.count).toBeCloseTo(0.175, 10);
    expect(duration!.bins).toBeNull();
  });

  it('builds sketches from observations and histograms and merges them on conflict', async () => {
    const t = windowStart();
    const first = Array.from({ length: 500 }, (_, i) => i + 1);
    const second = Array.from({ length: 500 }, (_, i) => i + 501);
    await ingestMetrics(opsvorn.ctx, [{ name: 'job.duration', kind: 'distribution', value: 0, timestamp: t, tags: {}, observations: first }]);
    await ingestMetrics(opsvorn.ctx, [{ name: 'job.duration', kind: 'distribution', value: 0, timestamp: t + 1000, tags: {}, observations: second }]);
    await ingestMetrics(opsvorn.ctx, [
      {
        name: 'rpc.latency',
        kind: 'distribution',
        value: 0,
        timestamp: t,
        tags: {},
        summary: { count: 100, sum: 2000, min: 1, max: 90 },
        histogram: { bounds: [10, 20, 50], counts: [50, 30, 20, 0] },
      },
    ]);
    const [job] = await pointsOf('job.duration');
    expect(job).toMatchObject({ count: 1000, sum: 500_500, min: 1, max: 1000 });
    const [p50, p99] = sketchQuantiles(job!.bins!, [0.5, 0.99], job!.min, job!.max);
    expect(Math.abs(p50! - 500) / 500).toBeLessThan(0.03);
    expect(Math.abs(p99! - 990) / 990).toBeLessThan(0.03);

    const [rpc] = await pointsOf('rpc.latency');
    expect(Object.values(rpc!.bins!).reduce((a, b) => a + b, 0)).toBe(100);
    const [median] = sketchQuantiles(rpc!.bins!, [0.5], rpc!.min, rpc!.max);
    expect(median).toBeGreaterThan(1);
    expect(median).toBeLessThanOrEqual(10.5);
  });

  it('rejects invalid samples with reasons and accepts the rest', async () => {
    const now = Date.now();
    const tooManyTags = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v']));
    const res = await writeMetrics(opsvorn.ctx, [
      gauge('ok.metric', 1, now),
      gauge('ok.metric', Number.NaN, now),
      gauge('9bad', 1, now),
      gauge('x'.repeat(201), 1, now),
      gauge('old.metric', 1, now - 2 * 3_600_000),
      gauge('future.metric', 1, now + 3_600_000),
      gauge('tags.metric', 1, now, tooManyTags),
      gauge('tags.metric', 1, now, { ['k'.repeat(101)]: 'v' }),
      { name: 'kind.metric', kind: 'histogram' as never, value: 1, timestamp: now, tags: {} },
      { name: 'dist.metric', kind: 'distribution', value: 0, timestamp: now, tags: {}, summary: { count: 2, sum: 1, min: 5, max: 1 } },
      null as unknown as MetricSample,
      'garbage' as unknown as MetricSample,
    ]);
    expect(res.accepted).toBe(1);
    expect(res.rejected).toBe(11);
    expect(res.errors!.length).toBeLessThanOrEqual(10);
    expect(res.errors).toEqual(
      expect.arrayContaining([
        'ok.metric: value must be a finite number',
        'old.metric: timestamp is too old',
        'future.metric: timestamp is too far in the future',
        'tags.metric: more than 50 tags',
        'kind.metric: unknown metric kind "histogram"',
        'dist.metric: summary min is greater than max',
      ]),
    );
    expect(await writeMetrics(opsvorn.ctx, [])).toEqual({ accepted: 0, rejected: 0 });
    expect(await writeMetrics(opsvorn.ctx, null as unknown as MetricSample[])).toEqual({ accepted: 0, rejected: 0 });
  });

  it('records metadata: the first type wins, unit and description fill when empty', async () => {
    const t = windowStart();
    await writeMetrics(opsvorn.ctx, [{ name: 'mem.used', kind: 'gauge', value: 1, timestamp: t, tags: {} }]);
    await writeMetrics(opsvorn.ctx, [{ name: 'mem.used', kind: 'count', value: 1, timestamp: t, tags: {}, unit: 'byte' }]);
    await writeMetrics(opsvorn.ctx, [{ name: 'mem.used', kind: 'gauge', value: 1, timestamp: t, tags: {}, unit: 'kibibyte', description: 'Used memory' }]);
    const [m] = await opsvorn.ctx.db.select().from(metricMetadata).where(eq(metricMetadata.name, 'mem.used'));
    expect(m).toMatchObject({ type: 'gauge', unit: 'byte', description: 'Used memory' });
  });
});

describe('rollups and retention', () => {
  it('computes 5-minute rollups idempotently and folds in late points', async () => {
    const t = windowStart(30);
    const samples: MetricSample[] = [];
    for (let i = 0; i < 30; i++) samples.push(gauge('load.1', i, t + i * 10_000, { host: 'a' }));
    samples.push({ name: 'lat', kind: 'distribution', value: 0, timestamp: t, tags: {}, observations: [1, 2, 3] } as MetricSample);
    samples.push({ name: 'lat', kind: 'distribution', value: 0, timestamp: t + 20_000, tags: {}, observations: [4, 5] } as MetricSample);
    await ingestMetrics(opsvorn.ctx, samples);
    expect((await computeMetricRollups(opsvorn.ctx)).windows).toBe(1);
    const read = () => opsvorn.ctx.db.select().from(metricRollups).orderBy(asc(metricRollups.seriesId));
    const first = await read();
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({ count: 30, sum: 435, min: 0, max: 29, last: 29 });
    expect(first[0]!.ts.getTime()).toBe(t);
    expect(first[1]).toMatchObject({ count: 5, sum: 15, min: 1, max: 5 });
    expect(Object.values(first[1]!.bins!).reduce((a, b) => a + b, 0)).toBe(5);

    // nothing queued: a second run is a no-op; recomputing the same window gives the same rows
    expect((await computeMetricRollups(opsvorn.ctx)).windows).toBe(0);
    await opsvorn.ctx.db.insert(metricRollupQueue).values({ bucket: new Date(t) });
    await computeMetricRollups(opsvorn.ctx);
    expect(await read()).toEqual(first);

    // a late point re-queues the window
    await ingestMetrics(opsvorn.ctx, [gauge('load.1', 100, t + 295_000, { host: 'a' })]);
    expect((await computeMetricRollups(opsvorn.ctx)).windows).toBe(1);
    const after = await read();
    expect(after[0]).toMatchObject({ count: 31, sum: 535, max: 100, last: 100 });
    expect(await opsvorn.ctx.db.select().from(metricRollupQueue)).toHaveLength(0);
  });

  it('deletes expired points, rollups and idle series', async () => {
    await setTelemetryRetention(opsvorn.ctx, { metricsRawDays: 1, metricsRollupDays: 3 });
    try {
      const now = Date.now();
      const past = { maxPastMs: 10 * DAY };
      // a series that stopped reporting 5 days ago
      await ingestMetrics(opsvorn.ctx, [gauge('gone.metric', 1, now - 5 * DAY)], { ...past, now: now - 5 * DAY });
      // an active series with points 2 days ago and now
      await ingestMetrics(opsvorn.ctx, [gauge('live.metric', 1, now - 2 * DAY), gauge('live.metric', 2, now - MIN)], past);
      await computeMetricRollups(opsvorn.ctx, { maxWindows: 100 });
      expect(await opsvorn.ctx.db.select().from(metricRollups)).toHaveLength(3);

      const run = await applyMetricRetention(opsvorn.ctx, { now });
      expect(run).toEqual({ points: 2, rollups: 1, series: 1 });
      const series = await opsvorn.ctx.db.select().from(metricSeries);
      expect(series.map((s) => s.name)).toEqual(['live.metric']);
      const pts = await pointsOf('live.metric');
      expect(pts).toHaveLength(1);
      expect(await opsvorn.ctx.db.select().from(metricRollups)).toHaveLength(2);
    } finally {
      await setTelemetryRetention(opsvorn.ctx, { metricsRawDays: 3, metricsRollupDays: 90 });
    }
  });
});
