// Kubernetes inventory from metrics alone. A cluster monitored by an existing Datadog Agent, or by an
// OpenTelemetry Collector running only the k8s_cluster and kubeletstats receivers, sends no
// Kubernetes objects, but the latest values of its Kubernetes metrics still tell which nodes, pods,
// containers and workloads exist and how they are doing. Every minute (leader only) the newest
// point of each mapped series (K8S_METRICS) is read back from the metrics store and turned into
// inventory objects, resource usage, node hosts and change events. Kinds a k8sobjects snapshot
// refreshed recently are left to the snapshot; their usage still comes from here.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  DEFAULT_CLUSTER,
  K8S_KIND_TAG,
  K8S_LIMITS,
  K8S_METRIC_BY_NAME,
  K8S_METRICS,
  K8S_TAG_KEYS,
  OTEL_POD_PHASES,
  k8sTag,
  parseK8sKind,
  type K8sClusterMeta,
  type K8sKind,
  type K8sMetricDef,
  type K8sMetricLevel,
  type K8sMetricScheme,
} from '../../shared/kubernetes';
import { type ChangeEventInput, recordChangeEvents } from '../intake/changes';
import { chunk, dbState, idList, Lru, num, numOrNull, query } from '../metrics/db';
import { removalEvents } from './changes';
import { changeEventsFor, cleanClusterName, detectCluster, reportNodes } from './ingest';
import { cronJobOfJob, deploymentOfReplicaSet, type K8sObjectInput, normalizeObject, parseTime } from './normalize';
import { markGone, toMs, touchCluster, updateUsage, upsertObjects, type K8sTransition, type UsageEntry } from './store';

const MINUTE = 60_000;
/** The newest point of a series is looked for this far back. */
const POINT_WINDOW_MS = 5 * MINUTE;
/** Series seen this recently are read (metric_series.last_seen_at moves at most every 5 minutes). */
const SERIES_WINDOW_MS = 15 * MINUTE;
/** Above this many series, the run is partial and deletion detection is skipped. */
const MAX_SERIES = 400_000;
const ID_CHUNK = 20_000;
/** Readings older than an object's newest one (same collector) by more than this are outdated: a state changed. */
const STATE_SLACK_MS = 45_000;
/** An object whose newest reading lags its cluster's newest one (same collector) by this much is gone. */
const GONE_LAG_MS = 2 * MINUTE;
/** After a metrics gap this long, node appearances are not reported as joins. */
const METRICS_GAP_MS = 5 * MINUTE;
const TERMINATIONS = 200_000;

// ---------------------------------------------------------------- tags read from the series

const EXTRA_TAG_KEYS = [
  'pod_phase',
  'reason',
  'status',
  'condition',
  'phase',
  'k8s.node.uid',
  'k8s.pod.start_time',
  'k8s.hpa.scaletargetref.kind',
  'k8s.hpa.scaletargetref.name',
  'k8s.container.status.last_terminated_reason',
  'k8s.kubelet.version',
  'container.runtime',
  'container.runtime.version',
  'os.type',
  'os.description',
  'cloud.provider',
  'cloud.platform',
  'cloud.region',
  'cloud.availability_zone',
  'host.type',
  'kube_zone',
  'kube_region',
  'kube_instance_type',
  'zone',
  'region',
  'instance-type',
  'availability-zone',
  'kubelet_version',
  'os_image',
  'container_runtime_version',
  'storageclass',
  'k8s.storageclass.name',
  'kube_ownerref_kind',
  'kube_ownerref_name',
  'kube_node_role',
  'service',
  'env',
  'version',
];

/** Tag keys the inventory reads (everything else stays in the database). */
export const INVENTORY_TAG_KEYS: readonly string[] = [
  ...new Set([...Object.values(K8S_TAG_KEYS).flat(), ...K8S_METRICS.map((d) => d.valueTag).filter((k): k is string => !!k), ...EXTRA_TAG_KEYS]),
];

// ---------------------------------------------------------------- vocabulary

const WAITING_REASONS: ReadonlySet<string> = new Set([
  'ContainerCreating',
  'CrashLoopBackOff',
  'CreateContainerConfigError',
  'CreateContainerError',
  'ErrImagePull',
  'ImagePullBackOff',
  'InvalidImageName',
  'ErrImageNeverPull',
  'RegistryUnavailable',
  'PodInitializing',
  'RunContainerError',
  'PreStartHookError',
  'PostStartHookError',
  'PreCreateHookError',
]);

const TERMINATED_REASONS: ReadonlySet<string> = new Set(['OOMKilled', 'Completed', 'Error', 'ContainerCannotRun', 'DeadlineExceeded', 'Evicted', 'StartError', 'ContainerStatusUnknown']);

const CANONICAL_REASONS = new Map(
  [...WAITING_REASONS, ...TERMINATED_REASONS, 'NodeLost', 'NodeAffinity', 'Shutdown', 'UnexpectedAdmissionError', 'Unschedulable'].map((r) => [r.toLowerCase(), r]),
);

const CONDITIONS = new Map(['Ready', 'MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable', 'OutOfDisk'].map((c) => [c.toLowerCase(), c]));
const PRESSURE: ReadonlySet<string> = new Set(['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable']);

/** OpenTelemetry `k8s.pod.status_reason` values. */
const POD_STATUS_REASONS: Record<number, string> = { 1: 'Evicted', 2: 'NodeAffinity', 3: 'NodeLost', 4: 'Shutdown', 5: 'UnexpectedAdmissionError' };

const LEVEL_KINDS: Record<K8sMetricLevel, K8sKind> = {
  node: 'Node',
  pod: 'Pod',
  container: 'Pod',
  deployment: 'Deployment',
  replicaset: 'ReplicaSet',
  statefulset: 'StatefulSet',
  daemonset: 'DaemonSet',
  job: 'Job',
  cronjob: 'CronJob',
  hpa: 'HorizontalPodAutoscaler',
  namespace: 'Namespace',
  pvc: 'PersistentVolumeClaim',
};
const ALL_LEVEL_KINDS: K8sKind[] = [...new Set(Object.values(LEVEL_KINDS))];
/** Kinds the kubelet's metrics alone tell about. */
const KUBELET_KINDS: K8sKind[] = ['Pod', 'Node', 'Namespace'];
const WORKLOAD_KINDS: ReadonlySet<string> = new Set(['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob']);
const RS_SUFFIX = /^[a-z0-9]{5,10}$/;
const JOB_SUFFIX = /^\d{8,}$/;

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const canonicalReason = (s: string) => CANONICAL_REASONS.get(s.toLowerCase()) ?? cap(s);
const canonicalCondition = (s: string) => CONDITIONS.get(s.toLowerCase().replace(/[_\-\s]/g, '')) ?? cap(s);
const conditionStatus = (v: number) => {
  const r = Math.round(v);
  return r === 1 ? 'True' : r === 0 ? 'False' : 'Unknown';
};
const iso = (t: number) => new Date(t).toISOString();
const exitCodeOf = (reason: string | null) => (reason === 'Completed' ? 0 : reason === 'OOMKilled' ? 137 : undefined);

// ---------------------------------------------------------------- model

