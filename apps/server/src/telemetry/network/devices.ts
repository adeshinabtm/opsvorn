// SNMP device monitoring: the system group, IF-MIB interfaces (64-bit counters when the agent has
// them), vendor CPU / memory, counter rates, device and interface status, paging, change events and
// `snmp.*` metrics. Due devices are polled by a leader-only loop; "poll now" runs the same code.
import { and, asc, desc, eq, gte, inArray, isNull, like, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import { alerts, networkDevices, networkExporters, networkInterfaces, networkTraps, services } from '../../db/schema';
import { badRequest, conflict, errorMessage, notFound } from '../../lib/util';
import { SECRET_MASK } from '../../shared/intake';
import type { EventAlertType } from '../../shared/insights';
import type {
  DeviceStatus,
  DeviceTestResult,
  FlowFormat,
  InterfaceStatus,
  NetworkDevice,
  NetworkDeviceDetail,
  NetworkInterface,
} from '../../shared/network';
import { writeChangeEvent } from '../insights/events';
import { openValue, sealValue } from '../intake/secrets';
import { writeMetrics, type MetricSampleInput } from '../metrics/store';
import { isException, macOf, numberOf, textOf, type SnmpValue } from './ber';
import { networkEnricher } from './enrich';
import { normalizeIp } from './ip';
import { IF, IF_STATUS, IFX, SYSTEM, vendorOf } from './oids';
import { collectHealth, DEVICE_PROFILES, pickProfile, type DeviceProfile } from './profiles';
import { describeSnmpError, SnmpClient, type SnmpTarget } from './snmp';
import { trapView } from './traps';

export type DeviceRow = typeof networkDevices.$inferSelect;
type InterfaceRow = typeof networkInterfaces.$inferSelect;

/** Consecutive failed polls before the device's service is paged. */
export const UNREACHABLE_AFTER = 3;
/** Longest delay between polls of an unreachable device (or its interval, when longer). */
const MAX_BACKOFF_MS = 5 * 60_000;
const POLL_CONCURRENCY = 8;
const POLL_BATCH = 200;
/** Interface state changes written as individual change events per poll (the rest are summarized). */
const MAX_INTERFACE_EVENTS = 10;
const WRAP32 = 2 ** 32;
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

// ---------------------------------------------------------------- input

export interface DeviceInput {
  name: string;
  host: string;
  port?: number;
  version?: '1' | '2c';
  /** Plain text; the mask (or an omitted value on update) keeps the stored community. */
  community?: string;
  profile?: string;
  intervalSeconds?: number;
  timeoutMs?: number;
  retries?: number;
  enabled?: boolean;
  tags?: Record<string, string>;
  serviceId?: string | null;
  severity?: string;
  alertInterfaces?: boolean;
}

const PROFILE_IDS = new Set(['auto', ...DEVICE_PROFILES.map((p) => p.id)]);

async function checkInput(ctx: Ctx, input: Partial<DeviceInput>, id?: string): Promise<void> {
  if (input.profile !== undefined && !PROFILE_IDS.has(input.profile)) throw badRequest(`Unknown profile "${input.profile}"`);
  if (input.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
    if (!svc) throw badRequest('Unknown service');
  }
  if (input.name !== undefined) {
    const [dup] = await ctx.db
      .select({ id: networkDevices.id })
      .from(networkDevices)
      .where(id ? and(eq(networkDevices.name, input.name), ne(networkDevices.id, id)) : eq(networkDevices.name, input.name));
    if (dup) throw conflict(`A device named "${input.name}" already exists`);
  }
}

const sealCommunity = (ctx: Ctx, community: string) => (community ? sealValue(ctx.secret, community) : '');

export async function createDevice(ctx: Ctx, input: DeviceInput): Promise<NetworkDevice> {
  await checkInput(ctx, input);
  const enabled = input.enabled ?? true;
  const [row] = await ctx.db
    .insert(networkDevices)
    .values({
      name: input.name,
      host: input.host,
      port: input.port ?? 161,
      version: input.version ?? '2c',
      community: sealCommunity(ctx, input.community ?? 'public'),
      profile: input.profile ?? 'auto',
      intervalSeconds: input.intervalSeconds ?? 60,
      timeoutMs: input.timeoutMs ?? 2000,
      retries: input.retries ?? 1,
      enabled,
      tags: input.tags ?? {},
      serviceId: input.serviceId ?? null,
      severity: input.severity ?? 'high',
      alertInterfaces: input.alertInterfaces ?? true,
      status: enabled ? 'pending' : 'paused',
      nextPollAt: enabled ? new Date() : null,
    })
    .returning();
  networkEnricher(ctx).invalidate();
  return deviceView(row!, undefined);
}

export async function updateDevice(ctx: Ctx, id: string, patch: Partial<DeviceInput>): Promise<NetworkDevice> {
  return ctx.mutex.run(`network:device:${id}`, async () => {
    const [prev] = await ctx.db.select().from(networkDevices).where(eq(networkDevices.id, id));
    if (!prev) throw notFound('Device');
    await checkInput(ctx, patch, id);
    const set: Partial<typeof networkDevices.$inferInsert> = { updatedAt: new Date() };
    for (const k of ['name', 'host', 'port', 'version', 'profile', 'intervalSeconds', 'timeoutMs', 'retries', 'tags', 'severity', 'alertInterfaces'] as const) {
      if (patch[k] !== undefined) (set as Record<string, unknown>)[k] = patch[k];
    }
    if (patch.serviceId !== undefined) set.serviceId = patch.serviceId;
    if (patch.community !== undefined && patch.community !== SECRET_MASK) set.community = sealCommunity(ctx, patch.community);
    const reconnect = ['host', 'port', 'version', 'community', 'profile'].some((k) => k in set);
    if (patch.enabled !== undefined && patch.enabled !== prev.enabled) {
      set.enabled = patch.enabled;
      set.status = patch.enabled ? 'pending' : 'paused';
      set.nextPollAt = patch.enabled ? new Date() : null;
      set.failures = 0;
      set.lastChangeAt = new Date();
    } else if (reconnect && prev.enabled) {
      set.nextPollAt = new Date();
    }
    const [row] = await ctx.db.update(networkDevices).set(set).where(eq(networkDevices.id, id)).returning();
    // Paging follows the new settings: nothing stays open on a service that is no longer paged.
    if (prev.serviceId && (prev.serviceId !== row!.serviceId || !row!.enabled)) await syncAlerts(ctx, prev.serviceId, row!, [], 'resolve');
    else if (row!.serviceId && !row!.alertInterfaces && prev.alertInterfaces) await syncAlerts(ctx, row!.serviceId, row!, [], 'resolve', interfaceKeyPrefix(id));
    if ('host' in set || 'name' in set || 'tags' in set) networkEnricher(ctx).invalidate();
    return (await getDevice(ctx, id))!;
  });
}

export async function deleteDevice(ctx: Ctx, id: string): Promise<void> {
  await ctx.mutex.run(`network:device:${id}`, async () => {
    const [row] = await ctx.db.delete(networkDevices).where(eq(networkDevices.id, id)).returning();
    if (!row) throw notFound('Device');
    if (row.serviceId) await syncAlerts(ctx, row.serviceId, row, [], 'resolve');
  });
  networkEnricher(ctx).invalidate();
}

/** Turns paging for one interface on or off (resolving its alert when turned off). */
export async function setInterfaceAlerting(ctx: Ctx, deviceId: string, ifIndex: number, alerting: boolean): Promise<NetworkInterface> {
  return ctx.mutex.run(`network:device:${deviceId}`, async () => {
    const [device] = await ctx.db.select().from(networkDevices).where(eq(networkDevices.id, deviceId));
    if (!device) throw notFound('Device');
    const [row] = await ctx.db
      .update(networkInterfaces)
      .set({ alerting })
      .where(and(eq(networkInterfaces.deviceId, deviceId), eq(networkInterfaces.ifIndex, ifIndex)))
      .returning();
    if (!row) throw notFound('Interface');
    if (device.serviceId && device.enabled && device.status !== 'down') {
      const desired = alerting ? interfaceAlerts(device, [row]) : [];
      await syncAlerts(ctx, device.serviceId, device, desired, 'resolve', `${interfaceKeyPrefix(deviceId)}${ifIndex}`);
    }
    await refreshStatus(ctx, device);
    return interfaceView(row);
  });
}

/** Recomputes up / warning after an interface's alerting flag changed. */
async function refreshStatus(ctx: Ctx, device: DeviceRow): Promise<void> {
  if (device.status !== 'up' && device.status !== 'warning') return;
  const ifaces = await ctx.db.select().from(networkInterfaces).where(eq(networkInterfaces.deviceId, device.id));
  const status: DeviceStatus = ifaces.some((i) => i.alerting && isDown(i)) ? 'warning' : 'up';
  if (status !== device.status) await ctx.db.update(networkDevices).set({ status }).where(eq(networkDevices.id, device.id));
}

// ---------------------------------------------------------------- views

type InterfaceTotals = { total: number; up: number; down: number; adminDown: number; inBps: number | null; outBps: number | null };

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function deviceView(row: DeviceRow, totals: InterfaceTotals | undefined): NetworkDevice {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    version: row.version === '1' ? '1' : '2c',
    community: row.community ? SECRET_MASK : '',
    profile: row.profile,
    intervalSeconds: row.intervalSeconds,
    timeoutMs: row.timeoutMs,
    retries: row.retries,
    enabled: row.enabled,
    tags: row.tags ?? {},
    serviceId: row.serviceId,
    severity: row.severity,
    alertInterfaces: row.alertInterfaces,
    status: row.status as DeviceStatus,
    sysName: row.sysName,
    sysDescr: row.sysDescr,
    sysObjectId: row.sysObjectId,
    sysLocation: row.sysLocation,
    sysContact: row.sysContact,
    vendor: row.vendor,
    uptimeSeconds: row.uptimeSeconds,
    cpuPct: row.cpuPct,
    memPct: row.memPct,
    lastPollAt: iso(row.lastPollAt),
    lastOkAt: iso(row.lastOkAt),
    nextPollAt: iso(row.nextPollAt),
    failures: row.failures,
    lastError: row.lastError,
    pollMs: row.pollMs,
    lastChangeAt: iso(row.lastChangeAt),
    createdAt: row.createdAt.toISOString(),
    interfaceCounts: { total: totals?.total ?? 0, up: totals?.up ?? 0, down: totals?.down ?? 0, adminDown: totals?.adminDown ?? 0 },
    inBps: totals?.inBps ?? null,
    outBps: totals?.outBps ?? null,
  };
}

