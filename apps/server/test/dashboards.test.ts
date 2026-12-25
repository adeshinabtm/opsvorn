import type { LightMyRequestResponse } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { auditLog, dashboards } from '../src/db/schema';
import { DASHBOARD_PRESETS, type Dashboard, type DashboardSummary, type VariableValue } from '../src/shared/dashboards';
import type { SeriesResult } from '../src/shared/query';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { setTelemetryQueryOverride } from '../src/telemetry/query';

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

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return res.json() as T;
}

const errorOf = async (method: Method, url: string, body: unknown, status = 400) => {
  const res = await call(method, url, owner, body);
  expect(res.statusCode, res.body).toBe(status);
  return (res.json() as { error: string }).error;
};

const cpu = (layout = { x: 0, y: 0, w: 6, h: 6 }) => ({
  id: 'cpu',
  type: 'timeseries',
  title: 'CPU on $host',
  layout,
  options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:$env,host:$host} by {host}' }], markers: [{ value: 90, color: 'red' }] },
});
const note = { id: 'readme', type: 'note', title: '', layout: { x: 6, y: 9, w: 6, h: 3 }, options: { text: '## Runbook\nPage **#ops**.' } };
const body = (extra: Record<string, unknown> = {}) => ({
  title: 'Production hosts',
  description: 'CPU and notes',
  tags: ['prod', 'hosts'],
  defaultRange: '4h',
  variables: [
    { name: 'env', tag: 'env', source: 'metrics', metric: 'system.cpu.user', default: 'prod' },
    { name: 'host', tag: 'host', source: 'metrics', metric: 'system.cpu.user' },
  ],
  widgets: [cpu(), note],
  ...extra,
});

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  const created = await call('POST', '/users', owner, { name: 'Vic', email: 'vic@example.com', password: 'vic-password', role: 'viewer' });
  expect(created.statusCode).toBeLessThan(300);
  viewer = cookieOf(await call('POST', '/auth/login', null, { email: 'vic@example.com', password: 'vic-password' }));
  const samples = [];
  for (let i = 0; i < 10; i++) {
    for (const [host, env] of [['web-1', 'prod'], ['web-2', 'prod'], ['stage-1', 'staging']] as const) {
      samples.push({ name: 'system.cpu.user', kind: 'gauge' as const, timestamp: now - i * 60_000, value: 40, tags: { env }, host, unit: 'percent' });
    }
  }
  expect((await writeMetrics(opsvorn.ctx, samples)).rejected).toBe(0);
}, 60_000);

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await opsvorn?.close();
});

