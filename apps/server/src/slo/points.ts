// Precomputed SLI points: minute points for the last two days (recomputed live every tick), rolled
// up into hourly points after that, and hourly history backfilled backwards in time-budgeted chunks
// when an SLO is created or its definition changes. A given hour is stored at one resolution only.
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import { sloSliPoints, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { chunks, type SloDb } from './db';
import { computePoints, type SliPoint, type SloRow, type SourceOutput } from './sources';
import { DAY, floorTo, HOUR, maxWindowMs, MINUTE } from './window';

/** Minute points are kept this long before being rolled up into hours. */
export const MINUTE_HORIZON = 48 * HOUR;
/** Minutes recomputed on every live pass (late check results and telemetry). */
export const LIVE_LOOKBACK = 5 * MINUTE;

/** Minute points start at this hour; hourly points cover everything before it. */
export const minuteFloor = (now: number) => floorTo(now - MINUTE_HORIZON, HOUR);

/** How much history an SLO keeps (and backfills): two windows, at least 35 days, at most 400. */
export function historyMs(slo: Pick<SloRow, 'windowType' | 'windowDays' | 'calendarUnit' | 'timezone'>): number {
  return Math.min(400 * DAY, Math.max(35 * DAY, 2 * maxWindowMs(slo)));
}

/** Replaces the points of [from, to) at one resolution with `points` (all groups). */
export async function replacePoints(ctx: SloDb, sloId: string, resSec: number, from: number, to: number, points: SliPoint[]): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(sloSliPoints)
      .where(and(eq(sloSliPoints.sloId, sloId), eq(sloSliPoints.res, resSec), gte(sloSliPoints.ts, new Date(from)), lt(sloSliPoints.ts, new Date(to))));
    for (const part of chunks(points, 500)) {
      await tx
        .insert(sloSliPoints)
        .values(part.map((p) => ({ sloId, grp: p.grp, res: resSec, ts: new Date(p.ts), good: p.good, total: p.total })))
        .onConflictDoUpdate({
          target: [sloSliPoints.sloId, sloSliPoints.grp, sloSliPoints.res, sloSliPoints.ts],
          set: { good: sql`excluded.good`, total: sql`excluded.total` },
        });
    }
  });
}

/** Labels and warnings collected while computing points. */
export type PassOutput = Pick<SourceOutput, 'labels' | 'warnings'>;

/** Recomputes minute points from shortly before `pointsThrough` (or the minute horizon) up to now. */
export async function refreshLive(ctx: Ctx, slo: SloRow, now: number): Promise<PassOutput> {
  const floor = minuteFloor(now);
  const resume = slo.pointsThrough ? slo.pointsThrough.getTime() - LIVE_LOOKBACK : floor;
  const from = floorTo(Math.max(floor, Math.min(resume, now)), MINUTE);
  const out = await computePoints(ctx, slo, from, now, MINUTE, now);
  await replacePoints(ctx, slo.id, 60, from, now + MINUTE, out.points);
  const through = new Date(floorTo(now, MINUTE));
  await ctx.db.update(slos).set({ pointsThrough: through, ...(slo.backfillCursor ? {} : { backfillCursor: new Date(floor) }) }).where(eq(slos.id, slo.id));
  slo.pointsThrough = through;
  if (!slo.backfillCursor) slo.backfillCursor = new Date(floor);
  return { labels: out.labels, warnings: out.warnings };
}

/** Folds minute points older than the minute horizon into hourly points. */
export async function rollup(ctx: SloDb, sloId: string, now: number): Promise<void> {
  const floor = new Date(minuteFloor(now)).toISOString();
  await ctx.db.transaction(async (tx) => {
    await tx.execute(sql`
      insert into slo_sli_points (slo_id, grp, res, ts, good, total)
      select slo_id, grp, 3600, to_timestamp(floor(extract(epoch from ts) / 3600) * 3600), sum(good), sum(total)
      from slo_sli_points
      where slo_id = ${sloId} and res = 60 and ts < ${floor}::timestamptz
      group by slo_id, grp, 4
      on conflict (slo_id, grp, res, ts) do update set good = slo_sli_points.good + excluded.good, total = slo_sli_points.total + excluded.total`);
    await tx.execute(sql`delete from slo_sli_points where slo_id = ${sloId} and res = 60 and ts < ${floor}::timestamptz`);
  });
}

/** Backfill chunk sizes: one aggregate query covers a month of monitor checks; telemetry goes a few days at a time. */
function chunkMs(slo: SloRow): number {
  if (slo.sliType === 'monitor') return 31 * DAY;
  if (slo.sliType === 'monitor_slice') return 14 * DAY;
  return 3 * DAY;
}

/**
 * Backfills hourly history backwards from `backfillCursor` until the history horizon, stopping once
 * `budgetMs` is spent (at least one chunk runs). `done` is true once the SLO is fully backfilled.
 */
export async function backfillStep(ctx: Ctx, slo: SloRow, now: number, budgetMs: number): Promise<PassOutput & { done: boolean }> {
  const result = { labels: {} as Record<string, string>, warnings: [] as string[], done: true };
  if (slo.backfilledAt) return result;
  const deadline = Date.now() + budgetMs;
  const horizon = floorTo(now - historyMs(slo), HOUR);
  let cursor = slo.backfillCursor ? slo.backfillCursor.getTime() : minuteFloor(now);
  const step = chunkMs(slo);
  let first = true;
  while (cursor > horizon && (first || Date.now() < deadline)) {
    first = false;
    const from = Math.max(horizon, cursor - step);
    const out = await computePoints(ctx, slo, from, cursor, HOUR, now);
    await replacePoints(ctx, slo.id, 3600, from, cursor, out.points);
    Object.assign(result.labels, out.labels);
    for (const w of out.warnings) if (!result.warnings.includes(w)) result.warnings.push(w);
    cursor = from;
    await ctx.db.update(slos).set({ backfillCursor: new Date(cursor) }).where(eq(slos.id, slo.id));
    slo.backfillCursor = new Date(cursor);
  }
  if (cursor <= horizon) {
    const done = new Date(now);
    await ctx.db.update(slos).set({ backfilledAt: done }).where(eq(slos.id, slo.id));
    slo.backfilledAt = done;
  } else result.done = false;
  return result;
}

/** Forgets every point (the definition changed); the next tick recomputes and backfills again. */
export async function resetPoints(ctx: SloDb, sloId: string): Promise<void> {
  await ctx.db.delete(sloSliPoints).where(eq(sloSliPoints.sloId, sloId));
  await ctx.db.update(slos).set({ pointsThrough: null, backfillCursor: null, backfilledAt: null }).where(eq(slos.id, sloId));
}

/** Drops points older than the SLO's history. */
export async function prunePoints(ctx: SloDb, slo: SloRow, now: number): Promise<void> {
  const before = new Date(floorTo(now - historyMs(slo) - DAY, HOUR));
  await ctx.db.delete(sloSliPoints).where(and(eq(sloSliPoints.sloId, slo.id), lt(sloSliPoints.ts, before)));
}
