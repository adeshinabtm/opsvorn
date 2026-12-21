// SLO corrections: time left out of an SLO (one-off, recurring cron windows, or the occurrences
// of a maintenance window). Points stay raw; corrections are applied when status is computed, so
// adding or removing one only needs a recompute.
import { CronExpressionParser } from 'cron-parser';
import { eq, inArray } from 'drizzle-orm';
import { maintenanceWindows, sloCorrections } from '../db/schema';
import type { SloDb } from './db';

export type Interval = [number, number];
export type CorrectionRow = typeof sloCorrections.$inferSelect;
type MaintenanceRow = typeof maintenanceWindows.$inferSelect;

/** Expansions are capped so a "every minute" cron cannot blow up a status query. */
export const MAX_INTERVALS = 1000;

/** Occurrences of `cron` (in `tz`) lasting `durationMs` that overlap [from, to), optionally only within [notBefore, notAfter). */
export function cronIntervals(
  cron: string,
  tz: string,
  durationMs: number,
  from: number,
  to: number,
  bounds: { notBefore?: number | null; notAfter?: number | null } = {},
): Interval[] {
  if (!(durationMs > 0) || !(to > from)) return [];
  const out: Interval[] = [];
  try {
    const it = CronExpressionParser.parse(cron, { currentDate: new Date(from - durationMs - 1), endDate: new Date(to), tz: tz || 'UTC' });
    while (out.length < MAX_INTERVALS && it.hasNext()) {
      const start = it.next().toDate().getTime();
      if (start >= to) break;
      if (bounds.notBefore && start < bounds.notBefore) continue;
      if (bounds.notAfter && start >= bounds.notAfter) break;
      const end = start + durationMs;
      if (end > from) out.push([Math.max(from, start), Math.min(to, end)]);
    }
  } catch {
    return out;
  }
  return out;
}

/** Sorted, non-overlapping union of intervals. */
export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export function totalMs(list: Interval[]): number {
  return list.reduce((s, [a, b]) => s + (b - a), 0);
}

/** Whether `t` falls inside one of the merged, sorted intervals. */
export function inIntervals(t: number, list: Interval[]): boolean {
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b] = list[mid]!;
    if (t < a) hi = mid - 1;
    else if (t >= b) lo = mid + 1;
    else return true;
  }
  return false;
}

function maintenanceIntervals(w: MaintenanceRow, from: number, to: number, now: number): Interval[] {
  if (w.strategy === 'recurring') {
    if (!w.cron || !w.durationMinutes) return [];
    return cronIntervals(w.cron, w.timezone, w.durationMinutes * 60_000, from, to, { notBefore: w.startsAt?.getTime(), notAfter: w.endsAt?.getTime() });
  }
  if (w.strategy === 'manual') {
    if (!w.active && !w.endsAt) return [];
    const start = (w.startsAt ?? w.createdAt).getTime();
    const end = w.endsAt ? w.endsAt.getTime() : now;
    return end > from && start < to ? [[Math.max(from, start), Math.min(to, end)]] : [];
  }
  if (!w.startsAt || !w.endsAt) return [];
  const start = w.startsAt.getTime();
  const end = w.endsAt.getTime();
  return end > from && start < to ? [[Math.max(from, start), Math.min(to, end)]] : [];
}

/** Intervals a single correction covers within [from, to). */
export function correctionIntervals(c: CorrectionRow, from: number, to: number, now: number, windows: Map<string, MaintenanceRow>): Interval[] {
  if (c.kind === 'maintenance') {
    const w = c.maintenanceWindowId ? windows.get(c.maintenanceWindowId) : undefined;
    return w ? maintenanceIntervals(w, from, to, now) : [];
  }
  if (c.kind === 'recurring') {
    if (!c.cron || !c.durationMinutes) return [];
    return cronIntervals(c.cron, c.timezone, c.durationMinutes * 60_000, from, to, { notBefore: c.startsAt?.getTime(), notAfter: c.endsAt?.getTime() });
  }
  if (!c.startsAt) return [];
  const start = c.startsAt.getTime();
  const end = c.endsAt ? c.endsAt.getTime() : now;
  return end > from && start < to ? [[Math.max(from, start), Math.min(to, end)]] : [];
}

export async function loadCorrections(ctx: SloDb, sloIds: string[]): Promise<{ list: CorrectionRow[]; windows: Map<string, MaintenanceRow> }> {
  if (!sloIds.length) return { list: [], windows: new Map() };
  const list = await ctx.db.select().from(sloCorrections).where(inArray(sloCorrections.sloId, sloIds));
  const ids = [...new Set(list.map((c) => c.maintenanceWindowId).filter((x): x is string => !!x))];
  const windows = new Map<string, MaintenanceRow>();
  if (ids.length) for (const w of await ctx.db.select().from(maintenanceWindows).where(inArray(maintenanceWindows.id, ids))) windows.set(w.id, w);
  return { list, windows };
}

/** Merged corrected intervals of one SLO within [from, to). */
export async function correctedIntervals(ctx: SloDb, sloId: string, from: number, to: number, now: number): Promise<Interval[]> {
  const { list, windows } = await loadCorrections(ctx, [sloId]);
  return mergeIntervals(list.flatMap((c) => correctionIntervals(c, from, to, now, windows))).slice(0, MAX_INTERVALS);
}

export async function correctionById(ctx: SloDb, id: string): Promise<CorrectionRow | undefined> {
  const [c] = await ctx.db.select().from(sloCorrections).where(eq(sloCorrections.id, id));
  return c;
}
