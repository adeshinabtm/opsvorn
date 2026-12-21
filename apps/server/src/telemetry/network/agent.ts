// A simulated SNMP agent (v1/v2c GET, GETNEXT, GETBULK) and device model, used by the tests, the
// demo seed and the dev script, plus a trap sender. Not used by production code paths.
import dgram from 'node:dgram';
import net from 'node:net';
import {
  compareOids,
  decodeMessage,
  encodeMessage,
  encVarbinds,
  isTrapV1,
  PDU,
  SNMP_VERSION,
  V,
  type SnmpMessage,
  type SnmpRequestPdu,
  type SnmpValue,
  type Varbind,
} from './ber';
import { HOST_RESOURCES, IF, IFX, SYSTEM, TRAP } from './oids';

export type MibEntry = [oid: string, value: SnmpValue];

/** Anything that can list its objects in OID order. */
export interface MibSource {
  entries(): MibEntry[];
}

export function staticMib(values: Record<string, SnmpValue>): MibSource {
  const sorted = Object.entries(values).sort((a, b) => compareOids(a[0], b[0]));
  return { entries: () => sorted };
}

export interface FakeAgentOptions {
  source: MibSource;
  community?: string;
  host?: string;
  port?: number;
  /** Responses are cut to fit (GETBULK returns fewer repetitions), like real agents. */
  maxResponseBytes?: number;
  /** Delay before each response, to give polls a realistic duration. */
  latencyMs?: number | (() => number);
}

export class FakeSnmpAgent {
  private socket: dgram.Socket | null = null;
  readonly community: string;
  /** False simulates an unreachable device (requests are ignored). */
  online = true;
  requests = 0;

  constructor(private readonly opts: FakeAgentOptions) {
    this.community = opts.community ?? 'public';
  }

  get port(): number {
    return this.socket ? this.socket.address().port : 0;
  }

  async start(): Promise<number> {
    const host = this.opts.host ?? '127.0.0.1';
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(this.opts.port ?? 0, host, () => {
        sock.off('error', reject);
        resolve();
      });
    });
    sock.on('error', () => {});
    sock.on('message', (msg, rinfo) => {
      const reply = this.handle(msg);
      if (!reply) return;
      const latency = this.opts.latencyMs;
      const delay = typeof latency === 'function' ? latency() : (latency ?? 0);
      if (delay <= 0) {
        sock.send(reply, rinfo.port, rinfo.address);
        return;
      }
      setTimeout(() => {
        if (this.socket === sock) sock.send(reply, rinfo.port, rinfo.address);
      }, delay).unref();
    });
    sock.unref();
    this.socket = sock;
    return this.port;
  }

  async stop(): Promise<void> {
    const s = this.socket;
    this.socket = null;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  /** Builds the response to one request datagram (null: ignored). */
  handle(msg: Buffer): Buffer | null {
    if (!this.online) return null;
    let req: SnmpMessage;
    try {
      req = decodeMessage(msg);
    } catch {
      return null;
    }
    if (req.community !== this.community || isTrapV1(req.pdu)) return null;
    this.requests++;
    const v1 = req.version === SNMP_VERSION.v1;
    const all = this.opts.source.entries();
    const entries = v1 ? all.filter(([, v]) => v.type !== 'counter64') : all;
    const pdu = req.pdu;
    const respond = (varbinds: Varbind[], errorStatus = 0, errorIndex = 0): Buffer =>
      encodeMessage({ version: req.version, community: req.community, pdu: { type: PDU.response, requestId: pdu.requestId, errorStatus, errorIndex, varbinds } });
    const max = this.opts.maxResponseBytes ?? 8000;

    switch (pdu.type) {
      case PDU.get: {
        const out: Varbind[] = [];
        for (let i = 0; i < pdu.varbinds.length; i++) {
          const oid = pdu.varbinds[i]!.oid;
          const hit = find(entries, oid);
          if (hit) out.push({ oid, value: hit });
          else if (v1) return respond(pdu.varbinds, 2, i + 1);
          else out.push({ oid, value: { type: 'noSuchObject' } });
        }
        return respond(out);
      }
      case PDU.getNext: {
        const out: Varbind[] = [];
        for (let i = 0; i < pdu.varbinds.length; i++) {
          const next = after(entries, pdu.varbinds[i]!.oid);
          if (next) out.push({ oid: next[0], value: next[1] });
          else if (v1) return respond(pdu.varbinds, 2, i + 1);
          else out.push({ oid: pdu.varbinds[i]!.oid, value: { type: 'endOfMibView' } });
        }
        return respond(out);
      }
      case PDU.getBulk: {
        if (v1) return null;
        const nonRep = Math.max(0, Math.min(pdu.errorStatus, pdu.varbinds.length));
        const maxRep = Math.max(0, pdu.errorIndex);
        const out: Varbind[] = [];
        let size = 60;
        const push = (vb: Varbind): boolean => {
          const len = encVarbinds([vb]).length;
          if (size + len > max && out.length) return false;
          size += len;
          out.push(vb);
          return true;
        };
        for (let i = 0; i < nonRep; i++) {
          const oid = pdu.varbinds[i]!.oid;
          const next = after(entries, oid);
          if (!push(next ? { oid: next[0], value: next[1] } : { oid, value: { type: 'endOfMibView' } })) return respond(out);
        }
        const cursors = pdu.varbinds.slice(nonRep).map((vb) => vb.oid);
        for (let r = 0; r < maxRep && cursors.length; r++) {
          for (let c = 0; c < cursors.length; c++) {
            const next = after(entries, cursors[c]!);
            const vb: Varbind = next ? { oid: next[0], value: next[1] } : { oid: cursors[c]!, value: { type: 'endOfMibView' } };
            if (!push(vb)) return respond(out);
            cursors[c] = vb.oid;
          }
        }
        return respond(out);
      }
      case PDU.set:
        return respond(pdu.varbinds, v1 ? 2 : 17, 1);
      default:
        return null;
    }
  }
}

