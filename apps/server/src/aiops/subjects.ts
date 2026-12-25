// Loads alerts the way correlation sees them, and who depends on whom.
import { desc, eq, gte, sql, type SQL } from 'drizzle-orm';
import type { DB } from '../db/client';
import { alerts, catalogEntities, correlationMembers, monitors, pagingAlertState, pagingServiceSettings, serviceDefinitions, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { dependencyEdges } from '../telemetry/insights/rootcause';
import { DependencyGraph, signatureOf, tagsOf, type Subject } from './match';

const HOUR = 3_600_000;
const GRAPH_TTL_MS = 5 * 60_000;
/** A page never waits longer than this for the dependency graph. */
const GRAPH_WAIT_MS = 2_000;

export interface Topology {
  graph: DependencyGraph;
  /** Telemetry and catalog names an on-call service is paged for. */
  namesOf: Map<string, string[]>;
}

export const NO_TOPOLOGY: Topology = { graph: new DependencyGraph(), namesOf: new Map() };

const cache = new WeakMap<Ctx, { at: number; value: Topology | null; loading: Promise<Topology> | null }>();

function refresh(ctx: Ctx): Promise<Topology> {
  const entry = cache.get(ctx) ?? { at: 0, value: null, loading: null };
  cache.set(ctx, entry);
  entry.loading ??= readTopology(ctx)
    .then((value) => {
      entry.value = value;
      entry.at = Date.now();
      return value;
    })
    .finally(() => {
      entry.loading = null;
    });
  return entry.loading;
}

/** Dependencies seen in traces during the last day plus those written in the catalog, at most five minutes old. */
export async function loadTopology(ctx: Ctx): Promise<Topology> {
  const entry = cache.get(ctx);
  return entry?.value && Date.now() - entry.at < GRAPH_TTL_MS ? entry.value : refresh(ctx);
}

/** For paging: whatever is known right away, refreshed in the background. */
export async function quickTopology(ctx: Ctx): Promise<Topology> {
  const entry = cache.get(ctx);
  if (entry?.value) {
    if (Date.now() - entry.at >= GRAPH_TTL_MS) refresh(ctx).catch(() => undefined);
    return entry.value;
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Topology>((resolve) => {
    timer = setTimeout(() => resolve(NO_TOPOLOGY), GRAPH_WAIT_MS);
  });
  return Promise.race([refresh(ctx).catch(() => NO_TOPOLOGY), late]).finally(() => clearTimeout(timer));
}

export const forgetTopology = (ctx: Ctx): boolean => cache.delete(ctx);

async function readTopology(ctx: Ctx): Promise<Topology> {
  const now = Date.now();
  const [calls, entities, definitions] = await Promise.all([
    dependencyEdges(ctx, now - 24 * HOUR, now).catch((err) => {
      ctx.log.warn(`correlation: could not read service dependencies: ${errorMessage(err)}`);
      return [] as Array<[string, string]>;
    }),
    ctx.db.select({ name: catalogEntities.name, relations: catalogEntities.relations, oncallServiceId: catalogEntities.oncallServiceId }).from(catalogEntities),
    ctx.db.select({ name: serviceDefinitions.service, oncallServiceId: serviceDefinitions.oncallServiceId }).from(serviceDefinitions),
  ]);
  const graph = new DependencyGraph();
  for (const [from, to] of calls) graph.add(from, to);
  const target = (ref: string) => ref.slice(ref.indexOf(':') + 1);
  for (const e of entities)
    for (const r of e.relations) {
      if (!r.target) continue;
      if (r.type === 'dependsOn' || r.type === 'consumesApi') graph.add(e.name, target(r.target));
      else if (r.type === 'providesApi') graph.add(target(r.target), e.name);
    }
  const namesOf = new Map<string, string[]>();
  for (const { name, oncallServiceId } of [...definitions, ...entities]) {
    if (!oncallServiceId) continue;
    const list = namesOf.get(oncallServiceId) ?? [];
    if (!list.includes(name.toLowerCase())) list.push(name.toLowerCase());
    namesOf.set(oncallServiceId, list);
  }
  return { graph, namesOf };
}

export interface SubjectRow {
  id: number;
  serviceId: string;
  monitorId: string | null;
  dedupKey: string;
  summary: string;
  details: string;
  severity: string;
  source: string;
  status: string;
  meta: Record<string, unknown>;
  escalationStep: number;
  nextEscalationAt: Date | null;
  createdAt: Date;
  acknowledgedAt: Date | null;
  resolvedAt: Date | null;
  serviceName: string;
  escalationPolicyId: string | null;
  monitorType: string | null;
  monitorName: string | null;
  monitorTags: string[] | null;
  parentAlertId: number | null;
  suppressed: boolean | null;
  urgency: string | null;
  /** The service's urgency setting, for alerts whose own urgency isn't decided yet. */
  serviceUrgency: string | null;
  quietNotifiedAt: Date | null;
  groupId: number | null;
}

/** Alerts with their service, monitor, paging state and group, newest first. */
export function subjectRows(db: Pick<DB, 'select'>, where: SQL | undefined, limit: number, detailsLength = 100_000): Promise<SubjectRow[]> {
  return db
    .select({
      id: alerts.id,
      serviceId: alerts.serviceId,
      monitorId: alerts.monitorId,
      dedupKey: alerts.dedupKey,
      summary: alerts.summary,
      details: sql<string>`left(${alerts.details}, ${detailsLength}::int)`,
      severity: alerts.severity,
      source: alerts.source,
      status: alerts.status,
      meta: alerts.meta,
      escalationStep: alerts.escalationStep,
      nextEscalationAt: alerts.nextEscalationAt,
      createdAt: alerts.createdAt,
      acknowledgedAt: alerts.acknowledgedAt,
      resolvedAt: alerts.resolvedAt,
      serviceName: services.name,
      escalationPolicyId: services.escalationPolicyId,
      monitorType: monitors.type,
      monitorName: monitors.name,
      monitorTags: monitors.tags,
      parentAlertId: pagingAlertState.parentAlertId,
      suppressed: pagingAlertState.suppressed,
      urgency: pagingAlertState.urgency,
      serviceUrgency: pagingServiceSettings.urgency,
      quietNotifiedAt: pagingAlertState.quietNotifiedAt,
      groupId: correlationMembers.groupId,
    })
    .from(alerts)
    .innerJoin(services, eq(services.id, alerts.serviceId))
    .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
    .leftJoin(pagingAlertState, eq(pagingAlertState.alertId, alerts.id))
    .leftJoin(pagingServiceSettings, eq(pagingServiceSettings.serviceId, alerts.serviceId))
    .leftJoin(correlationMembers, eq(correlationMembers.alertId, alerts.id))
    .where(where)
    .orderBy(desc(alerts.id))
    .limit(limit);
}

const slug = (name: string) => name.trim().toLowerCase().replace(/[\s_]+/g, '-');

export function toSubject(r: SubjectRow, topology: Topology): Subject {
  const view = {
    summary: r.summary,
    details: r.details,
    severity: r.severity,
    source: r.source,
    serviceId: r.serviceId,
    dedupKey: r.dedupKey,
    monitor: r.monitorType === null ? null : { type: r.monitorType, name: r.monitorName ?? '', tags: r.monitorTags ?? [] },
    meta: r.meta ?? {},
  };
  const tags = tagsOf(view);
  // An alert about one service names it; otherwise it can be any service its on-call service answers for.
  const named = tags.get('service')?.map((v) => v.toLowerCase());
  const own = [r.serviceName.trim().toLowerCase(), slug(r.serviceName)];
  return {
    id: r.id,
    createdAt: r.createdAt.getTime(),
    resolvedAt: r.resolvedAt?.getTime() ?? null,
    serviceId: r.serviceId,
    serviceName: r.serviceName,
    monitorId: r.monitorId,
    signature: signatureOf(r),
    tags,
    names: named?.length ? named : [...new Set([...(topology.namesOf.get(r.serviceId) ?? []), ...own])],
    pages: !r.parentAlertId && !r.suppressed,
    view,
  };
}

/** The alerts of the last days, oldest first. */
export async function loadHistory(ctx: Ctx, days: number, limit: number): Promise<Subject[]> {
  const [topology, rows] = await Promise.all([loadTopology(ctx), subjectRows(ctx.db, gte(alerts.createdAt, new Date(Date.now() - days * 24 * HOUR)), limit, 2_000)]);
  return rows
    .map((r) => toSubject(r, topology))
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
}
