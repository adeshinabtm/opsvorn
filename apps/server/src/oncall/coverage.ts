import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { oncallCoverageGaps } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeMany, DAY, formatRange, hasRotation, HOUR, iso, loadSchedules, ownersOf, type ScheduleRow } from './common';
import { queueNotice } from './notice';

// Coverage gaps: ranges in the next two weeks where a schedule has nobody on call. Each gap is
// announced once to the schedule's owners (or admins) and channels; rows are matched by overlap so
// a gap that is already running (and therefore starts "now" on every scan) is not re-announced.

export const COVERAGE_HORIZON_DAYS = 14;
const MIN_GAP_MS = 60_000;

export interface GapView {
  start: string;
  end: string;
  hours: number;
  notifiedAt: string | null;
}

export async function computeGaps(ctx: Ctx, list: ScheduleRow[], now: Date, days = COVERAGE_HORIZON_DAYS) {
  const from = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const to = new Date(from.getTime() + days * DAY);
  const computed = await computeMany(ctx, list, from, to);
  return new Map(list.map((s) => [s.id, hasRotation(s) ? computed.get(s.id)!.gaps.filter((g) => g.end - g.start >= MIN_GAP_MS) : []]));
}

export async function coverageScan(ctx: Ctx, now = new Date(), opts: { notify?: boolean } = {}) {
  const list = (await loadSchedules(ctx)).filter((s) => s.coverageAlerts && hasRotation(s));
  if (!list.length) return { found: 0, announced: 0, resolved: 0 };
  const gaps = await computeGaps(ctx, list, now);
  const rows = await ctx.db
    .select()
    .from(oncallCoverageGaps)
    .where(
      and(
        inArray(
          oncallCoverageGaps.scheduleId,
          list.map((s) => s.id),
        ),
        isNull(oncallCoverageGaps.resolvedAt),
        gt(oncallCoverageGaps.endAt, now),
      ),
    );
  let announced = 0;
  let resolved = 0;
  let found = 0;
  for (const s of list) {
    const mine = rows.filter((r) => r.scheduleId === s.id);
    const matched = new Set<string>();
    const fresh: Array<{ start: number; end: number }> = [];
    for (const g of gaps.get(s.id) ?? []) {
      found += 1;
      const hit = mine.find((r) => r.startAt.getTime() <= g.end && r.endAt.getTime() >= g.start);
      if (hit) {
        matched.add(hit.id);
        if (hit.endAt.getTime() !== g.end) await ctx.db.update(oncallCoverageGaps).set({ endAt: new Date(g.end) }).where(eq(oncallCoverageGaps.id, hit.id));
        continue;
      }
      const [row] = await ctx.db
        .insert(oncallCoverageGaps)
        .values({ scheduleId: s.id, startAt: new Date(g.start), endAt: new Date(g.end), notifiedAt: opts.notify === false ? null : now })
        .onConflictDoNothing()
        .returning();
      if (row) fresh.push(g);
    }
    // Gaps that disappeared before they began were fixed (someone added an override).
    const fixed = mine.filter((r) => !matched.has(r.id) && r.startAt.getTime() > now.getTime() - MIN_GAP_MS);
    if (fixed.length) {
      resolved += fixed.length;
      await ctx.db
        .update(oncallCoverageGaps)
        .set({ resolvedAt: now })
        .where(
          inArray(
            oncallCoverageGaps.id,
            fixed.map((r) => r.id),
          ),
        );
    }
    // A running gap that ended early (someone took it) is closed at now.
    const ended = mine.filter((r) => !matched.has(r.id) && r.startAt.getTime() <= now.getTime() - MIN_GAP_MS);
    for (const r of ended) await ctx.db.update(oncallCoverageGaps).set({ endAt: now, resolvedAt: now }).where(eq(oncallCoverageGaps.id, r.id));
    if (!fresh.length || opts.notify === false) continue;
    announced += fresh.length;
    const hours = fresh.reduce((sum, g) => sum + (g.end - g.start), 0) / HOUR;
    queueNotice(ctx, {
      userIds: await ownersOf(ctx, s),
      channelIds: s.channelIds,
      notice: {
        title: `Nobody is on call for ${s.name} during ${fresh.length === 1 ? 'one upcoming range' : `${fresh.length} upcoming ranges`}`,
        text: `${Math.round(hours * 10) / 10} hours without coverage in the next ${COVERAGE_HORIZON_DAYS} days. Pages to this schedule during a gap go to the next escalation step only. Add an override or adjust the rotation.`,
        url: `/schedules/${s.id}`,
        state: 'down',
        severity: 'warning',
        fields: fresh.slice(0, 5).map((g, i) => ({ name: `Gap ${i + 1}`, value: formatRange(g.start, g.end, s.timezone) })),
        dedupKey: `oncall:gap:${s.id}`,
      },
    });
  }
  return { found, announced, resolved };
}

/** Live gaps per schedule for the coverage view, with when each was announced. */
export async function coverageView(ctx: Ctx, now = new Date(), days = COVERAGE_HORIZON_DAYS) {
  const list = (await loadSchedules(ctx)).filter(hasRotation);
  const gaps = await computeGaps(ctx, list, now, days);
  const rows = list.length
    ? await ctx.db
        .select()
        .from(oncallCoverageGaps)
        .where(
          and(
            inArray(
              oncallCoverageGaps.scheduleId,
              list.map((s) => s.id),
            ),
            gt(oncallCoverageGaps.endAt, now),
          ),
        )
    : [];
  const schedules = list.map((s) => ({
    id: s.id,
    name: s.name,
    timezone: s.timezone,
    coverageAlerts: s.coverageAlerts,
    gaps: (gaps.get(s.id) ?? []).map(
      (g): GapView => ({
        start: new Date(g.start).toISOString(),
        end: new Date(g.end).toISOString(),
        hours: Math.round(((g.end - g.start) / HOUR) * 10) / 10,
        notifiedAt: iso(rows.find((r) => r.scheduleId === s.id && r.startAt.getTime() <= g.end && r.endAt.getTime() >= g.start)?.notifiedAt),
      }),
    ),
  }));
  return { from: now.toISOString(), days, schedules, total: schedules.reduce((sum, s) => sum + s.gaps.length, 0) };
}
