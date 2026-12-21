// SLO status from precomputed points: SLI and error budget over the window, burn rates over the
// burn windows, for the whole SLO and per group, with corrected time left out. The result is
// written to slo_status so lists, dashboards and the legacy computeSlo stay cheap.
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { sloStatus } from '../db/schema';
import {
  allowedErrorRate,
  burnWindowMinutes,
  effectivePolicies,
  minutesLabel,
  stateOf,
  windowLabel,
  type SloGroupStatus,
  type SloState,
  type SloStatusInfo,
} from '../shared/slo';
import { correctionIntervals, loadCorrections, MAX_INTERVALS, mergeIntervals, totalMs, type Interval } from './corrections';
import { n, rows, type SloDb } from './db';
import type { SloRow } from './sources';
import { calendarPeriod, DAY, HOUR, MINUTE, validTimezone, windowBounds, type WindowBounds } from './window';

export type SloStatusRow = typeof sloStatus.$inferSelect;

export interface SloNumbers {
  sli: number | null;
  good: number;
  total: number;
  budgetRemaining: number | null;
  burn: Record<string, number | null>;
  state: SloState;
}

export interface SloEvaluation {
  overall: SloNumbers;
  groups: SloGroupStatus[];
  window: WindowBounds;
  computedAt: number;
  sliceMinutes: number | null;
  correctedMs: number;
  budgetUnits: { allowed: number; spent: number } | null;
  exhaustionAt: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Slice length of time-slice SLIs (their budget counts every slice of the window), null for event SLIs. */
export function sliceMinutesOf(slo: Pick<SloRow, 'sliType' | 'sli'>): number | null {
  if (slo.sliType === 'time_slice') return slo.sli.timeSlice?.sliceMinutes === 5 ? 5 : 1;
  if (slo.sliType === 'monitor_slice') return slo.sli.monitorSlice?.sliceMinutes === 5 ? 5 : 1;
  return null;
}

/** Whether a point is corrected: its midpoint falls inside one of the (numeric, trusted) intervals. */
export function correctedSql(list: Interval[]) {
  if (!list.length) return sql.raw('false');
  const mid = '(extract(epoch from p.ts) * 1000 + p.res * 500)';
  const values = list.map(([a, b]) => `(${Math.round(a)}::float8, ${Math.round(b)}::float8)`).join(', ');
  return sql.raw(`exists (select 1 from (values ${values}) as c(s, e) where ${mid} >= c.s and ${mid} < c.e)`);
}

function clip(list: Interval[], from: number, to: number): Interval[] {
  return list.filter(([a, b]) => b > from && a < to).map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as Interval);
}

/** Corrected intervals of an SLO between `from` and `to` (scheduled future corrections included). */
export async function sloCorrectedIntervals(db: SloDb, sloId: string, from: number, to: number, now: number): Promise<Interval[]> {
  const { list, windows } = await loadCorrections(db, [sloId]);
  if (!list.length) return [];
  return mergeIntervals(list.flatMap((c) => correctionIntervals(c, from, to, now, windows))).slice(0, MAX_INTERVALS);
}

interface Sums {
  good: number;
  total: number;
  burn: { bad: number; total: number }[];
}

