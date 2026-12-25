/**
 * The simulated clusters behind `scripts/dev-kubernetes.ts`.
 *
 * Every object, event, metric, log line and span is a pure function of the start time and the
 * moment asked for, so the history written at boot and the live loop agree, and asking twice for
 * the same moment renders the same objects. Three clusters:
 *
 * - prod-use1 (EKS, OpenTelemetry Collector chart): a node added by the cluster autoscaler, a
 *   cordoned and drained node, a crash-looping deployment left unavailable by the drain, a stuck
 *   rollout (image pull), an OOM-killed worker, a pod failing its liveness probe, an HPA at its
 *   maximum, a failing CronJob, a pending PVC, an unschedulable Job and a checkout service that
 *   rolls out every 20 minutes;
 * - staging-euw1 (GKE, OpenTelemetry Collector chart): healthy;
 * - legacy-dd (Datadog Agent, metrics only): no objects or events, one crash-looping pod.
 *
 * No Opsvorn imports: this only builds payloads in the public wire formats (Kubernetes API objects,
 * OTLP/JSON, Datadog series v2).
 */

export type Json = Record<string, any>;

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** How long after the start the model stays meaningful (rollouts, cron runs). */
const HORIZON = 24 * HOUR;
/** Events are rendered from this long before the start (the history the dev script writes). */
const HISTORY = 2 * HOUR;
/** A rolling update replaces one pod every ROLL. */
const ROLL = 45 * SECOND;
const COLLECTOR_VERSION = '0.167.0';
const RECEIVERS = 'github.com/open-telemetry/opentelemetry-collector-contrib/receiver';

// ---------------------------------------------------------------- deterministic helpers