const utilization = (bps: number | null, speed: number | null) => (bps !== null && speed ? Math.min(100, (bps / speed) * 100) : null);

export function interfaceView(row: InterfaceRow): NetworkInterface {
  return {
    ifIndex: row.ifIndex,
    name: row.name,
    alias: row.alias,
    descr: row.descr,
    type: row.type,
    mac: row.mac,
    speedBps: row.speedBps,
    mtu: row.mtu,
    adminStatus: row.adminStatus as InterfaceStatus,
    operStatus: row.operStatus as InterfaceStatus,
    alerting: row.alerting,
    inBps: row.inBps,
    outBps: row.outBps,
    inPps: row.inPps,
    outPps: row.outPps,
    inUtilization: utilization(row.inBps, row.speedBps),
    outUtilization: utilization(row.outBps, row.speedBps),
    inErrors: row.inErrors,
    outErrors: row.outErrors,
    inDiscards: row.inDiscards,
    outDiscards: row.outDiscards,
    lastChangeAt: iso(row.lastChangeAt),
  };
}

async function interfaceTotals(ctx: Ctx, ids?: string[]): Promise<Map<string, InterfaceTotals>> {
  const rows = await ctx.db
    .select({
      deviceId: networkInterfaces.deviceId,
      total: sql<number>`count(*)::int`,
      up: sql<number>`count(*) filter (where ${networkInterfaces.operStatus} = 'up')::int`,
      down: sql<number>`count(*) filter (where ${networkInterfaces.adminStatus} = 'up' and ${networkInterfaces.operStatus} in ('down', 'lowerLayerDown'))::int`,
      adminDown: sql<number>`count(*) filter (where ${networkInterfaces.adminStatus} = 'down')::int`,
      inBps: sql<number | null>`sum(${networkInterfaces.inBps})`,
      outBps: sql<number | null>`sum(${networkInterfaces.outBps})`,
    })
    .from(networkInterfaces)
    .where(ids ? inArray(networkInterfaces.deviceId, ids) : undefined)
    .groupBy(networkInterfaces.deviceId);
  return new Map(rows.map((r) => [r.deviceId, { ...r, inBps: r.inBps === null ? null : Number(r.inBps), outBps: r.outBps === null ? null : Number(r.outBps) }]));
}