/** The newest point of one series. */
export interface MetricRow {
  name: string;
  host: string | null;
  tags: Record<string, string>;
  /** Point time (epoch ms). */
  ts: number;
  value: number;
}

/** 1: collected on the node by the kubelet (kubeletstats, the Datadog kubelet check); 0: cluster-level state. */
type Collector = 0 | 1;
type Fresh = [number, number];

interface Reading {
  value: number;
  ts: number;
  cls: Collector;
  priority: number;
  /** State carried by the series (phase, reason, condition=status…); null for plain values. */
  key: string | null;
}

interface Bag {
  tags: Record<string, string>;
  readings: Map<string, Reading[]>;
  /** Newest reading per collector. */
  latest: Fresh;
}

interface Entity extends Bag {
  kind: K8sKind;
  namespace: string;
  name: string;
  schemes: Set<K8sMetricScheme>;
  containers: Map<string, Bag>;
  node: string | null;
}

/** Last container termination seen per container: when the metrics show a new one (restart count or reason changed). */
export interface TerminationMark {
  reason: string;
  restarts: number;
  at: number | null;
}

export interface TerminationTracker {
  get(key: string): TerminationMark | undefined;
  set(key: string, mark: TerminationMark): void;
}

export interface InventoryObject {
  input: K8sObjectInput;
  scheme: K8sMetricScheme;
}

export interface ClusterInventory {
  name: string;
  schemes: K8sMetricScheme[];
  objects: InventoryObject[];
  usage: UsageEntry[];
  /** Kinds whose metric-derived objects missing from `objects` are gone. */
  goneKinds: K8sKind[];
  provider: string | null;
  distribution: string | null;
  version: string | null;
  /** Newest point of the cluster (epoch ms). */
  freshest: number;
}

export interface Inventory {
  clusters: ClusterInventory[];
  /** Too many series were read: objects may be missing, so nothing is marked deleted. */
  truncated: boolean;
}

const newBag = (): Bag => ({ tags: {}, readings: new Map(), latest: [-Infinity, -Infinity] });

function bump(b: Bag, cls: Collector, ts: number): void {
  if (ts > b.latest[cls]) b.latest[cls] = ts;
}

function addReading(b: Bag, field: string, r: Reading): void {
  const list = b.readings.get(field);
  if (list) list.push(r);
  else b.readings.set(field, [r]);
  bump(b, r.cls, r.ts);
}

function liveReading(b: Bag, r: Reading, fresh: Fresh): boolean {
  const latest = b.latest[r.cls];
  return latest >= fresh[r.cls] - GONE_LAG_MS && r.ts >= latest - STATE_SLACK_MS;
}

function liveBag(b: Bag, fresh: Fresh): boolean {
  return ([0, 1] as const).some((c) => b.latest[c] > -Infinity && b.latest[c] >= fresh[c] - GONE_LAG_MS);
}

/** The current plain value of a field: lowest priority (working set before usage), then newest. */
function pick(b: Bag, field: string, fresh: Fresh): Reading | null {
  let best: Reading | null = null;
  for (const r of b.readings.get(field) ?? []) {
    if (r.key !== null || !liveReading(b, r, fresh)) continue;
    if (!best || r.priority < best.priority || (r.priority === best.priority && r.ts > best.ts)) best = r;
  }
  return best;
}

const val = (b: Bag, field: string, fresh: Fresh): number | null => pick(b, field, fresh)?.value ?? null;

/** Current states of a field (newest reading per state, value > 0), newest first. */
function states(b: Bag, field: string, fresh: Fresh): Array<Reading & { key: string }> {
  const newest = new Map<string, Reading & { key: string }>();
  for (const r of b.readings.get(field) ?? []) {
    if (r.key === null || !liveReading(b, r, fresh)) continue;
    const prev = newest.get(r.key);
    if (!prev || r.ts > prev.ts) newest.set(r.key, r as Reading & { key: string });
  }
  return [...newest.values()].filter((r) => r.value > 0).sort((a, b) => b.ts - a.ts);
}

function canonicalKey(field: string, raw: string): string {
  if (field === 'state' || field === 'schedulable') return raw.toLowerCase();
  if (field === 'reason' || field === 'waiting' || field === 'terminated' || field === 'lastTerminated') return canonicalReason(raw);
  return cap(raw.toLowerCase());
}

/** One point as a reading of a field (null when it carries nothing usable). */
function toReading(def: K8sMetricDef, row: MetricRow, cls: Collector): { field: string; reading: Reading } | null {
  const base = { ts: row.ts, cls, priority: def.priority ?? 0 };
  const v = row.value;
  if (def.name === 'k8s.pod.phase') {
    const phase = OTEL_POD_PHASES[Math.round(v)];
    return phase ? { field: 'phase', reading: { ...base, key: phase, value: 1 } } : null;
  }
  if (def.scheme === 'otel' && def.level === 'node' && def.field === 'ready') return { field: 'condition', reading: { ...base, key: `Ready=${conditionStatus(v)}`, value: 1 } };
  if (def.condition) return { field: 'condition', reading: { ...base, key: `${def.condition}=${conditionStatus(v)}`, value: 1 } };
  if (def.valueTag) {
    const raw = row.tags[def.valueTag];
    if (!raw) return null;
    if (def.field === 'condition') {
      if (def.scheme === 'otel') return { field: 'condition', reading: { ...base, key: `${canonicalCondition(raw)}=${conditionStatus(v)}`, value: 1 } };
      const status = row.tags.status;
      return status ? { field: 'condition', reading: { ...base, key: `${canonicalCondition(raw)}=${cap(status.toLowerCase())}`, value: v } } : null;
    }
    return { field: def.field, reading: { ...base, key: canonicalKey(def.field, raw), value: v } };
  }
  return { field: def.field, reading: { ...base, key: null, value: v * (def.scale ?? 1) } };
}

// ---------------------------------------------------------------- clusters and node names

interface Prepared {
  row: MetricRow;
  def: K8sMetricDef;
  cls: Collector;
  cluster: string;
}

/**
 * The cluster of each point. Kubelet metrics may lack the cluster name (a Datadog Agent without
 * DD_CLUSTER_NAME on the nodes): they join the cluster their node belongs to, or the only named
 * cluster when no unnamed cluster-level data exists.
 */
function assignClusters(rows: MetricRow[]): Prepared[] {
  const out: Array<Prepared & { named: boolean }> = [];
  const hostCluster = new Map<string, string>();
  const nodeCluster = new Map<string, string>();
  const named = new Set<string>();
  for (const row of rows) {
    const def = K8S_METRIC_BY_NAME.get(row.name);
    if (!def) continue;
    const cls: Collector = def.kubelet ? 1 : 0;
    const cluster = cleanClusterName(k8sTag(row.tags, 'cluster'));
    if (cluster) {
      named.add(cluster);
      if (row.host && cls === 1) hostCluster.set(row.host, cluster);
      const node = k8sTag(row.tags, 'node');
      if (node) nodeCluster.set(node, cluster);
    }
    out.push({ row, def, cls, cluster: cluster ?? DEFAULT_CLUSTER, named: !!cluster });
  }
  const unnamedState = out.some((p) => !p.named && p.cls === 0);
  const only = named.size === 1 && !unnamedState ? [...named][0]! : null;
  for (const p of out) {
    if (p.named || p.cls !== 1) continue;
    const host = p.row.host;
    const node = k8sTag(p.row.tags, 'node');
    const short = host?.split('.')[0];
    p.cluster =
      (host && (hostCluster.get(host) ?? nodeCluster.get(host))) || (short && nodeCluster.get(short)) || (node && nodeCluster.get(node)) || only || DEFAULT_CLUSTER;
  }
  return out;
}

