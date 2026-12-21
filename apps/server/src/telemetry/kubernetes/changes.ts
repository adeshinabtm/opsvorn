// Change events from Kubernetes object transitions: workload rollouts (kind `deployment`),
// autoscaler scaling and node joins/removals (kind `infrastructure`). Pure functions over the
// transitions `upsertObjects` returns and the objects `markStale` removes.
import { K8S_KIND_TAG, K8S_TAG_KEYS, k8sObjectUrl, shortImage, type K8sKind } from '../../shared/kubernetes';
import type { ChangeEventInput } from '../intake/changes';
import type { K8sTransition, RemovedObject } from './store';

export const CHANGE_SOURCE = 'kubernetes';
/** Nodes appearing while a cluster is younger than this are its initial inventory, not joins. */
export const NODE_JOIN_GRACE_MS = 10 * 60_000;

const ROLLOUT_KINDS: ReadonlySet<string> = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

/** Service and environment of a workload, for events about objects that do not carry them (autoscalers). */
export type ServiceLookup = (kind: string, namespace: string, name: string) => { service: string | null; env: string | null; version: string | null } | null;

export interface ChangeContext {
  cluster: string;
  /** When the cluster was first seen (node joins are not reported during its first minutes). */
  clusterFirstSeenAt: number;
  now: number;
  services?: ServiceLookup;
}

/** Tags of an object in both naming schemes (OpenTelemetry and Datadog), as change events carry them. */
export function objectTags(cluster: string, kind: string, namespace: string, name: string): Record<string, string> {
  const tags: Record<string, string> = { 'k8s.cluster.name': cluster, kube_cluster_name: cluster };
  if (namespace) {
    tags['k8s.namespace.name'] = namespace;
    tags.kube_namespace = namespace;
  }
  const field = K8S_KIND_TAG[kind as K8sKind];
  if (field && field !== 'namespace') {
    const [otel, dd] = K8S_TAG_KEYS[field];
    tags[otel] = name;
    if (dd) tags[dd] = name;
  }
  return tags;
}

const minute = (t: number) => Math.floor(t / 60_000);
const qualified = (namespace: string, name: string) => (namespace ? `${namespace}/${name}` : name);

function rollout(c: ChangeContext, t: K8sTransition): ChangeEventInput | null {
  const { input, prev } = t;
  if (t.deleted || !prev || prev.deletedAt !== null || !ROLLOUT_KINDS.has(input.kind)) return null;
  if (!input.specHash || !prev.specHash || input.specHash === prev.specHash) return null;
  const s = input.summary;
  const before = prev.summary ?? {};
  const service = s.apmService || input.name;
  const version = s.version ?? null;
  const revision = s.revision ?? null;
  const what = version && version !== before.version ? ` ${version}` : revision ? ` revision ${revision}` : '';
  const images = (s.images ?? []).map(shortImage);
  const oldImages = (before.images ?? []).map(shortImage);
  const lines = [`**${input.kind}** \`${qualified(input.namespace, input.name)}\` in cluster \`${c.cluster}\``];
  if (images.join() !== oldImages.join()) lines.push(`- Image: ${oldImages.map((i) => `\`${i}\``).join(', ') || 'unknown'} → ${images.map((i) => `\`${i}\``).join(', ') || 'unknown'}`);
  if (version && before.version && version !== before.version) lines.push(`- Version: ${before.version} → ${version}`);
  if (revision) lines.push(`- Revision: ${before.revision && before.revision !== revision ? `${before.revision} → ` : ''}${revision}`);
  const r = s.replicas;
  if (r && r.desired !== null) lines.push(`- Replicas: ${r.desired} desired, ${r.updated ?? 0} updated, ${r.available ?? r.ready ?? 0} available`);
  const key = input.kind === 'Deployment' ? `${c.cluster}/${input.namespace}/${input.name}` : `${c.cluster}/${input.namespace}/${input.kind.toLowerCase()}/${input.name}`;
  const tags = objectTags(c.cluster, input.kind, input.namespace, input.name);
  if (revision) tags.revision = revision;
  return {
    timestamp: c.now,
    kind: 'deployment',
    title: `${service} rolled out${what} in ${input.namespace} (${c.cluster})`,
    text: lines.join('\n'),
    service,
    env: s.env ?? null,
    version,
    tags,
    source: CHANGE_SOURCE,
    url: k8sObjectUrl({ cluster: c.cluster, kind: input.kind, namespace: input.namespace, name: input.name }),
    alertType: 'info',
    // The spec hash keeps two template changes apart while the controller has not bumped the revision yet.
    dedupKey: `${key}/${revision ?? '-'}/${input.specHash}`,
  };
}

function scaling(c: ChangeContext, t: K8sTransition): ChangeEventInput | null {
  const { input, prev } = t;
  if (t.deleted || !prev || prev.deletedAt !== null || input.kind !== 'HorizontalPodAutoscaler') return null;
  const hpa = input.summary.hpa;
  const before = prev.summary?.hpa;
  if (!hpa || !before) return null;
  const from = before.desired ?? before.current;
  const to = hpa.desired ?? hpa.current;
  if (from === null || from === undefined || to === null || to === undefined || from === to) return null;
  const target = hpa.target.name || input.name;
  const owner = hpa.target.kind && hpa.target.name ? c.services?.(hpa.target.kind, input.namespace, hpa.target.name) : null;
  const scaledAt = hpa.lastScaleTime ? Date.parse(hpa.lastScaleTime) : NaN;
  const timestamp = Number.isFinite(scaledAt) && scaledAt <= c.now && c.now - scaledAt < 3_600_000 ? scaledAt : c.now;
  const lines = [
    `**HorizontalPodAutoscaler** \`${qualified(input.namespace, input.name)}\` scaled ${hpa.target.kind || 'its target'} \`${target}\` from ${from} to ${to} replicas.`,
    `- Range: ${hpa.min ?? '?'}–${hpa.max ?? '?'} replicas`,
  ];
  if (hpa.metrics?.length) lines.push(`- Metrics: ${hpa.metrics.join(', ')}`);
  if (hpa.max !== null && to >= hpa.max) lines.push('- The autoscaler is at its maximum.');
  const tags = objectTags(c.cluster, input.kind, input.namespace, input.name);
  const targetTags = hpa.target.kind && hpa.target.name ? objectTags(c.cluster, hpa.target.kind, input.namespace, hpa.target.name) : {};
  return {
    timestamp,
    kind: 'infrastructure',
    title: `${target} scaled ${to > from ? 'up' : 'down'} from ${from} to ${to} replicas in ${input.namespace} (${c.cluster})`,
    text: lines.join('\n'),
    service: owner?.service ?? null,
    env: owner?.env ?? null,
    tags: { ...targetTags, ...tags },
    source: CHANGE_SOURCE,
    url: k8sObjectUrl({ cluster: c.cluster, kind: input.kind, namespace: input.namespace, name: input.name }),
    alertType: hpa.max !== null && to >= hpa.max ? 'warning' : 'info',
    dedupKey: `${c.cluster}/${input.namespace}/hpa/${input.name}/${hpa.lastScaleTime ?? minute(c.now)}/${to}`,
  };
}

