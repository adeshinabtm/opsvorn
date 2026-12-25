import type { LightMyRequestResponse } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { auditLog, dbmInstances, hosts, locations } from '../src/db/schema';
import type { HostDetailResponse, HostListResponse, HostMapResponse, HostSummaryResponse, HostTagsResponse } from '../src/shared/infrastructure';
import type { MetricQueryResult } from '../src/shared/metrics';
import { discoverHosts, mutedHosts, pruneHosts, recordHosts, resetHostCaches } from '../src/telemetry/hosts/store';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { syntheticsService } from '../src/telemetry/synthetics/recorder';
import type { MetricSample } from '../src/telemetry/types';

let opsvorn: Opsvorn;
let owner: string;
let responder: string;
let viewer: string;

type Method = 'GET' | 'POST' | 'DELETE';

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: Method, url: string, cookie: string | null, body?: unknown, headers: Record<string, string> = {}) {
  return opsvorn.app.inject({ method, url: `/api/v1${url}`, payload: body as string | undefined, headers: { ...(cookie ? { cookie } : {}), ...headers } });
}

async function ok<T>(method: Method, url: string, body?: unknown, cookie = viewer): Promise<T> {
  const res = await call(method, url, cookie, body);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return res.json() as T;
}

async function user(name: string, role: string): Promise<string> {
  const email = `${name.toLowerCase()}@example.com`;
  const created = await call('POST', '/users', owner, { name, email, password: `${name}-password`, role });
  expect(created.statusCode).toBeLessThan(300);
  return cookieOf(await call('POST', '/auth/login', null, { email, password: `${name}-password` }));
}

const MIN = 60_000;

/** A few minutes of host metrics (the latest values are the ones given). */
function hostSamples(host: string, v: { idle: number; usable: number; loadNorm: number; disk: number[]; netIn: number[] }): MetricSample[] {
  const now = Date.now();
  const out: MetricSample[] = [];
  for (let i = 4; i >= 0; i--) {
    const timestamp = now - i * MIN;
    const g = (name: string, value: number, unit: string | null, tags: Record<string, string> = {}): MetricSample => ({
      name,
      kind: 'gauge',
      timestamp,
      value,
      tags,
      host,
      unit,
    });
    out.push(g('system.cpu.idle', v.idle, 'percent'), g('system.mem.pct_usable', v.usable, 'fraction'), g('system.load.norm.1', v.loadNorm, null));
    out.push(g('system.load.1', v.loadNorm * 4, null));
    v.disk.forEach((d, n) => out.push(g('system.disk.in_use', d, 'fraction', { device: `/dev/sd${'ab'[n]}`, mount: n ? `/data${n}` : '/' })));
    v.netIn.forEach((b, n) => out.push({ ...g('system.net.bytes_rcvd', b, 'byte/second', { device: `eth${n}` }), kind: 'rate' }));
  }
  return out;
}

/** web-1 (hot), web-2, db-1 reporting now, batch-1 stale, old-1 down. */
async function seedFleet() {
  const now = Date.now();
  await recordHosts(opsvorn.ctx, [
    { name: 'web-1', source: 'opsvorn-agent', tags: { env: 'prod', role: 'web' }, meta: { os: 'Ubuntu 24.04.1 LTS', platform: 'linux', cpuCores: 4 } },
    { name: 'web-2', source: 'opsvorn-agent', tags: { env: 'prod', role: 'web' }, meta: { platform: 'linux' } },
    { name: 'db-1', source: 'metrics', tags: { env: 'prod', role: 'db' }, meta: { platform: 'darwin' } },
    { name: 'batch-1', source: 'metrics', tags: { env: 'staging', role: 'worker' }, seenAt: now - 10 * MIN },
    { name: 'old-1', source: 'metrics', tags: { env: 'staging' }, seenAt: now - 120 * MIN },
  ]);
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', null, { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
  expect(setup.statusCode).toBe(200);
  owner = cookieOf(setup);
  responder = await user('Rita', 'responder');
  viewer = await user('Vic', 'viewer');

  const res = await writeMetrics(opsvorn.ctx, [
    ...hostSamples('web-1', { idle: 20, usable: 0.25, loadNorm: 1.5, disk: [0.9, 0.3], netIn: [1000, 500] }),
    ...hostSamples('web-2', { idle: 70, usable: 0.5, loadNorm: 0.2, disk: [0.4], netIn: [200] }),
    ...hostSamples('db-1', { idle: 50, usable: 0.9, loadNorm: 0.7, disk: [0.6], netIn: [300] }),
  ]);
  expect(res.rejected).toBe(0);
}, 60_000);

