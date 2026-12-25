import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { AuthUser } from '../auth';
import { alerts, channels, contactMethods, incidentResponders, incidents, notifications, oncallHandoffs, oncallSwaps, oncallTimeOff } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { keyOf, stateOf } from '../engine/incident-core';
import { computeSchedule, isShadowLayer, layerShifts } from '../engine/oncall';
import { setupIssue } from '../notify/providers';
import { deliverableMethod } from '../paging/verify';
import { DAY, escalationLinks, hasRotation, HOUR, iso, loadSchedules, nameOf, overlapMs, overridesFor, participantsOf, person, userDirectory } from './common';
import { serializeHandoff } from './handoffs';
import { serializeSwap } from './swaps';

// "My on-call": everything one person needs when they open Opsvorn (or the phone app): am I on call,
// until when, who backs me up, what is open, what is coming, and what needs my answer.

export async function myOnCall(ctx: Ctx, user: AuthUser, now = new Date()) {
  const me = user.id;
  const nowMs = now.getTime();
  const dir = await userDirectory(ctx);
  const all = await loadSchedules(ctx);
  const from = new Date(nowMs - 30 * DAY);
  const to = new Date(nowMs + 30 * DAY);
  const overrides = await overridesFor(
    ctx,
    all.map((s) => s.id),
    from,
    to,
  );
  const computed = new Map(
    all.map((s) => [
      s.id,
      computeSchedule(
        s,
        overrides.filter((o) => o.scheduleId === s.id),
        from,
        to,
      ),
    ]),
  );
  const mySchedules = all.filter((s) => {
    const c = computed.get(s.id)!;
    return participantsOf(s).includes(me) || participantsOf(s, { shadow: true }).includes(me) || c.final.some((sh) => sh.userId === me);
  });

  const current = [];
  const shadowing = [];
  const upcoming = [];
  for (const s of mySchedules) {
    const c = computed.get(s.id)!;
    for (const sh of c.final.filter((x) => x.userId === me)) {
      const start = sh.start.getTime();
      const end = sh.end.getTime();
      if (start <= nowMs && end > nowMs) {
        const ov = overrides.find((o) => o.scheduleId === s.id && o.userId === me && o.startAt.getTime() <= nowMs && o.endAt.getTime() > nowMs);
        let layerName: string | null = null;
        if (!ov) {
          for (let i = s.layers.length - 1; i >= 0; i--) {
            const l = s.layers[i]!;
            if (isShadowLayer(l)) continue;
            const hit = layerShifts(l, s.timezone, now, new Date(nowMs + 1000)).some((x) => x.userId === me && x.start.getTime() <= nowMs);
            if (hit) {
              layerName = l.name;
              break;
            }
          }
        }
        current.push({
          scheduleId: s.id,
          scheduleName: s.name,
          timezone: s.timezone,
          start: sh.start.toISOString(),
          end: sh.end.toISOString(),
          endsAtHorizon: end >= to.getTime(),
          via: ov ? ('override' as const) : ('rotation' as const),
          layerName,
          overrideSource: ov?.source ?? null,
          replacing: ov ? nameOf(dir, ov.replacesUserId) : null,
        });
      } else if (start > nowMs) {
        upcoming.push({ scheduleId: s.id, scheduleName: s.name, timezone: s.timezone, start: sh.start.toISOString(), end: sh.end.toISOString(), shadow: false });
      }
    }
    for (const sh of c.shadow.filter((x) => x.userId === me)) {
      if (sh.start.getTime() <= nowMs && sh.end.getTime() > nowMs) {
        shadowing.push({ scheduleId: s.id, scheduleName: s.name, timezone: s.timezone, start: sh.start.toISOString(), end: sh.end.toISOString() });
      } else if (sh.start.getTime() > nowMs) {
        upcoming.push({ scheduleId: s.id, scheduleName: s.name, timezone: s.timezone, start: sh.start.toISOString(), end: sh.end.toISOString(), shadow: true });
      }
    }
  }
  upcoming.sort((a, b) => a.start.localeCompare(b.start));

  // Who else is in the chain for my schedules' escalation policies, right now.
  const links = await escalationLinks(ctx);
  const channelRows = await ctx.db.select({ id: channels.id, name: channels.name }).from(channels);
  const channelName = new Map(channelRows.map((c) => [c.id, c.name]));
  const onCallNow = (scheduleId: string) => {
    const c = computed.get(scheduleId);
    return c ? [...new Set(c.final.filter((sh) => sh.start.getTime() <= nowMs && sh.end.getTime() > nowMs).map((sh) => sh.userId))] : [];
  };
  const scheduleName = new Map(all.map((s) => [s.id, s.name]));
  const policyIds = [...new Set(mySchedules.flatMap((s) => (links.bySchedule.get(s.id) ?? []).map((p) => p.policyId)))];
  const escalation = policyIds.slice(0, 8).map((id) => {
    const p = links.policies.get(id)!;
    return {
      policyId: p.policyId,
      policyName: p.policyName,
      repeat: p.repeat,
      services: p.serviceIds.map((sid) => ({ id: sid, name: links.serviceNames.get(sid) ?? 'Service' })),
      steps: p.steps.map((st) => ({
        position: st.position,
        delayMinutes: st.delayMinutes,
        targets: st.targets.map((t) => {
          if (t.type === 'schedule') {
            const people = onCallNow(t.id).map((u) => ({ ...person(dir, u), me: u === me }));
            return { type: t.type, id: t.id, name: scheduleName.get(t.id) ?? 'Deleted schedule', people };
          }
          if (t.type === 'user') return { type: t.type, id: t.id, name: nameOf(dir, t.id) ?? 'Unknown user', people: [{ ...person(dir, t.id), me: t.id === me }] };
          return { type: t.type, id: t.id, name: channelName.get(t.id) ?? 'Channel', people: [] };
        }),
      })),
    };
  });

  // Work: open alerts on my services or paged to me, active incidents, my recent pages.
  const myServiceIds = [...new Set(mySchedules.flatMap((s) => [...(links.servicesBySchedule.get(s.id) ?? [])]))];
  const pageRows = await ctx.db
    .select({ alertId: notifications.alertId, sentAt: notifications.sentAt, status: notifications.status, shadow: sql<string | null>`${notifications.payload}->>'shadow'` })
    .from(notifications)
    .where(and(eq(notifications.kind, 'alert'), eq(notifications.userId, me), gte(notifications.createdAt, from)))
    .orderBy(desc(notifications.createdAt))
    .limit(2000);
  const pagedIds = [...new Set(pageRows.filter((p) => p.alertId).map((p) => p.alertId!))];
  const alertFilters = [
    ...(myServiceIds.length ? [and(inArray(alerts.serviceId, myServiceIds), sql`${alerts.status} <> 'resolved'`)] : []),
    ...(pagedIds.length ? [and(inArray(alerts.id, pagedIds.slice(0, 500)), sql`${alerts.status} <> 'resolved'`)] : []),
  ];
  const openAlerts = alertFilters.length
    ? await ctx.db
        .select()
        .from(alerts)
        .where(or(...alertFilters))
        .orderBy(desc(alerts.createdAt))
        .limit(50)
    : [];
  const recentAlertIds = pagedIds.slice(0, 40);
  const recentAlerts = recentAlertIds.length ? await ctx.db.select().from(alerts).where(inArray(alerts.id, recentAlertIds)) : [];
  const svcName = (id: string) => links.serviceNames.get(id) ?? 'Service';
  const alertView = (a: typeof alerts.$inferSelect) => ({
    id: a.id,
    summary: a.summary,
    severity: a.severity,
    status: a.status,
    serviceId: a.serviceId,
    service: svcName(a.serviceId),
    createdAt: a.createdAt.toISOString(),
    acknowledgedBy: nameOf(dir, a.acknowledgedBy),
    pagedMe: pagedIds.includes(a.id),
  });

  const responderRows = await ctx.db.select({ incidentId: incidentResponders.incidentId }).from(incidentResponders).where(eq(incidentResponders.userId, me));
  const responderSet = new Set(responderRows.map((r) => r.incidentId));
  const activeIncidents = (await ctx.db.select().from(incidents).where(isNull(incidents.resolvedAt)).orderBy(desc(incidents.createdAt)).limit(200))
    .filter((i) => stateOf(i) !== 'resolved')
    .map((i) => ({
      i,
      role: i.commanderId === me ? ('commander' as const) : responderSet.has(i.id) ? ('responder' as const) : i.serviceIds.some((sid) => myServiceIds.includes(sid)) ? ('service' as const) : null,
    }))
    .filter((x) => x.role)
    .slice(0, 20)
    .map(({ i, role }) => ({ id: i.id, key: keyOf(i), title: i.title, severity: i.severity, state: stateOf(i), role: role!, createdAt: i.createdAt.toISOString(), commander: nameOf(dir, i.commanderId) }));

  const firstPage = new Map<number, { at: Date; shadow: boolean }>();
  for (const p of pageRows) {
    if (!p.alertId || p.status !== 'sent' || !p.sentAt) continue;
    const cur = firstPage.get(p.alertId);
    if (!cur || p.sentAt < cur.at) firstPage.set(p.alertId, { at: p.sentAt, shadow: p.shadow === 'true' });
  }
  const tz = user.timezone || 'UTC';
  const pages = [...firstPage.entries()]
    .filter(([, p]) => p.at.getTime() >= nowMs - 7 * DAY)
    .sort((a, b) => b[1].at.getTime() - a[1].at.getTime())
    .slice(0, 20)
    .map(([alertId, p]) => {
      const a = recentAlerts.find((x) => x.id === alertId);
      const h = DateTime.fromJSDate(p.at, { zone: tz }).hour;
      return {
        alertId,
        summary: a?.summary ?? `Alert #${alertId}`,
        severity: a?.severity ?? 'info',
        status: a?.status ?? 'resolved',
        service: a ? svcName(a.serviceId) : null,
        sentAt: p.at.toISOString(),
        shadow: p.shadow,
        night: h >= 22 || h < 7,
      };
    });

  // 30-day stats.
  let hours30 = 0;
  for (const s of all) {
    for (const sh of computed.get(s.id)!.final) {
      if (sh.userId === me) hours30 += overlapMs(sh.start.getTime(), sh.end.getTime(), nowMs - 30 * DAY, nowMs);
    }
  }
  const realPages = [...firstPage.entries()].filter(([, p]) => !p.shadow);
  const nightPages = realPages.filter(([, p]) => {
    const h = DateTime.fromJSDate(p.at, { zone: tz }).hour;
    return h >= 22 || h < 7;
  }).length;
  const ackRows = realPages.length
    ? await ctx.db
        .select({ id: alerts.id, at: alerts.acknowledgedAt })
        .from(alerts)
        .where(
          and(
            inArray(
              alerts.id,
              realPages.slice(0, 500).map(([id]) => id),
            ),
            eq(alerts.acknowledgedBy, me),
          ),
        )
    : [];
  const ackTimes = ackRows.filter((r) => r.at).map((r) => Math.max(0, r.at!.getTime() - firstPage.get(r.id)!.at.getTime()) / 1000);

  // Requests, handoffs, time off.
  const swapRows = await ctx.db
    .select()
    .from(oncallSwaps)
    .where(
      and(
        or(eq(oncallSwaps.requesterId, me), sql`${oncallSwaps.candidateIds} @> ${JSON.stringify([me])}::jsonb`),
        or(eq(oncallSwaps.status, 'requested'), gte(oncallSwaps.updatedAt, new Date(nowMs - 14 * DAY))),
      ),
    )
    .orderBy(desc(oncallSwaps.createdAt))
    .limit(100);
  const byId = new Map(all.map((s) => [s.id, s]));
  const inbox = swapRows.filter((w) => w.status === 'requested' && w.candidateIds.includes(me) && !w.declinedBy.includes(me));
  const outbox = swapRows.filter((w) => w.status === 'requested' && w.requesterId === me);
  const recentSwaps = swapRows.filter((w) => w.status !== 'requested').slice(0, 10);
  const ser = (w: (typeof swapRows)[number]) => serializeSwap(w, dir, byId.get(w.scheduleId));

  const handoffRows = await ctx.db
    .select()
    .from(oncallHandoffs)
    .where(
      and(
        gte(oncallHandoffs.boundaryAt, new Date(nowMs - 14 * DAY)),
        or(sql`${oncallHandoffs.incomingIds} @> ${JSON.stringify([me])}::jsonb`, sql`${oncallHandoffs.outgoingIds} @> ${JSON.stringify([me])}::jsonb`),
      ),
    )
    .orderBy(desc(oncallHandoffs.boundaryAt))
    .limit(30);
  const delivered = handoffRows.filter((h) => h.status === 'delivered');
  const handoffs = delivered.slice(0, 8).map((h) => ({
    ...serializeHandoff(h, dir, byId.get(h.scheduleId)),
    direction: h.incomingIds.includes(me) ? ('incoming' as const) : ('outgoing' as const),
  }));
  const unread = delivered.filter((h) => h.incomingIds.includes(me) && !h.readAt).length;
  const drafts = [];
  for (const c of current) {
    const s = byId.get(c.scheduleId)!;
    if (!s.handoffReports || c.endsAtHorizon) continue;
    const draft = handoffRows.find((h) => h.scheduleId === s.id && h.status === 'draft' && Math.abs(h.boundaryAt.getTime() - new Date(c.end).getTime()) < 6 * HOUR);
    drafts.push({ scheduleId: s.id, scheduleName: s.name, boundaryAt: c.end, notes: draft?.notes ?? '', handoffId: draft?.id ?? null });
  }

  const timeOff = await ctx.db
    .select()
    .from(oncallTimeOff)
    .where(and(eq(oncallTimeOff.userId, me), gte(oncallTimeOff.endAt, now)))
    .orderBy(oncallTimeOff.startAt)
    .limit(20);

  const warnings: Array<{ kind: string; level: 'critical' | 'warning' | 'info'; text: string; url: string }> = [];
  const methods = await ctx.db
    .select({ type: contactMethods.type, enabled: contactMethods.enabled, config: contactMethods.config, verifiedAt: contactMethods.verifiedAt })
    .from(contactMethods)
    .where(eq(contactMethods.userId, me));
  const enabledMethods = methods.filter((m) => m.enabled);
  const settings = await loadSystemSettings(ctx.db);
  if (!enabledMethods.some((m) => !setupIssue(m.type, settings) && deliverableMethod(m, user.email)) && (current.length || upcoming.length)) {
    warnings.push({
      kind: 'no_contact',
      level: 'critical',
      text: enabledMethods.length
        ? 'None of your contact methods can deliver yet, so pages cannot reach you.'
        : 'You have no enabled contact methods, so pages cannot reach you.',
      url: '/profile?tab=notifications',
    });
  }
  for (const t of timeOff) {
    const clash = [...current, ...upcoming.filter((u) => !u.shadow)].filter((sh) => overlapMs(Date.parse(sh.start), Date.parse(sh.end), t.startAt.getTime(), t.endAt.getTime()) > 0);
    if (clash.length) {
      const names = [...new Set(clash.map((c) => c.scheduleName))].join(', ');
      warnings.push({
        kind: 'time_off',
        level: 'warning',
        text: `You are on call (${names}) during your time off ${DateTime.fromJSDate(t.startAt, { zone: tz }).toFormat('d LLL')}–${DateTime.fromJSDate(t.endAt, { zone: tz }).toFormat('d LLL')}.`,
        url: `/on-call/time-off?id=${t.id}`,
      });
    }
  }
  for (const s of mySchedules) {
    if (!hasRotation(s)) continue;
    const gaps = computed.get(s.id)!.gaps.filter((g) => g.end > nowMs && g.start < nowMs + 7 * DAY && g.end - g.start >= 60_000);
    if (gaps.length) {
      const hours = Math.round((gaps.reduce((sum, g) => sum + (Math.min(g.end, nowMs + 7 * DAY) - Math.max(g.start, nowMs)), 0) / HOUR) * 10) / 10;
      warnings.push({ kind: 'gap', level: 'warning', text: `${s.name} has ${hours} h without anyone on call in the next 7 days.`, url: `/schedules/${s.id}` });
    }
  }
  for (const w of inbox) {
    if (w.expiresAt.getTime() - nowMs < 2 * HOUR) {
      warnings.push({ kind: 'swap_expiring', level: 'info', text: `${nameOf(dir, w.requesterId)}'s request expires soon.`, url: `/on-call/swaps?request=${w.id}` });
    }
  }

  // Shifts teammates could hand over: upcoming final shifts of others in my rotations.
  const takeable = [];
  for (const s of mySchedules.filter((x) => participantsOf(x).includes(me))) {
    for (const sh of computed.get(s.id)!.final) {
      if (sh.userId === me || sh.start.getTime() <= nowMs || sh.start.getTime() > nowMs + 14 * DAY) continue;
      takeable.push({ scheduleId: s.id, scheduleName: s.name, timezone: s.timezone, userId: sh.userId, userName: nameOf(dir, sh.userId), start: sh.start.toISOString(), end: sh.end.toISOString() });
    }
  }
  takeable.sort((a, b) => a.start.localeCompare(b.start));

  return {
    now: now.toISOString(),
    user: { id: me, name: user.name, timezone: tz },
    status: current.length ? ('on_call' as const) : shadowing.length ? ('shadow' as const) : ('off' as const),
    current,
    shadowing,
    upcoming: upcoming.slice(0, 20),
    nextShift: upcoming.find((u) => !u.shadow) ?? null,
    schedules: mySchedules.map((s) => ({
      id: s.id,
      name: s.name,
      timezone: s.timezone,
      onCall: onCallNow(s.id).map((u) => person(dir, u)),
      participant: participantsOf(s).includes(me),
      shadow: participantsOf(s, { shadow: true }).includes(me),
    })),
    escalation,
    alerts: openAlerts.map(alertView),
    incidents: activeIncidents,
    pages,
    stats: {
      hours30d: Math.round((hours30 / HOUR) * 10) / 10,
      pages30d: realPages.length,
      nightPages30d: nightPages,
      mttaSeconds: ackTimes.length ? Math.round(ackTimes.reduce((a, b) => a + b, 0) / ackTimes.length) : null,
    },
    swaps: { inbox: inbox.map(ser), outbox: outbox.map(ser), recent: recentSwaps.map(ser) },
    handoffs: { items: handoffs, unread, drafts },
    timeOff: timeOff.map((t) => ({ id: t.id, startAt: t.startAt.toISOString(), endAt: t.endAt.toISOString(), note: t.note, appliedAt: iso(t.appliedAt) })),
    warnings,
    devices: { push: enabledMethods.filter((m) => m.type === 'web_push').length, contactMethods: enabledMethods.length },
    takeable: takeable.slice(0, 10),
  };
}

export type MyOnCall = Awaited<ReturnType<typeof myOnCall>>;
