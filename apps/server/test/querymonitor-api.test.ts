import { readFileSync } from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { withDbLane } from '../src/db/lanes';
import { alerts, channels, checkResults, monitors, notifications } from '../src/db/schema';
import { evaluateTelemetryMonitor, QueryMonitorRunner, setErrorIssueProvider, type ErrorIssue } from '../src/engine/querymonitor';
import { HttpError } from '../src/lib/util';
import { defaultQueryMonitorConfig, QUERY_LOCATION_ID } from '../src/shared/monitorquery';
import type { Point } from '../src/shared/query';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { queryStores, setTelemetryQueryOverride, type QueryRunner } from '../src/telemetry/query';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';

type Json = Record<string, any>;

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let cookie: string;
let serviceId: string;

const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const at = (minutes: number) => T0 + minutes * 60_000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Values the query override answers with, per query string: one flat series per group (null: no data). */
const data = new Map<string, Array<[Record<string, string>, number | null]>>();
let issues: ErrorIssue[] = [];

function call(method: string, url: string, body?: unknown) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: body as string | undefined,
    headers: { cookie },
  });
}

async function ok<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await call(method, url, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function fails(method: string, url: string, body: unknown, code = 400): Promise<string> {
  const res = await call(method, url, body);
  expect(res.statusCode, res.body).toBe(code);
  return (res.json() as { error: string }).error;
}

const metric = (name: string, query: string, config: Json = {}, extra: Json = {}): Promise<Json> =>
  ok('POST', '/monitors', {
    type: 'metric',
    name,
    serviceId,
    config: {
      queries: [{ name: 'a', source: 'metrics', query }],
      thresholds: { critical: 90 },
      ...config,
    },
    ...extra,
  });

const evaluate = (id: string, minutes: number) => evaluateTelemetryMonitor(opsvorn.ctx, id, { now: at(minutes) });
const statusOf = async (id: string) => (await opsvorn.ctx.db.select({ status: monitors.status }).from(monitors).where(eq(monitors.id, id)))[0]!.status;
const alertsOf = (id: string) => opsvorn.ctx.db.select().from(alerts).where(eq(alerts.monitorId, id));
const openAlerts = async (id: string) => (await alertsOf(id)).filter((a) => a.status !== 'resolved');

beforeAll(async () => {
  opsvorn = await createOpsvorn({
    dataDir: ':memory:',
    databaseUrl: undefined,
    baseUrl: 'http://opsvorn.test',
    engine: false,
    logLevel: 'error',
  });
  const res = await opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: {
      name: 'Olive Owner',
      email: 'owner@example.com',
      password: 'owner-password',
      orgName: 'Acme',
    },
  });
  const raw = res.headers['set-cookie'];
  cookie = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
  const me = await ok('GET', '/auth/me');
  const policy = await ok('POST', '/escalation-policies', {
    name: 'Primary',
    repeat: 0,
    steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: me.id }] }],
  });
  serviceId = (
    await ok('POST', '/services', {
      name: 'Platform',
      escalationPolicyId: policy.id,
    })
  ).id;

  setTelemetryQueryOverride(fixture);
  setErrorIssueProvider(async () => ({ issues, warnings: [] }));
});

/** Answers queries in `data` with flat series and delegates the rest to the stores. */
const fixture: QueryRunner = async (ctx, q, range) => {
  const rows = data.get(q.query);
  if (!rows) return queryStores(ctx, q, range);
  const flat = (v: number): Point[] => {
    const pts: Point[] = [];
    for (let t = range.from; t < range.to; t += range.step) pts.push([t, v]);
    return pts;
  };
  const label = (g: Record<string, string>) =>
    Object.entries(g)
      .map(([k, v]) => `${k}:${v}`)
      .join(', ');
  return {
    series: rows.flatMap(([group, v]) => (v === null ? [] : [{ group, label: label(group), points: flat(v) }])),
    warnings: [],
  };
};

afterAll(async () => {
  setTelemetryQueryOverride(null);
  setErrorIssueProvider(null);
  await opsvorn?.close();
});