export async function listDevices(ctx: Ctx, opts: { q?: string; status?: DeviceStatus[] } = {}): Promise<NetworkDevice[]> {
  const rows = await ctx.db.select().from(networkDevices).orderBy(asc(networkDevices.name));
  const totals = await interfaceTotals(ctx);
  const q = opts.q?.trim().toLowerCase();
  return rows
    .filter((r) => !opts.status?.length || opts.status.includes(r.status as DeviceStatus))
    .filter(
      (r) =>
        !q ||
        [r.name, r.host, r.sysName, r.sysDescr, r.vendor, r.sysLocation, ...Object.entries(r.tags ?? {}).map(([k, v]) => `${k}:${v}`)].some((s) =>
          s?.toLowerCase().includes(q),
        ),
    )
    .map((r) => deviceView(r, totals.get(r.id)));
}

export async function getDevice(ctx: Ctx, id: string): Promise<NetworkDevice | null> {
  const [row] = await ctx.db.select().from(networkDevices).where(eq(networkDevices.id, id));
  if (!row) return null;
  return deviceView(row, (await interfaceTotals(ctx, [id])).get(id));
}

export async function deviceDetail(ctx: Ctx, id: string): Promise<NetworkDeviceDetail | null> {
  const [row] = await ctx.db.select().from(networkDevices).where(eq(networkDevices.id, id));
  if (!row) return null;
  const ip = normalizeIp(row.host);
  const [ifaces, exporter, traps] = await Promise.all([
    ctx.db.select().from(networkInterfaces).where(eq(networkInterfaces.deviceId, id)).orderBy(asc(networkInterfaces.ifIndex)),
    ip ? ctx.db.select({ ip: networkExporters.ip, formats: networkExporters.formats }).from(networkExporters).where(eq(networkExporters.ip, ip)) : Promise.resolve([]),
    ctx.db.select().from(networkTraps).where(eq(networkTraps.deviceId, id)).orderBy(desc(networkTraps.receivedAt)).limit(20),
  ]);
  const totals = (await interfaceTotals(ctx, [id])).get(id);
  return {
    ...deviceView(row, totals),
    interfaces: ifaces.map(interfaceView),
    exporter: exporter[0] ? { ip: exporter[0].ip, formats: (exporter[0].formats ?? []) as FlowFormat[] } : null,
    recentTraps: traps.map(trapView),
  };
}

