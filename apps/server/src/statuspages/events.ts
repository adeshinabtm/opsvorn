// Turns public incident updates into subscriber events, and events into queued deliveries.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { incidents, incidentUpdates, statusPageDeliveries, statusPageEvents, statusPages, statusPageSubscribers } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { SUBSCRIBER_TYPES, statusTranslator, type StatusEventKind } from '../shared/statuspages';
import { wakeDeliveries } from './delivery';
import { pageLocale, pageSubscriptions, type PageRow } from './pages';
import { Audience } from './public';

export type EventRow = typeof statusPageEvents.$inferSelect;
type SubscriberRow = typeof statusPageSubscribers.$inferSelect;

const CURSOR_KEY = 'statuspages.events.cursor';
/** Re-read a little before the cursor: an update's timestamp is taken before its transaction commits. */
const OVERLAP_MS = 2 * 60_000;
/** Older updates are recorded but nobody is told about them (a restored backup, a long outage). */
const STALE_MS = 24 * 3_600_000;
const BATCH = 500;

export interface EventInput {
  kind: StatusEventKind;
  dedupKey: string;
  title: string;
  message?: string;
  status?: string;
  impact?: string;
  componentIds?: string[];
  incidentId?: string | null;
  maintenanceId?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  createdAt?: Date;
}