describe('simple alert', () => {
  it('shows a plain timeout from a wrapped database error', async () => {
    const m = await metric('Wrapped monitor timeout', 'avg:wrapped.cpu{*}');
    setTelemetryQueryOverride(async () => { throw new Error('Failed query: private SQL', { cause: new HttpError(503, 'This query took too long. Narrow the time range or search terms and retry; paging and uptime checks are unaffected.') }); });
    try {
      expect(await evaluate(m.id, 1)).toMatchObject({ message: 'Evaluation failed: This query took too long. Narrow the time range or search terms and retry; paging and uptime checks are unaffected.' });
    } finally { setTelemetryQueryOverride(fixture); }
  });

  it('notifies once after three consecutive evaluation failures and recovers without hiding a real alert', async () => {
    const [channel] = await opsvorn.ctx.db.insert(channels).values({ name: 'Monitor failures', type: 'webhook', config: { url: 'http://127.0.0.1/failures' } }).returning();
    const m = await metric('Evaluation failures', 'avg:failure.cpu{*}', {}, { channelIds: [channel!.id] });
    const queued = async () => (await opsvorn.ctx.db.select().from(notifications).where(eq(notifications.monitorId, m.id)))
      .filter((n) => String(n.payload?.message).startsWith('Evaluation failed:') || n.payload?.message === 'Monitor evaluation recovered.');
    data.set('avg:failure.cpu{*}', [[{}, 95]]);
    await evaluate(m.id, 1);
    try {
      for (let i = 2; i <= 6; i++) {
        data.delete('avg:failure.cpu{*}');
        setTelemetryQueryOverride(async () => { throw new Error('store failed'); });
        expect(await evaluate(m.id, i)).toMatchObject({ message: 'Evaluation failed: store failed' });
        if (i === 3) expect(await queued()).toHaveLength(0);
        if (i === 4) expect(await queued()).toHaveLength(1);
        if (i === 6) expect(await queued()).toHaveLength(1);
      }
    } finally { setTelemetryQueryOverride(fixture); }
    expect((await openAlerts(m.id)).map((a) => a.dedupKey)).toEqual(expect.arrayContaining([`monitor:${m.id}`, `monitor:${m.id}:evaluation-failed`]));
    data.set('avg:failure.cpu{*}', [[{}, 40]]);
    await evaluate(m.id, 7);
    expect(await openAlerts(m.id)).toHaveLength(0);
    expect((await queued()).map((n) => n.payload)).toEqual(expect.arrayContaining([{ state: 'down', message: 'Evaluation failed: store failed', downSince: expect.any(String) }, { state: 'up', message: 'Monitor evaluation recovered.', downSince: null }]));
  });

  it('shows a long database wait separately in monitor detail and list', async () => {
    data.set('avg:shown-wait.cpu{*}', [[{}, 40]]);
    const m = await metric('Visible database wait', 'avg:shown-wait.cpu{*}');
    await evaluate(m.id, 1);
    await opsvorn.ctx.db.update(checkResults).set({ details: { query: { level: 'ok', value: 40, counts: { ok: 1, warn: 0, alert: 0, no_data: 0 }, total: 1, groups: [], warnings: [], waitMs: 2500 } } })
      .where(and(eq(checkResults.monitorId, m.id), eq(checkResults.locationId, QUERY_LOCATION_ID)));
    expect(await ok('GET', `/monitors/${m.id}`)).toMatchObject({ evaluationWaitMs: 2500 });
    expect((await ok<Json[]>('GET', '/monitors')).find((x) => x.id === m.id)?.lastEvaluation).toEqual({ value: 40, unit: null, level: 'ok', waitMs: 2500 });
  });

  it.runIf(Boolean(process.env.OPSVORN_TEST_POSTGRES_URL))('excludes different PostgreSQL queue waits from two monitors with the same query time', async () => {
    const old = process.env.OPSVORN_DB_POOL_MAX;
    process.env.OPSVORN_DB_POOL_MAX = '3';
    let worker: Awaited<ReturnType<typeof createOpsvorn>>;
    try { worker = await createOpsvorn({ databaseUrl: process.env.OPSVORN_TEST_POSTGRES_URL, dataDir: ':memory:', engine: false, logLevel: 'silent' }); }
    finally { if (old === undefined) delete process.env.OPSVORN_DB_POOL_MAX; else process.env.OPSVORN_DB_POOL_MAX = old; }
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((done) => { entered = done; });
    const hold = new Promise<void>((done) => { release = done; });
    let holder: Promise<unknown> | undefined;
    try {
      const ids: string[] = [];
      for (const name of ['Queue timing one', 'Queue timing two']) {
        const [m] = await worker.ctx.db.insert(monitors).values({
          name: `${name} ${Date.now()}`, type: 'metric', intervalSeconds: 1,
          config: { ...defaultQueryMonitorConfig('metric'), queries: [{ name: 'a', source: 'metrics', query: 'avg:queue.cpu{*}' }], thresholds: { critical: 90 } },
        }).returning();
        ids.push(m!.id);
      }
      const before = await worker.ctx.db.select({ id: monitors.id, next: monitors.nextRunAt }).from(monitors)
        .where(sql`${monitors.id} in (${ids[0]}, ${ids[1]})`);
      setTelemetryQueryOverride(async (ctx, _q, range) => {
        await ctx.db.execute(sql`select pg_sleep(0.35)`);
        return { series: [{ group: {}, label: 'cpu', points: [[range.from, 40]] }], warnings: [] };
      });
      holder = withDbLane('intake', false, () => worker.ctx.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        entered();
        await hold;
      }));
      await ready;
      const first = evaluateTelemetryMonitor(worker.ctx, ids[0]!);
      await delay(3000);
      const second = evaluateTelemetryMonitor(worker.ctx, ids[1]!);
      await delay(6000);
      release();
      await expect(Promise.all([first, second])).resolves.toMatchObject([{ status: 'up' }, { status: 'up' }]);
      await holder;
      const stored = await worker.ctx.db.select().from(monitors).where(sql`${monitors.id} in (${ids[0]}, ${ids[1]})`);
      const byId = new Map(stored.map((m) => [m.id, m]));
      const checks = await worker.ctx.db.select().from(checkResults).where(and(eq(checkResults.locationId, QUERY_LOCATION_ID), sql`${checkResults.monitorId} in (${ids[0]}, ${ids[1]})`));
      const byMonitor = new Map(checks.map((r) => [r.monitorId, r]));
      const [a, b] = ids.map((id) => byId.get(id)!);
      expect(a!.lastLatencyMs).toBeGreaterThan(200);
      expect(a!.lastLatencyMs).toBeLessThan(2500);
      expect(b!.lastLatencyMs).toBeGreaterThan(200);
      expect(b!.lastLatencyMs).toBeLessThan(2500);
      expect(Math.abs(a!.lastLatencyMs! - b!.lastLatencyMs!)).toBeLessThan(1500);
      expect(a!.intervalSeconds).toBe(1);
      expect(b!.intervalSeconds).toBe(1);
      expect(new Map(stored.map((m) => [m.id, m.nextRunAt?.getTime() ?? null]))).toEqual(new Map(before.map((m) => [m.id, m.next?.getTime() ?? null])));
      const waitA = byMonitor.get(ids[0]!)!.details!.query!.waitMs!;
      const waitB = byMonitor.get(ids[1]!)!.details!.query!.waitMs!;
      expect(waitA).toBeGreaterThan(5000);
      expect(waitB).toBeGreaterThan(3000);
      expect(waitA - waitB).toBeGreaterThan(1500);
      expect(a!.lastLatencyMs).toBeLessThan(waitA / 2);
      expect(b!.lastLatencyMs).toBeLessThan(waitB / 2);
    } finally {
      release();
      await holder;
      setTelemetryQueryOverride(fixture);
      await worker.close();
    }
  }, 60_000);

  it('opens exactly one alert and resolves it on recovery', async () => {
    data.set('avg:simple.cpu{*}', [[{}, 95]]);
    const m = await metric('Simple CPU', 'avg:simple.cpu{*}');
    expect(m).toMatchObject({ failureThreshold: 1, locations: [] });

    expect(await evaluate(m.id, 1)).toMatchObject({
      status: 'down',
      level: 'alert',
    });
    await evaluate(m.id, 2);
    const open = await openAlerts(m.id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      dedupKey: `monitor:${m.id}`,
      source: 'monitor',
      severity: 'critical',
    });
    expect(open[0]!.summary).toMatch(/Simple CPU/);

    data.set('avg:simple.cpu{*}', [[{}, 40]]);
    expect(await evaluate(m.id, 3)).toMatchObject({
      status: 'up',
      level: 'ok',
    });
    expect(await openAlerts(m.id)).toEqual([]);
    expect(await alertsOf(m.id)).toHaveLength(1);

    const groups = await ok<Json[]>('GET', `/monitors/${m.id}/groups`);
    expect(groups).toMatchObject([{ key: '*', status: 'ok', value: 40, alertId: null }]);
    const listed = (await ok<Json[]>('GET', '/monitors')).find((x) => x.id === m.id);
    expect(listed?.lastEvaluation).toEqual({ value: 40, unit: null, level: 'ok' });
  });

  it('marks warnings degraded without paging, unless notifyOnWarn is on', async () => {
    data.set('avg:warn.cpu{*}', [[{}, 75]]);
    const quiet = await metric('Warn CPU', 'avg:warn.cpu{*}', {
      thresholds: { critical: 90, warning: 70 },
    });
    expect(await evaluate(quiet.id, 1)).toMatchObject({
      status: 'degraded',
      level: 'warn',
    });
    expect(await alertsOf(quiet.id)).toEqual([]);

    const loud = await metric('Loud CPU', 'avg:warn.cpu{*}', {
      thresholds: { critical: 90, warning: 70 },
      notifyOnWarn: true,
    });
    await evaluate(loud.id, 1);
    expect(await openAlerts(loud.id)).toMatchObject([{ severity: 'warning', meta: { level: 'warn' } }]);

    // Escalating to critical replaces the warning alert.
    data.set('avg:warn.cpu{*}', [[{}, 95]]);
    expect(await evaluate(loud.id, 2)).toMatchObject({ status: 'down' });
    expect(await openAlerts(loud.id)).toMatchObject([{ severity: 'critical', meta: { level: 'alert' } }]);
    data.set('avg:warn.cpu{*}', [[{}, 10]]);
    await evaluate(loud.id, 3);
    expect(await openAlerts(loud.id)).toEqual([]);
    expect(await alertsOf(loud.id)).toHaveLength(2);
  });

  it('suppresses alerts during maintenance and skips paused monitors', async () => {
    data.set('avg:maint.cpu{*}', [[{}, 99]]);
    const m = await metric('Maintained CPU', 'avg:maint.cpu{*}');
    const window = await ok('POST', '/maintenance', {
      title: 'Upgrade',
      monitorIds: [m.id],
      strategy: 'manual',
    });
    expect(await evaluate(m.id, 1)).toMatchObject({
      status: 'maintenance',
      level: 'alert',
    });
    expect(await alertsOf(m.id)).toEqual([]);
    await ok('POST', `/maintenance/${window.id}/end`);

    await ok('POST', `/monitors/${m.id}/pause`);
    expect(await evaluate(m.id, 2)).toBeNull();
    expect(await statusOf(m.id)).toBe('paused');
    expect(await alertsOf(m.id)).toEqual([]);
  });
});