describe('dashboards API', () => {
  it('requires a session and a responder to write', async () => {
    expect((await call('GET', '/dashboards', null)).statusCode).toBe(401);
    expect((await call('POST', '/dashboards', viewer, body())).statusCode).toBe(403);
  });

  it('creates, reads, lists, updates and deletes dashboards', async () => {
    const d = await ok<Dashboard>('POST', '/dashboards', body());
    expect(d).toMatchObject({ title: 'Production hosts', tags: ['prod', 'hosts'], defaultRange: '4h', createdBy: { name: 'Olive Owner' } });
    expect(d.variables[1]).toEqual({ name: 'host', tag: 'host', source: 'metrics', metric: 'system.cpu.user', default: '*' });
    // Saved layouts are compacted: the note floats up into the gap beside the chart.
    expect(d.widgets.map((w) => [w.id, w.layout])).toEqual([
      ['cpu', { x: 0, y: 0, w: 6, h: 6 }],
      ['readme', { x: 6, y: 0, w: 6, h: 3 }],
    ]);
    expect(d.widgets[0]!.options).toMatchObject({ display: 'line', stacked: false, legend: 'auto', formulas: [] });

    expect(await ok<Dashboard>('GET', `/dashboards/${d.id}`, undefined, viewer)).toEqual(d);
    const list = await ok<{ dashboards: DashboardSummary[] }>('GET', '/dashboards', undefined, viewer);
    expect(list.dashboards.find((x) => x.id === d.id)).toMatchObject({ widgetCount: 2, tags: ['prod', 'hosts'] });
    expect((await ok<{ dashboards: DashboardSummary[] }>('GET', '/dashboards?q=CPU%20and')).dashboards.map((x) => x.id)).toContain(d.id);
    expect((await ok<{ dashboards: DashboardSummary[] }>('GET', '/dashboards?q=100%25')).dashboards).toEqual([]);
    expect((await ok<{ dashboards: DashboardSummary[] }>('GET', '/dashboards?tag=hosts')).dashboards.map((x) => x.id)).toContain(d.id);
    expect((await ok<{ dashboards: DashboardSummary[] }>('GET', '/dashboards?tag=host')).dashboards).toEqual([]);

    const updated = await ok<Dashboard>('PUT', `/dashboards/${d.id}`, { ...body({ title: 'Hosts', widgets: [cpu({ x: 0, y: 0, w: 12, h: 8 })] }), updatedAt: d.updatedAt });
    expect(updated.title).toBe('Hosts');
    expect(updated.widgets).toHaveLength(1);
    expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(d.updatedAt));
    expect(updated.createdAt).toBe(d.createdAt);

    expect((await ok<{ ok: boolean }>('DELETE', `/dashboards/${d.id}`)).ok).toBe(true);
    expect((await call('GET', `/dashboards/${d.id}`, owner)).statusCode).toBe(404);
    expect((await call('DELETE', `/dashboards/${d.id}`, viewer)).statusCode).toBe(403);

    const actions = await opsvorn.ctx.db.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.entityType, 'dashboard'), eq(auditLog.entityId, d.id)));
    expect(actions.map((a) => a.action).sort()).toEqual(['create', 'delete', 'update']);
  });

  it('rejects stale saves with the current version', async () => {
    const d = await ok<Dashboard>('POST', '/dashboards', body());
    const first = await ok<Dashboard>('PUT', `/dashboards/${d.id}`, { ...body({ title: 'Mine' }), updatedAt: d.updatedAt });
    const res = await call('PUT', `/dashboards/${d.id}`, owner, { ...body({ title: 'Theirs' }), updatedAt: d.updatedAt });
    expect(res.statusCode).toBe(409);
    const conflict = res.json() as { error: string; dashboard: Dashboard };
    expect(conflict.error).toMatch(/changed by someone else/);
    expect(conflict.dashboard).toMatchObject({ title: 'Mine', updatedAt: first.updatedAt });
    // Overwriting with the fresh version succeeds.
    const again = await ok<Dashboard>('PUT', `/dashboards/${d.id}`, { ...body({ title: 'Theirs' }), updatedAt: conflict.dashboard.updatedAt });
    expect(again.title).toBe('Theirs');
    expect(await errorOf('PUT', `/dashboards/${d.id}`, body())).toMatch(/updatedAt/);

    // A version stamped by the database itself has microseconds, which the API's millisecond timestamp drops.
    await opsvorn.ctx.db.update(dashboards).set({ updatedAt: sql`'2026-01-02T03:04:05.678901Z'::timestamptz` }).where(eq(dashboards.id, d.id));
    const dbStamped = await ok<Dashboard>('GET', `/dashboards/${d.id}`);
    expect(dbStamped.updatedAt).toBe('2026-01-02T03:04:05.678Z');
    expect((await ok<Dashboard>('PUT', `/dashboards/${d.id}`, { ...body({ title: 'Later' }), updatedAt: dbStamped.updatedAt })).title).toBe('Later');
  });

  it('validates widgets, layouts, queries and variables', async () => {
    const widget = (patch: Record<string, unknown>) => body({ widgets: [{ ...cpu(), ...patch }] });
    expect(await errorOf('POST', '/dashboards', body({ title: '  ' }))).toMatch(/title/);
    expect(await errorOf('POST', '/dashboards', widget({ type: 'heatmap' }))).toMatch(/Widget 1 "CPU on \$host": unknown widget type "heatmap"/);
    expect(await errorOf('POST', '/dashboards', widget({ layout: { x: 8, y: 0, w: 6, h: 6 } }))).toMatch(/x \+ w must be at most 12/);
    expect(await errorOf('POST', '/dashboards', widget({ layout: { x: 0, y: 0, w: 2, h: 6 } }))).toMatch(/at least 3 columns wide/);
    expect(await errorOf('POST', '/dashboards', widget({ layout: { x: 0, y: 0, w: 6, h: 1.5 } }))).toMatch(/layout\.h/);
    expect(await errorOf('POST', '/dashboards', widget({ options: { queries: [] } }))).toMatch(/options\.queries/);
    expect(await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{' }] } }))).toMatch(/query a:/);
    expect(await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'logs', query: 'status:(error' }] } }))).toMatch(/query a:/);
    expect(await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'events', query: 'source:(deploy OR' }] } }))).toMatch(/query a:/);
    expect(
      await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'spans', query: '', measure: { agg: 'p95' } }] } })),
    ).toMatch(/p95 needs a field/);
    expect(
      await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }], formulas: [{ formula: 'a / b' }] } })),
    ).toMatch(/unknown query "b"/);
    expect(
      await errorOf('POST', '/dashboards', widget({ options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }], formulas: [{ formula: '100' }] } })),
    ).toMatch(/must use at least one query/);
    expect(await errorOf('POST', '/dashboards', body({ widgets: [cpu(), { ...cpu(), title: 'Again' }] }))).toMatch(/duplicate widget id "cpu"/);
    expect(await errorOf('POST', '/dashboards', body({ widgets: Array.from({ length: 101 }, () => ({ ...note, id: undefined })) }))).toMatch(/at most 100 widgets/);
    expect(await errorOf('POST', '/dashboards', body({ variables: [{ name: 'Env', tag: 'env', source: 'metrics' }] }))).toMatch(/variables\.0\.name/);
    expect(
      await errorOf('POST', '/dashboards', body({ variables: [{ name: 'env', tag: 'env', source: 'metrics' }, { name: 'env', tag: 'region', source: 'logs' }] })),
    ).toBe('Duplicate variable "$env"');
    expect(await errorOf('POST', '/dashboards', body({ defaultRange: '2y' }))).toMatch(/defaultRange/);
    expect(await errorOf('POST', '/dashboards', body({ widgets: [{ ...note, options: { text: 'x'.repeat(10_001) } }] }))).toMatch(/at most 10000 characters/);
  });

  it('clones and imports with fresh widget ids', async () => {
    const d = await ok<Dashboard>('POST', '/dashboards', body());
    const copy = await ok<Dashboard>('POST', `/dashboards/${d.id}/clone`);
    expect(copy.id).not.toBe(d.id);
    expect(copy.title).toBe('Copy of Production hosts');
    expect(copy.widgets).toEqual(d.widgets);
    expect((await call('POST', `/dashboards/${d.id}/clone`, viewer)).statusCode).toBe(403);

    const exported = { ...d, id: 'ignored', createdBy: { id: 'x', name: 'Someone' }, extra: true };
    const imported = await ok<Dashboard>('POST', '/dashboards/import', exported);
    expect(imported.id).not.toBe(d.id);
    expect(imported.title).toBe(d.title);
    expect(imported.createdBy?.name).toBe('Olive Owner');
    expect(imported.widgets.map((w) => w.type)).toEqual(['timeseries', 'note']);
    expect(imported.widgets.some((w) => d.widgets.some((o) => o.id === w.id))).toBe(false);
    expect(imported.widgets.map((w) => w.layout)).toEqual(d.widgets.map((w) => w.layout));
  });

  it('saves every preset', async () => {
    for (const preset of DASHBOARD_PRESETS) {
      const input = preset.build();
      const d = await ok<Dashboard>('POST', '/dashboards', input);
      expect(d.widgets.map((w) => w.layout), preset.id).toEqual(input.widgets.map((w) => w.layout));
      expect(d.widgets.map((w) => w.id)).toEqual(input.widgets.map((w) => w.id));
    }
  });

  it('suggests variable values from metric tags and log/span facets', async () => {
    const metrics = await ok<{ values: VariableValue[] }>('GET', '/dashboards/variable-values?source=metrics&tag=host&metric=system.cpu.user', undefined, viewer);
    expect(metrics.values.map((v) => v.value).sort()).toEqual(['stage-1', 'web-1', 'web-2']);
    expect(metrics.values[0]!.count).toBe(1);
    const filtered = await ok<{ values: VariableValue[] }>('GET', '/dashboards/variable-values?source=metrics&tag=env&q=sta');
    expect(filtered.values).toEqual([{ value: 'staging', count: 1 }]);

    const seen: unknown[] = [];
    setTelemetryQueryOverride(async (_ctx, q, range) => {
      seen.push({ q, range });
      const s = (service: string, counts: number[]): SeriesResult => ({ group: { service }, label: service, points: counts.map((v, i) => [range.from + i * 60_000, v]) });
      return { series: [s('web', [1, 2]), s('api', [5, 5]), s('', [9])], warnings: ['sampled'] };
    });
    const logs = await ok<{ values: VariableValue[]; warnings: string[] }>('GET', '/dashboards/variable-values?source=logs&tag=service&from=1000&to=61000');
    expect(logs).toEqual({ values: [{ value: 'api', count: 10 }, { value: 'web', count: 3 }], warnings: ['sampled'] });
    expect(seen[0]).toMatchObject({ q: { source: 'logs', query: '', groupBy: ['service'], measure: { agg: 'count' } }, range: { to: 61000 } });
    expect((await ok<{ values: VariableValue[] }>('GET', '/dashboards/variable-values?source=spans&tag=service&q=WE')).values).toEqual([{ value: 'web', count: 3 }]);
    expect(await errorOf('GET', '/dashboards/variable-values?source=logs&tag=bad%20field', undefined)).toMatch(/not a valid field/);
    expect(await errorOf('GET', '/dashboards/variable-values?source=traces&tag=service', undefined)).toMatch(/source/);
  });
});
