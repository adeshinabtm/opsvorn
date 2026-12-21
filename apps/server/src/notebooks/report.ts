// Scheduled reports: once a week a notebook is frozen, emailed as a page and announced on
// notification channels with a read-only link to the same frozen copy.
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import { DateTime, IANAZone } from 'luxon';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { notebookReports } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { badRequest, errorMessage } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { NOTEBOOK_LIMITS, type NotebookReport, type NotebookReportInput } from '../shared/notebooks';
import { LIGHT_THEME, notebookHtml } from './html';
import { createShare } from './share';
import { freezeContent } from './snapshot';
import { contentOf, loadRow, serializeNotebook } from './store';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export const reportSchema = z.object({
  enabled: z.boolean().default(true),
  weekday: z.number().int().min(0).max(6),
  hour: z.number().int().min(0).max(23),
  timezone: z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone'),
  recipients: z
    .array(z.string().trim().toLowerCase().pipe(z.email('Enter valid email addresses')))
    .max(NOTEBOOK_LIMITS.reportRecipients, `A report goes to at most ${NOTEBOOK_LIMITS.reportRecipients} addresses`)
    .default([]),
  channelIds: z.array(z.string().uuid()).max(10).default([]),
});

type ReportRow = typeof notebookReports.$inferSelect;

/** The first `weekday` (0 = Sunday) at `hour`:00 in `timezone` after `after`. */
export function nextReportRun(r: Pick<NotebookReportInput, 'weekday' | 'hour' | 'timezone'>, after: number): Date {
  const now = DateTime.fromMillis(after, { zone: r.timezone });
  const target = r.weekday === 0 ? 7 : r.weekday;
  let at = now.set({ hour: r.hour, minute: 0, second: 0, millisecond: 0 }).plus({ days: (target - now.weekday + 7) % 7 });
  if (at.toMillis() <= after) at = at.plus({ weeks: 1 });
  return at.toJSDate();
}

function serialize(r: ReportRow): NotebookReport {
  return {
    enabled: r.enabled,
    weekday: r.weekday,
    hour: r.hour,
    timezone: r.timezone,
    recipients: r.recipients,
    channelIds: r.channelIds,
    lastSentAt: r.lastSentAt ? r.lastSentAt.toISOString() : null,
    lastError: r.lastError,
    nextRunAt: r.enabled && r.nextRunAt ? r.nextRunAt.toISOString() : null,
  };
}

export async function loadReport(ctx: Ctx, notebookId: string): Promise<NotebookReport | null> {
  const [r] = await ctx.db.select().from(notebookReports).where(eq(notebookReports.notebookId, notebookId));
  return r ? serialize(r) : null;
}

export async function saveReport(ctx: Ctx, notebookId: string, input: NotebookReportInput, actorId: string | null, now = Date.now()): Promise<NotebookReport> {
  if (input.enabled && !input.recipients.length && !input.channelIds.length) throw badRequest('Add at least one email address or notification channel');
  const values = {
    enabled: input.enabled,
    weekday: input.weekday,
    hour: input.hour,
    timezone: input.timezone,
    recipients: [...new Set(input.recipients)],
    channelIds: [...new Set(input.channelIds)],
    nextRunAt: input.enabled ? nextReportRun(input, now) : null,
    updatedAt: new Date(now),
  };
  const [r] = await ctx.db
    .insert(notebookReports)
    .values({ notebookId, createdById: actorId, ...values })
    .onConflictDoUpdate({ target: notebookReports.notebookId, set: values })
    .returning();
  return serialize(r!);
}

export async function deleteReport(ctx: Ctx, notebookId: string): Promise<boolean> {
  const gone = await ctx.db.delete(notebookReports).where(eq(notebookReports.notebookId, notebookId)).returning({ id: notebookReports.notebookId });
  return gone.length > 0;
}

export interface ReportDelivery {
  /** The frozen read-only page the email and channel posts link to. */
  url: string;
  emailed: number;
  channels: Array<{ channelId: string; name: string; ok: boolean; error?: string }>;
  /** What failed, if anything did; the parts that worked still went out. */
  error: string | null;
}