// ---------------------------------------------------------------- polling

/** Where SNMP requests for host:port really go; null sends them there (the demo's simulated agents). */
export type SnmpRoute = (host: string, port: number) => { host: string; port: number } | null;
const snmpRoutes = new WeakMap<Ctx, SnmpRoute>();

/** Routes this instance's SNMP requests (polls, tests, discovery); null restores direct requests. */
export function setSnmpRoute(ctx: Ctx, route: SnmpRoute | null): void {
  if (route) snmpRoutes.set(ctx, route);
  else snmpRoutes.delete(ctx);
}

export function routedTarget(ctx: Ctx, target: SnmpTarget): SnmpTarget {
  const via = snmpRoutes.get(ctx)?.(target.host, target.port);
  return via ? { ...target, via } : target;
}

function targetOf(ctx: Ctx, d: Pick<DeviceRow, 'host' | 'port' | 'version' | 'community' | 'timeoutMs' | 'retries'>): SnmpTarget {
  return routedTarget(ctx, {
    host: d.host,
    port: d.port,
    version: d.version === '1' ? '1' : '2c',
    community: d.community ? openValue(ctx.secret, d.community) : '',
    timeoutMs: d.timeoutMs,
    retries: d.retries,
  });
}

interface SystemInfo {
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
interface Counters {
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

interface PolledInterface {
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

interface Snapshot extends SystemInfo {
  at: number;
  profile: DeviceProfile;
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

async function readDevice(client: SnmpClient, target: SnmpTarget, profileId: string): Promise<Snapshot> {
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
  return { ...sys, at, profile, ...health, interfaces };
}

interface Rates {
  inBps: number | null;
  outBps: number | null;
  inPps: number | null;
  outPps: number | null;
  inErrors: number | null;
  outErrors: number | null;
  inDiscards: number | null;
  outDiscards: number | null;
}

const NO_RATES: Rates = { inBps: null, outBps: null, inPps: null, outPps: null, inErrors: null, outErrors: null, inDiscards: null, outDiscards: null };

/** Counter increase between two polls: 32-bit counters wrap, a 64-bit counter that went down was reset. */
export function counterDelta(curr: number | undefined, prev: number | undefined, wide: boolean): number | null {
  if (curr === undefined || prev === undefined || curr === null || prev === null) return null;
  const d = curr - prev;
  if (d >= 0) return d;
  return wide ? null : d + WRAP32;
}

/** Per-second rates from two counter snapshots (none across a reboot or a counter width change). */
export function interfaceRates(prev: Partial<Counters> | null | undefined, curr: Counters, speedBps: number | null): Rates {
  if (!prev?.at) return NO_RATES;
  const seconds = (curr.at - prev.at) / 1000;
  if (seconds < 1) return NO_RATES;
  if (curr.uptime !== undefined && prev.uptime !== undefined && curr.uptime < prev.uptime) return NO_RATES;
  const octetsWide = curr.hcOctets === 1;
  const pktsWide = curr.hcPkts === 1;
  const sameOctets = (prev.hcOctets ?? 0) === (curr.hcOctets ?? 0);
  const samePkts = (prev.hcPkts ?? 0) === (curr.hcPkts ?? 0);
  const rate = (c: number | undefined, p: number | undefined, wide: boolean, same: boolean, scale = 1) => {
    if (!same) return null;
    const d = counterDelta(c, p, wide);
    return d === null ? null : (d * scale) / seconds;
  };
  let inBps = rate(curr.inOctets, prev.inOctets, octetsWide, sameOctets, 8);
  let outBps = rate(curr.outOctets, prev.outOctets, octetsWide, sameOctets, 8);
  // A wrapped 32-bit counter that implies more than twice the link speed was a discontinuity.
  if (speedBps && inBps !== null && inBps > speedBps * 2) inBps = null;
  if (speedBps && outBps !== null && outBps > speedBps * 2) outBps = null;
  return {
    inBps,
    outBps,
    inPps: rate(curr.inPkts, prev.inPkts, pktsWide, samePkts),
    outPps: rate(curr.outPkts, prev.outPkts, pktsWide, samePkts),
    inErrors: rate(curr.inErrors, prev.inErrors, false, true),
    outErrors: rate(curr.outErrors, prev.outErrors, false, true),
    inDiscards: rate(curr.inDiscards, prev.inDiscards, false, true),
    outDiscards: rate(curr.outDiscards, prev.outDiscards, false, true),
  };
}

/** Admin up but operationally down: what pages (admin down is intentional). */
const isDown = (i: Pick<InterfaceRow, 'adminStatus' | 'operStatus'>) => i.adminStatus === 'up' && (i.operStatus === 'down' || i.operStatus === 'lowerLayerDown');

/** Delay before the next poll: the interval, then backing off once the device has been paged. */
export function nextPollDelayMs(intervalSeconds: number, failures: number): number {
  const base = intervalSeconds * 1000;
  if (failures <= UNREACHABLE_AFTER) return base;
  return Math.min(base * 2 ** (failures - UNREACHABLE_AFTER), Math.max(base, MAX_BACKOFF_MS));
}

export interface PollOutcome {
  ok: boolean;
  status: DeviceStatus;
  error: string | null;
  interfaces: number;
  pollMs: number;
}

const polling = new WeakMap<Ctx, Set<string>>();

/** Polls one device now (serialized with edits and other polls of the same device). */
export async function pollDevice(ctx: Ctx, id: string, client?: SnmpClient): Promise<PollOutcome> {
  let active = polling.get(ctx);
  if (!active) polling.set(ctx, (active = new Set()));
  active.add(id);
  const own = client ?? new SnmpClient();
  try {
    return await ctx.mutex.run(`network:device:${id}`, async () => {
      const [device] = await ctx.db.select().from(networkDevices).where(eq(networkDevices.id, id));
      if (!device) throw notFound('Device');
      const started = Date.now();
      let snapshot: Snapshot;
      try {
        snapshot = await readDevice(own, targetOf(ctx, device), device.profile);
      } catch (err) {
        return recordFailure(ctx, device, describeSnmpError(err), Date.now() - started);
      }
      return recordSuccess(ctx, device, snapshot, Date.now() - started);
    });
  } finally {
    active.delete(id);
    if (!client) await own.close();
  }
}

/** Polls every enabled device whose next poll is due (leader loop). */
export async function pollDueDevices(ctx: Ctx, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select({ id: networkDevices.id })
    .from(networkDevices)
    .where(and(eq(networkDevices.enabled, true), or(isNull(networkDevices.nextPollAt), lte(networkDevices.nextPollAt, now))))
    .orderBy(asc(networkDevices.nextPollAt))
    .limit(POLL_BATCH);
  const active = polling.get(ctx);
  const ids = due.map((d) => d.id).filter((id) => !active?.has(id));
  if (!ids.length) return 0;
  const client = new SnmpClient();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++]!;
      try {
        await pollDevice(ctx, id, client);
      } catch (err) {
        ctx.log.warn(`network: polling device ${id} failed: ${errorMessage(err)}`);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(POLL_CONCURRENCY, ids.length) }, worker));
  } finally {
    await client.close();
  }
  return ids.length;
}

