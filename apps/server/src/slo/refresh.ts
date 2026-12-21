// One SLO refresh: catch the SLI points up (outage gap, live minutes, roll-up, budgeted backfill,
// pruning), evaluate the status, store it and record state changes, then optionally run the alert and
// budget policies. Runs under the SLO's mutex so ticks and API saves never interleave.
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { monitorDailyStats, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { allowedErrorRate, SLO_STATE_LABEL, stateOf, type SloState, type SloStatusInfo } from '../shared/slo';
import { n, rows } from './db';
import { runPolicies } from './evaluate';
import { writeSloEvent } from './events';
import { backfillStep, historyMs, LIVE_LOOKBACK, minuteFloor, prunePoints, refreshLive, replacePoints, resetPoints, rollup, type PassOutput } from './points';
import { computePoints, type SliDefinition, type SloRow } from './sources';
import { evaluateStatus, evaluationInfo, groupLabel, loadMainStatus, sliceMinutesOf, writeStatus, type SloEvaluation } from './status';
import { DAY, floorTo, HOUR, MINUTE } from './window';

export interface RefreshOptions {
  now?: number;
  /** Time for backfilling history (ms); live points and the status are always brought up to date. */
  budgetMs?: number;
  /** Run the alert and budget policies on the new status (the tick does; API saves do not page). */
  policies?: boolean;
}

export interface RefreshResult {
  slo: SloRow;
  evaluation: SloEvaluation;
  info: SloStatusInfo;
}

/** Longer outages are recomputed by the backfill rather than in one go. */
const MAX_GAP_MS = 6 * HOUR;
const MAX_WARNINGS = 10;

export function refreshSlo(ctx: Ctx, sloId: string, opts: RefreshOptions = {}): Promise<RefreshResult | null> {
  return ctx.mutex.run(`slo:${sloId}`, () => refreshLocked(ctx, sloId, opts));
}

async function refreshLocked(ctx: Ctx, sloId: string, opts: RefreshOptions): Promise<RefreshResult | null> {
  const [slo] = await ctx.db.select().from(slos).where(eq(slos.id, sloId));
  if (!slo) return null;
  const now = opts.now ?? Date.now();
  const started = Date.now();
  const prev = await loadMainStatus(ctx, slo.id);
  const labels: Record<string, string> = { ...((prev?.extras as { labels?: Record<string, string> } | null)?.labels ?? {}) };
  const warnings = new Set<string>();
  const absorb = (out: PassOutput) => {
    Object.assign(labels, out.labels);
    for (const w of out.warnings) warnings.add(w);
  };
  let error: string | null = null;
  try {
    await catchUpGap(ctx, slo, now, absorb);
    absorb(await refreshLive(ctx, slo, now));
    await rollup(ctx, slo.id, now);
    await repairMonitorDays(ctx, slo, now, absorb);
    const left = (opts.budgetMs ?? 3000) - (Date.now() - started);
    if (!slo.backfilledAt && left > 0) absorb(await backfillStep(ctx, slo, now, left));
    await prunePoints(ctx, slo, now);
  } catch (err) {
    error = errorMessage(err);
    ctx.log.warn(`SLO "${slo.name}" points: ${error}`);
  }
  const evaluation = await evaluateStatus(ctx, slo, now, labels);
  const list = [...warnings].slice(0, MAX_WARNINGS);
  await writeStatus(ctx, slo, evaluation, { labels: Object.fromEntries(evaluation.groups.map((g) => [g.grp, g.label])), warnings: list, error });
  const state = evaluation.overall.state;
  if (prev && prev.state !== state && slo.enabled) {
    await writeSloEvent(ctx, slo.id, 'state', stateMessage(prev.state as SloState, state, evaluation), {
      from: prev.state,
      to: state,
      sli: evaluation.overall.sli,
      budgetRemaining: evaluation.overall.budgetRemaining,
    }, now);
  }
  if (opts.policies && slo.enabled) await runPolicies(ctx, slo, evaluation, now);
  return { slo, evaluation, info: evaluationInfo(slo, evaluation, { error, warnings: list }) };
}

function stateMessage(from: SloState, to: SloState, ev: SloEvaluation): string {
  const sli = ev.overall.sli === null ? '' : ` (SLI ${ev.overall.sli.toFixed(3)}%${ev.overall.budgetRemaining !== null ? `, ${(ev.overall.budgetRemaining * 100).toFixed(1)}% of the budget left` : ''})`;
  return `${SLO_STATE_LABEL[from]} → ${SLO_STATE_LABEL[to]}${sli}`;
}

/**
 * After the server was down for a while, minute points stop at `pointsThrough`: fold what is there
 * into hours and recompute the missing hours (or, after a long outage, start over through backfill).
 */
async function catchUpGap(ctx: Ctx, slo: SloRow, now: number, absorb: (out: PassOutput) => void): Promise<void> {
  if (!slo.pointsThrough) return;
  const floor = minuteFloor(now);
  const resume = slo.pointsThrough.getTime() - LIVE_LOOKBACK;
  if (resume >= floor) return;
  const from = Math.max(floorTo(resume, HOUR), floorTo(now - historyMs(slo), HOUR));
  if (floor - from > MAX_GAP_MS) {
    await resetPoints(ctx, slo.id);
    slo.pointsThrough = null;
    slo.backfillCursor = null;
    slo.backfilledAt = null;
    return;
  }
  await rollup(ctx, slo.id, now);
  const out = await computePoints(ctx, slo, from, floor, HOUR, now);
  await replacePoints(ctx, slo.id, 3600, from, floor, out.points);
  absorb(out);
}

/** When each monitor SLO last compared its points with the monitors' daily stats. */
const repairChecks = new Map<string, number>();
const REPAIR_EVERY_MS = HOUR;
/** Right after a backfill, history imported in the meantime is looked for on every pass. */
const REPAIR_FRESH_MS = 15 * MINUTE;

/**
 * Monitor history can show up after its points were computed (daily stats imported from another
 * tool, runners flushing buffered results): past days whose point totals no longer match the
 * monitors' daily stats are recomputed.
 */
async function repairMonitorDays(ctx: Ctx, slo: SloRow, now: number, absorb: (out: PassOutput) => void): Promise<void> {
  if (slo.sliType !== 'monitor' || !slo.monitorIds.length || !slo.pointsThrough) return;
  const last = repairChecks.get(slo.id);
  const fresh = !!slo.backfilledAt && now - slo.backfilledAt.getTime() < REPAIR_FRESH_MS;
  if (!fresh && last !== undefined && last <= now && now - last < REPAIR_EVERY_MS) return;
  repairChecks.set(slo.id, now);
  const today = floorTo(now, DAY);
  const computed = slo.backfilledAt ? now - historyMs(slo) : (slo.backfillCursor?.getTime() ?? minuteFloor(now));
  const first = Math.ceil(computed / DAY) * DAY;
  if (first >= today) return;
  const iso = (t: number) => new Date(t).toISOString();
  const daily = await ctx.db
    .select({ day: monitorDailyStats.day, total: sql<number>`sum(${monitorDailyStats.total})::float8` })
    .from(monitorDailyStats)
    .where(and(inArray(monitorDailyStats.monitorId, slo.monitorIds), gte(monitorDailyStats.day, iso(first).slice(0, 10)), lt(monitorDailyStats.day, iso(today).slice(0, 10))))
    .groupBy(monitorDailyStats.day);
  if (!daily.length) return;
  const stored = await rows<{ d: number; total: number }>(
    ctx,
    sql`select floor(extract(epoch from ts) / 86400)::float8 as d, sum(total)::float8 as total
      from slo_sli_points
      where slo_id = ${slo.id} and grp = '' and ts >= ${iso(first)}::timestamptz and ts < ${iso(today)}::timestamptz
      group by 1`,
  );
  const have = new Map(stored.map((r) => [n(r.d) * DAY, n(r.total)] as const));
  const days = daily
    .map((r) => ({ t: Date.parse(`${r.day}T00:00:00Z`), total: n(r.total) }))
    .filter((r) => Math.abs(r.total - (have.get(r.t) ?? 0)) > Math.max(2, r.total * 0.002))
    .map((r) => r.t)
    .sort((a, b) => a - b);
  if (!days.length) return;
  const ranges: [number, number][] = [];
  for (const d of days) {
    const prev = ranges[ranges.length - 1];
    if (prev && prev[1] === d) prev[1] = d + DAY;
    else ranges.push([d, d + DAY]);
  }
  const floor = minuteFloor(now);
  for (const [from, to] of ranges) {
    if (from < floor) {
      const end = Math.min(to, floor);
      const out = await computePoints(ctx, slo, from, end, HOUR, now);
      await replacePoints(ctx, slo.id, 3600, from, end, out.points);
      absorb(out);
    }
    if (to > floor) {
      const start = Math.max(from, floor);
      const out = await computePoints(ctx, slo, start, to, MINUTE, now);
      await replacePoints(ctx, slo.id, 60, start, to, out.points);
      absorb(out);
    }
  }
  ctx.log.info(`SLO "${slo.name}": recomputed ${days.length} day(s) of monitor history that changed after it was computed`);
}

/** Refreshes every enabled SLO and runs its policies; backfill shares a time budget across SLOs. */
export async function refreshAll(ctx: Ctx, opts: { now?: number; budgetMs?: number; perSloMs?: number } = {}): Promise<void> {
  const list = await ctx.db.select({ id: slos.id, name: slos.name }).from(slos).where(eq(slos.enabled, true));
  const deadline = Date.now() + (opts.budgetMs ?? 10_000);
  for (const s of list) {
    const left = deadline - Date.now();
    try {
      await refreshSlo(ctx, s.id, { now: opts.now, budgetMs: Math.max(0, Math.min(opts.perSloMs ?? 3000, left)), policies: true });
    } catch (err) {
      ctx.log.error(`SLO "${s.name}" evaluation failed: ${errorMessage(err)}`);
    }
  }
}

// ---------------------------------------------------------------- preview

export interface SloPreview {
  from: number;
  to: number;
  sli: number | null;
  good: number;
  total: number;
  /** Budget left had the preview period been the SLO window. */
  budgetRemaining: number | null;
  state: SloState;
  /** Hourly SLI of the whole SLO. */
  series: { t: number; sli: number | null; good: number; total: number }[];
  /** Worst groups first. */
  groups: { grp: string; label: string; sli: number | null; good: number; total: number }[];
  warnings: string[];
  sliceMinutes: number | null;
}

/** What an unsaved SLO definition would have measured recently (30 days of checks, a week of telemetry). */
export async function previewSlo(
  ctx: Ctx,
  draft: SliDefinition & { target: number; warningTarget?: number | null },
  now = Date.now(),
): Promise<SloPreview> {
  const days = draft.sliType === 'monitor' || draft.sliType === 'monitor_slice' ? 30 : draft.sliType === 'time_slice' ? 3 : 7;
  const to = floorTo(now, MINUTE);
  const from = floorTo(to - days * DAY, HOUR);
  const out = await computePoints(ctx, draft, from, to, HOUR, now);
  const series = new Map<number, { good: number; total: number }>();
  const groups = new Map<string, { good: number; total: number }>();
  let good = 0;
  let total = 0;
  for (const p of out.points) {
    if (p.grp) {
      const g = groups.get(p.grp) ?? { good: 0, total: 0 };
      g.good += p.good;
      g.total += p.total;
      groups.set(p.grp, g);
      continue;
    }
    good += p.good;
    total += p.total;
    const s = series.get(p.ts) ?? { good: 0, total: 0 };
    s.good += p.good;
    s.total += p.total;
    series.set(p.ts, s);
  }
  const allowed = allowedErrorRate(draft.target);
  const sliceMinutes = sliceMinutesOf(draft);
  const bad = Math.max(0, total - good);
  const sli = total > 0 ? (good / total) * 100 : null;
  let budgetRemaining: number | null = null;
  if (total > 0) budgetRemaining = sliceMinutes === null ? 1 - bad / total / allowed : 1 - bad / Math.max(1e-9, (allowed * (to - from)) / (sliceMinutes * MINUTE));
  const pointSeries = [];
  for (let t = from; t < to; t += HOUR) {
    const s = series.get(t);
    pointSeries.push({ t, sli: s && s.total > 0 ? (s.good / s.total) * 100 : null, good: s?.good ?? 0, total: s?.total ?? 0 });
  }
  return {
    from,
    to,
    sli,
    good,
    total,
    budgetRemaining,
    state: stateOf(sli, draft.target, draft.warningTarget ?? null, budgetRemaining),
    series: pointSeries,
    groups: [...groups.entries()]
      .map(([grp, g]) => ({ grp, label: out.labels[grp] ?? groupLabel(grp), sli: g.total > 0 ? (g.good / g.total) * 100 : null, good: g.good, total: g.total }))
      .sort((a, b) => (a.sli ?? 101) - (b.sli ?? 101) || b.total - a.total)
      .slice(0, 20),
    warnings: out.warnings,
    sliceMinutes,
  };
}
