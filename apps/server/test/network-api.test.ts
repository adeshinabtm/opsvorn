import { and, eq, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { alerts, auditLog, changeEvents, networkFlowsHourly } from '../src/db/schema';
import type { Organization } from '../src/shared/hosting';
import { SECRET_MASK } from '../src/shared/intake';
import type {
  CollectorStatus,
  DeviceTestResult,
  DnsResponse,
  FlowFacets,
  FlowIpDetail,
  FlowSeriesResponse,
  FlowTopResponse,
  NetworkDevice,
  NetworkDeviceDetail,
  NetworkDiscovery,
  NetworkEndpoint,
  NetworkMapResponse,
  NetworkSettingsView,
  NetworkSummary,
  PathRun,
  PathTest,
  PathTestDetail,
  TrapListResponse,
} from '../src/shared/network';
import { FakeSnmpAgent, sendTrap, SimulatedDevice } from '../src/telemetry/network/agent';
import { flowAggregator } from '../src/telemetry/network/aggregate';
import { networkCollector } from '../src/telemetry/network/collector';
import { settleDiscoveries } from '../src/telemetry/network/discovery';
import { networkEnricher } from '../src/telemetry/network/enrich';
import { encodeNetflowV5 } from '../src/telemetry/network/netflow';
import { TRAP } from '../src/telemetry/network/oids';
import { setPathRunner } from '../src/telemetry/network/paths';
import type { RawHop } from '../src/telemetry/network/traceroute';
import { rollupNetworkFlows } from '../src/telemetry/network/rollup';
import { loadNetworkSettings } from '../src/telemetry/network/settings';
import { trapReceiver } from '../src/telemetry/network/traps';
import { bootIntake, type Harness } from './intake-helpers';

const HOUR = 3_600_000;

interface Polled {
  outcome: { ok: boolean; status: string; error: string | null; interfaces: number };
  device: NetworkDeviceDetail;
}

let h: Harness;
let responder: string;
let viewer: string;
let serviceId: string;
/** The simulated switch every describe block talks to (127.0.0.1 on an ephemeral port). */
let clock = Date.now();
const sim = new SimulatedDevice(
  {
    sysName: 'core-sw-1',
    sysDescr: 'Cisco IOS Software, C9300 Software',
    sysObjectId: '1.3.6.1.4.1.9.1.2494',
    cpuPct: 37,
    memPct: 61,
    mibs: 'cisco',
    interfaces: [
      { ifIndex: 1, name: 'Gi1/0/1', alias: 'uplink-a', speedBps: 1e9, inBps: 2e8, outBps: 1e8, jitter: 0 },
      { ifIndex: 2, name: 'Gi1/0/2', alias: 'pg-primary-1', speedBps: 1e9, inBps: 5e7, outBps: 5e7, jitter: 0 },
      { ifIndex: 3, name: 'Gi1/0/3', speedBps: 1e9, oper: 'down' },
    ],
  },
  () => clock,
);
const agent = new FakeSnmpAgent({ source: sim, community: 'n0c' });
let agentPort = 0;
let deviceId = '';

const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;
const poll = (id: string) => h.api<Polled>('POST', `/network/devices/${id}/poll`, undefined, responder);

/** Pretends the previous poll happened `ms` earlier (the simulated device's clock moves by as much). */
async function elapse(id: string, ms: number): Promise<void> {
  clock += ms;
  await h.opsvorn.ctx.db.execute(
    sql`update network_interfaces set counters = jsonb_set(counters, '{at}', to_jsonb((counters->>'at')::float8 - ${ms}::float8)) where device_id = ${id}`,
  );
}

const openAlerts = () =>
  h.opsvorn.ctx.db
    .select({ dedupKey: alerts.dedupKey, summary: alerts.summary, details: alerts.details })
    .from(alerts)
    .where(and(eq(alerts.serviceId, serviceId), ne(alerts.status, 'resolved')));

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  h = await bootIntake();
  responder = (await h.addUser('Rita', 'responder')).cookie;
  viewer = (await h.addUser('Vic', 'viewer')).cookie;
  serviceId = (await h.api<{ id: string }>('POST', '/services', { name: 'Core network' })).id;
  agentPort = await agent.start();
});

afterAll(async () => {
  if (!h) return;
  setPathRunner(h.opsvorn.ctx, null);
  await settleDiscoveries(h.opsvorn.ctx);
  await networkCollector(h.opsvorn.ctx).stop();
  await trapReceiver(h.opsvorn.ctx).stop();
  await agent.stop();
  await h.close();
});