function lowerBound(entries: MibEntry[], oid: string): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareOids(entries[mid]![0], oid) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function find(entries: MibEntry[], oid: string): SnmpValue | null {
  const i = lowerBound(entries, oid);
  const e = entries[i];
  return e && e[0] === oid ? e[1] : null;
}

function after(entries: MibEntry[], oid: string): MibEntry | null {
  let i = lowerBound(entries, oid);
  if (entries[i]?.[0] === oid) i++;
  return entries[i] ?? null;
}

// ---------------------------------------------------------------- simulated device

export interface SimInterfaceSpec {
  ifIndex: number;
  name: string;
  descr?: string;
  alias?: string;
  /** IANA ifType (6 ethernet, 24 loopback, 161 LAG…). */
  type?: number;
  speedBps: number;
  mac?: string;
  mtu?: number;
  admin?: 'up' | 'down';
  oper?: 'up' | 'down';
  /** Average traffic in bits per second. */
  inBps?: number;
  outBps?: number;
  /** How much traffic swings around the average (0–1). */
  jitter?: number;
  errorsPerSec?: number;
  discardsPerSec?: number;
}

export interface SimDeviceSpec {
  sysName: string;
  sysDescr: string;
  sysObjectId: string;
  sysLocation?: string;
  sysContact?: string;
  cpuPct?: number;
  memPct?: number;
  memTotalBytes?: number;
  /** How CPU and memory are exposed. */
  mibs?: 'host-resources' | 'cisco' | 'juniper' | 'fortinet' | 'none';
  interfaces: SimInterfaceSpec[];
  /** Expose ifXTable (names, aliases, 64-bit counters); default true. */
  ifx?: boolean;
  uptimeSeconds?: number;
  /** Initial octet counters (e.g. close to 2^32 to exercise wraps). */
  counterStart?: number;
}

interface IfState {
  spec: SimInterfaceSpec;
  inOctets: number;
  outOctets: number;
  inPkts: number;
  outPkts: number;
  inErrors: number;
  outErrors: number;
  inDiscards: number;
  outDiscards: number;
  lastChangeTicks: number;
  phase: number;
}

const AVG_PACKET_BYTES = 760;

/** A switch / router / firewall whose counters move with simulated traffic. */
export class SimulatedDevice implements MibSource {
  private bootAt: number;
  private lastAdvance: number;
  private readonly ifs = new Map<number, IfState>();
  readonly spec: SimDeviceSpec;

  constructor(
    spec: SimDeviceSpec,
    private readonly now: () => number = Date.now,
  ) {
    this.spec = { ...spec, interfaces: spec.interfaces.map((i) => ({ ...i })) };
    const t = now();
    this.bootAt = t - (spec.uptimeSeconds ?? 86_400 * 41) * 1000;
    this.lastAdvance = t;
    const start = spec.counterStart ?? 0;
    this.spec.interfaces.forEach((i, n) => {
      this.ifs.set(i.ifIndex, {
        spec: i,
        inOctets: start + n * 7_919_000,
        outOctets: start + n * 3_217_000,
        inPkts: start / AVG_PACKET_BYTES,
        outPkts: start / AVG_PACKET_BYTES,
        inErrors: 0,
        outErrors: 0,
        inDiscards: 0,
        outDiscards: 0,
        lastChangeTicks: 0,
        phase: (n * 1.7) % (Math.PI * 2),
      });
    });
  }

