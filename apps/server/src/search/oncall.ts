// On-call shifts of one person across schedules (people page and the email matcher).
import { and, gt, inArray, lt } from 'drizzle-orm';
import { scheduleOverrides, schedules } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeSchedule } from '../engine/oncall';

export interface PersonShift {
  scheduleId: string;
  schedule: string;
  start: string;
  end: string;
}

const MAX_SCHEDULES = 100;

/** Shifts of `userId` between `from` and `to` (at most 100 schedules are evaluated). */
export async function shiftsFor(ctx: Ctx, userId: string, from: Date, to: Date): Promise<PersonShift[]> {
  const list = await ctx.db
    .select({ id: schedules.id, name: schedules.name, timezone: schedules.timezone, layers: schedules.layers })
    .from(schedules)
    .limit(MAX_SCHEDULES);
  const overrideRows = list.length
    ? await ctx.db
        .select()
        .from(scheduleOverrides)
        .where(
          and(
            inArray(
              scheduleOverrides.scheduleId,
              list.map((s) => s.id),
            ),
            gt(scheduleOverrides.endAt, from),
            lt(scheduleOverrides.startAt, to),
          ),
        )
    : [];
  // Only schedules the person is a layer member of, or has an override on, can give them shifts.
  const withOverride = new Set(overrideRows.filter((o) => o.userId === userId || o.replacesUserId === userId).map((o) => o.scheduleId));
  const out: PersonShift[] = [];
  for (const s of list) {
    if (!withOverride.has(s.id) && !JSON.stringify(s.layers ?? []).includes(userId)) continue;
    const overrides = overrideRows.filter((o) => o.scheduleId === s.id);
    try {
      const { final } = computeSchedule({ timezone: s.timezone, layers: s.layers ?? [] }, overrides, from, to);
      for (const sh of final) {
        if (sh.userId !== userId) continue;
        out.push({ scheduleId: s.id, schedule: s.name, start: sh.start.toISOString(), end: sh.end.toISOString() });
      }
    } catch {
      // A schedule with an invalid layer definition is skipped rather than failing the search.
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

/** "On call now for Primary until 5 Mar 09:00 UTC" / "Next on call: Primary from …" / null. */
export function onCallSummary(shifts: PersonShift[], now = new Date()): { now: PersonShift[]; next: PersonShift | null } {
  const t = now.toISOString();
  return {
    now: shifts.filter((s) => s.start <= t && s.end > t),
    next: shifts.find((s) => s.start > t) ?? null,
  };
}

export const shortTime = (isoTime: string) => `${isoTime.slice(0, 16).replace('T', ' ')} UTC`;
