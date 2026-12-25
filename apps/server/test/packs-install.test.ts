// Packs end to end over the API: detection from seeded telemetry, install / reinstall / upgrade
// plans / uninstall with edited resources, RBAC, settings, no-data paging, auto-install and
// custom packs.
import type { LightMyRequestResponse } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { alerts, auditLog, packState } from '../src/db/schema';
import type { PackDetail, PackHealth, PackInstallResult, PackListResponse, PackUpgradePlan, PackValidationResult } from '../src/shared/packs';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { resetLogScan } from '../src/telemetry/packs/detect';
import { autoInstall, checkNoData } from '../src/telemetry/packs/runtime';

let opsvorn: Opsvorn;
let owner: string;
let viewer: string;
let responder: string;
const now = Date.now();

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, cookie: string | null, body?: unknown) =>
  opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });

async function ok<T>(method: Method, url: string, body?: unknown, cookie = owner): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 600)}`);
  return (res.body ? res.json() : null) as T;
}

async function login(name: string, email: string, role: string): Promise<string> {
  const created = await call('POST', '/users', owner, { name, email, password: `${role}-password`, role });
  expect(created.statusCode, created.body).toBeLessThan(300);
  return cookieOf(await call('POST', '/auth/login', null, { email, password: `${role}-password` }));
}

const pg = async () => (await ok<PackListResponse>('GET', '/packs')).packs.find((p) => p.id === 'postgresql')!;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  viewer = await login('Vic', 'vic@example.com', 'viewer');
  responder = await login('Rae', 'rae@example.com', 'responder');

  // postgres_exporter metrics for one server, plus PostgreSQL server logs.
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const t = now - i * 60_000;
    const tags = { datname: 'orders', env: 'prod' };
    samples.push(
      { name: 'pg_stat_database_numbackends', kind: 'gauge' as const, timestamp: t, value: 40, tags, host: 'db-1' },
      { name: 'pg_settings_max_connections', kind: 'gauge' as const, timestamp: t, value: 100, tags: { env: 'prod' }, host: 'db-1' },
      { name: 'pg_stat_database_xact_commit', kind: 'count' as const, timestamp: t, value: 120, tags, host: 'db-1' },
    );
  }
  expect((await writeMetrics(opsvorn.ctx, samples)).rejected).toBe(0);
  await writeLogs(opsvorn.ctx, [
    { timestamp: now - 30_000, status: 'info', message: '2024-05-01 12:00:03.789 UTC [1] LOG:  checkpoint starting: time', source: 'postgresql', host: 'db-1', attributes: {}, tags: {} },
  ]);
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

describe('catalog and detection', () => {
  it('lists the catalog before detection has run', async () => {
    const list = await ok<PackListResponse>('GET', '/packs', undefined, viewer);
    expect(list.checkedAt).toBeNull();
    const p = list.packs.find((x) => x.id === 'postgresql')!;
    expect(p).toMatchObject({ kind: 'pack', category: 'databases', custom: false, detection: null, installation: null, recommended: false });
    expect(p.schemes).toEqual(['datadog', 'otel', 'prometheus']);
    expect(p.counts.dashboards).toBeGreaterThan(0);
  });

  it('detects the pack, its naming scheme and hosts from live data', async () => {
    expect((await call('POST', '/packs/refresh', viewer)).statusCode).toBe(403);
    resetLogScan(opsvorn.ctx);
    const list = await ok<PackListResponse>('POST', '/packs/refresh', undefined, responder);
    expect(list.checkedAt).not.toBeNull();
    const p = list.packs.find((x) => x.id === 'postgresql')!;
    expect(p.recommended).toBe(true);
    expect(p.detection).toMatchObject({ detected: true, scheme: 'prometheus' });
    expect(p.detection!.signals).toEqual(expect.arrayContaining(['metrics', 'logs']));
    expect(p.detection!.hosts).toBeGreaterThanOrEqual(1);
  });

  it('serves details rendered for the detected scheme', async () => {
    const d = await ok<PackDetail>('GET', '/packs/postgresql', undefined, viewer);
    expect(d.previewScheme).toBe('prometheus');
    expect(d.detection!.hostNames).toContain('db-1');
    expect(d.detection!.envs).toContain('prod');
    expect(d.metrics.find((m) => m.name === 'postgresql.connections')).toMatchObject({ receiving: true, names: { prometheus: 'pg_stat_database_numbackends' } });
    expect(d.metrics.find((m) => m.name === 'postgresql.deadlocks')!.receiving).toBe(false);
    const sat = d.monitors.find((m) => m.key === 'connection-saturation')!;
    expect(sat.query).toContain('pg_stat_database_numbackends');
    expect(sat.condition).toBe('avg over 5m > 90 (warn 75)');
    expect(sat.schemes).toEqual(['datadog', 'otel', 'prometheus']);
    expect(d.logs[0]!.samples.every((s) => s.errors.length === 0)).toBe(true);
    const guide = JSON.stringify(d.guides);
    expect(guide).toContain('http://opsvorn.test');
    expect(guide).toContain('{{ingestKey}}');
    expect(guide).not.toMatch(/\{\{(baseUrl|intakeHost|intakePort|logsNoSsl)\}\}/);

    const otel = await ok<PackDetail>('GET', '/packs/postgresql?scheme=otel', undefined, viewer);
    expect(otel.previewScheme).toBe('otel');
    expect(otel.monitors.find((m) => m.key === 'connection-saturation')!.query).toContain('postgresql.backends');
    expect((await call('GET', '/packs/nope', viewer)).statusCode).toBe(404);
    expect((await call('GET', '/packs/Bad_Id', viewer)).statusCode).toBe(400);
  });
});

describe('install, reinstall, upgrade and uninstall', () => {
  let monitorId: string;

  it('installs only for admins, in the detected scheme', async () => {
    expect((await call('POST', '/packs/postgresql/install', viewer, {})).statusCode).toBe(403);
    expect((await call('POST', '/packs/postgresql/install', responder, {})).statusCode).toBe(403);
    expect((await call('POST', '/packs/postgresql/install', owner, { monitors: ['nope'] })).statusCode).toBe(400);
    expect((await call('POST', '/packs/postgresql/install', owner, { env: 'prod; drop' })).statusCode).toBe(400);
    expect((await call('POST', '/packs/postgresql/install', owner, { tagFilter: 'env:(' })).statusCode).toBe(400);

    const res = await ok<PackInstallResult>('POST', '/packs/postgresql/install', { env: 'prod' });
    const inst = res.installation;
    expect(inst.scheme).toBe('prometheus');
    expect(inst.options.env).toBe('prod');
    expect(res.created).toBe(inst.items.length);
    expect(res.updated + res.unchanged).toBe(0);
    const kinds = new Set(inst.items.map((i) => i.kind));
    expect(kinds).toEqual(new Set(['dashboard', 'monitor', 'pipeline']));
    // Recommended monitors only.
    expect(inst.options.monitors).not.toContain('cache-hit-ratio');
    expect(inst.items.every((i) => i.state === 'ok')).toBe(true);

    const mon = inst.items.find((i) => i.kind === 'monitor' && i.key === 'connection-saturation')!;
    monitorId = mon.id;
    const m = await ok<{ name: string; tags: string[]; config: { queries: Array<{ query: string }> } }>('GET', `/monitors/${mon.id}`);
    expect(m.name).toBe('[PostgreSQL] Connection usage is high');
    expect(m.tags).toContain('pack:postgresql');
    expect(m.config.queries[0]!.query).toContain('pg_stat_database_numbackends');
    expect(m.config.queries[0]!.query).toContain('env:prod');
    const dash = inst.items.find((i) => i.kind === 'dashboard')!;
    const board = await ok<{ variables: Array<{ name: string; default: string }> }>('GET', `/dashboards/${dash.id}`);
    expect(board.variables.length).toBeGreaterThan(0);
    const pipe = inst.items.find((i) => i.kind === 'pipeline')!;
    expect(pipe.url).toBe(`/logs/pipelines/${pipe.id}`);
    await ok('GET', `/logs/pipelines/${pipe.id}`);

    const audits = await opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.action, 'pack.install'), eq(auditLog.entityId, 'postgresql')));
    expect(audits).toHaveLength(1);
    expect((await pg()).installation).toMatchObject({ resources: inst.items.length, modified: 0, health: 'healthy' });
    expect((await pg()).recommended).toBe(false);
  });

  it('is idempotent', async () => {
    const res = await ok<PackInstallResult>('POST', '/packs/postgresql/install', {});
    expect(res.created).toBe(0);
    expect(res.updated).toBe(0);
    expect(res.unchanged).toBe(res.installation.items.length);
    expect(res.installation.options.env).toBe('prod');
  });

  it('keeps resources edited since the install, unless told to overwrite', async () => {
    await ok('PATCH', `/monitors/${monitorId}`, { name: 'Our own connection alert' });
    const list = await pg();
    expect(list.installation!.modified).toBe(1);

    const plan = await ok<PackUpgradePlan>('GET', '/packs/postgresql/upgrade', undefined, viewer);
    expect(plan.available).toBe(false);
    expect(plan.changes.find((c) => c.key === 'connection-saturation')).toMatchObject({ modified: true });

    const again = await ok<PackInstallResult>('POST', '/packs/postgresql/install', {});
    expect(again.skipped.map((s) => s.key)).toContain('connection-saturation');
    expect((await ok<{ name: string }>('GET', `/monitors/${monitorId}`)).name).toBe('Our own connection alert');

    // Narrowing the selection removes unmodified monitors that are no longer wanted.
    const fewer = await ok<PackInstallResult>('POST', '/packs/postgresql/install', { monitors: ['connection-saturation', 'replication-lag'] });
    expect(fewer.installation.items.filter((i) => i.kind === 'monitor').map((i) => i.key).sort()).toEqual(['connection-saturation', 'replication-lag']);
  });

  it('refuses to delete edited resources on uninstall, then keeps them on request', async () => {
    const res = await call('POST', '/packs/postgresql/uninstall', owner, {});
    expect(res.statusCode).toBe(409);
    const body = res.json() as { error: string; modified: Array<{ id: string }> };
    expect(body.modified.map((m) => m.id)).toEqual([monitorId]);

    const out = await ok<{ deleted: number; kept: Array<{ id: string }> }>('POST', '/packs/postgresql/uninstall', { keep: [monitorId] });
    expect(out.kept.map((k) => k.id)).toEqual([monitorId]);
    expect(out.deleted).toBeGreaterThan(0);
    await ok('GET', `/monitors/${monitorId}`);
    expect((await pg()).installation).toBeNull();
    await ok('DELETE', `/monitors/${monitorId}`);
  });
});

describe('health, no-data paging and auto-install', () => {
  let serviceId: string;

  it('pages once when an installed pack stops sending data, and resolves when it resumes', async () => {
    serviceId = (await ok<{ id: string }>('POST', '/services', { name: 'Databases' })).id;
    const res = await ok<PackInstallResult>('POST', '/packs/postgresql/install', { serviceId, monitors: [] });
    expect(res.installation.noData).toMatchObject({ enabled: true, minutes: 30, serviceId, severity: 'high' });

    const health = await ok<PackHealth>('GET', '/packs/postgresql/health', undefined, viewer);
    expect(health).toMatchObject({ installed: true, state: 'healthy', alert: null });
    expect(health.signals.find((s) => s.signal === 'metrics')!.lastSeenAt).not.toBeNull();

    const silentSince = new Date(now - 2 * 3600_000);
    await opsvorn.ctx.db.update(packState).set({ lastSeenAt: silentSince }).where(eq(packState.packId, 'postgresql'));
    expect(await checkNoData(opsvorn.ctx)).toEqual({ raised: 1, resolved: 0 });
    expect(await checkNoData(opsvorn.ctx)).toEqual({ raised: 0, resolved: 0 });
    const [alert] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `packs:${res.installation.id}:nodata`));
    expect(alert).toMatchObject({ status: 'triggered', serviceId, severity: 'high', source: 'packs' });
    const stale = await ok<PackHealth>('GET', '/packs/postgresql/health');
    expect(stale.state).toBe('stale');
    expect(stale.alert).toMatchObject({ id: String(alert!.id), status: 'triggered' });
    expect((await pg()).installation).toMatchObject({ health: 'stale', noDataAlert: true });

    await opsvorn.ctx.db.update(packState).set({ lastSeenAt: new Date() }).where(eq(packState.packId, 'postgresql'));
    expect(await checkNoData(opsvorn.ctx)).toEqual({ raised: 0, resolved: 1 });
    const [after] = await opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, alert!.id));
    expect(after!.status).toBe('resolved');
  });

  it('turning paging off resolves an open page; settings are admin-only and validated', async () => {
    await opsvorn.ctx.db.update(packState).set({ lastSeenAt: new Date(now - 3 * 3600_000), alertSeenAt: null }).where(eq(packState.packId, 'postgresql'));
    expect((await checkNoData(opsvorn.ctx)).raised).toBe(1);
    expect((await call('PUT', '/packs/postgresql/settings', responder, { noData: { enabled: false } })).statusCode).toBe(403);
    expect((await call('PUT', '/packs/postgresql/settings', owner, { noData: { minutes: 1 } })).statusCode).toBe(400);
    expect((await call('PUT', '/packs/postgresql/settings', owner, { noData: { serviceId: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(400);
    const h = await ok<PackHealth>('PUT', '/packs/postgresql/settings', { noData: { enabled: false, minutes: 45 } });
    expect(h.noData).toMatchObject({ enabled: false, minutes: 45, serviceId });
    const open = await opsvorn.ctx.db.select().from(alerts).where(and(eq(alerts.source, 'packs'), sql`${alerts.status} <> 'resolved'`));
    expect(open).toHaveLength(0);
    expect((await checkNoData(opsvorn.ctx)).raised).toBe(0);
    await ok('POST', '/packs/postgresql/uninstall', { force: true });
  });

  it('auto-installs detected packs that opted in', async () => {
    await ok('PUT', '/packs/postgresql/settings', { autoInstall: true });
    expect((await pg()).autoInstall).toBe(true);
    expect(await autoInstall(opsvorn.ctx)).toBe(1);
    const p = await pg();
    expect(p.installation).toMatchObject({ autoInstalled: true, scheme: 'prometheus' });
    expect(await autoInstall(opsvorn.ctx)).toBe(0);
    const audits = await opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.action, 'pack.install'), sql`${auditLog.meta}->>'auto' = 'true'`));
    expect(audits).toHaveLength(1);
    await ok('POST', '/packs/postgresql/uninstall', { force: true });
    expect((await pg()).autoInstall).toBe(false);
  });
});

describe('custom packs', () => {
  const custom = {
    id: 'acme-queue',
    name: 'Acme Queue',
    version: '1.0.0',
    category: 'messaging',
    description: 'In-house queue.',
    logo: { monogram: 'AQ', color: '#334455' },
    metrics: [{ name: 'acme.queue.depth', type: 'gauge', description: 'Messages waiting.', key: true }],
    sources: [{ kind: 'statsd', steps: [{ title: 'Send gauges', snippet: { language: 'bash', code: 'echo "acme.queue.depth:1|g" | nc -u -w0 {{statsdHost}} {{statsdPort}}' } }] }],
    dashboards: [
      {
        key: 'overview',
        title: 'Acme Queue',
        widgets: [{ type: 'timeseries', title: 'Depth', layout: [0, 0, 12, 5], options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:acme.queue.depth{*}' }] } }],
      },
    ],
    monitors: [{ key: 'depth', name: 'Queue is backing up', type: 'metric', query: 'avg:acme.queue.depth{*}', critical: 1000 }],
  };

  it('validates, imports, replaces, exports and deletes', async () => {
    const bad = await ok<PackValidationResult>('POST', '/packs/validate', { ...custom, version: 'one' }, responder);
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]!.path).toBe('version');
    const good = await ok<PackValidationResult>('POST', '/packs/validate', custom, responder);
    expect(good).toMatchObject({ ok: true, pack: { id: 'acme-queue' } });

    expect((await call('POST', '/packs/import', responder, custom)).statusCode).toBe(403);
    const invalid = await call('POST', '/packs/import', owner, { ...custom, monitors: [{ key: 'x' }] });
    expect(invalid.statusCode).toBe(400);
    expect((await call('POST', '/packs/import', owner, { ...custom, id: 'postgresql' })).statusCode).toBe(409);

    const created = await call('POST', '/packs/import', owner, custom);
    expect(created.statusCode, created.body).toBe(201);
    expect((created.json() as { pack: { custom: boolean; category: string } }).pack).toMatchObject({ custom: true, category: 'custom' });
    expect((await call('POST', '/packs/import', owner, custom)).statusCode).toBe(409);
    expect((await call('POST', '/packs/import?replace=true', owner, { ...custom, version: '1.1.0' })).statusCode).toBe(200);

    const list = await ok<PackListResponse>('GET', '/packs', undefined, viewer);
    expect(list.packs.find((p) => p.id === 'acme-queue')).toMatchObject({ custom: true, version: '1.1.0' });
    const detail = await ok<PackDetail>('GET', '/packs/acme-queue', undefined, viewer);
    expect(detail.guides[0]!.steps[0]!.snippet!.code).toContain('8125');

    const exp = await call('GET', '/packs/acme-queue/export', viewer);
    expect(exp.headers['content-disposition']).toContain('opsvorn-pack-acme-queue.json');
    expect(exp.json()).toMatchObject({ id: 'acme-queue', version: '1.1.0' });

    const res = await ok<PackInstallResult>('POST', '/packs/acme-queue/install', {});
    expect(res.created).toBe(2);
    expect((await call('DELETE', '/packs/acme-queue', owner)).statusCode).toBe(409);
    await ok('POST', '/packs/acme-queue/uninstall', {});
    expect((await call('DELETE', '/packs/acme-queue', owner)).statusCode).toBe(204);
    expect((await call('GET', '/packs/acme-queue', viewer)).statusCode).toBe(404);
    expect((await call('DELETE', '/packs/postgresql', owner)).statusCode).toBe(400);
  });
});
