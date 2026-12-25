// One detection run over a realistic estate stays fast: 30 services × 3 endpoints with 2.5 hours of
// history, logs for every service and a few anomalies that go through root cause analysis.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeLogs } from '../src/telemetry/logs/store';
import type { LogInput } from '../src/telemetry/types';
import { runDetection } from '../src/telemetry/insights/engine';
import { bootApm, type Session } from './apm-fixtures';
import { MIN, writeTraffic } from './insights-fixtures';

const SERVICES = 30;
const ROUTES = ['/api/items', '/api/items/:id', '/api/health'];

describe('detection performance', () => {
  let s: Session;
  const T = Math.floor((Date.now() - 2 * MIN) / (2 * MIN)) * 2 * MIN + 30_000;
  const FROM = T - 150 * MIN;
  const KEEP_FROM = T - 30 * MIN;
  const spiking = (i: number) => i % 10 === 0;
  const spike = (t: number) => t >= T - 9 * MIN;
  let spans = 0;

  beforeAll(async () => {
    s = await bootApm();
    const ctx = s.opsvorn.ctx;
    for (let i = 0; i < SERVICES; i++) {
      const service = `svc-${String(i).padStart(2, '0')}`;
      for (const [j, route] of ROUTES.entries()) {
        const base = { service, route, perMinute: 4, seed: i * 10 + j, errorRate: (t: number) => (spiking(i) && j === 0 && spike(t) ? 0.4 : 0.01) };
        spans += await writeTraffic(ctx, { ...base, from: FROM, to: KEEP_FROM, weight: 10 });
        spans += await writeTraffic(ctx, { ...base, from: KEEP_FROM, to: T, weight: 10, keep: spiking(i) });
      }
      const logs: LogInput[] = [];
      for (let t = FROM; t < T; t += 30_000) {
        const error = spiking(i) && spike(t);
        logs.push({
          timestamp: t,
          status: error ? 'error' : 'info',
          message: error ? `Payment declined for order ${t % 9973}: provider timeout` : `Served request in ${t % 97} ms`,
          service,
          host: `${service}-pod-1`,
          source: 'app',
          env: 'prod',
          attributes: {},
          tags: {},
          traceId: null,
          spanId: null,
        });
      }
      await writeLogs(ctx, logs);
    }
  }, 600_000);

  afterAll(async () => {
    await s?.opsvorn.close();
  });

  it('runs one detection pass in a few seconds', async () => {
    // Warm up the query plans once (the first run also writes the opened insights).
    await runDetection(s.opsvorn.ctx, { now: T - 2 * MIN, page: false });
    const t0 = performance.now();
    const stats = await runDetection(s.opsvorn.ctx, { now: T, page: false });
    const took = performance.now() - t0;
    console.log(`detection over ${SERVICES} services (${spans} spans written): ${Math.round(took)} ms`, JSON.stringify(stats));
    expect(stats.errors).toEqual([]);
    expect(stats.services).toBeGreaterThanOrEqual(SERVICES);
    // The spiking services are found, the steady ones are not.
    // Steady services whose sampled (weight 10) errors arrive in bursts must stay quiet.
    const feed = await s.ok<{ stories: Array<{ lead: { service: string } }> }>('GET', `/insights?from=${T - 60 * MIN}&to=${T + MIN}`);
    expect([...new Set(feed.stories.map((c) => c.lead.service))].sort()).toEqual(['svc-00', 'svc-10', 'svc-20']);
    expect(took).toBeLessThan(5000);
  });
});
