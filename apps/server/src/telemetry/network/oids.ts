// OIDs Opsvorn polls and decodes: MIB-II system and interfaces, IF-MIB, HOST-RESOURCES and the
// common notifications, plus vendor enterprise numbers.
import type { TrapSeverity } from '../../shared/network';
import { compareOids, oidUnder } from './ber';

export const SYSTEM = {
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0',
  sysContact: '1.3.6.1.2.1.1.4.0',
  sysName: '1.3.6.1.2.1.1.5.0',
  sysLocation: '1.3.6.1.2.1.1.6.0',
} as const;

export const IF_ENTRY = '1.3.6.1.2.1.2.2.1';
export const IF_X_ENTRY = '1.3.6.1.2.1.31.1.1.1';

/** ifTable columns (RFC 2863). */
export const IF = {
  ifIndex: `${IF_ENTRY}.1`,
  ifDescr: `${IF_ENTRY}.2`,
  ifType: `${IF_ENTRY}.3`,
  ifMtu: `${IF_ENTRY}.4`,
  ifSpeed: `${IF_ENTRY}.5`,
  ifPhysAddress: `${IF_ENTRY}.6`,
  ifAdminStatus: `${IF_ENTRY}.7`,
  ifOperStatus: `${IF_ENTRY}.8`,
  ifLastChange: `${IF_ENTRY}.9`,
  ifInOctets: `${IF_ENTRY}.10`,
  ifInUcastPkts: `${IF_ENTRY}.11`,
  ifInDiscards: `${IF_ENTRY}.13`,
  ifInErrors: `${IF_ENTRY}.14`,
  ifOutOctets: `${IF_ENTRY}.16`,
  ifOutUcastPkts: `${IF_ENTRY}.17`,
  ifOutDiscards: `${IF_ENTRY}.19`,
  ifOutErrors: `${IF_ENTRY}.20`,
} as const;

/** ifXTable columns: names, aliases and 64-bit counters. */
export const IFX = {
  ifName: `${IF_X_ENTRY}.1`,
  ifHCInOctets: `${IF_X_ENTRY}.6`,
  ifHCInUcastPkts: `${IF_X_ENTRY}.7`,
  ifHCOutOctets: `${IF_X_ENTRY}.10`,
  ifHCOutUcastPkts: `${IF_X_ENTRY}.11`,
  ifHighSpeed: `${IF_X_ENTRY}.15`,
  ifAlias: `${IF_X_ENTRY}.18`,
} as const;

export const HOST_RESOURCES = {
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2',
  hrStorageType: '1.3.6.1.2.1.25.2.3.1.2',
  hrStorageDescr: '1.3.6.1.2.1.25.2.3.1.3',
  hrStorageAllocationUnits: '1.3.6.1.2.1.25.2.3.1.4',
  hrStorageSize: '1.3.6.1.2.1.25.2.3.1.5',
  hrStorageUsed: '1.3.6.1.2.1.25.2.3.1.6',
  hrStorageRam: '1.3.6.1.2.1.25.2.1.2',
} as const;

export const TRAP = {
  snmpTrapOID: '1.3.6.1.6.3.1.1.4.1.0',
  snmpTrapEnterprise: '1.3.6.1.6.3.1.1.4.3.0',
  coldStart: '1.3.6.1.6.3.1.1.5.1',
  warmStart: '1.3.6.1.6.3.1.1.5.2',
  linkDown: '1.3.6.1.6.3.1.1.5.3',
  linkUp: '1.3.6.1.6.3.1.1.5.4',
  authenticationFailure: '1.3.6.1.6.3.1.1.5.5',
  egpNeighborLoss: '1.3.6.1.6.3.1.1.5.6',
} as const;

export const IF_STATUS: Record<number, string> = {
  1: 'up',
  2: 'down',
  3: 'testing',
  4: 'unknown',
  5: 'dormant',
  6: 'notPresent',
  7: 'lowerLayerDown',
};

/** Common ifType values (IANAifType-MIB). */
export const IF_TYPES: Record<number, string> = {
  1: 'other',
  6: 'ethernet',
  23: 'ppp',
  24: 'loopback',
  53: 'virtual',
  71: 'wifi',
  131: 'tunnel',
  135: 'l2vlan',
  136: 'l3vlan',
  161: 'lag',
};

