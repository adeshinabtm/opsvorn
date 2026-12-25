// Host inventory and the Opsvorn agent: types and helpers shared by the server, the runner and the web app.
import { compileSearchMatcher, parseSearch, type SearchNode } from './search';

// ---------------------------------------------------------------- sources & status

/** Where a host is known from. Agents running on the host set `lastReportAt`. */
export const HOST_SOURCES = ['opsvorn-agent', 'server', 'metrics', 'otlp', 'datadog-agent', 'logs', 'spans', 'syslog', 'aws', 'gcp', 'azure', 'kubernetes'] as const;
export type HostSource = (typeof HOST_SOURCES)[number];

export const HOST_SOURCE_LABELS: Record<string, string> = {
  'opsvorn-agent': 'Opsvorn Agent',
  server: 'Opsvorn server',
  metrics: 'Metrics',
  otlp: 'OpenTelemetry',
  'datadog-agent': 'Datadog agent',
  logs: 'Logs',
  spans: 'Traces',
  syslog: 'Syslog',
  aws: 'AWS',
  gcp: 'Google Cloud',
  azure: 'Azure',
  kubernetes: 'Kubernetes',
};

/** Sources that are agents running on the host itself (their reports set lastReportAt). */
export const AGENT_SOURCES: ReadonlySet<string> = new Set(['opsvorn-agent', 'server', 'datadog-agent']);

export const HOST_STATUSES = ['up', 'stale', 'down'] as const;
export type HostStatus = (typeof HOST_STATUSES)[number];

/** Seen within this long: up. */
export const HOST_UP_MS = 3 * 60_000;
/** Seen within this long (but not recently enough to be up): stale. Older: down. */
export const HOST_DOWN_MS = 30 * 60_000;
export const MAX_HOST_NAME = 255;

export function hostStatus(lastSeenAt: string | number | Date, now = Date.now()): HostStatus {
  const t = lastSeenAt instanceof Date ? lastSeenAt.getTime() : typeof lastSeenAt === 'number' ? lastSeenAt : Date.parse(lastSeenAt);
  const age = now - t;
  if (!(age < HOST_DOWN_MS)) return 'down';
  return age < HOST_UP_MS ? 'up' : 'stale';
}

// ---------------------------------------------------------------- reports (input)

export interface HostMeta {
  /** Human-readable operating system, e.g. "Ubuntu 24.04.1 LTS" or "macOS 15.1". */
  os?: string;
  /** Node-style platform: linux, darwin, win32, freebsd… */
  platform?: string;
  arch?: string;
  kernel?: string;
  cpuCores?: number;
  cpuModel?: string;
  memoryTotalBytes?: number;
  /** ISO timestamp. */
  bootTime?: string;
  ips?: string[];
  agentVersion?: string;
  cloud?: { provider?: string; region?: string; instanceType?: string };
  /** The private location (runner) running on this host; set by POST /api/v1/runner/metrics. */
  locationId?: string;
}

/**
 * One sighting of a host, as passed to `recordHosts(ctx, reports)` (telemetry/hosts/store.ts).
 * Tags and meta are merged into the inventory (new values win per key), sources are unioned and
 * `lastSeenAt` never moves backwards.
 */
export interface HostReport {
  /** Host name as reported (trimmed; at most 255 characters). */
  name: string;
  /** One of HOST_SOURCES ('opsvorn-agent', 'server', 'metrics', 'otlp', 'datadog-agent', 'logs', 'spans', 'kubernetes'…). */
  source: string;
  tags?: Record<string, string>;
  meta?: HostMeta;
  /** When the host was seen (epoch ms); defaults to now. */
  seenAt?: number;
  /** Sent by an agent on the host (sets lastReportAt). Defaults to true for the AGENT_SOURCES. */
  agent?: boolean;
}

/** Payload of POST /api/v1/runner/metrics (the Opsvorn agent inside a private-location runner). */
export interface RunnerMetricsPayload {
  host: Omit<HostReport, 'source' | 'agent' | 'seenAt'>;
  samples: Array<{
    name: string;
    kind: 'gauge' | 'count' | 'rate' | 'distribution';
    timestamp: number;
    value: number;
    tags: Record<string, string>;
    host?: string | null;
    unit?: string | null;
    description?: string | null;
  }>;
}