async function sumPoints(db: SloDb, sloId: string, from: number, now: number, burnMinutes: number[], corrected: Interval[]): Promise<Map<string, Sums>> {
  const minFrom = Math.min(from, now - Math.max(0, ...burnMinutes) * MINUTE);
  const cols = [
    sql`coalesce(sum(good) filter (where ts >= ${iso(from)}::timestamptz and not c), 0) as good`,
    sql`coalesce(sum(total) filter (where ts >= ${iso(from)}::timestamptz and not c), 0) as total`,
    ...burnMinutes.flatMap((m, i) => {
      const since = iso(now - m * MINUTE);
      return [
        sql`sum(total - good) filter (where ts >= ${since}::timestamptz and not c) as ${sql.raw(`b${i}`)}`,
        sql`sum(total) filter (where ts >= ${since}::timestamptz and not c) as ${sql.raw(`t${i}`)}`,
      ];
    }),
  ];
  const list = await rows<Record<string, unknown>>(
    db,
    sql`select grp, ${sql.join(cols, sql`, `)}
        from (select p.grp, p.ts, p.good, p.total, ${correctedSql(clip(corrected, minFrom, now + MINUTE))} as c
              from slo_sli_points p
              where p.slo_id = ${sloId} and p.ts >= ${iso(minFrom)}::timestamptz and p.ts <= ${iso(now)}::timestamptz) x
        group by grp`,
  );
  const out = new Map<string, Sums>();
  for (const r of list)
    out.set(String(r.grp ?? ''), {
      good: n(r.good),
      total: n(r.total),
      burn: burnMinutes.map((_, i) => ({ bad: n(r[`b${i}`]), total: n(r[`t${i}`]) })),
    });
  return out;
}

/** Status of an SLO from its points at `now`. */
export async function evaluateStatus(db: SloDb, slo: SloRow, now: number, labels: Record<string, string> = {}): Promise<SloEvaluation> {
  const window = windowBounds(slo, now);
  const burnMinutes = burnWindowMinutes(effectivePolicies(slo).filter((p) => p.enabled));
  const sliceMinutes = sliceMinutesOf(slo);
  const allowed = allowedErrorRate(slo.target);
  const periodEnd = slo.windowType === 'calendar' ? window.from + window.lengthMs : now;
  const corrFrom = Math.min(window.from, now - Math.max(...burnMinutes) * MINUTE);
  const corrected = await sloCorrectedIntervals(db, slo.id, corrFrom, Math.max(now, periodEnd) + MINUTE, now);
  const correctedMs = totalMs(clip(corrected, window.from, periodEnd));
  const sums = await sumPoints(db, slo.id, window.from, now, burnMinutes, corrected);

  // slice SLIs: the budget is a share of every slice in the (whole) window, less corrected time
  const sliceAllowed = sliceMinutes === null ? null : (allowed * Math.max(0, window.lengthMs - correctedMs)) / (sliceMinutes * MINUTE);
  const numbers = (s: Sums | undefined): SloNumbers => {
    const good = s?.good ?? 0;
    const total = s?.total ?? 0;
    const bad = Math.max(0, total - good);
    const sli = total > 0 ? (good / total) * 100 : null;
    let budgetRemaining: number | null = null;
    let stateSli = sli;
    if (total > 0) {
      if (sliceAllowed !== null) {
        budgetRemaining = sliceAllowed > 0 ? 1 - bad / sliceAllowed : bad > 0 ? -1 : 1;
        // judged against the whole window: bad slices early in a period do not breach it yet
        const slices = Math.max(1, sliceAllowed / allowed);
        stateSli = Math.min(100, (1 - bad / slices) * 100);
      } else budgetRemaining = 1 - bad / total / allowed;
    }
    const burn: Record<string, number | null> = {};
    burnMinutes.forEach((m, i) => {
      const b = s?.burn[i];
      burn[minutesLabel(m)] = b && b.total > 0 ? b.bad / b.total / allowed : null;
    });
    return { sli, good, total, budgetRemaining, burn, state: stateOf(stateSli, slo.target, slo.warningTarget, budgetRemaining) };
  };

  const overall = numbers(sums.get(''));
  const groups: SloGroupStatus[] = [...sums.entries()]
    .filter(([grp]) => grp !== '')
    .map(([grp, s]) => ({ grp, label: labels[grp] ?? groupLabel(grp), ...numbers(s) }))
    .sort((a, b) => (a.sli ?? 101) - (b.sli ?? 101) || b.total - a.total || a.grp.localeCompare(b.grp));
  const bad = Math.max(0, overall.total - overall.good);
  const budgetUnits = overall.total > 0 ? { allowed: sliceAllowed ?? allowed * overall.total, spent: bad } : null;
  // forecast: when the remaining budget runs out at the burn rate of the last day
  const dayBurn = overall.burn['1d'] ?? overall.burn['6h'] ?? null;
  const exhaustionAt =
    overall.budgetRemaining !== null && overall.budgetRemaining > 0 && dayBurn !== null && dayBurn > 0
      ? Math.round(now + (overall.budgetRemaining * window.lengthMs) / dayBurn)
      : null;
  return { overall, groups, window, computedAt: now, sliceMinutes, correctedMs, budgetUnits, exhaustionAt };
}

