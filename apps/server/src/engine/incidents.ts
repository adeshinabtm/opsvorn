// Incident management engine: declaring and changing incidents, status updates, linking alerts and
// monitors, keeping the timeline in step with alerts and monitors (bus events), visibility of private
// incidents, list queries and the API serializers.

import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import {
  alertLogs,
  alerts,
  channels,
  contactMethods,
  escalationPolicies,
  incidentAlerts,
  incidentMonitors,
  incidentPostmortems,
  incidentResponders,
  incidentTasks,
  incidentTimeline,
  incidentUpdates,
  incidents,
  monitors,
  notifications,
  services,
  statusPages,
  users,
} from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import {
  DEFAULT_PUBLIC_MESSAGES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATES,
  SEVERITY_META,
  STATE_META,
  STATUS_LABEL,
  parseIncidentNumber,
  stateFromStatus,
  transitionState,
  transitionStatus,
  type IncidentCounts,
  type IncidentDetail,
  type IncidentImpact,
  type IncidentListItem,
  type IncidentResponder,
  type IncidentSeverity,
  type IncidentState,
  type IncidentStatus,
  type IncidentTask,
  type IncidentTimelineEntry,
  type IncidentUpdate,
  type Lifecycle,
  type LinkKind,
  type TimelineType,
  type UserRef,
} from '../shared/incidents';
import { ROLE_RANK, type Role } from '../shared/types';
import type { Ctx } from './context';
import {
  addTimeline,
  emitIncident,
  keyOf,
  lifecycleOf,
  loadRoles,
  runDeclareHooks,
  severityFromAlert,
  stateOf,
  track,
  userName,
  userRefs,
  type IncidentActor,
  type IncidentRow,
  type TimelineInput,
} from './incident-core';
import {
  applyRules,
  assertChannels,
  assertPolicies,
  incidentMessage,
  notifyIncidentChannels,
  pagePolicy,
  pageUser,
  releaseAll,
  sendToChannels,
  syncAlertLogs,
} from './incident-paging';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const unique = <T>(xs: T[]) => [...new Set(xs)];
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
const sameTime = (a: Date | null | undefined, b: Date | null | undefined) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
const sevLabel = (s: string) => SEVERITY_META[s as IncidentSeverity]?.label ?? s;
const utcLabel = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ------------------------------------------------------------------ visibility

/** The signed-in user an incident query runs for. */
export interface Viewer {
  id: string;
  role: Role;
}

const isAdmin = (v: Viewer) => ROLE_RANK[v.role] >= ROLE_RANK.admin;

/**
 * Private incidents are visible to admins and to the people involved: whoever declared it, the
 * commander, role holders, paged people (directly or through a policy page) and task assignees.
 */
export function visibilityCond(viewer: Viewer): SQL | undefined {
  if (isAdmin(viewer)) return undefined;
  const uid = viewer.id;
  return sql`(${incidents.private} = false
    or ${incidents.createdBy} = ${uid}
    or ${incidents.commanderId} = ${uid}
    or exists (select 1 from jsonb_each_text(${incidents.roles}) as r(k, v) where r.v = ${uid})
    or exists (select 1 from incident_responders ir where ir.incident_id = ${incidents.id} and ir.user_id = ${uid})
    or exists (select 1 from incident_tasks it where it.incident_id = ${incidents.id} and it.assignee_id = ${uid})
    or exists (
      select 1 from incident_responders ir2 join notifications n on n.alert_id = ir2.alert_id
      where ir2.incident_id = ${incidents.id} and n.user_id = ${uid}
    ))`;
}

/** Finds an incident by uuid, "INC-42" or "42". */
export async function findIncident(ctx: Ctx, ref: string): Promise<IncidentRow | undefined> {
  const r = ref.trim();
  if (UUID_RE.test(r)) {
    const [row] = await ctx.db.select().from(incidents).where(eq(incidents.id, r));
    return row;
  }
  const n = parseIncidentNumber(r);
  if (n === null) return undefined;
  const [row] = await ctx.db.select().from(incidents).where(eq(incidents.number, n));
  return row;
}

export async function canView(ctx: Ctx, row: IncidentRow, viewer: Viewer): Promise<boolean> {
  if (!row.private || isAdmin(viewer)) return true;
  const [hit] = await ctx.db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(eq(incidents.id, row.id), visibilityCond(viewer)));
  return Boolean(hit);
}

/** Loads an incident the viewer may see; anything else is a 404 (private incidents don't leak). */
export async function loadVisible(ctx: Ctx, ref: string, viewer: Viewer): Promise<IncidentRow> {
  const row = await findIncident(ctx, ref);
  if (!row || !(await canView(ctx, row, viewer))) throw notFound('Incident');
  return row;
}

// ------------------------------------------------------------------ serializers

async function updatesFor(ctx: Ctx, ids: string[]): Promise<Map<string, IncidentUpdate[]>> {
  const map = new Map<string, IncidentUpdate[]>();
  if (!ids.length) return map;
  const list = await ctx.db
    .select({ u: incidentUpdates, author: users.name })
    .from(incidentUpdates)
    .leftJoin(users, eq(users.id, incidentUpdates.createdBy))
    .where(inArray(incidentUpdates.incidentId, ids))
    .orderBy(desc(incidentUpdates.createdAt));
  for (const { u, author } of list) {
    let arr = map.get(u.incidentId);
    if (!arr) map.set(u.incidentId, (arr = []));
    arr.push({ id: u.id, status: u.status as IncidentStatus, message: u.message, createdAt: u.createdAt.toISOString(), author: author ?? null });
  }
  return map;
}

/** List items (with public updates and their authors), in the order given. */
export async function serializeList(ctx: Ctx, rows: IncidentRow[]): Promise<IncidentListItem[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const updates = await updatesFor(ctx, ids);
  const alertCounts = await ctx.db
    .select({ id: incidentAlerts.incidentId, n: sql<number>`count(*)::int` })
    .from(incidentAlerts)
    .where(inArray(incidentAlerts.incidentId, ids))
    .groupBy(incidentAlerts.incidentId);
  const taskCounts = await ctx.db
    .select({ id: incidentTasks.incidentId, n: sql<number>`count(*)::int` })
    .from(incidentTasks)
    .where(and(inArray(incidentTasks.incidentId, ids), eq(incidentTasks.done, false)))
    .groupBy(incidentTasks.incidentId);
  const refs = await userRefs(
    ctx.db,
    rows.map((r) => r.commanderId),
  );
  const ac = new Map(alertCounts.map((r) => [r.id, Number(r.n)]));
  const tc = new Map(taskCounts.map((r) => [r.id, Number(r.n)]));
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    key: keyOf(r),
    title: r.title,
    severity: r.severity as IncidentSeverity,
    state: stateOf(r),
    status: r.status as IncidentStatus,
    private: r.private,
    customerImpact: r.customerImpact,
    commander: r.commanderId ? (refs.get(r.commanderId) ?? null) : null,
    serviceIds: r.serviceIds,
    tags: r.tags,
    statusPageId: r.statusPageId,
    impact: r.impact as IncidentImpact,
    componentIds: r.componentIds,
    alertId: r.alertId,
    createdBy: r.createdBy,
    declaredAt: r.createdAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    detectedAt: iso(r.detectedAt),
    acknowledgedAt: iso(r.acknowledgedAt),
    stabilizedAt: iso(r.stabilizedAt),
    resolvedAt: iso(r.resolvedAt),
    alertCount: ac.get(r.id) ?? 0,
    openTasks: tc.get(r.id) ?? 0,
    updates: updates.get(r.id) ?? [],
  }));
}

