// Scheduled dashboard reports: a dashboard rendered on a schedule (daily, weekly, monthly or cron, in
// the report's time zone), emailed with a PDF and PNG (headless browser) or SVG charts, plus CSV data
// of every widget, and announced on notification channels with a link to a 30-day image.
import { CronExpressionParser } from 'cron-parser';
import { and, desc, eq, inArray, isNotNull, lte, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';
import { audit, parse, UUID_RE } from '../api/helpers';
import { channels, dashboardReportDeliveries, dashboardReports, dashboards, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, notFound } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { relativeRangeMs, VARIABLE_NAME_RE } from '../shared/dashboards';
import {
  describeSchedule,
  REPORT_FORMATS,
  REPORT_FREQUENCIES,
  SHARE_KINDS_OFF_BY_DEFAULT,
  SHARE_LIMITS,
  type DashboardReport,
  type DeliveryStatus,
  type ReportChannelResult,
  type ReportDelivery,
  type ReportSchedule,
} from '../shared/dashshare';
import { sendEach, smtpSettings, type MailAttachment } from './mail';
import { browserCapture, csvAttachments, dashboardSvg, rangeLabel, renderWidgets, reportEmailHtml, reportEmailText, slug, wantsBrowser, type ReportEmail } from './render';
import { dashboardUrl, dashboardValues, snapshotUrl, storeSnapshot, toChannelResults } from './snapshots';
import { findDashboard, requireDashboard } from './versions';

const DAY = 86_400_000;
const MAX_RANGE_MS = 90 * DAY;
/** Deliveries kept per report. */
const DELIVERIES_KEPT = 100;

type ReportRow = typeof dashboardReports.$inferSelect;
type DeliveryRow = typeof dashboardReportDeliveries.$inferSelect;

// ---------------------------------------------------------------- schedules

/** Why `cron` cannot schedule a report, or null. Reports run at most hourly: the minute is one number. */
export function cronProblem(cron: string, timezone: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return 'Use five cron fields: minute hour day-of-month month day-of-week';
  if (!/^\d{1,2}$/.test(fields[0]!) || Number(fields[0]) > 59) return 'Reports run at most once an hour: set the minute field to one number (0-59)';
  try {
    CronExpressionParser.parse(fields.join(' '), { currentDate: new Date(), tz: timezone }).next();
  } catch (err) {
    return `Invalid cron expression: ${errorMessage(err)}`;
  }
  return null;
}

const zone = z
  .string()
  .trim()
  .min(1)
  .refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone');

export const scheduleSchema = z
  .object({
    frequency: z.enum(REPORT_FREQUENCIES),
    hour: z.number().int().min(0).max(23).default(9),
    minute: z.number().int().min(0).max(59).default(0),
    weekday: z.number().int().min(0).max(6).default(1),
    monthday: z.number().int().min(1).max(31).default(1),
    cron: z.string().trim().max(100).default(''),
    timezone: zone.default('UTC'),
  })
  .superRefine((s, c) => {
    if (s.frequency !== 'cron') return;
    const problem = cronProblem(s.cron, s.timezone);
    if (problem) c.addIssue({ code: 'custom', path: ['cron'], message: problem });
  });

/** The first run of `s` strictly after `after`. */
export function nextRunAt(s: ReportSchedule, after: number): Date {
  if (s.frequency === 'cron') return CronExpressionParser.parse(s.cron, { currentDate: new Date(after), tz: s.timezone }).next().toDate();
  const now = DateTime.fromMillis(after, { zone: s.timezone });
  const at = (dt: DateTime) => dt.set({ hour: s.hour, minute: s.minute, second: 0, millisecond: 0 });
  if (s.frequency === 'daily') {
    let next = at(now);
    if (next.toMillis() <= after) next = at(now.plus({ days: 1 }));
    return next.toJSDate();
  }
  if (s.frequency === 'weekly') {
    const target = s.weekday === 0 ? 7 : s.weekday;
    let next = at(now.plus({ days: (target - now.weekday + 7) % 7 }));
    if (next.toMillis() <= after) next = at(now.plus({ days: ((target - now.weekday + 7) % 7) + 7 }));
    return next.toJSDate();
  }
  const inMonth = (m: DateTime) => at(m.set({ day: Math.min(s.monthday, m.daysInMonth ?? 28) }));
  let next = inMonth(now.startOf('month'));
  if (next.toMillis() <= after) next = inMonth(now.startOf('month').plus({ months: 1 }));
  return next.toJSDate();
}

/** "Last 7 days" for "7d". */
export function rangeName(key: string): string {
  const m = /^(\d+)([mhdw])$/.exec(key);
  if (!m) return key;
  const n = Number(m[1]);
  const unit = { m: 'minute', h: 'hour', d: 'day', w: 'week' }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return n === 1 ? `Last ${unit}` : `Last ${n} ${unit}s`;
}

// ---------------------------------------------------------------- reports

const rangeField = z
  .string()
  .trim()
  .refine((r) => {
    const ms = relativeRangeMs(r);
    return ms !== null && ms <= MAX_RANGE_MS;
  }, 'Pick a range of at most 90 days, like 1d or 7d');

const recipientsField = z
  .array(z.string().trim().toLowerCase().pipe(z.email('Enter valid email addresses')))
  .max(SHARE_LIMITS.reportRecipients, `A report goes to at most ${SHARE_LIMITS.reportRecipients} addresses`);
const channelsField = z.array(z.string().regex(UUID_RE, 'Invalid channel id')).max(SHARE_LIMITS.reportChannels, `A report goes to at most ${SHARE_LIMITS.reportChannels} channels`);
const variablesField = z.record(z.string().regex(VARIABLE_NAME_RE, 'Invalid variable name'), z.string().max(200)).refine((v) => Object.keys(v).length <= 50, 'Too many variables');

export const reportSchema = z.object({
  dashboardId: z.string().regex(UUID_RE, 'Invalid dashboard id'),
  name: z.string().trim().min(1, 'Name the report').max(SHARE_LIMITS.name),
  schedule: scheduleSchema,
  range: rangeField.default('1d'),
  variables: variablesField.default({}),
  recipients: recipientsField.default([]),
  channelIds: channelsField.default([]),
  format: z.enum(REPORT_FORMATS).default('auto'),
  enabled: z.boolean().default(true),
});

/** Every field optional and without defaults: a PATCH changes only what it names. */
export const reportPatchSchema = z.object({
  name: z.string().trim().min(1, 'Name the report').max(SHARE_LIMITS.name).optional(),
  schedule: scheduleSchema.optional(),
  range: rangeField.optional(),
  variables: variablesField.optional(),
  recipients: recipientsField.optional(),
  channelIds: channelsField.optional(),
  format: z.enum(REPORT_FORMATS).optional(),
  enabled: z.boolean().optional(),
});

function serializeDelivery(ctx: Ctx, r: DeliveryRow, format: string | null): ReportDelivery {
  return {
    id: r.id,
    reportId: r.reportId,
    at: r.at.toISOString(),
    trigger: r.trigger === 'manual' ? 'manual' : 'schedule',
    status: r.status as DeliveryStatus,
    renderer: r.renderer === 'browser' ? 'browser' : 'svg',
    emailed: r.emailed,
    channels: r.channels,
    attachments: r.attachments,
    error: r.error,
    durationMs: r.durationMs,
    imageUrl: r.snapshotId && format ? snapshotUrl(ctx, r.snapshotId, format) : null,
  };
}

async function serialize(ctx: Ctx, rows: ReportRow[]): Promise<DashboardReport[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const dashIds = [...new Set(rows.map((r) => r.dashboardId))];
  const userIds = [...new Set(rows.map((r) => r.createdById).filter((x): x is string => Boolean(x)))];
  const [titles, names, counts] = await Promise.all([
    ctx.db.select({ id: dashboards.id, title: dashboards.title }).from(dashboards).where(inArray(dashboards.id, dashIds)),
    userIds.length ? ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([]),
    ctx.db
      .select({ id: dashboardReportDeliveries.reportId, n: sql<number>`count(*)::int` })
      .from(dashboardReportDeliveries)
      .where(inArray(dashboardReportDeliveries.reportId, ids))
      .groupBy(dashboardReportDeliveries.reportId),
  ]);
  return rows.map((r) => {
    const title = titles.find((t) => t.id === r.dashboardId)?.title;
    return {
      id: r.id,
      dashboardId: r.dashboardId,
      dashboard: title === undefined ? null : { id: r.dashboardId, title },
      name: r.name,
      schedule: r.schedule,
      range: r.range,
      variables: r.variables,
      recipients: r.recipients,
      channelIds: r.channelIds,
      format: (REPORT_FORMATS as readonly string[]).includes(r.format) ? (r.format as DashboardReport['format']) : 'auto',
      enabled: r.enabled,
      createdBy: r.createdById ? { id: r.createdById, name: names.find((u) => u.id === r.createdById)?.name ?? 'Unknown user' } : null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      nextRunAt: r.enabled && r.nextRunAt ? r.nextRunAt.toISOString() : null,
      lastRunAt: r.lastRunAt ? r.lastRunAt.toISOString() : null,
      lastStatus: (r.lastStatus as DeliveryStatus | null) ?? null,
      lastError: r.lastError,
      deliveries: Number(counts.find((c) => c.id === r.id)?.n ?? 0),
    };
  });
}

async function reportRow(ctx: Ctx, id: string): Promise<ReportRow> {
  if (!UUID_RE.test(id)) throw notFound('Report');
  const [r] = await ctx.db.select().from(dashboardReports).where(eq(dashboardReports.id, id));
  if (!r) throw notFound('Report');
  return r;
}

export async function loadReport(ctx: Ctx, id: string): Promise<DashboardReport> {
  return (await serialize(ctx, [await reportRow(ctx, id)]))[0]!;
}

export async function listReports(ctx: Ctx, f: { dashboardId?: string } = {}): Promise<DashboardReport[]> {
  const conds: SQL[] = [];
  if (f.dashboardId) conds.push(eq(dashboardReports.dashboardId, f.dashboardId));
  const rows = await ctx.db
    .select()
    .from(dashboardReports)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(dashboardReports.createdAt))
    .limit(500);
  return serialize(ctx, rows);
}