function hash(...keys: Array<string | number>): number {
  let h = 0x811c9dc5;
  for (const key of keys) {
    const s = String(key);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A seeded generator (mulberry32). */
function rng(...keys: Array<string | number>): () => number {
  let a = hash(...keys);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = (...keys: Array<string | number>): number => rng(...keys)();

const ALPHABET = 'bcdfghjklmnpqrstvwxz2456789';

/** Kubernetes-style random suffix characters. */
function token(len: number, ...keys: Array<string | number>): string {
  const r = rng(...keys);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET.charAt(Math.floor(r() * ALPHABET.length));
  return s;
}

/** A pod-template-hash (10 characters, always with a digit). */
function templateHash(...keys: Array<string | number>): string {
  const s = token(10, ...keys);
  return /[0-9]/.test(s) ? s : `${s.slice(0, 9)}${2 + (hash(...keys) % 8)}`;
}

function hex(len: number, ...keys: Array<string | number>): string {
  const r = rng(...keys);
  let s = '';
  for (let i = 0; i < len; i++) s += Math.floor(r() * 16).toString(16);
  return s;
}

function uuid(...keys: Array<string | number>): string {
  const h = hex(32, ...keys);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'.charAt(hash(...keys, 'v') % 4)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** RFC 3339 with second precision, as the API server writes timestamps. */
const iso = (ms: number): string => new Date(Math.floor(ms / SECOND) * SECOND).toISOString().replace('.000Z', 'Z');
const nanos = (ms: number): string => String(BigInt(Math.round(ms * 1000)) * 1000n);

/** A smooth value in about [0.04, 0.96]: three sines with seeded periods and phases. */
function wave(t: number, ...keys: Array<string | number>): number {
  const r = rng(...keys);
  const parts: Array<[number, number]> = [
    [0.5, 17 * MINUTE + r() * 9 * MINUTE],
    [0.32, 71 * MINUTE + r() * 40 * MINUTE],
    [0.18, 5 * MINUTE + r() * 3 * MINUTE],
  ];
  let v = 0;
  for (const [weight, period] of parts) v += weight * Math.sin((2 * Math.PI * t) / period + r() * 2 * Math.PI);
  return 0.5 + 0.46 * v;
}

const cpuQty = (cores: number): string => (Number.isInteger(cores) ? String(cores) : `${Math.round(cores * 1000)}m`);
const memQty = (mib: number): string => (mib % 1024 === 0 ? `${mib / 1024}Gi` : `${mib}Mi`);
const MIB = 1024 * 1024;

/** Multiples of `step` in (from, to]. */
function grid(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let t = Math.floor(from / step) * step + step; t <= to; t += step) out.push(t);
  return out;
}

const minutesAgo = (start: number, m: number) => start - m * MINUTE;

// ---------------------------------------------------------------- model

export type Flavor = 'eks' | 'gke' | 'datadog';
export type Mode = 'normal' | 'crash' | 'oom' | 'liveness' | 'imagepull' | 'job-ok' | 'job-fail';
type WorkloadKind = 'Deployment' | 'StatefulSet' | 'DaemonSet';

interface Spec {
  cpu: number;
  cpuLimit: number | null;
  /** MiB */
  mem: number;
  memLimit: number | null;
  port: number;
}

interface SimNode {
  name: string;
  uid: string;
  zone: string;
  ip: string;
  /** Pod IPs come from this prefix (three octets). */
  podNet: string;
  instanceId: string;
  createdAt: number;
  readyAt: number;
  cordonAt: number;
  drainAt: number;
  labels: Record<string, string>;
  providerId: string;
  /** A dedicated node pool (tainted dedicated=<pool>:NoSchedule): only pods pinned to the node land on it. */
  dedicated: string | null;
}

interface Hold {
  /** When the pod finally gets scheduled (Infinity: never). */
  until: number;
  node: string | null;
  message: string;
  /** cluster-autoscaler TriggeredScaleUp message. */
  scaleUp: string | null;
  /** cluster-autoscaler NotTriggerScaleUp message (repeated every 5 minutes). */
  noScaleUp: string | null;
}

interface Workload {
  kind: WorkloadKind;
  ns: string;
  name: string;
  uid: string;
  team: string;
  app: string;
  repo: string;
  tags: string[];
  container: string;
  spec: Spec;
  createdAt: number;
  scale: Array<[number, number]>;
  revAt: number[];
  stuckRev: number | null;
  revisionBase: number;
  hashes: string[];
  hpa: { min: number; max: number; name: string; uid: string } | null;
  claim: { name: string; size: string; storageClass: string } | null;
  mode: (p: SimPod) => Mode;
  hold: (p: SimPod) => Hold | null;
  pin: (p: SimPod) => string | null;
  hostNetwork: boolean;
  system: boolean;
  /** Tolerates the taint of this dedicated pool (and prefers it). */
  dedicated: string | null;
  /** APM service name (null for infrastructure pods). */
  service: string | null;
  serviceIP: string | null;
  headless: boolean;
  priorityClass: string | null;
  labels: Record<string, string> | null;
  /** CPU use as a fraction of the request (x: a smooth value in [0, 1]). */
  cpuAt: ((p: SimPod, t: number, x: number) => number) | null;
  /** Memory use in MiB. */
  memAt: ((p: SimPod, t: number, x: number) => number) | null;
  pods: SimPod[];
}

interface SimJob {
  ns: string;
  name: string;
  uid: string;
  cron: SimCron | null;
  createdAt: number;
  mode: Mode;
  spec: Spec;
  repo: string;
  tag: string;
  container: string;
  backoffLimit: number;
  /** When the Job reached Complete or Failed (Infinity while running). */
  finishedAt: number;
  deletedAt: number;
  pods: SimPod[];
  hold: Hold | null;
  team: string;
}

interface SimCron {
  ns: string;
  name: string;
  uid: string;
  schedule: string;
  createdAt: number;
  minute: number;
  /** Runs at or after this time fail. */
  failFrom: number;
  jobs: SimJob[];
  team: string;
}

interface SimPod {
  ns: string;
  name: string;
  uid: string;
  ownerKind: string;
  ownerName: string;
  ownerUid: string;
  workload: Workload | null;
  job: SimJob | null;
  rev: number;
  index: number;
  gen: number;
  createdAt: number;
  scheduledAt: number;
  startAt: number;
  terminatingAt: number;
  deletedAt: number;
  node: string | null;
  mode: Mode;
  hold: Hold | null;
  image: string;
  tag: string;
  container: string;
  spec: Spec;
  ip: string;
  hostNetwork: boolean;
  fixedNode: string | null;
  pin: string | null;
  system: boolean;
  /** Job pods: when the container finished (Infinity while running). */
  endAt: number;
}

interface Pvc {
  ns: string;
  name: string;
  uid: string;
  createdAt: number;
  storageClass: string;
  size: string;
  /** Bound volume name, null while Pending. */
  volume: string | null;
  workload: string | null;
}

interface EventDef {
  ns: string;
  name: string;
  uid: string;
  kind: string;
  apiVersion: string;
  objName: string;
  objNs: string;
  objUid: string;
  fieldPath: string | null;
  reason: string;
  note: string;
  type: 'Normal' | 'Warning';
  component: string;
  host: string | null;
  /** Every occurrence, ascending (the count). */
  times: number[];
  /** The occurrences sent (repeats of a busy series are thinned out). */
  emit: number[];
  /** core: written by a legacy recorder (deprecated* fields); series: events.k8s.io/v1 style (eventTime, series). */
  style: 'core' | 'series';
  action: string | null;
}

export interface SimClusterInfo {
  name: string;
  flavor: Flavor;
  env: string;
  region: string;
  /** Whether the cluster sends objects and events (the OpenTelemetry chart); Datadog clusters send metrics only. */
  objects: boolean;
}

interface SimCluster extends SimClusterInfo {
  start: number;
  createdAt: number;
  podEpoch: number;
  serviceNet: string;
  accountId: string;
  project: string;
  nodes: SimNode[];
  namespaces: Array<{ name: string; uid: string; createdAt: number; labels: Record<string, string> }>;
  workloads: Workload[];
  crons: SimCron[];
  jobs: SimJob[];
  pods: SimPod[];
  pvcs: Pvc[];
  services: ServiceDef[];
  ingresses: IngressDef[];
  events: EventDef[];
  flavorSpec: FlavorSpec;
}

interface ServiceDef {
  ns: string;
  name: string;
  uid: string;
  createdAt: number;
  /** 'None' for a headless service. */
  ip: string;
  ports: Array<{ name: string; port: number; targetPort: number; protocol: 'TCP' | 'UDP' }>;
  selector: Record<string, string> | null;
  internalTrafficPolicy: 'Cluster' | 'Local';
}

interface IngressDef {
  ns: string;
  name: string;
  uid: string;
  createdAt: number;
  className: string;
  host: string;
  service: string;
  port: number;
  tls: boolean;
  lb: { hostname?: string; ip?: string };
  annotations: Record<string, string>;
}

interface FlavorSpec {
  instanceType: string;
  cpu: number;
  allocCpu: number;
  memKi: number;
  allocMemKi: number;
  maxPods: number;
  kubelet: string;
  runtime: string;
  osImage: string;
  kernel: string;
}

const FLAVORS: Record<Flavor, FlavorSpec> = {
  eks: {
    instanceType: 'm6i.2xlarge',
    cpu: 8,
    allocCpu: 7.91,
    memKi: 32_386_340,
    allocMemKi: 31_369_508,
    maxPods: 58,
    kubelet: 'v1.31.4-eks-aeac579',
    runtime: 'containerd://1.7.23',
    osImage: 'Amazon Linux 2023.6.20241212',
    kernel: '6.1.119-129.201.amzn2023.x86_64',
  },
  gke: {
    instanceType: 'e2-standard-4',
    cpu: 4,
    allocCpu: 3.92,
    memKi: 16_393_420,
    allocMemKi: 13_225_164,
    maxPods: 110,
    kubelet: 'v1.30.6-gke.1125000',
    runtime: 'containerd://1.7.24',
    osImage: 'Container-Optimized OS from Google',
    kernel: '6.1.112+',
  },
  datadog: {
    instanceType: 'm5.xlarge',
    cpu: 4,
    allocCpu: 3.92,
    memKi: 16_211_484,
    allocMemKi: 15_160_860,
    maxPods: 58,
    kubelet: 'v1.28.15-eks-2b3e1a6',
    runtime: 'containerd://1.7.11',
    osImage: 'Amazon Linux 2',
    kernel: '5.10.228-219.884.amzn2.x86_64',
  },
};

// ---------------------------------------------------------------- building a cluster

interface WorkloadDef {
  kind?: WorkloadKind;
  ns: string;
  name: string;
  team: string;
  repo: string;
  /** Image tag of the first revision; later revisions bump the minor version. */
  version: string;
  tags?: string[];
  cpu: number;
  cpuLimit?: number | null;
  mem: number;
  /** Defaults to twice the request; null leaves the container without a memory limit. */
  memLimit?: number | null;
  port?: number;
  replicas?: number;
  scale?: Array<[number, number]>;
  /** Start of each revision; the first defaults to the creation time. */
  revAt?: number[];
  stuckRev?: number;
  revisionBase?: number;
  hpa?: { min: number; max: number };
  claim?: { name: string; size: string; storageClass: string };
  mode?: (p: SimPod) => Mode;
  hold?: (p: SimPod) => Hold | null;
  pin?: (p: SimPod) => string | null;
  hostNetwork?: boolean;
  system?: boolean;
  dedicated?: string;
  service?: string | null;
  serviceIP?: string;
  headless?: boolean;
  createdAt?: number;
  container?: string;
  priorityClass?: string;
  /** The `app`/`k8s-app` label value (defaults to the name). */
  app?: string;
  /** Replaces the default labels (and selector). */
  labels?: Record<string, string>;
  /** Creates a ClusterIP Service named after the workload (default: Deployments and StatefulSets that are not system). */
  svc?: boolean;
  cpuAt?: Workload['cpuAt'];
  memAt?: Workload['memAt'];
}

function bump(version: string, k: number): string {
  if (k === 0) return version;
  const m = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return m ? `${m[1]}${m[2]}.${Number(m[3]) + k}.0` : `${version}-${k}`;
}

function newCluster(info: SimClusterInfo, start: number, o: { createdAt: number; serviceNet: string; accountId: string; project: string }): SimCluster {
  return {
    ...info,
    start,
    createdAt: o.createdAt,
    // Every pod older than this was recreated by a node group upgrade.
    podEpoch: start - 5 * DAY - 3 * HOUR,
    serviceNet: o.serviceNet,
    accountId: o.accountId,
    project: o.project,
    nodes: [],
    namespaces: [],
    workloads: [],
    crons: [],
    jobs: [],
    pods: [],
    pvcs: [],
    services: [],
    ingresses: [],
    events: [],
    flavorSpec: FLAVORS[info.flavor],
  };
}

function addNamespaces(c: SimCluster, names: string[], extra: Record<string, Record<string, string>> = {}): void {
  for (const name of names) {
    const system = ['default', 'kube-system', 'kube-public', 'kube-node-lease'].includes(name);
    const createdAt = system ? c.createdAt : c.createdAt + (1 + (hash(c.name, name) % 40)) * DAY;
    c.namespaces.push({ name, uid: uuid(c.name, 'ns', name), createdAt: Math.min(createdAt, c.start - 21 * DAY), labels: { 'kubernetes.io/metadata.name': name, ...extra[name] } });
  }
}

function addNode(c: SimCluster, o: { name: string; zone: string; ip: string; podNet: string; createdAt: number; readyAt?: number; cordonAt?: number; drainAt?: number; pool: string; dedicated?: string }): SimNode {
  const f = c.flavorSpec;
  const instanceId = `i-0${hex(16, c.name, o.name, 'instance')}`;
  const labels: Record<string, string> = {
    'beta.kubernetes.io/arch': 'amd64',
    'beta.kubernetes.io/instance-type': f.instanceType,
    'beta.kubernetes.io/os': 'linux',
    'failure-domain.beta.kubernetes.io/region': c.region,
    'failure-domain.beta.kubernetes.io/zone': o.zone,
    'kubernetes.io/arch': 'amd64',
    'kubernetes.io/hostname': o.name,
    'kubernetes.io/os': 'linux',
    'node.kubernetes.io/instance-type': f.instanceType,
    'topology.kubernetes.io/region': c.region,
    'topology.kubernetes.io/zone': o.zone,
  };
  if (o.dedicated) labels.dedicated = o.dedicated;
  let providerId: string;
  if (c.flavor === 'gke') {
    Object.assign(labels, {
      'cloud.google.com/gke-nodepool': o.pool,
      'cloud.google.com/gke-os-distribution': 'cos',
      'cloud.google.com/machine-family': 'e2',
      'cloud.google.com/gke-boot-disk': 'pd-balanced',
    });
    providerId = `gce://${c.project}/${o.zone}/${o.name}`;
  } else {
    Object.assign(labels, {
      'eks.amazonaws.com/capacityType': 'ON_DEMAND',
      'eks.amazonaws.com/nodegroup': o.pool,
      'eks.amazonaws.com/nodegroup-image': `ami-0${hex(16, c.name, 'ami')}`,
      'k8s.io/cloud-provider-aws': hex(32, c.name, 'provider'),
      'topology.k8s.aws/zone-id': `${c.region === 'us-east-1' ? 'use1' : 'usw2'}-az${1 + (o.zone.charCodeAt(o.zone.length - 1) - 97)}`,
    });
    providerId = `aws:///${o.zone}/${instanceId}`;
  }
  const n: SimNode = {
    name: o.name,
    uid: uuid(c.name, 'node', o.name, o.createdAt),
    zone: o.zone,
    ip: o.ip,
    podNet: o.podNet,
    instanceId,
    createdAt: o.createdAt,
    readyAt: o.readyAt ?? o.createdAt + 40 * SECOND,
    cordonAt: o.cordonAt ?? Infinity,
    drainAt: o.drainAt ?? Infinity,
    labels,
    providerId,
    dedicated: o.dedicated ?? null,
  };
  c.nodes.push(n);
  return n;
}

function addWorkload(c: SimCluster, d: WorkloadDef): Workload {
  const kind = d.kind ?? 'Deployment';
  const createdAt = d.createdAt ?? c.createdAt + (20 + (hash(c.name, d.ns, d.name) % 200)) * DAY / 10;
  const revAt = d.revAt ? [...d.revAt] : [createdAt];
  const replicas = d.replicas ?? 1;
  const tags = revAt.map((_, k) => d.tags?.[k] ?? bump(d.version, k));
  const w: Workload = {
    kind,
    ns: d.ns,
    name: d.name,
    uid: uuid(c.name, kind, d.ns, d.name),
    team: d.team,
    app: d.app ?? d.name,
    repo: d.repo,
    tags,
    container: d.container ?? d.name,
    spec: {
      cpu: d.cpu,
      cpuLimit: d.cpuLimit ?? null,
      mem: d.mem,
      memLimit: d.memLimit === undefined ? d.mem * 2 : d.memLimit,
      port: d.port ?? 8080,
    },
    createdAt: Math.min(createdAt, revAt[0]!),
    scale: d.scale ?? [[Math.min(createdAt, revAt[0]!), replicas]],
    revAt,
    stuckRev: d.stuckRev ?? null,
    revisionBase: d.revisionBase ?? 1 + (hash(c.name, d.name, 'rev') % 30),
    hashes: revAt.map((_, k) => templateHash(c.name, d.ns, d.name, 'rev', k)),
    hpa: d.hpa ? { ...d.hpa, name: d.name, uid: uuid(c.name, 'hpa', d.ns, d.name) } : null,
    claim: d.claim ?? null,
    mode: d.mode ?? (() => 'normal'),
    hold: d.hold ?? (() => null),
    pin: d.pin ?? (() => null),
    hostNetwork: !!d.hostNetwork,
    system: !!d.system,
    dedicated: d.dedicated ?? null,
    service: d.service === undefined ? d.name : d.service,
    serviceIP: d.serviceIP ?? null,
    headless: !!d.headless,
    priorityClass: d.priorityClass ?? null,
    labels: d.labels ?? null,
    cpuAt: d.cpuAt ?? null,
    memAt: d.memAt ?? null,
    pods: [],
  };
  c.workloads.push(w);
  if (d.svc ?? (kind !== 'DaemonSet' && !w.system)) {
    addService(c, {
      ns: w.ns,
      name: w.name,
      createdAt: w.createdAt,
      ip: w.headless ? 'None' : (w.serviceIP ?? serviceIp(c, w.ns, w.name)),
      ports: [{ name: 'http', port: w.headless ? w.spec.port : 80, targetPort: w.spec.port, protocol: 'TCP' }],
      selector: selectorOf(w),
    });
  }
  return w;
}

function serviceIp(c: SimCluster, ns: string, name: string): string {
  const h = hash(c.name, ns, name, 'svc');
  const parts = c.serviceNet.split('.');
  return parts.length === 2 ? `${c.serviceNet}.${(h >>> 8) % 256}.${1 + (h % 254)}` : `${parts[0]}.${parts[1]}.${Number(parts[2]) + ((h >>> 8) % 16)}.${1 + (h % 254)}`;
}

function addService(c: SimCluster, o: Omit<ServiceDef, 'uid' | 'internalTrafficPolicy'> & { internalTrafficPolicy?: ServiceDef['internalTrafficPolicy'] }): void {
  c.services.push({ ...o, uid: uuid(c.name, 'svc', o.ns, o.name), internalTrafficPolicy: o.internalTrafficPolicy ?? 'Cluster' });
}

const scaleAt = (w: Workload, t: number): number => {
  let n = w.scale[0]![1];
  for (const [at, v] of w.scale) if (at <= t) n = v;
  return n;
};

/** The first time the scale reaches n (Infinity if never). */
const firstReach = (w: Workload, n: number): number => w.scale.find(([, v]) => v >= n)?.[0] ?? Infinity;

const rsName = (w: Workload, rev: number) => `${w.name}-${w.hashes[rev]}`;
const rsUid = (c: SimCluster, w: Workload, rev: number) => uuid(c.name, 'rs', w.ns, w.name, rev);

/** The revision current at t (the latest one started). */
function revAtTime(w: Workload, t: number): number {
  let k = 0;
  for (let i = 0; i < w.revAt.length; i++) if (w.revAt[i]! <= t) k = i;
  return k;
}

function workloadPod(c: SimCluster, w: Workload, rev: number, index: number, gen: number, createdAt: number, terminatingAt: number, deletedAt: number, fixedNode: string | null = null): SimPod {
  let name: string;
  let ownerKind: string;
  let ownerName: string;
  let ownerUid: string;
  if (w.kind === 'StatefulSet') {
    name = `${w.name}-${index}`;
    [ownerKind, ownerName, ownerUid] = ['StatefulSet', w.name, w.uid];
  } else if (w.kind === 'DaemonSet') {
    name = `${w.name}-${token(5, c.name, w.name, fixedNode ?? '', gen)}`;
    [ownerKind, ownerName, ownerUid] = ['DaemonSet', w.name, w.uid];
  } else {
    name = `${rsName(w, rev)}-${token(5, c.name, w.name, rev, index, gen)}`;
    [ownerKind, ownerName, ownerUid] = ['ReplicaSet', rsName(w, rev), rsUid(c, w, rev)];
  }
  const tag = w.tags[rev]!;
  const p: SimPod = {
    ns: w.ns,
    name,
    uid: uuid(c.name, 'pod', w.ns, name, gen, createdAt),
    ownerKind,
    ownerName,
    ownerUid,
    workload: w,
    job: null,
    rev,
    index,
    gen,
    createdAt,
    scheduledAt: Infinity,
    startAt: Infinity,
    terminatingAt,
    deletedAt,
    node: null,
    mode: 'normal',
    hold: null,
    image: `${w.repo}:${tag}`,
    tag,
    container: w.container,
    spec: w.spec,
    ip: '',
    hostNetwork: w.hostNetwork,
    fixedNode,
    pin: null,
    system: w.system,
    endAt: Infinity,
  };
  p.mode = w.mode(p);
  p.hold = w.hold(p);
  p.pin = w.pin(p);
  return p;
}

/** Pods of a workload over its whole life: one per replica slot and revision (drain replacements come later). */
function workloadPods(c: SimCluster, w: Workload): SimPod[] {
  const out: SimPod[] = [];
  const epoch = (t: number, i: number) => Math.max(t, c.podEpoch + i * SECOND);
  if (w.kind === 'DaemonSet') {
    for (const n of c.nodes) {
      const created = n.createdAt >= c.podEpoch ? Math.max(w.createdAt, n.createdAt + 5 * SECOND) : epoch(Math.max(w.createdAt, n.createdAt + 5 * SECOND), 0);
      out.push(workloadPod(c, w, 0, 0, 0, created, Infinity, Infinity, n.name));
    }
    return out;
  }
  if (w.kind === 'StatefulSet') {
    const max = Math.max(...w.scale.map(([, v]) => v));
    for (let i = 0; i < max; i++) out.push(workloadPod(c, w, 0, i, 0, Math.max(epoch(w.createdAt + i * 20 * SECOND, i * 20), firstReach(w, i + 1)), Infinity, Infinity));
    return out;
  }
  const revs = w.revAt.length;
  for (let k = 0; k < revs; k++) {
    const a = w.revAt[k]!;
    let n = k + 1;
    while (n < revs && n === w.stuckRev) n++;
    const next = n < revs ? w.revAt[n]! : Infinity;
    if (k === w.stuckRev) {
      // maxSurge lets one new pod in; maxUnavailable (0 of 3) keeps every old one.
      out.push(workloadPod(c, w, k, 0, 0, a + 2 * SECOND, Infinity, Infinity));
      continue;
    }
    const max = Math.max(...w.scale.filter(([at]) => at < next).map(([, v]) => v));
    for (let i = 0; i < max; i++) {
      const created = epoch(k === 0 ? Math.max(firstReach(w, i + 1), a + i * SECOND) : Math.max(a + i * ROLL, firstReach(w, i + 1)), i);
      const term = next === Infinity ? Infinity : next + i * ROLL + 35 * SECOND;
      if (created >= term) continue;
      out.push(workloadPod(c, w, k, i, 0, created, term, term + 3 * SECOND));
    }
  }
  return out;
}

/** A Job and its pods. Failing Jobs retry with the controller's back-off (10s, 20s…) up to backoffLimit. */
function addJob(c: SimCluster, o: { ns: string; name: string; cron: SimCron | null; createdAt: number; mode: Mode; spec: Spec; repo: string; tag: string; container: string; backoffLimit: number; hold?: Hold | null; team: string }): SimJob {
  const job: SimJob = { ...o, uid: uuid(c.name, 'job', o.ns, o.name), finishedAt: Infinity, deletedAt: Infinity, pods: [], hold: o.hold ?? null };
  let created = o.createdAt + SECOND;
  const attempts = o.mode === 'job-fail' ? o.backoffLimit + 1 : 1;
  for (let j = 0; j < attempts; j++) {
    const name = `${o.name}-${token(5, c.name, o.name, j)}`;
    const held = !!job.hold;
    const scheduledAt = held ? Infinity : created + SECOND;
    const startAt = held ? Infinity : scheduledAt + 4 * SECOND;
    const endAt = held ? Infinity : startAt + (o.mode === 'job-fail' ? 20 : 150) * SECOND;
    const p: SimPod = {
      ns: o.ns,
      name,
      uid: uuid(c.name, 'pod', o.ns, name),
      ownerKind: 'Job',
      ownerName: o.name,
      ownerUid: job.uid,
      workload: null,
      job,
      rev: 0,
      index: j,
      gen: 0,
      createdAt: created,
      scheduledAt,
      startAt,
      terminatingAt: Infinity,
      deletedAt: Infinity,
      node: null,
      mode: o.mode,
      hold: job.hold,
      image: `${o.repo}:${o.tag}`,
      tag: o.tag,
      container: o.container,
      spec: o.spec,
      ip: '',
      hostNetwork: false,
      fixedNode: null,
      pin: null,
      system: false,
      endAt,
    };
    job.pods.push(p);
    if (!Number.isFinite(endAt)) break;
    job.finishedAt = endAt + SECOND;
    created = endAt + 10 * SECOND * 2 ** j;
  }
  c.jobs.push(job);
  return job;
}

/** Hourly runs of a CronJob from six hours before the start to the horizon, with the history limits (3 successful, 1 failed). */
function addCron(c: SimCluster, o: { ns: string; name: string; minute: number; failFrom: number; spec: Spec; repo: string; tag: string; team: string; createdAt: number }): SimCron {
  const cron: SimCron = { ns: o.ns, name: o.name, uid: uuid(c.name, 'cron', o.ns, o.name), schedule: `${o.minute} * * * *`, createdAt: o.createdAt, minute: o.minute, failFrom: o.failFrom, jobs: [], team: o.team };
  const from = c.start - 6 * HOUR;
  for (let r = Math.floor(from / HOUR) * HOUR + o.minute * MINUTE; r <= c.start + HORIZON; r += HOUR) {
    if (r < from) continue;
    const fail = r >= o.failFrom;
    cron.jobs.push(
      addJob(c, { ns: o.ns, name: `${o.name}-${Math.floor(r / MINUTE)}`, cron, createdAt: r, mode: fail ? 'job-fail' : 'job-ok', spec: o.spec, repo: o.repo, tag: o.tag, container: o.name, backoffLimit: 2, team: o.team }),
    );
  }
  const ok = cron.jobs.filter((j) => j.mode === 'job-ok');
  const failed = cron.jobs.filter((j) => j.mode === 'job-fail');
  ok.forEach((j, i) => {
    const later = ok[i + 3];
    if (later) j.deletedAt = later.finishedAt + 5 * SECOND;
  });
  failed.forEach((j, i) => {
    const later = failed[i + 1];
    if (later) j.deletedAt = later.finishedAt + 5 * SECOND;
  });
  for (const j of cron.jobs) for (const p of j.pods) p.terminatingAt = p.deletedAt = j.deletedAt + SECOND;
  c.crons.push(cron);
  return cron;
}

function addPvc(c: SimCluster, o: { ns: string; name: string; createdAt: number; storageClass: string; size: string; bound: boolean; workload?: string }): void {
  c.pvcs.push({
    ns: o.ns,
    name: o.name,
    uid: uuid(c.name, 'pvc', o.ns, o.name),
    createdAt: o.createdAt,
    storageClass: o.storageClass,
    size: o.size,
    volume: o.bound ? `pvc-${uuid(c.name, 'pv', o.ns, o.name)}` : null,
    workload: o.workload ?? null,
  });
}

// ---------------------------------------------------------------- scheduling

const nodeOf = (c: SimCluster, name: string | null) => (name ? c.nodes.find((n) => n.name === name) : undefined);

function requestedCpu(placed: SimPod[], node: string, t: number): number {
  let sum = 0;
  for (const q of placed) {
    if (q.node !== node || q.scheduledAt > t || t >= q.deletedAt) continue;
    if (q.job && t >= q.endAt) continue;
    sum += q.spec.cpu;
  }
  return sum;
}

function pickNode(c: SimCluster, p: SimPod, t: number, placed: SimPod[]): string | null {
  const nodes = c.nodes.filter((n) => n.createdAt <= t && n.readyAt <= t && n.cordonAt > t && !n.dedicated && !(p.job && Number.isFinite(n.drainAt)));
  if (!nodes.length) return null;
  const free = nodes.map((n) => ({ n, free: c.flavorSpec.allocCpu - requestedCpu(placed, n.name, t) }));
  const fits = free.filter((f) => f.free >= p.spec.cpu);
  const pool = fits.length ? fits : free;
  pool.sort((a, b) => b.free - a.free || a.n.name.localeCompare(b.n.name));
  return pool[0]!.n.name;
}

function bind(c: SimCluster, p: SimPod): void {
  const n = nodeOf(c, p.node);
  if (!n) return;
  p.ip = p.hostNetwork ? n.ip : `${n.podNet}.${10 + (hash(c.name, p.uid, 'ip') % 240)}`;
  if (p.job) return;
  if (p.fixedNode) {
    p.startAt = Math.max(p.scheduledAt + (p.system ? 2 : 4) * SECOND, n.readyAt - 25 * SECOND);
    return;
  }
  const pull = p.system ? 2 * SECOND : (3 + (hash(p.uid, 'pull') % 6)) * SECOND;
  p.startAt = p.mode === 'imagepull' ? Infinity : p.scheduledAt + pull;
}

/** Places every pod in creation order, evicting pods from drained nodes and creating their replacements. */
function schedule(c: SimCluster): void {
  const placed: SimPod[] = [];
  for (const p of c.pods.filter((q) => q.fixedNode)) {
    p.node = p.fixedNode;
    p.scheduledAt = p.createdAt + SECOND;
    bind(c, p);
    placed.push(p);
  }
  const pending = c.pods.filter((q) => !q.fixedNode);
  const drains = c.nodes.filter((n) => Number.isFinite(n.drainAt)).sort((a, b) => a.drainAt - b.drainAt);
  // The pods recreated by the node group upgrade arrive within seconds of each other: place the
  // biggest first, against the capacity left once all of them are in, so they pack without overcommit.
  const settled = c.podEpoch + 10 * MINUTE;
  const early = (q: SimPod) => q.createdAt < settled;
  const before = (a: SimPod, b: SimPod) => (early(a) && early(b) && a.spec.cpu !== b.spec.cpu ? a.spec.cpu > b.spec.cpu : a.createdAt < b.createdAt);
  for (;;) {
    let next: SimPod | null = null;
    for (const q of pending) if (!next || before(q, next)) next = q;
    const drain = drains[0];
    if (!next && !drain) break;
    if (drain && (!next || drain.drainAt <= next.createdAt)) {
      drains.shift();
      const victims = placed.filter((q) => q.node === drain.name && !q.fixedNode && !q.job && q.scheduledAt <= drain.drainAt && drain.drainAt < q.terminatingAt);
      for (const v of victims) {
        const end = { terminatingAt: v.terminatingAt, deletedAt: v.deletedAt };
        v.terminatingAt = drain.drainAt;
        v.deletedAt = drain.drainAt + 15 * SECOND;
        const w = v.workload!;
        const created = w.kind === 'StatefulSet' ? v.deletedAt + SECOND : drain.drainAt + SECOND;
        if (created >= end.terminatingAt) continue;
        const r = workloadPod(c, w, v.rev, v.index, v.gen + 1, created, end.terminatingAt, end.deletedAt);
        pending.push(r);
        c.pods.push(r);
      }
      continue;
    }
    const p = next!;
    pending.splice(pending.indexOf(p), 1);
    if (p.hold) {
      p.scheduledAt = p.hold.until;
      p.node = Number.isFinite(p.hold.until) ? p.hold.node : null;
    } else if (p.job) {
      p.node = pickNode(c, p, p.scheduledAt, placed);
    } else {
      p.scheduledAt = p.createdAt + SECOND;
      const pinned = p.pin ? c.nodes.find((n) => n.name === p.pin && n.createdAt <= p.scheduledAt && n.cordonAt > p.scheduledAt) : undefined;
      p.node = pinned?.name ?? pickNode(c, p, early(p) ? Math.max(p.scheduledAt, settled) : p.scheduledAt, placed);
    }
    if (!p.node) p.scheduledAt = Infinity;
    bind(c, p);
    placed.push(p);
  }
  c.pods.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  for (const w of c.workloads) w.pods = c.pods.filter((p) => p.workload === w);
}

// ---------------------------------------------------------------- container state machines

interface Termination {
  reason: string;
  exitCode: number;
  startedAt: number;
  finishedAt: number;
}

interface CState {
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed';
  /** null: no container status yet (unscheduled). */
  state: 'waiting' | 'running' | 'terminated' | null;
  reason: string | null;
  message: string | null;
  startedAt: number | null;
  /** The current termination (finished Job pods). */
  term: Termination | null;
  last: Termination | null;
  restarts: number;
  ready: boolean;
  /** The last readiness change (the Ready condition's lastTransitionTime). */
  readySince: number;
}

const READY_AFTER = 20 * SECOND;
const CRASH_RUN = 2 * SECOND;
const OOM_RUN = 7 * MINUTE;
const OOM_CYCLE = OOM_RUN + 40 * SECOND;
const LIVENESS_RUN = 6 * MINUTE;
const PULL_FAIL = 5 * SECOND;

/** The kubelet's restart back-off after the k-th failure, in seconds. */
const backoff = (k: number): number => Math.min(10 * 2 ** k, 300);
const goDuration = (s: number): string => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`);

/** Start times of a crash-looping container's runs up to `until`. */
function crashRuns(start: number, until: number): number[] {
  const out: number[] = [];
  let s = start;
  for (let k = 0; s <= until; k++) {
    out.push(s);
    s += CRASH_RUN + backoff(k) * SECOND;
  }
  return out;
}

/** Image pull attempts up to `until`. */
function pullAttempts(p: SimPod, until: number): number[] {
  const out: number[] = [];
  let a = p.scheduledAt + SECOND;
  for (let k = 0; a <= until; k++) {
    out.push(a);
    a += PULL_FAIL + backoff(k) * SECOND;
  }
  return out;
}

const pullError = (image: string): string =>
  `rpc error: code = NotFound desc = failed to pull and unpack image "${image}": failed to resolve reference "${image}": ${image}: not found`;

const crashBackoff = (p: SimPod, seconds: number): string => `back-off ${goDuration(seconds)} restarting failed container=${p.container} pod=${p.name}_${p.ns}(${p.uid})`;

function containerAt(p: SimPod, t: number): CState {
  const waiting = (phase: CState['phase'], reason: string | null, message: string | null, extra: Partial<CState> = {}): CState => ({
    phase,
    state: reason ? 'waiting' : null,
    reason,
    message,
    startedAt: null,
    term: null,
    last: null,
    restarts: 0,
    ready: false,
    readySince: t >= p.scheduledAt ? p.scheduledAt : p.createdAt,
    ...extra,
  });
  const running = (startedAt: number, restarts: number, last: Termination | null, ready: boolean, readySince: number): CState => ({
    phase: 'Running',
    state: 'running',
    reason: null,
    message: null,
    startedAt,
    term: null,
    last,
    restarts,
    ready,
    readySince,
  });
  if (t < p.scheduledAt) return waiting('Pending', null, null);
  if (p.mode === 'imagepull') {
    const attempts = pullAttempts(p, t);
    const a = attempts[attempts.length - 1];
    if (a === undefined) return waiting('Pending', 'ContainerCreating', null);
    return t < a + PULL_FAIL ? waiting('Pending', 'ErrImagePull', pullError(p.image)) : waiting('Pending', 'ImagePullBackOff', `Back-off pulling image "${p.image}"`);
  }
  if (t < p.startAt) return waiting('Pending', 'ContainerCreating', null);
  switch (p.mode) {
    case 'crash': {
      const runs = crashRuns(p.startAt, t);
      const k = runs.length - 1;
      const s = runs[k]!;
      if (t < s + CRASH_RUN) {
        const prev = k > 0 ? { reason: 'Error', exitCode: 1, startedAt: runs[k - 1]!, finishedAt: runs[k - 1]! + CRASH_RUN } : null;
        return running(s, k, prev, false, p.scheduledAt);
      }
      return waiting('Running', 'CrashLoopBackOff', crashBackoff(p, backoff(k)), {
        last: { reason: 'Error', exitCode: 1, startedAt: s, finishedAt: s + CRASH_RUN },
        restarts: k,
        readySince: p.scheduledAt,
      });
    }
    case 'oom': {
      const k = Math.floor((t - p.startAt) / OOM_CYCLE);
      const r = p.startAt + k * OOM_CYCLE;
      const kill = (at: number): Termination => ({ reason: 'OOMKilled', exitCode: 137, startedAt: at, finishedAt: at + OOM_RUN });
      if (t - r < OOM_RUN) {
        const prev = k > 0 ? kill(r - OOM_CYCLE) : null;
        const ready = t - r >= READY_AFTER;
        return running(r, k, prev, ready, ready ? r + READY_AFTER : prev ? prev.finishedAt : p.scheduledAt);
      }
      return waiting('Running', 'CrashLoopBackOff', crashBackoff(p, 40), { last: kill(r), restarts: k, readySince: r + OOM_RUN });
    }
    case 'liveness': {
      const k = Math.floor((t - p.startAt) / LIVENESS_RUN);
      const r = p.startAt + k * LIVENESS_RUN;
      const off = t - r;
      const prev = k > 0 ? { reason: 'Error', exitCode: 143, startedAt: r - LIVENESS_RUN, finishedAt: r } : null;
      const failing = LIVENESS_RUN - 20 * SECOND;
      const ready = off >= READY_AFTER && off < failing;
      return running(r, k, prev, ready, ready ? r + READY_AFTER : off >= failing ? r + failing : k > 0 ? r - 20 * SECOND : p.scheduledAt);
    }
    case 'job-ok':
    case 'job-fail': {
      if (t < p.endAt) return running(p.startAt, 0, null, true, p.startAt);
      const ok = p.mode === 'job-ok';
      const term = { reason: ok ? 'Completed' : 'Error', exitCode: ok ? 0 : 1, startedAt: p.startAt, finishedAt: p.endAt };
      return { ...waiting(ok ? 'Succeeded' : 'Failed', null, null), state: 'terminated', reason: term.reason, startedAt: p.startAt, term, readySince: p.endAt };
    }
    default: {
      const ready = t >= p.startAt + READY_AFTER;
      return running(p.startAt, 0, null, ready, ready ? p.startAt + READY_AFTER : p.scheduledAt);
    }
  }
}

const aliveAt = (p: SimPod, t: number) => p.createdAt <= t && t < p.deletedAt;
const liveAt = (p: SimPod, t: number) => aliveAt(p, t) && t < p.terminatingAt;
const readyAt = (p: SimPod, t: number) => liveAt(p, t) && containerAt(p, t).ready;

// ---------------------------------------------------------------- workload views

interface WorkloadView {
  desired: number;
  live: number;
  ready: number;
  updated: number;
  rev: number;
}

function desiredAt(c: SimCluster, w: Workload, t: number): number {
  return w.kind === 'DaemonSet' ? c.nodes.filter((n) => n.createdAt <= t).length : scaleAt(w, t);
}

function viewAt(c: SimCluster, w: Workload, t: number): WorkloadView {
  const rev = revAtTime(w, t);
  let live = 0;
  let ready = 0;
  let updated = 0;
  for (const p of w.pods) {
    if (!liveAt(p, t)) continue;
    live++;
    if (p.rev === rev) updated++;
    if (containerAt(p, t).ready) ready++;
  }
  return { desired: desiredAt(c, w, t), live, ready, updated, rev };
}

const availCache = new Map<string, boolean>();

function availableAt(c: SimCluster, w: Workload, t: number): boolean {
  const key = `${c.name}/${w.uid}/${t}`;
  let v = availCache.get(key);
  if (v === undefined) {
    const view = viewAt(c, w, t);
    v = view.ready >= view.desired;
    availCache.set(key, v);
  }
  return v;
}

/** When the Available condition last changed (scanned backwards on a 15s grid). */
function availableSince(c: SimCluster, w: Workload, t: number): number {
  const now = availableAt(c, w, t);
  const floor = Math.max(w.createdAt, c.start - 6 * HOUR);
  let x = Math.floor(t / (15 * SECOND)) * 15 * SECOND;
  while (x - 15 * SECOND >= floor) {
    if (availableAt(c, w, x - 15 * SECOND) !== now) return x;
    x -= 15 * SECOND;
  }
  return now ? w.createdAt + 30 * SECOND : floor;
}

function generationAt(w: Workload, t: number): number {
  return 1 + w.revAt.filter((a, k) => k > 0 && a <= t).length + w.scale.filter(([at], i) => i > 0 && at <= t).length;
}

/** The Deployment conditions at t. */
function deploymentConditions(c: SimCluster, w: Workload, t: number, view: WorkloadView): Json[] {
  const available = availableAt(c, w, t);
  const since = iso(availableSince(c, w, t));
  const a = w.revAt[view.rev]!;
  const rs = rsName(w, view.rev);
  const conds: Json[] = [
    available
      ? { type: 'Available', status: 'True', lastUpdateTime: since, lastTransitionTime: since, reason: 'MinimumReplicasAvailable', message: 'Deployment has minimum availability.' }
      : { type: 'Available', status: 'False', lastUpdateTime: since, lastTransitionTime: since, reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' },
  ];
  const deadline = a + 600 * SECOND;
  if (view.rev === w.stuckRev && t >= deadline) {
    conds.push({ type: 'Progressing', status: 'False', lastUpdateTime: iso(deadline), lastTransitionTime: iso(deadline), reason: 'ProgressDeadlineExceeded', message: `ReplicaSet "${rs}" has timed out progressing.` });
  } else if (view.updated < view.desired || view.live > view.updated) {
    conds.push({ type: 'Progressing', status: 'True', lastUpdateTime: iso(t), lastTransitionTime: iso(Math.max(a, w.createdAt)), reason: 'ReplicaSetUpdated', message: `ReplicaSet "${rs}" is progressing.` });
  } else {
    const done = Math.max(a, w.createdAt) + 60 * SECOND;
    conds.push({ type: 'Progressing', status: 'True', lastUpdateTime: iso(Math.min(done, t)), lastTransitionTime: iso(Math.max(a, w.createdAt)), reason: 'NewReplicaSetAvailable', message: `ReplicaSet "${rs}" has successfully progressed.` });
  }
  return conds;
}

// ---------------------------------------------------------------- Kubernetes objects

function workloadLabels(c: SimCluster, w: Workload, tag: string): Record<string, string> {
  if (w.labels) return { ...w.labels };
  if (w.system) return { 'k8s-app': w.app };
  const l: Record<string, string> = { app: w.app, 'app.kubernetes.io/name': w.app, 'app.kubernetes.io/part-of': w.ns, team: w.team };
  if (w.service) Object.assign(l, { 'tags.datadoghq.com/env': c.env, 'tags.datadoghq.com/service': w.service, 'tags.datadoghq.com/version': tag });
  return l;
}

function selectorOf(w: Workload): Record<string, string> {
  if (w.labels) return { ...w.labels };
  return w.system ? { 'k8s-app': w.app } : { app: w.app };
}

function jobLabels(c: SimCluster, j: SimJob): Record<string, string> {
  const app = j.cron?.name ?? j.name;
  return { app, team: j.team, 'tags.datadoghq.com/env': c.env, 'tags.datadoghq.com/service': app, 'tags.datadoghq.com/version': j.tag };
}

function podLabels(c: SimCluster, p: SimPod): Record<string, string> {
  if (p.job) {
    const j = p.job;
    return { ...jobLabels(c, j), 'batch.kubernetes.io/controller-uid': j.uid, 'batch.kubernetes.io/job-name': j.name, 'controller-uid': j.uid, 'job-name': j.name };
  }
  const w = p.workload!;
  const base = workloadLabels(c, w, p.tag);
  if (w.kind === 'Deployment') return { ...base, 'pod-template-hash': w.hashes[p.rev]! };
  if (w.kind === 'StatefulSet') {
    return { ...base, 'apps.kubernetes.io/pod-index': String(p.index), 'controller-revision-hash': `${w.name}-${w.hashes[0]}`, 'statefulset.kubernetes.io/pod-name': p.name };
  }
  return { ...base, 'controller-revision-hash': w.hashes[0]!.slice(0, 9), 'pod-template-generation': '1' };
}

function containerSpec(p: { container: string; image: string; spec: Spec }, o: { job: boolean; system: boolean }): Json {
  const s = p.spec;
  const requests = { cpu: cpuQty(s.cpu), memory: memQty(s.mem) };
  const limits: Json = {};
  if (s.cpuLimit !== null) limits.cpu = cpuQty(s.cpuLimit);
  if (s.memLimit !== null) limits.memory = memQty(s.memLimit);
  const out: Json = {
    name: p.container,
    image: p.image,
    imagePullPolicy: 'IfNotPresent',
    resources: Object.keys(limits).length ? { limits, requests } : { requests },
    terminationMessagePath: '/dev/termination-log',
    terminationMessagePolicy: 'File',
  };
  if (o.job) return out;
  out.ports = [{ name: 'http', containerPort: s.port, protocol: 'TCP' }];
  if (!o.system) {
    out.env = [
      { name: 'K8S_NODE_IP', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'status.hostIP' } } },
      { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://$(K8S_NODE_IP):4318' },
    ];
    out.readinessProbe = { httpGet: { path: '/ready', port: s.port, scheme: 'HTTP' }, periodSeconds: 10, timeoutSeconds: 1, successThreshold: 1, failureThreshold: 3 };
    out.livenessProbe = { httpGet: { path: '/healthz', port: s.port, scheme: 'HTTP' }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 1, successThreshold: 1, failureThreshold: 3 };
  }
  return out;
}

const TOLERATIONS = [
  { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
  { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 300 },
];
const DS_TOLERATIONS = [
  { operator: 'Exists' },
  { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute' },
  { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute' },
  { key: 'node.kubernetes.io/disk-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/memory-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/pid-pressure', operator: 'Exists', effect: 'NoSchedule' },
  { key: 'node.kubernetes.io/unschedulable', operator: 'Exists', effect: 'NoSchedule' },
];

function podSpec(c: SimCluster, src: { container: string; image: string; spec: Spec }, o: { w: Workload | null; job: boolean; claim?: string | null; node?: string | null }): Json {
  const w = o.w;
  const spec: Json = {
    containers: [containerSpec(src, { job: o.job, system: !!w?.system })],
    dnsPolicy: w?.hostNetwork ? 'ClusterFirstWithHostNet' : 'ClusterFirst',
    enableServiceLinks: true,
    preemptionPolicy: 'PreemptLowerPriority',
    priority: w?.priorityClass ? 2000001000 : 0,
    restartPolicy: o.job ? 'Never' : 'Always',
    schedulerName: 'default-scheduler',
    securityContext: {},
    serviceAccount: w && !o.job ? w.name : 'default',
    serviceAccountName: w && !o.job ? w.name : 'default',
    terminationGracePeriodSeconds: 30,
    tolerations: w?.kind === 'DaemonSet' ? DS_TOLERATIONS : w?.dedicated ? [{ key: 'dedicated', operator: 'Equal', value: w.dedicated, effect: 'NoSchedule' }, ...TOLERATIONS] : TOLERATIONS,
  };
  if (w?.dedicated) {
    spec.affinity = {
      nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, preference: { matchExpressions: [{ key: 'dedicated', operator: 'In', values: [w.dedicated] }] } }] },
    };
  }
  if (w?.priorityClass) spec.priorityClassName = w.priorityClass;
  if (w?.hostNetwork) spec.hostNetwork = true;
  if (o.node) spec.nodeName = o.node;
  if (o.claim) spec.volumes = [{ name: w?.claim?.name ?? 'data', persistentVolumeClaim: { claimName: o.claim } }];
  return spec;
}

function qosClass(s: Spec): string {
  if (s.cpuLimit !== null && s.memLimit !== null && s.cpuLimit === s.cpu && s.memLimit === s.mem) return 'Guaranteed';
  return 'Burstable';
}

const repoOf = (image: string) => image.replace(/:[^:/]+$/, '');

function terminated(c: SimCluster, p: SimPod, x: Termination, run: number): Json {
  return { exitCode: x.exitCode, reason: x.reason, startedAt: iso(x.startedAt), finishedAt: iso(x.finishedAt), containerID: `containerd://${hex(64, c.name, p.uid, 'run', run)}` };
}

function renderPod(c: SimCluster, p: SimPod, t: number): Json {
  const cs = containerAt(p, t);
  const terminating = t >= p.terminatingAt;
  const ready = cs.ready && !terminating;
  const readySince = terminating ? p.terminatingAt : cs.readySince;
  const scheduled = t >= p.scheduledAt && !!p.node;
  const ownerApi = p.job ? 'batch/v1' : 'apps/v1';
  const metadata: Json = {
    name: p.name,
    namespace: p.ns,
    uid: p.uid,
    creationTimestamp: iso(p.createdAt),
    labels: podLabels(c, p),
    ownerReferences: [{ apiVersion: ownerApi, kind: p.ownerKind, name: p.ownerName, uid: p.ownerUid, controller: true, blockOwnerDeletion: true }],
  };
  if (p.ownerKind !== 'StatefulSet') metadata.generateName = `${p.ownerName}-`;
  if (terminating) {
    metadata.deletionTimestamp = iso(p.terminatingAt + 30 * SECOND);
    metadata.deletionGracePeriodSeconds = 30;
  }
  const w = p.workload;
  const claim = w?.kind === 'StatefulSet' && w.claim ? `${w.claim.name}-${p.name}` : null;
  const spec = podSpec(c, p, { w, job: !!p.job, claim, node: scheduled ? p.node : null });
  const status: Json = { phase: cs.phase, qosClass: qosClass(p.spec) };
  if (!scheduled) {
    // A pod the scheduler has not looked at yet has no conditions.
    if (p.hold) status.conditions = [{ type: 'PodScheduled', status: 'False', lastProbeTime: null, lastTransitionTime: iso(p.createdAt), reason: 'Unschedulable', message: p.hold.message }];
    return { apiVersion: 'v1', kind: 'Pod', metadata, spec, status };
  }
  const done = cs.phase === 'Succeeded' || cs.phase === 'Failed';
  const readyCond = (type: string): Json =>
    ready
      ? { type, status: 'True', lastProbeTime: null, lastTransitionTime: iso(readySince) }
      : done
        ? { type, status: 'False', lastProbeTime: null, lastTransitionTime: iso(readySince), reason: 'PodCompleted' }
        : { type, status: 'False', lastProbeTime: null, lastTransitionTime: iso(readySince), reason: 'ContainersNotReady', message: `containers with unready status: [${p.container}]` };
  status.conditions = [
    { type: 'PodReadyToStartContainers', status: done ? 'False' : 'True', lastProbeTime: null, lastTransitionTime: iso(done ? p.endAt : p.scheduledAt + SECOND) },
    { type: 'Initialized', status: 'True', lastProbeTime: null, lastTransitionTime: iso(p.scheduledAt) },
    readyCond('Ready'),
    readyCond('ContainersReady'),
    { type: 'PodScheduled', status: 'True', lastProbeTime: null, lastTransitionTime: iso(p.scheduledAt) },
  ];
  const n = nodeOf(c, p.node)!;
  status.hostIP = n.ip;
  status.hostIPs = [{ ip: n.ip }];
  status.podIP = p.ip;
  status.podIPs = [{ ip: p.ip }];
  status.startTime = iso(p.scheduledAt);
  let state: Json;
  if (cs.state === 'running') state = { running: { startedAt: iso(cs.startedAt!) } };
  else if (cs.state === 'terminated') state = { terminated: terminated(c, p, cs.term!, 0) };
  else state = { waiting: cs.message ? { reason: cs.reason, message: cs.message } : { reason: cs.reason } };
  const containerStatus: Json = {
    name: p.container,
    state,
    lastState: cs.last ? { terminated: terminated(c, p, cs.last, Math.max(0, cs.restarts - (cs.state === 'running' ? 1 : 0))) } : {},
    ready,
    restartCount: cs.restarts,
    image: p.image,
    imageID: p.mode === 'imagepull' ? '' : `${repoOf(p.image)}@sha256:${hex(64, p.image, 'digest')}`,
    started: cs.state === 'running',
  };
  if (cs.state === 'running' || cs.state === 'terminated' || cs.last) containerStatus.containerID = `containerd://${hex(64, c.name, p.uid, 'run', cs.restarts)}`;
  status.containerStatuses = [containerStatus];
  return { apiVersion: 'v1', kind: 'Pod', metadata, spec, status };
}

function renderNode(c: SimCluster, n: SimNode, t: number): Json {
  const f = c.flavorSpec;
  const heartbeat = iso(Math.max(n.createdAt, Math.floor(t / (5 * MINUTE)) * 5 * MINUTE));
  const since = iso(n.createdAt);
  const cond = (type: string, reason: string, message: string): Json => ({ type, status: 'False', lastHeartbeatTime: heartbeat, lastTransitionTime: since, reason, message });
  const ready =
    t < n.readyAt
      ? {
          type: 'Ready',
          status: 'False',
          lastHeartbeatTime: heartbeat,
          lastTransitionTime: since,
          reason: 'KubeletNotReady',
          message: 'container runtime network not ready: NetworkReady=false reason:NetworkPluginNotReady message:Network plugin returns error: cni plugin not initialized',
        }
      : { type: 'Ready', status: 'True', lastHeartbeatTime: heartbeat, lastTransitionTime: iso(n.readyAt), reason: 'KubeletReady', message: 'kubelet is posting ready status' };
  const taints: Json[] = [];
  if (t < n.readyAt) taints.push({ key: 'node.kubernetes.io/not-ready', effect: 'NoSchedule' });
  if (n.dedicated) taints.push({ key: 'dedicated', value: n.dedicated, effect: 'NoSchedule' });
  if (t >= n.cordonAt) taints.push({ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule', timeAdded: iso(n.cordonAt) });
  const spec: Json = { providerID: n.providerId };
  if (c.flavor === 'gke') spec.podCIDR = `${n.podNet}.0/24`;
  if (taints.length) spec.taints = taints;
  if (t >= n.cordonAt) spec.unschedulable = true;
  const annotations: Record<string, string> = { 'node.alpha.kubernetes.io/ttl': '0', 'volumes.kubernetes.io/controller-managed-attach-detach': 'true' };
  if (c.flavor !== 'gke') annotations['alpha.kubernetes.io/provided-node-ip'] = n.ip;
  const addresses: Json[] = [{ type: 'InternalIP', address: n.ip }];
  if (c.flavor === 'gke') addresses.push({ type: 'Hostname', address: n.name });
  else addresses.push({ type: 'InternalDNS', address: n.name }, { type: 'Hostname', address: n.name });
  return {
    apiVersion: 'v1',
    kind: 'Node',
    metadata: { name: n.name, uid: n.uid, creationTimestamp: since, labels: n.labels, annotations },
    spec,
    status: {
      addresses,
      allocatable: { cpu: `${Math.round(f.allocCpu * 1000)}m`, 'ephemeral-storage': '95491281146', 'hugepages-1Gi': '0', 'hugepages-2Mi': '0', memory: `${f.allocMemKi}Ki`, pods: String(f.maxPods) },
      capacity: { cpu: String(f.cpu), 'ephemeral-storage': '104779756Ki', 'hugepages-1Gi': '0', 'hugepages-2Mi': '0', memory: `${f.memKi}Ki`, pods: String(f.maxPods) },
      conditions: [
        cond('MemoryPressure', 'KubeletHasSufficientMemory', 'kubelet has sufficient memory available'),
        cond('DiskPressure', 'KubeletHasNoDiskPressure', 'kubelet has no disk pressure'),
        cond('PIDPressure', 'KubeletHasSufficientPID', 'kubelet has sufficient PID available'),
        ready,
      ],
      daemonEndpoints: { kubeletEndpoint: { Port: 10250 } },
      nodeInfo: {
        architecture: 'amd64',
        bootID: uuid(c.name, n.name, 'boot'),
        containerRuntimeVersion: f.runtime,
        kernelVersion: f.kernel,
        kubeProxyVersion: f.kubelet,
        kubeletVersion: f.kubelet,
        machineID: hex(32, c.name, n.name, 'machine'),
        operatingSystem: 'linux',
        osImage: f.osImage,
        systemUUID: c.flavor === 'gke' ? uuid(c.name, n.name, 'system') : `ec2${hex(5, c.name, n.name)}-${hex(4, n.name, 1)}-${hex(4, n.name, 2)}-${hex(4, n.name, 3)}-${hex(12, n.name, 4)}`,
      },
    },
  };
}

function renderNamespace(ns: SimCluster['namespaces'][number]): Json {
  return { apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns.name, uid: ns.uid, creationTimestamp: iso(ns.createdAt), labels: ns.labels }, spec: { finalizers: ['kubernetes'] }, status: { phase: 'Active' } };
}

function template(c: SimCluster, w: Workload, rev: number, extra: Record<string, string> = {}): Json {
  const tag = w.tags[rev]!;
  return {
    metadata: { labels: { ...workloadLabels(c, w, tag), ...extra } },
    spec: podSpec(c, { container: w.container, image: `${w.repo}:${tag}`, spec: w.spec }, { w, job: false }),
  };
}

function workloadMeta(c: SimCluster, w: Workload, t: number): Json {
  return {
    name: w.name,
    namespace: w.ns,
    uid: w.uid,
    generation: generationAt(w, t),
    creationTimestamp: iso(w.createdAt),
    labels: workloadLabels(c, w, w.tags[revAtTime(w, t)]!),
  };
}

function renderDeployment(c: SimCluster, w: Workload, t: number): Json {
  const v = viewAt(c, w, t);
  const meta = workloadMeta(c, w, t);
  meta.annotations = { 'deployment.kubernetes.io/revision': String(w.revisionBase + v.rev) };
  const status: Json = {
    observedGeneration: meta.generation,
    replicas: v.live,
    updatedReplicas: v.updated,
    readyReplicas: v.ready,
    availableReplicas: v.ready,
    conditions: deploymentConditions(c, w, t, v),
  };
  if (v.desired > v.ready) status.unavailableReplicas = v.desired - v.ready;
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: meta,
    spec: {
      replicas: v.desired,
      selector: { matchLabels: selectorOf(w) },
      template: template(c, w, v.rev),
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } },
      revisionHistoryLimit: 10,
      progressDeadlineSeconds: 600,
    },
    status,
  };
}

