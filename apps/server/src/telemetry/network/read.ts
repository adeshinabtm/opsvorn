// Reads an SNMP agent: the system group, IF-MIB interfaces (64-bit counters when it has them) and
// vendor CPU / memory. Shared by the server and the private location runner, so nothing here may use
// the database.
import type { DeviceTestResult, InterfaceStatus } from '../../shared/network';
import { isException, macOf, numberOf, textOf, type SnmpValue } from './ber';
import { IF, IF_STATUS, IFX, SYSTEM, vendorOf } from './oids';
import { collectHealth, pickProfile } from './profiles';
import { describeSnmpError, SnmpClient, type SnmpTarget } from './snmp';

const ifNumberOid = '1.3.6.1.2.1.2.1.0';

const IF_COLUMNS = [
  IF.ifDescr,
  IF.ifType,
  IF.ifMtu,
  IF.ifSpeed,
  IF.ifPhysAddress,
  IF.ifAdminStatus,
  IF.ifOperStatus,
  IF.ifLastChange,
  IF.ifInOctets,
  IF.ifInUcastPkts,
  IF.ifInDiscards,
  IF.ifInErrors,
  IF.ifOutOctets,
  IF.ifOutUcastPkts,
  IF.ifOutDiscards,
  IF.ifOutErrors,
];
const IFX_NAMES = [IFX.ifName, IFX.ifAlias, IFX.ifHighSpeed];
const IFX_COUNTERS = [IFX.ifHCInOctets, IFX.ifHCOutOctets, IFX.ifHCInUcastPkts, IFX.ifHCOutUcastPkts];

export interface SystemInfo {
  sysName: string | null;
  sysDescr: string | null;
  sysObjectId: string | null;
  sysLocation: string | null;
  sysContact: string | null;
  uptimeTicks: number | null;
}

/** The system group; an agent that answers without any of it is treated as unreachable. */
async function readSystem(client: SnmpClient, target: SnmpTarget): Promise<SystemInfo> {
  const sys = await client.get(target, Object.values(SYSTEM));
  const val = (oid: string): SnmpValue | undefined => {
    const v = sys.get(oid);
    return v && !isException(v) ? v : undefined;
  };
  if (!Object.values(SYSTEM).some((oid) => val(oid))) throw new Error('The agent answered without the system group (MIB-II)');
  const text = (oid: string) => textOf(val(oid))?.trim() || null;
  return {
    sysName: text(SYSTEM.sysName),
    sysDescr: text(SYSTEM.sysDescr),
    sysObjectId: text(SYSTEM.sysObjectID),
    sysLocation: text(SYSTEM.sysLocation),
    sysContact: text(SYSTEM.sysContact),
    uptimeTicks: numberOf(val(SYSTEM.sysUpTime)),
  };
}

/** Raw counters kept between polls (jsonb): values plus their widths and when they were read. */
export interface Counters {
  at: number;
  uptime?: number;
  inOctets?: number;
  outOctets?: number;
  inPkts?: number;
  outPkts?: number;
  inErrors?: number;
  outErrors?: number;
  inDiscards?: number;
  outDiscards?: number;
  /** 1 when the octet / packet counters are the 64-bit ifX ones. */
  hcOctets?: number;
  hcPkts?: number;
}

export interface PolledInterface {
  ifIndex: number;
  name: string;
  alias: string;
  descr: string;
  type: number | null;
  mac: string | null;
  speedBps: number | null;
  mtu: number | null;
  adminStatus: InterfaceStatus;
  operStatus: InterfaceStatus;
  /** Epoch ms of the last state change reported by the agent (ifLastChange), when known. */
  changedAt: number | null;
  counters: Counters;
}

export interface Snapshot extends SystemInfo {
  at: number;
  /** Id of the profile it was read with. */
  profile: string;
  cpuPct: number | null;
  memPct: number | null;
  interfaces: PolledInterface[];
}

const statusOf = (v: SnmpValue | undefined): InterfaceStatus => (IF_STATUS[numberOf(v) ?? 0] as InterfaceStatus | undefined) ?? 'unknown';

function speedOf(ifSpeed: number | null, ifHighSpeed: number | null): number | null {
  if (ifSpeed !== null && ifSpeed > 0 && ifSpeed < 0xffffffff) return ifSpeed;
  if (ifHighSpeed !== null && ifHighSpeed > 0) return ifHighSpeed * 1e6;
  return ifSpeed && ifSpeed > 0 ? ifSpeed : null;
}