export async function serializeDetail(ctx: Ctx, row: IncidentRow): Promise<IncidentDetail> {
  const [item] = await serializeList(ctx, [row]);
  const refs = await userRefs(ctx.db, [row.createdBy, ...Object.values(row.roles)]);
  const roles: Record<string, UserRef> = {};
  for (const [key, uid] of Object.entries(row.roles)) {
    const u = refs.get(uid);
    if (u) roles[key] = u;
  }
  const svc = row.serviceIds.length
    ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, row.serviceIds))
    : [];
  const svcName = new Map(svc.map((s) => [s.id, s.name]));
  const linkedAlerts = await ctx.db
    .select({ link: incidentAlerts, alert: alerts, serviceName: services.name })
    .from(incidentAlerts)
    .innerJoin(alerts, eq(alerts.id, incidentAlerts.alertId))
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .where(eq(incidentAlerts.incidentId, row.id))
    .orderBy(asc(incidentAlerts.linkedAt), asc(incidentAlerts.alertId));
  const linkedMonitors = await ctx.db
    .select({ link: incidentMonitors, id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status })
    .from(incidentMonitors)
    .innerJoin(monitors, eq(monitors.id, incidentMonitors.monitorId))
    .where(eq(incidentMonitors.incidentId, row.id))
    .orderBy(asc(incidentMonitors.linkedAt), asc(monitors.name));
  const linkers = await userRefs(ctx.db, [...linkedAlerts.map((l) => l.link.linkedBy), ...linkedMonitors.map((l) => l.link.linkedBy)]);
  const [page] = row.statusPageId
    ? await ctx.db.select({ id: statusPages.id, title: statusPages.title, slug: statusPages.slug }).from(statusPages).where(eq(statusPages.id, row.statusPageId))
    : [];
  const [pm] = await ctx.db
    .select({ status: incidentPostmortems.status, updatedAt: incidentPostmortems.updatedAt })
    .from(incidentPostmortems)
    .where(eq(incidentPostmortems.incidentId, row.id));
  const [tasks] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(incidentTasks).where(eq(incidentTasks.incidentId, row.id));
  const [responders] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(incidentResponders)
    .where(eq(incidentResponders.incidentId, row.id));
  const links = await ctx.db
    .select({ id: incidentTimeline.id, body: incidentTimeline.body, meta: incidentTimeline.meta })
    .from(incidentTimeline)
    .where(and(eq(incidentTimeline.incidentId, row.id), eq(incidentTimeline.type, 'link')))
    .orderBy(asc(incidentTimeline.createdAt), asc(incidentTimeline.seq));
  return {
    ...item!,
    publicTitle: row.publicTitle,
    summary: row.summary,
    rootCause: row.rootCause,
    impactScope: row.impactScope,
    impactStartedAt: iso(row.impactStartedAt),
    impactEndedAt: iso(row.impactEndedAt),
    roles,
    declaredBy: row.createdBy ? (refs.get(row.createdBy) ?? null) : null,
    services: row.serviceIds.filter((id) => svcName.has(id)).map((id) => ({ id, name: svcName.get(id)! })),
    alerts: linkedAlerts.map(({ link, alert, serviceName }) => ({
      id: alert.id,
      summary: alert.summary,
      status: alert.status as 'triggered' | 'acknowledged' | 'resolved',
      severity: alert.severity,
      serviceId: alert.serviceId,
      serviceName: serviceName ?? 'Deleted service',
      createdAt: alert.createdAt.toISOString(),
      acknowledgedAt: iso(alert.acknowledgedAt),
      resolvedAt: iso(alert.resolvedAt),
      linkedAt: link.linkedAt.toISOString(),
      linkedBy: link.linkedBy ? (linkers.get(link.linkedBy) ?? null) : null,
    })),
    monitors: linkedMonitors.map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      status: m.status,
      linkedAt: m.link.linkedAt.toISOString(),
      linkedBy: m.link.linkedBy ? (linkers.get(m.link.linkedBy) ?? null) : null,
    })),
    statusPage: page ? { ...page, url: `${ctx.config.baseUrl}/status/${page.slug}` } : null,
    postmortem: pm ? { status: pm.status as 'draft' | 'in_review' | 'published', updatedAt: pm.updatedAt.toISOString() } : null,
    taskCount: Number(tasks?.n ?? 0),
    responderCount: Number(responders?.n ?? 0),
    links: links.map((l) => ({
      id: l.id,
      url: String(l.meta.url ?? ''),
      title: String(l.meta.title ?? l.body),
      kind: (l.meta.kind as LinkKind | undefined) ?? 'other',
    })),
  };
}

/** What a public status page shows of its incidents: no internal fields, the public title, no authors. */
export async function publicIncidents(ctx: Ctx, rows: IncidentRow[]) {
  const updates = await updatesFor(
    ctx,
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.publicTitle?.trim() || r.title,
    status: r.status as IncidentStatus,
    impact: r.impact as IncidentImpact,
    componentIds: r.componentIds,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    resolvedAt: iso(r.resolvedAt),
    updates: (updates.get(r.id) ?? []).map((u) => ({ id: u.id, status: u.status, message: u.message, createdAt: u.createdAt })),
  }));
}

export async function serializeTimeline(ctx: Ctx, list: Array<typeof incidentTimeline.$inferSelect>): Promise<IncidentTimelineEntry[]> {
  const refs = await userRefs(
    ctx.db,
    list.map((e) => e.authorId),
  );
  return list.map((e) => ({
    id: e.id,
    incidentId: e.incidentId,
    type: e.type as TimelineType,
    body: e.body,
    meta: e.meta,
    system: e.system,
    starred: e.starred,
    author: e.authorId ? (refs.get(e.authorId) ?? null) : null,
    at: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
  }));
}

/** Timeline in chronological order (entries written in the same millisecond keep their insertion order). */
export async function loadTimeline(ctx: Ctx, incidentId: string, types?: TimelineType[], starredOnly = false) {
  await syncAlertLogs(ctx, incidentId);
  const conds = [eq(incidentTimeline.incidentId, incidentId)];
  if (types?.length) conds.push(inArray(incidentTimeline.type, types));
  if (starredOnly) conds.push(eq(incidentTimeline.starred, true));
  const list = await ctx.db
    .select()
    .from(incidentTimeline)
    .where(and(...conds))
    .orderBy(asc(incidentTimeline.createdAt), asc(incidentTimeline.seq));
  return serializeTimeline(ctx, list);
}

export async function serializeTasks(ctx: Ctx, list: Array<typeof incidentTasks.$inferSelect>): Promise<IncidentTask[]> {
  const refs = await userRefs(ctx.db, [...list.map((t) => t.assigneeId), ...list.map((t) => t.doneBy), ...list.map((t) => t.createdBy)]);
  const ref = (id: string | null) => (id ? (refs.get(id) ?? null) : null);
  return list.map((t) => ({
    id: t.id,
    incidentId: t.incidentId,
    title: t.title,
    description: t.description,
    followUp: t.followUp,
    assignee: ref(t.assigneeId),
    dueAt: iso(t.dueAt),
    done: t.done,
    doneAt: iso(t.doneAt),
    doneBy: ref(t.doneBy),
    createdBy: ref(t.createdBy),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  }));
}

