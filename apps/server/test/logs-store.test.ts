import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { rows } from '../src/api/helpers';
import { logPipelines, logs } from '../src/db/schema';
import type { LogProcessor } from '../src/shared/logs';
import { invalidatePipelines, pipelineStats } from '../src/telemetry/logs/pipelines';
import { logRetentionDays, maintainLogs, pruneLogs, writeLogs } from '../src/telemetry/logs/store';
import { setTelemetryRetention } from '../src/telemetry/retention';
import type { LogInput } from '../src/telemetry/types';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
});

afterAll(async () => {
  await opsvorn?.close();
});

const MINUTE = 60_000;
const DAY = 86_400_000;

function rec(over: Partial<LogInput> = {}): LogInput {
  return {
    timestamp: Date.now() - MINUTE,
    status: 'info',
    message: 'hello world',
    service: 'web',
    host: 'web-1',
    source: 'app',
    env: 'prod',
    attributes: {},
    tags: {},
    traceId: null,
    spanId: null,
    ...over,
  };
}

async function stored(where = sql`true`) {
  return opsvorn.ctx.db.select().from(logs).where(where).orderBy(asc(logs.id));
}

async function clearLogs() {
  await opsvorn.ctx.db.delete(logs);
}

async function setPipelines(defs: Array<{ name: string; filter?: string; enabled?: boolean; processors: LogProcessor[] }>) {
  await opsvorn.ctx.db.delete(logPipelines);
  if (defs.length > 0) {
    await opsvorn.ctx.db.insert(logPipelines).values(
      defs.map((d, i) => ({
        name: d.name,
        filter: d.filter ?? '',
        enabled: d.enabled ?? true,
        position: i,
        processors: d.processors as unknown as Record<string, unknown>[],
      })),
    );
  }
  invalidatePipelines(opsvorn.ctx);
}

