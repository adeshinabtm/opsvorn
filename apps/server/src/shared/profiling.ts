// Continuous profiler API types shared by the server and the web UI (/api/v1/profiles/...).

/** Normalized profile types. Unknown pprof sample types are kept under a sanitized "name" type. */
export const PROFILE_TYPES = [
  'cpu',
  'wall',
  'alloc-objects',
  'alloc-space',
  'inuse-objects',
  'inuse-space',
  'lock-count',
  'lock-time',
  'block-count',
  'block-time',
  'exceptions',
  'goroutines',
  'threads',
] as const;
export type KnownProfileType = (typeof PROFILE_TYPES)[number];

/**
 * How profiles of a type combine: `sum` for amounts accumulated over the profile's duration (CPU
 * time, allocations, lock waits), `avg` for point-in-time snapshots (live heap, goroutines).
 */
export type ProfileAggregation = 'sum' | 'avg';

export interface ProfileTypeInfo {
  label: string;
  /** nanoseconds | bytes | count, or the unit reported by the profiler for unknown types. */
  unit: string;
  aggregation: ProfileAggregation;
  description: string;
}

export const PROFILE_TYPE_INFO: Record<KnownProfileType, ProfileTypeInfo> = {
  cpu: { label: 'CPU time', unit: 'nanoseconds', aggregation: 'sum', description: 'Time spent running on a CPU.' },
  wall: { label: 'Wall time', unit: 'nanoseconds', aggregation: 'sum', description: 'Elapsed time, including waiting on I/O, locks and sleeps.' },
  'alloc-objects': { label: 'Allocations', unit: 'count', aggregation: 'sum', description: 'Objects allocated during the profile.' },
  'alloc-space': { label: 'Allocated memory', unit: 'bytes', aggregation: 'sum', description: 'Bytes allocated during the profile.' },
  'inuse-objects': { label: 'Live objects', unit: 'count', aggregation: 'avg', description: 'Objects live on the heap when the profile was taken.' },
  'inuse-space': { label: 'Live heap', unit: 'bytes', aggregation: 'avg', description: 'Heap memory in use when the profile was taken.' },
  'lock-count': { label: 'Lock contentions', unit: 'count', aggregation: 'sum', description: 'Times a lock or mutex was contended.' },
  'lock-time': { label: 'Lock wait time', unit: 'nanoseconds', aggregation: 'sum', description: 'Time spent waiting to acquire locks.' },
  'block-count': { label: 'Blocking events', unit: 'count', aggregation: 'sum', description: 'Times a goroutine blocked on a channel, select or sync primitive.' },
  'block-time': { label: 'Blocking time', unit: 'nanoseconds', aggregation: 'sum', description: 'Time goroutines spent blocked on channels, selects and sync primitives.' },
  exceptions: { label: 'Exceptions', unit: 'count', aggregation: 'sum', description: 'Exceptions thrown.' },
  goroutines: { label: 'Goroutines', unit: 'count', aggregation: 'avg', description: 'Goroutines alive when the profile was taken.' },
  threads: { label: 'Threads', unit: 'count', aggregation: 'avg', description: 'Threads alive when the profile was taken.' },
};

export function isKnownProfileType(type: string): type is KnownProfileType {
  return (PROFILE_TYPES as readonly string[]).includes(type);
}

/** Display info for any stored type (generic for types Opsvorn does not know). */
export function profileTypeInfo(type: string, unit = 'count'): ProfileTypeInfo {
  if (isKnownProfileType(type)) return PROFILE_TYPE_INFO[type];
  return { label: type, unit, aggregation: 'sum', description: `Profiler sample type "${type}".` };
}

/** Which profiles to merge. Times are epoch milliseconds, `to` exclusive. */
export interface ProfileSelector {
  service: string;
  type: string;
  from: number;
  to: number;
  env?: string;
  version?: string;
  host?: string;
  /** Exact-match profile tags, e.g. {"region": "eu-west-1"}. */
  tags?: Record<string, string>;
  /** Only samples taken while serving this endpoint (resource of the local root span). */
  endpoint?: string;
  /** Only the profiles of one upload (the profile list's "Open"). */
  uploadId?: string;
}

export type FocusMode = 'callees' | 'callers';

export interface FlameGraphRequest extends ProfileSelector {
  /** Function name to focus on: its callees (default) or its callers, merged across call sites. */
  focus?: string;
  focusMode?: FocusMode;
  /** Node budget; smaller nodes are folded into "[other]" (default 5000, max 20000). */
  maxNodes?: number;
}

/**
 * A merged call tree as columns. Nodes are in pre-order (a parent precedes its subtree; siblings
 * are sorted by total, largest first, and small siblings folded into "[other]" come last); node 0
 * is the root.
 */
export interface FlameTree {
  /** Function names; `fn[i]` indexes into it. */
  names: string[];
  /** Source file or module per name ('' when unknown). */
  files: string[];
  /** Parent node index (-1 for the root). */
  parent: number[];
  fn: number[];
  /** Value of samples whose leaf is this node. */
  self: number[];
  /** Value of samples passing through this node. */
  total: number[];
}

