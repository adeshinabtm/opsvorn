import type { LightMyRequestResponse } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { auditLog } from '../src/db/schema';
import type { MetricCatalogPage, MetricDetail, MetricQueryResult, MetricVolume } from '../src/shared/metrics';
import { writeMetrics } from '../src/telemetry/metrics/store';

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;
const now = Date.now();

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: 'GET' | 'POST' | 'PATCH', url: string, cookie: string | null, body?: unknown) {
  return opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });
}

async function ok<T>(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, cookie = viewer): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  const created = await call('POST', '/users', owner, { name: 'Vic', email: 'vic@example.com', password: 'vic-password', role: 'viewer' });
  expect(created.statusCode).toBeLessThan(300);
  viewer = cookieOf(await call('POST', '/auth/login', null, { email: 'vic@example.com', password: 'vic-password' }));

  const samples = [];
  for (let i = 0; i < 30; i++) {
    const timestamp = now - i * 60_000;
    for (const host of ['web-1', 'web-2', 'db-1']) {
      const tags = { env: 'prod', role: host.startsWith('web') ? 'web' : 'db' };
      samples.push({ name: 'system.cpu.user', kind: 'gauge' as const, timestamp, value: host === 'db-1' ? 70 : 30, tags, host, unit: 'percent', description: 'User CPU' });
      samples.push({ name: 'http.requests', kind: 'count' as const, timestamp, value: 5, tags: { ...tags, status: i % 3 ? '200' : '500' }, host });
    }
    samples.push({ name: 'queue.depth', kind: 'gauge' as const, timestamp, value: i, tags: { queue: 'emails' } });
  }
  const res = await writeMetrics(opsvorn.ctx, samples);
  expect(res.rejected).toBe(0);
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