describe('writeLogs', () => {
  it('normalizes fields, statuses and ids', async () => {
    await clearLogs();
    const ts = Date.now() - 5 * MINUTE + 0.7;
    const result = await writeLogs(opsvorn.ctx, [
      rec({
        timestamp: ts,
        status: 'WARNING' as never,
        message: 'disk almost full\u0000',
        service: '  billing  ',
        host: '',
        env: null,
        attributes: { disk: { used: 0.93 }, big: 10n as never, when: new Date(0) as never, bad: Number.NaN },
        tags: { team: 'core', region: 'eu-1' },
        traceId: '4BF92F3577B34DA6A3CE929D0E0E4736',
        spanId: '00F067AA0BA902B7',
      }),
      rec({ status: 'nonsense' as never, message: 'fallback status' }),
    ]);
    expect(result).toEqual({ accepted: 2, rejected: 0 });

    const [a, b] = await stored();
    expect(a).toMatchObject({
      status: 'warn',
      message: 'disk almost full',
      service: 'billing',
      host: null,
      env: null,
      tags: { team: 'core', region: 'eu-1' },
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
    });
    // Fractional milliseconds round to the nearest millisecond.
    expect(a!.ts.getTime()).toBe(Math.round(ts));
    expect(a!.attributes).toEqual({ disk: { used: 0.93 }, big: '10', when: '1970-01-01T00:00:00.000Z', bad: null });
    expect(a!.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(b!.status).toBe('info');
  });

  it('parses JSON messages into attributes and reserved fields', async () => {
    await clearLogs();
    const when = Date.now() - 3 * MINUTE;
    const result = await writeLogs(opsvorn.ctx, [
      rec({
        service: null,
        message: JSON.stringify({
          level: 'error',
          msg: 'payment declined',
          service: 'payments',
          trace_id: '0af7651916cd43dd8448eb211c80319c',
          span_id: 'b7ad6b7169203331',
          timestamp: new Date(when).toISOString(),
          card: { brand: 'visa' },
          amount: 42.5,
        }),
      }),
      // Attributes present: the message stays as sent.
      rec({ message: '{"level":"error","msg":"kept"}', attributes: { a: 1 } }),
    ]);
    expect(result.accepted).toBe(2);
    const [parsed, kept] = await stored();
    expect(parsed).toMatchObject({
      message: 'payment declined',
      status: 'error',
      service: 'payments',
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
    });
    expect(parsed!.ts.getTime()).toBe(when);
    expect(parsed!.attributes).toMatchObject({ card: { brand: 'visa' }, amount: 42.5, level: 'error' });
    expect(parsed!.attributes).not.toHaveProperty('msg');
    expect(kept).toMatchObject({ message: '{"level":"error","msg":"kept"}', status: 'info', attributes: { a: 1 } });
  });

  it('truncates oversized messages and attributes and marks them', async () => {
    await clearLogs();
    const huge = 'x'.repeat(70 * 1024);
    const result = await writeLogs(opsvorn.ctx, [
      rec({ message: huge }),
      rec({ message: 'many attributes', attributes: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, 'v'.repeat(1000)])) }),
    ]);
    expect(result.accepted).toBe(2);
    const [long, wide] = await stored();
    expect(long!.message.length).toBe(64 * 1024);
    expect(long!.attributes._truncated).toEqual(['message']);
    expect(wide!.attributes._truncated).toEqual(['attributes']);
    expect(JSON.stringify(wide!.attributes).length).toBeLessThanOrEqual(64 * 1024 + 100);
    expect(Object.keys(wide!.attributes).length).toBeGreaterThan(30);
  });

  it('clamps future timestamps and rejects logs older than the retention', async () => {
    await clearLogs();
    const before = Date.now();
    const result = await writeLogs(opsvorn.ctx, [
      rec({ message: 'from the future', timestamp: Date.now() + 2 * 60 * MINUTE }),
      rec({ message: 'slightly ahead', timestamp: Date.now() + 2 * MINUTE }),
      rec({ message: 'ancient', timestamp: Date.now() - 30 * DAY }),
      null as never,
      'nope' as never,
      rec({ message: 'string timestamp', timestamp: new Date(before - MINUTE).toISOString() as never }),
    ]);
    expect(result.accepted).toBe(3);
    expect(result.rejected).toBe(3);
    expect(result.errors).toHaveLength(3);
    expect(result.errors![0]).toMatch(/^log 2: timestamp .* older than the log retention$/);
    expect(result.errors![1]).toBe('log 3: not an object');

    const list = await stored();
    const byMessage = Object.fromEntries(list.map((r) => [r.message, r.ts.getTime()]));
    expect(byMessage['from the future']).toBeGreaterThanOrEqual(before);
    expect(byMessage['from the future']).toBeLessThanOrEqual(Date.now());
    expect(byMessage['slightly ahead']).toBeGreaterThan(Date.now());
    expect(byMessage['string timestamp']).toBe(before - MINUTE);
  });

  it('gives logs that differ only in variable parts the same fingerprint', async () => {
    await clearLogs();
    await writeLogs(opsvorn.ctx, [
      rec({ message: 'user 42 logged in from 10.0.0.7 in 35ms' }),
      rec({ message: 'user 1337 logged in from 192.168.1.20 in 4ms' }),
      rec({ message: 'user 42 logged in from 10.0.0.7 in 35ms', service: 'admin' }),
      rec({ message: 'user 42 logged out' }),
    ]);
    const [a, b, otherService, otherMessage] = await stored();
    expect(a!.fingerprint).toBe(b!.fingerprint);
    expect(otherService!.fingerprint).not.toBe(a!.fingerprint);
    expect(otherMessage!.fingerprint).not.toBe(a!.fingerprint);
  });

  it('stores large batches in chunks', async () => {
    await clearLogs();
    const now = Date.now();
    const batch = Array.from({ length: 2500 }, (_, i) =>
      rec({ timestamp: now - (2500 - i) * 10, message: `request ${i} done`, attributes: { i }, tags: { shard: String(i % 4) } }),
    );
    const result = await writeLogs(opsvorn.ctx, batch);
    expect(result).toEqual({ accepted: 2500, rejected: 0 });
    const [count] = await opsvorn.ctx.db.select({ n: sql<number>`count(*)::int` }).from(logs);
    expect(count!.n).toBe(2500);
    const last = await opsvorn.ctx.db.select().from(logs).where(sql`${logs.attributes}->>'i' = '2499'`);
    expect(last[0]?.message).toBe('request 2499 done');
  });

  it('accepts an empty batch', async () => {
    expect(await writeLogs(opsvorn.ctx, [])).toEqual({ accepted: 0, rejected: 0 });
  });
});

