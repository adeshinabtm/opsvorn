// Device profiles: where each vendor exposes CPU and memory. Interfaces always come from IF-MIB.
import type { DeviceProfileInfo } from '../../shared/network';
import { numberOf, oidUnder } from './ber';
import { HOST_RESOURCES } from './oids';
import type { SnmpClient, SnmpTarget } from './snmp';

type CpuSource =
  | { kind: 'column'; oid: string; agg: 'avg' | 'max' }
  | { kind: 'scalar'; oid: string }
  /** 100 − idle (UCD-SNMP ssCpuIdle). */
  | { kind: 'idle'; oid: string };

type MemSource =
  | { kind: 'hrStorage' }
  | { kind: 'usedFree'; used: string; free: string }
  | { kind: 'pct'; oid: string; scalar: boolean };

export interface DeviceProfile extends DeviceProfileInfo {
  /** sysObjectID prefixes this profile applies to. */
  match: string[];
  cpu: CpuSource | null;
  memory: MemSource | null;
}

const HR_CPU: CpuSource = { kind: 'column', oid: HOST_RESOURCES.hrProcessorLoad, agg: 'avg' };
const HR_MEM: MemSource = { kind: 'hrStorage' };

export const DEVICE_PROFILES: DeviceProfile[] = [
  {
    id: 'cisco',
    name: 'Cisco IOS / IOS-XE / NX-OS',
    vendor: 'Cisco',
    description: 'CPU from CISCO-PROCESS-MIB (1-minute average), memory from CISCO-MEMORY-POOL-MIB.',
    match: ['1.3.6.1.4.1.9.'],
    cpu: { kind: 'column', oid: '1.3.6.1.4.1.9.9.109.1.1.1.1.7', agg: 'max' },
    memory: { kind: 'usedFree', used: '1.3.6.1.4.1.9.9.48.1.1.1.5', free: '1.3.6.1.4.1.9.9.48.1.1.1.6' },
  },
  {
    id: 'juniper',
    name: 'Juniper Junos',
    vendor: 'Juniper',
    description: 'CPU and memory of the routing engines from JUNIPER-MIB jnxOperatingTable.',
    match: ['1.3.6.1.4.1.2636.'],
    cpu: { kind: 'column', oid: '1.3.6.1.4.1.2636.3.1.13.1.8', agg: 'max' },
    memory: { kind: 'pct', oid: '1.3.6.1.4.1.2636.3.1.13.1.11', scalar: false },
  },
  {
    id: 'fortinet',
    name: 'Fortinet FortiGate',
    vendor: 'Fortinet',
    description: 'CPU and memory usage from FORTINET-FORTIGATE-MIB fgSystemInfo.',
    match: ['1.3.6.1.4.1.12356.'],
    cpu: { kind: 'scalar', oid: '1.3.6.1.4.1.12356.101.4.1.3.0' },
    memory: { kind: 'pct', oid: '1.3.6.1.4.1.12356.101.4.1.4.0', scalar: true },
  },
  {
    id: 'arista',
    name: 'Arista EOS',
    vendor: 'Arista',
    description: 'HOST-RESOURCES-MIB processor load and RAM storage.',
    match: ['1.3.6.1.4.1.30065.'],
    cpu: HR_CPU,
    memory: HR_MEM,
  },
  {
    id: 'paloalto',
    name: 'Palo Alto PAN-OS',
    vendor: 'Palo Alto Networks',
    description: 'HOST-RESOURCES-MIB processor load (management and data plane) and RAM storage.',
    match: ['1.3.6.1.4.1.25461.'],
    cpu: { kind: 'column', oid: HOST_RESOURCES.hrProcessorLoad, agg: 'max' },
    memory: HR_MEM,
  },
  {
    id: 'mikrotik',
    name: 'MikroTik RouterOS',
    vendor: 'MikroTik',
    description: 'HOST-RESOURCES-MIB processor load and RAM storage.',
    match: ['1.3.6.1.4.1.14988.'],
    cpu: HR_CPU,
    memory: HR_MEM,
  },
  {
    id: 'ubiquiti',
    name: 'Ubiquiti UniFi / EdgeOS',
    vendor: 'Ubiquiti',
    description: 'HOST-RESOURCES-MIB processor load and RAM storage.',
    match: ['1.3.6.1.4.1.41112.', '1.3.6.1.4.1.4413.'],
    cpu: HR_CPU,
    memory: HR_MEM,
  },
  {
    id: 'net-snmp',
    name: 'Linux / BSD (Net-SNMP)',
    vendor: 'Net-SNMP',
    description: 'Servers and appliances running snmpd: UCD-SNMP CPU idle and HOST-RESOURCES-MIB RAM storage.',
    match: ['1.3.6.1.4.1.8072.'],
    cpu: { kind: 'idle', oid: '1.3.6.1.4.1.2021.11.11.0' },
    memory: HR_MEM,
  },
  {
    id: 'generic',
    name: 'Generic SNMP device',
    vendor: 'Any',
    description: 'IF-MIB interfaces, HOST-RESOURCES-MIB processor load and RAM storage when available.',
    match: [],
    cpu: HR_CPU,
    memory: HR_MEM,
  },
];

