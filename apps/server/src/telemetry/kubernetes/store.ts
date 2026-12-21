// Kubernetes object store (k8s_objects, k8s_clusters): batched upserts from snapshots, watch events
// and metrics, deletion marking, usage columns, retention and cluster bookkeeping.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import {
  K8S_KINDS,
  K8S_LIMITS,
  type K8sClusterMeta,
  type K8sHealth,
  type K8sKind,
  type K8sMetricScheme,
  type K8sObject,
  type K8sPullInfo,
  type K8sSource,
  type K8sSummary,
  type K8sUsage,
} from '../../shared/kubernetes';
import { chunk, dbState, Lru, num, numOrNull, query } from '../metrics/db';
import { deleteClusterManifests } from './manifests';
import type { K8sObjectInput } from './normalize';

export type K8sDb = Pick<Ctx, 'db'>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHUNK = 1000;
/** Unchanged objects (same uid and resourceVersion) only get last_seen_at bumped, for at most this long. */
const FULL_REFRESH_MS = 15 * MINUTE;
/** Restart checkpoints move forward this often, so recent restarts cover the last 30-60 minutes. */
const RESTART_WINDOW_MS = 30 * MINUTE;
const VERSION_CACHE = 100_000;
/** Usage older than this is not shown. */
const USAGE_FRESH_MS = 15 * MINUTE;
/** Kinds whose previous summary is read on upsert (rollouts, autoscaling). */
const TRACKED_SUMMARY: ReadonlySet<string> = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'HorizontalPodAutoscaler']);
/** Kinds whose writes are reported back as transitions (change events). */
const TRACKED: ReadonlySet<string> = new Set([...TRACKED_SUMMARY, 'Node']);

// ---------------------------------------------------------------- small helpers