/** Private enterprise numbers (1.3.6.1.4.1.<n>) of common network vendors. */
export const ENTERPRISES: Record<number, string> = {
  9: 'Cisco',
  11: 'HPE',
  171: 'D-Link',
  311: 'Microsoft',
  318: 'APC',
  534: 'Eaton',
  674: 'Dell',
  1916: 'Extreme Networks',
  1991: 'Brocade',
  2011: 'Huawei',
  2021: 'Net-SNMP',
  2620: 'Check Point',
  2636: 'Juniper',
  3375: 'F5',
  4413: 'Ubiquiti',
  4526: 'Netgear',
  5951: 'Citrix',
  6486: 'Alcatel-Lucent',
  6527: 'Nokia',
  6876: 'VMware',
  8072: 'Net-SNMP',
  8741: 'SonicWall',
  12356: 'Fortinet',
  14823: 'Aruba',
  14988: 'MikroTik',
  25461: 'Palo Alto Networks',
  25506: 'H3C',
  30065: 'Arista',
  41112: 'Ubiquiti',
};

/** Vendor of a sysObjectID ("1.3.6.1.4.1.9.1.2066" → Cisco). */
export function vendorOf(sysObjectId: string | null | undefined): string | null {
  const m = /^\.?1\.3\.6\.1\.4\.1\.(\d+)/.exec(sysObjectId ?? '');
  if (!m) return null;
  return ENTERPRISES[Number(m[1])] ?? `Enterprise ${m[1]}`;
}

interface TrapDef {
  name: string;
  severity: TrapSeverity;
}

/** Notifications Opsvorn names and grades; others are stored as info with their OID. */
export const TRAP_DEFS: Record<string, TrapDef> = {
  [TRAP.coldStart]: { name: 'coldStart', severity: 'warning' },
  [TRAP.warmStart]: { name: 'warmStart', severity: 'warning' },
  [TRAP.linkDown]: { name: 'linkDown', severity: 'critical' },
  [TRAP.linkUp]: { name: 'linkUp', severity: 'ok' },
  [TRAP.authenticationFailure]: { name: 'authenticationFailure', severity: 'warning' },
  [TRAP.egpNeighborLoss]: { name: 'egpNeighborLoss', severity: 'warning' },
  '1.3.6.1.2.1.15.0.1': { name: 'bgpEstablishedNotification', severity: 'ok' },
  '1.3.6.1.2.1.15.0.2': { name: 'bgpBackwardTransNotification', severity: 'critical' },
  '1.3.6.1.2.1.15.7.1': { name: 'bgpEstablished', severity: 'ok' },
  '1.3.6.1.2.1.15.7.2': { name: 'bgpBackwardTransition', severity: 'critical' },
  '1.3.6.1.2.1.14.16.2.2': { name: 'ospfNbrStateChange', severity: 'warning' },
  '1.3.6.1.2.1.47.2.0.1': { name: 'entConfigChange', severity: 'info' },
  '1.3.6.1.2.1.68.0.1': { name: 'vrrpTrapNewMaster', severity: 'warning' },
  '1.3.6.1.2.1.33.2.1': { name: 'upsTrapOnBattery', severity: 'critical' },
  '1.3.6.1.2.1.33.2.2': { name: 'upsTrapTestCompleted', severity: 'info' },
  '1.3.6.1.2.1.33.2.3': { name: 'upsTrapAlarmEntryAdded', severity: 'warning' },
  '1.3.6.1.4.1.9.9.41.2.0.1': { name: 'clogMessageGenerated', severity: 'info' },
  '1.3.6.1.4.1.9.9.43.2.0.1': { name: 'ciscoConfigManEvent', severity: 'info' },
  '1.3.6.1.4.1.9.9.13.3.0.3': { name: 'ciscoEnvMonRedundantSupplyNotification', severity: 'critical' },
  '1.3.6.1.4.1.9.9.13.3.0.4': { name: 'ciscoEnvMonFanNotification', severity: 'critical' },
  '1.3.6.1.4.1.9.9.13.3.0.5': { name: 'ciscoEnvMonTemperatureNotification', severity: 'warning' },
  '1.3.6.1.4.1.2636.4.1.1': { name: 'jnxPowerSupplyFailure', severity: 'critical' },
  '1.3.6.1.4.1.2636.4.1.2': { name: 'jnxFanFailure', severity: 'critical' },
  '1.3.6.1.4.1.2636.4.1.3': { name: 'jnxOverTemperature', severity: 'critical' },
  '1.3.6.1.4.1.12356.101.2.0.301': { name: 'fgTrapVpnTunUp', severity: 'ok' },
  '1.3.6.1.4.1.12356.101.2.0.302': { name: 'fgTrapVpnTunDown', severity: 'critical' },
  '1.3.6.1.4.1.12356.101.2.0.401': { name: 'fgTrapHaSwitch', severity: 'warning' },
};