function metricTags(device: DeviceRow, vendor: string | null): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(device.tags ?? {})) if (k !== 'host' && k !== 'device') tags[k] = v;
  tags.device = device.name;
  if (vendor) tags.vendor = vendor.toLowerCase();
  return tags;
}

async function emit(ctx: Ctx, samples: MetricSampleInput[]): Promise<void> {
  if (!samples.length) return;
  try {
    const res = await writeMetrics(ctx, samples);
    if (res.rejected) ctx.log.debug(`network: ${res.rejected} device metric samples rejected`);
  } catch (err) {
    ctx.log.warn(`network: storing device metrics failed: ${errorMessage(err)}`);
  }
}

async function event(ctx: Ctx, device: DeviceRow, title: string, alertType: EventAlertType, text = '', tags: Record<string, string> = {}): Promise<void> {
  try {
    await writeChangeEvent(ctx, {
      ts: Date.now(),
      kind: 'infrastructure',
      title,
      text,
      service: device.tags?.service ?? null,
      tags: { source: 'snmp', device: device.name, ...tags },
      source: 'snmp',
      alertType,
      url: `/network/devices/${device.id}`,
      aggregationKey: `network:device:${device.id}`,
      meta: { deviceId: device.id },
    });
  } catch (err) {
    ctx.log.warn(`network: writing a change event for ${device.name} failed: ${errorMessage(err)}`);
  }
}