  private ticks(t = this.now()): number {
    return Math.max(0, Math.floor((t - this.bootAt) / 10));
  }

  /** Changes an interface (e.g. `{ oper: 'down' }` to simulate a link failure). */
  setInterface(ifIndex: number, patch: Partial<SimInterfaceSpec>): void {
    const s = this.ifs.get(ifIndex);
    if (!s) return;
    this.advance();
    const changed = (patch.oper && patch.oper !== s.spec.oper) || (patch.admin && patch.admin !== s.spec.admin);
    Object.assign(s.spec, patch);
    if (changed) s.lastChangeTicks = this.ticks();
  }

  interfaceSpec(ifIndex: number): SimInterfaceSpec | undefined {
    return this.ifs.get(ifIndex)?.spec;
  }

  set(patch: Partial<Pick<SimDeviceSpec, 'cpuPct' | 'memPct' | 'sysLocation' | 'sysContact'>>): void {
    Object.assign(this.spec, patch);
  }

  /** Restarts the device: uptime and counters go back to zero. */
  reboot(): void {
    this.bootAt = this.now();
    this.lastAdvance = this.bootAt;
    for (const s of this.ifs.values()) {
      s.inOctets = s.outOctets = s.inPkts = s.outPkts = 0;
      s.inErrors = s.outErrors = s.inDiscards = s.outDiscards = 0;
      s.lastChangeTicks = 0;
    }
  }

  get uptimeTicks(): number {
    return this.ticks();
  }

  private advance(): void {
    const t = this.now();
    const dt = (t - this.lastAdvance) / 1000;
    if (dt <= 0) return;
    this.lastAdvance = t;
    for (const s of this.ifs.values()) {
      const up = (s.spec.admin ?? 'up') === 'up' && (s.spec.oper ?? 'up') === 'up';
      if (!up) continue;
      const wave = 1 + (s.spec.jitter ?? 0.25) * Math.sin(t / 97_000 + s.phase);
      const inBytes = (((s.spec.inBps ?? 0) * wave) / 8) * dt;
      const outBytes = (((s.spec.outBps ?? 0) * (2 - wave)) / 8) * dt;
      s.inOctets += inBytes;
      s.outOctets += outBytes;
      s.inPkts += inBytes / AVG_PACKET_BYTES;
      s.outPkts += outBytes / AVG_PACKET_BYTES;
      s.inErrors += (s.spec.errorsPerSec ?? 0) * dt;
      s.outErrors += ((s.spec.errorsPerSec ?? 0) / 3) * dt;
      s.inDiscards += (s.spec.discardsPerSec ?? 0) * dt;
      s.outDiscards += ((s.spec.discardsPerSec ?? 0) / 2) * dt;
    }
  }

