// SLO reports: for a period (week, month or quarter in the report's timezone), every SLO in scope
// with its SLI, whether the objective was met, the budget consumed, the worst days, incidents and
// SLO alerts. Scheduled reports run when a period ends and post a summary to their channels.
import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { alerts, incidents, services, sloReportRuns, sloReports, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { incidentKey } from '../shared/incidents';
import { allowedErrorRate, formatSli, pct, type CalendarUnit, type SloReportData, type SloReportRow, type SloReportScope } from '../shared/slo';
import { n, type SloDb } from './db';
import type { SloRow } from './sources';
import { periodTotals, sliceMinutesOf, sloHistory } from './status';
import { calendarPeriod, MINUTE, previousPeriod, validTimezone } from './window';

export type ReportRow = typeof sloReports.$inferSelect;
export type ReportRunRow = typeof sloReportRuns.$inferSelect;

export const REPORT_SCHEDULES = ['weekly', 'monthly', 'quarterly'] as const;
const UNIT: Record<string, CalendarUnit> = { weekly: 'week', monthly: 'month', quarterly: 'quarter' };
const RUNS_KEPT = 60;
const MAX_SLOS = 500;

export const reportUnit = (schedule: string): CalendarUnit => UNIT[schedule] ?? 'month';

/** A report runs when the current period ends, and then covers that period. */
export function nextReportRun(r: Pick<ReportRow, 'schedule' | 'timezone'>, now: number): number {
  return calendarPeriod(reportUnit(r.schedule), validTimezone(r.timezone), now).to;
}

/** The last complete period before `now`. */
export function lastReportPeriod(r: Pick<ReportRow, 'schedule' | 'timezone'>, now: number) {
  return previousPeriod(reportUnit(r.schedule), validTimezone(r.timezone), now);
}

/** The period containing `now` (a report "so far"). */
export function currentReportPeriod(r: Pick<ReportRow, 'schedule' | 'timezone'>, now: number) {
  return calendarPeriod(reportUnit(r.schedule), validTimezone(r.timezone), now);
}

export async function scopeSlos(db: SloDb, scope: SloReportScope | null | undefined): Promise<SloRow[]> {
  const s = scope ?? {};
  const all = await db.db.select().from(slos).orderBy(asc(slos.name));
  const tags = (s.tags ?? []).map((t) => t.toLowerCase());
  return all
    .filter((x) => {
      if (s.sloIds?.length && !s.sloIds.includes(x.id)) return false;
      if (s.serviceId && x.serviceId !== s.serviceId) return false;
      if (s.team && (x.team ?? '').toLowerCase() !== s.team.toLowerCase()) return false;
      if (tags.length && !tags.every((t) => x.tags.some((y) => y.toLowerCase() === t))) return false;
      return true;
    })
    .slice(0, MAX_SLOS);
}

async function reportRow(db: SloDb, slo: SloRow, service: string | null, period: { from: number; to: number }, now: number): Promise<SloReportRow> {
  const end = Math.min(period.to, now);
  const totals = await periodTotals(db, slo, period.from, end, now);
  const bad = Math.max(0, totals.total - totals.good);
  const allowed = allowedErrorRate(slo.target);
  const sliceMinutes = sliceMinutesOf(slo);
  let budgetConsumed: number | null = null;
  if (totals.total > 0)
    budgetConsumed =
      sliceMinutes === null ? bad / totals.total / allowed : bad / Math.max(1e-9, (allowed * Math.max(0, period.to - period.from - totals.correctedMs)) / (sliceMinutes * MINUTE));
  const days = end > period.from ? await sloHistory(db, slo, { from: period.from, to: end, bucket: 'day', now }) : [];
  const worstDays = days
    .filter((d): d is typeof d & { sli: number } => d.sli !== null && d.sli < slo.target)
    .sort((a, b) => a.sli - b.sli)
    .slice(0, 3)
    .map((d) => ({ day: d.day ?? new Date(d.t).toISOString().slice(0, 10), sli: d.sli }));
  const from = new Date(period.from);
  const to = new Date(end);
  const inc = slo.serviceId
    ? await db.db
        .select({ id: incidents.id, number: incidents.number, title: incidents.title, severity: incidents.severity, createdAt: incidents.createdAt })
        .from(incidents)
        .where(and(gte(incidents.createdAt, from), lt(incidents.createdAt, to), sql`${incidents.serviceIds} @> ${JSON.stringify([slo.serviceId])}::jsonb`))
        .orderBy(desc(incidents.createdAt))
        .limit(10)
    : [];
  const [al] = await db.db
    .select({ c: sql<number>`count(*)::int` })
    .from(alerts)
    .where(and(eq(alerts.source, 'slo'), sql`${alerts.meta}->>'sloId' = ${slo.id}`, gte(alerts.createdAt, from), lt(alerts.createdAt, to)));
  return {
    sloId: slo.id,
    name: slo.name,
    service,
    team: slo.team,
    target: slo.target,
    sli: totals.total > 0 ? (totals.good / totals.total) * 100 : null,
    met: budgetConsumed === null ? null : budgetConsumed <= 1 + 1e-9,
    good: totals.good,
    total: totals.total,
    budgetConsumed,
    worstDays,
    incidents: inc.map((i) => ({ id: i.id, ref: incidentKey(i.number), title: i.title, severity: i.severity, createdAt: i.createdAt.getTime() })),
    alerts: n(al?.c),
  };
}

/** Report data for the SLOs in `scope` over `period`. */
export async function buildReport(db: SloDb, scope: SloReportScope | null | undefined, period: { from: number; to: number; label: string }, now = Date.now()): Promise<SloReportData> {
  const list = await scopeSlos(db, scope);
  const ids = [...new Set(list.map((s) => s.serviceId).filter((x): x is string => !!x))];
  const names = new Map((ids.length ? await db.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, ids)) : []).map((s) => [s.id, s.name]));
  const rows: SloReportRow[] = [];
  for (const s of list) rows.push(await reportRow(db, s, s.serviceId ? (names.get(s.serviceId) ?? null) : null, period, now));
  return {
    period,
    slos: rows,
    summary: {
      slos: rows.length,
      met: rows.filter((r) => r.met === true).length,
      missed: rows.filter((r) => r.met === false).length,
      noData: rows.filter((r) => r.met === null).length,
    },
  };
}

