// Kubernetes objects watched by the cluster agent (k8s_objects): clusters, namespaces, nodes,
// workloads, pods, services, ingresses and volume claims, and how they connect (owners, selectors,
// ingress backends, claims). Ids are the ones APM derives from span attributes, so traces and the
// cluster agent describe the same resources; each object is also known by its posture id
// (k8s://cluster/Kind/namespace/name) so that posture findings land on it.
import { isNull } from 'drizzle-orm';
import { k8sClusters, k8sObjects } from '../../../db/schema';
import type { EdgeInput, HealthStatus, HealthValue, ResourceInput } from '../../../shared/cloudmap';
import type { K8sSummary } from '../../../shared/kubernetes';
import type { HealthOverlaySource, ResourceSource } from '../registry';
import { clusterId, deploymentId, namespaceId, podId, serviceId } from './apm';
import { hostId } from './hosts';

export const k8sServiceId = (cluster: string, ns: string, name: string) => `k8s:svc:${cluster}/${ns}/${name}`;
export const k8sIngressId = (cluster: string, ns: string, name: string) => `k8s:ingress:${cluster}/${ns}/${name}`;
export const k8sPvcId = (cluster: string, ns: string, name: string) => `k8s:pvc:${cluster}/${ns}/${name}`;
/** The id posture scans give Kubernetes objects (security/posture/collectors/kubernetes.ts). */
export const k8sPostureId = (cluster: string, kind: string, ns: string, name: string) => (ns ? `k8s://${cluster}/${kind}/${ns}/${name}` : `k8s://${cluster}/${kind}/${name}`);

const CLOUD_PROVIDERS = new Set(['aws', 'gcp', 'azure']);
/** Labels that differ per pod or revision (hashes, generated names): not tags. */
const VOLATILE_LABELS = new Set([
  'pod-template-hash',
  'controller-revision-hash',
  'pod-template-generation',
  'controller-uid',
  'job-name',
  'batch.kubernetes.io/controller-uid',
  'batch.kubernetes.io/job-name',
  'statefulset.kubernetes.io/pod-name',
  'apps.kubernetes.io/pod-index',
  'kubernetes.io/metadata.name',
]);
const WORKLOAD_TYPES: Record<string, string> = {
  Deployment: 'k8s.deployment',
  StatefulSet: 'k8s.statefulset',
  DaemonSet: 'k8s.daemonset',
  CronJob: 'k8s.cronjob',
  Job: 'k8s.job',
};
/** APM names every workload k8s:deploy:… (span attributes say deployment, statefulset or daemonset). */
const SHARED_ID_ORDER = ['Deployment', 'StatefulSet', 'DaemonSet'];

export interface K8sRow {
  cluster: string;
  kind: string;
  namespace: string;
  name: string;
  ownerKind: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  node: string | null;
  labels: Record<string, string> | null;
  summary: K8sSummary | null;
  status: string;
  health: string;
}

const key = (cluster: string, ns: string, name: string) => `${cluster}/${ns}/${name}`;

/**
 * Resolves workload ids. Deployments, StatefulSets and DaemonSets share APM's k8s:deploy:… id;
 * when two of them have the same name in a namespace, the first in that order keeps it and the
 * others get k8s:sts:… or k8s:ds:….
 */
export class K8sIds {
  private readonly shared = new Map<string, string>();

  constructor(rows: Iterable<Pick<K8sRow, 'cluster' | 'kind' | 'namespace' | 'name' | 'ownerKind'>>) {
    const list = [...rows];
    for (const kind of SHARED_ID_ORDER)
      for (const o of list) {
        const k = key(o.cluster, o.namespace, o.name);
        if (o.kind === kind && !this.shared.has(k)) this.shared.set(k, kind);
      }
  }

  /** The resource id of a workload, or null for kinds that are not drawn (ReplicaSets, Jobs of CronJobs). */
  workload(cluster: string, ns: string, kind: string | null | undefined, name: string | null | undefined): string | null {
    if (!kind || !name) return null;
    const k = key(cluster, ns, name);
    switch (kind) {
      case 'Deployment':
      case 'StatefulSet':
      case 'DaemonSet':
        if (this.shared.get(k) === kind) return deploymentId(cluster, ns, name);
        return kind === 'StatefulSet' ? `k8s:sts:${k}` : kind === 'DaemonSet' ? `k8s:ds:${k}` : deploymentId(cluster, ns, name);
      case 'CronJob':
        return `k8s:cronjob:${k}`;
      case 'Job':
        return `k8s:job:${k}`;
      default:
        return null;
    }
  }