export interface TopFunction {
  name: string;
  file: string;
  /** Value spent in the function itself. */
  self: number;
  /** Value spent in the function and its callees (recursion counted once). */
  total: number;
}

export interface ProfileTotals {
  /** Profiles merged. */
  profiles: number;
  /** Sum of the profiles' durations (ms). */
  durationMs: number;
  /** Merged value: a sum, or the average per profile for `avg` types. */
  total: number;
}

export interface FlameGraphResponse extends ProfileTotals {
  type: string;
  unit: string;
  aggregation: ProfileAggregation;
  from: number;
  to: number;
  tree: FlameTree;
  /** Nodes before pruning to maxNodes. */
  totalNodes: number;
  /** Total of the focused function when `focus` is set. */
  focusTotal: number | null;
  /** Top functions of the whole selection (not only the focus), by self value. */
  top: TopFunction[];
  tookMs: number;
}

export type TopFunctionSort = 'self' | 'total' | 'name';

export interface TopFunctionsRequest extends ProfileSelector {
  sort?: TopFunctionSort;
  limit?: number;
  /** Case-insensitive substring filter on the function name or file. */
  search?: string;
}

export interface TopFunctionsResponse extends ProfileTotals {
  type: string;
  unit: string;
  aggregation: ProfileAggregation;
  functions: TopFunction[];
}

export interface DiffRequest {
  a: ProfileSelector;
  b: ProfileSelector;
  maxNodes?: number;
}

/** A diff tree: the union of both call trees, with each side's values. */
export interface DiffTree {
  names: string[];
  files: string[];
  parent: number[];
  fn: number[];
  selfA: number[];
  totalA: number[];
  selfB: number[];
  totalB: number[];
}

export interface FunctionChange {
  name: string;
  file: string;
  selfA: number;
  selfB: number;
  totalA: number;
  totalB: number;
  /** Self value as a share of each side's total (0..1). */
  selfShareA: number;
  selfShareB: number;
  /** selfShareB - selfShareA. */
  delta: number;
}

export interface DiffResponse {
  type: string;
  unit: string;
  aggregation: ProfileAggregation;
  a: ProfileTotals;
  b: ProfileTotals;
  tree: DiffTree;
  totalNodes: number;
  /** Functions whose share of the total grew the most (B vs A). */
  regressions: FunctionChange[];
  /** Functions whose share of the total shrank the most. */
  improvements: FunctionChange[];
  tookMs: number;
}

export type TimelineGroupBy = 'none' | 'version' | 'host' | 'env';

export interface TimelineSeries {
  key: string;
  /** [bucket start (ms), value] */
  points: Array<[number, number]>;
  /** Average value over the range. */
  avg: number;
}

export interface TimelineResponse {
  type: string;
  unit: string;
  aggregation: ProfileAggregation;
  step: number;
  /**
   * What the values mean: "cores" (CPU or wall nanoseconds per second), "bytes/s", "/s" (counts per
   * second) or, for avg types, the unit itself ("bytes", "count").
   */
  valueUnit: 'cores' | 'bytes/s' | '/s' | 'bytes' | 'count' | string;
  series: TimelineSeries[];
}

export interface ProfiledService {
  service: string;
  /** Most common language family ('' when unknown). */
  runtime: string;
  profiles: number;
  lastSeen: number;
  types: Array<{ type: string; unit: string; profiles: number; lastSeen: number }>;
  envs: string[];
  /** Oldest first. */
  versions: Array<{ version: string; firstSeen: number; lastSeen: number; profiles: number }>;
  hosts: string[];
}

export interface ProfileServicesResponse {
  services: ProfiledService[];
}

export interface ProfileUpload {
  uploadId: string;
  service: string;
  env: string;
  version: string;
  host: string;
  runtime: string;
  source: string;
  start: number;
  durationMs: number;
  /** Size of the upload as received. */
  sizeBytes: number;
  tags: Record<string, string>;
  /** One per profile type in the upload. */
  profiles: Array<{ id: number; type: string; unit: string; total: number; stacks: number; samples: number }>;
}

export interface ProfileListResponse {
  uploads: ProfileUpload[];
  /** Pass as `cursor` for the next (older) page. */
  nextCursor: string | null;
}

export interface EndpointSummary {
  endpoint: string;
  total: number;
  /** Share of the total of all samples attributed to an endpoint (0..1). */
  share: number;
  /** Distinct requests (local root spans) sampled. */
  requests: number;
}

export interface EndpointsResponse {
  type: string;
  unit: string;
  endpoints: EndpointSummary[];
  /** Total of samples attributed to any endpoint. */
  total: number;
}

export type HotspotScope = 'span' | 'children' | 'root';

export interface SpanHotspotsResponse {
  spanId: string;
  service: string | null;
  endpoint: string | null;
  scope: HotspotScope;
  /** Spans whose samples were included. */
  spans: number;
  /** Profile types with samples for this span, largest first. */
  types: Array<{ type: string; unit: string; total: number }>;
  type: string | null;
  unit: string | null;
  total: number;
  tree: FlameTree | null;
  top: TopFunction[];
}