describe('multi alert', () => {
  it('opens and resolves one alert per group', async () => {
    const q = 'avg:multi.load{*} by {host}';
    data.set(q, [
      [{ host: 'a' }, 95],
      [{ host: 'b' }, 10],
      [{ host: 'c' }, 92],
    ]);
    const m = await metric('Host load', q, { multiAlert: true });
    expect(await evaluate(m.id, 1)).toMatchObject({
      status: 'down',
      message: '2 of 3 hosts alerting; max 95 > 90',
    });
    await evaluate(m.id, 2);
    const keys = async () => (await openAlerts(m.id)).map((a) => a.dedupKey).sort();
    expect(await keys()).toEqual([`monitor:${m.id}:host:a`, `monitor:${m.id}:host:c`]);

    const groups = await ok<Json[]>('GET', `/monitors/${m.id}/groups`);
    expect(groups.map((g) => [g.label, g.status])).toEqual([
      ['host:a', 'alert'],
      ['host:c', 'alert'],
      ['host:b', 'ok'],
    ]);
    expect(groups[0]!.alertId).toEqual(expect.any(Number));
    expect(groups[2]!.alertId).toBeNull();
    expect(groups[0]!.exploreUrl).toMatch(/^\/metrics/);

    data.set(q, [
      [{ host: 'a' }, 95],
      [{ host: 'b' }, 10],
      [{ host: 'c' }, 20],
    ]);
    expect(await evaluate(m.id, 3)).toMatchObject({ status: 'down' });
    expect(await keys()).toEqual([`monitor:${m.id}:host:a`]);

    data.set(q, [
      [{ host: 'a' }, 5],
      [{ host: 'b' }, 10],
      [{ host: 'c' }, 20],
    ]);
    expect(await evaluate(m.id, 4)).toMatchObject({ status: 'up' });
    expect(await keys()).toEqual([]);
    expect(await alertsOf(m.id)).toHaveLength(2);
  });

  it('is up while a grouped log count finds nothing, unless missing data matters', async () => {
    const q = 'source:postgresql status:critical';
    data.set(q, []);
    const config = { queries: [{ name: 'a', source: 'logs', query: q, groupBy: ['host'] }], window: 300, aggregation: 'sum', thresholds: { critical: 0 }, multiAlert: true };
    const create = (name: string, over: Json) => ok('POST', '/monitors', { name, type: 'log', intervalSeconds: 60, serviceId, config: { ...config, ...over } });
    const m = await create('Fatal lines', {});
    expect(await evaluate(m.id, 1)).toMatchObject({ status: 'up', message: 'No matching logs (OK)' });

    data.set(q, [[{ host: 'pg-1' }, 2]]);
    expect(await evaluate(m.id, 2)).toMatchObject({ status: 'down' });
    expect((await openAlerts(m.id)).map((a) => a.dedupKey)).toEqual([`monitor:${m.id}:host:pg-1`]);
    data.set(q, []);
    expect(await evaluate(m.id, 3)).toMatchObject({ status: 'up' });
    expect(await openAlerts(m.id)).toEqual([]);

    const expected = await create('Expected lines', { noData: { action: 'alert', afterSeconds: 600 } });
    expect(await evaluate(expected.id, 1)).toMatchObject({ status: 'pending' });
    const least = await create('At least one line', { comparator: '<', thresholds: { critical: 1 } });
    expect(await evaluate(least.id, 1)).toMatchObject({ status: 'pending' });
  });

  it('opens an alert per new error tracking issue', async () => {
    const m = await ok('POST', '/monitors', {
      type: 'error_tracking',
      name: 'New checkout errors',
      serviceId,
      config: { query: 'service:checkout', trigger: 'new_issue', window: 3600 },
    });
    const issue = (id: string, firstSeen: number): ErrorIssue => ({
      id,
      title: `TypeError ${id}`,
      service: 'checkout',
      env: 'prod',
      firstSeen,
      lastSeen: at(1),
      count: 3,
      status: 'open',
    });
    issues = [issue('1', at(-10)), issue('2', at(-600))];
    expect(await evaluate(m.id, 1)).toMatchObject({ status: 'down' });
    expect((await openAlerts(m.id)).map((a) => a.dedupKey)).toEqual([`monitor:${m.id}:issue:1`]);
    issues = [];
    expect(await evaluate(m.id, 2)).toMatchObject({ status: 'up' });
    expect(await openAlerts(m.id)).toEqual([]);
  });
});

