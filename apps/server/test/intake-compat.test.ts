// Zipkin v2, Loki push and Prometheus remote write intake.
import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectLevel, parseLabelString } from '../src/telemetry/intake/loki';
import { sharedSpanId } from '../src/telemetry/intake/zipkin';
import { bootIntake, cat, type Harness, pb, snappyCompress } from './intake-helpers';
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

const T_MS = Math.floor(Date.now() / 1000) * 1000 - 60_000;
const T_US = T_MS * 1000;

const json = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  h.send('POST', url, JSON.stringify(payload), { headers: { 'content-type': 'application/json', ...headers } });

// ------------------------------------------------------------------ Zipkin

describe('Zipkin v2', () => {
  const TRACE = '463ac35c9f6413ad';
  const FULL_TRACE = `0000000000000000${TRACE}`;

  it('converts JSON spans, including shared (B3 join) server spans', async () => {
    const res = await json('/api/v2/spans', [
      {
        traceId: TRACE,
        id: 'a2fb4a1d1a96d312',
        name: 'get /api/users',
        kind: 'CLIENT',
        timestamp: T_US,
        duration: 2500,
        localEndpoint: { serviceName: 'frontend', ipv4: '10.0.0.1', port: 8080 },
        remoteEndpoint: { serviceName: 'backend', ipv4: '10.0.0.2', port: 9000 },
        tags: { 'http.method': 'GET', 'http.path': '/api/users', error: 'connection reset', env: 'prod' },
        annotations: [{ timestamp: T_US + 100, value: 'ws' }],
      },
      {
        traceId: TRACE,
        id: 'a2fb4a1d1a96d312',
        name: 'get /api/users',
        kind: 'SERVER',
        shared: true,
        timestamp: T_US + 200,
        duration: 2000,
        localEndpoint: { serviceName: 'backend' },
        tags: { 'http.method': 'GET', 'http.route': '/api/users', 'http.status_code': 200, version: '1.2.3' },
      },
      {
        traceId: TRACE,
        parentId: 'a2fb4a1d1a96d312',
        id: 'b7ad6b7169203331',
        name: 'select users',
        kind: 'client',
        timestamp: String(T_US + 300),
        duration: 900,
        localEndpoint: { serviceName: 'backend' },
        remoteEndpoint: { serviceName: 'postgres' },
      },
      { traceId: 'not-hex', id: '1', name: 'bad ids', timestamp: T_US },
      { traceId: TRACE, id: 'c7ad6b7169203331', name: 'no timestamp' },
    ]);
    expect(res.statusCode).toBe(202);
    expect(res.body).toBe('');
    expect(stores.spans).toHaveLength(3);
    const [client, server, query] = stores.spans;
    expect(client).toMatchObject({
      traceId: FULL_TRACE,
      spanId: 'a2fb4a1d1a96d312',
      parentSpanId: null,
      service: 'frontend',
      name: 'get /api/users',
      resource: null,
      kind: 'client',
      startUs: T_US,
      durationUs: 2500,
      status: 'error',
      statusMessage: 'connection reset',
      env: 'prod',
      events: [{ timeUs: T_US + 100, name: 'ws', attributes: {} }],
    });
    expect(client!.attributes).toEqual({
      'http.method': 'GET',
      'http.path': '/api/users',
      'network.local.address': '10.0.0.1',
      'network.local.port': 8080,
      'peer.service': 'backend',
      'network.peer.address': '10.0.0.2',
      'network.peer.port': 9000,
    });
    const derived = sharedSpanId(FULL_TRACE, 'a2fb4a1d1a96d312');
    expect(derived).toMatch(/^[0-9a-f]{16}$/);
    expect(server).toMatchObject({
      spanId: derived,
      parentSpanId: 'a2fb4a1d1a96d312',
      service: 'backend',
      kind: 'server',
      resource: 'GET /api/users',
      version: '1.2.3',
      status: 'unset',
    });
    expect(server!.attributes).toMatchObject({ 'zipkin.shared': true, 'http.status_code': '200' });
    // The query ran inside the server half, so it is re-parented to the derived id.
    expect(query).toMatchObject({ spanId: 'b7ad6b7169203331', parentSpanId: derived, kind: 'client', startUs: T_US + 300 });
    expect(query!.attributes).toEqual({ 'peer.service': 'postgres' });
  });

  it('decodes proto3 ListOfSpans (gzip) at the /zipkin prefix', async () => {
    const span = cat(
      pb.hex(1, '5af7183fb1d4cf5f463ac35c9f6413ad'),
      pb.hex(2, '1111111111111111'),
      pb.hex(3, '2222222222222222'),
      pb.uint(4, 2),
      pb.string(5, 'post /orders'),
      pb.fixed64(6, T_US),
      pb.uint(7, 1500),
      pb.msg(8, pb.string(1, 'orders'), pb.bytes(2, Buffer.from([192, 168, 1, 5])), pb.uint(4, 443)),
      pb.msg(9, pb.string(1, 'client'), pb.bytes(3, Buffer.from('20010db8000000000000000000000001', 'hex'))),
      pb.msg(10, pb.fixed64(1, T_US + 10), pb.string(2, 'wr')),
      pb.msg(11, pb.string(1, 'http.method'), pb.string(2, 'POST')),
      pb.msg(11, pb.string(1, 'http.route'), pb.string(2, '/orders')),
      pb.msg(11, pb.string(1, 'otel.status_code'), pb.string(2, 'ERROR')),
      pb.msg(11, pb.string(1, 'otel.library.name'), pb.string(2, 'brave')),
    );
    const res = await h.send('POST', '/zipkin/api/v2/spans', zlib.gzipSync(pb.msg(1, span)), {
      headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' },
    });
    expect(res.statusCode).toBe(202);
    expect(stores.spans).toHaveLength(1);
    expect(stores.spans[0]).toMatchObject({
      traceId: '5af7183fb1d4cf5f463ac35c9f6413ad',
      spanId: '2222222222222222',
      parentSpanId: '1111111111111111',
      service: 'orders',
      kind: 'server',
      name: 'post /orders',
      resource: 'POST /orders',
      startUs: T_US,
      durationUs: 1500,
      status: 'error',
      events: [{ timeUs: T_US + 10, name: 'wr', attributes: {} }],
    });
    expect(stores.spans[0]!.attributes).toEqual({
      'http.method': 'POST',
      'http.route': '/orders',
      'otel.scope.name': 'brave',
      'network.local.address': '192.168.1.5',
      'network.local.port': 443,
      'peer.service': 'client',
      'network.peer.address': '2001:db8::1',
    });
  });

  it('rejects unusable payloads and Thrift', async () => {
    const bad = await json('/api/v2/spans', [{ traceId: '0000000000000000', id: 'a2fb4a1d1a96d312', timestamp: T_US }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/invalid traceId/);
    expect((await json('/api/v2/spans', [])).statusCode).toBe(202);
    const thrift = await h.send('POST', '/api/v2/spans', Buffer.from([1, 2, 3]), { headers: { 'content-type': 'application/x-thrift' } });
    expect(thrift.statusCode).toBe(415);
    expect((await h.send('POST', '/api/v2/spans', '[]', { key: null, headers: { 'content-type': 'application/json' } })).statusCode).toBe(401);
  });
});

// ------------------------------------------------------------------ Loki

describe('Loki push', () => {
  const ns = (ms: number) => `${BigInt(ms) * 1_000_000n + 123_456n}`;

  it('parses label selectors', () => {
    expect(parseLabelString('{a="b", c="d\\"e" ,u="\\u00e9\\x41", raw=`x\\y`, dots.and:colons="1",}')).toEqual({
      a: 'b',
      c: 'd"e',
      u: 'éA',
      raw: 'x\\y',
      'dots.and:colons': '1',
    });
    expect(parseLabelString('{}')).toEqual({});
    expect(() => parseLabelString('{a=~"b"}')).toThrow(/expected "="/);
    expect(() => parseLabelString('{a="b"')).toThrow(/enclosed/);
    expect(() => parseLabelString('{a="b}')).toThrow(/unterminated/);
    expect(() => parseLabelString('{a=b}')).toThrow(/quoted/);
  });

  it('detects levels in plain lines', () => {
    expect(detectLevel('ts=1 level=warn msg="x"')).toBe('warn');
    expect(detectLevel('ts=1 lvl="error" msg="x"')).toBe('error');
    expect(detectLevel('2024/05/01 [crit] 123#0: upstream gone')).toBe('crit');
    expect(detectLevel('2024-05-01 12:00:00 WARNING disk at 91%')).toBe('WARNING');
    expect(detectLevel('nothing to see; info lowercase')).toBeUndefined();
  });

  it('maps JSON streams to logs', async () => {
    const res = await json('/loki/api/v1/push', {
      streams: [
        {
          stream: { service_name: 'checkout', app: 'checkout', instance: 'web-1:9100', env: 'prod', filename: '/var/log/checkout.log', team: 'payments' },
          values: [
            [ns(T_MS), 'ts=x level=error msg="payment failed" order=42'],
            [
              ns(T_MS + 1),
              '{"msg":"cart updated","level":"warn","items":3,"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7"}',
              { user: 'u-1' },
            ],
            [ns(T_MS + 2), '2024-05-01 12:00:00 INFO started worker'],
            [ns(T_MS + 3), 'plain line without a level'],
            [ns(T_MS + 4), '{"level":50,"message":"pino style"}'],
            ['not-a-time', 'bad timestamp'],
          ],
        },
        { stream: { service_name: 'unknown_service', job: 'nginx', level: 'debug' }, values: [[String(T_MS * 1000 + 5000), '[warn] the label wins']] },
      ],
    });
    expect(res.statusCode).toBe(204);
    expect(stores.logs).toHaveLength(6);
    const [logfmt, jsonLine, upper, plain, pino, nginx] = stores.logs;
    expect(logfmt).toEqual({
      timestamp: T_MS,
      status: 'error',
      message: 'ts=x level=error msg="payment failed" order=42',
      service: 'checkout',
      host: 'web-1:9100',
      source: '/var/log/checkout.log',
      env: 'prod',
      attributes: {},
      tags: { app: 'checkout', team: 'payments' },
      traceId: null,
      spanId: null,
    });
    expect(jsonLine).toMatchObject({
      timestamp: T_MS + 1,
      status: 'warn',
      message: 'cart updated',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      attributes: { level: 'warn', items: 3, user: 'u-1' },
    });
    expect(jsonLine!.attributes.msg).toBeUndefined();
    expect(upper).toMatchObject({ status: 'info', message: '2024-05-01 12:00:00 INFO started worker' });
    expect(plain!.status).toBe('info');
    expect(pino).toMatchObject({ status: 'error', message: 'pino style', attributes: { level: 50 } });
    expect(nginx).toMatchObject({ timestamp: T_MS + 5, service: 'nginx', status: 'debug', tags: {} });

    const usage = await h.api('GET', '/telemetry/sources');
    expect(JSON.stringify(usage)).toContain('loki');
  });

  it('accepts the legacy JSON form and rejects bad selectors', async () => {
    const iso = new Date(T_MS).toISOString();
    const ok = await json('/loki/api/v1/push', { streams: [{ labels: '{app="legacy", level="warn"}', entries: [{ ts: iso, line: 'hello' }] }] });
    expect(ok.statusCode).toBe(204);
    expect(stores.logs).toEqual([expect.objectContaining({ timestamp: T_MS, service: 'legacy', status: 'warn', message: 'hello' })]);

    const bad = await json('/loki/api/v1/push', { streams: [{ labels: '{app=legacy}', entries: [{ ts: iso, line: 'x' }] }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/invalid labels/);
    expect((await json('/loki/api/v1/push', { nope: true })).statusCode).toBe(400);
  });

  it('decodes snappy-compressed protobuf (and uncompressed protobuf)', async () => {
    const entry = (ms: number, line: string, meta: Record<string, string> = {}) =>
      pb.msg(
        2,
        pb.msg(1, pb.uint(1, Math.floor(ms / 1000)), pb.uint(2, (ms % 1000) * 1_000_000 + 999)),
        pb.string(2, line),
        ...Object.entries(meta).map(([k, v]) => pb.msg(3, pb.string(1, k), pb.string(2, v))),
      );
    const request = pb.msg(
      1,
      pb.string(1, '{app="api", host="db-1", level="warn", region="eu\\"west"}'),
      entry(T_MS + 250, 'disk almost full', { trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', detected_level: 'error' }),
      entry(T_MS + 251, 'second'),
    );
    const res = await h.send('POST', '/loki/api/v1/push', snappyCompress(request), { headers: { 'content-type': 'application/x-protobuf' } });
    expect(res.statusCode).toBe(204);
    expect(stores.logs).toHaveLength(2);
    expect(stores.logs[0]).toEqual({
      timestamp: T_MS + 250,
      status: 'warn',
      message: 'disk almost full',
      service: 'api',
      host: 'db-1',
      source: null,
      env: null,
      attributes: { trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', detected_level: 'error' },
      tags: { region: 'eu"west' },
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: null,
    });
    expect(stores.logs[1]).toMatchObject({ timestamp: T_MS + 251, message: 'second' });

    stores.reset();
    const raw = await h.send('POST', '/loki/api/v1/push', request, { headers: { 'content-type': 'application/x-protobuf' } });
    expect(raw.statusCode).toBe(204);
    expect(stores.logs).toHaveLength(2);

    const garbage = await h.send('POST', '/loki/api/v1/push', Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f, 0x01]), { headers: { 'content-type': 'application/x-protobuf' } });
    expect(garbage.statusCode).toBe(400);
  });
});

// ------------------------------------------------------------------ Prometheus remote write

const label = (name: string, value: string) => pb.msg(1, pb.string(1, name), pb.string(2, value));
const sample = (value: number, ts: number) => pb.msg(2, pb.double(1, value), pb.uint(2, ts));
const series = (labels: Record<string, string>, ...parts: Buffer[]) => pb.msg(1, ...Object.entries(labels).map(([k, v]) => label(k, v)), ...parts);
const metadata = (type: number, family: string, help = '', unit = '') => pb.msg(3, pb.uint(1, type), pb.string(2, family), pb.string(4, help), pb.string(5, unit));

const write = (body: Buffer, headers: Record<string, string> = {}, url = '/api/v1/prom/write') =>
  h.send('POST', url, snappyCompress(body), {
    headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'snappy', 'x-prometheus-remote-write-version': '0.1.0', ...headers },
  });

describe('Prometheus remote write', () => {
  it('turns counters into deltas across requests and keeps gauges', async () => {
    const counter = { __name__: 'http_requests_total', job: 'api', instance: 'a:1', code: '200' };
    const first = await write(
      cat(
        series(counter, sample(110, T_MS + 15_000), sample(100, T_MS)),
        series({ __name__: 'process_resident_memory_bytes', job: 'api' }, sample(5e6, T_MS)),
        series({ __name__: 'queue_depth' }, sample(NaN, T_MS)),
        series({ job: 'nameless' }, sample(1, T_MS)),
      ),
    );
    expect(first.statusCode).toBe(204);
    expect(stores.metrics).toEqual([
      { name: 'http_requests_total', kind: 'count', timestamp: T_MS + 15_000, value: 10, tags: { job: 'api', instance: 'a:1', code: '200' }, host: null },
      { name: 'process_resident_memory_bytes', kind: 'gauge', timestamp: T_MS, value: 5e6, tags: { job: 'api' }, host: null },
    ]);

    stores.reset();
    const second = await write(series(counter, sample(130, T_MS + 30_000), sample(5, T_MS + 45_000)), {}, '/prometheus/api/v1/write');
    expect(second.statusCode).toBe(204);
    expect(stores.metrics.map((m) => [m.timestamp, m.value])).toEqual([
      [T_MS + 30_000, 20],
      [T_MS + 45_000, 5], // counter reset
    ]);
  });

  it('uses metadata sent in earlier requests', async () => {
    const meta = await write(
      cat(metadata(1, 'jobs_processed', 'Jobs processed.'), metadata(2, 'queue_items_total', 'Not really a counter.'), metadata(3, 'req_duration_seconds', '', 'seconds')),
    );
    expect(meta.statusCode).toBe(204);
    const points = (offset: number, value: number) =>
      cat(
        series({ __name__: 'jobs_processed', job: 'w' }, sample(value, T_MS + offset)),
        series({ __name__: 'queue_items_total', job: 'w' }, sample(value, T_MS + offset)),
        series({ __name__: 'req_duration_seconds_bucket', job: 'w', le: '0.5' }, sample(value, T_MS + offset)),
        series({ __name__: 'req_duration_seconds_created', job: 'w' }, sample(T_MS / 1000, T_MS + offset)),
      );
    await write(points(0, 10));
    expect(stores.metrics).toEqual([expect.objectContaining({ name: 'queue_items_total', kind: 'gauge', value: 10, description: 'Not really a counter.' })]);
    stores.reset();
    await write(points(1000, 15));
    expect(stores.metrics).toEqual([
      { name: 'jobs_processed', kind: 'count', timestamp: T_MS + 1000, value: 5, tags: { job: 'w' }, host: null, description: 'Jobs processed.' },
      expect.objectContaining({ name: 'queue_items_total', kind: 'gauge', value: 15 }),
      { name: 'req_duration_seconds_bucket', kind: 'count', timestamp: T_MS + 1000, value: 5, tags: { job: 'w', le: '0.5' }, host: null, unit: 'seconds' },
    ]);
  });

  it('converts native histograms to distributions', async () => {
    // Schema 0 (base 2): Prometheus bucket i covers (2^(i-1), 2^i]; buckets 1 and 2 = (1,2] and (2,4].
    const native = (count: number, sum: number, deltas: number[], resetHint: number, ts: number) =>
      pb.msg(4, pb.uint(1, count), pb.double(3, sum), pb.sint(4, 0), pb.uint(6, 1), pb.msg(11, pb.sint(1, 1), pb.uint(2, 2)), pb.packedSint(12, deltas), pb.uint(14, resetHint), pb.uint(15, ts));
    const gauge = series({ __name__: 'inflight_bytes' }, native(8, 18, [3, 1], 3, T_MS));
    const custom = series(
      { __name__: 'nhcb_seconds' },
      pb.msg(4, pb.uint(1, 5), pb.double(3, 2.5), pb.sint(4, -53), pb.msg(11, pb.sint(1, 1), pb.uint(2, 2)), pb.packedSint(12, [3, -1]), pb.uint(14, 3), pb.uint(15, T_MS), pb.packedDouble(16, [0.1, 0.5, 1])),
    );
    const floats = series(
      { __name__: 'float_hist' },
      pb.msg(4, pb.double(2, 4), pb.double(3, 6), pb.sint(4, 1), pb.msg(11, pb.sint(1, 2), pb.uint(2, 1)), pb.packedDouble(13, [4]), pb.uint(14, 3), pb.uint(15, T_MS)),
    );
    expect((await write(cat(gauge, custom, floats, series({ __name__: 'latency_seconds' }, native(8, 18, [3, 1], 0, T_MS))))).statusCode).toBe(204);
    expect(stores.metrics).toEqual([
      { name: 'inflight_bytes', kind: 'distribution', timestamp: T_MS, value: 18 / 8, summary: { count: 8, sum: 18, min: 0, max: 4 }, tags: {}, host: null },
      { name: 'nhcb_seconds', kind: 'distribution', timestamp: T_MS, value: 0.5, summary: { count: 5, sum: 2.5, min: 0.1, max: 1 }, tags: {}, host: null },
      // Schema 1: bucket 2 covers (√2^1, √2^2] = (1.41…, 2].
      expect.objectContaining({ name: 'float_hist', summary: { count: 4, sum: 6, min: Math.SQRT2, max: 2 } }),
    ]);

    stores.reset();
    expect((await write(series({ __name__: 'latency_seconds' }, native(12, 30, [5, 1], 0, T_MS + 10_000)))).statusCode).toBe(204);
    // Delta: zero bucket unchanged, (1,2] +2, (2,4] +2.
    expect(stores.metrics).toEqual([
      { name: 'latency_seconds', kind: 'distribution', timestamp: T_MS + 10_000, value: 3, summary: { count: 4, sum: 12, min: 1, max: 4 }, tags: {}, host: null },
    ]);
  });

  it('accepts uncompressed and literal-only snappy bodies', async () => {
    const body = series({ __name__: 'temperature_celsius', room: 'a' }, sample(21.5, T_MS));
    const raw = await h.send('POST', '/api/v1/prom/write', body, { headers: { 'content-type': 'application/x-protobuf' } });
    expect(raw.statusCode).toBe(204);
    const literal = await h.send('POST', '/api/v1/prom/write', snappyCompress(body, { literalsOnly: true }), { headers: { 'content-type': 'application/x-protobuf' } });
    expect(literal.statusCode).toBe(204);
    expect(stores.metrics.map((m) => m.value)).toEqual([21.5, 21.5]);
  });

  it('rejects remote write 2.0, bad bodies and invalid series', async () => {
    const v2 = await h.send('POST', '/api/v1/prom/write', snappyCompress(Buffer.alloc(0)), {
      headers: { 'content-type': 'application/x-protobuf;proto=io.prometheus.write.v2.Request', 'content-encoding': 'snappy' },
    });
    expect(v2.statusCode).toBe(415);
    expect(v2.json().error).toMatch(/2\.0/);
    const corrupt = await h.send('POST', '/api/v1/prom/write', Buffer.from([0x20, 0x01, 0x02]), {
      headers: { 'content-type': 'application/x-protobuf', 'content-encoding': 'snappy' },
    });
    expect(corrupt.statusCode).toBe(400);
    const json = await h.send('POST', '/api/v1/prom/write', '{}', { headers: { 'content-type': 'application/json' } });
    expect(json.statusCode).toBe(415);
    const invalid = await write(series({ __name__: 'broken_total' }, sample(Infinity, T_MS), sample(-1, T_MS + 1)));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatch(/infinite|negative/);
    expect(stores.metrics).toEqual([]);
  });

  it('keeps counter increments when storage fails and the sender retries', async () => {
    const counter = { __name__: 'retries_total', job: 'r' };
    await write(series(counter, sample(100, T_MS), sample(110, T_MS + 1000)));
    expect(stores.metrics.map((m) => m.value)).toEqual([10]);
    stores.reset();
    stores.mode = 'throw';
    const failed = await write(series(counter, sample(150, T_MS + 2000)));
    expect(failed.statusCode).toBe(503);
    expect(failed.headers['retry-after']).toBe('30');
    stores.mode = 'accept';
    const retried = await write(series(counter, sample(150, T_MS + 2000)));
    expect(retried.statusCode).toBe(204);
    expect(stores.metrics.map((m) => m.value)).toEqual([40]);
  });
});
