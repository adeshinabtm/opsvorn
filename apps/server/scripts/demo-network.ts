// The network pillar of the demo. Acme's routers, firewalls and switches are simulated SNMP agents on
// loopback (the SNMP route hook sends polls for their addresses there); the three flow exporters and
// the routers' traps are fed straight into the collector. The seed creates the devices, path tests and
// endpoint inventory and takes the first polls; start() keeps flows and syslog traps coming and fills
// in history in the background: a day of traps, path runs and SNMP metrics, and a week of flows.
import { and, eq, gte, inArray, like, ne, sql } from 'drizzle-orm';
import { metricPoints, metricSeries, networkDevices, networkExporters, networkFlowInterfacesHourly, networkFlowsHourly, networkInterfaces, networkPathRuns, networkPathTests } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage, sleep } from '../src/lib/util';
import { COLLECTOR_KINDS, type PathHop } from '../src/shared/network';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { FakeSnmpAgent, SimulatedDevice, staticMib } from '../src/telemetry/network/agent';
import { FlowAggregator, flowAggregator, servicePort, type FlowBatch } from '../src/telemetry/network/aggregate';
import { encodeMessage, numberOf, PDU, SNMP_VERSION, V, type Varbind } from '../src/telemetry/network/ber';
import { networkCollector } from '../src/telemetry/network/collector';
import { createDevice, pollDevice, setInterfaceAlerting, setSnmpRoute } from '../src/telemetry/network/devices';
import { startDiscovery } from '../src/telemetry/network/discovery';
import { replaceEndpoints, type EndpointInput } from '../src/telemetry/network/endpoints';
import { networkEnricher } from '../src/telemetry/network/enrich';
import { encodeIpfix, encodeNetflowV9, type EncodeFlow, type FlowRecord } from '../src/telemetry/network/netflow';
import { IF, IFX, SYSTEM, TRAP } from '../src/telemetry/network/oids';
import { createPathTest, PATH_UNREACHABLE_AFTER, pathHashOf, runPathTest, setPathRunner, type PathTestInput } from '../src/telemetry/network/paths';
import { runTraceroute, type RawHop } from '../src/telemetry/network/traceroute';
import { rollupHour, rollupMarker, setRollupMarker } from '../src/telemetry/network/rollup';
import { cachedNetworkSettings, updateNetworkSettings } from '../src/telemetry/network/settings';
import { encodeSflow, type SflowSample } from '../src/telemetry/network/sflow';
import { SnmpClient } from '../src/telemetry/network/snmp';
import { TrapReceiver } from '../src/telemetry/network/traps';
import type { DemoKit, DemoSeed } from './demo-kit';
import {
  buildDevices,
  buildExporters,
  COMMUNITY,
  CONTACT,
  convFlags,
  convRate,
  cpuAt,
  isUp,
  memAt,
  portBps,
  simSpec,
  simTrace,
  timesOf,
  TRAP_COMMUNITY,
  type DeviceDef,
  type ExporterDef,
  type PortDef,
  type Times,
} from './demo-network-topology';
import { createShop, DAY, HOSTS, HOUR, MINUTE, Random, seeded, type Shop } from './demo-shop';

