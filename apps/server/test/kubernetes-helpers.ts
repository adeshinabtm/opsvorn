// Fixtures for the Kubernetes tests: raw objects as the API server (and the k8sobjects receiver)
// returns them, OTLP log payloads carrying them (JSON and protobuf), and stored-object views.
import type { OtlpLogRecord, OtlpLogs } from '../src/telemetry/intake/otlp-model';
import type { K8sObjectInput } from '../src/telemetry/kubernetes/normalize';
import { K8S_KIND_RESOURCES, type K8sKind, type K8sObject } from '../src/shared/kubernetes';
import { cat, nanos, otlp, pb, type Json } from './intake-helpers';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const iso = (ms: number): string => new Date(ms).toISOString();

let seq = 0;
/** A fresh UUID-shaped uid. */
export function uid(): string {
  seq++;
  return `00000000-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
}

// ------------------------------------------------------------------ raw objects

export interface ContainerFixture {
  name: string;
  image?: string;
  limits?: { cpu?: string; memory?: string };
  requests?: { cpu?: string; memory?: string };
  ready?: boolean;
  restarts?: number;
  /** Container state ({running}, {waiting: {reason}}, {terminated: {...}}); running by default. */
  state?: Json;
  /** lastState.terminated. */
  last?: Json;
  restartPolicy?: string;
}

interface Meta {
  name: string;
  namespace?: string;
  uid?: string;
  rv?: string | number;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  owner?: { kind: string; name: string };
  createdAt?: number;
  generation?: number;
  deletionTimestamp?: number;
}

function metadata(m: Meta, cluster = false): Json {
  return {
    name: m.name,
    ...(cluster ? {} : { namespace: m.namespace ?? 'default' }),
    uid: m.uid ?? uid(),
    resourceVersion: String(m.rv ?? 1000),
    creationTimestamp: iso(m.createdAt ?? Date.parse('2026-12-01T00:00:00Z')),
    ...(m.generation !== undefined ? { generation: m.generation } : {}),
    ...(m.labels ? { labels: m.labels } : {}),
    ...(m.annotations ? { annotations: m.annotations } : {}),
    ...(m.owner ? { ownerReferences: [{ apiVersion: 'apps/v1', kind: m.owner.kind, name: m.owner.name, uid: uid(), controller: true }] } : {}),
    ...(m.deletionTimestamp ? { deletionTimestamp: iso(m.deletionTimestamp) } : {}),
  };
}

function resources(c: { limits?: Json; requests?: Json }): Json {
  return { ...(c.limits ? { limits: c.limits } : {}), ...(c.requests ? { requests: c.requests } : {}) };
}

function containerStatus(c: ContainerFixture, started: number): Json {
  const state = c.state ?? { running: { startedAt: iso(started) } };
  return {
    name: c.name,
    image: c.image ?? `registry.example.com/${c.name}:1.0.0`,
    ready: c.ready ?? !!state.running,
    restartCount: c.restarts ?? 0,
    state,
    ...(c.last ? { lastState: { terminated: c.last } } : {}),
    ...(c.restartPolicy ? { started: !!state.running } : {}),
  };
}

export interface PodFixture extends Meta {
  node?: string | null;
  phase?: string;
  containers?: ContainerFixture[];
  initContainers?: ContainerFixture[];
  /** Pod conditions; Ready is derived from the containers when absent. */
  conditions?: Json[];
  reason?: string;
  message?: string;
}

export function rawPod(p: PodFixture): Json {
  const created = p.createdAt ?? Date.parse('2026-12-01T00:00:00Z');
  const containers = p.containers ?? [{ name: 'app', limits: { cpu: '500m', memory: '256Mi' }, requests: { cpu: '100m', memory: '128Mi' } }];
  const inits = p.initContainers ?? [];
  const phase = p.phase ?? 'Running';
  const statuses = containers.map((c) => containerStatus(c, created));
  const ready = statuses.every((s) => s.ready);
  const conditions = p.conditions ?? [
    { type: 'PodScheduled', status: 'True', lastTransitionTime: iso(created) },
    { type: 'Initialized', status: 'True', lastTransitionTime: iso(created) },
    { type: 'Ready', status: ready ? 'True' : 'False', lastTransitionTime: iso(created + MIN) },
    { type: 'ContainersReady', status: ready ? 'True' : 'False', lastTransitionTime: iso(created + MIN) },
  ];
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: metadata({ ...p, createdAt: created }),
    spec: {
      ...(p.node === null ? {} : { nodeName: p.node ?? 'node-1' }),
      containers: containers.map((c) => ({ name: c.name, image: c.image ?? `registry.example.com/${c.name}:1.0.0`, resources: resources(c) })),
      ...(inits.length ? { initContainers: inits.map((c) => ({ name: c.name, image: c.image ?? `registry.example.com/${c.name}:1.0.0`, resources: resources(c), ...(c.restartPolicy ? { restartPolicy: c.restartPolicy } : {}) })) } : {}),
    },
    status: {
      phase,
      conditions,
      ...(phase === 'Pending' && !p.containers ? {} : { containerStatuses: statuses }),
      ...(inits.length ? { initContainerStatuses: inits.map((c) => containerStatus(c, created)) } : {}),
      qosClass: 'Burstable',
      podIP: '10.0.1.15',
      hostIP: '10.0.0.11',
      startTime: iso(created),
      ...(p.reason ? { reason: p.reason } : {}),
      ...(p.message ? { message: p.message } : {}),
    },
  };
}

export interface NodeFixture extends Omit<Meta, 'namespace'> {
  ready?: 'True' | 'False' | 'Unknown';
  readySince?: number;
  unschedulable?: boolean;
  /** Pressure conditions that are True. */
  pressure?: string[];
  providerId?: string;
  kubeletVersion?: string;
  cpu?: string;
  memory?: string;
  zone?: string;
  instanceType?: string;
}

export function rawNode(n: NodeFixture): Json {
  const since = iso(n.readySince ?? Date.parse('2026-12-01T00:05:00Z'));
  const pressure = new Set(n.pressure ?? []);
  const labels = {
    'kubernetes.io/hostname': n.name,
    'kubernetes.io/os': 'linux',
    'node-role.kubernetes.io/worker': '',
    'topology.kubernetes.io/zone': n.zone ?? 'us-east-1a',
    'topology.kubernetes.io/region': 'us-east-1',
    'node.kubernetes.io/instance-type': n.instanceType ?? 'm6i.xlarge',
    ...n.labels,
  };
  return {
    apiVersion: 'v1',
    kind: 'Node',
    metadata: metadata({ ...n, labels }, true),
    spec: {
      providerID: n.providerId ?? `aws:///us-east-1a/i-0${n.name.replace(/[^a-z0-9]/g, '')}`,
      ...(n.unschedulable ? { unschedulable: true, taints: [{ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule' }] } : {}),
    },
    status: {
      capacity: { cpu: n.cpu ?? '4', memory: n.memory ?? '16Gi', pods: '110' },
      allocatable: { cpu: n.cpu === undefined ? '3920m' : n.cpu, memory: n.memory ?? '15Gi', pods: '110' },
      conditions: [
        ...['MemoryPressure', 'DiskPressure', 'PIDPressure'].map((type) => ({ type, status: pressure.has(type) ? 'True' : 'False', lastTransitionTime: since })),
        { type: 'Ready', status: n.ready ?? 'True', reason: n.ready === 'False' ? 'KubeletNotReady' : 'KubeletReady', lastTransitionTime: since },
      ],
      nodeInfo: {
        kubeletVersion: n.kubeletVersion ?? 'v1.31.4-eks-aeac579',
        osImage: 'Amazon Linux 2023',
        kernelVersion: '6.1.119',
        architecture: 'amd64',
        operatingSystem: 'linux',
        containerRuntimeVersion: 'containerd://1.7.23',
      },
      addresses: [{ type: 'InternalIP', address: '10.0.0.11' }],
    },
  };
}

export interface DeploymentFixture extends Meta {
  replicas?: number;
  available?: number;
  updated?: number;
  current?: number;
  image?: string;
  observedGeneration?: number;
  revision?: string;
  conditions?: Json[];
  memoryLimit?: string | null;
}

export function rawDeployment(d: DeploymentFixture): Json {
  const desired = d.replicas ?? 3;
  const available = d.available ?? desired;
  const since = iso(d.createdAt ?? Date.parse('2026-12-01T00:00:00Z'));
  const app = d.labels?.app ?? d.name;
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: metadata({
      ...d,
      generation: d.generation ?? 1,
      annotations: { 'deployment.kubernetes.io/revision': d.revision ?? '1', ...d.annotations },
      labels: { app, ...d.labels },
    }),
    spec: {
      replicas: desired,
      selector: { matchLabels: { app } },
      strategy: { type: 'RollingUpdate' },
      template: {
        metadata: { labels: { app, ...d.labels } },
        spec: {
          containers: [
            {
              name: app,
              image: d.image ?? `registry.example.com/${app}:1.0.0`,
              resources: d.memoryLimit === null ? { requests: { cpu: '100m' } } : { limits: { memory: d.memoryLimit ?? '256Mi' }, requests: { cpu: '100m' } },
            },
          ],
        },
      },
    },
    status: {
      observedGeneration: d.observedGeneration ?? d.generation ?? 1,
      replicas: d.current ?? desired,
      updatedReplicas: d.updated ?? desired,
      readyReplicas: available,
      availableReplicas: available,
      conditions: d.conditions ?? [
        { type: 'Available', status: available >= desired ? 'True' : 'False', reason: available >= desired ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable', lastTransitionTime: since },
        { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable', lastTransitionTime: since },
      ],
    },
  };
}

export function rawJob(j: Meta & { failed?: boolean; complete?: boolean; active?: number; failedPods?: number; since?: number }): Json {
  const since = iso(j.since ?? Date.parse('2026-12-01T00:10:00Z'));
  const conditions = j.failed
    ? [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit', lastTransitionTime: since }]
    : j.complete
      ? [{ type: 'Complete', status: 'True', lastTransitionTime: since }]
      : [];
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: metadata(j),
    spec: { completions: 1, parallelism: 1, backoffLimit: 6, template: { spec: { containers: [{ name: 'job', image: 'registry.example.com/job:1.0.0', resources: { limits: { memory: '128Mi' } } }] } } },
    status: { active: j.active ?? 0, failed: j.failedPods ?? (j.failed ? 7 : 0), succeeded: j.complete ? 1 : 0, startTime: since, conditions },
  };
}

export function rawHpa(h: Meta & { target: string; min?: number; max: number; current: number; desired?: number; lastScaleTime?: number }): Json {
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: metadata(h),
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: h.target },
      minReplicas: h.min ?? 2,
      maxReplicas: h.max,
      metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }],
    },
    status: {
      currentReplicas: h.current,
      desiredReplicas: h.desired ?? h.current,
      ...(h.lastScaleTime ? { lastScaleTime: iso(h.lastScaleTime) } : {}),
      currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 91 } } }],
      conditions: [
        { type: 'AbleToScale', status: 'True', reason: 'ReadyForNewScale' },
        { type: 'ScalingActive', status: 'True', reason: 'ValidMetricFound' },
      ],
    },
  };
}