afterAll(async () => {
  await opsvorn?.close();
});

beforeEach(async () => {
  await opsvorn.ctx.db.delete(hosts);
  resetHostCaches(opsvorn.ctx);
});

describe('host inventory', () => {
  it('discovers hosts from metric series with their common tags', async () => {
    const now = Date.now();
    await writeMetrics(opsvorn.ctx, [
      { name: 'app.requests', kind: 'count', timestamp: now, value: 1, tags: { env: 'prod', role: 'api', status: '200' }, host: 'disc-a' },
      { name: 'app.requests', kind: 'count', timestamp: now, value: 1, tags: { env: 'prod', role: 'api', status: '500' }, host: 'disc-a' },
      { name: 'app.memory', kind: 'gauge', timestamp: now, value: 1, tags: { env: 'prod', role: 'api' }, host: 'disc-a' },
      { name: 'app.memory', kind: 'gauge', timestamp: now, value: 1, tags: { host: 'disc-b', zone: 'b' } },
      { name: 'queue.depth', kind: 'gauge', timestamp: now, value: 1, tags: { queue: 'mail' } },
    ]);
    await discoverHosts(opsvorn.ctx, now);
    const found = await opsvorn.ctx.db.select().from(hosts);
    const a = found.find((h) => h.name === 'disc-a')!;
    expect(a.tags).toEqual({ env: 'prod', role: 'api' });
    expect(a.sources).toEqual(['metrics']);
    expect(a.lastReportAt).toBeNull();
    expect(now - a.lastSeenAt.getTime()).toBeLessThan(1000);
    expect(found.find((h) => h.name === 'disc-b')?.tags).toEqual({ zone: 'b' });
    expect(found.map((h) => h.name)).toEqual(expect.arrayContaining(['web-1', 'web-2', 'db-1']));
    expect(found.some((h) => h.name === '' || h.name === 'mail')).toBe(false);

    // Once its own agent reports, discovery leaves the host alone (the agent's tags win).
    await recordHosts(opsvorn.ctx, [{ name: 'disc-a', source: 'opsvorn-agent', tags: { env: 'production' } }], now);
    await discoverHosts(opsvorn.ctx, now + 1000);
    const [agent] = await opsvorn.ctx.db.select().from(hosts).where(eq(hosts.name, 'disc-a'));
    expect(agent!.tags.env).toBe('production');
    expect(agent!.sources).toEqual(['metrics', 'opsvorn-agent']);
  });

  it('merges reports and never moves lastSeenAt backwards', async () => {
    const now = Date.now();
    await recordHosts(
      opsvorn.ctx,
      [
        { name: ' m-1 ', source: 'server', tags: { a: '1', b: '2', host: 'ignored' }, meta: { os: 'Debian 12', cpuCores: 8 } },
        { name: '', source: 'server' },
        { name: 'x'.repeat(300), source: 'server' },
      ],
      now,
    );
    await recordHosts(opsvorn.ctx, [{ name: 'm-1', source: 'metrics', tags: { b: '3', c: '4' }, meta: { kernel: '6.1.0' }, seenAt: now - 60 * MIN }], now + 1000);
    const all = await opsvorn.ctx.db.select().from(hosts);
    expect(all.map((h) => h.name)).toEqual(['m-1']);
    const [h] = all;
    expect(h!.tags).toEqual({ a: '1', b: '3', c: '4' });
    expect(h!.meta).toEqual({ os: 'Debian 12', cpuCores: 8, kernel: '6.1.0' });
    expect(h!.sources).toEqual(['metrics', 'server']);
    expect(h!.lastSeenAt.getTime()).toBe(now);
    expect(h!.firstSeenAt.getTime()).toBe(now - 60 * MIN);
    // Only agents running on the host set the report time.
    expect(h!.lastReportAt?.getTime()).toBe(now);

    await recordHosts(opsvorn.ctx, [{ name: 'gone', source: 'metrics', seenAt: now - 8 * 24 * 60 * MIN }], now);
    expect(await pruneHosts(opsvorn.ctx, 7, now)).toBe(1);
    expect((await opsvorn.ctx.db.select().from(hosts)).map((r) => r.name)).toEqual(['m-1']);
  });

  it('keeps watched endpoints, third-party hosts and connected databases out of the list', async () => {
    const now = Date.now();
    await opsvorn.ctx.db.insert(dbmInstances).values({ name: 'orders', host: 'orders-db.internal', connection: 'enc:v1:test' });
    const gauge = (name: string, host: string) => ({ name, kind: 'gauge' as const, timestamp: now, value: 1, tags: {}, host });
    await writeMetrics(opsvorn.ctx, [
      gauge('certs.days_to_expiry', 'shop.example.com'),
      gauge('rum.resource.duration', 'js.vendor.example'),
      gauge('postgresql.connections', 'orders-db.internal'),
      gauge('postgresql.connections', 'db-with-agent'),
      gauge('certs.reachable', 'edge-1'),
      gauge('nginx.requests', 'edge-1'),
    ]);
    // Discovered before targets were told apart; the cloud integration knows the database's machine.
    await recordHosts(
      opsvorn.ctx,
      [
        { name: 'shop.example.com', source: 'metrics' },
        { name: 'edge-1', source: 'metrics' },
        { name: 'orders-db.internal', source: 'azure' },
      ],
      now,
    );
    await discoverHosts(opsvorn.ctx, now);
    expect(await pruneHosts(opsvorn.ctx, 7, now)).toBe(1);
    const names = (await opsvorn.ctx.db.select().from(hosts)).map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(['edge-1', 'db-with-agent', 'orders-db.internal']));
    expect(names).not.toContain('shop.example.com');
    expect(names).not.toContain('js.vendor.example');
  });

  it('lists hosts with their latest metrics, filtered and sorted', async () => {
    await seedFleet();
    const all = await ok<HostListResponse>('GET', '/infrastructure/hosts?sort=cpu');
    expect(all.total).toBe(5);
    expect(all.counts).toEqual({ up: 3, stale: 1, down: 1, muted: 0 });
    // Hosts without the metric come last, by name.
    expect(all.hosts.map((h) => h.name)).toEqual(['web-1', 'db-1', 'web-2', 'batch-1', 'old-1']);
    const web1 = all.hosts[0]!;
    expect(web1).toMatchObject({ status: 'up', muted: false, tags: { env: 'prod', role: 'web' }, sources: ['opsvorn-agent'], meta: { os: 'Ubuntu 24.04.1 LTS' } });
    expect(web1.metrics.cpu).toBeCloseTo(80);
    expect(web1.metrics.mem).toBeCloseTo(75);
    expect(web1.metrics.loadNorm).toBeCloseTo(1.5);
    expect(web1.metrics.load).toBeCloseTo(6);
    expect(web1.metrics.disk).toBeCloseTo(90);
    expect(web1.metrics.netIn).toBeCloseTo(1500);
    expect(web1.metrics.netOut).toBeNull();
    expect(all.hosts.find((h) => h.name === 'batch-1')!.status).toBe('stale');
    expect(all.hosts.find((h) => h.name === 'old-1')!.status).toBe('down');

    const names = async (query: string) => (await ok<HostListResponse>('GET', `/infrastructure/hosts?${query}`)).hosts.map((h) => h.name);
    expect(await names('sort=cpu&order=asc')).toEqual(['web-2', 'db-1', 'web-1', 'batch-1', 'old-1']);
    expect(await names('sort=mem')).toEqual(['web-1', 'web-2', 'db-1', 'batch-1', 'old-1']);
    expect(await names('sort=status')).toEqual(['old-1', 'batch-1', 'db-1', 'web-1', 'web-2']);
    expect(await names(`q=${encodeURIComponent('role:web')}`)).toEqual(['web-1', 'web-2']);
    expect(await names(`q=${encodeURIComponent('-env:prod')}`)).toEqual(['batch-1', 'old-1']);
    expect(await names('q=web')).toEqual(['web-1', 'web-2']);
    expect(await names(`q=${encodeURIComponent('eb-')}`)).toEqual(['web-1', 'web-2']);
    expect(await names(`q=${encodeURIComponent('cpu:>60')}`)).toEqual(['web-1']);
    expect(await names(`q=${encodeURIComponent('os:ubuntu* OR os:macos')}`)).toEqual(['db-1', 'web-1']);
    expect(await names(`q=${encodeURIComponent('os:linux')}`)).toEqual(['web-1', 'web-2']);
    expect(await names('status=stale,down')).toEqual(['batch-1', 'old-1']);
    expect(await names('sort=name&limit=2&offset=1')).toEqual(['db-1', 'old-1']);

    const staging = await ok<HostListResponse>('GET', `/infrastructure/hosts?q=env:staging&status=down`);
    expect(staging.hosts.map((h) => h.name)).toEqual(['old-1']);
    expect(staging.total).toBe(1);
    expect(staging.counts).toEqual({ up: 0, stale: 1, down: 1, muted: 0 });

    expect((await call('GET', '/infrastructure/hosts?status=sideways', viewer)).statusCode).toBe(400);
    expect((await call('GET', '/infrastructure/hosts?sort=vibes', viewer)).statusCode).toBe(400);
    const bad = await call('GET', `/infrastructure/hosts?q=${encodeURIComponent('(role:web')}`, viewer);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Invalid search/);
    expect((await call('GET', '/infrastructure/hosts', null)).statusCode).toBe(401);
  });

  it('returns one host, the summary and the tags', async () => {
    await seedFleet();
    const detail = await ok<HostDetailResponse>('GET', '/infrastructure/hosts/web-1');
    expect(detail.host.name).toBe('web-1');
    expect(detail.host.metrics.cpu).toBeCloseTo(80);
    expect(detail.location).toBeNull();
    expect((await call('GET', '/infrastructure/hosts/nope', viewer)).statusCode).toBe(404);

    await recordHosts(opsvorn.ctx, [{ name: 'db 1/replica', source: 'metrics' }]);
    expect((await ok<HostDetailResponse>('GET', `/infrastructure/hosts/${encodeURIComponent('db 1/replica')}`)).host.name).toBe('db 1/replica');

    const summary = await ok<HostSummaryResponse>('GET', '/infrastructure/summary');
    expect(summary.total).toBe(6);
    expect(summary.byStatus).toEqual({ up: 4, stale: 1, down: 1 });
    expect(summary.byOs[0]).toEqual({ os: 'Unknown', count: 3 });
    expect(summary.byOs).toEqual(expect.arrayContaining([{ os: 'Linux', count: 1 }, { os: 'Ubuntu 24.04.1 LTS', count: 1 }, { os: 'macOS', count: 1 }]));
    expect(summary.bySource).toEqual([
      { source: 'metrics', count: 4 },
      { source: 'opsvorn-agent', count: 2 },
    ]);

    const tags = await ok<HostTagsResponse>('GET', '/infrastructure/tags');
    expect(tags.tags[0]).toEqual({
      key: 'env',
      count: 5,
      values: [
        { value: 'prod', count: 3 },
        { value: 'staging', count: 2 },
      ],
    });
    expect(tags.tags.find((t) => t.key === 'role')?.count).toBe(4);
  });

  it('shows the provider CPU of agentless cloud VMs', async () => {
    const now = Date.now();
    const sample = (name: string, host: string, value: number): MetricSample => ({ name, kind: 'gauge', timestamp: now - 6 * MIN, value, tags: {}, host, unit: null });
    const res = await writeMetrics(opsvorn.ctx, [
      sample('gcp.gce.instance.cpu.utilization', 'gce-1', 0.42),
      sample('azure.vm.percentage_cpu', 'az-1', 55),
      sample('aws.ec2.cpuutilization', 'i-0abc', 12.5),
      // web-1 also runs an agent, whose CPU wins.
      sample('aws.ec2.cpuutilization', 'web-1', 3),
    ]);
    expect(res.rejected).toBe(0);
    await recordHosts(opsvorn.ctx, [
      { name: 'gce-1', source: 'gcp', agent: false },
      { name: 'az-1', source: 'azure', agent: false },
      { name: 'i-0abc', source: 'aws', agent: false },
      { name: 'web-1', source: 'opsvorn-agent' },
    ]);
    const list = await ok<HostListResponse>('GET', '/infrastructure/hosts?sort=cpu');
    expect(list.hosts.map((h) => [h.name, h.metrics.cpu === null ? null : Math.round(h.metrics.cpu)])).toEqual([
      ['web-1', 80],
      ['az-1', 55],
      ['gce-1', 42],
      ['i-0abc', 13],
    ]);
    resetHostCaches(opsvorn.ctx);
    expect((await ok<HostDetailResponse>('GET', '/infrastructure/hosts/gce-1')).host.metrics.cpu).toBeCloseTo(42);
    expect((await ok<HostDetailResponse>('GET', '/infrastructure/hosts/web-1')).host.metrics.cpu).toBeCloseTo(80);
  });

  it('builds the host map grouped by tags', async () => {
    await seedFleet();
    const map = await ok<HostMapResponse>('GET', '/infrastructure/map?fill=cpu&group=role');
    expect(map).toMatchObject({ fill: 'cpu', unit: 'percent', group: ['role'], total: 5 });
    expect(map.min).toBeCloseTo(30);
    expect(map.max).toBeCloseTo(80);
    // Largest groups first, then by value; hosts without the tag last.
    expect(map.groups.map((g) => [g.key.role, g.hosts.map((h) => h.name)])).toEqual([
      ['web', ['web-1', 'web-2']],
      ['db', ['db-1']],
      ['worker', ['batch-1']],
      [null, ['old-1']],
    ]);
    expect(map.groups[0]!.hosts[0]).toMatchObject({ name: 'web-1', status: 'up', muted: false, tags: { env: 'prod', role: 'web' } });
    expect(map.groups[0]!.hosts[0]!.value).toBeCloseTo(80);
    expect(map.groups[3]!.hosts[0]!.value).toBeNull();

    const byEnvRole = await ok<HostMapResponse>('GET', `/infrastructure/map?fill=mem&group=${encodeURIComponent('env,role')}&q=env:prod`);
    expect(byEnvRole.groups.map((g) => g.key)).toEqual([
      { env: 'prod', role: 'web' },
      { env: 'prod', role: 'db' },
    ]);
    expect(byEnvRole.max).toBeCloseTo(75);
    expect(byEnvRole.min).toBeCloseTo(10);

    const flat = await ok<HostMapResponse>('GET', '/infrastructure/map?fill=load');
    expect(flat.unit).toBe('');
    expect(flat.groups).toHaveLength(1);
    expect(flat.groups[0]!.key).toEqual({});
    expect(flat.max).toBeCloseTo(1.5);

    // Status chips on the map count every host matching q, whatever the status filter.
    const upOnly = await ok<HostMapResponse>('GET', '/infrastructure/map?status=up');
    expect(upOnly.total).toBe(3);
    expect(upOnly.counts).toEqual({ up: 3, stale: 1, down: 1, muted: 0 });

    expect((await call('GET', '/infrastructure/map?fill=temperature', viewer)).statusCode).toBe(400);
    expect((await call('GET', '/infrastructure/map?group=a,b,c,d', viewer)).statusCode).toBe(400);
  });

  it('mutes, unmutes and deletes hosts with the right roles', async () => {
    await seedFleet();
    expect((await call('POST', '/infrastructure/hosts/web-1/mute', viewer, { minutes: 30 })).statusCode).toBe(403);
    expect((await call('POST', '/infrastructure/hosts/web-1/mute', responder, { minutes: 0 })).statusCode).toBe(400);
    expect((await call('POST', '/infrastructure/hosts/nope/mute', responder, {})).statusCode).toBe(404);

    const before = Date.now();
    const muted = await ok<HostDetailResponse>('POST', '/infrastructure/hosts/web-1/mute', { minutes: 30, reason: 'Kernel upgrade' }, responder);
    expect(muted.host).toMatchObject({ name: 'web-1', muted: true, mutedReason: 'Kernel upgrade' });
    expect(Date.parse(muted.host.mutedUntil!)).toBeGreaterThanOrEqual(before + 30 * MIN);
    expect([...(await mutedHosts(opsvorn.ctx))]).toEqual(['web-1']);
    const list = await ok<HostListResponse>('GET', '/infrastructure/hosts?q=muted:true');
    expect(list.hosts.map((h) => h.name)).toEqual(['web-1']);
    expect(list.counts.muted).toBe(1);

    const forever = await ok<HostDetailResponse>('POST', '/infrastructure/hosts/web-2/mute', {}, responder);
    expect(forever.host).toMatchObject({ muted: true, mutedUntil: null, mutedReason: null });
    expect((await mutedHosts(opsvorn.ctx)).size).toBe(2);
    expect((await mutedHosts(opsvorn.ctx, Date.now() + 31 * MIN)).has('web-1')).toBe(false);

    expect((await call('POST', '/infrastructure/hosts/web-1/unmute', viewer)).statusCode).toBe(403);
    const unmuted = await ok<HostDetailResponse>('POST', '/infrastructure/hosts/web-1/unmute', undefined, responder);
    expect(unmuted.host).toMatchObject({ muted: false, mutedUntil: null, mutedReason: null });

    expect((await call('DELETE', '/infrastructure/hosts/web-1', viewer)).statusCode).toBe(403);
    expect((await call('DELETE', '/infrastructure/hosts/web-1', responder)).statusCode).toBe(403);
    expect((await call('DELETE', '/infrastructure/hosts/web-1', owner)).statusCode).toBe(200);
    expect((await call('GET', '/infrastructure/hosts/web-1', viewer)).statusCode).toBe(404);
    expect((await call('DELETE', '/infrastructure/hosts/web-1', owner)).statusCode).toBe(404);

    const audited = await opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.entityType, 'host'), eq(auditLog.entityId, 'web-1')));
    expect(audited.map((a) => a.action).sort()).toEqual(['delete', 'mute', 'unmute']);
    expect(audited.find((a) => a.action === 'mute')!.meta).toEqual({ minutes: 30, reason: 'Kernel upgrade' });
  });
});

