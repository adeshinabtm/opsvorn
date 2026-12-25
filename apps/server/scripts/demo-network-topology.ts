// The world of the network demo (scripts/demo-network.ts): Acme's data center in use1-dc1 (two
// core routers, an edge firewall, a distribution switch and four top-of-rack switches), the office
// switch at HQ and a lab firewall; what every port carries; the conversations the three flow
// exporters see; the traceroutes of the path tests; and when each part of the story happens.
import type { SimDeviceSpec, SimInterfaceSpec } from '../src/telemetry/network/agent';
import type { RawHop, TracerouteResult } from '../src/telemetry/network/traceroute';
import { HOUR, MINUTE, Random, seeded, type Shop } from './demo-shop';

export const COMMUNITY = 'acme-ro';
export const TRAP_COMMUNITY = 'acme-traps';
export const CONTACT = 'netops@acme.example';
/** The storefront's public address (NATed by fw-edge-1 to the frontend pods). */
export const VIP = '192.0.2.200';
export const STRIPE_IP = '198.51.100.17';
const G = 1e9;

// ---------------------------------------------------------------- timeline

export interface Times {
  /** Story start: the Stripe outage began 34 minutes before it. */
  start: number;
  /** Hourly flow rows are complete before this hour; minute rows cover the rest. */
  hour: number;
  /** tor-c1 Ethernet3 (the lab uplink) went down and came back, twice. */
  flaps: [number, number][];
  haFailover: number;
  bgpDown: number;
  bgpUp: number;
  inventory: number;
  config: number;
  /** tor-b1 lost its second uplink: all of rack B now goes through dist-sw-1. */
  rackB: number;
  /** OSPF to iad2-edge-1 went down; DR traffic moved to iad2-edge-2. */
  dr: number;
  officeDown: number;
  authFail: number;
}

export function timesOf(S: number): Times {
  const m = MINUTE;
  const flap1 = S - 14 * HOUR - 22 * m;
  const flap2 = S - 7 * HOUR - 5 * m;
  return {
    start: S,
    hour: Math.floor((S - 5 * m) / HOUR) * HOUR,
    flaps: [
      [flap1, flap1 + 3 * m + 12_000],
      [flap2, flap2 + 9 * m + 40_000],
    ],
    haFailover: S - 11 * HOUR,
    bgpDown: S - 5 * HOUR - 41 * m,
    bgpUp: S - 5 * HOUR - 38 * m,
    inventory: S - 4 * HOUR - 50 * m,
    config: S - 3 * HOUR - 12 * m,
    rackB: S - 2 * HOUR - 14 * m,
    dr: S - 2 * HOUR - 6 * m,
    officeDown: S - 52 * m,
    authFail: S - 37 * m,
  };
}

/** Share of rack B's traffic on tor-b1's first uplink (the second one carried 40% until it failed). */
export const rackBShare = (T: Times, t: number): number => (t < T.rackB ? 0.6 : 1);

// ---------------------------------------------------------------- devices

export interface PortDef extends SimInterfaceSpec {
  /** Average traffic [in, out] in Mbit/s at normal load. */
  mbps?: [number, number];
  /** Fraction of that traffic the port carries at time t (route changes). */
  share?: (t: number) => number;
  /** When the link was down ([from, to)). */
  down?: [number, number][];
}

export interface DeviceDef {
  name: string;
  ip: string;
  role: 'router' | 'firewall' | 'distribution' | 'tor' | 'access';
  site: string;
  env: string;
  cpu: number;
  mem: number;
  descr: string;
  oid: string;
  mibs: NonNullable<SimDeviceSpec['mibs']>;
  location: string;
  uptimeDays: number;
  ports: PortDef[];
  timeoutMs?: number;
  /** On-call service paged for this device. */
  service?: 'checkout' | 'payments';
  /** Answers SNMP but is not monitored yet (the discovery finds it). */
  unmonitored?: boolean;
}

function port(ifIndex: number, name: string, alias: string, speedBps: number, mbps?: [number, number], extra: Partial<PortDef> = {}): PortDef {
  return { ifIndex, name, descr: name, alias, type: 6, speedBps, jitter: 0.08, mbps, ...extra };
}