export function rawPvc(p: Meta & { phase?: string }): Json {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: metadata(p),
    spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'gp3', resources: { requests: { storage: '20Gi' } } },
    status: { phase: p.phase ?? 'Bound', ...(p.phase === 'Bound' || !p.phase ? { capacity: { storage: '20Gi' } } : {}) },
  };
}

export function rawService(s: Meta & { selector?: Record<string, string>; type?: string }): Json {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: metadata(s),
    spec: { type: s.type ?? 'ClusterIP', clusterIP: '172.20.0.10', selector: s.selector ?? { app: s.name }, ports: [{ port: 80, protocol: 'TCP' }] },
    status: {},
  };
}

/** A core/v1 Event. */
export function rawEvent(e: {
  name?: string;
  namespace?: string;
  uid?: string;
  rv?: string | number;
  type?: 'Normal' | 'Warning';
  reason: string;
  message: string;
  object: { kind: string; name: string; namespace?: string };
  at: number;
  /** firstTimestamp; defaults to a minute before `at`. */
  firstAt?: number;
  count?: number;
  component?: string;
  host?: string;
}): Json {
  const ns = e.namespace ?? e.object.namespace ?? 'default';
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: e.name ?? `${e.object.name}.${e.at.toString(16)}`, namespace: ns, uid: e.uid ?? uid(), resourceVersion: String(e.rv ?? 5000), creationTimestamp: iso(e.at) },
    involvedObject: { kind: e.object.kind, name: e.object.name, namespace: e.object.namespace ?? ns, uid: uid() },
    type: e.type ?? 'Normal',
    reason: e.reason,
    message: e.message,
    count: e.count ?? 1,
    firstTimestamp: iso(e.firstAt ?? e.at - MIN),
    lastTimestamp: iso(e.at),
    source: { component: e.component ?? 'kubelet', ...(e.host ? { host: e.host } : {}) },
  };
}

