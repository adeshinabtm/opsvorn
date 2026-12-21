// Collection: runs every resource source, merges what they report, diffs it against the catalog
// and writes the new state (cloud_resources, versions for the time slider, edges with validity
// intervals), the changes and their change events.
import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { catalogEntities, cloudmapSources, cloudResourceChanges, cloudResourceEdges, cloudResources, cloudResourceVersions, serviceDefinitions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { resourceTypeInfo, type ChangeAction, type CollectSummary, type DiffEntry } from '../../shared/cloudmap';
import { recordChangeEvents, type ChangeEventInput } from '../intake/changes';
import { CONTAINER_FIELDS, diffResources, exposureOf, mergeGraphs, resourceHash, type GraphEdge, type GraphResource, type MergedGraph, type SourceGraph } from './graph';
import { listResourceSources, type ResourceSource } from './registry';

export const HISTORY_DAYS = 90;
/** Change events sent per collection; the rest are summed up in one event. */
export const MAX_CHANGE_EVENTS = 200;
const DAY = 86_400_000;
const CHUNK = 400;

type ResourceRow = typeof cloudResources.$inferSelect;

export interface ChangeRecord {
  resource: GraphResource;
  action: ChangeAction;
  diff: DiffEntry[];
  /** Exposure turned on by this change (for the public_exposure rule and the event's severity). */
  exposed: string | null;
}

export interface CollectResult extends CollectSummary {
  changes: ChangeRecord[];
}

const chunks = <T>(list: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

/** The resource as stored in cloud_resource_versions.data. */
export function versionData(r: GraphResource): Record<string, unknown> {
  return { ...r };
}

export function rowToGraph(r: ResourceRow): GraphResource {
  return {
    id: r.id,
    provider: r.provider,
    type: r.type,
    name: r.name,
    account: r.account,
    region: r.region,
    zone: r.zone,
    vpc: r.vpc,
    subnet: r.subnet,
    cluster: r.cluster,
    namespace: r.namespace,
    parentId: r.parentId,
    service: r.service,
    owner: r.owner,
    tags: r.tags ?? {},
    attrs: r.attrs ?? {},
    aliases: r.aliases ?? [],
    sources: r.sources ?? [],
  };
}

async function runSource(ctx: Ctx, src: ResourceSource, now: number, force: boolean): Promise<SourceGraph> {
  const ac = new AbortController();
  const timeout = src.timeoutMs ?? 60_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    const graph = await Promise.race([
      src.collect(ctx, { now, signal: ac.signal, force }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error(`timed out after ${Math.round(timeout / 1000)}s`));
        }, timeout);
        timer.unref?.();
      }),
    ]);
    if (!graph || !Array.isArray(graph.resources)) throw new Error('returned no resources array');
    return { source: src.id, priority: src.priority, graph };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Fills the owner of resources that have a service but no owner from the service catalog. */
async function applyCatalogOwners(ctx: Ctx, resources: GraphResource[]): Promise<void> {
  const need = new Set(resources.filter((r) => !r.owner && r.service).map((r) => r.service!));
  if (!need.size) return;
  const owners = new Map<string, string>();
  const list = [...need];
  for (const part of chunks(list)) {
    const [defs, entities] = await Promise.all([
      ctx.db.select({ service: serviceDefinitions.service, team: serviceDefinitions.team }).from(serviceDefinitions).where(inArray(serviceDefinitions.service, part)),
      ctx.db
        .select({ name: catalogEntities.name, owner: catalogEntities.owner })
        .from(catalogEntities)
        .where(and(eq(catalogEntities.kind, 'service'), inArray(catalogEntities.name, part))),
    ]);
    for (const e of entities) if (e.owner) owners.set(e.name, e.owner.replace(/^(group|team):/, ''));
    for (const d of defs) if (d.team) owners.set(d.service, d.team);
  }
  for (const r of resources) if (!r.owner && r.service) r.owner = owners.get(r.service) ?? null;
}

const live = (row: ResourceRow | undefined): row is ResourceRow => Boolean(row && !row.deletedAt);

/**
 * Keeps ids stable. A merged resource takes the id of its highest-priority member, so when a
 * source starts reporting a resource the catalog already has under another id (an AWS account
 * connected after the agent reported its hosts), the stored id is kept and the new one becomes an
 * alias: the resource keeps its history and is not deleted and created again.
 */