export function toMs(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  const t = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

export function toIso(v: unknown): string | null {
  const t = toMs(v);
  return t === null ? null : new Date(t).toISOString();
}

const isoOf = (t: number | null | undefined): string | null => (t === null || t === undefined ? null : new Date(t).toISOString());
const unhealthy = (h: string | null | undefined) => h === 'critical' || h === 'warning';

export function objectKey(cluster: string, o: { kind: string; namespace: string; name: string }): string {
  return `${cluster}\u0000${o.kind}\u0000${o.namespace}\u0000${o.name}`;
}

/** Whether resourceVersion `a` is older than `b` (both numeric, as etcd revisions are). */
function olderVersion(a: string | null, b: string | null): boolean {
  if (!a || !b || !/^\d{1,19}$/.test(a) || !/^\d{1,19}$/.test(b)) return false;
  return a.length !== b.length ? a.length < b.length : a < b;
}

// ---------------------------------------------------------------- per-database caches

interface ClusterCache {
  firstSeenAt: number | null;
  meta: K8sClusterMeta;
  /** Rows of the cluster (approximate), refreshed at most every minute. */
  count: number | null;
  countAt: number;
  /** Kinds with rows: the first snapshot of a kind skips reading previous state. */
  kinds: Set<string>;
  /** When a kind was last confirmed absent (another replica may have written it since). */
  absentAt: Map<string, number>;
}

const clusterCaches = (ctx: K8sDb) => dbState(ctx, 'kubernetes.clusters', () => new Map<string, ClusterCache>());

interface VersionEntry {
  id: string;
  version: string;
  fullAt: number;
}

const versionCache = (ctx: K8sDb) => dbState(ctx, 'kubernetes.versions', () => new Lru<string, VersionEntry>(VERSION_CACHE));

async function clusterCache(ctx: K8sDb, cluster: string): Promise<ClusterCache> {
  const map = clusterCaches(ctx);
  const cached = map.get(cluster);
  if (cached) return cached;
  const [row] = await query<{ first_seen_at: unknown; meta: K8sClusterMeta | null }>(ctx, sql`select first_seen_at, meta from k8s_clusters where name = ${cluster}`);
  const kinds = await query<{ kind: string; n: unknown }>(ctx, sql`select kind, count(*) as n from k8s_objects where cluster = ${cluster} group by kind`);
  const c: ClusterCache = {
    firstSeenAt: row ? toMs(row.first_seen_at) : null,
    meta: row?.meta ?? {},
    count: kinds.reduce((s, k) => s + num(k.n), 0),
    countAt: Date.now(),
    kinds: new Set(kinds.map((k) => k.kind)),
    absentAt: new Map(),
  };
  map.set(cluster, c);
  return c;
}

/** Whether the cluster may already have objects of a kind (re-checked at most once a minute when absent). */
async function kindKnown(ctx: K8sDb, cluster: string, cache: ClusterCache, kind: string, now: number): Promise<boolean> {
  if (cache.kinds.has(kind)) return true;
  const checked = cache.absentAt.get(kind);
  if (checked !== undefined && now - checked < MINUTE) return false;
  const [row] = await query<{ one: unknown }>(ctx, sql`select 1 as one from k8s_objects where cluster = ${cluster} and kind = ${kind} limit 1`);
  if (row) cache.kinds.add(kind);
  else cache.absentAt.set(kind, now);
  return !!row;
}

/** Forgets cached state (after deleting a cluster, and in tests). */
export function resetKubernetesCaches(ctx: K8sDb, cluster?: string): void {
  if (cluster) clusterCaches(ctx).delete(cluster);
  else clusterCaches(ctx).clear();
  versionCache(ctx).clear();
}

// ---------------------------------------------------------------- clusters

export interface ClusterPatch {
  provider?: string | null;
  distribution?: string | null;
  version?: string | null;
  collectorVersion?: string | null;
  agentVersion?: string | null;
  /** What was received (sets lastSnapshotAt / lastWatchAt / lastMetricsAt). */
  source?: K8sSource | K8sSource[];
  scheme?: K8sMetricScheme | null;
  /** Pull infos to merge (k8sobjects pulls per kind). */
  pulls?: Partial<Record<string, K8sPullInfo>>;
}

/** Creates or refreshes the cluster row (last seen, versions, metadata). Returns its first-seen time. */
export async function touchCluster(ctx: K8sDb, cluster: string, patch: ClusterPatch = {}, now = Date.now()): Promise<number> {
  const cache = await clusterCache(ctx, cluster);
  const meta: K8sClusterMeta = {};
  const sources = new Set([patch.source ?? []].flat());
  if (sources.has('snapshot')) meta.lastSnapshotAt = now;
  if (sources.has('watch')) meta.lastWatchAt = now;
  if (sources.has('metrics')) meta.lastMetricsAt = now;
  const schemes = cache.meta.schemes ?? [];
  if (patch.scheme && !schemes.includes(patch.scheme)) meta.schemes = [...schemes, patch.scheme].sort();
  if (patch.pulls) meta.pulls = { ...cache.meta.pulls, ...patch.pulls };
  const [row] = await query<{ first_seen_at: unknown }>(
    ctx,
    sql`
      insert into k8s_clusters (name, provider, distribution, version, collector_version, agent_version, first_seen_at, last_seen_at, meta)
      values (${cluster}, ${patch.provider ?? null}, ${patch.distribution ?? null}, ${patch.version ?? null}, ${patch.collectorVersion ?? null},
        ${patch.agentVersion ?? null}, ${isoOf(now)}::timestamptz, ${isoOf(now)}::timestamptz, ${JSON.stringify(meta)}::jsonb)
      on conflict (name) do update set
        provider = coalesce(excluded.provider, k8s_clusters.provider),
        distribution = coalesce(excluded.distribution, k8s_clusters.distribution),
        version = coalesce(excluded.version, k8s_clusters.version),
        collector_version = coalesce(excluded.collector_version, k8s_clusters.collector_version),
        agent_version = coalesce(excluded.agent_version, k8s_clusters.agent_version),
        last_seen_at = greatest(k8s_clusters.last_seen_at, excluded.last_seen_at),
        meta = k8s_clusters.meta || excluded.meta
      returning first_seen_at`,
  );
  Object.assign(cache.meta, meta);
  cache.firstSeenAt = toMs(row?.first_seen_at) ?? cache.firstSeenAt ?? now;
  return cache.firstSeenAt;
}

export type PullState = 'new' | 'same' | 'old';

/**
 * Notes a k8sobjects pull of a kind (all records of one pull share their observed time, though
 * batching may split them across requests) and learns the pull interval. Returns the pull info to
 * store with touchCluster and whether this is a new pull, another part of the latest one, or a
 * late part of an older one.
 */
export async function notePull(ctx: K8sDb, cluster: string, kind: string, observedAt: number, now = Date.now()): Promise<{ state: PullState; info: K8sPullInfo }> {
  const cache = await clusterCache(ctx, cluster);
  const prev = cache.meta.pulls?.[kind];
  if (prev && observedAt === prev.lastAt) return { state: 'same', info: prev };
  if (prev && observedAt < prev.lastAt) return { state: 'old', info: prev };
  const delta = prev ? observedAt - prev.lastAt : null;
  const intervalMs = delta === null ? null : Math.min(24 * HOUR, Math.max(15_000, delta));
  const info: K8sPullInfo = { lastAt: observedAt, receivedAt: now, intervalMs: intervalMs ?? prev?.intervalMs ?? null };
  cache.meta.pulls = { ...cache.meta.pulls, [kind]: info };
  return { state: 'new', info };
}

async function noteDropped(ctx: K8sDb, cluster: string, dropped: number): Promise<void> {
  const cache = await clusterCache(ctx, cluster);
  cache.meta.dropped = (cache.meta.dropped ?? 0) + dropped;
  await ctx.db.execute(sql`
    update k8s_clusters set meta = meta || jsonb_build_object('dropped', coalesce((meta->>'dropped')::bigint, 0) + ${dropped}::bigint)
    where name = ${cluster}`);
}

// ---------------------------------------------------------------- object upserts

export interface UpsertOptions {
  source: K8sSource;
  now?: number;
  /** Watch DELETED events: keep the last state and mark the objects deleted. */
  deleted?: boolean;
  /** Metric naming scheme the objects were derived from. */
  scheme?: K8sMetricScheme | null;
}

/** State of an object before an upsert. */
export interface K8sPrevious {
  id: string;
  uid: string | null;
  resourceVersion: string | null;
  specHash: string | null;
  source: string;
  status: string;
  health: string;
  restarts: number;
  restartsBase: number;
  restartsBaseAt: number | null;
  restartsMid: number | null;
  restartsMidAt: number | null;
  unhealthySince: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  deletedAt: number | null;
  /** Previous summary of workloads and autoscalers (null for other kinds). */
  summary: K8sSummary | null;
}

export interface K8sTransition {
  id: string;
  input: K8sObjectInput;
  prev: K8sPrevious | null;
  deleted: boolean;
}

export interface UpsertResult {
  /** Rows inserted or rewritten. */
  written: number;
  /** Unchanged objects whose last_seen_at was bumped. */
  touched: number;
  /** Metric-derived objects skipped because a fresher snapshot exists, and outdated watch events. */
  skipped: number;
  /** New objects dropped because the cluster reached maxObjectsPerCluster. */
  dropped: number;
  /** Workloads, autoscalers and nodes written, with their previous state (rollouts, scaling, node joins). */
  transitions: K8sTransition[];
}

interface PrevRow {
  id: string;
  kind: string;
  namespace: string;
  name: string;
  uid: string | null;
  resource_version: string | null;
  spec_hash: string | null;
  source: string;
  status: string;
  health: string;
  restarts: unknown;
  restarts_base: unknown;
  restarts_base_at: unknown;
  restarts_mid: unknown;
  restarts_mid_at: unknown;
  unhealthy_since: unknown;
  first_seen_at: unknown;
  last_seen_at: unknown;
  deleted_at: unknown;
  summary: K8sSummary | null;
}

async function previousState(ctx: K8sDb, cluster: string, inputs: K8sObjectInput[]): Promise<Map<string, K8sPrevious>> {
  const keys = JSON.stringify(inputs.map((i) => ({ k: i.kind, ns: i.namespace, n: i.name })));
  const rows = await query<PrevRow>(
    ctx,
    sql`
      select o.id, o.kind, o.namespace, o.name, o.uid, o.resource_version, o.spec_hash, o.source, o.status, o.health, o.restarts,
        o.restarts_base, o.restarts_base_at, o.restarts_mid, o.restarts_mid_at, o.unhealthy_since, o.first_seen_at, o.last_seen_at,
        o.deleted_at, case when o.kind in ('Deployment', 'StatefulSet', 'DaemonSet', 'HorizontalPodAutoscaler') then o.summary end as summary
      from jsonb_to_recordset(${keys}::jsonb) as k(k text, ns text, n text)
      join k8s_objects o on o.cluster = ${cluster} and o.kind = k.k and o.namespace = k.ns and o.name = k.n`,
  );
  const out = new Map<string, K8sPrevious>();
  for (const r of rows) {
    out.set(objectKey(cluster, r), {
      id: r.id,
      uid: r.uid,
      resourceVersion: r.resource_version,
      specHash: r.spec_hash,
      source: r.source,
      status: r.status,
      health: r.health,
      restarts: num(r.restarts),
      restartsBase: num(r.restarts_base),
      restartsBaseAt: toMs(r.restarts_base_at),
      restartsMid: numOrNull(r.restarts_mid),
      restartsMidAt: toMs(r.restarts_mid_at),
      unhealthySince: toMs(r.unhealthy_since),
      firstSeenAt: toMs(r.first_seen_at) ?? 0,
      lastSeenAt: toMs(r.last_seen_at) ?? 0,
      deletedAt: toMs(r.deleted_at),
      summary: r.summary ?? null,
    });
  }
  return out;
}

interface RowJson {
  kind: string;
  namespace: string;
  name: string;
  uid: string | null;
  rv: string | null;
  owner_kind: string | null;
  owner_name: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  node: string | null;
  labels: Record<string, string>;
  annotations: Record<string, string>;
  summary: K8sSummary;
  spec_hash: string | null;
  source: K8sSource;
  status: string;
  health: K8sHealth;
  restarts: number;
  restarts_base: number;
  restarts_base_at: string | null;
  restarts_mid: number | null;
  restarts_mid_at: string | null;
  metric_scheme: string | null;
  created_at: string | null;
  unhealthy_since: string | null;
  first_seen_at: string | null;
  last_seen_at: string;
  deleted_at: string | null;
}

/** The row to write for an input, merged with the previous state (restart checkpoints, unhealthy since…). */
function mergeRow(input: K8sObjectInput, prev: K8sPrevious | null, opts: UpsertOptions, now: number): RowJson {
  const sameObject = !!prev && !(prev.uid && input.uid && prev.uid !== input.uid);
  const restarts = Math.max(0, Math.trunc(input.restarts) || 0);
  let base: number;
  let baseAt: number | null;
  let mid: number | null;
  let midAt: number | null;
  if (!prev || !sameObject || restarts < prev.restartsBase) {
    // First sight: restarts of objects younger than an hour all count as recent.
    base = input.createdAt !== null && now - input.createdAt < HOUR ? 0 : restarts;
    baseAt = now;
    mid = null;
    midAt = null;
  } else if (prev.restartsMidAt === null || now - prev.restartsMidAt >= RESTART_WINDOW_MS) {
    base = prev.restartsMid ?? prev.restartsBase;
    baseAt = prev.restartsMid !== null ? prev.restartsMidAt : prev.restartsBaseAt;
    mid = restarts;
    midAt = now;
  } else {
    base = prev.restartsBase;
    baseAt = prev.restartsBaseAt;
    mid = prev.restartsMid;
    midAt = prev.restartsMidAt;
  }
  let since: number | null = null;
  if (unhealthy(input.health)) {
    const hint = input.unhealthySince !== null ? Math.min(input.unhealthySince, now) : null;
    const carried = sameObject && prev && unhealthy(prev.health) && prev.deletedAt === null ? prev.unhealthySince : null;
    since = carried !== null && hint !== null ? Math.min(carried, hint) : (carried ?? hint ?? now);
  }
  const metrics = opts.source === 'metrics';
  return {
    kind: input.kind,
    namespace: input.namespace,
    name: input.name,
    uid: input.uid ?? (metrics && sameObject ? (prev?.uid ?? null) : null),
    rv: metrics ? (sameObject ? (prev?.resourceVersion ?? null) : null) : input.resourceVersion,
    owner_kind: input.ownerKind,
    owner_name: input.ownerName,
    workload_kind: input.workloadKind,
    workload_name: input.workloadName,
    node: input.node,
    labels: input.labels,
    annotations: input.annotations,
    summary: input.summary,
    spec_hash: input.specHash,
    source: opts.source,
    status: input.status,
    health: input.health,
    restarts,
    restarts_base: base,
    restarts_base_at: isoOf(baseAt),
    restarts_mid: mid,
    restarts_mid_at: isoOf(midAt),
    metric_scheme: opts.scheme ?? null,
    created_at: isoOf(input.createdAt),
    unhealthy_since: isoOf(since),
    first_seen_at: isoOf(sameObject && prev ? prev.firstSeenAt : now),
    last_seen_at: isoOf(now)!,
    deleted_at: opts.deleted ? isoOf(prev?.deletedAt ?? now) : null,
  };
}

async function writeRows(ctx: K8sDb, cluster: string, rows: RowJson[]): Promise<Map<string, string>> {
  const json = JSON.stringify(rows);
  const out = await query<{ id: string; kind: string; namespace: string; name: string }>(
    ctx,
    sql`
      insert into k8s_objects as o (cluster, kind, namespace, name, uid, resource_version, owner_kind, owner_name, workload_kind,
        workload_name, node, labels, annotations, summary, spec_hash, source, status, health, restarts, restarts_base, restarts_base_at,
        restarts_mid, restarts_mid_at, metric_scheme, k8s_created_at, unhealthy_since, first_seen_at, last_seen_at, deleted_at)
      select ${cluster}, r.kind, r.namespace, r.name, r.uid, r.rv, r.owner_kind, r.owner_name, r.workload_kind, r.workload_name, r.node,
        coalesce(r.labels, '{}'::jsonb), coalesce(r.annotations, '{}'::jsonb), coalesce(r.summary, '{}'::jsonb), r.spec_hash, r.source,
        r.status, r.health, r.restarts, r.restarts_base, r.restarts_base_at, r.restarts_mid, r.restarts_mid_at, r.metric_scheme,
        r.created_at, r.unhealthy_since, coalesce(r.first_seen_at, r.last_seen_at), r.last_seen_at, r.deleted_at
      from jsonb_to_recordset(${json}::jsonb) as r(kind text, namespace text, name text, uid text, rv text, owner_kind text,
        owner_name text, workload_kind text, workload_name text, node text, labels jsonb, annotations jsonb, summary jsonb,
        spec_hash text, source text, status text, health text, restarts int, restarts_base int, restarts_base_at timestamptz,
        restarts_mid int, restarts_mid_at timestamptz, metric_scheme text, created_at timestamptz, unhealthy_since timestamptz,
        first_seen_at timestamptz, last_seen_at timestamptz, deleted_at timestamptz)
      on conflict (cluster, kind, namespace, name) do update set
        uid = excluded.uid,
        resource_version = excluded.resource_version,
        owner_kind = case when excluded.source = 'metrics' then coalesce(excluded.owner_kind, o.owner_kind) else excluded.owner_kind end,
        owner_name = case when excluded.source = 'metrics' then coalesce(excluded.owner_name, o.owner_name) else excluded.owner_name end,
        workload_kind = case when excluded.source = 'metrics' then coalesce(excluded.workload_kind, o.workload_kind) else excluded.workload_kind end,
        workload_name = case when excluded.source = 'metrics' then coalesce(excluded.workload_name, o.workload_name) else excluded.workload_name end,
        node = case when excluded.source = 'metrics' then coalesce(excluded.node, o.node) else excluded.node end,
        labels = case when excluded.source = 'metrics' and excluded.labels = '{}'::jsonb then o.labels else excluded.labels end,
        annotations = case when excluded.source = 'metrics' then o.annotations else excluded.annotations end,
        summary = excluded.summary,
        spec_hash = case when excluded.source = 'metrics' then o.spec_hash else excluded.spec_hash end,
        source = excluded.source,
        status = excluded.status,
        health = excluded.health,
        restarts = excluded.restarts,
        restarts_base = excluded.restarts_base,
        restarts_base_at = excluded.restarts_base_at,
        restarts_mid = excluded.restarts_mid,
        restarts_mid_at = excluded.restarts_mid_at,
        metric_scheme = coalesce(excluded.metric_scheme, o.metric_scheme),
        k8s_created_at = coalesce(excluded.k8s_created_at, o.k8s_created_at),
        unhealthy_since = excluded.unhealthy_since,
        first_seen_at = excluded.first_seen_at,
        last_seen_at = excluded.last_seen_at,
        deleted_at = excluded.deleted_at
      returning id, kind, namespace, name`,
  );
  const ids = new Map<string, string>();
  for (const r of out) ids.set(objectKey(cluster, r), r.id);
  return ids;
}

/** Bumps last_seen_at of unchanged objects; returns the ids that still exist. */
async function touchObjects(ctx: K8sDb, ids: string[], now: number): Promise<Set<string>> {
  const alive = new Set<string>();
  for (const part of chunk(ids, 5000)) {
    const rows = await query<{ id: string }>(
      ctx,
      sql`
        update k8s_objects set last_seen_at = ${isoOf(now)}::timestamptz, deleted_at = null
        where id in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(part)}::jsonb))
        returning id`,
    );
    for (const r of rows) alive.add(r.id);
  }
  return alive;
}

/** How many of `wanted` new objects fit in the cluster (the oldest deleted objects make room first). */
async function capacity(ctx: K8sDb, cluster: string, cache: ClusterCache, wanted: number, now: number): Promise<number> {
  if (wanted <= 0) return 0;
  const max = K8S_LIMITS.maxObjectsPerCluster;
  if (cache.count === null || now - cache.countAt > MINUTE) {
    const [row] = await query<{ n: unknown }>(ctx, sql`select count(*) as n from k8s_objects where cluster = ${cluster}`);
    cache.count = num(row?.n);
    cache.countAt = now;
  }
  if (cache.count + wanted <= max) return wanted;
  const excess = cache.count + wanted - max;
  const [purged] = await query<{ n: unknown }>(
    ctx,
    sql`
      with d as (
        delete from k8s_objects where id in (
          select id from k8s_objects where cluster = ${cluster} and deleted_at is not null order by deleted_at limit ${excess}
        ) returning 1
      ) select count(*) as n from d`,
  );
  cache.count = Math.max(0, cache.count - num(purged?.n));
  return Math.max(0, Math.min(wanted, max - cache.count));
}

/**
 * Writes normalized objects of one cluster. Unchanged objects (same uid and resourceVersion as last
 * written, within 15 minutes) only get last_seen_at bumped; others are merged with their previous
 * state (restart checkpoints, unhealthy-since) and upserted in batches of 1000 rows. Metric-derived
 * objects never overwrite fresh snapshot or watch state.
 */
export async function upsertObjects(ctx: K8sDb, cluster: string, inputs: K8sObjectInput[], opts: UpsertOptions): Promise<UpsertResult> {
  const now = opts.now ?? Date.now();
  const res: UpsertResult = { written: 0, touched: 0, skipped: 0, dropped: 0, transitions: [] };
  if (!inputs.length) return res;
  const byKey = new Map<string, K8sObjectInput>();
  for (const input of inputs) byKey.set(objectKey(cluster, input), input);
  const versions = versionCache(ctx);
  const touch: Array<{ key: string; id: string; input: K8sObjectInput }> = [];
  const full: Array<[string, K8sObjectInput]> = [];
  for (const [key, input] of byKey) {
    const cached = opts.source !== 'metrics' && !opts.deleted && input.uid && input.resourceVersion ? versions.get(key) : undefined;
    if (cached && cached.version === `${input.uid}:${input.resourceVersion}` && now - cached.fullAt < FULL_REFRESH_MS) touch.push({ key, id: cached.id, input });
    else full.push([key, input]);
  }
  if (touch.length) {
    const alive = await touchObjects(ctx, [...new Set(touch.map((t) => t.id))], now);
    for (const t of touch) {
      if (alive.has(t.id)) res.touched++;
      else {
        versions.delete(t.key);
        full.push([t.key, t.input]);
      }
    }
  }
  if (!full.length) return res;
  const cache = await clusterCache(ctx, cluster);
  // Kinds without any row yet (a cluster's first snapshot) need no previous state; keys are unique across chunks.
  const known = new Set<string>();
  for (const kind of new Set(full.map(([, i]) => i.kind))) if (await kindKnown(ctx, cluster, cache, kind, now)) known.add(kind);
  for (const part of chunk(full, CHUNK)) {
    const needPrev = part.some(([, i]) => known.has(i.kind));
    const prevs = needPrev ? await previousState(ctx, cluster, part.map(([, i]) => i)) : new Map<string, K8sPrevious>();
    const pending: Array<{ key: string; input: K8sObjectInput; prev: K8sPrevious | null; row: RowJson }> = [];
    for (const [key, input] of part) {
      const prev = prevs.get(key) ?? null;
      if (opts.source === 'metrics' && prev && prev.source !== 'metrics' && prev.deletedAt === null && now - prev.lastSeenAt < K8S_LIMITS.snapshotFreshMs) {
        res.skipped++;
        continue;
      }
      if (prev && !opts.deleted && opts.source !== 'metrics' && prev.uid === input.uid && olderVersion(input.resourceVersion, prev.resourceVersion)) {
        res.skipped++;
        continue;
      }
      pending.push({ key, input, prev, row: mergeRow(input, prev, opts, now) });
    }
    const newOnes = pending.filter((p) => !p.prev).length;
    const room = await capacity(ctx, cluster, cache, newOnes, now);
    let admitted = 0;
    const rows = pending.filter((p) => {
      if (p.prev) return true;
      if (admitted < room) {
        admitted++;
        return true;
      }
      res.dropped++;
      return false;
    });
    if (!rows.length) continue;
    const ids = await writeRows(
      ctx,
      cluster,
      rows.map((r) => r.row),
    );
    res.written += rows.length;
    if (cache.count !== null) cache.count += admitted;
    for (const r of rows) {
      cache.kinds.add(r.input.kind);
      const id = ids.get(r.key);
      if (!id) continue;
      if (opts.deleted || opts.source === 'metrics' || !r.input.uid || !r.input.resourceVersion) versions.delete(r.key);
      else versions.set(r.key, { id, version: `${r.input.uid}:${r.input.resourceVersion}`, fullAt: now });
      if (TRACKED.has(r.input.kind)) res.transitions.push({ id, input: r.input, prev: r.prev, deleted: !!opts.deleted });
    }
  }
  if (res.dropped) await noteDropped(ctx, cluster, res.dropped);
  return res;
}

// ---------------------------------------------------------------- usage (from the metrics store)

export interface UsageEntry {
  kind: K8sKind;
  namespace: string;
  name: string;
  /** Cores. */
  cpu: number | null;
  /** Working set bytes. */
  memory: number | null;
  /** Highest container memory usage as % of its limit (null: no limit known from metrics). */
  memLimitPct: number | null;
  containers?: Record<string, { cpu: number | null; memory: number | null }> | null;
  at: number;
  scheme: K8sMetricScheme | null;
}

/**
 * Stores current usage on pods and nodes, then rolls pod usage up to their workloads, ReplicaSets
 * and namespaces. Without a limit from metrics, a pod's memory % uses the limits of its snapshot.
 */
export async function updateUsage(ctx: K8sDb, cluster: string, entries: UsageEntry[], now = Date.now()): Promise<number> {
  let updated = 0;
  for (const part of chunk(entries, 2000)) {
    const json = JSON.stringify(
      part.map((e) => ({
        kind: e.kind,
        namespace: e.namespace,
        name: e.name,
        cpu: e.cpu,
        mem: e.memory,
        pct: e.memLimitPct,
        containers: e.containers ?? null,
        at: isoOf(e.at),
        scheme: e.scheme,
      })),
    );
    const rows = await query<{ id: string }>(
      ctx,
      sql`
        update k8s_objects o set
          cpu_usage = r.cpu,
          mem_usage = r.mem,
          mem_limit_pct = coalesce(r.pct, case
            when r.mem is not null and o.kind = 'Pod' and coalesce((o.summary->>'missingLimits')::int, 1) = 0
              then r.mem / nullif((o.summary->'limits'->>'memory')::float8, 0) * 100
          end),
          container_usage = r.containers,
          usage_at = r.at,
          metric_scheme = coalesce(r.scheme, o.metric_scheme)
        from jsonb_to_recordset(${json}::jsonb) as r(kind text, namespace text, name text, cpu float8, mem float8, pct float8,
          containers jsonb, at timestamptz, scheme text)
        where o.cluster = ${cluster} and o.kind = r.kind and o.namespace = r.namespace and o.name = r.name
        returning o.id`,
    );
    updated += rows.length;
  }
  const since = isoOf(now - USAGE_FRESH_MS);
  // Workloads (through the resolved workload and the direct owner, e.g. ReplicaSets) and namespaces.
  for (const [kindCol, nameCol] of [
    ['workload_kind', 'workload_name'],
    ['owner_kind', 'owner_name'],
  ] as const) {
    await ctx.db.execute(sql`
      update k8s_objects w set cpu_usage = a.cpu, mem_usage = a.mem, mem_limit_pct = a.pct, usage_at = a.at,
        metric_scheme = coalesce(a.scheme, w.metric_scheme)
      from (
        select namespace, ${sql.raw(kindCol)} as kind, ${sql.raw(nameCol)} as name, sum(cpu_usage) as cpu, sum(mem_usage) as mem,
          max(mem_limit_pct) as pct, max(usage_at) as at, max(metric_scheme) as scheme
        from k8s_objects
        where cluster = ${cluster} and kind = 'Pod' and deleted_at is null and usage_at > ${since}::timestamptz and ${sql.raw(kindCol)} is not null
        group by 1, 2, 3
      ) a
      where w.cluster = ${cluster} and w.kind = a.kind and w.namespace = a.namespace and w.name = a.name and w.kind <> 'Pod'`);
  }
  await ctx.db.execute(sql`
    update k8s_objects w set cpu_usage = a.cpu, mem_usage = a.mem, usage_at = a.at
    from (
      select namespace as name, sum(cpu_usage) as cpu, sum(mem_usage) as mem, max(usage_at) as at
      from k8s_objects
      where cluster = ${cluster} and kind = 'Pod' and deleted_at is null and usage_at > ${since}::timestamptz
      group by 1
    ) a
    where w.cluster = ${cluster} and w.kind = 'Namespace' and w.namespace = '' and w.name = a.name`);
  return updated;
}

// ---------------------------------------------------------------- deletion marking and retention

export interface RemovedObject {
  cluster: string;
  kind: string;
  namespace: string;
  name: string;
  uid: string | null;
  source: string;
  labels: Record<string, string>;
}

/**
 * Marks objects deleted when they stopped being refreshed: snapshot objects missing from
 * `staleIntervals` pulls (only once a newer pull arrived, so a collector outage deletes nothing),
 * and metric-derived objects whose series went quiet. Returns the objects marked.
 */
export async function markStale(ctx: K8sDb, now = Date.now()): Promise<RemovedObject[]> {
  const removed: RemovedObject[] = [];
  const clusters = await query<{ name: string; meta: K8sClusterMeta | null }>(ctx, sql`select name, meta from k8s_clusters`);
  const versions = versionCache(ctx);
  for (const c of clusters) {
    const pulls = Object.values(c.meta?.pulls ?? {}).filter((p): p is K8sPullInfo => !!p && typeof p.receivedAt === 'number');
    if (!pulls.length) continue;
    const lastPull = Math.max(...pulls.map((p) => p.receivedAt));
    const intervals = pulls.map((p) => p.intervalMs).filter((n): n is number => typeof n === 'number' && n > 0);
    const fallback = intervals.length ? Math.min(...intervals) : K8S_LIMITS.defaultPullIntervalMs;
    const thresholds = K8S_KINDS.map((kind) => {
      const interval = c.meta?.pulls?.[kind]?.intervalMs ?? fallback;
      return { kind, t: isoOf(Math.min(now - K8S_LIMITS.staleIntervals * interval, lastPull - 30_000)) };
    });
    const rows = await query<RemovedObject>(
      ctx,
      sql`
        update k8s_objects o set deleted_at = ${isoOf(now)}::timestamptz
        from jsonb_to_recordset(${JSON.stringify(thresholds)}::jsonb) as r(kind text, t timestamptz)
        where o.cluster = ${c.name} and o.kind = r.kind and o.source = 'snapshot' and o.deleted_at is null and o.last_seen_at < r.t
        returning o.cluster, o.kind, o.namespace, o.name, o.uid, o.source, o.labels`,
    );
    removed.push(...rows);
  }
  // Relative to the cluster's newest metrics too: a cluster that went silent keeps its objects (it shows as stale).
  const quiet = await query<RemovedObject>(
    ctx,
    sql`
      update k8s_objects o set deleted_at = ${isoOf(now)}::timestamptz
      from k8s_clusters c
      where o.cluster = c.name and o.source = 'metrics' and o.deleted_at is null
        and o.last_seen_at < least(
          ${isoOf(now - K8S_LIMITS.metricsStaleMs)}::timestamptz,
          to_timestamp((coalesce((c.meta->>'lastMetricsAt')::double precision, 0) - ${K8S_LIMITS.metricsStaleMs}::double precision) / 1000.0)
        )
      returning o.cluster, o.kind, o.namespace, o.name, o.uid, o.source, o.labels`,
  );
  removed.push(...quiet);
  for (const r of removed) versions.delete(objectKey(r.cluster, r));
  return removed;
}

/**
 * Marks metric-derived objects of some kinds deleted when the latest inventory run of their cluster
 * did not refresh them: their series stopped while the rest of the cluster kept reporting.
 */
export async function markGone(ctx: K8sDb, cluster: string, kinds: string[], before: number, now = Date.now()): Promise<RemovedObject[]> {
  if (!kinds.length) return [];
  const rows = await query<RemovedObject>(
    ctx,
    sql`
      update k8s_objects set deleted_at = ${isoOf(now)}::timestamptz
      where cluster = ${cluster} and source = 'metrics' and deleted_at is null and last_seen_at < ${isoOf(before)}::timestamptz
        and kind = any(string_to_array(${kinds.join(',')}, ','))
      returning cluster, kind, namespace, name, uid, source, labels`,
  );
  const versions = versionCache(ctx);
  for (const r of rows) versions.delete(objectKey(r.cluster, r));
  return rows;
}

/** Purges objects deleted more than 24 hours ago and clusters silent for 7 days. */
export async function purgeKubernetes(ctx: K8sDb, now = Date.now()): Promise<{ objects: number; clusters: number }> {
  const [objects] = await query<{ n: unknown }>(
    ctx,
    sql`
      with d as (delete from k8s_objects where deleted_at < ${isoOf(now - K8S_LIMITS.deletedRetentionMs)}::timestamptz returning 1)
      select count(*) as n from d`,
  );
  const gone = await query<{ name: string }>(
    ctx,
    sql`delete from k8s_clusters where last_seen_at < ${isoOf(now - K8S_LIMITS.clusterRetentionMs)}::timestamptz returning name`,
  );
  for (const c of gone) {
    await ctx.db.execute(sql`delete from k8s_objects where cluster = ${c.name}`);
    clusterCaches(ctx).delete(c.name);
  }
  if (gone.length) versionCache(ctx).clear();
  for (const c of clusterCaches(ctx).values()) c.count = null;
  return { objects: num(objects?.n), clusters: gone.length };
}

/** Removes a cluster and all its objects. */
export async function deleteCluster(ctx: K8sDb, name: string): Promise<boolean> {
  const rows = await query<{ name: string }>(ctx, sql`delete from k8s_clusters where name = ${name} returning name`);
  const objects = await query<{ id: string }>(ctx, sql`delete from k8s_objects where cluster = ${name} returning id`);
  await deleteClusterManifests(ctx, name);
  resetKubernetesCaches(ctx, name);
  return rows.length > 0 || objects.length > 0;
}

// ---------------------------------------------------------------- reading rows

/** Columns of an object row as listed (annotations are only read for details). */
export const OBJECT_COLUMNS = sql.raw(
  [
    'id',
    'cluster',
    'kind',
    'namespace',
    'name',
    'uid',
    'owner_kind',
    'owner_name',
    'workload_kind',
    'workload_name',
    'node',
    'labels',
    'summary',
    'source',
    'status',
    'health',
    'restarts',
    'restarts_base',
    'cpu_usage',
    'mem_usage',
    'mem_limit_pct',
    'container_usage',
    'usage_at',
    'metric_scheme',
    'k8s_created_at',
    'unhealthy_since',
    'first_seen_at',
    'last_seen_at',
    'deleted_at',
  ].join(', '),
);

export interface K8sRow {
  id: string;
  cluster: string;
  kind: string;
  namespace: string;
  name: string;
  uid: string | null;
  owner_kind: string | null;
  owner_name: string | null;
  workload_kind: string | null;
  workload_name: string | null;
  node: string | null;
  labels: Record<string, string> | null;
  summary: K8sSummary | null;
  source: string;
  status: string;
  health: string;
  restarts: unknown;
  restarts_base: unknown;
  cpu_usage: unknown;
  mem_usage: unknown;
  mem_limit_pct: unknown;
  container_usage: Record<string, { cpu: number | null; memory: number | null }> | null;
  usage_at: unknown;
  metric_scheme: string | null;
  k8s_created_at: unknown;
  unhealthy_since: unknown;
  first_seen_at: unknown;
  last_seen_at: unknown;
  deleted_at: unknown;
}

export function rowUsage(r: K8sRow, now = Date.now()): K8sUsage | null {
  const at = toMs(r.usage_at);
  if (at === null || now - at > USAGE_FRESH_MS) return null;
  const cpu = numOrNull(r.cpu_usage);
  const memory = numOrNull(r.mem_usage);
  if (cpu === null && memory === null) return null;
  const pct = numOrNull(r.mem_limit_pct);
  return {
    cpu,
    memory,
    memoryPctOfLimit: pct === null ? null : Math.round(pct * 10) / 10,
    at: new Date(at).toISOString(),
    ...(r.container_usage ? { containers: r.container_usage } : {}),
  };
}

export function rowToObject(r: K8sRow, now = Date.now()): K8sObject {
  const restarts = num(r.restarts);
  return {
    id: r.id,
    cluster: r.cluster,
    kind: r.kind as K8sKind,
    namespace: r.namespace,
    name: r.name,
    uid: r.uid,
    ownerKind: r.owner_kind,
    ownerName: r.owner_name,
    workloadKind: r.workload_kind,
    workloadName: r.workload_name,
    node: r.node,
    status: r.status,
    health: (r.health || 'neutral') as K8sHealth,
    restarts,
    recentRestarts: Math.max(0, restarts - num(r.restarts_base)),
    labels: r.labels ?? {},
    summary: r.summary ?? {},
    usage: rowUsage(r, now),
    source: r.source as K8sSource,
    createdAt: toIso(r.k8s_created_at),
    unhealthySince: toIso(r.unhealthy_since),
    firstSeenAt: toIso(r.first_seen_at) ?? new Date(now).toISOString(),
    lastSeenAt: toIso(r.last_seen_at) ?? new Date(now).toISOString(),
    deletedAt: toIso(r.deleted_at),
  };
}