/** Parses host tags written as "env:prod,role:web" (commas or spaces). Valueless tags get "". */
export function parseHostTags(text: string | undefined | null): Record<string, string> {
  const tags: Record<string, string> = {};
  if (!text) return tags;
  for (const part of text.split(/[\s,]+/)) {
    if (!part) continue;
    const i = part.indexOf(':');
    const key = (i < 0 ? part : part.slice(0, i)).trim();
    if (!key || key.length > 100) continue;
    tags[key] = i < 0 ? '' : part.slice(i + 1).trim().slice(0, 200);
    if (Object.keys(tags).length >= 50) break;
  }
  return tags;
}

const PLATFORM_LABELS: Record<string, string> = {
  linux: 'Linux',
  darwin: 'macOS',
  win32: 'Windows',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
  sunos: 'Solaris',
  aix: 'AIX',
};

/** "darwin" → "macOS"; unknown platforms are returned unchanged. */
export function platformLabel(platform: string | undefined | null): string | null {
  if (!platform) return null;
  return PLATFORM_LABELS[platform.toLowerCase()] ?? platform;
}

// ---------------------------------------------------------------- API shapes (output)

/** Latest values over the last few minutes (null when the host does not report the metric). */
export interface HostMetricsSnapshot {
  /** CPU in use, percent (100 - idle). */
  cpu: number | null;
  /** Memory in use, percent (1 - pct_usable). */
  mem: number | null;
  /** 1-minute load average. */
  load: number | null;
  /** 1-minute load average divided by the number of cores. */
  loadNorm: number | null;
  /** Fullest mounted filesystem, percent. */
  disk: number | null;
  /** Bytes per second, all interfaces. */
  netIn: number | null;
  netOut: number | null;
}

export const EMPTY_SNAPSHOT: HostMetricsSnapshot = { cpu: null, mem: null, load: null, loadNorm: null, disk: null, netIn: null, netOut: null };

export interface HostRow {
  name: string;
  status: HostStatus;
  muted: boolean;
  /** Null while muted means muted until unmuted. */
  mutedUntil: string | null;
  mutedReason: string | null;
  tags: Record<string, string>;
  meta: HostMeta;
  sources: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  lastReportAt: string | null;
  metrics: HostMetricsSnapshot;
}

export type HostStatusCounts = Record<HostStatus, number> & { muted: number };

export interface HostListResponse {
  hosts: HostRow[];
  /** Hosts matching the filters (before limit/offset). */
  total: number;
  /** Hosts matching `q` by status, ignoring the status filter (for filter chips). */
  counts: HostStatusCounts;
}

export interface HostLocationMonitor {
  id: string;
  name: string;
  type: string;
  /** The monitor's overall status. */
  status: string;
  /** Status of the last check from this location. */
  locationStatus: string | null;
  lastResultAt: string | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
}

export interface HostLocationInfo {
  id: string;
  name: string;
  region: string;
  online: boolean;
  lastSeenAt: string | null;
  version: string | null;
  monitors: HostLocationMonitor[];
}

export interface HostDetailResponse {
  host: HostRow;
  /** Set when the host runs a private location (runner). */
  location: HostLocationInfo | null;
}

export const HOST_FILLS = {
  cpu: { label: 'CPU usage', short: 'CPU', unit: 'percent' },
  mem: { label: 'Memory usage', short: 'Memory', unit: 'percent' },
  load: { label: 'Load per core (1 min)', short: 'Load', unit: '' },
  disk: { label: 'Disk usage (fullest mount)', short: 'Disk', unit: 'percent' },
} as const;
export type HostFill = keyof typeof HOST_FILLS;
export const HOST_FILL_KEYS = Object.keys(HOST_FILLS) as HostFill[];

export function fillValue(m: HostMetricsSnapshot, fill: HostFill): number | null {
  return fill === 'load' ? m.loadNorm : m[fill];
}

