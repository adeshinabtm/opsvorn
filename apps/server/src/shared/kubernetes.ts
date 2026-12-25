// Kubernetes inventory: object model, API response shapes, the metric mapping table (OpenTelemetry
// and Datadog Agent naming) and link builders. Shared by the server (telemetry/kubernetes) and the
// web app (pages/infrastructure/kubernetes). Keep free of Node-only imports.
import { formatTagValue } from './metrics-query';
import type { NamedQuery } from './query';
import { formatSearchTerm } from './search';

// ---------------------------------------------------------------- kinds

export const K8S_KINDS = [
  'Node',
  'Namespace',
  'Pod',
  'Deployment',
  'ReplicaSet',
  'StatefulSet',
  'DaemonSet',
  'Job',
  'CronJob',
  'Service',
  'Ingress',
  'PersistentVolumeClaim',
  'HorizontalPodAutoscaler',
] as const;
export type K8sKind = (typeof K8S_KINDS)[number];

export function isK8sKind(v: unknown): v is K8sKind {
  return typeof v === 'string' && (K8S_KINDS as readonly string[]).includes(v);
}

/** Lowercase plural resource name (as in `kubectl get <resource>` and the API path) → kind. */
export const K8S_RESOURCE_KINDS: Record<string, K8sKind> = {
  nodes: 'Node',
  namespaces: 'Namespace',
  pods: 'Pod',
  deployments: 'Deployment',
  replicasets: 'ReplicaSet',
  statefulsets: 'StatefulSet',
  daemonsets: 'DaemonSet',
  jobs: 'Job',
  cronjobs: 'CronJob',
  services: 'Service',
  ingresses: 'Ingress',
  persistentvolumeclaims: 'PersistentVolumeClaim',
  horizontalpodautoscalers: 'HorizontalPodAutoscaler',
};

/** Kind → its plural resource name (used in URLs). */
export const K8S_KIND_RESOURCES = Object.fromEntries(Object.entries(K8S_RESOURCE_KINDS).map(([r, k]) => [k, r])) as Record<K8sKind, string>;

/** Accepts a kind ("Pod"), a plural resource ("pods"), a singular ("pod") or a short name ("deploy"). */
export function parseK8sKind(raw: unknown): K8sKind | null {
  if (typeof raw !== 'string' || !raw) return null;
  if (isK8sKind(raw)) return raw;
  const lower = raw.toLowerCase();
  if (K8S_RESOURCE_KINDS[lower]) return K8S_RESOURCE_KINDS[lower]!;
  for (const kind of K8S_KINDS) {
    const l = K8S_KIND_LABELS[kind];
    if (kind.toLowerCase() === lower || l.short === lower) return kind;
  }
  return null;
}

export const K8S_CLUSTER_SCOPED: ReadonlySet<K8sKind> = new Set<K8sKind>(['Node', 'Namespace']);

