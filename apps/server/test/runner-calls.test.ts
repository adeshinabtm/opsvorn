// What a private location reads on request, end to end with the real runner program: a monitor's
// settings, SNMP devices, network scans and paths. Databases and warehouses are in dbm-pg.test.ts.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, certEndpoints, locations, networkDevices } from '../src/db/schema';
import { discover } from '../src/telemetry/certs/discovery';
import { scanAllDue } from '../src/telemetry/certs/engine';
import { FakeSnmpAgent, SimulatedDevice } from '../src/telemetry/network/agent';
import { chainOf, fixture, tlsServer, type FakeTlsServer } from './certs-fixtures';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { startRunner } from './runner-helpers';

const agent = new FakeSnmpAgent({
  source: new SimulatedDevice({
    sysName: 'plant-sw1',
    sysDescr: 'Cisco IOS Software, C2960X Software',
    sysObjectId: '1.3.6.1.4.1.9.1.1208',
    mibs: 'cisco',
    interfaces: [{ ifIndex: 1, name: 'Gi1/0/1', speedBps: 1e9 }],
  }),
  community: 'plant',
});
const site = http.createServer((_req, res) => res.end('inside'));

let h: Harness;
let token: string;
let snmpPort: number;
let tls: FakeTlsServer;
let runner: Awaited<ReturnType<typeof startRunner>> | undefined;

