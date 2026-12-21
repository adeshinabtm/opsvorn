// Funnels: how many people complete a sequence of steps within a conversion window.
// The database returns each entrant's step events in time order; the matching itself is plain
// JavaScript (exported for tests):
//  - ordered: steps in order, other events allowed in between (the latest qualifying start wins,
//    which leaves the most of the window for the next steps);
//  - strict: steps back to back with no other event in between (repeats of the current step allowed);
//  - any: every step within the window, in any order (step k = steps 1..k all done).
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { commonWhere, matcherSql, propExpr, rangeOf } from './filters';
import { bucketsOf, intervalFor, markersFor, OTHER, truncMs } from './insights';
import { andAll, byText, DAY_MS, num, orAny, percentile, query, textArray, tsParam } from './sqlutil';
import type { EventMatcher, FunnelOrder, FunnelQuery, FunnelResult, FunnelStepResult } from './types';

export interface SeqEvent {
  /** Bit i set when the event matches step i. */
  mask: number;
  ts: number;
  id: number;
}

export interface Match {
  /** Steps reached (0 = did not enter). */
  level: number;
  /** Time of each reached step. */
  times: number[];
  /** Event id of each reached step. */
  ids: number[];
  /** Index (into the person's events) of the chain's first event; -1 without a chain. */
  startIdx: number;
}

const NO_MATCH: Match = { level: 0, times: [], ids: [], startIdx: -1 };
export const DEFAULT_WINDOW_MINUTES = 1440;
export const MAX_WINDOW_MINUTES = 90 * 1440;
const MAX_EVENTS_PER_PERSON = 2000;

export function matchOrdered(ev: SeqEvent[], n: number, windowMs: number, entryFrom: number, entryTo: number): Match {
  const chains: Array<{ times: number[]; ids: number[]; start: number; startIdx: number } | null> = new Array(n).fill(null);
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]!;
    if (!e.mask) continue;
    // Highest step first, so one event never advances a chain twice.
    for (let j = n - 1; j >= 0; j--) {
      if (!(e.mask & (1 << j))) continue;
      if (j === 0) {
        if (e.ts >= entryFrom && e.ts < entryTo) chains[0] = { times: [e.ts], ids: [e.id], start: e.ts, startIdx: i };
        continue;
      }
      const prev = chains[j - 1];
      if (!prev || e.ts - prev.start > windowMs) continue;
      const cur = chains[j];
      if (cur && cur.start >= prev.start) continue;
      chains[j] = { times: [...prev.times, e.ts], ids: [...prev.ids, e.id], start: prev.start, startIdx: prev.startIdx };
    }
  }
  for (let j = n - 1; j >= 0; j--) {
    const c = chains[j];
    if (c) return { level: j + 1, times: c.times, ids: c.ids, startIdx: c.startIdx };
  }
  return NO_MATCH;
}

export function matchStrict(ev: SeqEvent[], n: number, windowMs: number, entryFrom: number, entryTo: number): Match {
  let best = NO_MATCH;
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]!;
    if (!(e.mask & 1) || e.ts < entryFrom || e.ts >= entryTo) continue;
    const times = [e.ts];
    const ids = [e.id];
    let level = 1;
    for (let k = i + 1; k < ev.length && level < n; k++) {
      const x = ev[k]!;
      if (x.ts - e.ts > windowMs) break;
      if (x.mask & (1 << level)) {
        times.push(x.ts);
        ids.push(x.id);
        level++;
      } else if (!(x.mask & (1 << (level - 1)))) break;
    }
    if (level > best.level) best = { level, times, ids, startIdx: i };
    if (best.level === n) break;
  }
  return best;
}

export function matchAny(ev: SeqEvent[], n: number, windowMs: number, entryFrom: number, entryTo: number): Match {
  let best = NO_MATCH;
  const full = (1 << n) - 1;
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]!;
    if (!e.mask || e.ts < entryFrom || e.ts >= entryTo) continue;
    const first: number[] = new Array(n).fill(-1);
    let seen = 0;
    for (let k = i; k < ev.length && seen !== full; k++) {
      const x = ev[k]!;
      if (x.ts - e.ts > windowMs) break;
      for (let j = 0; j < n; j++) {
        if (x.mask & (1 << j) && first[j]! < 0) {
          first[j] = k;
          seen |= 1 << j;
        }
      }
    }
    let level = 0;
    while (level < n && seen & (1 << level)) level++;
    if (level > best.level) {
      const times: number[] = [];
      const ids: number[] = [];
      let done = 0;
      for (let j = 0; j < level; j++) {
        const x = ev[first[j]!]!;
        done = Math.max(done, x.ts);
        times.push(done);
        ids.push(x.id);
      }
      best = { level, times, ids, startIdx: i };
    }
    if (best.level === n) break;
  }
  return best;
}