describe('composite monitors', () => {
  it('fires when its expression holds and re-evaluates when a referenced monitor changes', async () => {
    data.set('avg:comp.a{*}', [[{}, 95]]);
    data.set('avg:comp.b{*}', [[{}, 95]]);
    const a = await metric('Comp A', 'avg:comp.a{*}');
    const b = await metric('Comp B', 'avg:comp.b{*}');
    await evaluate(a.id, 1);
    await evaluate(b.id, 1);
    const c = await ok('POST', '/monitors', {
      type: 'composite',
      name: 'Both down',
      serviceId,
      config: {
        monitors: [
          { ref: 'a', monitorId: a.id },
          { ref: 'b', monitorId: b.id },
        ],
        expression: 'a && b',
      },
    });
    expect(c).toMatchObject({ failureThreshold: 1, locations: [] });
    expect(await evaluate(c.id, 1)).toMatchObject({
      status: 'down',
      message: 'Comp A and Comp B are alerting',
    });
    expect(await openAlerts(c.id)).toHaveLength(1);

    const leader = opsvorn.ctx.isLeader;
    opsvorn.ctx.isLeader = () => true;
    const runner = new QueryMonitorRunner(opsvorn.ctx);
    try {
      data.set('avg:comp.b{*}', [[{}, 10]]);
      expect(await evaluate(b.id, 2)).toMatchObject({ status: 'up' });
      for (let i = 0; i < 100 && (await statusOf(c.id)) !== 'up'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(await statusOf(c.id)).toBe('up');
      expect(await openAlerts(c.id)).toEqual([]);
    } finally {
      await runner.stop();
      opsvorn.ctx.isLeader = leader;
    }
  });

  it('rejects unknown monitors and cycles, and refuses to delete referenced monitors', async () => {
    data.set('avg:ref.x{*}', [[{}, 1]]);
    const x = await metric('Ref X', 'avg:ref.x{*}');
    const composite = (name: string, ids: string[]) => ({
      type: 'composite',
      name,
      config: {
        monitors: ids.map((monitorId, i) => ({ ref: 'abc'[i], monitorId })),
        expression: ids.map((_, i) => 'abc'[i]).join(' || '),
      },
    });
    expect(await fails('POST', '/monitors', composite('Ghost', [x.id, '00000000-0000-4000-8000-000000000000']))).toMatch(/Unknown monitor for b/);
    const first = await ok('POST', '/monitors', composite('First', [x.id]));
    const second = await ok('POST', '/monitors', composite('Second', [first.id]));
    expect(
      await fails('PATCH', `/monitors/${first.id}`, {
        config: composite('', [x.id, second.id]).config,
      }),
    ).toBe('Composite monitors cannot form a cycle: First → Second → First');
    expect(await fails('DELETE', `/monitors/${x.id}`, undefined, 409)).toMatch(/First/);
    expect(await fails('POST', '/monitors/bulk', { ids: [first.id], action: 'delete' }, 409)).toMatch(/Second/);
    await ok('DELETE', `/monitors/${second.id}`);
    await ok('DELETE', `/monitors/${first.id}`);
    await ok('DELETE', `/monitors/${x.id}`);
  });
});

describe('validation', () => {
  it('rejects source mismatches, bad formulas and bad metric expressions', async () => {
    const create = (type: string, config: Json) =>
      fails('POST', '/monitors', {
        type,
        name: 'Bad',
        config: { thresholds: { critical: 1 }, ...config },
      });
    expect(
      await create('metric', {
        queries: [{ name: 'a', source: 'logs', query: 'status:error' }],
      }),
    ).toMatch(/Invalid metric config/);
    expect(
      await create('log', {
        queries: [{ name: 'a', source: 'spans', query: 'service:api' }],
      }),
    ).toMatch(/log/i);
    expect(
      await create('metric', {
        queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }],
        formula: 'a * (',
      }),
    ).toMatch(/formula/i);
    expect(
      await create('metric', {
        queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{host:' }],
      }),
    ).toMatch(/Invalid metric config/);
    expect(
      await create('apm', {
        queries: [{ name: 'a', source: 'spans', query: 'service:api' }],
        formula: 'a / b',
      }),
    ).toMatch(/b/);
  });
});