describe('SNMP devices', () => {
  it('tests, adds and polls a device, with rates and a masked community', async () => {
    expect(await status('POST', '/network/devices', { name: 'x', host: '127.0.0.1' }, viewer)).toBe(403);
    expect(await status('POST', '/network/devices', { name: 'x', host: 'bad host!' }, responder)).toBe(400);
    expect(await status('POST', '/network/devices', { name: 'x', host: '127.0.0.1', profile: 'nope' }, responder)).toBe(400);

    const probe = await h.api<DeviceTestResult>('POST', '/network/devices/test', { host: '127.0.0.1', port: agentPort, community: 'n0c', timeoutMs: 500 }, responder);
    expect(probe).toMatchObject({ ok: true, sysName: 'core-sw-1', interfaces: 3, error: null });
    expect(probe.vendor).toMatch(/cisco/i);
    const wrong = await h.api<DeviceTestResult>('POST', '/network/devices/test', { host: '127.0.0.1', port: agentPort, community: 'guess', timeoutMs: 200, retries: 0 }, responder);
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toBeTruthy();

    const res = await h.apiRaw(
      'POST',
      '/network/devices',
      { name: 'core-sw-1', host: '127.0.0.1', port: agentPort, community: 'n0c', timeoutMs: 300, retries: 0, serviceId, tags: { site: 'fra1' } },
      responder,
    );
    expect(res.statusCode).toBe(201);
    const created = res.json() as NetworkDevice;
    deviceId = created.id;
    expect(created).toMatchObject({ status: 'pending', community: SECRET_MASK, profile: 'auto', intervalSeconds: 60 });
    expect(await status('POST', '/network/devices', { name: 'core-sw-1', host: '127.0.0.2' }, responder)).toBe(409);

    const first = await poll(deviceId);
    expect(first.outcome).toMatchObject({ ok: true, status: 'up', interfaces: 3 });
    expect(first.device).toMatchObject({ status: 'up', sysName: 'core-sw-1', failures: 0 });
    // The simulator wobbles CPU by up to 12% around its base.
    expect(first.device.cpuPct).toBeGreaterThan(31);
    expect(first.device.cpuPct).toBeLessThan(43);
    expect(first.device.memPct).toBeCloseTo(61, 0);
    expect(first.device.interfaceCounts).toMatchObject({ total: 3, up: 2, down: 1 });
    // A port that was already down when first seen does not page.
    expect(first.device.interfaces.find((i) => i.ifIndex === 3)).toMatchObject({ operStatus: 'down', alerting: false });
    expect(first.device.interfaces[0]!.inBps).toBeNull();

    await elapse(deviceId, 60_000);
    const second = await poll(deviceId);
    const uplink = second.device.interfaces.find((i) => i.ifIndex === 1)!;
    expect(uplink).toMatchObject({ name: 'Gi1/0/1', alias: 'uplink-a', speedBps: 1e9 });
    expect(uplink.inBps! / 2e8).toBeCloseTo(1, 1);
    expect(uplink.outBps! / 1e8).toBeCloseTo(1, 1);
    expect(uplink.inUtilization).toBeCloseTo(20, 0);
    expect(second.device.inBps! / 2.5e8).toBeCloseTo(1, 1);

    // The mask keeps the stored community; the audit log never sees it.
    await h.api('PATCH', `/network/devices/${deviceId}`, { community: SECRET_MASK, intervalSeconds: 30 }, responder);
    expect((await poll(deviceId)).outcome.ok).toBe(true);
    const viaStored = await h.api<DeviceTestResult>('POST', '/network/devices/test', { deviceId, host: '127.0.0.1', port: agentPort, community: SECRET_MASK }, responder);
    expect(viaStored.ok).toBe(true);
    const audits = await h.opsvorn.ctx.db.select({ meta: auditLog.meta }).from(auditLog).where(eq(auditLog.entityType, 'network_device'));
    expect(JSON.stringify(audits)).not.toContain('n0c');

    const list = await h.api<NetworkDevice[]>('GET', '/network/devices?status=up,warning', undefined, viewer);
    expect(list.map((d) => d.name)).toEqual(['core-sw-1']);
    expect(await status('GET', '/network/devices?status=bogus', undefined, viewer)).toBe(400);
  });

  it('pages on interface failures and unreachable devices, and resolves on recovery', async () => {
    sim.setInterface(1, { oper: 'down' });
    await elapse(deviceId, 60_000);
    const down = await poll(deviceId);
    expect(down.device.status).toBe('warning');
    expect(await openAlerts()).toEqual([expect.objectContaining({ dedupKey: `network:device:${deviceId}:if:1`, summary: 'core-sw-1: interface Gi1/0/1 (uplink-a) is down' })]);
    await poll(deviceId);
    expect(await openAlerts()).toHaveLength(1);

    // Turning paging off for the interface resolves its alert and clears the warning.
    const iface = await h.api<{ alerting: boolean }>('PATCH', `/network/devices/${deviceId}/interfaces/1`, { alerting: false }, responder);
    expect(iface.alerting).toBe(false);
    expect(await openAlerts()).toEqual([]);
    expect((await h.api<NetworkDeviceDetail>('GET', `/network/devices/${deviceId}`, undefined, viewer)).status).toBe('up');
    await h.api('PATCH', `/network/devices/${deviceId}/interfaces/1`, { alerting: true }, responder);
    expect(await status('PATCH', `/network/devices/${deviceId}/interfaces/99`, { alerting: true }, responder)).toBe(404);
    sim.setInterface(1, { oper: 'up' });
    await elapse(deviceId, 60_000);
    expect((await poll(deviceId)).device.status).toBe('up');

    // Three failed polls in a row page once; the next good poll resolves it.
    agent.online = false;
    for (let i = 0; i < 3; i++) expect((await poll(deviceId)).outcome.ok).toBe(false);
    const unreachable = await h.api<NetworkDeviceDetail>('GET', `/network/devices/${deviceId}`, undefined, viewer);
    expect(unreachable).toMatchObject({ status: 'down', failures: 3 });
    expect(unreachable.lastError).toBeTruthy();
    expect(await openAlerts()).toEqual([expect.objectContaining({ dedupKey: `network:device:${deviceId}`, summary: 'core-sw-1 is unreachable over SNMP' })]);
    agent.online = true;
    await elapse(deviceId, 60_000);
    const back = await poll(deviceId);
    expect(back.device).toMatchObject({ status: 'up', failures: 0, lastError: null });
    expect(await openAlerts()).toEqual([]);

    const events = await h.opsvorn.ctx.db.select({ title: changeEvents.title }).from(changeEvents).where(eq(changeEvents.source, 'snmp'));
    expect(events.map((e) => e.title)).toEqual(
      expect.arrayContaining(['core-sw-1: interface Gi1/0/1 (uplink-a) is down', 'core-sw-1 is unreachable over SNMP', 'core-sw-1 is reachable again']),
    );
  });

  it('discovers agents in an address block and adds them as devices', async () => {
    const fw = new SimulatedDevice({
      sysName: 'edge-fw-1',
      sysDescr: 'FortiGate-100F v7.2',
      sysObjectId: '1.3.6.1.4.1.12356.101.1.1',
      mibs: 'fortinet',
      cpuPct: 9,
      memPct: 40,
      interfaces: [{ ifIndex: 1, name: 'port1', speedBps: 1e9 }],
    });
    const fwAgent = new FakeSnmpAgent({ source: fw, community: 'disc0' });
    const port = await fwAgent.start();
    try {
      expect(await status('POST', '/network/discoveries', { cidr: '127.0.0.1/32', port, community: 'disc0' }, responder)).toBe(403);
      expect(await status('POST', '/network/discoveries', { cidr: '10.0.0.0/16' })).toBe(400);
      expect(await status('POST', '/network/discoveries', { cidr: 'not-a-block' })).toBe(400);
      const started = await h.apiRaw('POST', '/network/discoveries', { cidr: '127.0.0.1/32', port, community: 'disc0' });
      expect(started.statusCode).toBe(202);
      const { id } = started.json() as NetworkDiscovery;
      await settleDiscoveries(h.opsvorn.ctx);
      const done = await h.api<NetworkDiscovery>('GET', `/network/discoveries/${id}`, undefined, viewer);
      expect(done).toMatchObject({ status: 'done', total: 1, scanned: 1, startedBy: 'Olive Owner' });
      expect(done.found).toEqual([expect.objectContaining({ ip: '127.0.0.1', sysName: 'edge-fw-1', deviceId: null })]);
      expect(await status('POST', `/network/discoveries/${id}/add`, { picks: [{ ip: '127.0.0.9' }] }, responder)).toBe(400);

      const added = await h.api<{ devices: NetworkDevice[]; discovery: NetworkDiscovery }>('POST', `/network/discoveries/${id}/add`, { picks: [{ ip: '127.0.0.1' }], tags: { site: 'fra1' } }, responder);
      expect(added.devices).toEqual([expect.objectContaining({ name: 'edge-fw-1', host: '127.0.0.1', port, tags: { site: 'fra1' } })]);
      expect(added.discovery.found[0]!.deviceId).toBe(added.devices[0]!.id);
      const again = await h.api<{ devices: NetworkDevice[] }>('POST', `/network/discoveries/${id}/add`, { picks: [{ ip: '127.0.0.1' }] }, responder);
      expect(again.devices).toEqual([]);

      // The device uses the community the scan found it with.
      const polled = await poll(added.devices[0]!.id);
      expect(polled.device).toMatchObject({ status: 'up', memPct: 40 });
      expect(polled.device.cpuPct).toBeGreaterThan(6);
      expect(polled.device.cpuPct).toBeLessThan(12);
      expect(polled.device.vendor).toMatch(/fortinet/i);
      expect(await status('DELETE', `/network/devices/${added.devices[0]!.id}`, undefined, viewer)).toBe(403);
      expect(await status('DELETE', `/network/devices/${added.devices[0]!.id}`, undefined, responder)).toBe(200);
      expect(await status('GET', `/network/devices/${added.devices[0]!.id}`, undefined, viewer)).toBe(404);
    } finally {
      await fwAgent.stop();
    }
  });
});