/** Runs a report for its last complete period (or `period`), stores the run and posts it to the report's channels. */
export async function runReport(ctx: Ctx, report: ReportRow, now = Date.now(), period = lastReportPeriod(report, now)): Promise<ReportRunRow> {
  const data = await buildReport(ctx, report.scope, period, now);
  const [run] = await ctx.db
    .insert(sloReportRuns)
    .values({ reportId: report.id, periodFrom: new Date(period.from), periodTo: new Date(period.to), data })
    .returning();
  await ctx.db
    .update(sloReports)
    .set({ lastRunAt: new Date(now), nextRunAt: new Date(nextReportRun(report, now)) })
    .where(eq(sloReports.id, report.id));
  const old = await ctx.db
    .select({ id: sloReportRuns.id })
    .from(sloReportRuns)
    .where(eq(sloReportRuns.reportId, report.id))
    .orderBy(desc(sloReportRuns.createdAt))
    .offset(RUNS_KEPT);
  if (old.length)
    await ctx.db.delete(sloReportRuns).where(
      inArray(
        sloReportRuns.id,
        old.map((o) => o.id),
      ),
    );
  if (report.channelIds.length) {
    const s = data.summary;
    const missed = data.slos.filter((r) => r.met === false);
    try {
      await notifyChannels(
        ctx,
        report.channelIds,
        noticeMessage(ctx, {
          title: `SLO report: ${report.name} (${period.label})`,
          text:
            `${s.met} of ${s.slos} SLO${s.slos === 1 ? '' : 's'} met their objective` +
            (s.missed ? `, ${s.missed} missed` : '') +
            (s.noData ? `, ${s.noData} without data` : '') +
            '.' +
            (missed.length ? `\nMissed: ${missed.map((r) => `${r.name} (${formatSli(r.sli)} < ${r.target}%)`).join('; ')}` : ''),
          url: `/slos/reports/${report.id}?run=${run!.id}`,
          state: s.missed ? 'degraded' : 'up',
          severity: s.missed ? 'warning' : 'info',
          fields: data.slos.slice(0, 10).map((r) => ({
            name: r.name,
            value: `${formatSli(r.sli)} (target ${r.target}%)${r.budgetConsumed !== null ? ` · ${pct(Math.max(0, r.budgetConsumed))} of the budget used` : ''}`,
          })),
          dedupKey: `slo-report:${report.id}:${period.from}`,
        }),
      );
    } catch (err) {
      ctx.log.warn(`SLO report "${report.name}" notification failed: ${errorMessage(err)}`);
    }
  }
  return run!;
}

/** Runs scheduled reports whose period has ended. */
export async function reportsTick(ctx: Ctx, now = Date.now()): Promise<number> {
  let ran = 0;
  for (const r of await ctx.db.select().from(sloReports).where(eq(sloReports.enabled, true))) {
    if (!r.nextRunAt) {
      await ctx.db
        .update(sloReports)
        .set({ nextRunAt: new Date(nextReportRun(r, now)) })
        .where(eq(sloReports.id, r.id));
      continue;
    }
    if (r.nextRunAt.getTime() > now) continue;
    try {
      await runReport(ctx, r, now);
      ran++;
    } catch (err) {
      ctx.log.error(`SLO report "${r.name}" failed: ${errorMessage(err)}`);
    }
  }
  return ran;
}

const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : String(v);
  // text starting like a formula is neutralised for spreadsheets
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function reportCsv(data: SloReportData): string {
  const head = ['slo', 'service', 'team', 'target', 'sli', 'met', 'good', 'total', 'budget_consumed', 'alerts', 'incidents', 'worst_day', 'worst_day_sli'];
  const lines = data.slos.map((r) =>
    [
      r.name,
      r.service,
      r.team,
      r.target,
      r.sli === null ? '' : r.sli.toFixed(4),
      r.met === null ? '' : r.met ? 'yes' : 'no',
      Math.round(r.good),
      Math.round(r.total),
      r.budgetConsumed === null ? '' : r.budgetConsumed.toFixed(4),
      r.alerts,
      r.incidents.map((i) => i.ref).join(' '),
      r.worstDays[0]?.day ?? '',
      r.worstDays[0] ? r.worstDays[0].sli.toFixed(4) : '',
    ]
      .map(csvCell)
      .join(','),
  );
  return [head.join(','), ...lines].join('\n') + '\n';
}
