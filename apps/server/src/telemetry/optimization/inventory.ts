// Workload and node inventory (WorkloadInventorySource): the objects the Kubernetes integration
// watches (k8s_objects), then the latest uploaded `kubectl get -o json` snapshot of each cluster it
// does not watch, then workloads and nodes seen in container metric tags for the remaining clusters.
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { k8sObjects, rightsizingSnapshots } from '../../db/schema';
import { currentKeys } from '../../lib/former-name';
import { errorMessage } from '../../lib/util';
import type { K8sResources, K8sSummary } from '../../shared/kubernetes';
import { parseCpu, parseMemory, type Resources, type WorkloadKind } from '../../shared/optimization';
import { query } from '../metrics/db';
import { metricExpr, metricSeries, SCHEMES, tagOf, workloadOfTags, type MetricScheme, type SchemeMetric } from './metrics';
import { instanceSpec, normalizeProvider, parseInstanceType } from './pricing';
import type { InvContainer, InvHpa, InvNode, InvWorkload, Inventory, WorkloadInventorySource } from './types';

type Obj = Record<string, unknown>;
const GIB = 2 ** 30;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

function strMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(obj(v))) if (typeof val === 'string') out[k] = val;
  return out;
}

/** Node labels naming the pool (managed node groups, Karpenter, GKE, AKS). */
export const POOL_LABELS = [
  'eks.amazonaws.com/nodegroup',
  'alpha.eksctl.io/nodegroup-name',
  'karpenter.sh/nodepool',
  'karpenter.sh/provisioner-name',
  'cloud.google.com/gke-nodepool',
  'kubernetes.azure.com/agentpool',
  'agentpool',
  'node-pool',
  'nodepool',
];
const INSTANCE_LABELS = ['node.kubernetes.io/instance-type', 'beta.kubernetes.io/instance-type'];
const ZONE_LABELS = ['topology.kubernetes.io/zone', 'failure-domain.beta.kubernetes.io/zone'];
const REGION_LABELS = ['topology.kubernetes.io/region', 'failure-domain.beta.kubernetes.io/region'];
const ARCH_LABELS = ['kubernetes.io/arch', 'beta.kubernetes.io/arch'];
const SERVICE_LABELS = ['tags.datadoghq.com/service', 'app.kubernetes.io/name', 'app.kubernetes.io/instance', 'app', 'k8s-app'];

/** Workload annotations: `true` when every image is also published for arm64, and the APM service. */
export const MULTI_ARCH_ANNOTATION = 'optimization.opsvorn.com/multi-arch';
export const SERVICE_ANNOTATION = 'optimization.opsvorn.com/service';

const firstLabel = (labels: Record<string, string>, keys: string[]) => {
  for (const k of keys) if (labels[k]) return labels[k]!;
  return null;
};

const resourcesOf = (v: unknown): Resources => ({ cpu: parseCpu(obj(v).cpu), memory: parseMemory(obj(v).memory) });

function containersOf(podSpec: Obj): InvContainer[] {
  const list = Array.isArray(podSpec.containers) ? podSpec.containers.filter(isObj) : [];
  return list.map((c, i) => ({
    name: str(c.name) ?? `container-${i}`,
    image: str(c.image),
    requests: resourcesOf(obj(c.resources).requests),
    limits: resourcesOf(obj(c.resources).limits),
  }));
}

function podSpecOf(kind: string, spec: Obj): Obj {
  if (kind === 'CronJob') return obj(obj(obj(obj(spec.jobTemplate).spec).template).spec);
  if (kind === 'Pod') return spec;
  return obj(obj(spec.template).spec);
}

function templateLabels(kind: string, spec: Obj): Record<string, string> {
  if (kind === 'CronJob') return strMap(obj(obj(obj(obj(spec.jobTemplate).spec).template).metadata).labels);
  if (kind === 'Pod') return {};
  return strMap(obj(obj(spec.template).metadata).labels);
}

/** Items of a `kubectl get -o json` List (nested Lists too), a bare array or one object. */
export function kubeItems(content: unknown): Obj[] {
  if (Array.isArray(content)) return content.flatMap(kubeItems);
  if (!isObj(content)) return [];
  if (Array.isArray(content.items)) return content.items.flatMap(kubeItems);
  return typeof content.kind === 'string' ? [content] : [];
}