const page = () => ({ type: 'http', config: { url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` } });
const fails = async (method: string, path: string, body?: unknown): Promise<string> => {
  const res = await h.apiRaw(method, path, body);
  expect(res.statusCode, res.body).toBeGreaterThanOrEqual(400);
  return `${res.statusCode} ${(res.json() as { error: string }).error}`;
};
const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
  for (let i = 0; ; i++) {
    const value = await read();
    if (done(value) || i >= 100) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
};

beforeAll(async () => {
  h = await bootIntake();
  // The engine is off in tests; the leader is the instance runners talk to.
  h.opsvorn.ctx.isLeader = () => true;
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  snmpPort = await agent.start();
  tls = await tlsServer({ key: fixture('leaf.key.pem'), cert: chainOf(fixture('leaf.pem'), fixture('issuing-a.pem')) });
  token = (await h.api<{ token: string }>('POST', '/locations', { id: 'plant', name: 'Plant', region: '' })).token;
}, 60_000);

afterAll(async () => {
  await runner?.stop();
  await agent.stop();
  await tls.close();
  site.close();
  await h?.close();
});

describe('a private location', () => {
  it('says what is missing before it can be used', async () => {
    expect(await fails('POST', '/monitors/test', { ...page(), locationId: 'plant' })).toBe('409 No runner has connected to “Plant” yet. Start one from the Locations page.');
    expect(await fails('POST', '/monitors/test', { ...page(), locationId: 'nowhere' })).toBe('400 That location no longer exists. Choose another one.');
    const old = await h.api<{ token: string }>('POST', '/locations', { id: 'old', name: 'Old runner', region: '' });
    // Runners from before this feature never say that they answer calls.
    await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/runner/poll', headers: { authorization: `Bearer ${old.token}` }, payload: { max: 1, waitMs: 0, version: '0.1.0', tasks: 0 } });
    expect(await fails('POST', '/monitors/test', { ...page(), locationId: 'old' })).toMatch(/^409 The runner at “Old runner” is too old for this/);
  });

  it("tries a monitor's settings", async () => {
    const url = await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    runner = await startRunner(url, token);
    expect(await h.api('POST', '/monitors/test', { ...page(), locationId: 'plant' })).toMatchObject({ status: 'up' });
    const closed = await h.api('POST', '/monitors/test', { type: 'tcp', config: { host: '127.0.0.1', port: 1 }, locationId: 'plant' });
    expect(closed).toMatchObject({ status: 'down', message: expect.stringMatching(/refused/i) });
  }, 30_000);

  it('polls, tests and finds SNMP devices', async () => {
    const settings = { host: '127.0.0.1', port: snmpPort, community: 'plant', locationId: 'plant' };
    expect(await h.api('POST', '/network/devices/test', settings)).toMatchObject({ ok: true, sysName: 'plant-sw1' });
    expect(await h.api('POST', '/network/devices/test', { ...settings, community: 'wrong', timeoutMs: 200 })).toMatchObject({ ok: false, error: expect.stringMatching(/No response from/) });

    const scan = await h.api('POST', '/network/discoveries', { cidr: '127.0.0.1/32', port: snmpPort, community: 'plant', locationId: 'plant' });
    const found = await until(() => h.api('GET', `/network/discoveries/${scan.id}`), (d) => d.status !== 'running');
    expect(found).toMatchObject({ status: 'done', locationId: 'plant', found: [{ ip: '127.0.0.1', sysName: 'plant-sw1', deviceId: null }] });
    await h.api('POST', `/network/discoveries/${scan.id}/add`, { picks: [{ ip: '127.0.0.1' }] });

    const [device] = await h.api<Json[]>('GET', '/network/devices');
    expect(device).toMatchObject({ name: 'plant-sw1', locationId: 'plant' });
    const polled = await h.api('POST', `/network/devices/${device!.id}/poll`);
    expect(polled.outcome).toMatchObject({ ok: true, error: null, interfaces: 1 });
    expect(polled.device).toMatchObject({ vendor: 'Cisco', status: 'up' });

    // The same address seen from Opsvorn is another network's device.
    const own = await h.api('POST', '/network/discoveries', { cidr: '127.0.0.1/32', port: snmpPort, community: 'plant' });
    expect(await until(() => h.api('GET', `/network/discoveries/${own.id}`), (d) => d.status !== 'running')).toMatchObject({ locationId: null, found: [{ deviceId: null }] });
  }, 30_000);

  it('traces a path', async () => {
    const test = await h.api('POST', '/network/paths', { name: 'To the plant', target: '127.0.0.1', maxHops: 3, locationId: 'plant' });
    const { status, lastError } = (await h.api('POST', `/network/paths/${test.id}/run`)).test;
    if (status === 'unsupported') expect(lastError).toMatch(/traceroute program is not installed/);
    else expect({ status, lastError }).toEqual({ status: 'reachable', lastError: null });
  }, 90_000);

  it('scans the certificates its monitors see, and those chosen for it', async () => {
    const monitor = await h.api('POST', '/monitors', { name: 'Intranet', type: 'tls', config: { host: '127.0.0.1', port: tls.port, servername: 'shop.acme.test' }, locations: ['plant'] });
    await discover(h.opsvorn.ctx);
    const seen = (await h.api<{ endpoints: Json[] }>('GET', '/certificates')).endpoints;
    expect(seen).toMatchObject([{ host: '127.0.0.1', monitorIds: [monitor.id], locationId: null, scannedFrom: 'plant' }]);
    expect((await h.api('POST', `/certificates/${seen[0]!.id}/scan`)).endpoint).toMatchObject({ subject: expect.stringContaining('shop.acme.test'), lastError: null, consecutiveFailures: 0 });

    // Also checked from outside: Opsvorn can scan it.
    await h.api('PATCH', `/monitors/${monitor.id}`, { locations: ['plant', 'local'] });
    expect((await h.api('GET', `/certificates/${seen[0]!.id}`)).endpoint).toMatchObject({ locationId: null, scannedFrom: null });

    const chosen = await h.api('POST', '/certificates', { host: 'plant.acme.test', port: tls.port, address: '127.0.0.1', locationId: 'plant', scanNow: true });
    expect(chosen.endpoint).toMatchObject({ locationId: 'plant', scannedFrom: 'plant', subject: expect.stringContaining('shop.acme.test'), lastError: null });
    expect(await fails('PATCH', `/certificates/${chosen.endpoint.id}`, { locationId: 'nowhere' })).toBe('400 That location no longer exists. Choose another one.');
  }, 60_000);

  it('is kept while something is read from it', async () => {
    const plant = (await h.api<Json[]>('GET', '/locations')).find((l) => l.id === 'plant')!;
    expect(plant.reads.map((r: Json) => [r.kind, r.name])).toEqual([
      ['device', 'plant-sw1'],
      ['path', 'To the plant'],
      ['certificate', `plant.acme.test:${tls.port}`],
    ]);
    expect(await fails('DELETE', '/locations/plant')).toBe(`409 “Plant” still reads plant-sw1, To the plant, plant.acme.test:${tls.port}. Choose another location for them first.`);
  });

  it('pages nobody when the location itself is offline', async () => {
    const policy = await h.api('POST', '/escalation-policies', { name: 'Plant', rules: [{ delayMinutes: 5, targets: [{ type: 'user', id: (await h.api('GET', '/auth/status')).user.id }] }] });
    const service = await h.api('POST', '/services', { name: 'Plant network', escalationPolicyId: policy.id });
    const [row] = await h.opsvorn.ctx.db.select().from(networkDevices);
    await h.api('PATCH', `/network/devices/${row!.id}`, { serviceId: service.id });
    await runner!.stop();
    runner = undefined;
    await h.opsvorn.ctx.db.update(locations).set({ lastSeenAt: sql`now() - interval '3 hours'` }).where(eq(locations.id, 'plant'));
    for (let i = 0; i < 4; i++) await h.api('POST', `/network/devices/${row!.id}/poll`);
    const [after] = await h.opsvorn.ctx.db.select().from(networkDevices).where(eq(networkDevices.id, row!.id));
    expect(after).toMatchObject({ status: 'pending', failures: 0, lastError: '“Plant” is offline: its runner last connected 3 hours ago.' });

    const where = eq(certEndpoints.locationId, 'plant');
    const [cert] = await h.opsvorn.ctx.db.update(certEndpoints).set({ serviceId: service.id, nextScanAt: null }).where(where).returning();
    await scanAllDue(h.opsvorn.ctx);
    const [unscanned] = await h.opsvorn.ctx.db.select().from(certEndpoints).where(where);
    expect(unscanned).toMatchObject({ status: cert!.status, grade: cert!.grade, lastScanAt: cert!.lastScanAt, consecutiveFailures: 0, lastError: after!.lastError });
    expect(unscanned!.nextScanAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await fails('POST', `/certificates/${cert!.id}/scan`)).toBe(`409 ${after!.lastError}`);
    expect(await h.opsvorn.ctx.db.select().from(alerts)).toEqual([]);
  });
});
