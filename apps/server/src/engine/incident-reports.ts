// Postmortems (generated from the incident record, then edited by people) and incident analytics.

import { and, asc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { incidentPostmortems, incidentTasks, incidentTimeline, incidents, services } from '../db/schema';
import { conflict } from '../lib/util';
import {
  INCIDENT_SEVERITIES,
  INCIDENT_STATES,
  POSTMORTEM_STATUS_LABEL,
  durationStats,
  renderPostmortem,
  weekStartUtc,
  type IncidentAnalytics,
  type IncidentPostmortem,
  type IncidentSeverity,
  type IncidentState,
  type PostmortemInput,
  type PostmortemStatus,
  type TimelineType,
} from '../shared/incidents';
import type { Ctx } from './context';
import { addTimeline, emitIncident, keyOf, loadRoles, stateOf, userRefs, type IncidentActor, type IncidentRow } from './incident-core';
import { syncAlertLogs } from './incident-paging';
import { visibilityCond, type Viewer } from './incidents';

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ------------------------------------------------------------------ postmortem

/** Everything the postmortem template needs, gathered from the incident. */
export async function postmortemInput(ctx: Ctx, row: IncidentRow): Promise<PostmortemInput> {
  await syncAlertLogs(ctx, row.id);
  const entries = await ctx.db
    .select()
    .from(incidentTimeline)
    .where(eq(incidentTimeline.incidentId, row.id))
    .orderBy(asc(incidentTimeline.createdAt), asc(incidentTimeline.seq));
  const tasks = await ctx.db.select().from(incidentTasks).where(eq(incidentTasks.incidentId, row.id)).orderBy(asc(incidentTasks.createdAt));
  const roleDefs = new Map((await loadRoles(ctx.db)).map((r) => [r.key, r.name]));
  const refs = await userRefs(ctx.db, [
    row.commanderId,
    ...Object.values(row.roles),
    ...entries.map((e) => e.authorId),
    ...tasks.map((t) => t.assigneeId),
  ]);
  const name = (id: string | null | undefined) => (id ? (refs.get(id)?.name ?? null) : null);
  const svc = row.serviceIds.length
    ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, row.serviceIds))
    : [];
  const svcName = new Map(svc.map((s) => [s.id, s.name]));
  return {
    key: keyOf(row),
    title: row.title,
    severity: row.severity as IncidentSeverity,
    state: stateOf(row),
    summary: row.summary,
    rootCause: row.rootCause,
    customerImpact: row.customerImpact,
    impactScope: row.impactScope,
    impactStartedAt: iso(row.impactStartedAt),
    impactEndedAt: iso(row.impactEndedAt),
    detectedAt: iso(row.detectedAt),
    declaredAt: row.createdAt.toISOString(),
    acknowledgedAt: iso(row.acknowledgedAt),
    stabilizedAt: iso(row.stabilizedAt),
    resolvedAt: iso(row.resolvedAt),
    commander: name(row.commanderId),
    roles: Object.entries(row.roles)
      .map(([key, uid]) => ({ role: roleDefs.get(key) ?? key, user: name(uid) }))
      .filter((r): r is { role: string; user: string } => r.user !== null),
    services: row.serviceIds.map((id) => svcName.get(id)).filter((n): n is string => Boolean(n)),
    tags: row.tags,
    // Channel delivery receipts are noise in a postmortem unless someone starred one.
    timeline: entries
      .filter((e) => e.type !== 'notified' || e.starred)
      .map((e) => ({
        at: e.createdAt.toISOString(),
        type: e.type as TimelineType,
        body: e.body,
        author: e.system ? null : name(e.authorId),
        starred: e.starred,
      })),
    tasks: tasks.map((t) => ({ title: t.title, done: t.done, followUp: t.followUp, assignee: name(t.assigneeId), dueAt: iso(t.dueAt) })),
  };
}

export async function getPostmortem(ctx: Ctx, row: IncidentRow): Promise<IncidentPostmortem> {
  const [pm] = await ctx.db.select().from(incidentPostmortems).where(eq(incidentPostmortems.incidentId, row.id));
  if (!pm) {
    return { incidentId: row.id, exists: false, content: '', status: 'draft', generatedAt: null, updatedAt: null, updatedBy: null };
  }
  const refs = await userRefs(ctx.db, [pm.updatedBy]);
  return {
    incidentId: row.id,
    exists: true,
    content: pm.content,
    status: pm.status as PostmortemStatus,
    generatedAt: iso(pm.generatedAt),
    updatedAt: pm.updatedAt.toISOString(),
    updatedBy: pm.updatedBy ? (refs.get(pm.updatedBy) ?? null) : null,
  };
}

