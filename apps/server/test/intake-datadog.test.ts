import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { supportsZstd } from '../src/telemetry/intake/body';
import { bootIntake, type Harness, pb } from './intake-helpers';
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

/** Sends like the Datadog Agent / API clients do: key in DD-API-KEY. */
const dd = (url: string, payload: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  h.send('POST', url, typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload), { key: null, headers: { 'dd-api-key': h.key, ...headers } });

const NOW_SEC = Math.floor(Date.now() / 1000) - 60;
const NOW_MS = NOW_SEC * 1000 + 123;

describe('Datadog metrics', () => {
  it('accepts v1 series', async () => {
    const res = await dd('/api/v1/series', {
      series: [
        { metric: 'system.load.1', points: [[NOW_SEC, 0.5], [NOW_SEC + 10, '0.75']], type: 'gauge', host: 'web-1', tags: ['env:prod', 'role:web', 'canary'], device: '/dev/sda' },
        { metric: 'app.requests', points: [[NOW_SEC, 12]], type: 'count', interval: 10, tags: ['host:web-2'] },
        { metric: 'app.rate', points: [[NOW_SEC, 1.5]], type: 'rate' },
        { metric: '', points: [[NOW_SEC, 1]] },
        { metric: 'nulls', points: [[NOW_SEC, null]] },
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({});
    expect(stores.metrics).toEqual([
      { name: 'system.load.1', kind: 'gauge', timestamp: NOW_SEC * 1000, value: 0.5, tags: { env: 'prod', role: 'web', canary: '', device: '/dev/sda' }, host: 'web-1' },
      { name: 'system.load.1', kind: 'gauge', timestamp: (NOW_SEC + 10) * 1000, value: 0.75, tags: { env: 'prod', role: 'web', canary: '', device: '/dev/sda' }, host: 'web-1' },
      { name: 'app.requests', kind: 'count', timestamp: NOW_SEC * 1000, value: 12, tags: {}, host: 'web-2' },
      { name: 'app.rate', kind: 'rate', timestamp: NOW_SEC * 1000, value: 1.5, tags: {}, host: null },
    ]);
  });

  it('rejects payloads without any usable series', async () => {
    const res = await dd('/api/v1/series', { series: [{ metric: '', points: [[NOW_SEC, 1]] }] });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'series without a metric name', errors: ['series without a metric name'] });

    const shape = await dd('/api/v1/series', { series: 'nope' });
    expect(shape.statusCode).toBe(400);
    expect(shape.json().error).toMatch(/"series" must be an array/);

    const proto = await dd('/api/v1/series', Buffer.from([1, 2, 3]), { 'content-type': 'application/x-protobuf' });
    expect(proto.statusCode).toBe(415);
    expect(stores.calls).toBe(0);
  });

  it('accepts v2 series as JSON', async () => {
    const res = await dd('/api/v2/series', {
      series: [
        {
          metric: 'kafka.lag',
          type: 3,
          points: [{ timestamp: NOW_SEC, value: 42 }],
          resources: [
            { name: 'broker-1', type: 'host' },
            { name: 'payments', type: 'service' },
          ],
          tags: ['cluster:main'],
          unit: 'message',
        },
        { metric: 'jobs.run', type: 1, points: [{ timestamp: NOW_SEC, value: 3 }] },
        { metric: 'bad', points: [{ timestamp: NOW_SEC, value: 'x' }] },
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(stores.metrics).toEqual([
      { name: 'kafka.lag', kind: 'gauge', timestamp: NOW_SEC * 1000, value: 42, tags: { cluster: 'main', service: 'payments' }, host: 'broker-1', unit: 'message' },
      { name: 'jobs.run', kind: 'count', timestamp: NOW_SEC * 1000, value: 3, tags: {}, host: null, unit: null },
    ]);
  });

  it('accepts v2 series as compressed protobuf (Datadog Agent)', async () => {
    const series = pb.msg(
      1,
      pb.msg(1, pb.string(1, 'host'), pb.string(2, 'agent-host')),
      pb.string(2, 'datadog.agent.running'),
      pb.string(3, 'version:7.60.0'),
      pb.msg(4, pb.double(1, 1), pb.uint(2, NOW_SEC)),
      pb.uint(5, 3),
      pb.uint(8, 15),
    );
    const res = await dd('/api/v2/series', zlib.deflateSync(series), { 'content-type': 'application/x-protobuf', 'content-encoding': 'deflate' });
    expect(res.statusCode).toBe(202);
    expect(stores.metrics).toEqual([
      { name: 'datadog.agent.running', kind: 'gauge', timestamp: NOW_SEC * 1000, value: 1, tags: { version: '7.60.0' }, host: 'agent-host', unit: null },
    ]);

    if (!supportsZstd) {
      const zstd = await dd('/api/v2/series', Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), { 'content-type': 'application/x-protobuf', 'content-encoding': 'zstd' });
      expect(zstd.statusCode).toBe(415);
      expect(zstd.json().error).toMatch(/zstd/);
    }
  });

  it('accepts sketches, distribution points and service checks', async () => {
    const sketch = pb.msg(
      1,
      pb.string(1, 'request.latency'),
      pb.string(2, 'web-3'),
      pb.string(4, 'env:prod'),
      pb.msg(7, pb.uint(1, NOW_SEC), pb.uint(2, 5), pb.double(3, 0.01), pb.double(4, 0.5), pb.double(5, 0.1), pb.double(6, 0.5)),
    );
    expect((await dd('/api/beta/sketches', zlib.gzipSync(sketch), { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' })).statusCode).toBe(202);
    expect((await dd('/api/v1/distribution_points', { series: [{ metric: 'payload.size', points: [[NOW_SEC, [10, 20, 30]]], tags: ['env:dev'], host: 'h1' }] })).statusCode).toBe(202);
    const checks = await dd('/api/v1/check_run', [
      { check: 'app.can_connect', host_name: 'db-1', status: 2, timestamp: NOW_SEC, tags: ['db:main'] },
      { check: 'x', status: 9 },
    ]);
    expect(checks.statusCode).toBe(202);
    expect(stores.metrics).toEqual([
      { name: 'request.latency', kind: 'distribution', timestamp: NOW_SEC * 1000, value: 0.1, summary: { count: 5, sum: 0.5, min: 0.01, max: 0.5 }, tags: { env: 'prod' }, host: 'web-3' },
      { name: 'payload.size', kind: 'distribution', timestamp: NOW_SEC * 1000, value: 20, summary: { count: 3, sum: 60, min: 10, max: 30 }, tags: { env: 'dev' }, host: 'h1' },
      { name: 'app.can_connect.status', kind: 'gauge', timestamp: NOW_SEC * 1000, value: 2, tags: { db: 'main' }, host: 'db-1' },
    ]);
  });

  it('validates keys and accepts agent metadata', async () => {
    const ok = await h.send('GET', '/api/v1/validate', undefined, { key: null, headers: { 'dd-api-key': h.key } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ valid: true });
    const bad = await h.send('GET', '/api/v1/validate', undefined, { key: null, headers: { 'dd-api-key': 'vgi_nope' } });
    expect(bad.statusCode).toBe(401);
    for (const path of ['/intake', '/api/v1/metadata', '/api/v2/host_metadata']) {
      expect((await dd(path, { internalHostname: 'web-1' })).statusCode).toBe(202);
    }
    expect(stores.calls).toBe(0);
  });
});

describe('Datadog logs', () => {
  const traceHex = BigInt('1234567890123456789').toString(16).padStart(32, '0');

  it('accepts a JSON array with defaults from the query string', async () => {
    const res = await dd('/api/v2/logs?service=web&ddtags=region:eu', [
      {
        message: 'GET /health 200',
        status: 'info',
        service: 'checkout',
        hostname: 'web-1',
        ddsource: 'nginx',
        ddtags: 'env:prod,team:core,canary',
        timestamp: NOW_MS,
        'http.status_code': 200,
        'dd.trace_id': '1234567890123456789',
        'dd.span_id': '987654321',
      },
      { msg: 'disk almost full', level: 'WARNING', host: 'db-1', timestamp: NOW_SEC, env: 'staging' },
      { message: '{"level":"error","msg":"nested json","user":"ada"}', date: new Date(NOW_MS).toISOString() },
    ]);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({});
    expect(stores.logs).toEqual([
      {
        timestamp: NOW_MS,
        status: 'info',
        message: 'GET /health 200',
        service: 'checkout',
        host: 'web-1',
        source: 'nginx',
        env: 'prod',
        attributes: { 'http.status_code': 200, 'dd.trace_id': '1234567890123456789', 'dd.span_id': '987654321' },
        tags: { region: 'eu', team: 'core', canary: '' },
        traceId: traceHex,
        spanId: (987654321).toString(16).padStart(16, '0'),
      },
      { timestamp: NOW_SEC * 1000, status: 'warn', message: 'disk almost full', service: 'web', host: 'db-1', source: null, env: 'staging', attributes: {}, tags: { region: 'eu' }, traceId: null, spanId: null },
      { timestamp: NOW_MS, status: 'error', message: 'nested json', service: 'web', host: null, source: null, env: null, attributes: { user: 'ada' }, tags: { region: 'eu' }, traceId: null, spanId: null },
    ]);
  });

  it('accepts a single gzipped object, NDJSON and plain text', async () => {
    const one = await dd('/api/v2/logs', zlib.gzipSync(JSON.stringify({ message: 'single', status: 'error', service: 'api' })), {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    });
    expect(one.statusCode).toBe(202);

    const ndjson = await dd('/api/v2/logs', '{"message":"first","status":"debug"}\n{"message": broken\n\nplain line\n', { 'content-type': 'application/x-ndjson' });
    expect(ndjson.statusCode).toBe(202);

    const text = await dd('/api/v2/logs?ddsource=syslog&hostname=box&service=cron', 'job started\r\n{"not":"parsed"}\njob finished\n', { 'content-type': 'text/plain' });
    expect(text.statusCode).toBe(202);

    expect(stores.logs.map((l) => [l.message, l.status, l.service, l.host, l.source])).toEqual([
      ['single', 'error', 'api', null, null],
      ['first', 'debug', null, null, null],
      ['plain line', 'info', null, null, null],
      ['job started', 'info', 'cron', 'box', 'syslog'],
      ['{"not":"parsed"}', 'info', 'cron', 'box', 'syslog'],
      ['job finished', 'info', 'cron', 'box', 'syslog'],
    ]);
    // A JSON line without a message key keeps its text and is parsed into attributes.
    expect(stores.logs[4]!.attributes).toEqual({ not: 'parsed' });
  });

  it('reads the level of a JSON line that has pino levels or an HTTP status', async () => {
    await dd('/api/v2/logs', [{ message: '{"level":30,"msg":"listening"}' }, { message: '{"level":50,"msg":"boom"}' }, { message: '{"status":404,"severity":"WARNING","msg":"GET /"}' }]);
    expect(stores.logs.map((l) => [l.message, l.status, l.attributes])).toEqual([
      ['listening', 'info', {}],
      ['boom', 'error', {}],
      ['GET /', 'warn', { status: 404 }],
    ]);
  });

  it('rejects invalid JSON and unsupported types', async () => {
    const bad = await dd('/api/v2/logs', '{"message": ');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/invalid JSON/i);
    const proto = await dd('/api/v2/logs', Buffer.from([1]), { 'content-type': 'application/x-protobuf' });
    expect(proto.statusCode).toBe(415);
    expect(stores.calls).toBe(0);
  });

  it('serves the legacy /v1/input intake with the key in the path', async () => {
    const res = await h.send('POST', `/v1/input/${h.key}?ddsource=legacy`, 'hello from the past', { key: null, headers: { 'content-type': 'text/plain' } });
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toEqual([expect.objectContaining({ message: 'hello from the past', source: 'legacy' })]);
  });
});
