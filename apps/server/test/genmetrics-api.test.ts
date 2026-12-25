import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog, metricMetadata } from '../src/db/schema';
import type { GenMetricDetail, GenMetricFieldsResult, GenMetricListItem, GenMetricPreviewResult } from '../src/shared/genmetrics';
import { flushGenMetrics, startGenMetrics, stopGenMetrics } from '../src/telemetry/genmetrics/live';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { bootApm, type Session } from './apm-fixtures';
import { logRec, totals } from './genmetrics-helpers';

let s: Session;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };

beforeAll(async () => {
  s = await bootApm();
  viewer = await s.addUser('Vera', 'viewer');
  responder = await s.addUser('Rory', 'responder');
  await startGenMetrics(s.opsvorn.ctx);
});

afterAll(async () => {
  if (s) await stopGenMetrics(s.opsvorn.ctx);
  await s?.opsvorn.close();
});

const base = { source: 'logs', query: 'service:checkout status:error', measure: { type: 'count' }, groupBy: ['@error.kind'] };
const errorOf = async (method: string, url: string, body?: unknown, cookie?: string) => {
  const res = await s.call(method, url, { body, cookie });
  return { status: res.statusCode, error: (res.json() as { error?: string }).error ?? '' };
};

describe('generated metrics API', () => {
  it('lets responders create and change metrics, and viewers read and preview them', async () => {
    expect((await s.call('POST', '/generated-metrics', { body: { ...base, name: 'api.rbac' }, cookie: viewer.cookie })).statusCode).toBe(403);
    const res = await s.call('POST', '/generated-metrics', { body: { ...base, name: 'api.rbac', unit: 'error', description: 'Checkout errors' }, cookie: responder.cookie });
    expect(res.statusCode).toBe(201);
    const created = res.json() as GenMetricListItem;
    expect(created).toMatchObject({
      name: 'api.rbac',
      source: 'logs',
      query: 'service:checkout status:error',
      measure: { type: 'count' },
      groupBy: ['@error.kind'],
      enabled: true,
      status: 'active',
      cardinalityLimit: 2000,
      createdBy: responder.id,
      backfill: { state: 'none' },
    });

    const list = await s.ok<GenMetricListItem[]>('GET', '/generated-metrics', { cookie: viewer.cookie });
    expect(list.map((m) => m.name)).toContain('api.rbac');
    const detail = await s.ok<GenMetricDetail>('GET', `/generated-metrics/${created.id}`, { cookie: viewer.cookie });
    expect(detail.metric.id).toBe(created.id);
    expect(detail.usage).toEqual([]);
    const preview = await s.call('POST', '/generated-metrics/preview', { body: base, cookie: viewer.cookie });
    expect(preview.statusCode).toBe(200);

    for (const [method, url, body] of [
      ['PATCH', `/generated-metrics/${created.id}`, { enabled: false }],
      ['DELETE', `/generated-metrics/${created.id}`, undefined],
      ['POST', `/generated-metrics/${created.id}/backfill`, { hours: 1 }],
      ['POST', `/generated-metrics/${created.id}/backfill/cancel`, undefined],
    ] as const) {
      expect((await s.call(method, url, { body, cookie: viewer.cookie })).statusCode, `${method} ${url}`).toBe(403);
    }

    const [meta] = await s.opsvorn.ctx.db.select().from(metricMetadata).where(eq(metricMetadata.name, 'api.rbac'));
    expect(meta).toMatchObject({ type: 'count', unit: 'error', description: 'Checkout errors' });
  });

  it('rejects bad names, name collisions and bad definitions with clear errors', async () => {
    await writeMetrics(s.opsvorn.ctx, [{ name: 'shop.cpu', kind: 'gauge', value: 1, timestamp: Date.now(), tags: {} }]);
    await s.ok('POST', '/generated-metrics', { body: { ...base, name: 'api.taken' } });

    const cases: Array<[unknown, number, RegExp]> = [
      [{ ...base, name: 'Checkout errors' }, 400, /letters, digits and underscores/],
      [{ ...base, name: 'opsvorn.checkout' }, 400, /reserved/],
      [{ ...base, name: 'api.taken' }, 409, /already exists/],
      [{ ...base, name: 'shop.cpu' }, 409, /already the name of an ingested metric/],
      [{ ...base, name: 'api.bad', query: 'service:(checkout' }, 400, /Invalid filter query at character/],
      [{ ...base, name: 'api.bad', measure: { type: 'errors' } }, 400, /error count measure applies to spans/],
      [{ ...base, name: 'api.bad', measure: { type: 'distribution' } }, 400, /Choose the numeric field/],
      [{ ...base, name: 'api.bad', groupBy: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] }, 400, /Group by at most 10 fields/],
      [{ ...base, name: 'api.bad', groupBy: ['status', 'tags.status'] }, 400, /grouped twice/],
      [{ ...base, name: 'api.bad', source: 'rum', query: 'view.name:Home', measure: { type: 'count', rumEvent: 'session' }, groupBy: [] }, 400, /not known when a session starts/],
      [{ ...base, name: 'api.bad', source: 'metrics' }, 400, /source/],
      [{ ...base, name: 'api.bad', backfill: { hours: 24 * 30 } }, 400, /Backfill at most 15 days/],
    ];
    for (const [body, status, message] of cases) {
      const got = await errorOf('POST', '/generated-metrics', body);
      expect(got.status, JSON.stringify(body)).toBe(status);
      expect(got.error).toMatch(message);
    }

    const preview = await errorOf('POST', '/generated-metrics/preview', { ...base, query: 'status:error AND (' });
    expect(preview.status).toBe(400);
    expect(preview.error).toMatch(/Invalid filter query/);
    expect((await errorOf('GET', '/generated-metrics/fields?source=metrics')).status).toBe(400);
    expect((await errorOf('GET', '/generated-metrics/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('counts events after creation and reports usage, series and volume', async () => {
    const created = await s.ok<GenMetricListItem>('POST', '/generated-metrics', { body: { ...base, name: 'api.checkout.errors' }, cookie: responder.cookie });
    const now = Date.now();
    await writeLogs(s.opsvorn.ctx, [
      logRec({ service: 'checkout', status: 'error', timestamp: now, attributes: { error: { kind: 'card_declined' } } }),
      logRec({ service: 'checkout', status: 'error', timestamp: now, attributes: { error: { kind: 'card_declined' } } }),
      logRec({ service: 'checkout', status: 'error', timestamp: now, attributes: { error: { kind: 'timeout' } } }),
      logRec({ service: 'checkout', status: 'error', timestamp: now }),
      logRec({ service: 'checkout', status: 'info', timestamp: now, attributes: { error: { kind: 'timeout' } } }),
      logRec({ service: 'checkout', status: 'error', timestamp: now - 60_000, attributes: { error: { kind: 'before_creation' } } }),
    ]);
    await flushGenMetrics(s.opsvorn.ctx);

    expect(await totals(s.opsvorn.ctx, 'sum:api.checkout.errors{*} by {error.kind}.as_count()')).toEqual({
      'error.kind:card_declined': 2,
      'error.kind:timeout': 1,
      'error.kind:n/a': 1,
    });
    const detail = await s.ok<GenMetricDetail>('GET', `/generated-metrics/${created.id}`);
    expect(detail.usage).toHaveLength(1);
    expect(detail.usage[0]).toMatchObject({ events: 4, series: 3, folded: 0 });
    expect(detail.metric).toMatchObject({ series: 3, eventsPerDay: 4, status: 'active' });
    expect(detail.metric.sparkline).toHaveLength(24);
    expect(detail.metric.sparkline.reduce((a, b) => a + b, 0)).toBe(4);
  });

  it('flags shape changes, keeps the kind and reloads the taps', async () => {
    const created = await s.ok<GenMetricListItem>('POST', '/generated-metrics', { body: { ...base, name: 'api.shape' } });
    const renamed = await s.ok<GenMetricListItem & { shapeChanged: boolean }>('PATCH', `/generated-metrics/${created.id}`, { body: { description: 'Now documented', unit: 'request' } });
    expect(renamed).toMatchObject({ shapeChanged: false, version: 2, description: 'Now documented', unit: 'request' });
    const [meta] = await s.opsvorn.ctx.db.select().from(metricMetadata).where(eq(metricMetadata.name, 'api.shape'));
    expect(meta).toMatchObject({ description: 'Now documented', unit: 'request' });

    const regrouped = await s.ok<GenMetricListItem & { shapeChanged: boolean }>('PATCH', `/generated-metrics/${created.id}`, { body: { groupBy: ['@error.kind', 'env'] } });
    expect(regrouped).toMatchObject({ shapeChanged: true, version: 3, groupBy: ['@error.kind', 'env'] });
    const kind = await errorOf('PATCH', `/generated-metrics/${created.id}`, { measure: { type: 'distribution', field: '@duration' } });
    expect(kind).toEqual({ status: 400, error: expect.stringMatching(/api.shape is a count metric; create a new metric/) });

    const disabled = await s.ok<GenMetricListItem>('PATCH', `/generated-metrics/${created.id}`, { body: { enabled: false } });
    expect(disabled.status).toBe('disabled');
    await writeLogs(s.opsvorn.ctx, [logRec({ service: 'checkout', status: 'error', timestamp: Date.now() })]);
    await flushGenMetrics(s.opsvorn.ctx);
    expect(await totals(s.opsvorn.ctx, 'sum:api.shape{*}.as_count()')).toEqual({});
  });

  it('starts, refuses to double-start and cancels backfills', async () => {
    const withBackfill = await s.ok<GenMetricListItem>('POST', '/generated-metrics', { body: { ...base, name: 'api.backfilled', backfill: { hours: 2 } } });
    expect(withBackfill.status).toBe('backfilling');
    expect(withBackfill.backfill.state).toBe('pending');
    expect(new Date(withBackfill.backfill.to!).getTime()).toBe(new Date(withBackfill.liveFrom).getTime());

    const again = await errorOf('POST', `/generated-metrics/${withBackfill.id}/backfill`, { hours: 2 });
    expect(again).toEqual({ status: 409, error: expect.stringMatching(/already running/) });
    const cancelled = await s.ok<GenMetricListItem>('POST', `/generated-metrics/${withBackfill.id}/backfill/cancel`, { cookie: responder.cookie });
    expect(cancelled.backfill.state).toBe('cancelled');
    expect(cancelled.status).toBe('active');
    expect((await errorOf('POST', `/generated-metrics/${withBackfill.id}/backfill/cancel`)).status).toBe(409);

    const restarted = await s.ok<GenMetricListItem>('POST', `/generated-metrics/${withBackfill.id}/backfill`, { body: { hours: 1 } });
    expect(restarted.backfill.state).toBe('pending');
    expect((await errorOf('POST', `/generated-metrics/${withBackfill.id}/backfill`, { hours: 0 })).status).toBe(400);
  });

  it('previews retained data and suggests fields', async () => {
    const now = Date.now();
    await writeLogs(s.opsvorn.ctx, [
      logRec({ service: 'preview-api', status: 'error', timestamp: now - 120_000, tags: { team: 'pay' }, attributes: { http: { status_code: 502 }, provider: 'acme' } }),
      logRec({ service: 'preview-api', status: 'error', timestamp: now - 60_000, tags: { team: 'pay' }, attributes: { http: { status_code: 503 }, provider: 'acme' } }),
      logRec({ service: 'preview-api', status: 'warn', timestamp: now - 60_000, tags: { team: 'core' }, attributes: { http: { status_code: 429 }, provider: 'zeta' } }),
    ]);

    const preview = await s.ok<GenMetricPreviewResult>('POST', '/generated-metrics/preview', {
      body: { source: 'logs', query: 'service:preview-api', measure: { type: 'distribution', field: '@http.status_code' }, groupBy: ['team'] },
    });
    expect(preview).toMatchObject({ events: 3, estimatedSeries: 2, overLimit: false, partial: false });
    expect(preview.summary).toMatchObject({ count: 3, sum: 502 + 503 + 429, min: 429, max: 503 });
    expect(preview.topGroups.map((g) => [g.tags.team, g.events])).toEqual([
      ['pay', 2],
      ['core', 1],
    ]);

    const fields = await s.ok<GenMetricFieldsResult>('GET', '/generated-metrics/fields?source=logs', { cookie: viewer.cookie });
    expect(fields.sampled).toBeGreaterThan(0);
    const byName = new Map(fields.fields.map((f) => [f.field, f]));
    expect(fields.fields[0]!.field).toBe('service');
    expect(byName.get('team')).toMatchObject({ kind: 'tag' });
    expect(byName.get('@http.status_code')).toMatchObject({ kind: 'attribute', numeric: true });
    expect(byName.get('@provider')).toMatchObject({ kind: 'attribute', numeric: false });
    expect(byName.get('@provider')!.values[0]).toEqual({ value: 'acme', count: 2 });
  });

  it('deletes metrics, frees their name for the same kind and audits every change', async () => {
    const created = await s.ok<GenMetricListItem>('POST', '/generated-metrics', { body: { ...base, name: 'api.deleted' } });
    await s.ok('PATCH', `/generated-metrics/${created.id}`, { body: { owner: 'payments' } });
    await s.ok('POST', `/generated-metrics/${created.id}/backfill`, { body: { hours: 1 } });
    await s.ok('POST', `/generated-metrics/${created.id}/backfill/cancel`);
    expect(await s.ok('DELETE', `/generated-metrics/${created.id}`, { cookie: responder.cookie })).toEqual({ ok: true });
    expect((await s.call('GET', `/generated-metrics/${created.id}`)).statusCode).toBe(404);
    expect((await s.call('DELETE', `/generated-metrics/${created.id}`)).statusCode).toBe(404);
    expect((await s.ok<GenMetricListItem[]>('GET', '/generated-metrics')).map((m) => m.name)).not.toContain('api.deleted');

    const other = await errorOf('POST', '/generated-metrics', { ...base, name: 'api.deleted', measure: { type: 'distribution', field: '@duration' } });
    expect(other).toEqual({ status: 409, error: expect.stringMatching(/already holds count data from a deleted generated metric/) });
    expect((await s.call('POST', '/generated-metrics', { body: { ...base, name: 'api.deleted' } })).statusCode).toBe(201);

    const entries = await s.opsvorn.ctx.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'generated_metric'), eq(auditLog.entityId, created.id)))
      .orderBy(auditLog.id);
    expect(entries.map((e) => e.action)).toEqual(['create', 'update', 'backfill', 'backfill_cancel', 'delete']);
  });
});