// ------------------------------------------------------------------ validation

export async function assertServices(ctx: Ctx, ids: string[]): Promise<void> {
  const ids_ = unique(ids);
  if (!ids_.length) return;
  const found = await ctx.db.select({ id: services.id }).from(services).where(inArray(services.id, ids_));
  if (found.length !== ids_.length) throw badRequest('Service not found');
}

export async function assertUsers(ctx: Ctx, ids: Array<string | null | undefined>): Promise<void> {
  const ids_ = unique(ids.filter((x): x is string => Boolean(x)));
  if (!ids_.length) return;
  const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, ids_));
  if (found.length !== ids_.length) throw badRequest('User not found');
}

/** Validates a status-page publication and returns the de-duplicated component ids. */
async function checkPublication(ctx: Ctx, statusPageId: string | null, componentIds: string[]): Promise<string[]> {
  const ids = unique(componentIds);
  if (!statusPageId) {
    if (ids.length) throw badRequest('componentIds need a statusPageId');
    return [];
  }
  const [page] = await ctx.db.select().from(statusPages).where(eq(statusPages.id, statusPageId));
  if (!page) throw notFound('Status page');
  const known = new Set(page.components.map((c) => c.id));
  if (ids.some((id) => !known.has(id))) throw badRequest('Unknown component for this status page');
  return ids;
}

// ------------------------------------------------------------------ declare

export interface DeclareInput {
  /** Defaults to the summary of the first linked alert, or the state of the first linked monitor. */
  title?: string;
  /** Defaults from the severity of the first linked alert, otherwise unknown. */
  severity?: IncidentSeverity;
  /** Internal state; defaults from `status` (legacy callers) or active. */
  state?: IncidentState;
  /** Public status; defaults to investigating. */
  status?: IncidentStatus;
  summary?: string;
  customerImpact?: boolean;
  impactScope?: string;
  impactStartedAt?: Date | null;
  /** Defaults to the services of the linked alerts and monitors. */
  serviceIds?: string[];
  tags?: string[];
  /** Defaults to the declaring user; null leaves it unassigned. */
  commanderId?: string | null;
  roles?: Record<string, string>;
  /** Defaults to the first signal of the linked alerts and monitors, or the declaration time. */
  detectedAt?: Date | null;
  private?: boolean;
  statusPageId?: string | null;
  publicTitle?: string | null;
  impact?: IncidentImpact;
  componentIds?: string[];
  /** First status update. Published incidents get a default one when omitted. */
  message?: string | null;
  alertIds?: number[];
  monitorIds?: string[];
  page?: { policyIds?: string[]; userIds?: string[]; message?: string };
  notifyChannelIds?: string[];
}

const SIGNAL_STATUSES = new Set(['down', 'degraded']);