/** Rejects variables the dashboard does not have and channels that do not exist. */
async function checkTargets(ctx: Ctx, variables: Record<string, string>, channelIds: string[], dashboardVariables: string[]): Promise<void> {
  const unknown = Object.keys(variables).filter((k) => !dashboardVariables.includes(k));
  if (unknown.length) throw badRequest(`The dashboard has no variable ${unknown.map((k) => `$${k}`).join(', ')}`);
  if (channelIds.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    const missing = channelIds.filter((id) => !found.some((c) => c.id === id));
    if (missing.length) throw badRequest(`Unknown notification channel ${missing[0]}`);
  }
}

const needsDestination = (recipients: string[], channelIds: string[]) => {
  if (!recipients.length && !channelIds.length) throw badRequest('Add at least one email recipient or notification channel');
};

export async function createReport(ctx: Ctx, req: FastifyRequest, body: unknown): Promise<DashboardReport> {
  const input = parse(reportSchema, body);
  const d = await requireDashboard(ctx, input.dashboardId);
  const recipients = [...new Set(input.recipients)];
  const channelIds = [...new Set(input.channelIds)];
  needsDestination(recipients, channelIds);
  await checkTargets(
    ctx,
    input.variables,
    channelIds,
    d.variables.map((v) => v.name),
  );
  const [{ n } = { n: 0 }] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(dashboardReports)
    .where(eq(dashboardReports.dashboardId, d.id));
  if (Number(n) >= 20) throw badRequest('A dashboard can have at most 20 reports');
  const now = new Date();
  const schedule = input.schedule as ReportSchedule;
  const [row] = await ctx.db
    .insert(dashboardReports)
    .values({
      dashboardId: d.id,
      name: input.name,
      schedule,
      range: input.range,
      variables: input.variables,
      recipients,
      channelIds,
      format: input.format,
      enabled: input.enabled,
      createdById: req.user?.id ?? null,
      createdAt: now,
      updatedAt: now,
      nextRunAt: input.enabled ? nextRunAt(schedule, now.getTime()) : null,
    })
    .returning();
  await audit(ctx, req, 'create', 'dashboard_report', row!.id, { dashboardId: d.id, title: d.title, name: input.name, schedule: describeSchedule(schedule) });
  return (await serialize(ctx, [row!]))[0]!;
}

