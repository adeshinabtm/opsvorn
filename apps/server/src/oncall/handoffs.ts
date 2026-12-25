import { and, desc, eq, gt, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { alerts, incidentResponders, incidents, notifications, oncallHandoffs, oncallSwaps } from '../db/schema';
import type { Ctx } from '../engine/context';
import { keyOf, stateOf } from '../engine/incident-core';
import { badRequest } from '../lib/util';
import { computeSchedule, handoffBoundaries, type HandoffBoundary } from '../engine/oncall';
import {
  computeMany,
  DAY,
  escalationLinks,
  formatRange,
  hasRotation,
  HOUR,
  iso,
  loadSchedules,
  nameOf,
  overridesFor,
  person,
  userDirectory,
  type ScheduleRow,
  type UserInfo,
} from './common';
import { queueNotice } from './notice';

// Handoff reports: at every shift change Opsvorn writes down what happened during the outgoing shift
// (alerts, pages, incidents, what is still open, what is coming up) plus the outgoing person's notes,
// and delivers it to the incoming person and the schedule's channels.

export type HandoffRow = typeof oncallHandoffs.$inferSelect;

export interface HandoffAlert {
  id: number;
  summary: string;
  severity: string;
  status: string;
  serviceId: string;
  service: string;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  /** Paged one of the outgoing people during the shift. */
  paged: boolean;
  /** First page landed between 22:00 and 07:00 for the person paged. */
  night: boolean;
}

export interface HandoffReport {
  preview?: boolean;
  window: { start: string; end: string };
  schedule: { id: string; name: string; timezone: string };
  outgoing: Array<{ id: string; name: string }>;
  incoming: Array<{ id: string; name: string }>;
  /** When the incoming people's shift ends (as scheduled at handoff time). */
  incomingUntil: string | null;
  stats: { alerts: number; pages: number; nightPages: number; acknowledged: number; resolved: number; stillOpen: number; incidents: number; mttaSeconds: number | null };
  alerts: HandoffAlert[];
  open: Array<Pick<HandoffAlert, 'id' | 'summary' | 'severity' | 'status' | 'service' | 'createdAt'>>;
  incidents: Array<{ id: string; key: string; title: string; severity: string; state: string; createdAt: string; resolvedAt: string | null; commander: string | null }>;
  upcoming: {
    gaps: Array<{ start: string; end: string }>;
    swaps: Array<{ id: string; kind: string; status: string; requester: string | null; acceptedBy: string | null; startAt: string; endAt: string }>;
  };
  notes: string;
  notesBy: string | null;
}

const isNight = (at: Date, tz: string) => {
  const h = DateTime.fromJSDate(at, { zone: tz }).hour;
  return h >= 22 || h < 7;
};

/** Builds the report for one shift change of a schedule (`boundary.at` may be in the future for a preview). */
export async function buildHandoffReport(
  ctx: Ctx,
  s: ScheduleRow,
  boundary: HandoffBoundary,
  opts: { dir?: Map<string, UserInfo>; notes?: string; notesBy?: string | null; preview?: boolean; now?: Date } = {},
): Promise<HandoffReport> {
  const dir = opts.dir ?? (await userDirectory(ctx));
  const now = opts.now ?? new Date();
  const start = new Date(boundary.shiftStart);
  const end = new Date(Math.min(boundary.at, now.getTime()));
  const links = await escalationLinks(ctx);
  const serviceIds = [...(links.servicesBySchedule.get(s.id) ?? [])];

  // Pages to the outgoing people during the shift (shadow copies excluded).
  const pageRows = boundary.outgoing.length
    ? await ctx.db
        .select({ alertId: notifications.alertId, userId: notifications.userId, sentAt: notifications.sentAt })
        .from(notifications)
        .where(
          and(
            eq(notifications.kind, 'alert'),
            eq(notifications.status, 'sent'),
            inArray(notifications.userId, boundary.outgoing),
            gte(notifications.sentAt, start),
            lt(notifications.sentAt, end),
            sql`coalesce(${notifications.payload}->>'shadow', 'false') <> 'true'`,
          ),
        )
    : [];
  const firstPage = new Map<number, { at: Date; userId: string }>();
  for (const p of pageRows) {
    if (!p.alertId || !p.sentAt || !p.userId) continue;
    const cur = firstPage.get(p.alertId);
    if (!cur || p.sentAt < cur.at) firstPage.set(p.alertId, { at: p.sentAt, userId: p.userId });
  }

  const alertWhere = [
    ...(serviceIds.length ? [and(inArray(alerts.serviceId, serviceIds), gte(alerts.createdAt, start), lt(alerts.createdAt, end))] : []),
    ...(firstPage.size ? [inArray(alerts.id, [...firstPage.keys()])] : []),
  ];
  const alertRows = alertWhere.length
    ? await ctx.db
        .select()
        .from(alerts)
        .where(or(...alertWhere))
        .orderBy(desc(alerts.createdAt))
        .limit(200)
    : [];
  const openRows = serviceIds.length
    ? await ctx.db
        .select()
        .from(alerts)
        .where(and(inArray(alerts.serviceId, serviceIds), sql`${alerts.status} <> 'resolved'`, lt(alerts.createdAt, end)))
        .orderBy(desc(alerts.createdAt))
        .limit(50)
    : [];
  const pagedOpen = alertRows.filter((a) => firstPage.has(a.id) && a.status !== 'resolved' && !openRows.some((o) => o.id === a.id));
  const svcName = (id: string) => links.serviceNames.get(id) ?? 'Unknown service';

  const reportAlerts: HandoffAlert[] = alertRows.map((a) => {
    const page = firstPage.get(a.id);
    const tz = page ? (dir.get(page.userId)?.timezone ?? s.timezone) : s.timezone;
    return {
      id: a.id,
      summary: a.summary,
      severity: a.severity,
      status: a.status,
      serviceId: a.serviceId,
      service: svcName(a.serviceId),
      createdAt: a.createdAt.toISOString(),
      acknowledgedAt: iso(a.acknowledgedAt),
      acknowledgedBy: nameOf(dir, a.acknowledgedBy),
      resolvedAt: iso(a.resolvedAt),
      paged: Boolean(page),
      night: page ? isNight(page.at, tz) : false,
    };
  });
  const ackTimes = alertRows
    .filter((a) => a.acknowledgedAt && firstPage.has(a.id))
    .map((a) => Math.max(0, a.acknowledgedAt!.getTime() - firstPage.get(a.id)!.at.getTime()) / 1000)
    .sort((x, y) => x - y);
  const median = ackTimes.length ? ackTimes[Math.floor(ackTimes.length / 2)]! : null;

  // Incidents touching the schedule's services or the outgoing people during the shift.
  const responderRows = boundary.outgoing.length
    ? await ctx.db
        .select({ incidentId: incidentResponders.incidentId })
        .from(incidentResponders)
        .where(and(inArray(incidentResponders.userId, boundary.outgoing), gte(incidentResponders.createdAt, start), lt(incidentResponders.createdAt, end)))
    : [];
  const responderIncidents = new Set(responderRows.map((r) => r.incidentId));
  const incidentRows = await ctx.db
    .select()
    .from(incidents)
    .where(and(lt(incidents.createdAt, end), or(isNull(incidents.resolvedAt), gte(incidents.resolvedAt, start))))
    .orderBy(desc(incidents.createdAt))
    .limit(300);
  const relevant = incidentRows.filter(
    (i) =>
      responderIncidents.has(i.id) ||
      (i.commanderId && boundary.outgoing.includes(i.commanderId)) ||
      i.serviceIds.some((id) => serviceIds.includes(id)),
  );

  // What is coming up for the incoming people.
  const ahead = new Date(boundary.at + 7 * DAY);
  const upcomingOverrides = await overridesFor(ctx, [s.id], new Date(boundary.at), ahead);
  const upcoming = computeSchedule(s, upcomingOverrides, new Date(boundary.at), ahead);
  let incomingUntil: number | null = null;
  for (const sg of upcoming.segments) {
    if (!boundary.incoming.some((u) => sg.userIds.includes(u))) break;
    incomingUntil = sg.end;
  }
  const swapRows = await ctx.db
    .select()
    .from(oncallSwaps)
    .where(
      and(
        eq(oncallSwaps.scheduleId, s.id),
        inArray(oncallSwaps.status, ['requested', 'accepted']),
        gt(oncallSwaps.endAt, new Date(boundary.at)),
        lt(oncallSwaps.startAt, ahead),
      ),
    )
    .orderBy(oncallSwaps.startAt)
    .limit(20);

  const stillOpen = [...openRows, ...pagedOpen];
  return {
    ...(opts.preview ? { preview: true } : {}),
    window: { start: start.toISOString(), end: new Date(boundary.at).toISOString() },
    schedule: { id: s.id, name: s.name, timezone: s.timezone },
    outgoing: boundary.outgoing.map((id) => person(dir, id)),
    incoming: boundary.incoming.map((id) => person(dir, id)),
    incomingUntil: iso(incomingUntil),
    stats: {
      alerts: alertRows.length,
      pages: firstPage.size,
      nightPages: reportAlerts.filter((a) => a.night).length,
      acknowledged: alertRows.filter((a) => a.acknowledgedAt).length,
      resolved: alertRows.filter((a) => a.status === 'resolved').length,
      stillOpen: stillOpen.length,
      incidents: relevant.length,
      mttaSeconds: median === null ? null : Math.round(median),
    },
    alerts: reportAlerts.slice(0, 50),
    open: stillOpen.slice(0, 30).map((a) => ({
      id: a.id,
      summary: a.summary,
      severity: a.severity,
      status: a.status,
      service: svcName(a.serviceId),
      createdAt: a.createdAt.toISOString(),
    })),
    incidents: relevant.slice(0, 20).map((i) => ({
      id: i.id,
      key: keyOf(i),
      title: i.title,
      severity: i.severity,
      state: stateOf(i),
      createdAt: i.createdAt.toISOString(),
      resolvedAt: iso(i.resolvedAt),
      commander: nameOf(dir, i.commanderId),
    })),
    upcoming: {
      gaps: upcoming.gaps.slice(0, 10).map((g) => ({ start: new Date(g.start).toISOString(), end: new Date(g.end).toISOString() })),
      swaps: swapRows.map((w) => ({
        id: w.id,
        kind: w.kind,
        status: w.status,
        requester: nameOf(dir, w.requesterId),
        acceptedBy: nameOf(dir, w.acceptedBy),
        startAt: w.startAt.toISOString(),
        endAt: w.endAt.toISOString(),
      })),
    },
    notes: opts.notes ?? '',
    notesBy: nameOf(dir, opts.notesBy ?? null),
  };
}

function summaryLine(r: HandoffReport): string {
  const parts = [
    `${r.stats.alerts} alert${r.stats.alerts === 1 ? '' : 's'}`,
    `${r.stats.pages} page${r.stats.pages === 1 ? '' : 's'}${r.stats.nightPages ? ` (${r.stats.nightPages} at night)` : ''}`,
    ...(r.stats.incidents ? [`${r.stats.incidents} incident${r.stats.incidents === 1 ? '' : 's'}`] : []),
    `${r.stats.stillOpen} still open`,
  ];
  return parts.join(', ');
}

/** The next shift change of a schedule after `now` (within two weeks), for drafts and previews. */
export async function nextBoundary(ctx: Ctx, s: ScheduleRow, now = new Date()): Promise<HandoffBoundary | null> {
  const from = new Date(now.getTime() - 8 * DAY);
  const to = new Date(now.getTime() + 15 * DAY);
  const c = computeSchedule(s, await overridesFor(ctx, [s.id], from, to), from, to);
  return handoffBoundaries(c.segments).find((b) => b.at > now.getTime()) ?? null;
}

/** Delivers the reports of shift changes that happened in the last `lookbackMs`. */
export async function deliverHandoffs(ctx: Ctx, now = new Date(), opts: { lookbackMs?: number; notify?: boolean; scheduleIds?: string[] } = {}) {
  const lookback = opts.lookbackMs ?? 15 * 60_000;
  const list = (await loadSchedules(ctx, opts.scheduleIds)).filter((s) => s.handoffReports && hasRotation(s));
  if (!list.length) return { delivered: 0 };
  const from = new Date(now.getTime() - lookback - 8 * DAY);
  const computed = await computeMany(ctx, list, from, new Date(now.getTime() + 60_000));
  const existing = await ctx.db
    .select()
    .from(oncallHandoffs)
    .where(
      and(
        inArray(
          oncallHandoffs.scheduleId,
          list.map((s) => s.id),
        ),
        or(eq(oncallHandoffs.status, 'draft'), gt(oncallHandoffs.boundaryAt, new Date(now.getTime() - lookback - 60_000))),
      ),
    );
  const dir = await userDirectory(ctx);
  let delivered = 0;
  for (const s of list) {
    const due = handoffBoundaries(computed.get(s.id)!.segments).filter((b) => b.at > now.getTime() - lookback && b.at <= now.getTime());
    for (const b of due) {
      const mine = existing.filter((r) => r.scheduleId === s.id);
      if (mine.some((r) => r.boundaryAt.getTime() === b.at && r.status === 'delivered')) continue;
      // Notes written for this shift (a draft may sit at a boundary that has since moved).
      const drafts = mine
        .filter((r) => r.status === 'draft' && r.boundaryAt.getTime() >= b.shiftStart && r.boundaryAt.getTime() <= b.at + 6 * HOUR)
        .sort((x, y) => Math.abs(x.boundaryAt.getTime() - b.at) - Math.abs(y.boundaryAt.getTime() - b.at));
      const draft = drafts[0];
      const report = await buildHandoffReport(ctx, s, b, { dir, notes: draft?.notes ?? '', notesBy: draft?.notesBy ?? null, now });
      const values = {
        scheduleId: s.id,
        boundaryAt: new Date(b.at),
        shiftStart: new Date(b.shiftStart),
        outgoingIds: b.outgoing,
        incomingIds: b.incoming,
        status: 'delivered',
        notes: draft?.notes ?? '',
        notesBy: draft?.notesBy ?? null,
        report: report as unknown as Record<string, unknown>,
        deliveredAt: now,
        deliveredTo: b.incoming,
        updatedAt: now,
      };
      let row: HandoffRow | undefined;
      if (draft && draft.boundaryAt.getTime() === b.at) {
        [row] = await ctx.db
          .update(oncallHandoffs)
          .set(values)
          .where(and(eq(oncallHandoffs.id, draft.id), eq(oncallHandoffs.status, 'draft')))
          .returning();
      } else {
        [row] = await ctx.db.insert(oncallHandoffs).values(values).onConflictDoNothing().returning();
        if (row && draft) await ctx.db.delete(oncallHandoffs).where(and(eq(oncallHandoffs.id, draft.id), eq(oncallHandoffs.status, 'draft')));
      }
      if (!row) continue;
      delivered += 1;
      if (opts.notify === false) continue;
      const outgoing = b.outgoing.map((id) => nameOf(dir, id)).join(', ');
      const incoming = b.incoming.map((id) => nameOf(dir, id)).join(', ');
      queueNotice(ctx, {
        userIds: b.incoming,
        channelIds: s.channelIds,
        notice: {
          title: `Handoff on ${s.name}: ${outgoing} → ${incoming}`,
          text: `${summaryLine(report)}.${report.notes ? `\nNotes from ${report.notesBy ?? outgoing}: ${report.notes.slice(0, 500)}` : ''}`,
          url: `/on-call/handoffs/${row.id}`,
          state: report.stats.stillOpen ? 'degraded' : 'up',
          severity: 'info',
          fields: [
            { name: 'Shift', value: formatRange(b.shiftStart, b.at, s.timezone) },
            ...(report.open.length ? [{ name: 'Still open', value: report.open.slice(0, 3).map((a) => `#${a.id} ${a.summary}`).join('\n') }] : []),
            ...(report.upcoming.gaps.length ? [{ name: 'Coverage gaps ahead', value: String(report.upcoming.gaps.length) }] : []),
          ],
          dedupKey: `oncall:handoff:${row.id}`,
        },
      });
    }
  }
  return { delivered };
}

/** Saves the outgoing person's notes for the next shift change of a schedule. */
export async function saveDraftNotes(ctx: Ctx, s: ScheduleRow, userId: string, notes: string, now = new Date()): Promise<HandoffRow> {
  const b = await nextBoundary(ctx, s, now);
  if (!b) throw badRequest('This schedule has no upcoming shift change in the next two weeks');
  const values = {
    scheduleId: s.id,
    boundaryAt: new Date(b.at),
    shiftStart: new Date(b.shiftStart),
    outgoingIds: b.outgoing,
    incomingIds: b.incoming,
    notes,
    notesBy: userId,
    updatedAt: now,
  };
  const [row] = await ctx.db
    .insert(oncallHandoffs)
    .values(values)
    .onConflictDoUpdate({ target: [oncallHandoffs.scheduleId, oncallHandoffs.boundaryAt], set: { notes, notesBy: userId, updatedAt: now } })
    .returning();
  return row!;
}

export function serializeHandoff(row: HandoffRow, dir: Map<string, UserInfo>, s?: Pick<ScheduleRow, 'name' | 'timezone'>) {
  const report = row.report as Partial<HandoffReport>;
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    scheduleName: s?.name ?? report.schedule?.name ?? 'Deleted schedule',
    timezone: s?.timezone ?? report.schedule?.timezone ?? 'UTC',
    boundaryAt: row.boundaryAt.toISOString(),
    shiftStart: row.shiftStart.toISOString(),
    status: row.status,
    outgoing: row.outgoingIds.map((id) => person(dir, id)),
    incoming: row.incomingIds.map((id) => person(dir, id)),
    notes: row.notes,
    notesBy: nameOf(dir, row.notesBy),
    stats: report.stats ?? null,
    deliveredAt: iso(row.deliveredAt),
    readAt: iso(row.readAt),
    readBy: nameOf(dir, row.readBy),
  };
}

export type HandoffSummary = ReturnType<typeof serializeHandoff>;