function ownerOf(meta: Obj): { kind: string; name: string } | null {
  const refs = Array.isArray(meta.ownerReferences) ? meta.ownerReferences.filter(isObj) : [];
  const ref = refs.find((r) => r.controller === true) ?? refs[0];
  const kind = ref ? str(ref.kind) : null;
  const name = ref ? str(ref.name) : null;
  return kind && name ? { kind, name } : null;
}

function providerOf(providerId: string | null, labels: Record<string, string>): string | null {
  const scheme = providerId ? /^([a-z]+):\/\//.exec(providerId)?.[1] : null;
  if (scheme) return normalizeProvider(scheme === 'gce' ? 'gcp' : scheme) ?? scheme;
  const keys = Object.keys(labels).join(' ');
  if (keys.includes('eks.amazonaws.com') || keys.includes('k8s.amazonaws.com')) return 'aws';
  if (keys.includes('cloud.google.com')) return 'gcp';
  if (keys.includes('kubernetes.azure.com')) return 'azure';
  return null;
}

export function parseNodeObject(item: Obj, cluster: string, source: string): InvNode | null {
  const meta = obj(item.metadata);
  const name = str(meta.name);
  if (!name) return null;
  const labels = strMap(meta.labels);
  const status = obj(item.status);
  const instanceType = firstLabel(labels, INSTANCE_LABELS);
  const capacity = resourcesOf(status.capacity);
  const allocatable = resourcesOf(status.allocatable);
  return {
    cluster,
    name,
    pool: firstLabel(labels, POOL_LABELS) ?? instanceType ?? 'default',
    instanceType,
    provider: providerOf(str(obj(item.spec).providerID), labels),
    region: firstLabel(labels, REGION_LABELS),
    zone: firstLabel(labels, ZONE_LABELS),
    arch: firstLabel(labels, ARCH_LABELS) ?? str(obj(status.nodeInfo).architecture),
    capacity,
    allocatable: { cpu: allocatable.cpu ?? capacity.cpu, memory: allocatable.memory ?? capacity.memory },
    requested: null,
    pods: null,
    daemonOnly: null,
    labels,
    source,
  };
}

function hpaOf(item: Obj): { namespace: string; target: { kind: string; name: string }; hpa: InvHpa } | null {
  const meta = obj(item.metadata);
  const spec = obj(item.spec);
  const ref = obj(spec.scaleTargetRef);
  const name = str(meta.name);
  const kind = str(ref.kind);
  const target = str(ref.name);
  if (!name || !kind || !target) return null;
  let targetCpu = int(spec.targetCPUUtilizationPercentage);
  for (const m of Array.isArray(spec.metrics) ? spec.metrics.filter(isObj) : []) {
    const res = obj(m.resource);
    const util = int(obj(res.target).averageUtilization) ?? int(res.targetAverageUtilization);
    if (str(m.type) === 'Resource' && str(res.name) === 'cpu' && util !== null) targetCpu = util;
  }
  return {
    namespace: str(meta.namespace) ?? 'default',
    target: { kind, name: target },
    hpa: { name, min: int(spec.minReplicas) ?? 1, max: int(spec.maxReplicas), targetCpu },
  };
}

const sumResources = (list: Resources[]): Resources => ({
  cpu: list.reduce((s, r) => s + (r.cpu ?? 0), 0),
  memory: list.reduce((s, r) => s + (r.memory ?? 0), 0),
});