export async function updateReport(ctx: Ctx, req: FastifyRequest, id: string, body: unknown): Promise<DashboardReport> {
  const input = parse(reportPatchSchema, body);
  const prev = await reportRow(ctx, id);
  const d = await findDashboard(ctx, prev.dashboardId);
  const recipients = input.recipients ? [...new Set(input.recipients)] : prev.recipients;
  const channelIds = input.channelIds ? [...new Set(input.channelIds)] : prev.channelIds;
  needsDestination(recipients, channelIds);
  if (input.variables || input.channelIds)
    await checkTargets(ctx, input.variables ?? {}, input.channelIds ? channelIds : [], d ? d.variables.map((v) => v.name) : Object.keys(input.variables ?? {}));
  const schedule = (input.schedule as ReportSchedule | undefined) ?? prev.schedule;
  const enabled = input.enabled ?? prev.enabled;
  const now = Date.now();
  const rescheduled = input.schedule !== undefined || (enabled && !prev.enabled) || (enabled && !prev.nextRunAt);
  const [row] = await ctx.db
    .update(dashboardReports)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.range !== undefined ? { range: input.range } : {}),
      ...(input.variables !== undefined ? { variables: input.variables } : {}),
      ...(input.format !== undefined ? { format: input.format } : {}),
      schedule,
      recipients,
      channelIds,
      enabled,
      updatedAt: new Date(now),
      nextRunAt: !enabled ? null : rescheduled ? nextRunAt(schedule, now) : prev.nextRunAt,
    })
    .where(eq(dashboardReports.id, id))
    .returning();
  await audit(ctx, req, 'update', 'dashboard_report', id, { dashboardId: prev.dashboardId, name: row!.name, enabled });
  return (await serialize(ctx, [row!]))[0]!;
}

