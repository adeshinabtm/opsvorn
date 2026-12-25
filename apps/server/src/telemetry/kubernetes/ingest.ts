// Kubernetes object intake: OTLP log records from the OpenTelemetry Collector's k8sobjects receiver
// (pull mode: one record per object; watch mode: `{type, object}`) become inventory objects, node
// hosts, change events (rollouts, scaling, node joins/removals) and, for Event objects, log entries.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { AGENT_SOURCES, type HostMeta, type HostReport } from '../../shared/infrastructure';
import { DEFAULT_CLUSTER, K8S_KIND_TAG, K8S_TAG_KEYS, type K8sKind, type K8sPullInfo, type K8sSource } from '../../shared/kubernetes';
import { recordHosts } from '../hosts/store';
import { type ChangeEventInput, recordChangeEvents } from '../intake/changes';
import { isObject, nanosToMs } from '../intake/common';
import { type Delivery, deliver } from '../intake/deliver';
import type { OtlpLogRecord, OtlpLogs } from '../intake/otlp-model';
import { dbState, Lru, query } from '../metrics/db';
import type { LogInput } from '../types';
import { type ServiceLookup, transitionEvents } from './changes';
import { isTopLevel, type K8sManifest, manifestKind, manifestName, sanitizeManifest, storeManifests } from './manifests';
import { cronJobOfJob, deploymentOfReplicaSet, isEventObject, type K8sEventInput, type K8sObjectInput, normalizeEvent, normalizeObject, objectKind } from './normalize';
import { notePull, touchCluster, upsertObjects, type K8sTransition } from './store';

export interface K8sIngestOptions {
  /** `X-Opsvorn-Cluster` request header: the cluster name when the records carry no `k8s.cluster.name`. */
  clusterHeader?: string | null;
  /** Request body size, for usage. */
  bytes: number;
  now?: number;
}

export interface K8sIngestResult extends Delivery {
  /** Objects written or refreshed. */
  objects: number;
  /** Kubernetes events stored as log entries. */
  events: number;
  /** Change events recorded (rollouts, scaling, node joins and removals). */
  changes: number;
  /** Clusters the request reported. */
  clusters: string[];
}

const EVENT_DEDUPE = 100_000;
const MAX_ERRORS = 5;
const IGNORED_WATCH_TYPES: ReadonlySet<string> = new Set(['BOOKMARK', 'ERROR']);

/** Events already stored (uid:resourceVersion): pull-mode event collection re-sends every event on each pull. */
const seenEvents = (ctx: Pick<Ctx, 'db'>) => dbState(ctx, 'kubernetes.events', () => new Lru<string, true>(EVENT_DEDUPE));

/** A cluster name from a resource attribute or header: trimmed, 1-253 printable characters. */
export function cleanClusterName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && s.length <= 253 && !/[\u0000-\u001f\u007f]/.test(s) ? s : null;
}

// ---------------------------------------------------------------- cluster detection

const PROVIDER_PREFIXES: Array<[string, string]> = [
  ['aws://', 'aws'],
  ['gce://', 'gcp'],
  ['azure://', 'azure'],
  ['digitalocean://', 'digitalocean'],
  ['linode://', 'linode'],
  ['hcloud://', 'hetzner'],
  ['oci://', 'oracle'],
  ['ibm://', 'ibm'],
  ['openstack://', 'openstack'],
  ['vsphere://', 'vsphere'],
  ['kind://', 'kind'],
  ['k3s://', 'k3s'],
];

const DISTRIBUTION_LABELS: Array<[(key: string) => boolean, string]> = [
  [(k) => k.startsWith('eks.amazonaws.com/'), 'eks'],
  [(k) => k.startsWith('cloud.google.com/gke-'), 'gke'],
  [(k) => k.startsWith('kubernetes.azure.com/'), 'aks'],
  [(k) => k.startsWith('node.openshift.io/'), 'openshift'],
  [(k) => k.startsWith('doks.digitalocean.com/'), 'doks'],
  [(k) => k.startsWith('minikube.k8s.io/'), 'minikube'],
  [(k) => k.startsWith('microk8s.io/'), 'microk8s'],
];

