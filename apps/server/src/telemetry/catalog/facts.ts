// Facts: what Opsvorn knows about each catalog entity (telemetry, monitors, SLOs, paging, deploys…),
// computed in bulk so scorecard rules can be evaluated against plain values.
import { and, gte, ne, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { withAllPowerpacks } from '../../dashboards/powerpacks';
import { alerts, apmServices, changeEvents, channels, dashboards, incidents, logs, monitors, rumApps, slos } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { computeSlo, type Slo } from '../../engine/slo';
import { PAGING_CHANNEL_TYPES } from '../../notify/send';
import { entityRef, isEntityKind, type CatalogEntity, type EntityFacts, type EntityKind, type EntitySource } from '../../shared/catalog';
import { platformService, type ServiceMapResponse } from '../../shared/apm';
import type { Widget } from '../../shared/dashboards';
import { onCallNow } from '../insights/ownership';
import { serviceCatalog, serviceMap } from '../traces/stats';
import { NAME_RE } from './definitions';
import { blankEntity, type CatalogSnapshot } from './entities';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LATENCY_AGGS = new Set(['avg', 'max', 'p50', 'p75', 'p90', 'p95', 'p99']);
/** Services seen only in logs that are added to the catalog (busiest first). */
const MAX_LOG_SERVICES = 500;

type MonitorRow = typeof monitors.$inferSelect;

export interface MonitorLink {
  id: string;
  name: string;
  type: string;
  status: string;
  enabled: boolean;
  paging: boolean;
  latency: boolean;
  errors: boolean;
}

export interface FactsResult {
  facts: Map<string, EntityFacts>;
  /** Entities discovered from logs only (not in the snapshot). */
  discovered: { kind: EntityKind; name: string; sources: EntitySource[] }[];
  links: ResourceLinks;
  map: ServiceMapResponse | null;
}

export interface ResourceLinks {
  /** Entity refs per on-call service. */
  byOncall: Map<string, string[]>;
  monitors: Map<string, MonitorLink[]>;
  /** Entity refs per monitor id. */
  monitorRefs: Map<string, string[]>;
  slos: Map<string, Slo[]>;
  dashboards: Map<string, { id: string; title: string }[]>;
}

/**
 * Which monitors, SLOs and dashboards are about which entities:
 * - monitors tagged "service:<name>" (or "<kind>:<name>"), querying "service:<name>", or paging the
 *   entity's on-call service when no other entity shares it;
 * - SLOs through their monitors, their on-call service when unambiguous, or by name;
 * - dashboards tagged, titled, or querying the entity.
 */
export async function linkResources(ctx: Ctx, refs: Set<string>, entities: CatalogEntity[]): Promise<ResourceLinks> {
  const byOncall = new Map<string, string[]>();
  for (const e of entities) {
    if (!e.oncallServiceId || !refs.has(e.ref)) continue;
    byOncall.set(e.oncallServiceId, [...(byOncall.get(e.oncallServiceId) ?? []), e.ref]);
  }
  const unique = (oncallId: string | null) => (oncallId && byOncall.get(oncallId)?.length === 1 ? byOncall.get(oncallId)![0] : null);
  const refsByName = new Map<string, string[]>();
  for (const ref of refs) {
    const name = ref.slice(ref.indexOf(':') + 1).toLowerCase();
    refsByName.set(name, [...(refsByName.get(name) ?? []), ref]);
  }
  const names = [...refsByName.keys()].filter((n) => n.length >= 3);
  const named = (text: string, kinds?: string[]) => {
    const t = text.toLowerCase();
    const out: string[] = [];
    for (const n of names) {
      if (!t.includes(n) || !wordRe(n).test(t)) continue;
      for (const ref of refsByName.get(n)!) if (!kinds || kinds.includes(ref.slice(0, ref.indexOf(':')))) out.push(ref);
    }
    return out;
  };
  const tagRefs = (tags: string[]): string[] => {
    const out: string[] = [];
    for (const t of tags) {
      const i = t.indexOf(':');
      if (i <= 0) continue;
      const kind = t.slice(0, i).toLowerCase();
      const ref = entityRef(kind, t.slice(i + 1));
      if (isEntityKind(kind) && refs.has(ref)) out.push(ref);
    }
    return out;
  };
  const services = (text: string) => queryServices(text).map((s) => entityRef('service', s)).filter((r) => refs.has(r));
  const push = <T>(m: Map<string, T[]>, ref: string, v: T) => m.set(ref, [...(m.get(ref) ?? []), v]);

  const monitorsByRef = new Map<string, MonitorLink[]>();
  const monitorRefs = new Map<string, string[]>();
  const [monitorRows, channelRows, sloRows, dashRows] = await Promise.all([
    safe(ctx, 'monitors', () => ctx.db.select().from(monitors), [] as MonitorRow[]),
    safe(ctx, 'channels', () => ctx.db.select({ id: channels.id, type: channels.type }).from(channels), []),
    safe(ctx, 'slos', () => ctx.db.select().from(slos).limit(1000), [] as Slo[]),
    safe(ctx, 'dashboards', () => ctx.db.select({ id: dashboards.id, title: dashboards.title, tags: dashboards.tags, widgets: dashboards.widgets }).from(dashboards).limit(2000), []),
  ]);
  const pagingChannels = new Set(channelRows.filter((c) => PAGING_CHANNEL_TYPES.has(c.type)).map((c) => c.id));
  for (const m of monitorRows) {
    const linked = new Set(tagRefs(m.tags));
    for (const q of monitorQueries(m)) for (const r of services(q.query)) linked.add(r);
    const fallback = unique(m.serviceId);
    if (!linked.size && fallback) linked.add(fallback);
    if (!linked.size) continue;
    const link: MonitorLink = { id: m.id, name: m.name, type: m.type, status: m.status, enabled: m.enabled, ...classifyMonitor(m, pagingChannels) };
    monitorRefs.set(m.id, [...linked]);
    for (const ref of linked) push(monitorsByRef, ref, link);
  }

  const slosByRef = new Map<string, Slo[]>();
  for (const slo of sloRows) {
    const linked = new Set<string>();
    for (const id of slo.monitorIds) for (const ref of monitorRefs.get(id) ?? []) linked.add(ref);
    const fallback = unique(slo.serviceId);
    if (!linked.size && fallback) linked.add(fallback);
    if (!linked.size) for (const ref of named(slo.name)) linked.add(ref);
    for (const ref of linked) push(slosByRef, ref, slo);
  }

  const dashboardsByRef = new Map<string, { id: string; title: string }[]>();
  for (const d of await safe(ctx, 'powerpacks', () => withAllPowerpacks(ctx.db, dashRows as unknown as Array<{ id: string; title: string; tags: string[]; widgets: Widget[] }>), [])) {
    const linked = new Set(tagRefs(d.tags));
    for (const ref of named(d.title, ['service', 'system'])) linked.add(ref);
    for (const ref of services(JSON.stringify(d.widgets).replace(/\\"/g, '"'))) linked.add(ref);
    for (const ref of linked) push(dashboardsByRef, ref, { id: d.id, title: d.title });
  }
  return { byOncall, monitors: monitorsByRef, monitorRefs, slos: slosByRef, dashboards: dashboardsByRef };
}

/** "service:checkout" / "service:\"my svc\"" tokens in a query string. */
export function queryServices(q: string): string[] {
  const out: string[] = [];
  for (const m of q.matchAll(/(?:^|[\s(])service:(?:"([^"]+)"|([^\s()]+))/gi)) out.push(m[1] ?? m[2]);
  return out;
}

const wordRe = (name: string) => new RegExp(`(^|[^a-z0-9_-])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9_-])`);

/** Monitor queries (metric, log and APM monitors keep them in config.queries). */
function monitorQueries(m: MonitorRow): { query: string; agg: string | null; field: string | null }[] {
  const { queries: qs, query } = m.config as { queries?: unknown; query?: unknown };
  if (!Array.isArray(qs)) return typeof query === 'string' ? [{ query, agg: null, field: null }] : [];
  return qs.map((q) => {
    const o = (q ?? {}) as { query?: unknown; measure?: { agg?: unknown; field?: unknown } };
    return {
      query: typeof o.query === 'string' ? o.query : '',
      agg: typeof o.measure?.agg === 'string' ? o.measure.agg : null,
      field: typeof o.measure?.field === 'string' ? o.measure.field : null,
    };
  });
}

export function classifyMonitor(m: MonitorRow, pagingChannels: Set<string>): Omit<MonitorLink, 'id' | 'name' | 'type' | 'status' | 'enabled'> {
  const qs = monitorQueries(m);
  const latency =
    (m.type === 'apm' && qs.some((q) => q.agg !== null && LATENCY_AGGS.has(q.agg) && /duration/i.test(q.field ?? ''))) ||
    (['http', 'api', 'browser', 'mobile'].includes(m.type) && m.degradedThresholdMs !== null);
  const errors =
    m.type === 'error_tracking' ||
    ((m.type === 'apm' || m.type === 'log') && qs.some((q) => q.agg === 'error_rate' || /(^|\s)status:(error|critical)\b/i.test(q.query)));
  const paging = m.enabled && (m.serviceId !== null || m.channelIds.some((id) => pagingChannels.has(id)));
  return { paging, latency, errors };
}

export function emptyFacts(e: CatalogEntity): EntityFacts {
  return {
    kind: e.kind,
    name: e.name,
    title: e.title,
    description: e.description,
    owner: e.owner,
    tier: e.tier,
    lifecycle: e.lifecycle,
    system: e.system,
    type: e.type,
    language: e.languages[0] ?? null,
    languages: e.languages,
    tags: e.tags,
    runbook: e.runbookUrl,
    repo: e.repoUrl,
    docs: e.docsUrl,
    chat: e.chatChannel,
    sources: [...e.sources],
    oncall: { service: e.oncallServiceName, policy: null, people: 0, inferred: e.oncallInferred },
    apm: null,
    logs: { count: 0, withTrace: 0, errors: 0 },
    rum: { apps: 0 },
    monitors: { count: 0, paging: 0, latency: 0, errors: 0, failing: 0 },
    slos: { count: 0, breaching: 0 },
    alerts: { open: 0, critical: 0, staleCritical: 0 },
    incidents: { open: 0, last30d: 0 },
    dashboards: { count: 0 },
    deploys: { last30d: 0, lastAt: null },
    dependencies: { upstream: 0, downstream: 0, declared: e.relations.length },
  };
}

export const toMs = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};

async function safe<T>(ctx: Ctx, what: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    ctx.log.warn(`catalog facts: ${what} failed: ${errorMessage(err)}`);
    return fallback;
  }
}

/** Computes the facts of every entity in the snapshot (plus services seen only in logs). */
export async function computeFacts(ctx: Ctx, snap: CatalogSnapshot, now = Date.now()): Promise<FactsResult> {
  const facts = new Map<string, EntityFacts>();
  for (const e of snap.entities) facts.set(e.ref, emptyFacts(e));
  const discovered: FactsResult['discovered'] = [];
  const serviceFacts = (name: string) => facts.get(entityRef('service', name));
  const add = <K extends keyof EntityFacts>(f: EntityFacts, key: K, patch: Partial<EntityFacts[K]>) => {
    const cur = f[key] as Record<string, number>;
    for (const [k, v] of Object.entries(patch as Record<string, number>)) cur[k] = (cur[k] ?? 0) + v;
  };

  // Logs (24h). Services seen only in logs join the catalog.
  const logRows = await safe(
    ctx,
    'logs',
    async () =>
      rows<{ service: string; n: number; traced: number; errors: number }>(
        await ctx.db.execute(sql`
          select ${logs.service} as service, count(*)::float8 as n, count(${logs.traceId})::float8 as traced,
            count(*) filter (where ${logs.status} in ('error', 'critical'))::float8 as errors
          from ${logs} where ${logs.ts} >= ${new Date(now - DAY)} and ${logs.service} is not null
          group by 1 order by 2 desc limit ${MAX_LOG_SERVICES}`),
      ),
    [],
  );
  for (const r of logRows) {
    if (!NAME_RE.test(r.service)) continue;
    let f = serviceFacts(r.service);
    if (!f) {
      if (snap.byRef.has(entityRef('service', r.service)) || platformService(r.service)) continue;
      const stub: CatalogEntity = { ...blankEntity('service', r.service), sources: ['logs'] };
      f = emptyFacts(stub);
      facts.set(stub.ref, f);
      discovered.push({ kind: 'service', name: r.service, sources: ['logs'] });
    }
    f.logs = { count: Number(r.n), withTrace: Number(r.traced), errors: Number(r.errors) };
    if (!f.sources.includes('logs')) f.sources.push('logs');
  }

  // APM (24h RED, last seen within 7 days).
  const [catalog, lastSeen] = await Promise.all([
    safe(ctx, 'apm', () => serviceCatalog(ctx, { from: now - DAY, to: now, inferred: false, points: 12 }), null),
    safe(
      ctx,
      'apm last seen',
      () => ctx.db.select({ service: apmServices.service, last: sql<string>`max(${apmServices.lastSeenAt})` }).from(apmServices).groupBy(apmServices.service),
      [],
    ),
  ]);
  const red = new Map((catalog?.services ?? []).map((s) => [s.service, s]));
  for (const r of lastSeen) {
    const f = serviceFacts(r.service);
    const last = toMs(r.last);
    if (!f || last === null || now - last > 7 * DAY) continue;
    const s = red.get(r.service);
    f.apm = {
      requests: s?.requests ?? 0,
      rps: s?.rps ?? 0,
      errorRate: s?.errorRate ?? 0,
      p95: s?.p95 ?? null,
      p99: s?.p99 ?? null,
      lastSeenHours: Math.max(0, Math.round(((now - last) / HOUR) * 10) / 10),
    };
  }

  // RUM applications.
  for (const r of await safe(ctx, 'rum', () => ctx.db.select({ service: rumApps.service }).from(rumApps), [])) {
    const f = serviceFacts(r.service);
    if (f) f.rum.apps += 1;
  }

  const links = await linkResources(ctx, new Set(facts.keys()), snap.entities);
  const { byOncall, monitorRefs } = links;
  for (const [ref, list] of links.monitors) {
    const f = facts.get(ref)!;
    for (const m of list) add(f, 'monitors', { count: 1, paging: m.paging ? 1 : 0, latency: m.latency ? 1 : 0, errors: m.errors ? 1 : 0, failing: m.enabled && m.status === 'down' ? 1 : 0 });
  }
  const breaching = new Map<string, boolean>();
  for (const [ref, list] of links.slos) {
    for (const slo of list) {
      if (!breaching.has(slo.id)) {
        const st = await safe(ctx, 'slo status', () => computeSlo(ctx.db, slo, new Date(now)), null);
        breaching.set(slo.id, st?.budgetRemaining !== null && st?.budgetRemaining !== undefined && st.budgetRemaining < 0);
      }
      add(facts.get(ref)!, 'slos', { count: 1, breaching: breaching.get(slo.id) ? 1 : 0 });
    }
  }
  for (const [ref, list] of links.dashboards) add(facts.get(ref)!, 'dashboards', { count: list.length });

  // Open alerts: the monitor's entities, else every entity paged through the alert's service.
  const alertRows = await safe(
    ctx,
    'alerts',
    () =>
      ctx.db
        .select({ serviceId: alerts.serviceId, monitorId: alerts.monitorId, severity: alerts.severity, createdAt: alerts.createdAt })
        .from(alerts)
        .where(ne(alerts.status, 'resolved'))
        .limit(10_000),
    [],
  );
  for (const a of alertRows) {
    const refs = (a.monitorId && monitorRefs.get(a.monitorId)) || byOncall.get(a.serviceId) || [];
    const critical = a.severity === 'critical';
    const stale = critical && now - a.createdAt.getTime() > 7 * DAY;
    for (const ref of refs) add(facts.get(ref)!, 'alerts', { open: 1, critical: critical ? 1 : 0, staleCritical: stale ? 1 : 0 });
  }

  // Incidents (30 days) by the on-call services they affect.
  const incidentRows = await safe(
    ctx,
    'incidents',
    () =>
      ctx.db
        .select({ serviceIds: incidents.serviceIds, state: incidents.state, status: incidents.status, createdAt: incidents.createdAt, resolvedAt: incidents.resolvedAt })
        .from(incidents)
        .where(gte(incidents.createdAt, new Date(now - 30 * DAY)))
        .limit(5000),
    [],
  );
  for (const inc of incidentRows) {
    const open = inc.state ? inc.state !== 'resolved' : inc.status !== 'resolved' && !inc.resolvedAt;
    const refs = new Set<string>();
    for (const id of inc.serviceIds) {
      for (const ref of byOncall.get(id) ?? []) refs.add(ref);
      if (facts.has(entityRef('service', id))) refs.add(entityRef('service', id));
    }
    for (const ref of refs) add(facts.get(ref)!, 'incidents', { open: open ? 1 : 0, last30d: 1 });
  }

  // Deployments (30 days).
  const deployRows = await safe(
    ctx,
    'deploys',
    () =>
      ctx.db
        .select({ service: changeEvents.service, n: sql<number>`count(*)::int`, last: sql<string>`max(${changeEvents.ts})` })
        .from(changeEvents)
        .where(and(sql`${changeEvents.kind} = 'deployment'`, gte(changeEvents.ts, new Date(now - 30 * DAY)), sql`${changeEvents.service} is not null`))
        .groupBy(changeEvents.service),
    [],
  );
  for (const r of deployRows) {
    const f = r.service ? serviceFacts(r.service) : undefined;
    if (f) f.deploys = { last30d: Number(r.n), lastAt: toMs(r.last) };
  }

  // Observed dependencies (24h service map).
  const map = await safe(ctx, 'service map', () => serviceMap(ctx, { from: now - DAY, to: now }), null);
  if (map) {
    const nodeRef = (id: string) => [entityRef('service', id), entityRef('datastore', id), entityRef('queue', id)].find((r) => facts.has(r));
    for (const e of map.edges) {
      const s = nodeRef(e.source);
      const t = nodeRef(e.target);
      if (s) add(facts.get(s)!, 'dependencies', { downstream: 1 });
      if (t) add(facts.get(t)!, 'dependencies', { upstream: 1 });
    }
  }

  // On-call now.
  const people = new Map<string, { policy: string | null; people: number }>();
  for (const id of byOncall.keys()) {
    const oc = await safe(ctx, 'on-call', () => onCallNow(ctx, id, new Date(now)), null);
    people.set(id, { policy: oc?.policyName ?? null, people: oc?.users.length ?? 0 });
  }
  for (const e of snap.entities) {
    if (!e.oncallServiceId) continue;
    const f = facts.get(e.ref)!;
    const p = people.get(e.oncallServiceId);
    f.oncall = { service: e.oncallServiceName, policy: p?.policy ?? null, people: p?.people ?? 0, inferred: e.oncallInferred };
  }

  return { facts, discovered, links, map };
}
