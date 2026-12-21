import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProtoReader } from '../src/telemetry/intake/protobuf';
import { bootIntake, cat, type Harness, nanos, otlp, pb } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

const json = (body: unknown, headers: Record<string, string> = {}) => ({ payload: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const proto = (body: Buffer, headers: Record<string, string> = {}) => ({ payload: body, headers: { 'content-type': 'application/x-protobuf', ...headers } });
const post = (url: string, req: { payload: string | Buffer; headers: Record<string, string> }) => h.send('POST', url, req.payload, { headers: req.headers });

const attrs = (o: Record<string, unknown>) =>
  Object.entries(o).map(([key, v]) => ({
    key,
    value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v },
  }));

const T = Date.now() - 60_000;
const TRACE = '5b8efff798038103d269b633813fc60c';

describe('OTLP traces', () => {
  it('accepts OTLP/JSON (gzip) and normalizes spans', async () => {
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: attrs({ 'service.name': 'checkout', 'host.id': 'i-123', 'deployment.environment.name': 'prod', 'service.version': '1.4.2', 'cloud.region': 'eu-west-1' }),
          },
          scopeSpans: [
            {
              scope: { name: '@opentelemetry/instrumentation-http', version: '0.52.0' },
              spans: [
                {
                  traceId: TRACE.toUpperCase(),
                  spanId: 'EEE19B7EC3C1B174',
                  parentSpanId: '',
                  name: 'POST /checkout',
                  kind: 'SPAN_KIND_SERVER',
                  startTimeUnixNano: String(nanos(T) + 1500n),
                  endTimeUnixNano: String(nanos(T + 250)),
                  attributes: attrs({ 'http.request.method': 'POST', 'http.response.status_code': 500, sampled: true, ratio: 0.25 }),
                  events: [{ timeUnixNano: String(nanos(T + 10)), name: 'exception', attributes: attrs({ 'exception.type': 'Error' }) }],
                  links: [{ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' }, { traceId: 'zz', spanId: '1' }],
                  status: { code: 'STATUS_CODE_ERROR', message: 'boom' },
                },
                { traceId: '0'.repeat(32), spanId: '1111111111111111', name: 'bad', startTimeUnixNano: String(nanos(T)) },
                { traceId: TRACE, spanId: '2222222222222222', parentSpanId: 'eee19b7ec3c1b174', name: 'db', kind: 3, startTimeUnixNano: nanos(T + 20).toString(), status: {} },
              ],
            },
          ],
        },
      ],
    };
    const res = await post('/v1/traces', { payload: zlib.gzipSync(JSON.stringify(body)) as unknown as string, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(200);
    // One span had an all-zero trace id.
    expect(res.json()).toEqual({ partialSuccess: { rejectedSpans: 1, errorMessage: expect.stringContaining('invalid trace or span id') } });
    expect(stores.spans).toHaveLength(2);
    expect(stores.spans[0]).toEqual({
      traceId: TRACE,
      spanId: 'eee19b7ec3c1b174',
      parentSpanId: null,
      service: 'checkout',
      name: 'POST /checkout',
      kind: 'server',
      startUs: T * 1000 + 1,
      durationUs: 249_998,
      status: 'error',
      statusMessage: 'boom',
      env: 'prod',
      host: 'i-123',
      version: '1.4.2',
      attributes: {
        'otel.scope.name': '@opentelemetry/instrumentation-http',
        'otel.scope.version': '0.52.0',
        'http.request.method': 'POST',
        'http.response.status_code': 500,
        sampled: true,
        ratio: 0.25,
      },
      resourceAttributes: { 'cloud.region': 'eu-west-1' },
      events: [{ timeUs: (T + 10) * 1000, name: 'exception', attributes: { 'exception.type': 'Error' } }],
      links: [{ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', attributes: {} }],
    });
    expect(stores.spans[1]).toMatchObject({ parentSpanId: 'eee19b7ec3c1b174', kind: 'client', durationUs: 0, status: 'unset' });
  });

  it('accepts OTLP protobuf and answers in protobuf', async () => {
    const span = cat(pb.hex(1, TRACE), pb.hex(2, 'eee19b7ec3c1b174'), pb.string(5, 'GET /'), pb.uint(6, 2), pb.fixed64(7, nanos(T)), pb.fixed64(8, nanos(T + 5)), pb.msg(15, pb.uint(3, 1)));
    const body = pb.msg(1, otlp.resource({ 'service.name': 'web', 'k8s.node.name': 'node-a' }), pb.msg(2, otlp.scope('net/http'), pb.msg(2, span)));
    const res = await post('/v1/traces', proto(body));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-protobuf');
    expect(res.rawPayload.length).toBe(0);
    expect(stores.spans).toEqual([
      expect.objectContaining({ traceId: TRACE, service: 'web', host: 'node-a', kind: 'server', status: 'ok', durationUs: 5000, attributes: { 'otel.scope.name': 'net/http' } }),
    ]);
  });

  it('reports partial success from the store in the request format', async () => {
    stores.mode = { reject: 1, error: 'span too large' };
    const span = cat(pb.hex(1, TRACE), pb.hex(2, 'eee19b7ec3c1b174'), pb.string(5, 'x'), pb.fixed64(7, nanos(T)));
    const res = await post('/v1/traces', proto(pb.msg(1, pb.msg(2, pb.msg(2, span)))));
    expect(res.statusCode).toBe(200);
    const r = new ProtoReader(res.rawPayload);
    expect(r.tag()).toEqual([1, 2]);
    const partial = r.message();
    partial.tag();
    expect(partial.uint64()).toBe(1);
    partial.tag();
    expect(partial.string()).toBe('span too large');
    expect(stores.spans[0]?.service).toBeUndefined();
  });
});

describe('OTLP logs', () => {
  it('maps bodies, severities, resources and trace context', async () => {
    const body = {
      resourceLogs: [
        {
          resource: { attributes: attrs({ 'service.name': 'billing', 'host.name': 'web-2', 'deployment.environment': 'staging', 'service.version': '2.0.0', team: 'payments' }) },
          scopeLogs: [
            {
              scope: { name: 'app.logger' },
              logRecords: [
                {
                  timeUnixNano: String(nanos(T)),
                  severityNumber: 'SEVERITY_NUMBER_ERROR',
                  body: { kvlistValue: { values: attrs({ message: 'card declined', amount: 42 }) } },
                  attributes: attrs({ 'user.id': 'u-1', amount: 43 }),
                  traceId: TRACE,
                  spanId: 'eee19b7ec3c1b174',
                  eventName: 'payment.declined',
                },
                { observedTimeUnixNano: String(nanos(T + 1)), severityText: 'warning', body: { stringValue: 'slow query' } },
                { timeUnixNano: '0', severityNumber: 9, body: { arrayValue: { values: [{ stringValue: 'a' }, { intValue: '1' }] } } },
              ],
            },
          ],
        },
      ],
    };
    const res = await post('/v1/logs', json(body));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    expect(stores.logs).toHaveLength(3);
    expect(stores.logs[0]).toEqual({
      timestamp: T,
      status: 'error',
      message: 'card declined',
      service: 'billing',
      host: 'web-2',
      source: null,
      env: 'staging',
      attributes: { 'otel.scope.name': 'app.logger', message: 'card declined', amount: 43, 'user.id': 'u-1', 'event.name': 'payment.declined' },
      tags: { team: 'payments', version: '2.0.0' },
      traceId: TRACE,
      spanId: 'eee19b7ec3c1b174',
    });
    expect(stores.logs[1]).toMatchObject({ timestamp: T + 1, status: 'warn', message: 'slow query', traceId: null });
    expect(stores.logs[2]).toMatchObject({ status: 'info', message: '["a",1]' });
    expect(Math.abs(stores.logs[2]!.timestamp - Date.now())).toBeLessThan(10_000);
  });

  it('accepts deflate-compressed protobuf', async () => {
    const record = cat(pb.fixed64(1, nanos(T)), pb.uint(2, 21), pb.msg(5, otlp.any('disk full')), pb.hex(9, TRACE));
    const body = pb.msg(1, otlp.resource({ 'service.name': 'db' }), pb.msg(2, pb.msg(2, record)));
    const res = await post('/v1/logs', proto(zlib.deflateSync(body), { 'content-encoding': 'deflate' }));
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toEqual([expect.objectContaining({ status: 'critical', message: 'disk full', service: 'db', timestamp: T, traceId: TRACE, spanId: null })]);
  });
});

describe('OTLP metrics', () => {
  const resource = { attributes: attrs({ 'service.name': 'api', 'host.name': 'web-1', 'deployment.environment.name': 'prod', 'service.version': '3.1.0', region: 'us-east' }) };
  const metricsBody = (metrics: unknown[]) => ({ resourceMetrics: [{ resource, scopeMetrics: [{ scope: { name: 'meter' }, metrics }] }] });
  const at = (ms: number) => String(nanos(ms));

  it('converts gauges, sums and summaries', async () => {
    const body = metricsBody([
      { name: 'cpu.temp', unit: 'Cel', description: 'CPU temperature', gauge: { dataPoints: [{ timeUnixNano: at(T), asDouble: 61.5, attributes: attrs({ core: 0 }) }] } },
      { name: 'queue.depth', sum: { aggregationTemporality: 2, isMonotonic: false, dataPoints: [{ timeUnixNano: at(T), asInt: '17' }] } },
      { name: 'jobs.done', sum: { aggregationTemporality: 'AGGREGATION_TEMPORALITY_DELTA', isMonotonic: true, dataPoints: [{ timeUnixNano: at(T), asInt: 4 }] } },
      { name: 'skipped', gauge: { dataPoints: [{ timeUnixNano: at(T), asDouble: 1, flags: 1 }] } },
      {
        name: 'rpc.latency',
        summary: {
          dataPoints: [
            {
              startTimeUnixNano: at(T - 30_000),
              timeUnixNano: at(T),
              count: '10',
              sum: 2.5,
              quantileValues: [
                { quantile: 0, value: 0.05 },
                { quantile: 0.5, value: 0.2 },
                { quantile: 1, value: 0.9 },
              ],
            },
          ],
        },
      },
    ]);
    const res = await post('/v1/metrics', json(body));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    const base = { host: 'web-1', tags: { region: 'us-east', version: '3.1.0', service: 'api', env: 'prod' } };
    const byName = Object.fromEntries(stores.metrics.map((m) => [`${m.name}${m.tags.quantile ? `@${m.tags.quantile}` : ''}`, m]));
    expect(byName['cpu.temp']).toEqual({
      name: 'cpu.temp',
      kind: 'gauge',
      timestamp: T,
      value: 61.5,
      tags: { ...base.tags, core: '0' },
      host: 'web-1',
      unit: 'Cel',
      description: 'CPU temperature',
    });
    expect(byName['queue.depth']).toMatchObject({ kind: 'gauge', value: 17, ...base });
    expect(byName['jobs.done']).toMatchObject({ kind: 'count', value: 4 });
    expect(byName.skipped).toBeUndefined();
    // A summary started 30 s before the point is fresh: its whole count is the first delta.
    expect(byName['rpc.latency']).toMatchObject({ kind: 'distribution', value: 0.25, summary: { count: 10, sum: 2.5, min: 0.05, max: 0.9 } });
    expect(byName['rpc.latency.quantile@0.5']).toMatchObject({ kind: 'gauge', value: 0.2, tags: { ...base.tags, quantile: '0.5' } });
    expect(stores.metrics).toHaveLength(7);
  });

  it('turns cumulative sums into deltas per series', async () => {
    const start = T - 3_600_000;
    const point = (time: number, value: number, method: string, startMs = start) => ({ startTimeUnixNano: at(startMs), timeUnixNano: at(time), asInt: String(value), attributes: attrs({ method }) });
    const send = (...points: unknown[]) => post('/v1/metrics', json(metricsBody([{ name: 'http.requests', sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: points } }])));

    await send(point(T, 100, 'GET'), point(T, 7, 'POST'));
    expect(stores.metrics).toEqual([]); // first sighting of long-running series: no delta yet
    await send(point(T + 10_000, 130, 'GET'), point(T + 10_000, 7, 'POST'));
    await send(point(T + 10_000, 999, 'GET')); // duplicate timestamp: dropped
    await send(point(T + 20_000, 5, 'GET', T + 15_000)); // restarted process: value since restart
    expect(stores.metrics.map((m) => [m.tags.method, m.kind, m.value, m.timestamp])).toEqual([
      ['GET', 'count', 30, T + 10_000],
      ['POST', 'count', 0, T + 10_000],
      ['GET', 'count', 5, T + 20_000],
    ]);
  });

  it('converts histograms (delta and cumulative) into distributions', async () => {
    const start = T - 3_600_000;
    const hist = (time: number, count: number, sum: number, counts: number[], extra: Record<string, unknown> = {}) => ({
      startTimeUnixNano: at(start),
      timeUnixNano: at(time),
      count: String(count),
      sum,
      bucketCounts: counts.map(String),
      explicitBounds: [0.1, 0.5, 1],
      ...extra,
    });
    await post('/v1/metrics', json(metricsBody([{ name: 'req.dur', unit: 's', histogram: { aggregationTemporality: 1, dataPoints: [hist(T, 4, 1.2, [1, 2, 1, 0], { min: 0.05, max: 0.7 })] } }])));
    expect(stores.metrics).toEqual([expect.objectContaining({ name: 'req.dur', kind: 'distribution', value: 0.3, summary: { count: 4, sum: 1.2, min: 0.05, max: 0.7 }, unit: 's' })]);

    stores.reset();
    const cumulative = (...points: unknown[]) => post('/v1/metrics', json(metricsBody([{ name: 'resp.size', histogram: { aggregationTemporality: 2, dataPoints: points } }])));
    await cumulative(hist(T, 10, 3, [2, 5, 3, 0]));
    await cumulative(hist(T + 10_000, 14, 5, [2, 5, 5, 2]));
    // Delta: 4 observations summing to 2, in the (0.5, 1] and (1, +inf) buckets.
    expect(stores.metrics).toHaveLength(1);
    expect(stores.metrics[0]).toMatchObject({ kind: 'distribution', timestamp: T + 10_000, value: 0.5, summary: { count: 4, sum: 2 } });
    expect(stores.metrics[0]!.summary!.min).toBeLessThanOrEqual(0.5);
    expect(stores.metrics[0]!.summary!.max).toBeGreaterThanOrEqual(1);
  });

  it('converts exponential histograms', async () => {
    const body = metricsBody([
      {
        name: 'payload.bytes',
        exponentialHistogram: {
          aggregationTemporality: 1,
          dataPoints: [{ timeUnixNano: at(T), count: '6', sum: 600, scale: 0, zeroCount: '1', positive: { offset: 5, bucketCounts: ['2', '3'] } }],
        },
      },
    ]);
    await post('/v1/metrics', json(body));
    const [m] = stores.metrics;
    expect(m).toMatchObject({ kind: 'distribution', value: 100, summary: { count: 6, sum: 600 } });
    // Buckets: zero, (32, 64], (64, 128] → min 0, max ≤ 128.
    expect(m!.summary!.min).toBe(0);
    expect(m!.summary!.max).toBeLessThanOrEqual(128);
    expect(m!.summary!.max).toBeGreaterThanOrEqual(100);
  });

  it('accepts protobuf metrics and reports partial success', async () => {
    stores.mode = { reject: 1, error: 'bad tag' };
    const gauge = cat(pb.string(1, 'mem.used'), pb.msg(5, pb.msg(1, pb.fixed64(3, nanos(T)), pb.double(4, 512)), pb.msg(1, pb.fixed64(3, nanos(T + 1000)), pb.fixed64(6, 600n))));
    const body = pb.msg(1, otlp.resource({ 'service.name': 'api' }), pb.msg(2, pb.msg(2, gauge)));
    const res = await post('/v1/metrics', proto(body));
    expect(res.statusCode).toBe(200);
    const r = new ProtoReader(res.rawPayload);
    r.tag();
    const partial = r.message();
    partial.tag();
    expect(partial.uint64()).toBe(1);
    expect(stores.metrics).toEqual([expect.objectContaining({ name: 'mem.used', value: 600, timestamp: T + 1000 })]);
  });
});

describe('OTLP errors and limits', () => {
  it('answers 503 with Retry-After when the store is unavailable', async () => {
    stores.mode = 'throw';
    const res = await post('/v1/logs', json({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'x' } }] }] }] }));
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json()).toMatchObject({ code: 14 });

    const pbRes = await post('/v1/logs', proto(pb.msg(1, pb.msg(2, pb.msg(2, pb.msg(5, otlp.any('x')))))));
    expect(pbRes.statusCode).toBe(503);
    expect(pbRes.headers['content-type']).toBe('application/x-protobuf');
    const status = new ProtoReader(pbRes.rawPayload);
    status.tag();
    expect(status.uint32()).toBe(14);
  });

  it('rejects malformed payloads with useful messages', async () => {
    const badJson = await post('/v1/traces', { payload: '{"resourceSpans": [', headers: { 'content-type': 'application/json' } });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toMatchObject({ code: 3, message: expect.stringContaining('Invalid JSON') });

    const wrongShape = await post('/v1/traces', json({ resourceSpans: 'nope' }));
    expect(wrongShape.statusCode).toBe(400);

    const badProto = await post('/v1/metrics', proto(Buffer.from([0x0a, 0x7f, 0x01])));
    expect(badProto.statusCode).toBe(400);
    expect(badProto.headers['content-type']).toBe('application/x-protobuf');
    const status = new ProtoReader(badProto.rawPayload);
    status.tag();
    expect(status.uint32()).toBe(3);
    status.tag();
    expect(status.string()).toMatch(/Invalid protobuf payload/);

    const badGzip = await post('/v1/logs', { payload: 'not gzip', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(badGzip.statusCode).toBe(400);
    expect(badGzip.json().message).toMatch(/Invalid gzip body/);

    const unknownEncoding = await post('/v1/logs', { payload: '{}', headers: { 'content-type': 'application/json', 'content-encoding': 'compress' } });
    expect(unknownEncoding.statusCode).toBe(415);

    const text = await post('/v1/logs', { payload: 'hello', headers: { 'content-type': 'text/plain' } });
    expect(text.statusCode).toBe(415);
    expect(text.json().message).toMatch(/application\/x-protobuf or application\/json/);
    expect(stores.calls).toBe(0);
  });

  it('sniffs the format when Content-Type is missing', async () => {
    const res = await h.send('POST', '/v1/logs', JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'sniffed' } }] }] }] }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    const record = pb.msg(1, pb.msg(2, pb.msg(2, pb.msg(5, otlp.any('sniffed proto')))));
    const pbRes = await h.send('POST', '/v1/logs', zlib.gzipSync(record));
    expect(pbRes.statusCode).toBe(200);
    expect(pbRes.headers['content-type']).toBe('application/x-protobuf');
    expect(stores.logs.map((l) => l.message)).toEqual(['sniffed', 'sniffed proto']);
  });

  it('enforces the compressed and decompressed size limits', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(65 * 1024 * 1024, 0x20));
    const res = await post('/v1/logs', { payload: bomb as unknown as string, headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(413);
    expect(res.json().message).toMatch(/Decompressed body exceeds 64 MB/);

    const huge = await post('/v1/logs', { payload: Buffer.alloc(17 * 1024 * 1024, 0x20) as unknown as string, headers: { 'content-type': 'application/json' } });
    expect(huge.statusCode).toBe(413);
    expect(huge.json().message).toMatch(/exceeds 16 MB/);
  });
});