export function matchFunnel(order: FunnelOrder, ev: SeqEvent[], n: number, windowMs: number, entryFrom: number, entryTo: number): Match {
  const list = ev.length > MAX_EVENTS_PER_PERSON ? ev.slice(0, MAX_EVENTS_PER_PERSON) : ev;
  if (order === 'strict') return matchStrict(list, n, windowMs, entryFrom, entryTo);
  if (order === 'any') return matchAny(list, n, windowMs, entryFrom, entryTo);
  return matchOrdered(list, n, windowMs, entryFrom, entryTo);
}

// ---------------------------------------------------------------- evaluation

export interface PersonMatch extends Match {
  personId: string;
  /** Breakdown value of the chain (event property at its first step, or the user property). */
  bd: string | null;
}

export interface FunnelEvaluation {
  n: number;
  from: number;
  to: number;
  windowMs: number;
  order: FunnelOrder;
  persons: PersonMatch[];
}

export function stepLabel(s: EventMatcher): string {
  if (s.label) return s.label;
  if (s.event === '$pageview') {
    const page = s.filters?.find((f) => f.key === '$page' || f.key === 'path');
    return page && page.value !== undefined ? `Viewed ${String(page.value)}` : 'Pageview';
  }
  if (s.event === '$any') return 'Any event';
  return s.event;
}

function validate(q: FunnelQuery): { windowMs: number; order: FunnelOrder } {
  if (!q.steps || q.steps.length < 2) throw badRequest('A funnel needs at least two steps');
  if (q.steps.length > 10) throw badRequest('A funnel has at most 10 steps');
  const minutes = q.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_WINDOW_MINUTES) throw badRequest('The conversion window must be between 1 minute and 90 days');
  const order = q.order === 'strict' || q.order === 'any' ? q.order : 'ordered';
  return { windowMs: minutes * 60_000, order };
}

/** Matches every person who entered the funnel in the range. */
export async function evaluateFunnel(ctx: Pick<Ctx, 'db'>, q: FunnelQuery, now = Date.now()): Promise<FunnelEvaluation> {
  const { windowMs, order } = validate(q);
  const { from, to } = rangeOf(q, now);
  const n = q.steps.length;
  const mask = sql.join(
    q.steps.map((s, i) => sql`(case when ${matcherSql('e', s)} then ${1 << i} else 0 end)`),
    sql` | `,
  );
  const where = [...(await commonWhere(ctx, 'e', q, from, Math.min(to + windowMs, now + DAY_MS)))];
  if (order !== 'strict') where.push(orAny(q.steps.map((s) => matcherSql('e', s))));
  const eventBd = q.breakdown?.key && q.breakdown.scope !== 'user' ? sql`coalesce(${propExpr('e', q.breakdown.key)}, '(none)')` : sql`null::text`;
  const userBd = q.breakdown?.key && q.breakdown.scope === 'user' ? sql`coalesce(${propExpr('bu', q.breakdown.key, 'user')}, '(none)')` : sql`null::text`;
  const inner: SQL = sql`select e.person_id, e.id, e.ts, (extract(epoch from e.ts) * 1000)::bigint as tsms, (${mask}) as mask, ${eventBd} as bd
    from analytics_events e where ${andAll(where)}`;
  const res = await query<{ person_id: string; seq: string; bds: string | null; ubd: string | null }>(
    ctx,
    sql`select g.person_id, g.seq, g.bds, ${userBd} as ubd from (
          select x.person_id,
            string_agg(x.mask::text || ':' || x.tsms::text || ':' || x.id::text, ',' order by x.ts, x.id) as seq,
            string_agg(x.bd, chr(1) order by x.ts, x.id) filter (where x.mask & 1 = 1) as bds
          from (${inner}) x
          group by x.person_id
          having bool_or(x.mask & 1 = 1 and x.ts >= ${tsParam(from)} and x.ts < ${tsParam(to)})
        ) g ${q.breakdown?.scope === 'user' ? sql`left join analytics_users bu on bu.person_id = g.person_id` : sql``}`,
  );
  const persons: PersonMatch[] = [];
  for (const r of res) {
    const parts = r.seq.split(',');
    const ev: SeqEvent[] = new Array(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const a = p.indexOf(':');
      const b = p.indexOf(':', a + 1);
      ev[i] = { mask: Number(p.slice(0, a)), ts: Number(p.slice(a + 1, b)), id: Number(p.slice(b + 1)) };
    }
    const m = matchFunnel(order, ev, n, windowMs, from, to);
    if (!m.level) continue;
    let bd: string | null = r.ubd ?? null;
    if (q.breakdown?.key && q.breakdown.scope !== 'user') {
      // The value on the chain's first-step event (the step events' values are aggregated in order).
      const values = r.bds ? r.bds.split('\u0001') : [];
      bd = values[0] ?? '(none)';
      let c = 0;
      for (const e of ev) {
        if (!(e.mask & 1)) continue;
        if (e.id === m.ids[0]) {
          bd = values[c] ?? '(none)';
          break;
        }
        c++;
      }
    }
    persons.push({ personId: r.person_id, ...m, bd });
  }
  return { n, from, to, windowMs, order, persons };
}

