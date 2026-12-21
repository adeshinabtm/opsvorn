// Normalizes raw Kubernetes API objects (as delivered by the OpenTelemetry k8sobjects receiver)
// into the compact rows of `k8s_objects`: kubectl-style status, health, owners, the resolved
// top-level workload and a summary of what the UI and problem detection need.
import {
  K8S_LIMITS,
  K8S_RESOURCE_KINDS,
  isK8sKind,
  type K8sCondition,
  type K8sContainer,
  type K8sHealth,
  type K8sKind,
  type K8sResources,
  type K8sSummary,
  type K8sTaint,
  type K8sTermination,
} from '../../shared/kubernetes';

type Raw = Record<string, unknown>;

export interface K8sObjectInput {
  kind: K8sKind;
  namespace: string;
  name: string;
  uid: string | null;
  resourceVersion: string | null;
  ownerKind: string | null;
  ownerName: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  node: string | null;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  summary: K8sSummary;
  /** Hash of what defines a rollout (the pod template) for workloads. */
  specHash: string | null;
  status: string;
  health: K8sHealth;
  restarts: number;
  /** metadata.creationTimestamp (epoch ms). */
  createdAt: number | null;
  terminating: boolean;
  /** When the object became unhealthy according to its own state (condition transition…), if known. */
  unhealthySince: number | null;
}

// ---------------------------------------------------------------- small helpers

const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
const int = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.trunc(n) : null;
};
const bool = (v: unknown): boolean => v === true || v === 'true';

/** Parses an RFC 3339 time (epoch ms), null when absent or invalid. */
export function parseTime(v: unknown): number | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? t : null;
}

const iso = (v: unknown): string | null => {
  const t = parseTime(v);
  return t === null ? null : new Date(t).toISOString();
};

const QUANTITY_SUFFIX: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};

/** Parses a Kubernetes quantity ("250m", "1.5", "512Mi", "2G", "1e3") to a number in base units. */
export function parseQuantity(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))(?:([eE][+-]?\d+)|(Ki|Mi|Gi|Ti|Pi|Ei|n|u|m|k|M|G|T|P|E))?\s*$/.exec(v);
  if (!m) return null;
  const n = Number(m[1]! + (m[2] ?? ''));
  const out = n * (QUANTITY_SUFFIX[m[3] ?? ''] ?? 1);
  return Number.isFinite(out) ? out : null;
}

/** JSON with sorted keys, so the same object always hashes the same (collectors emit maps in any order). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Raw;
  return `{${Object.keys(o)
    .sort()
    .filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

/** 32-bit FNV-1a as 8 hex chars; enough to detect a change. */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function capMap(v: unknown, maxKeys: number, maxValue: number, skip?: (key: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, raw] of Object.entries(obj(v))) {
    if (n >= maxKeys) break;
    if (skip?.(k)) continue;
    const s = typeof raw === 'string' ? raw : raw === null || raw === undefined ? '' : String(raw);
    out[k.slice(0, 317)] = s.length > maxValue ? `${s.slice(0, maxValue - 1)}…` : s;
    n++;
  }
  return out;
}

const SKIPPED_ANNOTATIONS = new Set(['kubectl.kubernetes.io/last-applied-configuration']);

// ---------------------------------------------------------------- unified service tagging

export function serviceOf(labels: Record<string, string>, annotations: Record<string, string>): string | null {
  return (
    labels['tags.datadoghq.com/service'] ||
    annotations['resource.opentelemetry.io/service.name'] ||
    labels['app.kubernetes.io/name'] ||
    labels['app'] ||
    labels['k8s-app'] ||
    null
  );
}

export function envOf(labels: Record<string, string>, annotations: Record<string, string>): string | null {
  return labels['tags.datadoghq.com/env'] || annotations['resource.opentelemetry.io/deployment.environment.name'] || labels['environment'] || labels['env'] || null;
}

export function versionOf(labels: Record<string, string>, annotations: Record<string, string>, images: string[] = []): string | null {
  const fromLabels = labels['tags.datadoghq.com/version'] || annotations['resource.opentelemetry.io/service.version'] || labels['app.kubernetes.io/version'] || labels['version'];
  if (fromLabels) return fromLabels;
  const image = images[0];
  if (!image) return null;
  const last = image.split('@')[0]!.split('/').pop() ?? '';
  const i = last.lastIndexOf(':');
  return i > 0 ? last.slice(i + 1) : null;
}

// ---------------------------------------------------------------- owners and workloads

interface Owner {
  kind: string;
  name: string;
}

function controllerOwner(meta: Raw): Owner | null {
  const refs = arr(meta.ownerReferences).map(obj);
  const ref = refs.find((r) => r.controller === true) ?? refs[0];
  const kind = str(ref?.kind);
  const name = str(ref?.name);
  return kind && name ? { kind, name } : null;
}

/** "checkout-7d9f8b6c5" with pod-template-hash "7d9f8b6c5" → "checkout". */
export function deploymentOfReplicaSet(rsName: string, templateHash?: string | null): string | null {
  if (templateHash && rsName.endsWith(`-${templateHash}`)) return rsName.slice(0, -templateHash.length - 1);
  const m = /^(.+)-([a-z0-9]{5,10})$/.exec(rsName);
  return m && /\d/.test(m[2]!) ? m[1]! : null;
}