function renderReplicaSets(c: SimCluster, w: Workload, t: number): Json[] {
  const v = viewAt(c, w, t);
  const out: Json[] = [];
  for (let k = Math.max(0, v.rev - 3); k <= v.rev; k++) {
    let live = 0;
    let ready = 0;
    for (const p of w.pods) {
      if (p.rev !== k || !liveAt(p, t)) continue;
      live++;
      if (containerAt(p, t).ready) ready++;
    }
    const desired = k === v.rev ? (k === w.stuckRev ? 1 : v.desired) : live;
    const hashLabel = { 'pod-template-hash': w.hashes[k]! };
    out.push({
      apiVersion: 'apps/v1',
      kind: 'ReplicaSet',
      metadata: {
        name: rsName(w, k),
        namespace: w.ns,
        uid: rsUid(c, w, k),
        generation: k === v.rev ? 1 + w.scale.filter(([at], i) => i > 0 && at <= t && at >= w.revAt[k]!).length : 2,
        creationTimestamp: iso(k === 0 ? w.createdAt : w.revAt[k]!),
        labels: { ...workloadLabels(c, w, w.tags[k]!), ...hashLabel },
        annotations: {
          'deployment.kubernetes.io/desired-replicas': String(v.desired),
          'deployment.kubernetes.io/max-replicas': String(v.desired + Math.ceil(v.desired / 4)),
          'deployment.kubernetes.io/revision': String(w.revisionBase + k),
        },
        ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: w.name, uid: w.uid, controller: true, blockOwnerDeletion: true }],
      },
      spec: { replicas: desired, selector: { matchLabels: { ...selectorOf(w), ...hashLabel } }, template: template(c, w, k, hashLabel) },
      status: { replicas: live, fullyLabeledReplicas: live, readyReplicas: ready, availableReplicas: ready, observedGeneration: 1 },
    });
  }
  return out;
}

function renderStatefulSet(c: SimCluster, w: Workload, t: number): Json {
  const v = viewAt(c, w, t);
  const meta = workloadMeta(c, w, t);
  const revision = `${w.name}-${w.hashes[0]}`;
  const spec: Json = {
    replicas: v.desired,
    serviceName: w.name,
    selector: { matchLabels: selectorOf(w) },
    template: template(c, w, 0),
    podManagementPolicy: 'OrderedReady',
    updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 0 } },
    revisionHistoryLimit: 10,
    persistentVolumeClaimRetentionPolicy: { whenDeleted: 'Retain', whenScaled: 'Retain' },
  };
  if (w.claim) {
    spec.volumeClaimTemplates = [
      {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name: w.claim.name },
        spec: { accessModes: ['ReadWriteOnce'], storageClassName: w.claim.storageClass, resources: { requests: { storage: w.claim.size } }, volumeMode: 'Filesystem' },
      },
    ];
  }
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: meta,
    spec,
    status: {
      observedGeneration: meta.generation,
      replicas: v.live,
      readyReplicas: v.ready,
      currentReplicas: v.live,
      updatedReplicas: v.live,
      availableReplicas: v.ready,
      currentRevision: revision,
      updateRevision: revision,
      collisionCount: 0,
    },
  };
}

function renderDaemonSet(c: SimCluster, w: Workload, t: number): Json {
  const v = viewAt(c, w, t);
  const meta = workloadMeta(c, w, t);
  meta.annotations = { 'deprecated.daemonset.template.generation': '1' };
  const status: Json = {
    currentNumberScheduled: v.live,
    desiredNumberScheduled: v.desired,
    numberMisscheduled: 0,
    numberReady: v.ready,
    numberAvailable: v.ready,
    observedGeneration: meta.generation,
    updatedNumberScheduled: v.live,
  };
  if (v.desired > v.ready) status.numberUnavailable = v.desired - v.ready;
  return {
    apiVersion: 'apps/v1',
    kind: 'DaemonSet',
    metadata: meta,
    spec: {
      selector: { matchLabels: selectorOf(w) },
      template: template(c, w, 0),
      updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 1, maxSurge: 0 } },
      revisionHistoryLimit: 10,
    },
    status,
  };
}

/** Average CPU utilization of a workload's ready pods, in percent of the request. */
function cpuUtilization(c: SimCluster, w: Workload, t: number): number {
  const pods = w.pods.filter((p) => liveAt(p, t) && containerAt(p, t).state === 'running');
  if (!pods.length) return 0;
  return Math.round((100 * pods.reduce((s, p) => s + cpuUsage(c, p, t) / p.spec.cpu, 0)) / pods.length);
}

function renderHpa(c: SimCluster, w: Workload, t: number): Json {
  const h = w.hpa!;
  const v = viewAt(c, w, t);
  const util = cpuUtilization(c, w, t);
  const maxed = v.desired >= h.max;
  const lastScale = [...w.scale].reverse().find(([at]) => at <= t)?.[0] ?? w.createdAt;
  const at = iso(lastScale);
  const created = iso(w.createdAt + MINUTE);
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: { name: h.name, namespace: w.ns, uid: h.uid, creationTimestamp: created, labels: workloadLabels(c, w, w.tags[v.rev]!) },
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: w.name },
      minReplicas: h.min,
      maxReplicas: h.max,
      metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
    },
    status: {
      currentReplicas: v.desired,
      desiredReplicas: v.desired,
      lastScaleTime: at,
      currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: util, averageValue: cpuQty(Math.round(w.spec.cpu * util * 10) / 1000) } } }],
      conditions: [
        { type: 'AbleToScale', status: 'True', lastTransitionTime: created, reason: 'ReadyForNewScale', message: 'recommended size matches current size' },
        { type: 'ScalingActive', status: 'True', lastTransitionTime: created, reason: 'ValidMetricFound', message: 'the HPA was able to successfully calculate a replica count from cpu resource utilization (percentage of request)' },
        maxed
          ? { type: 'ScalingLimited', status: 'True', lastTransitionTime: at, reason: 'TooManyReplicas', message: 'the desired replica count is more than the maximum replica count' }
          : { type: 'ScalingLimited', status: 'False', lastTransitionTime: at, reason: 'DesiredWithinRange', message: 'the desired count is within the acceptable range' },
      ],
    },
  };
}

