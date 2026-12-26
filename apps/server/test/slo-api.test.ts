import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { checkResults, monitorDailyStats, monitors, services } from '../src/db/schema';
import { evaluateRule } from '../src/quality/evaluate';
import { refreshSlo } from '../src/slo/refresh';
import { DAY, floorTo, MINUTE } from '../src/slo/window';

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;
let svc: string;
let monA: string;
let sloId: string;

const BASE = floorTo(Date.now(), MINUTE);
const TODAY = floorTo(BASE, DAY);
const iso = (t: number) => new Date(t).toISOString();
const day = (t: number) => iso(t).slice(0, 10);

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T = any>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return res.json() as T;
}

const errorOf = async (method: Method, url: string, body: unknown, status = 400) => {
  const res = await call(method, url, owner, body);
  expect(res.statusCode, res.body).toBe(status);
  return (res.json() as { error: string }).error;
};

const ratioSli = (mode: 'good' | 'bad' = 'bad') => ({
  ratio: {
    mode,
    numerator: { source: 'metrics', query: 'sum:http.requests{service:checkout,status:500}.as_count()' },
    total: { source: 'metrics', query: 'sum:http.requests{service:checkout}.as_count()' },
  },
});

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  const created = await call('POST', '/users', owner, { name: 'Vic', email: 'vic@example.com', password: 'vic-password', role: 'viewer' });
  expect(created.statusCode).toBeLessThan(300);
  viewer = cookieOf(await call('POST', '/auth/login', null, { email: 'vic@example.com', password: 'vic-password' }));

  const db = opsvorn.ctx.db;
  svc = (await db.insert(services).values({ name: 'checkout' }).returning())[0]!.id;
  monA = (await db.insert(monitors).values({ name: 'Checkout API', type: 'http' }).returning())[0]!.id;
  // six past days of history as daily stats, and 20 checks (one down) two minutes ago
  await db.insert(monitorDailyStats).values(Array.from({ length: 6 }, (_, i) => ({ monitorId: monA, day: day(TODAY - (i + 1) * DAY), total: 1000, up: 995, down: 5 })));
  const minute = BASE - 2 * MINUTE;
  await db.insert(checkResults).values(
    Array.from({ length: 20 }, (_, i) => ({ monitorId: monA, locationId: 'local', status: i === 0 ? 'down' : 'up', latencyMs: 40, createdAt: new Date(minute + 1000 + i * 100) })),
  );
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

