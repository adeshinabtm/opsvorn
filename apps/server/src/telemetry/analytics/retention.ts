// Retention: of the people who did a start event in a period (their cohort), how many came back and
// did the return event 1, 2, 3… periods later. Periods are UTC calendar days, ISO weeks or months.
//  - first_time: people whose first-ever start event falls in the range (new users);
//  - recurring: a person joins the cohort of every period in which they did the start event.
// Bounded retention counts returns in exactly period N; unbounded counts period N or later.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { commonWhere, matcherSql, propExpr, rangeOf } from './filters';
import { bucketSql, nextBucket, truncMs } from './insights';
import { andAll, byText, DAY_MS, tsParam, query } from './sqlutil';
import type { RetentionCohort, RetentionQuery, RetentionResult } from './types';

const DEFAULT_PERIODS = { day: 14, week: 8, month: 6 } as const;
const MAX_COHORTS = 60;

interface PersonRetention {
  starts: number[];
  returns: number[];
  bd: string | null;
}

/** Cohort tables from per-person start and return periods (pure; exported for tests). */
export function cohortTable(
  persons: PersonRetention[],
  opts: { period: 'day' | 'week' | 'month'; periods: number; from: number; to: number; now: number; mode: 'first_time' | 'recurring'; bounded: boolean },
): Array<{ start: number; size: number; values: Array<number | null>; byBd: Map<string | null, { size: number; values: number[] }> }> {
  const starts: number[] = [];
  for (let b = truncMs(opts.from, opts.period); b < opts.to && starts.length < MAX_COHORTS; b = nextBucket(b, opts.period)) starts.push(b);
  const index = new Map(starts.map((s, i) => [s, i]));
  // offsets[i][n] = bucket n periods after cohort i
  const offsets = starts.map((s) => {
    const out = [s];
    for (let n = 1; n <= opts.periods + 1; n++) out.push(nextBucket(out[n - 1]!, opts.period));
    return out;
  });
  const cohorts = starts.map((start) => ({
    start,
    size: 0,
    returned: new Array<number>(opts.periods + 1).fill(0),
    byBd: new Map<string | null, { size: number; values: number[] }>(),
  }));
  for (const p of persons) {
    const startList = opts.mode === 'first_time' ? (p.starts.length ? [Math.min(...p.starts)] : []) : [...new Set(p.starts)];
    const returns = new Set(p.returns);
    const lastReturn = p.returns.length ? Math.max(...p.returns) : -Infinity;
    for (const s of startList) {
      const i = index.get(s);
      if (i === undefined) continue;
      const c = cohorts[i]!;
      c.size++;
      let bd = c.byBd.get(p.bd);
      if (!bd) c.byBd.set(p.bd, (bd = { size: 0, values: new Array<number>(opts.periods + 1).fill(0) }));
      bd.size++;
      for (let n = 1; n <= opts.periods; n++) {
        const target = offsets[i]![n]!;
        const back = opts.bounded ? returns.has(target) : lastReturn >= target;
        if (back) {
          c.returned[n]!++;
          bd.values[n]!++;
        }
      }
    }
  }
  return cohorts.map((c, i) => {
    const values: Array<number | null> = c.returned.map((v, n) => {
      if (n === 0) return c.size;
      // A period counts once it has ended.
      return offsets[i]![n + 1]! <= opts.now ? v : null;
    });
    for (const bd of c.byBd.values()) bd.values[0] = bd.size;
    return { start: c.start, size: c.size, values, byBd: c.byBd };
  });
}

/** Size-weighted share retained in each period, over the cohorts that completed it. */
export function retentionCurve(cohorts: Array<{ size: number; values: Array<number | null> }>, periods: number): Array<number | null> {
  const out: Array<number | null> = [];
  for (let n = 0; n <= periods; n++) {
    let size = 0;
    let back = 0;
    for (const c of cohorts) {
      const v = c.values[n];
      if (v === null || v === undefined || !c.size) continue;
      size += c.size;
      back += n === 0 ? c.size : v;
    }
    out.push(size ? back / size : null);
  }
  return out;
}