const mgmt = (ifIndex: number, name: string, descr = name): PortDef => port(ifIndex, name, 'oob-mgmt', G, [0.4, 0.9], { descr });
const loopback = (ifIndex: number, name: string, descr = name): PortDef => ({ ifIndex, name, descr, alias: '', type: 24, speedBps: 0 });

export const isUp = (p: PortDef, t: number): boolean => (p.admin ?? 'up') === 'up' && p.oper !== 'down' && !(p.down ?? []).some(([a, b]) => t >= a && t < b);

/** What a port carries at time t, in bit/s ([in, out]). */
export function portBps(p: PortDef, t: number, load: number): [number, number] {
  if (!p.mbps || !isUp(p, t)) return [0, 0];
  const k = 1e6 * (p.share ? p.share(t) : 1) * load;
  return [p.mbps[0] * k, p.mbps[1] * k];
}

export const cpuAt = (d: DeviceDef, load: number): number => d.cpu * (0.8 + 0.2 * load);
export const memAt = (d: DeviceDef, t: number): number => d.mem + 1.2 * Math.sin((2 * Math.PI * t) / (7 * HOUR));

export function simSpec(d: DeviceDef, t: number, load: number, uptimeSeconds: number, counterStart: number): SimDeviceSpec {
  return {
    sysName: d.name,
    sysDescr: d.descr,
    sysObjectId: d.oid,
    sysLocation: d.location,
    sysContact: CONTACT,
    cpuPct: cpuAt(d, load),
    memPct: memAt(d, t),
    mibs: d.mibs,
    uptimeSeconds,
    counterStart,
    interfaces: d.ports.map((p) => {
      const [inBps, outBps] = portBps(p, t, load);
      return { ...p, inBps, outBps };
    }),
  };
}

const arista = (model: string) => `Arista Networks EOS version 4.31.2F running on an Arista Networks ${model}`;
const TOR_OID = '1.3.6.1.4.1.30065.1.3011.7050.3741.48';