export async function declareIncident(ctx: Ctx, input: DeclareInput, actor: IncidentActor): Promise<IncidentRow> {
  const now = new Date();
  const alertIds = unique(input.alertIds ?? []);
  const monitorIds = unique(input.monitorIds ?? []);
  const roles = input.roles ?? {};
  const commanderId = input.commanderId === undefined ? actor.userId : input.commanderId;
  const policyIds = unique(input.page?.policyIds ?? []);
  const pageUserIds = unique(input.page?.userIds ?? []);
  if (input.private && input.statusPageId) throw badRequest("Private incidents can't be published to a status page");
  const componentIds = await checkPublication(ctx, input.statusPageId ?? null, input.componentIds ?? []);
  await assertUsers(ctx, [commanderId, ...Object.values(roles), ...pageUserIds]);
  const known = new Set((await loadRoles(ctx.db)).map((r) => r.key));
  const badRole = Object.keys(roles).find((k) => !known.has(k));
  if (badRole) throw badRequest(`Unknown incident role "${badRole}"`);
  await assertPolicies(ctx, policyIds);
  await assertChannels(ctx, input.notifyChannelIds ?? []);
  const linkedAlerts = alertIds.length ? await ctx.db.select().from(alerts).where(inArray(alerts.id, alertIds)) : [];
  if (linkedAlerts.length !== alertIds.length) throw badRequest('Alert not found');
  const linkedMonitors = monitorIds.length ? await ctx.db.select().from(monitors).where(inArray(monitors.id, monitorIds)) : [];
  if (linkedMonitors.length !== monitorIds.length) throw badRequest('Monitor not found');
  const serviceIds = unique(
    input.serviceIds ?? [...linkedAlerts.map((a) => a.serviceId), ...linkedMonitors.flatMap((m) => (m.serviceId ? [m.serviceId] : []))],
  );
  await assertServices(ctx, serviceIds);
  const firstAlert = linkedAlerts.find((a) => a.id === alertIds[0]);
  const firstMonitor = linkedMonitors.find((m) => m.id === monitorIds[0]);
  const title =
    input.title?.trim() ||
    firstAlert?.summary.trim().slice(0, 300) ||
    (firstMonitor ? (SIGNAL_STATUSES.has(firstMonitor.status) ? `${firstMonitor.name} is ${firstMonitor.status}` : `Problem with ${firstMonitor.name}`) : '');
  if (!title) throw badRequest('Give the incident a title');

  if (input.detectedAt && input.detectedAt.getTime() > now.getTime()) throw badRequest('The detection time cannot be in the future');
  const signals = [
    ...linkedAlerts.map((a) => a.createdAt.getTime()),
    ...linkedMonitors.filter((m) => SIGNAL_STATUSES.has(m.status)).map((m) => m.statusChangedAt.getTime()),
  ];
  const detectedAt = input.detectedAt ?? new Date(Math.min(now.getTime(), ...signals));

  const base: Lifecycle = {
    state: 'active',
    status: 'investigating',
    resolvedAt: null,
    stabilizedAt: null,
    customerImpact: Boolean(input.customerImpact),
    impactEndedAt: null,
  };
  let life: Lifecycle = input.status ? { ...base, ...transitionStatus(base, input.status, now) } : base;
  if (input.state) life = { ...life, ...transitionState(life, input.state, now) };

  const [row] = await ctx.db
    .insert(incidents)
    .values({
      title,
      severity: input.severity ?? (firstAlert ? severityFromAlert(firstAlert.severity) : 'unknown'),
      state: life.state,
      status: life.status,
      resolvedAt: life.resolvedAt,
      stabilizedAt: life.stabilizedAt,
      summary: input.summary ?? '',
      customerImpact: life.customerImpact,
      impactScope: input.impactScope ?? '',
      impactStartedAt: life.customerImpact ? (input.impactStartedAt ?? detectedAt) : null,
      impactEndedAt: life.customerImpact ? life.impactEndedAt : null,
      serviceIds,
      tags: unique(input.tags ?? []),
      commanderId,
      roles,
      detectedAt,
      private: Boolean(input.private),
      statusPageId: input.statusPageId ?? null,
      publicTitle: input.publicTitle?.trim() || null,
      impact: input.impact ?? 'minor',
      componentIds,
      alertId: alertIds[0] ?? null,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const inc = row!;

  for (const a of linkedAlerts) {
    await ctx.db.insert(incidentAlerts).values({ incidentId: inc.id, alertId: a.id, linkedBy: actor.userId, linkedAt: now }).onConflictDoNothing();
    await addTimeline(ctx.db, inc.id, {
      type: 'alert',
      key: `alert:${a.id}:triggered`,
      body: `Alert #${a.id} triggered: ${a.summary}`,
      at: a.createdAt,
      meta: { alertId: a.id, event: 'triggered' },
    });
  }
  for (const m of linkedMonitors) {
    await ctx.db.insert(incidentMonitors).values({ incidentId: inc.id, monitorId: m.id, linkedBy: actor.userId, linkedAt: now }).onConflictDoNothing();
    if (SIGNAL_STATUSES.has(m.status)) {
      await addTimeline(ctx.db, inc.id, {
        type: 'monitor',
        key: `monitor:${m.id}:${m.statusChangedAt.getTime()}`,
        body: `Monitor "${m.name}" is ${m.status}`,
        at: m.statusChangedAt,
        meta: { monitorId: m.id, status: m.status },
      });
    }
  }
  const source = linkedAlerts.length === 1 ? ` from alert #${linkedAlerts[0]!.id}` : linkedMonitors.length === 1 && !linkedAlerts.length ? ` from monitor "${linkedMonitors[0]!.name}"` : '';
  await addTimeline(ctx.db, inc.id, {
    type: 'declared',
    key: 'declared',
    body: `${actor.name} declared the incident${source} (${sevLabel(inc.severity)}, ${STATE_META[life.state].label})`,
    at: now,
    authorId: actor.userId,
    meta: {
      severity: inc.severity,
      state: life.state,
      alertIds,
      monitorIds,
      // Channels told about the declaration also hear about later state and severity changes.
      ...(life.state !== 'resolved' && input.notifyChannelIds?.length ? { channelIds: unique(input.notifyChannelIds) } : {}),
    },
  });

  const message = input.message?.trim() || (inc.statusPageId ? DEFAULT_PUBLIC_MESSAGES[life.status] : '');
  if (message) await insertUpdate(ctx, inc, life.status, message, actor, now);

  emitIncident(ctx, inc);
  if (linkedAlerts.length) await syncAlertLogs(ctx, inc.id);
  if (life.state !== 'resolved') {
    await runDeclareHooks(ctx, inc);
    await applyRules(ctx, inc);
    const pageMessage = input.page?.message?.trim() || inc.summary;
    for (const policyId of policyIds) await pagePolicy(ctx, inc, policyId, pageMessage, actor);
    for (const userId of pageUserIds) await pageUser(ctx, inc, userId, pageMessage, actor);
    sendToChannels(ctx, inc, input.notifyChannelIds ?? [], () => incidentMessage(ctx, inc, 'declared', 'triggered'), `declared by ${actor.name}`);
  }
  const [fresh] = await ctx.db.select().from(incidents).where(eq(incidents.id, inc.id));
  return fresh ?? inc;
}

async function insertUpdate(ctx: Ctx, row: IncidentRow, status: IncidentStatus, message: string, actor: IncidentActor, at: Date) {
  const [u] = await ctx.db.insert(incidentUpdates).values({ incidentId: row.id, status, message, createdBy: actor.userId, createdAt: at }).returning();
  await addTimeline(ctx.db, row.id, {
    type: 'status_update',
    key: `update:${u!.id}`,
    body: `${actor.name} posted ${row.statusPageId ? 'a public update' : 'a status update'} (${STATUS_LABEL[status]}): ${message}`,
    at,
    authorId: actor.userId,
    meta: { updateId: u!.id, status, message, public: Boolean(row.statusPageId) },
  });
  return u!;
}

// ------------------------------------------------------------------ update

export interface UpdateInput {
  title?: string;
  publicTitle?: string | null;
  severity?: IncidentSeverity;
  state?: IncidentState;
  summary?: string;
  rootCause?: string;
  customerImpact?: boolean;
  impactScope?: string;
  impactStartedAt?: Date | null;
  impactEndedAt?: Date | null;
  serviceIds?: string[];
  tags?: string[];
  commanderId?: string | null;
  /** Role key → user id; null unassigns. Roles not mentioned are kept. */
  roles?: Record<string, string | null>;
  detectedAt?: Date | null;
  private?: boolean;
  statusPageId?: string | null;
  impact?: IncidentImpact;
  componentIds?: string[];
  /**
   * Public update to post with this change (published incidents). A state change that changes the
   * public status posts one anyway, with a default message when this is empty.
   */
  publicMessage?: string | null;
}

export interface UpdateResult {
  row: IncidentRow;
  /** Fields that changed (for the audit log). */
  changed: string[];
}

export async function updateIncident(ctx: Ctx, target: IncidentRow, input: UpdateInput, actor: IncidentActor): Promise<UpdateResult> {
  const done = await ctx.mutex.run(`incident:${target.id}`, async () => {
    const [cur] = await ctx.db.select().from(incidents).where(eq(incidents.id, target.id));
    if (!cur) throw notFound('Incident');
    const now = new Date();
    const who = actor.name;
    const set: Partial<typeof incidents.$inferInsert> = {};
    const notes: TimelineInput[] = [];
    const changed: string[] = [];
    const note = (field: string, type: TimelineType, body: string, meta: Record<string, unknown> = {}) => {
      if (!changed.includes(field)) changed.push(field);
      notes.push({ type, body, meta: { field, ...meta } });
    };

    if (input.title !== undefined && input.title !== cur.title) {
      set.title = input.title;
      note('title', 'field', `${who} renamed the incident to "${input.title}"`, { from: cur.title, to: input.title });
    }
    if (input.publicTitle !== undefined) {
      const v = input.publicTitle?.trim() || null;
      if (v !== cur.publicTitle) {
        set.publicTitle = v;
        note('publicTitle', 'field', v ? `${who} set the public title to "${v}"` : `${who} cleared the public title`);
      }
    }
    if (input.severity && input.severity !== cur.severity) {
      set.severity = input.severity;
      const up = SEVERITY_META[input.severity].rank < (SEVERITY_META[cur.severity as IncidentSeverity]?.rank ?? 99);
      note('severity', 'severity', `${who} ${up ? 'raised' : 'lowered'} the severity from ${sevLabel(cur.severity)} to ${sevLabel(input.severity)}`, {
        from: cur.severity,
        to: input.severity,
      });
    }
    for (const [field, label] of [
      ['summary', 'summary'],
      ['rootCause', 'root cause'],
      ['impactScope', 'customer impact description'],
    ] as const) {
      const v = input[field];
      if (v !== undefined && v !== cur[field]) {
        set[field] = v;
        note(field, 'field', `${who} updated the ${label}`);
      }
    }
    if (input.serviceIds) {
      const next = unique(input.serviceIds);
      if (!sameSet(next, cur.serviceIds)) {
        await assertServices(ctx, next);
        set.serviceIds = next;
        const names = next.length ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, next)) : [];
        note('serviceIds', 'field', next.length ? `${who} set the services to ${names.map((s) => s.name).join(', ')}` : `${who} removed all services`, {
          serviceIds: next,
        });
      }
    }
    if (input.tags) {
      const next = unique(input.tags);
      if (!sameSet(next, cur.tags)) {
        set.tags = next;
        const diff = [...next.filter((t) => !cur.tags.includes(t)).map((t) => `+${t}`), ...cur.tags.filter((t) => !next.includes(t)).map((t) => `-${t}`)];
        note('tags', 'field', `${who} updated the tags (${diff.join(', ')})`, { tags: next });
      }
    }
    if (input.commanderId !== undefined && input.commanderId !== cur.commanderId) {
      await assertUsers(ctx, [input.commanderId]);
      set.commanderId = input.commanderId;
      const name = await userName(ctx.db, input.commanderId);
      note('commanderId', 'role', input.commanderId ? `${who} made ${name} the incident commander` : `${who} unassigned the incident commander`, {
        role: 'commander',
        userId: input.commanderId,
      });
    }
    if (input.roles) {
      const defs = new Map((await loadRoles(ctx.db)).map((r) => [r.key, r]));
      const next: Record<string, string> = { ...cur.roles };
      for (const [key, uid] of Object.entries(input.roles)) {
        const def = defs.get(key);
        if (!def && !(key in cur.roles)) throw badRequest(`Unknown incident role "${key}"`);
        const roleName = def?.name ?? key;
        if (uid) {
          if (next[key] === uid) continue;
          await assertUsers(ctx, [uid]);
          next[key] = uid;
          note('roles', 'role', `${who} assigned ${await userName(ctx.db, uid)} as ${roleName}`, { role: key, userId: uid });
        } else if (key in next) {
          delete next[key];
          note('roles', 'role', `${who} unassigned the ${roleName}`, { role: key, userId: null });
        }
      }
      if (changed.includes('roles')) set.roles = next;
    }
    if (input.detectedAt !== undefined && !sameTime(input.detectedAt, cur.detectedAt)) {
      if (input.detectedAt && input.detectedAt.getTime() > now.getTime()) throw badRequest('The detection time cannot be in the future');
      set.detectedAt = input.detectedAt;
      note('detectedAt', 'field', input.detectedAt ? `${who} set the detection time to ${utcLabel(input.detectedAt)}` : `${who} cleared the detection time`);
    }

    let life = lifecycleOf(cur);
    if (input.customerImpact !== undefined && input.customerImpact !== cur.customerImpact) {
      set.customerImpact = input.customerImpact;
      if (input.customerImpact) {
        set.impactStartedAt = input.impactStartedAt ?? cur.impactStartedAt ?? cur.detectedAt ?? cur.createdAt;
        set.impactEndedAt = input.impactEndedAt !== undefined ? input.impactEndedAt : life.state === 'resolved' ? cur.resolvedAt : null;
      } else {
        set.impactStartedAt = null;
        set.impactEndedAt = null;
      }
      life = { ...life, customerImpact: input.customerImpact, impactEndedAt: set.impactEndedAt ?? null };
      note(
        'customerImpact',
        'field',
        input.customerImpact ? `${who} marked the incident as customer-impacting` : `${who} marked the incident as not customer-impacting`,
        { to: input.customerImpact },
      );
    } else if (cur.customerImpact) {
      if (input.impactStartedAt !== undefined && !sameTime(input.impactStartedAt, cur.impactStartedAt)) set.impactStartedAt = input.impactStartedAt;
      if (input.impactEndedAt !== undefined && !sameTime(input.impactEndedAt, cur.impactEndedAt)) {
        set.impactEndedAt = input.impactEndedAt;
        life = { ...life, impactEndedAt: input.impactEndedAt };
      }
      if ('impactStartedAt' in set || 'impactEndedAt' in set) note('impactWindow', 'field', `${who} updated the customer impact window`);
    }
    const impactStart = set.impactStartedAt !== undefined ? set.impactStartedAt : cur.impactStartedAt;
    const impactEnd = set.impactEndedAt !== undefined ? set.impactEndedAt : cur.impactEndedAt;
    if (impactStart && impactEnd && impactEnd < impactStart) throw badRequest('The customer impact cannot end before it starts');

    const prevState = stateOf(cur);
    if (input.state && input.state !== prevState) {
      const t = transitionState(life, input.state, now);
      Object.assign(set, t);
      life = { ...life, ...t };
      note('state', 'state', `${who} changed the state from ${STATE_META[prevState].label} to ${STATE_META[input.state].label}`, {
        from: prevState,
        to: input.state,
      });
    }

    const nextPrivate = input.private ?? cur.private;
    const nextPage = input.statusPageId !== undefined ? input.statusPageId : cur.statusPageId;
    if (nextPrivate && nextPage) throw badRequest("Private incidents can't be published to a status page");
    if (input.private !== undefined && input.private !== cur.private) {
      set.private = input.private;
      note('private', 'field', input.private ? `${who} made the incident private` : `${who} made the incident visible to everyone`);
    }
    const pageChanged = (nextPage ?? null) !== (cur.statusPageId ?? null);
    if (pageChanged || input.componentIds !== undefined) {
      const comps = await checkPublication(ctx, nextPage, input.componentIds ?? (pageChanged ? [] : cur.componentIds));
      if (pageChanged) {
        set.statusPageId = nextPage;
        const [page] = nextPage ? await ctx.db.select({ title: statusPages.title }).from(statusPages).where(eq(statusPages.id, nextPage)) : [];
        note(
          'statusPageId',
          'field',
          nextPage ? `${who} published the incident on the status page "${page?.title ?? 'unknown'}"` : `${who} removed the incident from its status page`,
          { statusPageId: nextPage },
        );
      }
      if (!sameSet(comps, cur.componentIds)) {
        set.componentIds = comps;
        if (!pageChanged) note('componentIds', 'field', `${who} updated the affected status page components`, { componentIds: comps });
      }
    }
    if (input.impact && input.impact !== cur.impact) {
      set.impact = input.impact;
      note('impact', 'field', `${who} set the public impact to ${input.impact}`, { to: input.impact });
    }

    const publicMessage = input.publicMessage?.trim() || '';
    if (!Object.keys(set).length && !publicMessage) return { row: cur, changed, prevState, prevSeverity: cur.severity };
    set.updatedAt = now;
    const [row] = await ctx.db.update(incidents).set(set).where(eq(incidents.id, cur.id)).returning();
    const next = row!;
    for (const n of notes) await addTimeline(ctx.db, next.id, { ...n, authorId: actor.userId, at: now });

    if (next.statusPageId) {
      const statusChanged = next.status !== cur.status;
      const [hasUpdate] = pageChanged ? await ctx.db.select({ id: incidentUpdates.id }).from(incidentUpdates).where(eq(incidentUpdates.incidentId, next.id)).limit(1) : [true];
      if (statusChanged || publicMessage || !hasUpdate) {
        await insertUpdate(ctx, next, next.status as IncidentStatus, publicMessage || DEFAULT_PUBLIC_MESSAGES[next.status as IncidentStatus], actor, now);
        if (publicMessage) changed.push('publicMessage');
      }
    } else if (publicMessage) {
      await insertUpdate(ctx, next, next.status as IncidentStatus, publicMessage, actor, now);
      changed.push('publicMessage');
    }
    emitIncident(ctx, next);
    return { row: next, changed, prevState, prevSeverity: cur.severity };
  });

  const { row, changed, prevState, prevSeverity } = done;
  await afterChange(ctx, row, prevState, prevSeverity, actor);
  if (row.state !== 'resolved' && changed.some((f) => ['severity', 'serviceIds', 'tags', 'private', 'state'].includes(f))) {
    await applyRules(ctx, row, changed.includes('severity') ? `is now ${sevLabel(row.severity)}` : 'was updated');
  }
  return { row, changed };
}