function renderJob(c: SimCluster, j: SimJob, t: number): Json {
  let active = 0;
  let ready = 0;
  let succeeded = 0;
  let failed = 0;
  for (const p of j.pods) {
    if (p.createdAt > t) continue;
    const cs = containerAt(p, t);
    if (cs.phase === 'Succeeded') succeeded++;
    else if (cs.phase === 'Failed') failed++;
    else {
      active++;
      if (cs.ready) ready++;
    }
  }
  const status: Json = { startTime: iso(j.createdAt), ready, terminating: 0, uncountedTerminatedPods: {} };
  if (active) status.active = active;
  if (succeeded) status.succeeded = succeeded;
  if (failed) status.failed = failed;
  if (t >= j.finishedAt) {
    const at = iso(j.finishedAt);
    if (j.mode === 'job-ok') {
      status.completionTime = at;
      status.conditions = [
        { type: 'SuccessCriteriaMet', status: 'True', lastProbeTime: at, lastTransitionTime: at, reason: 'CompletionsReached', message: 'Reached expected number of succeeded pods' },
        { type: 'Complete', status: 'True', lastProbeTime: at, lastTransitionTime: at, reason: 'CompletionsReached', message: 'Reached expected number of succeeded pods' },
      ];
    } else {
      status.conditions = [
        { type: 'FailureTarget', status: 'True', lastProbeTime: at, lastTransitionTime: at, reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
        { type: 'Failed', status: 'True', lastProbeTime: at, lastTransitionTime: at, reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' },
      ];
    }
  }
  const labels = { ...jobLabels(c, j), 'batch.kubernetes.io/controller-uid': j.uid, 'batch.kubernetes.io/job-name': j.name, 'controller-uid': j.uid, 'job-name': j.name };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: j.name,
      namespace: j.ns,
      uid: j.uid,
      generation: 1,
      creationTimestamp: iso(j.createdAt),
      labels,
      annotations: { 'batch.kubernetes.io/cronjob-scheduled-timestamp': iso(j.createdAt) },
      ...(j.cron ? { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: j.cron.name, uid: j.cron.uid, controller: true, blockOwnerDeletion: true }] } : {}),
    },
    spec: {
      parallelism: 1,
      completions: 1,
      backoffLimit: j.backoffLimit,
      completionMode: 'NonIndexed',
      manualSelector: false,
      podReplacementPolicy: 'TerminatingOrFailed',
      suspend: false,
      selector: { matchLabels: { 'batch.kubernetes.io/controller-uid': j.uid } },
      template: { metadata: { labels }, spec: podSpec(c, { container: j.container, image: `${j.repo}:${j.tag}`, spec: j.spec }, { w: null, job: true }) },
    },
    status,
  };
}

function renderCronJob(c: SimCluster, cron: SimCron, t: number): Json {
  const started = cron.jobs.filter((j) => j.createdAt <= t);
  const active = started.filter((j) => t < j.finishedAt && t < j.deletedAt);
  const lastOk = [...started].reverse().find((j) => j.mode === 'job-ok' && j.finishedAt <= t);
  const last = started[started.length - 1];
  const status: Json = {};
  if (active.length) status.active = active.map((j) => ({ kind: 'Job', namespace: j.ns, name: j.name, uid: j.uid, apiVersion: 'batch/v1' }));
  if (last) status.lastScheduleTime = iso(last.createdAt);
  if (lastOk) status.lastSuccessfulTime = iso(lastOk.finishedAt);
  const tag = cron.jobs[0]?.tag ?? 'latest';
  const j0 = cron.jobs[0];
  return {
    apiVersion: 'batch/v1',
    kind: 'CronJob',
    metadata: { name: cron.name, namespace: cron.ns, uid: cron.uid, generation: 1, creationTimestamp: iso(cron.createdAt), labels: { app: cron.name, team: cron.team } },
    spec: {
      schedule: cron.schedule,
      concurrencyPolicy: 'Forbid',
      startingDeadlineSeconds: 300,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 1,
      suspend: false,
      jobTemplate: {
        spec: {
          backoffLimit: 2,
          template: {
            metadata: { labels: { app: cron.name, team: cron.team } },
            spec: j0 ? podSpec(c, { container: j0.container, image: `${j0.repo}:${tag}`, spec: j0.spec }, { w: null, job: true }) : {},
          },
        },
      },
    },
    status,
  };
}

function renderService(s: ServiceDef): Json {
  const spec: Json = {
    type: 'ClusterIP',
    clusterIP: s.ip,
    clusterIPs: [s.ip],
    ports: s.ports.map((p) => ({ name: p.name, port: p.port, targetPort: p.targetPort, protocol: p.protocol })),
    sessionAffinity: 'None',
    ipFamilies: ['IPv4'],
    ipFamilyPolicy: 'SingleStack',
    internalTrafficPolicy: s.internalTrafficPolicy,
  };
  if (s.selector) spec.selector = s.selector;
  return { apiVersion: 'v1', kind: 'Service', metadata: { name: s.name, namespace: s.ns, uid: s.uid, creationTimestamp: iso(s.createdAt), labels: s.selector ?? { component: 'apiserver', provider: 'kubernetes' } }, spec, status: { loadBalancer: {} } };
}

function renderIngress(i: IngressDef): Json {
  const spec: Json = {
    ingressClassName: i.className,
    rules: [{ host: i.host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: i.service, port: { number: i.port } } } }] } }],
  };
  if (i.tls) spec.tls = [{ hosts: [i.host], secretName: `${i.name}-tls` }];
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: { name: i.name, namespace: i.ns, uid: i.uid, generation: 1, creationTimestamp: iso(i.createdAt), annotations: i.annotations },
    spec,
    status: { loadBalancer: { ingress: [i.lb] } },
  };
}

function renderPvc(c: SimCluster, v: Pvc): Json {
  const provisioner = c.flavor === 'gke' ? 'pd.csi.storage.gke.io' : 'ebs.csi.aws.com';
  const annotations: Record<string, string> = { 'volume.beta.kubernetes.io/storage-provisioner': provisioner, 'volume.kubernetes.io/storage-provisioner': provisioner };
  if (v.volume) Object.assign(annotations, { 'pv.kubernetes.io/bind-completed': 'yes', 'pv.kubernetes.io/bound-by-controller': 'yes' });
  const spec: Json = { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: v.size } }, storageClassName: v.storageClass, volumeMode: 'Filesystem' };
  if (v.volume) spec.volumeName = v.volume;
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: v.name, namespace: v.ns, uid: v.uid, creationTimestamp: iso(v.createdAt), annotations, finalizers: ['kubernetes.io/pvc-protection'], ...(v.workload ? { labels: { app: v.workload } } : {}) },
    spec,
    status: v.volume ? { phase: 'Bound', accessModes: ['ReadWriteOnce'], capacity: { storage: v.size } } : { phase: 'Pending' },
  };
}

export interface ObjectRecord {
  /** The k8s.resource.name of the k8sobjects receiver ("pods", "deployments"…). */
  resource: string;
  body: Json;
}

const versions = new Map<string, { sig: string; rv: string }>();
let rvCounter = 48_102_337;

/** Gives an object the resourceVersion of its last change. */
function stamp(c: SimCluster, body: Json): Json {
  const key = `${c.name}/${body.kind}/${body.metadata.uid}`;
  const sig = JSON.stringify(body);
  let v = versions.get(key);
  if (!v || v.sig !== sig) {
    rvCounter += 1 + (hash(key, sig) % 7);
    v = { sig, rv: String(rvCounter) };
    versions.set(key, v);
  }
  body.metadata = { ...body.metadata, resourceVersion: v.rv };
  return body;
}

/** Every object in the cluster at t, as a k8sobjects pull returns them. */
function objectsAt(c: SimCluster, t: number): ObjectRecord[] {
  const out: ObjectRecord[] = [];
  const add = (resource: string, body: Json) => out.push({ resource, body: stamp(c, body) });
  for (const n of c.nodes) if (n.createdAt <= t) add('nodes', renderNode(c, n, t));
  for (const ns of c.namespaces) if (ns.createdAt <= t) add('namespaces', renderNamespace(ns));
  for (const p of c.pods) if (aliveAt(p, t)) add('pods', renderPod(c, p, t));
  for (const s of c.services) if (s.createdAt <= t) add('services', renderService(s));
  for (const v of c.pvcs) if (v.createdAt <= t) add('persistentvolumeclaims', renderPvc(c, v));
  for (const w of c.workloads) {
    if (w.createdAt > t) continue;
    if (w.kind === 'Deployment') {
      add('deployments', renderDeployment(c, w, t));
      for (const rs of renderReplicaSets(c, w, t)) add('replicasets', rs);
    } else if (w.kind === 'StatefulSet') add('statefulsets', renderStatefulSet(c, w, t));
    else add('daemonsets', renderDaemonSet(c, w, t));
    if (w.hpa) add('horizontalpodautoscalers', renderHpa(c, w, t));
  }
  for (const j of c.jobs) if (j.createdAt <= t && t < j.deletedAt) add('jobs', renderJob(c, j, t));
  for (const cron of c.crons) if (cron.createdAt <= t) add('cronjobs', renderCronJob(c, cron, t));
  for (const i of c.ingresses) if (i.createdAt <= t) add('ingresses', renderIngress(i));
  return out;
}

// ---------------------------------------------------------------- events

/** Occurrences older than this before the start are not modelled. */
const EVENT_FLOOR = HISTORY + 65 * MINUTE;
/** Repeats of a busy series closer together than this are not sent (the count still grows). */
const THROTTLE = 5 * MINUTE;
/** The API server forgets an event an hour after its last update; a later repeat starts a new one. */
const EVENT_TTL = HOUR;

interface EvRef {
  kind: string;
  apiVersion: string;
  name: string;
  /** '' for cluster-scoped objects. */
  ns: string;
  uid: string;
  fieldPath?: string | null;
}

interface EvOpts {
  reason: string;
  note: string;
  type?: 'Normal' | 'Warning';
  component: string;
  host?: string | null;
  times: number[];
  throttle?: boolean;
  style?: EventDef['style'];
  action?: string;
}

function ev(c: SimCluster, ref: EvRef, o: EvOpts): void {
  const lo = c.start - EVENT_FLOOR;
  const all = o.times.filter((t) => Number.isFinite(t) && t <= c.start + HORIZON).sort((a, b) => a - b);
  let chunk: number[] = [];
  const flush = () => {
    const times = chunk;
    chunk = [];
    if (!times.length || times[times.length - 1]! < lo) return;
    const emit: number[] = [];
    for (const t of times) {
      if (t < lo) continue;
      if (o.throttle && emit.length && t - emit[emit.length - 1]! < THROTTLE) continue;
      emit.push(t);
    }
    const first = times[0]!;
    const suffix = (BigInt(first) * 1_000_000n + BigInt(hash(c.name, ref.uid, o.reason, o.note) % 1_000_000)).toString(16);
    c.events.push({
      ns: ref.ns || 'default',
      name: `${ref.name}.${suffix}`,
      uid: uuid(c.name, 'event', ref.uid, o.reason, o.note, first),
      kind: ref.kind,
      apiVersion: ref.apiVersion,
      objName: ref.name,
      objNs: ref.ns,
      objUid: ref.uid,
      fieldPath: ref.fieldPath ?? null,
      reason: o.reason,
      note: o.note,
      type: o.type ?? 'Normal',
      component: o.component,
      host: o.host ?? null,
      times,
      emit,
      style: o.style ?? 'core',
      action: o.action ?? null,
    });
  };
  for (const t of all) {
    if (chunk.length && t - chunk[chunk.length - 1]! > EVENT_TTL) flush();
    chunk.push(t);
  }
  flush();
}

/** Times from `from` every `step` while before `until`. */
function every(from: number, until: number, step: number): number[] {
  const out: number[] = [];
  for (let t = from; t < until; t += step) out.push(t);
  return out;
}

const podRef = (p: SimPod, container = false): EvRef => ({ kind: 'Pod', apiVersion: 'v1', name: p.name, ns: p.ns, uid: p.uid, fieldPath: container ? `spec.containers{${p.container}}` : null });

function pulledNote(p: SimPod): string {
  const ms = 800 + (hash(p.uid, 'pull-ms') % 9000);
  const d = `${(ms / 1000).toFixed(3)}s`;
  return `Successfully pulled image "${p.image}" in ${d} (${d} including waiting). Image size: ${40_000_000 + (hash(p.image) % 260_000_000)} bytes.`;
}

/** Start times of every run of a pod's container before `until`. */
function runStarts(p: SimPod, until: number): number[] {
  if (!Number.isFinite(p.startAt) || p.startAt >= until) return [];
  if (p.mode === 'crash') return crashRuns(p.startAt, until - 1).filter((s) => s < until);
  if (p.mode === 'oom') return every(p.startAt, until, OOM_CYCLE);
  if (p.mode === 'liveness') return every(p.startAt, until, LIVENESS_RUN);
  return [p.startAt];
}

function podEvents(c: SimCluster, p: SimPod): void {
  if (p.deletedAt < c.start - EVENT_FLOOR || p.createdAt > c.start + HORIZON) return;
  const w = p.workload;
  if (p.job) {
    ev(c, { kind: 'Job', apiVersion: 'batch/v1', name: p.job.name, ns: p.ns, uid: p.job.uid }, { reason: 'SuccessfulCreate', note: `Created pod: ${p.name}`, component: 'job-controller', times: [p.createdAt] });
  } else if (w!.kind === 'Deployment') {
    ev(c, { kind: 'ReplicaSet', apiVersion: 'apps/v1', name: p.ownerName, ns: p.ns, uid: p.ownerUid }, { reason: 'SuccessfulCreate', note: `Created pod: ${p.name}`, component: 'replicaset-controller', times: [p.createdAt] });
  } else if (w!.kind === 'StatefulSet') {
    ev(c, { kind: 'StatefulSet', apiVersion: 'apps/v1', name: w!.name, ns: p.ns, uid: w!.uid }, {
      reason: 'SuccessfulCreate',
      note: `create Pod ${p.name} in StatefulSet ${w!.name} successful`,
      component: 'statefulset-controller',
      times: [p.createdAt],
    });
  } else {
    ev(c, { kind: 'DaemonSet', apiVersion: 'apps/v1', name: w!.name, ns: p.ns, uid: w!.uid }, { reason: 'SuccessfulCreate', note: `Created pod: ${p.name}`, component: 'daemonset-controller', times: [p.createdAt] });
  }
  const gone = Math.min(p.deletedAt, c.start + HORIZON);
  if (p.hold) {
    const until = Math.min(p.scheduledAt, gone);
    ev(c, podRef(p), { reason: 'FailedScheduling', note: p.hold.message, type: 'Warning', component: 'default-scheduler', times: every(p.createdAt + SECOND, until, 5 * MINUTE), style: 'series', action: 'Scheduling' });
    if (p.hold.scaleUp) ev(c, podRef(p), { reason: 'TriggeredScaleUp', note: p.hold.scaleUp, component: 'cluster-autoscaler', times: [p.createdAt + 12 * SECOND] });
    if (p.hold.noScaleUp) ev(c, podRef(p), { reason: 'NotTriggerScaleUp', note: p.hold.noScaleUp, component: 'cluster-autoscaler', times: every(p.createdAt + 9 * SECOND, until, 5 * MINUTE) });
  }
  if (!p.node || !Number.isFinite(p.scheduledAt)) return;
  ev(c, podRef(p), { reason: 'Scheduled', note: `Successfully assigned ${p.ns}/${p.name} to ${p.node}`, component: 'default-scheduler', times: [p.scheduledAt], style: 'series', action: 'Binding' });
  const k = { component: 'kubelet', host: p.node };
  const ref = podRef(p, true);
  const life = Math.min(p.terminatingAt, gone);
  if (p.mode === 'imagepull') {
    const attempts = pullAttempts(p, life);
    const failed = attempts.map((a) => a + SECOND);
    const backs = attempts.flatMap((a, i) => every(a + PULL_FAIL + SECOND, Math.min(attempts[i + 1] ?? life, life), 20 * SECOND));
    ev(c, ref, { reason: 'Pulling', note: `Pulling image "${p.image}"`, ...k, times: attempts, throttle: true });
    ev(c, ref, { reason: 'Failed', note: `Failed to pull image "${p.image}": ${pullError(p.image)}`, type: 'Warning', ...k, times: failed, throttle: true });
    ev(c, ref, { reason: 'Failed', note: 'Error: ErrImagePull', type: 'Warning', ...k, times: failed, throttle: true });
    ev(c, ref, { reason: 'BackOff', note: `Back-off pulling image "${p.image}"`, ...k, times: backs, throttle: true });
    ev(c, ref, { reason: 'Failed', note: 'Error: ImagePullBackOff', type: 'Warning', ...k, times: backs, throttle: true });
  } else {
    const runs = runStarts(p, life);
    if (runs.length) {
      if (p.system || p.fixedNode) {
        ev(c, ref, { reason: 'Pulled', note: `Container image "${p.image}" already present on machine`, ...k, times: runs.map((s) => s - SECOND), throttle: true });
      } else {
        ev(c, ref, { reason: 'Pulling', note: `Pulling image "${p.image}"`, ...k, times: [p.scheduledAt + SECOND] });
        ev(c, ref, { reason: 'Pulled', note: pulledNote(p), ...k, times: [runs[0]! - SECOND] });
        if (runs.length > 1) ev(c, ref, { reason: 'Pulled', note: `Container image "${p.image}" already present on machine`, ...k, times: runs.slice(1).map((s) => s - SECOND), throttle: true });
      }
      ev(c, ref, { reason: 'Created', note: `Created container: ${p.container}`, ...k, times: runs, throttle: true });
      ev(c, ref, { reason: 'Started', note: `Started container ${p.container}`, ...k, times: runs, throttle: true });
    }
    const backOff = `Back-off restarting failed container ${p.container} in pod ${p.name}_${p.ns}(${p.uid})`;
    if (p.mode === 'crash') {
      const backs = runs.flatMap((s, i) => every(s + CRASH_RUN + SECOND, Math.min(runs[i + 1] ?? life, life), 20 * SECOND));
      ev(c, ref, { reason: 'BackOff', note: backOff, type: 'Warning', ...k, times: backs, throttle: true });
    } else if (p.mode === 'oom') {
      const backs = runs.flatMap((r) => [r + OOM_RUN + SECOND, r + OOM_RUN + 21 * SECOND]).filter((t) => t < life);
      ev(c, ref, { reason: 'BackOff', note: backOff, type: 'Warning', ...k, times: backs, throttle: true });
    } else if (p.mode === 'liveness') {
      const ends = runs.map((r) => r + LIVENESS_RUN).filter((t) => t < life);
      const probe = (path: string) => `Get "http://${p.ip}:${p.spec.port}${path}": context deadline exceeded (Client.Timeout exceeded while awaiting headers)`;
      ev(c, ref, { reason: 'Unhealthy', note: `Readiness probe failed: ${probe('/ready')}`, type: 'Warning', ...k, times: ends.flatMap((l) => [l - 20 * SECOND, l - 10 * SECOND]), throttle: true });
      ev(c, ref, { reason: 'Unhealthy', note: `Liveness probe failed: ${probe('/healthz')}`, type: 'Warning', ...k, times: ends.flatMap((l) => [l - 20 * SECOND, l - 10 * SECOND, l]), throttle: true });
      ev(c, ref, { reason: 'Killing', note: `Container ${p.container} failed liveness probe, will be restarted`, ...k, times: ends, throttle: true });
    }
  }
  if (!p.job && Number.isFinite(p.terminatingAt) && p.terminatingAt <= gone) {
    ev(c, ref, { reason: 'Killing', note: `Stopping container ${p.container}`, ...k, times: [p.terminatingAt] });
  }
}

/** Whether a pod was terminated by a node drain (rather than by its controller). */
const drained = (c: SimCluster, p: SimPod) => Number.isFinite(p.terminatingAt) && nodeOf(c, p.node)?.drainAt === p.terminatingAt;

function deploymentEvents(c: SimCluster, w: Workload): void {
  const ref: EvRef = { kind: 'Deployment', apiVersion: 'apps/v1', name: w.name, ns: w.ns, uid: w.uid };
  const steps: Array<{ at: number; rev: number; delta: number }> = [];
  for (const p of w.pods) {
    if (p.gen === 0) steps.push({ at: p.createdAt - SECOND, rev: p.rev, delta: 1 });
    if (Number.isFinite(p.terminatingAt) && !drained(c, p)) steps.push({ at: p.terminatingAt - SECOND, rev: p.rev, delta: -1 });
  }
  steps.sort((a, b) => a.at - b.at || b.delta - a.delta || a.rev - b.rev);
  const size = new Map<number, number>();
  for (let i = 0; i < steps.length; ) {
    const { at, rev, delta } = steps[i]!;
    let n = 0;
    while (i < steps.length && steps[i]!.at === at && steps[i]!.rev === rev && steps[i]!.delta === delta) {
      n += delta;
      i++;
    }
    const from = size.get(rev) ?? 0;
    size.set(rev, from + n);
    ev(c, ref, { reason: 'ScalingReplicaSet', note: `Scaled ${n > 0 ? 'up' : 'down'} replica set ${rsName(w, rev)} from ${from} to ${from + n}`, component: 'deployment-controller', times: [at] });
    if (n < 0) {
      for (const p of w.pods) {
        if (p.rev === rev && p.terminatingAt - SECOND === at && !drained(c, p)) {
          ev(c, { kind: 'ReplicaSet', apiVersion: 'apps/v1', name: rsName(w, rev), ns: w.ns, uid: rsUid(c, w, rev) }, { reason: 'SuccessfulDelete', note: `Deleted pod: ${p.name}`, component: 'replicaset-controller', times: [p.terminatingAt] });
        }
      }
    }
  }
  if (w.hpa) {
    const href: EvRef = { kind: 'HorizontalPodAutoscaler', apiVersion: 'autoscaling/v2', name: w.hpa.name, ns: w.ns, uid: w.hpa.uid };
    w.scale.forEach(([at, n], i) => {
      if (i === 0) return;
      const up = n > w.scale[i - 1]![1];
      ev(c, href, { reason: 'SuccessfulRescale', note: `New size: ${n}; reason: cpu resource utilization (percentage of request) ${up ? 'above' : 'below'} target`, component: 'horizontal-pod-autoscaler', times: [at - 2 * SECOND] });
    });
  }
}