function versionParts(v: string): number[] {
  return (v.replace(/^v/, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?/) ?? []).slice(1).map((n) => Number(n ?? 0));
}

function newerVersion(a: string, b: string): boolean {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

export function nodeProvider(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const hit = PROVIDER_PREFIXES.find(([prefix]) => providerId.startsWith(prefix));
  return hit ? hit[1] : null;
}

/** Provider ("aws"), distribution ("eks") and Kubernetes version of a cluster, from its nodes. */
export function detectCluster(nodes: K8sObjectInput[]): { provider: string | null; distribution: string | null; version: string | null } {
  let provider: string | null = null;
  let distribution: string | null = null;
  let version: string | null = null;
  for (const n of nodes) {
    const s = n.summary;
    provider ??= nodeProvider(s.providerId);
    const kubelet = s.kubeletVersion ?? '';
    if (kubelet && versionParts(kubelet).length && (!version || newerVersion(kubelet, version))) version = kubelet;
    if (!distribution) {
      if (kubelet.includes('-eks-')) distribution = 'eks';
      else if (kubelet.includes('-gke.')) distribution = 'gke';
      else if (kubelet.includes('+k3s')) distribution = 'k3s';
      else if (kubelet.includes('+rke2')) distribution = 'rke2';
      else if (s.providerId?.startsWith('kind://')) distribution = 'kind';
      else
        for (const key of Object.keys(n.labels)) {
          const hit = DISTRIBUTION_LABELS.find(([test]) => test(key));
          if (hit) {
            distribution = hit[1];
            break;
          }
        }
    }
  }
  return { provider, distribution, version };
}

// ---------------------------------------------------------------- decoding

interface ClusterBatch {
  /** Pulled objects with the observed time of their pull. */
  snapshot: Array<{ input: K8sObjectInput; observedAt: number }>;
  watch: K8sObjectInput[];
  deleted: K8sObjectInput[];
  events: K8sEventInput[];
  /** Specs kept for posture scanning (see manifests.ts), pulled, watched and deleted. */
  manifests: { snapshot: Array<{ manifest: K8sManifest; observedAt: number }>; watch: K8sManifest[]; deleted: K8sManifest[] };
  /** Kinds pulled (with the pull's observed time), including pulls of objects that are not stored. */
  pulls: Map<string, { kind: string; observedAt: number }>;
  collectorVersion: string | null;
}

interface Decoded {
  clusters: Map<string, ClusterBatch>;
  total: number;
  invalid: number;
  errors: string[];
}

function attrString(rec: OtlpLogRecord, key: string): string | null {
  const v = rec.attributes[key];
  return typeof v === 'string' && v ? v : null;
}

function observedTime(rec: OtlpLogRecord, now: number): number {
  const ns = rec.observedNs > 0n ? rec.observedNs : rec.timeNs;
  const t = ns > 0n ? nanosToMs(ns) : now;
  return Number.isFinite(t) && t > 0 ? t : now;
}

/** Splits OTLP log records by cluster into pulled objects, watch changes and events. */
export function decodeK8sRecords(groups: OtlpLogs, clusterHeader: string | null | undefined, now: number): Decoded {
  const out: Decoded = { clusters: new Map(), total: 0, invalid: 0, errors: [] };
  const fail = (msg: string) => {
    out.invalid++;
    if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
  };
  const fallback = cleanClusterName(clusterHeader) ?? DEFAULT_CLUSTER;
  for (const group of groups) {
    const cluster = cleanClusterName(group.resource['k8s.cluster.name']) ?? fallback;
    let batch = out.clusters.get(cluster);
    if (!batch) {
      batch = { snapshot: [], watch: [], deleted: [], events: [], manifests: { snapshot: [], watch: [], deleted: [] }, pulls: new Map(), collectorVersion: null };
      out.clusters.set(cluster, batch);
    }
    for (const scope of group.scopes) {
      if (scope.scope.version && /k8sobjects/i.test(scope.scope.name ?? '')) batch.collectorVersion = scope.scope.version.slice(0, 60);
      for (const rec of scope.items) {
        out.total++;
        const body = rec.body;
        if (!isObject(body)) {
          fail('log record body is not a Kubernetes object');
          continue;
        }
        const resourceName = attrString(rec, 'k8s.resource.name');
        const observedAt = observedTime(rec, now);
        const watchType = typeof body.type === 'string' && isObject(body.object) && !isObject(body.metadata) ? body.type.toUpperCase() : null;
        if (watchType && IGNORED_WATCH_TYPES.has(watchType)) continue;
        const raw = watchType ? (body.object as Record<string, unknown>) : body;
        if (isEventObject(raw, resourceName)) {
          if (watchType === 'DELETED') continue;
          const ev = normalizeEvent(raw, observedAt);
          if (ev) batch.events.push(ev);
          else fail('Kubernetes event without a reason or message');
          continue;
        }
        const mKind = manifestKind(raw, resourceName);
        const named = manifestName(raw) !== null;
        if (mKind && named) {
          if (!watchType) batch.pulls.set(`${mKind}\n${observedAt}`, { kind: mKind, observedAt });
          const manifest = isTopLevel(mKind, raw) ? sanitizeManifest(mKind, raw) : null;
          if (manifest) {
            if (!watchType) batch.manifests.snapshot.push({ manifest, observedAt });
            else if (watchType === 'DELETED') batch.manifests.deleted.push(manifest);
            else batch.manifests.watch.push(manifest);
          }
        }
        if (!objectKind(raw, resourceName)) {
          if (mKind && !named) fail('Kubernetes object without a valid metadata.name');
          continue;
        }
        const input = normalizeObject(raw, resourceName);
        if (!input) {
          fail('Kubernetes object without a valid metadata.name');
          continue;
        }
        if (!watchType) {
          batch.snapshot.push({ input, observedAt });
          batch.pulls.set(`${input.kind}\n${observedAt}`, { kind: input.kind, observedAt });
        } else if (watchType === 'DELETED') batch.deleted.push(input);
        else batch.watch.push(input);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- related objects

interface RelatedRow {
  kind: string;
  namespace: string;
  name: string;
  node: string | null;
  owner_kind: string | null;
  owner_name: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  service: string | null;
  env: string | null;
  version: string | null;
}

const refKey = (kind: string, namespace: string, name: string) => `${kind}/${namespace}/${name}`;
const clusterScoped = (kind: string) => kind === 'Node' || kind === 'Namespace' || kind === 'PersistentVolume';

/** Looks up objects of a cluster by kind, namespace and name (owners, workloads, node, service tags). */
async function lookupObjects(ctx: Ctx, cluster: string, refs: Array<{ kind: string; namespace: string; name: string }>): Promise<Map<string, RelatedRow>> {
  const out = new Map<string, RelatedRow>();
  const unique = new Map(refs.map((r) => [refKey(r.kind, r.namespace, r.name), r]));
  if (!unique.size) return out;
  const rows = await query<RelatedRow>(
    ctx,
    sql`
      select o.kind, o.namespace, o.name, o.node, o.owner_kind, o.owner_name, o.workload_kind, o.workload_name,
        o.summary->>'apmService' as service, o.summary->>'env' as env, o.summary->>'version' as version
      from k8s_objects o
      join jsonb_to_recordset(${JSON.stringify([...unique.values()])}::jsonb) as r(kind text, namespace text, name text)
        on o.kind = r.kind and o.namespace = r.namespace and o.name = r.name
      where o.cluster = ${cluster}`,
  );
  for (const r of rows) out.set(refKey(r.kind, r.namespace, r.name), r);
  return out;
}

// ---------------------------------------------------------------- events → logs

function setTag(tags: Record<string, string>, kind: string | null | undefined, name: string | null | undefined): void {
  if (!kind || !name) return;
  if (kind === 'Pod') tags['k8s.pod.name'] = name;
  else if (kind === 'Node') tags['k8s.node.name'] = name;
  else {
    const field = K8S_KIND_TAG[kind as K8sKind];
    if (field && field !== 'namespace') tags[K8S_TAG_KEYS[field][0]] = name;
  }
}

/** The log entry of a Kubernetes event (see logToK8sEvent in query.ts for the reverse mapping). */
export function eventToLog(cluster: string, e: K8sEventInput, related: RelatedRow | null, now: number): LogInput {
  const o = e.object;
  const namespace = o && clusterScoped(o.kind) ? '' : (o?.namespace || e.namespace);
  let ownerKind = related?.owner_kind ?? null;
  let ownerName = related?.owner_name ?? null;
  let workloadKind = related?.workload_kind ?? null;
  let workloadName = related?.workload_name ?? null;
  if (!related && o) {
    // Not in the inventory (yet): derive what the name tells.
    const deployment = o.kind === 'ReplicaSet' ? deploymentOfReplicaSet(o.name) : null;
    const cronJob = o.kind === 'Job' ? cronJobOfJob(o.name) : null;
    if (deployment) [ownerKind, ownerName, workloadKind, workloadName] = ['Deployment', deployment, 'Deployment', deployment];
    else if (cronJob) [ownerKind, ownerName, workloadKind, workloadName] = ['CronJob', cronJob, 'CronJob', cronJob];
  }
  const host = o?.kind === 'Node' ? o.name : o?.kind === 'Pod' ? (related?.node ?? e.sourceHost) : null;
  const attributes: Record<string, unknown> = {
    'k8s.cluster.name': cluster,
    'k8s.event.reason': e.reason,
    'k8s.event.type': e.type,
    'k8s.event.count': e.count,
  };
  if (namespace) attributes['k8s.namespace.name'] = namespace;
  if (e.source) attributes['k8s.event.component'] = e.source;
  if (e.uid) attributes['k8s.event.uid'] = e.uid;
  if (e.firstTimestamp < e.timestamp) attributes['k8s.event.first_timestamp'] = new Date(e.firstTimestamp).toISOString();
  if (o) {
    attributes['k8s.object.kind'] = o.kind;
    attributes['k8s.object.name'] = o.name;
    if (o.uid) attributes['k8s.object.uid'] = o.uid;
    if (o.fieldPath) attributes['k8s.object.field_path'] = o.fieldPath;
  }
  if (ownerKind && ownerName) Object.assign(attributes, { 'k8s.owner.kind': ownerKind, 'k8s.owner.name': ownerName });
  if (workloadKind && workloadName) Object.assign(attributes, { 'k8s.workload.kind': workloadKind, 'k8s.workload.name': workloadName });
  const tags: Record<string, string> = { 'k8s.cluster.name': cluster };
  if (namespace) tags['k8s.namespace.name'] = namespace;
  setTag(tags, o?.kind, o?.name);
  setTag(tags, workloadKind, workloadName);
  if (host) tags['k8s.node.name'] = host;
  return {
    timestamp: Math.min(e.timestamp, now),
    status: e.type === 'Warning' ? 'warn' : 'info',
    message: e.message ? `${e.reason}: ${e.message}` : e.reason,
    service: related?.service ?? undefined,
    host: host ?? undefined,
    source: 'kubernetes',
    env: related?.env ?? undefined,
    attributes,
    tags,
  };
}

// ---------------------------------------------------------------- nodes → hosts

function nodeTags(cluster: string, n: K8sObjectInput): Record<string, string> {
  const s = n.summary;
  const tags: Record<string, string> = { kube_cluster_name: cluster };
  if (s.roles?.length) tags.kube_node_role = s.roles.join(',');
  if (s.zone) tags['availability-zone'] = s.zone;
  if (s.region) tags.region = s.region;
  if (s.instanceType) tags['instance-type'] = s.instanceType;
  return tags;
}

function nodeMeta(n: K8sObjectInput): HostMeta {
  const s = n.summary;
  const meta: HostMeta = {};
  if (s.osImage) meta.os = s.osImage;
  if (s.os) meta.platform = s.os;
  if (s.arch) meta.arch = s.arch;
  if (s.kernel) meta.kernel = s.kernel;
  const cpu = s.capacity?.cpu;
  if (typeof cpu === 'number' && cpu > 0) meta.cpuCores = Math.round(cpu * 100) / 100;
  const memory = s.capacity?.memory;
  if (typeof memory === 'number' && memory > 0) meta.memoryTotalBytes = memory;
  if (s.internalIP) meta.ips = [s.internalIP];
  const provider = nodeProvider(s.providerId);
  if (provider || s.region || s.instanceType) meta.cloud = { provider: provider ?? undefined, region: s.region ?? undefined, instanceType: s.instanceType ?? undefined };
  if (s.kubeletVersion) meta.agentVersion = `kubelet ${s.kubeletVersion}`;
  return meta;
}

/**
 * Reports nodes to the host inventory (source `kubernetes`, not an agent). Hosts an agent reports
 * keep the agent's metadata: the node only fills keys the agent did not send.
 */
export async function reportNodes(ctx: Ctx, cluster: string, nodes: K8sObjectInput[], now: number): Promise<number> {
  if (!nodes.length) return 0;
  const names = [...new Set(nodes.map((n) => n.name))];
  const rows = await query<{ name: string; sources: string[] | string | null; meta: HostMeta | null }>(
    ctx,
    sql`select name, sources, meta from hosts where name in (${sql.join(
      names.map((n) => sql`${n}`),
      sql`, `,
    )})`,
  );
  const existing = new Map(rows.map((r) => [r.name, r]));
  const reports: HostReport[] = nodes.map((n) => {
    const meta = nodeMeta(n);
    const prev = existing.get(n.name);
    const sources = Array.isArray(prev?.sources) ? prev.sources : typeof prev?.sources === 'string' ? prev.sources.replace(/[{}]/g, '').split(',') : [];
    if (prev && sources.some((s) => AGENT_SOURCES.has(s))) {
      const old = prev.meta ?? {};
      for (const key of Object.keys(meta) as Array<keyof HostMeta>) {
        if (key === 'agentVersion') {
          if (old.agentVersion && !old.agentVersion.startsWith('kubelet ')) delete meta.agentVersion;
        } else if (old[key] !== undefined) delete meta[key];
      }
    }
    return { name: n.name, source: 'kubernetes', tags: nodeTags(cluster, n), meta, seenAt: now, agent: false };
  });
  return recordHosts(ctx, reports, now);
}

// ---------------------------------------------------------------- ingest

function storeFailure(ctx: Ctx, err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  ctx.log.error(`kubernetes intake: storing objects failed: ${errorMessage(err)}`);
  return new HttpError(503, 'Kubernetes object storage is temporarily unavailable; retry later');
}

/** Change events of upserted objects; autoscaler events get the service of their target workload. */
export async function changeEventsFor(ctx: Ctx, cluster: string, transitions: K8sTransition[], firstSeenAt: number, now: number): Promise<ChangeEventInput[]> {
  const targets = transitions
    .filter((t) => t.input.kind === 'HorizontalPodAutoscaler' && t.input.summary.hpa?.target.name)
    .map((t) => ({ kind: t.input.summary.hpa!.target.kind, namespace: t.input.namespace, name: t.input.summary.hpa!.target.name }));
  const owners = targets.length ? await lookupObjects(ctx, cluster, targets) : new Map<string, RelatedRow>();
  const services: ServiceLookup = (kind, namespace, name) => {
    const r = owners.get(refKey(kind, namespace, name));
    return r ? { service: r.service, env: r.env, version: r.version } : null;
  };
  return transitionEvents({ cluster, clusterFirstSeenAt: firstSeenAt, now, services }, transitions);
}

/**
 * Stores the objects and events of a k8sobjects export. Objects are written first (so events can
 * be enriched with their owners), then events go to the log store through `deliver`, which records
 * usage for the whole request. Throws HttpError 503 when the object store fails.
 */
export async function ingestK8sLogs(ctx: Ctx, groups: OtlpLogs, opts: K8sIngestOptions): Promise<K8sIngestResult> {
  const now = opts.now ?? Date.now();
  const decoded = decodeK8sRecords(groups, opts.clusterHeader, now);
  const logs: LogInput[] = [];
  const eventKeys: string[] = [];
  const changes: ChangeEventInput[] = [];
  const seen = seenEvents(ctx);
  let objects = 0;
  for (const [cluster, batch] of decoded.clusters) {
    const m = batch.manifests;
    const sources: K8sSource[] = [];
    if (batch.snapshot.length || batch.pulls.size) sources.push('snapshot');
    if (batch.watch.length || batch.deleted.length || batch.events.length || m.watch.length || m.deleted.length) sources.push('watch');
    if (!sources.length) continue;
    const transitions: K8sTransition[] = [];
    let firstSeenAt: number;
    try {
      const pulls: Partial<Record<string, K8sPullInfo>> = {};
      for (const { kind, observedAt } of [...batch.pulls.values()].sort((a, b) => a.observedAt - b.observedAt)) {
        const pull = await notePull(ctx, cluster, kind, observedAt, now);
        if (pull.state === 'new') pulls[kind] = pull.info;
      }
      const nodes = [...batch.snapshot.map((s) => s.input), ...batch.watch].filter((o) => o.kind === 'Node');
      firstSeenAt = await touchCluster(ctx, cluster, { source: sources, pulls, collectorVersion: batch.collectorVersion, ...detectCluster(nodes) }, now);
      // Newest pull last, so it wins when one request carries two pulls of an object.
      const snapshot = [...batch.snapshot].sort((a, b) => a.observedAt - b.observedAt).map((s) => s.input);
      for (const [inputs, source, deleted] of [
        [snapshot, 'snapshot', false],
        [batch.watch, 'watch', false],
        [batch.deleted, 'watch', true],
      ] as const) {
        if (!inputs.length) continue;
        const res = await upsertObjects(ctx, cluster, inputs, { source, deleted, now });
        objects += res.written + res.touched;
        transitions.push(...res.transitions);
      }
      if (nodes.length) await reportNodes(ctx, cluster, nodes, now);
    } catch (err) {
      throw storeFailure(ctx, err);
    }
    try {
      const snapshot = [...m.snapshot].sort((a, b) => a.observedAt - b.observedAt).map((s) => s.manifest);
      if (snapshot.length) await storeManifests(ctx, cluster, snapshot, { source: 'snapshot', now });
      if (m.watch.length) await storeManifests(ctx, cluster, m.watch, { source: 'watch', now });
      if (m.deleted.length) await storeManifests(ctx, cluster, m.deleted, { source: 'watch', deleted: true, now });
    } catch (err) {
      ctx.log.warn(`kubernetes intake: storing object specs for posture scanning failed: ${errorMessage(err)}`);
    }
    changes.push(...(await changeEventsFor(ctx, cluster, transitions, firstSeenAt, now).catch(() => [])));
    const fresh = batch.events.filter((e) => {
      if (!e.uid || !e.resourceVersion) return true;
      const key = `${cluster}/${e.uid}:${e.resourceVersion}`;
      if (seen.get(key)) return false;
      eventKeys.push(key);
      return true;
    });
    if (!fresh.length) continue;
    const refs = fresh.flatMap((e) => (e.object ? [{ kind: e.object.kind, namespace: clusterScoped(e.object.kind) ? '' : e.object.namespace || e.namespace, name: e.object.name }] : []));
    const related = await lookupObjects(ctx, cluster, refs).catch(() => new Map<string, RelatedRow>());
    for (const e of fresh) {
      const o = e.object;
      const row = o ? (related.get(refKey(o.kind, clusterScoped(o.kind) ? '' : o.namespace || e.namespace, o.name)) ?? null) : null;
      logs.push(eventToLog(cluster, e, row, now));
    }
  }
  const delivery = await deliver(ctx, 'logs', 'otlp', { records: logs, invalid: decoded.invalid, errors: decoded.errors }, opts.bytes, decoded.total);
  for (const key of eventKeys) seen.set(key, true);
  let recorded = 0;
  if (changes.length) {
    try {
      recorded = await recordChangeEvents(ctx, changes);
    } catch (err) {
      ctx.log.warn(`kubernetes intake: recording ${changes.length} change events failed: ${errorMessage(err)}`);
    }
  }
  return { ...delivery, objects, events: logs.length, changes: recorded, clusters: [...decoded.clusters.keys()] };
}

/** Forgets which events were stored (tests). */
export function resetK8sEventDedupe(ctx: Pick<Ctx, 'db'>): void {
  seenEvents(ctx).clear();
}