/** CronJob jobs are named "<cronjob>-<scheduled minute>" ("nightly-report-28934520"). */
export function cronJobOfJob(jobName: string): string | null {
  const m = /^(.+)-(\d{8,})$/.exec(jobName);
  return m ? m[1]! : null;
}

/** The top-level workload owning an object, given its direct owner. Workloads resolve to themselves. */
export function resolveWorkload(kind: K8sKind, name: string, owner: Owner | null, labels: Record<string, string>): Owner | null {
  if (kind === 'Deployment' || kind === 'StatefulSet' || kind === 'DaemonSet' || kind === 'CronJob') return { kind, name };
  if (kind === 'ReplicaSet') return owner?.kind === 'Deployment' ? owner : { kind, name };
  if (kind === 'Job') return owner?.kind === 'CronJob' ? owner : { kind, name };
  if (kind !== 'Pod' || !owner) return null;
  if (owner.kind === 'ReplicaSet') {
    const hash = labels['pod-template-hash'];
    const deployment = hash ? deploymentOfReplicaSet(owner.name, hash) : null;
    return deployment ? { kind: 'Deployment', name: deployment } : owner;
  }
  if (owner.kind === 'Job') {
    const cron = cronJobOfJob(owner.name);
    return cron ? { kind: 'CronJob', name: cron } : owner;
  }
  return owner;
}

// ---------------------------------------------------------------- shared parts

function conditions(status: Raw): K8sCondition[] {
  return arr(status.conditions)
    .map(obj)
    .filter((c) => str(c.type))
    .map((c) => ({
      type: str(c.type)!,
      status: str(c.status) ?? 'Unknown',
      reason: str(c.reason),
      message: str(c.message),
      since: iso(c.lastTransitionTime) ?? iso(c.lastUpdateTime),
    }));
}

const condition = (list: K8sCondition[], type: string) => list.find((c) => c.type === type);
const conditionSince = (c: K8sCondition | undefined) => (c?.since ? Date.parse(c.since) : null);

function resources(spec: Raw): { requests: K8sResources; limits: K8sResources } {
  const r = obj(spec.resources);
  const req = obj(r.requests);
  const lim = obj(r.limits);
  return {
    requests: { cpu: parseQuantity(req.cpu), memory: parseQuantity(req.memory) },
    limits: { cpu: parseQuantity(lim.cpu), memory: parseQuantity(lim.memory) },
  };
}