/** Kinds that own pods (directly or through a ReplicaSet/Job). */
export const K8S_WORKLOAD_KINDS: ReadonlySet<K8sKind> = new Set<K8sKind>(['Deployment', 'ReplicaSet', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob']);

export const K8S_KIND_LABELS: Record<K8sKind, { one: string; many: string; short: string }> = {
  Node: { one: 'Node', many: 'Nodes', short: 'node' },
  Namespace: { one: 'Namespace', many: 'Namespaces', short: 'ns' },
  Pod: { one: 'Pod', many: 'Pods', short: 'pod' },
  Deployment: { one: 'Deployment', many: 'Deployments', short: 'deploy' },
  ReplicaSet: { one: 'ReplicaSet', many: 'ReplicaSets', short: 'rs' },
  StatefulSet: { one: 'StatefulSet', many: 'StatefulSets', short: 'sts' },
  DaemonSet: { one: 'DaemonSet', many: 'DaemonSets', short: 'ds' },
  Job: { one: 'Job', many: 'Jobs', short: 'job' },
  CronJob: { one: 'CronJob', many: 'CronJobs', short: 'cj' },
  Service: { one: 'Service', many: 'Services', short: 'svc' },
  Ingress: { one: 'Ingress', many: 'Ingresses', short: 'ing' },
  PersistentVolumeClaim: { one: 'PersistentVolumeClaim', many: 'PersistentVolumeClaims', short: 'pvc' },
  HorizontalPodAutoscaler: { one: 'HorizontalPodAutoscaler', many: 'HorizontalPodAutoscalers', short: 'hpa' },
};

// ---------------------------------------------------------------- sources, health, limits

/** How an object is known: a k8sobjects pull, a watch event, or only from metrics. */
export const K8S_SOURCES = ['snapshot', 'watch', 'metrics'] as const;
export type K8sSource = (typeof K8S_SOURCES)[number];

/** Health of an object; drives colors and the default sort. */
export const K8S_HEALTHS = ['critical', 'warning', 'ok', 'neutral'] as const;
export type K8sHealth = (typeof K8S_HEALTHS)[number];

export function healthRank(h: K8sHealth | string): number {
  const i = (K8S_HEALTHS as readonly string[]).indexOf(h);
  return i < 0 ? K8S_HEALTHS.length : i;
}

export const K8S_SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;
export type K8sSeverity = (typeof K8S_SEVERITIES)[number];

export function severityRank(s: K8sSeverity | string): number {
  const i = (K8S_SEVERITIES as readonly string[]).indexOf(s);
  return i < 0 ? K8S_SEVERITIES.length : i;
}

/** Cluster name used when neither `k8s.cluster.name`, `kube_cluster_name` nor `X-Opsvorn-Cluster` is set. */
export const DEFAULT_CLUSTER = 'default';

export const K8S_LIMITS = {
  /** Objects kept per cluster (live plus recently deleted). Beyond it, new objects are dropped. */
  maxObjectsPerCluster: 50_000,
  maxLabels: 64,
  maxAnnotations: 32,
  maxLabelValue: 256,
  maxAnnotationValue: 512,
  maxNameLength: 253,
  /** Deleted objects stay visible ("recently terminated") this long, then are purged. */
  deletedRetentionMs: 24 * 3_600_000,
  /** Snapshot objects not refreshed for this many pull intervals are marked deleted. */
  staleIntervals: 3,
  /** Assumed k8sobjects pull interval until one is learned (the receiver's default is 1 h). */
  defaultPullIntervalMs: 3_600_000,
  /** Objects known only from metrics are marked deleted when their series go quiet this long. */
  metricsStaleMs: 10 * 60_000,
  /** Objects refreshed by a snapshot within this long are not overwritten by the metrics path. */
  snapshotFreshMs: 10 * 60_000,
  /** Clusters with no data for this long are removed with their objects. */
  clusterRetentionMs: 7 * 24 * 3_600_000,
  /** A cluster with no data for this long is shown as stale. */
  clusterStaleMs: 10 * 60_000,
  maxListLimit: 500,
  defaultListLimit: 100,
  maxUsageIds: 100,
} as const;

// ---------------------------------------------------------------- object model

/** CPU in cores, memory in bytes. */
export interface K8sResources {
  cpu?: number | null;
  memory?: number | null;
}

export interface K8sCondition {
  type: string;
  /** "True", "False" or "Unknown". */
  status: string;
  reason?: string | null;
  message?: string | null;
  /** lastTransitionTime (ISO). */
  since?: string | null;
}

export interface K8sTermination {
  reason: string | null;
  exitCode: number | null;
  signal?: number | null;
  message?: string | null;
  startedAt?: string | null;
  finishedAt: string | null;
}

export interface K8sContainer {
  name: string;
  image: string;
  init?: boolean;
  ready: boolean;
  restarts: number;
  state: 'running' | 'waiting' | 'terminated' | 'unknown';
  /** Waiting or terminated reason (CrashLoopBackOff, ImagePullBackOff, Completed, OOMKilled…). */
  reason?: string | null;
  message?: string | null;
  exitCode?: number | null;
  startedAt?: string | null;
  lastTermination?: K8sTermination | null;
  requests?: K8sResources;
  limits?: K8sResources;
}

/** A container of a workload's pod template, with what it requests and is limited to. */
export interface K8sTemplateContainer {
  name: string;
  image: string | null;
  requests: K8sResources;
  limits: K8sResources;
}

export interface K8sReplicas {
  desired: number | null;
  current?: number | null;
  ready?: number | null;
  available?: number | null;
  updated?: number | null;
  unavailable?: number | null;
  misscheduled?: number | null;
}

export interface K8sTaint {
  key: string;
  value?: string | null;
  effect: string;
}

/**
 * Normalized object state. Every field is optional: which ones are set depends on the kind and on
 * the source (objects known only from metrics carry what the metrics tell).
 */
export interface K8sSummary {
  // Pods
  phase?: string | null;
  reason?: string | null;
  message?: string | null;
  qosClass?: string | null;
  podIP?: string | null;
  hostIP?: string | null;
  startTime?: string | null;
  readyContainers?: number;
  totalContainers?: number;
  restarts?: number;
  containers?: K8sContainer[];
  /** First waiting reason among the containers (CrashLoopBackOff, ImagePullBackOff…). */
  waitingReason?: string | null;
  /** Most recent container termination. */
  lastTermination?: (K8sTermination & { container: string }) | null;
  /** PodScheduled=False message, e.g. "0/6 nodes are available: 6 Insufficient cpu." */
  schedulerMessage?: string | null;
  serviceAccount?: string | null;
  priorityClass?: string | null;
  /** PersistentVolumeClaims mounted by the pod. */
  claims?: string[];
  terminating?: boolean;
  // Common
  conditions?: K8sCondition[];
  images?: string[];
  /** Sum over the (non-init) containers. */
  requests?: K8sResources;
  limits?: K8sResources;
  /** Number of containers without a memory limit (pods) or pods without limits (workloads). */
  missingLimits?: number;
  // Workloads
  replicas?: K8sReplicas;
  revision?: string | null;
  strategy?: string | null;
  selector?: Record<string, string>;
  paused?: boolean;
  /** The pod template's (non-init) containers, so rightsizing knows each container's requests and limits. */
  templateContainers?: K8sTemplateContainer[];
  /** The pod template's nodeSelector. */
  nodeSelector?: Record<string, string>;
  /** Unified service tagging from labels (app.kubernetes.io/*, tags.datadoghq.com/*). */
  apmService?: string | null;
  version?: string | null;
  env?: string | null;
  // Nodes
  capacity?: K8sResources & { pods?: number | null };
  allocatable?: K8sResources & { pods?: number | null };
  kubeletVersion?: string | null;
  osImage?: string | null;
  os?: string | null;
  kernel?: string | null;
  arch?: string | null;
  containerRuntime?: string | null;
  taints?: K8sTaint[];
  roles?: string[];
  zone?: string | null;
  region?: string | null;
  instanceType?: string | null;
  unschedulable?: boolean;
  providerId?: string | null;
  internalIP?: string | null;
  // Jobs and CronJobs
  job?: {
    active: number;
    succeeded: number;
    failed: number;
    completions: number | null;
    parallelism?: number | null;
    backoffLimit?: number | null;
    startTime?: string | null;
    completionTime?: string | null;
  };
  cronjob?: {
    schedule: string | null;
    suspend: boolean;
    active: number;
    lastScheduleTime?: string | null;
    lastSuccessfulTime?: string | null;
  };
  // Services and ingresses
  service?: {
    type: string | null;
    clusterIP?: string | null;
    externalIPs?: string[];
    ports: string[];
  };
  ingress?: {
    className?: string | null;
    hosts: string[];
    addresses: string[];
    tls: boolean;
    backends: string[];
  };
  // PersistentVolumeClaims
  pvc?: {
    phase: string | null;
    storageClass?: string | null;
    /** Bytes. */
    capacity?: number | null;
    requested?: number | null;
    accessModes?: string[];
    volumeName?: string | null;
  };
  // HorizontalPodAutoscalers
  hpa?: {
    target: { kind: string; name: string };
    min: number | null;
    max: number | null;
    current: number | null;
    desired: number | null;
    lastScaleTime?: string | null;
    metrics?: string[];
  };
}

/** Current resource usage (from the metrics store): CPU in cores, memory (working set) in bytes. */
export interface K8sUsage {
  cpu: number | null;
  memory: number | null;
  /** Memory usage / memory limit × 100 (null without a limit). */
  memoryPctOfLimit: number | null;
  /** When the values were measured (ISO). */
  at: string | null;
  /** Per container (pods only). */
  containers?: Record<string, { cpu: number | null; memory: number | null }>;
}

export interface K8sObject {
  id: string;
  cluster: string;
  kind: K8sKind;
  /** '' for cluster-scoped kinds (Node, Namespace). */
  namespace: string;
  name: string;
  uid: string | null;
  ownerKind: string | null;
  ownerName: string | null;
  /** Top-level owner, e.g. a pod's Deployment (through its ReplicaSet) or a Job's CronJob. */
  workloadKind: string | null;
  workloadName: string | null;
  /** Pods: the node they are scheduled on. */
  node: string | null;
  /** Short state, kubectl-style: Running, CrashLoopBackOff, Pending, Ready, NotReady, 3/3… */
  status: string;
  health: K8sHealth;
  restarts: number;
  /** Restarts in roughly the last hour (30-60 minutes of history). */
  recentRestarts: number;
  labels: Record<string, string>;
  summary: K8sSummary;
  usage: K8sUsage | null;
  source: K8sSource;
  /** metadata.creationTimestamp (ISO). */
  createdAt: string | null;
  /** When the object last became unhealthy (critical or warning), null while healthy. */
  unhealthySince: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Set once the object is gone (deleted watch event, missing from snapshots, metrics quiet). */
  deletedAt: string | null;
}

export interface K8sObjectRef {
  id: string | null;
  kind: string;
  namespace: string;
  name: string;
  status?: string | null;
  health?: K8sHealth | null;
}

// ---------------------------------------------------------------- API shapes

/** `deleted`: most recently gone first (the "recently terminated" lists). */
export const K8S_SORTS = ['status', 'name', 'namespace', 'ready', 'restarts', 'age', 'cpu', 'memory', 'node', 'image', 'deleted'] as const;
export type K8sSort = (typeof K8S_SORTS)[number];

/**
 * Splits a comma-separated status filter. Node statuses carry a comma themselves
 * ("Ready,SchedulingDisabled"), so a `SchedulingDisabled` token joins the status before it.
 */
export function splitK8sStatuses(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const s = part.trim();
    if (!s) continue;
    if (s === 'SchedulingDisabled' && out.length) out[out.length - 1] += `,${s}`;
    else out.push(s);
  }
  return [...new Set(out)];
}

/** `deleted` filter of the objects list: live only (default), live and deleted, or deleted only. */
export const K8S_DELETED_FILTERS = ['exclude', 'include', 'only'] as const;
export type K8sDeletedFilter = (typeof K8S_DELETED_FILTERS)[number];

export interface K8sListCounts {
  total: number;
  health: Record<K8sHealth, number>;
  /** Objects per status (for the status filter chips), before the status filter applies. */
  status: Record<string, number>;
  /** The worst health among the objects of each status in `status` (the chip's color). */
  statusHealth: Record<string, K8sHealth>;
}

/** GET /api/v1/kubernetes/objects?cluster&kind&namespace&q&status&health&node&workload&deleted&sort&order&limit&cursor */
export interface K8sListResponse {
  items: K8sObject[];
  counts: K8sListCounts;
  nextCursor: string | null;
}

export interface K8sEvent {
  id: string;
  /** Last occurrence. */
  timestamp: string;
  /** First occurrence (the event's own first timestamp when it reports one). */
  firstSeen: string;
  type: 'Normal' | 'Warning';
  reason: string;
  message: string;
  count: number;
  source: string | null;
  object: { kind: string; name: string; namespace: string } | null;
}

export interface K8sLink {
  label: string;
  url: string;
}

export interface K8sLinks {
  logs: string;
  traces: string;
  metrics: string;
  events: string;
  host: string | null;
  apmService: string | null;
  /** "Monitor this" prefill links (monitor form). */
  monitors: K8sLink[];
}

/** GET /api/v1/kubernetes/objects/:id and GET /api/v1/kubernetes/object?cluster&kind&namespace&name */
export interface K8sObjectDetail {
  object: K8sObject;
  annotations: Record<string, string>;
  /** Owners from the top-level workload down to the direct owner. */
  ownerChain: K8sObjectRef[];
  /** Direct children (a Deployment's ReplicaSets, a ReplicaSet's or Job's pods, a node's pods…), at most 200. */
  children: K8sObject[];
  /** For workloads: their pods (at most 200). */
  pods: K8sObject[];
  /** Kubernetes Services whose selector matches the object's pod labels. */
  services: K8sObjectRef[];
  /** APM services known for the object (from unified service labels). */
  apmServices: string[];
  /** Host names (nodes) the object runs on. */
  hosts: string[];
  events: K8sEvent[];
  problems: K8sProblem[];
  links: K8sLinks;
  /** Which metric naming scheme has data for this object (null: no metrics yet). */
  scheme: K8sMetricScheme | null;
}

/** CPU in cores, memory in bytes. `usage` is null when no usage metrics arrive. */
export interface K8sResourceTotals {
  usage: number | null;
  requests: number;
  limits: number;
  allocatable: number;
}

export interface K8sClusterSummary {
  name: string;
  provider: string | null;
  distribution: string | null;
  version: string | null;
  collectorVersion: string | null;
  agentVersion: string | null;
  /** How the cluster reports: object snapshots, watch events and/or metrics only. */
  sources: K8sSource[];
  /** Metric naming schemes seen for the cluster. */
  schemes: K8sMetricScheme[];
  firstSeenAt: string;
  lastSeenAt: string;
  stale: boolean;
  nodes: { ready: number; total: number; cordoned: number };
  /** `unready`: how many of the running pods have a container that is crashing, restarting or failing its readiness probe. */
  pods: { running: number; unready: number; pending: number; succeeded: number; failed: number; unknown: number; total: number };
  workloads: { deployments: number; statefulsets: number; daemonsets: number; jobs: number; cronjobs: number };
  namespaces: number;
  problems: Record<K8sSeverity, number> & { total: number };
  cpu: K8sResourceTotals;
  memory: K8sResourceTotals;
  /** Objects dropped because the cluster reached maxObjectsPerCluster. */
  dropped: number;
}

/** GET /api/v1/kubernetes/clusters */
export interface K8sClustersResponse {
  clusters: K8sClusterSummary[];
}

/** GET /api/v1/kubernetes/namespaces?cluster */
export interface K8sNamespaceSummary {
  cluster: string;
  name: string;
  status: string;
  health: K8sHealth;
  pods: { total: number; running: number; pending: number; failed: number };
  workloads: number;
  problems: number;
  cpu: number | null;
  memory: number | null;
  createdAt: string | null;
}

export interface K8sNamespacesResponse {
  namespaces: K8sNamespaceSummary[];
}

/** GET /api/v1/kubernetes/usage?cluster&kind&ids (ids: comma-separated object ids, at most 100). */
export interface K8sUsageResponse {
  items: Array<{ id: string; kind: K8sKind; namespace: string; name: string; usage: K8sUsage | null; scheme: K8sMetricScheme | null }>;
}

// ---------------------------------------------------------------- problems

export const K8S_PROBLEM_TYPES = [
  'crashloop',
  'oom_killed',
  'image_pull',
  'config_error',
  'pending',
  'restarts',
  'unavailable',
  'job_failed',
  'node_not_ready',
  'node_pressure',
  'node_cordoned',
  'memory_near_limit',
  'hpa_maxed',
  'pvc_pending',
  'no_limits',
] as const;
export type K8sProblemType = (typeof K8S_PROBLEM_TYPES)[number];

export const K8S_PROBLEM_LABELS: Record<K8sProblemType, string> = {
  crashloop: 'CrashLoopBackOff',
  oom_killed: 'OOMKilled',
  image_pull: 'Image pull failing',
  config_error: 'Container config error',
  pending: 'Pending',
  restarts: 'Restarting',
  unavailable: 'Unavailable replicas',
  job_failed: 'Job failed',
  node_not_ready: 'Node not ready',
  node_pressure: 'Node under pressure',
  node_cordoned: 'Node cordoned',
  memory_near_limit: 'Memory near limit',
  hpa_maxed: 'Autoscaler at maximum',
  pvc_pending: 'Volume claim pending',
  no_limits: 'No resource limits',
};

export interface K8sProblem {
  /** `<type>:<object id>[:<container>]`, stable while the problem lasts. */
  id: string;
  type: K8sProblemType;
  severity: K8sSeverity;
  cluster: string;
  object: K8sObjectRef & { id: string; node?: string | null; workloadKind?: string | null; workloadName?: string | null };
  container?: string | null;
  title: string;
  /** One plain-language sentence: what is wrong and why. */
  detail: string;
  since: string | null;
  /** Restarts (crashloop, restarts), missing replicas (unavailable), failed pods (job_failed) or containers without a limit (no_limits). */
  count?: number | null;
  /** Suggested next steps: logs around the last restart, events, metrics, a monitor. */
  links: K8sLink[];
}

/** GET /api/v1/kubernetes/problems?cluster */
export interface K8sProblemsResponse {
  problems: K8sProblem[];
  /** Per cluster, per severity. */
  counts: Record<string, Record<K8sSeverity, number>>;
}

// ---------------------------------------------------------------- cluster metadata (stored)

export interface K8sPullInfo {
  /** Observed time of the newest pull (epoch ms). */
  lastAt: number;
  /** When it was received. */
  receivedAt: number;
  /** Learned pull interval (ms), null until two pulls were seen. */
  intervalMs: number | null;
}

export interface K8sClusterMeta {
  /** k8sobjects pulls per kind: inventory kinds, and the kinds only posture scanning reads (Role, ServiceAccount, NetworkPolicy…). */
  pulls?: Partial<Record<string, K8sPullInfo>>;
  lastSnapshotAt?: number;
  lastWatchAt?: number;
  lastMetricsAt?: number;
  schemes?: K8sMetricScheme[];
  dropped?: number;
}

// ---------------------------------------------------------------- tags (both schemes)

/** Tag keys carrying Kubernetes metadata: OpenTelemetry semantic conventions first, then the Datadog Agent's. */
export const K8S_TAG_KEYS = {
  cluster: ['k8s.cluster.name', 'kube_cluster_name'],
  namespace: ['k8s.namespace.name', 'kube_namespace'],
  pod: ['k8s.pod.name', 'pod_name'],
  podUid: ['k8s.pod.uid', 'pod_uid'],
  node: ['k8s.node.name', 'node', 'kube_node'],
  container: ['k8s.container.name', 'container.name', 'kube_container_name', 'container_name'],
  deployment: ['k8s.deployment.name', 'kube_deployment'],
  replicaset: ['k8s.replicaset.name', 'kube_replica_set'],
  statefulset: ['k8s.statefulset.name', 'kube_stateful_set'],
  daemonset: ['k8s.daemonset.name', 'kube_daemon_set'],
  job: ['k8s.job.name', 'kube_job'],
  cronjob: ['k8s.cronjob.name', 'kube_cronjob'],
  hpa: ['k8s.hpa.name', 'horizontalpodautoscaler', 'kube_hpa'],
  service: ['k8s.service.name', 'kube_service'],
  pvc: ['k8s.persistentvolumeclaim.name', 'persistentvolumeclaim'],
  image: ['container.image.name', 'image_name'],
  imageTag: ['container.image.tag', 'image_tag'],
} as const;
export type K8sTagField = keyof typeof K8S_TAG_KEYS;

export function k8sTag(tags: Record<string, string | undefined>, field: K8sTagField): string | undefined {
  for (const key of K8S_TAG_KEYS[field]) {
    const v = tags[key];
    if (v) return v;
  }
  return undefined;
}

/** The tag field naming an object of a workload kind (pods and nodes are handled separately). */
export const K8S_KIND_TAG: Partial<Record<K8sKind, K8sTagField>> = {
  Pod: 'pod',
  Node: 'node',
  Namespace: 'namespace',
  Deployment: 'deployment',
  ReplicaSet: 'replicaset',
  StatefulSet: 'statefulset',
  DaemonSet: 'daemonset',
  Job: 'job',
  CronJob: 'cronjob',
  HorizontalPodAutoscaler: 'hpa',
  Service: 'service',
  PersistentVolumeClaim: 'pvc',
};

// ---------------------------------------------------------------- metric mapping table

export type K8sMetricScheme = 'otel' | 'datadog';
export type K8sMetricLevel = 'node' | 'pod' | 'container' | 'deployment' | 'replicaset' | 'statefulset' | 'daemonset' | 'job' | 'cronjob' | 'hpa' | 'namespace' | 'pvc';
export type K8sMetricField =
  | 'phase'
  | 'ready'
  | 'running'
  | 'restarts'
  | 'waiting'
  | 'terminated'
  | 'lastTerminated'
  | 'reason'
  | 'state'
  | 'statusReason'
  | 'unschedulable'
  | 'age'
  | 'cpu.usage'
  | 'memory.usage'
  | 'cpu.limit'
  | 'cpu.request'
  | 'memory.limit'
  | 'memory.request'
  | 'cpu.allocatable'
  | 'memory.allocatable'
  | 'pods.allocatable'
  | 'cpu.capacity'
  | 'memory.capacity'
  | 'condition'
  | 'schedulable'
  | 'replicas.desired'
  | 'replicas.current'
  | 'replicas.ready'
  | 'replicas.available'
  | 'replicas.updated'
  | 'replicas.unavailable'
  | 'replicas.misscheduled'
  | 'hpa.min'
  | 'hpa.max'
  | 'hpa.current'
  | 'hpa.desired'
  | 'job.active'
  | 'job.failed'
  | 'job.succeeded'
  | 'job.desired'
  | 'job.complete'
  | 'job.failure'
  | 'cronjob.active'
  | 'cronjob.suspend'
  | 'cronjob.sinceSchedule'
  | 'cronjob.sinceSuccess'
  | 'namespace.phase'
  | 'pvc.phase';

export interface K8sMetricDef {
  name: string;
  scheme: K8sMetricScheme;
  level: K8sMetricLevel;
  field: K8sMetricField;
  /** Multiplier to the normalized unit (cores, bytes, counts). */
  scale?: number;
  /** Tag whose value carries the state (Datadog: `pod_phase`, `reason`, `status`, `condition`, `phase`). */
  valueTag?: string;
  /** Node condition reported by this metric (OpenTelemetry `k8s.node.condition_<type>`). */
  condition?: string;
  /** Collected by the kubelet on the node: the series host is the node. */
  kubelet?: boolean;
  /** Lower wins when two metrics fill the same field (working set before usage). */
  priority?: number;
}

const otel = (name: string, level: K8sMetricLevel, field: K8sMetricField, extra: Partial<K8sMetricDef> = {}): K8sMetricDef => ({ name, scheme: 'otel', level, field, ...extra });
const dd = (name: string, level: K8sMetricLevel, field: K8sMetricField, extra: Partial<K8sMetricDef> = {}): K8sMetricDef => ({ name, scheme: 'datadog', level, field, ...extra });
const KUBELET = { kubelet: true } as const;

/**
 * Metrics the inventory understands. OpenTelemetry: the `k8s_cluster` and `kubeletstats`
 * receivers; Datadog Agent: the kubelet check (`kubernetes.*`) and kube-state-metrics core
 * (`kubernetes_state.*`).
 */
export const K8S_METRICS: readonly K8sMetricDef[] = [
  // OpenTelemetry k8s_cluster receiver
  otel('k8s.pod.phase', 'pod', 'phase'),
  otel('k8s.container.restarts', 'container', 'restarts'),
  otel('k8s.container.ready', 'container', 'ready'),
  otel('k8s.container.cpu_limit', 'container', 'cpu.limit'),
  otel('k8s.container.cpu_request', 'container', 'cpu.request'),
  otel('k8s.container.memory_limit', 'container', 'memory.limit'),
  otel('k8s.container.memory_request', 'container', 'memory.request'),
  otel('k8s.node.condition_ready', 'node', 'ready'),
  otel('k8s.node.condition_memory_pressure', 'node', 'condition', { condition: 'MemoryPressure' }),
  otel('k8s.node.condition_disk_pressure', 'node', 'condition', { condition: 'DiskPressure' }),
  otel('k8s.node.condition_pid_pressure', 'node', 'condition', { condition: 'PIDPressure' }),
  otel('k8s.node.condition_network_unavailable', 'node', 'condition', { condition: 'NetworkUnavailable' }),
  otel('k8s.node.condition', 'node', 'condition', { valueTag: 'condition' }),
  otel('k8s.node.allocatable_cpu', 'node', 'cpu.allocatable'),
  otel('k8s.node.allocatable_memory', 'node', 'memory.allocatable'),
  otel('k8s.node.allocatable_pods', 'node', 'pods.allocatable'),
  otel('k8s.deployment.desired', 'deployment', 'replicas.desired'),
  otel('k8s.deployment.available', 'deployment', 'replicas.available'),
  otel('k8s.replicaset.desired', 'replicaset', 'replicas.desired'),
  otel('k8s.replicaset.available', 'replicaset', 'replicas.available'),
  otel('k8s.statefulset.desired_pods', 'statefulset', 'replicas.desired'),
  otel('k8s.statefulset.current_pods', 'statefulset', 'replicas.current'),
  otel('k8s.statefulset.ready_pods', 'statefulset', 'replicas.ready'),
  otel('k8s.statefulset.updated_pods', 'statefulset', 'replicas.updated'),
  otel('k8s.daemonset.desired_scheduled_nodes', 'daemonset', 'replicas.desired'),
  otel('k8s.daemonset.current_scheduled_nodes', 'daemonset', 'replicas.current'),
  otel('k8s.daemonset.ready_nodes', 'daemonset', 'replicas.ready'),
  otel('k8s.daemonset.misscheduled_nodes', 'daemonset', 'replicas.misscheduled'),
  otel('k8s.job.active_pods', 'job', 'job.active'),
  otel('k8s.job.failed_pods', 'job', 'job.failed'),
  otel('k8s.job.successful_pods', 'job', 'job.succeeded'),
  otel('k8s.job.desired_successful_pods', 'job', 'job.desired'),
  otel('k8s.cronjob.active_jobs', 'cronjob', 'cronjob.active'),
  otel('k8s.hpa.min_replicas', 'hpa', 'hpa.min'),
  otel('k8s.hpa.max_replicas', 'hpa', 'hpa.max'),
  otel('k8s.hpa.current_replicas', 'hpa', 'hpa.current'),
  otel('k8s.hpa.desired_replicas', 'hpa', 'hpa.desired'),
  otel('k8s.namespace.phase', 'namespace', 'namespace.phase'),
  // optional k8s_cluster metrics (enabled by the Opsvorn Helm chart)
  otel('k8s.container.status.reason', 'container', 'reason', { valueTag: 'k8s.container.status.reason' }),
  otel('k8s.container.status.state', 'container', 'state', { valueTag: 'k8s.container.status.state' }),
  otel('k8s.pod.status_reason', 'pod', 'statusReason'),
  otel('k8s.persistentvolumeclaim.status.phase', 'pvc', 'pvc.phase', { valueTag: 'k8s.persistentvolumeclaim.status.phase' }),
  // OpenTelemetry kubeletstats receiver
  otel('k8s.pod.cpu.usage', 'pod', 'cpu.usage', KUBELET),
  otel('k8s.pod.cpu.utilization', 'pod', 'cpu.usage', { ...KUBELET, priority: 1 }),
  otel('k8s.pod.memory.working_set', 'pod', 'memory.usage', KUBELET),
  otel('k8s.pod.memory.usage', 'pod', 'memory.usage', { ...KUBELET, priority: 1 }),
  otel('container.cpu.usage', 'container', 'cpu.usage', KUBELET),
  otel('container.cpu.utilization', 'container', 'cpu.usage', { ...KUBELET, priority: 1 }),
  otel('container.memory.working_set', 'container', 'memory.usage', KUBELET),
  otel('container.memory.usage', 'container', 'memory.usage', { ...KUBELET, priority: 1 }),
  otel('k8s.node.cpu.usage', 'node', 'cpu.usage', KUBELET),
  otel('k8s.node.cpu.utilization', 'node', 'cpu.usage', { ...KUBELET, priority: 1 }),
  otel('k8s.node.memory.working_set', 'node', 'memory.usage', KUBELET),
  otel('k8s.node.memory.usage', 'node', 'memory.usage', { ...KUBELET, priority: 1 }),
  // Datadog Agent kubelet check
  dd('kubernetes.cpu.usage.total', 'container', 'cpu.usage', { ...KUBELET, scale: 1e-9 }),
  dd('kubernetes.memory.working_set', 'container', 'memory.usage', KUBELET),
  dd('kubernetes.memory.usage', 'container', 'memory.usage', { ...KUBELET, priority: 1 }),
  dd('kubernetes.cpu.limits', 'container', 'cpu.limit', KUBELET),
  dd('kubernetes.cpu.requests', 'container', 'cpu.request', KUBELET),
  dd('kubernetes.memory.limits', 'container', 'memory.limit', KUBELET),
  dd('kubernetes.memory.requests', 'container', 'memory.request', KUBELET),
  dd('kubernetes.containers.restarts', 'container', 'restarts', KUBELET),
  dd('kubernetes.containers.running', 'container', 'running', KUBELET),
  dd('kubernetes.containers.state.waiting', 'container', 'waiting', { ...KUBELET, valueTag: 'reason' }),
  dd('kubernetes.containers.state.terminated', 'container', 'terminated', { ...KUBELET, valueTag: 'reason' }),
  dd('kubernetes.containers.last_state.terminated', 'container', 'lastTerminated', { ...KUBELET, valueTag: 'reason' }),
  dd('kubernetes.cpu.capacity', 'node', 'cpu.capacity', KUBELET),
  dd('kubernetes.memory.capacity', 'node', 'memory.capacity', KUBELET),
  // Datadog Agent kube-state-metrics core check
  dd('kubernetes_state.pod.status_phase', 'pod', 'phase', { valueTag: 'pod_phase' }),
  dd('kubernetes_state.pod.ready', 'pod', 'ready', { valueTag: 'condition' }),
  dd('kubernetes_state.pod.unschedulable', 'pod', 'unschedulable'),
  dd('kubernetes_state.pod.age', 'pod', 'age'),
  dd('kubernetes_state.container.restarts', 'container', 'restarts'),
  dd('kubernetes_state.container.ready', 'container', 'ready'),
  dd('kubernetes_state.container.running', 'container', 'running'),
  dd('kubernetes_state.container.status_report.count.waiting', 'container', 'waiting', { valueTag: 'reason' }),
  dd('kubernetes_state.container.status_report.count.terminated', 'container', 'terminated', { valueTag: 'reason' }),
  dd('kubernetes_state.container.cpu_limit', 'container', 'cpu.limit'),
  dd('kubernetes_state.container.cpu_requested', 'container', 'cpu.request'),
  dd('kubernetes_state.container.memory_limit', 'container', 'memory.limit'),
  dd('kubernetes_state.container.memory_requested', 'container', 'memory.request'),
  dd('kubernetes_state.node.status', 'node', 'schedulable', { valueTag: 'status' }),
  dd('kubernetes_state.node.by_condition', 'node', 'condition', { valueTag: 'condition' }),
  dd('kubernetes_state.node.cpu_allocatable', 'node', 'cpu.allocatable'),
  dd('kubernetes_state.node.memory_allocatable', 'node', 'memory.allocatable'),
  dd('kubernetes_state.node.pods_allocatable', 'node', 'pods.allocatable'),
  dd('kubernetes_state.node.cpu_capacity', 'node', 'cpu.capacity'),
  dd('kubernetes_state.node.memory_capacity', 'node', 'memory.capacity'),
  dd('kubernetes_state.node.age', 'node', 'age'),
  dd('kubernetes_state.deployment.replicas_desired', 'deployment', 'replicas.desired'),
  dd('kubernetes_state.deployment.replicas', 'deployment', 'replicas.current'),
  dd('kubernetes_state.deployment.replicas_ready', 'deployment', 'replicas.ready'),
  dd('kubernetes_state.deployment.replicas_available', 'deployment', 'replicas.available'),
  dd('kubernetes_state.deployment.replicas_updated', 'deployment', 'replicas.updated'),
  dd('kubernetes_state.deployment.replicas_unavailable', 'deployment', 'replicas.unavailable'),
  dd('kubernetes_state.replicaset.replicas_desired', 'replicaset', 'replicas.desired'),
  dd('kubernetes_state.replicaset.replicas_ready', 'replicaset', 'replicas.ready'),
  dd('kubernetes_state.statefulset.replicas_desired', 'statefulset', 'replicas.desired'),
  dd('kubernetes_state.statefulset.replicas_current', 'statefulset', 'replicas.current'),
  dd('kubernetes_state.statefulset.replicas_ready', 'statefulset', 'replicas.ready'),
  dd('kubernetes_state.statefulset.replicas_updated', 'statefulset', 'replicas.updated'),
  dd('kubernetes_state.daemonset.desired', 'daemonset', 'replicas.desired'),
  dd('kubernetes_state.daemonset.scheduled', 'daemonset', 'replicas.current'),
  dd('kubernetes_state.daemonset.ready', 'daemonset', 'replicas.ready'),
  dd('kubernetes_state.daemonset.daemons_unavailable', 'daemonset', 'replicas.unavailable'),
  dd('kubernetes_state.daemonset.misscheduled', 'daemonset', 'replicas.misscheduled'),
  dd('kubernetes_state.job.failed', 'job', 'job.failed'),
  dd('kubernetes_state.job.succeeded', 'job', 'job.succeeded'),
  dd('kubernetes_state.job.completion.succeeded', 'job', 'job.complete'),
  dd('kubernetes_state.job.completion.failed', 'job', 'job.failure'),
  dd('kubernetes_state.cronjob.spec_suspend', 'cronjob', 'cronjob.suspend'),
  dd('kubernetes_state.cronjob.duration_since_last_schedule', 'cronjob', 'cronjob.sinceSchedule'),
  dd('kubernetes_state.cronjob.duration_since_last_successful', 'cronjob', 'cronjob.sinceSuccess'),
  dd('kubernetes_state.hpa.min_replicas', 'hpa', 'hpa.min'),
  dd('kubernetes_state.hpa.max_replicas', 'hpa', 'hpa.max'),
  dd('kubernetes_state.hpa.current_replicas', 'hpa', 'hpa.current'),
  dd('kubernetes_state.hpa.desired_replicas', 'hpa', 'hpa.desired'),
  dd('kubernetes_state.persistentvolumeclaim.status', 'pvc', 'pvc.phase', { valueTag: 'phase' }),
];

export const K8S_METRIC_BY_NAME: ReadonlyMap<string, K8sMetricDef> = new Map(K8S_METRICS.map((d) => [d.name, d]));

/** OpenTelemetry `k8s.pod.phase` values. */
export const OTEL_POD_PHASES: Record<number, string> = { 1: 'Pending', 2: 'Running', 3: 'Succeeded', 4: 'Failed', 5: 'Unknown' };

/** Which metric scheme a metric name belongs to (null: not a Kubernetes metric we map). */
export function k8sMetricScheme(name: string): K8sMetricScheme | null {
  return K8S_METRIC_BY_NAME.get(name)?.scheme ?? null;
}

// ---------------------------------------------------------------- object references and URLs

export interface K8sRefLike {
  cluster: string;
  kind: K8sKind | string;
  namespace: string;
  name: string;
  node?: string | null;
}

/**
 * Marks the end of an object route whose name contains a dot, so the server's SPA fallback never
 * takes the page URL for a file and answers 404 (older servers do that for any dot in the last
 * segment, newer ones for names ending in a file extension such as app.json). Browsers turn %2E
 * back into a dot, so encoding the name cannot avoid it.
 */
export const K8S_ROUTE_END = '-';

/** Web route of an object's detail page. */
export function k8sObjectUrl(ref: K8sRefLike): string {
  const kind = isK8sKind(ref.kind) ? K8S_KIND_RESOURCES[ref.kind] : String(ref.kind).toLowerCase();
  const url = `/infrastructure/kubernetes/${encodeURIComponent(ref.cluster)}/${kind}/${encodeURIComponent(ref.namespace || '_')}/${encodeURIComponent(ref.name)}`;
  return ref.name.includes('.') ? `${url}/${K8S_ROUTE_END}` : url;
}

export function k8sExplorerUrl(kind: K8sKind, params: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return `/infrastructure/kubernetes/explore/${K8S_KIND_RESOURCES[kind]}${s ? `?${s}` : ''}`;
}

export function hostUrl(name: string): string {
  return `/infrastructure/hosts/${encodeURIComponent(name)}`;
}

export function apmServiceUrl(service: string, env?: string | null): string {
  return `/apm/services/${encodeURIComponent(service)}${env ? `?env=${encodeURIComponent(env)}` : ''}`;
}

/** Log Explorer link; `around` centers a ±15 minute window on a time (epoch ms). */
export function logsUrl(query: string, opts: { around?: number | null; t?: string } = {}): string {
  const q = `q=${encodeURIComponent(query)}`;
  if (opts.around) return `/logs?${q}&from=${opts.around - 15 * 60_000}&to=${opts.around + 15 * 60_000}`;
  return `/logs?${q}&t=${opts.t ?? '1h'}`;
}

export function tracesUrl(query: string): string {
  return `/apm/traces?q=${encodeURIComponent(query)}`;
}

export function metricsUrl(expression: string): string {
  return `/metrics?q=${encodeURIComponent(expression)}`;
}

export function monitorUrl(queries: NamedQuery[], formula?: string): string {
  const def = JSON.stringify({ queries, ...(formula ? { formula } : {}) });
  return `/monitors/new?type=metric&def=${encodeURIComponent(def)}`;
}

// ---------------------------------------------------------------- searches over both tag schemes

function anyOf(field: K8sTagField, value: string, limit = 2): string {
  const terms = K8S_TAG_KEYS[field].slice(0, limit).map((k) => formatSearchTerm(k, value));
  return terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`;
}

function nsClause(ref: K8sRefLike): string[] {
  return ref.namespace ? [anyOf('namespace', ref.namespace)] : [];
}

function clusterClause(ref: K8sRefLike): string[] {
  return ref.cluster && ref.cluster !== DEFAULT_CLUSTER ? [anyOf('cluster', ref.cluster)] : [];
}

/**
 * Log search matching an object's logs by both tag schemes, e.g. for a pod
 * `(k8s.pod.name:web-1 OR pod_name:web-1) (k8s.namespace.name:shop OR kube_namespace:shop)`.
 */
export function k8sLogQuery(ref: K8sRefLike): string {
  const kind = ref.kind as K8sKind;
  if (kind === 'Node') return `(${formatSearchTerm('host', ref.name)} OR ${formatSearchTerm('k8s.node.name', ref.name)})`;
  if (kind === 'Pod') return [anyOf('pod', ref.name), ...nsClause(ref)].join(' ');
  if (kind === 'Namespace') return [anyOf('namespace', ref.name), ...clusterClause(ref)].join(' ');
  const field = K8S_KIND_TAG[kind];
  if (!field) return [...nsClause(ref), ...clusterClause(ref)].join(' ');
  return [anyOf(field, ref.name), ...nsClause(ref), ...clusterClause(ref)].join(' ');
}

/** Span search for an object (resource attributes or Datadog container tags). */
export function k8sTraceQuery(ref: K8sRefLike): string {
  return k8sLogQuery(ref);
}

/**
 * Kubernetes events about an object in the log store (written by the k8sobjects intake). For
 * workloads this includes the events of the objects they own (a Deployment's ReplicaSets and pods,
 * a Job's pods), which the intake tags with `k8s.owner.*` and `k8s.workload.*`.
 */
export function k8sEventQuery(ref: K8sRefLike): string {
  const parts = ['source:kubernetes'];
  if (ref.cluster) parts.push(formatSearchTerm('@k8s.cluster.name', ref.cluster));
  const kind = String(ref.kind);
  const pair = (prefix: string) => `${formatSearchTerm(`@${prefix}.kind`, kind)} ${formatSearchTerm(`@${prefix}.name`, ref.name)}`;
  if (kind === 'Node') parts.push(pair('k8s.object'));
  else if (kind === 'Namespace') parts.push(formatSearchTerm('@k8s.namespace.name', ref.name));
  else {
    parts.push(K8S_WORKLOAD_KINDS.has(kind as K8sKind) ? `((${pair('k8s.object')}) OR (${pair('k8s.owner')}) OR (${pair('k8s.workload')}))` : pair('k8s.object'));
    if (ref.namespace) parts.push(formatSearchTerm('@k8s.namespace.name', ref.namespace));
  }
  return parts.join(' ');
}

/** Metric tag filter for an object in one naming scheme, e.g. `k8s.pod.name:web-1,k8s.namespace.name:shop`. */
export function k8sMetricScope(ref: K8sRefLike, scheme: K8sMetricScheme): string {
  const key = (field: K8sTagField) => (scheme === 'otel' ? K8S_TAG_KEYS[field][0] : field === 'node' ? 'node' : K8S_TAG_KEYS[field][1]) as string;
  const term = (k: string, v: string) => `${k}:${formatTagValue(v)}`;
  const kind = ref.kind as K8sKind;
  if (kind === 'Node') return term('host', ref.name);
  const parts: string[] = [];
  const field = K8S_KIND_TAG[kind];
  if (kind === 'Namespace') parts.push(term(key('namespace'), ref.name));
  else if (field) parts.push(term(key(field), ref.name));
  if (ref.namespace && kind !== 'Namespace') parts.push(term(key('namespace'), ref.namespace));
  if (ref.cluster && ref.cluster !== DEFAULT_CLUSTER) parts.push(term(key('cluster'), ref.cluster));
  return parts.join(',');
}

export interface K8sUsageQueries {
  /** Cores (after `scale`). */
  cpu: string;
  /** Bytes. */
  memory: string;
  cpuLimit: string | null;
  memoryLimit: string | null;
  /** Multiply CPU values by this to get cores (Datadog reports nanocores). */
  cpuScale: number;
  groupBy: string | null;
}

/** Metric expressions for an object's CPU and memory usage (and limits) in one naming scheme. */
export function k8sUsageQueries(ref: K8sRefLike, scheme: K8sMetricScheme, opts: { byContainer?: boolean } = {}): K8sUsageQueries {
  const scope = k8sMetricScope(ref, scheme);
  const kind = ref.kind as K8sKind;
  const containerKey = scheme === 'otel' ? 'k8s.container.name' : 'kube_container_name';
  const by = opts.byContainer && kind === 'Pod' ? ` by {${containerKey}}` : '';
  if (kind === 'Node') {
    return scheme === 'otel'
      ? { cpu: `avg:k8s.node.cpu.usage{${scope}}`, memory: `avg:k8s.node.memory.working_set{${scope}}`, cpuLimit: null, memoryLimit: null, cpuScale: 1, groupBy: null }
      : { cpu: `sum:kubernetes.cpu.usage.total{${scope}}`, memory: `sum:kubernetes.memory.working_set{${scope}}`, cpuLimit: null, memoryLimit: null, cpuScale: 1e-9, groupBy: null };
  }
  if (scheme === 'otel') {
    const pod = kind === 'Pod' && !by;
    return {
      cpu: pod ? `sum:k8s.pod.cpu.usage{${scope}}` : `sum:container.cpu.usage{${scope}}${by}`,
      memory: pod ? `sum:k8s.pod.memory.working_set{${scope}}` : `sum:container.memory.working_set{${scope}}${by}`,
      cpuLimit: `sum:k8s.container.cpu_limit{${scope}}${by}`,
      memoryLimit: `sum:k8s.container.memory_limit{${scope}}${by}`,
      cpuScale: 1,
      groupBy: by ? containerKey : null,
    };
  }
  return {
    cpu: `sum:kubernetes.cpu.usage.total{${scope}}${by}`,
    memory: `sum:kubernetes.memory.working_set{${scope}}${by}`,
    cpuLimit: `sum:kubernetes.cpu.limits{${scope}}${by}`,
    memoryLimit: `sum:kubernetes.memory.limits{${scope}}${by}`,
    cpuScale: 1e-9,
    groupBy: by ? containerKey : null,
  };
}

const q = (name: string, query: string, hidden?: boolean): NamedQuery => ({ name, source: 'metrics', query, ...(hidden ? { hidden } : {}) });

/** "Monitor this" links for an object (restarts, unavailable replicas, memory near limit, node not ready). */
export function k8sMonitorLinks(ref: K8sRefLike, scheme: K8sMetricScheme): K8sLink[] {
  const kind = ref.kind as K8sKind;
  const scope = k8sMetricScope(ref, scheme);
  const otelScheme = scheme === 'otel';
  const podKey = otelScheme ? 'k8s.pod.name' : 'pod_name';
  const out: K8sLink[] = [];
  if (kind === 'Node') {
    out.push({
      label: 'Node not ready',
      url: otelScheme
        ? monitorUrl([q('a', `min:k8s.node.condition_ready{${scope}}`)])
        : monitorUrl([q('a', `min:kubernetes_state.node.by_condition{node:${formatTagValue(ref.name)},condition:ready,status:true}`)]),
    });
    return out;
  }
  if (kind === 'Pod' || K8S_WORKLOAD_KINDS.has(kind) || kind === 'Namespace') {
    out.push({
      label: 'Container restarts',
      url: monitorUrl([q('a', `max:${otelScheme ? 'k8s.container.restarts' : 'kubernetes.containers.restarts'}{${scope}} by {${podKey}}`)]),
    });
    const usage = k8sUsageQueries(ref, scheme);
    if (usage.memoryLimit) {
      const memory = otelScheme ? `sum:container.memory.working_set{${scope}} by {${podKey}}` : `sum:kubernetes.memory.working_set{${scope}} by {${podKey}}`;
      out.push({
        label: 'Memory near limit',
        url: monitorUrl([q('a', memory, true), q('b', `${usage.memoryLimit.replace(/ by \{[^}]*\}$/, '')} by {${podKey}}`, true)], 'a / b * 100'),
      });
    }
  }
  if (kind === 'Deployment' || kind === 'StatefulSet' || kind === 'DaemonSet') {
    const names: Record<string, [string, string]> = otelScheme
      ? { Deployment: ['k8s.deployment.desired', 'k8s.deployment.available'], StatefulSet: ['k8s.statefulset.desired_pods', 'k8s.statefulset.ready_pods'], DaemonSet: ['k8s.daemonset.desired_scheduled_nodes', 'k8s.daemonset.ready_nodes'] }
      : {
          Deployment: ['kubernetes_state.deployment.replicas_desired', 'kubernetes_state.deployment.replicas_available'],
          StatefulSet: ['kubernetes_state.statefulset.replicas_desired', 'kubernetes_state.statefulset.replicas_ready'],
          DaemonSet: ['kubernetes_state.daemonset.desired', 'kubernetes_state.daemonset.ready'],
        };
    const [desired, available] = names[kind]!;
    out.push({ label: 'Unavailable replicas', url: monitorUrl([q('a', `sum:${desired}{${scope}}`, true), q('b', `sum:${available}{${scope}}`, true)], 'a - b') });
  }
  return out;
}

/** Links for an object: logs, traces, metrics, events, its host page, its APM service and monitors. */
export function k8sLinks(ref: K8sRefLike & { apmService?: string | null; env?: string | null }, scheme: K8sMetricScheme | null): K8sLinks {
  const kind = ref.kind as K8sKind;
  const s: K8sMetricScheme = scheme ?? 'otel';
  const usage = k8sUsageQueries(ref, s);
  const host = kind === 'Node' ? ref.name : ref.node ?? null;
  return {
    logs: logsUrl(k8sLogQuery(ref)),
    traces: tracesUrl(k8sTraceQuery(ref)),
    metrics: metricsUrl(usage.cpu),
    events: logsUrl(k8sEventQuery(ref), { t: '1d' }),
    host: host ? hostUrl(host) : null,
    apmService: ref.apmService ? apmServiceUrl(ref.apmService, ref.env) : null,
    monitors: k8sMonitorLinks(ref, s),
  };
}

// ---------------------------------------------------------------- formatting

/** 0.25 → "250m", 1.5 → "1.5". */
export function formatCores(cores: number | null | undefined): string {
  if (cores === null || cores === undefined || !Number.isFinite(cores)) return '–';
  if (cores === 0) return '0';
  if (Math.abs(cores) < 1) {
    const m = cores * 1000;
    return `${m < 10 ? m.toFixed(1).replace(/\.0$/, '') : Math.round(m)}m`;
  }
  return cores < 10 ? cores.toFixed(2).replace(/\.?0+$/, '') : cores < 100 ? cores.toFixed(1).replace(/\.0$/, '') : String(Math.round(cores));
}

/** Bytes in binary units as Kubernetes shows them ("512Mi", "1.5Gi"). */
export function formatK8sBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '–';
  const units = ['', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi'];
  let v = Math.abs(bytes);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const text = v >= 100 || i === 0 ? String(Math.round(v)) : v >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/\.?0+$/, '');
  return `${bytes < 0 ? '-' : ''}${text}${units[i]}`;
}

/** kubectl-style age: "45s", "12m", "5h", "3d", "2y". */
export function formatAge(fromIso: string | number | null | undefined, now = Date.now()): string {
  if (fromIso === null || fromIso === undefined) return '–';
  const t = typeof fromIso === 'number' ? fromIso : Date.parse(fromIso);
  if (!Number.isFinite(t)) return '–';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 730) return `${d}d`;
  return `${Math.floor(d / 365)}y`;
}

/** "registry.example.com/shop/checkout:2.15.0@sha256:…" → "shop/checkout:2.15.0". */
export function shortImage(image: string | null | undefined): string {
  if (!image) return '';
  let s = image.split('@')[0]!;
  const parts = s.split('/');
  if (parts.length > 1 && /[.:]/.test(parts[0]!) && !parts[0]!.includes('@')) s = parts.slice(1).join('/');
  return s.replace(/^library\//, '');
}

/** The tag of an image reference ("latest" when none). */
export function imageTag(image: string | null | undefined): string {
  if (!image) return '';
  const noDigest = image.split('@')[0]!;
  const last = noDigest.split('/').pop() ?? '';
  const i = last.lastIndexOf(':');
  return i > 0 ? last.slice(i + 1) : 'latest';
}