  /** The resource id of any object this source reports, or null. */
  object(o: Pick<K8sRow, 'cluster' | 'kind' | 'namespace' | 'name' | 'ownerKind'>): string | null {
    switch (o.kind) {
      case 'Node':
        return hostId(o.name);
      case 'Namespace':
        return namespaceId(o.cluster, o.name);
      case 'Pod':
        return podId(o.cluster, o.namespace, o.name);
      case 'Service':
        return k8sServiceId(o.cluster, o.namespace, o.name);
      case 'Ingress':
        return k8sIngressId(o.cluster, o.namespace, o.name);
      case 'PersistentVolumeClaim':
        return k8sPvcId(o.cluster, o.namespace, o.name);
      case 'Job':
        return o.ownerKind === 'CronJob' ? null : this.workload(o.cluster, o.namespace, o.kind, o.name);
      default:
        return this.workload(o.cluster, o.namespace, o.kind, o.name);
    }
  }
}

const sorted = (list: readonly string[] | null | undefined) => [...new Set(list ?? [])].sort();

function tagsOf(labels: Record<string, string> | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels ?? {})) if (!VOLATILE_LABELS.has(k)) out[k] = v;
  return out;
}

function compact(attrs: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) delete attrs[k];
  }
  return attrs;
}

/** Aliases of a node: its posture id and the cloud instance named by its provider id. */
function nodeAliases(cluster: string, name: string, providerId: string | null | undefined): string[] {
  const out = [k8sPostureId(cluster, 'Node', '', name)];
  const p = providerId ?? '';
  const aws = /^aws:\/\/\/[^/]*\/(i-[0-9a-f]{8,17})$/.exec(p);
  if (aws) out.push(aws[1]!);
  const gce = /^gce:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(p);
  if (gce) out.push(`//compute.googleapis.com/projects/${gce[1]}/zones/${gce[2]}/instances/${gce[3]}`);
  // Posture ids Azure resources by their lowercased ARM path.
  const azure = /^azure:\/\/(\/subscriptions\/.+)$/i.exec(p);
  if (azure) out.push(azure[1]!.toLowerCase());
  return out;
}

const subset = (selector: Record<string, string>, labels: Record<string, string> | null) => Object.entries(selector).every(([k, v]) => labels?.[k] === v);

export async function loadK8sRows(ctx: Parameters<ResourceSource['collect']>[0]): Promise<K8sRow[]> {
  return (await ctx.db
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
      summary: k8sObjects.summary,
      status: k8sObjects.status,
      health: k8sObjects.health,
    })
    .from(k8sObjects)
    .where(isNull(k8sObjects.deletedAt))) as K8sRow[];
}