/** "service:checkout,env:prod" → "checkout · prod" */
export function groupLabel(grp: string): string {
  if (!grp || grp === '*') return 'All';
  return grp
    .split(',')
    .map((part) => {
      const i = part.indexOf(':');
      return i > 0 ? part.slice(i + 1) || '(none)' : part;
    })
    .join(' · ');
}

// ---------------------------------------------------------------- slo_status

/** The stored whole-SLO status row. */
export async function loadMainStatus(db: SloDb, sloId: string): Promise<SloStatusRow | undefined> {
  const [row] = await db.db.select().from(sloStatus).where(and(eq(sloStatus.sloId, sloId), eq(sloStatus.grp, '')));
  return row;
}

/** Stores an evaluation: the whole-SLO row and one row per group (groups that went away are dropped). */
export async function writeStatus(db: SloDb, slo: SloRow, ev: SloEvaluation, extras: Record<string, unknown>): Promise<void> {
  const computedAt = new Date(ev.computedAt);
  const base = {
    window: { from: ev.window.from, to: ev.window.to, lengthMs: ev.window.lengthMs, label: ev.window.label },
    sliceMinutes: ev.sliceMinutes,
    correctedMs: ev.correctedMs,
    budgetUnits: ev.budgetUnits,
    exhaustionAt: ev.exhaustionAt,
  };
  const values = [
    { sloId: slo.id, grp: '', computedAt, ...ev.overall, extras: { ...base, ...extras } },
    ...ev.groups.map((g) => ({
      sloId: slo.id,
      grp: g.grp,
      computedAt,
      sli: g.sli,
      good: g.good,
      total: g.total,
      budgetRemaining: g.budgetRemaining,
      burn: g.burn,
      state: g.state,
      extras: { label: g.label },
    })),
  ];
  await db.db.transaction(async (tx) => {
    for (let i = 0; i < values.length; i += 200)
      await tx
        .insert(sloStatus)
        .values(values.slice(i, i + 200))
        .onConflictDoUpdate({
          target: [sloStatus.sloId, sloStatus.grp],
          set: {
            computedAt: sql`excluded.computed_at`,
            sli: sql`excluded.sli`,
            good: sql`excluded.good`,
            total: sql`excluded.total`,
            budgetRemaining: sql`excluded.budget_remaining`,
            burn: sql`excluded.burn`,
            state: sql`excluded.state`,
            extras: sql`excluded.extras`,
          },
        });
    await tx.delete(sloStatus).where(
      and(
        eq(sloStatus.sloId, slo.id),
        notInArray(
          sloStatus.grp,
          values.map((v) => v.grp),
        ),
      ),
    );
  });
}

export async function loadStatusRows(db: SloDb, sloIds: string[]): Promise<Map<string, SloStatusRow[]>> {
  const out = new Map<string, SloStatusRow[]>();
  if (!sloIds.length) return out;
  for (const r of await db.db.select().from(sloStatus).where(inArray(sloStatus.sloId, sloIds))) {
    if (!out.has(r.sloId)) out.set(r.sloId, []);
    out.get(r.sloId)!.push(r);
  }
  return out;
}

const burnOf = (b: Record<string, number | null> | null | undefined, k: string) => (b && typeof b[k] === 'number' ? b[k]! : null);

