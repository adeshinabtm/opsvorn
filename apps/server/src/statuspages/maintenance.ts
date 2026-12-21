// Maintenance notices: announces maintenance windows linked to a status page to its subscribers
// (scheduled, a reminder before the start, started, completed). Recurring windows notify about their
// first occurrence only, unless the announcement asks for every occurrence.
import { and, eq, gte, inArray, lt } from 'drizzle-orm';
import { maintenanceWindows, statusPageEvents, statusPageMaintenance, statusPages } from '../db/schema';
import type { Ctx } from '../engine/context';
import { fanOut, recordEvent, type EventInput, type EventRow } from './events';
import type { PageRow } from './pages';
import { occurrenceOf, windowComponents, windowDescription, windowTitle, type LinkRow, type WindowRow } from './windows';

const HORIZON_MS = 30 * 86_400_000;

const baseKey = (windowId: string, startsAt: Date | null) => `mw:${windowId}:${startsAt ? startsAt.toISOString() : 'open'}`;

/**
 * Whether subscribers hear about this occurrence: always for one-off windows, and for recurring ones only the
 * first occurrence since the announcement unless the page asks for every occurrence. Later ones still show on the page.
 */
async function announcesOccurrence(ctx: Ctx, l: LinkRow, w: Pick<WindowRow, 'id' | 'strategy'>, startsAt: Date | null): Promise<boolean> {
  if (w.strategy !== 'recurring' || l.notifyEveryOccurrence || !startsAt) return true;
  const earlier = await ctx.db
    .select({ id: statusPageEvents.id })
    .from(statusPageEvents)
    .where(
      and(
        eq(statusPageEvents.statusPageId, l.statusPageId),
        eq(statusPageEvents.maintenanceId, w.id),
        lt(statusPageEvents.startsAt, startsAt),
        gte(statusPageEvents.createdAt, l.createdAt),
      ),
    )
    .limit(1);
  return earlier.length === 0;
}

/** Records maintenance milestones for every announced window and notifies subscribers; returns new events. */
export function processMaintenanceEvents(ctx: Ctx): Promise<number> {
  return ctx.mutex.run('statuspages:maintenance', async () => {
    const now = new Date();
    let created = 0;
    const notify = async (page: PageRow, event: EventRow | null, wanted: boolean, first: () => Promise<boolean>) => {
      if (!event) return;
      created++;
      if (wanted && page.published && (await first())) await fanOut(ctx, page, event);
    };

    const links = await ctx.db
      .select({ l: statusPageMaintenance, w: maintenanceWindows, p: statusPages })
      .from(statusPageMaintenance)
      .innerJoin(maintenanceWindows, eq(maintenanceWindows.id, statusPageMaintenance.maintenanceId))
      .innerJoin(statusPages, eq(statusPages.id, statusPageMaintenance.statusPageId));
    const linkOf = new Map<string, { l: LinkRow; w: WindowRow; p: PageRow }>();
    for (const row of links) {
      linkOf.set(`${row.p.id}:${row.w.id}`, row);
      const { l, w, p } = row;
      const occ = occurrenceOf(w, now, HORIZON_MS);
      if (!occ) continue;
      const key = baseKey(w.id, occ.startsAt);
      const first = () => announcesOccurrence(ctx, l, w, occ.startsAt);
      const fields: Omit<EventInput, 'kind' | 'dedupKey'> = {
        maintenanceId: w.id,
        title: windowTitle(w, l),
        message: windowDescription(w, l),
        impact: 'maintenance',
        componentIds: windowComponents(p, w, l),
        startsAt: occ.startsAt,
        endsAt: occ.endsAt,
      };
      if (occ.status === 'scheduled') {
        const scheduled = await recordEvent(ctx, p.id, { ...fields, kind: 'maintenance.scheduled', dedupKey: `${key}:scheduled`, status: 'scheduled' });
        await notify(p, scheduled, l.notifySchedule, first);
        const before = l.notifyBeforeMinutes;
        if (before != null && before > 0 && occ.startsAt && occ.startsAt.getTime() - now.getTime() <= before * 60_000) {
          const reminder = await recordEvent(ctx, p.id, { ...fields, kind: 'maintenance.reminder', dedupKey: `${key}:reminder`, status: 'scheduled' });
          // Announcing and reminding in the same minute would be noise.
          await notify(p, reminder, !(scheduled && l.notifySchedule), first);
        }
      } else {
        const started = await recordEvent(ctx, p.id, { ...fields, kind: 'maintenance.started', dedupKey: `${key}:started`, status: 'in_progress' });
        await notify(p, started, l.notifyStart, first);
      }
    }

    // A started occurrence is over once its window no longer reports it in progress (ended, cancelled or deleted).
    const since = new Date(now.getTime() - HORIZON_MS);
    const recent = await ctx.db
      .select()
      .from(statusPageEvents)
      .where(and(inArray(statusPageEvents.kind, ['maintenance.started', 'maintenance.completed']), gte(statusPageEvents.createdAt, since)));
    const done = new Set(recent.filter((e) => e.kind === 'maintenance.completed').map((e) => `${e.statusPageId}:${e.dedupKey.replace(/:completed$/, '')}`));
    const open = recent.filter((e) => e.kind === 'maintenance.started' && !done.has(`${e.statusPageId}:${e.dedupKey.replace(/:started$/, '')}`));
    if (!open.length) return created;

    const windowIds = [...new Set(open.map((e) => e.maintenanceId).filter((id): id is string => Boolean(id)))];
    const windows = new Map((windowIds.length ? await ctx.db.select().from(maintenanceWindows).where(inArray(maintenanceWindows.id, windowIds)) : []).map((w) => [w.id, w]));
    const pageIds = [...new Set(open.map((e) => e.statusPageId))];
    const pages = new Map((await ctx.db.select().from(statusPages).where(inArray(statusPages.id, pageIds))).map((p) => [p.id, p]));
    for (const e of open) {
      const w = e.maintenanceId ? windows.get(e.maintenanceId) : undefined;
      const occ = w ? occurrenceOf(w, now, 0) : null;
      if (occ?.status === 'in_progress' && baseKey(w!.id, occ.startsAt) === e.dedupKey.replace(/:started$/, '')) continue;
      const page = pages.get(e.statusPageId);
      if (!page) continue;
      const link = e.maintenanceId ? linkOf.get(`${page.id}:${e.maintenanceId}`) : undefined;
      const completed = await recordEvent(ctx, page.id, {
        kind: 'maintenance.completed',
        dedupKey: e.dedupKey.replace(/:started$/, ':completed'),
        maintenanceId: e.maintenanceId,
        title: e.title,
        message: e.message,
        status: 'completed',
        impact: 'maintenance',
        componentIds: e.componentIds,
        startsAt: e.startsAt,
        endsAt: e.endsAt && e.endsAt < now ? e.endsAt : now,
      });
      await notify(page, completed, Boolean(link?.l.notifyEnd), async () => (link ? announcesOccurrence(ctx, link.l, link.w, e.startsAt) : false));
    }
    return created;
  });
}