/** An events.k8s.io/v1 Event (as the k8sobjects receiver watches it). */
export function rawEventV1(e: { namespace?: string; type?: 'Normal' | 'Warning'; reason: string; note: string; object: { kind: string; name: string }; at: number; count?: number }): Json {
  const ns = e.namespace ?? 'default';
  return {
    apiVersion: 'events.k8s.io/v1',
    kind: 'Event',
    metadata: { name: `${e.object.name}.${e.at.toString(16)}`, namespace: ns, uid: uid(), resourceVersion: '7000', creationTimestamp: iso(e.at) },
    eventTime: null,
    regarding: { kind: e.object.kind, name: e.object.name, namespace: ns, uid: uid() },
    type: e.type ?? 'Normal',
    reason: e.reason,
    note: e.note,
    reportingController: 'default-scheduler',
    reportingInstance: 'default-scheduler-control-plane',
    ...(e.count ? { series: { count: e.count, lastObservedTime: iso(e.at) } } : { deprecatedFirstTimestamp: iso(e.at), deprecatedLastTimestamp: iso(e.at) }),
  };
}

/** A watch event body ({type, object}) as the k8sobjects receiver sends it in watch mode. */
export const watch = (type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'BOOKMARK', object: Json): Json => ({ type, object });

// ------------------------------------------------------------------ OTLP payloads

