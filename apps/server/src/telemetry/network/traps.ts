// SNMP trap receiver: v1 traps, v2c traps and informs (acknowledged) arriving on the collector
// sockets are decoded, named, graded and stored in network_traps. Traps of the configured severity
// become change events, critical ones page the sending device's service (recovery traps resolve
// them) and link traps make the poller refresh the device right away.
import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import { networkDevices, networkInterfaces, networkTraps } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import type { EventAlertType } from '../../shared/insights';
import type { NetworkTrap, TrapSeverity, TrapVarbind } from '../../shared/network';
import { writeChangeEvent } from '../insights/events';
import { decodeMessage, encodeMessage, isTrapV1, numberOf, PDU, plainValue, textOf, type SnmpMessage, type Varbind } from './ber';
import { networkEnricher } from './enrich';
import { normalizeIp } from './ip';
import { IF, IFX, nameOid, SYSTEM, TRAP, trapInfo, v1TrapOid } from './oids';
import { cachedNetworkSettings } from './settings';

const SEVERITY_RANK: Record<TrapSeverity, number> = { info: 0, ok: 1, warning: 2, critical: 3 };
const ALERT_TYPE: Record<TrapSeverity, EventAlertType> = { critical: 'error', warning: 'warning', ok: 'success', info: 'info' };
const MAX_BUFFER = 5_000;
const BUCKET_CAPACITY = 200;
const BUCKET_REFILL_PER_SEC = 50;

export interface DecodedTrap {
  receivedAt: number;
  sourceIp: string;
  community: string;
  version: '1' | '2c' | 'inform';
  trapOid: string;
  trapName: string;
  severity: TrapSeverity;
  uptimeSeconds: number | null;
  /** Payload varbinds (sysUpTime and snmpTrapOID removed). */
  varbinds: Varbind[];
  /** v1 agent address, or snmpTrapAddress when the trap was relayed. */
  agentAddr: string | null;
}

/** Decodes a trap or inform message; null for other PDUs. */
export function parseTrap(msg: SnmpMessage, sourceIp: string, receivedAt = Date.now()): DecodedTrap | null {
  const pdu = msg.pdu;
  if (isTrapV1(pdu)) {
    const trapOid = v1TrapOid(pdu.enterprise, pdu.genericTrap, pdu.specificTrap);
    const info = trapInfo(trapOid);
    return {
      receivedAt,
      sourceIp,
      community: msg.community,
      version: '1',
      trapOid,
      trapName: info.name,
      severity: info.severity,
      uptimeSeconds: pdu.timestamp / 100,
      varbinds: pdu.varbinds,
      agentAddr: pdu.agentAddr && pdu.agentAddr !== '0.0.0.0' ? pdu.agentAddr : null,
    };
  }
  if (pdu.type !== PDU.trapV2 && pdu.type !== PDU.inform) return null;
  let uptime: number | null = null;
  let trapOid: string | null = null;
  let agentAddr: string | null = null;
  const payload: Varbind[] = [];
  for (const vb of pdu.varbinds) {
    if (vb.oid === SYSTEM.sysUpTime && uptime === null) uptime = numberOf(vb.value);
    else if (vb.oid === TRAP.snmpTrapOID && vb.value.type === 'oid' && trapOid === null) trapOid = vb.value.value;
    else {
      if (vb.oid === '1.3.6.1.6.3.18.1.3.0' && vb.value.type === 'ipaddress') agentAddr = vb.value.value;
      payload.push(vb);
    }
  }
  if (!trapOid) return null;
  const info = trapInfo(trapOid);
  return {
    receivedAt,
    sourceIp,
    community: msg.community,
    version: pdu.type === PDU.inform ? 'inform' : '2c',
    trapOid,
    trapName: info.name,
    severity: info.severity,
    uptimeSeconds: uptime === null ? null : uptime / 100,
    varbinds: payload,
    agentAddr,
  };
}