/** Follow-up work after the state or severity changed: close pages on resolve, tell the incident's channels. */
async function afterChange(ctx: Ctx, row: IncidentRow, prevState: IncidentState, prevSeverity: string, actor: IncidentActor): Promise<void> {
  const state = stateOf(row);
  const parts: string[] = [];
  let headline = '';
  if (state !== prevState) {
    if (state === 'resolved') {
      headline = 'resolved';
      await releaseAll(ctx, row.id, actor);
    } else if (prevState === 'resolved') {
      headline = 'reopened';
    } else {
      headline = state === 'stable' ? 'is stable' : 'is active again';
    }
    parts.push(`${actor.name} changed the state from ${STATE_META[prevState].label} to ${STATE_META[state].label}.`);
  }
  if (row.severity !== prevSeverity) {
    const up = (SEVERITY_META[row.severity as IncidentSeverity]?.rank ?? 99) < (SEVERITY_META[prevSeverity as IncidentSeverity]?.rank ?? 99);
    headline ||= `${up ? 'escalated' : 'downgraded'} to ${sevLabel(row.severity)}`;
    parts.push(`${actor.name} changed the severity from ${sevLabel(prevSeverity)} to ${sevLabel(row.severity)}.`);
  }
  if (parts.length) await notifyIncidentChannels(ctx, row, headline, parts.join(' '));
}