export interface K8sRecord {
  body: unknown;
  /** k8s.resource.name attribute ("pods", "events"…). */
  resource?: string;
  /** Observed time (epoch ms); defaults to the time the payload is built. */
  at?: number;
}

function anyJson(v: unknown): Json {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(anyJson) } };
  if (v && typeof v === 'object') return { kvlistValue: { values: Object.entries(v).filter(([, x]) => x !== undefined).map(([key, x]) => ({ key, value: anyJson(x) })) } };
  return {};
}

function resourceOf(r: K8sRecord): string {
  if (r.resource) return r.resource;
  const b = (r.body ?? {}) as Json;
  const kind = typeof b.kind === 'string' ? b.kind : typeof b.object?.kind === 'string' ? (b.object.kind as string) : null;
  if (kind === 'Event') return 'events';
  return (kind && K8S_KIND_RESOURCES[kind as K8sKind]) || 'pods';
}

/** ExportLogsServiceRequest (OTLP/JSON) from the k8sobjects receiver. */
export function k8sLogsJson(cluster: string | null, records: K8sRecord[], now = Date.now()): Json {
  return {
    resourceLogs: [
      {
        resource: { attributes: cluster ? [{ key: 'k8s.cluster.name', value: { stringValue: cluster } }] : [] },
        scopeLogs: [
          {
            scope: { name: 'github.com/open-telemetry/opentelemetry-collector-contrib/receiver/k8sobjectsreceiver', version: '0.167.0' },
            logRecords: records.map((r) => ({
              observedTimeUnixNano: nanos(r.at ?? now).toString(),
              body: anyJson(r.body),
              attributes: [{ key: 'k8s.resource.name', value: { stringValue: resourceOf(r) } }],
            })),
          },
        ],
      },
    ],
  };
}

/** The same request as OTLP/protobuf. */
export function k8sLogsProto(cluster: string | null, records: K8sRecord[], now = Date.now()): Buffer {
  const clean = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
  return pb.msg(
    1,
    otlp.resource(cluster ? { 'k8s.cluster.name': cluster } : {}),
    pb.msg(
      2,
      otlp.scope('github.com/open-telemetry/opentelemetry-collector-contrib/receiver/k8sobjectsreceiver', '0.167.0'),
      ...records.map((r) => pb.msg(2, pb.fixed64(11, nanos(r.at ?? now)), pb.msg(5, otlp.any(clean(r.body))), otlp.attrs(6, { 'k8s.resource.name': resourceOf(r) }))),
    ),
  );
}

/** The decoded OTLP model, for calling decodeK8sRecords directly. */
export function k8sLogsModel(cluster: string | null, records: K8sRecord[], now = Date.now(), scope = 'k8sobjectsreceiver'): OtlpLogs {
  const items: OtlpLogRecord[] = records.map((r) => ({
    timeNs: 0n,
    observedNs: nanos(r.at ?? now),
    severityNumber: 0,
    severityText: '',
    body: JSON.parse(JSON.stringify(r.body ?? null)),
    attributes: { 'k8s.resource.name': resourceOf(r) },
    traceId: '',
    spanId: '',
    eventName: '',
  }));
  return [{ resource: cluster ? { 'k8s.cluster.name': cluster } : {}, scopes: [{ scope: { name: scope, version: '0.167.0', attributes: {} }, items }] }];
}

export const protoHeaders = { 'content-type': 'application/x-protobuf' };
export const jsonHeaders = { 'content-type': 'application/json' };
export { cat };

// ------------------------------------------------------------------ stored-object views

/** A normalized input as the store would return it (for the problem rules). */
export function toObject(input: K8sObjectInput, extra: Partial<K8sObject> = {}, now = Date.now()): K8sObject {
  return {
    id: extra.id ?? uid(),
    cluster: 'prod',
    kind: input.kind,
    namespace: input.namespace,
    name: input.name,
    uid: input.uid,
    ownerKind: input.ownerKind,
    ownerName: input.ownerName,
    workloadKind: input.workloadKind,
    workloadName: input.workloadName,
    node: input.node,
    status: input.status,
    health: input.health,
    restarts: input.restarts,
    recentRestarts: 0,
    labels: input.labels,
    summary: input.summary,
    usage: null,
    source: 'snapshot',
    createdAt: input.createdAt === null ? null : iso(input.createdAt),
    unhealthySince: input.unhealthySince === null ? null : iso(input.unhealthySince),
    firstSeenAt: iso(now - HOUR),
    lastSeenAt: iso(now),
    deletedAt: null,
    ...extra,
  };
}