export function buildDevices(T: Times): DeviceDef[] {
  const drA = (t: number) => (t < T.dr ? 1 : 0.002);
  const drB = (t: number) => (t < T.dr ? 0.002 : 1);
  const shareB = (t: number) => rackBShare(T, t);
  const dc = { site: 'use1-dc1', env: 'prod' };
  const tor = (name: string, ip: string, rack: string, cpu: number, mem: number, ports: PortDef[]): DeviceDef => ({
    name,
    ip,
    role: 'tor',
    ...dc,
    cpu,
    mem,
    descr: arista('DCS-7050SX3-48YC8'),
    oid: TOR_OID,
    mibs: 'host-resources',
    location: `use1-dc1, hall 2, rack ${rack}`,
    uptimeDays: 141,
    ports: [...ports, mgmt(999001, 'Management1')],
  });
  const host = (n: number, name: string, mbps: [number, number]) => port(n, `Ethernet${n}`, name, 25 * G, mbps);
  return [
    {
      name: 'core-rtr-1',
      ip: '10.0.0.1',
      role: 'router',
      ...dc,
      service: 'checkout',
      cpu: 18,
      mem: 41,
      descr: 'Cisco IOS XE Software, Version 17.09.04a, ASR1000 Software (X86_64_LINUX_IOSD-UNIVERSALK9-M), RELEASE SOFTWARE (fc3)',
      oid: '1.3.6.1.4.1.9.1.1861',
      mibs: 'cisco',
      location: 'use1-dc1, hall 1, cage 14, rack R01',
      uptimeDays: 212,
      ports: [
        port(1, 'Te0/0/0', 'Transit A: AS64500', 10 * G, [120, 520], { descr: 'TenGigabitEthernet0/0/0' }),
        port(2, 'Te0/0/1', 'IX: Ashburn IX', 10 * G, [40, 210], { descr: 'TenGigabitEthernet0/0/1' }),
        port(3, 'Te0/0/2', 'fw-edge-1 port1', 10 * G, [730, 160], { descr: 'TenGigabitEthernet0/0/2' }),
        port(4, 'Te0/0/3', 'core-rtr-2 xe-0/1/1', 10 * G, [30, 25], { descr: 'TenGigabitEthernet0/0/3' }),
        mgmt(5, 'Gi0', 'GigabitEthernet0'),
        loopback(6, 'Lo0', 'Loopback0'),
      ],
    },
    {
      name: 'core-rtr-2',
      ip: '10.0.0.2',
      role: 'router',
      ...dc,
      cpu: 9,
      mem: 37,
      descr: 'Juniper Networks, Inc. mx204 internet router, kernel JUNOS 23.2R1.14, Build date: 2023-06-21 05:35:10 UTC Copyright (c) 1996-2023 Juniper Networks, Inc.',
      oid: '1.3.6.1.4.1.2636.1.1.1.4.137',
      mibs: 'juniper',
      location: 'use1-dc1, hall 1, cage 14, rack R02',
      uptimeDays: 187,
      ports: [
        port(513, 'xe-0/1/0', 'Transit B: AS64501', 10 * G, [60, 260]),
        port(514, 'xe-0/1/1', 'core-rtr-1 Te0/0/3', 10 * G, [25, 30]),
        port(515, 'et-0/0/0', 'DR: iad2-edge-1', 100 * G, [1.5, 72], { share: drA }),
        port(518, 'et-0/0/1', 'DR: iad2-edge-2', 100 * G, [1.5, 72], { share: drB }),
        port(516, 'xe-0/1/2', 'fw-edge-1 port4', 10 * G, [260, 60]),
        port(517, 'xe-0/1/3', 'dist-sw-1 Ethernet50/1', 10 * G, [72, 1.5]),
        mgmt(1, 'fxp0'),
        loopback(16, 'lo0'),
      ],
    },
    {
      name: 'fw-edge-1',
      ip: '10.0.0.5',
      role: 'firewall',
      ...dc,
      service: 'payments',
      cpu: 23,
      mem: 52,
      descr: 'FortiGate-600E v7.2.8,build1639,240313 (GA.M)',
      oid: '1.3.6.1.4.1.12356.101.1.6004',
      mibs: 'fortinet',
      location: 'use1-dc1, hall 1, cage 14, rack R01',
      uptimeDays: 63,
      ports: [
        port(1, 'port1', 'outside: core-rtr-1 Te0/0/2', 10 * G, [160, 730]),
        port(2, 'port2', 'inside: dist-sw-1 Ethernet49/1', 10 * G, [990, 220]),
        port(3, 'port3', 'dmz', G, [8, 12]),
        port(4, 'port4', 'outside-b: core-rtr-2 xe-0/1/2', 10 * G, [60, 260]),
        mgmt(5, 'mgmt'),
      ],
    },
    {
      name: 'dist-sw-1',
      ip: '10.0.0.11',
      role: 'distribution',
      ...dc,
      cpu: 14,
      mem: 46,
      descr: arista('DCS-7280CR3-32P4'),
      oid: '1.3.6.1.4.1.30065.1.3011.7280.2715.48',
      mibs: 'host-resources',
      location: 'use1-dc1, hall 2, rack D00',
      uptimeDays: 141,
      ports: [
        port(1, 'Ethernet1', 'tor-a1 Ethernet49/1', 100 * G, [610, 260]),
        port(2, 'Ethernet2', 'tor-b1 Ethernet49/1', 100 * G, [520, 230], { share: shareB }),
        port(3, 'Ethernet3', 'tor-c1 Ethernet49/1', 100 * G, [330, 130]),
        port(4, 'Ethernet4', 'tor-d1 Ethernet49/1', 100 * G, [0.2, 0.3]),
        port(49001, 'Ethernet49/1', 'fw-edge-1 port2', 100 * G, [220, 990]),
        port(50001, 'Ethernet50/1', 'core-rtr-2 xe-0/1/3', 100 * G, [1.5, 72]),
        port(51001, 'Ethernet51/1', 'spare', 100 * G, undefined, { admin: 'down', oper: 'down' }),
        mgmt(999001, 'Management1'),
      ],
    },
    tor('tor-a1', '10.0.0.21', 'A01', 12, 39, [
      host(1, 'k8s-node-a1', [240, 110]),
      host(2, 'k8s-node-a2', [210, 95]),
      host(3, 'pg-primary-1', [160, 45]),
      host(4, 'kafka-1', [60, 30]),
      port(49001, 'Ethernet49/1', 'uplink: dist-sw-1 Ethernet1', 100 * G, [260, 610]),
    ]),
    tor('tor-b1', '10.0.0.22', 'B01', 11, 37, [
      host(1, 'k8s-node-b1', [230, 100]),
      host(2, 'k8s-node-b2', [190, 85]),
      host(3, 'pg-replica-1', [12, 60]),
      host(4, 'redis-1', [110, 40]),
      port(49001, 'Ethernet49/1', 'uplink: dist-sw-1 Ethernet2', 100 * G, [230, 520], { share: shareB }),
      port(50001, 'Ethernet50/1', 'uplink-2: dist-sw-2 Ethernet2', 100 * G, [230, 520], { share: () => 0.4, down: [[T.rackB, Infinity]] }),
    ]),
    tor('tor-c1', '10.0.0.23', 'C01', 10, 38, [
      host(1, 'k8s-node-c1', [180, 80]),
      host(2, 'es-search-1', [150, 50]),
      port(3, 'Ethernet3', 'lab uplink: lab-fw-1 ethernet1/2', G, [310, 680], { errorsPerSec: 0.6, discardsPerSec: 0.2, down: T.flaps }),
      port(4, 'Ethernet4', 'reserved: es-search-2', 25 * G, undefined, { oper: 'down' }),
      port(49001, 'Ethernet49/1', 'uplink: dist-sw-1 Ethernet3', 100 * G, [130, 330]),
    ]),
    {
      ...tor('tor-d1', '10.0.0.24', 'D01', 4, 22, [
        port(1, 'Ethernet1', '', 25 * G, undefined, { oper: 'down' }),
        port(2, 'Ethernet2', '', 25 * G, undefined, { oper: 'down' }),
        port(3, 'Ethernet3', '', 25 * G, undefined, { oper: 'down' }),
        port(4, 'Ethernet4', '', 25 * G, undefined, { oper: 'down' }),
        port(49001, 'Ethernet49/1', 'uplink: dist-sw-1 Ethernet4', 100 * G, [0.3, 0.2]),
      ]),
      uptimeDays: 2,
      unmonitored: true,
    },
    {
      name: 'office-sw-1',
      ip: '10.0.20.2',
      role: 'access',
      site: 'office-hq',
      env: 'corp',
      cpu: 7,
      mem: 44,
      descr: 'Cisco IOS Software [Cupertino], Catalyst L3 Switch Software (CAT9K_IOSXE), Version 17.9.4a, RELEASE SOFTWARE (fc3)',
      oid: '1.3.6.1.4.1.9.1.2697',
      mibs: 'cisco',
      location: 'HQ, 3rd floor IDF',
      uptimeDays: 33,
      timeoutMs: 1500,
      ports: [
        port(9, 'Gi1/0/1', 'desk-row-a', G, [12, 40], { descr: 'GigabitEthernet1/0/1' }),
        port(10, 'Gi1/0/2', 'desk-row-b', G, [9, 31], { descr: 'GigabitEthernet1/0/2' }),
        port(11, 'Gi1/0/3', 'printers', G, [0.2, 0.5], { descr: 'GigabitEthernet1/0/3' }),
        port(57, 'Te1/1/1', 'uplink: office-gw', 10 * G, [72, 22], { descr: 'TenGigabitEthernet1/1/1' }),
        port(70, 'Vl20', 'users', G, [1, 2], { descr: 'Vlan20', type: 53 }),
      ],
    },
    {
      name: 'lab-fw-1',
      ip: '10.0.30.1',
      role: 'firewall',
      site: 'lab',
      env: 'lab',
      cpu: 6,
      mem: 31,
      descr: 'Palo Alto Networks PA-440 series firewall',
      oid: '1.3.6.1.4.1.25461.2.3.38',
      mibs: 'host-resources',
      location: 'lab, bench 2',
      uptimeDays: 59,
      ports: [port(1, 'ethernet1/1', 'untrust', G, [290, 660]), port(2, 'ethernet1/2', 'trust', G, [680, 310]), mgmt(3, 'mgmt')],
    },
  ];
}