const ifIndexOf = (vbs: Varbind[]): number | null => {
  for (const vb of vbs) {
    for (const col of [IF.ifIndex, IF.ifAdminStatus, IF.ifOperStatus, IF.ifDescr, IFX.ifName]) {
      if (vb.oid.startsWith(`${col}.`)) return Number(vb.oid.slice(col.length + 1));
    }
  }
  return null;
};

const textVarbind = (vbs: Varbind[], ...roots: string[]): string | null => {
  for (const vb of vbs) if (roots.some((r) => vb.oid === r || vb.oid.startsWith(`${r}.`))) return textOf(vb.value);
  return null;
};

const varbindUnder = (vbs: Varbind[], root: string): Varbind | undefined => vbs.find((vb) => vb.oid === root || vb.oid.startsWith(`${root}.`));

const OSPF_NBR_STATES = ['', 'down', 'attempt', 'init', 'twoWay', 'exchangeStart', 'exchange', 'loading', 'full'];
const CCM_PLACES = ['', 'erase', 'commandSource', 'running', 'startup', 'local', 'TFTP', 'RCP', 'FTP', 'SCP'];

/** The BGP peer of a BGP notification (index of bgpPeerTable entries, or bgpPeerRemoteAddr). */
function bgpPeer(vbs: Varbind[]): string | null {
  for (const vb of vbs) {
    if (vb.oid.startsWith('1.3.6.1.2.1.15.3.1.7.') && vb.value.type === 'ipaddress') return vb.value.value;
    const m = /^1\.3\.6\.1\.2\.1\.15\.3\.1\.\d+\.(\d+\.\d+\.\d+\.\d+)$/.exec(vb.oid);
    if (m) return m[1]!;
  }
  return null;
}

/** One-line description of a trap ("Interface Gi0/1 (ifIndex 3) is down"). */
export function summarizeTrap(t: Pick<DecodedTrap, 'trapName' | 'varbinds'>, ifName?: string | null): string {
  const vbs = t.varbinds;
  switch (t.trapName) {
    case 'linkDown':
    case 'linkUp': {
      const ifIndex = ifIndexOf(vbs);
      const name = ifName ?? textVarbind(vbs, IFX.ifName, IF.ifDescr);
      const label = name ? `${name}${ifIndex !== null ? ` (ifIndex ${ifIndex})` : ''}` : ifIndex !== null ? `ifIndex ${ifIndex}` : 'An interface';
      return `Interface ${label} is ${t.trapName === 'linkDown' ? 'down' : 'up'}`;
    }
    case 'coldStart':
      return 'Device restarted (cold start)';
    case 'warmStart':
      return 'Device reinitialized (warm start)';
    case 'authenticationFailure':
      return 'SNMP request with a wrong community rejected';
    case 'bgpBackwardTransition':
    case 'bgpBackwardTransNotification': {
      const peer = bgpPeer(vbs);
      return `BGP session${peer ? ` with ${peer}` : ''} left Established`;
    }
    case 'bgpEstablished':
    case 'bgpEstablishedNotification': {
      const peer = bgpPeer(vbs);
      return `BGP session${peer ? ` with ${peer}` : ''} established`;
    }
    case 'clogMessageGenerated': {
      const name = textVarbind(vbs, '1.3.6.1.4.1.9.9.41.1.2.3.1.4');
      const text = textVarbind(vbs, '1.3.6.1.4.1.9.9.41.1.2.3.1.5');
      return [name, text].filter(Boolean).join(': ') || 'Syslog message';
    }
    case 'ospfNbrStateChange': {
      const state = varbindUnder(vbs, '1.3.6.1.2.1.14.10.1.6');
      const rtrId = varbindUnder(vbs, '1.3.6.1.2.1.14.10.1.3');
      const neighbor = rtrId?.value.type === 'ipaddress' ? rtrId.value.value : state ? /(\d+\.\d+\.\d+\.\d+)\.\d+$/.exec(state.oid)?.[1] : null;
      const n = numberOf(state?.value);
      const name = n !== null ? (OSPF_NBR_STATES[n] ?? `state ${n}`) : null;
      return `OSPF neighbor${neighbor ? ` ${neighbor}` : ''} ${name ? `is now ${name}` : 'changed state'}`;
    }
    case 'ciscoConfigManEvent': {
      const by = numberOf(varbindUnder(vbs, '1.3.6.1.4.1.9.9.43.1.1.6.1.3')?.value);
      const to = numberOf(varbindUnder(vbs, '1.3.6.1.4.1.9.9.43.1.1.6.1.5')?.value);
      const via = by === 1 ? ' from the CLI' : by === 2 ? ' over SNMP' : '';
      return `Configuration changed${via}${to !== null && CCM_PLACES[to] ? ` (${CCM_PLACES[to]} config)` : ''}`;
    }
    case 'entConfigChange':
      return 'Hardware inventory changed';
    case 'fgTrapHaSwitch':
      return 'HA cluster failover: a new primary took over';
  }
  const text = vbs.map((vb) => (vb.value.type === 'octets' ? textOf(vb.value) : null)).find((s) => s && /[a-z]{3}/i.test(s));
  return text ? `${t.trapName}: ${text.slice(0, 200)}` : t.trapName;
}

