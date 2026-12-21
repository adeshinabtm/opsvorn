// SLO status for the API, dashboards and other features. The work happens in src/slo: the tick
// precomputes SLI points every minute and caches the status in slo_status. computeSlo reads that
// cache, falls back to computing from the points, and, for monitor SLOs whose points are not there
// yet, computes straight from check results like SLOs did before v2.
import { and, gte, inArray, sql } from 'drizzle-orm';
import type { DB } from '../db/client';
import { checkResults, monitorDailyStats, slos } from '../db/schema';
import { errorMessage } from '../lib/util';
import { allowedErrorRate, stateOf, type SloStatusInfo } from '../shared/slo';
import { endExpiredFreezes } from '../slo/freeze';
import { refreshAll } from '../slo/refresh';
import { evaluateStatus, evaluationInfo, loadStatusRows, statusRowsInfo, type SloStatusRow } from '../slo/status';
import { DAY, windowBounds } from '../slo/window';
import type { Ctx } from './context';

export type Slo = typeof slos.$inferSelect;

export type SloStatus = SloStatusInfo;

/** Multi-window burn-rate threshold from the Google SRE workbook: 2% of a 30-day budget in one hour. */
export const PAGE_BURN_RATE = 14.4;
const HOUR = 3_600_000;
/** A cached status this fresh is served as is (the tick rewrites it every minute). */
const CACHE_MS = 2 * 60_000;
/** Points older than this are not live: monitor SLOs then read check results directly. */
const STALE_POINTS_MS = 3 * 60_000;

async function burnRate(db: DB, slo: Slo, windowMs: number, now: Date): Promise<number | null> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      bad: sql<number>`(count(*) filter (where ${checkResults.status} = 'down'))::int`,
    })
    .from(checkResults)
    .where(and(inArray(checkResults.monitorId, slo.monitorIds), gte(checkResults.createdAt, new Date(now.getTime() - windowMs))));
  const total = Number(row?.total ?? 0);
  if (!total) return null;
  return Number(row!.bad) / total / allowedErrorRate(slo.target);
}

/** Pre-v2 computation for monitor SLOs: daily stats for the window, check results for burn rates. */
async function liveMonitorStatus(db: DB, slo: Slo, now: Date): Promise<SloStatus> {
  const window = windowBounds(slo, now.getTime());
  const base = {
    windowLabel: window.label,
    windowFrom: window.from,
    windowTo: window.to,
    computedAt: now.getTime(),
    groups: [],
    exhaustionAt: null,
    error: null,
    warnings: [],
    backfilling: !slo.backfilledAt,
    sliceMinutes: null,
    correctedMinutes: 0,
    budgetUnits: null,
  };
  const empty: SloStatus = { sli: null, good: 0, total: 0, budgetRemaining: null, burnRate1h: null, burnRate5m: null, burnRate6h: null, state: 'no_data', burn: {}, ...base };
  if (!slo.monitorIds.length) return empty;
  const from =
    slo.windowType === 'calendar' ? new Date(window.from).toISOString().slice(0, 10) : new Date(now.getTime() - (slo.windowDays - 1) * DAY).toISOString().slice(0, 10);
  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${monitorDailyStats.total}), 0)::int`,
      up: sql<number>`coalesce(sum(${monitorDailyStats.up}), 0)::int`,
    })
    .from(monitorDailyStats)
    .where(and(inArray(monitorDailyStats.monitorId, slo.monitorIds), gte(monitorDailyStats.day, from)));
  const total = Number(row?.total ?? 0);
  const good = Number(row?.up ?? 0);
  const [burnRate1h, burnRate5m, burnRate6h] = await Promise.all([
    burnRate(db, slo, HOUR, now),
    burnRate(db, slo, 5 * 60_000, now),
    burnRate(db, slo, 6 * HOUR, now),
  ]);
  const burn = { '5m': burnRate5m, '1h': burnRate1h, '6h': burnRate6h };
  if (!total) return { ...empty, burnRate1h, burnRate5m, burnRate6h, burn };
  const sli = (good / total) * 100;
  const budgetRemaining = 1 - (total - good) / total / allowedErrorRate(slo.target);
  return { ...base, sli, good, total, budgetRemaining, burnRate1h, burnRate5m, burnRate6h, burn, state: stateOf(sli, slo.target, slo.warningTarget, budgetRemaining) };
}

function cachedStatus(slo: Slo, list: SloStatusRow[], now: number): SloStatus | null {
  const info = statusRowsInfo(slo, list);
  if (!info?.computedAt) return null;
  if (now - info.computedAt > CACHE_MS || info.computedAt < slo.updatedAt.getTime()) return null;
  return info;
}

async function statusOf(db: DB, slo: Slo, now: Date, list: SloStatusRow[]): Promise<SloStatus> {
  const t = now.getTime();
  // the cache describes the present: a status for another instant is computed
  if (Math.abs(t - Date.now()) < 60_000) {
    const cached = cachedStatus(slo, list, t);
    if (cached) return cached;
  }
  const pointsLive = slo.pointsThrough !== null && slo.pointsThrough.getTime() >= t - STALE_POINTS_MS;
  if (!pointsLive && slo.sliType === 'monitor') return liveMonitorStatus(db, slo, now);
  const stored = statusRowsInfo(slo, list);
  const labels = Object.fromEntries((stored?.groups ?? []).map((g) => [g.grp, g.label]));
  return evaluationInfo(slo, await evaluateStatus({ db }, slo, t, labels), { error: stored?.error ?? null, warnings: stored?.warnings ?? [] });
}

/** Status of an SLO: SLI, error budget and burn rates over its window (plus groups and forecast in v2). */
export async function computeSlo(db: DB, slo: Slo, now = new Date()): Promise<SloStatus> {
  const rows = (await loadStatusRows({ db }, [slo.id])).get(slo.id) ?? [];
  return statusOf(db, slo, now, rows);
}

/** computeSlo for many SLOs, reading the cached statuses in one query. */
export async function computeSlos(db: DB, list: Slo[], now = new Date()): Promise<Map<string, SloStatus>> {
  const rows = await loadStatusRows(
    { db },
    list.map((s) => s.id),
  );
  const out = new Map<string, SloStatus>();
  for (const s of list) out.set(s.id, await statusOf(db, s, now, rows.get(s.id) ?? []));
  return out;
}

/**
 * Every minute: bring each enabled SLO's points and status up to date, run its alert policies (pages
 * and tickets through the alert pipeline) and error-budget policies, and end expired release freezes.
 */
export async function sloTick(ctx: Ctx, opts: { now?: number; budgetMs?: number } = {}): Promise<void> {
  await refreshAll(ctx, opts);
  try {
    await endExpiredFreezes(ctx, opts.now ?? Date.now());
  } catch (err) {
    ctx.log.error(`Ending expired release freezes failed: ${errorMessage(err)}`);
  }
}
