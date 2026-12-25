// Graph snapshots: a widget (or a whole dashboard) rendered as an image, kept publicly for 30 days at
// /share/snap/<id>.<svg|png> and optionally posted to notification channels. Report deliveries keep
// their image the same way (source "report").
import { and, desc, eq, inArray, lt, type SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, parse, UUID_RE } from '../api/helpers';
import { dashboardSnapshots, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, notFound } from '../lib/util';
import { noticeMessage, notifyChannels } from '../notify/send';
import { applyTitleVariables, flattenWidgets, isWorkspaceWidgetType, relativeRangeMs, WIDGET_ID_RE, type Dashboard, type VariableValues } from '../shared/dashboards';
import { SHARE_KINDS_OFF_BY_DEFAULT, SHARE_LIMITS, type GraphSnapshot, type ReportChannelResult, type ShareTheme } from '../shared/dashshare';
import { getPolicy } from './links';
import { browserCapture, dashboardSvg, rangeLabel, renderWidgets, widgetSvg } from './render';
import { requireDashboard } from './versions';

const DAY = 86_400_000;
export const SNAPSHOT_TTL_MS = SHARE_LIMITS.snapshotDays * DAY;
const MAX_SPAN_MS = 90 * DAY;

type SnapshotRow = typeof dashboardSnapshots.$inferSelect;

export const snapshotUrl = (ctx: Ctx, id: string, format: string) => `${ctx.config.baseUrl.replace(/\/+$/, '')}/share/snap/${id}.${format}`;
export const dashboardUrl = (ctx: Ctx, id: string) => `${ctx.config.baseUrl.replace(/\/+$/, '')}/dashboards/${id}`;

export function toChannelResults(list: Array<{ channelId: string; name: string; ok: boolean; error?: string }>): ReportChannelResult[] {
  return list.map((r) => ({ channelId: r.channelId, name: r.name, ok: r.ok, ...(r.error ? { error: r.error } : {}) }));
}

function serialize(ctx: Ctx, r: SnapshotRow, creator: string | null): GraphSnapshot {
  return {
    id: r.id,
    dashboardId: r.dashboardId,
    dashboardTitle: r.dashboardTitle,
    widgetId: r.widgetId,
    title: r.title,
    format: r.format === 'png' ? 'png' : 'svg',
    url: snapshotUrl(ctx, r.id, r.format),
    from: r.fromMs,
    to: r.toMs,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    createdBy: r.createdById ? { id: r.createdById, name: creator ?? 'Unknown user' } : null,
    channels: r.channels,
  };
}

export interface StoreSnapshot {
  dashboardId: string;
  dashboardTitle: string;
  widgetId: string | null;
  title: string;
  format: 'svg' | 'png';
  data: Buffer;
  from: number;
  to: number;
  source: 'snapshot' | 'report';
  createdById: string | null;
  now?: number;
}

export async function storeSnapshot(ctx: Ctx, s: StoreSnapshot): Promise<SnapshotRow> {
  const now = s.now ?? Date.now();
  const [row] = await ctx.db
    .insert(dashboardSnapshots)
    .values({
      dashboardId: s.dashboardId,
      dashboardTitle: s.dashboardTitle,
      widgetId: s.widgetId,
      title: s.title.slice(0, 300),
      format: s.format,
      data: s.data,
      fromMs: Math.round(s.from),
      toMs: Math.round(s.to),
      source: s.source,
      createdById: s.createdById,
      createdAt: new Date(now),
      expiresAt: new Date(now + SNAPSHOT_TTL_MS),
    })
    .returning();
  return row!;
}

/** Variable values for a render: the dashboard's defaults, overridden by `requested` for its own variables. */
export function dashboardValues(d: Pick<Dashboard, 'variables'>, requested: Record<string, string> = {}): VariableValues {
  const out: VariableValues = {};
  for (const v of d.variables) {
    const want = requested[v.name];
    out[v.name] = typeof want === 'string' && want.length <= 200 ? want : v.default || '*';
  }
  return out;
}

export const snapshotSchema = z.object({
  widgetId: z.string().regex(WIDGET_ID_RE).nullish(),
  /** Exact range in epoch ms; else `range` back from now. */
  from: z.number().int().positive().optional(),
  to: z.number().int().positive().optional(),
  range: z
    .string()
    .refine((r) => relativeRangeMs(r) !== null, 'Unknown range')
    .optional(),
  values: z.record(z.string(), z.string().max(200)).default({}),
  theme: z.enum(['dark', 'light']).default('dark'),
  format: z.enum(['auto', 'png', 'svg']).default('auto'),
  channelIds: z.array(z.string().regex(UUID_RE)).max(SHARE_LIMITS.reportChannels).default([]),
  message: z.string().trim().max(500).default(''),
});