function nodeEvents(c: SimCluster, n: SimNode): void {
  const k = { component: 'kubelet', host: n.name };
  const ref: EvRef = { kind: 'Node', apiVersion: 'v1', name: n.name, ns: '', uid: n.name };
  ev(c, ref, { reason: 'Starting', note: 'Starting kubelet.', ...k, times: [n.createdAt - 2 * SECOND] });
  for (const s of ['NodeHasSufficientMemory', 'NodeHasNoDiskPressure', 'NodeHasSufficientPID']) ev(c, ref, { reason: s, note: `Node ${n.name} status is now: ${s}`, ...k, times: [n.createdAt] });
  ev(c, ref, { reason: 'NodeAllocatableEnforced', note: 'Updated Node Allocatable limit across pods', ...k, times: [n.createdAt] });
  ev(c, { ...ref, uid: n.uid }, { reason: 'RegisteredNode', note: `Node ${n.name} event: Registered Node ${n.name} in Controller`, component: 'node-controller', times: [n.createdAt + 4 * SECOND] });
  ev(c, ref, { reason: 'NodeReady', note: `Node ${n.name} status is now: NodeReady`, ...k, times: [n.readyAt] });
  if (Number.isFinite(n.cordonAt)) ev(c, ref, { reason: 'NodeNotSchedulable', note: `Node ${n.name} status is now: NodeNotSchedulable`, ...k, times: [n.cordonAt] });
}

function jobEvents(c: SimCluster, j: SimJob): void {
  if (!Number.isFinite(j.finishedAt)) return;
  const ref: EvRef = { kind: 'Job', apiVersion: 'batch/v1', name: j.name, ns: j.ns, uid: j.uid };
  if (j.mode === 'job-ok') ev(c, ref, { reason: 'Completed', note: 'Job completed', component: 'job-controller', times: [j.finishedAt] });
  else ev(c, ref, { reason: 'BackoffLimitExceeded', note: 'Job has reached the specified backoff limit', type: 'Warning', component: 'job-controller', times: [j.finishedAt] });
}

function cronEvents(c: SimCluster, cron: SimCron): void {
  const ref: EvRef = { kind: 'CronJob', apiVersion: 'batch/v1', name: cron.name, ns: cron.ns, uid: cron.uid };
  const k = { component: 'cronjob-controller' };
  for (const j of cron.jobs) {
    ev(c, ref, { reason: 'SuccessfulCreate', note: `Created job ${j.name}`, ...k, times: [j.createdAt] });
    if (Number.isFinite(j.finishedAt)) ev(c, ref, { reason: 'SawCompletedJob', note: `Saw completed job: ${j.name}, condition: ${j.mode === 'job-ok' ? 'Complete' : 'Failed'}`, ...k, times: [j.finishedAt + SECOND] });
    if (Number.isFinite(j.deletedAt)) ev(c, ref, { reason: 'SuccessfulDelete', note: `Deleted job ${j.name}`, ...k, times: [j.deletedAt] });
  }
}

function pvcEvents(c: SimCluster, v: Pvc): void {
  if (v.volume) return;
  ev(c, { kind: 'PersistentVolumeClaim', apiVersion: 'v1', name: v.name, ns: v.ns, uid: v.uid }, {
    reason: 'ProvisioningFailed',
    note: `storageclass.storage.k8s.io "${v.storageClass}" not found`,
    type: 'Warning',
    component: 'persistentvolume-controller',
    times: every(v.createdAt + SECOND, c.start + HORIZON, 15 * SECOND),
    throttle: true,
  });
}

function buildEvents(c: SimCluster): void {
  for (const n of c.nodes) nodeEvents(c, n);
  for (const p of c.pods) podEvents(c, p);
  for (const w of c.workloads) if (w.kind === 'Deployment') deploymentEvents(c, w);
  for (const j of c.jobs) jobEvents(c, j);
  for (const cron of c.crons) cronEvents(c, cron);
  for (const v of c.pvcs) pvcEvents(c, v);
}

const microIso = (ms: number): string => `${new Date(Math.floor(ms / SECOND) * SECOND).toISOString().slice(0, 19)}.${String((ms % SECOND) * 1000 + 123).padStart(6, '0')}Z`;

function eventBody(c: SimCluster, e: EventDef, i: number, t: number, rv: string): Json {
  const regarding: Json = { kind: e.kind, apiVersion: e.apiVersion, name: e.objName, uid: e.objUid };
  if (e.objNs) regarding.namespace = e.objNs;
  if (e.fieldPath) regarding.fieldPath = e.fieldPath;
  const first = e.times[0]!;
  const body: Json = {
    apiVersion: 'events.k8s.io/v1',
    kind: 'Event',
    metadata: { name: e.name, namespace: e.ns, uid: e.uid, resourceVersion: rv, creationTimestamp: iso(first) },
    regarding,
    reason: e.reason,
    note: e.note,
    type: e.type,
    reportingController: e.component,
    reportingInstance: e.host ?? '',
  };
  if (e.style === 'series') {
    body.eventTime = microIso(first);
    body.action = e.action;
    body.reportingInstance = `${e.component}-${c.flavor === 'gke' ? `gke-${hex(16, c.name, 'cp')}` : `ip-172-16-${hash(c.name, 'cp') % 200}-${hash(c.name, 'cp2') % 250}.ec2.internal`}`;
    if (i > 0) body.series = { count: i + 1, lastObservedTime: microIso(t) };
  } else {
    body.eventTime = null;
    body.deprecatedSource = e.host ? { component: e.component, host: e.host } : { component: e.component };
    body.deprecatedFirstTimestamp = iso(first);
    body.deprecatedLastTimestamp = iso(t);
    body.deprecatedCount = i + 1;
  }
  return body;
}

/** The index of the last element ≤ t in an ascending list (-1 if none). */
function lastIndexAtOrBefore(list: number[], t: number): number {
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

export interface WatchRecord {
  at: number;
  /** A watch body ({type, object}) as the k8sobjects receiver sends it. */
  body: Json;
}

function eventsBetween(c: SimCluster, from: number, to: number): WatchRecord[] {
  const due: Array<{ at: number; e: EventDef; i: number }> = [];
  for (const e of c.events) {
    for (const t of e.emit) if (t > from && t <= to) due.push({ at: t, e, i: lastIndexAtOrBefore(e.times, t) });
  }
  due.sort((a, b) => a.at - b.at || a.e.name.localeCompare(b.e.name));
  return due.map(({ at, e, i }) => ({ at, body: { type: i === 0 ? 'ADDED' : 'MODIFIED', object: eventBody(c, e, i, at, String((rvCounter += 1 + (hash(e.uid, at) % 3)))) } }));
}

// ---------------------------------------------------------------- resource usage

const usageKey = (p: SimPod): string => p.workload?.name ?? p.job?.cron?.name ?? p.job?.name ?? p.name;

/** A smooth value in [0, 1] shared by a workload's pods, with a little per-pod variation. */
const mix = (c: SimCluster, p: SimPod, t: number, what: string): number => 0.8 * wave(t, c.name, p.ns, usageKey(p), what) + 0.2 * wave(t, c.name, p.uid, what);

/** CPU cores a running container uses at t. */
function cpuUsage(c: SimCluster, p: SimPod, t: number): number {
  const s = p.spec;
  const x = mix(c, p, t, 'cpu');
  const frac = p.workload?.cpuAt ? p.workload.cpuAt(p, t, x) : p.job ? 0.6 + 0.3 * x : 0.25 + 0.5 * x;
  const v = s.cpu * frac;
  return Math.max(0.001, s.cpuLimit !== null ? Math.min(v, s.cpuLimit) : v);
}

/** Memory working set (MiB) of a running container at t. */
function memUsage(c: SimCluster, p: SimPod, t: number): number {
  const s = p.spec;
  const x = mix(c, p, t, 'mem');
  const v = p.workload?.memAt ? p.workload.memAt(p, t, x) : s.mem * (0.6 + 0.3 * x);
  return s.memLimit !== null ? Math.min(v, s.memLimit * 0.995) : v;
}

interface PodUsage {
  p: SimPod;
  cs: CState;
  running: boolean;
  /** cores */
  cpu: number;
  /** MiB */
  mem: number;
}

/** The pods the kubelets report at t (sandbox created, not deleted, not finished). */
function podUsages(c: SimCluster, t: number): PodUsage[] {
  const out: PodUsage[] = [];
  for (const p of c.pods) {
    if (!p.node || t < p.scheduledAt + SECOND || !aliveAt(p, t)) continue;
    const cs = containerAt(p, t);
    if (cs.state === 'terminated') continue;
    const running = cs.state === 'running';
    out.push({ p, cs, running, cpu: running ? cpuUsage(c, p, t) : 0, mem: running ? memUsage(c, p, t) : 0 });
  }
  return out;
}

const NODE_OVERHEAD_CPU = 0.3;
const NODE_OVERHEAD_MIB = 1229;

function nodeUsage(c: SimCluster, n: SimNode, usages: PodUsage[], t: number): { cpu: number; mem: number } {
  let cpu = NODE_OVERHEAD_CPU * (0.8 + 0.4 * wave(t, c.name, n.name, 'sys'));
  let mem = NODE_OVERHEAD_MIB;
  for (const u of usages) {
    if (u.p.node !== n.name) continue;
    cpu += u.cpu;
    mem += u.mem + 12;
  }
  return { cpu, mem };
}

const nodesAt = (c: SimCluster, t: number) => c.nodes.filter((n) => n.createdAt <= t);

// ---------------------------------------------------------------- OpenTelemetry metrics

type Attr = Record<string, string | number | boolean | null | undefined>;

/** OTLP/JSON attributes; empty strings are kept (an unscheduled pod's k8s.node.name is ""). */
function attrs(a: Attr): Json[] {
  const out: Json[] = [];
  for (const [key, v] of Object.entries(a)) {
    if (v === null || v === undefined) continue;
    const value = typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
    out.push({ key, value });
  }
  return out;
}

interface Point {
  v: number;
  a?: Attr;
}

function gauge(name: string, unit: string, t: number, points: Point[] | number, int = false): Json {
  const list = typeof points === 'number' ? [{ v: points }] : points;
  return {
    name,
    unit,
    gauge: {
      dataPoints: list.map((p) => ({
        timeUnixNano: nanos(t),
        ...(int ? { asInt: String(Math.round(p.v)) } : { asDouble: p.v }),
        ...(p.a ? { attributes: attrs(p.a) } : {}),
      })),
    },
  };
}

function cloudAttrs(c: SimCluster, n: SimNode): Attr {
  const f = c.flavorSpec;
  if (c.flavor === 'gke') {
    return {
      'cloud.provider': 'gcp',
      'cloud.platform': 'gcp_kubernetes_engine',
      'cloud.account.id': c.project,
      'cloud.region': c.region,
      'cloud.availability_zone': n.zone,
      'host.id': String(1_000_000_000_000_000_000n + BigInt(hash(c.name, n.name, 'gce')) * 1_000_000_000n),
      'host.type': f.instanceType,
    };
  }
  return {
    'cloud.provider': 'aws',
    'cloud.platform': 'aws_eks',
    'cloud.account.id': c.accountId,
    'cloud.region': c.region,
    'cloud.availability_zone': n.zone,
    'host.id': n.instanceId,
    'host.type': f.instanceType,
    'host.image.id': n.labels['eks.amazonaws.com/nodegroup-image'] ?? null,
  };
}

/** Resource attributes the node collector adds to everything from a node (resource_detection + resource/opsvorn). */
function nodeResource(c: SimCluster, n: SimNode): Attr {
  return { 'k8s.cluster.name': c.name, ...cloudAttrs(c, n), 'os.type': 'linux', 'host.name': n.name, 'k8s.node.name': n.name };
}

function serviceAttrs(c: SimCluster, p: SimPod): Attr {
  const labels = podLabels(c, p);
  const service = labels['tags.datadoghq.com/service'] ?? labels['app.kubernetes.io/name'] ?? null;
  return {
    'service.name': service,
    'service.version': service ? (labels['tags.datadoghq.com/version'] ?? labels['app.kubernetes.io/version'] ?? null) : null,
    'deployment.environment.name': labels['tags.datadoghq.com/env'] ?? null,
  };
}

/** What the k8s_attributes processor knows about a pod. */
function podAttrs(c: SimCluster, p: SimPod): Attr {
  const w = p.workload;
  return {
    'k8s.namespace.name': p.ns,
    'k8s.pod.name': p.name,
    'k8s.pod.uid': p.uid,
    'k8s.pod.start_time': iso(p.scheduledAt),
    'k8s.deployment.name': w?.kind === 'Deployment' ? w.name : null,
    'k8s.replicaset.name': w?.kind === 'Deployment' ? p.ownerName : null,
    'k8s.statefulset.name': w?.kind === 'StatefulSet' ? w.name : null,
    'k8s.daemonset.name': w?.kind === 'DaemonSet' ? w.name : null,
    'k8s.job.name': p.job?.name ?? null,
    'k8s.cronjob.name': p.job?.cron?.name ?? null,
  };
}

const containerId = (c: SimCluster, p: SimPod, restarts: number) => hex(64, c.name, p.uid, 'run', restarts);

function containerAttrs(c: SimCluster, p: SimPod, cs: CState): Attr {
  return {
    'k8s.container.name': p.container,
    'container.id': cs.state === 'running' || cs.last ? containerId(c, p, cs.restarts) : null,
    'container.image.name': repoOf(p.image),
    'container.image.tag': p.tag,
  };
}

/** A kubeletstats scrape from every node's collector. */
function kubeletOtlp(c: SimCluster, t: number): Json {
  const usages = podUsages(c, t);
  const scope = { name: `${RECEIVERS}/kubeletstatsreceiver`, version: COLLECTOR_VERSION };
  const resourceMetrics: Json[] = [];
  for (const n of nodesAt(c, t)) {
    const base = nodeResource(c, n);
    const u = nodeUsage(c, n, usages, t);
    resourceMetrics.push({
      resource: { attributes: attrs(base) },
      scopeMetrics: [
        {
          scope,
          metrics: [
            gauge('k8s.node.cpu.usage', '{cpu}', t, u.cpu),
            gauge('k8s.node.memory.working_set', 'By', t, u.mem * MIB, true),
            gauge('k8s.node.memory.usage', 'By', t, (u.mem + 600) * MIB, true),
            gauge('k8s.node.memory.available', 'By', t, c.flavorSpec.memKi * 1024 - u.mem * MIB, true),
          ],
        },
      ],
    });
  }
  for (const u of usages) {
    const n = nodeOf(c, u.p.node)!;
    const pod = { ...nodeResource(c, n), ...podAttrs(c, u.p), ...serviceAttrs(c, u.p) };
    resourceMetrics.push({
      resource: { attributes: attrs(pod) },
      scopeMetrics: [
        {
          scope,
          metrics: [
            gauge('k8s.pod.cpu.usage', '{cpu}', t, u.cpu),
            gauge('k8s.pod.memory.working_set', 'By', t, (u.mem + 2) * MIB, true),
            gauge('k8s.pod.memory.usage', 'By', t, (u.mem * 1.15 + 2) * MIB, true),
          ],
        },
      ],
    });
    if (!u.running) continue;
    resourceMetrics.push({
      resource: { attributes: attrs({ ...pod, ...containerAttrs(c, u.p, u.cs) }) },
      scopeMetrics: [
        {
          scope,
          metrics: [
            gauge('container.cpu.usage', '{cpu}', t, u.cpu),
            gauge('container.memory.working_set', 'By', t, u.mem * MIB, true),
            gauge('container.memory.usage', 'By', t, u.mem * 1.15 * MIB, true),
          ],
        },
      ],
    });
  }
  return { resourceMetrics };
}

const POD_PHASE: Record<CState['phase'], number> = { Pending: 1, Running: 2, Succeeded: 3, Failed: 4 };

/** The k8s_cluster receiver's view of the cluster (the cluster collector). */
function clusterOtlp(c: SimCluster, t: number): Json {
  const scope = { name: `${RECEIVERS}/k8sclusterreceiver`, version: COLLECTOR_VERSION };
  const resourceMetrics: Json[] = [];
  const add = (a: Attr, metrics: Json[]) => resourceMetrics.push({ resource: { attributes: attrs({ 'k8s.cluster.name': c.name, ...a }) }, scopeMetrics: [{ scope, metrics }] });
  const f = c.flavorSpec;
  for (const n of nodesAt(c, t)) {
    add(
      {
        'k8s.node.name': n.name,
        'k8s.node.uid': n.uid,
        'k8s.kubelet.version': f.kubelet,
        'container.runtime': 'containerd',
        'container.runtime.version': f.runtime.replace('containerd://', ''),
        'os.type': 'linux',
        'os.description': f.osImage,
      },
      [
        gauge('k8s.node.condition_ready', '1', t, t >= n.readyAt ? 1 : 0, true),
        gauge('k8s.node.condition_memory_pressure', '1', t, 0, true),
        gauge('k8s.node.condition_disk_pressure', '1', t, 0, true),
        gauge('k8s.node.condition_pid_pressure', '1', t, 0, true),
        gauge('k8s.node.allocatable_cpu', '{cpu}', t, f.allocCpu),
        gauge('k8s.node.allocatable_memory', 'By', t, f.allocMemKi * 1024, true),
        gauge('k8s.node.allocatable_pods', '{pod}', t, f.maxPods, true),
      ],
    );
  }
  for (const ns of c.namespaces) if (ns.createdAt <= t) add({ 'k8s.namespace.name': ns.name, 'k8s.namespace.uid': ns.uid }, [gauge('k8s.namespace.phase', '1', t, 1, true)]);
  for (const p of c.pods) {
    if (!aliveAt(p, t)) continue;
    const cs = containerAt(p, t);
    const scheduled = t >= p.scheduledAt && !!p.node;
    const pod: Attr = { 'k8s.namespace.name': p.ns, 'k8s.node.name': scheduled ? p.node : '', 'k8s.pod.name': p.name, 'k8s.pod.uid': p.uid, 'k8s.pod.qos_class': qosClass(p.spec) };
    add(pod, [gauge('k8s.pod.phase', '1', t, POD_PHASE[cs.phase], true), gauge('k8s.pod.status_reason', '1', t, 6, true)]);
    const metrics: Json[] = [gauge('k8s.container.cpu_request', '{cpu}', t, p.spec.cpu), gauge('k8s.container.memory_request', 'By', t, p.spec.mem * MIB, true)];
    if (p.spec.cpuLimit !== null) metrics.push(gauge('k8s.container.cpu_limit', '{cpu}', t, p.spec.cpuLimit));
    if (p.spec.memLimit !== null) metrics.push(gauge('k8s.container.memory_limit', 'By', t, p.spec.memLimit * MIB, true));
    const container: Attr = { ...pod, 'k8s.container.name': p.container, 'container.image.name': repoOf(p.image), 'container.image.tag': p.tag };
    if (cs.state) {
      metrics.push(gauge('k8s.container.restarts', '{restart}', t, cs.restarts, true), gauge('k8s.container.ready', '1', t, cs.ready && t < p.terminatingAt ? 1 : 0, true));
      metrics.push(gauge('k8s.container.status.state', '1', t, (['running', 'waiting', 'terminated'] as const).map((s) => ({ v: cs.state === s ? 1 : 0, a: { 'k8s.container.status.state': s } })), true));
      if (cs.state !== 'running' && cs.reason) metrics.push(gauge('k8s.container.status.reason', '1', t, [{ v: 1, a: { 'k8s.container.status.reason': cs.reason } }], true));
      if (cs.state === 'running' || cs.last) container['container.id'] = containerId(c, p, cs.restarts);
      if (cs.last) container['k8s.container.status.last_terminated_reason'] = cs.last.reason;
    }
    add(container, metrics);
  }
  for (const w of c.workloads) {
    if (w.createdAt > t) continue;
    const v = viewAt(c, w, t);
    const ns = { 'k8s.namespace.name': w.ns };
    if (w.kind === 'Deployment') {
      add({ ...ns, 'k8s.deployment.name': w.name, 'k8s.deployment.uid': w.uid }, [gauge('k8s.deployment.desired', '{pod}', t, v.desired, true), gauge('k8s.deployment.available', '{pod}', t, v.ready, true)]);
      for (const rs of renderReplicaSets(c, w, t)) {
        add({ ...ns, 'k8s.replicaset.name': rs.metadata.name, 'k8s.replicaset.uid': rs.metadata.uid }, [
          gauge('k8s.replicaset.desired', '{pod}', t, rs.spec.replicas, true),
          gauge('k8s.replicaset.available', '{pod}', t, rs.status.availableReplicas, true),
        ]);
      }
    } else if (w.kind === 'StatefulSet') {
      add({ ...ns, 'k8s.statefulset.name': w.name, 'k8s.statefulset.uid': w.uid }, [
        gauge('k8s.statefulset.desired_pods', '{pod}', t, v.desired, true),
        gauge('k8s.statefulset.current_pods', '{pod}', t, v.live, true),
        gauge('k8s.statefulset.ready_pods', '{pod}', t, v.ready, true),
        gauge('k8s.statefulset.updated_pods', '{pod}', t, v.live, true),
      ]);
    } else {
      add({ ...ns, 'k8s.daemonset.name': w.name, 'k8s.daemonset.uid': w.uid }, [
        gauge('k8s.daemonset.desired_scheduled_nodes', '{node}', t, v.desired, true),
        gauge('k8s.daemonset.current_scheduled_nodes', '{node}', t, v.live, true),
        gauge('k8s.daemonset.ready_nodes', '{node}', t, v.ready, true),
        gauge('k8s.daemonset.misscheduled_nodes', '{node}', t, 0, true),
      ]);
    }
    if (w.hpa) {
      add({ ...ns, 'k8s.hpa.name': w.hpa.name, 'k8s.hpa.uid': w.hpa.uid, 'k8s.hpa.scaletargetref.kind': 'Deployment', 'k8s.hpa.scaletargetref.name': w.name, 'k8s.hpa.scaletargetref.apiversion': 'apps/v1' }, [
        gauge('k8s.hpa.min_replicas', '{pod}', t, w.hpa.min, true),
        gauge('k8s.hpa.max_replicas', '{pod}', t, w.hpa.max, true),
        gauge('k8s.hpa.current_replicas', '{pod}', t, v.desired, true),
        gauge('k8s.hpa.desired_replicas', '{pod}', t, v.desired, true),
      ]);
    }
  }
  for (const j of c.jobs) {
    if (j.createdAt > t || t >= j.deletedAt) continue;
    const s = renderJob(c, j, t).status;
    add({ 'k8s.namespace.name': j.ns, 'k8s.job.name': j.name, 'k8s.job.uid': j.uid }, [
      gauge('k8s.job.active_pods', '{pod}', t, s.active ?? 0, true),
      gauge('k8s.job.failed_pods', '{pod}', t, s.failed ?? 0, true),
      gauge('k8s.job.successful_pods', '{pod}', t, s.succeeded ?? 0, true),
      gauge('k8s.job.desired_successful_pods', '{pod}', t, 1, true),
      gauge('k8s.job.max_parallel_pods', '{pod}', t, 1, true),
    ]);
  }
  for (const cron of c.crons) {
    if (cron.createdAt > t) continue;
    const active = cron.jobs.filter((j) => j.createdAt <= t && t < j.finishedAt && t < j.deletedAt).length;
    add({ 'k8s.namespace.name': cron.ns, 'k8s.cronjob.name': cron.name, 'k8s.cronjob.uid': cron.uid }, [gauge('k8s.cronjob.active_jobs', '{job}', t, active, true)]);
  }
  for (const v of c.pvcs) {
    if (v.createdAt > t) continue;
    const phase = v.volume ? 'Bound' : 'Pending';
    add({ 'k8s.namespace.name': v.ns, 'k8s.persistentvolumeclaim.name': v.name, 'k8s.persistentvolumeclaim.uid': v.uid, 'k8s.storageclass.name': v.storageClass }, [
      gauge('k8s.persistentvolumeclaim.status.phase', '1', t, (['Pending', 'Bound', 'Lost'] as const).map((s) => ({ v: s === phase ? 1 : 0, a: { 'k8s.persistentvolumeclaim.status.phase': s } })), true),
    ]);
  }
  return { resourceMetrics };
}

// ---------------------------------------------------------------- Datadog series

interface Series {
  metric: string;
  type: 3;
  points: Array<{ timestamp: number; value: number }>;
  tags: string[];
  resources?: Array<{ type: 'host'; name: string }>;
}

function series(metric: string, t: number, value: number, tags: Record<string, string | null | undefined>, host: string | null): Series {
  const s: Series = {
    metric,
    type: 3,
    points: [{ timestamp: Math.floor(t / SECOND), value }],
    tags: Object.entries(tags)
      .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== '')
      .map(([k, v]) => `${k}:${v}`),
  };
  if (host) s.resources = [{ type: 'host', name: host }];
  return s;
}