/** Workloads, HPAs and nodes of one cluster from `kubectl get -o json` output. Pure. */
export function parseKubernetesSnapshot(content: unknown, cluster: string, source = 'snapshot'): Inventory {
  const warnings: string[] = [];
  const workloads = new Map<string, InvWorkload>();
  const nodes = new Map<string, InvNode>();
  const rsOwner = new Map<string, string>();
  const jobOwner = new Map<string, string>();
  const hpas: NonNullable<ReturnType<typeof hpaOf>>[] = [];
  const pods: Array<{ namespace: string; name: string; owner: { kind: string; name: string } | null; node: string | null; requests: Resources; hash: string | null }> = [];
  const nodeSelectors = new Map<string, Record<string, string>>();

  const addWorkload = (kind: WorkloadKind, item: Obj) => {
    const meta = obj(item.metadata);
    const spec = obj(item.spec);
    const name = str(meta.name)!;
    const namespace = str(meta.namespace) ?? 'default';
    const podSpec = podSpecOf(kind, spec);
    const containers = containersOf(podSpec);
    if (!containers.length) {
      warnings.push(`${kind} ${namespace}/${name} has no containers`);
      return;
    }
    const labels = { ...templateLabels(kind, spec), ...strMap(meta.labels) };
    const annotations = currentKeys(strMap(meta.annotations));
    const status = obj(item.status);
    const replicas =
      kind === 'DaemonSet'
        ? int(status.desiredNumberScheduled)
        : kind === 'CronJob'
          ? (int(obj(obj(spec.jobTemplate).spec).parallelism) ?? 1)
          : kind === 'Job'
            ? (int(spec.parallelism) ?? 1)
            : kind === 'Pod'
              ? 1
              : (int(spec.replicas) ?? 1);
    const selector = strMap(podSpec.nodeSelector);
    const arch = selector['kubernetes.io/arch'];
    const multi = annotations[MULTI_ARCH_ANNOTATION];
    const key = `${kind}/${namespace}/${name}`;
    nodeSelectors.set(key, selector);
    workloads.set(key, {
      cluster,
      namespace,
      kind,
      name,
      labels,
      containers,
      replicas,
      hpa: null,
      pool: firstLabel(selector, POOL_LABELS),
      service: annotations[SERVICE_ANNOTATION] ?? firstLabel(labels, SERVICE_LABELS) ?? name,
      multiArch: multi === 'true' || arch === 'arm64' ? true : multi === 'false' ? false : null,
      source,
    });
  };

  for (const item of kubeItems(content)) {
    const kind = str(item.kind);
    const meta = obj(item.metadata);
    const name = str(meta.name);
    if (!kind || !name) continue;
    const namespace = str(meta.namespace) ?? 'default';
    const owner = ownerOf(meta);
    try {
      switch (kind) {
        case 'Deployment':
        case 'StatefulSet':
        case 'DaemonSet':
        case 'CronJob':
          addWorkload(kind, item);
          break;
        case 'ReplicaSet':
          if (owner?.kind === 'Deployment') rsOwner.set(`${namespace}/${name}`, owner.name);
          else if (!owner) addWorkload('ReplicaSet', item);
          break;
        case 'Job':
          if (owner?.kind === 'CronJob') jobOwner.set(`${namespace}/${name}`, owner.name);
          else if (!owner) addWorkload('Job', item);
          break;
        case 'Pod': {
          const spec = obj(item.spec);
          const phase = str(obj(item.status).phase);
          if (phase !== 'Succeeded' && phase !== 'Failed') {
            pods.push({
              namespace,
              name,
              owner,
              node: str(spec.nodeName),
              requests: sumResources(containersOf(spec).map((c) => c.requests)),
              hash: strMap(meta.labels)['pod-template-hash'] ?? null,
            });
          }
          if (!owner) addWorkload('Pod', item);
          break;
        }
        case 'HorizontalPodAutoscaler': {
          const h = hpaOf(item);
          if (h) hpas.push(h);
          break;
        }
        case 'Node': {
          const n = parseNodeObject(item, cluster, source);
          if (n) nodes.set(n.name, n);
          break;
        }
        default:
          break;
      }
    } catch (err) {
      warnings.push(`${kind} ${namespace}/${name}: ${errorMessage(err)}`);
    }
  }

  for (const h of hpas) {
    const w = workloads.get(`${h.target.kind}/${h.namespace}/${h.target.name}`);
    if (w) w.hpa = h.hpa;
  }

  // Pod placement: requests per node, DaemonSet-only nodes and each workload's usual pool.
  const perNode = new Map<string, { requests: Resources[]; pods: number; daemon: number }>();
  const poolVotes = new Map<string, Map<string, number>>();
  for (const p of pods) {
    let wKey: string | null = null;
    if (p.owner?.kind === 'ReplicaSet') {
      const dep = rsOwner.get(`${p.namespace}/${p.owner.name}`) ?? (p.hash && p.owner.name.endsWith(`-${p.hash}`) ? p.owner.name.slice(0, -(p.hash.length + 1)) : null);
      wKey = dep ? `Deployment/${p.namespace}/${dep}` : `ReplicaSet/${p.namespace}/${p.owner.name}`;
    } else if (p.owner?.kind === 'Job') {
      const cron = jobOwner.get(`${p.namespace}/${p.owner.name}`) ?? /^(.+)-\d{8,10}$/.exec(p.owner.name)?.[1] ?? null;
      wKey = cron ? `CronJob/${p.namespace}/${cron}` : `Job/${p.namespace}/${p.owner.name}`;
    } else if (p.owner) {
      wKey = `${p.owner.kind}/${p.namespace}/${p.owner.name}`;
    } else {
      wKey = `Pod/${p.namespace}/${p.name}`;
    }
    if (!p.node) continue;
    const slot = perNode.get(p.node) ?? { requests: [], pods: 0, daemon: 0 };
    slot.requests.push(p.requests);
    slot.pods++;
    if (p.owner?.kind === 'DaemonSet') slot.daemon++;
    perNode.set(p.node, slot);
    const pool = nodes.get(p.node)?.pool;
    if (pool && wKey) {
      const votes = poolVotes.get(wKey) ?? new Map<string, number>();
      votes.set(pool, (votes.get(pool) ?? 0) + 1);
      poolVotes.set(wKey, votes);
    }
  }
  const sawPods = pods.length > 0;
  for (const n of nodes.values()) {
    const slot = perNode.get(n.name);
    n.requested = sawPods ? sumResources(slot?.requests ?? []) : null;
    n.pods = sawPods ? (slot?.pods ?? 0) : null;
    n.daemonOnly = sawPods ? !slot || slot.daemon === slot.pods : null;
  }
  for (const [key, w] of workloads) {
    if (w.pool) continue;
    const votes = [...(poolVotes.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]);
    w.pool = votes[0]?.[0] ?? null;
  }

  return { workloads: [...workloads.values()], nodes: [...nodes.values()], sources: [source], warnings };
}