export interface RenderedImage {
  format: 'svg' | 'png';
  data: Buffer;
  renderer: 'browser' | 'svg';
  /** Why the browser was not used although asked for. */
  fallback: string | null;
}

/** Renders a dashboard or one widget as PNG (browser) or SVG. */
export async function renderImage(
  ctx: Ctx,
  d: Dashboard,
  o: { widgetId: string | null; from: number; to: number; values: VariableValues; theme: ShareTheme; browser: boolean; zone: string; subtitle?: string },
): Promise<RenderedImage> {
  const hiddenKinds = [...SHARE_KINDS_OFF_BY_DEFAULT];
  let fallback: string | null = null;
  if (o.browser) {
    try {
      const { png } = await browserCapture(ctx, { dashboardId: d.id, values: o.values, from: o.from, to: o.to, hiddenKinds, widgetId: o.widgetId, theme: o.theme, pdf: false, png: true });
      if (png) return { format: 'png', data: png, renderer: 'browser', fallback: null };
    } catch (err) {
      fallback = `Browser rendering failed (${errorMessage(err).split('\n')[0]!.slice(0, 200)}): drew SVG instead`;
    }
  }
  const items = await renderWidgets(ctx, { dashboard: d, from: o.from, to: o.to, values: o.values, hiddenKinds, widgetId: o.widgetId });
  const widget = o.widgetId ? items[0] : undefined;
  if (o.widgetId && !widget) throw notFound('Widget');
  const subtitle = o.subtitle ?? rangeLabel(o.from, o.to, o.zone);
  const opts = { title: widget ? widget.title || d.title : d.title, subtitle, theme: o.theme, zone: o.zone, footer: widget ? d.title : 'Opsvorn dashboard' };
  const svg = widget ? widgetSvg(widget, opts) : dashboardSvg(items, opts);
  return { format: 'svg', data: Buffer.from(svg), renderer: 'svg', fallback };
}

/** Takes a snapshot of a widget (or the dashboard), keeps it 30 days and posts it to channels. */
export async function createSnapshot(ctx: Ctx, req: FastifyRequest, dashboardId: string, body: unknown, now = Date.now()): Promise<GraphSnapshot & { fallback: string | null }> {
  const input = parse(snapshotSchema, body);
  const d = await requireDashboard(ctx, dashboardId);
  const widget = input.widgetId ? flattenWidgets(d.widgets).find((w) => w.id === input.widgetId) : null;
  if (input.widgetId && !widget) throw notFound('Widget');
  if (widget && isWorkspaceWidgetType(widget.type)) throw badRequest('Workspace-only widgets are not available in snapshots');
  let from: number;
  let to: number;
  if (input.from !== undefined || input.to !== undefined) {
    if (input.from === undefined || input.to === undefined) throw badRequest('Give both from and to');
    ({ from, to } = input as { from: number; to: number });
  } else {
    to = now;
    from = now - (relativeRangeMs(input.range ?? d.defaultRange) ?? 3_600_000);
  }
  if (from >= to) throw badRequest('The range must end after it starts');
  if (to > now + 60_000) throw badRequest('The range cannot end in the future');
  if (to - from > MAX_SPAN_MS) throw badRequest('A snapshot covers at most 90 days');
  const values = dashboardValues(d, input.values);
  const zone = 'UTC';
  const browser = input.format === 'png' || (input.format === 'auto' && Boolean(ctx.config.browserExecutablePath));
  const image = await renderImage(ctx, d, { widgetId: widget?.id ?? null, from, to, values, theme: input.theme, browser, zone });
  const title = widget ? applyTitleVariables(widget.title, values).trim() || d.title : d.title;
  const row = await storeSnapshot(ctx, {
    dashboardId: d.id,
    dashboardTitle: d.title,
    widgetId: widget?.id ?? null,
    title,
    format: image.format,
    data: image.data,
    from,
    to,
    source: 'snapshot',
    createdById: req.user?.id ?? null,
    now,
  });
  let channels: ReportChannelResult[] = [];
  if (input.channelIds.length) {
    const url = snapshotUrl(ctx, row.id, row.format);
    const results = await notifyChannels(
      ctx,
      input.channelIds,
      noticeMessage(ctx, {
        title: `Graph snapshot: ${title}`,
        text: input.message || `${d.title} · ${rangeLabel(from, to, zone)}`,
        url,
        dedupKey: `dashshare:snapshot:${row.id}`,
        fields: [
          { name: 'Dashboard', value: d.title },
          { name: 'Range', value: rangeLabel(from, to, zone) },
          ...(req.user ? [{ name: 'Shared by', value: req.user.name }] : []),
          { name: 'Open in Opsvorn', value: dashboardUrl(ctx, d.id) },
        ],
        data: { imageUrl: url, dashboardUrl: dashboardUrl(ctx, d.id), snapshotId: row.id, dashboardId: d.id, widgetId: widget?.id ?? null },
      }),
    );
    channels = toChannelResults(results);
    await ctx.db.update(dashboardSnapshots).set({ channels }).where(eq(dashboardSnapshots.id, row.id));
  }
  await audit(ctx, req, 'snapshot', 'dashboard', d.id, { title, widgetId: widget?.id ?? null, channels: channels.length, format: row.format });
  return { ...serialize(ctx, { ...row, channels }, req.user?.name ?? null), fallback: image.fallback };
}

