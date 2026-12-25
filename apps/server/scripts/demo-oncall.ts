/**
 * On-call demo data, used by `pnpm demo` and scripts/dev-oncall.ts: four weeks of rotation history
 * with pages and handoff reports, a trainee shadowing Payments, a follow-the-sun database rotation,
 * shift swaps and cover requests, time off, a company holiday and an upcoming coverage gap.
 *
 * It builds on the core demo: Ada, Grace, Alan and Katherine and the "Platform primary" and
 * "Payments primary" schedules. Past pages are written straight to the database (already sent);
 * everything else goes through the API or the on-call module, as a person would do it.
 */
import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import type { AuthUser } from '../src/auth';
import { alertLogs, alerts, contactMethods, notifications, oncallHandoffs } from '../src/db/schema';
import { createdText, stepPagedText } from '../src/engine/alert-text';
import { computeSchedule, handoffBoundaries, type EngineLayer, type HandoffBoundary } from '../src/engine/oncall';
import { DAY, HOUR, loadSchedules, overridesFor, userDirectory, type ScheduleRow, type UserInfo } from '../src/oncall/common';
import { deliverHandoffs, nextBoundary, saveDraftNotes } from '../src/oncall/handoffs';
import { acceptSwap } from '../src/oncall/swaps';
import { buildTemplate } from '../src/oncall/templates';
import type { DemoKit, DemoSeed } from './demo-kit';

type Json = Record<string, any>;

const MINUTE = 60_000;
/** Pages go back this far (sent notifications are kept for 30 days). */
const HISTORY_DAYS = 28;
/** Rotations start at least this long ago, so the timeline and the reports have history. */
const ROTATION_HISTORY_DAYS = 35;

/** Small deterministic random number generator, so every run tells the same story. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  };
}

/**
 * Moves a rotation's first handoff back by whole cycles (every participant once), so the past fills
 * with shifts while every future shift stays exactly where it was.
 */
export function backdateLayer(layer: Pick<EngineLayer, 'rotationType' | 'shiftLength' | 'startAt' | 'participants'>, tz: string, now: number, days: number): string {
  const start = DateTime.fromISO(layer.startAt, { zone: tz });
  const missing = start.toMillis() - (now - days * DAY);
  if (!start.isValid || missing <= 0 || !layer.participants.length) return layer.startAt;
  const unit = layer.rotationType === 'hourly' ? 'hours' : layer.rotationType === 'daily' ? 'days' : 'weeks';
  const unitMs = unit === 'hours' ? HOUR : unit === 'days' ? DAY : 7 * DAY;
  const cycle = Math.max(1, layer.shiftLength) * layer.participants.length;
  const cycles = Math.ceil(missing / (cycle * unitMs));
  return start.minus({ [unit]: cycles * cycle }).toUTC().toISO()!;
}

const layerBody = (l: EngineLayer, startAt = l.startAt) => ({
  id: l.id,
  name: l.name,
  rotationType: l.rotationType,
  shiftLength: l.shiftLength,
  startAt,
  participants: l.participants,
  ...(l.restrictions?.length ? { restrictions: l.restrictions } : {}),
  ...(l.shadow ? { shadow: true } : {}),
});

interface PagePlan {
  key: string;
  schedule: ScheduleRow;
  perDay: number;
  /** Steps of the service's escalation policy (for the alert timeline). */
  steps: number;
  /** Channel paged together with the schedule in step 1. */
  channel: string | null;
  catalog: Array<[service: string, summary: string, severity: 'critical' | 'high' | 'warning']>;
}