async function recordFailure(ctx: Ctx, device: DeviceRow, error: string, pollMs: number): Promise<PollOutcome> {
  const now = new Date();
  const failures = device.failures + 1;
  const wentDown = device.status !== 'down';
  const [row] = await ctx.db
    .update(networkDevices)
    .set({
      status: 'down',
      failures,
      lastError: error,
      lastPollAt: now,
      nextPollAt: new Date(now.getTime() + nextPollDelayMs(device.intervalSeconds, failures)),
      pollMs,
      lastChangeAt: wentDown ? now : device.lastChangeAt,
      updatedAt: now,
    })
    .where(eq(networkDevices.id, device.id))
    .returning();
  await emit(ctx, [{ name: 'snmp.device.reachable', kind: 'gauge', timestamp: now.getTime(), value: 0, tags: metricTags(device, device.vendor) }]);
  if (wentDown && device.status !== 'pending') await event(ctx, device, `${device.name} is unreachable over SNMP`, 'error', error, { status: 'down' });
  if (device.serviceId && failures >= UNREACHABLE_AFTER) {
    await syncAlerts(ctx, device.serviceId, row!, [unreachableAlert(row!, error)], 'keep');
  }
  return { ok: false, status: 'down', error, interfaces: 0, pollMs };
}

const UPSERT_COLUMNS = [
  'name',
  'alias',
  'descr',
  'type',
  'mac',
  'speedBps',
  'mtu',
  'adminStatus',
  'operStatus',
  'inBps',
  'outBps',
  'inPps',
  'outPps',
  'inErrors',
  'outErrors',
  'inDiscards',
  'outDiscards',
  'counters',
  'lastChangeAt',
  'updatedAt',
] as const;

const upsertSet = Object.fromEntries(UPSERT_COLUMNS.map((k) => [k, sql.raw(`excluded."${networkInterfaces[k].name}"`)]));