export async function listSnapshots(ctx: Ctx, f: { dashboardId?: string; source?: 'snapshot' | 'report'; limit?: number } = {}): Promise<GraphSnapshot[]> {
  const conds: SQL[] = [];
  if (f.dashboardId) conds.push(eq(dashboardSnapshots.dashboardId, f.dashboardId));
  if (f.source) conds.push(eq(dashboardSnapshots.source, f.source));
  const rows = await ctx.db
    .select({
      id: dashboardSnapshots.id,
      dashboardId: dashboardSnapshots.dashboardId,
      dashboardTitle: dashboardSnapshots.dashboardTitle,
      widgetId: dashboardSnapshots.widgetId,
      title: dashboardSnapshots.title,
      format: dashboardSnapshots.format,
      fromMs: dashboardSnapshots.fromMs,
      toMs: dashboardSnapshots.toMs,
      source: dashboardSnapshots.source,
      channels: dashboardSnapshots.channels,
      createdById: dashboardSnapshots.createdById,
      createdAt: dashboardSnapshots.createdAt,
      expiresAt: dashboardSnapshots.expiresAt,
      creator: users.name,
    })
    .from(dashboardSnapshots)
    .leftJoin(users, eq(users.id, dashboardSnapshots.createdById))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(dashboardSnapshots.createdAt))
    .limit(Math.min(500, Math.max(1, f.limit ?? 100)));
  return rows.map((r) => serialize(ctx, { ...r, data: Buffer.alloc(0) }, r.creator));
}

export async function deleteSnapshots(ctx: Ctx, req: FastifyRequest, ids: string[]): Promise<number> {
  const valid = ids.filter((id) => UUID_RE.test(id));
  if (!valid.length) return 0;
  const gone = await ctx.db.delete(dashboardSnapshots).where(inArray(dashboardSnapshots.id, valid)).returning({ id: dashboardSnapshots.id, dashboardId: dashboardSnapshots.dashboardId });
  for (const g of gone) await audit(ctx, req, 'delete', 'dashboard_snapshot', g.id, { dashboardId: g.dashboardId });
  return gone.length;
}

export async function purgeSnapshots(ctx: Ctx, now = new Date()): Promise<number> {
  const gone = await ctx.db.delete(dashboardSnapshots).where(lt(dashboardSnapshots.expiresAt, now)).returning({ id: dashboardSnapshots.id });
  return gone.length;
}

const FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.(svg|png))?$/i;

/** The stored image, or why there is none. */
export async function snapshotImage(ctx: Ctx, file: string, now = Date.now()): Promise<{ row: SnapshotRow } | { status: number; message: string }> {
  const m = FILE_RE.exec(file);
  if (!m) return { status: 404, message: 'Snapshot not found' };
  const [row] = await ctx.db.select().from(dashboardSnapshots).where(eq(dashboardSnapshots.id, m[1]!.toLowerCase()));
  if (!row || (m[2] && m[2].toLowerCase() !== row.format)) return { status: 404, message: 'Snapshot not found' };
  if (row.expiresAt.getTime() <= now) return { status: 410, message: 'This snapshot has expired' };
  return { row };
}

export const IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/** `GET /share/snap/:file`: the public 30-day image (`<id>.svg` or `<id>.png`). */
export function registerSnapshotRoute(app: FastifyInstance, ctx: Ctx): void {
  app.get<{ Params: { file: string } }>('/share/snap/:file', async (req, reply) => {
    const found = await snapshotImage(ctx, req.params.file);
    reply.header('x-robots-tag', 'noindex').header('content-security-policy', IMAGE_CSP);
    if ('status' in found) return reply.code(found.status).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(found.message);
    if (!(await getPolicy(ctx)).publicLinks)
      return reply.code(403).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send('Public sharing is turned off for this organization');
    const { row } = found;
    const maxAge = Math.max(0, Math.min(3600, Math.floor((row.expiresAt.getTime() - Date.now()) / 1000)));
    return reply
      .header('cache-control', `public, max-age=${maxAge}`)
      .header('cross-origin-resource-policy', 'cross-origin')
      .header('content-disposition', `inline; filename="opsvorn-snapshot-${row.id.slice(0, 8)}.${row.format}"`)
      .type(row.format === 'png' ? 'image/png' : 'image/svg+xml')
      .send(row.data);
  });
}