/** Builds the graph of the given objects (pure: exported for tests). */
export function kubernetesGraph(
  rows: K8sRow[],
  clusters: Array<{ name: string; provider: string | null; distribution: string | null; version: string | null }>,
): { resources: ResourceInput[]; edges: EdgeInput[] } {
  const ids = new K8sIds(rows);
  const resources: ResourceInput[] = [];
  const edges: EdgeInput[] = [];
  const seen = new Set<string>();
  const add = (r: ResourceInput) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    resources.push(r);
  };
  const edge = (from: string, to: string, kind: EdgeInput['kind']) => edges.push({ from, to, kind });

  const clusterInfo = new Map(clusters.map((c) => [c.name, c]));
  const clusterNames = new Set([...clusters.map((c) => c.name), ...rows.map((o) => o.cluster)]);
  for (const c of clusterNames) {
    const info = clusterInfo.get(c);
    add({
      id: clusterId(c),
      provider: 'k8s',
      type: 'k8s.cluster',
      name: c,
      aliases: [c],
      attrs: compact({ distribution: info?.distribution ?? null, version: info?.version ?? null }),
    });
  }
  const cloudOf = (c: string) => {
    const p = clusterInfo.get(c)?.provider?.toLowerCase() ?? null;
    return p && CLOUD_PROVIDERS.has(p) ? p : null;
  };

  // Namespaces (also the ones only pods name, as the namespace list may be filtered).
  const namespaces = new Map<string, { c: string; ns: string; o: K8sRow | null }>();
  for (const o of rows) {
    if (o.kind === 'Namespace') namespaces.set(key(o.cluster, '', o.name), { c: o.cluster, ns: o.name, o });
    else if (o.namespace && !namespaces.has(key(o.cluster, '', o.namespace))) namespaces.set(key(o.cluster, '', o.namespace), { c: o.cluster, ns: o.namespace, o: null });
  }
  for (const { c, ns, o } of namespaces.values()) {
    add({
      id: namespaceId(c, ns),
      provider: 'k8s',
      type: 'k8s.namespace',
      name: ns,
      cluster: clusterId(c),
      tags: tagsOf(o?.labels ?? null),
      aliases: [k8sPostureId(c, 'Namespace', '', ns)],
    });
  }

  const workloadApm = new Map<string, string>();
  const podsByNs = new Map<string, K8sRow[]>();
  for (const o of rows) {
    const s = o.summary ?? {};
    const ns = o.namespace;
    const base = { cluster: clusterId(o.cluster), namespace: ns ? namespaceId(o.cluster, ns) : null };
    switch (o.kind) {
      case 'Node': {
        add({
          id: hostId(o.name),
          provider: cloudOf(o.cluster) ?? 'k8s',
          type: 'k8s.node',
          name: o.name,
          cluster: clusterId(o.cluster),
          region: s.region ?? null,
          zone: s.zone ?? null,
          tags: tagsOf(o.labels),
          attrs: compact({
            privateIp: s.internalIP ?? null,
            instanceType: s.instanceType ?? null,
            os: s.os ?? null,
            arch: s.arch ?? null,
            kubeletVersion: s.kubeletVersion ?? null,
            roles: sorted(s.roles),
          }),
          aliases: nodeAliases(o.cluster, o.name, s.providerId),
        });
        break;
      }
      case 'Deployment':
      case 'StatefulSet':
      case 'DaemonSet':
      case 'CronJob':
      case 'Job': {
        const id = ids.object(o);
        if (!id) break;
        const apm = s.apmService ?? null;
        if (apm) {
          workloadApm.set(id, apm);
          edge(serviceId(apm), id, 'runs_on');
        }
        add({
          id,
          provider: 'k8s',
          type: WORKLOAD_TYPES[o.kind]!,
          name: o.name,
          ...base,
          service: apm,
          tags: tagsOf(o.labels),
          attrs: compact({
            images: sorted(s.images),
            schedule: s.cronjob?.schedule ?? null,
            suspended: s.cronjob ? s.cronjob.suspend : null,
          }),
          aliases: [k8sPostureId(o.cluster, o.kind, ns, o.name)],
        });
        break;
      }
      case 'Pod': {
        const list = podsByNs.get(key(o.cluster, '', ns)) ?? [];
        list.push(o);
        podsByNs.set(key(o.cluster, '', ns), list);
        break;
      }
      case 'Service': {
        const svc = s.service;
        add({
          id: k8sServiceId(o.cluster, ns, o.name),
          provider: 'k8s',
          type: 'k8s.service',
          name: o.name,
          ...base,
          tags: tagsOf(o.labels),
          attrs: compact({
            serviceType: svc?.type ?? null,
            ip: svc?.clusterIP && svc.clusterIP !== 'None' ? svc.clusterIP : null,
            externalIps: sorted(svc?.externalIPs),
            ports: sorted(svc?.ports),
          }),
          aliases: [k8sPostureId(o.cluster, 'Service', ns, o.name)],
        });
        break;
      }
      case 'Ingress': {
        const ing = s.ingress;
        add({
          id: k8sIngressId(o.cluster, ns, o.name),
          provider: 'k8s',
          type: 'k8s.ingress',
          name: o.name,
          ...base,
          tags: tagsOf(o.labels),
          attrs: compact({ className: ing?.className ?? null, hosts: sorted(ing?.hosts), addresses: sorted(ing?.addresses), tls: ing?.tls ?? null }),
          aliases: [k8sPostureId(o.cluster, 'Ingress', ns, o.name)],
        });
        break;
      }
      case 'PersistentVolumeClaim': {
        const pvc = s.pvc;
        add({
          id: k8sPvcId(o.cluster, ns, o.name),
          provider: 'k8s',
          type: 'k8s.pvc',
          name: o.name,
          ...base,
          tags: tagsOf(o.labels),
          attrs: compact({ storageClass: pvc?.storageClass ?? null, capacity: pvc?.capacity ?? null, accessModes: sorted(pvc?.accessModes), volumeName: pvc?.volumeName ?? null }),
          aliases: [k8sPostureId(o.cluster, 'PersistentVolumeClaim', ns, o.name)],
        });
        break;
      }
      default:
        break;
    }
  }

  // Pods: placement, owners and claims.
  for (const list of podsByNs.values())
    for (const o of list) {
      const s = o.summary ?? {};
      const id = podId(o.cluster, o.namespace, o.name);
      const parent = ids.workload(o.cluster, o.namespace, o.workloadKind, o.workloadName);
      const owner = parent && seen.has(parent) ? parent : null;
      add({
        id,
        provider: 'k8s',
        type: 'k8s.pod',
        name: o.name,
        cluster: clusterId(o.cluster),
        namespace: namespaceId(o.cluster, o.namespace),
        parentId: owner,
        service: s.apmService ?? (owner ? (workloadApm.get(owner) ?? null) : null),
        tags: tagsOf(o.labels),
        attrs: compact({ ip: s.podIP ?? null, images: sorted(s.images), serviceAccount: s.serviceAccount ?? null }),
        aliases: [k8sPostureId(o.cluster, 'Pod', o.namespace, o.name)],
      });
      if (owner) edge(owner, id, 'runs_on');
      if (o.node) edge(id, hostId(o.node), 'runs_on');
      for (const claim of s.claims ?? []) {
        const pvc = k8sPvcId(o.cluster, o.namespace, claim);
        if (seen.has(pvc)) edge(id, pvc, 'uses');
      }
    }

  // Services route to the workloads (or bare pods) their selector matches; ingresses to services.
  for (const o of rows) {
    if (o.kind === 'Service') {
      const selector = o.summary?.selector ?? {};
      if (!Object.keys(selector).length) continue;
      const from = k8sServiceId(o.cluster, o.namespace, o.name);
      const targets = new Set<string>();
      for (const p of podsByNs.get(key(o.cluster, '', o.namespace)) ?? []) {
        if (!subset(selector, p.labels)) continue;
        const parent = ids.workload(p.cluster, p.namespace, p.workloadKind, p.workloadName);
        targets.add(parent && seen.has(parent) ? parent : podId(p.cluster, p.namespace, p.name));
      }
      for (const to of [...targets].sort()) edge(from, to, 'routes');
    } else if (o.kind === 'Ingress') {
      const from = k8sIngressId(o.cluster, o.namespace, o.name);
      const backends = new Set((o.summary?.ingress?.backends ?? []).map((b) => b.split(':')[0]!).filter(Boolean));
      for (const name of [...backends].sort()) {
        const to = k8sServiceId(o.cluster, o.namespace, name);
        if (seen.has(to)) edge(from, to, 'routes');
      }
    }
  }
  return { resources, edges };
}