/** Posts a status update (public when the incident is on a status page) and applies its lifecycle effect. */
export async function postStatusUpdate(
  ctx: Ctx,
  target: IncidentRow,
  input: { status: IncidentStatus; message: string },
  actor: IncidentActor,
): Promise<IncidentRow> {
  const { row, prevState, prevSeverity } = await ctx.mutex.run(`incident:${target.id}`, async () => {
    const [cur] = await ctx.db.select().from(incidents).where(eq(incidents.id, target.id));
    if (!cur) throw notFound('Incident');
    const now = new Date();
    const prev = stateOf(cur);
    const t = transitionStatus(lifecycleOf(cur), input.status, now);
    const [updated] = await ctx.db
      .update(incidents)
      .set({ ...t, updatedAt: now })
      .where(eq(incidents.id, cur.id))
      .returning();
    const next = updated!;
    await insertUpdate(ctx, next, input.status, input.message, actor, now);
    const state = stateOf(next);
    if (state !== prev) {
      await addTimeline(ctx.db, next.id, {
        type: 'state',
        body: `${actor.name}'s ${STATUS_LABEL[input.status].toLowerCase()} update changed the state from ${STATE_META[prev].label} to ${STATE_META[state].label}`,
        meta: { field: 'state', from: prev, to: state },
        authorId: actor.userId,
        at: now,
      });
    }
    emitIncident(ctx, next);
    return { row: next, prevState: prev, prevSeverity: cur.severity };
  });
  await afterChange(ctx, row, prevState, prevSeverity, actor);
  return row;
}

// ------------------------------------------------------------------ linking

/** Marks an incident as changed (last activity) and tells listeners. */
export async function touchIncident(ctx: Ctx, id: string): Promise<void> {
  const [row] = await ctx.db.update(incidents).set({ updatedAt: new Date() }).where(eq(incidents.id, id)).returning({ id: incidents.id, status: incidents.status });
  if (row) emitIncident(ctx, row);
}

/** Links an alert. Returns false when it was already linked. */
export async function linkAlert(ctx: Ctx, row: IncidentRow, alertId: number, actor: IncidentActor): Promise<boolean> {
  const [a] = await ctx.db.select().from(alerts).where(eq(alerts.id, alertId));
  if (!a) throw badRequest('Alert not found');
  const inserted = await ctx.db
    .insert(incidentAlerts)
    .values({ incidentId: row.id, alertId: a.id, linkedBy: actor.userId })
    .onConflictDoNothing()
    .returning({ alertId: incidentAlerts.alertId });
  if (!inserted.length) return false;
  await addTimeline(ctx.db, row.id, {
    type: 'alert',
    key: `alert:${a.id}:triggered`,
    body: `Alert #${a.id} triggered: ${a.summary}`,
    at: a.createdAt,
    meta: { alertId: a.id, event: 'triggered' },
  });
  await addTimeline(ctx.db, row.id, {
    type: 'alert_linked',
    body: `${actor.name} linked alert #${a.id}: ${a.summary}`,
    authorId: actor.userId,
    meta: { alertId: a.id },
  });
  await syncAlertLogs(ctx, row.id);
  await touchIncident(ctx, row.id);
  return true;
}

export async function unlinkAlert(ctx: Ctx, row: IncidentRow, alertId: number, actor: IncidentActor): Promise<boolean> {
  const removed = await ctx.db
    .delete(incidentAlerts)
    .where(and(eq(incidentAlerts.incidentId, row.id), eq(incidentAlerts.alertId, alertId)))
    .returning({ alertId: incidentAlerts.alertId });
  if (row.alertId === alertId) await ctx.db.update(incidents).set({ alertId: null }).where(eq(incidents.id, row.id));
  if (!removed.length && row.alertId !== alertId) return false;
  await addTimeline(ctx.db, row.id, { type: 'alert_unlinked', body: `${actor.name} unlinked alert #${alertId}`, authorId: actor.userId, meta: { alertId } });
  await touchIncident(ctx, row.id);
  return true;
}

export async function linkMonitor(ctx: Ctx, row: IncidentRow, monitorId: string, actor: IncidentActor): Promise<boolean> {
  const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, monitorId));
  if (!m) throw badRequest('Monitor not found');
  const inserted = await ctx.db
    .insert(incidentMonitors)
    .values({ incidentId: row.id, monitorId: m.id, linkedBy: actor.userId })
    .onConflictDoNothing()
    .returning({ monitorId: incidentMonitors.monitorId });
  if (!inserted.length) return false;
  await addTimeline(ctx.db, row.id, {
    type: 'monitor_linked',
    body: `${actor.name} linked monitor "${m.name}" (${m.status})`,
    authorId: actor.userId,
    meta: { monitorId: m.id, status: m.status },
  });
  await touchIncident(ctx, row.id);
  return true;
}

export async function unlinkMonitor(ctx: Ctx, row: IncidentRow, monitorId: string, actor: IncidentActor): Promise<boolean> {
  const removed = await ctx.db
    .delete(incidentMonitors)
    .where(and(eq(incidentMonitors.incidentId, row.id), eq(incidentMonitors.monitorId, monitorId)))
    .returning({ monitorId: incidentMonitors.monitorId });
  if (!removed.length) return false;
  const [m] = await ctx.db.select({ name: monitors.name }).from(monitors).where(eq(monitors.id, monitorId));
  await addTimeline(ctx.db, row.id, {
    type: 'monitor_unlinked',
    body: `${actor.name} unlinked monitor "${m?.name ?? monitorId}"`,
    authorId: actor.userId,
    meta: { monitorId },
  });
  await touchIncident(ctx, row.id);
  return true;
}

// ------------------------------------------------------------------ bus sync

async function onAlertEvent(ctx: Ctx, alertId: number): Promise<void> {
  const linked = await ctx.db.select({ id: incidentAlerts.incidentId }).from(incidentAlerts).where(eq(incidentAlerts.alertId, alertId));
  const paged = await ctx.db.select({ id: incidentResponders.incidentId }).from(incidentResponders).where(eq(incidentResponders.alertId, alertId));
  for (const id of unique([...linked, ...paged].map((r) => r.id))) {
    const res = await syncAlertLogs(ctx, id);
    if (res.added || res.acknowledged) await touchIncident(ctx, id);
  }
}

