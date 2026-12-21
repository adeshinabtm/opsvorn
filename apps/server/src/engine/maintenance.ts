import { CronExpressionParser } from 'cron-parser';
import { eq } from 'drizzle-orm';
import type { DB } from '../db/client';
import { maintenanceWindows } from '../db/schema';

export interface WindowLike {
  strategy: string;
  active: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  cron: string | null;
  durationMinutes: number | null;
  timezone: string;
}

/** Returns the end of the current maintenance period if the window is active at `now`, otherwise null. */
export function windowActiveUntil(w: WindowLike, now: Date): Date | null {
  if (!w.active) return null;
  if (w.strategy === 'manual') return w.endsAt && w.endsAt <= now ? null : (w.endsAt ?? new Date(8.64e15));
  if (w.strategy === 'once') {
    if (!w.startsAt || !w.endsAt) return null;
    return w.startsAt <= now && now < w.endsAt ? w.endsAt : null;
  }
  if (w.strategy === 'recurring') {
    if (!w.cron || !w.durationMinutes) return null;
    if (w.startsAt && now < w.startsAt) return null;
    if (w.endsAt && now >= w.endsAt) return null;
    try {
      const expr = CronExpressionParser.parse(w.cron, { currentDate: new Date(now.getTime() + 1000), tz: w.timezone || 'UTC' });
      const last = expr.prev().toDate();
      const end = new Date(last.getTime() + w.durationMinutes * 60_000);
      return now >= last && now < end ? end : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function nextOccurrence(w: WindowLike, now: Date): Date | null {
  if (w.strategy === 'once') return w.startsAt && w.startsAt > now ? w.startsAt : null;
  if (w.strategy !== 'recurring' || !w.cron) return null;
  try {
    // A recurring series only has occurrences inside [startsAt, endsAt), matching windowActiveUntil.
    const from = w.startsAt && w.startsAt > now ? new Date(w.startsAt.getTime() - 1) : now;
    const next = CronExpressionParser.parse(w.cron, { currentDate: from, tz: w.timezone || 'UTC' }).next().toDate();
    return w.endsAt && next >= w.endsAt ? null : next;
  } catch {
    return null;
  }
}

export function validateCron(expr: string): string | null {
  try {
    CronExpressionParser.parse(expr);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** Caches which monitors are currently inside a maintenance window. */
export class MaintenanceCache {
  private all = false;
  private ids = new Set<string>();
  private loadedAt = 0;

  constructor(private db: DB) {}

  async refresh(now = new Date()): Promise<void> {
    const rows = await this.db.select().from(maintenanceWindows).where(eq(maintenanceWindows.active, true));
    let all = false;
    const ids = new Set<string>();
    for (const w of rows) {
      if (!windowActiveUntil(w, now)) continue;
      if (!w.monitorIds.length) all = true;
      for (const id of w.monitorIds) ids.add(id);
    }
    this.all = all;
    this.ids = ids;
    this.loadedAt = now.getTime();
  }

  async isUnderMaintenance(monitorId: string): Promise<boolean> {
    if (Date.now() - this.loadedAt > 30_000) await this.refresh();
    return this.all || this.ids.has(monitorId);
  }
}