function ddPodTags(c: SimCluster, p: SimPod): Record<string, string | null> {
  const w = p.workload;
  const labels = podLabels(c, p);
  return {
    kube_cluster_name: c.name,
    kube_namespace: p.ns,
    pod_name: p.name,
    kube_ownerref_kind: p.ownerKind.toLowerCase(),
    kube_ownerref_name: p.ownerName,
    kube_deployment: w?.kind === 'Deployment' ? w.name : null,
    kube_replica_set: w?.kind === 'Deployment' ? p.ownerName : null,
    kube_stateful_set: w?.kind === 'StatefulSet' ? w.name : null,
    kube_daemon_set: w?.kind === 'DaemonSet' ? w.name : null,
    kube_job: p.job?.name ?? null,
    kube_cronjob: p.job?.cron?.name ?? null,
    kube_app_name: labels['app.kubernetes.io/name'] ?? null,
    env: labels['tags.datadoghq.com/env'] ?? null,
    service: labels['tags.datadoghq.com/service'] ?? null,
    version: labels['tags.datadoghq.com/version'] ?? null,
  };
}

function ddContainerTags(c: SimCluster, p: SimPod, cs: CState): Record<string, string | null> {
  return {
    ...ddPodTags(c, p),
    kube_container_name: p.container,
    container_name: p.container,
    container_id: cs.state === 'running' || cs.last ? containerId(c, p, cs.restarts) : null,
    image_name: repoOf(p.image),
    short_image: repoOf(p.image).split('/').pop() ?? null,
    image_tag: p.tag,
  };
}

/** The Datadog Agent's kubelet check on every node (host = node). */
function ddKubelet(c: SimCluster, t: number): Series[] {
  const out: Series[] = [];
  const usages = podUsages(c, t);
  const f = c.flavorSpec;
  for (const n of nodesAt(c, t)) {
    const node = { kube_cluster_name: c.name, kube_node: n.name };
    const u = nodeUsage(c, n, usages, t);
    out.push(
      series('kubernetes.cpu.capacity', t, f.cpu, node, n.name),
      series('kubernetes.memory.capacity', t, f.memKi * 1024, node, n.name),
      series('kubernetes.cpu.usage.total', t, u.cpu * 1e9, node, n.name),
      series('kubernetes.memory.usage', t, (u.mem + 600) * MIB, node, n.name),
    );
  }
  for (const u of usages) {
    const p = u.p;
    const host = p.node!;
    const tags = ddContainerTags(c, p, u.cs);
    out.push(
      series('kubernetes.cpu.requests', t, p.spec.cpu, tags, host),
      series('kubernetes.memory.requests', t, p.spec.mem * MIB, tags, host),
      series('kubernetes.containers.restarts', t, u.cs.restarts, tags, host),
      series('kubernetes.containers.running', t, u.running ? 1 : 0, tags, host),
    );
    if (p.spec.cpuLimit !== null) out.push(series('kubernetes.cpu.limits', t, p.spec.cpuLimit, tags, host));
    if (p.spec.memLimit !== null) out.push(series('kubernetes.memory.limits', t, p.spec.memLimit * MIB, tags, host));
    if (u.running) {
      out.push(
        series('kubernetes.cpu.usage.total', t, u.cpu * 1e9, tags, host),
        series('kubernetes.memory.working_set', t, u.mem * MIB, tags, host),
        series('kubernetes.memory.usage', t, u.mem * 1.15 * MIB, tags, host),
      );
    } else if (u.cs.state === 'waiting' && u.cs.reason) {
      out.push(series('kubernetes.containers.state.waiting', t, 1, { ...tags, reason: u.cs.reason.toLowerCase() }, host));
    }
    if (u.cs.last) out.push(series('kubernetes.containers.last_state.terminated', t, 1, { ...tags, reason: u.cs.last.reason.toLowerCase() }, host));
  }
  return out;
}

/** The Cluster Agent's kubernetes_state_core check. */
function ddKsm(c: SimCluster, t: number): Series[] {
  const out: Series[] = [];
  const f = c.flavorSpec;
  const base = { kube_cluster_name: c.name };
  for (const n of nodesAt(c, t)) {
    const tags = {
      ...base,
      node: n.name,
      kube_zone: n.zone,
      kube_region: c.region,
      kube_instance_type: f.instanceType,
      kubelet_version: f.kubelet,
      container_runtime_version: f.runtime,
      os_image: f.osImage,
      kernel_version: f.kernel,
    };
    const ready = t >= n.readyAt;
    out.push(
      series('kubernetes_state.node.status', t, 1, { ...tags, status: t >= n.cordonAt ? 'unschedulable' : 'schedulable' }, n.name),
      series('kubernetes_state.node.by_condition', t, 1, { ...tags, condition: 'Ready', status: ready ? 'true' : 'false' }, n.name),
      series('kubernetes_state.node.by_condition', t, 1, { ...tags, condition: 'MemoryPressure', status: 'false' }, n.name),
      series('kubernetes_state.node.by_condition', t, 1, { ...tags, condition: 'DiskPressure', status: 'false' }, n.name),
      series('kubernetes_state.node.by_condition', t, 1, { ...tags, condition: 'PIDPressure', status: 'false' }, n.name),
      series('kubernetes_state.node.cpu_allocatable', t, f.allocCpu, tags, n.name),
      series('kubernetes_state.node.memory_allocatable', t, f.allocMemKi * 1024, tags, n.name),
      series('kubernetes_state.node.pods_allocatable', t, f.maxPods, tags, n.name),
      series('kubernetes_state.node.cpu_capacity', t, f.cpu, tags, n.name),
      series('kubernetes_state.node.memory_capacity', t, f.memKi * 1024, tags, n.name),
      series('kubernetes_state.node.age', t, Math.round((t - n.createdAt) / SECOND), tags, n.name),
    );
  }
  for (const p of c.pods) {
    if (!aliveAt(p, t)) continue;
    const cs = containerAt(p, t);
    const scheduled = t >= p.scheduledAt && !!p.node;
    const host = scheduled ? p.node : null;
    const tags = { ...ddPodTags(c, p), node: host };
    out.push(
      series('kubernetes_state.pod.status_phase', t, 1, { ...tags, pod_phase: cs.phase.toLowerCase() }, host),
      series('kubernetes_state.pod.ready', t, 1, { ...tags, condition: cs.ready && t < p.terminatingAt ? 'true' : 'false' }, host),
      series('kubernetes_state.pod.age', t, Math.round((t - p.createdAt) / SECOND), tags, host),
    );
    if (!scheduled) out.push(series('kubernetes_state.pod.unschedulable', t, 1, tags, null));
    const ctags = { ...ddContainerTags(c, p, cs), node: host };
    out.push(series('kubernetes_state.container.cpu_requested', t, p.spec.cpu, ctags, host), series('kubernetes_state.container.memory_requested', t, p.spec.mem * MIB, ctags, host));
    if (p.spec.cpuLimit !== null) out.push(series('kubernetes_state.container.cpu_limit', t, p.spec.cpuLimit, ctags, host));
    if (p.spec.memLimit !== null) out.push(series('kubernetes_state.container.memory_limit', t, p.spec.memLimit * MIB, ctags, host));
    if (!cs.state) continue;
    out.push(
      series('kubernetes_state.container.restarts', t, cs.restarts, ctags, host),
      series('kubernetes_state.container.ready', t, cs.ready && t < p.terminatingAt ? 1 : 0, ctags, host),
      series('kubernetes_state.container.running', t, cs.state === 'running' ? 1 : 0, ctags, host),
    );
    if (cs.state === 'waiting' && cs.reason) out.push(series('kubernetes_state.container.status_report.count.waiting', t, 1, { ...ctags, reason: cs.reason.toLowerCase() }, host));
    if (cs.state === 'terminated' && cs.reason) out.push(series('kubernetes_state.container.status_report.count.terminated', t, 1, { ...ctags, reason: cs.reason.toLowerCase() }, host));
  }
  for (const w of c.workloads) {
    if (w.createdAt > t) continue;
    const v = viewAt(c, w, t);
    const tags = { ...base, kube_namespace: w.ns };
    if (w.kind === 'Deployment') {
      const d = { ...tags, kube_deployment: w.name };
      out.push(
        series('kubernetes_state.deployment.replicas_desired', t, v.desired, d, null),
        series('kubernetes_state.deployment.replicas', t, v.live, d, null),
        series('kubernetes_state.deployment.replicas_ready', t, v.ready, d, null),
        series('kubernetes_state.deployment.replicas_available', t, v.ready, d, null),
        series('kubernetes_state.deployment.replicas_updated', t, v.updated, d, null),
        series('kubernetes_state.deployment.replicas_unavailable', t, Math.max(0, v.desired - v.ready), d, null),
      );
      for (const rs of renderReplicaSets(c, w, t)) {
        const r = { ...d, kube_replica_set: rs.metadata.name };
        out.push(series('kubernetes_state.replicaset.replicas_desired', t, rs.spec.replicas, r, null), series('kubernetes_state.replicaset.replicas_ready', t, rs.status.readyReplicas, r, null));
      }
    } else if (w.kind === 'StatefulSet') {
      const s = { ...tags, kube_stateful_set: w.name };
      out.push(
        series('kubernetes_state.statefulset.replicas_desired', t, v.desired, s, null),
        series('kubernetes_state.statefulset.replicas_current', t, v.live, s, null),
        series('kubernetes_state.statefulset.replicas_ready', t, v.ready, s, null),
        series('kubernetes_state.statefulset.replicas_updated', t, v.live, s, null),
      );
    } else {
      const s = { ...tags, kube_daemon_set: w.name };
      out.push(
        series('kubernetes_state.daemonset.desired', t, v.desired, s, null),
        series('kubernetes_state.daemonset.scheduled', t, v.live, s, null),
        series('kubernetes_state.daemonset.ready', t, v.ready, s, null),
        series('kubernetes_state.daemonset.daemons_unavailable', t, Math.max(0, v.desired - v.ready), s, null),
        series('kubernetes_state.daemonset.misscheduled', t, 0, s, null),
      );
    }
    if (w.hpa) {
      const h = { ...tags, horizontalpodautoscaler: w.hpa.name, kube_hpa: w.hpa.name };
      out.push(
        series('kubernetes_state.hpa.min_replicas', t, w.hpa.min, h, null),
        series('kubernetes_state.hpa.max_replicas', t, w.hpa.max, h, null),
        series('kubernetes_state.hpa.current_replicas', t, v.desired, h, null),
        series('kubernetes_state.hpa.desired_replicas', t, v.desired, h, null),
      );
    }
  }
  for (const j of c.jobs) {
    if (j.createdAt > t || t >= j.deletedAt) continue;
    const s = renderJob(c, j, t).status;
    const tags = { ...base, kube_namespace: j.ns, kube_job: j.name, kube_cronjob: j.cron?.name ?? null };
    out.push(series('kubernetes_state.job.failed', t, s.failed ?? 0, tags, null), series('kubernetes_state.job.succeeded', t, s.succeeded ?? 0, tags, null));
    if (t >= j.finishedAt) out.push(series(`kubernetes_state.job.completion.${j.mode === 'job-ok' ? 'succeeded' : 'failed'}`, t, 1, tags, null));
  }
  for (const cron of c.crons) {
    if (cron.createdAt > t) continue;
    const tags = { ...base, kube_namespace: cron.ns, kube_cronjob: cron.name };
    const last = [...cron.jobs].reverse().find((j) => j.createdAt <= t);
    const ok = [...cron.jobs].reverse().find((j) => j.mode === 'job-ok' && j.finishedAt <= t);
    out.push(series('kubernetes_state.cronjob.spec_suspend', t, 0, tags, null));
    if (last) out.push(series('kubernetes_state.cronjob.duration_since_last_schedule', t, Math.round((t - last.createdAt) / SECOND), tags, null));
    if (ok) out.push(series('kubernetes_state.cronjob.duration_since_last_successful', t, Math.round((t - ok.finishedAt) / SECOND), tags, null));
  }
  for (const v of c.pvcs) {
    if (v.createdAt > t) continue;
    out.push(series('kubernetes_state.persistentvolumeclaim.status', t, 1, { ...base, kube_namespace: v.ns, persistentvolumeclaim: v.name, storageclass: v.storageClass, phase: v.volume ? 'bound' : 'pending' }, null));
  }
  return out;
}

// ---------------------------------------------------------------- traces

/** Logs and spans are rendered in buckets: bucket t covers [t - BUCKET, t). */
const BUCKET = 15 * SECOND;

type Sev = 'INFO' | 'WARN' | 'ERROR';
const SEVERITY: Record<Sev, number> = { INFO: 9, WARN: 13, ERROR: 17 };

interface SimSpan {
  pod: SimPod;
  scope: { name: string; version: string };
  traceId: string;
  spanId: string;
  parent: string | null;
  name: string;
  /** 2: server, 3: client */
  kind: 2 | 3;
  start: number;
  end: number;
  /** The status message of a failed span. */
  error: string | null;
  attrs: Attr;
  exception?: { type: string; message: string };
  /** What the service logs when it finishes the span. */
  log?: { sev: Sev; msg: string };
}

