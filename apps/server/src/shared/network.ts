// Network monitoring (flows, SNMP devices, traps, paths): API types and constants shared by the
// server and the web app. No Node imports.

/** IANA protocol numbers with a short name. */
export const IP_PROTOCOLS: Record<number, string> = {
  1: 'icmp',
  2: 'igmp',
  6: 'tcp',
  17: 'udp',
  41: 'ipv6',
  47: 'gre',
  50: 'esp',
  51: 'ah',
  58: 'icmpv6',
  89: 'ospf',
  103: 'pim',
  112: 'vrrp',
  132: 'sctp',
};

export const protocolName = (p: number): string => IP_PROTOCOLS[p] ?? (p < 0 ? 'other' : `proto-${p}`);

/** Well-known service ports, used to pick the service side of a conversation and to label it. */
export const WELL_KNOWN_PORTS: Record<number, string> = {
  20: 'ftp-data',
  21: 'ftp',
  22: 'ssh',
  23: 'telnet',
  25: 'smtp',
  53: 'dns',
  67: 'dhcp',
  68: 'dhcp-client',
  69: 'tftp',
  80: 'http',
  88: 'kerberos',
  110: 'pop3',
  123: 'ntp',
  137: 'netbios',
  143: 'imap',
  161: 'snmp',
  162: 'snmp-trap',
  179: 'bgp',
  389: 'ldap',
  443: 'https',
  445: 'smb',
  465: 'smtps',
  500: 'isakmp',
  514: 'syslog',
  587: 'submission',
  636: 'ldaps',
  853: 'dns-over-tls',
  993: 'imaps',
  995: 'pop3s',
  1194: 'openvpn',
  1433: 'mssql',
  1521: 'oracle',
  1883: 'mqtt',
  2049: 'nfs',
  2055: 'netflow',
  2181: 'zookeeper',
  2379: 'etcd',
  3306: 'mysql',
  3389: 'rdp',
  4317: 'otlp-grpc',
  4318: 'otlp-http',
  4500: 'ipsec-nat',
  4739: 'ipfix',
  5060: 'sip',
  5432: 'postgres',
  5601: 'kibana',
  5672: 'amqp',
  6343: 'sflow',
  6379: 'redis',
  6443: 'kube-api',
  8080: 'http-alt',
  8125: 'statsd',
  8443: 'https-alt',
  9042: 'cassandra',
  9090: 'prometheus',
  9092: 'kafka',
  9100: 'node-exporter',
  9162: 'snmp-trap',
  9200: 'elasticsearch',
  9300: 'es-transport',
  10250: 'kubelet',
  11211: 'memcached',
  27017: 'mongodb',
  51820: 'wireguard',
};

export const portName = (port: number): string | null => WELL_KNOWN_PORTS[port] ?? null;