describe('metrics API', () => {
  it('requires a session', async () => {
    expect((await call('GET', '/metrics/names', null)).statusCode).toBe(401);
    expect((await call('POST', '/metrics/query', null, { query: 'avg:system.cpu.user{*}' })).statusCode).toBe(401);
  });

  it('runs queries and formulas', async () => {
    const res = await ok<MetricQueryResult>('POST', '/metrics/query', {
      query: 'avg:system.cpu.user{*} by {role}',
      from: now - 30 * 60_000,
      to: now,
      step: 60_000,
    });
    expect(res.step).toBe(60_000);
    expect(res.series.map((s) => s.label).sort()).toEqual(['role:db', 'role:web']);
    const web = res.series.find((s) => s.group.role === 'web')!;
    expect(web.unit).toBe('percent');
    expect(web.stats.max).toBe(30);
    expect(web.points.length).toBeGreaterThanOrEqual(30);

    const formulas = await ok<MetricQueryResult>('POST', '/metrics/query', {
      queries: { a: 'sum:http.requests{status:500}.as_count()', b: 'sum:http.requests{*}.as_count()' },
      formulas: [{ expression: 'a / b * 100', alias: 'Error %' }],
      hidden: ['a', 'b'],
      from: new Date(now - 30 * 60_000).toISOString(),
      to: String(now),
    });
    expect(formulas.series).toHaveLength(1);
    expect(formulas.series[0]!.label).toBe('Error %');
    expect(formulas.series[0]!.stats.max).toBeCloseTo(100, 6);
    expect(formulas.series[0]!.stats.min).toBe(0);

    const viaGet = await ok<MetricQueryResult>('GET', `/metrics/query?q=${encodeURIComponent('max:queue.depth{queue:emails}')}&from=${now - 600_000}&to=${now}`);
    expect(viaGet.series).toHaveLength(1);
    expect(viaGet.to).toBe(now);
  });

  it('rejects invalid queries with positions', async () => {
    const bad = await call('POST', '/metrics/query', viewer, { query: 'avg:system.cpu.user{env:prod', from: now - 60_000, to: now });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ query: 'q', position: expect.any(Number), error: expect.stringMatching(/\}/) });
    const formula = await call('POST', '/metrics/query', viewer, { queries: { a: 'avg:system.cpu.user{*}' }, formulas: ['a * b'] });
    expect(formula.statusCode).toBe(400);
    expect(formula.json()).toMatchObject({ query: 'f1', position: 4 });
    expect((await call('POST', '/metrics/query', viewer, { query: 'avg:x{*}', from: now, to: now - 1 })).statusCode).toBe(400);
    expect((await call('POST', '/metrics/query', viewer, { query: 'avg:x{*}', from: 'yesterday-ish' })).statusCode).toBe(400);
    expect((await call('POST', '/metrics/query', viewer, { query: 'avg:x{*}', maxSeries: 10_000 })).statusCode).toBe(400);
    expect((await call('POST', '/metrics/query', viewer, {})).statusCode).toBe(400);
    expect((await call('GET', '/metrics/query', viewer)).statusCode).toBe(400);
  });

  it('suggests metric names', async () => {
    const names = await ok<{ name: string; type: string }[]>('GET', '/metrics/names?q=cpu');
    expect(names).toEqual([{ name: 'system.cpu.user', type: 'gauge', unit: 'percent' }]);
    const all = await ok<{ name: string }[]>('GET', '/metrics/names?limit=2');
    expect(all).toHaveLength(2);
    const prefix = await ok<{ name: string }[]>('GET', '/metrics/names?q=http');
    expect(prefix.map((n) => n.name)).toEqual(['http.requests']);
    const start = await ok<{ name: string }[]>('GET', '/metrics/names?suggest=1');
    expect(start.map((n) => n.name).slice(0, 3)).toEqual(['system.cpu.user', 'http.requests', 'queue.depth']);
  });

  it('looks up an exact metric for the builder, including drafts that have not reported yet', async () => {
    expect(await ok('GET', '/metrics/names?exact=http.requests')).toEqual([{ name: 'http.requests', type: 'count', unit: null }]);
    expect(await ok('GET', '/metrics/names?exact=http')).toEqual([]);
    expect((await call('GET', '/metrics/http', viewer)).statusCode).toBe(404);
  });

  it('pages through the catalog and filters it by tag', async () => {
    const first = await ok<MetricCatalogPage>('GET', '/metrics/catalog?limit=2');
    expect(first.metrics.map((m) => m.name)).toEqual(['http.requests', 'queue.depth']);
    expect(first.nextCursor).toBeTruthy();
    const second = await ok<MetricCatalogPage>('GET', `/metrics/catalog?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.metrics.map((m) => m.name)).toEqual(['system.cpu.user']);
    expect(second.nextCursor).toBeNull();
    const cpu = second.metrics[0]!;
    expect(cpu).toMatchObject({ type: 'gauge', unit: 'percent', description: 'User CPU', series: 3, hosts: 3 });
    expect(cpu.tagKeys.sort()).toEqual(['env', 'host', 'role']);

    const tagged = await ok<MetricCatalogPage>('GET', `/metrics/catalog?tag=${encodeURIComponent('queue:emails')}`);
    expect(tagged.metrics.map((m) => m.name)).toEqual(['queue.depth']);
    const searched = await ok<MetricCatalogPage>('GET', '/metrics/catalog?q=system.*');
    expect(searched.metrics.map((m) => m.name)).toEqual(['system.cpu.user']);
    const badTag = await call('GET', `/metrics/catalog?tag=${encodeURIComponent('env:(')}`, viewer);
    expect(badTag.statusCode).toBe(400);
  });

  it('lists tag keys and values', async () => {
    const keys = await ok<{ metric: string; keys: { key: string; values: number; series: number }[] }>('GET', '/metrics/tags?metric=http.requests');
    expect(keys.keys.map((k) => k.key).sort()).toEqual(['env', 'host', 'role', 'status']);
    expect(keys.keys.find((k) => k.key === 'status')).toMatchObject({ values: 2, series: 6 });
    const values = await ok<{ values: { value: string; series: number }[] }>('GET', '/metrics/tags?metric=system.cpu.user&key=host&q=web');
    expect(values.values.map((v) => v.value).sort()).toEqual(['web-1', 'web-2']);
    const everywhere = await ok<{ values: { value: string }[] }>('GET', '/metrics/tags?key=queue');
    expect(everywhere.values.map((v) => v.value)).toEqual(['emails']);
    expect((await call('GET', '/metrics/tags?metric=bad name', viewer)).statusCode).toBe(400);
  });

  it('describes a metric and its volume', async () => {
    const detail = await ok<MetricDetail>('GET', '/metrics/system.cpu.user');
    expect(detail).toMatchObject({ name: 'system.cpu.user', type: 'gauge', unit: 'percent', series: 3, activeSeries: 3, hosts: 3, hasMetadata: true });
    expect(detail.tags.find((t) => t.key === 'role')).toMatchObject({ distinct: 2 });
    expect(detail.samplesPerMinute).toBeGreaterThan(0);
    expect((await call('GET', '/metrics/nope.nothing', viewer)).statusCode).toBe(404);
    expect((await call('GET', '/metrics/9bad', viewer)).statusCode).toBe(400);

    const volume = await ok<MetricVolume>('GET', '/metrics/volume');
    expect(volume).toMatchObject({ totalSeries: 10, metrics: 3 });
    expect(volume.top[0]).toMatchObject({ name: 'http.requests', series: 6, topTag: { key: 'host', distinct: 3 } });
  });

  it('lets admins (only) edit metadata, with an audit trail', async () => {
    const denied = await call('PATCH', '/metrics/queue.depth/metadata', viewer, { unit: 'message' });
    expect(denied.statusCode).toBe(403);
    expect((await call('PATCH', '/metrics/queue.depth/metadata', owner, {})).statusCode).toBe(400);
    expect((await call('PATCH', '/metrics/queue.depth/metadata', owner, { type: 'histogram' })).statusCode).toBe(400);
    expect((await call('PATCH', '/metrics/never.seen/metadata', owner, { unit: 'byte' })).statusCode).toBe(404);

    const updated = await ok<MetricDetail>('PATCH', '/metrics/queue.depth/metadata', { unit: 'message', description: 'Pending emails' }, owner);
    expect(updated).toMatchObject({ unit: 'message', description: 'Pending emails', type: 'gauge', hasMetadata: true });
    const cleared = await ok<MetricDetail>('PATCH', '/metrics/queue.depth/metadata', { description: '' }, owner);
    expect(cleared.description).toBeNull();
    expect(cleared.unit).toBe('message');

    const res = await ok<MetricQueryResult>('POST', '/metrics/query', { query: 'max:queue.depth{*}', from: now - 600_000, to: now });
    expect(res.series[0]!.unit).toBe('message');

    const entries = await opsvorn.ctx.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'metric.metadata.update'), eq(auditLog.entityId, 'queue.depth')));
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.meta)).toContainEqual({ unit: 'message', description: 'Pending emails' });
  });
});