/** API status from an evaluation. */
export function evaluationInfo(slo: SloRow, ev: SloEvaluation, extras: { error?: string | null; warnings?: string[] } = {}): SloStatusInfo {
  return {
    sli: ev.overall.sli,
    good: ev.overall.good,
    total: ev.overall.total,
    budgetRemaining: ev.overall.budgetRemaining,
    burnRate1h: burnOf(ev.overall.burn, '1h'),
    burnRate5m: burnOf(ev.overall.burn, '5m'),
    burnRate6h: burnOf(ev.overall.burn, '6h'),
    state: ev.overall.state,
    burn: ev.overall.burn,
    windowLabel: ev.window.label,
    windowFrom: ev.window.from,
    windowTo: ev.window.to,
    computedAt: ev.computedAt,
    groups: ev.groups,
    exhaustionAt: ev.exhaustionAt,
    error: extras.error ?? null,
    warnings: extras.warnings ?? [],
    backfilling: !slo.backfilledAt,
    sliceMinutes: ev.sliceMinutes,
    correctedMinutes: Math.round(ev.correctedMs / MINUTE),
    budgetUnits: ev.budgetUnits,
  };
}

/** API status from stored rows (the whole-SLO row and group rows). */
export function statusRowsInfo(slo: SloRow, list: SloStatusRow[]): SloStatusInfo | null {
  const main = list.find((r) => r.grp === '');
  if (!main) return null;
  const x = (main.extras ?? {}) as {
    window?: { from: number; to: number; lengthMs: number; label?: string };
    sliceMinutes?: number | null;
    correctedMs?: number;
    budgetUnits?: { allowed: number; spent: number } | null;
    exhaustionAt?: number | null;
    error?: string | null;
    warnings?: string[];
  };
  const groups: SloGroupStatus[] = list
    .filter((r) => r.grp !== '')
    .map((r) => ({
      grp: r.grp,
      label: String((r.extras as { label?: string } | null)?.label ?? groupLabel(r.grp)),
      sli: r.sli,
      good: r.good,
      total: r.total,
      budgetRemaining: r.budgetRemaining,
      burn: r.burn ?? {},
      state: r.state as SloState,
    }))
    .sort((a, b) => (a.sli ?? 101) - (b.sli ?? 101) || b.total - a.total || a.grp.localeCompare(b.grp));
  return {
    sli: main.sli,
    good: main.good,
    total: main.total,
    budgetRemaining: main.budgetRemaining,
    burnRate1h: burnOf(main.burn, '1h'),
    burnRate5m: burnOf(main.burn, '5m'),
    burnRate6h: burnOf(main.burn, '6h'),
    state: main.state as SloState,
    burn: main.burn ?? {},
    windowLabel: x.window?.label ?? windowLabel(slo),
    windowFrom: x.window?.from,
    windowTo: x.window?.to,
    computedAt: main.computedAt.getTime(),
    groups,
    exhaustionAt: x.exhaustionAt ?? null,
    error: x.error ?? null,
    warnings: x.warnings ?? [],
    backfilling: !slo.backfilledAt,
    sliceMinutes: x.sliceMinutes ?? null,
    correctedMinutes: Math.round((x.correctedMs ?? 0) / MINUTE),
    budgetUnits: x.budgetUnits ?? null,
  };
}

// ---------------------------------------------------------------- history

export interface HistoryBucket {
  t: number;
  /** Day ("2026-12-01", in the SLO's timezone) for daily buckets. */
  day?: string;
  good: number;
  total: number;
  /** SLI of the bucket alone. */
  sli: number | null;
  /** SLI and budget of the SLO window ending with the bucket (rolling) or of its period so far (calendar). */
  windowSli: number | null;
  budgetRemaining: number | null;
}

/**
 * SLI per hour or day over [from, to), with the window SLI and remaining budget as of each bucket
 * (corrected time left out). Daily buckets follow the SLO's timezone.
 */