describe('preview', () => {
  it('evaluates an unsaved definition with chart data and persists nothing', async () => {
    const q = 'avg:preview.cpu{*} by {host}';
    data.set(q, [
      [{ host: 'a' }, 95],
      [{ host: 'b' }, 75],
    ]);
    const before = (await opsvorn.ctx.db.select({ id: monitors.id }).from(monitors)).length;
    const res = await ok('POST', '/monitors/preview', {
      type: 'metric',
      config: {
        queries: [{ name: 'a', source: 'metrics', query: q }],
        thresholds: { critical: 90, warning: 70 },
        multiAlert: true,
      },
      from: at(-60),
      to: at(0),
    });
    expect(res.series).toHaveLength(2);
    expect(res.series[0].points.length).toBeGreaterThan(10);
    expect(res.thresholds).toMatchObject({ critical: 90, warning: 70 });
    expect(res.evaluation).toMatchObject({
      status: 'down',
      level: 'alert',
      message: '1 of 2 hosts alerting; max 95 > 90',
    });
    expect(res.evaluation.groups.map((g: Json) => [g.label, g.status, g.value])).toEqual([
      ['host:a', 'alert', 95],
      ['host:b', 'warn', 75],
    ]);
    expect((await opsvorn.ctx.db.select({ id: monitors.id }).from(monitors)).length).toBe(before);

    // /monitors/test previews telemetry types instead of running a check.
    const test = await ok('POST', '/monitors/test', {
      type: 'metric',
      config: {
        queries: [{ name: 'a', source: 'metrics', query: q }],
        thresholds: { critical: 99 },
      },
    });
    expect(test.evaluation).toMatchObject({ status: 'up' });
    expect(await fails('POST', '/monitors/preview', { type: 'http', config: {} })).toMatch(/Previews are available/);
  });
});