/**
 * Datadog kubelet metrics name the agent's host, which is not always the node name (cloud host
 * names, `<node>-<cluster>`). Hosts map to the node kube-state-metrics reports for the same pods,
 * else to the one node name they extend; without kube-state-metrics data, the host is the node.
 */
function datadogNodeAliases(list: Prepared[]): (host: string) => string | null {
  const podHosts = new Map<string, Set<string>>();
  const podNodes = new Map<string, string>();
  const tagged = new Set<string>();
  for (const p of list) {
    if (p.def.scheme !== 'datadog') continue;
    const t = p.row.tags;
    const node = k8sTag(t, 'node');
    if (p.cls === 0 && node) tagged.add(node);
    const ns = k8sTag(t, 'namespace');
    const pod = k8sTag(t, 'pod');
    if (!ns || !pod) continue;
    const key = `${ns}/${pod}`;
    if (p.cls === 1 && p.row.host) {
      let hosts = podHosts.get(key);
      if (!hosts) podHosts.set(key, (hosts = new Set()));
      hosts.add(p.row.host);
    } else if (p.cls === 0 && node) podNodes.set(key, node);
  }
  const votes = new Map<string, Map<string, number>>();
  for (const [key, hosts] of podHosts) {
    const node = podNodes.get(key);
    if (!node) continue;
    for (const h of hosts) {
      let m = votes.get(h);
      if (!m) votes.set(h, (m = new Map()));
      m.set(node, (m.get(node) ?? 0) + 1);
    }
  }
  const cache = new Map<string, string | null>();
  return (host) => {
    const cached = cache.get(host);
    if (cached !== undefined) return cached;
    let out: string | null = null;
    const v = votes.get(host);
    if (v?.size) out = [...v.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    else if (!tagged.size || tagged.has(host)) out = host;
    else {
      const hits = [...tagged].filter((n) => host.startsWith(`${n}-`) || host.startsWith(`${n}.`) || n.startsWith(`${host}.`));
      out = hits.length === 1 ? hits[0]! : null;
    }
    cache.set(host, out);
    return out;
  };
}

function podNode(p: Prepared, alias: (host: string) => string | null): string | null {
  const tagged = k8sTag(p.row.tags, 'node');
  if (tagged) return tagged;
  // k8s_cluster metrics carry the node as the series host; an empty k8s.node.name means unscheduled.
  if (p.def.scheme === 'otel') return 'k8s.node.name' in p.row.tags ? null : p.row.host;
  return p.cls === 1 && p.row.host ? alias(p.row.host) : null;
}

// ---------------------------------------------------------------- synthesis

interface ClusterView {
  cluster: string;
  fresh: Fresh;
  /** Whether any request/limit metric exists (else nothing is known about limits). */
  hasResources: boolean;
  now: number;
  terminations: TerminationTracker | null;
  names(kind: K8sKind, namespace: string): string[];
}

/** The parent whose name `child` extends with a generated suffix (longest match wins). */
function knownParent(names: string[], child: string, suffix: RegExp): string | null {
  let best: string | null = null;
  for (const n of names) {
    if (child.length > n.length + 1 && child.startsWith(`${n}-`) && suffix.test(child.slice(n.length + 1)) && (!best || n.length > best.length)) best = n;
  }
  return best;
}

function imageOf(tags: Record<string, string>): string {
  const name = k8sTag(tags, 'image');
  if (!name) return '';
  const tag = k8sTag(tags, 'imageTag');
  const last = name.split('/').pop() ?? '';
  return tag && !name.includes('@') && !last.includes(':') ? `${name}:${tag}` : name;
}

function ownerRef(tags: Record<string, string>): { kind: string; name: string } | null {
  const kind = tags.kube_ownerref_kind;
  const name = tags.kube_ownerref_name;
  if (kind && name) return { kind: parseK8sKind(kind) ?? kind, name };
  return null;
}

type State = 'running' | 'waiting' | 'terminated';
interface Candidate {
  state: State;
  reason: string | null;
  ts: number;
}
const STATE_RANK: Record<State, number> = { running: 0, terminated: 1, waiting: 2 };

/** A container's current state: the newest of what its metrics say (ties: waiting, terminated, running). */
function containerCandidate(c: Bag, f: Fresh): Candidate | null {
  const cands: Candidate[] = [];
  const running = pick(c, 'running', f);
  if (running && running.value > 0) cands.push({ state: 'running', reason: null, ts: running.ts });
  const waiting = states(c, 'waiting', f)[0];
  if (waiting) cands.push({ state: 'waiting', reason: waiting.key, ts: waiting.ts });
  const terminated = states(c, 'terminated', f)[0];
  if (terminated) cands.push({ state: 'terminated', reason: terminated.key, ts: terminated.ts });
  const state = states(c, 'state', f)[0];
  const reason = states(c, 'reason', f)[0];
  if (state && (state.key === 'running' || state.key === 'waiting' || state.key === 'terminated')) {
    const r = reason?.key ?? null;
    const consistent = r !== null && ((state.key === 'waiting' && !TERMINATED_REASONS.has(r)) || (state.key === 'terminated' && !WAITING_REASONS.has(r)));
    cands.push({ state: state.key, reason: consistent ? r : null, ts: state.ts });
  } else if (reason) {
    if (WAITING_REASONS.has(reason.key)) cands.push({ state: 'waiting', reason: reason.key, ts: reason.ts });
    else if (TERMINATED_REASONS.has(reason.key)) cands.push({ state: 'terminated', reason: reason.key, ts: reason.ts });
  }
  if (!cands.length) {
    const ready = pick(c, 'ready', f);
    if (ready && ready.value > 0) cands.push({ state: 'running', reason: null, ts: ready.ts });
  }
  cands.sort((a, b) => b.ts - a.ts || STATE_RANK[b.state] - STATE_RANK[a.state]);
  return cands[0] ?? null;
}

function phaseFallback(phase: string): Candidate | null {
  if (phase === 'Running') return { state: 'running', reason: null, ts: 0 };
  if (phase === 'Succeeded') return { state: 'terminated', reason: 'Completed', ts: 0 };
  if (phase === 'Failed') return { state: 'terminated', reason: 'Error', ts: 0 };
  if (phase === 'Pending') return { state: 'waiting', reason: null, ts: 0 };
  return null;
}

function synthPod(e: Entity, v: ClusterView): K8sObjectInput | null {
  const f = v.fresh;
  const containers = [...e.containers.entries()].filter(([, c]) => liveBag(c, f)).sort(([a], [b]) => a.localeCompare(b));
  const picked = containers.map(([name, bag]) => ({ name, bag, cand: containerCandidate(bag, f) }));
  const hasUsage =
    !!(pick(e, 'cpu.usage', f) || pick(e, 'memory.usage', f)) || containers.some(([, c]) => !!(pick(c, 'cpu.usage', f) || pick(c, 'memory.usage', f)));
  const phase =
    states(e, 'phase', f)[0]?.key ??
    (picked.some((p) => p.cand?.state === 'running') ? 'Running' : picked.some((p) => p.cand?.state === 'waiting') ? 'Pending' : hasUsage ? 'Running' : 'Unknown');
  const specContainers: Array<Record<string, unknown>> = [];
  const statuses: Array<Record<string, unknown> & { ready: boolean }> = [];
  for (const p of picked) {
    const c = p.bag;
    const cand = p.cand ?? phaseFallback(phase);
    const image = imageOf(c.tags) || imageOf(e.tags);
    const spec: Record<string, unknown> = { name: p.name, image };
    if (v.hasResources) {
      spec.resources = {
        requests: { cpu: val(c, 'cpu.request', f), memory: val(c, 'memory.request', f) },
        limits: { cpu: val(c, 'cpu.limit', f), memory: val(c, 'memory.limit', f) },
      };
    }
    specContainers.push(spec);
    const restartsReading = pick(c, 'restarts', f);
    const restarts = restartsReading ? Math.max(0, Math.round(restartsReading.value)) : 0;
    const state: Record<string, unknown> = {};
    if (cand?.state === 'running') state.running = {};
    else if (cand?.state === 'waiting') state.waiting = cand.reason ? { reason: cand.reason } : {};
    else if (cand?.state === 'terminated') {
      const reason = cand.reason ?? (phase === 'Succeeded' ? 'Completed' : 'Error');
      state.terminated = { reason, exitCode: exitCodeOf(reason) };
    }
    const lastTag = c.tags['k8s.container.status.last_terminated_reason'];
    const lastReason = states(c, 'lastTerminated', f)[0]?.key ?? (lastTag ? canonicalReason(lastTag) : null);
    const status: Record<string, unknown> & { ready: boolean } = { name: p.name, image, ready: false, restartCount: restarts, state };
    const ready = pick(c, 'ready', f);
    status.ready = ready ? ready.value > 0 : cand?.state === 'running';
    if (lastReason) {
      const key = `${v.cluster}/${e.namespace}/${e.name}/${p.name}`;
      const prev = v.terminations?.get(key);
      let at = prev?.at ?? null;
      if (prev && (restarts > prev.restarts || lastReason !== prev.reason)) at = restartsReading?.ts ?? v.now;
      v.terminations?.set(key, { reason: lastReason, restarts, at });
      status.lastState = { terminated: { reason: lastReason, exitCode: exitCodeOf(lastReason), ...(at !== null ? { finishedAt: iso(at) } : {}) } };
    }
    statuses.push(status);
  }
  const conditions: Array<Record<string, unknown>> = [];
  const readyKey = states(e, 'ready', f)[0]?.key;
  if (readyKey) conditions.push({ type: 'Ready', status: readyKey });
  else if (statuses.length) conditions.push({ type: 'Ready', status: statuses.every((s) => s.ready) ? 'True' : 'False' });
  const unschedulable = pick(e, 'unschedulable', f);
  if (unschedulable && unschedulable.value > 0) conditions.push({ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' });
  const statusReading = pick(e, 'statusReason', f);
  const statusReason = statusReading ? (POD_STATUS_REASONS[Math.round(statusReading.value)] ?? null) : null;

  const owner =
    ownerRef(e.tags) ??
    (
      [
        ['replicaset', 'ReplicaSet'],
        ['statefulset', 'StatefulSet'],
        ['daemonset', 'DaemonSet'],
        ['job', 'Job'],
      ] as const
    )
      .map(([field, kind]) => ({ kind: kind as string, name: k8sTag(e.tags, field) ?? '' }))
      .find((o) => o.name) ??
    null;
  let workload: { kind: string; name: string } | null = owner;
  const deployment = k8sTag(e.tags, 'deployment');
  const cronjob = k8sTag(e.tags, 'cronjob');
  if (deployment) workload = { kind: 'Deployment', name: deployment };
  else if (cronjob) workload = { kind: 'CronJob', name: cronjob };
  else if (owner?.kind === 'ReplicaSet') {
    const d = knownParent(v.names('Deployment', e.namespace), owner.name, RS_SUFFIX) ?? deploymentOfReplicaSet(owner.name);
    if (d) workload = { kind: 'Deployment', name: d };
  } else if (owner?.kind === 'Job') {
    const c = knownParent(v.names('CronJob', e.namespace), owner.name, JOB_SUFFIX) ?? cronJobOfJob(owner.name);
    if (c) workload = { kind: 'CronJob', name: c };
  }

  const age = pick(e, 'age', f);
  let created = age ? age.ts - age.value * 1000 : parseTime(e.tags['k8s.pod.start_time']);
  if (created !== null && (!Number.isFinite(created) || created > v.now)) created = null;
  const raw = {
    kind: 'Pod',
    metadata: {
      name: e.name,
      namespace: e.namespace,
      uid: k8sTag(e.tags, 'podUid'),
      ...(created !== null ? { creationTimestamp: iso(created) } : {}),
      ...(owner ? { ownerReferences: [{ kind: owner.kind, name: owner.name, controller: true }] } : {}),
    },
    spec: { nodeName: e.node ?? undefined, containers: specContainers },
    status: {
      phase,
      ...(statusReason ? { reason: statusReason } : {}),
      ...(created !== null ? { startTime: iso(created) } : {}),
      conditions,
      containerStatuses: statuses,
    },
  };
  const input = normalizeObject(raw);
  if (!input) return null;
  input.workloadKind = workload?.kind ?? null;
  input.workloadName = workload?.name ?? null;
  if (!v.hasResources) delete input.summary.missingLimits;
  input.summary.apmService = e.tags.service || null;
  input.summary.env = e.tags.env || null;
  input.summary.version = e.tags.version || input.summary.version || null;
  input.specHash = null;
  return input;
}

function synthNode(e: Entity, v: ClusterView): K8sObjectInput | null {
  const f = v.fresh;
  const t = e.tags;
  const byType = new Map<string, string>();
  for (const r of states(e, 'condition', f)) {
    const i = r.key.indexOf('=');
    const type = r.key.slice(0, i);
    if (i > 0 && !byType.has(type)) byType.set(type, r.key.slice(i + 1));
  }
  const conditions = [...byType.entries()].map(([type, status]) => ({ type, status }));
  const unschedulable = states(e, 'schedulable', f)[0]?.key === 'unschedulable';
  const labels: Record<string, string> = {};
  const zone = t['cloud.availability_zone'] || t.kube_zone || t.zone || t['availability-zone'];
  const region = t['cloud.region'] || t.kube_region || t.region;
  const instanceType = t['host.type'] || t.kube_instance_type || t['instance-type'];
  if (zone) labels['topology.kubernetes.io/zone'] = zone;
  if (region) labels['topology.kubernetes.io/region'] = region;
  if (instanceType) labels['node.kubernetes.io/instance-type'] = instanceType;
  if (t['os.type']) labels['kubernetes.io/os'] = t['os.type'];
  for (const role of (t.kube_node_role ?? '').split(',')) if (role.trim()) labels[`node-role.kubernetes.io/${role.trim()}`] = '';
  const age = pick(e, 'age', f);
  const created = age ? age.ts - age.value * 1000 : null;
  const cpuAllocatable = val(e, 'cpu.allocatable', f);
  const memAllocatable = val(e, 'memory.allocatable', f);
  const pods = val(e, 'pods.allocatable', f);
  const runtime =
    t['container.runtime'] && t['container.runtime.version'] ? `${t['container.runtime']}://${t['container.runtime.version']}` : t.container_runtime_version || undefined;
  const raw = {
    kind: 'Node',
    metadata: { name: e.name, uid: t['k8s.node.uid'] || undefined, labels, ...(created !== null && created <= v.now ? { creationTimestamp: iso(created) } : {}) },
    spec: unschedulable ? { unschedulable: true } : {},
    status: {
      conditions,
      // Without a capacity metric (OpenTelemetry), allocatable is the closest figure.
      capacity: { cpu: val(e, 'cpu.capacity', f) ?? cpuAllocatable, memory: val(e, 'memory.capacity', f) ?? memAllocatable, pods },
      allocatable: { cpu: cpuAllocatable, memory: memAllocatable, pods },
      nodeInfo: {
        kubeletVersion: t['k8s.kubelet.version'] || t.kubelet_version || undefined,
        osImage: t['os.description'] || t.os_image || undefined,
        operatingSystem: t['os.type'] || undefined,
        containerRuntimeVersion: runtime,
      },
    },
  };
  const input = normalizeObject(raw);
  if (!input) return null;
  if (!byType.has('Ready')) {
    // A node still reporting metrics without a Ready condition metric is taken as ready.
    const pressure = conditions.some((c) => PRESSURE.has(c.type) && c.status === 'True');
    input.status = `Ready${unschedulable ? ',SchedulingDisabled' : ''}`;
    input.health = pressure || unschedulable ? 'warning' : 'ok';
    input.unhealthySince = null;
  }
  return input;
}

function synthOther(e: Entity, v: ClusterView, pods: K8sObjectInput[], jobs: K8sObjectInput[]): K8sObjectInput | null {
  const f = v.fresh;
  const t = e.tags;
  const n = (field: string) => {
    const x = val(e, field, f);
    return x === null ? null : Math.round(x);
  };
  const metadata: Record<string, unknown> = { name: e.name, namespace: e.namespace };
  let raw: Record<string, unknown>;
  switch (e.kind) {
    case 'Deployment':
    case 'StatefulSet': {
      const availableRaw = n('replicas.available') ?? n('replicas.ready');
      const desired = n('replicas.desired') ?? n('replicas.current') ?? availableRaw ?? 0;
      const available = availableRaw ?? 0;
      const current = n('replicas.current') ?? desired;
      const updated = n('replicas.updated') ?? desired;
      const ready = n('replicas.ready') ?? available;
      raw =
        e.kind === 'Deployment'
          ? {
              kind: e.kind,
              metadata,
              spec: { replicas: desired },
              status: {
                replicas: current,
                updatedReplicas: updated,
                readyReplicas: ready,
                availableReplicas: available,
                unavailableReplicas: n('replicas.unavailable') ?? Math.max(0, desired - available),
              },
            }
          : { kind: e.kind, metadata, spec: { replicas: desired }, status: { currentReplicas: current, readyReplicas: ready, availableReplicas: available, updatedReplicas: updated } };
      break;
    }
    case 'DaemonSet': {
      const desired = n('replicas.desired') ?? 0;
      const unavailable = n('replicas.unavailable');
      const ready = n('replicas.ready') ?? 0;
      const available = unavailable !== null ? Math.max(0, desired - unavailable) : ready;
      raw = {
        kind: e.kind,
        metadata,
        status: {
          desiredNumberScheduled: desired,
          currentNumberScheduled: n('replicas.current') ?? desired,
          numberReady: ready,
          numberAvailable: available,
          updatedNumberScheduled: n('replicas.updated') ?? desired,
          numberUnavailable: unavailable ?? Math.max(0, desired - available),
          numberMisscheduled: n('replicas.misscheduled') ?? 0,
        },
      };
      break;
    }
    case 'ReplicaSet': {
      const desired = n('replicas.desired') ?? 0;
      const available = n('replicas.available') ?? n('replicas.ready') ?? 0;
      const ref = ownerRef(t);
      const deployment =
        k8sTag(t, 'deployment') ??
        (ref?.kind === 'Deployment' ? ref.name : null) ??
        knownParent(v.names('Deployment', e.namespace), e.name, RS_SUFFIX) ??
        deploymentOfReplicaSet(e.name);
      if (deployment) metadata.ownerReferences = [{ kind: 'Deployment', name: deployment, controller: true }];
      raw = { kind: e.kind, metadata, spec: { replicas: desired }, status: { replicas: n('replicas.current') ?? available, readyReplicas: n('replicas.ready') ?? available, availableReplicas: available } };
      break;
    }
    case 'Job': {
      const owned = pods.filter((p) => p.namespace === e.namespace && p.ownerKind === 'Job' && p.ownerName === e.name);
      const active = n('job.active') ?? owned.filter((p) => p.summary.phase === 'Running' || p.summary.phase === 'Pending').length;
      const succeeded = n('job.succeeded') ?? 0;
      const failed = n('job.failed') ?? 0;
      const desired = n('job.desired');
      const complete = (n('job.complete') ?? 0) > 0 || (desired !== null && desired > 0 && succeeded >= desired) || (succeeded > 0 && active === 0);
      const failing = !complete && ((n('job.failure') ?? 0) > 0 || (failed > 0 && active === 0));
      const ref = ownerRef(t);
      const cron = k8sTag(t, 'cronjob') ?? (ref?.kind === 'CronJob' ? ref.name : null) ?? knownParent(v.names('CronJob', e.namespace), e.name, JOB_SUFFIX) ?? cronJobOfJob(e.name);
      if (cron) metadata.ownerReferences = [{ kind: 'CronJob', name: cron, controller: true }];
      const conditions = complete ? [{ type: 'Complete', status: 'True' }] : failing ? [{ type: 'Failed', status: 'True' }] : [];
      raw = {
        kind: e.kind,
        metadata,
        spec: desired !== null ? { completions: desired } : {},
        status: { active, succeeded, failed, conditions, ...(active || succeeded || failed ? { startTime: iso(Math.max(e.latest[0], e.latest[1])) } : {}) },
      };
      break;
    }
    case 'CronJob': {
      const owned = jobs.filter((j) => j.namespace === e.namespace && j.ownerKind === 'CronJob' && j.ownerName === e.name && j.status === 'Running');
      const active = n('cronjob.active') ?? owned.length;
      const since = (field: string) => {
        const r = pick(e, field, f);
        return r ? iso(r.ts - r.value * 1000) : undefined;
      };
      raw = {
        kind: e.kind,
        metadata,
        spec: { suspend: (n('cronjob.suspend') ?? 0) > 0 },
        status: { active: Array.from({ length: Math.max(0, active) }, () => ({})), lastScheduleTime: since('cronjob.sinceSchedule'), lastSuccessfulTime: since('cronjob.sinceSuccess') },
      };
      break;
    }
    case 'HorizontalPodAutoscaler': {
      let target: { kind: string; name: string } | null = null;
      const refName = t['k8s.hpa.scaletargetref.name'];
      const refKind = t['k8s.hpa.scaletargetref.kind'];
      if (refName) target = { kind: parseK8sKind(refKind) ?? refKind ?? 'Deployment', name: refName };
      else if (k8sTag(t, 'deployment')) target = { kind: 'Deployment', name: k8sTag(t, 'deployment')! };
      else if (k8sTag(t, 'statefulset')) target = { kind: 'StatefulSet', name: k8sTag(t, 'statefulset')! };
      else if (v.names('Deployment', e.namespace).includes(e.name)) target = { kind: 'Deployment', name: e.name };
      else if (v.names('StatefulSet', e.namespace).includes(e.name)) target = { kind: 'StatefulSet', name: e.name };
      raw = {
        kind: e.kind,
        metadata,
        spec: { minReplicas: n('hpa.min') ?? undefined, maxReplicas: n('hpa.max') ?? undefined, scaleTargetRef: target ?? {} },
        status: { currentReplicas: n('hpa.current') ?? undefined, desiredReplicas: n('hpa.desired') ?? undefined },
      };
      break;
    }
    case 'PersistentVolumeClaim': {
      const phase = states(e, 'pvc.phase', f)[0]?.key ?? null;
      raw = { kind: e.kind, metadata, spec: { storageClassName: t['k8s.storageclass.name'] || t.storageclass || undefined }, status: phase ? { phase } : {} };
      const input = normalizeObject(raw);
      if (input && !phase) {
        input.status = 'Unknown';
        input.health = 'neutral';
        input.unhealthySince = null;
        if (input.summary.pvc) input.summary.pvc.phase = null;
      }
      return input;
    }
    case 'Namespace':
      raw = { kind: e.kind, metadata: { name: e.name }, status: { phase: n('namespace.phase') === 0 ? 'Terminating' : 'Active' } };
      break;
    default:
      return null;
  }
  const input = normalizeObject(raw);
  if (input) input.specHash = null;
  return input;
}

/** Workloads get images, service tags and (with limit metrics) requests, limits and missing limits from their pods. */
function enrichWorkloads(objects: K8sObjectInput[], pods: K8sObjectInput[], hasResources: boolean): void {
  const byRef = new Map<string, K8sObjectInput[]>();
  const add = (kind: string | null, namespace: string, name: string | null, p: K8sObjectInput) => {
    if (!kind || !name) return;
    const key = `${kind}\u0000${namespace}\u0000${name}`;
    const list = byRef.get(key);
    if (!list) byRef.set(key, [p]);
    else if (list[list.length - 1] !== p) list.push(p);
  };
  for (const p of pods) {
    add(p.workloadKind, p.namespace, p.workloadName, p);
    add(p.ownerKind, p.namespace, p.ownerName, p);
  }
  for (const o of objects) {
    if (!WORKLOAD_KINDS.has(o.kind)) continue;
    const s = o.summary;
    if (!hasResources) delete s.missingLimits;
    const list = byRef.get(`${o.kind}\u0000${o.namespace}\u0000${o.name}`);
    if (!list?.length) continue;
    s.images = [...new Set(list.flatMap((p) => p.summary.images ?? []))].slice(0, 20);
    s.apmService = list.find((p) => p.summary.apmService)?.summary.apmService ?? s.apmService ?? null;
    s.env = list.find((p) => p.summary.env)?.summary.env ?? s.env ?? null;
    s.version = list.find((p) => p.summary.version)?.summary.version ?? s.version ?? null;
    if (hasResources) {
      s.missingLimits = Math.max(...list.map((p) => p.summary.missingLimits ?? 0));
      const rep = list.find((p) => p.summary.phase === 'Running') ?? list[0]!;
      s.requests = rep.summary.requests;
      s.limits = rep.summary.limits;
    }
  }
}

interface Usage {
  cpu: number | null;
  memory: number | null;
  memLimitPct: number | null;
  containers: Record<string, { cpu: number | null; memory: number | null }> | null;
  at: number;
}

function podUsage(e: Entity, f: Fresh): Usage | null {
  const cpuR = pick(e, 'cpu.usage', f);
  const memR = pick(e, 'memory.usage', f);
  let at = Math.max(cpuR?.ts ?? -Infinity, memR?.ts ?? -Infinity);
  let cpuSum: number | null = null;
  let memSum: number | null = null;
  let pct: number | null = null;
  const containers: Record<string, { cpu: number | null; memory: number | null }> = {};
  for (const [name, c] of e.containers) {
    if (!liveBag(c, f)) continue;
    const cc = pick(c, 'cpu.usage', f);
    const cm = pick(c, 'memory.usage', f);
    if (!cc && !cm) continue;
    containers[name] = { cpu: cc?.value ?? null, memory: cm?.value ?? null };
    if (cc) {
      cpuSum = (cpuSum ?? 0) + cc.value;
      at = Math.max(at, cc.ts);
    }
    if (cm) {
      memSum = (memSum ?? 0) + cm.value;
      at = Math.max(at, cm.ts);
      const limit = val(c, 'memory.limit', f);
      if (limit && limit > 0) pct = Math.max(pct ?? 0, (cm.value / limit) * 100);
    }
  }
  const cpu = cpuR?.value ?? cpuSum;
  const memory = memR?.value ?? memSum;
  if (cpu === null && memory === null) return null;
  return { cpu, memory, memLimitPct: pct, containers: Object.keys(containers).length ? containers : null, at };
}

function clusterProvider(platform: string | null, cloudProvider: string | null, nodes: K8sObjectInput[]): { provider: string | null; distribution: string | null; version: string | null } {
  const detected = detectCluster(nodes);
  let provider: string | null = null;
  let distribution: string | null = null;
  const p = (platform ?? '').toLowerCase();
  if (p === 'aws_eks') [provider, distribution] = ['aws', 'eks'];
  else if (p === 'gcp_kubernetes_engine') [provider, distribution] = ['gcp', 'gke'];
  else if (p === 'azure_aks') [provider, distribution] = ['azure', 'aks'];
  else if (p.includes('openshift')) distribution = 'openshift';
  provider ??= cloudProvider || detected.provider;
  distribution ??= detected.distribution;
  if (!provider || !distribution) {
    const names = nodes.map((n) => n.name);
    if (names.some((n) => n.startsWith('gke-'))) {
      provider ??= 'gcp';
      distribution ??= 'gke';
    } else if (names.some((n) => n.startsWith('aks-'))) {
      provider ??= 'azure';
      distribution ??= 'aks';
    } else if (names.some((n) => n.endsWith('.compute.internal') || n.endsWith('.ec2.internal'))) provider ??= 'aws';
  }
  return { provider, distribution, version: detected.version };
}

function buildCluster(name: string, list: Prepared[], opts: { now: number; terminations?: TerminationTracker | null }): ClusterInventory {
  const fresh: Fresh = [-Infinity, -Infinity];
  for (const p of list) if (p.row.ts > fresh[p.cls]) fresh[p.cls] = p.row.ts;
  const alias = datadogNodeAliases(list);
  const entities = new Map<string, Entity>();
  const entity = (kind: K8sKind, namespace: string, objName: string): Entity => {
    const key = `${kind}\u0000${namespace}\u0000${objName}`;
    let e = entities.get(key);
    if (!e) entities.set(key, (e = { ...newBag(), kind, namespace, name: objName, schemes: new Set(), containers: new Map(), node: null }));
    return e;
  };
  const schemes = new Set<K8sMetricScheme>();
  let hasResources = false;
  let platform: string | null = null;
  let cloudProvider: string | null = null;
  for (const p of list) {
    const { row, def, cls } = p;
    const tags = row.tags;
    schemes.add(def.scheme);
    platform ??= tags['cloud.platform'] || null;
    cloudProvider ??= tags['cloud.provider'] || null;
    const ns = k8sTag(tags, 'namespace');
    if (ns) {
      const nsEntity = entity('Namespace', '', ns);
      nsEntity.schemes.add(def.scheme);
      bump(nsEntity, cls, row.ts);
    }
    const conv = toReading(def, row, cls);
    if (!conv) continue;
    if (/^(cpu|memory)\.(limit|request)$/.test(conv.field)) hasResources = true;
    const record = (e: Entity, bag: Bag = e) => {
      e.schemes.add(def.scheme);
      Object.assign(e.tags, tags);
      bump(e, cls, row.ts);
      if (bag !== e) Object.assign(bag.tags, tags);
      addReading(bag, conv.field, conv.reading);
    };
    if (def.level === 'pod' || def.level === 'container') {
      const pod = k8sTag(tags, 'pod');
      const container = k8sTag(tags, 'container');
      if (ns && pod) {
        const e = entity('Pod', ns, pod);
        const node = podNode(p, alias);
        if (node) e.node = node;
        if (def.level === 'container' && container) {
          let bag = e.containers.get(container);
          if (!bag) e.containers.set(container, (bag = newBag()));
          record(e, bag);
        } else record(e);
      } else if (def.scheme === 'datadog' && cls === 1 && !pod && !ns && !container && row.host) {
        // Kubelet check totals without pod tags are node-level.
        const node = alias(row.host);
        if (node) record(entity('Node', '', node));
      }
      continue;
    }
    if (def.level === 'node') {
      const node = k8sTag(tags, 'node') ?? (def.scheme === 'datadog' && cls === 1 ? (row.host ? alias(row.host) : null) : row.host);
      if (node) record(entity('Node', '', node));
      continue;
    }
    const kind = LEVEL_KINDS[def.level];
    if (kind === 'Namespace') {
      if (ns) record(entity('Namespace', '', ns));
      continue;
    }
    const field = K8S_KIND_TAG[kind];
    const objName = field ? k8sTag(tags, field) : undefined;
    if (objName) record(entity(kind, ns ?? 'default', objName));
  }

  const live = [...entities.values()].filter((e) => liveBag(e, fresh));
  const names = new Map<string, string[]>();
  for (const e of live) {
    const key = `${e.kind}\u0000${e.namespace}`;
    const l = names.get(key);
    if (l) l.push(e.name);
    else names.set(key, [e.name]);
  }
  const view: ClusterView = {
    cluster: name,
    fresh,
    hasResources,
    now: opts.now,
    terminations: opts.terminations ?? null,
    names: (kind, namespace) => names.get(`${kind}\u0000${namespace}`) ?? [],
  };
  const schemeOf = (e: Entity): K8sMetricScheme => (e.schemes.has('otel') ? 'otel' : 'datadog');
  const objects: InventoryObject[] = [];
  const pods: K8sObjectInput[] = [];
  const nodes: K8sObjectInput[] = [];
  const usage: UsageEntry[] = [];
  const podUsageByNode = new Map<string, { cpu: number | null; memory: number | null; at: number }>();
  for (const e of live) {
    if (e.kind !== 'Pod' && e.kind !== 'Node') continue;
    const input = e.kind === 'Pod' ? synthPod(e, view) : synthNode(e, view);
    if (!input) continue;
    objects.push({ input, scheme: schemeOf(e) });
    (e.kind === 'Pod' ? pods : nodes).push(input);
    if (e.kind !== 'Pod') continue;
    const u = podUsage(e, fresh);
    if (!u) continue;
    usage.push({ kind: 'Pod', namespace: e.namespace, name: e.name, cpu: u.cpu, memory: u.memory, memLimitPct: u.memLimitPct, containers: u.containers, at: u.at, scheme: schemeOf(e) });
    if (e.node) {
      const sum = podUsageByNode.get(e.node) ?? { cpu: null, memory: null, at: -Infinity };
      if (u.cpu !== null) sum.cpu = (sum.cpu ?? 0) + u.cpu;
      if (u.memory !== null) sum.memory = (sum.memory ?? 0) + u.memory;
      sum.at = Math.max(sum.at, u.at);
      podUsageByNode.set(e.node, sum);
    }
  }
  for (const e of live) {
    if (e.kind !== 'Node') continue;
    const cpuR = pick(e, 'cpu.usage', fresh);
    const memR = pick(e, 'memory.usage', fresh);
    const sum = podUsageByNode.get(e.name);
    const cpu = cpuR?.value ?? sum?.cpu ?? null;
    const memory = memR?.value ?? sum?.memory ?? null;
    if (cpu === null && memory === null) continue;
    const at = Math.max(cpuR?.ts ?? -Infinity, memR?.ts ?? -Infinity, cpuR && memR ? -Infinity : (sum?.at ?? -Infinity));
    usage.push({ kind: 'Node', namespace: '', name: e.name, cpu, memory, memLimitPct: null, at, scheme: schemeOf(e) });
  }
  // Jobs before CronJobs (a CronJob's active count), the rest in any order.
  const rest = live.filter((e) => e.kind !== 'Pod' && e.kind !== 'Node').sort((a, b) => Number(b.kind === 'Job') - Number(a.kind === 'Job'));
  const jobs: K8sObjectInput[] = [];
  const others: K8sObjectInput[] = [];
  for (const e of rest) {
    const input = synthOther(e, view, pods, jobs);
    if (!input) continue;
    objects.push({ input, scheme: schemeOf(e) });
    others.push(input);
    if (input.kind === 'Job') jobs.push(input);
  }
  enrichWorkloads(others, pods, hasResources);
  const goneKinds = fresh[0] > -Infinity ? ALL_LEVEL_KINDS : KUBELET_KINDS;
  return {
    name,
    schemes: [...schemes].sort(),
    objects,
    usage,
    goneKinds: [...goneKinds],
    ...clusterProvider(platform, cloudProvider, nodes),
    freshest: Math.max(fresh[0], fresh[1]),
  };
}

/** Turns the newest points of the mapped Kubernetes series into per-cluster objects and usage. */
export function buildInventory(rows: MetricRow[], opts: { now: number; terminations?: TerminationTracker | null; truncated?: boolean }): Inventory {
  const sorted = [...rows].sort((a, b) => a.ts - b.ts);
  const byCluster = new Map<string, Prepared[]>();
  for (const p of assignClusters(sorted)) {
    const list = byCluster.get(p.cluster);
    if (list) list.push(p);
    else byCluster.set(p.cluster, [p]);
  }
  const clusters = [...byCluster.entries()].map(([name, list]) => buildCluster(name, list, opts)).sort((a, b) => a.name.localeCompare(b.name));
  return { clusters, truncated: !!opts.truncated };
}

// ---------------------------------------------------------------- reading the metrics store

function parseTags(v: unknown): Record<string, string> {
  let o = v;
  if (typeof v === 'string') {
    try {
      o = JSON.parse(v);
    } catch {
      return {};
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(o as Record<string, unknown>)) if (x !== null && x !== undefined) out[k] = String(x);
  return out;
}

/** The newest point (within 5 minutes) of every mapped Kubernetes series seen in the last 15 minutes. */
export async function loadInventoryRows(ctx: Pick<Ctx, 'db'>, now: number): Promise<{ rows: MetricRow[]; truncated: boolean }> {
  const series = await query<{ id: unknown; name: string; host: string | null; tags: unknown }>(
    ctx,
    sql`
      select s.id, s.name, s.host,
        (select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) from jsonb_each_text(s.tags) e
          where e.key = any(string_to_array(${INVENTORY_TAG_KEYS.join(',')}, ','))) as tags
      from metric_series s
      where s.name = any(string_to_array(${K8S_METRICS.map((d) => d.name).join(',')}, ','))
        and s.last_seen_at > ${iso(now - SERIES_WINDOW_MS)}::timestamptz
      order by s.id
      limit ${MAX_SERIES + 1}`,
  );
  const truncated = series.length > MAX_SERIES;
  const byId = new Map<number, { name: string; host: string | null; tags: Record<string, string> }>();
  for (const s of series.slice(0, MAX_SERIES)) byId.set(num(s.id), { name: s.name, host: s.host || null, tags: parseTags(s.tags) });
  const rows: MetricRow[] = [];
  for (const part of chunk([...byId.keys()], ID_CHUNK)) {
    const points = await query<{ series_id: unknown; ts: unknown; last: unknown }>(
      ctx,
      sql`
        select s.id as series_id, p.ts, p.last
        from unnest(string_to_array(${idList(part)}, ',')::bigint[]) as s(id)
        cross join lateral (
          select ts, last from metric_points
          where series_id = s.id and ts > ${iso(now - POINT_WINDOW_MS)}::timestamptz
          order by ts desc
          limit 1
        ) p`,
    );
    for (const p of points) {
      const s = byId.get(num(p.series_id));
      const ts = toMs(p.ts);
      const value = numOrNull(p.last);
      if (s && ts !== null && value !== null) rows.push({ name: s.name, host: s.host, tags: s.tags, ts, value });
    }
  }
  rows.sort((a, b) => a.ts - b.ts);
  return { rows, truncated };
}

// ---------------------------------------------------------------- the loop

export const terminationTracker = (ctx: Pick<Ctx, 'db'>): TerminationTracker => dbState(ctx, 'kubernetes.lastTerminations', () => new Lru<string, TerminationMark>(TERMINATIONS));

export interface InventoryRunResult {
  /** Series points read. */
  rows: number;
  clusters: number;
  objects: number;
  written: number;
  gone: number;
  usage: number;
  changes: number;
  truncated: boolean;
}

/**
 * One inventory pass: objects of clusters known only from metrics, usage for every cluster, node
 * hosts, deletions (objects whose series stopped while their cluster kept reporting) and change
 * events (node joins/removals, autoscaling). A failing cluster does not stop the others.
 */
export async function runK8sInventory(ctx: Ctx, now = Date.now()): Promise<InventoryRunResult> {
  const { rows, truncated } = await loadInventoryRows(ctx, now);
  const result: InventoryRunResult = { rows: rows.length, clusters: 0, objects: 0, written: 0, gone: 0, usage: 0, changes: 0, truncated };
  if (!rows.length) return result;
  if (truncated) ctx.log.warn(`kubernetes inventory: more than ${MAX_SERIES} Kubernetes series; reading the first ${MAX_SERIES} and not detecting deletions`);
  const inventory = buildInventory(rows, { now, truncated, terminations: terminationTracker(ctx) });
  const metas = new Map(
    (await query<{ name: string; meta: K8sClusterMeta | string | null }>(ctx, sql`select name, meta from k8s_clusters`)).map((r) => [
      r.name,
      (typeof r.meta === 'string' ? (JSON.parse(r.meta) as K8sClusterMeta) : r.meta) ?? {},
    ]),
  );
  for (const c of inventory.clusters) {
    try {
      const meta = metas.get(c.name) ?? {};
      // Kinds a k8sobjects pull refreshed recently belong to the snapshot.
      const skip = new Set<K8sKind>();
      for (const [kind, pull] of Object.entries(meta.pulls ?? {})) if (pull && now - pull.receivedAt < K8S_LIMITS.snapshotFreshMs) skip.add(kind as K8sKind);
      const continuing = typeof meta.lastMetricsAt === 'number' && now - meta.lastMetricsAt <= METRICS_GAP_MS;
      let firstSeenAt = now;
      for (const scheme of c.schemes) {
        const detected = skip.has('Node') ? {} : { provider: c.provider, distribution: c.distribution, version: c.version };
        firstSeenAt = await touchCluster(ctx, c.name, { source: 'metrics', scheme, ...detected }, now);
      }
      const transitions: K8sTransition[] = [];
      for (const scheme of c.schemes) {
        const inputs = c.objects.filter((o) => o.scheme === scheme && !skip.has(o.input.kind)).map((o) => o.input);
        if (!inputs.length) continue;
        const res = await upsertObjects(ctx, c.name, inputs, { source: 'metrics', now, scheme });
        result.written += res.written;
        transitions.push(...res.transitions);
      }
      const changes: ChangeEventInput[] = await changeEventsFor(ctx, c.name, transitions, continuing ? firstSeenAt : now, now);
      if (!truncated) {
        const removed = await markGone(
          ctx,
          c.name,
          c.goneKinds.filter((k) => !skip.has(k)),
          now,
          now,
        );
        result.gone += removed.length;
        changes.push(...removalEvents(removed, now, () => true));
      }
      if (changes.length) {
        try {
          result.changes += await recordChangeEvents(ctx, changes);
        } catch (err) {
          ctx.log.warn(`kubernetes inventory: recording change events of ${c.name} failed: ${errorMessage(err)}`);
        }
      }
      if (c.usage.length) result.usage += await updateUsage(ctx, c.name, c.usage, now);
      if (!skip.has('Node')) {
        await reportNodes(
          ctx,
          c.name,
          c.objects.filter((o) => o.input.kind === 'Node').map((o) => o.input),
          now,
        );
      }
      result.clusters++;
      result.objects += c.objects.filter((o) => !skip.has(o.input.kind)).length;
    } catch (err) {
      ctx.log.warn(`kubernetes inventory: cluster ${c.name} failed: ${errorMessage(err)}`);
    }
  }
  return result;
}