describe('SLO API: pre-v2 compatibility', () => {
  it('creates a monitor SLO from a pre-v2 body and reports status and daily history', async () => {
    const s = await ok('POST', '/slos', { name: 'Checkout availability', monitorIds: [monA], target: 99, windowDays: 7, serviceId: svc });
    sloId = s.id;
    expect(s).toMatchObject({ name: 'Checkout availability', sliType: 'monitor', windowType: 'rolling', windowDays: 7, target: 99, burnAlert: false, monitorIds: [monA], serviceId: svc });

    const got = await ok('GET', `/slos/${sloId}`);
    expect(got.status).toMatchObject({ total: 6020, good: 5989, windowLabel: 'Last 7 days' });
    expect(got.status.sli).toBeCloseTo((5989 / 6020) * 100, 9);
    expect(got.status.budgetRemaining).toBeCloseTo(1 - 31 / 6020 / 0.01, 9);
    expect(got.status).toHaveProperty('burnRate1h');
    expect(got.status).toHaveProperty('burnRate6h');
    expect(got.pageBurnRate).toBe(14.4);
    expect(got.monitors).toEqual([{ id: monA, name: 'Checkout API', status: expect.any(String) }]);
    expect(got.serviceName).toBe('checkout');

    // A quality gate rule reads the same error budget: about 49% of it is left.
    await refreshSlo(opsvorn.ctx, sloId);
    const gate = (config: object, service: string | null = 'checkout') =>
      evaluateRule(opsvorn.ctx, { kind: 'slo', config } as never, {
        subject: { repo: null, sha: null, branch: null, base: null, pr: null, service, env: null, version: null },
        startedAt: Date.now(),
        now: Date.now(),
      });
    expect(await gate({ minBudget: 20 })).toMatchObject({ outcome: 'passed', link: `/slos/${sloId}` });
    expect(await gate({ minBudget: 60, sloIds: [sloId] }, null)).toMatchObject({ outcome: 'failed', items: [expect.stringMatching(/^Checkout availability: 4\d.*% of the error budget left, at least 60% needed$/)] });
    expect(await gate({}, 'unknown')).toMatchObject({ outcome: 'no_data' });
    const past = got.series.filter((d: { day: string }) => d.day < day(TODAY));
    expect(past.map((d: { day: string }) => d.day)).toEqual(Array.from({ length: 6 }, (_, i) => day(TODAY - (6 - i) * DAY)));
    expect(past[0]).toMatchObject({ total: 1000, up: 995, sli: 99.5 });
    expect(got.series.reduce((a: number, d: { total: number }) => a + d.total, 0)).toBe(6020);

    const list = await ok<any[]>('GET', '/slos', undefined, viewer);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: sloId, serviceName: 'checkout', frozen: false, pageBurnRate: 14.4 });
    expect(list[0].status.total).toBe(6020);
  });

  it('accepts a full pre-v2 PUT body and merges partial v2 bodies', async () => {
    const full = await ok('PUT', `/slos/${sloId}`, { name: 'Checkout availability', monitorIds: [monA], target: 98.5, windowDays: 7, serviceId: svc, burnAlert: false });
    expect(full).toMatchObject({ target: 98.5, monitorIds: [monA], windowDays: 7 });
    const partial = await ok('PUT', `/slos/${sloId}`, { target: 99, tags: ['team:payments'] });
    expect(partial).toMatchObject({ name: 'Checkout availability', target: 99, monitorIds: [monA], serviceId: svc, tags: ['team:payments'] });
    const events = await ok<any[]>('GET', `/slos/${sloId}/events`);
    expect(events.map((e) => e.message)).toEqual(expect.arrayContaining(['SLO created', 'Updated by Olive Owner: target, tags']));
  });
});

describe('SLO API: validation and permissions', () => {
  it('rejects invalid definitions', async () => {
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 100 })).toMatch(/target/);
    expect(await errorOf('POST', '/slos', { name: 'x', target: 99 })).toMatch(/monitor/);
    expect(await errorOf('POST', '/slos', { name: 'x', sliType: 'ratio', target: 99 })).toMatch(/ratio SLI needs/);
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, burnAlert: true })).toMatch(/needs a service/);
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, windowType: 'calendar', timezone: 'Mars/Olympus' })).toMatch(/timezone/i);
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, warningTarget: 98 })).toMatch(/warning target/);
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, groupBy: ['region'] })).toMatch(/group by/);
    const policy = { id: 'fast', name: 'Fast burn', kind: 'burn', burnRate: 14.4, action: 'page' };
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, alertPolicies: [policy, policy] })).toMatch(/used twice/);
    expect(await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, alertPolicies: [{ ...policy, longWindowMinutes: 5, shortWindowMinutes: 60 }] })).toMatch(
      /shorter/,
    );
    expect(
      await errorOf('POST', '/slos', { name: 'x', monitorIds: [monA], target: 99, budgetPolicies: [{ id: 'b', name: 'Hook', when: 'exhausted', webhookUrl: 'ftp://example.test/x' }] }),
    ).toMatch(/http or https/);
    expect(await errorOf('POST', '/slos', { name: 'x', target: 99, sliType: 'ratio', sli: { ratio: { ...ratioSli().ratio, total: { source: 'metrics', query: 'not a query(' } } } })).toBeTruthy();
    expect(await errorOf('GET', '/slos/not-a-uuid', undefined)).toBeTruthy();
    expect(await errorOf('GET', `/slos/${svc}`, undefined, 404)).toMatch(/SLO/);
  });

  it('lets viewers read and only responders change SLOs', async () => {
    expect((await call('GET', '/slos', null)).statusCode).toBe(401);
    expect((await call('GET', `/slos/${sloId}`, viewer)).statusCode).toBe(200);
    expect((await call('GET', `/slos/${sloId}/widget`, viewer)).statusCode).toBe(200);
    const denied: [Method, string, unknown][] = [
      ['POST', '/slos', { name: 'v', monitorIds: [monA], target: 99 }],
      ['PUT', `/slos/${sloId}`, { target: 95 }],
      ['DELETE', `/slos/${sloId}`, undefined],
      ['POST', '/slos/import', { text: 'kind: SLO' }],
      ['POST', `/slos/${sloId}/corrections`, { kind: 'once', startsAt: iso(BASE - DAY), endsAt: iso(BASE) }],
      ['POST', `/slos/${sloId}/refresh`, {}],
      ['POST', '/slos/freezes', { serviceId: svc, reason: 'x' }],
      ['POST', '/slos/reports', { name: 'r' }],
    ];
    for (const [method, url, body] of denied) expect((await call(method, url, viewer, body)).statusCode, `${method} ${url}`).toBe(403);
  });
});

