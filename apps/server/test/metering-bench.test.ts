// Micro-benchmark of the metering write hook, skipped unless OPSVORN_BENCH=1 (timings are logged):
//   cd apps/server && OPSVORN_BENCH=1 pnpm exec vitest run test/metering-bench.test.ts
// writeMetrics throughput on 10k-point batches with and without metering rules, and the hook's own
// CPU cost per 10k samples. The assertions are generous: machines vary.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { meterMetricWrite, setWriteRules, withIngestKey } from '../src/telemetry/metering/hooks';
import { writeMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';

const POINTS = 10_000;
const ROUNDS = 5;
let opsvorn: Opsvorn;

function batch(round: number, metric: string): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  const base = Date.now() - 50 * 60_000 + round * 60_000;
  for (let i = 0; i < POINTS; i++) {
    const series = i % 2000;
    out.push({
      name: metric,
      kind: i % 3 === 0 ? 'count' : 'gauge',
      timestamp: base + Math.floor(i / 2000) * 10_000,
      value: i % 97,
      tags: { service: `svc-${series % 20}`, env: series % 4 ? 'prod' : 'staging', endpoint: `/api/${series % 50}`, user_id: `u-${series}` },
      host: `host-${series % 100}`,
    });
  }
  return out;
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

async function throughput(label: string, metric: string, wrap: (fn: () => Promise<unknown>) => Promise<unknown>) {
  await wrap(() => writeMetrics(opsvorn.ctx, batch(0, metric))); // warm-up
  const times: number[] = [];
  for (let r = 1; r <= ROUNDS; r++) {
    const b = batch(r, metric);
    const t0 = performance.now();
    await wrap(() => writeMetrics(opsvorn.ctx, b));
    times.push(performance.now() - t0);
  }
  const ms = median(times);
  console.log(`[metering-bench] writeMetrics ${POINTS} points, ${label}: median ${ms.toFixed(1)} ms (${Math.round((POINTS / ms) * 1000).toLocaleString('en-US')} points/s) over ${ROUNDS} rounds [${times.map((t) => t.toFixed(0)).join(', ')}]`);
  return ms;
}

beforeAll(async () => {
  if (!process.env.OPSVORN_BENCH) return;
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, engine: false, logLevel: 'error' });
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

describe.skipIf(!process.env.OPSVORN_BENCH)('metering write hook benchmark', () => {
  it('measures writeMetrics throughput with and without rules', async () => {
    const plain = await throughput('no metering rules', 'bench.plain', (fn) => fn());
    setWriteRules(
      opsvorn.ctx.db,
      [{ metric: 'bench.rules', mode: 'allow', tags: ['service', 'env', 'endpoint'], percentiles: true }],
      [{ id: '00000000-0000-4000-8000-000000000001', scope: 'key', target: '*', maxSeries: 100_000, policy: 'drop' }],
    );
    const ruled = await throughput('allowlist + default key cap', 'bench.rules', (fn) => withIngestKey('bench-key', fn));
    setWriteRules(opsvorn.ctx.db, [], []);
    expect(plain).toBeGreaterThan(0);
    expect(ruled).toBeGreaterThan(0);
  }, 120_000);

  it('measures the hook CPU cost per 10k samples', () => {
    const fake = { db: {} };
    const b = batch(1, 'bench.cpu');
    const time = (label: string) => {
      for (let i = 0; i < 20; i++) meterMetricWrite(fake, b);
      const t0 = performance.now();
      const n = 200;
      for (let i = 0; i < n; i++) meterMetricWrite(fake, b);
      const us = ((performance.now() - t0) / n) * 1000;
      console.log(`[metering-bench] meterMetricWrite ${POINTS} samples, ${label}: ${us.toFixed(1)} µs per batch`);
      return us;
    };
    const none = time('no rules');
    setWriteRules(fake.db, [{ metric: 'bench.cpu', mode: 'allow', tags: ['service', 'env', 'endpoint'], percentiles: true }], []);
    const allow = time('allowlist');
    setWriteRules(
      fake.db,
      [{ metric: 'bench.cpu', mode: 'allow', tags: ['service', 'env', 'endpoint'], percentiles: true }],
      [{ id: '00000000-0000-4000-8000-000000000002', scope: 'metric', target: 'bench.cpu', maxSeries: 100_000, policy: 'drop' }],
    );
    const capped = time('allowlist + metric cap');
    expect(none).toBeLessThan(5_000);
    expect(allow).toBeLessThan(50_000);
    expect(capped).toBeLessThan(100_000);
  });
});