async function onMonitorEvent(ctx: Ctx, e: { monitorId: string; status: string; previous: string; message: string; at: string }): Promise<void> {
  const open = await ctx.db
    .select({ id: incidents.id, name: monitors.name })
    .from(incidentMonitors)
    .innerJoin(incidents, eq(incidents.id, incidentMonitors.incidentId))
    .innerJoin(monitors, eq(monitors.id, incidentMonitors.monitorId))
    .where(and(eq(incidentMonitors.monitorId, e.monitorId), isNull(incidents.resolvedAt)));
  const at = new Date(e.at);
  for (const o of open) {
    const id = await addTimeline(ctx.db, o.id, {
      type: 'monitor',
      key: `monitor:${e.monitorId}:${at.getTime()}`,
      body: `Monitor "${o.name}" changed from ${e.previous} to ${e.status}${e.message ? `: ${e.message}` : ''}`,
      at,
      meta: { monitorId: e.monitorId, status: e.status, previous: e.previous },
    });
    if (id) await touchIncident(ctx, o.id);
  }
}

/** Mirrors alert and monitor activity into the timelines of related incidents. Returns the unsubscribe function. */
export function startIncidentSync(ctx: Ctx): () => void {
  return ctx.bus.subscribe((e) => {
    if (e.type === 'alert') track(ctx, 'alert sync', () => onAlertEvent(ctx, e.alertId));
    else if (e.type === 'monitor') track(ctx, 'monitor sync', () => onMonitorEvent(ctx, e));
  });
}

/**
 * Brings incidents created before incident management up to date (state, linked alert, timeline
 * entries for the declaration and existing status updates). Runs at startup; only touches rows whose
 * state is still null, so it does nothing once done.
 */
export async function backfillIncidents(ctx: Ctx): Promise<number> {
  const legacy = await ctx.db.select().from(incidents).where(isNull(incidents.state));
  for (const row of legacy) {
    const state = stateFromStatus(row.status);
    let detectedAt = row.createdAt;
    if (row.alertId) {
      const [a] = await ctx.db.select({ createdAt: alerts.createdAt }).from(alerts).where(eq(alerts.id, row.alertId));
      if (a) {
        if (a.createdAt < detectedAt) detectedAt = a.createdAt;
        await ctx.db.insert(incidentAlerts).values({ incidentId: row.id, alertId: row.alertId, linkedBy: row.createdBy, linkedAt: row.createdAt }).onConflictDoNothing();
      }
    }
    const by = await userName(ctx.db, row.createdBy);
    await addTimeline(ctx.db, row.id, {
      type: 'declared',
      key: 'legacy:declared',
      body: `${by ?? 'Someone'} declared the incident`,
      at: row.createdAt,
      authorId: row.createdBy,
    });
    const ups = await ctx.db
      .select({ u: incidentUpdates, author: users.name })
      .from(incidentUpdates)
      .leftJoin(users, eq(users.id, incidentUpdates.createdBy))
      .where(eq(incidentUpdates.incidentId, row.id))
      .orderBy(asc(incidentUpdates.createdAt));
    for (const { u, author } of ups) {
      await addTimeline(ctx.db, row.id, {
        type: 'status_update',
        key: `update:${u.id}`,
        body: `${author ?? 'Someone'} posted ${row.statusPageId ? 'a public update' : 'a status update'} (${STATUS_LABEL[u.status as IncidentStatus] ?? u.status}): ${u.message}`,
        at: u.createdAt,
        authorId: u.createdBy,
        meta: { updateId: u.id, status: u.status, message: u.message, public: Boolean(row.statusPageId) },
      });
    }
    const resolvedAt = state === 'resolved' ? (row.resolvedAt ?? row.updatedAt) : null;
    await ctx.db
      .update(incidents)
      .set({
        state,
        resolvedAt,
        detectedAt: row.detectedAt ?? detectedAt,
        stabilizedAt: row.stabilizedAt ?? (state === 'active' ? null : (resolvedAt ?? row.updatedAt)),
      })
      .where(and(eq(incidents.id, row.id), isNull(incidents.state)));
  }
  return legacy.length;
}

// ------------------------------------------------------------------ list queries

export interface IncidentFilters {
  states?: IncidentState[];
  severities?: IncidentSeverity[];
  serviceId?: string;
  commanderId?: string;
  q?: string;
  from?: Date;
  to?: Date;
  statusPageId?: string;
  alertId?: number;
  monitorId?: string;
  /** `key:value` (exact), `key` or `key:*` (any value). */
  tag?: string;
  customerImpact?: boolean;
  /** Legacy filter: open (not resolved) or resolved. */
  status?: 'open' | 'resolved';
}

export const INCIDENT_SORTS = ['default', 'newest', 'oldest', 'severity', 'updated'] as const;
export type IncidentSort = (typeof INCIDENT_SORTS)[number];

const STATE_SQL = sql`coalesce(${incidents.state}, case ${incidents.status} when 'resolved' then 'resolved' when 'monitoring' then 'stable' else 'active' end)`;
const SEVERITY_RANK_SQL = sql`case ${incidents.severity} when 'SEV-1' then 1 when 'SEV-2' then 2 when 'SEV-3' then 3 when 'SEV-4' then 4 when 'SEV-5' then 5 else 6 end`;
const STATE_RANK_SQL = sql`case ${STATE_SQL} when 'active' then 0 when 'stable' then 1 else 2 end`;

function filterConds(f: IncidentFilters, omit?: 'state' | 'severity'): SQL[] {
  const c: SQL[] = [];
  if (omit !== 'state' && f.states?.length) {
    c.push(
      sql`${STATE_SQL} in (${sql.join(
        f.states.map((s) => sql`${s}`),
        sql`, `,
      )})`,
    );
  }
  if (omit !== 'severity' && f.severities?.length) c.push(inArray(incidents.severity, f.severities));
  if (f.serviceId) c.push(sql`${incidents.serviceIds} @> ${JSON.stringify([f.serviceId])}::jsonb`);
  if (f.commanderId) c.push(eq(incidents.commanderId, f.commanderId));
  const q = f.q?.trim();
  if (q) {
    const pattern = `%${escapeLike(q)}%`;
    const n = parseIncidentNumber(q);
    c.push(or(ilike(incidents.title, pattern), ilike(incidents.publicTitle, pattern), ...(n !== null ? [eq(incidents.number, n)] : []))!);
  }
  if (f.from) c.push(gte(incidents.createdAt, f.from));
  if (f.to) c.push(lte(incidents.createdAt, f.to));
  if (f.statusPageId) c.push(eq(incidents.statusPageId, f.statusPageId));
  if (f.alertId !== undefined) {
    c.push(sql`(${incidents.alertId} = ${f.alertId}
      or exists (select 1 from incident_alerts ia where ia.incident_id = ${incidents.id} and ia.alert_id = ${f.alertId})
      or exists (select 1 from incident_responders ir where ir.incident_id = ${incidents.id} and ir.alert_id = ${f.alertId}))`);
  }
  if (f.monitorId) c.push(sql`exists (select 1 from incident_monitors im where im.incident_id = ${incidents.id} and im.monitor_id = ${f.monitorId})`);
  if (f.tag) {
    const p = f.tag.trim().toLowerCase();
    const key = p.endsWith(':*') ? p.slice(0, -2) : p.includes(':') ? null : p;
    c.push(
      key === null
        ? sql`${incidents.tags} @> ${JSON.stringify([p])}::jsonb`
        : sql`exists (select 1 from jsonb_array_elements_text(${incidents.tags}) as t(v) where t.v = ${key} or t.v like ${`${escapeLike(key)}:%`})`,
    );
  }
  if (f.customerImpact !== undefined) c.push(eq(incidents.customerImpact, f.customerImpact));
  if (f.status === 'open') c.push(isNull(incidents.resolvedAt));
  if (f.status === 'resolved') c.push(eq(incidents.status, 'resolved'));
  return c;
}