describe('runner host metrics', () => {
  let token: string;

  beforeAll(async () => {
    const created = await ok<{ token: string }>('POST', '/locations', { id: 'edge-1', name: 'Edge One', region: 'eu-west' }, owner);
    token = created.token;
  });

  const post = (body: unknown, auth = `Bearer ${token}`) => opsvorn.app.inject({ method: 'POST', url: '/api/v1/runner/metrics', payload: body as string, headers: { authorization: auth } });
  const sample = (over: Partial<MetricSample> = {}): MetricSample => ({ name: 'system.cpu.idle', kind: 'gauge', timestamp: Date.now(), value: 60, tags: {}, unit: 'percent', ...over });

  it('requires a runner token', async () => {
    const body = { host: { name: 'runner-host' }, samples: [sample()] };
    expect((await post(body, '')).statusCode).toBe(401);
    expect((await post(body, 'Bearer vgr_not-a-token')).statusCode).toBe(401);
    expect((await opsvorn.app.inject({ method: 'POST', url: '/api/v1/runner/metrics', payload: body, headers: { cookie: owner } })).statusCode).toBe(401);
    expect(await opsvorn.ctx.db.select().from(hosts)).toEqual([]);
  });

  it('validates the payload', async () => {
    const bad = async (body: unknown, message?: RegExp) => {
      const res = await post(body);
      expect(res.statusCode).toBe(400);
      if (message) expect(res.json().error).toMatch(message);
    };
    await bad({ samples: [sample()] });
    await bad({ host: { name: '' }, samples: [] });
    await bad({ host: { name: 'x'.repeat(256) }, samples: [] });
    await bad({ host: { name: 'r' }, samples: [sample({ name: '1bad' })] }, /Invalid metric name/);
    await bad({ host: { name: 'r' }, samples: [sample({ kind: 'histogram' as never })] });
    await bad({ host: { name: 'r' }, samples: [sample({ value: 'high' as never })] });
    await bad({ host: { name: 'r' }, samples: Array.from({ length: 1001 }, () => sample()) });
    await bad({ host: { name: 'r' }, samples: [sample({ timestamp: Date.now() - 2 * 60 * MIN })] }, /clock/);
    await bad({ host: { name: 'r' }, samples: [sample({ timestamp: Date.now() + 20 * MIN })] }, /clock/);
    expect(await opsvorn.ctx.db.select().from(hosts)).toEqual([]);
  });

  it('stores the metrics and records the runner host', async () => {
    const monitor = await ok<{ id: string }>(
      'POST',
      '/monitors',
      { type: 'tcp', name: 'Edge DB port', locations: ['edge-1'], config: { host: 'db.internal', port: 5432 } },
      owner,
    );
    const res = await post({
      host: { name: 'runner-host', tags: { team: 'sre', location: 'spoofed' }, meta: { os: 'Ubuntu 24.04.1 LTS', platform: 'linux', cpuCores: 4, bogus: 'x' } },
      samples: [
        sample({ tags: { env: 'prod', location: 'spoofed' }, host: 'someone-else' }),
        sample({ name: 'opsvorn.agent.running', value: 1, unit: null }),
        sample({ name: 'system.net.bytes_rcvd', kind: 'rate', value: 2048, tags: { device: 'eth0' }, unit: 'byte/second' }),
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 3, rejected: 0 });

    const [h] = await opsvorn.ctx.db.select().from(hosts).where(eq(hosts.name, 'runner-host'));
    expect(h!.sources).toEqual(['opsvorn-agent']);
    expect(h!.tags).toEqual({ team: 'sre', location: 'Edge One' });
    expect(h!.meta).toEqual({ os: 'Ubuntu 24.04.1 LTS', platform: 'linux', cpuCores: 4, locationId: 'edge-1' });
    expect(h!.lastReportAt).not.toBeNull();
    // Metrics do not count as the runner polling for work.
    const [loc] = await opsvorn.ctx.db.select().from(locations).where(eq(locations.id, 'edge-1'));
    expect(loc!.lastSeenAt).toBeNull();

    const q = await ok<MetricQueryResult>('POST', '/metrics/query', { query: 'avg:system.cpu.idle{host:runner-host} by {location,env}', from: Date.now() - 10 * MIN, to: Date.now() });
    expect(q.series.map((s) => s.group)).toEqual([{ location: 'Edge One', env: 'prod' }]);
    expect(q.series[0]!.stats.last).toBe(60);

    const detail = await ok<HostDetailResponse>('GET', '/infrastructure/hosts/runner-host');
    expect(detail.host.metrics.cpu).toBeCloseTo(40);
    expect(detail.host.metrics.netIn).toBe(2048);
    expect(detail.location).toMatchObject({ id: 'edge-1', name: 'Edge One', region: 'eu-west', online: false });
    expect(detail.location!.monitors).toEqual([expect.objectContaining({ id: monitor.id, name: 'Edge DB port', type: 'tcp', locationStatus: null })]);
  });
});

describe('synthetic check metrics', () => {
  it('turns check results into metrics', async () => {
    const service = await ok<{ id: string }>('POST', '/services', { name: 'Checkout' }, owner);
    const api = await ok<{ id: string }>(
      'POST',
      '/monitors',
      {
        type: 'http',
        name: 'Checkout API',
        serviceId: service.id,
        degradedThresholdMs: 500,
        tags: ['team:payments', 'monitor:spoofed', 'critical'],
        config: { url: 'https://shop.example.com/health' },
      },
      owner,
    );
    const beat = await ok<{ id: string }>('POST', '/monitors', { type: 'heartbeat', name: 'Nightly backup', intervalSeconds: 3600, config: { graceSeconds: 60 } }, owner);

    const svc = syntheticsService(opsvorn.ctx);
    await svc.start();
    const now = Date.now();
    const at = (ago: number) => new Date(now - ago).toISOString();
    const local = opsvorn.ctx.config.locationId;
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: api.id, locationId: 'edge-1', status: 'up', latencyMs: 120, at: at(30_000) });
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: api.id, locationId: 'edge-1', status: 'up', latencyMs: 900, at: at(20_000) });
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: api.id, locationId: local, status: 'down', latencyMs: 30, at: at(10_000) });
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: beat.id, locationId: 'push', status: 'up', latencyMs: 0, at: at(10_000) });
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: '00000000-0000-4000-8000-000000000000', locationId: local, status: 'up', latencyMs: 5, at: at(10_000) });
    opsvorn.ctx.bus.emit({ type: 'ping', at: at(0) });
    expect(svc.recorder.queued).toBe(5);
    await svc.stop();
    expect(svc.recorder.queued).toBe(0);
    // Stopped: later results are not picked up.
    opsvorn.ctx.bus.emit({ type: 'result', monitorId: api.id, locationId: local, status: 'up', latencyMs: 1, at: at(0) });
    expect(svc.recorder.queued).toBe(0);

    const query = (expr: string) => ok<MetricQueryResult>('POST', '/metrics/query', { query: expr, from: now - 10 * MIN, to: now + MIN, step: 10_000 });
    const duration = await query('avg:synthetics.check.duration{*} by {monitor}');
    expect(duration.series.map((s) => s.group)).toEqual([{ monitor: 'Checkout API' }]);
    expect(duration.series[0]).toMatchObject({ unit: 'millisecond', stats: { min: 30, max: 900, count: 3 } });

    const up = await query('avg:synthetics.check.up{service:Checkout,team:payments} by {location,monitor_id,type}');
    const byLocation = Object.fromEntries(up.series.map((s) => [s.group.location, s]));
    expect(byLocation['Edge One']!.group).toEqual({ location: 'Edge One', monitor_id: api.id, type: 'http' });
    expect(byLocation['Edge One']!.stats.min).toBe(1);
    expect(byLocation[opsvorn.ctx.config.locationName]!.stats.max).toBe(0);

    const counts = await query('sum:synthetics.check.count{monitor:"Checkout API"} by {status}.as_count()');
    expect(Object.fromEntries(counts.series.map((s) => [s.group.status, s.stats.sum]))).toEqual({ up: 1, degraded: 1, down: 1 });

    const heartbeat = await query('avg:synthetics.check.up{monitor:"Nightly backup"} by {location}');
    expect(heartbeat.series.map((s) => s.group)).toEqual([{ location: 'push' }]);
  });
});
