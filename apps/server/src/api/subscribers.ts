import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, count, desc, eq, gte, ilike, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RateLimiter, requireRole } from '../auth';
import { maintenanceWindows, monitorDailyStats, statusPageDeliveries, statusPageEvents, statusPageMaintenance, statusPages, statusPageSubscribers } from '../db/schema';
import { randomToken } from '../lib/crypto';
import { badRequest, HttpError, notFound } from '../lib/util';
import { isStatusLocale, SUBSCRIBER_TYPES, type SubscriberType } from '../shared/statuspages';
import { track } from '../statuspages/analytics';
import { denyIfNeeded, resolveViewer, type Viewer } from '../statuspages/access';
import { COMPAT_RESOURCES, compatResource, type CompatResource } from '../statuspages/compat';
import { wakeDeliveries } from '../statuspages/delivery';
import { queueConfirmation, sendTestNotification } from '../statuspages/events';
import { atomFeed, rssFeed } from '../statuspages/feeds';
import { pageBySlug, pageByHost, pagePath, pageSubscriptions, pageUrl, visibleComponents, type PageRow } from '../statuspages/pages';
import { invalidatePublic, latestIncidents, publicCore } from '../statuspages/public';
import { badge, formatUptime, STATE_COLOR, STATE_LABEL, uptimeColor } from '../statuspages/state';
import { checkTarget, maskTarget, normalizeTarget, parseSubscriberCsv, privateTargetError, toCsv } from '../statuspages/subscribers';
import { embedDeniedHtml, embedHtml, widgetScript } from '../statuspages/widget';
import { occurrenceOf, windowComponents } from '../statuspages/windows';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

type SubscriberRow = typeof statusPageSubscribers.$inferSelect;
type Ctx = Parameters<Routes>[1]['ctx'];

const zType = z.enum(SUBSCRIBER_TYPES as [SubscriberType, ...SubscriberType[]]);
const RESEND_AFTER_MS = 5 * 60_000;

const newToken = () => randomToken(24);

/** A subscriber as admins see it (no token or signing secret). */
const serializeSubscriber = (s: SubscriberRow) => ({
  id: s.id,
  type: s.type as SubscriberType,
  target: s.target,
  componentIds: s.componentIds,
  status: s.status,
  source: s.source,
  internal: s.internal,
  locale: s.locale,
  failureCount: s.failureCount,
  lastError: s.lastError,
  lastNotifiedAt: s.lastNotifiedAt?.toISOString() ?? null,
  confirmedAt: s.confirmedAt?.toISOString() ?? null,
  unsubscribedAt: s.unsubscribedAt?.toISOString() ?? null,
  createdAt: s.createdAt.toISOString(),
});

/** Keeps component ids that exist on the page (and that the subscriber may see); empty means all. */
function pickComponents(page: PageRow, ids: string[] | undefined, internal: boolean): string[] {
  if (!ids?.length) return [];
  const visible = new Set(visibleComponents(page, internal).map((c) => c.id));
  return [...new Set(ids.filter((id) => visible.has(id)))];
}

// ================================================================== /api/v1

const createSchema = z.object({
  type: zType,
  target: z.string().max(2000),
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  internal: z.boolean().optional(),
  locale: z.string().max(5).nullable().optional(),
  /** Activate email and SMS subscribers without the double opt-in (the admin vouches for them). */
  skipConfirmation: z.boolean().optional(),
});

const patchSchema = z.object({
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  internal: z.boolean().optional(),
  locale: z.string().max(5).nullable().optional(),
  status: z.enum(['active', 'unsubscribed']).optional(),
});

const importSchema = z.object({
  csv: z.string().max(5_000_000),
  skipConfirmation: z.boolean().optional(),
  internal: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});

const maintenanceSchema = z.object({
  title: z.string().trim().max(300).optional(),
  description: z.string().max(10_000).optional(),
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  notifySchedule: z.boolean().optional(),
  notifyBeforeMinutes: z.number().int().min(0).max(10_080).nullable().optional(),
  notifyStart: z.boolean().optional(),
  notifyEnd: z.boolean().optional(),
  notifyEveryOccurrence: z.boolean().optional(),
});

const subscribeSchema = z.object({
  type: zType,
  target: z.string().max(2000),
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  locale: z.string().max(5).nullable().optional(),
});

const manageSchema = z.object({
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  locale: z.string().max(5).nullable().optional(),
});