const SDKS: Record<string, { lang: string; version: string; scope: string; scopeVersion: string }> = {
  storefront: { lang: 'nodejs', version: '1.30.1', scope: '@opentelemetry/instrumentation-http', scopeVersion: '0.57.2' },
  cart: { lang: 'go', version: '1.34.0', scope: 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', scopeVersion: '0.59.0' },
  checkout: { lang: 'go', version: '1.34.0', scope: 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', scopeVersion: '0.59.0' },
  'payments-api': { lang: 'go', version: '1.34.0', scope: 'go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp', scopeVersion: '0.59.0' },
  'fraud-scorer': { lang: 'python', version: '1.29.0', scope: 'opentelemetry.instrumentation.flask', scopeVersion: '0.50b0' },
};
const REDIS_SCOPE = { name: 'github.com/redis/go-redis/extra/redisotel', version: 'v9.7.0' };
const scopeOf = (app: string) => ({ name: SDKS[app]?.scope ?? 'opsvorn-sim', version: SDKS[app]?.scopeVersion ?? '0.0.0' });

/** How many checkout and cart requests each bucket samples. */
const FLOWS: Record<string, { checkout: number; cart: number }> = { prod: { checkout: 2, cart: 3 }, staging: { checkout: 1, cart: 1 } };

const workloadNamed = (c: SimCluster, name: string) => c.workloads.find((w) => w.name === name);

function readyPod(c: SimCluster, name: string, t: number, r: () => number): SimPod | null {
  const ready = workloadNamed(c, name)?.pods.filter((p) => readyAt(p, t)) ?? [];
  return ready.length ? ready[Math.floor(r() * ready.length)]! : null;
}

const svcHost = (ns: string, name: string) => `${name}.${ns}.svc.cluster.local`;

/** A checkout: storefront → checkout → payments-api → fraud-scorer (refused while fraud-scorer has no ready pod). */
function checkoutFlow(c: SimCluster, s: number, k: number): SimSpan[] {
  const r = rng(c.name, 'checkout', s, k);
  const front = readyPod(c, 'storefront', s, r);
  const co = readyPod(c, 'checkout', s, r);
  const pay = readyPod(c, 'payments-api', s, r);
  if (!front || !co || !pay) return [];
  const fraudW = workloadNamed(c, 'fraud-scorer');
  const fraud = readyPod(c, 'fraud-scorer', s, r);
  const ok = !!fraud;
  const traceId = hex(32, c.name, 'trace', s, k);
  const id = (n: string) => hex(16, c.name, 'span', s, k, n);
  const order = `ord_${token(12, c.name, 'order', s, k)}`;
  const amount = (8 + r() * 240).toFixed(2);
  const fraudUrl = `http://${svcHost('payments', 'fraud-scorer')}:${fraudW?.spec.port ?? 8080}/score`;
  const fraudIp = c.services.find((x) => x.ns === 'payments' && x.name === 'fraud-scorer')?.ip ?? '10.0.0.1';
  const refused = `dial tcp ${fraudIp}:${fraudW?.spec.port ?? 8080}: connect: connection refused`;
  const t0 = s;
  const t1 = t0 + 1 + r() * 3;
  const t2 = t1 + 0.4;
  const t3 = t2 + 4 + r() * 10;
  const t4 = t3 + 0.4;
  const t5 = t4 + 2 + r() * 4;
  const t6 = t5 + 0.5;
  const fraudEnd = t6 + 8 + r() * 20;
  const payClientEnd = ok ? fraudEnd + 0.5 : t5 + 0.6 + r() * 1.5;
  const payEnd = payClientEnd + (ok ? 3 + r() * 8 : 0.5);
  const coClientEnd = payEnd + 0.4;
  const coEnd = coClientEnd + 2 + r() * 6;
  const frontClientEnd = coEnd + 0.4;
  const frontEnd = frontClientEnd + 1 + r() * 4;
  const span = (pod: SimPod, app: string, o: Omit<SimSpan, 'pod' | 'scope' | 'traceId'>): SimSpan => ({ pod, scope: scopeOf(app), traceId, ...o });
  const spans: SimSpan[] = [
    span(front, 'storefront', {
      spanId: id('front'),
      parent: null,
      name: 'POST /checkout',
      kind: 2,
      start: t0,
      end: frontEnd,
      error: ok ? null : 'HTTP 502',
      attrs: { 'http.request.method': 'POST', 'http.route': '/checkout', 'url.path': '/checkout', 'url.scheme': 'https', 'server.address': 'shop.acme.example', 'http.response.status_code': ok ? 200 : 502 },
      log: { sev: ok ? 'INFO' : 'ERROR', msg: `POST /checkout ${ok ? 200 : 502} ${Math.round(frontEnd - t0)}ms` },
    }),
    span(front, 'storefront', {
      spanId: id('front-client'),
      parent: id('front'),
      name: 'POST',
      kind: 3,
      start: t1,
      end: frontClientEnd,
      error: ok ? null : 'HTTP 502',
      attrs: { 'http.request.method': 'POST', 'url.full': `http://${svcHost('shop', 'checkout')}/api/orders`, 'server.address': svcHost('shop', 'checkout'), 'server.port': 80, 'http.response.status_code': ok ? 201 : 502 },
    }),
    span(co, 'checkout', {
      spanId: id('checkout'),
      parent: id('front-client'),
      name: 'POST /api/orders',
      kind: 2,
      start: t2,
      end: coEnd,
      error: ok ? null : 'payment failed: payments-api returned 503 Service Unavailable',
      attrs: { 'http.request.method': 'POST', 'http.route': '/api/orders', 'url.path': '/api/orders', 'url.scheme': 'http', 'http.response.status_code': ok ? 201 : 502 },
      log: ok ? { sev: 'INFO', msg: `order ${order} placed total=$${amount}` } : { sev: 'ERROR', msg: `order ${order} failed: payments-api returned 503 Service Unavailable` },
    }),
    span(co, 'checkout', {
      spanId: id('checkout-client'),
      parent: id('checkout'),
      name: 'POST',
      kind: 3,
      start: t3,
      end: coClientEnd,
      error: ok ? null : 'HTTP 503',
      attrs: { 'http.request.method': 'POST', 'url.full': `http://${svcHost('payments', 'payments-api')}/v1/charges`, 'server.address': svcHost('payments', 'payments-api'), 'server.port': 80, 'http.response.status_code': ok ? 201 : 503 },
    }),
    span(pay, 'payments-api', {
      spanId: id('payments'),
      parent: id('checkout-client'),
      name: 'POST /v1/charges',
      kind: 2,
      start: t4,
      end: payEnd,
      error: ok ? null : 'fraud check unavailable',
      attrs: { 'http.request.method': 'POST', 'http.route': '/v1/charges', 'url.path': '/v1/charges', 'url.scheme': 'http', 'http.response.status_code': ok ? 201 : 503 },
      log: ok ? { sev: 'INFO', msg: `charge ch_${token(14, c.name, 'charge', s, k)} authorized amount=${amount} currency=USD` } : { sev: 'ERROR', msg: `fraud check failed: Post "${fraudUrl}": ${refused}` },
    }),
    span(pay, 'payments-api', {
      spanId: id('payments-client'),
      parent: id('payments'),
      name: 'POST',
      kind: 3,
      start: t5,
      end: payClientEnd,
      error: ok ? null : refused,
      attrs: ok
        ? { 'http.request.method': 'POST', 'url.full': fraudUrl, 'server.address': svcHost('payments', 'fraud-scorer'), 'server.port': 8080, 'http.response.status_code': 200 }
        : { 'http.request.method': 'POST', 'url.full': fraudUrl, 'server.address': svcHost('payments', 'fraud-scorer'), 'server.port': 8080, 'network.peer.address': fraudIp, 'error.type': '*net.OpError' },
      exception: ok ? undefined : { type: '*net.OpError', message: refused },
    }),
  ];
  if (fraud) {
    spans.push(
      span(fraud, 'fraud-scorer', {
        spanId: id('fraud'),
        parent: id('payments-client'),
        name: 'POST /score',
        kind: 2,
        start: t6,
        end: fraudEnd,
        error: null,
        attrs: { 'http.request.method': 'POST', 'http.route': '/score', 'url.path': '/score', 'url.scheme': 'http', 'http.response.status_code': 200 },
        log: { sev: 'INFO', msg: `scored ${order} risk=${(r() * 0.3).toFixed(3)} model=gbm-2026-11` },
      }),
    );
  }
  return spans;
}

/** A cart view: storefront → cart → Redis. */
function cartFlow(c: SimCluster, s: number, k: number): SimSpan[] {
  const r = rng(c.name, 'cart', s, k);
  const front = readyPod(c, 'storefront', s, r);
  const cart = readyPod(c, 'cart', s, r);
  if (!front || !cart) return [];
  const traceId = hex(32, c.name, 'trace-cart', s, k);
  const id = (n: string) => hex(16, c.name, 'span-cart', s, k, n);
  const cartId = token(8, c.name, 'cart-id', s, k);
  const items = 1 + Math.floor(r() * 6);
  const t1 = s + 0.8 + r() * 2;
  const t2 = t1 + 0.4;
  const t3 = t2 + 0.3 + r();
  const redisEnd = t3 + 0.3 + r() * 1.2;
  const cartEnd = redisEnd + 0.5 + r() * 2;
  const frontClientEnd = cartEnd + 0.4;
  const frontEnd = frontClientEnd + 2 + r() * 8;
  const path = `/api/cart/${cartId}`;
  return [
    {
      pod: front,
      scope: scopeOf('storefront'),
      traceId,
      spanId: id('front'),
      parent: null,
      name: 'GET /cart',
      kind: 2,
      start: s,
      end: frontEnd,
      error: null,
      attrs: { 'http.request.method': 'GET', 'http.route': '/cart', 'url.path': '/cart', 'url.scheme': 'https', 'server.address': 'shop.acme.example', 'http.response.status_code': 200 },
      log: { sev: 'INFO', msg: `GET /cart 200 ${Math.round(frontEnd - s)}ms` },
    },
    {
      pod: front,
      scope: scopeOf('storefront'),
      traceId,
      spanId: id('front-client'),
      parent: id('front'),
      name: 'GET',
      kind: 3,
      start: t1,
      end: frontClientEnd,
      error: null,
      attrs: { 'http.request.method': 'GET', 'url.full': `http://${svcHost('shop', 'cart')}${path}`, 'server.address': svcHost('shop', 'cart'), 'server.port': 80, 'http.response.status_code': 200 },
    },
    {
      pod: cart,
      scope: scopeOf('cart'),
      traceId,
      spanId: id('cart'),
      parent: id('front-client'),
      name: 'GET /api/cart/{id}',
      kind: 2,
      start: t2,
      end: cartEnd,
      error: null,
      attrs: { 'http.request.method': 'GET', 'http.route': '/api/cart/{id}', 'url.path': path, 'url.scheme': 'http', 'http.response.status_code': 200 },
      log: { sev: 'INFO', msg: `loaded cart ${cartId} (${items} items) in ${(cartEnd - t2).toFixed(1)}ms` },
    },
    {
      pod: cart,
      scope: REDIS_SCOPE,
      traceId,
      spanId: id('redis'),
      parent: id('cart'),
      name: 'HGETALL',
      kind: 3,
      start: t3,
      end: redisEnd,
      error: null,
      attrs: { 'db.system.name': 'redis', 'db.operation.name': 'HGETALL', 'db.query.text': `HGETALL cart:${cartId}`, 'db.namespace': '0', 'server.address': svcHost('shop', 'redis'), 'server.port': 6379 },
    },
  ];
}

/** The sampled requests of one bucket. */
function flowsAt(c: SimCluster, t: number): SimSpan[] {
  const f = FLOWS[c.env];
  if (!f || !c.objects) return [];
  const out: SimSpan[] = [];
  for (let k = 0; k < f.checkout; k++) out.push(...checkoutFlow(c, t - BUCKET + rand(c.name, 'checkout-at', t, k) * 12 * SECOND, k));
  for (let k = 0; k < f.cart; k++) out.push(...cartFlow(c, t - BUCKET + rand(c.name, 'cart-at', t, k) * 12 * SECOND, k));
  return out;
}

/** Resource attributes of an instrumented app (its SDK, then the node collector's k8s_attributes and resource detection). */
function appResource(c: SimCluster, p: SimPod): Attr {
  const n = nodeOf(c, p.node)!;
  const sdk = SDKS[p.workload?.app ?? ''];
  return {
    ...nodeResource(c, n),
    ...podAttrs(c, p),
    'k8s.container.name': p.container,
    ...serviceAttrs(c, p),
    'telemetry.sdk.name': 'opentelemetry',
    'telemetry.sdk.language': sdk?.lang ?? null,
    'telemetry.sdk.version': sdk?.version ?? null,
  };
}

/** OTLP/JSON spans from the instrumented services in (from, to]. */
function traces(c: SimCluster, from: number, to: number): Json {
  const byPod = new Map<string, { pod: SimPod; scopes: Map<string, { scope: Json; spans: Json[] }> }>();
  for (const t of grid(from, to, BUCKET)) {
    for (const s of flowsAt(c, t)) {
      let g = byPod.get(s.pod.uid);
      if (!g) byPod.set(s.pod.uid, (g = { pod: s.pod, scopes: new Map() }));
      let sc = g.scopes.get(s.scope.name);
      if (!sc) g.scopes.set(s.scope.name, (sc = { scope: s.scope, spans: [] }));
      sc.spans.push({
        traceId: s.traceId,
        spanId: s.spanId,
        ...(s.parent ? { parentSpanId: s.parent } : {}),
        name: s.name,
        kind: s.kind,
        startTimeUnixNano: nanos(s.start),
        endTimeUnixNano: nanos(s.end),
        attributes: attrs(s.attrs),
        ...(s.exception
          ? { events: [{ name: 'exception', timeUnixNano: nanos(s.end), attributes: attrs({ 'exception.type': s.exception.type, 'exception.message': s.exception.message }) }] }
          : {}),
        status: s.error ? { code: 2, message: s.error } : { code: 0 },
      });
    }
  }
  return {
    resourceSpans: [...byPod.values()].map((g) => ({
      resource: { attributes: attrs(appResource(c, g.pod)) },
      scopeSpans: [...g.scopes.values()],
    })),
  };
}

// ---------------------------------------------------------------- container logs

interface LogLine {
  p: SimPod;
  at: number;
  sev: Sev;
  msg: string;
  stderr?: boolean;
  traceId?: string;
  spanId?: string;
}

const QUERIES = ['running shoes', 'rain jacket', 'espresso machine', 'usb-c cable', 'desk lamp', 'yoga mat', 'headphones', 'backpack'];
const between = (r: () => number, lo: number, hi: number) => Math.round(lo + r() * (hi - lo));
const appNamespace = (p: SimPod) => !p.system && p.ns !== 'kube-system' && p.ns !== 'opsvorn';

/** One line of an app's steady chatter. */
function chatter(c: SimCluster, u: PodUsage, r: () => number): [Sev, string] | null {
  const p = u.p;
  const limit = p.spec.memLimit;
  switch (p.workload?.app ?? p.job?.cron?.name ?? p.job?.name) {
    case 'search':
      if (limit && u.mem > 0.9 * limit && r() < 0.3) return ['WARN', `GC overhead: ${between(r, 18, 35)}% of the last 60s spent in garbage collection (heap ${Math.round(u.mem)} MiB of ${limit} MiB)`];
      return ['INFO', `query="${QUERIES[Math.floor(r() * QUERIES.length)]}" hits=${between(r, 0, 480)} took=${between(r, 4, 60)}ms`];
    case 'recommendations':
      return ['INFO', `served ${between(r, 4, 12)} recommendations for user ${between(r, 10_000, 99_999)} model=two-tower-v12`];
    case 'feature-flags':
      return r() < 0.5 ? ['INFO', `refreshed ${between(r, 140, 152)} flags from the config store (etag ${hex(8, p.uid, r())})`] : null;
    case 'inventory':
      return ['INFO', `reserved SKU-${between(r, 1000, 9999)} qty=${between(r, 1, 4)} remaining=${between(r, 0, 900)}`];
    case 'order-worker':
      if (limit && u.mem > 0.85 * limit) return ['WARN', `heap ${Math.round(u.mem)} MiB of ${limit} MiB in use; ${between(r, 800, 4000)} messages buffered`];
      return ['INFO', `processed order ord_${token(12, p.uid, r())} in ${between(r, 30, 400)}ms`];
    case 'notifications':
      return ['INFO', `sent order_confirmation email to customer ${between(r, 10_000, 99_999)} via smtp-relay (${between(r, 40, 300)}ms)`];
    case 'redis':
      return r() < 0.12 ? ['INFO', `1:M * ${between(r, 10, 300)} changes in 60 seconds. Saving...`] : null;
    case 'ledger-db':
      return r() < 0.1 ? ['INFO', `LOG:  checkpoint complete: wrote ${between(r, 40, 900)} buffers (${(r() * 3).toFixed(1)}%); write=${(r() * 30).toFixed(3)} s, sync=0.004 s`] : null;
    case 'settlement-report':
      return r() < 0.4 ? ['INFO', `aggregated ${between(r, 2000, 9000)} settlements for merchant batch ${between(r, 1, 40)}`] : null;
    default:
      return null;
  }
}

/** Lines written in [t - BUCKET, t). */
function linesAt(c: SimCluster, t: number): LogLine[] {
  const lo = t - BUCKET;
  const out: LogLine[] = [];
  for (const s of flowsAt(c, t)) if (s.log) out.push({ p: s.pod, at: s.end, sev: s.log.sev, msg: s.log.msg, traceId: s.traceId, spanId: s.spanId });
  for (const u of podUsages(c, t - SECOND)) {
    if (!u.running || !appNamespace(u.p)) continue;
    const r = rng(c.name, 'log', u.p.uid, t);
    const n = 1 + (r() < 0.5 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const line = chatter(c, u, r);
      if (line) out.push({ p: u.p, at: lo + r() * (BUCKET - SECOND), sev: line[0], msg: line[1] });
    }
  }
  for (const p of c.pods) {
    if (!appNamespace(p) || !p.node || p.startAt >= t || p.deletedAt <= lo) continue;
    const app = p.workload?.app ?? p.job?.cron?.name ?? p.job?.name ?? p.name;
    for (const s of runStarts(p, t)) {
      if (s < lo) continue;
      out.push({ p, at: s + 150, sev: 'INFO', msg: `starting ${app} ${p.tag} (pid 1) listening on :${p.spec.port}` });
      if (p.mode === 'crash') {
        out.push({ p, at: s + 900, sev: 'ERROR', msg: 'config error: required key FRAUD_MODEL_URL missing', stderr: true });
        out.push({ p, at: s + 950, sev: 'ERROR', msg: 'exiting with status 1', stderr: true });
      }
    }
    if (p.mode === 'liveness' && Number.isFinite(p.startAt)) {
      const k = Math.floor((t - SECOND - p.startAt) / LIVENESS_RUN);
      const failing = p.startAt + k * LIVENESS_RUN + LIVENESS_RUN - 20 * SECOND;
      for (const at of [failing + 2 * SECOND, failing + 12 * SECOND]) {
        if (at >= lo && at < t) out.push({ p, at, sev: 'ERROR', msg: 'GET /healthz timed out after 5s: smtp connection pool exhausted (0/20 available)', stderr: true });
      }
    }
    if (p.job && Number.isFinite(p.endAt) && p.endAt - SECOND >= lo && p.endAt - SECOND < t) {
      const day = new Date(p.job.createdAt - DAY).toISOString().slice(0, 10);
      out.push(
        p.mode === 'job-ok'
          ? { p, at: p.endAt - SECOND, sev: 'INFO', msg: `uploaded s3://acme-settlements/reports/${day}.csv (${between(rng(p.uid), 300, 900)} KiB)` }
          : {
              p,
              at: p.endAt - SECOND,
              sev: 'ERROR',
              msg: `upload failed: operation error S3: PutObject, https response error StatusCode: 403, RequestID: ${hex(16, p.uid).toUpperCase()}, api error AccessDenied: Access Denied`,
              stderr: true,
            },
      );
    }
  }
  return out.filter((l) => l.at >= lo && l.at < t && aliveAt(l.p, l.at));
}

/** OTLP/JSON container logs (the node collector's filelog receiver) in (from, to]. */
function logs(c: SimCluster, from: number, to: number): Json {
  if (!c.objects) return { resourceLogs: [] };
  const groups = new Map<string, { attrs: Attr; records: Json[] }>();
  for (const t of grid(from, to, BUCKET)) {
    for (const l of linesAt(c, t).sort((a, b) => a.at - b.at)) {
      const cs = containerAt(l.p, l.at);
      const key = `${l.p.uid}/${cs.restarts}`;
      let g = groups.get(key);
      if (!g) {
        const n = nodeOf(c, l.p.node)!;
        const a: Attr = {
          ...nodeResource(c, n),
          ...podAttrs(c, l.p),
          'k8s.container.name': l.p.container,
          'k8s.container.restart_count': String(cs.restarts),
          'container.id': containerId(c, l.p, cs.restarts),
          'container.image.name': repoOf(l.p.image),
          'container.image.tag': l.p.tag,
          ...serviceAttrs(c, l.p),
        };
        groups.set(key, (g = { attrs: a, records: [] }));
      }
      g.records.push({
        timeUnixNano: nanos(l.at),
        observedTimeUnixNano: nanos(l.at + 180),
        severityNumber: SEVERITY[l.sev],
        severityText: l.sev,
        body: { stringValue: l.msg },
        attributes: attrs({ 'log.iostream': l.stderr ? 'stderr' : 'stdout', 'log.file.path': `/var/log/pods/${l.p.ns}_${l.p.name}_${l.p.uid}/${l.p.container}/${cs.restarts}.log`, logtag: 'F' }),
        ...(l.traceId ? { traceId: l.traceId, spanId: l.spanId } : {}),
      });
    }
  }
  return { resourceLogs: [...groups.values()].map((g) => ({ resource: { attributes: attrs(g.attrs) }, scopeLogs: [{ scope: {}, logRecords: g.records }] })) };
}

// ---------------------------------------------------------------- k8sobjects payloads

function anyValue(v: unknown): Json {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(anyValue) } };
  if (v && typeof v === 'object') return { kvlistValue: { values: Object.entries(v).filter(([, x]) => x !== undefined).map(([key, x]) => ({ key, value: anyValue(x) })) } };
  return {};
}

/**
 * The k8sobjects receiver's output as the cluster collector exports it: pulled objects (with their
 * k8s.resource.name) and watched events ({type, object}).
 */
function k8sObjectsOtlp(c: SimCluster, records: Array<ObjectRecord | WatchRecord>, now: number): Json {
  return {
    resourceLogs: [
      {
        resource: { attributes: attrs({ 'k8s.cluster.name': c.name }) },
        scopeLogs: [
          {
            scope: { name: `${RECEIVERS}/k8sobjectsreceiver`, version: COLLECTOR_VERSION },
            logRecords: records.map((r) => ({
              observedTimeUnixNano: nanos('at' in r ? r.at : now),
              body: anyValue(r.body),
              attributes: attrs({ 'k8s.resource.name': 'resource' in r ? r.resource : 'events' }),
            })),
          },
        ],
      },
    ],
  };
}

// ---------------------------------------------------------------- the clusters

const SYSTEM_NAMESPACES = new Set(['default', 'kube-system', 'kube-public', 'kube-node-lease']);

/** Selector labels of the chart's collectors (deploy/helm/opsvorn-k8s). */
const collectorLabels = (component: string): Record<string, string> => ({
  'app.kubernetes.io/name': 'opsvorn-k8s',
  'app.kubernetes.io/instance': 'opsvorn-k8s',
  'app.kubernetes.io/component': component,
});

/** Infrastructure: no APM service, no Service of its own. */
function sys(c: SimCluster, d: Omit<WorkloadDef, 'team'> & { team?: string }): Workload {
  return addWorkload(c, { team: 'platform', system: true, service: null, svc: false, ...d });
}

function addIngress(c: SimCluster, o: Omit<IngressDef, 'uid'>): void {
  c.ingresses.push({ ...o, uid: uuid(c.name, 'ingress', o.ns, o.name) });
}

/** The Services every cluster starts with: the API server and cluster DNS. */
function coreServices(c: SimCluster, apiIp: string, dnsIp: string): void {
  addService(c, { ns: 'default', name: 'kubernetes', createdAt: c.createdAt, ip: apiIp, ports: [{ name: 'https', port: 443, targetPort: 443, protocol: 'TCP' }], selector: null });
  addService(c, {
    ns: 'kube-system',
    name: 'kube-dns',
    createdAt: c.createdAt + 2 * MINUTE,
    ip: dnsIp,
    ports: [
      { name: 'dns', port: 53, targetPort: 53, protocol: 'UDP' },
      { name: 'dns-tcp', port: 53, targetPort: 53, protocol: 'TCP' },
      { name: 'metrics', port: 9153, targetPort: 9153, protocol: 'TCP' },
    ],
    selector: { 'k8s-app': 'kube-dns' },
  });
}

/** The add-ons of an EKS cluster: CoreDNS, the VPC CNI and kube-proxy. */
function eksAddons(c: SimCluster, v: { coredns: string; cni: string; proxy: string }): void {
  const ecr = `602401143452.dkr.ecr.${c.region}.amazonaws.com`;
  sys(c, {
    ns: 'kube-system',
    name: 'coredns',
    repo: `${ecr}/eks/coredns`,
    version: v.coredns,
    replicas: 2,
    cpu: 0.1,
    mem: 70,
    memLimit: 170,
    port: 53,
    priorityClass: 'system-cluster-critical',
    labels: { 'k8s-app': 'kube-dns', 'eks.amazonaws.com/component': 'coredns' },
  });
  sys(c, { kind: 'DaemonSet', ns: 'kube-system', name: 'aws-node', repo: `${ecr}/amazon-k8s-cni`, version: v.cni, cpu: 0.025, mem: 64, memLimit: 256, port: 61678, hostNetwork: true, priorityClass: 'system-node-critical' });
  sys(c, { kind: 'DaemonSet', ns: 'kube-system', name: 'kube-proxy', repo: `${ecr}/eks/kube-proxy`, version: v.proxy, cpu: 0.1, mem: 64, memLimit: 256, port: 10249, hostNetwork: true, priorityClass: 'system-node-critical' });
}

function metricsServer(c: SimCluster, repo: string, version: string, replicas: number): void {
  const w = sys(c, { ns: 'kube-system', name: 'metrics-server', repo, version, replicas, cpu: 0.1, mem: 200, memLimit: 400, port: 10250, priorityClass: 'system-cluster-critical' });
  addService(c, { ns: 'kube-system', name: 'metrics-server', createdAt: w.createdAt, ip: serviceIp(c, 'kube-system', 'metrics-server'), ports: [{ name: 'https', port: 443, targetPort: 10250, protocol: 'TCP' }], selector: selectorOf(w) });
}

/** The chart's node and cluster collectors in the opsvorn namespace. */
function addCollectors(c: SimCluster, createdAt: number): void {
  const base = { ns: 'opsvorn', repo: 'otel/opentelemetry-collector-contrib', version: COLLECTOR_VERSION, container: 'otel-collector', createdAt, cpu: 0.1, cpuLimit: 1, mem: 256 };
  sys(c, { ...base, kind: 'DaemonSet', name: 'opsvorn-k8s-node', memLimit: 1024, port: 4318, labels: collectorLabels('node-collector') });
  sys(c, { ...base, name: 'opsvorn-k8s-cluster', replicas: 1, memLimit: 2048, port: 13133, labels: collectorLabels('cluster-collector') });
  addService(c, {
    ns: 'opsvorn',
    name: 'opsvorn-k8s-node',
    createdAt,
    ip: serviceIp(c, 'opsvorn', 'opsvorn-k8s-node'),
    ports: [
      { name: 'otlp-grpc', port: 4317, targetPort: 4317, protocol: 'TCP' },
      { name: 'otlp-http', port: 4318, targetPort: 4318, protocol: 'TCP' },
    ],
    selector: collectorLabels('node-collector'),
    internalTrafficPolicy: 'Local',
  });
}

type AppDef = Omit<WorkloadDef, 'repo'> & { repo?: string };

/** Every node of these clusters came from a node group upgrade a little over five days ago. */
const nodesBorn = (start: number) => start - 5 * DAY - 3 * HOUR - 10 * MINUTE;

const ec2Name = (ip: string, suffix: string) => `ip-${ip.split('.').join('-')}.${suffix}`;