// ---------------------------------------------------------------- conversations

export interface Conv {
  src: string;
  dst: string;
  srcPort: number;
  dstPort: number;
  protocol: number;
  /** Average Mbit/s at normal load. */
  mbps: number;
  /** Average packet size (bytes). */
  size: number;
  flags: number;
  /** [input, output] interface on the exporter at time t. */
  ifs: (t: number) => [number, number];
  scale?: (t: number) => number;
  /** Requests to Stripe grow with retries during the outage; responses shrink. */
  stripe?: 'request' | 'response';
}

interface Biflow {
  client: string;
  server: string;
  clientPort: number;
  serverPort: number;
  protocol?: number;
  /** [request, response] Mbit/s. */
  mbps: [number, number];
  /** [request, response] average packet sizes. */
  sizes?: [number, number];
  flags?: number;
  /** [input, output] interfaces of the request direction. */
  ifs: (t: number) => [number, number];
  scale?: (t: number) => number;
  stripe?: boolean;
}

function biflow(out: Conv[], f: Biflow): void {
  const protocol = f.protocol ?? 6;
  const [reqSize, resSize] = f.sizes ?? [480, 1250];
  const flags = f.flags ?? (protocol === 6 ? 0x18 : 0);
  out.push({ src: f.client, dst: f.server, srcPort: f.clientPort, dstPort: f.serverPort, protocol, mbps: f.mbps[0], size: reqSize, flags, ifs: f.ifs, scale: f.scale, stripe: f.stripe ? 'request' : undefined });
  out.push({
    src: f.server,
    dst: f.client,
    srcPort: f.serverPort,
    dstPort: f.clientPort,
    protocol,
    mbps: f.mbps[1],
    size: resSize,
    flags,
    ifs: (t) => {
      const [a, b] = f.ifs(t);
      return [b, a];
    },
    scale: f.scale,
    stripe: f.stripe ? 'response' : undefined,
  });
}