/** Reads everything a poll records. */
export async function readDevice(client: SnmpClient, target: SnmpTarget, profileId: string): Promise<Snapshot> {
  const at = Date.now();
  const sys = await readSystem(client, target);
  const profile = pickProfile(sys.sysObjectId, profileId);
  const ifCols = await client.walkColumns(target, IF_COLUMNS, { maxRepetitions: 10 });
  let ifxCols = new Map<string, Map<string, SnmpValue>>();
  try {
    // SNMPv1 cannot carry Counter64: v1 devices get names and speeds from ifX, counters from ifTable.
    ifxCols = await client.walkColumns(target, target.version === '1' ? IFX_NAMES : [...IFX_NAMES, ...IFX_COUNTERS], { maxRepetitions: 12 });
  } catch {
    // Agents without IF-MIB's ifXTable still have ifTable.
  }
  const health = await collectHealth(client, target, profile);
  const col = (oid: string, suffix: string): SnmpValue | undefined => {
    const v = (ifCols.get(oid) ?? ifxCols.get(oid))?.get(suffix);
    return v && !isException(v) ? v : undefined;
  };
  const suffixes = new Set<string>([...(ifCols.get(IF.ifDescr)?.keys() ?? []), ...(ifCols.get(IF.ifOperStatus)?.keys() ?? [])]);
  const interfaces: PolledInterface[] = [];
  for (const suffix of suffixes) {
    const ifIndex = Number(suffix);
    if (!Number.isInteger(ifIndex) || ifIndex <= 0) continue;
    const descr = textOf(col(IF.ifDescr, suffix))?.trim() ?? '';
    const name = textOf(col(IFX.ifName, suffix))?.trim() || descr || `if${ifIndex}`;
    const num = (oid: string) => numberOf(col(oid, suffix)) ?? undefined;
    const hcIn = num(IFX.ifHCInOctets);
    const hcOut = num(IFX.ifHCOutOctets);
    const hcInPkts = num(IFX.ifHCInUcastPkts);
    const hcOutPkts = num(IFX.ifHCOutUcastPkts);
    const hcOctets = hcIn !== undefined && hcOut !== undefined;
    const hcPkts = hcInPkts !== undefined && hcOutPkts !== undefined;
    const lastChange = numberOf(col(IF.ifLastChange, suffix));
    let changedAt: number | null = null;
    if (sys.uptimeTicks !== null && lastChange !== null && lastChange <= sys.uptimeTicks) changedAt = at - (sys.uptimeTicks - lastChange) * 10;
    interfaces.push({
      ifIndex,
      name,
      alias: textOf(col(IFX.ifAlias, suffix))?.trim() ?? '',
      descr,
      type: numberOf(col(IF.ifType, suffix)),
      mac: macOf(col(IF.ifPhysAddress, suffix)),
      speedBps: speedOf(numberOf(col(IF.ifSpeed, suffix)), numberOf(col(IFX.ifHighSpeed, suffix))),
      mtu: numberOf(col(IF.ifMtu, suffix)),
      adminStatus: statusOf(col(IF.ifAdminStatus, suffix)),
      operStatus: statusOf(col(IF.ifOperStatus, suffix)),
      changedAt,
      counters: {
        at,
        ...(sys.uptimeTicks !== null ? { uptime: sys.uptimeTicks } : {}),
        inOctets: hcOctets ? hcIn : num(IF.ifInOctets),
        outOctets: hcOctets ? hcOut : num(IF.ifOutOctets),
        inPkts: hcPkts ? hcInPkts : num(IF.ifInUcastPkts),
        outPkts: hcPkts ? hcOutPkts : num(IF.ifOutUcastPkts),
        inErrors: num(IF.ifInErrors),
        outErrors: num(IF.ifOutErrors),
        inDiscards: num(IF.ifInDiscards),
        outDiscards: num(IF.ifOutDiscards),
        hcOctets: hcOctets ? 1 : 0,
        hcPkts: hcPkts ? 1 : 0,
      },
    });
  }
  interfaces.sort((a, b) => a.ifIndex - b.ifIndex);
  return { ...sys, at, profile: profile.id, ...health, interfaces };
}

/** Tries the settings: the system group and how many interfaces there are. */
export async function testAgent(target: SnmpTarget, profileId: string): Promise<DeviceTestResult> {
  const client = new SnmpClient();
  const started = Date.now();
  try {
    const sys = await readSystem(client, target);
    let interfaces: number | null = null;
    try {
      interfaces = numberOf((await client.get(target, [ifNumberOid])).get(ifNumberOid));
    } catch {
      // ifNumber is optional for the test.
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      error: null,
      sysName: sys.sysName,
      sysDescr: sys.sysDescr,
      sysObjectId: sys.sysObjectId,
      vendor: vendorOf(sys.sysObjectId),
      profile: pickProfile(sys.sysObjectId, profileId).id,
      interfaces,
    };
  } catch (err) {
    return failedTest(describeSnmpError(err), Date.now() - started);
  } finally {
    await client.close();
  }
}

export const failedTest = (error: string, latencyMs: number): DeviceTestResult => ({
  ok: false,
  latencyMs,
  error,
  sysName: null,
  sysDescr: null,
  sysObjectId: null,
  vendor: null,
  profile: null,
  interfaces: null,
});

export interface AgentProbe {
  sys: SystemInfo;
  latencyMs: number;
  profile: string;
  vendor: string | null;
}

/** Probes one address for discovery (system group only, short timeout). */
export async function probeAgent(client: SnmpClient, target: SnmpTarget): Promise<AgentProbe | null> {
  const started = Date.now();
  try {
    const sys = await readSystem(client, target);
    return { sys, latencyMs: Date.now() - started, profile: pickProfile(sys.sysObjectId).id, vendor: vendorOf(sys.sysObjectId) };
  } catch {
    return null;
  }
}