async function recordSuccess(ctx: Ctx, device: DeviceRow, s: Snapshot, pollMs: number): Promise<PollOutcome> {
  const now = new Date(s.at);
  const prevRows = await ctx.db.select().from(networkInterfaces).where(eq(networkInterfaces.deviceId, device.id));
  const prevByIndex = new Map(prevRows.map((r) => [r.ifIndex, r]));
  const vendor = vendorOf(s.sysObjectId) ?? s.profile.vendor ?? null;
  const rows: (typeof networkInterfaces.$inferInsert)[] = [];
  const changes: { iface: PolledInterface; prev: InterfaceRow }[] = [];
  for (const i of s.interfaces) {
    const prev = prevByIndex.get(i.ifIndex);
    const rates = interfaceRates(prev?.counters as Partial<Counters> | undefined, i.counters, i.speedBps);
    const changed = !!prev && (prev.operStatus !== i.operStatus || prev.adminStatus !== i.adminStatus);
    if (changed) changes.push({ iface: i, prev: prev! });
    const lastChangeAt = changed ? (i.changedAt && i.changedAt > (prev!.lastChangeAt?.getTime() ?? 0) ? new Date(i.changedAt) : now) : (prev?.lastChangeAt ?? (i.changedAt ? new Date(i.changedAt) : null));
    rows.push({
      deviceId: device.id,
      ifIndex: i.ifIndex,
      name: i.name,
      alias: i.alias,
      descr: i.descr,
      type: i.type,
      mac: i.mac,
      speedBps: i.speedBps,
      mtu: i.mtu,
      adminStatus: i.adminStatus,
      operStatus: i.operStatus,
      // New interfaces page only if they were up when first seen (unused ports stay quiet).
      alerting: prev ? prev.alerting : i.operStatus === 'up',
      ...rates,
      counters: i.counters as unknown as Record<string, number>,
      lastChangeAt,
      updatedAt: now,
    });
  }
  for (let i = 0; i < rows.length; i += 500) {
    await ctx.db
      .insert(networkInterfaces)
      .values(rows.slice(i, i + 500))
      .onConflictDoUpdate({ target: [networkInterfaces.deviceId, networkInterfaces.ifIndex], set: upsertSet });
  }
  // Interfaces the agent no longer lists (removed line cards, deleted VLAN interfaces).
  if (rows.length && prevRows.length) {
    await ctx.db.delete(networkInterfaces).where(
      and(
        eq(networkInterfaces.deviceId, device.id),
        notInArray(
          networkInterfaces.ifIndex,
          rows.map((r) => r.ifIndex),
        ),
      ),
    );
  }
  const current = rows as InterfaceRow[];
  const downAlerting = current.filter((r) => r.alerting && isDown(r));
  const status: DeviceStatus = downAlerting.length ? 'warning' : 'up';
  const statusChanged = status !== device.status;
  const [row] = await ctx.db
    .update(networkDevices)
    .set({
      status,
      sysName: s.sysName,
      sysDescr: s.sysDescr,
      sysObjectId: s.sysObjectId,
      sysLocation: s.sysLocation,
      sysContact: s.sysContact,
      vendor,
      uptimeSeconds: s.uptimeTicks === null ? null : s.uptimeTicks / 100,
      cpuPct: s.cpuPct,
      memPct: s.memPct,
      lastPollAt: now,
      lastOkAt: now,
      nextPollAt: new Date(Date.now() + nextPollDelayMs(device.intervalSeconds, 0)),
      failures: 0,
      lastError: null,
      pollMs,
      lastChangeAt: statusChanged ? now : device.lastChangeAt,
      updatedAt: now,
    })
    .where(eq(networkDevices.id, device.id))
    .returning();

  // Metrics: device health and admin-up interfaces (unused ports would only add series).
  const t = s.at;
  const tags = metricTags(device, vendor);
  const samples: MetricSampleInput[] = [
    { name: 'snmp.device.reachable', kind: 'gauge', timestamp: t, value: 1, tags },
    { name: 'snmp.device.poll_duration', kind: 'gauge', timestamp: t, value: pollMs, tags, unit: 'millisecond' },
    { name: 'snmp.device.interfaces_down', kind: 'gauge', timestamp: t, value: current.filter(isDown).length, tags },
  ];
  if (s.uptimeTicks !== null) samples.push({ name: 'snmp.device.uptime', kind: 'gauge', timestamp: t, value: s.uptimeTicks / 100, tags, unit: 'second' });
  if (s.cpuPct !== null) samples.push({ name: 'snmp.device.cpu', kind: 'gauge', timestamp: t, value: s.cpuPct, tags, unit: 'percent' });
  if (s.memPct !== null) samples.push({ name: 'snmp.device.memory', kind: 'gauge', timestamp: t, value: s.memPct, tags, unit: 'percent' });
  for (const r of current) {
    if (r.adminStatus !== 'up') continue;
    const itags = { ...tags, interface: r.name || `if${r.ifIndex}`, if_index: String(r.ifIndex) };
    samples.push({ name: 'snmp.interface.status', kind: 'gauge', timestamp: t, value: r.operStatus === 'up' ? 1 : 0, tags: itags });
    const put = (name: string, v: number | null | undefined, unit: string) => {
      if (v !== null && v !== undefined && Number.isFinite(v)) samples.push({ name, kind: 'gauge', timestamp: t, value: v, tags: itags, unit });
    };
    put('snmp.interface.in_bps', r.inBps, 'bit/second');
    put('snmp.interface.out_bps', r.outBps, 'bit/second');
    put('snmp.interface.in_pps', r.inPps, 'packet/second');
    put('snmp.interface.out_pps', r.outPps, 'packet/second');
    put('snmp.interface.in_errors', r.inErrors, 'error/second');
    put('snmp.interface.out_errors', r.outErrors, 'error/second');
    put('snmp.interface.in_discards', r.inDiscards, 'packet/second');
    put('snmp.interface.out_discards', r.outDiscards, 'packet/second');
    put('snmp.interface.in_utilization', utilization(r.inBps ?? null, r.speedBps ?? null), 'percent');
    put('snmp.interface.out_utilization', utilization(r.outBps ?? null, r.speedBps ?? null), 'percent');
  }
  await emit(ctx, samples);

  // Change events: reachability and interface transitions.
  if (device.status === 'down') await event(ctx, device, `${device.name} is reachable again`, 'success', '', { status });
  const notable = changes.filter((c) => c.prev.alerting || c.iface.operStatus === 'up');
  for (const c of notable.slice(0, MAX_INTERFACE_EVENTS)) {
    const label = c.iface.alias ? `${c.iface.name} (${c.iface.alias})` : c.iface.name;
    const down = isDown(c.iface);
    const state = c.iface.adminStatus === 'down' ? 'administratively down' : c.iface.operStatus;
    await event(ctx, device, `${device.name}: interface ${label} is ${state}`, down ? 'error' : c.iface.operStatus === 'up' ? 'success' : 'info', `${c.prev.adminStatus}/${c.prev.operStatus} → ${c.iface.adminStatus}/${c.iface.operStatus}`, {
      interface: c.iface.name,
    });
  }
  if (notable.length > MAX_INTERFACE_EVENTS) {
    await event(ctx, device, `${device.name}: ${notable.length - MAX_INTERFACE_EVENTS} more interfaces changed state`, 'warning');
  }

  if (row!.serviceId) await syncAlerts(ctx, row!.serviceId, row!, row!.alertInterfaces ? interfaceAlerts(row!, current) : [], 'resolve');
  return { ok: true, status, error: null, interfaces: current.length, pollMs };
}

// ---------------------------------------------------------------- paging

interface DesiredAlert {
  dedupKey: string;
  /** Start of the condition: an alert created since then (even if resolved by hand) is not re-opened. */
  since: Date;
  summary: string;
  details: string;
}

const deviceKey = (id: string) => `network:device:${id}`;
const interfaceKeyPrefix = (id: string) => `network:device:${id}:if:`;