function sumResources(items: K8sResources[]): K8sResources {
  const sum = (key: 'cpu' | 'memory') => {
    const values = items.map((i) => i[key]).filter((v): v is number => typeof v === 'number');
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  return { cpu: sum('cpu'), memory: sum('memory') };
}

function podTemplateImages(template: Raw): string[] {
  const spec = obj(obj(template).spec);
  return arr(spec.containers)
    .map((c) => str(obj(c).image))
    .filter((s): s is string => !!s);
}

// ---------------------------------------------------------------- pods

const CRITICAL_REASONS = new Set([
  'CrashLoopBackOff',
  'ErrImagePull',
  'ImagePullBackOff',
  'InvalidImageName',
  'ErrImageNeverPull',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
  'ContainerCannotRun',
  'StartError',
  'PreStartHookError',
  'PostStartHookError',
  'OOMKilled',
  'Error',
  'DeadlineExceeded',
]);

function termination(t: Raw): K8sTermination {
  return {
    reason: str(t.reason),
    exitCode: int(t.exitCode),
    signal: int(t.signal),
    message: str(t.message),
    startedAt: iso(t.startedAt),
    finishedAt: iso(t.finishedAt),
  };
}

function containerState(specC: Raw, st: Raw | undefined, init: boolean): K8sContainer {
  const state = obj(st?.state);
  const running = obj(state.running);
  const waiting = obj(state.waiting);
  const terminated = obj(state.terminated);
  const last = obj(obj(st?.lastState).terminated);
  const { requests, limits } = resources(specC);
  const c: K8sContainer = {
    name: str(specC.name) ?? str(st?.name) ?? '',
    image: str(specC.image) ?? str(st?.image) ?? '',
    ready: bool(st?.ready),
    restarts: int(st?.restartCount) ?? 0,
    state: state.running ? 'running' : state.waiting ? 'waiting' : state.terminated ? 'terminated' : 'unknown',
    reason: str(waiting.reason) ?? str(terminated.reason),
    message: str(waiting.message) ?? str(terminated.message),
    exitCode: state.terminated ? int(terminated.exitCode) : null,
    startedAt: iso(running.startedAt) ?? iso(terminated.startedAt),
    lastTermination: Object.keys(last).length ? termination(last) : null,
    requests,
    limits,
  };
  if (init) c.init = true;
  if (c.message && c.message.length > 512) c.message = `${c.message.slice(0, 511)}…`;
  return c;
}

/** kubectl's STATUS column for a pod (same precedence rules), plus NotReady for running pods failing readiness. */
function podStatus(pod: { phase: string | null; reason: string | null; deleting: boolean; init: Raw[]; containers: Raw[]; ready: boolean }): string {
  let reason = pod.reason || pod.phase || 'Unknown';
  let initializing = false;
  for (let i = 0; i < pod.init.length; i++) {
    const st = pod.init[i]!;
    const state = obj(st.state);
    const terminated = obj(state.terminated);
    const waiting = obj(state.waiting);
    if (state.terminated && int(terminated.exitCode) === 0) continue;
    // Native sidecars keep running; they do not block initialization once started.
    if (state.running && st.started === true) continue;
    initializing = true;
    if (state.terminated) {
      const r = str(terminated.reason);
      reason = r ? `Init:${r}` : int(terminated.signal) ? `Init:Signal:${int(terminated.signal)}` : `Init:ExitCode:${int(terminated.exitCode)}`;
    } else if (str(waiting.reason) && waiting.reason !== 'PodInitializing') reason = `Init:${str(waiting.reason)}`;
    else reason = `Init:${i}/${pod.init.length}`;
    break;
  }
  if (!initializing) {
    let hasRunning = false;
    for (let i = pod.containers.length - 1; i >= 0; i--) {
      const st = pod.containers[i]!;
      const state = obj(st.state);
      const waiting = obj(state.waiting);
      const terminated = obj(state.terminated);
      if (str(waiting.reason)) reason = str(waiting.reason)!;
      else if (str(terminated.reason)) reason = str(terminated.reason)!;
      else if (state.terminated) reason = int(terminated.signal) ? `Signal:${int(terminated.signal)}` : `ExitCode:${int(terminated.exitCode)}`;
      else if (bool(st.ready) && state.running) hasRunning = true;
    }
    if (reason === 'Completed' && hasRunning) reason = pod.ready ? 'Running' : 'NotReady';
    else if (reason === 'Running' && !pod.ready && pod.containers.length > 0) reason = 'NotReady';
  }
  if (pod.deleting) reason = pod.reason === 'NodeLost' ? 'Unknown' : 'Terminating';
  return reason;
}

function podHealth(status: string, phase: string | null, ownerKind: string | null): K8sHealth {
  const base = status.startsWith('Init:') ? status.slice(5) : status;
  const jobPod = ownerKind === 'Job';
  if (CRITICAL_REASONS.has(base) || base.startsWith('Signal:') || base.startsWith('ExitCode:')) {
    // A failed Job pod is retried by its Job; the Job carries the verdict.
    return jobPod && phase === 'Failed' ? 'warning' : 'critical';
  }
  if (status === 'Completed' || phase === 'Succeeded') return 'neutral';
  if (phase === 'Failed') return jobPod || status === 'Evicted' ? 'warning' : 'critical';
  if (status === 'Running') return 'ok';
  return 'warning';
}

function normalizePod(raw: Raw, meta: Raw, labels: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const statuses = arr(status.containerStatuses).map(obj);
  const initStatuses = arr(status.initContainerStatuses).map(obj);
  const specContainers = arr(spec.containers).map(obj);
  const specInit = arr(spec.initContainers).map(obj);
  const byName = (list: Raw[], name: unknown) => list.find((s) => s.name === name);
  const containers = specContainers.map((c) => containerState(c, byName(statuses, c.name), false));
  const inits = specInit.map((c) => containerState(c, byName(initStatuses, c.name), true));
  // Native sidecars (init containers with restartPolicy Always) run alongside the app containers.
  const sidecars = inits.filter((_, i) => specInit[i]!.restartPolicy === 'Always');
  const ready = condition(conds, 'Ready')?.status === 'True';
  const phase = str(status.phase);
  const owner = controllerOwner(meta);
  const deleting = !!meta.deletionTimestamp;
  const statusText = podStatus({
    phase,
    reason: str(status.reason),
    deleting,
    init: specInit.map((c) => byName(initStatuses, c.name) ?? {}),
    containers: specContainers.map((c) => byName(statuses, c.name) ?? {}),
    ready,
  });
  const all = [...containers, ...inits];
  const restarts = all.reduce((n, c) => n + c.restarts, 0);
  let lastTermination: (K8sTermination & { container: string }) | null = null;
  for (const c of all) {
    const t: K8sTermination | null | undefined =
      c.state === 'terminated' && c.reason !== 'Completed' ? { reason: c.reason ?? null, exitCode: c.exitCode ?? null, finishedAt: null } : c.lastTermination;
    if (!t) continue;
    const at = t.finishedAt ? Date.parse(t.finishedAt) : 0;
    const prev = lastTermination?.finishedAt ? Date.parse(lastTermination.finishedAt) : -1;
    if (!lastTermination || at > prev) lastTermination = { ...t, container: c.name };
  }
  const waitingReason = all.find((c) => c.state === 'waiting' && c.reason && c.reason !== 'ContainerCreating' && c.reason !== 'PodInitializing')?.reason ?? null;
  const running = [...containers, ...sidecars];
  const scheduled = condition(conds, 'PodScheduled');
  const claims = arr(spec.volumes)
    .map((v) => str(obj(obj(v).persistentVolumeClaim).claimName))
    .filter((s): s is string => !!s);
  const health = podHealth(statusText, phase, owner?.kind ?? null);
  const readyCond = condition(conds, 'Ready');
  let unhealthySince: number | null = null;
  if (health === 'critical' || health === 'warning') {
    if (phase === 'Pending') unhealthySince = scheduled?.status === 'False' ? (conditionSince(scheduled) ?? parseTime(meta.creationTimestamp)) : parseTime(meta.creationTimestamp);
    else if (readyCond?.status === 'False') unhealthySince = conditionSince(readyCond);
  }
  const summary: K8sSummary = {
    phase,
    reason: str(status.reason),
    message: str(status.message),
    qosClass: str(status.qosClass),
    podIP: str(status.podIP),
    hostIP: str(status.hostIP),
    startTime: iso(status.startTime),
    readyContainers: running.filter((c) => c.ready).length,
    totalContainers: running.length,
    restarts,
    containers: [...inits, ...containers],
    waitingReason,
    lastTermination,
    schedulerMessage: scheduled?.status === 'False' ? (scheduled.message ?? scheduled.reason ?? null) : null,
    serviceAccount: str(spec.serviceAccountName),
    priorityClass: str(spec.priorityClassName),
    claims,
    conditions: conds,
    images: [...new Set(running.map((c) => c.image).filter(Boolean))],
    requests: sumResources(running.map((c) => c.requests ?? {})),
    limits: sumResources(running.map((c) => c.limits ?? {})),
    missingLimits: running.filter((c) => !c.limits?.memory).length,
  };
  if (deleting) summary.terminating = true;
  return { status: statusText, health, restarts, node: str(spec.nodeName), summary, unhealthySince, specHash: null };
}

// ---------------------------------------------------------------- nodes

const PRESSURE_CONDITIONS = ['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable'];

function nodeRoles(labels: Record<string, string>): string[] {
  const roles = new Set<string>();
  for (const key of Object.keys(labels)) {
    if (key.startsWith('node-role.kubernetes.io/')) {
      const role = key.slice('node-role.kubernetes.io/'.length);
      if (role) roles.add(role);
    }
  }
  if (labels['kubernetes.io/role']) roles.add(labels['kubernetes.io/role']);
  return [...roles].sort();
}

function normalizeNode(raw: Raw, labels: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const info = obj(status.nodeInfo);
  const capacity = obj(status.capacity);
  const allocatable = obj(status.allocatable);
  const ready = condition(conds, 'Ready');
  const unschedulable = bool(spec.unschedulable);
  const pressure = conds.filter((c) => PRESSURE_CONDITIONS.includes(c.type) && c.status === 'True');
  const statusText = `${ready?.status === 'True' ? 'Ready' : ready?.status === 'False' ? 'NotReady' : 'Unknown'}${unschedulable ? ',SchedulingDisabled' : ''}`;
  const health: K8sHealth = ready?.status !== 'True' ? 'critical' : pressure.length || unschedulable ? 'warning' : 'ok';
  let unhealthySince: number | null = null;
  if (ready?.status !== 'True') unhealthySince = conditionSince(ready);
  else if (pressure.length) unhealthySince = Math.min(...pressure.map((c) => conditionSince(c) ?? Date.now()));
  const addresses = arr(status.addresses).map(obj);
  const taints: K8sTaint[] = arr(spec.taints)
    .map(obj)
    .filter((t) => str(t.key))
    .map((t) => ({ key: str(t.key)!, value: str(t.value), effect: str(t.effect) ?? '' }));
  const summary: K8sSummary = {
    conditions: conds,
    capacity: { cpu: parseQuantity(capacity.cpu), memory: parseQuantity(capacity.memory), pods: parseQuantity(capacity.pods) },
    allocatable: { cpu: parseQuantity(allocatable.cpu), memory: parseQuantity(allocatable.memory), pods: parseQuantity(allocatable.pods) },
    kubeletVersion: str(info.kubeletVersion),
    osImage: str(info.osImage),
    os: str(info.operatingSystem) ?? labels['kubernetes.io/os'] ?? null,
    kernel: str(info.kernelVersion),
    arch: str(info.architecture) ?? labels['kubernetes.io/arch'] ?? null,
    containerRuntime: str(info.containerRuntimeVersion),
    taints,
    roles: nodeRoles(labels),
    zone: labels['topology.kubernetes.io/zone'] ?? labels['failure-domain.beta.kubernetes.io/zone'] ?? null,
    region: labels['topology.kubernetes.io/region'] ?? labels['failure-domain.beta.kubernetes.io/region'] ?? null,
    instanceType: labels['node.kubernetes.io/instance-type'] ?? labels['beta.kubernetes.io/instance-type'] ?? null,
    unschedulable,
    providerId: str(spec.providerID),
    internalIP: str(addresses.find((a) => a.type === 'InternalIP')?.address),
  };
  return { status: statusText, health, summary, unhealthySince, specHash: null };
}

// ---------------------------------------------------------------- workloads

function workloadStatus(desired: number, available: number, conds: K8sCondition[], rollingOut: boolean, paused: boolean): { status: string; health: K8sHealth; since: number | null } {
  const progressing = condition(conds, 'Progressing');
  const availableCond = condition(conds, 'Available');
  if (progressing?.status === 'False' && progressing.reason === 'ProgressDeadlineExceeded') return { status: 'Stalled', health: 'critical', since: conditionSince(progressing) };
  if (desired === 0) return { status: 'ScaledDown', health: 'neutral', since: null };
  if (available < desired) {
    const since = availableCond?.status === 'False' ? conditionSince(availableCond) : null;
    if (available === 0) return { status: 'Unavailable', health: 'critical', since };
    return { status: rollingOut ? 'Progressing' : 'Degraded', health: 'warning', since };
  }
  if (paused) return { status: 'Paused', health: 'ok', since: null };
  if (rollingOut) return { status: 'Progressing', health: 'ok', since: null };
  return { status: 'Available', health: 'ok', since: null };
}

function workloadCommon(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): { summary: K8sSummary; template: Raw } {
  const spec = obj(raw.spec);
  const template = obj(spec.template);
  const tmeta = obj(template.metadata);
  const tlabels = capMap(tmeta.labels, K8S_LIMITS.maxLabels, K8S_LIMITS.maxLabelValue);
  const tannotations = capMap(tmeta.annotations, K8S_LIMITS.maxAnnotations, K8S_LIMITS.maxAnnotationValue);
  const images = podTemplateImages(template);
  const allLabels = { ...tlabels, ...labels };
  const allAnnotations = { ...tannotations, ...annotations };
  const tspec = obj(template.spec);
  const res = arr(tspec.containers).map((c) => resources(obj(c)));
  const selector = capMap(obj(spec.selector).matchLabels ?? spec.selector, 16, 256);
  const nodeSelector = capMap(tspec.nodeSelector, 16, 256);
  const templateContainers = arr(tspec.containers)
    .slice(0, 32)
    .map((c, i) => ({ name: str(obj(c).name) ?? `container-${i}`, image: str(obj(c).image), ...res[i]! }));
  return {
    template,
    summary: {
      images,
      apmService: serviceOf(allLabels, allAnnotations),
      version: versionOf(allLabels, allAnnotations, images),
      env: envOf(allLabels, allAnnotations),
      requests: sumResources(res.map((r) => r.requests)),
      limits: sumResources(res.map((r) => r.limits)),
      missingLimits: res.filter((r) => !r.limits.memory).length,
      ...(templateContainers.length ? { templateContainers } : {}),
      ...(Object.keys(nodeSelector).length ? { nodeSelector } : {}),
      ...(Object.keys(selector).length ? { selector } : {}),
    },
  };
}

function normalizeDeployment(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const meta = obj(raw.metadata);
  const conds = conditions(status);
  const { summary, template } = workloadCommon(raw, labels, annotations);
  const desired = int(spec.replicas) ?? 1;
  const available = int(status.availableReplicas) ?? 0;
  const updated = int(status.updatedReplicas) ?? 0;
  const current = int(status.replicas) ?? 0;
  const generation = int(meta.generation);
  const observed = int(status.observedGeneration);
  const rollingOut = updated < desired || current > updated || (generation !== null && observed !== null && observed < generation);
  const paused = bool(spec.paused);
  const s = workloadStatus(desired, available, conds, rollingOut, paused);
  return {
    status: s.status,
    health: s.health,
    unhealthySince: s.since,
    summary: {
      ...summary,
      conditions: conds,
      replicas: { desired, current, ready: int(status.readyReplicas) ?? 0, available, updated, unavailable: int(status.unavailableReplicas) ?? Math.max(0, desired - available) },
      revision: annotations['deployment.kubernetes.io/revision'] ?? null,
      strategy: str(obj(spec.strategy).type),
      paused,
    },
    specHash: shortHash(stableStringify(template)),
  };
}

function normalizeStatefulSet(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const { summary, template } = workloadCommon(raw, labels, annotations);
  const desired = int(spec.replicas) ?? 1;
  const ready = int(status.readyReplicas) ?? 0;
  const available = int(status.availableReplicas) ?? ready;
  const updated = int(status.updatedReplicas) ?? 0;
  const rollingOut = (!!status.updateRevision && status.updateRevision !== status.currentRevision) || updated < desired;
  const s = workloadStatus(desired, available, conds, rollingOut, false);
  return {
    status: s.status,
    health: s.health,
    unhealthySince: s.since,
    summary: {
      ...summary,
      conditions: conds,
      replicas: { desired, current: int(status.currentReplicas) ?? int(status.replicas) ?? 0, ready, available, updated, unavailable: Math.max(0, desired - available) },
      revision: str(status.updateRevision),
      strategy: str(obj(spec.updateStrategy).type),
    },
    specHash: shortHash(stableStringify(template)),
  };
}

function normalizeDaemonSet(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const { summary, template } = workloadCommon(raw, labels, annotations);
  const desired = int(status.desiredNumberScheduled) ?? 0;
  const available = int(status.numberAvailable) ?? 0;
  const updated = int(status.updatedNumberScheduled) ?? 0;
  const s = workloadStatus(desired, available, conds, updated < desired, false);
  return {
    status: desired === 0 ? 'NoNodes' : s.status,
    health: s.health,
    unhealthySince: s.since,
    summary: {
      ...summary,
      conditions: conds,
      replicas: {
        desired,
        current: int(status.currentNumberScheduled) ?? 0,
        ready: int(status.numberReady) ?? 0,
        available,
        updated,
        unavailable: int(status.numberUnavailable) ?? Math.max(0, desired - available),
        misscheduled: int(status.numberMisscheduled) ?? 0,
      },
      strategy: str(obj(spec.updateStrategy).type),
    },
    specHash: shortHash(stableStringify(template)),
  };
}

function normalizeReplicaSet(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const { summary, template } = workloadCommon(raw, labels, annotations);
  const desired = int(spec.replicas) ?? 1;
  const available = int(status.availableReplicas) ?? 0;
  const s = workloadStatus(desired, available, conds, false, false);
  const failure = condition(conds, 'ReplicaFailure');
  const failing = failure?.status === 'True';
  return {
    status: failing ? 'ReplicaFailure' : s.status,
    health: failing ? 'critical' : s.health,
    unhealthySince: failing ? conditionSince(failure) : s.since,
    summary: {
      ...summary,
      conditions: conds,
      replicas: { desired, current: int(status.replicas) ?? 0, ready: int(status.readyReplicas) ?? 0, available, unavailable: Math.max(0, desired - available) },
      revision: annotations['deployment.kubernetes.io/revision'] ?? null,
    },
    specHash: shortHash(stableStringify(template)),
  };
}

function normalizeJob(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const { summary } = workloadCommon(raw, labels, annotations);
  const failed = condition(conds, 'Failed');
  const complete = condition(conds, 'Complete');
  const suspended = condition(conds, 'Suspended');
  const active = int(status.active) ?? 0;
  let statusText = 'Running';
  let health: K8sHealth = 'ok';
  let since: number | null = null;
  if (failed?.status === 'True') {
    statusText = 'Failed';
    health = 'critical';
    since = conditionSince(failed);
  } else if (complete?.status === 'True') {
    statusText = 'Complete';
    health = 'neutral';
  } else if (suspended?.status === 'True' || bool(spec.suspend)) {
    statusText = 'Suspended';
    health = 'neutral';
  } else if (active === 0 && !status.startTime) statusText = 'Pending';
  return {
    status: statusText,
    health,
    unhealthySince: since,
    summary: {
      ...summary,
      conditions: conds,
      reason: failed?.status === 'True' ? (failed.reason ?? null) : null,
      message: failed?.status === 'True' ? (failed.message ?? null) : null,
      job: {
        active,
        succeeded: int(status.succeeded) ?? 0,
        failed: int(status.failed) ?? 0,
        completions: int(spec.completions),
        parallelism: int(spec.parallelism),
        backoffLimit: int(spec.backoffLimit),
        startTime: iso(status.startTime),
        completionTime: iso(status.completionTime),
      },
    },
    specHash: null,
  };
}

function normalizeCronJob(raw: Raw, labels: Record<string, string>, annotations: Record<string, string>): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const jobTemplate = obj(obj(spec.jobTemplate).spec);
  const { summary } = workloadCommon({ spec: jobTemplate }, labels, annotations);
  const suspend = bool(spec.suspend);
  const active = arr(status.active).length;
  return {
    status: suspend ? 'Suspended' : active ? 'Active' : 'Scheduled',
    health: suspend ? 'neutral' : 'ok',
    unhealthySince: null,
    summary: {
      ...summary,
      cronjob: { schedule: str(spec.schedule), suspend, active, lastScheduleTime: iso(status.lastScheduleTime), lastSuccessfulTime: iso(status.lastSuccessfulTime) },
    },
    specHash: null,
  };
}