const PLATFORM_NOTES = [
  'Quiet week overall. The search indexer backlog alert fired twice on Sunday night while the weekly reindex ran; OPS-412 tracks moving it to Saturdays.',
  'cache-2 ran out of disk on Wednesday: I grew the volume to 200 GB and added a cleanup cron. If it fires again, the runbook has the steps.',
  'Storefront latency pages were all the CDN warming after deploys. We now pre-warm in the pipeline, so they should stop.',
];
const PAYMENTS_NOTES = [
  'Two Stripe webhook delays overnight, both recovered without action. The refund queue is empty.',
  'Card error rate spiked during the 3DS rollout on Tuesday; Payments rolled back and it is back to 0.4%.',
  'Checkout p99 alerts were the Postgres failover drill, nothing to follow up.',
  'Quiet shift. Heads-up: the Stripe API version bump ships Thursday afternoon.',
];
const DATABASE_NOTES = [
  'Replica lag spiked during the 02:00 backup again and recovered by 02:40. Watching it.',
  'Autovacuum on orders ran long; I kicked off a manual VACUUM (ANALYZE) and it finished cleanly.',
  'Connection pool hit 92% during the marketing email send. PgBouncer pool size is now 400.',
];

export const seed: DemoSeed = async (kit: DemoKit) => {
  const { api, ctx, story } = kit;
  const started = Date.now();
  const now = Date.now();
  const { ada, grace, alan, katherine } = story.people;
  const random = rng(20_261_214);
  const between = (lo: number, hi: number) => lo + random() * (hi - lo);
  const step = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`On-call demo: ${label} skipped (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }
  };

  const listed = await api<Json[]>('GET', '/schedules');
  const platformRow = listed.find((s) => s.name === 'Platform primary');
  const paymentsRow = listed.find((s) => s.name === 'Payments primary');
  if (!platformRow || !paymentsRow) {
    kit.log('On-call demo: the "Platform primary" and "Payments primary" schedules are missing; skipped');
    return undefined;
  }
  const channelList = await api<Json[]>('GET', '/channels');
  const paymentsChannel = channelList.find((c) => c.name === 'Payments webhook')?.id as string | undefined;
  const serviceList = await api<Json[]>('GET', '/services');
  const serviceId = (name: string) => serviceList.find((s) => s.name === name)?.id as string | undefined;

  // --- schedules: history, owners, holidays, a trainee and a follow-the-sun rotation -------------------
  const platformLayers = (platformRow.layers as EngineLayer[]).map((l) => layerBody(l, backdateLayer(l, platformRow.timezone, now, ROTATION_HISTORY_DAYS)));
  await api('PATCH', `/schedules/${platformRow.id}`, {
    layers: platformLayers,
    ownerIds: [grace.id],
    team: 'Platform',
    channelIds: [story.opsChannelId],
    holidayCalendar: 'uk',
    handoffReports: true,
    coverageAlerts: true,
  });
  const paymentsLayers = (paymentsRow.layers as EngineLayer[]).map((l) => layerBody(l, backdateLayer(l, paymentsRow.timezone, now, ROTATION_HISTORY_DAYS)));
  await api('PATCH', `/schedules/${paymentsRow.id}`, {
    description: 'Daily rotation for the payments team. Alan shadows weekday business hours while he learns the Stripe integration.',
    layers: [
      ...paymentsLayers,
      {
        name: 'Alan shadowing',
        rotationType: 'weekly',
        shiftLength: 1,
        startAt: paymentsLayers[0]?.startAt ?? new Date(now - ROTATION_HISTORY_DAYS * DAY).toISOString(),
        participants: [alan.id],
        restrictions: [{ daysOfWeek: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00' }],
        shadow: true,
      },
    ],
    ownerIds: [katherine.id],
    team: 'Payments',
    channelIds: [paymentsChannel ?? story.opsChannelId],
    holidayCalendar: 'us',
    handoffReports: true,
    coverageAlerts: true,
  });

  const database = await step('the follow-the-sun schedule', async () => {
    const monday = DateTime.fromMillis(now, { zone: 'UTC' }).startOf('week').minus({ weeks: 4 });
    const template = buildTemplate(
      'follow-the-sun',
      {
        timezone: 'UTC',
        participants: [],
        regions: [
          { name: 'EMEA', participants: [alan.id, ada.id] },
          { name: 'Americas', participants: [katherine.id, grace.id] },
        ],
        startAt: monday.toISO()!,
      },
      new Date(now),
    );
    const s = await api<Json>('POST', '/schedules', {
      name: 'Database follow-the-sun',
      description: 'London takes 07:00-19:00 UTC and the Americas the other half, handing off twice a day.',
      timezone: template.timezone,
      layers: template.layers,
      ownerIds: [ada.id],
      team: 'Data',
      channelIds: [story.opsChannelId],
      handoffReports: true,
      coverageAlerts: true,
    });
    const policy = await api<Json>('POST', '/escalation-policies', {
      name: 'Database on-call',
      repeat: 2,
      steps: [
        { delayMinutes: 10, targets: [{ type: 'schedule', id: s.id }, { type: 'channel', id: story.opsChannelId }] },
        { delayMinutes: 15, targets: [{ type: 'user', id: ada.id }] },
      ],
    });
    const service = await api<Json>('POST', '/services', { name: 'Postgres cluster', description: 'Primary database, read replicas and backups.', escalationPolicyId: policy.id });
    return { id: s.id as string, serviceId: service.id as string };
  });

  await step('the company holiday', async () => {
    let day = DateTime.fromMillis(now, { zone: 'Europe/London' }).plus({ days: 5 });
    if (day.weekday > 5) day = day.plus({ days: 8 - day.weekday });
    await api('POST', '/oncall/holidays', { calendar: 'uk', date: day.toISODate(), name: 'Acme recharge day' });
  });

  const byId = new Map((await loadSchedules(ctx, [platformRow.id, paymentsRow.id, ...(database ? [database.id] : [])])).map((s) => [s.id, s]));
  const platform = byId.get(platformRow.id)!;
  const payments = byId.get(paymentsRow.id)!;
  const db = database ? byId.get(database.id) : undefined;
  const dir = await userDirectory(ctx);
  const nameOf = (id: string) => dir.get(id)?.name ?? 'Someone';
  const asUser = (id: string): AuthUser => {
    const u = dir.get(id) as UserInfo;
    return { id: u.id, email: u.email, name: u.name, role: u.role as AuthUser['role'], timezone: u.timezone, via: 'session' };
  };

  // --- four weeks of pages, so the handoff reports and the burden report have something to say -------
  const pages = await step('past pages', async () => {
    const pagers = new Map<string, { id: string; label: string }>();
    const methods = await ctx.db.select({ id: contactMethods.id, userId: contactMethods.userId, name: contactMethods.name, type: contactMethods.type }).from(contactMethods);
    for (const cm of [...methods].sort((a, b) => Number(b.type === 'webhook') - Number(a.type === 'webhook'))) {
      if (!pagers.has(cm.userId)) pagers.set(cm.userId, { id: cm.id, label: `${cm.name} (${cm.type})` });
    }
    const plans: PagePlan[] = [
      {
        key: 'platform',
        schedule: platform,
        perDay: 1.1,
        steps: 2,
        channel: 'Ops webhook',
        catalog: [
          ['Storefront', 'Storefront p95 latency above 1.5 s', 'high'],
          ['Storefront', 'Storefront home page check failed', 'critical'],
          ['Search', 'Search API 5xx rate above 2%', 'high'],
          ['Search', 'Search indexer backlog above 10,000 documents', 'warning'],
          ['Infrastructure', 'cache-2 disk usage above 85%', 'warning'],
          ['Infrastructure', 'Nightly export job failed', 'warning'],
        ],
      },
      {
        key: 'payments',
        schedule: payments,
        perDay: 0.8,
        steps: 3,
        channel: paymentsChannel ? 'Payments webhook' : null,
        catalog: [
          ['Payments', 'Card authorisation errors above 3%', 'critical'],
          ['Payments', 'Stripe webhook deliveries delayed', 'high'],
          ['Payments', 'Refund queue older than 30 minutes', 'warning'],
          ['Checkout', 'Checkout API p99 above 2 s', 'high'],
          ['Checkout', 'Cart service restarting', 'warning'],
        ],
      },
      ...(db && database
        ? [
            {
              key: 'database',
              schedule: db,
              perDay: 0.6,
              steps: 2,
              channel: 'Ops webhook',
              catalog: [
                ['Postgres cluster', 'Replica lag above 30 s on pg-replica-2', 'high'],
                ['Postgres cluster', 'Connection pool above 90%', 'critical'],
                ['Postgres cluster', 'Autovacuum on orders running for 2 hours', 'warning'],
                ['Postgres cluster', 'Nightly backup took longer than 45 minutes', 'warning'],
              ],
            } satisfies PagePlan,
          ]
        : []),
    ];
    const serviceIds = new Map<string, string>([...serviceList.map((s) => [s.name as string, s.id as string] as const), ...(database ? [['Postgres cluster', database.serviceId] as const] : [])]);
    const from = now - HISTORY_DAYS * DAY;
    const to = now - 3 * HOUR;

    interface Page {
      alert: typeof alerts.$inferInsert;
      paged: string[];
      shadows: string[];
      plan: PagePlan;
      ackVia: string;
    }
    const list: Page[] = [];
    for (const plan of plans) {
      const computed = computeSchedule(plan.schedule, [], new Date(from), new Date(to));
      const count = Math.round(plan.perDay * HISTORY_DAYS);
      for (let i = 0; i < count; i++) {
        let t = between(from, to);
        // Fewer pages at night, like most real services.
        const hour = DateTime.fromMillis(t, { zone: plan.schedule.timezone }).hour;
        if ((hour >= 22 || hour < 7) && random() < 0.6) t = between(from, to);
        const segment = computed.segments.find((s) => s.start <= t && s.end > t);
        if (!segment?.userIds.length) continue;
        const [service, summary, severity] = plan.catalog[Math.floor(random() * plan.catalog.length)]!;
        const sid = serviceIds.get(service);
        if (!sid) continue;
        const responder = segment.userIds[0]!;
        const local = DateTime.fromMillis(t, { zone: dir.get(responder)?.timezone || 'UTC' });
        const night = local.hour >= 22 || local.hour < 7;
        const auto = random() < 0.2;
        const ackAt = auto ? null : t + between(night ? 3 : 1, night ? 14 : 7) * MINUTE;
        const resolvedAt = auto ? t + between(4, 18) * MINUTE : ackAt! + between(8, 150) * MINUTE;
        const shadows = computed.shadow.filter((s) => s.start.getTime() <= t && s.end.getTime() > t).map((s) => s.userId);
        list.push({
          plan,
          paged: segment.userIds,
          shadows: shadows.filter((u) => !segment.userIds.includes(u)),
          ackVia: ['web', 'sms', 'web', 'slack'][Math.floor(random() * 4)]!,
          alert: {
            serviceId: sid,
            dedupKey: `oncall-history-${plan.key}-${i}`,
            summary,
            severity,
            source: 'monitor',
            status: 'resolved',
            acknowledgedBy: ackAt ? responder : null,
            acknowledgedAt: ackAt ? new Date(ackAt) : null,
            resolvedBy: auto ? null : responder,
            resolvedAt: new Date(resolvedAt),
            lastEventAt: new Date(resolvedAt),
            createdAt: new Date(t),
            updatedAt: new Date(resolvedAt),
          },
        });
      }
    }
    // One alert is still being worked on: it carries over from shift to shift in the handoff reports.
    const platformPlan = plans[0]!;
    const searchId = serviceIds.get('Search');
    const lingeringAt = now - 30 * HOUR;
    const holder = computeSchedule(platform, [], new Date(lingeringAt), new Date(lingeringAt + MINUTE)).segments[0]?.userIds ?? [];
    if (searchId && holder[0]) {
      const ackAt = new Date(lingeringAt + 6 * MINUTE);
      list.push({
        plan: platformPlan,
        paged: holder,
        shadows: [],
        ackVia: 'web',
        alert: {
          serviceId: searchId,
          dedupKey: 'oncall-history-search-backlog',
          summary: 'Search indexer backlog above 10,000 documents',
          details: 'The nightly reindex is still catching up after the catalogue import.',
          severity: 'warning',
          source: 'monitor',
          status: 'acknowledged',
          acknowledgedBy: holder[0],
          acknowledgedAt: ackAt,
          lastEventAt: ackAt,
          createdAt: new Date(lingeringAt),
          updatedAt: ackAt,
        },
      });
    }
    list.sort((a, b) => a.alert.createdAt!.getTime() - b.alert.createdAt!.getTime());
    if (!list.length) return 0;

    const inserted = await ctx.db.insert(alerts).values(list.map((p) => p.alert)).returning({ id: alerts.id, dedupKey: alerts.dedupKey });
    const idOf = new Map(inserted.map((r) => [r.dedupKey, r.id]));
    const sent: Array<typeof notifications.$inferInsert> = [];
    const logs: Array<typeof alertLogs.$inferInsert> = [];
    for (const p of list) {
      const alertId = idOf.get(p.alert.dedupKey)!;
      const t = p.alert.createdAt!.getTime();
      const at = (ms: number) => new Date(t + ms);
      logs.push({ alertId, event: 'created', message: createdText('monitor'), createdAt: at(0) });
      const targets = [...(p.plan.channel ? [`channel "${p.plan.channel}"`] : []), ...p.paged.map(nameOf)];
      logs.push({ alertId, event: 'escalated', message: stepPagedText({ step: 0, steps: p.plan.steps, loops: 0 }, targets), meta: { step: 0, loops: 0 }, createdAt: at(1000) });
      for (const userId of p.paged) {
        const pager = pagers.get(userId);
        sent.push({ kind: 'alert', alertId, userId, contactMethodId: pager?.id ?? null, scheduledAt: at(1000), status: 'sent', attempts: 1, sentAt: at(6000), createdAt: at(1000) });
        logs.push({ alertId, event: 'notified', message: `Notified ${nameOf(userId)} via ${pager?.label ?? 'Pager webhook (webhook)'}`, userId, createdAt: at(6000) });
      }
      for (const userId of p.shadows) {
        sent.push({
          kind: 'alert',
          alertId,
          userId,
          contactMethodId: pagers.get(userId)?.id ?? null,
          payload: { shadow: true, scheduleId: p.plan.schedule.id },
          scheduledAt: at(15_000),
          status: 'sent',
          attempts: 1,
          sentAt: at(20_000),
          createdAt: at(15_000),
        });
        logs.push({
          alertId,
          event: 'notified',
          message: `Shadow copy to ${nameOf(userId)} (shadowing ${p.plan.schedule.name})`,
          meta: { shadow: true, scheduleId: p.plan.schedule.id, userId },
          createdAt: at(15_000),
        });
      }
      const by = p.alert.acknowledgedBy ? nameOf(p.alert.acknowledgedBy) : null;
      if (p.alert.acknowledgedAt) {
        logs.push({ alertId, event: 'acknowledged', message: `Acknowledged by ${by} via ${p.ackVia}`, userId: p.alert.acknowledgedBy, createdAt: p.alert.acknowledgedAt });
      }
      if (p.alert.resolvedAt) {
        logs.push(
          p.alert.resolvedBy
            ? { alertId, event: 'resolved', message: `Resolved by ${by} via web`, userId: p.alert.resolvedBy, createdAt: p.alert.resolvedAt }
            : { alertId, event: 'resolved', message: 'Resolved by Opsvorn via monitor recovery', createdAt: p.alert.resolvedAt },
        );
      }
    }
    for (let i = 0; i < sent.length; i += 200) await ctx.db.insert(notifications).values(sent.slice(i, i + 200));
    for (let i = 0; i < logs.length; i += 200) await ctx.db.insert(alertLogs).values(logs.slice(i, i + 200));
    return list.length;
  });

  // --- swaps, cover and overrides --------------------------------------------------------------------
  const upcoming = (s: ScheduleRow, userId: string, after: number) =>
    computeSchedule(s, [], new Date(now), new Date(now + 60 * DAY)).final.find((sh) => sh.userId === userId && sh.start.getTime() >= after);

  await step('a covered shift', async () => {
    const shift = upcoming(payments, grace.id, now + HOUR);
    if (!shift) return;
    const request = await api<Json>('POST', '/oncall/swaps', {
      scheduleId: payments.id,
      kind: 'cover',
      requesterId: grace.id,
      startAt: shift.start.toISOString(),
      endAt: new Date(shift.start.getTime() + 4 * HOUR).toISOString(),
      candidateIds: [katherine.id],
      note: 'Flying back from the customer visit in Austin; I land at 22:00.',
    });
    await acceptSwap(ctx, asUser(katherine.id), request.id);
  });

  await step('a swap request', async () => {
    const mine = upcoming(platform, grace.id, now + MINUTE);
    const theirs =
      mine &&
      computeSchedule(platform, [], new Date(now), new Date(now + 60 * DAY)).final.find(
        (sh) => sh.userId === ada.id && sh.start.getTime() > now && (sh.end <= mine.start || sh.start >= mine.end),
      );
    if (!mine || !theirs) return;
    await api('POST', '/oncall/swaps', {
      scheduleId: platform.id,
      kind: 'swap',
      requesterId: grace.id,
      targetUserId: ada.id,
      startAt: mine.start.toISOString(),
      endAt: mine.end.toISOString(),
      counterStartAt: theirs.start.toISOString(),
      counterEndAt: theirs.end.toISOString(),
      note: 'I am at the customer workshop most of that week. Happy to take yours instead?',
    });
  });

  const gap = await step('a coverage gap', async () => {
    const shift = upcoming(payments, katherine.id, now + DAY);
    if (!shift) return undefined;
    const startAt = new Date(shift.start.getTime() + 15 * HOUR);
    const endAt = new Date(shift.start.getTime() + 21 * HOUR);
    await api('POST', `/schedules/${payments.id}/overrides`, {
      type: 'remove',
      userId: katherine.id,
      startAt: startAt.toISOString(),
      endAt: endAt.toISOString(),
      note: 'Flying to the Denver offsite, no signal on the plane',
    });
    return { start: startAt.getTime(), end: endAt.getTime() };
  });

  await step('an extra responder', async () => {
    let start = DateTime.fromMillis(now, { zone: payments.timezone }).plus({ days: 1 }).set({ hour: 14, minute: 0, second: 0, millisecond: 0 });
    if (gap && start.toMillis() < gap.end && start.plus({ hours: 4 }).toMillis() > gap.start) start = start.plus({ days: 1 });
    await api('POST', `/schedules/${payments.id}/overrides`, {
      type: 'add',
      userId: ada.id,
      startAt: start.toUTC().toISO(),
      endAt: start.plus({ hours: 4 }).toUTC().toISO(),
      note: 'Pairing with Payments on the Stripe API upgrade',
    });
  });

  // --- time off: one already turned into cover requests, one still to sort out ------------------------
  await step('time off', async () => {
    const week = upcoming(platform, alan.id, now + MINUTE);
    if (week) {
      const startAt = DateTime.fromMillis(week.start.getTime(), { zone: 'Europe/London' }).plus({ days: 2 }).startOf('day');
      const off = await api<Json>('POST', '/oncall/time-off', {
        userId: alan.id,
        startAt: startAt.toUTC().toISO(),
        endAt: startAt.plus({ days: 3 }).toUTC().toISO(),
        note: 'Family wedding in Edinburgh',
      });
      await api('POST', `/oncall/time-off/${off.id}/apply`, { mode: 'requests' }).catch((err: unknown) => kit.log(`On-call demo: cover requests skipped (${String(err)})`));
    }
    const away = DateTime.fromMillis(now, { zone: 'America/Chicago' }).plus({ days: 9 }).startOf('day');
    await api('POST', '/oncall/time-off', {
      userId: katherine.id,
      startAt: away.toUTC().toISO(),
      endAt: away.plus({ days: 2 }).toUTC().toISO(),
      note: 'Speaking at SREcon',
    });
  });

  // --- handoff reports for the shift changes of the last days ----------------------------------------
  const handoffs = await step('handoff reports', async () => {
    const due: Array<{ s: ScheduleRow; b: HandoffBoundary; notes: string[] }> = [];
    for (const [s, days, notes] of [
      [platform, 10, PLATFORM_NOTES],
      [payments, 10, PAYMENTS_NOTES],
      ...(db ? [[db, 8, DATABASE_NOTES] as const] : []),
    ] as const) {
      const from = new Date(now - days * DAY);
      const to = new Date(now - MINUTE);
      const c = computeSchedule(s, await overridesFor(ctx, [s.id], from, to), from, to);
      for (const b of handoffBoundaries(c.segments)) if (b.at > from.getTime() + HOUR && b.at < to.getTime()) due.push({ s, b, notes: [...notes] });
    }
    due.sort((x, y) => x.b.at - y.b.at);
    for (const [i, { s, b, notes }] of due.entries()) {
      // Most outgoing people leave a note; the rest of the report is built from what happened.
      if (b.outgoing[0] && random() < 0.7) await saveDraftNotes(ctx, s, b.outgoing[0], notes[i % notes.length]!, new Date(b.at - 2 * HOUR));
      await deliverHandoffs(ctx, new Date(b.at + MINUTE), { lookbackMs: 2 * MINUTE, notify: false, scheduleIds: [s.id] });
    }
    const rows = (await ctx.db.select().from(oncallHandoffs)).filter((r) => r.status === 'delivered');
    const unread = rows.filter((r) => r.incomingIds.includes(ada.id)).sort((x, y) => y.boundaryAt.getTime() - x.boundaryAt.getTime())[0];
    for (const r of rows) {
      if (r.id === unread?.id || !r.incomingIds[0] || !r.deliveredAt) continue;
      const readAt = Math.min(now - MINUTE, r.deliveredAt.getTime() + between(10, 120) * MINUTE);
      await ctx.db
        .update(oncallHandoffs)
        .set({ readAt: new Date(readAt), readBy: r.incomingIds[0] })
        .where(eq(oncallHandoffs.id, r.id));
    }
    return rows.length;
  });

  // Notes for the next shift changes, written by the people handing over.
  await step('draft notes', async () => {
    const next = await nextBoundary(ctx, platform, new Date(now));
    if (next?.outgoing[0]) {
      await saveDraftNotes(ctx, platform, next.outgoing[0], 'Search indexer backlog is still open: the reindex finishes overnight, then resolve it. Nothing else pending.', new Date(now));
    }
    const pay = await nextBoundary(ctx, payments, new Date(now));
    if (pay?.outgoing[0]) {
      await saveDraftNotes(ctx, payments, pay.outgoing[0], 'Keep an eye on Stripe webhook retries: if the refund queue alert fires, retry the stuck refunds from the admin console once Stripe recovers.', new Date(now));
    }
  });

  kit.log(`On-call demo data: ${pages ?? 0} past pages, ${handoffs ?? 0} handoff reports (${Date.now() - started} ms)`);
  return {
    lines: [`On-call:      ${db ? 3 : 2} rotations with handoff reports, swaps, time off and a coverage gap ahead (/on-call)`],
  };
};