export async function sloHistory(
  db: SloDb,
  slo: SloRow,
  opts: { from: number; to: number; bucket: 'hour' | 'day'; grp?: string; now: number },
): Promise<HistoryBucket[]> {
  const tz = validTimezone(slo.timezone);
  const window = windowBounds(slo, opts.to);
  const calendar = slo.windowType === 'calendar';
  // rolling windows need one window of history before the first bucket
  const queryFrom = calendar ? Math.min(opts.from, calendarPeriod(unitOf(slo), tz, opts.from).from) : opts.from - window.lengthMs;
  const corrected = await sloCorrectedIntervals(db, slo.id, queryFrom, opts.to, opts.now);
  const bucketSql =
    opts.bucket === 'day' ? sql`(date_trunc('day', p.ts at time zone ${tz}) at time zone ${tz})` : sql`date_trunc('hour', p.ts)`;
  const list = await rows<{ t: unknown; good: unknown; total: unknown }>(
    db,
    sql`select extract(epoch from b) * 1000 as t, sum(good) as good, sum(total) as total
        from (select ${bucketSql} as b, p.good, p.total, ${correctedSql(clip(corrected, queryFrom, opts.to))} as c
              from slo_sli_points p
              where p.slo_id = ${slo.id} and p.grp = ${opts.grp ?? ''} and p.ts >= ${iso(queryFrom)}::timestamptz and p.ts < ${iso(opts.to)}::timestamptz) x
        where not c
        group by b order by b`,
  );
  const allowed = allowedErrorRate(slo.target);
  const sliceMinutes = sliceMinutesOf(slo);
  const buckets = list.map((r) => ({ t: n(r.t), good: n(r.good), total: n(r.total) }));
  const out: HistoryBucket[] = [];
  let lo = 0;
  let accGood = 0;
  let accTotal = 0;
  let period = calendar ? calendarPeriod(unitOf(slo), tz, buckets[0]?.t ?? opts.from) : null;
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    const end = b.t + (opts.bucket === 'day' ? DAY : HOUR);
    if (calendar) {
      if (period && b.t >= period.to) {
        period = calendarPeriod(unitOf(slo), tz, b.t);
        accGood = 0;
        accTotal = 0;
      }
    } else
      while (lo < i && buckets[lo]!.t < end - window.lengthMs) {
        accGood -= buckets[lo]!.good;
        accTotal -= buckets[lo]!.total;
        lo++;
      }
    accGood += b.good;
    accTotal += b.total;
    if (b.t < opts.from) continue;
    const bad = Math.max(0, accTotal - accGood);
    const lengthMs = calendar && period ? period.to - period.from : window.lengthMs;
    let budgetRemaining: number | null = null;
    if (accTotal > 0) budgetRemaining = sliceMinutes === null ? 1 - bad / accTotal / allowed : 1 - bad / Math.max(1e-9, (allowed * lengthMs) / (sliceMinutes * MINUTE));
    out.push({
      t: b.t,
      ...(opts.bucket === 'day' ? { day: DateTime.fromMillis(b.t, { zone: tz }).toISODate() ?? undefined } : {}),
      good: b.good,
      total: b.total,
      sli: b.total > 0 ? (b.good / b.total) * 100 : null,
      windowSli: accTotal > 0 ? (accGood / accTotal) * 100 : null,
      budgetRemaining,
    });
  }
  return out;
}

const unitOf = (slo: Pick<SloRow, 'calendarUnit'>) => (slo.calendarUnit === 'week' || slo.calendarUnit === 'quarter' ? slo.calendarUnit : 'month');

/** Good and valid totals of one SLO (whole SLO) over [from, to), corrections applied. */
export async function periodTotals(db: SloDb, slo: SloRow, from: number, to: number, now: number): Promise<{ good: number; total: number; correctedMs: number }> {
  const corrected = clip(await sloCorrectedIntervals(db, slo.id, from, to, now), from, to);
  const [r] = await rows<{ good: unknown; total: unknown }>(
    db,
    sql`select coalesce(sum(good), 0) as good, coalesce(sum(total), 0) as total
        from (select p.good, p.total, ${correctedSql(corrected)} as c from slo_sli_points p
              where p.slo_id = ${slo.id} and p.grp = '' and p.ts >= ${iso(from)}::timestamptz and p.ts < ${iso(to)}::timestamptz) x
        where not c`,
  );
  return { good: n(r?.good), total: n(r?.total), correctedMs: totalMs(corrected) };
}