// ---------------------------------------------------------------- aggregation

function median(sorted: number[]): number | null {
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const BIN_WIDTHS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 30 * 86400].map((s) => s * 1000);

export function histogram(values: number[], maxBins = 12): Array<{ fromMs: number; toMs: number; count: number }> {
  if (!values.length) return [];
  let max = 0;
  for (const v of values) if (v > max) max = v;
  const width = BIN_WIDTHS.find((w) => max / w < maxBins) ?? BIN_WIDTHS[BIN_WIDTHS.length - 1]!;
  const bins = Math.min(maxBins, Math.floor(max / width) + 1);
  const out = Array.from({ length: bins }, (_, i) => ({ fromMs: i * width, toMs: (i + 1) * width, count: 0 }));
  for (const v of values) out[Math.min(bins - 1, Math.floor(v / width))]!.count++;
  return out;
}

/** Step counts, conversion rates and step timings of matched persons. */
export function aggregateSteps(steps: EventMatcher[], persons: Array<Pick<Match, 'level' | 'times'>>): FunnelStepResult[] {
  const n = steps.length;
  const counts = new Array<number>(n).fill(0);
  const gaps: number[][] = Array.from({ length: n }, () => []);
  for (const p of persons) {
    for (let k = 0; k < p.level; k++) {
      counts[k]!++;
      if (k > 0) gaps[k]!.push(p.times[k]! - p.times[k - 1]!);
    }
  }
  return steps.map((s, k) => {
    const g = gaps[k]!.sort((a, b) => a - b);
    return {
      index: k,
      event: s.event,
      label: stepLabel(s),
      count: counts[k]!,
      conversion: k === 0 ? 1 : counts[k - 1] ? counts[k]! / counts[k - 1]! : 0,
      overall: counts[0] ? counts[k]! / counts[0] : 0,
      dropped: k === n - 1 ? 0 : counts[k]! - counts[k + 1]!,
      medianMsFromPrev: k === 0 ? null : median(g),
      avgMsFromPrev: k === 0 || !g.length ? null : g.reduce((a, b) => a + b, 0) / g.length,
    };
  });
}