export const kubernetesSource: ResourceSource = {
  id: 'kubernetes',
  label: 'Kubernetes clusters',
  priority: 30,
  async collect(ctx) {
    const [rows, clusters] = await Promise.all([
      loadK8sRows(ctx),
      ctx.db.select({ name: k8sClusters.name, provider: k8sClusters.provider, distribution: k8sClusters.distribution, version: k8sClusters.version }).from(k8sClusters),
    ]);
    return kubernetesGraph(rows, clusters);
  },
};

const HEALTH: Record<string, HealthStatus> = { critical: 'critical', warning: 'warn', ok: 'ok' };
const KIND_LABEL: Record<string, string> = { PersistentVolumeClaim: 'Volume claim', HorizontalPodAutoscaler: 'Autoscaler' };

/** Health of Kubernetes objects as the cluster agent reports it (CrashLoopBackOff pods, NotReady nodes…). */
export const kubernetesHealthSource: HealthOverlaySource = {
  id: 'kubernetes',
  label: 'Kubernetes',
  async health(ctx) {
    const rows = await loadK8sRows(ctx);
    const ids = new K8sIds(rows);
    const out = new Map<string, HealthValue>();
    for (const o of rows) {
      const status = HEALTH[o.health];
      const id = status ? ids.object(o) : null;
      if (!status || !id) continue;
      const reasons = status === 'ok' ? [] : [`${KIND_LABEL[o.kind] ?? o.kind} ${o.status || o.health}`.slice(0, 200)];
      out.set(id, { status, reasons });
    }
    return out;
  },
};