export async function runRetention(ctx: Pick<Ctx, 'db'>, q: RetentionQuery, now = Date.now()): Promise<RetentionResult> {
  const started = Date.now();
  if (!q.startEvent?.event || !q.returnEvent?.event) throw badRequest('Pick a start event and a return event');
  const period = q.period === 'day' || q.period === 'month' ? q.period : 'week';
  const periods = Math.min(Math.max(Math.trunc(q.periods ?? DEFAULT_PERIODS[period]), 1), 60);
  const mode = q.mode === 'recurring' ? 'recurring' : 'first_time';
  const bounded = q.bounded !== false;
  const { from, to } = rangeOf(q, now);

  let lastStart = truncMs(to - 1, period);
  for (let n = 0; n <= periods + 1; n++) lastStart = nextBucket(lastStart, period);
  const returnTo = Math.min(lastStart, now + DAY_MS);

  const startM = matcherSql('e', q.startEvent);
  const retM = matcherSql('e', q.returnEvent);
  const inRange = sql`e.ts >= ${tsParam(from)} and e.ts < ${tsParam(to)}`;
  const bucket = bucketSql('e', period);
  const where = andAll([...(await commonWhere(ctx, 'e', q, from, returnTo)), sql`(${startM} or ${retM})`]);
  const eventBd = q.breakdown?.key && q.breakdown.scope !== 'user' ? sql`coalesce(${propExpr('e', q.breakdown.key)}, '(none)')` : sql`null::text`;
  const userBd = q.breakdown?.key && q.breakdown.scope === 'user' ? sql`coalesce(${propExpr('bu', q.breakdown.key, 'user')}, '(none)')` : sql`g.bd`;
  const firstTime =
    mode === 'first_time'
      ? sql`and not exists (select 1 from analytics_events e2 where e2.person_id = e.person_id and ${matcherSql('e2', q.startEvent)} and e2.ts < ${tsParam(from)})`
      : sql``;
  const res = await query<{ starts: string | null; returns: string | null; bd: string | null }>(
    ctx,
    sql`select g.starts, g.returns, ${userBd} as bd from (
          select e.person_id,
            string_agg(distinct (${bucket})::bigint::text, ',') filter (where ${startM} and ${inRange}) as starts,
            string_agg(distinct (${bucket})::bigint::text, ',') filter (where ${retM}) as returns,
            (array_agg(${eventBd} order by e.ts) filter (where ${startM} and ${inRange}))[1] as bd
          from analytics_events e
          where ${where}
          group by e.person_id
          having bool_or(${startM} and ${inRange}) ${firstTime}
        ) g ${q.breakdown?.scope === 'user' ? sql`left join analytics_users bu on bu.person_id = g.person_id` : sql``}`,
  );
  const persons: PersonRetention[] = res.map((r) => ({
    starts: r.starts ? r.starts.split(',').map(Number) : [],
    returns: r.returns ? r.returns.split(',').map(Number) : [],
    bd: q.breakdown?.key ? (r.bd ?? '(none)') : null,
  }));
  const table = cohortTable(persons, { period, periods, from, to, now, mode, bounded });
  const cohorts: RetentionCohort[] = table.map((c) => ({ start: c.start, breakdown: null, size: c.size, values: c.values }));

  const breakdowns: RetentionResult['breakdowns'] = [];
  if (q.breakdown?.key) {
    const totals = new Map<string, number>();
    for (const c of table) for (const [bd, v] of c.byBd) totals.set(bd ?? '(none)', (totals.get(bd ?? '(none)') ?? 0) + v.size);
    const top = [...totals].sort((a, b) => b[1] - a[1] || byText(a[0], b[0])).slice(0, 10);
    for (const [value, size] of top) {
      const list = table.map((c) => {
        const v = c.byBd.get(value);
        return { size: v?.size ?? 0, values: c.values.map((cv, n) => (cv === null ? null : n === 0 ? (v?.size ?? 0) : (v?.values[n] ?? 0))) };
      });
      breakdowns.push({ value, size, curve: retentionCurve(list, periods) });
    }
  }

  return { period, periods, cohorts, curve: retentionCurve(cohorts, periods), breakdowns, tookMs: Date.now() - started };
}