describe('collectors and traps', () => {
  it('reconfigures the collectors and records traps against the device that sent them', async () => {
    expect(await status('PUT', '/network/settings', { reverseDns: true }, responder)).toBe(403);
    expect(await status('PUT', '/network/settings', { listenHost: 'everywhere' })).toBe(400);
    const view = await h.api<NetworkSettingsView & { collectors: CollectorStatus[] }>('PUT', '/network/settings', {
      listenHost: '127.0.0.1',
      collectors: { traps: { enabled: true, port: 0 } },
      trapCommunities: ['s3cret', 'n0c'],
    });
    expect(view.settings.trapCommunities).toEqual([SECRET_MASK, SECRET_MASK]);
    expect((await h.api<NetworkSettingsView>('PUT', '/network/settings', { topConversations: 80_000 })).settings.topConversations).toBe(80_000);
    const traps = view.collectors.find((c) => c.kind === 'traps')!;
    expect(traps).toMatchObject({ enabled: true, listening: true, error: null });
    expect(traps.boundPort).toBeGreaterThan(0);
    // The mask keeps a stored community in place.
    await h.api('PUT', '/network/settings', { trapCommunities: [SECRET_MASK, 'public'] });
    expect((await loadNetworkSettings(h.opsvorn.ctx)).trapCommunities).toEqual(['s3cret', 'public']);
    expect((await h.api<NetworkSettingsView>('GET', '/network/settings', undefined, viewer)).settings.trapCommunities).toEqual([SECRET_MASK, SECRET_MASK]);
    // An empty string drops the community at its position.
    await h.api('PUT', '/network/settings', { trapCommunities: ['', SECRET_MASK, 's3cret'] });
    expect((await loadNetworkSettings(h.opsvorn.ctx)).trapCommunities).toEqual(['public', 's3cret']);

    await networkEnricher(h.opsvorn.ctx).refresh();
    sim.setInterface(2, { oper: 'down' });
    const dest = { host: '127.0.0.1', port: traps.boundPort! };
    await sendTrap(dest, { community: 's3cret', trapOid: TRAP.linkDown, varbinds: sim.linkVarbinds(2), uptimeTicks: sim.uptimeTicks });
    await sendTrap(dest, { community: 'wrong', trapOid: TRAP.coldStart });
    await until(() => networkCollector(h.opsvorn.ctx).status().find((s) => s.kind === 'traps')!.datagrams === 2);
    await trapReceiver(h.opsvorn.ctx).flush();
    sim.setInterface(2, { oper: 'up' });

    const list = await h.api<TrapListResponse>('GET', '/network/traps?severity=critical,warning', undefined, viewer);
    expect(list.total).toBe(1);
    expect(list.traps[0]).toMatchObject({ trapName: 'linkDown', severity: 'critical', deviceId, sourceName: 'core-sw-1', summary: 'Interface Gi1/0/2 (ifIndex 2) is down' });
    expect(list.bySeverity.critical).toBe(1);
    expect((await h.api<TrapListResponse>('GET', `/network/traps?q=coldStart`, undefined, viewer)).total).toBe(0);
    expect(await status('GET', '/network/traps?severity=bogus', undefined, viewer)).toBe(400);
    expect((await h.api<NetworkDeviceDetail>('GET', `/network/devices/${deviceId}`, undefined, viewer)).recentTraps).toHaveLength(1);

    const off = await h.api<{ collectors: CollectorStatus[] }>('PUT', '/network/settings', { collectors: { traps: { enabled: false } } });
    expect(off.collectors.find((c) => c.kind === 'traps')).toMatchObject({ enabled: false, listening: false });
    expect((await h.api<CollectorStatus[]>('GET', '/network/collectors', undefined, viewer)).every((c) => !c.listening)).toBe(true);
  });
});