function whereFor(viewer: Viewer, f: IncidentFilters, omit?: 'state' | 'severity'): SQL | undefined {
  const conds = filterConds(f, omit);
  const vis = visibilityCond(viewer);
  if (vis) conds.push(vis);
  return conds.length ? and(...conds) : undefined;
}

export async function listIncidents(
  ctx: Ctx,
  viewer: Viewer,
  f: IncidentFilters,
  opts: { sort?: IncidentSort; limit?: number; offset?: number } = {},
): Promise<IncidentRow[]> {
  const sort = opts.sort ?? 'default';
  const order =
    sort === 'newest'
      ? [desc(incidents.createdAt), desc(incidents.number)]
      : sort === 'oldest'
        ? [asc(incidents.createdAt), asc(incidents.number)]
        : sort === 'severity'
          ? [asc(SEVERITY_RANK_SQL), desc(incidents.createdAt), desc(incidents.number)]
          : sort === 'updated'
            ? [desc(incidents.updatedAt), desc(incidents.number)]
            : // Open incidents first (most severe first), then everything else newest first.
              [asc(STATE_RANK_SQL), asc(sql`case when ${STATE_SQL} = 'resolved' then 0 else ${SEVERITY_RANK_SQL} end`), desc(incidents.createdAt), desc(incidents.number)];
  return ctx.db
    .select()
    .from(incidents)
    .where(whereFor(viewer, f))
    .orderBy(...order)
    .limit(opts.limit ?? 50)
    .offset(opts.offset ?? 0);
}

/**
 * Counts for the list filters: `total` applies every filter, `byState` every filter but the state one
 * and `bySeverity` every filter but the severity one (so each filter shows what picking it would give).
 */
export async function countIncidents(ctx: Ctx, viewer: Viewer, f: IncidentFilters): Promise<IncidentCounts> {
  const [total] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(incidents).where(whereFor(viewer, f));
  const states = await ctx.db
    .select({ state: sql<string>`${STATE_SQL}`, n: sql<number>`count(*)::int` })
    .from(incidents)
    .where(whereFor(viewer, f, 'state'))
    .groupBy(sql`1`);
  const sevs = await ctx.db
    .select({ severity: incidents.severity, n: sql<number>`count(*)::int` })
    .from(incidents)
    .where(whereFor(viewer, f, 'severity'))
    .groupBy(incidents.severity);
  const byState = Object.fromEntries(INCIDENT_STATES.map((s) => [s, 0])) as Record<IncidentState, number>;
  for (const r of states) if (r.state in byState) byState[r.state as IncidentState] = Number(r.n);
  const bySeverity = Object.fromEntries(INCIDENT_SEVERITIES.map((s) => [s, 0])) as Record<IncidentSeverity, number>;
  for (const r of sevs) if (r.severity in bySeverity) bySeverity[r.severity as IncidentSeverity] = Number(r.n);
  return { total: Number(total?.n ?? 0), byState, bySeverity };
}

// ------------------------------------------------------------------ responders

/** Everyone paged for an incident, newest page first, with the state of each page and its notifications. */
export async function listResponders(ctx: Ctx, incidentId: string): Promise<IncidentResponder[]> {
  await syncAlertLogs(ctx, incidentId);
  const list = await ctx.db
    .select()
    .from(incidentResponders)
    .where(eq(incidentResponders.incidentId, incidentId))
    .orderBy(desc(incidentResponders.createdAt));
  if (!list.length) return [];
  const alertIds = unique(list.map((r) => r.alertId).filter((x): x is number => x !== null));
  const alertRows = alertIds.length
    ? await ctx.db
        .select({ alert: alerts, serviceName: services.name })
        .from(alerts)
        .leftJoin(services, eq(services.id, alerts.serviceId))
        .where(inArray(alerts.id, alertIds))
    : [];
  const logs = alertIds.length
    ? await ctx.db
        .select({ alertId: alertLogs.alertId, event: alertLogs.event, message: alertLogs.message, at: alertLogs.createdAt })
        .from(alertLogs)
        .where(inArray(alertLogs.alertId, alertIds))
        .orderBy(asc(alertLogs.id))
    : [];
  const sent = alertIds.length
    ? await ctx.db
        .select({
          n: notifications,
          methodName: contactMethods.name,
          methodType: contactMethods.type,
          channelName: channels.name,
          channelType: channels.type,
        })
        .from(notifications)
        .leftJoin(contactMethods, eq(contactMethods.id, notifications.contactMethodId))
        .leftJoin(channels, eq(channels.id, notifications.channelId))
        .where(and(inArray(notifications.alertId, alertIds), eq(notifications.kind, 'alert')))
        .orderBy(asc(notifications.scheduledAt), asc(notifications.createdAt))
    : [];
  const policyIds = unique(list.map((r) => r.policyId).filter((x): x is string => Boolean(x)));
  const policies = policyIds.length
    ? await ctx.db.select({ id: escalationPolicies.id, name: escalationPolicies.name }).from(escalationPolicies).where(inArray(escalationPolicies.id, policyIds))
    : [];
  const refs = await userRefs(ctx.db, [
    ...list.map((r) => r.userId),
    ...list.map((r) => r.requestedBy),
    ...alertRows.map((a) => a.alert.acknowledgedBy),
    ...sent.map((s) => s.n.userId),
  ]);
  const ref = (id: string | null | undefined) => (id ? (refs.get(id) ?? null) : null);
  const alertById = new Map(alertRows.map((a) => [a.alert.id, a]));
  const policyById = new Map(policies.map((p) => [p.id, p]));
  return list.map((r) => {
    const a = r.alertId !== null ? alertById.get(r.alertId) : undefined;
    return {
      id: r.id,
      kind: r.kind as 'policy' | 'user',
      policy: r.policyId ? (policyById.get(r.policyId) ?? null) : null,
      user: ref(r.userId),
      message: r.message,
      requestedBy: ref(r.requestedBy),
      requestedAt: r.createdAt.toISOString(),
      alert: a
        ? {
            id: a.alert.id,
            status: a.alert.status as 'triggered' | 'acknowledged' | 'resolved',
            serviceId: a.alert.serviceId,
            serviceName: a.serviceName ?? 'Deleted service',
            escalationStep: a.alert.escalationStep,
            acknowledgedAt: iso(a.alert.acknowledgedAt),
            acknowledgedBy: ref(a.alert.acknowledgedBy),
            resolvedAt: iso(a.alert.resolvedAt),
          }
        : null,
      steps: logs.filter((l) => l.alertId === r.alertId).map((l) => ({ at: l.at.toISOString(), message: l.message || l.event.replace(/_/g, ' ') })),
      notifications: sent
        .filter((s) => s.n.alertId === r.alertId)
        .map((s) => ({
          id: s.n.id,
          user: ref(s.n.userId),
          target: s.methodName ?? (s.channelName ? `#${s.channelName}` : 'Deleted target'),
          method: s.methodType ?? s.channelType ?? null,
          status: s.n.status,
          scheduledAt: s.n.scheduledAt.toISOString(),
          sentAt: iso(s.n.sentAt),
          error: s.n.error,
        })),
    };
  });
}