describe('pipelines at intake', () => {
  it('applies pipelines in order and picks up changes after invalidation', async () => {
    await clearLogs();
    await setPipelines([
      {
        name: 'nginx',
        filter: 'source:nginx',
        processors: [
          { type: 'grok', source: 'message', rules: ['%{IPV4:client} %{WORD:http.method} %{URIPATH:http.path} %{INT:http.status_code:int}'] },
          { type: 'category', target: 'http.status_class', rules: [{ query: '@http.status_code:>=500', value: '5xx' }, { query: '@http.status_code:>=400', value: '4xx' }, { query: '*', value: 'ok' }] },
        ],
      },
      { name: 'tags', processors: [{ type: 'add_tag', tags: { pipeline: 'seen' } }] },
    ]);
    const first = await writeLogs(opsvorn.ctx, [
      rec({ source: 'nginx', message: '10.0.0.1 GET /api/orders 502' }),
      rec({ source: 'app', message: '10.0.0.1 GET /api/orders 502' }),
    ]);
    expect(first.accepted).toBe(2);
    const [nginx, app] = await stored();
    expect(nginx!.attributes).toMatchObject({ client: '10.0.0.1', http: { method: 'GET', path: '/api/orders', status_code: 502, status_class: '5xx' } });
    expect(nginx!.tags.pipeline).toBe('seen');
    expect(app!.attributes).toEqual({});
    expect(app!.tags.pipeline).toBe('seen');

    // The pipelines are cached: a change only applies once invalidated.
    await opsvorn.ctx.db.update(logPipelines).set({ enabled: false }).where(eq(logPipelines.name, 'tags'));
    await writeLogs(opsvorn.ctx, [rec({ message: 'still cached' })]);
    invalidatePipelines(opsvorn.ctx);
    await writeLogs(opsvorn.ctx, [rec({ message: 'after invalidation' })]);
    const list = await stored(sql`${logs.message} in ('still cached', 'after invalidation')`);
    expect(list.map((r) => [r.message, r.tags.pipeline ?? null])).toEqual([
      ['still cached', 'seen'],
      ['after invalidation', null],
    ]);
  });

  it('counts dropped logs as accepted and keeps going when a processor fails', async () => {
    await clearLogs();
    await setPipelines([
      {
        name: 'Noise',
        processors: [
          { type: 'exclusion', query: 'status:debug', rate: 0 },
          { type: 'arithmetic', expression: '@a / @b', target: 'ratio' },
          { type: 'set_attribute', attributes: { checked: true } },
        ],
      },
    ]);
    const result = await writeLogs(opsvorn.ctx, [
      rec({ status: 'debug', message: 'chatty' }),
      rec({ message: 'needs ratio', attributes: { a: 1, b: 'zero' } }),
      rec({ message: 'has ratio', attributes: { a: 3, b: 4 } }),
    ]);
    expect(result).toEqual({ accepted: 3, rejected: 0 });
    const list = await stored();
    expect(list.map((r) => r.message)).toEqual(['needs ratio', 'has ratio']);
    expect(list[1]!.attributes).toMatchObject({ ratio: 0.75, checked: true });
    expect(list[0]!.attributes.checked).toBe(true);
    const pipeline = await opsvorn.ctx.db.select().from(logPipelines);
    const stats = pipelineStats(opsvorn.ctx, pipeline[0]!.id);
    expect(stats.processed).toBe(3);
    expect(stats.dropped).toBe(1);
    await setPipelines([]);
  });
});

describe('retention', () => {
  it('prunes logs older than the retention in batches', async () => {
    await clearLogs();
    const now = Date.now();
    const old = Array.from({ length: 250 }, (_, i) => ({ ts: new Date(now - 10 * DAY - i * MINUTE), message: `old ${i}`, attributes: {}, tags: {} }));
    const fresh = Array.from({ length: 20 }, (_, i) => ({ ts: new Date(now - 2 * DAY - i * MINUTE), message: `fresh ${i}`, attributes: {}, tags: {} }));
    await opsvorn.ctx.db.insert(logs).values([...old, ...fresh]);

    await setTelemetryRetention(opsvorn.ctx, { logsDays: 3 });
    expect(await pruneLogs(opsvorn.ctx, now, { batchSize: 100 })).toBe(250);
    expect(await logRetentionDays(opsvorn.ctx)).toBe(3);
    const [left] = await opsvorn.ctx.db.select({ n: sql<number>`count(*)::int` }).from(logs);
    expect(left!.n).toBe(20);

    // Shorter retention: intake now rejects what pruning would delete.
    await setTelemetryRetention(opsvorn.ctx, { logsDays: 1 });
    expect(await pruneLogs(opsvorn.ctx, now)).toBe(20);
    const result = await writeLogs(opsvorn.ctx, [rec({ timestamp: now - 2 * DAY })]);
    expect(result.rejected).toBe(1);
    await setTelemetryRetention(opsvorn.ctx, { logsDays: 7 });
    await pruneLogs(opsvorn.ctx);
  });

  it('vacuums the logs table on PGlite at most hourly', async () => {
    const now = Date.now();
    if (opsvorn.ctx.dbKind !== 'pglite') {
      expect(await maintainLogs(opsvorn.ctx, now)).toBe(false);
      return;
    }
    expect(await maintainLogs(opsvorn.ctx, now)).toBe(true);
    expect(await maintainLogs(opsvorn.ctx, now + 30 * MINUTE)).toBe(false);
    await writeLogs(opsvorn.ctx, Array.from({ length: 20 }, (_, i) => rec({ message: `vacuum ${i}` })));
    expect(await maintainLogs(opsvorn.ctx, now + 61 * MINUTE)).toBe(true);
    const [stats] = rows<{ n: number }>(await opsvorn.ctx.db.execute(sql`select count(*)::int as n from pg_stats where tablename = 'logs'`));
    expect(stats!.n).toBeGreaterThan(0);
  });
});
