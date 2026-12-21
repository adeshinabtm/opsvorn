// Cross-pillar integration: payloads accepted by the intake endpoints land in the real stores and
// come back through the unified telemetry query API that dashboards and monitors use.
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootIntake, type Harness, type Json, pb } from './intake-helpers';

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h.close();
});

const MIN = 60_000;

/** Queries the unified telemetry API for the last 15 minutes and returns the first query's series. */
async function querySeries(query: string, source = 'metrics'): Promise<Array<{ group: Record<string, string>; points: Array<[number, number | null]> }>> {
  const to = Date.now() + MIN;
  const res = await h.api<Json>('POST', '/telemetry/query', {
    queries: [{ name: 'a', source, query }],
    from: to - 16 * MIN,
    to,
    step: 60,
  });
  return res.series;
}

const values = (points: Array<[number, number | null]>) => points.map(([, v]) => v).filter((v): v is number => v !== null);

describe('intake to stores to query', () => {
  it('stores Datadog v2 series with host resources and tags', async () => {
    const now = Math.floor(Date.now() / 1000);
    const res = await h.send('POST', '/api/v2/series', {
      series: [
        { metric: 'e2e.dd.temperature', type: 3, points: [{ timestamp: now - 30, value: 40 }, { timestamp: now - 20, value: 44 }], resources: [{ type: 'host', name: 'web-1' }], tags: ['env:prod'] },
        { metric: 'e2e.dd.temperature', type: 3, points: [{ timestamp: now - 30, value: 10 }], resources: [{ type: 'host', name: 'web-2' }], tags: ['env:staging'] },
      ],
    });
    expect(res.statusCode).toBeLessThan(300);

    const series = await querySeries('avg:e2e.dd.temperature{env:prod} by {host}');
    expect(series).toHaveLength(1);
    expect(series[0]!.group).toEqual({ host: 'web-1' });
    expect(Math.max(...values(series[0]!.points))).toBeGreaterThanOrEqual(40);
  });

  it('stores OTLP/JSON delta sums with resource attributes', async () => {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const res = await h.send(
      'POST',
      '/v1/metrics',
      JSON.stringify({
        resourceMetrics: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: { stringValue: 'checkout' } },
                { key: 'host.name', value: { stringValue: 'api-7' } },
              ],
            },
            scopeMetrics: [
              {
                scope: { name: 'e2e' },
                metrics: [
                  {
                    name: 'e2e.otlp.requests',
                    sum: {
                      aggregationTemporality: 1,
                      isMonotonic: true,
                      dataPoints: [
                        { asInt: '5', startTimeUnixNano: String(nowNs - 10_000_000_000n), timeUnixNano: String(nowNs), attributes: [{ key: 'route', value: { stringValue: '/cart' } }] },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
      { headers: { 'content-type': 'application/json' } },
    );
    expect(res.statusCode).toBe(200);

    const series = await querySeries('sum:e2e.otlp.requests{route:/cart} by {host}.as_count()');
    expect(series).toHaveLength(1);
    expect(series[0]!.group).toEqual({ host: 'api-7' });
    expect(values(series[0]!.points).reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('answers percentile queries on OTLP explicit and exponential histograms', async () => {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const window = { startTimeUnixNano: String(nowNs - 10_000_000_000n), timeUnixNano: String(nowNs) };
    const metric = (name: string, data: Json) => ({
      resourceMetrics: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'e2e-hist' } }] },
          scopeMetrics: [{ scope: { name: 'e2e' }, metrics: [{ name, unit: 'ms', ...data }] }],
        },
      ],
    });
    const send = (body: Json) => h.send('POST', '/v1/metrics', JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

    // 100 requests: 80 in (100, 250], 10 in (250, 500], 5 in (500, 1000], 3 in (1000, 2500], 2 above
    const explicit = await send(
      metric('e2e.otlp.latency', {
        histogram: {
          aggregationTemporality: 1,
          dataPoints: [{ ...window, count: '100', sum: 30_000, min: 120, max: 4000, explicitBounds: [100, 250, 500, 1000, 2500], bucketCounts: ['0', '80', '10', '5', '3', '2'] }],
        },
      }),
    );
    expect(explicit.statusCode).toBe(200);
    const [p50] = await querySeries('p50:e2e.otlp.latency{service:e2e-hist}');
    const [p95] = await querySeries('p95:e2e.otlp.latency{service:e2e-hist}');
    expect(Math.max(...values(p50!.points))).toBeGreaterThan(150);
    expect(Math.max(...values(p50!.points))).toBeLessThan(250);
    expect(Math.max(...values(p95!.points))).toBeGreaterThan(500);
    expect(Math.max(...values(p95!.points))).toBeLessThan(1000);

    // base-2 buckets: one zero, 10 in (64, 128], 5 in (256, 512]
    const exponential = await send(
      metric('e2e.otlp.exp_latency', {
        exponentialHistogram: {
          aggregationTemporality: 1,
          dataPoints: [{ ...window, count: '16', sum: 2900, min: 0, max: 500, scale: 0, zeroCount: '1', positive: { offset: 6, bucketCounts: ['10', '0', '5'] } }],
        },
      }),
    );
    expect(exponential.statusCode).toBe(200);
    const [e50] = await querySeries('p50:e2e.otlp.exp_latency{*}');
    const [e99] = await querySeries('p99:e2e.otlp.exp_latency{*}');
    expect(Math.max(...values(e50!.points))).toBeGreaterThan(64);
    expect(Math.max(...values(e50!.points))).toBeLessThanOrEqual(128);
    expect(Math.max(...values(e99!.points))).toBeGreaterThan(256);
    expect(Math.max(...values(e99!.points))).toBeLessThanOrEqual(500);
  });

  it('answers percentile queries on Datadog Agent sketches', async () => {
    // the Agent's DDSketch keys: round(ln v / ln γ) + bias, γ = 1 + 1/64, bias = 1 − floor(ln 1e-9 / ln γ)
    const lnGamma = Math.log1p(1 / 64);
    const key = (v: number) => Math.round(Math.log(v) / lnGamma) + 1 - Math.floor(Math.log(1e-9) / lnGamma);
    const sketch = pb.msg(
      1,
      pb.string(1, 'e2e.dd.latency'),
      pb.string(2, 'web-9'),
      pb.string(4, 'env:prod'),
      pb.msg(
        7,
        pb.uint(1, Math.floor(Date.now() / 1000)),
        pb.uint(2, 105),
        pb.double(3, 9.8),
        pb.double(4, 510),
        pb.double(5, 33.3),
        pb.double(6, 3500),
        pb.packedSint(7, [key(10), key(500)]),
        pb.packedUint(8, [100, 5]),
      ),
    );
    const res = await h.send('POST', '/api/beta/sketches', zlib.gzipSync(sketch), { headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(202);
    const [p50] = await querySeries('p50:e2e.dd.latency{host:web-9}');
    const [p99] = await querySeries('p99:e2e.dd.latency{host:web-9}');
    expect(Math.max(...values(p50!.points))).toBeCloseTo(10, 0);
    expect(Math.abs(Math.max(...values(p99!.points)) - 500)).toBeLessThan(15);
  });

  it('stores Datadog logs and aggregates them through the seam', async () => {
    const now = Date.now();
    const log = (service: string, status: string, i: number) => ({ message: `e2e ${service} request ${i}`, service, status, hostname: 'web-1', ddsource: 'e2e', ddtags: 'team:e2e', timestamp: now - 60_000 + i });
    const res = await h.send('POST', '/api/v2/logs', [
      ...[0, 1, 2, 3].map((i) => log('cart', i === 0 ? 'error' : 'info', i)),
      ...[0, 1].map((i) => log('search', 'critical', i)),
    ]);
    expect(res.statusCode).toBe(202);

    const to = Date.now() + MIN;
    const body = await h.api<Json>('POST', '/telemetry/query', {
      queries: [
        { name: 'total', source: 'logs', query: 'team:e2e', groupBy: ['service'] },
        { name: 'err', source: 'logs', query: 'team:e2e', groupBy: ['service'], measure: { agg: 'error_rate' } },
        { name: 'errors', source: 'logs', query: 'team:e2e status:(error OR critical)', hidden: true },
        { name: 'temp', source: 'metrics', query: 'max:e2e.dd.temperature{env:prod}', hidden: true },
      ],
      formulas: [{ formula: 'errors * 0 + temp', alias: 'mixed' }],
      from: to - 16 * MIN,
      to,
      step: 60_000,
    });
    expect(body.warnings).toEqual([]);
    const pick = (query: string, service?: string) =>
      body.series.find((s: Json) => s.query === query && (service === undefined || s.group.service === service));
    const sum = (s: Json) => values(s.points).reduce((a, b) => a + b, 0);
    expect(sum(pick('total', 'cart'))).toBe(4);
    expect(pick('total', 'cart').label).toBe('service:cart');
    expect(sum(pick('total', 'search'))).toBe(2);
    expect(Math.max(...values(pick('err', 'cart').points))).toBe(25);
    expect(Math.max(...values(pick('err', 'search').points))).toBe(100);
    expect(pick('err', 'cart').unit).toBe('percent');
    expect(body.series.some((s: Json) => s.query === 'errors')).toBe(false);
    // Logs and metrics share bucket timestamps, so formulas can combine them (the minute's rollup
    // averages the 40 and 44 samples unless they straddle a bucket boundary).
    const mixed = values(pick('mixed').points);
    expect(mixed.length).toBeGreaterThan(0);
    for (const v of mixed) expect([40, 42, 44]).toContain(v);
  });

  it('stores OTLP/JSON traces and aggregates entry spans through the seam', async () => {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const traceId = (i: number) => `e2e0000000000000000000000000000${i}`;
    const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });
    // Four requests to e2e-cart (one 500 that took 400 ms), each with a database child span.
    const spans = [40, 60, 80, 400].flatMap((ms, i) => {
      const start = nowNs - BigInt(60 - i) * 1_000_000_000n;
      const end = start + BigInt(ms) * 1_000_000n;
      const status = i === 3 ? 500 : 200;
      return [
        {
          traceId: traceId(i),
          spanId: `e2e000000000000${i}`,
          name: 'GET /cart/{id}',
          kind: 2,
          startTimeUnixNano: String(start),
          endTimeUnixNano: String(end),
          attributes: [str('http.request.method', 'GET'), str('http.route', '/cart/{id}'), int('http.response.status_code', status)],
          status: status === 500 ? { code: 2, message: 'boom' } : { code: 1 },
        },
        {
          traceId: traceId(i),
          spanId: `e2e100000000000${i}`,
          parentSpanId: `e2e000000000000${i}`,
          name: 'SELECT shop.carts',
          kind: 3,
          startTimeUnixNano: String(start + 1_000_000n),
          endTimeUnixNano: String(start + 6_000_000n),
          attributes: [str('db.system', 'postgresql'), str('db.statement', 'SELECT * FROM carts WHERE id = 42')],
        },
      ];
    });
    const res = await h.send(
      'POST',
      '/v1/traces',
      JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [str('service.name', 'e2e-cart'), str('deployment.environment', 'e2e'), str('host.name', 'web-1')] },
            scopeSpans: [{ scope: { name: 'e2e' }, spans }],
          },
        ],
      }),
      { headers: { 'content-type': 'application/json' } },
    );
    expect(res.statusCode).toBe(200);

    const to = Date.now() + MIN;
    const body = await h.api<Json>('POST', '/telemetry/query', {
      queries: [
        { name: 'hits', source: 'spans', query: 'service:e2e-cart', entryOnly: true, groupBy: ['resource'] },
        { name: 'all', source: 'spans', query: 'service:e2e-cart', hidden: true },
        { name: 'err', source: 'spans', query: 'service:e2e-cart', entryOnly: true, measure: { agg: 'error_rate' } },
        { name: 'slow', source: 'spans', query: 'service:e2e-cart', entryOnly: true, measure: { agg: 'max', field: '@duration' } },
        { name: 'logs', source: 'logs', query: 'team:e2e service:cart', hidden: true },
      ],
      formulas: [{ formula: 'all - logs * 0', alias: 'spans' }],
      from: to - 16 * MIN,
      to,
      step: 60_000,
    });
    expect(body.warnings).toEqual([]);
    const pick = (query: string) => body.series.find((s: Json) => s.query === query);
    const sum = (s: Json) => values(s.points).reduce((a, b) => a + b, 0);
    expect(pick('hits').group).toEqual({ resource: 'GET /cart/{id}' });
    expect(sum(pick('hits'))).toBe(4);
    expect(pick('err').unit).toBe('percent');
    expect(sum(pick('err'))).toBeGreaterThan(0);
    expect(pick('slow').unit).toBe('millisecond');
    expect(Math.max(...values(pick('slow').points))).toBeCloseTo(400, 0);
    // Server and database spans: the formula lines spans up with log buckets (the logs test sent
    // its cart logs a minute ago; buckets without logs are null and drop out of the formula).
    expect(pick('spans')).toBeDefined();
    const direct = await querySeries('service:e2e-cart', 'spans');
    expect(sum(direct[0]!)).toBe(8);
  });

  it('reports accepted records in usage once the store accepts them', async () => {
    const usage = await h.api<Json>('GET', '/telemetry/usage');
    expect(JSON.stringify(usage)).toContain('metrics');
  });
});