/** Markdown for an incident's postmortem: the saved one, or a fresh draft when nobody wrote one yet. */
export async function postmortemMarkdown(ctx: Ctx, row: IncidentRow): Promise<string> {
  const [pm] = await ctx.db.select({ content: incidentPostmortems.content }).from(incidentPostmortems).where(eq(incidentPostmortems.incidentId, row.id));
  return pm?.content.trim() ? pm.content : renderPostmortem(await postmortemInput(ctx, row));
}

/**
 * Generates a postmortem draft from the incident (summary, impact, starred timeline, root cause,
 * follow-up tasks). Refuses to replace written content unless `overwrite` is set; a regenerated
 * postmortem goes back to draft.
 */
export async function generatePostmortem(ctx: Ctx, row: IncidentRow, actor: IncidentActor, overwrite: boolean): Promise<IncidentPostmortem> {
  await ctx.mutex.run(`incident-postmortem:${row.id}`, async () => {
    const [existing] = await ctx.db.select().from(incidentPostmortems).where(eq(incidentPostmortems.incidentId, row.id));
    if (existing?.content.trim() && !overwrite) throw conflict('This incident already has a postmortem; regenerate it to replace the current content');
    const content = renderPostmortem(await postmortemInput(ctx, row));
    const now = new Date();
    const values = { content, status: 'draft', generatedAt: now, updatedBy: actor.userId, updatedAt: now };
    await ctx.db
      .insert(incidentPostmortems)
      .values({ incidentId: row.id, ...values, createdAt: now })
      .onConflictDoUpdate({ target: incidentPostmortems.incidentId, set: values });
    await addTimeline(ctx.db, row.id, {
      type: 'postmortem',
      body: existing ? `${actor.name} regenerated the postmortem draft` : `${actor.name} generated the postmortem draft`,
      authorId: actor.userId,
      meta: { action: existing ? 'regenerated' : 'generated' },
    });
  });
  emitIncident(ctx, row);
  return getPostmortem(ctx, row);
}

export async function savePostmortem(
  ctx: Ctx,
  row: IncidentRow,
  input: { content?: string; status?: PostmortemStatus },
  actor: IncidentActor,
): Promise<IncidentPostmortem> {
  await ctx.mutex.run(`incident-postmortem:${row.id}`, async () => {
    const [existing] = await ctx.db.select().from(incidentPostmortems).where(eq(incidentPostmortems.incidentId, row.id));
    const now = new Date();
    const content = input.content ?? existing?.content ?? renderPostmortem(await postmortemInput(ctx, row));
    const status = input.status ?? (existing?.status as PostmortemStatus | undefined) ?? 'draft';
    const values = { content, status, updatedBy: actor.userId, updatedAt: now };
    await ctx.db
      .insert(incidentPostmortems)
      .values({ incidentId: row.id, ...values, createdAt: now })
      .onConflictDoUpdate({ target: incidentPostmortems.incidentId, set: values });
    if (!existing) {
      await addTimeline(ctx.db, row.id, {
        type: 'postmortem',
        body: `${actor.name} started the postmortem${status !== 'draft' ? ` (${POSTMORTEM_STATUS_LABEL[status]})` : ''}`,
        authorId: actor.userId,
        meta: { action: 'created', status },
      });
    } else if (existing.status !== status) {
      await addTimeline(ctx.db, row.id, {
        type: 'postmortem',
        body: `${actor.name} marked the postmortem as ${POSTMORTEM_STATUS_LABEL[status]}`,
        authorId: actor.userId,
        meta: { action: 'status', from: existing.status, to: status },
      });
    }
  });
  emitIncident(ctx, row);
  return getPostmortem(ctx, row);
}

// ------------------------------------------------------------------ analytics