// ---------------------------------------------------------------- other kinds

function servicePorts(spec: Raw): string[] {
  return arr(spec.ports)
    .map(obj)
    .map((p) => {
      const port = int(p.port);
      const nodePort = int(p.nodePort);
      const proto = str(p.protocol) ?? 'TCP';
      return port === null ? null : `${port}${nodePort ? `:${nodePort}` : ''}/${proto}`;
    })
    .filter((s): s is string => !!s);
}

function lbAddresses(status: Raw): string[] {
  return arr(obj(status.loadBalancer).ingress)
    .map(obj)
    .map((i) => str(i.ip) ?? str(i.hostname))
    .filter((s): s is string => !!s);
}

function normalizeService(raw: Raw): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const type = str(spec.type) ?? 'ClusterIP';
  const external = [...arr(spec.externalIPs).map(str).filter((s): s is string => !!s), ...lbAddresses(status)];
  const pending = type === 'LoadBalancer' && external.length === 0;
  const selector = capMap(spec.selector, 16, 256);
  return {
    status: pending ? 'Pending' : type,
    health: 'ok',
    unhealthySince: null,
    summary: {
      service: { type, clusterIP: str(spec.clusterIP), externalIPs: external, ports: servicePorts(spec) },
      ...(Object.keys(selector).length ? { selector } : {}),
    },
    specHash: null,
  };
}

