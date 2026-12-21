// Entity pages: health (APM, monitors, SLOs, alerts, incidents, dashboards), the dependency graph
// (declared relations merged with calls observed in traces) and changes (deploys, versions).
import { and, desc, eq, gte, ne, or, sql } from 'drizzle-orm';
import { alerts, apmVersions, incidents } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { computeSlo } from '../../engine/slo';
import {
  entityRef,
  isEntityKind,
  type CatalogEntity,
  type EntityChanges,
  type EntityGraph,
  type EntityHealth,
  type EntityKind,
  type GraphEdge,
  type GraphNode,
  type RelationType,
} from '../../shared/catalog';
import type { ServiceMapResponse } from '../../shared/apm';
import { listChangeEvents } from '../insights/events';
import { apmStats, serviceMap } from '../traces/stats';
import type { CatalogSnapshot } from './entities';
import { linkResources } from './facts';
import { scoresByRef } from './scorecards';

const DAY = 86_400_000;
const MAX_GRAPH_NODES = 60;

export async function entityHealth(ctx: Ctx, snap: CatalogSnapshot, e: CatalogEntity, range: { from: number; to: number }): Promise<EntityHealth> {
  const links = await linkResources(ctx, new Set(snap.byRef.keys()), snap.entities);
  const monitorList = links.monitors.get(e.ref) ?? [];
  const sloList = links.slos.get(e.ref) ?? [];

  let apm: EntityHealth['apm'] = null;
  if (e.kind === 'service' && e.sources.includes('apm')) {
    try {
      const s = await apmStats(ctx, { service: e.name, from: range.from, to: range.to });
      const t = s.totals;
      apm = {
        totals: { requests: t.requests, errors: t.errors, errorRate: t.errorRate, p50: t.p50, p95: t.p95, p99: t.p99 },
        requests: s.requests,
        errorRate: s.errorRate,
        p95: s.p95,
      };
    } catch (err) {
      ctx.log.warn(`catalog health: APM stats failed: ${errorMessage(err)}`);
    }
  }

  const slosOut: EntityHealth['slos'] = [];
  for (const slo of sloList.slice(0, 20)) {
    const st = await computeSlo(ctx.db, slo).catch(() => null);
    slosOut.push({ id: slo.id, name: slo.name, target: slo.target, sli: st?.sli ?? null, budgetRemaining: st?.budgetRemaining ?? null });
  }

  const monitorIds = monitorList.map((m) => m.id);
  const alertWhere = [
    ...(monitorIds.length ? [sql`${alerts.monitorId} in (${sql.join(monitorIds.map((id) => sql`${id}`), sql`, `)})`] : []),
    ...(e.oncallServiceId ? [eq(alerts.serviceId, e.oncallServiceId)] : []),
  ];
  const alertRows = alertWhere.length
    ? await ctx.db
        .select({ id: alerts.id, summary: alerts.summary, severity: alerts.severity, status: alerts.status, createdAt: alerts.createdAt })
        .from(alerts)
        .where(and(ne(alerts.status, 'resolved'), or(...alertWhere)))
        .orderBy(desc(alerts.createdAt))
        .limit(20)
    : [];

  const incidentKeys = [e.name, ...(e.oncallServiceId ? [e.oncallServiceId] : [])];
  const incidentRows = await ctx.db
    .select({ id: incidents.id, number: incidents.number, title: incidents.title, severity: incidents.severity, state: incidents.state, status: incidents.status, createdAt: incidents.createdAt })
    .from(incidents)
    .where(
      and(
        gte(incidents.createdAt, new Date(Date.now() - 30 * DAY)),
        sql`(${sql.join(
          incidentKeys.map((k) => sql`${incidents.serviceIds} @> ${JSON.stringify([k])}::jsonb`),
          sql` or `,
        )})`,
      ),
    )
    .orderBy(desc(incidents.createdAt))
    .limit(20);

  return {
    ref: e.ref,
    from: range.from,
    to: range.to,
    apm,
    monitors: monitorList.map((m) => ({ id: m.id, name: m.name, type: m.type, status: m.status, paging: m.paging, enabled: m.enabled })),
    slos: slosOut,
    alerts: alertRows.map((a) => ({ id: a.id, summary: a.summary, severity: a.severity, status: a.status, createdAt: a.createdAt.getTime() })),
    incidents: incidentRows.map((i) => ({
      id: i.id,
      number: i.number,
      title: i.title,
      severity: i.severity,
      state: i.state ?? (i.status === 'resolved' ? 'resolved' : 'active'),
      createdAt: i.createdAt.getTime(),
    })),
    dashboards: links.dashboards.get(e.ref) ?? [],
  };
}

/** Resolves a service-map node id to an entity ref (defined entities first, then by node type). */
export function nodeRef(snap: CatalogSnapshot, id: string, type?: string): string {
  for (const kind of ['service', 'datastore', 'queue', 'api'] as const) {
    const ref = entityRef(kind, id);
    if (snap.byRef.has(ref)) return ref;
  }
  if (type === 'db' || type === 'cache') return entityRef('datastore', id);
  if (type === 'queue') return entityRef('queue', id);
  return entityRef('service', id);
}