  entries(): MibEntry[] {
    this.advance();
    const spec = this.spec;
    const t = this.now();
    const out: MibEntry[] = [
      [SYSTEM.sysDescr, V.str(spec.sysDescr)],
      [SYSTEM.sysObjectID, V.oid(spec.sysObjectId)],
      [SYSTEM.sysUpTime, V.ticks(this.ticks(t))],
      [SYSTEM.sysContact, V.str(spec.sysContact ?? 'netops@example.com')],
      [SYSTEM.sysName, V.str(spec.sysName)],
      [SYSTEM.sysLocation, V.str(spec.sysLocation ?? '')],
      ['1.3.6.1.2.1.2.1.0', V.int(this.ifs.size)],
    ];
    for (const s of this.ifs.values()) {
      const i = s.spec;
      const n = i.ifIndex;
      const status = (v: 'up' | 'down' | undefined) => V.int(v === 'down' ? 2 : 1);
      out.push(
        [`${IF.ifIndex}.${n}`, V.int(n)],
        [`${IF.ifDescr}.${n}`, V.str(i.descr ?? i.name)],
        [`${IF.ifType}.${n}`, V.int(i.type ?? 6)],
        [`${IF.ifMtu}.${n}`, V.int(i.mtu ?? 1500)],
        [`${IF.ifSpeed}.${n}`, V.gauge32(Math.min(i.speedBps, 4294967295))],
        [`${IF.ifPhysAddress}.${n}`, V.bytes(macBytes(i.mac, n))],
        [`${IF.ifAdminStatus}.${n}`, status(i.admin)],
        [`${IF.ifOperStatus}.${n}`, (i.admin ?? 'up') === 'down' ? V.int(2) : status(i.oper)],
        [`${IF.ifLastChange}.${n}`, V.ticks(s.lastChangeTicks)],
        [`${IF.ifInOctets}.${n}`, V.counter32(Math.floor(s.inOctets))],
        [`${IF.ifInUcastPkts}.${n}`, V.counter32(Math.floor(s.inPkts))],
        [`${IF.ifInDiscards}.${n}`, V.counter32(Math.floor(s.inDiscards))],
        [`${IF.ifInErrors}.${n}`, V.counter32(Math.floor(s.inErrors))],
        [`${IF.ifOutOctets}.${n}`, V.counter32(Math.floor(s.outOctets))],
        [`${IF.ifOutUcastPkts}.${n}`, V.counter32(Math.floor(s.outPkts))],
        [`${IF.ifOutDiscards}.${n}`, V.counter32(Math.floor(s.outDiscards))],
        [`${IF.ifOutErrors}.${n}`, V.counter32(Math.floor(s.outErrors))],
      );
      if (spec.ifx !== false) {
        out.push(
          [`${IFX.ifName}.${n}`, V.str(i.name)],
          [`${IFX.ifHCInOctets}.${n}`, V.counter64(Math.floor(s.inOctets))],
          [`${IFX.ifHCInUcastPkts}.${n}`, V.counter64(Math.floor(s.inPkts))],
          [`${IFX.ifHCOutOctets}.${n}`, V.counter64(Math.floor(s.outOctets))],
          [`${IFX.ifHCOutUcastPkts}.${n}`, V.counter64(Math.floor(s.outPkts))],
          [`${IFX.ifHighSpeed}.${n}`, V.gauge32(Math.round(i.speedBps / 1e6))],
          [`${IFX.ifAlias}.${n}`, V.str(i.alias ?? '')],
        );
      }
    }
    const wobble = (base: number, period: number) => Math.max(0, Math.min(100, base * (1 + 0.12 * Math.sin(t / period))));
    const cpu = spec.cpuPct === undefined ? undefined : wobble(spec.cpuPct, 41_000);
    const mem = spec.memPct;
    switch (spec.mibs ?? 'host-resources') {
      case 'host-resources': {
        if (cpu !== undefined) {
          out.push([`${HOST_RESOURCES.hrProcessorLoad}.196608`, V.int(Math.round(cpu))], [`${HOST_RESOURCES.hrProcessorLoad}.196609`, V.int(Math.round(cpu * 0.8))]);
        }
        if (mem !== undefined) {
          const total = Math.round((spec.memTotalBytes ?? 8 * 1024 ** 3) / 1024);
          out.push(
            [`${HOST_RESOURCES.hrStorageType}.1`, V.oid(HOST_RESOURCES.hrStorageRam)],
            [`${HOST_RESOURCES.hrStorageDescr}.1`, V.str('Physical memory')],
            [`${HOST_RESOURCES.hrStorageAllocationUnits}.1`, V.int(1024)],
            [`${HOST_RESOURCES.hrStorageSize}.1`, V.int(total)],
            [`${HOST_RESOURCES.hrStorageUsed}.1`, V.int(Math.round((total * mem) / 100))],
            [`${HOST_RESOURCES.hrStorageType}.31`, V.oid('1.3.6.1.2.1.25.2.1.4')],
            [`${HOST_RESOURCES.hrStorageDescr}.31`, V.str('/')],
            [`${HOST_RESOURCES.hrStorageAllocationUnits}.31`, V.int(4096)],
            [`${HOST_RESOURCES.hrStorageSize}.31`, V.int(2_000_000)],
            [`${HOST_RESOURCES.hrStorageUsed}.31`, V.int(900_000)],
          );
        }
        break;
      }
      case 'cisco': {
        if (cpu !== undefined) out.push(['1.3.6.1.4.1.9.9.109.1.1.1.1.7.1', V.gauge32(cpu)]);
        if (mem !== undefined) {
          const total = spec.memTotalBytes ?? 4 * 1024 ** 3;
          out.push(['1.3.6.1.4.1.9.9.48.1.1.1.5.1', V.gauge32((total * mem) / 100)], ['1.3.6.1.4.1.9.9.48.1.1.1.6.1', V.gauge32((total * (100 - mem)) / 100)]);
        }
        break;
      }
      case 'juniper': {
        if (cpu !== undefined) out.push(['1.3.6.1.4.1.2636.3.1.13.1.8.9.1.0.0', V.gauge32(cpu)]);
        if (mem !== undefined) out.push(['1.3.6.1.4.1.2636.3.1.13.1.11.9.1.0.0', V.gauge32(mem)]);
        break;
      }
      case 'fortinet': {
        if (cpu !== undefined) out.push(['1.3.6.1.4.1.12356.101.4.1.3.0', V.gauge32(cpu)]);
        if (mem !== undefined) out.push(['1.3.6.1.4.1.12356.101.4.1.4.0', V.gauge32(mem)]);
        break;
      }
      case 'none':
        break;
    }
    return out.sort((a, b) => compareOids(a[0], b[0]));
  }