function normalizeIngress(raw: Raw): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const rules = arr(spec.rules).map(obj);
  const hosts = rules.map((r) => str(r.host)).filter((s): s is string => !!s);
  const backends = new Set<string>();
  const backendName = (b: Raw) => {
    const svc = obj(b.service);
    const name = str(svc.name) ?? str(b.serviceName);
    const port = obj(svc.port);
    const p = str(port.number) ?? str(port.name) ?? str(b.servicePort);
    return name ? `${name}${p ? `:${p}` : ''}` : null;
  };
  const def = backendName(obj(spec.defaultBackend ?? spec.backend));
  if (def) backends.add(def);
  for (const r of rules) {
    for (const path of arr(obj(r.http).paths).map(obj)) {
      const b = backendName(obj(path.backend));
      if (b) backends.add(b);
    }
  }
  const addresses = lbAddresses(obj(raw.status));
  return {
    status: addresses.length ? 'Ready' : 'Pending',
    health: addresses.length ? 'ok' : 'neutral',
    unhealthySince: null,
    summary: { ingress: { className: str(spec.ingressClassName), hosts, addresses, tls: arr(spec.tls).length > 0, backends: [...backends] } },
    specHash: null,
  };
}

function normalizePvc(raw: Raw, meta: Raw): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const phase = str(status.phase) ?? 'Pending';
  return {
    status: phase,
    health: phase === 'Bound' ? 'ok' : phase === 'Lost' ? 'critical' : 'warning',
    unhealthySince: phase === 'Bound' ? null : parseTime(meta.creationTimestamp),
    summary: {
      pvc: {
        phase,
        storageClass: str(spec.storageClassName),
        capacity: parseQuantity(obj(status.capacity).storage),
        requested: parseQuantity(obj(obj(spec.resources).requests).storage),
        accessModes: arr(spec.accessModes).map(str).filter((s): s is string => !!s),
        volumeName: str(spec.volumeName),
      },
      conditions: conditions(status),
    },
    specHash: null,
  };
}

