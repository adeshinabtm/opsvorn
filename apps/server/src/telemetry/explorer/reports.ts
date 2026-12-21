// Scheduled reports: a saved query run on a cron and delivered to notification channels as a
// table (or CSV text in the webhook payload). Each run is kept in explorer_report_runs.
import { CronExpressionParser } from 'cron-parser';
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm';
import { explorerQueries, explorerReportRuns, explorerReports, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels, type ChannelResult } from '../../notify/send';
import type { Role } from '../../shared/types';
import { toCsv } from './csv';
import { NIL_UUID, runSqlQuery, type SqlQueryResult } from './execute';

export type ReportRow = typeof explorerReports.$inferSelect;

const RUNS_KEEP = 50;
const MAX_CSV_CHARS = 1024 * 1024;
const MAX_TEXT_CELL = 60;

/** The next time a cron fires after `after`, in the report's time zone. */
export function nextCronRun(cron: string, timezone: string, after: number): Date {
  return CronExpressionParser.parse(cron, { currentDate: new Date(after), tz: timezone }).next().toDate();
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000)) : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.length > MAX_TEXT_CELL ? `${s.slice(0, MAX_TEXT_CELL - 1)}…` : s;
}

/** A plain-text table that lines up in monospace fonts (chat apps and e-mail render it in a code block). */
export function textTable(result: Pick<SqlQueryResult, 'columns' | 'rows'>, maxRows: number): string {
  const head = result.columns.map((c) => c.name);
  const body = result.rows.slice(0, maxRows).map((r) => r.map(cellText));
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (result.columns[i]?.type === 'number' ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd();
  return [line(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

async function runAs(ctx: Ctx, ownerId: string | null): Promise<{ role: Role; userId: string }> {
  if (!ownerId) return { role: 'viewer', userId: NIL_UUID };
  const [u] = await ctx.db.select({ role: users.role }).from(users).where(eq(users.id, ownerId));
  return u ? { role: u.role as Role, userId: ownerId } : { role: 'viewer', userId: NIL_UUID };
}

export interface ReportRunResult {
  status: 'ok' | 'error' | 'partial';
  rowCount: number;
  elapsedMs: number;
  deliveries: ChannelResult[];
  error: string | null;
}

/** Runs a report now and delivers it; records the run and schedules the next one. */
export async function runReport(ctx: Ctx, report: ReportRow, trigger: 'schedule' | 'manual', now = Date.now()): Promise<ReportRunResult> {
  const started = performance.now();
  let out: ReportRunResult = { status: 'ok', rowCount: 0, elapsedMs: 0, deliveries: [], error: null };
  try {
    const [query] = await ctx.db.select().from(explorerQueries).where(eq(explorerQueries.id, report.queryId));
    if (!query) throw new Error('The saved query of this report no longer exists');
    const who = await runAs(ctx, report.ownerId);
    const result = await runSqlQuery(ctx, {
      sql: query.sql,
      params: { ...query.params, ...report.params },
      from: now - report.rangeMinutes * 60_000,
      to: now,
      limit: report.format === 'csv' ? 10_000 : Math.max(1, report.maxRows),
      ...who,
      source: 'report',
      entityId: report.id,
      queueMs: 60_000,
      timeoutMs: 120_000,
      now,
    });
    out.rowCount = result.rows.length;
    const shown = Math.min(report.maxRows, result.rows.length);
    const csv = report.format === 'csv' ? toCsv(result.columns, result.rows) : null;
    const range = `${new Date(now - report.rangeMinutes * 60_000).toISOString().slice(0, 16).replace('T', ' ')} – ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const msg = noticeMessage(ctx, {
      title: `Report: ${report.name}`,
      text: `${query.name}${query.description ? ` (${query.description})` : ''}\n\n${textTable(result, report.maxRows)}${result.rows.length > shown || result.stats.truncated ? `\n… ${shown} of ${result.stats.truncated ? 'more than ' : ''}${result.rows.length} rows` : ''}`,
      url: `/explorer?q=${query.id}`,
      state: 'test',
      severity: 'info',
      fields: [
        { name: 'Rows', value: `${result.rows.length}${result.stats.truncated ? '+' : ''}` },
        { name: 'Time range', value: range },
      ],
      data: {
        report: { id: report.id, name: report.name, queryId: query.id },
        columns: result.columns,
        rows: result.rows.slice(0, report.maxRows),
        rowCount: result.rows.length,
        truncated: result.stats.truncated,
        ...(csv !== null ? { csv: csv.length > MAX_CSV_CHARS ? csv.slice(0, MAX_CSV_CHARS) : csv, csvTruncated: csv.length > MAX_CSV_CHARS } : {}),
      },
    });
    out.deliveries = await notifyChannels(ctx, report.channelIds, msg);
    const failed = out.deliveries.filter((d) => !d.ok);
    if (failed.length) {
      out.status = failed.length === out.deliveries.length ? 'error' : 'partial';
      out.error = failed.map((d) => `${d.name || d.channelId}: ${d.error ?? 'failed'}`).join('; ');
    }
  } catch (err) {
    out = { ...out, status: 'error', error: errorMessage(err) };
  }
  out.elapsedMs = Math.round(performance.now() - started);
  let next: Date | null = null;
  try {
    next = report.enabled ? nextCronRun(report.cron, report.timezone, now) : null;
  } catch {
    next = null;
  }
  await ctx.db.insert(explorerReportRuns).values({
    reportId: report.id,
    status: out.status,
    trigger,
    rowCount: out.rowCount,
    elapsedMs: out.elapsedMs,
    deliveries: out.deliveries,
    error: out.error?.slice(0, 2000) ?? null,
  });
  await ctx.db
    .update(explorerReports)
    .set({ lastRunAt: new Date(now), lastStatus: out.status, lastError: out.error?.slice(0, 2000) ?? null, ...(trigger === 'schedule' ? { nextRunAt: next } : {}) })
    .where(eq(explorerReports.id, report.id));
  await ctx.db.execute(sql`DELETE FROM ${explorerReportRuns} WHERE ${explorerReportRuns.reportId} = ${report.id} AND ${explorerReportRuns.id} NOT IN (
    SELECT r.id FROM ${explorerReportRuns} r WHERE r.report_id = ${report.id} ORDER BY r.created_at DESC LIMIT ${RUNS_KEEP})`);
  return out;
}

/** Runs the reports that are due (runtime loop). */
export async function runDueReports(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(explorerReports)
    .where(and(eq(explorerReports.enabled, true), lte(explorerReports.nextRunAt, new Date(now))))
    .orderBy(asc(explorerReports.nextRunAt))
    .limit(10);
  for (const r of due) {
    // claim the run first, so a slow delivery is not repeated by the next tick
    let next: Date | null = null;
    try {
      next = nextCronRun(r.cron, r.timezone, now);
    } catch {
      next = null;
    }
    await ctx.db.update(explorerReports).set({ nextRunAt: next }).where(eq(explorerReports.id, r.id));
    await runReport(ctx, { ...r, nextRunAt: next }, 'schedule', now);
  }
  return due.length;
}

export async function reportRuns(ctx: Ctx, reportId: string, limit = 20) {
  return ctx.db.select().from(explorerReportRuns).where(eq(explorerReportRuns.reportId, reportId)).orderBy(desc(explorerReportRuns.createdAt)).limit(limit);
}