describe('SLO API: v2 SLOs', () => {
  it('previews an unsaved definition', async () => {
    const p = await ok('POST', '/slos/preview', { monitorIds: [monA], target: 99, groupBy: ['monitor'] });
    expect(p.total).toBe(6020);
    expect(p.good).toBe(5989);
    expect(p.series.length).toBeGreaterThanOrEqual(30 * 24);
    expect(p.groups).toEqual([expect.objectContaining({ grp: `monitor:${monA}`, label: 'Checkout API' })]);
    expect(await errorOf('POST', '/slos/preview', { target: 99, sliType: 'time_slice' })).toMatch(/time-slice/);
  });

  it('creates ratio and calendar-window SLOs with alert and budget policies', async () => {
    const r = await ok('POST', '/slos', {
      name: 'Checkout requests',
      sliType: 'ratio',
      sli: ratioSli(),
      target: 99.5,
      windowType: 'calendar',
      calendarUnit: 'month',
      timezone: 'America/New_York',
      groupBy: ['region'],
      serviceId: svc,
      alertPolicies: [{ id: 'fast', name: 'Fast burn', kind: 'burn', longWindowMinutes: 60, burnRate: 14.4, action: 'page' }],
      budgetPolicies: [{ id: 'stop-ship', name: 'Stop shipping', when: 'exhausted', freeze: true, declareIncident: true, incidentSeverity: 'SEV-2' }],
    });
    expect(r).toMatchObject({ sliType: 'ratio', windowType: 'calendar', calendarUnit: 'month', timezone: 'America/New_York', burnAlert: true, groupBy: ['region'] });
    expect(r.alertPolicies[0]).toMatchObject({ id: 'fast', longWindowMinutes: 60, shortWindowMinutes: 5 });
    expect(r.budgetPolicies[0]).toMatchObject({ id: 'stop-ship', freeze: true, incidentSeverity: 'SEV-2' });
    expect(r.sli.ratio).toMatchObject({ mode: 'bad' });

    const got = await ok('GET', `/slos/${r.id}`);
    expect(got.status.windowLabel).toMatch(/^[A-Z][a-z]+ \d{4}$/);
    expect(got.status.total).toBe(0);
    expect(got.series).toEqual([]);

    const ts = await ok('POST', '/slos', {
      name: 'Checkout latency',
      sliType: 'time_slice',
      sli: { timeSlice: { query: { source: 'metrics', query: 'avg:checkout.latency.p95{*}' }, op: '<', threshold: 300, sliceMinutes: 1 } },
      target: 99,
      windowDays: 28,
    });
    expect(ts.sli.timeSlice).toEqual({ query: { source: 'metrics', query: 'avg:checkout.latency.p95{*}' }, op: '<', threshold: 300, sliceMinutes: 1, noData: 'skip' });
    expect(ts.monitorIds).toEqual([]);
    await ok('DELETE', `/slos/${ts.id}`);
    expect((await call('GET', `/slos/${ts.id}`, owner)).statusCode).toBe(404);
  });

  it('serves history, the widget and a rebuild', async () => {
    const h = await ok('GET', `/slos/${sloId}/history?range=30d&bucket=day`);
    expect(h.bucket).toBe('day');
    const days = h.points.filter((p: { day: string }) => p.day < day(TODAY));
    expect(days).toHaveLength(6);
    expect(days[5]).toMatchObject({ total: 1000, good: 995 });
    expect(days[5].windowSli).toBeCloseTo(99.5, 9);
    const hourly = await ok('GET', `/slos/${sloId}/history?range=24h`);
    expect(hourly.bucket).toBe('hour');
    expect(await errorOf('GET', `/slos/${sloId}/history?range=2y`, undefined)).toMatch(/range/);

    const w = await ok('GET', `/slos/${sloId}/widget`, undefined, viewer);
    expect(w).toMatchObject({ id: sloId, name: 'Checkout availability', target: 99, sliType: 'monitor', serviceName: 'checkout' });
    expect(w.status.sli).toBeCloseTo((5989 / 6020) * 100, 9);
    expect(w.series.length).toBeGreaterThanOrEqual(6);

    const rebuilt = await ok('POST', `/slos/${sloId}/refresh`, { rebuild: true });
    expect(rebuilt.status.total).toBe(6020);
    const events = await ok<any[]>('GET', `/slos/${sloId}/events?limit=50`);
    expect(events[0].message).toBe('History recompute requested by Olive Owner');
  });

  it('manages corrections and leaves corrected time out of the budget', async () => {
    expect(await errorOf('POST', `/slos/${sloId}/corrections`, { kind: 'once', startsAt: iso(BASE) })).toMatch(/start and an end/);
    expect(await errorOf('POST', `/slos/${sloId}/corrections`, { kind: 'once', startsAt: iso(BASE), endsAt: iso(BASE - MINUTE) })).toMatch(/end after/);
    expect(await errorOf('POST', `/slos/${sloId}/corrections`, { kind: 'recurring', cron: 'every tuesday', durationMinutes: 30 })).toMatch(/cron/);
    expect(await errorOf('POST', `/slos/${sloId}/corrections`, { kind: 'maintenance' })).toMatch(/maintenance window/);

    const c = await ok('POST', `/slos/${sloId}/corrections`, {
      description: 'Planned database failover',
      category: 'scheduled_maintenance',
      kind: 'once',
      startsAt: iso(BASE - 3 * MINUTE),
      endsAt: iso(BASE),
    });
    expect(c).toMatchObject({ kind: 'once', description: 'Planned database failover', createdBy: expect.any(String) });
    const corrected = await ok('GET', `/slos/${sloId}`);
    expect(corrected.status).toMatchObject({ total: 6000, good: 5970 });
    expect(corrected.corrections).toHaveLength(1);

    const updated = await ok('PUT', `/slos/${sloId}/corrections/${c.id}`, { description: 'Nightly batch', kind: 'recurring', cron: '0 3 * * *', durationMinutes: 30, timezone: 'Europe/Berlin' });
    expect(updated).toMatchObject({ id: c.id, kind: 'recurring', cron: '0 3 * * *', durationMinutes: 30, timezone: 'Europe/Berlin', startsAt: null });
    expect(await ok<any[]>('GET', `/slos/${sloId}/corrections`, undefined, viewer)).toEqual([expect.objectContaining({ id: c.id, maintenanceWindowTitle: null })]);

    await ok('DELETE', `/slos/${sloId}/corrections/${c.id}`);
    expect(await ok<any[]>('GET', `/slos/${sloId}/corrections`)).toEqual([]);
    expect((await ok('GET', `/slos/${sloId}`)).status.total).toBe(6020);
    expect((await call('DELETE', `/slos/${sloId}/corrections/${c.id}`, owner)).statusCode).toBe(404);
    const kinds = (await ok<any[]>('GET', `/slos/${sloId}/events`)).filter((e) => e.kind === 'correction').map((e) => e.message);
    expect(kinds).toEqual([
      'Correction removed by Olive Owner: Nightly batch',
      'Correction updated by Olive Owner: Nightly batch',
      'Correction added by Olive Owner: Planned database failover',
    ]);
  });
});