function hpaMetrics(spec: Raw, status: Raw): string[] {
  const v1Target = int(spec.targetCPUUtilizationPercentage);
  if (v1Target !== null) return [`cpu ${int(status.currentCPUUtilizationPercentage) ?? '?'}%/${v1Target}%`];
  const out: string[] = [];
  const current = arr(status.currentMetrics).map(obj);
  const metricName = (m: Raw, key: string, fallback: string) => str(obj(m[key]).name) ?? str(obj(obj(m[key]).metric).name) ?? fallback;
  for (const m of arr(spec.metrics).map(obj)) {
    const type = str(m.type) ?? '';
    // autoscaling/v2 nests each metric source under its lower-camel-cased type ("Resource" → "resource").
    const key = type.charAt(0).toLowerCase() + type.slice(1);
    const name = metricName(m, key, type);
    const target = obj(obj(m[key]).target);
    const cur = current.find((c) => c.type === type && metricName(c, key, type) === name);
    const curVal = obj(obj(cur?.[key]).current);
    const pct = int(target.averageUtilization);
    const value = (t: Raw) => str(t.averageValue) ?? str(t.value);
    out.push(pct !== null ? `${name} ${int(curVal.averageUtilization) ?? '?'}%/${pct}%` : `${name} ${value(curVal) ?? '?'}/${value(target) ?? '?'}`);
  }
  return out;
}