/** Bytes per second of a conversation at time t (`stripe`: the share of Stripe calls timing out). */
export function convRate(c: Conv, t: number, load: number, stripe: number): number {
  let r = ((c.mbps * 1e6) / 8) * load * (c.scale ? c.scale(t) : 1);
  if (c.stripe === 'request') r *= 1 + 2 * stripe;
  else if (c.stripe === 'response') r *= Math.max(0, 1 - 1.5 * stripe);
  return r;
}

/** TCP flags seen on a conversation: resets appear on the Stripe calls during the outage. */
export const convFlags = (c: Conv, stripe: number): number => (c.stripe && stripe > 0.02 ? c.flags | 0x04 : c.flags);

function zipf(n: number): number[] {
  const w = Array.from({ length: n }, (_, i) => 1 / (i + 1) ** 1.1);
  const total = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / total);
}

/** core-rtr-1 (NetFlow v9): customers to the storefront over Transit A and the IX, egress to Stripe, DNS and NTP. */
function edgeConversations(): Conv[] {
  const rnd = new Random(seeded(101));
  const out: Conv[] = [];
  zipf(36).forEach((w, i) => {
    const client = `198.18.${rnd.int(0, 255)}.${rnd.int(1, 254)}`;
    const via = i % 4 === 3 ? 2 : 1;
    biflow(out, { client, server: VIP, clientPort: rnd.int(32768, 60999), serverPort: 443, mbps: [160 * w, 730 * w], sizes: [420, 1200], flags: 0x1b, ifs: () => [via, 3] });
    if (i < 4) biflow(out, { client, server: VIP, clientPort: rnd.int(32768, 60999), serverPort: 80, mbps: [0.5, 1], sizes: [380, 620], flags: 0x1b, ifs: () => [via, 3] });
  });
  biflow(out, { client: '192.0.2.210', server: STRIPE_IP, clientPort: 41822, serverPort: 443, mbps: [2, 6], sizes: [640, 1100], ifs: () => [3, 1], stripe: true });
  biflow(out, { client: '192.0.2.212', server: '1.1.1.1', clientPort: 53211, serverPort: 53, protocol: 17, mbps: [0.3, 0.5], sizes: [90, 140], ifs: () => [3, 1] });
  biflow(out, { client: '192.0.2.212', server: '8.8.8.8', clientPort: 53212, serverPort: 53, protocol: 17, mbps: [0.15, 0.25], sizes: [90, 140], ifs: () => [3, 2] });
  biflow(out, { client: '192.0.2.212', server: '162.159.200.123', clientPort: 123, serverPort: 123, protocol: 17, mbps: [0.01, 0.01], sizes: [90, 90], ifs: () => [3, 1] });
  return out;
}