export async function deleteReport(ctx: Ctx, req: FastifyRequest, id: string): Promise<void> {
  const prev = await reportRow(ctx, id);
  await ctx.db.delete(dashboardReports).where(eq(dashboardReports.id, id));
  await audit(ctx, req, 'delete', 'dashboard_report', id, { dashboardId: prev.dashboardId, name: prev.name });
}

export async function listDeliveries(ctx: Ctx, reportId: string, limit = 50): Promise<ReportDelivery[]> {
  await reportRow(ctx, reportId);
  const rows = await ctx.db
    .select({ d: dashboardReportDeliveries, format: sql<string | null>`(select format from dashboard_snapshots s where s.id = ${dashboardReportDeliveries.snapshotId})` })
    .from(dashboardReportDeliveries)
    .where(eq(dashboardReportDeliveries.reportId, reportId))
    .orderBy(desc(dashboardReportDeliveries.at))
    .limit(Math.min(200, Math.max(1, limit)));
  return rows.map((r) => serializeDelivery(ctx, r.d, r.format));
}

// ---------------------------------------------------------------- sending

const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface SendOptions {
  trigger: 'schedule' | 'manual';
  /** End of the covered range (default now). */
  now?: number;
}

/**
 * Renders and delivers one report. Never throws for delivery problems: they end up in the delivery
 * row (`partial` when some destination got it, `failed` when none did).
 */