export const subscriberRoutes: Routes = (app, { ctx }) => {
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const subscribeLimiter = new RateLimiter(10, 10 * 60_000);
  const tokenLimiter = new RateLimiter(60, 60_000);

  const loadPage = async (id: string) => {
    const [p] = await ctx.db.select().from(statusPages).where(eq(statusPages.id, id));
    if (!p) throw notFound('Status page');
    return p;
  };
  const loadSubscriber = async (page: PageRow, id: string) => {
    if (!zId.safeParse(id).success) throw notFound('Subscriber');
    const [s] = await ctx.db
      .select()
      .from(statusPageSubscribers)
      .where(and(eq(statusPageSubscribers.id, id), eq(statusPageSubscribers.statusPageId, page.id)));
    if (!s) throw notFound('Subscriber');
    return s;
  };
  const param = (req: FastifyRequest, name: string) => String((req.params as Record<string, string>)[name] ?? '');

  // ------------------------------------------------------------ subscribers (admin)

  app.get('/status-pages/:id/subscribers', admin, async (req) => {
    const page = await loadPage(pid(req));
    const q = req.query as { type?: string; status?: string; q?: string; limit?: string; offset?: string };
    const conds = [eq(statusPageSubscribers.statusPageId, page.id)];
    if (q.type && (SUBSCRIBER_TYPES as string[]).includes(q.type)) conds.push(eq(statusPageSubscribers.type, q.type));
    if (q.status) conds.push(eq(statusPageSubscribers.status, q.status));
    if (q.q?.trim()) conds.push(ilike(statusPageSubscribers.target, `%${q.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`));
    const limit = clampInt(q.limit, 100, 1, 500);
    const offset = clampInt(q.offset, 0, 0, 1_000_000);
    const [list, [total], groups] = await Promise.all([
      ctx.db
        .select()
        .from(statusPageSubscribers)
        .where(and(...conds))
        .orderBy(desc(statusPageSubscribers.createdAt))
        .limit(limit)
        .offset(offset),
      ctx.db
        .select({ n: count() })
        .from(statusPageSubscribers)
        .where(and(...conds)),
      ctx.db
        .select({ type: statusPageSubscribers.type, status: statusPageSubscribers.status, n: count() })
        .from(statusPageSubscribers)
        .where(eq(statusPageSubscribers.statusPageId, page.id))
        .groupBy(statusPageSubscribers.type, statusPageSubscribers.status),
    ]);
    const byStatus: Record<string, number> = {};
    // Per type within the status filter, so the type chips count the rows they would show.
    const byType: Record<string, number> = {};
    for (const g of groups) {
      byStatus[g.status] = (byStatus[g.status] ?? 0) + Number(g.n);
      if (!q.status || g.status === q.status) byType[g.type] = (byType[g.type] ?? 0) + Number(g.n);
    }
    return { subscribers: list.map(serializeSubscriber), total: Number(total?.n ?? 0), counts: { byStatus, byType } };
  });

  app.post('/status-pages/:id/subscribers', admin, async (req, reply) => {
    const page = await loadPage(pid(req));
    const body = parse(createSchema, req.body);
    const target = normalizeTarget(body.type, body.target, 'admin');
    const internal = Boolean(body.internal);
    const confirmed = body.type === 'webhook' || body.type === 'slack' || Boolean(body.skipConfirmation);
    const [existing] = await ctx.db
      .select({ id: statusPageSubscribers.id })
      .from(statusPageSubscribers)
      .where(and(eq(statusPageSubscribers.statusPageId, page.id), eq(statusPageSubscribers.type, body.type), eq(statusPageSubscribers.target, target)));
    if (existing) throw new HttpError(409, 'This subscriber already exists');
    const now = new Date();
    const [sub] = await ctx.db
      .insert(statusPageSubscribers)
      .values({
        statusPageId: page.id,
        type: body.type,
        target,
        componentIds: pickComponents(page, body.componentIds, true),
        status: confirmed ? 'active' : 'pending',
        token: newToken(),
        secret: body.type === 'webhook' ? newToken() : null,
        source: 'admin',
        internal,
        locale: isStatusLocale(body.locale) ? body.locale : null,
        confirmedAt: confirmed ? now : null,
      })
      .returning();
    if (!confirmed) await queueConfirmation(ctx, page, sub!);
    await audit(ctx, req, 'create', 'status_page_subscriber', sub!.id, { page: page.slug, type: body.type });
    reply.code(201);
    return { ...serializeSubscriber(sub!), secret: sub!.secret, manageUrl: `${pageUrl(ctx, page)}?manage=${sub!.token}` };
  });

  app.patch('/status-pages/:id/subscribers/:sid', admin, async (req) => {
    const page = await loadPage(pid(req));
    const sub = await loadSubscriber(page, param(req, 'sid'));
    const body = parse(patchSchema, req.body);
    const now = new Date();
    const set: Partial<typeof statusPageSubscribers.$inferInsert> = { updatedAt: now };
    if (body.componentIds) set.componentIds = pickComponents(page, body.componentIds, true);
    if (body.internal !== undefined) set.internal = body.internal;
    if (body.locale !== undefined) set.locale = isStatusLocale(body.locale) ? body.locale : null;
    if (body.status === 'active' && sub.status !== 'active') Object.assign(set, { status: 'active', failureCount: 0, lastError: null, unsubscribedAt: null, confirmedAt: sub.confirmedAt ?? now });
    if (body.status === 'unsubscribed' && sub.status !== 'unsubscribed') Object.assign(set, { status: 'unsubscribed', unsubscribedAt: now });
    const [updated] = await ctx.db.update(statusPageSubscribers).set(set).where(eq(statusPageSubscribers.id, sub.id)).returning();
    await audit(ctx, req, 'update', 'status_page_subscriber', sub.id, body.status ? { status: body.status } : undefined);
    return serializeSubscriber(updated!);
  });

  app.delete('/status-pages/:id/subscribers/:sid', admin, async (req) => {
    const page = await loadPage(pid(req));
    const sub = await loadSubscriber(page, param(req, 'sid'));
    await ctx.db.delete(statusPageSubscribers).where(eq(statusPageSubscribers.id, sub.id));
    await audit(ctx, req, 'delete', 'status_page_subscriber', sub.id, { page: page.slug, type: sub.type });
    return { ok: true };
  });

  app.post('/status-pages/:id/subscribers/:sid/resend', admin, async (req) => {
    const page = await loadPage(pid(req));
    const sub = await loadSubscriber(page, param(req, 'sid'));
    if (sub.status !== 'pending') throw badRequest('Only pending subscribers need confirming');
    await queueConfirmation(ctx, page, sub);
    return { ok: true };
  });

  app.post('/status-pages/:id/subscribers/test', admin, async (req) => {
    const page = await loadPage(pid(req));
    const ids = (req.body as { subscriberIds?: unknown } | null)?.subscriberIds;
    const only = Array.isArray(ids) ? ids.filter((v): v is string => typeof v === 'string' && zId.safeParse(v).success) : undefined;
    const queued = await sendTestNotification(ctx, page, only);
    return { queued };
  });

  app.post('/status-pages/:id/subscribers/import', admin, async (req) => {
    const page = await loadPage(pid(req));
    const body = parse(importSchema, req.body);
    const parsed = parseSubscriberCsv(body.csv);
    if (parsed.length > 10_000) throw badRequest('Import at most 10,000 subscribers at a time');
    const byName = new Map(page.components.map((c) => [c.name.trim().toLowerCase(), c.id]));
    const ids = new Set(page.components.map((c) => c.id));
    const existing = new Set(
      (
        await ctx.db
          .select({ type: statusPageSubscribers.type, target: statusPageSubscribers.target })
          .from(statusPageSubscribers)
          .where(eq(statusPageSubscribers.statusPageId, page.id))
      ).map((s) => `${s.type}:${s.target}`),
    );
    const errors: Array<{ line: number; target: string; error: string }> = [];
    const rows: Array<typeof statusPageSubscribers.$inferInsert> = [];
    let skipped = 0;
    const now = new Date();
    for (const r of parsed) {
      if (!r.type) {
        errors.push({ line: r.line, target: r.target, error: 'Unknown subscriber type' });
        continue;
      }
      const checked = checkTarget(r.type, r.target, 'import');
      if ('error' in checked) {
        errors.push({ line: r.line, target: r.target, error: checked.error });
        continue;
      }
      const componentIds: string[] = [];
      const unknown = r.components.filter((c) => {
        const id = ids.has(c) ? c : byName.get(c.toLowerCase());
        if (id) componentIds.push(id);
        return !id;
      });
      if (unknown.length) {
        errors.push({ line: r.line, target: r.target, error: `Unknown component: ${unknown.join(', ')}` });
        continue;
      }
      const key = `${r.type}:${checked.target}`;
      if (existing.has(key)) {
        skipped++;
        continue;
      }
      existing.add(key);
      const active = r.type === 'webhook' || r.type === 'slack' || Boolean(body.skipConfirmation);
      rows.push({
        statusPageId: page.id,
        type: r.type,
        target: checked.target,
        componentIds: [...new Set(componentIds)],
        status: active ? 'active' : 'pending',
        token: newToken(),
        secret: r.type === 'webhook' ? newToken() : null,
        source: 'import',
        internal: Boolean(body.internal),
        confirmedAt: active ? now : null,
      });
    }
    if (!body.dryRun && rows.length) {
      const created: SubscriberRow[] = [];
      for (let i = 0; i < rows.length; i += 500) {
        created.push(...(await ctx.db.insert(statusPageSubscribers).values(rows.slice(i, i + 500)).onConflictDoNothing().returning()));
      }
      for (const s of created) if (s.status === 'pending') await queueConfirmation(ctx, page, s);
      await audit(ctx, req, 'import', 'status_page_subscriber', page.id, { created: created.length, skipped, errors: errors.length });
      return { created: created.length, pending: created.filter((s) => s.status === 'pending').length, skipped: skipped + rows.length - created.length, errors };
    }
    return { created: body.dryRun ? rows.length : 0, pending: rows.filter((r) => r.status === 'pending').length, skipped, errors, dryRun: Boolean(body.dryRun) };
  });

  app.get('/status-pages/:id/subscribers/export.csv', admin, async (req, reply) => {
    const page = await loadPage(pid(req));
    const list = await ctx.db
      .select()
      .from(statusPageSubscribers)
      .where(eq(statusPageSubscribers.statusPageId, page.id))
      .orderBy(desc(statusPageSubscribers.createdAt));
    const names = new Map(page.components.map((c) => [c.id, c.name]));
    const csv = toCsv(
      ['type', 'target', 'components', 'status', 'source', 'internal', 'created_at', 'confirmed_at'],
      list.map((s) => [
        s.type,
        s.target,
        s.componentIds.map((id) => names.get(id) ?? id).join(';'),
        s.status,
        s.source,
        s.internal ? 'yes' : 'no',
        s.createdAt.toISOString(),
        s.confirmedAt?.toISOString() ?? '',
      ]),
    );
    await audit(ctx, req, 'export', 'status_page_subscriber', page.id, { count: list.length });
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${page.slug}-subscribers.csv"`)
      .header('cache-control', 'no-store')
      .send(csv);
  });

  // ------------------------------------------------------------ deliveries and events (admin)

  app.get('/status-pages/:id/deliveries', admin, async (req) => {
    const page = await loadPage(pid(req));
    const q = req.query as { status?: string; subscriber?: string; event?: string; limit?: string; before?: string };
    const conds = [eq(statusPageDeliveries.statusPageId, page.id)];
    if (q.status) conds.push(eq(statusPageDeliveries.status, q.status));
    if (q.subscriber && zId.safeParse(q.subscriber).success) conds.push(eq(statusPageDeliveries.subscriberId, q.subscriber));
    if (q.event && zId.safeParse(q.event).success) conds.push(eq(statusPageDeliveries.eventId, q.event));
    if (q.before && Number(q.before) > 0) conds.push(lt(statusPageDeliveries.id, Number(q.before)));
    const limit = clampInt(q.limit, 100, 1, 500);
    const list = await ctx.db
      .select({ d: statusPageDeliveries, kind: statusPageEvents.kind, title: statusPageEvents.title })
      .from(statusPageDeliveries)
      .leftJoin(statusPageEvents, eq(statusPageEvents.id, statusPageDeliveries.eventId))
      .where(and(...conds))
      .orderBy(desc(statusPageDeliveries.id))
      .limit(limit);
    const [counts] = await ctx.db
      .select({
        pending: sql<number>`count(*) filter (where ${statusPageDeliveries.status} in ('pending', 'sending'))`,
        sent: sql<number>`count(*) filter (where ${statusPageDeliveries.status} = 'sent')`,
        failed: sql<number>`count(*) filter (where ${statusPageDeliveries.status} = 'failed')`,
        skipped: sql<number>`count(*) filter (where ${statusPageDeliveries.status} = 'skipped')`,
      })
      .from(statusPageDeliveries)
      .where(and(eq(statusPageDeliveries.statusPageId, page.id), gte(statusPageDeliveries.createdAt, new Date(Date.now() - 7 * 86_400_000))));
    return {
      deliveries: list.map(({ d, kind, title }) => ({
        id: d.id,
        subscriberId: d.subscriberId,
        eventId: d.eventId,
        kind: d.kind,
        eventKind: kind,
        channel: d.channel,
        target: d.target,
        subject: title ?? d.subject,
        status: d.status,
        attempts: d.attempts,
        error: d.error,
        responseCode: d.responseCode,
        createdAt: d.createdAt.toISOString(),
        sentAt: d.sentAt?.toISOString() ?? null,
        nextAttemptAt: d.status === 'pending' ? d.nextAttemptAt.toISOString() : null,
      })),
      last7Days: {
        pending: Number(counts?.pending ?? 0),
        sent: Number(counts?.sent ?? 0),
        failed: Number(counts?.failed ?? 0),
        skipped: Number(counts?.skipped ?? 0),
      },
    };
  });

  app.post('/status-pages/:id/deliveries/:did/retry', admin, async (req) => {
    const page = await loadPage(pid(req));
    const id = Number(param(req, 'did'));
    if (!Number.isInteger(id) || id <= 0) throw notFound('Delivery');
    const [d] = await ctx.db
      .update(statusPageDeliveries)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: new Date(), error: null })
      .where(and(eq(statusPageDeliveries.id, id), eq(statusPageDeliveries.statusPageId, page.id), inArray(statusPageDeliveries.status, ['failed', 'skipped'])))
      .returning({ id: statusPageDeliveries.id });
    if (!d) throw badRequest('Only failed or skipped deliveries can be retried');
    wakeDeliveries(ctx);
    return { ok: true };
  });

  app.get('/status-pages/:id/events', admin, async (req) => {
    const page = await loadPage(pid(req));
    const limit = clampInt((req.query as { limit?: string }).limit, 50, 1, 200);
    const list = await ctx.db
      .select()
      .from(statusPageEvents)
      .where(eq(statusPageEvents.statusPageId, page.id))
      .orderBy(desc(statusPageEvents.createdAt))
      .limit(limit);
    const stats = list.length
      ? await ctx.db
          .select({ eventId: statusPageDeliveries.eventId, status: statusPageDeliveries.status, n: count() })
          .from(statusPageDeliveries)
          .where(
            inArray(
              statusPageDeliveries.eventId,
              list.map((e) => e.id),
            ),
          )
          .groupBy(statusPageDeliveries.eventId, statusPageDeliveries.status)
      : [];
    return list.map((e) => {
      const mine = stats.filter((s) => s.eventId === e.id);
      const n = (status: string) => Number(mine.find((s) => s.status === status)?.n ?? 0);
      return {
        id: e.id,
        kind: e.kind,
        title: e.title,
        message: e.message,
        status: e.status,
        impact: e.impact,
        componentIds: e.componentIds,
        incidentId: e.incidentId,
        maintenanceId: e.maintenanceId,
        startsAt: e.startsAt?.toISOString() ?? null,
        endsAt: e.endsAt?.toISOString() ?? null,
        recipients: e.recipients,
        delivered: { sent: n('sent'), failed: n('failed'), skipped: n('skipped'), pending: n('pending') + n('sending') },
        createdAt: e.createdAt.toISOString(),
      };
    });
  });

  // ------------------------------------------------------------ maintenance announcements (admin)

  app.get('/status-pages/:id/maintenance', admin, async (req) => {
    const page = await loadPage(pid(req));
    const now = new Date();
    const [windows, links] = await Promise.all([
      ctx.db.select().from(maintenanceWindows).orderBy(desc(maintenanceWindows.createdAt)),
      ctx.db.select().from(statusPageMaintenance).where(eq(statusPageMaintenance.statusPageId, page.id)),
    ]);
    const linkBy = new Map(links.map((l) => [l.maintenanceId, l]));
    return windows
      .map((w) => {
        const link = linkBy.get(w.id) ?? null;
        const occ = occurrenceOf(w, now, 365 * 86_400_000);
        return {
          window: {
            id: w.id,
            title: w.title,
            description: w.description,
            strategy: w.strategy,
            active: w.active,
            monitorIds: w.monitorIds,
            startsAt: w.startsAt?.toISOString() ?? null,
            endsAt: w.endsAt?.toISOString() ?? null,
            durationMinutes: w.durationMinutes,
          },
          announced: Boolean(link),
          link: link && {
            title: link.title,
            description: link.description,
            componentIds: link.componentIds,
            notifySchedule: link.notifySchedule,
            notifyBeforeMinutes: link.notifyBeforeMinutes,
            notifyStart: link.notifyStart,
            notifyEnd: link.notifyEnd,
            notifyEveryOccurrence: link.notifyEveryOccurrence,
          },
          componentIds: windowComponents(page, w, link),
          next: occ && { status: occ.status, startsAt: occ.startsAt?.toISOString() ?? null, endsAt: occ.endsAt?.toISOString() ?? null },
        };
      })
      .sort((a, b) => Number(b.announced) - Number(a.announced) || Number(Boolean(b.next)) - Number(Boolean(a.next)));
  });

  app.put('/status-pages/:id/maintenance/:mid', admin, async (req) => {
    const page = await loadPage(pid(req));
    const mid = param(req, 'mid');
    if (!zId.safeParse(mid).success) throw notFound('Maintenance window');
    const [w] = await ctx.db.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(eq(maintenanceWindows.id, mid));
    if (!w) throw notFound('Maintenance window');
    const body = parse(maintenanceSchema, req.body);
    const known = new Set(page.components.map((c) => c.id));
    const values = {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.componentIds ? { componentIds: [...new Set(body.componentIds.filter((id) => known.has(id)))] } : {}),
      ...(body.notifySchedule !== undefined ? { notifySchedule: body.notifySchedule } : {}),
      ...(body.notifyBeforeMinutes !== undefined ? { notifyBeforeMinutes: body.notifyBeforeMinutes || null } : {}),
      ...(body.notifyStart !== undefined ? { notifyStart: body.notifyStart } : {}),
      ...(body.notifyEnd !== undefined ? { notifyEnd: body.notifyEnd } : {}),
      ...(body.notifyEveryOccurrence !== undefined ? { notifyEveryOccurrence: body.notifyEveryOccurrence } : {}),
    };
    const [link] = await ctx.db
      .insert(statusPageMaintenance)
      .values({ statusPageId: page.id, maintenanceId: w.id, ...values })
      .onConflictDoUpdate({ target: [statusPageMaintenance.statusPageId, statusPageMaintenance.maintenanceId], set: Object.keys(values).length ? values : { title: sql`${statusPageMaintenance.title}` } })
      .returning();
    invalidatePublic(ctx, page.id);
    await audit(ctx, req, 'announce', 'maintenance_window', w.id, { page: page.slug });
    return link;
  });

  app.delete('/status-pages/:id/maintenance/:mid', admin, async (req) => {
    const page = await loadPage(pid(req));
    const mid = param(req, 'mid');
    if (!zId.safeParse(mid).success) throw notFound('Maintenance window');
    await ctx.db.delete(statusPageMaintenance).where(and(eq(statusPageMaintenance.statusPageId, page.id), eq(statusPageMaintenance.maintenanceId, mid)));
    invalidatePublic(ctx, page.id);
    return { ok: true };
  });

  // ------------------------------------------------------------ subscribing (public)

  app.post('/public/status-pages/:slug/subscribe', async (req, reply) => {
    const page = await pageBySlug(ctx, param(req, 'slug'));
    if (!page) throw notFound('Status page');
    const viewer = await resolveViewer(ctx, req, page);
    if (denyIfNeeded(reply, page, viewer)) return reply;
    if (!page.published) throw badRequest('This status page is not published');
    const body = parse(subscribeSchema, req.body);
    if (!pageSubscriptions(page)[body.type]) throw badRequest('This kind of subscription is not offered on this page');
    subscribeLimiter.check(`${req.ip}:${page.id}`);
    const target = normalizeTarget(body.type, body.target, 'public');
    if (body.type === 'webhook' || body.type === 'slack') {
      const err = await privateTargetError(target);
      if (err) throw badRequest(err);
    }
    const componentIds = pickComponents(page, body.componentIds, viewer.internal);
    const locale = isStatusLocale(body.locale) ? body.locale : null;
    const confirmable = body.type === 'email' || body.type === 'sms';
    const now = new Date();
    const [existing] = await ctx.db
      .select()
      .from(statusPageSubscribers)
      .where(and(eq(statusPageSubscribers.statusPageId, page.id), eq(statusPageSubscribers.type, body.type), eq(statusPageSubscribers.target, target)));

    if (confirmable) {
      // The same answer whether or not the address is already subscribed.
      const done = { status: 'pending', type: body.type };
      if (existing?.status === 'active') return done;
      if (existing) {
        const recently = existing.status === 'pending' && existing.confirmSentAt && now.getTime() - existing.confirmSentAt.getTime() < RESEND_AFTER_MS;
        const [sub] = await ctx.db
          .update(statusPageSubscribers)
          .set({
            componentIds,
            locale,
            internal: existing.internal || viewer.internal,
            updatedAt: now,
            ...(existing.status !== 'pending' ? { status: 'pending', token: newToken(), failureCount: 0, lastError: null, unsubscribedAt: null } : {}),
          })
          .where(eq(statusPageSubscribers.id, existing.id))
          .returning();
        if (!recently) await queueConfirmation(ctx, page, sub!);
        return done;
      }
      const [sub] = await ctx.db
        .insert(statusPageSubscribers)
        .values({ statusPageId: page.id, type: body.type, target, componentIds, status: 'pending', token: newToken(), source: 'public', internal: viewer.internal, locale })
        .onConflictDoNothing()
        .returning();
      if (sub) await queueConfirmation(ctx, page, sub);
      return done;
    }

    // Webhooks and Slack are active at once: whoever controls the URL receives the updates.
    if (existing?.status === 'active' || existing?.status === 'pending') {
      throw new HttpError(409, 'This URL is already subscribed. Use the manage link you received to change it.');
    }
    const fields = {
      componentIds,
      locale,
      internal: viewer.internal,
      status: 'active',
      token: newToken(),
      secret: body.type === 'webhook' ? newToken() : null,
      confirmedAt: now,
      failureCount: 0,
      lastError: null,
      unsubscribedAt: null,
      updatedAt: now,
    };
    const [sub] = existing
      ? await ctx.db.update(statusPageSubscribers).set(fields).where(eq(statusPageSubscribers.id, existing.id)).returning()
      : await ctx.db
          .insert(statusPageSubscribers)
          .values({ statusPageId: page.id, type: body.type, target, source: 'public', ...fields })
          .returning();
    track(ctx, page.id, 'subscribe');
    reply.code(201);
    return { status: 'active', type: body.type, token: sub!.token, secret: sub!.secret, manageUrl: `${pageUrl(ctx, page)}?manage=${sub!.token}` };
  });

  const byToken = async (req: FastifyRequest, token: string) => {
    tokenLimiter.check(req.ip);
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw notFound('Subscription');
    const [sub] = await ctx.db.select().from(statusPageSubscribers).where(eq(statusPageSubscribers.token, token));
    if (!sub) throw notFound('Subscription');
    const page = await loadPage(sub.statusPageId);
    return { sub, page };
  };

  const manageView = (sub: SubscriberRow, page: PageRow) => ({
    type: sub.type as SubscriberType,
    target: maskTarget(sub.type as SubscriberType, sub.target),
    status: sub.status,
    componentIds: sub.componentIds,
    locale: sub.locale,
    page: { slug: page.slug, title: page.title, url: pageUrl(ctx, page) },
    components: visibleComponents(page, sub.internal).map((c) => ({ id: c.id, name: c.name, group: c.group ?? '' })),
  });

  app.post('/public/subscriptions/confirm', async (req) => {
    const token = String((req.body as { token?: unknown } | null)?.token ?? '');
    const { sub, page } = await byToken(req, token);
    if (sub.status === 'pending') {
      const [updated] = await ctx.db
        .update(statusPageSubscribers)
        .set({ status: 'active', confirmedAt: new Date(), updatedAt: new Date() })
        .where(eq(statusPageSubscribers.id, sub.id))
        .returning();
      track(ctx, page.id, 'subscribe');
      return manageView(updated!, page);
    }
    return manageView(sub, page);
  });

  app.get('/public/subscriptions/:token', async (req, reply) => {
    const { sub, page } = await byToken(req, param(req, 'token'));
    reply.header('cache-control', 'no-store');
    return manageView(sub, page);
  });

  app.put('/public/subscriptions/:token', async (req) => {
    const { sub, page } = await byToken(req, param(req, 'token'));
    const body = parse(manageSchema, req.body);
    const set: Partial<typeof statusPageSubscribers.$inferInsert> = { updatedAt: new Date() };
    if (body.componentIds) set.componentIds = pickComponents(page, body.componentIds, sub.internal);
    if (body.locale !== undefined) set.locale = isStatusLocale(body.locale) ? body.locale : null;
    const [updated] = await ctx.db.update(statusPageSubscribers).set(set).where(eq(statusPageSubscribers.id, sub.id)).returning();
    return manageView(updated!, page);
  });

  app.post('/public/subscriptions/:token/unsubscribe', async (req) => {
    const { sub, page } = await byToken(req, param(req, 'token'));
    return manageView(await unsubscribeRow(ctx, sub), page);
  });

  app.post('/public/subscriptions/:token/resubscribe', async (req) => {
    const { sub, page } = await byToken(req, param(req, 'token'));
    if (sub.status === 'active') return manageView(sub, page);
    if (sub.source === 'public' && (sub.type === 'webhook' || sub.type === 'slack')) {
      const err = await privateTargetError(sub.target);
      if (err) throw badRequest(err);
    }
    const now = new Date();
    const [updated] = await ctx.db
      .update(statusPageSubscribers)
      .set({ status: 'active', unsubscribedAt: null, failureCount: 0, lastError: null, confirmedAt: sub.confirmedAt ?? now, updatedAt: now })
      .where(eq(statusPageSubscribers.id, sub.id))
      .returning();
    track(ctx, page.id, 'subscribe');
    return manageView(updated!, page);
  });
};