  /** Standard linkDown / linkUp varbinds for an interface. */
  linkVarbinds(ifIndex: number): Varbind[] {
    const s = this.ifs.get(ifIndex);
    const admin = (s?.spec.admin ?? 'up') === 'down' ? 2 : 1;
    const oper = admin === 2 || s?.spec.oper === 'down' ? 2 : 1;
    return [
      { oid: `${IF.ifIndex}.${ifIndex}`, value: V.int(ifIndex) },
      { oid: `${IF.ifAdminStatus}.${ifIndex}`, value: V.int(admin) },
      { oid: `${IF.ifOperStatus}.${ifIndex}`, value: V.int(oper) },
      { oid: `${IFX.ifName}.${ifIndex}`, value: V.str(s?.spec.name ?? `if${ifIndex}`) },
    ];
  }
}

function macBytes(mac: string | undefined, n: number): Buffer {
  if (mac && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) return Buffer.from(mac.split(':').map((h) => parseInt(h, 16)));
  return Buffer.from([0x00, 0x1c, 0x73, 0x10, (n >> 8) & 0xff, n & 0xff]);
}

// ---------------------------------------------------------------- traps

export interface TrapSpec {
  /** '2c' trap, v2c 'inform' (acknowledged) or '1' trap. */
  version?: '1' | '2c' | 'inform';
  community?: string;
  trapOid: string;
  uptimeTicks?: number;
  varbinds?: Varbind[];
  /** v1 only. */
  agentAddr?: string;
  enterprise?: string;
  timeoutMs?: number;
}

/** Sends a notification; resolves true when sent (or, for informs, acknowledged). */
export async function sendTrap(dest: { host: string; port: number }, spec: TrapSpec): Promise<boolean> {
  const version = spec.version ?? '2c';
  const community = spec.community ?? 'public';
  const ticks = spec.uptimeTicks ?? 0;
  const requestId = Math.floor(Math.random() * 0x3fffffff) + 1;
  let message: Buffer;
  if (version === '1') {
    const std = /^1\.3\.6\.1\.6\.3\.1\.1\.5\.(\d)$/.exec(spec.trapOid);
    const m = /^(.*)\.0\.(\d+)$/.exec(spec.trapOid);
    message = encodeMessage({
      version: SNMP_VERSION.v1,
      community,
      pdu: {
        type: PDU.trapV1,
        enterprise: spec.enterprise ?? (std ? '1.3.6.1.4.1.8072.3.2.10' : (m?.[1] ?? spec.trapOid)),
        agentAddr: spec.agentAddr ?? '127.0.0.1',
        genericTrap: std ? Number(std[1]) - 1 : 6,
        specificTrap: std ? 0 : Number(m?.[2] ?? 0),
        timestamp: ticks,
        varbinds: spec.varbinds ?? [],
      },
    });
  } else {
    const pdu: SnmpRequestPdu = {
      type: version === 'inform' ? PDU.inform : PDU.trapV2,
      requestId,
      errorStatus: 0,
      errorIndex: 0,
      varbinds: [{ oid: SYSTEM.sysUpTime, value: V.ticks(ticks) }, { oid: TRAP.snmpTrapOID, value: V.oid(spec.trapOid) }, ...(spec.varbinds ?? [])],
    };
    message = encodeMessage({ version: SNMP_VERSION.v2c, community, pdu });
  }
  const sock = dgram.createSocket(net.isIPv6(dest.host) ? 'udp6' : 'udp4');
  try {
    if (version !== 'inform') {
      await new Promise<void>((resolve, reject) => sock.send(message, dest.port, dest.host, (err) => (err ? reject(err) : resolve())));
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), spec.timeoutMs ?? 2000);
      sock.on('message', (msg) => {
        try {
          const res = decodeMessage(msg);
          if (!isTrapV1(res.pdu) && res.pdu.type === PDU.response && res.pdu.requestId === requestId) {
            clearTimeout(timer);
            resolve(true);
          }
        } catch {
          // ignore stray datagrams
        }
      });
      sock.send(message, dest.port, dest.host, (err) => {
        if (err) {
          clearTimeout(timer);
          resolve(false);
        }
      });
    });
  } finally {
    sock.close();
  }
}