export async function sendReport(ctx: Ctx, reportId: string, o: SendOptions): Promise<ReportDelivery> {
  const started = Date.now();
  const r = await reportRow(ctx, reportId);
  const now = o.now ?? started;
  const errors: string[] = [];
  const notes: string[] = [];
  let emailed = 0;
  let channelResults: ReportChannelResult[] = [];
  let attachments: string[] = [];
  let renderer: 'browser' | 'svg' = 'svg';
  let snapshot: { id: string; format: string } | null = null;
  const d = await findDashboard(ctx, r.dashboardId);
  if (!d) errors.push('The dashboard no longer exists');
  else {
    try {
      const zone = r.schedule.timezone;
      const to = now;
      const from = now - (relativeRangeMs(r.range) ?? DAY);
      const values = dashboardValues(d, r.variables);
      const hiddenKinds = [...SHARE_KINDS_OFF_BY_DEFAULT];
      const items = await renderWidgets(ctx, { dashboard: d, from, to, values, hiddenKinds });
      let pdf: Buffer | null = null;
      let png: Buffer | null = null;
      if (wantsBrowser(ctx, r.format)) {
        try {
          const cap = await browserCapture(ctx, { dashboardId: d.id, values, from, to, hiddenKinds, theme: 'light', pdf: r.format !== 'png', png: true });
          pdf = cap.pdf;
          png = cap.png;
          renderer = 'browser';
        } catch (err) {
          notes.push(`The browser could not render this report, so charts are drawn as SVG (${short(errorMessage(err).split('\n')[0]!, 160)}).`);
        }
      }
      const range = rangeLabel(from, to, zone);
      const svg = png ? null : dashboardSvg(items, { title: d.title, subtitle: `${r.name} · ${range}`, theme: 'light', zone, now, footer: 'Opsvorn report' });
      const image = png ? { format: 'png' as const, data: png } : { format: 'svg' as const, data: Buffer.from(svg!) };
      const snap = await storeSnapshot(ctx, {
        dashboardId: d.id,
        dashboardTitle: d.title,
        widgetId: null,
        title: r.name,
        format: image.format,
        data: image.data,
        from,
        to,
        source: 'report',
        createdById: r.createdById,
      });
      snapshot = { id: snap.id, format: snap.format };
      const imageUrl = snapshotUrl(ctx, snap.id, snap.format);
      const link = dashboardUrl(ctx, d.id);
      const heading = `${r.name} · ${rangeName(r.range)}`;

      if (r.recipients.length) {
        const smtp = await smtpSettings(ctx);
        if (!smtp) errors.push('Email is not configured: set up SMTP in Settings → Email');
        else {
          const base = slug(d.title) || 'dashboard';
          const files: MailAttachment[] = [];
          if (pdf) files.push({ filename: `${base}.pdf`, content: pdf, contentType: 'application/pdf' });
          if (png) files.push({ filename: `${base}.png`, content: png, contentType: 'image/png', cid: 'dashboard@opsvorn' });
          else files.push({ filename: `${base}.svg`, content: svg!, contentType: 'image/svg+xml' });
          files.push(...csvAttachments(items));
          attachments = files.map((f) => f.filename);
          const email: ReportEmail = {
            title: d.title,
            heading,
            range,
            variables: Object.fromEntries(Object.entries(values).filter(([k]) => d.variables.some((v) => v.name === k))),
            items,
            zone,
            now,
            dashboardUrl: link,
            imageUrl,
            inlineImage: png ? 'cid:dashboard@opsvorn' : null,
            footer: `You get this email because you are a recipient of the report "${r.name}" in Opsvorn (${describeSchedule(r.schedule)}). Ask the report's owner to remove you.`,
            notes,
          };
          try {
            const res = await sendEach(ctx, { to: r.recipients, subject: `${r.name}: ${d.title}`, text: reportEmailText(email), html: reportEmailHtml(email), attachments: files }, smtp);
            emailed = res.sent.length;
            if (res.failed.length) errors.push(`Email to ${res.failed.length} of ${r.recipients.length} recipients failed: ${short(res.failed[0]!.error, 200)}`);
          } catch (err) {
            errors.push(`Email failed: ${short(errorMessage(err), 200)}`);
          }
        }
      }

      if (r.channelIds.length) {
        const fields = [
          { name: 'Range', value: range },
          ...Object.entries(values)
            .filter(([k]) => d.variables.some((v) => v.name === k))
            .slice(0, 5)
            .map(([k, v]) => ({ name: `$${k}`, value: v })),
          { name: 'Image', value: imageUrl },
        ];
        const results = await notifyChannels(
          ctx,
          r.channelIds,
          noticeMessage(ctx, {
            title: `${r.name}: ${d.title}`,
            text: `${rangeName(r.range)} of ${d.title}. ${describeSchedule(r.schedule)}.`,
            url: link,
            fields,
            dedupKey: `dashshare:report:${r.id}`,
            data: { reportId: r.id, dashboardId: d.id, imageUrl, dashboardUrl: link, from, to },
          }),
        );
        channelResults = toChannelResults(results);
        const bad = results.filter((c) => !c.ok);
        if (bad.length) errors.push(`${bad.length} of ${results.length} channels failed: ${bad.map((c) => `${c.name || c.channelId}: ${c.error ?? 'failed'}`).join('; ')}`);
      }
    } catch (err) {
      errors.push(`Rendering failed: ${short(errorMessage(err), 300)}`);
    }
  }
  const delivered = emailed > 0 || channelResults.some((c) => c.ok);
  const status: DeliveryStatus = !delivered ? 'failed' : errors.length || notes.length ? 'partial' : 'ok';
  const error = [...errors, ...notes].join(' · ') || null;
  const [row] = await ctx.db
    .insert(dashboardReportDeliveries)
    .values({
      reportId: r.id,
      at: new Date(started),
      trigger: o.trigger,
      status,
      renderer,
      emailed,
      channels: channelResults,
      attachments,
      error: error ? short(error, 2000) : null,
      durationMs: Date.now() - started,
      snapshotId: snapshot?.id ?? null,
    })
    .returning();
  await ctx.db
    .update(dashboardReports)
    .set({ lastRunAt: new Date(started), lastStatus: status, lastError: error ? short(error, 2000) : null })
    .where(eq(dashboardReports.id, r.id));
  await pruneDeliveries(ctx, r.id);
  return serializeDelivery(ctx, row!, snapshot?.format ?? null);
}