describe('SLO API: release freezes', () => {
  it('freezes services by hand and answers deploy tooling', async () => {
    expect(await errorOf('POST', '/slos/freezes', { reason: 'Nothing named' })).toMatch(/service/);
    const f = await ok('POST', '/slos/freezes', { serviceId: svc, services: ['Checkout-Web'], reason: 'Holiday freeze', durationMinutes: 120, sloId });
    expect(f).toMatchObject({ source: 'manual', sloId, sloName: 'Checkout availability', serviceId: svc, reason: 'Holiday freeze', endedAt: null });
    expect(f.services).toEqual(expect.arrayContaining(['checkout', 'checkout-web']));

    const state = await ok('GET', '/slos/freeze?service=checkout-web', undefined, viewer);
    expect(state).toMatchObject({ service: 'checkout-web', frozen: true });
    expect(state.freezes.map((x: { id: string }) => x.id)).toEqual([f.id]);
    expect((await ok('GET', `/slos/freeze?service=${svc}`)).frozen).toBe(true);
    expect((await ok('GET', '/slos/freeze?service=payments')).frozen).toBe(false);
    expect((await ok<any[]>('GET', '/slos')).find((s) => s.id === sloId).frozen).toBe(true);
    expect((await ok<any[]>('GET', '/slos/freezes')).map((x) => [x.id, x.active])).toEqual([[f.id, true]]);
    expect((await ok('GET', `/slos/${sloId}`)).freezes.map((x: { id: string }) => x.id)).toEqual([f.id]);

    const lifted = await ok('POST', `/slos/freezes/${f.id}/lift`);
    expect(lifted.endedAt).not.toBeNull();
    expect(lifted.endedBy).toBe('Olive Owner');
    expect((await ok('GET', '/slos/freeze?service=checkout-web')).frozen).toBe(false);
    expect(await ok<any[]>('GET', '/slos/freezes')).toEqual([]);
    expect((await ok<any[]>('GET', '/slos/freezes?state=all')).map((x) => [x.id, x.active])).toEqual([[f.id, false]]);
    const msgs = (await ok<any[]>('GET', `/slos/${sloId}/events`)).filter((e) => e.kind === 'freeze').map((e) => e.message);
    expect(msgs).toEqual(['Release freeze lifted by Olive Owner', 'Release freeze started by Olive Owner: Holiday freeze']);
  });
});