export async function runFunnel(ctx: Pick<Ctx, 'db'>, q: FunnelQuery, now = Date.now()): Promise<FunnelResult> {
  const started = Date.now();
  const ev = await evaluateFunnel(ctx, q, now);
  const { n, persons } = ev;
  const steps = aggregateSteps(q.steps, persons);

  // Breakdown: top values by entrants, the rest grouped as Other.
  const breakdowns: FunnelResult['breakdowns'] = [];
  if (q.breakdown?.key) {
    const byValue = new Map<string, number[]>();
    for (const p of persons) {
      const v = p.bd ?? '(none)';
      let c = byValue.get(v);
      if (!c) byValue.set(v, (c = new Array<number>(n).fill(0)));
      for (let k = 0; k < p.level; k++) c[k]!++;
    }
    const limit = Math.min(Math.max(q.breakdownLimit ?? 10, 1), 50);
    const sorted = [...byValue].sort((a, b) => b[1][0]! - a[1][0]! || byText(a[0], b[0]));
    const other = new Array<number>(n).fill(0);
    sorted.forEach(([value, counts], i) => {
      if (i < limit) breakdowns.push({ value, counts, conversion: counts[0] ? counts[n - 1]! / counts[0] : 0 });
      else counts.forEach((c, k) => (other[k]! += c));
    });
    if (other[0]) breakdowns.push({ value: OTHER, counts: other, conversion: other[n - 1]! / other[0] });
  }

  // Conversion over time, by when each person entered.
  const interval = intervalFor(ev.from, ev.to, q.interval);
  const buckets = bucketsOf(ev.from, ev.to, interval);
  const index = new Map(buckets.map((b, i) => [b, i]));
  const entered = new Array<number>(buckets.length).fill(0);
  const converted = new Array<number>(buckets.length).fill(0);
  const durations: number[] = [];
  for (const p of persons) {
    const i = index.get(truncMs(p.times[0]!, interval));
    if (i !== undefined) {
      entered[i]!++;
      if (p.level === n) converted[i]!++;
    }
    if (p.level === n) durations.push(p.times[n - 1]! - p.times[0]!);
  }
  durations.sort((a, b) => a - b);

  return {
    steps,
    breakdowns,
    overTime: { interval, buckets, entered, converted, conversion: entered.map((e, i) => (e ? converted[i]! / e : null)) },
    timeToConvert: { bins: histogram(durations), medianMs: median(durations), p90Ms: percentile(durations, 0.9) },
    people: persons.length,
    markers: await markersFor(ctx, ev.from, Math.min(ev.to + ev.windowMs, now)),
    tookMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------- people

export interface FunnelPersonsQuery extends FunnelQuery {
  /** Step index (0-based). */
  step: number;
  /** converted: reached the next step; dropped: stopped at this step; reached: everyone at this step. */
  status: 'converted' | 'dropped' | 'reached';
  breakdownValue?: string | null;
  limit?: number;
}

export interface SessionFacts {
  sessionId: string | null;
  rumAppId: string | null;
}

/** Session (and RUM link) of step events, by event id. */
export async function eventSessions(ctx: Pick<Ctx, 'db'>, ids: number[]): Promise<Map<number, SessionFacts>> {
  const out = new Map<number, SessionFacts>();
  if (!ids.length) return out;
  const res = await query<{ id: unknown; session_id: string | null; rum_app_id: string | null }>(
    ctx,
    sql`select e.id, e.session_id, s.rum_app_id from analytics_events e left join analytics_sessions s on s.session_id = e.session_id
        where e.id = any(string_to_array(${ids.map((i) => Math.trunc(i)).join(',')}, ',')::bigint[])`,
  );
  for (const r of res) out.set(num(r.id), { sessionId: r.session_id, rumAppId: r.rum_app_id });
  return out;
}

export function displayName(props: Record<string, unknown> | null | undefined): string | null {
  if (!props) return null;
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const full = [s(props.firstName) ?? s(props.first_name), s(props.lastName) ?? s(props.last_name)].filter(Boolean).join(' ');
  return s(props.name) ?? (full || null) ?? s(props.email) ?? s(props.username);
}

export async function personNames(ctx: Pick<Ctx, 'db'>, ids: string[]): Promise<Map<string, { userId: string | null; name: string | null }>> {
  const out = new Map<string, { userId: string | null; name: string | null }>();
  if (!ids.length) return out;
  const res = await query<{ person_id: string; user_id: string | null; properties: unknown }>(
    ctx,
    sql`select person_id, user_id, properties from analytics_users where person_id = any(${textArray(ids)})`,
  );
  for (const r of res) {
    const props = typeof r.properties === 'string' ? (JSON.parse(r.properties) as Record<string, unknown>) : (r.properties as Record<string, unknown>);
    out.set(r.person_id, { userId: r.user_id, name: displayName(props) });
  }
  return out;
}

export async function funnelPersons(ctx: Pick<Ctx, 'db'>, q: FunnelPersonsQuery, now = Date.now()) {
  const ev = await evaluateFunnel(ctx, q, now);
  const k = Math.trunc(q.step);
  if (k < 0 || k >= ev.n) throw badRequest('Unknown step');
  let list = ev.persons.filter((p) => p.level >= k + 1);
  if (q.status === 'converted') list = list.filter((p) => p.level >= k + 2);
  if (q.status === 'dropped') list = list.filter((p) => p.level === k + 1);
  if (q.breakdownValue !== undefined && q.breakdownValue !== null) list = list.filter((p) => (p.bd ?? '(none)') === q.breakdownValue);
  const total = list.length;
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 500);
  const page = list.sort((a, b) => b.times[b.level - 1]! - a.times[a.level - 1]! || byText(a.personId, b.personId)).slice(0, limit);
  const lastIds = page.map((p) => p.ids[Math.min(p.level, k + 1) - 1]!);
  const sessions = await eventSessions(ctx, lastIds);
  const names = await personNames(ctx, page.map((p) => p.personId));
  return {
    total,
    persons: page.map((p, i) => {
      const s = sessions.get(lastIds[i]!);
      const nm = names.get(p.personId);
      return {
        personId: p.personId,
        userId: nm?.userId ?? null,
        name: nm?.name ?? null,
        reached: p.level - 1,
        lastTs: p.times[p.level - 1]!,
        sessionId: s?.sessionId ?? null,
        rumSession: s?.sessionId && s.rumAppId ? { id: s.sessionId, appId: s.rumAppId } : null,
      };
    }),
  };
}