/** core-rtr-2 (IPFIX): replication to the DR site (which moves links at `dr`) and customers over Transit B. */
function coreConversations(T: Times): Conv[] {
  const rnd = new Random(seeded(102));
  const out: Conv[] = [];
  const drIf = (t: number) => (t < T.dr ? 515 : 518);
  biflow(out, { client: '10.200.1.5', server: '10.0.11.5', clientPort: 50432, serverPort: 5432, mbps: [1.2, 50], sizes: [66, 1400], ifs: (t) => [drIf(t), 517] });
  biflow(out, { client: '10.200.2.20', server: '10.0.11.40', clientPort: 50992, serverPort: 9092, mbps: [0.5, 22], sizes: [120, 800], ifs: (t) => [drIf(t), 517] });
  for (const w of zipf(12)) {
    const client = `198.19.${rnd.int(0, 255)}.${rnd.int(1, 254)}`;
    biflow(out, { client, server: VIP, clientPort: rnd.int(32768, 60999), serverPort: 443, mbps: [60 * w, 260 * w], sizes: [420, 1200], flags: 0x1b, ifs: () => [513, 516] });
  }
  return out;
}

/** Racks of the hosts outside Kubernetes (which top-of-rack switch they hang off). */
const HOST_RACK: Record<string, string> = { '10.0.11.5': 'a', '10.0.11.40': 'a', '10.0.12.5': 'b', '10.0.12.31': 'b', '10.0.13.12': 'c', '10.42.1.2': 'a', '10.42.2.2': 'b' };
/** dist-sw-1 port towards each rack, the firewall and the core. */
const DIST_IF: Record<string, number> = { a: 1, b: 2, c: 3, fw: 49001, dr: 50001 };

/**
 * dist-sw-1 (sFlow): the shop's east-west traffic between racks (traffic within a rack stays on its
 * top-of-rack switch), its databases, caches and queues, the storefront behind the firewall, Stripe
 * and replication to the DR site.
 */
function distConversations(shop: Shop, T: Times): Conv[] {
  const rnd = new Random(seeded(103));
  const out: Conv[] = [];
  interface End {
    ip: string;
    rack: string;
  }
  const at = (ip: string, rack = HOST_RACK[ip] ?? 'fw'): End => ({ ip, rack });
  const pods = (...keys: (keyof Shop['services'])[]): End[] => keys.flatMap((k) => shop.services[k].pods.map((p) => ({ ip: p.ip, rack: p.host.name.slice(-2, -1) })));
  const shareB = (t: number) => rackBShare(T, t);
  const edge = (clients: End[], servers: End[], serverPort: number, mbps: [number, number], sizes: [number, number] = [480, 1250], opts: { protocol?: number; stripe?: boolean } = {}) => {
    const pairs = clients.length * servers.length;
    for (const c of clients) {
      for (const s of servers) {
        if (c.rack === s.rack || c.ip === s.ip) continue;
        biflow(out, {
          client: c.ip,
          server: s.ip,
          clientPort: rnd.int(32768, 60999),
          serverPort,
          protocol: opts.protocol,
          mbps: [mbps[0] / pairs, mbps[1] / pairs],
          sizes,
          ifs: () => [DIST_IF[c.rack]!, DIST_IF[s.rack]!],
          scale: c.rack === 'b' || s.rack === 'b' ? shareB : undefined,
          stripe: opts.stripe,
        });
      }
    }
  };
  edge([at('10.0.0.5', 'fw')], pods('frontend'), 8080, [220, 990], [420, 1200]);
  edge(pods('frontend'), pods('gateway'), 8443, [120, 600]);
  edge(pods('gateway'), pods('catalog'), 8080, [40, 260]);
  edge(pods('gateway'), pods('search'), 8000, [30, 180]);
  edge(pods('gateway'), pods('recs'), 8000, [20, 90]);
  edge(pods('gateway'), pods('checkout'), 8080, [25, 60]);
  edge(pods('checkout'), pods('payments'), 8080, [6, 10]);
  edge(pods('checkout', 'catalog', 'payments', 'worker'), [at('10.0.11.5')], 5432, [15, 60], [300, 900]);
  edge([at('10.0.12.5')], [at('10.0.11.5')], 5432, [1, 50], [66, 1400]);
  edge(pods('search'), [at('10.0.13.12')], 9200, [40, 220]);
  edge(pods('frontend', 'checkout', 'recs'), [at('10.0.12.31')], 6379, [15, 45], [120, 300]);
  edge(pods('checkout', 'worker'), [at('10.0.11.40')], 9092, [3, 1], [800, 120]);
  const seen = new Set<string>();
  const everyPod = pods('frontend', 'gateway', 'catalog', 'search', 'recs', 'checkout', 'payments', 'worker').filter((p) => !seen.has(p.ip) && !!seen.add(p.ip));
  everyPod.forEach((p, i) => edge([p], [at(i % 2 === 0 ? '10.42.1.2' : '10.42.2.2')], 53, [0.04, 0.07], [80, 130], { protocol: 17 }));
  edge(pods('payments'), [at(STRIPE_IP, 'fw')], 443, [2, 6], [640, 1100], { stripe: true });
  edge([at('10.200.1.5', 'dr')], [at('10.0.11.5')], 5432, [1.2, 50], [66, 1400]);
  edge([at('10.200.2.20', 'dr')], [at('10.0.11.40')], 9092, [0.5, 22], [120, 800]);
  return out;
}