const PDU_IP = '10.0.0.41';
/** Addresses whose SNMP polls go to an agent that never answers (everything else in the demo's ranges). */
const BLACKHOLED = /^(10\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

const CLOG_TRAP = '1.3.6.1.4.1.9.9.41.2.0.1';
const CLOG_ENTRY = '1.3.6.1.4.1.9.9.41.1.2.3.1';
const CCM_TRAP = '1.3.6.1.4.1.9.9.43.2.0.1';
const CCM_ENTRY = '1.3.6.1.4.1.9.9.43.1.1.6.1';
const ENT_CONFIG_CHANGE = '1.3.6.1.2.1.47.2.0.1';
const ENT_LAST_CHANGE = '1.3.6.1.2.1.47.1.4.1.0';
const BGP_ESTABLISHED = '1.3.6.1.2.1.15.7.1';
const BGP_BACKWARD = '1.3.6.1.2.1.15.7.2';
const BGP_PEER = '1.3.6.1.2.1.15.3.1';
const OSPF_ROUTER_ID = '1.3.6.1.2.1.14.1.1.0';
const OSPF_NBR_CHANGE = '1.3.6.1.2.1.14.16.2.2';
const OSPF_NBR = '1.3.6.1.2.1.14.10.1';
const FG_HA_SWITCH = '1.3.6.1.4.1.12356.101.2.0.401';
const FG_SERIAL = '1.3.6.1.4.1.12356.100.1.1.1.0';
/** clogHistSeverity values (CISCO-SYSLOG-MIB: syslog level + 1). */
const NOTICE = 6;
const INFO = 7;

const USERS: [user: string, ip: string][] = [
  ['ada', '10.0.20.31'],
  ['grace', '10.0.20.44'],
  ['alan', '10.0.20.57'],
  ['katherine', '10.0.20.63'],
];

const SNMP_UNITS: Record<string, string> = {
  'snmp.device.poll_duration': 'millisecond',
  'snmp.device.uptime': 'second',
  'snmp.device.cpu': 'percent',
  'snmp.device.memory': 'percent',
  'snmp.interface.in_bps': 'bit/second',
  'snmp.interface.out_bps': 'bit/second',
  'snmp.interface.in_pps': 'packet/second',
  'snmp.interface.out_pps': 'packet/second',
  'snmp.interface.in_errors': 'error/second',
  'snmp.interface.out_errors': 'error/second',
  'snmp.interface.in_discards': 'packet/second',
  'snmp.interface.out_discards': 'packet/second',
  'snmp.interface.in_utilization': 'percent',
  'snmp.interface.out_utilization': 'percent',
};
/** The simulator's average packet size, used to derive packet rates for the history. */
const AVG_PACKET_BYTES = 760;
/** Every demo device is polled this often. */
const POLL_MS = 30_000;

/** Mean SNMP response time per request: the data centre is close, the office and lab sit across the WAN. */
function agentLatencyMs(d: DeviceDef): number {
  if (d.site === 'office-hq') return 7;
  if (d.site === 'lab') return 4;
  return d.role === 'tor' || d.role === 'distribution' ? 3 : 2;
}

/** Resolves once timers have fired on time for `quietMs` (or after `maxMs`, or when cancelled), so timed probes measure the network rather than a busy process. */
async function eventLoopSettled(cancelled: () => boolean, quietMs = 1500, maxMs = 30_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  let quietSince = Date.now();
  while (Date.now() < deadline && !cancelled()) {
    const asked = Date.now();
    await sleep(50);
    const now = Date.now();
    if (now - asked > 100) quietSince = now;
    else if (now - quietSince >= quietMs) return;
  }
}

export const seed: DemoSeed = async (kit) => {
  const demo = new NetworkDemo(kit);
  try {
    await demo.seed();
  } catch (err) {
    await demo.stop();
    throw err;
  }
  return {
    lines: [`Network:      9 devices, 3 flow exporters, 4 path tests (${kit.baseUrl}/network)`],
    start: () => demo.start(),
    stop: () => demo.stop(),
  };
};

interface PathSpec {
  id: string;
  name: string;
  target: string;
  intervalSeconds: number;
  maxHops: number;
  tags: Record<string, string>;
}

interface SnmpGroup {
  def: DeviceDef;
  port?: PortDef;
  series: { name: string; tags: Record<string, string>; host: string | null }[];
}

interface Trap {
  at: number;
  ip: string;
  buf: Buffer;
}

type Enricher = ReturnType<typeof networkEnricher>;

/** Same as the path test runner's hop summary (telemetry/network/paths.ts). */
function toHop(enricher: Enricher, h: RawHop): PathHop {
  const answered = h.rtts.filter((r): r is number => r !== null);
  const info = h.ip ? enricher.lookup(h.ip) : null;
  return {
    ttl: h.ttl,
    ip: h.ip,
    name: info?.name ?? (h.ip ? enricher.hostname(h.ip) : null),
    rttMs: answered.length ? Math.round((answered.reduce((a, b) => a + b, 0) / answered.length) * 1000) / 1000 : null,
    lossPct: h.rtts.length ? Math.round(((h.rtts.length - answered.length) / h.rtts.length) * 1000) / 10 : 100,
    rtts: h.rtts,
  };
}

/** Cisco's log clock: "08:14:22 UTC Wed Dec 11 2026". */
function ciscoClock(at: number): string {
  const d = new Date(at);
  const utc = d.toUTCString();
  return `${d.toISOString().slice(11, 19)} UTC ${utc.slice(0, 3)} ${utc.slice(8, 11)} ${d.getUTCDate()} ${d.getUTCFullYear()}`;
}

class NetworkDemo {
  private readonly ctx: Ctx;
  private readonly T: Times;
  private readonly shop: Shop;
  private readonly devices: DeviceDef[];
  private readonly exporters: ExporterDef[];
  private readonly sims = new Map<string, SimulatedDevice>();
  private readonly agents = new Map<string, FakeSnmpAgent>();
  private readonly extraAgents: FakeSnmpAgent[] = [];
  private readonly bootAt = new Map<string, number>();
  private readonly ids = new Map<string, string>();
  private readonly paths: PathSpec[] = [];
  private readonly ifNames = new Map<string, Map<number, string>>();
  private readonly live = new Random(seeded(104));
  /** Typical poll duration per device, from the request count of a real poll and the agent latency. */
  private readonly pollModel = new Map<string, number>();
  private readonly templated = new Set<string>();
  private readonly sequences = new Map<string, number>();
  /** The simulators' clock runs this far from the real one (see warmUp). */
  private skew = -MINUTE;
  private warmAt = 0;
  private T0 = 0;
  private lastTick = 0;
  private tickNo = 0;
  private nextClog = 0;
  private clogIndex = 4100;
  private ticking = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly kit: DemoKit) {
    this.ctx = kit.ctx;
    this.T = timesOf(kit.start);
    this.shop = createShop(kit.start);
    this.devices = buildDevices(this.T);
    this.exporters = buildExporters(this.shop, this.T);
    for (const exp of this.exporters) {
      const def = this.devices.find((d) => d.name === exp.device);
      this.ifNames.set(exp.ip, new Map((def?.ports ?? []).map((p) => [p.ifIndex, p.name])));
    }
  }

  private readonly simNow = (): number => Date.now() + this.skew;

  private load(t: number): number {
    return this.shop.traffic(t) / 2.2;
  }

  private id(name: string): string {
    const id = this.ids.get(name);
    if (!id) throw new Error(`network demo: device ${name} was not created`);
    return id;
  }

  // ---------------------------------------------------------------- seed

  async seed(): Promise<void> {
    await updateNetworkSettings(this.ctx, {
      listenHost: '127.0.0.1',
      collectors: { netflow: { enabled: true }, ipfix: { enabled: true }, sflow: { enabled: true }, traps: { enabled: true } },
      trapCommunities: [TRAP_COMMUNITY],
      // linkUp and BGP-established recoveries become events too
      trapEvents: 'ok',
      reverseDns: false,
    });
    await this.seedEndpoints();
    await this.startAgents();
    await this.createDevices();
    await this.warmUp();
    await this.adjustDevices();
    await this.createPathTests();
    // hours before this one get their hourly flows from the backfill
    await setRollupMarker(this.ctx, this.T.hour);
  }

  private async seedEndpoints(): Promise<void> {
    const pods = new Map<string, EndpointInput>();
    for (const svc of Object.values(this.shop.services)) {
      for (const p of svc.pods) {
        if (!pods.has(p.ip)) pods.set(p.ip, { cidr: `${p.ip}/32`, name: p.name, kind: 'pod', service: svc.name, tags: { node: p.host.name, namespace: 'shop' } });
      }
    }
    const coredns: EndpointInput[] = [
      { cidr: '10.42.1.2/32', name: 'coredns-6f6b679f8f-4kq2x', kind: 'pod', service: 'kube-dns', tags: { node: 'k8s-node-a1', namespace: 'kube-system' } },
      { cidr: '10.42.2.2/32', name: 'coredns-6f6b679f8f-t8wzn', kind: 'pod', service: 'kube-dns', tags: { node: 'k8s-node-b1', namespace: 'kube-system' } },
    ];
    await replaceEndpoints(this.ctx, 'kubernetes', [
      ...pods.values(),
      ...coredns.filter((e) => !pods.has(e.cidr.replace('/32', ''))),
      { cidr: '10.43.0.10/32', name: 'kube-dns', kind: 'service', service: 'kube-dns', tags: { namespace: 'kube-system' } },
      { cidr: '10.42.0.0/16', name: 'pod-network', kind: 'network', tags: { cluster: 'shop-prod' } },
      { cidr: '10.43.0.0/16', name: 'service-network', kind: 'network', tags: { cluster: 'shop-prod' } },
    ]);

    const ROLE_SERVICE: Record<string, string> = { database: 'postgres', cache: 'redis', search: 'elasticsearch', queue: 'kafka' };
    const one = (cidr: string) => (cidr.includes('/') ? cidr : `${cidr}/32`);
    const vm = (ip: string, name: string, service: string | null, tags: Record<string, string>): EndpointInput => ({ cidr: one(ip), name, kind: 'vm', service, tags });
    const net = (cidr: string, name: string): EndpointInput => ({ cidr, name, kind: 'network', tags: {} });
    const custom = (ip: string, name: string, service: string | null = null): EndpointInput => ({ cidr: one(ip), name, kind: 'custom', service, tags: {} });
    const ext = (cidr: string, name: string, service: string | null = null): EndpointInput => ({ cidr: one(cidr), name, kind: 'external', service, tags: {} });
    await replaceEndpoints(this.ctx, 'cmdb', [
      ...HOSTS.map((h) => vm(h.ip, h.name, ROLE_SERVICE[h.role ?? ''] ?? null, { zone: h.zone, role: h.role ?? 'k8s-node' })),
      net('10.0.0.0/16', 'use1-dc1'),
      net('10.0.20.0/24', 'office-hq'),
      net('10.0.30.0/24', 'lab'),
      net('10.200.0.0/16', 'iad2'),
      net('192.0.2.128/25', 'acme-public'),
      custom('10.0.20.1', 'office-gw'),
      custom('10.200.0.1', 'iad2-edge-1'),
      custom('10.200.0.5', 'iad2-edge-2'),
      custom('10.0.0.24', 'tor-d1'),
      custom(PDU_IP, 'pdu-a1'),
      vm('10.200.1.5', 'pg-dr-1', 'postgres', { zone: 'iad2', role: 'database' }),
      vm('10.200.2.20', 'kafka-mirror-1', 'kafka', { zone: 'iad2', role: 'queue' }),
      custom('192.0.2.200', 'shop-vip', 'web-frontend'),
      custom('192.0.2.210', 'egress-payments', 'payments'),
      custom('192.0.2.212', 'egress-nat'),
      ext('203.0.113.1', 'transit-a-edge'),
      ext('203.0.113.66', 'transit-a-core'),
      ext('203.0.113.128/25', 'transit-b'),
      ext('198.51.100.0/24', 'api.stripe.com', 'stripe'),
      ext('1.1.1.1', 'one.one.one.one'),
      ext('8.8.8.8', 'dns.google'),
      ext('162.159.200.123', 'time.cloudflare.com'),
    ]);
  }

  private async startAgents(): Promise<void> {
    const rnd = new Random(seeded(100));
    const now = this.simNow();
    const load = this.load(now);
    for (const d of this.devices) {
      const uptime = Math.round((d.uptimeDays + 0.37) * 86_400);
      const sim = new SimulatedDevice(simSpec(d, now, load, uptime, rnd.between(2e11, 4e12)), this.simNow);
      this.sims.set(d.ip, sim);
      this.bootAt.set(d.ip, now - uptime * 1000);
      const latency = agentLatencyMs(d);
      const jitter = new Random(seeded(120 + this.agents.size));
      const agent = new FakeSnmpAgent({ source: sim, community: COMMUNITY, host: '127.0.0.1', port: 0, latencyMs: () => latency * jitter.between(0.6, 1.5) });
      await agent.start();
      this.agents.set(d.ip, agent);
    }

    const pduUptime = 388 * 86_400;
    this.bootAt.set(PDU_IP, now - pduUptime * 1000);
    const pdu = new FakeSnmpAgent({
      source: staticMib({
        [SYSTEM.sysDescr]: V.str('APC Web/SNMP Management Card (MB:v4.1.0 PF:v6.9.6 PN:apc_hw05_aos_696.bin AF1:v6.9.6 AN1:apc_hw05_rpdu2g_696.bin MN:AP8858 HR:02)'),
        [SYSTEM.sysObjectID]: V.oid('1.3.6.1.4.1.318.1.3.4.6'),
        [SYSTEM.sysUpTime]: V.ticks(pduUptime * 100),
        [SYSTEM.sysContact]: V.str(CONTACT),
        [SYSTEM.sysName]: V.str('pdu-a1'),
        [SYSTEM.sysLocation]: V.str('use1-dc1, hall 2, rack A01'),
      }),
      community: COMMUNITY,
      host: '127.0.0.1',
      port: 0,
    });
    await pdu.start();
    this.agents.set(PDU_IP, pdu);

    const blackhole = new FakeSnmpAgent({ source: staticMib({}), community: COMMUNITY, host: '127.0.0.1', port: 0 });
    await blackhole.start();
    blackhole.online = false;
    this.extraAgents.push(blackhole);

    setSnmpRoute(this.ctx, (host, port) => {
      if (port !== 161) return null;
      const agent = this.agents.get(host);
      if (agent) return { host: '127.0.0.1', port: agent.port };
      return BLACKHOLED.test(host) ? { host: '127.0.0.1', port: blackhole.port } : null;
    });
  }

  private async createDevices(): Promise<void> {
    for (const d of this.devices) {
      if (d.unmonitored) continue;
      const device = await createDevice(this.ctx, {
        name: d.name,
        host: d.ip,
        community: COMMUNITY,
        intervalSeconds: POLL_MS / 1000,
        timeoutMs: d.timeoutMs,
        tags: { site: d.site, role: d.role, env: d.env },
        serviceId: d.service ? this.kit.story.services[d.service] : undefined,
      });
      this.ids.set(d.name, device.id);
    }
    await this.ctx.db.update(networkDevices).set({ createdAt: new Date(this.T.start - 30 * DAY) });
    await networkEnricher(this.ctx).refresh();
  }

  /**
   * Two polls make the first rates: one with the simulators a minute behind the real clock, the other
   * in sync, with the first poll's timestamps moved back a minute. Interface changes from the story
   * are replayed on the simulators' clock so ifLastChange tells when they happened. Devices are polled
   * one at a time: a poll times itself, and polls running together would record each other's work.
   */
  private async warmUp(): Promise<void> {
    const { ctx, T } = this;
    const at = (t: number, fn: () => void) => {
      const prev = this.skew;
      // polls run a minute behind real time, so a change at t - 1 min reads back as t
      this.skew = t - MINUTE - Date.now();
      fn();
      this.skew = prev;
    };
    const torC = this.sims.get('10.0.0.23');
    const lastFlap = T.flaps[T.flaps.length - 1];
    if (torC && lastFlap) {
      at(lastFlap[0], () => torC.setInterface(3, { oper: 'down' }));
      at(lastFlap[1], () => torC.setInterface(3, { oper: 'up' }));
    }
    const torB = this.sims.get('10.0.0.22');
    if (torB) at(T.rackB, () => torB.setInterface(50001, { oper: 'down' }));

    const ids = [...this.ids.values()];
    const client = new SnmpClient();
    const started = Date.now();
    try {
      for (const id of ids) await pollDevice(ctx, id, client);
      await ctx.db
        .update(networkInterfaces)
        .set({ counters: sql`jsonb_set(${networkInterfaces.counters}, '{at}', to_jsonb((${networkInterfaces.counters}->>'at')::numeric - 60000))` })
        .where(sql`${networkInterfaces.counters}->>'at' is not null`);
      this.skew = 0;
      const before = new Map([...this.agents].map(([ip, agent]) => [ip, agent.requests]));
      for (const id of ids) await pollDevice(ctx, id, client);
      for (const d of this.devices) {
        const requests = (this.agents.get(d.ip)?.requests ?? 0) - (before.get(d.ip) ?? 0);
        // plus the few milliseconds the demo's own busy process adds to every live poll
        if (requests > 0) this.pollModel.set(d.name, Math.round(requests * agentLatencyMs(d) * 1.05) + 8);
      }
    } finally {
      client.close();
    }
    // these polls also time the code warming up; the history model covers their minute instead
    const pollSeries = ctx.db.select({ id: metricSeries.id }).from(metricSeries).where(eq(metricSeries.name, 'snmp.device.poll_duration'));
    await ctx.db.delete(metricPoints).where(and(inArray(metricPoints.seriesId, pollSeries), gte(metricPoints.ts, new Date(started - MINUTE))));
    this.warmAt = Date.now();
  }

  /** Where each device stands in the story. */
  private async adjustDevices(): Promise<void> {
    const { ctx, T } = this;
    const S = T.start;
    // tor-b1 lost its second uplink: the port was first seen down, so alerting starts off
    await setInterfaceAlerting(ctx, this.id('tor-b1'), 50001, true);
    await ctx.db.update(networkDevices).set({ lastChangeAt: new Date(S - 9 * DAY) });
    await ctx.db.update(networkDevices).set({ lastChangeAt: new Date(T.rackB) }).where(eq(networkDevices.id, this.id('tor-b1')));

    // office-sw-1 stopped answering
    const office = this.id('office-sw-1');
    const officeAgent = this.agents.get('10.0.20.2');
    if (officeAgent) officeAgent.online = false;
    const lastError = 'No response from 10.0.20.2:161 after 1500 ms';
    await ctx.db
      .update(networkDevices)
      .set({ status: 'down', failures: 14, lastError, pollMs: 3002, lastOkAt: new Date(T.officeDown), lastChangeAt: new Date(T.officeDown), nextPollAt: new Date(Date.now() + 20_000) })
      .where(eq(networkDevices.id, office));
    await ctx.db.update(networkInterfaces).set({ updatedAt: new Date(T.officeDown) }).where(eq(networkInterfaces.deviceId, office));
    const officeSeries = ctx.db.select({ id: metricSeries.id }).from(metricSeries).where(sql`${metricSeries.tags}->>'device' = 'office-sw-1'`);
    await ctx.db.delete(metricPoints).where(and(inArray(metricPoints.seriesId, officeSeries), gte(metricPoints.ts, new Date(S - 5 * MINUTE))));
    await writeChangeEvent(ctx, {
      ts: T.officeDown,
      kind: 'infrastructure',
      title: 'office-sw-1 is unreachable over SNMP',
      text: lastError,
      alertType: 'error',
      tags: { source: 'snmp', device: 'office-sw-1', status: 'down' },
      source: 'snmp',
      url: `/network/devices/${office}`,
      aggregationKey: `network:device:${office}`,
      meta: { deviceId: office },
    });

    // lab-fw-1 was paused when the lab moved benches
    const lab = this.id('lab-fw-1');
    const labAt = new Date(S - 12 * DAY);
    await ctx.db
      .update(networkDevices)
      .set({ enabled: false, status: 'paused', nextPollAt: null, lastPollAt: labAt, lastOkAt: labAt, lastChangeAt: labAt, uptimeSeconds: sql`${networkDevices.uptimeSeconds} - ${12 * 86_400}` })
      .where(eq(networkDevices.id, lab));
    await ctx.db.update(networkInterfaces).set({ updatedAt: labAt }).where(eq(networkInterfaces.deviceId, lab));
    await ctx.db.delete(metricSeries).where(sql`${metricSeries.tags}->>'device' = 'lab-fw-1'`);
  }

  private async createPathTests(): Promise<void> {
    const { ctx, kit, T } = this;
    const specs: (PathTestInput & { tags: Record<string, string> })[] = [
      { name: 'Stripe API', target: 'api.stripe.com', intervalSeconds: 60, serviceId: kit.story.services.payments, tags: { service: 'payments' } },
      { name: 'Search cluster', target: '10.0.13.12', intervalSeconds: 300, tags: { service: 'search' } },
      { name: 'DR site replication', target: '10.200.1.5', intervalSeconds: 300, tags: { site: 'iad2' } },
      { name: 'Office uplink', target: '10.0.20.2', intervalSeconds: 300, maxHops: 12, tags: { site: 'office-hq' } },
    ];
    for (const s of specs) {
      const test = await createPathTest(ctx, s);
      this.paths.push({ id: test.id, name: test.name, target: test.target, intervalSeconds: test.intervalSeconds, maxHops: test.maxHops, tags: s.tags });
    }
    // the backfill records a day of runs first
    await ctx.db.update(networkPathTests).set({ nextRunAt: new Date(Date.now() + 10 * MINUTE) });
    setPathRunner(ctx, async (target, opts) => simTrace(T, target, Date.now(), opts.maxHops, this.shop.stripeTimeouts(Date.now()), this.live) ?? runTraceroute(target, opts));
  }

  // ---------------------------------------------------------------- live

  start(): void {
    if (this.timer || this.stopped) return;
    this.T0 = Date.now();
    this.lastTick = this.T0;
    this.nextClog = this.T0 + 90_000;
    try {
      // the current minute so far (this also tells the live aggregator the interface names)
      for (const batch of this.flowBatches(Math.floor(this.T0 / MINUTE) * MINUTE, this.T0, this.live)) flowAggregator(this.ctx).add(batch);
    } catch (err) {
      this.kit.log(`network: seeding the current minute of flows failed: ${errorMessage(err)}`);
    }
    this.timer = setInterval(() => void this.tick(), 10_000);
    this.timer.unref();
    void this.tick();
    // The scan times its probes, so like the polls it waits for the backfill (and the work it leaves behind) to stop hogging the event loop.
    void this.backfill()
      .catch((err: unknown) => this.kit.log(`network: backfill failed: ${errorMessage(err)}`))
      .then(async () => {
        await eventLoopSettled(() => this.stopped);
        if (!this.stopped) await startDiscovery(this.ctx, { cidr: '10.0.0.0/24', community: COMMUNITY }, this.kit.story.people.grace.name ?? 'Grace Hopper');
      })
      .catch((err: unknown) => this.kit.log(`network: discovery failed: ${errorMessage(err)}`));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    setSnmpRoute(this.ctx, null);
    setPathRunner(this.ctx, null);
    await Promise.all([...this.agents.values(), ...this.extraAgents].map((a) => Promise.resolve(a.stop()).catch(() => undefined)));
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const now = Date.now();
      const secs = Math.min(30, (now - this.lastTick) / 1000);
      this.lastTick = now;
      this.tickNo++;
      const load = this.load(now);
      for (const d of this.devices) {
        const sim = this.sims.get(d.ip);
        if (!sim) continue;
        sim.set({ cpuPct: cpuAt(d, load), memPct: memAt(d, now) });
        for (const p of d.ports) {
          if (!p.mbps) continue;
          const [inBps, outBps] = portBps(p, now, load);
          sim.setInterface(p.ifIndex, { inBps, outBps });
        }
      }
      if (secs > 0) {
        // flows are bucketed by receipt time, so a tick that spans a minute boundary sends the part
        // before it stamped in the earlier minute: every minute, the first included, gets a full minute
        const boundary = Math.floor(now / MINUTE) * MINUTE;
        const before = Math.min(secs, Math.max(0, (boundary - (now - secs * 1000)) / 1000));
        if (before > 0) await this.sendFlows(boundary - 1, before, load);
        if (secs - before > 0) await this.sendFlows(now, secs - before, load);
      }
      if (now >= this.nextClog && cachedNetworkSettings(this.ctx).collectors.traps.enabled) {
        this.nextClog = now + this.live.int(120, 240) * 1000;
        await this.sendClog(now);
      }
    } catch (err) {
      this.kit.log(`network: live feed failed: ${errorMessage(err)}`);
    } finally {
      this.ticking = false;
    }
  }

  private async receive(address: string, port: number, buf: Buffer, now: number): Promise<void> {
    await networkCollector(this.ctx).receive({ kinds: new Set(COLLECTOR_KINDS), socket: null }, buf, { address, port }, now);
  }

  private async sendFlows(now: number, secs: number, load: number): Promise<void> {
    const settings = cachedNetworkSettings(this.ctx);
    const st = this.shop.stripeTimeouts(now);
    for (const exp of this.exporters) {
      if (!settings.collectors[exp.kind].enabled) continue;
      const datagrams = exp.kind === 'sflow' ? this.sflowDatagrams(exp, now, secs, load, st) : this.flowDatagrams(exp, now, secs, load, st);
      for (const buf of datagrams) await this.receive(exp.ip, exp.kind === 'sflow' ? 50343 : 50055, buf, now);
    }
  }

  private flowDatagrams(exp: ExporterDef, now: number, secs: number, load: number, st: number): Buffer[] {
    const flows: EncodeFlow[] = [];
    for (const c of exp.convs) {
      const sampled = this.live.poisson((convRate(c, now, load, st) * secs) / c.size / exp.sampling);
      if (!sampled) continue;
      const [inIf, outIf] = c.ifs(now);
      flows.push({ srcIp: c.src, dstIp: c.dst, srcPort: c.srcPort, dstPort: c.dstPort, protocol: c.protocol, bytes: sampled * c.size, packets: sampled, tcpFlags: convFlags(c, st), inIf, outIf });
    }
    const out: Buffer[] = [];
    for (let i = 0; i < flows.length; i += 30) {
      const part = flows.slice(i, i + 30);
      // templates (and the sampling rate) go out every five minutes, like a real exporter's refresh
      const withTemplate = i === 0 && (this.tickNo % 30 === 0 || !this.templated.has(exp.ip));
      const sequence = this.sequences.get(exp.ip) ?? 0;
      const opts = { withTemplate, sequence, now, ...(withTemplate ? { sampling: exp.sampling } : {}) };
      out.push(exp.format === 'netflow9' ? encodeNetflowV9(part, opts) : encodeIpfix(part, opts));
      this.sequences.set(exp.ip, exp.format === 'netflow9' ? sequence + 1 : sequence + part.length);
      if (withTemplate) this.templated.add(exp.ip);
    }
    return out;
  }

  private sflowDatagrams(exp: ExporterDef, now: number, secs: number, load: number, st: number): Buffer[] {
    const sim = this.sims.get(exp.ip);
    const samples: SflowSample[] = [];
    for (const c of exp.convs) {
      const n = this.live.poisson((convRate(c, now, load, st) * secs) / c.size / exp.sampling);
      if (!n) continue;
      const [inIf, outIf] = c.ifs(now);
      const tcpFlags = convFlags(c, st);
      for (let k = 0; k < n; k++) {
        const length = Math.min(1518, Math.max(64, Math.round(c.size * this.live.between(0.85, 1.15))));
        samples.push({ kind: 'flow', samplingRate: exp.sampling, inIf, outIf, packet: { srcIp: c.src, dstIp: c.dst, srcPort: c.srcPort, dstPort: c.dstPort, protocol: c.protocol, length, tcpFlags } });
      }
    }
    if (sim && this.tickNo % 3 === 0) samples.push(...this.counterSamples(exp, sim));
    const out: Buffer[] = [];
    for (let i = 0; i < samples.length; i += 8) {
      const sequence = (this.sequences.get(exp.ip) ?? 0) + 1;
      this.sequences.set(exp.ip, sequence);
      out.push(encodeSflow(exp.ip, samples.slice(i, i + 8), { sequence, uptimeMs: (sim?.uptimeTicks ?? 0) * 10 }));
    }
    return out;
  }

  /** sFlow interface counter samples, read from the switch's simulated MIB. */
  private counterSamples(exp: ExporterDef, sim: SimulatedDevice): SflowSample[] {
    const def = this.devices.find((d) => d.ip === exp.ip);
    if (!def) return [];
    const mib = new Map(sim.entries());
    const num = (oid: string) => {
      const v = mib.get(oid);
      return (v ? numberOf(v) : null) ?? 0;
    };
    return def.ports
      .filter((p) => p.type !== 24)
      .map((p): SflowSample => {
        const i = p.ifIndex;
        const spec = sim.interfaceSpec(i);
        const admin = (spec?.admin ?? 'up') === 'up';
        return {
          kind: 'counters',
          counters: {
            ifIndex: i,
            ifType: p.type ?? 6,
            speedBps: p.speedBps,
            admin: admin ? 'up' : 'down',
            oper: admin && spec?.oper !== 'down' ? 'up' : 'down',
            inOctets: num(`${IFX.ifHCInOctets}.${i}`),
            outOctets: num(`${IFX.ifHCOutOctets}.${i}`),
            inPackets: num(`${IFX.ifHCInUcastPkts}.${i}`),
            outPackets: num(`${IFX.ifHCOutUcastPkts}.${i}`),
            inErrors: num(`${IF.ifInErrors}.${i}`),
            outErrors: num(`${IF.ifOutErrors}.${i}`),
            inDiscards: num(`${IF.ifInDiscards}.${i}`),
            outDiscards: num(`${IF.ifOutDiscards}.${i}`),
          },
        };
      });
  }

  /** Someone logging in to core-rtr-1, logging out, or NTP syncing: its syslog arrives as a trap. */
  private async sendClog(now: number): Promise<void> {
    const R1 = '10.0.0.1';
    const roll = this.live.next();
    let varbinds: Varbind[];
    if (roll < 0.3) varbinds = this.clogVarbinds(R1, now, 'NTP', NOTICE, 'PEERSYNC', 'NTP synced to peer 162.159.200.123');
    else {
      const [user, ip] = this.live.pick(USERS);
      varbinds =
        roll < 0.65
          ? this.clogVarbinds(R1, now, 'SEC_LOGIN', NOTICE, 'LOGIN_SUCCESS', `Login Success [user: ${user}] [Source: ${ip}] [localport: 22] at ${ciscoClock(now)}`)
          : this.clogVarbinds(R1, now, 'SYS', INFO, 'LOGOUT', `User ${user} has exited tty session 2(${ip})`);
    }
    await this.receive(R1, 50162, this.trapBuf(R1, now, CLOG_TRAP, varbinds), now);
  }

  // ---------------------------------------------------------------- flows

  /** What each exporter saw over [from, to), as collector batches (bytes and packets already scaled up from samples). */
  private flowBatches(from: number, to: number, rnd: Random): FlowBatch[] {
    const secs = (to - from) / 1000;
    if (secs <= 0) return [];
    const mid = (from + to) / 2;
    const load = this.load(mid);
    const st = this.shop.stripeTimeouts(mid);
    return this.exporters.map((exp) => {
      const records: FlowRecord[] = [];
      let samples = 0;
      for (const c of exp.convs) {
        const rate = convRate(c, mid, load, st);
        const [inIf, outIf] = c.ifs(mid);
        const base = { srcIp: c.src, dstIp: c.dst, srcPort: c.srcPort, dstPort: c.dstPort, protocol: c.protocol, tcpFlags: convFlags(c, st), inIf, outIf };
        if (exp.kind === 'sflow') {
          const n = rnd.poisson((rate * secs) / c.size / exp.sampling);
          if (!n) continue;
          samples += n;
          records.push({ ...base, bytes: n * exp.sampling * c.size, packets: n * exp.sampling, flows: n });
        } else {
          const bytes = Math.round(rate * secs * Math.max(0.5, 1 + 0.05 * rnd.gauss()));
          if (bytes < 1) continue;
          records.push({ ...base, bytes, packets: Math.max(1, Math.round(bytes / c.size)), flows: Math.max(1, Math.round(secs / 10)) });
        }
      }
      return {
        exporter: exp.ip,
        format: exp.format,
        records,
        sampling: exp.sampling,
        receivedAt: mid,
        datagrams: exp.kind === 'sflow' ? Math.ceil(samples / 8) : Math.ceil(records.length / 30),
        interfaceNames: this.ifNames.get(exp.ip),
      };
    });
  }

  // ---------------------------------------------------------------- backfill

  private async backfill(): Promise<void> {
    const steps: [string, () => Promise<void>][] = [
      ['traps', () => this.backfillTraps()],
      ['path tests', () => this.backfillPaths()],
      ['SNMP history', () => this.backfillSnmp()],
      ['minute flows', () => this.backfillMinuteFlows()],
      ['hourly flows', () => this.backfillHourlyFlows()],
      ['metric rollups', () => this.computeRollups()],
    ];
    // A poll times itself, so one that runs while the backfill keeps the event loop busy records the
    // backfill as a slow device. Answering devices wait for it; their missed polls come from the model.
    const held = await this.holdPolls();
    try {
      for (const [what, run] of steps) {
        if (this.stopped) return;
        const started = Date.now();
        try {
          await run();
          this.kit.log(`network: ${what} backfilled in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        } catch (err) {
          this.kit.log(`network: backfilling ${what} failed: ${errorMessage(err)}`);
        }
        // link traps poke their devices for an immediate poll
        if (what === 'traps') await this.holdPolls(held);
      }
    } finally {
      if (!this.stopped) await this.releasePolls(held).catch((err: unknown) => this.kit.log(`network: resuming SNMP polls failed: ${errorMessage(err)}`));
    }
  }

  private async holdPolls(ids?: string[]): Promise<string[]> {
    if (ids && !ids.length) return ids;
    const where = ids ? inArray(networkDevices.id, ids) : and(eq(networkDevices.enabled, true), ne(networkDevices.status, 'down'));
    const rows = await this.ctx.db.update(networkDevices).set({ nextPollAt: new Date(Date.now() + HOUR) }).where(where).returning({ id: networkDevices.id });
    return rows.map((r) => r.id);
  }

  private async releasePolls(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const names = new Set(this.devices.filter((d) => ids.includes(this.ids.get(d.name) ?? '')).map((d) => d.name));
    const grid: number[] = [];
    for (let t = this.warmAt + POLL_MS; t < Date.now(); t += POLL_MS) grid.push(t);
    await this.backfillSnmp(grid, names);
    // spread over the interval, the way devices added at different times would be, starting a slot
    // out so that no poll races the end of the backfill
    const now = Date.now();
    await Promise.all(
      ids.map((id, i) => this.ctx.db.update(networkDevices).set({ nextPollAt: new Date(now + Math.round(((i + 1) * POLL_MS) / ids.length)) }).where(eq(networkDevices.id, id))),
    );
  }

  private ticksAt(ip: string, at: number): number {
    return Math.max(0, Math.round((at - (this.bootAt.get(ip) ?? at - DAY)) / 10));
  }

  private trapBuf(ip: string, at: number, trapOid: string, varbinds: Varbind[] = []): Buffer {
    return encodeMessage({
      version: SNMP_VERSION.v2c,
      community: TRAP_COMMUNITY,
      pdu: {
        type: PDU.trapV2,
        requestId: this.live.int(1, 0x7fffffff),
        errorStatus: 0,
        errorIndex: 0,
        varbinds: [{ oid: SYSTEM.sysUpTime, value: V.ticks(this.ticksAt(ip, at)) }, { oid: TRAP.snmpTrapOID, value: V.oid(trapOid) }, ...varbinds],
      },
    });
  }

  private clogVarbinds(ip: string, at: number, facility: string, severity: number, name: string, text: string): Varbind[] {
    const i = ++this.clogIndex;
    return [
      { oid: `${CLOG_ENTRY}.2.${i}`, value: V.str(facility) },
      { oid: `${CLOG_ENTRY}.3.${i}`, value: V.int(severity) },
      { oid: `${CLOG_ENTRY}.4.${i}`, value: V.str(name) },
      { oid: `${CLOG_ENTRY}.5.${i}`, value: V.str(text) },
      { oid: `${CLOG_ENTRY}.6.${i}`, value: V.ticks(this.ticksAt(ip, at)) },
    ];
  }

  /** The last day's traps: logins and NTP syncs on core-rtr-1, and every event of the story. */
  private storyTraps(): Trap[] {
    const { T } = this;
    const rnd = new Random(seeded(105));
    const out: Trap[] = [];
    const add = (ip: string, at: number, oid: string, varbinds: Varbind[] = []) => out.push({ at, ip, buf: this.trapBuf(ip, at, oid, varbinds) });
    const R1 = '10.0.0.1';
    const clog = (at: number, facility: string, severity: number, name: string, text: string) => add(R1, at, CLOG_TRAP, this.clogVarbinds(R1, at, facility, severity, name, text));
    const session = (at: number, user: string, ip: string, minutes: number) => {
      const cipher = "using crypto cipher 'aes256-gcm', hmac 'hmac-sha2-256' Succeeded";
      clog(at, 'SSH', NOTICE, 'SSH2_SESSION', `SSH2 Session request from ${ip} (tty = 0) ${cipher}`);
      clog(at + 1000, 'SSH', NOTICE, 'SSH2_USERAUTH', `User '${user}' authentication for SSH2 Session from ${ip} (tty = 0) ${cipher}`);
      clog(at + 2000, 'SEC_LOGIN', NOTICE, 'LOGIN_SUCCESS', `Login Success [user: ${user}] [Source: ${ip}] [localport: 22] at ${ciscoClock(at + 2000)}`);
      clog(at + minutes * MINUTE, 'SYS', INFO, 'LOGOUT', `User ${user} has exited tty session 2(${ip})`);
    };
    for (let t = T.start - DAY + rnd.int(0, 18) * MINUTE; t < this.T0 - 20 * MINUTE; t += rnd.int(18, 34) * MINUTE) {
      if (Math.abs(t - T.config) < 30 * MINUTE) continue;
      if (rnd.chance(0.3)) clog(t, 'NTP', NOTICE, 'PEERSYNC', 'NTP synced to peer 162.159.200.123');
      else {
        const [user, ip] = rnd.pick(USERS);
        session(t, user, ip, rnd.int(2, 14));
      }
    }

    // Ada changes core-rtr-1's configuration
    session(T.config - 8 * MINUTE, 'ada', '10.0.20.31', 12);
    clog(T.config, 'SYS', NOTICE, 'CONFIG_I', 'Configured from console by ada on vty0 (10.0.20.31)');
    const event = 1043;
    add(R1, T.config + 400, CCM_TRAP, [
      { oid: `${CCM_ENTRY}.3.${event}`, value: V.int(1) },
      { oid: `${CCM_ENTRY}.4.${event}`, value: V.int(2) },
      { oid: `${CCM_ENTRY}.5.${event}`, value: V.int(3) },
    ]);

    // a transceiver swapped on dist-sw-1
    add('10.0.0.11', T.inventory, ENT_CONFIG_CHANGE, [{ oid: ENT_LAST_CHANGE, value: V.ticks(this.ticksAt('10.0.0.11', T.inventory)) }]);

    // Transit B's BGP session on core-rtr-2 drops for three minutes
    const peer = '203.0.113.129';
    const bgp = (at: number, oid: string, state: number) =>
      add('10.0.0.2', at, oid, [
        { oid: `${BGP_PEER}.7.${peer}`, value: V.ip(peer) },
        { oid: `${BGP_PEER}.14.${peer}`, value: V.bytes(Buffer.from([4, 0])) },
        { oid: `${BGP_PEER}.2.${peer}`, value: V.int(state) },
      ]);
    bgp(T.bgpDown, BGP_BACKWARD, 1);
    bgp(T.bgpUp, BGP_ESTABLISHED, 6);

    // the OSPF adjacency to iad2-edge-1 goes down and DR traffic moves to iad2-edge-2
    const ospf = (at: number, nbr: string, rtrId: string, state: number) =>
      add('10.0.0.2', at, OSPF_NBR_CHANGE, [
        { oid: OSPF_ROUTER_ID, value: V.ip('10.255.0.2') },
        { oid: `${OSPF_NBR}.1.${nbr}.0`, value: V.ip(nbr) },
        { oid: `${OSPF_NBR}.2.${nbr}.0`, value: V.int(0) },
        { oid: `${OSPF_NBR}.3.${nbr}.0`, value: V.ip(rtrId) },
        { oid: `${OSPF_NBR}.6.${nbr}.0`, value: V.int(state) },
      ]);
    ospf(T.dr - 40_000, '10.200.0.1', '10.255.20.1', 1);
    ospf(T.dr, '10.200.0.5', '10.255.20.5', 8);

    // tor-c1's lab uplink flaps twice; tor-b1 loses its second uplink
    const link = (ip: string, at: number, ifIndex: number, name: string, up: boolean) =>
      add(ip, at, up ? TRAP.linkUp : TRAP.linkDown, [
        { oid: `${IF.ifIndex}.${ifIndex}`, value: V.int(ifIndex) },
        { oid: `${IF.ifAdminStatus}.${ifIndex}`, value: V.int(1) },
        { oid: `${IF.ifOperStatus}.${ifIndex}`, value: V.int(up ? 1 : 2) },
        { oid: `${IFX.ifName}.${ifIndex}`, value: V.str(name) },
      ]);
    for (const [from, to] of T.flaps) {
      link('10.0.0.23', from, 3, 'Ethernet3', false);
      link('10.0.0.23', to, 3, 'Ethernet3', true);
    }
    link('10.0.0.22', T.rackB, 50001, 'Ethernet50/1', false);

    add('10.0.0.5', T.haFailover, FG_HA_SWITCH, [{ oid: FG_SERIAL, value: V.str('FG6H0ETB21900417') }]);
    // someone polls the new top-of-rack switch with the wrong community
    add('10.0.0.24', T.authFail, TRAP.authenticationFailure);
    return out.sort((a, b) => a.at - b.at);
  }

  private async backfillTraps(): Promise<void> {
    const receiver = new TrapReceiver(this.ctx);
    let n = 0;
    for (const trap of this.storyTraps()) {
      if (this.stopped) break;
      await receiver.handle(trap.buf, trap.ip, undefined, trap.at);
      if (++n % 100 === 0) await receiver.flush();
    }
    await receiver.flush();
  }

  /** A day of runs for each path test, recorded like the runner does (paths.ts recordRun). */
  private async backfillPaths(): Promise<void> {
    const { ctx, T } = this;
    const enricher = networkEnricher(ctx);
    await enricher.ensure(5 * MINUTE);
    const rnd = new Random(seeded(109));
    const route = (hops: PathHop[]) => hops.map((h) => h.ip ?? '*').join(' → ');
    for (const test of this.paths) {
      if (this.stopped) return;
      const interval = test.intervalSeconds * 1000;
      const tags = { ...test.tags, path_test: test.name, target: test.target };
      const base = {
        kind: 'infrastructure' as const,
        service: test.tags.service ?? null,
        source: 'network-path',
        url: `/network/paths/${test.id}`,
        aggregationKey: `network:path:${test.id}`,
        meta: { pathTestId: test.id },
        tags: { source: 'network-path', path_test: test.name },
      };
      const runs: (typeof networkPathRuns.$inferInsert)[] = [];
      const samples: MetricSampleInput[] = [];
      const lastByHash = new Map<string, PathHop[]>();
      let pathHash: string | null = null;
      let failures = 0;
      let prev: { reached: boolean; hash: string | null } | null = null;
      let lastChangeAt: number | null = null;
      let last: { t: number; reached: boolean; latencyMs: number | null; lossPct: number; path: PathHop[] } | null = null;
      const first = this.T0 - Math.floor(DAY / interval) * interval;
      for (let t = first; t < this.T0; t += interval) {
        const result = simTrace(T, test.target, t, test.maxHops, this.shop.stripeTimeouts(t), rnd);
        if (!result) break;
        const hops = result.hops.map((h) => toHop(enricher, h));
        const idx = result.targetIp ? hops.findIndex((h) => h.ip === result.targetIp) : -1;
        const reached = idx >= 0;
        const path = reached ? hops.slice(0, idx + 1) : hops;
        const final = reached ? path[path.length - 1]! : null;
        const latencyMs = final?.rttMs ?? null;
        const lossPct = final ? final.lossPct : 100;
        const hash = pathHashOf(path);
        let changed = false;
        let before: PathHop[] | null = null;
        if (reached && hash) {
          if (!pathHash) pathHash = hash;
          else if (hash !== pathHash && prev?.reached && prev.hash === hash) {
            before = lastByHash.get(pathHash) ?? null;
            changed = true;
            pathHash = hash;
            lastChangeAt = t;
          }
        }
        if (hash) lastByHash.set(hash, path);
        const wasFailing = failures;
        failures = reached ? 0 : failures + 1;
        runs.push({ testId: test.id, ts: new Date(t), reached, latencyMs, lossPct, hopCount: path.length, hops: path, pathHash: hash, changed, error: null });
        samples.push(
          { name: 'network.path.reachable', kind: 'gauge', timestamp: t, value: reached ? 1 : 0, tags },
          { name: 'network.path.hops', kind: 'gauge', timestamp: t, value: path.length, tags },
          { name: 'network.path.loss', kind: 'gauge', timestamp: t, value: lossPct, tags, unit: 'percent' },
        );
        if (latencyMs !== null) samples.push({ name: 'network.path.latency', kind: 'gauge', timestamp: t, value: latencyMs, tags, unit: 'millisecond' });
        if (changed) {
          await writeChangeEvent(ctx, {
            ...base,
            ts: t,
            title: `Path to ${test.target} changed (${test.name})`,
            text: `Before: ${before ? route(before) : '(no longer recorded)'}\nAfter: ${route(path)}`,
            alertType: 'warning',
          });
        }
        if (!reached && failures === PATH_UNREACHABLE_AFTER) {
          await writeChangeEvent(ctx, { ...base, ts: t, title: `${test.target} is unreachable (${test.name})`, text: hops.map((h) => `${h.ttl} ${h.ip ?? '*'}`).join('\n'), alertType: 'error' });
        } else if (reached && wasFailing >= PATH_UNREACHABLE_AFTER) {
          await writeChangeEvent(ctx, { ...base, ts: t, title: `${test.target} is reachable again (${test.name})`, alertType: 'success' });
        }
        prev = { reached, hash };
        last = { t, reached, latencyMs, lossPct, path };
      }
      for (let i = 0; i < runs.length; i += 500) await ctx.db.insert(networkPathRuns).values(runs.slice(i, i + 500));
      await ingestMetrics(ctx, samples, { maxPastMs: 2 * DAY });
      if (last) {
        await ctx.db
          .update(networkPathTests)
          .set({
            status: last.reached ? 'reachable' : 'unreachable',
            failures,
            lastRunAt: new Date(last.t),
            nextRunAt: new Date(last.t + interval),
            lastLatencyMs: last.latencyMs,
            lastLossPct: last.lossPct,
            lastHopCount: last.path.length,
            lastHops: last.path,
            pathHash,
            lastChangeAt: lastChangeAt === null ? null : new Date(lastChangeAt),
            lastError: last.reached ? null : `${test.target} did not answer within ${test.maxHops} hops`,
            createdAt: new Date(first - MINUTE),
            updatedAt: new Date(last.t),
          })
          .where(eq(networkPathTests.id, test.id));
      }
      await runPathTest(ctx, test.id);
    }
  }

  /** The last day of SNMP metrics for every series the first polls created (or `only` those devices at `at`). */
  private async backfillSnmp(at?: number[], only?: Set<string>): Promise<void> {
    const { ctx, T } = this;
    const rnd = new Random(seeded(106));
    const series = await ctx.db.select({ name: metricSeries.name, tags: metricSeries.tags, host: metricSeries.host }).from(metricSeries).where(like(metricSeries.name, 'snmp.%'));

    const groups = new Map<string, SnmpGroup>();
    for (const s of series) {
      const tags = (s.tags ?? {}) as Record<string, string>;
      const def = this.devices.find((d) => d.name === tags.device);
      if (!def || def.name === 'lab-fw-1' || (only && !only.has(def.name))) continue;
      const ifIndex = tags.if_index ? Number(tags.if_index) : null;
      const port = ifIndex === null ? undefined : def.ports.find((p) => p.ifIndex === ifIndex);
      if (ifIndex !== null && !port) continue;
      const key = `${def.name}|${ifIndex ?? ''}`;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { def, port, series: [] }));
      group.series.push({ name: s.name, tags, host: s.host });
    }

    // every 15 minutes for the older part of the day, then every 5, then every minute
    const grid: number[] = at ? [...at] : [];
    const span = (from: number, to: number, step: number) => {
      for (let t = Math.ceil(from / step) * step; t < to; t += step) if (Math.abs(t - this.warmAt) > 30_000) grid.push(t);
    };
    if (!at) {
      span(T.start - DAY, T.start - 6 * HOUR, 15 * MINUTE);
      span(T.start - 6 * HOUR, T.start - HOUR, 5 * MINUTE);
      span(T.start - HOUR, this.T0 - 30_000, MINUTE);
    }
    const flapGrid = at ? grid : [...grid, ...T.flaps.flatMap(([from, to]) => [from + 30_000, to + 30_000])].sort((a, b) => a - b);

    const samples: MetricSampleInput[] = [];
    const flush = async () => {
      if (samples.length) await ingestMetrics(ctx, samples.splice(0), { maxPastMs: 2 * DAY });
    };
    for (const group of groups.values()) {
      if (this.stopped) return;
      const times = group.def.name === 'tor-c1' ? flapGrid : grid;
      const boot = this.bootAt.get(group.def.ip) ?? T.start - 30 * DAY;
      const ms = this.pollModel.get(group.def.name) ?? 40;
      for (const t of times) {
        const load = this.load(t);
        const down = group.def.name === 'office-sw-1' && t >= T.officeDown;
        for (const s of group.series) {
          const value = down ? (s.name === 'snmp.device.reachable' ? 0 : null) : this.snmpValue(s.name, group, t, load, boot, ms, rnd);
          if (value === null) continue;
          samples.push({ name: s.name, kind: 'gauge', timestamp: t, value, tags: s.tags, host: s.host ?? undefined, unit: SNMP_UNITS[s.name] });
        }
      }
      if (samples.length >= 20_000) await flush();
    }
    await flush();
  }

  private snmpValue(name: string, group: SnmpGroup, t: number, load: number, boot: number, pollMs: number, rnd: Random): number | null {
    const { def, port } = group;
    switch (name) {
      case 'snmp.device.reachable':
        return 1;
      case 'snmp.device.poll_duration':
        // live polls now and then wait for the rest of the demo, which shares their event loop
        return Math.round(pollMs * rnd.between(0.75, 1.3) * (rnd.chance(0.15) ? rnd.between(1.5, 2.6) : 1));
      case 'snmp.device.interfaces_down':
        return def.ports.filter((p) => (p.admin ?? 'up') === 'up' && !isUp(p, t)).length;
      case 'snmp.device.uptime':
        return Math.round((t - boot) / 1000);
      case 'snmp.device.cpu':
        return Math.max(0.5, cpuAt(def, load) * (1 + 0.08 * rnd.gauss()));
      case 'snmp.device.memory':
        return memAt(def, t) + 0.3 * rnd.gauss();
    }
    if (!port) return null;
    const up = isUp(port, t);
    const [inBps, outBps] = portBps(port, t, load).map((b) => Math.max(0, b * (1 + 0.04 * rnd.gauss())));
    const errors = up ? (port.errorsPerSec ?? 0) * rnd.between(0.4, 1.6) : 0;
    const discards = up ? (port.discardsPerSec ?? 0) * rnd.between(0.4, 1.6) : 0;
    const utilization = (bps: number) => (port.speedBps > 0 ? Math.min(100, (bps / port.speedBps) * 100) : null);
    switch (name) {
      case 'snmp.interface.status':
        return up ? 1 : 0;
      case 'snmp.interface.in_bps':
        return inBps!;
      case 'snmp.interface.out_bps':
        return outBps!;
      case 'snmp.interface.in_pps':
        return inBps! / 8 / AVG_PACKET_BYTES;
      case 'snmp.interface.out_pps':
        return outBps! / 8 / AVG_PACKET_BYTES;
      case 'snmp.interface.in_utilization':
        return utilization(inBps!);
      case 'snmp.interface.out_utilization':
        return utilization(outBps!);
      case 'snmp.interface.in_errors':
        return errors;
      case 'snmp.interface.out_errors':
        return errors / 3;
      case 'snmp.interface.in_discards':
        return discards;
      case 'snmp.interface.out_discards':
        return discards / 2;
    }
    return null;
  }

  /** Minute flows for the last six hours and the current one, then their hourly rollups. */
  private async backfillMinuteFlows(): Promise<void> {
    const { ctx, T } = this;
    const rnd = new Random(seeded(107));
    const agg = new FlowAggregator(ctx);
    const M0 = Math.floor(this.T0 / MINUTE) * MINUTE;
    const from = T.hour - 6 * HOUR;
    const CHUNK = 30 * MINUTE;
    for (let end = M0; end > from; ) {
      if (this.stopped) return;
      const start = Math.max(from, Math.floor((end - 1) / CHUNK) * CHUNK);
      for (let b = start; b < end; ) {
        // ten-second batches for the last hour, like live datagrams; whole minutes before
        const e = Math.min(end, b + (b >= this.T0 - HOUR ? 10_000 : MINUTE));
        for (const batch of this.flowBatches(b, e, rnd)) agg.add(batch);
        b = e;
      }
      await agg.flush({ all: true, now: Math.min(end, Date.now()) });
      end = start;
    }
    // hours the live rollup already passed are rolled up again, now with the backfilled minutes
    const marker = await rollupMarker(ctx);
    for (let h = from; h < Math.max(T.hour, marker ?? T.hour); h += HOUR) {
      if (this.stopped) return;
      await rollupHour(ctx, h);
    }
  }

  /** Hourly flows for the week before the minute flows. */
  private async backfillHourlyFlows(): Promise<void> {
    const { ctx, T } = this;
    const rnd = new Random(seeded(108));
    const enricher = networkEnricher(ctx);
    await enricher.ensure(5 * MINUTE);
    const cache = new Map<string, ReturnType<Enricher['lookup']>>();
    const lookup = (ip: string) => {
      let info = cache.get(ip);
      if (!info) cache.set(ip, (info = enricher.lookup(ip)));
      return info;
    };
    type FlowRow = typeof networkFlowsHourly.$inferInsert & { bytes: number; packets: number; flows: number; tcpFlags: number };
    type IfRow = typeof networkFlowInterfacesHourly.$inferInsert & { bytes: number; packets: number; flows: number };
    let flowRows: FlowRow[] = [];
    let ifRows: IfRow[] = [];
    const write = async () => {
      for (let i = 0; i < flowRows.length; i += 1000) await ctx.db.insert(networkFlowsHourly).values(flowRows.slice(i, i + 1000));
      for (let i = 0; i < ifRows.length; i += 1000) await ctx.db.insert(networkFlowInterfacesHourly).values(ifRows.slice(i, i + 1000));
      flowRows = [];
      ifRows = [];
    };
    const firstHour = T.hour - 7 * DAY;
    for (let h = firstHour; h < T.hour - 6 * HOUR; h += HOUR) {
      if (this.stopped) return;
      const mid = h + HOUR / 2;
      const load = this.load(mid);
      const st = this.shop.stripeTimeouts(mid);
      for (const exp of this.exporters) {
        const flows = new Map<string, FlowRow>();
        const ifs = new Map<string, IfRow>();
        for (const c of exp.convs) {
          const rate = convRate(c, mid, load, st);
          let bytes: number;
          let packets: number;
          let count: number;
          if (exp.kind === 'sflow') {
            const n = rnd.poisson((rate * 3600) / c.size / exp.sampling);
            if (!n) continue;
            bytes = n * exp.sampling * c.size;
            packets = n * exp.sampling;
            count = n;
          } else {
            bytes = Math.round(rate * 3600 * Math.max(0.5, 1 + 0.03 * rnd.gauss()));
            if (bytes < 1) continue;
            packets = Math.max(1, Math.round(bytes / c.size));
            count = 360;
          }
          const tcpFlags = convFlags(c, st);
          const port = servicePort(c.protocol, c.srcPort, c.dstPort);
          const key = `${c.src}|${c.dst}|${c.protocol}|${port}`;
          const row = flows.get(key);
          if (row) {
            row.bytes += bytes;
            row.packets += packets;
            row.flows += count;
            row.tcpFlags |= tcpFlags;
          } else {
            const src = lookup(c.src);
            const dst = lookup(c.dst);
            flows.set(key, {
              ts: new Date(h),
              exporter: exp.ip,
              srcIp: c.src,
              dstIp: c.dst,
              protocol: c.protocol,
              port,
              srcName: src.name,
              srcKind: src.kind,
              srcService: src.service,
              dstName: dst.name,
              dstKind: dst.kind,
              dstService: dst.service,
              bytes,
              packets,
              flows: count,
              tcpFlags,
            });
          }
          const [inIf, outIf] = c.ifs(mid);
          for (const [ifIndex, direction] of [
            [inIf, 'in'],
            [outIf, 'out'],
          ] as const) {
            const k = `${ifIndex}|${direction}`;
            const r = ifs.get(k);
            if (r) {
              r.bytes += bytes;
              r.packets += packets;
              r.flows += count;
            } else ifs.set(k, { ts: new Date(h), exporter: exp.ip, ifIndex, direction, bytes, packets, flows: count });
          }
        }
        flowRows.push(...flows.values());
        ifRows.push(...ifs.values());
      }
      if (flowRows.length >= 5000) await write();
    }
    await write();
    await ctx.db.update(networkExporters).set({ firstSeenAt: new Date(firstHour) });
  }

  private async computeRollups(): Promise<void> {
    for (let i = 0; i < 50 && !this.stopped; i++) {
      const { windows } = await computeMetricRollups(this.ctx, { maxWindows: 100_000 });
      if (!windows) return;
    }
  }
}