/** Records an event once per page and dedup key; returns it only when it is new. */
export async function recordEvent(ctx: Ctx, pageId: string, e: EventInput): Promise<EventRow | null> {
  const [row] = await ctx.db
    .insert(statusPageEvents)
    .values({
      statusPageId: pageId,
      kind: e.kind,
      dedupKey: e.dedupKey,
      title: e.title.slice(0, 300),
      message: (e.message ?? '').slice(0, 10_000),
      status: e.status ?? '',
      impact: e.impact ?? 'none',
      componentIds: e.componentIds ?? [],
      incidentId: e.incidentId ?? null,
      maintenanceId: e.maintenanceId ?? null,
      startsAt: e.startsAt ?? null,
      endsAt: e.endsAt ?? null,
      ...(e.createdAt ? { createdAt: e.createdAt } : {}),
    })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

/** Whether a subscriber wants to hear about an event touching these components. */
export function wants(page: Pick<PageRow, 'components'>, sub: Pick<SubscriberRow, 'internal' | 'componentIds'>, componentIds: string[]): boolean {
  if (!sub.internal && !new Audience(page, false).shows(componentIds)) return false;
  const known = new Set(page.components.map((c) => c.id));
  const mine = sub.componentIds.filter((id) => known.has(id));
  if (!mine.length || !componentIds.length) return true;
  return mine.some((id) => componentIds.includes(id));
}

/** Queues an event for every active subscriber who wants it (or only the given ones); returns how many. */
export async function fanOut(ctx: Ctx, page: PageRow, event: EventRow, onlyIds?: string[]): Promise<number> {
  const channels = pageSubscriptions(page);
  const enabled = SUBSCRIBER_TYPES.filter((t) => channels[t]);
  if (!enabled.length || (onlyIds && !onlyIds.length)) return 0;
  const conds = [eq(statusPageSubscribers.statusPageId, page.id), eq(statusPageSubscribers.status, 'active'), inArray(statusPageSubscribers.type, enabled)];
  if (onlyIds) conds.push(inArray(statusPageSubscribers.id, onlyIds));
  const subs = await ctx.db.select().from(statusPageSubscribers).where(and(...conds));
  const recipients = event.kind === 'test' ? subs : subs.filter((s) => wants(page, s, event.componentIds));
  for (let i = 0; i < recipients.length; i += BATCH) {
    await ctx.db.insert(statusPageDeliveries).values(
      recipients.slice(i, i + BATCH).map((s) => ({
        statusPageId: page.id,
        subscriberId: s.id,
        eventId: event.id,
        kind: event.kind === 'test' ? 'test' : 'event',
        channel: s.type,
        target: s.target,
        subject: event.title,
      })),
    );
  }
  if (recipients.length) {
    await ctx.db.update(statusPageEvents).set({ recipients: recipients.length }).where(eq(statusPageEvents.id, event.id));
    wakeDeliveries(ctx);
  }
  return recipients.length;
}

/** Queues the double opt-in message for a pending email or SMS subscriber. */
export async function queueConfirmation(ctx: Ctx, page: PageRow, sub: SubscriberRow): Promise<void> {
  const t = statusTranslator(sub.locale || pageLocale(page), page.strings);
  await ctx.db.insert(statusPageDeliveries).values({
    statusPageId: page.id,
    subscriberId: sub.id,
    kind: 'confirm',
    channel: sub.type,
    target: sub.target,
    subject: `${t('confirm.title')}: ${page.title}`,
  });
  await ctx.db.update(statusPageSubscribers).set({ confirmSentAt: new Date() }).where(eq(statusPageSubscribers.id, sub.id));
  wakeDeliveries(ctx);
}

/** Sends a test message to the given active subscribers (all of them when omitted). */
export async function sendTestNotification(ctx: Ctx, page: PageRow, subscriberIds?: string[]): Promise<number> {
  const event = await recordEvent(ctx, page.id, {
    kind: 'test',
    dedupKey: `test:${randomUUID()}`,
    title: `Test notification from ${page.title}`,
    message: 'This is a test. Real notifications arrive here when incidents and maintenance are posted on the status page.',
  });
  return event ? fanOut(ctx, page, event, subscriberIds) : 0;
}

/** Records an event for every new public incident update on a status page and notifies subscribers. */
export function processStatusEvents(ctx: Ctx): Promise<number> {
  return ctx.mutex.run('statuspages:events', async () => {
    const now = Date.now();
    const saved = await getSetting<string | null>(ctx.db, CURSOR_KEY, null);
    const cursor = saved && !Number.isNaN(Date.parse(saved)) ? new Date(saved) : new Date(now - STALE_MS);
    let since = new Date(cursor.getTime() - OVERLAP_MS);
    let latest = cursor;
    let created = 0;
    const pages = new Map<string, PageRow | null>();
    for (let round = 0; round < 10; round++) {
      const list = await ctx.db
        .select({ u: incidentUpdates, i: incidents })
        .from(incidentUpdates)
        .innerJoin(incidents, eq(incidents.id, incidentUpdates.incidentId))
        .where(and(gt(incidentUpdates.createdAt, since), isNotNull(incidents.statusPageId), eq(incidents.private, false)))
        .orderBy(asc(incidentUpdates.createdAt), asc(incidentUpdates.id))
        .limit(BATCH);
      if (!list.length) break;

      const incidentIds = [...new Set(list.map((r) => r.i.id))];
      const firstUpdate = new Map<string, string>();
      const all = await ctx.db
        .select({ id: incidentUpdates.id, incidentId: incidentUpdates.incidentId })
        .from(incidentUpdates)
        .where(inArray(incidentUpdates.incidentId, incidentIds))
        .orderBy(asc(incidentUpdates.createdAt), asc(incidentUpdates.id));
      for (const r of all) if (!firstUpdate.has(r.incidentId)) firstUpdate.set(r.incidentId, r.id);

      const missing = [...new Set(list.map((r) => r.i.statusPageId!))].filter((id) => !pages.has(id));
      if (missing.length) {
        for (const id of missing) pages.set(id, null);
        for (const p of await ctx.db.select().from(statusPages).where(inArray(statusPages.id, missing))) pages.set(p.id, p);
      }

      for (const { u, i } of list) {
        const page = pages.get(i.statusPageId!);
        if (!page) continue;
        const kind: StatusEventKind = u.status === 'resolved' ? 'incident.resolved' : firstUpdate.get(i.id) === u.id ? 'incident.created' : 'incident.updated';
        const event = await recordEvent(ctx, page.id, {
          kind,
          dedupKey: `update:${u.id}`,
          incidentId: i.id,
          title: i.publicTitle?.trim() || i.title,
          message: u.message,
          status: u.status,
          impact: i.impact,
          componentIds: i.componentIds,
          createdAt: u.createdAt,
        });
        if (!event) continue;
        created++;
        if (page.published && now - u.createdAt.getTime() < STALE_MS) await fanOut(ctx, page, event);
      }
      const last = list[list.length - 1]!.u.createdAt;
      if (last > latest) latest = last;
      if (list.length < BATCH) break;
      since = last;
    }
    if (latest.getTime() !== cursor.getTime() || !saved) await setSetting(ctx.db, CURSOR_KEY, latest.toISOString());
    return created;
  });
}
