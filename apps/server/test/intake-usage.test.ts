import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageMeter } from '../src/telemetry/intake/usage';
import { bootIntake, type Harness, type Json, otlp, pb } from './intake-helpers';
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

describe('ingest keys API', () => {
  it('creates, lists, renames and revokes keys with audit entries', async () => {
    const created = await h.api<{ key: Json; token: string }>('POST', '/ingest-keys', { name: '  Production collector ' });
    expect(created.key).toMatchObject({ name: 'Production collector', prefix: created.token.slice(0, 12), createdBy: { name: 'Olive Owner' }, lastUsedAt: null });
    const list = await h.api<Json[]>('GET', '/ingest-keys');
    expect(list.map((k) => k.name)).toEqual(['Test key', 'Production collector']);
    // The token is never returned again.
    expect(JSON.stringify(list)).not.toContain(created.token);

    const renamed = await h.api<Json>('PATCH', `/ingest-keys/${created.key.id}`, { name: 'Edge collector' });
    expect(renamed.name).toBe('Edge collector');
    expect(await h.api('DELETE', `/ingest-keys/${created.key.id}`)).toEqual({ ok: true });
    expect((await h.apiRaw('DELETE', `/ingest-keys/${created.key.id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('PATCH', `/ingest-keys/${created.key.id}`, { name: 'x' })).statusCode).toBe(404);

    const { entries } = await h.api<{ entries: Json[] }>('GET', '/audit?entityType=ingest_key');
    expect(entries.filter((e) => e.entityId === created.key.id).map((e) => [e.action, e.meta])).toEqual([
      ['delete', { name: 'Edge collector' }],
      ['update', { name: 'Edge collector' }],
      ['create', { name: 'Production collector' }],
    ]);
  });

  it('validates input and is admin only', async () => {
    expect((await h.apiRaw('POST', '/ingest-keys', { name: '   ' })).statusCode).toBe(400);
    const responder = await h.addUser('Rex', 'responder');
    expect((await h.apiRaw('GET', '/ingest-keys', undefined, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/ingest-keys', { name: 'Nope' }, responder.cookie)).statusCode).toBe(403);
  });
});

describe('usage accounting', () => {
  const T = Date.now() - 1000;

  let usageTo = 0;
  async function usage(): Promise<Json> {
    usageTo = Date.now() + 60_000;
    return h.api('GET', `/telemetry/usage?from=${T - 3 * 3_600_000}&to=${usageTo}`);
  }

  it('counts records, bytes and rejections per signal and source', async () => {
    const before = await usage();
    expect(before.totals).toEqual({ count: 0, bytes: 0, rejected: 0 });
    expect(before.bySignal.map((s: Json) => s.key)).toEqual(['metrics', 'logs', 'spans', 'profiles']);
    expect(before.bySource).toEqual([]);
    expect(before.step).toBe(3_600_000);
    expect(before.bySignal[0].points.length).toBeGreaterThanOrEqual(3);

    const logs = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [1, 2, 3].map((i) => ({ body: { stringValue: `line ${i}` } })) }] }] });
    expect((await h.send('POST', '/v1/logs', logs, { headers: { 'content-type': 'application/json' } })).statusCode).toBe(200);

    const series = JSON.stringify({ series: [{ metric: 'a', points: [[T / 1000, 1], [T / 1000 + 1, 2]] }, { metric: '', points: [[T / 1000, 1]] }] });
    expect((await h.send('POST', '/api/v1/series', series, { headers: { 'content-type': 'application/json' } })).statusCode).toBe(202);

    const span = pb.msg(2, pb.hex(1, 'ab'.repeat(16)), pb.hex(2, 'cd'.repeat(8)), pb.string(5, 'op'), pb.fixed64(7, BigInt(T) * 1_000_000n));
    const traces = pb.msg(1, otlp.resource({ 'service.name': 'svc' }), pb.msg(2, span));
    expect((await h.send('POST', '/v1/traces', traces, { headers: { 'content-type': 'application/x-protobuf' } })).statusCode).toBe(200);

    stores.mode = { reject: 1 };
    const two = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'a' } }, { body: { stringValue: 'b' } }] }] }] });
    expect((await h.send('POST', '/v1/logs', two, { headers: { 'content-type': 'application/json' } })).statusCode).toBe(200);

    // A store failure (503) is retried by the client and not counted.
    stores.mode = 'throw';
    expect((await h.send('POST', '/v1/logs', two, { headers: { 'content-type': 'application/json' } })).statusCode).toBe(503);

    const after = await usage();
    const bytes = { logs: Buffer.byteLength(logs) + Buffer.byteLength(two), metrics: Buffer.byteLength(series), spans: traces.length };
    expect(after.totals).toEqual({ count: 9, bytes: bytes.logs + bytes.metrics + bytes.spans, rejected: 2 });
    const bySignal = Object.fromEntries(after.bySignal.map((s: Json) => [s.key, { count: s.count, bytes: s.bytes, rejected: s.rejected }]));
    expect(bySignal).toEqual({
      metrics: { count: 3, bytes: bytes.metrics, rejected: 1 },
      logs: { count: 5, bytes: bytes.logs, rejected: 1 },
      spans: { count: 1, bytes: bytes.spans, rejected: 0 },
      profiles: { count: 0, bytes: 0, rejected: 0 },
    });
    expect(after.bySource.map((s: Json) => [s.key, s.count, s.signals])).toEqual([
      ['otlp', 6, ['logs', 'spans']],
      ['datadog', 3, ['metrics']],
    ]);
    const logsPoints = after.bySignal[1].points as Json[];
    expect(logsPoints.reduce((n, p) => n + p.count, 0)).toBe(5);
    // The range ends a minute from now, so near the top of the hour it includes the next hour's bucket.
    expect(logsPoints.at(-1)!.t).toBeLessThanOrEqual(usageTo);

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    const otlpSource = sources.find((s) => s.source === 'otlp')!;
    expect(otlpSource).toMatchObject({ signals: ['logs', 'spans'], lastDay: 6, bytesLastDay: bytes.logs + bytes.spans, rejectedLastDay: 1 });
    expect(otlpSource.lastHour).toBeGreaterThanOrEqual(5);
    expect(Math.abs(Date.parse(otlpSource.lastSeenAt) - Date.now())).toBeLessThan(60_000);
    expect(sources.find((s) => s.source === 'datadog')).toMatchObject({ signals: ['metrics'], lastDay: 3, rejectedLastDay: 1 });
  });

  it('validates time ranges', async () => {
    expect((await h.apiRaw('GET', '/telemetry/usage?from=yesterday')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', `/telemetry/usage?from=${Date.now()}&to=${Date.now() - 1000}`)).statusCode).toBe(400);
    const iso = await h.api<Json>('GET', `/telemetry/usage?from=${new Date(Date.now() - 30 * 86_400_000).toISOString()}`);
    expect(iso.step).toBe(6 * 3_600_000);
    const viewer = await h.addUser('Vic', 'viewer');
    expect((await h.apiRaw('GET', '/telemetry/usage', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('GET', '/telemetry/sources', undefined, viewer.cookie)).statusCode).toBe(200);
  });

  it('adds up flushes and keeps counters when a flush fails', async () => {
    const warn = vi.fn();
    let fail = true;
    const inserts: unknown[] = [];
    const db = {
      insert: () => ({
        values: (v: unknown) => ({
          onConflictDoUpdate: async () => {
            if (fail) throw new Error('db down');
            inserts.push(v);
          },
        }),
      }),
    };
    const meter = new UsageMeter({ db, log: { warn, info: warn, error: warn, debug: warn } } as never);
    meter.record('logs', 'loki', 2, 100, 0, T);
    meter.record('logs', 'loki', 3, 50, 1, T + 1);
    meter.record('metrics', 'statsd', 0, 0, 0, T);
    expect(meter.pendingBuckets).toBe(1);
    await expect(meter.flush()).rejects.toThrow('db down');
    expect(meter.pendingBuckets).toBe(1);
    meter.record('logs', 'loki', 1, 10, 0, T + 2);
    fail = false;
    await meter.close();
    expect(inserts).toEqual([[expect.objectContaining({ signal: 'logs', source: 'loki', count: 6, bytes: 160, rejected: 1, lastSeenAt: new Date(T + 2) })]]);
    expect(meter.pendingBuckets).toBe(0);
  });
});

describe('retention and setup', () => {
  it('reads and updates retention within limits', async () => {
    const initial = await h.api<Json>('GET', '/telemetry/retention');
    expect(initial).toEqual({
      retention: { metricsRawDays: 3, metricsRollupDays: 90, logsDays: 7, spansDays: 7, llmDays: 30, profilesDays: 7 },
      defaults: { metricsRawDays: 3, metricsRollupDays: 90, logsDays: 7, spansDays: 7, llmDays: 30, profilesDays: 7 },
      limits: { metricsRawDays: [1, 30], metricsRollupDays: [1, 800], logsDays: [1, 400], spansDays: [1, 400], llmDays: [1, 400], profilesDays: [1, 90] },
    });
    const updated = await h.api<Json>('PUT', '/telemetry/retention', { logsDays: 30, spansDays: 14 });
    expect(updated.retention).toEqual({ metricsRawDays: 3, metricsRollupDays: 90, logsDays: 30, spansDays: 14, llmDays: 30, profilesDays: 7 });
    expect((await h.api<Json>('GET', '/telemetry/retention')).retention.logsDays).toBe(30);

    const { entries } = await h.api<{ entries: Json[] }>('GET', '/audit?entityType=telemetry_retention');
    expect(entries[0]).toMatchObject({ action: 'update', meta: { logsDays: { from: 7, to: 30 }, spansDays: { from: 7, to: 14 } } });

    for (const bad of [{ logsDays: 0 }, { spansDays: 401 }, { metricsRawDays: 2.5 }, { logsDays: '30' }]) {
      const res = await h.apiRaw('PUT', '/telemetry/retention', bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    const responder = await h.addUser('Ron', 'responder');
    expect((await h.apiRaw('PUT', '/telemetry/retention', { logsDays: 1 }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', '/telemetry/retention', undefined, responder.cookie)).statusCode).toBe(200);
  });

  it('describes how to send data', async () => {
    const setup = await h.api<Json>('GET', '/telemetry/setup');
    expect(setup).toMatchObject({
      baseUrl: 'http://opsvorn.test',
      endpoints: { otlpTraces: '/v1/traces', otlpLogs: '/v1/logs', datadogSeriesV2: '/api/v2/series', loki: '/loki/api/v1/push' },
      statsd: { enabled: false, port: null },
      limits: { maxBodyBytes: 16 * 1024 * 1024, maxDecompressedBytes: 64 * 1024 * 1024 },
      corsOrigins: [],
    });
  });
});