describe('SLO API: OpenSLO and Sloth', () => {
  it('exports OpenSLO YAML that imports back into the same SLO', async () => {
    const all = await call('GET', '/slos/export', viewer);
    expect(all.statusCode).toBe(200);
    expect(all.headers['content-type']).toMatch(/application\/yaml/);
    expect(all.body).toContain('apiVersion: openslo/v1');
    expect(all.body).toContain('displayName: Checkout availability');
    expect(all.body).toContain('displayName: Checkout requests');

    const list = await ok<any[]>('GET', '/slos');
    const requests = list.find((s) => s.name === 'Checkout requests');
    const one = await call('GET', `/slos/${requests.id}/export`, owner);
    expect(one.headers['content-disposition']).toContain('checkout-requests.yaml');

    const dry = await ok('POST', '/slos/import', { text: one.body, dryRun: true });
    expect(dry).toMatchObject({ format: 'openslo', dryRun: true, errors: [] });
    expect(dry.slos).toEqual([{ name: 'Checkout requests', action: 'update', id: requests.id, error: null, warnings: [] }]);

    await ok('DELETE', `/slos/${requests.id}`);
    const res = await ok('POST', '/slos/import', { text: one.body });
    expect(res.slos).toEqual([{ name: 'Checkout requests', action: 'create', id: expect.any(String), error: null, warnings: [] }]);
    const back = await ok('GET', `/slos/${res.slos[0].id}`);
    for (const k of ['sliType', 'sli', 'target', 'windowType', 'calendarUnit', 'timezone', 'groupBy', 'serviceId'] as const) expect(back[k], k).toEqual(requests[k]);
    expect(back.alertPolicies.map((p: { id: string; burnRate: number }) => [p.id, p.burnRate])).toEqual([['fast', 14.4]]);
  });

  it('imports Sloth specs and reports problems per SLO', async () => {
    const sloth = (service: string) => `
version: prometheus/v1
service: ${service}
slos:
  - name: requests-availability
    objective: 99.9
    sli:
      events:
        error_query: sum(rate(http_requests_total{job="checkout",code=~"5.."}[{{.window}}]))
        total_query: sum(rate(http_requests_total{job="checkout"}[{{.window}}]))
    alerting:
      name: CheckoutAvailability
`;
    const res = await ok('POST', '/slos/import', { text: sloth('checkout') });
    expect(res.format).toBe('sloth');
    expect(res.slos).toHaveLength(1);
    expect(res.slos[0]).toMatchObject({ action: 'create', error: null, warnings: [] });
    const s = await ok('GET', `/slos/${res.slos[0].id}`);
    expect(s).toMatchObject({ sliType: 'ratio', target: 99.9, serviceId: svc, burnAlert: true });
    expect(s.alertPolicies.some((p: { action: string }) => p.action === 'page')).toBe(true);

    const unknown = await ok('POST', '/slos/import', { text: sloth('inventory'), dryRun: true });
    expect(unknown.slos[0].action).toBe('create');
    expect(unknown.slos[0].warnings[0]).toMatch(/No on-call service named "inventory"/);

    const broken = await ok('POST', '/slos/import', { text: 'kind: [unclosed' });
    expect(broken.errors[0]).toMatch(/Invalid YAML/);
    expect(broken.slos).toEqual([]);
  });
});