function normalizeHpa(raw: Raw): Partial<K8sObjectInput> {
  const spec = obj(raw.spec);
  const status = obj(raw.status);
  const conds = conditions(status);
  const ref = obj(spec.scaleTargetRef);
  const min = int(spec.minReplicas) ?? 1;
  const max = int(spec.maxReplicas);
  const current = int(status.currentReplicas);
  const desired = int(status.desiredReplicas);
  const active = condition(conds, 'ScalingActive');
  const able = condition(conds, 'AbleToScale');
  const limited = condition(conds, 'ScalingLimited');
  const atMax = max !== null && current !== null && current >= max && (desired === null || desired >= max);
  let statusText = 'Active';
  let health: K8sHealth = 'ok';
  let since: number | null = null;
  if (able?.status === 'False') {
    statusText = 'UnableToScale';
    health = 'warning';
    since = conditionSince(able);
  } else if (active?.status === 'False') {
    statusText = 'ScalingInactive';
    health = 'warning';
    since = conditionSince(active);
  } else if (atMax) {
    statusText = 'AtMax';
    health = 'warning';
    since = limited?.status === 'True' ? conditionSince(limited) : null;
  }
  return {
    status: statusText,
    health,
    unhealthySince: since,
    summary: {
      conditions: conds,
      hpa: { target: { kind: str(ref.kind) ?? '', name: str(ref.name) ?? '' }, min, max, current, desired, lastScaleTime: iso(status.lastScaleTime), metrics: hpaMetrics(spec, status) },
    },
    specHash: null,
  };
}

function normalizeNamespace(raw: Raw): Partial<K8sObjectInput> {
  const phase = str(obj(raw.status).phase) ?? 'Active';
  return { status: phase, health: phase === 'Active' ? 'ok' : 'warning', unhealthySince: null, summary: { phase }, specHash: null };
}

// ---------------------------------------------------------------- entry points

/** The kind of a raw object: its own `kind`, else the k8sobjects `k8s.resource.name` attribute. */
export function objectKind(raw: Raw, resourceName?: string | null): K8sKind | null {
  const kind = str(raw.kind);
  if (kind) return isK8sKind(kind) ? kind : null;
  return (resourceName && K8S_RESOURCE_KINDS[resourceName.toLowerCase()]) || null;
}

const NORMALIZERS: Record<K8sKind, (raw: Raw, meta: Raw, labels: Record<string, string>, annotations: Record<string, string>) => Partial<K8sObjectInput>> = {
  Pod: (raw, meta, labels) => normalizePod(raw, meta, labels),
  Node: (raw, _meta, labels) => normalizeNode(raw, labels),
  Deployment: (raw, _meta, labels, annotations) => normalizeDeployment(raw, labels, annotations),
  StatefulSet: (raw, _meta, labels, annotations) => normalizeStatefulSet(raw, labels, annotations),
  DaemonSet: (raw, _meta, labels, annotations) => normalizeDaemonSet(raw, labels, annotations),
  ReplicaSet: (raw, _meta, labels, annotations) => normalizeReplicaSet(raw, labels, annotations),
  Job: (raw, _meta, labels, annotations) => normalizeJob(raw, labels, annotations),
  CronJob: (raw, _meta, labels, annotations) => normalizeCronJob(raw, labels, annotations),
  Service: (raw) => normalizeService(raw),
  Ingress: (raw) => normalizeIngress(raw),
  PersistentVolumeClaim: (raw, meta) => normalizePvc(raw, meta),
  HorizontalPodAutoscaler: (raw) => normalizeHpa(raw),
  Namespace: (raw) => normalizeNamespace(raw),
};