export interface ExporterDef {
  ip: string;
  /** The device whose ports name the interfaces. */
  device: string;
  kind: 'netflow' | 'ipfix' | 'sflow';
  format: 'netflow9' | 'ipfix' | 'sflow';
  sampling: number;
  convs: Conv[];
}

export function buildExporters(shop: Shop, T: Times): ExporterDef[] {
  return [
    { ip: '10.0.0.1', device: 'core-rtr-1', kind: 'netflow', format: 'netflow9', sampling: 100, convs: edgeConversations() },
    { ip: '10.0.0.2', device: 'core-rtr-2', kind: 'ipfix', format: 'ipfix', sampling: 1000, convs: coreConversations(T) },
    { ip: '10.0.0.11', device: 'dist-sw-1', kind: 'sflow', format: 'sflow', sampling: 4096, convs: distConversations(shop, T) },
  ];
}

// ---------------------------------------------------------------- traceroutes

const FROM_RACK_A: [string, number][] = [
  ['10.0.0.21', 0.3],
  ['10.0.0.11', 0.4],
];

/**
 * The traceroute a path test would see at time t (from a runner in rack A), or null for targets
 * outside the demo. `stripe` is the share of Stripe calls timing out.
 */
export function simTrace(T: Times, target: string, t: number, maxHops: number, stripe: number, rnd: Random): TracerouteResult | null {
  let route: [string, number][];
  let loss = 0;
  let answering = Infinity;
  switch (target) {
    case 'api.stripe.com':
    case STRIPE_IP:
      route = [...FROM_RACK_A, ['10.0.0.5', 0.6], ['10.0.0.1', 0.9], ['203.0.113.1', 1.8], ['203.0.113.66', 8.9], [STRIPE_IP, 10.2 * (1 + 8 * stripe)]];
      loss = 0.6 * stripe;
      break;
    case '10.0.13.12':
      route = [...FROM_RACK_A, ['10.0.0.23', 0.5], ['10.0.13.12', 0.6]];
      break;
    case '10.200.1.5':
      route =
        t < T.dr
          ? [...FROM_RACK_A, ['10.0.0.2', 0.7], ['10.200.0.1', 10.6], ['10.200.1.5', 11.0]]
          : [...FROM_RACK_A, ['10.0.0.2', 0.7], ['10.200.0.5', 12.6], ['10.200.1.5', 13.1]];
      break;
    case '10.0.20.2':
      route = [...FROM_RACK_A, ['10.0.0.5', 0.6], ['10.0.20.1', 2.9], ['10.0.20.2', 3.2]];
      if (t >= T.officeDown) answering = 4;
      break;
    default:
      return null;
  }
  const targetIp = route[route.length - 1]![0];
  const probe = (base: number) => Math.max(0.05, Math.round(base * (1 + 0.15 * rnd.gauss()) * 1000) / 1000);
  const hops: RawHop[] = [];
  const last = answering === Infinity ? route.length : maxHops;
  for (let i = 0; i < Math.min(last, maxHops); i++) {
    const hop = route[i];
    if (i >= answering || !hop) {
      hops.push({ ttl: i + 1, ip: null, rtts: [null, null, null] });
      continue;
    }
    const final = i === route.length - 1;
    const rtts = [0, 1, 2].map(() => (final && rnd.chance(loss) ? null : probe(hop[1])));
    if (!rtts.some((r) => r !== null)) rtts[0] = probe(hop[1]);
    hops.push({ ttl: i + 1, ip: hop[0], rtts });
  }
  return { targetIp, hops };
}