/** Freezes the notebook now and delivers it to the report's recipients and channels. */
export async function sendReport(ctx: Ctx, notebookId: string, opts: { now?: number; manual?: boolean } = {}): Promise<ReportDelivery> {
  const now = opts.now ?? Date.now();
  const [report] = await ctx.db.select().from(notebookReports).where(eq(notebookReports.notebookId, notebookId));
  if (!report) throw badRequest('Set up the report schedule first');
  if (!report.recipients.length && !report.channelIds.length) throw badRequest('The report has no recipients or channels');
  const row = await loadRow(ctx, notebookId);
  const nb = await serializeNotebook(ctx, row, null);
  const { content, takenAt } = await freezeContent(ctx, contentOf(row), null, { viewer: null, now, width: 620 });
  const share = await createShare(ctx, notebookId, { expiresIn: '30d', createdById: report.createdById, frozen: content, now });
  const base = ctx.config.baseUrl.replace(/\/$/, '');
  const when = DateTime.fromMillis(now, { zone: report.timezone }).toFormat('LLL d, yyyy');
  const errors: string[] = [];

  let emailed = 0;
  if (report.recipients.length) {
    const smtp = (await loadSystemSettings(ctx.db, true)).smtp;
    if (!smtp.host) errors.push('Email is not set up (Settings → Delivery → SMTP)');
    else {
      const html = notebookHtml({ ...content, owner: nb.owner, updatedAt: nb.updatedAt, links: nb.links }, new Map(), {
        theme: LIGHT_THEME,
        zone: report.timezone,
        now,
        baseUrl: base,
        email: true,
        frozenAt: takenAt,
        banner: `${opts.manual ? 'Notebook report' : 'Weekly notebook report'} · data as of ${DateTime.fromISO(takenAt, { zone: report.timezone }).toFormat('LLL d, HH:mm ZZZZ')}`,
        link: { href: share.url, label: 'Open in browser' },
        footer: `Sent by Opsvorn to ${report.recipients.length === 1 ? 'one recipient' : `${report.recipients.length} recipients`}. Change the schedule in the notebook: ${base}/notebooks/${notebookId}`,
      });
      try {
        const transport = nodemailer.createTransport({
          host: smtp.host,
          port: Number(smtp.port ?? 587),
          secure: Boolean(smtp.secure),
          auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
          connectionTimeout: 10_000,
        });
        await transport.sendMail({
          from: smtp.from || smtp.user || 'vigil@localhost',
          to: report.recipients.join(', '),
          subject: `${content.title} · ${when}`,
          text: `${content.title}\n\nThe notebook as of ${when}: ${share.url}\n\nThe link works for 30 days. Open the notebook in Opsvorn: ${base}/notebooks/${notebookId}\n`,
          html,
        });
        emailed = report.recipients.length;
      } catch (err) {
        errors.push(`Email failed: ${errorMessage(err)}`);
      }
    }
  }

  const results = await notifyChannels(
    ctx,
    report.channelIds,
    noticeMessage(ctx, {
      title: `Notebook report: ${content.title}`,
      text: `A read-only snapshot of the notebook as of ${when} (link valid for 30 days).`,
      url: share.url,
      dedupKey: 'notebooks:report',
      fields: [{ name: 'Cells', value: String(content.cells.length) }],
    }),
  );
  for (const r of results) if (!r.ok) errors.push(`${r.name || 'Channel'}: ${r.error ?? 'failed'}`);

  const error = errors.length ? errors.join('; ').slice(0, 1000) : null;
  await ctx.db.update(notebookReports).set({ lastSentAt: new Date(now), lastError: error }).where(eq(notebookReports.notebookId, notebookId));
  return { url: share.url, emailed, channels: results.map((r) => ({ channelId: r.channelId, name: r.name, ok: r.ok, ...(r.error ? { error: r.error } : {}) })), error };
}

/** Sends the reports that are due; each one's next run is booked before it is sent, so a failure never repeats every minute. */
export async function runDueReports(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(notebookReports)
    .where(and(eq(notebookReports.enabled, true), isNotNull(notebookReports.nextRunAt), lte(notebookReports.nextRunAt, new Date(now))))
    .limit(20);
  let sent = 0;
  for (const r of due) {
    const [claimed] = await ctx.db
      .update(notebookReports)
      .set({ nextRunAt: nextReportRun(r, now) })
      .where(and(eq(notebookReports.notebookId, r.notebookId), eq(notebookReports.nextRunAt, r.nextRunAt!)))
      .returning({ id: notebookReports.notebookId });
    if (!claimed) continue;
    try {
      const out = await sendReport(ctx, r.notebookId, { now });
      if (out.error) ctx.log.warn(`notebook report ${r.notebookId} partly failed: ${out.error}`);
      sent++;
    } catch (err) {
      ctx.log.warn(`notebook report ${r.notebookId} failed: ${errorMessage(err)}`);
      await ctx.db.update(notebookReports).set({ lastError: errorMessage(err).slice(0, 1000) }).where(eq(notebookReports.notebookId, r.notebookId));
    }
  }
  return sent;
}

export const reportSummary = (r: Pick<NotebookReportInput, 'weekday' | 'hour' | 'timezone'>) => `${WEEKDAYS[r.weekday]}s at ${String(r.hour).padStart(2, '0')}:00 (${r.timezone})`;