export function trapVarbinds(vbs: Varbind[]): TrapVarbind[] {
  return vbs.slice(0, 64).map((vb) => {
    const value = plainValue(vb.value);
    return { oid: vb.oid, name: nameOid(vb.oid), type: vb.value.type, value: typeof value === 'string' ? value.slice(0, 1000) : value };
  });
}

/** Alert identity for critical traps and their recoveries (link traps are left to the poller). */
function alertKey(t: DecodedTrap): { family: string; instance: string } | null {
  switch (t.trapName) {
    case 'linkDown':
    case 'linkUp':
      return null;
    case 'bgpBackwardTransition':
    case 'bgpBackwardTransNotification':
    case 'bgpEstablished':
    case 'bgpEstablishedNotification':
      return { family: 'bgp', instance: bgpPeer(t.varbinds) ?? '' };
    case 'fgTrapVpnTunDown':
    case 'fgTrapVpnTunUp':
      return { family: 'vpn', instance: t.varbinds.map((vb) => textOf(vb.value)).find((s) => s && s.length < 100) ?? '' };
  }
  return { family: t.trapName, instance: String(ifIndexOf(t.varbinds) ?? '') };
}

interface Buffered extends DecodedTrap {
  deviceId: string | null;
  sourceName: string | null;
}

export function trapView(row: typeof networkTraps.$inferSelect): NetworkTrap {
  return {
    id: row.id,
    receivedAt: row.receivedAt.toISOString(),
    sourceIp: row.sourceIp,
    deviceId: row.deviceId,
    sourceName: row.sourceName,
    version: row.version === '1' || row.version === 'inform' ? row.version : '2c',
    trapOid: row.trapOid,
    trapName: row.trapName,
    severity: row.severity as TrapSeverity,
    summary: row.summary,
    uptimeSeconds: row.uptimeSeconds,
    varbinds: row.varbinds ?? [],
  };
}

export interface TrapStats {
  received: number;
  stored: number;
  rejected: number;
  rateLimited: number;
}