/** Names of OID subtrees, for labelling varbinds ("1.3.6.1.2.1.2.2.1.8.3" → "ifOperStatus.3"). */
const NAMES: [string, string][] = [
  ...Object.entries(SYSTEM).map(([name, oid]) => [oid.replace(/\.0$/, ''), name] as [string, string]),
  ...Object.entries(IF).map(([name, oid]) => [oid, name] as [string, string]),
  ...Object.entries(IFX).map(([name, oid]) => [oid, name] as [string, string]),
  ...Object.entries(HOST_RESOURCES).map(([name, oid]) => [oid, name] as [string, string]),
  [TRAP.snmpTrapOID.replace(/\.0$/, ''), 'snmpTrapOID'],
  [TRAP.snmpTrapEnterprise.replace(/\.0$/, ''), 'snmpTrapEnterprise'],
  ['1.3.6.1.6.3.18.1.3', 'snmpTrapAddress'],
  ['1.3.6.1.6.3.18.1.4', 'snmpTrapCommunity'],
  ['1.3.6.1.2.1.15.3.1.2', 'bgpPeerState'],
  ['1.3.6.1.2.1.15.3.1.7', 'bgpPeerRemoteAddr'],
  ['1.3.6.1.2.1.15.3.1.9', 'bgpPeerRemoteAs'],
  ['1.3.6.1.2.1.15.3.1.14', 'bgpPeerLastError'],
  ['1.3.6.1.2.1.14.10.1.6', 'ospfNbrState'],
  ['1.3.6.1.2.1.14.10.1.3', 'ospfNbrRtrId'],
  ['1.3.6.1.4.1.9.9.41.1.2.3.1.2', 'clogHistFacility'],
  ['1.3.6.1.4.1.9.9.41.1.2.3.1.3', 'clogHistSeverity'],
  ['1.3.6.1.4.1.9.9.41.1.2.3.1.4', 'clogHistMsgName'],
  ['1.3.6.1.4.1.9.9.41.1.2.3.1.5', 'clogHistMsgText'],
  ['1.3.6.1.4.1.9.9.43.1.1.6.1.3', 'ccmHistoryEventCommandSource'],
  ['1.3.6.1.4.1.9.9.43.1.1.6.1.5', 'ccmHistoryEventConfigDestination'],
  ...Object.entries(TRAP_DEFS).map(([oid, d]) => [oid, d.name] as [string, string]),
];
NAMES.sort((a, b) => b[0].length - a[0].length);

/** Symbolic name of an OID with its instance suffix, or null when the subtree is unknown. */
export function nameOid(oid: string): string | null {
  for (const [root, name] of NAMES) {
    if (oid === root) return name;
    if (oidUnder(oid, root)) return `${name}${oid.slice(root.length)}`;
  }
  return null;
}

/** Name and severity of a notification OID. */
export function trapInfo(oid: string): TrapDef {
  const def = TRAP_DEFS[oid];
  if (def) return def;
  return { name: nameOid(oid) ?? oid, severity: 'info' };
}

/** v1 trap → v2 snmpTrapOID (RFC 3584 section 3.1). */
export function v1TrapOid(enterprise: string, generic: number, specific: number): string {
  if (generic >= 0 && generic < 6) return `1.3.6.1.6.3.1.1.5.${generic + 1}`;
  return `${enterprise}.0.${specific}`;
}

export const sortOids = (oids: string[]): string[] => [...oids].sort(compareOids);