function nodeTags(c: ChangeContext, t: K8sTransition): Record<string, string> {
  const s = t.input.summary;
  const tags = objectTags(c.cluster, 'Node', '', t.input.name);
  if (s.instanceType) tags['instance-type'] = s.instanceType;
  if (s.zone) tags['availability-zone'] = s.zone;
  if (s.roles?.length) tags.kube_node_role = s.roles.join(',');
  return tags;
}

function nodeJoin(c: ChangeContext, t: K8sTransition): ChangeEventInput | null {
  const { input, prev } = t;
  if (t.deleted || input.kind !== 'Node' || (prev && prev.deletedAt === null)) return null;
  if (c.now - c.clusterFirstSeenAt < NODE_JOIN_GRACE_MS) return null;
  const s = input.summary;
  const details = [s.instanceType, s.zone, s.kubeletVersion ? `kubelet ${s.kubeletVersion}` : null].filter(Boolean);
  const created = input.createdAt !== null && input.createdAt <= c.now && c.now - input.createdAt < 3_600_000 ? input.createdAt : c.now;
  return {
    timestamp: created,
    kind: 'infrastructure',
    title: `Node ${input.name} joined ${c.cluster}`,
    text: `**Node** \`${input.name}\` joined cluster \`${c.cluster}\`${details.length ? ` (${details.join(', ')})` : ''}.`,
    tags: nodeTags(c, t),
    source: CHANGE_SOURCE,
    url: k8sObjectUrl({ cluster: c.cluster, kind: 'Node', namespace: '', name: input.name }),
    alertType: 'info',
    dedupKey: `${c.cluster}/node/${input.name}/joined/${input.uid ?? input.createdAt ?? minute(c.now)}`,
  };
}

function nodeLeft(c: ChangeContext, t: K8sTransition): ChangeEventInput | null {
  const { input, prev } = t;
  if (!t.deleted || input.kind !== 'Node' || !prev || prev.deletedAt !== null) return null;
  return nodeRemoved(c.cluster, input.name, c.now, nodeTags(c, t), input.uid);
}

function nodeRemoved(cluster: string, name: string, now: number, tags: Record<string, string>, uid?: string | null): ChangeEventInput {
  return {
    timestamp: now,
    kind: 'infrastructure',
    title: `Node ${name} left ${cluster}`,
    text: `**Node** \`${name}\` was removed from cluster \`${cluster}\`.`,
    tags,
    source: CHANGE_SOURCE,
    url: k8sObjectUrl({ cluster, kind: 'Node', namespace: '', name }),
    alertType: 'info',
    dedupKey: `${cluster}/node/${name}/removed/${uid ?? minute(now)}`,
  };
}

/** Change events for the workloads, autoscalers and nodes one upsert wrote. */
export function transitionEvents(c: ChangeContext, transitions: K8sTransition[]): ChangeEventInput[] {
  const out: ChangeEventInput[] = [];
  for (const t of transitions) {
    const e = rollout(c, t) ?? scaling(c, t) ?? nodeJoin(c, t) ?? nodeLeft(c, t);
    if (e) out.push(e);
  }
  return out;
}

/**
 * "Node left" events for nodes that disappeared. A metric-derived node going quiet only counts when
 * its cluster still reports metrics (`metricsLive`); otherwise the whole cluster went silent.
 */
export function removalEvents(removed: RemovedObject[], now: number, metricsLive: (cluster: string) => boolean = () => false): ChangeEventInput[] {
  return removed
    .filter((r) => r.kind === 'Node' && (r.source !== 'metrics' || metricsLive(r.cluster)))
    .map((r) => nodeRemoved(r.cluster, r.name, now, objectTags(r.cluster, 'Node', '', r.name), r.uid));
}
