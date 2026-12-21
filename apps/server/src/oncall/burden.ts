import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { alertLogs, alerts, notifications } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeMany, DAY, HOUR, loadSchedules, participantsOf, userDirectory, type ScheduleRow } from './common';
import { holidaysBetween } from './holidays';

// On-call burden: how much each person carried, and how evenly. Hours are split by the person's
// own clock (a 03:00 page is a night page for whoever got it), holidays come from the schedule's
// holiday calendar, and fairness is Jain's index over everyone in the rotation, including people
// who carried nothing.

export const WEIGHTS = { offHour: 1, weekendHour: 1, page: 3, nightPage: 10 } as const;

/** Sent notifications are pruned after 30 days (engine/cleanup.ts); older pages are read from the alert log. */
const NOTIFICATION_HORIZON = 29 * DAY;

export interface HourSplit {
  hours: number;
  business: number;
  offHours: number;
  weekend: number;
  /** Weekday holidays (weekends already count as weekend). */
  holiday: number;
  night: number;
}

const CUTS = [7, 9, 18, 22];

export const isNightHour = (h: number) => h >= 22 || h < 7;

/** Splits [start, end) into business / off-hours / weekend / holiday / night hours in `tz`. */
export function splitHours(start: number, end: number, tz: string, holidays: Set<string> = new Set()): HourSplit {
  const out: HourSplit = { hours: 0, business: 0, offHours: 0, weekend: 0, holiday: 0, night: 0 };
  let t = start;
  while (t < end) {
    const local = DateTime.fromMillis(t, { zone: tz });
    let next = local.startOf('day').plus({ days: 1 }).toMillis();
    for (const h of CUTS) {
      const cut = local.set({ hour: h, minute: 0, second: 0, millisecond: 0 }).toMillis();
      if (cut > t && cut < next) next = cut;
    }
    const stop = Math.min(end, next);
    const hrs = (stop - t) / HOUR;
    const weekend = local.weekday >= 6;
    const holiday = !weekend && holidays.has(local.toISODate()!);
    out.hours += hrs;
    if (!weekend && !holiday && local.hour >= 9 && local.hour < 18) out.business += hrs;
    else out.offHours += hrs;
    if (weekend) out.weekend += hrs;
    if (holiday) out.holiday += hrs;
    if (isNightHour(local.hour)) out.night += hrs;
    t = stop;
  }
  return out;
}

/** Jain's fairness index: 1 when everyone carries the same, 1/n when one person carries everything. */
export function jain(values: number[]): number | null {
  if (!values.length) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  const sumSq = values.reduce((a, b) => a + b * b, 0);
  if (sumSq === 0) return 1;
  return (sum * sum) / (values.length * sumSq);
}

export interface BurdenRow extends HourSplit {
  userId: string;
  name: string;
  email: string;
  timezone: string;
  /** null: pages that did not come through any of the schedules (direct pages). */
  scheduleId: string | null;
  scheduleName: string;
  shifts: number;
  pages: number;
  nightPages: number;
  offHoursPages: number;
  acknowledged: number;
  mttaSeconds: number | null;
  score: number;
}