export class TrapReceiver {
  private buffer: Buffered[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<unknown> = Promise.resolve();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  readonly stats: TrapStats = { received: 0, stored: 0, rejected: 0, rateLimited: 0 };

  constructor(private readonly ctx: Ctx) {}

  /**
   * Handles one SNMP datagram; `reply` sends the acknowledgement of an inform.
   * Returns false when the datagram was dropped (undecodable, not a trap, bad community, rate limited).
   */
  handle(buf: Buffer, sourceAddress: string, reply?: (msg: Buffer) => void, now = Date.now()): boolean {
    let msg: SnmpMessage;
    try {
      msg = decodeMessage(buf);
    } catch {
      return false;
    }
    const sourceIp = normalizeIp(sourceAddress) ?? sourceAddress;
    const trap = parseTrap(msg, sourceIp, now);
    if (!trap) return false;
    const allowed = cachedNetworkSettings(this.ctx).trapCommunities;
    if (allowed.length && !allowed.includes(trap.community)) {
      this.stats.rejected++;
      return false;
    }
    if (!this.take(sourceIp, now)) {
      this.stats.rateLimited++;
      return false;
    }
    this.stats.received++;
    if (trap.version === 'inform' && reply && !isTrapV1(msg.pdu)) {
      try {
        reply(encodeMessage({ version: msg.version, community: msg.community, pdu: { ...msg.pdu, type: PDU.response, errorStatus: 0, errorIndex: 0 } }));
      } catch (err) {
        this.ctx.log.debug(`network: acknowledging an inform from ${sourceIp} failed: ${errorMessage(err)}`);
      }
    }
    const enricher = networkEnricher(this.ctx);
    let info = enricher.lookup(sourceIp);
    if (!info.deviceId && trap.agentAddr) {
      const viaAgent = enricher.lookup(trap.agentAddr);
      if (viaAgent.deviceId || !info.name) info = viaAgent;
    }
    if (this.buffer.length >= MAX_BUFFER) this.buffer.shift();
    this.buffer.push({ ...trap, deviceId: info.deviceId ?? null, sourceName: info.name });
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, 250);
      this.timer.unref();
    }
    return true;
  }

  private take(ip: string, now: number): boolean {
    let b = this.buckets.get(ip);
    if (!b) {
      if (this.buckets.size > 10_000) this.buckets.clear();
      b = { tokens: BUCKET_CAPACITY, at: now };
      this.buckets.set(ip, b);
    }
    b.tokens = Math.min(BUCKET_CAPACITY, b.tokens + ((now - b.at) / 1000) * BUCKET_REFILL_PER_SEC);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens--;
    return true;
  }

  /** Stores the buffered traps (and their events, alerts and device refreshes). */
  flush(): Promise<number> {
    const run = this.flushing.then(() => this.flushOnce());
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(): Promise<number> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.buffer;
    this.buffer = [];
    if (!batch.length) return 0;
    try {
      return await this.store(batch);
    } catch (err) {
      this.ctx.log.warn(`network: storing ${batch.length} traps failed: ${errorMessage(err)}`);
      return 0;
    }
  }

  private async store(batch: Buffered[]): Promise<number> {
    const deviceIds = [...new Set(batch.map((t) => t.deviceId).filter((id): id is string => !!id))];
    const devices = deviceIds.length
      ? await this.ctx.db
          .select({ id: networkDevices.id, name: networkDevices.name, serviceId: networkDevices.serviceId, severity: networkDevices.severity, tags: networkDevices.tags })
          .from(networkDevices)
          .where(inArray(networkDevices.id, deviceIds))
      : [];
    const byId = new Map(devices.map((d) => [d.id, d]));
    const ifNames = new Map<string, string>();
    const linkKeys = batch
      .filter((t) => t.deviceId && (t.trapName === 'linkDown' || t.trapName === 'linkUp'))
      .map((t) => ({ deviceId: t.deviceId!, ifIndex: ifIndexOf(t.varbinds) }))
      .filter((k): k is { deviceId: string; ifIndex: number } => k.ifIndex !== null);
    for (const k of linkKeys) {
      if (ifNames.has(`${k.deviceId}|${k.ifIndex}`)) continue;
      const [row] = await this.ctx.db
        .select({ name: networkInterfaces.name, descr: networkInterfaces.descr })
        .from(networkInterfaces)
        .where(and(eq(networkInterfaces.deviceId, k.deviceId), eq(networkInterfaces.ifIndex, k.ifIndex)));
      if (row) ifNames.set(`${k.deviceId}|${k.ifIndex}`, row.name || row.descr);
    }
    const rows = batch.map((t) => {
      const device = t.deviceId ? byId.get(t.deviceId) : undefined;
      const ifIndex = t.trapName === 'linkDown' || t.trapName === 'linkUp' ? ifIndexOf(t.varbinds) : null;
      return {
        receivedAt: new Date(t.receivedAt),
        sourceIp: t.sourceIp,
        deviceId: device ? device.id : null,
        sourceName: device?.name ?? t.sourceName,
        version: t.version,
        trapOid: t.trapOid,
        trapName: t.trapName,
        severity: t.severity,
        summary: summarizeTrap(t, ifIndex !== null && device ? ifNames.get(`${device.id}|${ifIndex}`) : null),
        uptimeSeconds: t.uptimeSeconds,
        varbinds: trapVarbinds(t.varbinds),
      };
    });
    await this.ctx.db.insert(networkTraps).values(rows);
    this.stats.stored += rows.length;

    // Link traps: poll the device now so interface state (and paging) follows within seconds.
    const poke = [...new Set(batch.filter((t) => t.deviceId && /^link(Up|Down)$/.test(t.trapName)).map((t) => t.deviceId!))];
    if (poke.length) await this.ctx.db.update(networkDevices).set({ nextPollAt: new Date() }).where(inArray(networkDevices.id, poke));

    const threshold = cachedNetworkSettings(this.ctx).trapEvents;
    for (let i = 0; i < batch.length; i++) {
      const t = batch[i]!;
      const row = rows[i]!;
      const device = t.deviceId ? byId.get(t.deviceId) : undefined;
      try {
        if (threshold !== 'none' && SEVERITY_RANK[t.severity] >= SEVERITY_RANK[threshold]) {
          await writeChangeEvent(this.ctx, {
            ts: t.receivedAt,
            kind: 'infrastructure',
            title: `${row.sourceName ?? t.sourceIp}: ${row.summary}`,
            text: row.varbinds.map((v) => `${v.name ?? v.oid} = ${v.value ?? ''}`).join('\n'),
            service: device?.tags.service ?? null,
            tags: { source: 'snmp-trap', trap: t.trapName, severity: t.severity, ...(row.sourceName ? { device: row.sourceName } : {}) },
            source: 'snmp-trap',
            alertType: ALERT_TYPE[t.severity],
            url: device ? `/network/devices/${device.id}` : '/network/traps',
            aggregationKey: `network:trap:${t.sourceIp}:${t.trapName}`,
            meta: { trapOid: t.trapOid, sourceIp: t.sourceIp, deviceId: device?.id ?? null, version: t.version },
          });
        }
        if (device?.serviceId) await this.page(t, row.summary, device as { id: string; name: string; serviceId: string; severity: string });
      } catch (err) {
        this.ctx.log.warn(`network: handling trap ${t.trapName} from ${t.sourceIp} failed: ${errorMessage(err)}`);
      }
    }
    return rows.length;
  }

  /** Critical traps open an alert on the device's service; the matching recovery trap resolves it. */
  private async page(t: DecodedTrap, summary: string, device: { id: string; name: string; serviceId: string; severity: string }): Promise<void> {
    const key = alertKey(t);
    if (!key) return;
    const dedupKey = `network:trap:${device.id}:${key.family}${key.instance ? `:${key.instance}` : ''}`;
    if (t.severity === 'critical') {
      await createAlert(this.ctx, {
        serviceId: device.serviceId,
        summary: `${device.name}: ${summary}`,
        details: `SNMP ${t.trapName} trap from ${t.sourceIp}\n\n${trapVarbinds(t.varbinds)
          .map((v) => `${v.name ?? v.oid} = ${v.value ?? ''}`)
          .join('\n')}`,
        severity: device.severity as 'high',
        source: 'network',
        dedupKey,
        meta: { deviceId: device.id, trapOid: t.trapOid, url: `/network/devices/${device.id}` },
      });
    } else if (t.severity === 'ok') {
      await resolveServiceAlerts(this.ctx, device.serviceId, dedupKey, 'recovery trap');
    }
  }

  get pending(): number {
    return this.buffer.length;
  }

  async stop(): Promise<void> {
    await this.flush();
  }
}

const receivers = new WeakMap<Ctx, TrapReceiver>();

export function trapReceiver(ctx: Ctx): TrapReceiver {
  let r = receivers.get(ctx);
  if (!r) {
    r = new TrapReceiver(ctx);
    receivers.set(ctx, r);
  }
  return r;
}