/** Content and object count to store for an uploaded snapshot; throws on input that holds no objects. */
export function snapshotSummary(content: unknown): { objects: number; kinds: Record<string, number> } {
  const items = kubeItems(content);
  const kinds: Record<string, number> = {};
  for (const it of items) {
    const k = str(it.kind) ?? '?';
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  return { objects: items.length, kinds };
}

// ---------------------------------------------------------------- metric tags

interface SeenWorkload {
  w: InvWorkload;
  scheme: MetricScheme;
}

/** Node label keys as Prometheus `labelmap` writes them (`node.kubernetes.io/instance-type` → `node_kubernetes_io_instance_type`). */
const promKeys = (keys: readonly string[]) => keys.map((k) => k.replace(/[^A-Za-z0-9_]/g, '_'));
const NODE_TAGS = {
  type: ['instance-type', 'instance_type', 'host.type', 'cloud.instance.type', ...INSTANCE_LABELS, ...promKeys(INSTANCE_LABELS)],
  pool: ['nodegroup', 'eks_nodegroup', 'node_pool', 'nodepool', 'k8s.nodepool.name', ...promKeys(POOL_LABELS)],
  region: ['region', 'cloud.region', ...promKeys(REGION_LABELS)],
  zone: ['zone', 'availability-zone', 'cloud.availability_zone', ...promKeys(ZONE_LABELS)],
  arch: ['arch', 'host.arch', ...promKeys(ARCH_LABELS)],
};

/** A node seen in a container series' tags, sized from its instance type. */
export function nodeFromTags(cluster: string, name: string, tags: Record<string, unknown>, source: string): InvNode {
  const type = tagOf(tags, NODE_TAGS.type);
  const spec = instanceSpec(type);
  return {
    cluster,
    name,
    pool: tagOf(tags, NODE_TAGS.pool) ?? type ?? 'default',
    instanceType: type,
    provider: spec?.provider ?? parseInstanceType(type ?? '')?.provider ?? normalizeProvider(tagOf(tags, ['cloud_provider', 'cloud.provider'])),
    region: tagOf(tags, NODE_TAGS.region),
    zone: tagOf(tags, NODE_TAGS.zone),
    arch: spec?.arch ?? tagOf(tags, NODE_TAGS.arch),
    capacity: { cpu: spec?.vcpu ?? null, memory: spec ? spec.memoryGib * GIB : null },
    allocatable: { cpu: spec?.vcpu ?? null, memory: spec ? spec.memoryGib * GIB : null },
    requested: null,
    pods: null,
    daemonOnly: null,
    labels: {},
    source,
  };
}

const latestValue = (points: Array<[number, number | null]>) => {
  for (let i = points.length - 1; i >= 0; i--) if (points[i]![1] !== null) return points[i]![1];
  return null;
};

/** Latest request or limit per (workload, container) from a scheme's resource metrics. */
async function resourceValues(ctx: Ctx, scheme: MetricScheme, metrics: SchemeMetric[], range: { from: number; to: number }, warnings: string[]) {
  const out = new Map<string, number>();
  const by = [...scheme.tags.cluster, ...scheme.tags.namespace, ...scheme.tags.workload.map(([, k]) => k), ...scheme.tags.container];
  if (!scheme.tags.workload.length) by.push(...scheme.tags.pod);
  for (const m of metrics) {
    const res = await metricSeries(ctx, metricExpr(m, [], by), { from: Math.max(range.from, range.to - 6 * 3_600_000), to: range.to, step: 300_000 }, warnings);
    for (const s of res.series) {
      const wl = workloadOfTags(scheme, s.group);
      const v = latestValue(s.points);
      if (!wl || v === null) continue;
      const key = `${tagOf(s.group, scheme.tags.cluster) ?? 'default'}/${tagOf(s.group, scheme.tags.namespace) ?? 'default'}/${wl.kind}/${wl.name}/${tagOf(s.group, scheme.tags.container) ?? ''}`;
      if (!out.has(key)) out.set(key, v * m.scale);
    }
    if (out.size) break;
  }
  return out;
}

/** Workloads and nodes from container metric tags, for clusters not in `skip`. */
export async function inventoryFromMetrics(ctx: Ctx, range: { from: number; to: number }, skip: Set<string>): Promise<Inventory> {
  const warnings: string[] = [];
  const sources: string[] = [];
  const seen = new Map<string, SeenWorkload>();
  const nodes = new Map<string, InvNode>();
  const since = new Date(range.from);
  for (const scheme of SCHEMES) {
    const names = [...scheme.cpu, ...scheme.memory].map((m) => m.name);
    let rowsRes: Array<{ tags: unknown }> = [];
    try {
      rowsRes = await query<{ tags: unknown }>(
        ctx,
        sql`select tags from metric_series where name in (${sql.join(names.map((n) => sql`${n}`), sql`, `)}) and last_seen_at >= ${since} limit 20000`,
      );
    } catch (err) {
      warnings.push(`metric series lookup failed: ${errorMessage(err)}`);
      continue;
    }
    let used = false;
    for (const r of rowsRes) {
      const tags = (typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags) as Record<string, string>;
      const cluster = tagOf(tags, scheme.tags.cluster) ?? 'default';
      if (skip.has(cluster)) continue;
      const namespace = tagOf(tags, scheme.tags.namespace);
      const container = tagOf(tags, scheme.tags.container);
      const wl = workloadOfTags(scheme, tags);
      if (!namespace || !container || container === 'POD' || !wl) continue;
      used = true;
      const key = `${cluster}/${namespace}/${wl.kind}/${wl.name}`;
      let entry = seen.get(key);
      if (!entry) {
        entry = {
          scheme,
          w: {
            cluster,
            namespace,
            kind: wl.kind,
            name: wl.name,
            labels: {},
            containers: [],
            replicas: null,
            hpa: null,
            pool: null,
            service: tagOf(tags, ['service', 'service.name']) ?? wl.name,
            multiArch: null,
            source: `metrics:${scheme.name}`,
          },
        };
        seen.set(key, entry);
      }
      if (!entry.w.containers.some((c) => c.name === container)) {
        entry.w.containers.push({ name: container, image: tagOf(tags, ['image_name', 'container.image.name', 'image']), requests: { cpu: null, memory: null }, limits: { cpu: null, memory: null } });
      }
      const node = tagOf(tags, scheme.tags.node);
      if (node && !nodes.has(`${cluster}/${node}`)) nodes.set(`${cluster}/${node}`, nodeFromTags(cluster, node, tags, `metrics:${scheme.name}`));
    }
    if (!used) continue;
    sources.push(`metrics:${scheme.name}`);
    const fill = async (metrics: SchemeMetric[], set: (c: InvContainer, v: number) => void) => {
      const values = await resourceValues(ctx, scheme, metrics, range, warnings);
      for (const [key, { w }] of seen) {
        if (w.source !== `metrics:${scheme.name}`) continue;
        for (const c of w.containers) {
          const v = values.get(`${key}/${c.name}`);
          if (v !== undefined) set(c, v);
        }
      }
    };
    await fill(scheme.cpuRequest, (c, v) => (c.requests.cpu = v));
    await fill(scheme.memoryRequest, (c, v) => (c.requests.memory = v));
    await fill(scheme.cpuLimit, (c, v) => (c.limits.cpu = v));
    await fill(scheme.memoryLimit, (c, v) => (c.limits.memory = v));
  }
  return { workloads: [...seen.values()].map((s) => s.w), nodes: [...nodes.values()], sources, warnings };
}

// ---------------------------------------------------------------- sources

/** Latest manifests snapshot per cluster. */
export async function latestManifestSnapshots(ctx: Ctx): Promise<Array<{ id: string; cluster: string; content: unknown; createdAt: Date }>> {
  const list = await ctx.db
    .select({ id: rightsizingSnapshots.id, cluster: rightsizingSnapshots.cluster, createdAt: rightsizingSnapshots.createdAt })
    .from(rightsizingSnapshots)
    .where(eq(rightsizingSnapshots.kind, 'manifests'))
    .orderBy(desc(rightsizingSnapshots.createdAt))
    .limit(200);
  const latest = new Map<string, { id: string; createdAt: Date }>();
  for (const s of list) {
    const cluster = s.cluster ?? 'default';
    if (!latest.has(cluster)) latest.set(cluster, { id: s.id, createdAt: s.createdAt });
  }
  const out: Array<{ id: string; cluster: string; content: unknown; createdAt: Date }> = [];
  for (const [cluster, s] of latest) {
    const [row] = await ctx.db.select({ content: rightsizingSnapshots.content }).from(rightsizingSnapshots).where(eq(rightsizingSnapshots.id, s.id));
    if (row) out.push({ id: s.id, cluster, content: row.content, createdAt: s.createdAt });
  }
  return out;
}

// ------------------------------------------------------------ live Kubernetes objects

const K8S_INVENTORY_KINDS = ['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob', 'Job', 'ReplicaSet', 'Pod', 'Node', 'HorizontalPodAutoscaler'];
/** Kinds that are workloads even when owned; Jobs, ReplicaSets and Pods only count without an owner. */
const TOP_WORKLOAD_KINDS: ReadonlySet<string> = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob']);
const k8sResources = (r: K8sResources | null | undefined): Resources => ({ cpu: r?.cpu ?? null, memory: r?.memory ?? null });

/** CPU utilisation target from the normalized HPA metrics ("cpu 91%/70%" → 70). */
export function hpaCpuTarget(metrics: string[] | undefined): number | null {
  for (const m of metrics ?? []) {
    const hit = /^cpu \S+\/(\d+)%$/.exec(m);
    if (hit) return Number(hit[1]);
  }
  return null;
}

interface K8sInvRow {
  kind: string;
  namespace: string;
  name: string;
  ownerKind: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  node: string | null;
  labels: Record<string, string> | null;
  annotations: Record<string, string> | null;
  summary: K8sSummary | null;
  lastSeenAt: Date;
}

/** Inventory of one watched cluster from its live objects. Pure. */
export function kubernetesClusterInventory(cluster: string, rows: K8sInvRow[]): Inventory {
  const source = `kubernetes:${cluster}`;
  const warnings: string[] = [];
  const nodes = new Map<string, InvNode>();
  const workloads = new Map<string, InvWorkload>();
  const selectors = new Map<string, Record<string, string>>();
  const podsByWorkload = new Map<string, K8sInvRow>();
  const pods: Array<{ key: string; node: string | null; requests: Resources; daemon: boolean }> = [];
  const hpas: K8sInvRow[] = [];
  const isWorkload = (r: K8sInvRow) => TOP_WORKLOAD_KINDS.has(r.kind) || ((r.kind === 'Job' || r.kind === 'ReplicaSet' || r.kind === 'Pod') && !r.ownerKind);
  const podContainers = (s: K8sSummary): InvContainer[] =>
    (s.containers ?? []).filter((c) => !c.init).map((c) => ({ name: c.name, image: c.image || null, requests: k8sResources(c.requests), limits: k8sResources(c.limits) }));

  for (const r of rows) {
    const s = r.summary ?? {};
    if (r.kind === 'Node') {
      const labels = r.labels ?? {};
      const instanceType = s.instanceType ?? firstLabel(labels, INSTANCE_LABELS);
      const capacity = k8sResources(s.capacity);
      const allocatable = k8sResources(s.allocatable);
      nodes.set(r.name, {
        cluster,
        name: r.name,
        pool: firstLabel(labels, POOL_LABELS) ?? instanceType ?? 'default',
        instanceType,
        provider: providerOf(s.providerId ?? null, labels),
        region: s.region ?? firstLabel(labels, REGION_LABELS),
        zone: s.zone ?? firstLabel(labels, ZONE_LABELS),
        arch: s.arch ?? firstLabel(labels, ARCH_LABELS),
        capacity,
        allocatable: { cpu: allocatable.cpu ?? capacity.cpu, memory: allocatable.memory ?? capacity.memory },
        requested: null,
        pods: null,
        daemonOnly: null,
        labels,
        source,
      });
    } else if (r.kind === 'HorizontalPodAutoscaler') {
      hpas.push(r);
    } else if (r.kind === 'Pod' && s.phase !== 'Succeeded' && s.phase !== 'Failed') {
      const key = r.ownerKind && r.workloadKind && r.workloadName ? `${r.workloadKind}/${r.namespace}/${r.workloadName}` : `Pod/${r.namespace}/${r.name}`;
      pods.push({ key, node: r.node, requests: k8sResources(s.requests), daemon: r.workloadKind === 'DaemonSet' });
      const seen = podsByWorkload.get(key);
      const running = (p: K8sInvRow) => (p.summary?.phase === 'Running' ? 1 : 0);
      if (!seen || running(r) > running(seen) || (running(r) === running(seen) && r.lastSeenAt > seen.lastSeenAt)) podsByWorkload.set(key, r);
    }
  }

  for (const r of rows) {
    if (!isWorkload(r)) continue;
    const s = r.summary ?? {};
    const kind = r.kind as WorkloadKind;
    const key = `${kind}/${r.namespace}/${r.name}`;
    const pod = podsByWorkload.get(key);
    const containers: InvContainer[] = kind === 'Pod' ? podContainers(s) : s.templateContainers?.length ? s.templateContainers.map((c) => ({ name: c.name, image: c.image, requests: k8sResources(c.requests), limits: k8sResources(c.limits) })) : pod?.summary ? podContainers(pod.summary) : [];
    if (!containers.length) {
      warnings.push(`${kind} ${r.namespace}/${r.name}: no container spec yet`);
      continue;
    }
    const labels = r.labels ?? {};
    const annotations = currentKeys(r.annotations ?? {});
    const selector = s.nodeSelector ?? {};
    const multi = annotations[MULTI_ARCH_ANNOTATION];
    const replicas = kind === 'Pod' ? 1 : kind === 'CronJob' ? 1 : kind === 'Job' ? (s.job?.parallelism ?? 1) : (s.replicas?.desired ?? 1);
    selectors.set(key, selector);
    workloads.set(key, {
      cluster,
      namespace: r.namespace,
      kind,
      name: r.name,
      labels,
      containers,
      replicas,
      hpa: null,
      pool: firstLabel(selector, POOL_LABELS),
      service: annotations[SERVICE_ANNOTATION] ?? s.apmService ?? firstLabel(labels, SERVICE_LABELS) ?? r.name,
      multiArch: multi === 'true' || selector['kubernetes.io/arch'] === 'arm64' ? true : multi === 'false' ? false : null,
      source,
    });
  }

  for (const r of hpas) {
    const h = r.summary?.hpa;
    const w = h ? workloads.get(`${h.target.kind}/${r.namespace}/${h.target.name}`) : undefined;
    if (h && w) w.hpa = { name: r.name, min: h.min ?? 1, max: h.max, targetCpu: hpaCpuTarget(h.metrics) };
  }

  // Pod placement: requests per node, DaemonSet-only nodes and each workload's usual pool.
  const perNode = new Map<string, { requests: Resources[]; pods: number; daemon: number }>();
  const poolVotes = new Map<string, Map<string, number>>();
  for (const p of pods) {
    if (!p.node) continue;
    const slot = perNode.get(p.node) ?? { requests: [], pods: 0, daemon: 0 };
    slot.requests.push(p.requests);
    slot.pods++;
    if (p.daemon) slot.daemon++;
    perNode.set(p.node, slot);
    const pool = nodes.get(p.node)?.pool;
    if (pool) {
      const votes = poolVotes.get(p.key) ?? new Map<string, number>();
      votes.set(pool, (votes.get(pool) ?? 0) + 1);
      poolVotes.set(p.key, votes);
    }
  }
  const sawPods = pods.length > 0;
  for (const n of nodes.values()) {
    const slot = perNode.get(n.name);
    n.requested = sawPods ? sumResources(slot?.requests ?? []) : null;
    n.pods = sawPods ? (slot?.pods ?? 0) : null;
    n.daemonOnly = sawPods ? !slot || slot.daemon === slot.pods : null;
  }
  for (const [key, w] of workloads) {
    if (w.pool) continue;
    const votes = [...(poolVotes.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]);
    w.pool = votes[0]?.[0] ?? null;
  }
  return { workloads: [...workloads.values()], nodes: [...nodes.values()], sources: [source], warnings };
}

/**
 * Workloads, HPAs and nodes of the clusters the Kubernetes integration watches: live objects from
 * its snapshots and watch events (objects only known from metrics are left to the metric
 * inventory). A cluster counts as watched once it has a live workload.
 */
export async function inventoryFromKubernetes(ctx: Ctx): Promise<Inventory & { clusters: string[] }> {
  const rows = await ctx.db
    .select({
      cluster: k8sObjects.cluster,
      kind: k8sObjects.kind,
      namespace: k8sObjects.namespace,
      name: k8sObjects.name,
      ownerKind: k8sObjects.ownerKind,
      workloadKind: k8sObjects.workloadKind,
      workloadName: k8sObjects.workloadName,
      node: k8sObjects.node,
      labels: k8sObjects.labels,
      annotations: k8sObjects.annotations,
      summary: k8sObjects.summary,
      lastSeenAt: k8sObjects.lastSeenAt,
    })
    .from(k8sObjects)
    .where(and(isNull(k8sObjects.deletedAt), ne(k8sObjects.source, 'metrics'), inArray(k8sObjects.kind, K8S_INVENTORY_KINDS)));
  const byCluster = new Map<string, K8sInvRow[]>();
  for (const { cluster, ...r } of rows) {
    const list = byCluster.get(cluster) ?? [];
    list.push(r);
    byCluster.set(cluster, list);
  }
  const out: Inventory & { clusters: string[] } = { workloads: [], nodes: [], sources: [], warnings: [], clusters: [] };
  for (const [cluster, list] of [...byCluster].sort((a, b) => a[0].localeCompare(b[0]))) {
    const inv = kubernetesClusterInventory(cluster, list);
    if (!inv.workloads.length) continue;
    out.clusters.push(cluster);
    out.workloads.push(...inv.workloads);
    out.nodes.push(...inv.nodes);
    out.sources.push(...inv.sources);
    out.warnings.push(...inv.warnings.slice(0, 20));
  }
  return out;
}

/** Watched clusters first, then snapshots, then metric tags for clusters without either. */
export const defaultInventorySource: WorkloadInventorySource = {
  name: 'kubernetes+snapshots+metrics',
  async inventory(ctx, range) {
    const workloads: InvWorkload[] = [];
    const nodes: InvNode[] = [];
    const sources: string[] = [];
    const warnings: string[] = [];
    const covered = new Set<string>();
    try {
      const live = await inventoryFromKubernetes(ctx);
      for (const c of live.clusters) covered.add(c);
      workloads.push(...live.workloads);
      nodes.push(...live.nodes);
      sources.push(...live.sources);
      warnings.push(...live.warnings);
    } catch (err) {
      warnings.push(`kubernetes: ${errorMessage(err)}`);
    }
    for (const snap of await latestManifestSnapshots(ctx)) {
      if (covered.has(snap.cluster)) continue;
      const inv = parseKubernetesSnapshot(snap.content, snap.cluster, `snapshot:${snap.createdAt.toISOString().slice(0, 10)}`);
      covered.add(snap.cluster);
      workloads.push(...inv.workloads);
      nodes.push(...inv.nodes);
      sources.push(`snapshot:${snap.cluster}`);
      warnings.push(...inv.warnings.slice(0, 20));
    }
    const fromMetrics = await inventoryFromMetrics(ctx, range, covered);
    workloads.push(...fromMetrics.workloads);
    nodes.push(...fromMetrics.nodes);
    sources.push(...fromMetrics.sources);
    warnings.push(...fromMetrics.warnings);
    return { workloads, nodes, sources, warnings };
  },
};

let inventorySource: WorkloadInventorySource = defaultInventorySource;

/** Replaces the inventory source (null restores snapshots plus metric tags). */
export function setWorkloadInventorySource(source: WorkloadInventorySource | null) {
  inventorySource = source ?? defaultInventorySource;
}

export const currentInventorySource = () => inventorySource;