function keepStoredIds(merged: MergedGraph, byId: Map<string, ResourceRow>): void {
  const rename = new Map<string, string>();
  for (const r of merged.resources) {
    if (live(byId.get(r.id))) continue;
    let keep: ResourceRow | null = null;
    for (const a of r.aliases) {
      const row = byId.get(a);
      if (!live(row)) continue;
      const order = keep ? row.firstSeenAt.getTime() - keep.firstSeenAt.getTime() || (row.id < keep.id ? -1 : 1) : -1;
      if (order < 0) keep = row;
    }
    if (!keep) continue;
    const id = keep.id;
    rename.set(r.id, id);
    r.aliases = [...new Set([...r.aliases.filter((a) => a !== id), r.id])].sort();
    r.id = id;
  }
  if (!rename.size) return;
  const to = (id: string) => rename.get(id) ?? id;
  for (const r of merged.resources) {
    for (const f of CONTAINER_FIELDS) {
      const v = r[f];
      if (v) r[f] = to(v);
    }
  }
  for (const e of merged.edges) {
    e.from = to(e.from);
    e.to = to(e.to);
  }
  for (const [k, v] of merged.aliases) merged.aliases.set(k, to(v));
  for (const [from, into] of rename) merged.aliases.set(into, into).set(from, into);
  merged.resources.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const lastCollect = new WeakMap<Ctx, number>();
const lastPrune = new WeakMap<Ctx, number>();

/** When the catalog was last collected in this process (ms), or null. */
export const lastCollectedAt = (ctx: Ctx): number | null => lastCollect.get(ctx) ?? null;

/**
 * Collects every registered source (or only `opts.sources`) and stores the result. A source that
 * fails keeps its resources and edges as they were, and so do the sources a partial collection
 * (`opts.sources`) leaves out. A source's first collection with resources is a silent baseline: no
 * changes are recorded for resources it contributes to.
 */
export function collectResources(ctx: Ctx, opts: { now?: number; sources?: ResourceSource[]; force?: boolean } = {}): Promise<CollectResult> {
  return ctx.mutex.run('cloudmap:collect', () => collectOnce(ctx, opts.now ?? Date.now(), opts.sources ?? listResourceSources(), opts.force ?? false, Boolean(opts.sources)));
}

async function collectOnce(ctx: Ctx, now: number, sources: ResourceSource[], force: boolean, partial: boolean): Promise<CollectResult> {
  const at = new Date(now);
  const statusRows = await ctx.db.select().from(cloudmapSources);
  const status = new Map(statusRows.map((s) => [s.id, s]));

  const results = await Promise.all(
    sources.map(async (src) => {
      const started = performance.now();
      try {
        const out = await runSource(ctx, src, now, force);
        return { src, ok: true as const, out, ms: performance.now() - started };
      } catch (err) {
        ctx.log.warn(`cloud map: source ${src.id} failed: ${errorMessage(err)}`);
        return { src, ok: false as const, error: errorMessage(err), ms: performance.now() - started };
      }
    }),
  );
  const ran = new Set(sources.map((s) => s.id));
  const failedNow = new Set(results.filter((r) => !r.ok).map((r) => r.src.id));
  /** Sources whose resources and edges are kept as stored: failed now, or left out of a partial run. */
  const kept = (source: string) => failedNow.has(source) || (partial && !ran.has(source));
  const ok = results.filter((r): r is Extract<(typeof results)[number], { ok: true }> => r.ok);
  /** Sources whose changes are not reported this time (first collection with resources). */
  const baseline = new Set(ok.filter((r) => !status.get(r.src.id)?.baselineAt && r.out.graph.resources.length > 0).map((r) => r.src.id));
  const merged = mergeGraphs(ok.map((r) => r.out));
  await applyCatalogOwners(ctx, merged.resources);

  const existing = await ctx.db.select().from(cloudResources);
  const byId = new Map(existing.map((r) => [r.id, r]));
  keepStoredIds(merged, byId);
  const seen = new Set<string>();
  const changes: ChangeRecord[] = [];
  const upserts: Array<{ r: GraphResource; hash: string; created: boolean; changed: boolean; firstSeenAt: Date; changedAt: Date }> = [];
  const touched: string[] = [];
  const derived = new Set(sources.filter((s) => s.derived).map((s) => s.id));
  /**
   * No change is recorded for short-lived types, for resources only derived sources report, and
   * for resources a source on its baseline contributes to (its first collection merges new
   * fields into resources other sources already reported).
   */
  const silent = (type: string, ...lists: Array<string[] | null | undefined>) => {
    const all = lists.flatMap((l) => l ?? []);
    return resourceTypeInfo(type).ephemeral === true || all.every((s) => derived.has(s)) || all.some((s) => baseline.has(s));
  };
  const protectedRow = (row: ResourceRow) => (row.sources ?? []).some(kept);

  for (const r of merged.resources) {
    seen.add(r.id);
    const hash = resourceHash(r);
    const prev = byId.get(r.id);
    if (!prev || prev.deletedAt) {
      upserts.push({ r, hash, created: true, changed: false, firstSeenAt: at, changedAt: at });
      if (!silent(r.type, r.sources)) changes.push({ resource: r, action: 'created', diff: [], exposed: exposureOf(r) });
      continue;
    }
    if (protectedRow(prev)) {
      // A source it came from failed: the merged state may be partial, keep the stored one.
      touched.push(r.id);
      continue;
    }
    if (prev.hash !== hash) {
      const before = rowToGraph(prev);
      upserts.push({ r, hash, created: false, changed: true, firstSeenAt: prev.firstSeenAt, changedAt: at });
      const wasExposed = exposureOf(before);
      const exposed = exposureOf(r);
      if (!silent(r.type, r.sources, prev.sources)) changes.push({ resource: r, action: 'changed', diff: diffResources(before, r), exposed: !wasExposed && exposed ? exposed : null });
      continue;
    }
    const sameMeta = JSON.stringify(prev.aliases ?? []) === JSON.stringify(r.aliases) && JSON.stringify(prev.sources ?? []) === JSON.stringify(r.sources);
    if (sameMeta) touched.push(r.id);
    else upserts.push({ r, hash, created: false, changed: false, firstSeenAt: prev.firstSeenAt, changedAt: prev.changedAt });
  }
  const deleted: ResourceRow[] = existing.filter((row) => !row.deletedAt && !seen.has(row.id) && !protectedRow(row));
  for (const row of deleted) {
    // Merged into another resource (now one of its aliases): not a deletion.
    const into = merged.aliases.get(row.id);
    if (into && into !== row.id && seen.has(into)) continue;
    if (!silent(row.type, row.sources)) changes.push({ resource: rowToGraph(row), action: 'deleted', diff: [], exposed: null });
  }

  // ---- write resources and versions
  for (const part of chunks(upserts)) {
    await ctx.db
      .insert(cloudResources)
      .values(
        part.map(({ r, hash, firstSeenAt, changedAt }) => ({
          ...r,
          hash,
          firstSeenAt,
          lastSeenAt: at,
          changedAt,
          deletedAt: null,
        })),
      )
      .onConflictDoUpdate({
        target: cloudResources.id,
        set: {
          provider: sql`excluded.provider`,
          type: sql`excluded.type`,
          name: sql`excluded.name`,
          account: sql`excluded.account`,
          region: sql`excluded.region`,
          zone: sql`excluded.zone`,
          vpc: sql`excluded.vpc`,
          subnet: sql`excluded.subnet`,
          cluster: sql`excluded.cluster`,
          namespace: sql`excluded.namespace`,
          parentId: sql`excluded.parent_id`,
          service: sql`excluded.service`,
          owner: sql`excluded.owner`,
          tags: sql`excluded.tags`,
          attrs: sql`excluded.attrs`,
          aliases: sql`excluded.aliases`,
          sources: sql`excluded.sources`,
          hash: sql`excluded.hash`,
          firstSeenAt: sql`excluded.first_seen_at`,
          lastSeenAt: sql`excluded.last_seen_at`,
          changedAt: sql`excluded.changed_at`,
          deletedAt: sql`null`,
        },
      });
  }
  for (const part of chunks(touched)) await ctx.db.update(cloudResources).set({ lastSeenAt: at }).where(inArray(cloudResources.id, part));
  for (const part of chunks(deleted.map((d) => d.id))) await ctx.db.update(cloudResources).set({ deletedAt: at }).where(inArray(cloudResources.id, part));

  const closeIds = [...upserts.filter((u) => u.changed || u.created).map((u) => u.r.id), ...deleted.map((d) => d.id)];
  for (const part of chunks(closeIds)) {
    await ctx.db
      .update(cloudResourceVersions)
      .set({ validTo: at })
      .where(and(inArray(cloudResourceVersions.resourceId, part), isNull(cloudResourceVersions.validTo)));
  }
  const versions = upserts.filter((u) => u.changed || u.created);
  for (const part of chunks(versions)) {
    await ctx.db
      .insert(cloudResourceVersions)
      .values(part.map(({ r }) => ({ resourceId: r.id, validFrom: at, validTo: null, data: versionData(r) })))
      .onConflictDoUpdate({ target: [cloudResourceVersions.resourceId, cloudResourceVersions.validFrom], set: { data: sql`excluded.data`, validTo: sql`null` } });
  }

  // ---- edges (an edge to a resource this run did not see, such as one kept from a failed or
  // left-out source, could not be resolved now and stays as it was)
  const gone = new Set(deleted.map((d) => d.id));
  const edgeStats = await writeEdges(ctx, merged.edges, kept, (id) => seen.has(id) || gone.has(id), at);

  // ---- changes and change events
  for (const part of chunks(changes)) {
    await ctx.db.insert(cloudResourceChanges).values(
      part.map((c) => ({
        resourceId: c.resource.id,
        at,
        action: c.action,
        type: c.resource.type,
        name: c.resource.name,
        provider: c.resource.provider,
        account: c.resource.account,
        region: c.resource.region,
        service: c.resource.service,
        source: c.resource.sources[0] ?? 'unknown',
        diff: c.diff,
      })),
    );
  }
  const events = changes.length ? await recordChangeEvents(ctx, changeEvents(changes, now, ctx.config.baseUrl)) : 0;

  // ---- source status
  for (const r of results) {
    const prev = status.get(r.src.id);
    const counts = r.ok ? { resources: r.out.graph.resources.length, edges: r.out.graph.edges?.length ?? 0 } : { resources: prev?.resources ?? 0, edges: prev?.edges ?? 0 };
    const row = {
      id: r.src.id,
      lastRunAt: at,
      lastOkAt: r.ok ? at : (prev?.lastOkAt ?? null),
      baselineAt: prev?.baselineAt ?? (r.ok && counts.resources > 0 ? at : null),
      error: r.ok ? null : r.error,
      ...counts,
      durationMs: Math.round(r.ms),
    };
    await ctx.db
      .insert(cloudmapSources)
      .values(row)
      .onConflictDoUpdate({ target: cloudmapSources.id, set: { ...row, id: undefined } });
  }

  await maybePrune(ctx, now);
  lastCollect.set(ctx, now);
  const count = (a: ChangeAction) => changes.filter((c) => c.action === a).length;
  return {
    at: at.toISOString(),
    resources: merged.resources.length,
    edges: merged.edges.length,
    created: count('created'),
    changed: count('changed'),
    deleted: count('deleted'),
    events,
    edgesAdded: edgeStats.added,
    edgesRemoved: edgeStats.removed,
    sources: results.map((r) =>
      r.ok
        ? { id: r.src.id, ok: true, resources: r.out.graph.resources.length, edges: r.out.graph.edges?.length ?? 0, ...(baseline.has(r.src.id) ? { baseline: true } : {}) }
        : { id: r.src.id, ok: false, resources: 0, edges: 0, error: r.error },
    ),
    changes,
  };
}

const edgeKey = (e: { from: string; to: string; kind: string }) => `${e.from}\u0000${e.to}\u0000${e.kind}`;

async function writeEdges(
  ctx: Ctx,
  edges: GraphEdge[],
  kept: (source: string) => boolean,
  settled: (id: string) => boolean,
  at: Date,
): Promise<{ added: number; removed: number }> {
  const current = await ctx.db
    .select({ from: cloudResourceEdges.fromId, to: cloudResourceEdges.toId, kind: cloudResourceEdges.kind, source: cloudResourceEdges.source })
    .from(cloudResourceEdges)
    .where(isNull(cloudResourceEdges.validTo));
  const have = new Map(current.map((e) => [edgeKey(e), e]));
  const want = new Set(edges.map(edgeKey));
  const add = edges.filter((e) => !have.has(edgeKey(e)));
  const remove = current.filter((e) => !want.has(edgeKey(e)) && !kept(e.source) && settled(e.from) && settled(e.to));
  for (const part of chunks(add)) {
    await ctx.db
      .insert(cloudResourceEdges)
      .values(part.map((e) => ({ fromId: e.from, toId: e.to, kind: e.kind, source: e.source, attrs: e.attrs, validFrom: at, validTo: null })))
      .onConflictDoNothing();
  }
  const iso = at.toISOString();
  for (const part of chunks(remove, 200)) {
    await ctx.db.execute(sql`
      update ${cloudResourceEdges} set valid_to = ${iso}::timestamptz
      where valid_to is null and (from_id, to_id, kind) in (${sql.join(
        part.map((e) => sql`(${e.from}, ${e.to}, ${e.kind})`),
        sql`, `,
      )})`);
  }
  return { added: add.length, removed: remove.length };
}

const ACTION_VERB: Record<ChangeAction, string> = { created: 'created', deleted: 'deleted', changed: 'changed' };

function describeDiff(diff: DiffEntry[]): string {
  const paths = diff.map((d) => d.path);
  if (!paths.length) return '';
  const shown = paths.slice(0, 3).join(', ');
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

const fmt = (v: unknown) => (v === null || v === undefined ? '∅' : typeof v === 'string' ? v : JSON.stringify(v));

/** Change events for the timeline (kind config, source cloudmap). */
export function changeEvents(changes: ChangeRecord[], now: number, baseUrl: string): ChangeEventInput[] {
  const ordered = [...changes].sort((a, b) => Number(Boolean(b.exposed)) - Number(Boolean(a.exposed)) || (a.resource.id < b.resource.id ? -1 : 1));
  const shown = ordered.slice(0, MAX_CHANGE_EVENTS);
  const base = baseUrl.replace(/\/$/, '');
  const events: ChangeEventInput[] = shown.map((c) => {
    const r = c.resource;
    const info = resourceTypeInfo(r.type);
    const what = c.action === 'changed' ? `: ${describeDiff(c.diff)}` : '';
    const lines = c.diff.slice(0, 20).map((d) => `- \`${d.path}\`: ${fmt(d.before)} → ${fmt(d.after)}`);
    if (c.exposed) lines.unshift(`**Public exposure:** ${c.exposed}`);
    return {
      timestamp: now,
      kind: 'config',
      title: `${info.label} ${r.name} ${ACTION_VERB[c.action]}${what}`.slice(0, 300),
      text: lines.join('\n'),
      service: r.service,
      env: r.tags.env ?? null,
      tags: {
        action: c.action,
        resource_type: r.type,
        resource_id: r.id.slice(0, 200),
        provider: r.provider,
        ...(r.region ? { region: r.region } : {}),
        ...(r.account ? { account: r.account.slice(0, 200) } : {}),
        ...(c.exposed ? { exposure: 'public' } : {}),
      },
      source: 'cloudmap',
      url: `${base}/cloud-map/catalog?resource=${encodeURIComponent(r.id)}`,
      alertType: c.exposed ? 'error' : c.action === 'deleted' ? 'warning' : 'info',
      dedupKey: `${r.id.slice(0, 300)}:${c.action}:${now}`,
    };
  });
  if (ordered.length > shown.length) {
    const rest = ordered.slice(shown.length);
    events.push({
      timestamp: now,
      kind: 'config',
      title: `${rest.length} more infrastructure changes`,
      text: rest
        .slice(0, 50)
        .map((c) => `- ${resourceTypeInfo(c.resource.type).label} ${c.resource.name} ${c.action}`)
        .join('\n'),
      tags: { action: 'summary' },
      source: 'cloudmap',
      url: `${base}/cloud-map/changes`,
      alertType: 'info',
      dedupKey: `summary:${now}`,
    });
  }
  return events;
}

/** Deletes history older than HISTORY_DAYS (at most hourly). */
async function maybePrune(ctx: Ctx, now: number): Promise<void> {
  if (now - (lastPrune.get(ctx) ?? 0) < 3_600_000 && now >= (lastPrune.get(ctx) ?? 0)) return;
  lastPrune.set(ctx, now);
  await pruneHistory(ctx, now);
}

export async function pruneHistory(ctx: Ctx, now = Date.now()): Promise<void> {
  const cutoff = new Date(now - HISTORY_DAYS * DAY);
  await ctx.db.delete(cloudResourceVersions).where(and(isNotNull(cloudResourceVersions.validTo), lt(cloudResourceVersions.validTo, cutoff)));
  await ctx.db.delete(cloudResourceEdges).where(and(isNotNull(cloudResourceEdges.validTo), lt(cloudResourceEdges.validTo, cutoff)));
  await ctx.db.delete(cloudResourceChanges).where(lt(cloudResourceChanges.at, cutoff));
  await ctx.db.delete(cloudResources).where(and(isNotNull(cloudResources.deletedAt), lt(cloudResources.deletedAt, cutoff)));
}
