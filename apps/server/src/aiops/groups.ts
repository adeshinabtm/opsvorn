// Groups of correlated alerts as the pages show them, with the most likely origin.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { alerts, changeEvents, correlationGroups, correlationMembers, pagingAlertState } from '../db/schema';
import type { Ctx } from '../engine/context';
import { rowsOf } from '../search/db';
import type { Severity } from '../shared/types';
import type { CorrelationGroup, CorrelationGroupAlert, CorrelationGroupDetail } from '../shared/correlation';
import { loadTopology, subjectRows, toSubject, type Topology } from './subjects';
import type { Subject } from './match';

const HOUR = 3_600_000;
const iso = (d: Date | null) => d?.toISOString() ?? null;

type GroupRow = typeof correlationGroups.$inferSelect;

async function withCounts(ctx: Ctx, list: GroupRow[]): Promise<CorrelationGroup[]> {
  if (!list.length) return [];
  const counts = rowsOf<{ group_id: number; alerts: number; open: number; folded: number; severity: number; services: Array<{ id: string; name: string }> }>(
    await ctx.db.execute(sql`
      select m.group_id, count(*)::int as alerts, (count(*) filter (where a.status <> 'resolved'))::int as open,
        (count(*) filter (where s.parent_alert_id is not null))::int as folded,
        min(case a.severity when 'critical' then 0 when 'high' then 1 when 'warning' then 2 else 3 end)::int as severity,
        jsonb_agg(distinct jsonb_build_object('id', sv.id, 'name', sv.name)) as services
      from correlation_members m
      join alerts a on a.id = m.alert_id
      join services sv on sv.id = a.service_id
      left join paging_alert_state s on s.alert_id = a.id
      where m.group_id in ${list.map((g) => g.id)}
      group by m.group_id`),
  );
  const byId = new Map(counts.map((c) => [Number(c.group_id), c]));
  const severities: Severity[] = ['critical', 'high', 'warning', 'info'];
  return list.map((g) => {
    const c = byId.get(g.id);
    return {
      id: g.id,
      title: g.title,
      ruleId: g.ruleId,
      ruleName: g.ruleName,
      status: c?.open ? 'open' : 'resolved',
      severity: severities[c?.severity ?? 3]!,
      startedAt: g.startedAt.toISOString(),
      lastAlertAt: g.lastAlertAt.toISOString(),
      resolvedAt: c?.open ? null : iso(g.resolvedAt),
      alerts: c?.alerts ?? 0,
      openAlerts: c?.open ?? 0,
      folded: c?.folded ?? 0,
      services: (c?.services ?? []).sort((a, b) => a.name.localeCompare(b.name)),
    };
  });
}

export async function listGroups(ctx: Ctx, opts: { status: 'open' | 'resolved' | 'all'; limit: number; offset: number }): Promise<{ items: CorrelationGroup[]; total: number }> {
  const where = opts.status === 'open' ? isNull(correlationGroups.resolvedAt) : opts.status === 'resolved' ? isNotNull(correlationGroups.resolvedAt) : undefined;
  const [list, [count]] = await Promise.all([
    ctx.db.select().from(correlationGroups).where(where).orderBy(desc(correlationGroups.startedAt), desc(correlationGroups.id)).limit(opts.limit).offset(opts.offset),
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(correlationGroups).where(where),
  ]);
  return { items: await withCounts(ctx, list), total: count?.n ?? 0 };
}