export interface BurdenReport {
  from: string;
  to: string;
  weights: typeof WEIGHTS;
  rows: BurdenRow[];
  users: Array<Omit<BurdenRow, 'scheduleId' | 'scheduleName'> & { scheduleIds: string[]; share: number }>;
  schedules: Array<{
    id: string;
    name: string;
    timezone: string;
    participants: number;
    hours: number;
    offHours: number;
    pages: number;
    nightPages: number;
    gapHours: number;
    fairness: number | null;
    fairnessHours: number | null;
  }>;
  fairness: number | null;
  totals: { hours: number; offHours: number; pages: number; nightPages: number; mttaSeconds: number | null };
  byDay: Array<{ date: string; pages: number; nightPages: number }>;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const scoreOf = (r: Pick<BurdenRow, 'offHours' | 'weekend' | 'holiday' | 'pages' | 'nightPages'>) =>
  r1(r.offHours * WEIGHTS.offHour + (r.weekend + r.holiday) * WEIGHTS.weekendHour + (r.pages - r.nightPages) * WEIGHTS.page + r.nightPages * WEIGHTS.nightPage);

const emptyRow = (): Omit<BurdenRow, 'userId' | 'name' | 'email' | 'timezone' | 'scheduleId' | 'scheduleName'> => ({
  hours: 0,
  business: 0,
  offHours: 0,
  weekend: 0,
  holiday: 0,
  night: 0,
  shifts: 0,
  pages: 0,
  nightPages: 0,
  offHoursPages: 0,
  acknowledged: 0,
  mttaSeconds: null,
  score: 0,
});

export async function burdenReport(ctx: Ctx, opts: { from: Date; to: Date; scheduleIds?: string[]; userIds?: string[]; tz?: string }): Promise<BurdenReport> {
  const { from, to } = opts;
  const list: ScheduleRow[] = await loadSchedules(ctx, opts.scheduleIds);
  const dir = await userDirectory(ctx);
  const computed = await computeMany(ctx, list, from, to);
  const wanted = (id: string) => dir.has(id) && (!opts.userIds?.length || opts.userIds.includes(id));
  const rows = new Map<string, BurdenRow & { ackSum: number }>();
  const rowFor = (userId: string, s: ScheduleRow | null) => {
    const key = `${userId}|${s?.id ?? ''}`;
    let row = rows.get(key);
    if (!row) {
      const u = dir.get(userId)!;
      row = { ...emptyRow(), userId, name: u.name, email: u.email, timezone: u.timezone || 'UTC', scheduleId: s?.id ?? null, scheduleName: s?.name ?? 'Direct pages', ackSum: 0 };
      rows.set(key, row);
    }
    return row;
  };

  const holidayCache = new Map<string, Set<string>>();
  const holidaysFor = async (calendar: string | null) => {
    if (!calendar) return new Set<string>();
    if (!holidayCache.has(calendar)) {
      const day = (ms: number) => DateTime.fromMillis(ms, { zone: 'utc' }).toISODate()!;
      const days = await holidaysBetween(ctx.db, calendar, day(from.getTime() - DAY), day(to.getTime() + DAY));
      holidayCache.set(calendar, new Set(days.map((d) => d.date)));
    }
    return holidayCache.get(calendar)!;
  };

  const shiftsByUser = new Map<string, Array<{ s: ScheduleRow; start: number; end: number }>>();
  const scheduleStats = new Map<string, { gapHours: number }>();
  for (const s of list) {
    const c = computed.get(s.id)!;
    const holidays = await holidaysFor(s.holidayCalendar);
    for (const p of participantsOf(s)) if (wanted(p)) rowFor(p, s);
    for (const sh of c.final) {
      if (!wanted(sh.userId)) continue;
      const row = rowFor(sh.userId, s);
      const split = splitHours(sh.start.getTime(), sh.end.getTime(), row.timezone, holidays);
      row.shifts += 1;
      for (const k of ['hours', 'business', 'offHours', 'weekend', 'holiday', 'night'] as const) row[k] += split[k];
      const mine = shiftsByUser.get(sh.userId) ?? [];
      mine.push({ s, start: sh.start.getTime(), end: sh.end.getTime() });
      shiftsByUser.set(sh.userId, mine);
    }
    const hasPeople = s.layers.some((l) => l.participants.length);
    scheduleStats.set(s.id, { gapHours: hasPeople ? c.gaps.reduce((sum, g) => sum + (g.end - g.start), 0) / HOUR : 0 });
  }

  // Pages: distinct alerts paged to a person (shadow copies excluded), attributed to the schedule
  // they were on call for at the time.
  const people = [...dir.keys()].filter(wanted);
  const pageRows = people.length
    ? await ctx.db
        .select({ alertId: notifications.alertId, userId: notifications.userId, sentAt: notifications.sentAt })
        .from(notifications)
        .where(
          and(
            eq(notifications.kind, 'alert'),
            eq(notifications.status, 'sent'),
            inArray(notifications.userId, people),
            gte(notifications.sentAt, from),
            lt(notifications.sentAt, to),
            sql`coalesce(${notifications.payload}->>'shadow', 'false') <> 'true'`,
          ),
        )
    : [];
  // The alert log keeps a "notified" row per delivered page for as long as the alert exists, so
  // reports reaching past the notification retention still count those pages. A shadow's copy is
  // logged by the dispatcher like any page; the shadow marker logged next to it rules the pair out.
  const horizon = new Date(Date.now() - NOTIFICATION_HORIZON);
  const loggedRows =
    people.length && from < horizon
      ? await ctx.db
          .select({ alertId: alertLogs.alertId, userId: alertLogs.userId, sentAt: alertLogs.createdAt })
          .from(alertLogs)
          .where(
            and(
              eq(alertLogs.event, 'notified'),
              inArray(alertLogs.userId, people),
              gte(alertLogs.createdAt, from),
              lt(alertLogs.createdAt, to < horizon ? to : horizon),
              sql`not exists (select 1 from alert_logs sh where sh.alert_id = ${alertLogs.alertId} and sh.event = 'notified' and sh.meta->>'shadow' = 'true' and sh.meta->>'userId' = ${alertLogs.userId}::text)`,
            ),
          )
      : [];
  const firstPage = new Map<string, { alertId: number; userId: string; at: number }>();
  for (const p of [...pageRows, ...loggedRows]) {
    if (!p.alertId || !p.userId || !p.sentAt) continue;
    const key = `${p.alertId}|${p.userId}`;
    const cur = firstPage.get(key);
    if (!cur || p.sentAt.getTime() < cur.at) firstPage.set(key, { alertId: p.alertId, userId: p.userId, at: p.sentAt.getTime() });
  }
  const alertIds = [...new Set([...firstPage.values()].map((p) => p.alertId))];
  const acks = new Map<number, { by: string | null; at: number | null }>();
  for (let i = 0; i < alertIds.length; i += 500) {
    const chunk = await ctx.db
      .select({ id: alerts.id, by: alerts.acknowledgedBy, at: alerts.acknowledgedAt })
      .from(alerts)
      .where(inArray(alerts.id, alertIds.slice(i, i + 500)));
    for (const a of chunk) acks.set(a.id, { by: a.by, at: a.at?.getTime() ?? null });
  }
  const tz = opts.tz || 'UTC';
  const byDay = new Map<string, { pages: number; nightPages: number }>();
  const scheduleById = new Map(list.map((s) => [s.id, s]));
  for (const p of firstPage.values()) {
    const shift = shiftsByUser.get(p.userId)?.find((sh) => sh.start <= p.at && sh.end > p.at);
    const row = rowFor(p.userId, shift ? scheduleById.get(shift.s.id)! : null);
    const local = DateTime.fromMillis(p.at, { zone: row.timezone });
    const night = isNightHour(local.hour);
    const holidays = shift ? await holidaysFor(shift.s.holidayCalendar) : new Set<string>();
    const business = local.weekday < 6 && !holidays.has(local.toISODate()!) && local.hour >= 9 && local.hour < 18;
    row.pages += 1;
    if (night) row.nightPages += 1;
    if (!business) row.offHoursPages += 1;
    const ack = acks.get(p.alertId);
    if (ack?.by === p.userId && ack.at !== null) {
      row.acknowledged += 1;
      row.ackSum += Math.max(0, ack.at - p.at) / 1000;
    }
    const day = DateTime.fromMillis(p.at, { zone: tz }).toISODate()!;
    const d = byDay.get(day) ?? { pages: 0, nightPages: 0 };
    d.pages += 1;
    if (night) d.nightPages += 1;
    byDay.set(day, d);
  }

  const outRows: BurdenRow[] = [...rows.values()].map(({ ackSum, ...r }) => {
    const row: BurdenRow = {
      ...r,
      hours: r1(r.hours),
      business: r1(r.business),
      offHours: r1(r.offHours),
      weekend: r1(r.weekend),
      holiday: r1(r.holiday),
      night: r1(r.night),
      mttaSeconds: r.acknowledged ? Math.round(ackSum / r.acknowledged) : null,
    };
    row.score = scoreOf(r);
    return row;
  });
  outRows.sort((a, b) => b.score - a.score || b.hours - a.hours || a.name.localeCompare(b.name));

  // Per-user totals across schedules.
  const totalsByUser = new Map<string, BurdenReport['users'][number] & { ackSum: number }>();
  for (const r of outRows) {
    const t =
      totalsByUser.get(r.userId) ??
      ({ ...emptyRow(), userId: r.userId, name: r.name, email: r.email, timezone: r.timezone, scheduleIds: [], share: 0, ackSum: 0 } as BurdenReport['users'][number] & { ackSum: number });
    for (const k of ['hours', 'business', 'offHours', 'weekend', 'holiday', 'night', 'shifts', 'pages', 'nightPages', 'offHoursPages', 'acknowledged'] as const) t[k] += r[k];
    t.ackSum += (r.mttaSeconds ?? 0) * r.acknowledged;
    if (r.scheduleId) t.scheduleIds.push(r.scheduleId);
    totalsByUser.set(r.userId, t);
  }
  const users = [...totalsByUser.values()].map(({ ackSum, ...t }) => ({
    ...t,
    hours: r1(t.hours),
    business: r1(t.business),
    offHours: r1(t.offHours),
    weekend: r1(t.weekend),
    holiday: r1(t.holiday),
    night: r1(t.night),
    mttaSeconds: t.acknowledged ? Math.round(ackSum / t.acknowledged) : null,
    score: scoreOf(t),
  }));
  const totalScore = users.reduce((sum, u) => sum + u.score, 0);
  for (const u of users) u.share = totalScore ? Math.round((u.score / totalScore) * 1000) / 10 : 0;
  users.sort((a, b) => b.score - a.score || b.hours - a.hours || a.name.localeCompare(b.name));

  const schedules = list.map((s) => {
    const mine = outRows.filter((r) => r.scheduleId === s.id);
    const sum = (k: 'hours' | 'offHours' | 'pages' | 'nightPages') => r1(mine.reduce((acc, r) => acc + r[k], 0));
    return {
      id: s.id,
      name: s.name,
      timezone: s.timezone,
      participants: mine.length,
      hours: sum('hours'),
      offHours: sum('offHours'),
      pages: sum('pages'),
      nightPages: sum('nightPages'),
      gapHours: r1(scheduleStats.get(s.id)?.gapHours ?? 0),
      fairness: mine.length ? jain(mine.map((r) => r.score)) : null,
      fairnessHours: mine.length ? jain(mine.map((r) => r.hours)) : null,
    };
  });
  const acked = users.reduce((sum, u) => sum + u.acknowledged, 0);
  const ackTotal = users.reduce((sum, u) => sum + (u.mttaSeconds ?? 0) * u.acknowledged, 0);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    weights: WEIGHTS,
    rows: outRows,
    users,
    schedules,
    fairness: users.length ? jain(users.map((u) => u.score)) : null,
    totals: {
      hours: r1(users.reduce((sum, u) => sum + u.hours, 0)),
      offHours: r1(users.reduce((sum, u) => sum + u.offHours, 0)),
      pages: users.reduce((sum, u) => sum + u.pages, 0),
      nightPages: users.reduce((sum, u) => sum + u.nightPages, 0),
      mttaSeconds: acked ? Math.round(ackTotal / acked) : null,
    },
    byDay: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, d]) => ({ date, ...d })),
  };
}

/** CSV cell: quoted when needed, and never starting like a spreadsheet formula. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function burdenCsv(report: BurdenReport): string {
  const header = [
    'user',
    'email',
    'schedule',
    'hours',
    'business_hours',
    'off_hours',
    'weekend_hours',
    'holiday_hours',
    'night_hours',
    'shifts',
    'pages',
    'night_pages',
    'off_hours_pages',
    'acknowledged',
    'mtta_seconds',
    'score',
  ];
  const lines = report.rows.map((r) =>
    [
      r.name,
      r.email,
      r.scheduleName,
      r.hours,
      r.business,
      r.offHours,
      r.weekend,
      r.holiday,
      r.night,
      r.shifts,
      r.pages,
      r.nightPages,
      r.offHoursPages,
      r.acknowledged,
      r.mttaSeconds ?? '',
      r.score,
    ]
      .map(csvCell)
      .join(','),
  );
  return `${[header.join(','), ...lines].join('\r\n')}\r\n`;
}