/** Every declared and observed edge of the catalog. */
export function catalogEdges(snap: CatalogSnapshot, map: ServiceMapResponse | null): { edges: Map<string, GraphEdge>; nodeTypes: Map<string, string> } {
  const edges = new Map<string, GraphEdge>();
  const nodeTypes = new Map<string, string>();
  const put = (source: string, target: string, type: GraphEdge['type'], patch: Partial<GraphEdge>) => {
    if (source === target) return;
    const key = `${source}\u0000${target}\u0000${type === 'calls' ? 'dependsOn' : type}`;
    const cur = edges.get(key) ?? { source, target, type, observed: false, declared: false, rps: null, errorRate: null };
    edges.set(key, { ...cur, ...patch, type: cur.declared ? cur.type : (patch.declared ? type : cur.type) });
  };
  for (const e of snap.entities) {
    for (const r of e.relations) {
      if (r.target && r.target.includes(':')) put(e.ref, r.target, r.type as RelationType, { declared: true });
    }
    if (e.system && e.kind !== 'system') put(e.ref, entityRef('system', e.system), 'partOf', { declared: true });
  }
  if (map) {
    const types = new Map(map.nodes.map((n) => [n.id, n.type]));
    for (const n of map.nodes) nodeTypes.set(nodeRef(snap, n.id, n.type), n.type);
    for (const edge of map.edges) {
      const s = nodeRef(snap, edge.source, types.get(edge.source));
      const t = nodeRef(snap, edge.target, types.get(edge.target));
      put(s, t, 'calls', { observed: true, rps: edge.rps, errorRate: edge.errorRate });
    }
  }
  return { edges, nodeTypes };
}

export async function entityGraph(ctx: Ctx, snap: CatalogSnapshot, e: CatalogEntity, depth = 1): Promise<EntityGraph> {
  const d = Math.min(Math.max(depth, 1), 3);
  const now = Date.now();
  const [map, scores] = await Promise.all([serviceMap(ctx, { from: now - DAY, to: now }).catch(() => null), scoresByRef(ctx)]);
  const { edges } = catalogEdges(snap, map);
  const adjacency = new Map<string, GraphEdge[]>();
  for (const edge of edges.values()) {
    adjacency.set(edge.source, [...(adjacency.get(edge.source) ?? []), edge]);
    adjacency.set(edge.target, [...(adjacency.get(edge.target) ?? []), edge]);
  }
  const seen = new Set([e.ref]);
  let frontier = [e.ref];
  for (let hop = 0; hop < d && frontier.length && seen.size < MAX_GRAPH_NODES; hop++) {
    const next: string[] = [];
    for (const ref of frontier) {
      for (const edge of adjacency.get(ref) ?? []) {
        const other = edge.source === ref ? edge.target : edge.source;
        // Systems group many entities; only expand them from the root.
        if (seen.has(other) || seen.size >= MAX_GRAPH_NODES) continue;
        seen.add(other);
        if (!(other.startsWith('system:') && ref !== e.ref) && !other.startsWith('team:')) next.push(other);
      }
    }
    frontier = next;
  }
  const red = new Map((map?.nodes ?? []).map((n) => [nodeRef(snap, n.id, n.type), n]));
  const nodes: GraphNode[] = [...seen].map((ref) => {
    const ent = snap.byRef.get(ref);
    const i = ref.indexOf(':');
    const kind = ref.slice(0, i);
    const n = red.get(ref);
    return {
      ref,
      kind: (isEntityKind(kind) ? kind : 'service') as EntityKind,
      name: ref.slice(i + 1),
      title: ent?.title ?? null,
      owner: ent?.owner ?? null,
      inCatalog: !!ent,
      level: scores.get(ref)?.level ?? null,
      rps: n ? n.rps : null,
      errorRate: n ? n.errorRate : null,
    };
  });
  const graphEdges = [...edges.values()].filter((edge) => seen.has(edge.source) && seen.has(edge.target));
  return { root: e.ref, nodes, edges: graphEdges };
}

export async function entityChanges(ctx: Ctx, e: CatalogEntity, range: { from: number; to: number }): Promise<EntityChanges> {
  const [events, versions] = await Promise.all([
    listChangeEvents(ctx, { from: range.from, to: range.to, service: e.name, limit: 200 }).catch(() => null),
    e.kind === 'service'
      ? ctx.db
          .select({ version: apmVersions.version, env: apmVersions.env, firstSeen: apmVersions.firstSeenAt, lastSeen: apmVersions.lastSeenAt })
          .from(apmVersions)
          .where(and(eq(apmVersions.service, e.name), gte(apmVersions.lastSeenAt, new Date(range.from))))
          .orderBy(desc(apmVersions.firstSeenAt))
          .limit(50)
      : Promise.resolve([]),
  ]);
  return {
    events: (events?.events ?? []).map((ev) => ({ id: ev.id, ts: ev.ts, kind: ev.kind, title: ev.title, source: ev.source, version: ev.version, url: ev.url, author: ev.author })),
    versions: versions.map((v) => ({ version: v.version, env: v.env, firstSeen: v.firstSeen.getTime(), lastSeen: v.lastSeen.getTime() })),
  };
}