async function pruneDeliveries(ctx: Ctx, reportId: string): Promise<void> {
  const keep = await ctx.db
    .select({ id: dashboardReportDeliveries.id })
    .from(dashboardReportDeliveries)
    .where(eq(dashboardReportDeliveries.reportId, reportId))
    .orderBy(desc(dashboardReportDeliveries.at))
    .limit(DELIVERIES_KEPT);
  if (keep.length < DELIVERIES_KEPT) return;
  await ctx.db.delete(dashboardReportDeliveries).where(
    and(
      eq(dashboardReportDeliveries.reportId, reportId),
      sql`${dashboardReportDeliveries.id} not in (${sql.join(
        keep.map((k) => sql`${k.id}`),
        sql`, `,
      )})`,
    ),
  );
}

/** `POST /dashboards/reports/:id/send`: delivers a report now, without moving its schedule. */
export async function sendReportNow(ctx: Ctx, req: FastifyRequest, id: string): Promise<ReportDelivery> {
  const r = await reportRow(ctx, id);
  const delivery = await sendReport(ctx, id, { trigger: 'manual' });
  await audit(ctx, req, 'send', 'dashboard_report', id, { dashboardId: r.dashboardId, name: r.name, status: delivery.status });
  return delivery;
}

/**
 * Sends every report that is due. Each one is claimed by moving its next run forward first, so two
 * servers (or a slow tick) never send a report twice; a report that fails is not retried until its
 * next run.
 */
export async function runDueReports(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select({ id: dashboardReports.id, schedule: dashboardReports.schedule, nextRunAt: dashboardReports.nextRunAt })
    .from(dashboardReports)
    .where(and(eq(dashboardReports.enabled, true), isNotNull(dashboardReports.nextRunAt), lte(dashboardReports.nextRunAt, new Date(now))))
    .orderBy(dashboardReports.nextRunAt)
    .limit(20);
  let sent = 0;
  for (const r of due) {
    let next: Date;
    try {
      next = nextRunAt(r.schedule, now);
    } catch (err) {
      await ctx.db
        .update(dashboardReports)
        .set({ enabled: false, nextRunAt: null, lastError: `Schedule is invalid, so the report was paused: ${errorMessage(err)}`, lastStatus: 'failed' })
        .where(eq(dashboardReports.id, r.id));
      continue;
    }
    const claimed = await ctx.db
      .update(dashboardReports)
      .set({ nextRunAt: next })
      .where(and(eq(dashboardReports.id, r.id), eq(dashboardReports.nextRunAt, r.nextRunAt!)))
      .returning({ id: dashboardReports.id });
    if (!claimed.length) continue;
    try {
      await sendReport(ctx, r.id, { trigger: 'schedule', now });
      sent++;
    } catch (err) {
      ctx.log.warn(`dashboard report ${r.id} failed: ${errorMessage(err)}`);
      await ctx.db
        .update(dashboardReports)
        .set({ lastRunAt: new Date(now), lastStatus: 'failed', lastError: short(errorMessage(err), 2000) })
        .where(eq(dashboardReports.id, r.id));
    }
  }
  return sent;
}