async function unsubscribeRow(ctx: Ctx, sub: SubscriberRow): Promise<SubscriberRow> {
  if (sub.status === 'unsubscribed') return sub;
  const now = new Date();
  const [updated] = await ctx.db
    .update(statusPageSubscribers)
    .set({ status: 'unsubscribed', unsubscribedAt: now, updatedAt: now })
    .where(eq(statusPageSubscribers.id, sub.id))
    .returning();
  track(ctx, sub.statusPageId, 'unsubscribe');
  return updated ?? sub;
}

// ================================================================== root

export const subscriberRootRoutes: Routes = (app, { ctx }) => {
  // One-click unsubscribe (RFC 8058) posts a form; nothing in it is needed.
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 65_536 }, (_req, body, done) => done(null, body));

  const hostOf = (req: FastifyRequest) => req.host;
  const fromSlug = (req: FastifyRequest) => pageBySlug(ctx, String((req.params as { slug?: string }).slug ?? ''));
  const fromHost = (req: FastifyRequest) => pageByHost(ctx, hostOf(req));
  const origin = (req: FastifyRequest) => `${req.protocol}://${hostOf(req)}`;

  /** Public resources of a page: null (reply sent) when the viewer may not see it. */
  const allowed = async (req: FastifyRequest, reply: FastifyReply, page: PageRow | null): Promise<{ page: PageRow; viewer: Viewer } | null> => {
    if (!page) {
      void reply.code(404).send({ error: 'Status page not found' });
      return null;
    }
    const viewer = await resolveViewer(ctx, req, page);
    if (denyIfNeeded(reply, page, viewer)) return null;
    reply.header('cache-control', viewer.signedIn || page.access !== 'public' ? 'private, no-store' : 'public, max-age=30');
    reply.header('vary', 'cookie');
    return { page, viewer };
  };

  // ------------------------------------------------------------ Statuspage-compatible API (/api/v2)

  const compat = async (req: FastifyRequest, reply: FastifyReply, found: PageRow | null, resource: CompatResource) => {
    reply.header('access-control-allow-origin', '*');
    const g = await allowed(req, reply, found);
    if (!g) return reply;
    const core = await publicCore(ctx, g.page, g.viewer.internal);
    const latest = resource === 'incidents' ? await latestIncidents(ctx, g.page, g.viewer.internal) : [];
    track(ctx, g.page.id, 'api');
    return compatResource(g.page, core, resource, latest);
  };
  for (const resource of COMPAT_RESOURCES) {
    app.get(`/status/:slug/api/v2/${resource}.json`, async (req, reply) => compat(req, reply, await fromSlug(req), resource));
    app.get(`/api/v2/${resource}.json`, async (req, reply) => {
      const page = await fromHost(req);
      if (!page) return reply.callNotFound();
      return compat(req, reply, page, resource);
    });
  }

  // ------------------------------------------------------------ feeds

  const feed = async (req: FastifyRequest, reply: FastifyReply, found: PageRow | null, kind: 'rss' | 'atom') => {
    if (found && !pageSubscriptions(found).rss) return reply.code(404).send({ error: 'This page has no feed' });
    const g = await allowed(req, reply, found);
    if (!g) return reply;
    const core = await publicCore(ctx, g.page, g.viewer.internal);
    const list = await latestIncidents(ctx, g.page, g.viewer.internal, 50);
    track(ctx, g.page.id, 'api');
    const self = `${origin(req)}${req.url.split('?')[0]}`;
    return reply
      .type(kind === 'rss' ? 'application/rss+xml; charset=utf-8' : 'application/atom+xml; charset=utf-8')
      .send(kind === 'rss' ? rssFeed(core, list, self) : atomFeed(core, list, self));
  };
  for (const kind of ['rss', 'atom'] as const) {
    app.get(`/status/:slug/history.${kind}`, async (req, reply) => feed(req, reply, await fromSlug(req), kind));
    app.get(`/history.${kind}`, async (req, reply) => {
      const page = await fromHost(req);
      if (!page) return reply.callNotFound();
      return feed(req, reply, page, kind);
    });
  }

  // ------------------------------------------------------------ badges

  const pageBadge = async (req: FastifyRequest, reply: FastifyReply, page: PageRow | null) => {
    reply.type('image/svg+xml').header('access-control-allow-origin', '*');
    const q = req.query as { component?: string; style?: string; days?: string; label?: string };
    const label = q.label?.slice(0, 40);
    const unknown = () => reply.header('cache-control', 'no-store').send(badge(label ?? 'status', 'unknown', STATE_COLOR.unknown));
    if (!page) return unknown();
    const viewer = await resolveViewer(ctx, req, page);
    if (!viewer.allowed) return unknown();
    const core = await publicCore(ctx, page, viewer.internal);
    const wanted = q.component?.trim().toLowerCase();
    const comp = wanted ? core.components.find((c) => c.id.toLowerCase() === wanted || c.name.toLowerCase() === wanted) : null;
    if (wanted && !comp) return unknown();
    reply.header('cache-control', viewer.signedIn || page.access !== 'public' ? 'private, no-store' : 'public, max-age=60');
    if (q.style === 'uptime') {
      const days = clampInt(q.days, 30, 1, 90);
      const visible = visibleComponents(page, viewer.internal);
      const monitorIds = [...new Set((comp ? visible.filter((c) => c.id === comp.id) : visible).flatMap((c) => c.monitorIds))];
      const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const stats = monitorIds.length
        ? await ctx.db
            .select({ total: monitorDailyStats.total, up: monitorDailyStats.up })
            .from(monitorDailyStats)
            .where(and(inArray(monitorDailyStats.monitorId, monitorIds), gte(monitorDailyStats.day, from)))
        : [];
      const total = stats.reduce((a, s) => a + s.total, 0);
      const up = stats.reduce((a, s) => a + s.up, 0);
      const text = label ?? `uptime ${days}d`;
      if (!total) return badge(text, 'no data', STATE_COLOR.unknown);
      const pct = (up / total) * 100;
      return badge(text, formatUptime(pct), uptimeColor(pct));
    }
    const state = comp ? comp.status : core.overall;
    return badge(label ?? (comp ? comp.name : core.title).slice(0, 40), STATE_LABEL[state], STATE_COLOR[state]);
  };
  app.get('/status/:slug/badge.svg', async (req, reply) => pageBadge(req, reply, await fromSlug(req)));
  app.get('/badge.svg', async (req, reply) => {
    const page = await fromHost(req);
    if (!page) return reply.callNotFound();
    return pageBadge(req, reply, page);
  });

  // ------------------------------------------------------------ widget and embed

  const widget = async (req: FastifyRequest, reply: FastifyReply, page: PageRow | null) => {
    reply.type('application/javascript; charset=utf-8').header('access-control-allow-origin', '*');
    if (!page || !page.published || page.access !== 'public') {
      return reply.code(404).header('cache-control', 'no-store').send('/* Opsvorn: this status page is not public */\n');
    }
    reply.header('cache-control', 'public, max-age=300');
    return widgetScript({ summaryUrl: `${origin(req)}/status/${page.slug}/api/v2/summary.json`, pageUrl: pageUrl(ctx, page), title: page.title });
  };
  app.get('/status-widget/:file', async (req, reply) => {
    const file = String((req.params as { file?: string }).file ?? '');
    if (!file.endsWith('.js')) return reply.callNotFound();
    return widget(req, reply, await pageBySlug(ctx, file.slice(0, -3)));
  });
  app.get('/widget.js', async (req, reply) => {
    const page = await fromHost(req);
    if (!page) return reply.callNotFound();
    return widget(req, reply, page);
  });

  const frameable = {
    onSend: async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
      reply.removeHeader('x-frame-options');
      reply.header('content-security-policy', "frame-ancestors *; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      return payload;
    },
  };
  const embed = async (req: FastifyRequest, reply: FastifyReply, page: PageRow | null) => {
    reply.type('text/html; charset=utf-8');
    if (!page) return reply.code(404).header('cache-control', 'no-store').send(embedDeniedHtml('Status page not found'));
    const viewer = await resolveViewer(ctx, req, page);
    if (viewer.hidden) return reply.code(404).header('cache-control', 'no-store').send(embedDeniedHtml('Status page not found'));
    if (!viewer.allowed) return reply.code(viewer.denied === 'ip' ? 403 : 401).header('cache-control', 'no-store').send(embedDeniedHtml(`${page.title} is not public`));
    const q = req.query as { theme?: string; compact?: string };
    const core = await publicCore(ctx, page, viewer.internal);
    track(ctx, page.id, 'api');
    reply.header('cache-control', viewer.signedIn || page.access !== 'public' ? 'private, no-store' : 'public, max-age=30');
    return embedHtml(core, { dark: q.theme === 'dark', compact: q.compact === '1' || q.compact === 'true', pageUrl: pageUrl(ctx, page) });
  };
  app.get('/status-embed/:slug', frameable, async (req, reply) => embed(req, reply, await fromSlug(req)));
  app.get('/embed', frameable, async (req, reply) => {
    const page = await fromHost(req);
    if (!page) return reply.callNotFound();
    return embed(req, reply, page);
  });

  // ------------------------------------------------------------ one-click unsubscribe

  const tokenOf = (req: FastifyRequest) => String((req.query as { token?: string }).token ?? '');
  app.post('/status/:slug/unsubscribe', async (req, reply) => {
    const page = await fromSlug(req);
    const token = tokenOf(req);
    const [sub] =
      page && /^[A-Za-z0-9_-]{16,128}$/.test(token)
        ? await ctx.db
            .select()
            .from(statusPageSubscribers)
            .where(and(eq(statusPageSubscribers.token, token), eq(statusPageSubscribers.statusPageId, page.id)))
        : [];
    if (!sub) return reply.code(404).send({ error: 'Subscription not found' });
    await unsubscribeRow(ctx, sub);
    return { ok: true };
  });
  // Links in messages open the manage page instead: mail scanners follow GET links.
  app.get('/status/:slug/unsubscribe', async (req, reply) => {
    const page = await fromSlug(req);
    if (!page) return reply.callNotFound();
    return reply.redirect(`${pagePath(ctx, page)}?manage=${encodeURIComponent(tokenOf(req))}`);
  });

  // ------------------------------------------------------------ custom domains

  /** Serves the web app for a status page; protected pages ask search engines not to index them. */
  const sendApp = async (reply: FastifyReply, page: PageRow | null, head = '') => {
    let html: string;
    try {
      html = await fs.readFile(path.join(ctx.config.webDist, 'index.html'), 'utf8');
    } catch {
      return reply.callNotFound();
    }
    if (head) html = html.replace(/<head>/i, `<head>${head}`);
    if (page && page.access !== 'public') reply.header('x-robots-tag', 'noindex, nofollow');
    return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(html);
  };

  app.get('/status/:slug', async (req, reply) => sendApp(reply, await fromSlug(req)));

  // A verified custom domain serves its status page at the root.
  app.get('/', async (req, reply) => {
    const page = await fromHost(req);
    if (!page) return sendApp(reply, null);
    const target = JSON.stringify(`/status/${page.slug}`).replace(/</g, '\\u003c');
    return sendApp(reply, page, `<script>history.replaceState(null,'',${target}+location.search+location.hash)</script>`);
  });
};