function buildProd(S: number): SimCluster {
  const ago = (m: number) => S - m * MINUTE;
  const c = newCluster({ name: 'prod-use1', flavor: 'eks', env: 'prod', region: 'us-east-1', objects: true }, S, { createdAt: S - 400 * DAY, serviceNet: '172.20', accountId: '418273645091', project: '' });
  addNamespaces(c, ['default', 'kube-system', 'kube-public', 'kube-node-lease', 'opsvorn', 'shop', 'payments', 'orders', 'ml'], { opsvorn: { 'pod-security.kubernetes.io/enforce': 'privileged' } });
  const node = (ip: string, zone: string, podNet: string, o: { createdAt?: number; readyAt?: number; cordonAt?: number; drainAt?: number; pool?: string; dedicated?: string } = {}) =>
    addNode(c, { name: ec2Name(ip, 'ec2.internal'), zone, ip, podNet, createdAt: nodesBorn(S), pool: 'general', ...o });
  node('10.0.1.42', 'us-east-1a', '10.0.7');
  node('10.0.1.188', 'us-east-1a', '10.0.12');
  node('10.0.34.63', 'us-east-1b', '10.0.41');
  node('10.0.34.140', 'us-east-1b', '10.0.47');
  // The risk team's dedicated node: cordoned and drained 25 minutes ago, never uncordoned.
  const risk = node('10.0.66.17', 'us-east-1c', '10.0.71', { pool: 'risk', dedicated: 'risk', cordonAt: ago(25), drainAt: ago(24) });
  // Added by the cluster autoscaler for storefront's scale-up.
  const added = node('10.0.66.201', 'us-east-1c', '10.0.78', { createdAt: ago(53), readyAt: ago(52) });

  coreServices(c, '172.20.0.1', '172.20.0.10');
  eksAddons(c, { coredns: 'v1.11.3-eksbuild.2', cni: 'v1.19.0-eksbuild.1', proxy: 'v1.31.3-minimal-eksbuild.2' });
  const ebs = { ns: 'kube-system', repo: '602401143452.dkr.ecr.us-east-1.amazonaws.com/eks/aws-ebs-csi-driver', version: 'v1.37.0', port: 9808 };
  sys(c, { ...ebs, kind: 'DaemonSet', name: 'ebs-csi-node', cpu: 0.03, mem: 64, memLimit: 256, priorityClass: 'system-node-critical', labels: { app: 'ebs-csi-node', 'app.kubernetes.io/name': 'aws-ebs-csi-driver' } });
  sys(c, { ...ebs, name: 'ebs-csi-controller', replicas: 2, cpu: 0.06, mem: 120, memLimit: 512, priorityClass: 'system-cluster-critical', labels: { app: 'ebs-csi-controller', 'app.kubernetes.io/name': 'aws-ebs-csi-driver' } });
  metricsServer(c, 'registry.k8s.io/metrics-server/metrics-server', 'v0.7.2', 2);
  sys(c, { ns: 'kube-system', name: 'cluster-autoscaler', repo: 'registry.k8s.io/autoscaling/cluster-autoscaler', version: 'v1.31.1', cpu: 0.1, cpuLimit: 0.1, mem: 600, memLimit: 600, port: 8085, priorityClass: 'system-cluster-critical', labels: { app: 'cluster-autoscaler' } });
  sys(c, {
    ns: 'kube-system',
    name: 'aws-load-balancer-controller',
    repo: 'public.ecr.aws/eks/aws-load-balancer-controller',
    version: 'v2.11.0',
    replicas: 2,
    cpu: 0.05,
    mem: 128,
    memLimit: 256,
    port: 9443,
    labels: { 'app.kubernetes.io/name': 'aws-load-balancer-controller', 'app.kubernetes.io/instance': 'aws-load-balancer-controller' },
  });
  addCollectors(c, S - 9 * DAY);

  const ecr = `${c.accountId}.dkr.ecr.us-east-1.amazonaws.com`;
  const app = (d: AppDef): Workload => addWorkload(c, { ...d, repo: d.repo ?? `${ecr}/${d.ns}/${d.name}` });
  const asg = `eks-general-${uuid(c.name, 'asg', 'general')}`;

  // shop
  const storefront = app({
    ns: 'shop',
    name: 'storefront',
    team: 'web',
    version: 'v4.12.0',
    port: 3000,
    cpu: 2,
    mem: 1024,
    scale: [
      [S - 6 * DAY, 4],
      [ago(58), 6],
    ],
    hpa: { min: 3, max: 6 },
    hold: (p) =>
      p.gen === 0 && p.index >= 4
        ? {
            until: ago(51.5),
            node: added.name,
            message: '0/5 nodes are available: 1 node(s) had untolerated taint {dedicated: risk}, 4 Insufficient cpu. preemption: 0/5 nodes are available: 1 Preemption is not helpful for scheduling, 4 No preemption victims found for incoming pod.',
            scaleUp: `pod triggered scale-up: [{${asg} 4->5 (max: 8)}]`,
            noScaleUp: null,
          }
        : null,
    // A traffic surge an hour ago keeps the HPA at its maximum.
    cpuAt: (_p, t, x) => (t >= ago(60) ? 0.78 + 0.17 * x : 0.3 + 0.3 * x),
  });
  app({ ns: 'shop', name: 'cart', team: 'checkout', version: 'v1.31.0', cpu: 0.25, mem: 256, replicas: 3 });
  // Continuous deployment: a new checkout build every 20 minutes.
  app({ ns: 'shop', name: 'checkout', team: 'checkout', version: 'v2.14.0', cpu: 1, mem: 512, replicas: 3, revAt: [S - 9 * DAY, ago(100), ago(47), ...every(ago(6), S + HORIZON, 20 * MINUTE)] });
  app({ ns: 'shop', name: 'search', team: 'discovery', version: 'v5.2.0', cpu: 1.5, mem: 768, memLimit: 1024, replicas: 2, memAt: (_p, _t, x) => (0.93 + 0.02 * x) * 1024 });
  app({ ns: 'shop', name: 'recommendations', team: 'discovery', version: 'v0.18.0', cpu: 0.75, mem: 1024, memLimit: null, replicas: 2 });
  // v3.3.0 was never pushed to this registry: the rollout is stuck on its first new pod.
  app({ ns: 'shop', name: 'feature-flags', team: 'platform', version: 'v3.2.0', cpu: 0.25, mem: 128, replicas: 3, revAt: [S - 20 * DAY, ago(33)], stuckRev: 1, mode: (p) => (p.rev === 1 ? 'imagepull' : 'normal') });
  const redis = app({ kind: 'StatefulSet', ns: 'shop', name: 'redis', team: 'web', repo: 'docker.io/library/redis', version: '7.4.1', cpu: 1, mem: 2048, port: 6379, headless: true, claim: { name: 'data', size: '20Gi', storageClass: 'gp3' } });
  addPvc(c, { ns: 'shop', name: 'data-redis-0', createdAt: redis.createdAt, storageClass: 'gp3', size: '20Gi', bound: true, workload: 'redis' });
  addIngress(c, {
    ns: 'shop',
    name: 'storefront',
    createdAt: storefront.createdAt + HOUR,
    className: 'alb',
    host: 'shop.acme.example',
    service: 'storefront',
    port: 80,
    tls: true,
    lb: { hostname: `k8s-shop-storefro-${hex(10, c.name, 'alb')}-${1_000_000_000 + (hash(c.name, 'alb') % 900_000_000)}.us-east-1.elb.amazonaws.com` },
    annotations: {
      'alb.ingress.kubernetes.io/scheme': 'internet-facing',
      'alb.ingress.kubernetes.io/target-type': 'ip',
      'alb.ingress.kubernetes.io/listen-ports': '[{"HTTPS":443}]',
      'alb.ingress.kubernetes.io/certificate-arn': `arn:aws:acm:us-east-1:${c.accountId}:certificate/${uuid(c.name, 'acm')}`,
    },
  });

  // payments
  app({ ns: 'payments', name: 'payments-api', team: 'payments', version: 'v3.8.0', cpu: 0.5, mem: 512, replicas: 3 });
  // Its pods only ever ran on the risk node; the replacements read the ConfigMap edited two days ago and crash.
  app({
    ns: 'payments',
    name: 'fraud-scorer',
    team: 'risk',
    version: 'v2.7.1',
    cpu: 1,
    mem: 1024,
    replicas: 2,
    serviceIP: '172.20.81.14',
    dedicated: 'risk',
    pin: (p) => (p.gen === 0 ? risk.name : null),
    mode: (p) => (p.gen >= 1 ? 'crash' : 'normal'),
  });
  const ledger = app({ kind: 'StatefulSet', ns: 'payments', name: 'ledger-db', team: 'payments', repo: 'docker.io/library/postgres', version: '16.4', container: 'postgres', cpu: 2, mem: 4096, port: 5432, headless: true, claim: { name: 'pgdata', size: '100Gi', storageClass: 'gp3' } });
  addPvc(c, { ns: 'payments', name: 'pgdata-ledger-db-0', createdAt: ledger.createdAt, storageClass: 'gp3', size: '100Gi', bound: true, workload: 'ledger-db' });
  addCron(c, { ns: 'payments', name: 'settlement-report', minute: 5, failFrom: ago(70), spec: { cpu: 0.5, cpuLimit: null, mem: 512, memLimit: 1024, port: 8080 }, repo: `${ecr}/payments/settlement-report`, tag: 'v1.8.2', team: 'payments', createdAt: S - 200 * DAY });
  addPvc(c, { ns: 'payments', name: 'ledger-export', createdAt: ago(35), storageClass: 'gp3-encrypted', size: '500Gi', bound: false });

  // orders
  app({
    ns: 'orders',
    name: 'order-worker',
    team: 'fulfillment',
    version: 'v1.9.0',
    cpu: 0.5,
    mem: 256,
    memLimit: 512,
    replicas: 3,
    svc: false,
    revAt: [S - 8 * DAY, ago(180)],
    mode: (p) => (p.rev >= 1 && p.index === 0 ? 'oom' : 'normal'),
    // v1.10.0 leaks: one replica grows until the kernel kills it.
    memAt: (p, t, x) => (p.mode === 'oom' ? 200 + 320 * Math.min(1, ((t - p.startAt) % OOM_CYCLE) / OOM_RUN) : 150 + 60 * x),
  });
  app({ ns: 'orders', name: 'notifications', team: 'fulfillment', version: 'v2.3.0', cpu: 0.25, mem: 256, replicas: 2, revAt: [S - 15 * DAY, ago(95)], mode: (p) => (p.rev >= 1 && p.index === 1 ? 'liveness' : 'normal') });
  app({ ns: 'orders', name: 'inventory', team: 'fulfillment', version: 'v4.0.2', cpu: 0.25, mem: 512, replicas: 2 });

  // ml: asks for more CPU than any node has
  addJob(c, {
    ns: 'ml',
    name: 'ml-feature-backfill',
    cron: null,
    createdAt: ago(20),
    mode: 'job-ok',
    spec: { cpu: 10, cpuLimit: null, mem: 16384, memLimit: 16384, port: 8080 },
    repo: `${ecr}/ml/feature-backfill`,
    tag: 'v0.9.0',
    container: 'backfill',
    backoffLimit: 4,
    team: 'ml-platform',
    hold: {
      until: Infinity,
      node: null,
      message: '0/6 nodes are available: 1 node(s) were unschedulable, 5 Insufficient cpu. preemption: 0/6 nodes are available: 1 Preemption is not helpful for scheduling, 5 No preemption victims found for incoming pod.',
      scaleUp: null,
      noScaleUp: "pod didn't trigger scale-up: 1 Insufficient cpu, 1 node(s) had untolerated taint {dedicated: risk}",
    },
  });
  return finalize(c);
}

function buildStaging(S: number): SimCluster {
  const ago = (m: number) => S - m * MINUTE;
  const c = newCluster({ name: 'staging-euw1', flavor: 'gke', env: 'staging', region: 'europe-west1', objects: true }, S, { createdAt: S - 250 * DAY, serviceNet: '34.118.224', accountId: '', project: 'acme-staging-4127' });
  addNamespaces(c, ['default', 'kube-system', 'kube-public', 'kube-node-lease', 'opsvorn', 'shop', 'payments'], { opsvorn: { 'pod-security.kubernetes.io/enforce': 'privileged' } });
  ['b', 'c', 'd'].forEach((z, i) => {
    const zone = `europe-west1-${z}`;
    addNode(c, { name: `gke-staging-euw1-default-pool-${hex(8, c.name, zone)}-${token(4, c.name, zone, 'vm')}`, zone, ip: `10.132.0.${2 + i}`, podNet: `10.12.${i}`, createdAt: nodesBorn(S), pool: 'default-pool' });
  });
  coreServices(c, '34.118.224.1', '34.118.224.10');
  const gke = 'gke.gcr.io';
  sys(c, { ns: 'kube-system', name: 'kube-dns', repo: `${gke}/k8s-dns-kube-dns`, version: '1.23.0-gke.9', container: 'kubedns', replicas: 2, cpu: 0.26, mem: 110, memLimit: 210, port: 10053, priorityClass: 'system-cluster-critical' });
  sys(c, { kind: 'DaemonSet', ns: 'kube-system', name: 'fluentbit-gke', repo: `${gke}/fluent-bit`, version: 'v1.8.12-gke.36', cpu: 0.05, mem: 100, memLimit: 250, port: 2020, priorityClass: 'system-node-critical' });
  sys(c, { kind: 'DaemonSet', ns: 'kube-system', name: 'gke-metrics-agent', repo: `${gke}/gke-metrics-agent`, version: '1.12.3-gke.7', cpu: 0.008, mem: 60, memLimit: 120, port: 8888, priorityClass: 'system-node-critical' });
  sys(c, { kind: 'DaemonSet', ns: 'kube-system', name: 'pdcsi-node', repo: `${gke}/gcp-compute-persistent-disk-csi-driver`, version: 'v1.15.1-gke.0', cpu: 0.01, mem: 20, memLimit: 100, port: 9808, priorityClass: 'system-node-critical' });
  metricsServer(c, `${gke}/metrics-server`, 'v0.7.1-gke.23', 1);
  sys(c, { ns: 'kube-system', name: 'event-exporter-gke', repo: `${gke}/event-exporter`, version: 'v0.4.0-gke.15', cpu: 0.01, mem: 30, memLimit: 100, port: 8080 });
  addCollectors(c, S - 16 * DAY);

  const registry = `europe-west1-docker.pkg.dev/${c.project}/apps`;
  const app = (d: AppDef): Workload => addWorkload(c, { ...d, repo: d.repo ?? `${registry}/${d.name}` });
  const front = app({ ns: 'shop', name: 'storefront', team: 'web', version: 'v4.13.0', port: 3000, cpu: 0.5, mem: 512, replicas: 2 });
  app({ ns: 'shop', name: 'cart', team: 'checkout', version: 'v1.32.0', cpu: 0.25, mem: 256 });
  app({ ns: 'shop', name: 'checkout', team: 'checkout', version: 'v2.17.0', cpu: 0.25, mem: 256, replicas: 2, revAt: [S - 3 * DAY, ago(40)] });
  app({ ns: 'shop', name: 'search', team: 'discovery', version: 'v5.3.0', cpu: 0.5, mem: 768, memLimit: 1536 });
  app({ ns: 'shop', name: 'feature-flags', team: 'platform', version: 'v3.3.0', cpu: 0.1, mem: 128 });
  app({ ns: 'payments', name: 'payments-api', team: 'payments', version: 'v3.9.0', cpu: 0.25, mem: 256 });
  app({ ns: 'payments', name: 'fraud-scorer', team: 'risk', version: 'v2.8.0', cpu: 0.5, mem: 1024 });
  addIngress(c, {
    ns: 'shop',
    name: 'storefront',
    createdAt: front.createdAt + HOUR,
    className: 'gce',
    host: 'staging.shop.acme.example',
    service: 'storefront',
    port: 80,
    tls: false,
    lb: { ip: '34.120.18.207' },
    annotations: { 'kubernetes.io/ingress.global-static-ip-name': 'staging-shop', 'ingress.gcp.kubernetes.io/pre-shared-cert': 'staging-shop-cert' },
  });
  return finalize(c);
}

function buildLegacy(S: number): SimCluster {
  const ago = (m: number) => S - m * MINUTE;
  const c = newCluster({ name: 'legacy-dd', flavor: 'datadog', env: 'prod', region: 'us-west-2', objects: false }, S, { createdAt: S - 900 * DAY, serviceNet: '10.100', accountId: '418273645091', project: '' });
  addNamespaces(c, ['default', 'kube-system', 'kube-public', 'kube-node-lease', 'datadog', 'billing']);
  const nodes: Array<[string, string, string]> = [
    ['10.20.3.117', 'us-west-2a', '10.20.5'],
    ['10.20.37.9', 'us-west-2b', '10.20.40'],
    ['10.20.70.201', 'us-west-2c', '10.20.75'],
  ];
  for (const [ip, zone, podNet] of nodes) addNode(c, { name: ec2Name(ip, 'us-west-2.compute.internal'), zone, ip, podNet, createdAt: nodesBorn(S), pool: 'legacy-workers' });
  coreServices(c, '10.100.0.1', '10.100.0.10');
  eksAddons(c, { coredns: 'v1.10.1-eksbuild.13', cni: 'v1.18.5-eksbuild.1', proxy: 'v1.28.15-minimal-eksbuild.4' });
  const dd = (component: string, app: string) => ({ app, 'app.kubernetes.io/name': 'datadog', 'app.kubernetes.io/instance': 'datadog', 'app.kubernetes.io/component': component });
  sys(c, { kind: 'DaemonSet', ns: 'datadog', name: 'datadog-agent', team: 'sre', repo: 'gcr.io/datadoghq/agent', version: '7.59.0', container: 'agent', cpu: 0.2, mem: 256, memLimit: 512, port: 8126, labels: dd('agent', 'datadog-agent') });
  sys(c, { ns: 'datadog', name: 'datadog-cluster-agent', team: 'sre', repo: 'gcr.io/datadoghq/cluster-agent', version: '7.59.0', container: 'cluster-agent', cpu: 0.2, mem: 256, memLimit: 512, port: 5005, labels: dd('cluster-agent', 'datadog-cluster-agent') });

  const ecr = `${c.accountId}.dkr.ecr.us-west-2.amazonaws.com`;
  const app = (d: AppDef): Workload => addWorkload(c, { ...d, repo: d.repo ?? `${ecr}/${d.ns}/${d.name}` });
  app({ ns: 'billing', name: 'billing-api', team: 'billing', version: 'v7.4.0', cpu: 0.5, mem: 512, replicas: 3 });
  app({ ns: 'billing', name: 'billing-worker', team: 'billing', version: 'v7.4.0', cpu: 0.5, mem: 512, replicas: 2, svc: false, revAt: [S - 40 * DAY, ago(50)], mode: (p) => (p.rev >= 1 && p.index === 1 ? 'crash' : 'normal') });
  app({ ns: 'billing', name: 'invoice-renderer', team: 'billing', version: 'v1.2.3', cpu: 0.25, mem: 1024 });
  return finalize(c);
}

/** Pods, scheduling and events, once every object is declared. */
function finalize(c: SimCluster): SimCluster {
  c.pods = [...c.workloads.flatMap((w) => workloadPods(c, w)), ...c.jobs.flatMap((j) => j.pods)];
  schedule(c);
  // A namespace is older than everything in it.
  for (const ns of c.namespaces) {
    if (SYSTEM_NAMESPACES.has(ns.name)) continue;
    const inside = [...c.workloads, ...c.crons, ...c.jobs, ...c.pvcs, ...c.services, ...c.ingresses].filter((o) => o.ns === ns.name).map((o) => o.createdAt);
    if (inside.length) ns.createdAt = Math.min(ns.createdAt, Math.min(...inside) - (2 + (hash(c.name, ns.name, 'ns') % 50)) * MINUTE);
  }
  buildEvents(c);
  return c;
}

// ---------------------------------------------------------------- the simulation

export interface Sim {
  /** The simulated "now" the history ends at (a multiple of 15 s). */
  start: number;
  /** How much history before the start the events cover. */
  history: number;
  clusters: SimClusterInfo[];
  /** Every object at t, as a k8sobjects pull returns them. */
  objects(cluster: string, t: number): ObjectRecord[];
  /** Event watch records (ADDED/MODIFIED) in (from, to]. */
  events(cluster: string, from: number, to: number): WatchRecord[];
  /** The cluster collector's OTLP/JSON logs export of k8sobjects records. */
  objectsOtlp(cluster: string, records: Array<ObjectRecord | WatchRecord>, now: number): Json;
  /** OTLP/JSON metrics at t: kubeletstats from the node collectors (usage) or k8s_cluster (state). */
  otelMetrics(cluster: string, t: number, kind: 'usage' | 'state'): Json;
  /** A Datadog series v2 payload at t: the Agent's kubelet check or kubernetes_state_core. */
  datadogSeries(cluster: string, t: number, kind: 'kubelet' | 'ksm'): Json;
  /** OTLP/JSON container logs written in (from, to]. */
  logs(cluster: string, from: number, to: number): Json;
  /** OTLP/JSON spans of the requests sampled in (from, to]. */
  traces(cluster: string, from: number, to: number): Json;
  /** When prod-use1's checkout rolls out next after t. */
  nextRollout(t: number): number;
  summary(cluster: string, t: number): { nodes: number; pods: number; workloads: number; namespaces: number };
}

export function createSim(now: number): Sim {
  const start = Math.floor(now / BUCKET) * BUCKET;
  const built = [buildProd(start), buildStaging(start), buildLegacy(start)];
  const byName = new Map(built.map((c) => [c.name, c]));
  const get = (name: string): SimCluster => {
    const c = byName.get(name);
    if (!c) throw new Error(`no simulated cluster named ${name}`);
    return c;
  };
  const checkout = workloadNamed(get('prod-use1'), 'checkout')!;
  return {
    start,
    history: HISTORY,
    clusters: built.map(({ name, flavor, env, region, objects }) => ({ name, flavor, env, region, objects })),
    objects: (name, t) => objectsAt(get(name), t),
    events: (name, from, to) => eventsBetween(get(name), from, to),
    objectsOtlp: (name, records, at) => k8sObjectsOtlp(get(name), records, at),
    otelMetrics: (name, t, kind) => (kind === 'usage' ? kubeletOtlp(get(name), t) : clusterOtlp(get(name), t)),
    datadogSeries: (name, t, kind) => ({ series: kind === 'kubelet' ? ddKubelet(get(name), t) : ddKsm(get(name), t) }),
    logs: (name, from, to) => logs(get(name), from, to),
    traces: (name, from, to) => traces(get(name), from, to),
    nextRollout: (t) => checkout.revAt.find((a) => a > t) ?? Infinity,
    summary: (name, t) => {
      const c = get(name);
      return {
        nodes: nodesAt(c, t).length,
        pods: c.pods.filter((p) => aliveAt(p, t)).length,
        workloads: c.workloads.filter((w) => w.createdAt <= t).length,
        namespaces: c.namespaces.filter((n) => n.createdAt <= t).length,
      };
    },
  };
}
