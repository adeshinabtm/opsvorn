import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { runMetricQuery } from '../src/telemetry/metrics/query';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';

// Performance budget: a 24-hour query over 200 series must answer in well under a second on the
// embedded database. The assertion is generous (CI machines vary); the timings are logged.
let opsvorn: Opsvorn;
const MIN = 60_000;
const DAY = 86_400_000;
const HOSTS = 200;
const to = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN;
const from = to - DAY;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
  const started = performance.now();
  let batch: MetricSampleInput[] = [];
  for (let t = from; t < to; t += 5 * MIN) {
    const hour = new Date(t).getUTCHours();
    for (let h = 0; h < HOSTS; h++) {
      const tags = { env: h % 4 === 0 ? 'staging' : 'prod', service: `svc-${h % 10}`, region: h % 2 ? 'us-east-1' : 'eu-west-1' };
      const value = 30 + 20 * Math.sin(((hour + h / 10) / 24) * 2 * Math.PI) + (h % 7);
      batch.push({ name: 'perf.cpu', kind: 'gauge', timestamp: t, value, tags, host: `host-${h}`, unit: 'percent' });
    }
    if (batch.length >= 10_000) {
      await ingestMetrics(opsvorn.ctx, batch, { maxPastMs: DAY + 10 * MIN });
      batch = [];
    }
  }
  if (batch.length) await ingestMetrics(opsvorn.ctx, batch, { maxPastMs: DAY + 10 * MIN });
  let windows = 0;
  for (;;) {
    const run = await computeMetricRollups(opsvorn.ctx, { maxWindows: 500 });
    windows += run.windows;
    if (run.windows === 0) break;
  }
  console.log(`[metrics-perf] seeded ${HOSTS} series × 288 points and ${windows} rollup windows in ${Math.round(performance.now() - started)} ms`);
}, 120_000);

afterAll(async () => {
  await opsvorn?.close();
});

async function timed(query: string, extra: { step?: number; maxSeries?: number; from?: number } = {}) {
  const cold = performance.now();
  await runMetricQuery(opsvorn.ctx, { query, from, to, ...extra }); // warm-up (plans, caches)
  const started = performance.now();
  const res = await runMetricQuery(opsvorn.ctx, { query, from, to, ...extra });
  const ms = performance.now() - started;
  const coldMs = Math.round(started - cold);
  console.log(`[metrics-perf] ${query} (${res.series.length} series, step ${res.step / 1000}s, ${res.resolution}) ${Math.round(ms)} ms (cold ${coldMs} ms)`);
  return { res, ms };
}

describe('metric query performance', () => {
  it('answers a 24-hour query over 200 series quickly', async () => {
    const byHost = await timed('avg:perf.cpu{*} by {host}', { maxSeries: 200 });
    expect(byHost.res.series).toHaveLength(200);
    expect(byHost.res.step).toBe(5 * MIN);
    expect(byHost.res.series[0]!.points).toHaveLength(288);
    expect(byHost.ms).toBeLessThan(3000);

    const total = await timed('avg:perf.cpu{env:prod} by {region}');
    expect(total.res.series).toHaveLength(2);
    expect(total.ms).toBeLessThan(3000);

    const formula = await timed('top10(max:perf.cpu{*} by {service}) / avg:perf.cpu{*}');
    expect(formula.res.series).toHaveLength(10);
    expect(formula.ms).toBeLessThan(3000);
  });

  it('answers raw-resolution queries over the last hours', async () => {
    const raw = await timed('avg:perf.cpu{*} by {host}', { from: to - 6 * 3_600_000, step: MIN, maxSeries: 200 });
    expect(raw.res.resolution).toBe('raw');
    expect(raw.res.series).toHaveLength(200);
    expect(raw.ms).toBeLessThan(3000);
  });
});