const GENERIC = DEVICE_PROFILES.find((p) => p.id === 'generic')!;

/** The profile to poll a device with: the requested one, or the first matching its sysObjectID. */
export function pickProfile(sysObjectId: string | null | undefined, requested = 'auto'): DeviceProfile {
  if (requested !== 'auto') {
    const p = DEVICE_PROFILES.find((x) => x.id === requested);
    if (p) return p;
  }
  const oid = (sysObjectId ?? '').replace(/^\./, '');
  return DEVICE_PROFILES.find((p) => p.match.some((m) => `${oid}.`.startsWith(m))) ?? GENERIC;
}

export const profileInfo = (p: DeviceProfile): DeviceProfileInfo => ({ id: p.id, name: p.name, vendor: p.vendor, description: p.description });

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const clampPct = (v: number | null) => (v === null || !Number.isFinite(v) ? null : Math.max(0, Math.min(100, v)));

async function cpuOf(client: SnmpClient, target: SnmpTarget, src: CpuSource): Promise<number | null> {
  if (src.kind === 'column') {
    const vbs = await client.walk(target, src.oid, { maxVarbinds: 256 });
    const xs = vbs.map((vb) => numberOf(vb.value)).filter((n): n is number => n !== null);
    if (!xs.length) return null;
    return src.agg === 'max' ? Math.max(...xs) : avg(xs);
  }
  const v = (await client.get(target, [src.oid])).get(src.oid);
  const n = numberOf(v);
  if (n === null) return null;
  return src.kind === 'idle' ? 100 - n : n;
}

async function memOf(client: SnmpClient, target: SnmpTarget, src: MemSource): Promise<number | null> {
  switch (src.kind) {
    case 'hrStorage': {
      const cols = await client.walkColumns(target, [HOST_RESOURCES.hrStorageType, HOST_RESOURCES.hrStorageSize, HOST_RESOURCES.hrStorageUsed], {
        maxVarbinds: 600,
      });
      const types = cols.get(HOST_RESOURCES.hrStorageType)!;
      let size = 0;
      let used = 0;
      for (const [idx, t] of types) {
        if (t.type !== 'oid' || !oidUnder(t.value, HOST_RESOURCES.hrStorageRam)) continue;
        size += numberOf(cols.get(HOST_RESOURCES.hrStorageSize)!.get(idx)) ?? 0;
        used += numberOf(cols.get(HOST_RESOURCES.hrStorageUsed)!.get(idx)) ?? 0;
      }
      return size > 0 ? (used / size) * 100 : null;
    }
    case 'usedFree': {
      const cols = await client.walkColumns(target, [src.used, src.free], { maxVarbinds: 256 });
      let used = 0;
      let free = 0;
      for (const v of cols.get(src.used)!.values()) used += numberOf(v) ?? 0;
      for (const v of cols.get(src.free)!.values()) free += numberOf(v) ?? 0;
      return used + free > 0 ? (used / (used + free)) * 100 : null;
    }
    case 'pct': {
      if (src.scalar) return numberOf((await client.get(target, [src.oid])).get(src.oid));
      const vbs = await client.walk(target, src.oid, { maxVarbinds: 256 });
      const xs = vbs.map((vb) => numberOf(vb.value)).filter((n): n is number => n !== null);
      return xs.length ? Math.max(...xs) : null;
    }
  }
}

/** CPU and memory utilization (percent); a profile object the device lacks yields null. */
export async function collectHealth(client: SnmpClient, target: SnmpTarget, profile: DeviceProfile): Promise<{ cpuPct: number | null; memPct: number | null }> {
  const safe = async (fn: () => Promise<number | null>) => {
    try {
      return clampPct(await fn());
    } catch {
      return null;
    }
  };
  const [cpuPct, memPct] = await Promise.all([
    profile.cpu ? safe(() => cpuOf(client, target, profile.cpu!)) : null,
    profile.memory ? safe(() => memOf(client, target, profile.memory!)) : null,
  ]);
  return { cpuPct, memPct };
}
