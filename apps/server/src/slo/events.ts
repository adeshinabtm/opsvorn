// SLO timeline: state changes, alert and budget policy activity, corrections, freezes and edits.
import { and, desc, eq, lt } from 'drizzle-orm';
import { sloEvents } from '../db/schema';
import type { SloEvent, SloEventKind } from '../shared/slo';
import type { SloDb } from './db';
import { DAY } from './window';

export async function writeSloEvent(db: SloDb, sloId: string, kind: SloEventKind, message: string, meta: Record<string, unknown> = {}, at?: number): Promise<void> {
  await db.db.insert(sloEvents).values({ sloId, kind, message: message.slice(0, 1000), meta, ...(at === undefined ? {} : { ts: new Date(at) }) });
}

export async function listSloEvents(db: SloDb, sloId: string, opts: { limit?: number; before?: number } = {}): Promise<SloEvent[]> {
  const list = await db.db
    .select()
    .from(sloEvents)
    .where(and(eq(sloEvents.sloId, sloId), opts.before ? lt(sloEvents.id, opts.before) : undefined))
    .orderBy(desc(sloEvents.ts), desc(sloEvents.id))
    .limit(Math.max(1, Math.min(500, opts.limit ?? 100)));
  return list.map((e) => ({ id: e.id, sloId: e.sloId, ts: e.ts.getTime(), kind: e.kind as SloEventKind, message: e.message, meta: e.meta ?? {} }));
}

/** Events are kept for 400 days (the longest SLO history). */
export async function pruneSloEvents(db: SloDb, now: number): Promise<void> {
  await db.db.delete(sloEvents).where(lt(sloEvents.ts, new Date(now - 400 * DAY)));
}
