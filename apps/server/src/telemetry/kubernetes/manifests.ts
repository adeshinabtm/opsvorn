// Object specs for Kubernetes posture scanning (Security → Cloud security): the k8sobjects intake
// keeps a sanitized copy of the objects the posture normalizer reads (top-level workloads, RBAC,
// service accounts, services, ingresses, network policies, namespaces) and
// kubernetesPostureSource serves them to scans. Pulled objects that stop being refreshed are marked
// deleted (only once a newer pull of the cluster arrived), then purged with the inventory.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { sha256 } from '../../lib/crypto';
import { type K8sObject, type PostureKubernetesSource, postureKubernetesSource, setPostureKubernetesSource } from '../../security/posture/cloudapi';
import { isSecretReference, SECRET_NAME } from '../../security/posture/collectors/common';
import { K8S_LIMITS, type K8sClusterMeta, type K8sPullInfo, type K8sSource } from '../../shared/kubernetes';
import { isObject } from '../intake/common';
import { chunk, dbState, Lru, query } from '../metrics/db';

type Raw = Record<string, unknown>;
type Db = Pick<Ctx, 'db'>;

/** Plural resource names (the k8sobjects `k8s.resource.name` attribute) of the kinds kept, by kind. */
export const MANIFEST_RESOURCES: Readonly<Record<string, string>> = {
  pods: 'Pod',
  deployments: 'Deployment',
  statefulsets: 'StatefulSet',
  daemonsets: 'DaemonSet',
  replicasets: 'ReplicaSet',
  replicationcontrollers: 'ReplicationController',
  jobs: 'Job',
  cronjobs: 'CronJob',
  serviceaccounts: 'ServiceAccount',
  roles: 'Role',
  clusterroles: 'ClusterRole',
  rolebindings: 'RoleBinding',
  clusterrolebindings: 'ClusterRoleBinding',
  services: 'Service',
  ingresses: 'Ingress',
  networkpolicies: 'NetworkPolicy',
  namespaces: 'Namespace',
};
export const MANIFEST_KINDS: readonly string[] = [...new Set(Object.values(MANIFEST_RESOURCES))];
const KINDS: ReadonlySet<string> = new Set(MANIFEST_KINDS);
/** A pod-bearing object whose controller is one of these is not a top-level workload (posture skips it). */
const CONTROLLERS: ReadonlySet<string> = new Set(['ReplicaSet', 'Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'ReplicationController']);
const POD_BEARING: ReadonlySet<string> = new Set([...CONTROLLERS, 'Pod']);
const CLUSTER_SCOPED: ReadonlySet<string> = new Set(['Namespace', 'ClusterRole', 'ClusterRoleBinding']);

export const MANIFEST_LIMITS = {
  /** Live and recently deleted manifests kept per cluster; beyond it new objects are dropped. */
  maxPerCluster: 20_000,
  /** Larger objects (after sanitizing) are dropped. */
  maxObjectBytes: 256 * 1024,
  chunk: 200,
};

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';
export const REDACTED = '[redacted]';

/** A manifest ready to store. */
export interface K8sManifest {
  kind: string;
  /** '' for cluster-scoped kinds. */
  namespace: string;
  name: string;
  uid: string | null;
  object: K8sObject;
  hash: string;
}

/** The kind of a raw object kept for posture scanning, from its `kind` or the pulled resource; null for other kinds. */
export function manifestKind(raw: Raw, resourceName?: string | null): string | null {
  const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : null;
  if (kind) return KINDS.has(kind) ? kind : null;
  return (resourceName && MANIFEST_RESOURCES[resourceName.toLowerCase()]) || null;
}

/** False for pods and workloads run by a controller (a Deployment's ReplicaSets and pods, a CronJob's Jobs…). */
export function isTopLevel(kind: string, raw: Raw): boolean {
  if (!POD_BEARING.has(kind)) return true;
  const owners = Array.isArray((raw.metadata as Raw | undefined)?.ownerReferences) ? ((raw.metadata as Raw).ownerReferences as unknown[]) : [];
  return !owners.some((r) => isObject(r) && r.controller !== false && CONTROLLERS.has(String(r.kind ?? '')));
}

function redactArgs(args: unknown): unknown {
  if (!Array.isArray(args)) return args;
  let secretNext = false;
  return args.map((a) => {
    if (typeof a !== 'string') return a;
    if (secretNext) {
      secretNext = false;
      if (!a.startsWith('-')) return REDACTED;
    }
    const m = /^(--?[A-Za-z0-9._-]+)(=)(.*)$/.exec(a);
    if (m) return SECRET_NAME.test(m[1]!) && m[3] ? `${m[1]}=${REDACTED}` : a;
    if (/^--?[A-Za-z0-9._-]+$/.test(a) && SECRET_NAME.test(a)) secretNext = true;
    return a;
  });
}

function redactContainers(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((c) => {
    if (!isObject(c)) return c;
    const out: Raw = { ...c };
    if (Array.isArray(c.env))
      out.env = c.env.map((e) => {
        if (!isObject(e) || typeof e.value !== 'string') return e;
        // Empty values and references to a secret store say nothing secret; anything else is redacted.
        return e.value.trim() === '' || isSecretReference(e.value) ? e : { ...e, value: REDACTED };
      });
    if (c.args !== undefined) out.args = redactArgs(c.args);
    if (c.command !== undefined) out.command = redactArgs(c.command);
    return out;
  });
}

function redactPodSpec(spec: unknown): unknown {
  if (!isObject(spec)) return spec;
  const out: Raw = { ...spec };
  for (const key of ['containers', 'initContainers', 'ephemeralContainers']) if (spec[key] !== undefined) out[key] = redactContainers(spec[key]);
  return out;
}

/** Copies `o` with the pod spec at `path` (under `spec`) passed through `fn`. */
function withPodSpec(o: Raw, path: string[], fn: (spec: unknown) => unknown): Raw {
  const go = (node: unknown, i: number): unknown => {
    if (i === path.length) return fn(node);
    if (!isObject(node) || !isObject(node[path[i]!])) return node;
    return { ...node, [path[i]!]: go(node[path[i]!], i + 1) };
  };
  return go(o, 0) as Raw;
}

/** The object's metadata.name, or null when it has none or it is too long to store. */
export function manifestName(raw: Raw): string | null {
  const name = isObject(raw.metadata) && typeof raw.metadata.name === 'string' ? raw.metadata.name.trim() : '';
  return name && name.length <= K8S_LIMITS.maxNameLength ? name : null;
}

/**
 * The stored form of an object: no status, managed fields or last-applied annotation; env values
 * (other than empty values and secret-store references) and secret-looking flag values redacted.
 * Null when the object has no valid name or is too large.
 */
export function sanitizeManifest(kind: string, raw: Raw): K8sManifest | null {
  const meta = isObject(raw.metadata) ? raw.metadata : null;
  const name = manifestName(raw);
  if (!meta || !name) return null;
  const { status: _status, ...rest } = raw;
  const { managedFields: _managed, ...metadata } = meta;
  if (isObject(metadata.annotations) && LAST_APPLIED in metadata.annotations) {
    const { [LAST_APPLIED]: _applied, ...annotations } = metadata.annotations;
    metadata.annotations = annotations;
  }
  let object: Raw = { ...rest, kind, metadata };
  if (kind === 'Pod') object = withPodSpec(object, ['spec'], redactPodSpec);
  else if (kind === 'CronJob') object = withPodSpec(object, ['spec', 'jobTemplate', 'spec', 'template', 'spec'], redactPodSpec);
  else if (POD_BEARING.has(kind)) object = withPodSpec(object, ['spec', 'template', 'spec'], redactPodSpec);
  const namespace = CLUSTER_SCOPED.has(kind) ? '' : typeof metadata.namespace === 'string' && metadata.namespace ? metadata.namespace : 'default';
  const json = JSON.stringify(object);
  if (json.length > MANIFEST_LIMITS.maxObjectBytes) return null;
  return { kind, namespace, name, uid: typeof metadata.uid === 'string' ? metadata.uid : null, object: object as K8sObject, hash: sha256(json) };
}

// ---------------------------------------------------------------- storage

const keyOf = (cluster: string, m: { kind: string; namespace: string; name: string }) => `${cluster}\n${m.kind}\n${m.namespace}\n${m.name}`;
const isoOf = (t: number) => new Date(t).toISOString();

/** Hash of the stored object by key: unchanged objects of a pull are only touched. */
const hashes = (ctx: Db) => dbState(ctx, 'kubernetes.manifests', () => new Lru<string, string>(100_000));

export interface ManifestStoreResult {
  written: number;
  touched: number;
  dropped: number;
}

/**
 * Stores the manifests of a k8sobjects export for a cluster: pulled or watched objects are
 * upserted (unchanged ones only touched), watch deletions mark them deleted.
 */
export async function storeManifests(
  ctx: Db,
  cluster: string,
  manifests: K8sManifest[],
  opts: { source: K8sSource; deleted?: boolean; now?: number },
): Promise<ManifestStoreResult> {
  const now = opts.now ?? Date.now();
  const res: ManifestStoreResult = { written: 0, touched: 0, dropped: 0 };
  // The newest state of each object wins within a batch.
  const unique = [...new Map(manifests.map((m) => [keyOf(cluster, m), m])).values()];
  if (!unique.length) return res;
  const cache = hashes(ctx);
  if (opts.deleted) {
    for (const part of chunk(unique, MANIFEST_LIMITS.chunk)) {
      const rows = await query<{ kind: string }>(
        ctx,
        sql`
          update k8s_manifests m set deleted_at = ${isoOf(now)}::timestamptz, source = ${opts.source}
          from jsonb_to_recordset(${JSON.stringify(part.map(({ kind, namespace, name }) => ({ kind, namespace, name })))}::jsonb) as r(kind text, namespace text, name text)
          where m.cluster = ${cluster} and m.kind = r.kind and m.namespace = r.namespace and m.name = r.name and m.deleted_at is null
          returning m.kind`,
      );
      res.written += rows.length;
    }
    for (const m of unique) cache.delete(keyOf(cluster, m));
    return res;
  }
  // Unchanged objects (same hash as stored): refresh last_seen_at only.
  const candidates = unique.filter((m) => cache.get(keyOf(cluster, m)) === m.hash);
  const touched = new Set<string>();
  for (const part of chunk(candidates, 1000)) {
    const rows = await query<{ kind: string; namespace: string; name: string }>(
      ctx,
      sql`
        update k8s_manifests m set last_seen_at = greatest(m.last_seen_at, ${isoOf(now)}::timestamptz), deleted_at = null, source = ${opts.source}
        from jsonb_to_recordset(${JSON.stringify(part.map(({ kind, namespace, name, hash }) => ({ kind, namespace, name, hash })))}::jsonb)
          as r(kind text, namespace text, name text, hash text)
        where m.cluster = ${cluster} and m.kind = r.kind and m.namespace = r.namespace and m.name = r.name and m.hash = r.hash
        returning m.kind, m.namespace, m.name`,
    );
    for (const r of rows) touched.add(keyOf(cluster, r));
  }
  res.touched = touched.size;
  const full = unique.filter((m) => !touched.has(keyOf(cluster, m)));
  if (!full.length) return res;
  const [count] = await query<{ n: unknown }>(ctx, sql`select count(*) as n from k8s_manifests where cluster = ${cluster}`);
  const atCap = Number(count?.n ?? 0) >= MANIFEST_LIMITS.maxPerCluster;
  for (const part of chunk(full, MANIFEST_LIMITS.chunk)) {
    const records = JSON.stringify(part.map(({ kind, namespace, name, uid, object, hash }) => ({ kind, namespace, name, uid, object, hash })));
    const rows = atCap
      ? // At the cap only objects already stored are updated.
        await query<{ kind: string; namespace: string; name: string }>(
          ctx,
          sql`
            update k8s_manifests m set uid = r.uid, object = r.object, hash = r.hash, source = ${opts.source},
              last_seen_at = greatest(m.last_seen_at, ${isoOf(now)}::timestamptz), deleted_at = null
            from jsonb_to_recordset(${records}::jsonb) as r(kind text, namespace text, name text, uid text, object jsonb, hash text)
            where m.cluster = ${cluster} and m.kind = r.kind and m.namespace = r.namespace and m.name = r.name
            returning m.kind, m.namespace, m.name`,
        )
      : await query<{ kind: string; namespace: string; name: string }>(
          ctx,
          sql`
            insert into k8s_manifests (cluster, kind, namespace, name, uid, object, hash, source, last_seen_at, deleted_at)
            select ${cluster}, r.kind, r.namespace, r.name, r.uid, r.object, r.hash, ${opts.source}, ${isoOf(now)}::timestamptz, null
            from jsonb_to_recordset(${records}::jsonb) as r(kind text, namespace text, name text, uid text, object jsonb, hash text)
            on conflict (cluster, kind, namespace, name) do update set
              uid = excluded.uid, object = excluded.object, hash = excluded.hash, source = excluded.source,
              last_seen_at = greatest(k8s_manifests.last_seen_at, excluded.last_seen_at), deleted_at = null
            returning kind, namespace, name`,
        );
    const stored = new Set(rows.map((r) => keyOf(cluster, r)));
    for (const m of part) {
      const key = keyOf(cluster, m);
      if (stored.has(key)) {
        cache.set(key, m.hash);
        res.written++;
      } else {
        cache.delete(key);
        res.dropped++;
      }
    }
  }
  return res;
}

/**
 * Marks pulled manifests deleted when they missed `staleIntervals` pulls of their kind (the
 * interval learned per kind, else the cluster's shortest), and only once a newer pull of the
 * cluster arrived: a collector that went silent deletes nothing.
 */
export async function markStaleManifests(ctx: Db, now = Date.now()): Promise<number> {
  const clusters = await query<{ name: string; meta: K8sClusterMeta | null }>(ctx, sql`select name, meta from k8s_clusters`);
  let marked = 0;
  for (const c of clusters) {
    const pulls = c.meta?.pulls ?? {};
    const infos = Object.values(pulls).filter((p): p is K8sPullInfo => !!p && typeof p.receivedAt === 'number');
    if (!infos.length) continue;
    const lastPull = Math.max(...infos.map((p) => p.receivedAt));
    const intervals = infos.map((p) => p.intervalMs).filter((n): n is number => typeof n === 'number' && n > 0);
    const fallback = intervals.length ? Math.min(...intervals) : K8S_LIMITS.defaultPullIntervalMs;
    const thresholds = MANIFEST_KINDS.map((kind) => ({
      kind,
      t: isoOf(Math.min(now - K8S_LIMITS.staleIntervals * (pulls[kind]?.intervalMs ?? fallback), lastPull - 30_000)),
    }));
    const rows = await query<{ kind: string; namespace: string; name: string }>(
      ctx,
      sql`
        update k8s_manifests m set deleted_at = ${isoOf(now)}::timestamptz
        from jsonb_to_recordset(${JSON.stringify(thresholds)}::jsonb) as r(kind text, t timestamptz)
        where m.cluster = ${c.name} and m.kind = r.kind and m.source = 'snapshot' and m.deleted_at is null and m.last_seen_at < r.t
        returning m.kind, m.namespace, m.name`,
    );
    const cache = hashes(ctx);
    for (const r of rows) cache.delete(keyOf(c.name, r));
    marked += rows.length;
  }
  return marked;
}

/** Purges manifests deleted past the inventory's retention and those of removed clusters. */
export async function purgeManifests(ctx: Db, now = Date.now()): Promise<number> {
  const [row] = await query<{ n: unknown }>(
    ctx,
    sql`
      with d as (
        delete from k8s_manifests
        where deleted_at < ${isoOf(now - K8S_LIMITS.deletedRetentionMs)}::timestamptz
          or cluster not in (select name from k8s_clusters)
        returning 1)
      select count(*) as n from d`,
  );
  return Number(row?.n ?? 0);
}

/** Removes a cluster's manifests (the cluster was deleted). */
export async function deleteClusterManifests(ctx: Db, cluster: string): Promise<void> {
  await ctx.db.execute(sql`delete from k8s_manifests where cluster = ${cluster}`);
  hashes(ctx).clear();
}

/** Forgets the stored hashes (tests). */
export function resetManifestCache(ctx: Db): void {
  hashes(ctx).clear();
}

// ---------------------------------------------------------------- posture source

/**
 * Every cluster has ClusterRoles, so live ClusterRole specs show the collector pulls the RBAC and
 * network policy kinds. Without them the namespace and service account rules would judge missing
 * data (every namespace "without network policies"), so such clusters are not scanned.
 */
const reportsRbac = (cluster: SQL) => sql`exists (select 1 from k8s_manifests m where m.cluster = ${cluster} and m.kind = 'ClusterRole' and m.deleted_at is null)`;

/** Clusters whose collector reports the posture kinds, and their live objects, for scans of `k8s:<cluster>` accounts. */
export const kubernetesPostureSource: PostureKubernetesSource = {
  async clusters(ctx) {
    const rows = await query<{ name: string }>(ctx, sql`select c.name from k8s_clusters c where ${reportsRbac(sql`c.name`)} order by c.name`);
    return rows.map((r) => ({ name: r.name, externalId: r.name }));
  },
  async objects(ctx, cluster, signal) {
    signal?.throwIfAborted();
    const [ok] = await query<{ ok: boolean }>(ctx, sql`select ${reportsRbac(sql`${cluster}`)} as ok`);
    if (!ok?.ok)
      throw new Error(
        `The collector of cluster ${cluster} does not report roles, bindings, service accounts and network policies: turn on objects.posture in the opsvorn-k8s chart (or add those k8sobjects pulls to your collector)`,
      );
    const rows = await query<{ object: K8sObject }>(ctx, sql`select object from k8s_manifests where cluster = ${cluster} and deleted_at is null order by kind, namespace, name`);
    signal?.throwIfAborted();
    return rows.map((r) => r.object);
  },
};

/** Serves the k8sobjects intake to posture scanning unless something (a test, the demo) bound its own source. */
export function bindKubernetesPosture(): void {
  if (!postureKubernetesSource()) setPostureKubernetesSource(kubernetesPostureSource);
}