function unreachableAlert(d: DeviceRow, error: string): DesiredAlert {
  return {
    dedupKey: deviceKey(d.id),
    since: d.lastChangeAt ?? new Date(),
    summary: `${d.name} is unreachable over SNMP`,
    details: `${d.failures} consecutive polls of ${d.host}:${d.port} failed.\nLast error: ${error}`,
  };
}

function interfaceAlerts(d: DeviceRow, ifaces: Pick<InterfaceRow, 'ifIndex' | 'name' | 'alias' | 'alerting' | 'adminStatus' | 'operStatus' | 'lastChangeAt'>[]): DesiredAlert[] {
  return ifaces
    .filter((i) => i.alerting && isDown(i))
    .map((i) => ({
      dedupKey: `${interfaceKeyPrefix(d.id)}${i.ifIndex}`,
      since: i.lastChangeAt ?? new Date(0),
      summary: `${d.name}: interface ${i.name}${i.alias ? ` (${i.alias})` : ''} is ${i.operStatus}`,
      details: `Interface ${i.name} (ifIndex ${i.ifIndex}) on ${d.name} (${d.host}) is administratively up but operationally ${i.operStatus}.`,
    }));
}

/**
 * Brings the device's alerts on a service in line with what should be open: missing ones are
 * created (unless one was already raised for the same occurrence), and with `resolve` the open
 * alerts under `scope` that are no longer wanted are resolved.
 */
async function syncAlerts(ctx: Ctx, serviceId: string, device: DeviceRow, desired: DesiredAlert[], mode: 'resolve' | 'keep', scope = deviceKey(device.id)): Promise<void> {
  try {
    const oldest = desired.reduce((m, d) => (d.since < m ? d.since : m), new Date());
    const existing = await ctx.db
      .select({ dedupKey: alerts.dedupKey, status: alerts.status, createdAt: alerts.createdAt })
      .from(alerts)
      .where(
        and(
          eq(alerts.serviceId, serviceId),
          or(eq(alerts.dedupKey, scope), like(alerts.dedupKey, `${scope.replace(/[%_\\]/g, '\\$&')}${scope.endsWith(':') ? '' : ':'}%`)),
          or(ne(alerts.status, 'resolved'), gte(alerts.createdAt, oldest)),
        ),
      );
    const wanted = new Set(desired.map((d) => d.dedupKey));
    for (const d of desired) {
      const raised = existing.some((e) => e.dedupKey === d.dedupKey && (e.status !== 'resolved' || e.createdAt >= d.since));
      if (raised) continue;
      await createAlert(ctx, {
        serviceId,
        summary: d.summary,
        details: d.details,
        severity: device.severity as 'high',
        source: 'network',
        dedupKey: d.dedupKey,
        meta: { deviceId: device.id, url: `/network/devices/${device.id}` },
      });
    }
    if (mode === 'resolve') {
      const stale = new Set(existing.filter((e) => e.status !== 'resolved' && !wanted.has(e.dedupKey)).map((e) => e.dedupKey));
      for (const key of stale) await resolveServiceAlerts(ctx, serviceId, key, 'network');
    }
  } catch (err) {
    ctx.log.warn(`network: updating alerts for ${device.name} failed: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------- connection test

/** Tries the SNMP settings without saving them (a masked community uses the stored device's). */
export async function testDevice(
  ctx: Ctx,
  input: Pick<DeviceInput, 'host' | 'port' | 'version' | 'community' | 'profile' | 'timeoutMs' | 'retries'> & { deviceId?: string },
): Promise<DeviceTestResult> {
  let community = input.community ?? 'public';
  if (community === SECRET_MASK) {
    if (!input.deviceId) throw badRequest('Enter the community string');
    const [d] = await ctx.db.select({ community: networkDevices.community }).from(networkDevices).where(eq(networkDevices.id, input.deviceId));
    if (!d) throw notFound('Device');
    community = d.community ? openValue(ctx.secret, d.community) : '';
  }
  const target = routedTarget(ctx, {
    host: input.host,
    port: input.port ?? 161,
    version: input.version ?? '2c',
    community,
    timeoutMs: input.timeoutMs ?? 2000,
    retries: input.retries ?? 0,
  });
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
      profile: pickProfile(sys.sysObjectId, input.profile ?? 'auto').id,
      interfaces,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: describeSnmpError(err),
      sysName: null,
      sysDescr: null,
      sysObjectId: null,
      vendor: null,
      profile: null,
      interfaces: null,
    };
  } finally {
    await client.close();
  }
}

/** Probes one address for discovery (system group only, short timeout). */
export async function probeAgent(
  client: SnmpClient,
  target: SnmpTarget,
): Promise<{ sys: SystemInfo; latencyMs: number; profile: string; vendor: string | null } | null> {
  const started = Date.now();
  try {
    const sys = await readSystem(client, target);
    return { sys, latencyMs: Date.now() - started, profile: pickProfile(sys.sysObjectId).id, vendor: vendorOf(sys.sysObjectId) };
  } catch {
    return null;
  }
}