describe('path tests', () => {
  it('runs traceroutes, detects path changes and pages when the target stops answering', async () => {
    const routes: Record<string, string[]> = { a: ['10.0.0.1', '192.0.2.1', '198.51.100.7'], b: ['10.0.0.1', '192.0.2.99', '198.51.100.7'] };
    let route = 'a';
    setPathRunner(h.opsvorn.ctx, async () => {
      if (route === 'down') {
        const hops: RawHop[] = [
          { ttl: 1, ip: '10.0.0.1', rtts: [0.5, 0.4, 0.6] },
          { ttl: 2, ip: null, rtts: [null, null, null] },
        ];
        return { targetIp: '198.51.100.7', hops };
      }
      return { targetIp: '198.51.100.7', hops: routes[route]!.map((ip, i) => ({ ttl: i + 1, ip, rtts: [1 + i * 5, 1.2 + i * 5, null] })) };
    });

    expect(await status('POST', '/network/paths', { name: 'api edge', target: '198.51.100.7', intervalSeconds: 30 }, responder)).toBe(400);
    expect(await status('POST', '/network/paths', { name: 'api edge', target: 'rm -rf /' }, responder)).toBe(400);
    expect(await status('POST', '/network/paths', { name: 'api edge', target: '198.51.100.7' }, viewer)).toBe(403);
    const res = await h.apiRaw('POST', '/network/paths', { name: 'api edge', target: '198.51.100.7', serviceId, tags: { team: 'netops' } }, responder);
    expect(res.statusCode).toBe(201);
    const test = res.json() as PathTest;
    expect(test).toMatchObject({ status: 'pending', maxHops: 20, intervalSeconds: 300 });
    const run = () => h.api<{ run: PathRun; test: PathTestDetail }>('POST', `/network/paths/${test.id}/run`, undefined, responder);

    const first = await run();
    expect(first.run).toMatchObject({ reached: true, hopCount: 3, latencyMs: 11.1, lossPct: 33.3, changed: false });
    expect(first.test).toMatchObject({ status: 'reachable', lastHopCount: 3 });

    // One run over another route is an ECMP flap; two in a row is a path change.
    route = 'b';
    expect((await run()).run.changed).toBe(false);
    const changed = await run();
    expect(changed.run.changed).toBe(true);
    expect(changed.test.lastChangeAt).not.toBeNull();
    expect(changed.test.paths.map((p) => p.hops)).toEqual([routes.b, routes.a]);
    const pathEvents = await h.opsvorn.ctx.db.select({ title: changeEvents.title, text: changeEvents.text }).from(changeEvents).where(eq(changeEvents.source, 'network-path'));
    expect(pathEvents).toEqual([{ title: 'Path to 198.51.100.7 changed (api edge)', text: 'Before: 10.0.0.1 → 192.0.2.1 → 198.51.100.7\nAfter: 10.0.0.1 → 192.0.2.99 → 198.51.100.7' }]);

    route = 'down';
    for (let i = 0; i < 2; i++) await run();
    expect(await openAlerts()).toEqual([]);
    const lost = await run();
    expect(lost.test).toMatchObject({ status: 'unreachable', failures: 3, lastLossPct: 100 });
    const [alert] = await openAlerts();
    expect(alert).toMatchObject({ dedupKey: `network:path:${test.id}`, summary: '198.51.100.7 is unreachable (api edge)' });
    expect(alert!.details).toContain('The last answering hop was 10.0.0.1');

    route = 'b';
    expect((await run()).test).toMatchObject({ status: 'reachable', failures: 0 });
    expect(await openAlerts()).toEqual([]);
    const detail = await h.api<PathTestDetail>('GET', `/network/paths/${test.id}?limit=3`, undefined, viewer);
    expect(detail.runs).toHaveLength(3);
    expect(detail.runs[0]!.reached).toBe(true);

    const paused = await h.api<PathTest>('PATCH', `/network/paths/${test.id}`, { enabled: false }, responder);
    expect(paused).toMatchObject({ status: 'paused', enabled: false, nextRunAt: null });
    expect(await status('DELETE', `/network/paths/${test.id}`, undefined, responder)).toBe(200);
    expect(await status('GET', `/network/paths/${test.id}`, undefined, viewer)).toBe(404);
  });
});