const minutes = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / HOUR)} h`);

export interface Change {
  id: string;
  at: Date;
  kind: string;
  title: string;
  service: string | null;
  version: string | null;
  url: string | null;
}

/**
 * The alert most likely to be the cause: the one the other services depend on, then one whose service changed
 * shortly before, then the earliest.
 */
export function originOf(members: Subject[], changes: Change[], topology: Pick<Topology, 'graph'>): { alertId: number; reasons: string[] } | null {
  if (members.length < 2) return null;
  const first = [...members].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)[0]!;
  const facts = members.map((m) => {
    const dependents = new Set<string>();
    let dependsOnOthers = 0;
    for (const o of members) {
      if (o.names.some((n) => m.names.includes(n))) continue;
      if (topology.graph.dependsOn(o.names, m.names)) dependents.add(o.serviceName);
      if (topology.graph.dependsOn(m.names, o.names)) dependsOnOthers++;
    }
    const change = changes.filter((c) => c.service && m.names.includes(c.service.toLowerCase()) && c.at.getTime() <= m.createdAt).at(-1) ?? null;
    return { m, dependents: [...dependents], net: dependents.size - dependsOnOthers, change };
  });
  facts.sort((a, b) => b.net - a.net || Number(Boolean(b.change)) - Number(Boolean(a.change)) || a.m.createdAt - b.m.createdAt || a.m.id - b.m.id);
  const best = facts[0]!;
  const reasons: string[] = [];
  if (best.dependents.length) {
    const names = best.dependents.sort();
    const shown = names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]!;
    reasons.push(`${shown} ${names.length > 1 ? 'depend' : 'depends'} on ${best.m.serviceName}`);
  }
  if (best.change) {
    const what = best.change.kind === 'deployment' ? `${best.change.service} was deployed${best.change.version ? ` (${best.change.version})` : ''}` : `${best.change.title} (${best.change.service})`;
    reasons.push(`${what} ${minutes(best.m.createdAt - best.change.at.getTime())} before this alert`);
  }
  if (best.m === first) {
    const next = Math.min(...members.filter((m) => m !== first).map((m) => m.createdAt));
    reasons.push(next - first.createdAt >= 5_000 ? `It came first, ${minutes(next - first.createdAt)} before the next one` : 'It came first');
  }
  return reasons.length ? { alertId: best.m.id, reasons } : null;
}

export async function groupDetail(ctx: Ctx, id: number): Promise<CorrelationGroupDetail | null> {
  const [group] = await ctx.db.select().from(correlationGroups).where(eq(correlationGroups.id, id));
  if (!group) return null;
  const [summary] = await withCounts(ctx, [group]);
  const members = await ctx.db.select().from(correlationMembers).where(eq(correlationMembers.groupId, id));
  const why = new Map(members.map((m) => [m.alertId, m.why]));
  const topology = await loadTopology(ctx);
  const list = members.length ? (await subjectRows(ctx.db, inArray(alerts.id, [...why.keys()]), 1_000, 2_000)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id) : [];
  const subjects = list.map((r) => toSubject(r, topology));
  const names = [...new Set(subjects.flatMap((s) => s.names))];
  const changes = names.length
    ? await ctx.db
        .select({
          id: changeEvents.id,
          at: changeEvents.ts,
          kind: changeEvents.kind,
          title: changeEvents.title,
          service: changeEvents.service,
          version: changeEvents.version,
          url: changeEvents.url,
        })
        .from(changeEvents)
        .where(and(inArray(sql`lower(${changeEvents.service})`, names), gte(changeEvents.ts, new Date(group.startedAt.getTime() - 2 * HOUR)), lte(changeEvents.ts, group.lastAlertAt)))
        .orderBy(asc(changeEvents.ts))
        .limit(50)
    : [];
  const items = list.map(
    (r): CorrelationGroupAlert => ({
      id: r.id,
      summary: r.summary,
      status: r.status,
      severity: r.severity as Severity,
      service: { id: r.serviceId, name: r.serviceName },
      monitorId: r.monitorId,
      createdAt: r.createdAt.toISOString(),
      acknowledgedAt: iso(r.acknowledgedAt),
      resolvedAt: iso(r.resolvedAt),
      folded: r.parentAlertId !== null,
      why: why.get(r.id) ?? '',
    }),
  );
  const dependencies = new Map<string, { from: string; to: string }>();
  for (const a of subjects)
    for (const b of subjects) {
      if (a.names.some((n) => b.names.includes(n))) continue;
      const edge = topology.graph.dependsOn(a.names, b.names);
      if (edge) dependencies.set(`${a.serviceName}\n${b.serviceName}`, { from: a.serviceName, to: b.serviceName });
    }
  return {
    ...summary!,
    items,
    origin: originOf(subjects, changes, topology),
    dependencies: [...dependencies.values()].slice(0, 100),
    changes: changes.map((c) => ({ ...c, at: c.at.toISOString() })).reverse(),
  };
}

/** Takes an alert out of its group; if it was silent, it pages by itself from now on. */
export async function removeFromGroup(ctx: Ctx, groupId: number, alertId: number): Promise<{ removed: boolean; pages: boolean }> {
  const now = new Date();
  return ctx.db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(correlationMembers)
      .where(and(eq(correlationMembers.groupId, groupId), eq(correlationMembers.alertId, alertId)))
      .returning();
    if (!gone) return { removed: false, pages: false };
    const [state] = await tx
      .update(pagingAlertState)
      .set({ parentAlertId: null })
      .where(and(eq(pagingAlertState.alertId, alertId), isNotNull(pagingAlertState.parentAlertId)))
      .returning();
    if (!state) return { removed: true, pages: false };
    const [due] = await tx
      .update(alerts)
      .set({ nextEscalationAt: now, updatedAt: now })
      .where(and(eq(alerts.id, alertId), eq(alerts.status, 'triggered')))
      .returning({ id: alerts.id });
    return { removed: true, pages: Boolean(due) };
  });
}