/** Normalizes one raw object; null when it is not a supported kind or has no usable name. */
export function normalizeObject(raw: unknown, resourceName?: string | null): K8sObjectInput | null {
  const o = obj(raw);
  const kind = objectKind(o, resourceName);
  if (!kind) return null;
  const meta = obj(o.metadata);
  const name = str(meta.name);
  if (!name || name.length > K8S_LIMITS.maxNameLength) return null;
  const labels = capMap(meta.labels, K8S_LIMITS.maxLabels, K8S_LIMITS.maxLabelValue);
  const annotations = capMap(meta.annotations, K8S_LIMITS.maxAnnotations, K8S_LIMITS.maxAnnotationValue, (k) => SKIPPED_ANNOTATIONS.has(k));
  const namespace = kind === 'Node' || kind === 'Namespace' ? '' : (str(meta.namespace) ?? 'default');
  const part = NORMALIZERS[kind](o, meta, labels, annotations);
  const owner = controllerOwner(meta);
  const workload = resolveWorkload(kind, name, owner, labels);
  const summary = part.summary ?? {};
  if (kind === 'Pod') {
    summary.apmService = serviceOf(labels, annotations);
    summary.env = envOf(labels, annotations);
    summary.version = versionOf(labels, annotations, summary.images);
  }
  return {
    kind,
    namespace,
    name,
    uid: str(meta.uid),
    resourceVersion: str(meta.resourceVersion),
    ownerKind: owner?.kind ?? null,
    ownerName: owner?.name ?? null,
    workloadKind: workload?.kind ?? null,
    workloadName: workload?.name ?? null,
    node: part.node ?? (kind === 'Node' ? name : null),
    labels,
    annotations,
    summary,
    specHash: part.specHash ?? null,
    status: part.status ?? 'Unknown',
    health: part.health ?? 'neutral',
    restarts: part.restarts ?? 0,
    createdAt: parseTime(meta.creationTimestamp),
    terminating: !!meta.deletionTimestamp,
    unhealthySince: part.unhealthySince ?? null,
  };
}

// ---------------------------------------------------------------- Kubernetes events

export interface K8sEventInput {
  uid: string | null;
  resourceVersion: string | null;
  namespace: string;
  /** Event time (epoch ms): the last occurrence. */
  timestamp: number;
  /** First occurrence (epoch ms), at most `timestamp`. */
  firstTimestamp: number;
  type: 'Normal' | 'Warning';
  reason: string;
  message: string;
  count: number;
  /** Reporting component ("kubelet", "default-scheduler", "deployment-controller"). */
  source: string | null;
  /** Node reported by the source (kubelet events). */
  sourceHost: string | null;
  object: { kind: string; name: string; namespace: string; uid: string | null; fieldPath: string | null } | null;
}

/** Whether a raw object is a Kubernetes Event (core/v1 or events.k8s.io/v1). */
export function isEventObject(raw: unknown, resourceName?: string | null): boolean {
  const o = obj(raw);
  if (o.kind === 'Event') return true;
  if (str(o.kind)) return false;
  if (resourceName === 'events') return true;
  return !!(o.involvedObject || o.regarding) && typeof o.reason === 'string';
}

export function normalizeEvent(raw: unknown, observedAt: number): K8sEventInput | null {
  const o = obj(raw);
  const meta = obj(o.metadata);
  const regarding = obj(o.regarding ?? o.involvedObject);
  const series = obj(o.series);
  const reason = str(o.reason);
  if (!reason && !str(o.note) && !str(o.message)) return null;
  const timestamp =
    parseTime(series.lastObservedTime) ??
    parseTime(o.lastTimestamp) ??
    parseTime(o.deprecatedLastTimestamp) ??
    parseTime(o.eventTime) ??
    parseTime(o.firstTimestamp) ??
    parseTime(o.deprecatedFirstTimestamp) ??
    parseTime(meta.creationTimestamp) ??
    observedAt;
  const first = parseTime(o.firstTimestamp) ?? parseTime(o.deprecatedFirstTimestamp) ?? parseTime(o.eventTime) ?? parseTime(meta.creationTimestamp) ?? timestamp;
  const source = obj(o.source ?? o.deprecatedSource);
  const objKind = str(regarding.kind);
  const objName = str(regarding.name);
  let message = str(o.note) ?? str(o.message) ?? '';
  if (message.length > 4000) message = `${message.slice(0, 3999)}…`;
  return {
    uid: str(meta.uid),
    resourceVersion: str(meta.resourceVersion),
    namespace: str(meta.namespace) ?? str(regarding.namespace) ?? '',
    timestamp,
    firstTimestamp: Math.min(first, timestamp),
    type: o.type === 'Warning' ? 'Warning' : 'Normal',
    reason: reason ?? 'Unknown',
    message,
    count: Math.max(1, int(series.count) ?? int(o.count) ?? int(o.deprecatedCount) ?? 1),
    source: str(o.reportingController) ?? str(o.reportingComponent) ?? str(source.component),
    sourceHost: str(source.host),
    object: objKind && objName ? { kind: objKind, name: objName, namespace: str(regarding.namespace) ?? '', uid: str(regarding.uid), fieldPath: str(regarding.fieldPath) } : null,
  };
}