describe('end to end with real metrics', () => {
  it('alerts on metrics written to the store', async () => {
    setTelemetryQueryOverride(null);
    try {
      const now = Date.now();
      const samples = [];
      for (let i = 0; i < 60; i++) {
        for (const [queue, value] of [
          ['emails', 500],
          ['webhooks', 20],
        ] as const) {
          samples.push({
            name: 'e2e.queue.depth',
            kind: 'gauge' as const,
            timestamp: now - i * 10_000,
            value,
            tags: { queue },
          });
        }
      }
      expect((await writeMetrics(opsvorn.ctx, samples)).rejected).toBe(0);
      const m = await metric('Queue backlog', 'max:e2e.queue.depth{*} by {queue}', { thresholds: { critical: 100 }, aggregation: 'max', multiAlert: true });
      expect(await evaluateTelemetryMonitor(opsvorn.ctx, m.id)).toMatchObject({
        status: 'down',
        message: '1 of 2 queues alerting; max 500 > 100',
      });
      expect((await openAlerts(m.id)).map((a) => a.dedupKey)).toEqual([`monitor:${m.id}:queue:emails`]);
      const preview = await ok('POST', `/monitors/preview`, {
        type: 'metric',
        config: m.config,
        monitorId: m.id,
      });
      expect(preview.series.map((s: Json) => s.label).sort()).toEqual(['queue:emails', 'queue:webhooks']);
    } finally {
      setTelemetryQueryOverride(fixture);
    }
  });

  it('sums each query over the window before the formula with the sum aggregation', async () => {
    setTelemetryQueryOverride(null);
    try {
      // One failed request in a quiet minute, then 20 good requests a minute: 1 / 181 fail.
      const now = Date.now();
      const samples = [];
      for (let i = 2; i <= 11; i++) {
        const timestamp = now - i * 60_000;
        samples.push({ name: 'e2e.ratio.requests', kind: 'count' as const, timestamp, value: i === 11 ? 1 : 20, tags: { app: 'shop' } });
        samples.push({ name: 'e2e.ratio.errors', kind: 'count' as const, timestamp, value: i === 11 ? 1 : 0, tags: { app: 'shop' } });
      }
      expect((await writeMetrics(opsvorn.ctx, samples)).rejected).toBe(0);
      const config = {
        queries: [
          { name: 'a', source: 'metrics', query: 'sum:e2e.ratio.errors{*} by {app}' },
          { name: 'b', source: 'metrics', query: 'sum:e2e.ratio.requests{*} by {app}' },
        ],
        formula: 'a / b * 100',
        window: 900,
        aggregation: 'sum',
        thresholds: { critical: 5 },
        multiAlert: true,
      };
      const m = await metric('Shop error rate', 'unused', config);
      expect(await evaluateTelemetryMonitor(opsvorn.ctx, m.id)).toMatchObject({ status: 'up' });
      const preview = await ok('POST', '/monitors/preview', { type: 'metric', config, from: now - 3_600_000, to: now });
      const [group] = preview.evaluation.groups;
      expect(group.label).toBe('app:shop');
      expect(group.value).toBeCloseTo((1 / 181) * 100, 3);
      const last = preview.series[0].points.filter(([, v]: Point) => v !== null).at(-1);
      expect(last[1]).toBeCloseTo(group.value, 3);
      // A rate divides what the whole window has by the window.
      const rate = await ok('POST', '/monitors/preview', { type: 'metric', config: { ...config, formula: 'per_minute(b)' }, from: now - 3_600_000, to: now });
      expect(rate.evaluation.groups[0].value).toBeCloseTo(181 / 15, 3);
    } finally {
      setTelemetryQueryOverride(fixture);
    }
  });

  describe('log and trace values over the whole window', () => {
    // A quiet minute with one slow request, then 20 fast ones a minute, always from the same four users.
    const now = Date.now();
    const window = { window: 900, thresholds: { critical: 500 } };
    const logs = (measure: Json, config: Json = {}) => ({ queries: [{ name: 'a', source: 'logs', query: 'service:whole-window', measure }], ...window, ...config });
    const run = (type: string, config: Json, name = type) => ok('POST', '/monitors', { type, name, serviceId, config });

    beforeAll(async () => {
      setTelemetryQueryOverride(null);
      const input: LogInput[] = [];
      const spans: SpanInput[] = [];
      for (let minute = 2; minute <= 11; minute++) {
        const quiet = minute === 11;
        for (let i = 0; i < (quiet ? 1 : 20); i++) {
          const timestamp = now - minute * 60_000 + i * 100;
          const ms = quiet ? 5000 : 100;
          input.push({ timestamp, status: 'info', message: 'request', service: 'whole-window', attributes: { ms, user: `u${i % 4}` }, tags: {} });
          const hex = (n: number) => `${minute}${i}`.padStart(n, '1');
          spans.push({
            traceId: hex(32),
            spanId: hex(16),
            service: 'whole-window',
            name: 'http.request',
            kind: 'server',
            startUs: timestamp * 1000,
            durationUs: ms * 1000,
            status: quiet ? 'error' : 'ok',
            attributes: {},
            resourceAttributes: {},
            events: [],
            links: [],
          });
        }
      }
      expect((await writeLogs(opsvorn.ctx, input)).rejected).toBe(0);
      expect((await writeSpans(opsvorn.ctx, spans)).rejected).toBe(0);
    });
    afterAll(() => setTelemetryQueryOverride(fixture));

    it.each([
      ['log', logs({ agg: 'p95', field: '@ms' }), 100],
      ['log', logs({ agg: 'avg', field: '@ms' }), (5000 + 180 * 100) / 181],
      ['log', logs({ agg: 'cardinality', field: '@user' }), 4],
      ['log', logs({ agg: 'max', field: '@ms' }), 5000],
      ['log', logs({ agg: 'count' }), 181],
      ['apm', logs({ agg: 'p95', field: '@duration' }), 100],
      ['apm', logs({ agg: 'error_rate' }), (1 / 181) * 100],
    ])('%s monitor %#', async (type, config, value) => {
      const queries = config.queries.map((q) => ({ ...q, source: type === 'apm' ? 'spans' : 'logs' }));
      const preview = await ok('POST', '/monitors/preview', { type, config: { ...config, queries }, from: now - 3_600_000, to: now });
      expect(preview.evaluation.groups[0].value).toBeCloseTo(value, 1);
      expect(preview.series[0].points.at(-1)[1]).toBeCloseTo(value, 1);
    });

    it('evaluates a formula and a comparison with an earlier window on the same values', async () => {
      const share = {
        queries: [
          { name: 'a', source: 'logs', query: 'service:whole-window', measure: { agg: 'cardinality', field: '@user' } },
          { name: 'b', source: 'logs', query: 'service:whole-window', measure: { agg: 'count' } },
        ],
        formula: 'b / a',
        ...window,
      };
      const range = { from: now - 3_600_000, to: now };
      const perUser = await ok('POST', '/monitors/preview', { type: 'log', config: share, ...range });
      expect(perUser.evaluation.groups[0].value).toBeCloseTo(181 / 4, 1);

      const detection = { mode: 'change', compareToSeconds: 300, changeType: 'absolute' };
      const change = await ok('POST', '/monitors/preview', { type: 'log', config: logs({ agg: 'p95', field: '@ms' }, { window: 300, detection }), ...range });
      expect(change.evaluation.groups[0].value).toBeCloseTo(0, 1);
    });

    it('corrects stored and saved monitors that add such values up', async () => {
      const latency = await run('log', logs({ agg: 'p95', field: '@ms' }, { aggregation: 'sum' }), 'Latency');
      expect(latency.config.aggregation).toBe('overall');
      const volume = await run('log', logs({ agg: 'count' }), 'Volume');
      expect(volume.config.aggregation).toBe('sum');
      await opsvorn.ctx.db
        .update(monitors)
        .set({ config: { ...latency.config, aggregation: 'sum' } })
        .where(eq(monitors.id, latency.id));
      await opsvorn.ctx.db.execute(sql.raw(readFileSync(new URL('../drizzle/0007_whole_window_values.sql', import.meta.url), 'utf8')));
      const stored = await opsvorn.ctx.db.select({ id: monitors.id, config: monitors.config }).from(monitors);
      const aggregationOf = (id: string) => stored.find((m) => m.id === id)!.config.aggregation;
      expect(aggregationOf(latency.id)).toBe('overall');
      expect(aggregationOf(volume.id)).toBe('sum');
    });

    it('refuses an overall value of metrics and invalid searches', async () => {
      const metricConfig = { queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }], thresholds: { critical: 1 }, aggregation: 'overall' };
      expect(await fails('POST', '/monitors', { type: 'metric', name: 'x', serviceId, config: metricConfig })).toContain('need an aggregation');
      for (const [type, source] of [['log', 'logs'], ['apm', 'spans'], ['event', 'events']] as const)
        expect(await fails('POST', '/monitors', { type, name: 'x', serviceId, config: { queries: [{ name: 'a', source, query: '(service:a OR' }], thresholds: { critical: 1 } } })).toMatch(/quer|search/i);
    });
  });
});