describe('SLO API: reports', () => {
  it('runs compliance reports with CSV downloads', async () => {
    await ok('PUT', `/slos/${sloId}`, { team: '=cmd' });
    expect(await errorOf('POST', '/slos/reports', { name: 'r', channelIds: [svc] })).toMatch(/channels/);
    const r = await ok('POST', '/slos/reports', { name: 'Checkout monthly', scope: { serviceId: svc }, schedule: 'monthly', timezone: 'Europe/Berlin' });
    expect(r).toMatchObject({ name: 'Checkout monthly', schedule: 'monthly', enabled: true });
    expect(Date.parse(r.nextRunAt)).toBeGreaterThan(Date.now());

    const run = await ok('POST', `/slos/reports/${r.id}/run`, { period: 'current' });
    expect(run.data.summary.slos).toBeGreaterThanOrEqual(2);
    const row = run.data.slos.find((x: { sloId: string }) => x.sloId === sloId);
    expect(row).toMatchObject({ name: 'Checkout availability', service: 'checkout', team: '=cmd', target: 99 });

    const csv = await call('GET', `/slos/reports/${r.id}/runs/${run.id}?format=csv`, viewer);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body.split('\n')[0]).toBe('slo,service,team,target,sli,met,good,total,budget_consumed,alerts,incidents,worst_day,worst_day_sli');
    expect(csv.body).toContain("Checkout availability,checkout,'=cmd,99,");
    const json = await ok('GET', `/slos/reports/${r.id}/runs/${run.id}`);
    expect(json.reportName).toBe('Checkout monthly');

    const reports = await ok<any[]>('GET', '/slos/reports', undefined, viewer);
    expect(reports.map((x) => [x.id, x.lastRun?.id])).toEqual([[r.id, run.id]]);
    expect((await ok('GET', `/slos/reports/${r.id}`)).runs).toHaveLength(1);

    const preview = await ok('POST', '/slos/reports/preview', { scope: { sloIds: [sloId] }, schedule: 'weekly', period: 'current' }, viewer);
    expect(preview.slos.map((x: { sloId: string }) => x.sloId)).toEqual([sloId]);

    const updated = await ok('PUT', `/slos/reports/${r.id}`, { name: 'Checkout weekly', scope: { serviceId: svc }, schedule: 'weekly' });
    expect(updated.schedule).toBe('weekly');
    await ok('DELETE', `/slos/reports/${r.id}`);
    expect((await call('GET', `/slos/reports/${r.id}`, owner)).statusCode).toBe(404);
  });
});