describe('flows', () => {
  const flow = (src: string, dst: string, dstPort: number, bytes: number, protocol: number | string = 'tcp') => ({ src, dst, srcPort: 40_000 + (bytes % 1000), dstPort, protocol, bytes, packets: Math.ceil(bytes / 800) });

  it('labels endpoints, takes JSON flows and answers the flow queries', async () => {
    const k8s = [
      { cidr: '10.42.1.0/24', name: 'checkout pods', kind: 'pod', service: 'checkout' },
      { cidr: '10.0.11.5', name: 'pg-primary-1', kind: 'vm', service: 'postgres' },
      { cidr: '10.0.12.0/24', name: 'stale block', kind: 'network' },
    ];
    expect(await h.api('PUT', '/network/endpoints/sources/k8s', { endpoints: k8s }, responder)).toEqual({ upserted: 3, deleted: 0 });
    expect(await h.api('PUT', '/network/endpoints/sources/k8s', { endpoints: k8s.slice(0, 2) }, responder)).toEqual({ upserted: 2, deleted: 1 });
    expect(await status('PUT', '/network/endpoints/sources/no%20spaces', { endpoints: [] }, responder)).toBe(400);
    expect(await status('PUT', '/network/endpoints/sources/k8s', { endpoints: [] }, viewer)).toBe(403);
    const resolver = await h.api<NetworkEndpoint>('POST', '/network/endpoints', { cidr: '10.0.0.53', name: 'resolver-1', kind: 'vm', service: 'dns' }, responder);
    expect(resolver).toMatchObject({ cidr: '10.0.0.53', source: 'ui' });
    expect(await status('POST', '/network/endpoints', { cidr: '10.0.0.0/33', name: 'bad' }, responder)).toBe(400);
    expect((await h.api<NetworkEndpoint[]>('GET', '/network/endpoints?source=k8s', undefined, viewer)).map((e) => e.name).sort()).toEqual(['checkout pods', 'pg-primary-1']);
    await networkEnricher(h.opsvorn.ctx).refresh();

    expect((await h.send('POST', '/v1/network/flows', { flows: [] }, { key: null })).statusCode).toBe(401);
    expect((await h.send('POST', '/v1/network/flows', 'src,dst', { headers: { 'content-type': 'text/csv' } })).statusCode).toBe(415);
    const res = await h.send('POST', '/v1/network/flows', {
      exporter: '192.0.2.10',
      flows: [
        flow('10.42.1.7', '10.0.11.5', 5432, 600_000),
        flow('10.42.1.8', '10.0.11.5', 5432, 400_000, 6),
        flow('10.42.1.7', '93.184.216.34', 443, 250_000),
        flow('10.42.1.7', '10.0.0.53', 53, 2_000, 'udp'),
        { src: 'nope', dst: '10.0.11.5', bytes: 1 },
        { src: '10.42.1.7', dst: '10.0.11.5' },
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 4, rejected: 2 });
    expect((res.json() as { errors: string[] }).errors).toHaveLength(2);
    await flowAggregator(h.opsvorn.ctx).flush({ all: true });

    const services = await h.api<FlowTopResponse>('GET', '/network/flows/top?groupBy=dst_service', undefined, viewer);
    expect(services.total.bytes).toBe(1_252_000);
    expect(services.resolution).toBe('minute');
    expect(services.rows.map((r) => [r.label, r.bytes])).toEqual([
      ['postgres', 1_000_000],
      ['(no service)', 250_000],
      ['dns', 2_000],
    ]);
    const udp = await h.api<FlowTopResponse>('GET', '/network/flows/top?groupBy=conversation&service=checkout&protocol=udp', undefined, viewer);
    expect(udp.rows).toEqual([expect.objectContaining({ label: 'checkout pods → resolver-1 · 53/udp (dns)', port: 53, protocol: 17 })]);
    const outbound = await h.api<FlowTopResponse>('GET', '/network/flows/top?groupBy=dst&direction=outbound', undefined, viewer);
    expect(outbound.rows.map((r) => r.dst?.ip)).toEqual(['93.184.216.34']);
    expect(await status('GET', '/network/flows/top?groupBy=nope', undefined, viewer)).toBe(400);
    expect(await status('GET', '/network/flows/top?protocol=carrier-pigeon', undefined, viewer)).toBe(400);
    expect(await status('GET', `/network/flows/top?from=${Date.now()}&to=${Date.now() - HOUR}`, undefined, viewer)).toBe(400);

    // Series hold settled steps only: a minute is drawn once it has closed and had time to be flushed.
    const minuteEnd = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
    const postgresAt = async (now: number) => {
      vi.setSystemTime(now);
      try {
        const series = await h.api<FlowSeriesResponse>('GET', `/network/flows/series?groupBy=dst_service&metric=bytes&from=${minuteEnd - HOUR}&to=${minuteEnd}`, undefined, viewer);
        expect(series.stepMs).toBe(60_000);
        return series.series.find((s) => s.label === 'postgres')!.points;
      } finally {
        vi.useRealTimers();
      }
    };
    expect((await postgresAt(minuteEnd + 5_000)).at(-1)![0]).toBe(minuteEnd - 120_000);
    const settled = await postgresAt(minuteEnd + 30_000);
    expect(settled.at(-1)![0]).toBe(minuteEnd - 60_000);
    expect(settled.reduce((sum, [, v]) => sum + v, 0)).toBe(1_000_000);

    const facets = await h.api<FlowFacets>('GET', '/network/flows/facets', undefined, viewer);
    expect(facets.exporters).toEqual([{ ip: '192.0.2.10', name: null }]);
    expect(facets.services).toEqual(expect.arrayContaining(['checkout', 'postgres', 'dns']));
    expect(facets.protocols.map((p) => p.label)).toEqual(['tcp', 'udp']);

    const ip = await h.api<FlowIpDetail>('GET', '/network/flows/ip/10.42.1.7', undefined, viewer);
    expect(ip.endpoint).toMatchObject({ ip: '10.42.1.7', name: 'checkout pods', service: 'checkout', private: true });
    expect(ip.sent.bytes).toBe(852_000);
    expect(ip.peers.map((p) => p.ip)).toEqual(['10.0.11.5', '93.184.216.34', '10.0.0.53']);
    expect(await status('GET', '/network/flows/ip/not-an-ip', undefined, viewer)).toBe(400);

    const map = await h.api<NetworkMapResponse>('GET', '/network/map?level=service', undefined, viewer);
    const label = (id: string) => map.nodes.find((n) => n.id === id)?.label;
    expect(map.edges.map((e) => `${label(e.source)}→${label(e.target)}`)).toEqual(expect.arrayContaining(['checkout→postgres', 'checkout→dns']));

    const dns = await h.api<DnsResponse>('GET', '/network/dns', undefined, viewer);
    expect(dns.servers).toEqual([expect.objectContaining({ ip: '10.0.0.53', name: 'resolver-1', clients: 1 })]);

    const renamed = await h.api<{ name: string | null }>('PATCH', '/network/exporters/192.0.2.10', { name: 'edge-router-1' }, responder);
    expect(renamed.name).toBe('edge-router-1');
    const byExporter = await h.api<FlowTopResponse>('GET', '/network/flows/top?groupBy=exporter', undefined, viewer);
    expect(byExporter.rows.map((r) => r.label)).toEqual(['edge-router-1']);

    // A responder session from the UI can post flows too (same origin only).
    const viaSession = await h.send('POST', '/v1/network/flows', { exporter: '192.0.2.10', flows: [flow('10.42.1.9', '10.0.11.5', 5432, 10)] }, { key: null, headers: { cookie: responder } });
    expect(viaSession.statusCode).toBe(202);
    const crossSite = await h.send('POST', '/v1/network/flows', { flows: [] }, { key: null, headers: { cookie: responder, 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.statusCode).toBe(403);
    expect((await h.send('POST', '/v1/network/flows', { flows: [] }, { key: null, headers: { cookie: viewer } })).statusCode).toBe(403);
    flowAggregator(h.opsvorn.ctx).reset();
  });

  it('answers long ranges from hourly rollups without counting anything twice', async () => {
    const agg = flowAggregator(h.opsvorn.ctx);
    agg.add({
      exporter: '192.0.2.10',
      format: 'agent',
      records: [{ srcIp: '10.42.1.9', dstIp: '10.0.11.5', srcPort: 50_000, dstPort: 5432, protocol: 6, bytes: 5_000_000, packets: 4000, flows: 1, tcpFlags: 0, inIf: null, outIf: null }],
      receivedAt: Date.now() - 3 * HOUR,
      datagrams: 0,
    });
    await agg.flush({ all: true });
    const hourEnd = Math.floor(Date.now() / HOUR) * HOUR + HOUR;
    const window = `from=${hourEnd - 24 * HOUR}&to=${hourEnd}`;
    const url = `/network/flows/top?groupBy=dst_service&${window}`;
    const before = await h.api<FlowTopResponse>('GET', url, undefined, viewer);
    expect(before.total.bytes).toBe(6_252_000);

    const rolled = await rollupNetworkFlows(h.opsvorn.ctx);
    expect(rolled.hours).toBeGreaterThanOrEqual(2);
    expect((await h.opsvorn.ctx.db.select().from(networkFlowsHourly)).length).toBeGreaterThan(0);
    const after = await h.api<FlowTopResponse>('GET', url, undefined, viewer);
    expect(after.resolution).toBe('mixed');
    expect(after.total.bytes).toBe(6_252_000);
    expect(after.rows[0]).toMatchObject({ label: 'postgres', bytes: 6_000_000 });
    // The current hour joins the series once it has closed and settled.
    vi.setSystemTime(hourEnd + 30_000);
    try {
      const series = await h.api<FlowSeriesResponse>('GET', `/network/flows/series?groupBy=dst_service&metric=bytes&${window}`, undefined, viewer);
      expect(series.stepMs).toBe(HOUR);
      expect(series.series.flatMap((s) => s.points).reduce((sum, [, v]) => sum + v, 0)).toBe(6_252_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('summarizes everything for the overview', async () => {
    const summary = await h.api<NetworkSummary>('GET', '/network/summary', undefined, viewer);
    expect(summary.devices).toMatchObject({ total: 1, up: 1, down: 0 });
    expect(summary.traffic.bytes).toBe(1_252_000);
    expect(summary.traffic.exporters).toBe(1);
    expect(summary.topTalkers.map((t) => [t.label, t.bytes]).slice(0, 2)).toEqual([
      ['pg-primary-1', 1_000_000],
      ['checkout pods', 852_000],
    ]);
    expect(summary.traps.critical).toBe(1);
    expect(summary.endpoints).toBe(3);
    expect(summary.dns[0]).toMatchObject({ ip: '10.0.0.53' });
    expect(summary.collectors.map((c) => c.kind)).toEqual(['netflow', 'ipfix', 'sflow', 'traps']);
    expect(await status('GET', '/network/summary')).toBe(200);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/network/summary' })).statusCode).toBe(401);
  });
});

describe('hosted organizations', () => {
  it('opens no port for a hosted organization, and counts what its agents forward', async () => {
    const count = async () => (await h.api<CollectorStatus[]>('GET', '/network/collectors', undefined, viewer)).find((c) => c.kind === 'netflow')!;
    const before = (await count()).datagrams;
    h.opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      await h.api('PUT', '/network/settings', { collectors: { netflow: { enabled: true, port: 0 } } });
      expect(await count()).toMatchObject({ listening: false, error: null });
      const flow = encodeNetflowV5([{ srcIp: '10.1.0.5', dstIp: '10.1.0.9', srcPort: 50_000, dstPort: 443, protocol: 6, bytes: 1200, packets: 3 }]);
      const res = await h.send('POST', '/api/v1/agent/relay', {
        protocol: 'network',
        host: 'edge-1',
        items: [{ from: '10.1.0.1', at: Date.now(), data: flow.toString('base64') }],
      });
      expect(res.statusCode).toBe(202);
      expect(await count()).toMatchObject({ listening: false, datagrams: before + 1, dropped: 0 });
    } finally {
      delete h.opsvorn.ctx.config.organization;
      await h.api('PUT', '/network/settings', { collectors: { netflow: { enabled: false } } });
    }
  });
});