/** "443 (https)", "8125 (statsd)", "40123". */
export function portLabel(port: number, protocol?: number): string {
  if (port < 0) return 'other';
  if (port === 0 && protocol !== undefined && protocol !== 6 && protocol !== 17 && protocol !== 132) return protocolName(protocol);
  const name = portName(port);
  return name ? `${port} (${name})` : String(port);
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/**
 * True for addresses that are not routed on the public internet: RFC 1918, carrier-grade NAT,
 * loopback, link-local, multicast and IPv6 unique-local / link-local.
 */
export function isPrivateIp(ip: string): boolean {
  const v4 = parseIpv4(ip.startsWith('::ffff:') ? ip.slice(7) : ip);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  const lower = ip.toLowerCase();
  if (!lower.includes(':')) return false;
  return lower === '::1' || lower === '::' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
}

// ---------------------------------------------------------------- settings & collectors

export type CollectorKind = 'netflow' | 'ipfix' | 'sflow' | 'traps';

export const COLLECTOR_KINDS: CollectorKind[] = ['netflow', 'ipfix', 'sflow', 'traps'];

export const COLLECTOR_LABELS: Record<CollectorKind, string> = {
  netflow: 'NetFlow v5 / v9',
  ipfix: 'IPFIX',
  sflow: 'sFlow v5',
  traps: 'SNMP traps',
};

export const DEFAULT_COLLECTOR_PORTS: Record<CollectorKind, number> = { netflow: 2055, ipfix: 4739, sflow: 6343, traps: 9162 };

export interface CollectorSettings {
  enabled: boolean;
  port: number;
}

export interface NetworkSettings {
  /** Address the UDP collectors bind to. */
  listenHost: string;
  collectors: Record<CollectorKind, CollectorSettings>;
  /** Accepted trap communities (sealed at rest); empty accepts any community. */
  trapCommunities: string[];
  /** Record a change event for every trap of this severity or worse ('none' records none). */
  trapEvents: 'critical' | 'warning' | 'ok' | 'none';
  /** Look up PTR names of external addresses seen in flows. */
  reverseDns: boolean;
  /** Conversations kept per minute (the rest is folded into an "other" row). */
  topConversations: number;
  retention: {
    /** Minute-resolution flows (hours). */
    flowsMinuteHours: number;
    /** Hourly flows (days). */
    flowsHourlyDays: number;
    trapsDays: number;
    pathRunsDays: number;
  };
}

/** GET /network/settings: settings with secrets masked, plus environment overrides. */
export interface NetworkSettingsView {
  settings: NetworkSettings;
  /** Collectors whose port is forced by an environment variable (OPSVORN_NETFLOW_PORT…). */
  envOverrides: Partial<Record<CollectorKind, { variable: string; port: number }>>;
  listenHostOverride: string | null;
}

export type FlowFormat = 'netflow5' | 'netflow9' | 'ipfix' | 'sflow' | 'agent';

export const FLOW_FORMAT_LABELS: Record<FlowFormat, string> = {
  netflow5: 'NetFlow v5',
  netflow9: 'NetFlow v9',
  ipfix: 'IPFIX',
  sflow: 'sFlow v5',
  agent: 'Opsvorn Agent',
};

export interface CollectorStatus {
  kind: CollectorKind;
  label: string;
  enabled: boolean;
  /** Configured port (from settings, or the environment override). */
  port: number;
  source: 'settings' | 'env';
  /** Port actually bound (differs from `port` when it is 0). */
  boundPort: number | null;
  listening: boolean;
  error: string | null;
  datagrams: number;
  /** Datagrams that could not be decoded (or arrived for a template that is not known yet). */
  dropped: number;
  lastDatagramAt: string | null;
}

// ---------------------------------------------------------------- flows

/** pod | service | vm | network | external | custom: endpoint labels; the rest are derived. */
export type EndpointKind = 'host' | 'device' | 'pod' | 'service' | 'vm' | 'network' | 'external' | 'custom' | 'internal';

export const ENDPOINT_KINDS: EndpointKind[] = ['pod', 'service', 'vm', 'network', 'external', 'custom'];

export type FlowDirection = 'internal' | 'inbound' | 'outbound' | 'external';

export type FlowGroupBy =
  | 'src'
  | 'dst'
  | 'conversation'
  | 'port'
  | 'protocol'
  | 'exporter'
  | 'src_service'
  | 'dst_service'
  | 'service_pair'
  | 'direction';

export const FLOW_GROUP_LABELS: Record<FlowGroupBy, string> = {
  src: 'Source',
  dst: 'Destination',
  conversation: 'Conversation',
  port: 'Port',
  protocol: 'Protocol',
  exporter: 'Exporter',
  src_service: 'Source service',
  dst_service: 'Destination service',
  service_pair: 'Service → service',
  direction: 'Direction',
};

export type FlowMetric = 'bps' | 'pps' | 'bytes' | 'packets' | 'flows';

export interface FlowFilters {
  /** Either side. */
  ip?: string;
  srcIp?: string;
  dstIp?: string;
  port?: number;
  protocol?: number;
  exporter?: string;
  /** Either side. */
  service?: string;
  direction?: FlowDirection;
  /** Free text over names, addresses and services. */
  q?: string;
}

export interface FlowEndpointRef {
  ip: string;
  name: string | null;
  kind: EndpointKind | null;
  service: string | null;
}

export interface FlowTopRow {
  key: string;
  label: string;
  /** Set for src / dst groups, and both for conversations. */
  src?: FlowEndpointRef;
  dst?: FlowEndpointRef;
  port?: number;
  protocol?: number;
  bytes: number;
  packets: number;
  flows: number;
  /** Average bits per second over the range. */
  bps: number;
  /** Share of all bytes in the range (0–1). */
  share: number;
}

export interface FlowTotals {
  bytes: number;
  packets: number;
  flows: number;
  bps: number;
}

export interface FlowTopResponse {
  groupBy: FlowGroupBy;
  from: string;
  to: string;
  rows: FlowTopRow[];
  total: FlowTotals;
  /** Which tables answered: minute rows, hourly rollups or both. */
  resolution: 'minute' | 'hour' | 'mixed';
}

export interface FlowSeries {
  key: string;
  label: string;
  /** [epoch ms, value] per step; missing steps are zero. */
  points: [number, number][];
}

export interface FlowSeriesResponse {
  groupBy: FlowGroupBy;
  metric: FlowMetric;
  stepMs: number;
  from: string;
  to: string;
  series: FlowSeries[];
}

/** Values to filter flows by in the range. */
export interface FlowFacets {
  exporters: { ip: string; name: string | null }[];
  services: string[];
  protocols: { protocol: number; label: string; bytes: number }[];
  ports: { port: number; protocol: number; label: string; bytes: number }[];
}

export interface FlowPeer extends FlowEndpointRef {
  /** Bytes sent to the peer / received from it. */
  sent: number;
  received: number;
  ports: number[];
}

export interface FlowIpDetail {
  endpoint: FlowEndpointRef & { private: boolean; hostname: string | null; device: { id: string; name: string } | null };
  from: string;
  to: string;
  sent: FlowTotals;
  received: FlowTotals;
  peers: FlowPeer[];
  ports: { port: number; protocol: number; label: string; bytes: number }[];
  series: { stepMs: number; sent: [number, number][]; received: [number, number][] };
}

export interface NetworkMapNode {
  id: string;
  label: string;
  kind: EndpointKind | 'service' | 'other';
  service: string | null;
  bytesIn: number;
  bytesOut: number;
}

export interface NetworkMapEdge {
  source: string;
  target: string;
  bytes: number;
  packets: number;
  bps: number;
  ports: number[];
}

export interface NetworkMapResponse {
  level: 'service' | 'host' | 'ip';
  from: string;
  to: string;
  nodes: NetworkMapNode[];
  edges: NetworkMapEdge[];
}

export interface DnsServerRow extends FlowEndpointRef {
  clients: number;
  bytes: number;
  packets: number;
  flows: number;
}

export interface DnsResponse {
  from: string;
  to: string;
  servers: DnsServerRow[];
  clients: (FlowEndpointRef & { servers: number; packets: number })[];
}

export interface ExporterInterface {
  ifIndex: number;
  name?: string | null;
  speedBps?: number | null;
  admin?: 'up' | 'down';
  oper?: 'up' | 'down';
  inBps?: number | null;
  outBps?: number | null;
  inErrors?: number | null;
  outErrors?: number | null;
  /** Raw counters of the previous sFlow counter sample (for rates). */
  counters?: Record<string, number>;
  updatedAt?: string;
}

export interface NetworkExporter {
  ip: string;
  name: string | null;
  formats: FlowFormat[];
  samplingRate: number | null;
  datagrams: number;
  flows: number;
  deviceId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Traffic seen through each interface over the last hour (from the flows). */
  interfaces: (ExporterInterface & { flowInBytes: number; flowOutBytes: number })[];
}

export interface NetworkEndpoint {
  id: string;
  cidr: string;
  name: string;
  kind: EndpointKind;
  service: string | null;
  tags: Record<string, string>;
  source: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------- devices

export type DeviceStatus = 'pending' | 'up' | 'warning' | 'down' | 'paused';

export type InterfaceStatus = 'up' | 'down' | 'testing' | 'dormant' | 'notPresent' | 'lowerLayerDown' | 'unknown';

export interface NetworkInterface {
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
  alerting: boolean;
  inBps: number | null;
  outBps: number | null;
  inPps: number | null;
  outPps: number | null;
  /** Percent of speed (null without a speed). */
  inUtilization: number | null;
  outUtilization: number | null;
  inErrors: number | null;
  outErrors: number | null;
  inDiscards: number | null;
  outDiscards: number | null;
  lastChangeAt: string | null;
}

export interface NetworkDevice {
  id: string;
  name: string;
  host: string;
  port: number;
  /** Private location it is reached from; null when Opsvorn connects itself. */
  locationId: string | null;
  version: '1' | '2c';
  /** Always masked; send it only to change it. */
  community: string;
  profile: string;
  intervalSeconds: number;
  timeoutMs: number;
  retries: number;
  enabled: boolean;
  tags: Record<string, string>;
  serviceId: string | null;
  severity: string;
  alertInterfaces: boolean;
  status: DeviceStatus;
  sysName: string | null;
  sysDescr: string | null;
  sysObjectId: string | null;
  sysLocation: string | null;
  sysContact: string | null;
  vendor: string | null;
  uptimeSeconds: number | null;
  cpuPct: number | null;
  memPct: number | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  nextPollAt: string | null;
  failures: number;
  lastError: string | null;
  pollMs: number | null;
  lastChangeAt: string | null;
  createdAt: string;
  interfaceCounts: { total: number; up: number; down: number; adminDown: number };
  /** Sum over the interfaces (bits per second). */
  inBps: number | null;
  outBps: number | null;
}

export interface NetworkDeviceDetail extends NetworkDevice {
  interfaces: NetworkInterface[];
  /** Flow exporter with the same address, when the device also exports flows. */
  exporter: { ip: string; formats: FlowFormat[] } | null;
  recentTraps: NetworkTrap[];
}

export interface DeviceTestResult {
  ok: boolean;
  latencyMs: number;
  error: string | null;
  sysName: string | null;
  sysDescr: string | null;
  sysObjectId: string | null;
  vendor: string | null;
  profile: string | null;
  interfaces: number | null;
}

export interface DeviceProfileInfo {
  id: string;
  name: string;
  vendor: string;
  description: string;
}

// ---------------------------------------------------------------- traps

export type TrapSeverity = 'critical' | 'warning' | 'info' | 'ok';

export const TRAP_SEVERITIES: TrapSeverity[] = ['critical', 'warning', 'ok', 'info'];

export interface TrapVarbind {
  oid: string;
  /** Symbolic name when known, e.g. "ifOperStatus.3". */
  name: string | null;
  type: string;
  value: string | number | null;
}

export interface NetworkTrap {
  id: number;
  receivedAt: string;
  sourceIp: string;
  deviceId: string | null;
  sourceName: string | null;
  version: '1' | '2c' | 'inform';
  trapOid: string;
  trapName: string;
  severity: TrapSeverity;
  summary: string;
  uptimeSeconds: number | null;
  varbinds: TrapVarbind[];
}

export interface TrapListResponse {
  traps: NetworkTrap[];
  total: number;
  bySeverity: Record<TrapSeverity, number>;
  histogram: { t: number; critical: number; warning: number; info: number; ok: number }[];
  stepMs: number;
  /** Most frequent trap names in the range. */
  topNames: { name: string; count: number }[];
}

// ---------------------------------------------------------------- discovery

export interface DiscoveredAgent {
  ip: string;
  sysName: string | null;
  sysDescr: string | null;
  sysObjectId: string | null;
  vendor: string | null;
  profile: string | null;
  latencyMs: number;
  /** Device already monitored at this address. */
  deviceId: string | null;
}

export interface NetworkDiscovery {
  id: string;
  cidr: string;
  port: number;
  /** Private location the scan runs from; null when Opsvorn scans itself. */
  locationId: string | null;
  status: 'running' | 'done' | 'failed';
  total: number;
  scanned: number;
  found: DiscoveredAgent[];
  error: string | null;
  startedBy: string | null;
  startedAt: string;
  finishedAt: string | null;
}

// ---------------------------------------------------------------- paths

export interface PathHop {
  ttl: number;
  ip: string | null;
  /** Enriched name (device, host, endpoint label or reverse DNS). */
  name: string | null;
  /** Average of the answered probes. */
  rttMs: number | null;
  lossPct: number;
  rtts: (number | null)[];
}

export type PathStatus = 'pending' | 'reachable' | 'unreachable' | 'error' | 'unsupported' | 'paused';

export interface PathTest {
  id: string;
  name: string;
  target: string;
  /** Private location it is traced from; null when Opsvorn traces itself. */
  locationId: string | null;
  maxHops: number;
  intervalSeconds: number;
  enabled: boolean;
  tags: Record<string, string>;
  serviceId: string | null;
  severity: string;
  status: PathStatus;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastLatencyMs: number | null;
  lastLossPct: number | null;
  lastHopCount: number | null;
  lastHops: PathHop[];
  lastChangeAt: string | null;
  lastError: string | null;
  failures: number;
  createdAt: string;
}

export interface PathRun {
  id: number;
  ts: string;
  reached: boolean;
  latencyMs: number | null;
  lossPct: number | null;
  hopCount: number;
  hops: PathHop[];
  pathHash: string | null;
  changed: boolean;
  error: string | null;
}

export interface PathTestDetail extends PathTest {
  runs: PathRun[];
  /** Distinct paths seen in the returned runs (most recent first). */
  paths: { hash: string; hops: (string | null)[]; firstSeen: string; lastSeen: string; runs: number }[];
}

// ---------------------------------------------------------------- summary

export interface NetworkSummary {
  from: string;
  to: string;
  collectors: CollectorStatus[];
  traffic: FlowTotals & { exporters: number; series: [number, number][]; stepMs: number };
  topTalkers: FlowTopRow[];
  topPorts: FlowTopRow[];
  topServicePairs: FlowTopRow[];
  devices: { total: number; up: number; warning: number; down: number; pending: number; paused: number; interfacesDown: number };
  problemDevices: Pick<NetworkDevice, 'id' | 'name' | 'status' | 'host' | 'lastError' | 'vendor'>[];
  traps: { total: number; critical: number; warning: number; recent: NetworkTrap[] };
  paths: { total: number; reachable: number; unreachable: number; changed24h: number };
  endpoints: number;
  dns: DnsServerRow[];
}