export interface AnalyticsFilters {
  from: Date;
  to: Date;
  serviceId?: string;
  severities?: IncidentSeverity[];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const WEEK_MS = 7 * 86_400_000;

/**
 * Incident analytics over incidents declared in [from, to] that the viewer can see: counts, mean/median/
 * p90 time to detect (detected → declared), acknowledge (detected → first acknowledgement) and resolve
 * (declared → resolved), breakdowns by severity, service and week, the longest incidents and the state
 * of follow-up tasks.
 */
export async function incidentAnalytics(ctx: Ctx, viewer: Viewer, f: AnalyticsFilters, now = new Date()): Promise<IncidentAnalytics> {
  const conds: SQL[] = [gte(incidents.createdAt, f.from), lte(incidents.createdAt, f.to)];
  if (f.severities?.length) conds.push(inArray(incidents.severity, f.severities));
  if (f.serviceId) conds.push(sql`${incidents.serviceIds} @> ${JSON.stringify([f.serviceId])}::jsonb`);
  const vis = visibilityCond(viewer);
  if (vis) conds.push(vis);
  const where = and(...conds);
  const list = await ctx.db.select().from(incidents).where(where);

  const declared = (r: IncidentRow) => r.createdAt.getTime();
  const ttr = (r: IncidentRow) => (r.resolvedAt ? r.resolvedAt.getTime() - declared(r) : null);
  const resolvedTimes = (rows: IncidentRow[]) => rows.map(ttr).filter((x): x is number => x !== null).map((x) => Math.max(0, x));

  const byState = Object.fromEntries(INCIDENT_STATES.map((s) => [s, 0])) as Record<IncidentState, number>;
  for (const r of list) byState[stateOf(r)] += 1;

  const bySeverity = INCIDENT_SEVERITIES.map((severity) => {
    const rows = list.filter((r) => r.severity === severity);
    return { severity, count: rows.length, mttr: mean(resolvedTimes(rows)) };
  });

  const perService = new Map<string, IncidentRow[]>();
  for (const r of list) {
    for (const id of r.serviceIds) {
      if (f.serviceId && id !== f.serviceId) continue;
      let arr = perService.get(id);
      if (!arr) perService.set(id, (arr = []));
      arr.push(r);
    }
  }
  const serviceIds = [...perService.keys()];
  const names = serviceIds.length
    ? new Map(
        (await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds))).map((s) => [s.id, s.name]),
      )
    : new Map<string, string>();
  const byService = [...perService.entries()]
    .map(([serviceId, rows]) => ({ serviceId, name: names.get(serviceId) ?? 'Deleted service', count: rows.length, mttr: mean(resolvedTimes(rows)) }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 10);

  const byWeek: IncidentAnalytics['byWeek'] = [];
  const weekIndex = new Map<number, number>();
  for (let w = weekStartUtc(f.from.getTime()); w <= f.to.getTime(); w += WEEK_MS) {
    weekIndex.set(w, byWeek.length);
    byWeek.push({ week: new Date(w).toISOString(), count: 0, bySeverity: {} });
  }
  for (const r of list) {
    const bucket = byWeek[weekIndex.get(weekStartUtc(declared(r))) ?? -1];
    if (!bucket) continue;
    bucket.count += 1;
    const sev = r.severity as IncidentSeverity;
    bucket.bySeverity[sev] = (bucket.bySeverity[sev] ?? 0) + 1;
  }

  const longest = list
    .map((r) => ({
      id: r.id,
      key: keyOf(r),
      title: r.title,
      severity: r.severity as IncidentSeverity,
      durationMs: Math.max(0, (r.resolvedAt ?? now).getTime() - declared(r)),
      ongoing: !r.resolvedAt,
    }))
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);

  const followUps = { open: 0, done: 0, overdue: 0 };
  if (list.length) {
    const tasks = await ctx.db
      .select({ done: incidentTasks.done, dueAt: incidentTasks.dueAt })
      .from(incidentTasks)
      .innerJoin(incidents, eq(incidents.id, incidentTasks.incidentId))
      .where(and(where, eq(incidentTasks.followUp, true)));
    for (const t of tasks) {
      if (t.done) followUps.done += 1;
      else {
        followUps.open += 1;
        if (t.dueAt && t.dueAt < now) followUps.overdue += 1;
      }
    }
  }

  return {
    from: f.from.toISOString(),
    to: f.to.toISOString(),
    total: list.length,
    byState,
    customerImpact: list.filter((r) => r.customerImpact).length,
    mttd: durationStats(list.filter((r) => r.detectedAt).map((r) => declared(r) - r.detectedAt!.getTime())),
    mtta: durationStats(list.filter((r) => r.acknowledgedAt).map((r) => Math.max(0, r.acknowledgedAt!.getTime() - (r.detectedAt ?? r.createdAt).getTime()))),
    mttr: durationStats(resolvedTimes(list)),
    bySeverity,
    byService,
    byWeek,
    longest,
    followUps,
  };
}