export interface HostMapCell {
  name: string;
  status: HostStatus;
  muted: boolean;
  value: number | null;
  tags: Record<string, string>;
}

export interface HostMapGroup {
  /** Group-by tag values; null when the host lacks the tag. Empty object when not grouped. */
  key: Record<string, string | null>;
  hosts: HostMapCell[];
}

export interface HostMapResponse {
  fill: HostFill;
  unit: string;
  min: number | null;
  max: number | null;
  group: string[];
  total: number;
  /** Hosts matching `q` by status, ignoring the status filter (for filter chips). */
  counts: HostStatusCounts;
  groups: HostMapGroup[];
}

export interface HostSummaryResponse {
  total: number;
  byStatus: Record<HostStatus, number>;
  muted: number;
  byOs: Array<{ os: string; count: number }>;
  bySource: Array<{ source: string; count: number }>;
}

export interface HostTagsResponse {
  tags: Array<{ key: string; count: number; values: Array<{ value: string; count: number }> }>;
}

export const HOST_SORTS = ['name', 'status', 'cpu', 'mem', 'load', 'disk', 'net_in', 'net_out', 'os', 'last_seen', 'first_seen'] as const;
export type HostSort = (typeof HOST_SORTS)[number];

// ---------------------------------------------------------------- filtering

/** Search fields with a meaning of their own; any other field is a host tag. */
export const HOST_SEARCH_FIELDS = ['host', 'name', 'status', 'muted', 'os', 'platform', 'source', 'cores', 'cpu', 'mem', 'load', 'disk'] as const;

const STATUS_RANK: Record<HostStatus, number> = { down: 0, stale: 1, up: 2 };

export function hostStatusRank(status: HostStatus): number {
  return STATUS_RANK[status];
}

const escapeGlob = (s: string) => s.replace(/[\\*?]/g, '\\$&');

/** Free text matches a substring of the host name rather than whole words. */
function substringText(node: SearchNode): SearchNode {
  switch (node.type) {
    case 'text':
      return node.wildcard ? node : { type: 'text', value: escapeGlob(node.value), phrase: node.phrase, wildcard: true };
    case 'and':
    case 'or':
      return { type: node.type, children: node.children.map(substringText) };
    case 'not':
      return { type: 'not', child: substringText(node.child) };
    default:
      return node;
  }
}

type Matchable = Pick<HostRow, 'name' | 'status' | 'muted' | 'tags' | 'meta' | 'sources' | 'metrics'>;

function fieldValue(h: Matchable, field: string): unknown {
  const tag = Object.prototype.hasOwnProperty.call(h.tags, field) ? h.tags[field] : undefined;
  const withTag = (v: unknown) => (tag === undefined ? v : v === undefined || v === null ? tag : [v, tag]);
  switch (field) {
    case 'host':
    case 'name':
      return withTag(h.name);
    case 'status':
      return withTag(h.status);
    case 'muted':
      return withTag(String(h.muted));
    case 'os':
      return withTag([h.meta.os, h.meta.platform, platformLabel(h.meta.platform)].filter(Boolean).map((v) => String(v).toLowerCase()));
    case 'platform':
      return withTag(h.meta.platform?.toLowerCase());
    case 'source':
      return withTag(h.sources);
    case 'cores':
      return withTag(h.meta.cpuCores);
    case 'cpu':
    case 'mem':
    case 'disk':
      return withTag(h.metrics[field]);
    case 'load':
      return withTag(h.metrics.loadNorm);
    default:
      return tag;
  }
}

/**
 * Compiles a host search ("env:prod role:web -region:eu*", "web-1", "cpu:>80") to a predicate.
 * Free text matches part of the host name; other fields are host tags unless reserved (see
 * HOST_SEARCH_FIELDS). Throws SearchSyntaxError for invalid queries.
 */
export function compileHostFilter(query: string): (host: Matchable) => boolean {
  const node = substringText(parseSearch(query.trim()));
  return compileSearchMatcher<Matchable>(node, {
    get: fieldValue,
    text: (h) => h.name,
    lowercaseFields: new Set(['status', 'muted', 'os', 'platform']),
  });
}
