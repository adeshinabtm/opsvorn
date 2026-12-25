// Pod metadata from the Kubernetes inventory (k8s_objects): a GPU's pod resolves to its real
// top-level workload through owner references, and to the team and job its pod labels name.
// Clusters that don't report to Opsvorn fall back to the label and pod-name guesses in pods.ts.
import { and, eq, inArray } from 'drizzle-orm';
import { k8sClusters, k8sObjects } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { chunk } from '../metrics/db';
import { jobFromLabels, type PodMetadata, type PodMetadataQuery, type PodMetadataSource, teamFromLabels } from './pods';

interface PodRow {
  cluster: string;
  namespace: string;
  node: string | null;
  ownerKind: string | null;
  ownerName: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  labels: Record<string, string> | null;
  lastSeenAt: Date;
  deletedAt: Date | null;
}

const TTL_MS = 60_000;
const MAX_ENTRIES = 20_000;

/** Pod name → its rows in every cluster (pod names repeat across clusters and namespaces). */
const cache = new Map<string, { at: number; rows: PodRow[] }>();
let clusters: { at: number; names: string[] } | null = null;

/** Owner kinds whose name is the batch or training job (batch Jobs, Kubeflow and Ray CRDs). */
const JOB_KINDS = new Set(['job', 'pytorchjob', 'tfjob', 'mpijob', 'xgboostjob', 'paddlejob', 'jaxjob', 'trainjob', 'rayjob']);

/** Makes Kubernetes label keys look like the Prometheus labels pods.ts knows ("app.kubernetes.io/team" → "label_app_kubernetes_io_team"). */
export function promLabels(labels: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels)) {
    const key = k.replace(/[^A-Za-z0-9_]/g, '_');
    out[key] ??= v;
    out[`label_${key}`] ??= v;
  }
  return out;
}

/** The row a GPU's pod most likely is: same cluster, then same node, then live, then most recently seen. */
export function pickPod(rows: PodRow[], q: Pick<PodMetadataQuery, 'namespace' | 'cluster' | 'host'>): PodRow | null {
  let list = q.namespace ? rows.filter((r) => r.namespace === q.namespace) : rows;
  if (q.cluster) list = list.filter((r) => r.cluster === q.cluster);
  if (!list.length) return null;
  const host = q.host?.toLowerCase();
  const onHost = host ? list.filter((r) => r.node?.toLowerCase() === host || r.node?.toLowerCase().split('.')[0] === host.split('.')[0]) : [];
  if (onHost.length) list = onHost;
  else if (!q.cluster && new Set(list.map((r) => r.cluster)).size > 1) return null; // ambiguous across clusters
  const live = list.filter((r) => !r.deletedAt);
  return (live.length ? live : list).reduce((a, b) => (b.lastSeenAt.getTime() > a.lastSeenAt.getTime() ? b : a));
}

export function podRowMetadata(row: PodRow): Partial<PodMetadata> {
  const labels = row.labels ?? {};
  const prom = promLabels(labels);
  const kind = row.workloadKind ?? row.ownerKind;
  const name = row.workloadKind ? row.workloadName : row.ownerName;
  const owner = row.ownerKind?.toLowerCase() ?? null;
  const job = jobFromLabels(prom) ?? (owner && JOB_KINDS.has(owner) ? row.ownerName : null) ?? (kind && JOB_KINDS.has(kind.toLowerCase()) ? name : null);
  return {
    workload: kind && name ? `${kind.toLowerCase()}/${name}` : null,
    kind: kind ? kind.toLowerCase() : null,
    team: teamFromLabels(prom),
    job,
    labels: { ...labels },
  };
}

async function clusterNames(ctx: Ctx, now: number): Promise<string[]> {
  if (clusters && now - clusters.at < TTL_MS) return clusters.names;
  const rows = await ctx.db.select({ name: k8sClusters.name }).from(k8sClusters);
  clusters = { at: now, names: rows.map((r) => r.name) };
  return clusters.names;
}

export const kubernetesPodMetadataSource: PodMetadataSource = {
  name: 'kubernetes',
  async prepare(ctx, queries) {
    const now = Date.now();
    const wanted = [...new Set(queries.map((q) => q.pod).filter(Boolean))].filter((pod) => {
      const hit = cache.get(pod);
      return !hit || now - hit.at >= TTL_MS;
    });
    if (!wanted.length) return;
    const names = await clusterNames(ctx, now);
    const found = new Map<string, PodRow[]>(wanted.map((p) => [p, []]));
    if (names.length) {
      // cluster IN (…) lets the (cluster, kind, namespace, name) index serve the lookup.
      for (const part of chunk(wanted, 500)) {
        const rows = await ctx.db
          .select({
            cluster: k8sObjects.cluster,
            namespace: k8sObjects.namespace,
            name: k8sObjects.name,
            node: k8sObjects.node,
            ownerKind: k8sObjects.ownerKind,
            ownerName: k8sObjects.ownerName,
            workloadKind: k8sObjects.workloadKind,
            workloadName: k8sObjects.workloadName,
            labels: k8sObjects.labels,
            lastSeenAt: k8sObjects.lastSeenAt,
            deletedAt: k8sObjects.deletedAt,
          })
          .from(k8sObjects)
          .where(and(inArray(k8sObjects.cluster, names), eq(k8sObjects.kind, 'Pod'), inArray(k8sObjects.name, part)));
        for (const { name, ...row } of rows) found.get(name)?.push(row);
      }
    }
    for (const [pod, rows] of found) {
      cache.delete(pod);
      cache.set(pod, { at: now, rows });
    }
    while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  },
  lookup(q) {
    const rows = cache.get(q.pod)?.rows;
    const row = rows?.length ? pickPod(rows, q) : null;
    return row ? podRowMetadata(row) : null;
  },
};

/** Tests: forget cached pods and clusters. */
export function resetKubernetesPodCache(): void {
  cache.clear();
  clusters = null;
}
