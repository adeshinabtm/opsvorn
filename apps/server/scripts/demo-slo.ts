// Demo data of SLOs v2 (`pnpm demo`). The demo creates its three monitor SLOs before the monitor
// history is written; this seed recomputes them, migrates "Checkout availability" to a request-ratio
// SLI over the shop's checkout spans, and adds a latency time-slice SLO and a calendar-month search
// SLO. Their SLI history (the shop's telemetry only covers the last day) is written as precomputed
// points that follow the story: the checkout 2.15.0 deploy, the Stripe outage, the Elasticsearch drift
// and older incidents. Each SLO gets a timeline of state changes and burn-rate alerts, and the live
// refresh pages, opens tickets and freezes releases. Live minutes then come from the shop's spans.
import { and, count, eq, like } from 'drizzle-orm';
import { maintenanceWindows, sloCorrections, sloEvents, sloPolicyState, slos, sloStatus } from '../src/db/schema';
import { allowedErrorRate, minutesLabel, pct, SLO_STATE_LABEL, stateOf, type SloAlertPolicy, type SloBudgetPolicy, type SloState } from '../src/shared/slo';
import { writeSloEvent } from '../src/slo/events';
import { resolveSloInput, sloByName, sloUpdateSchema } from '../src/slo/input';
import { historyMs, LIVE_LOOKBACK, minuteFloor, replacePoints, resetPoints } from '../src/slo/points';
import { refreshSlo, type RefreshResult } from '../src/slo/refresh';
import type { SliPoint, SloRow } from '../src/slo/sources';
import { sliceMinutesOf } from '../src/slo/status';
import { DAY, floorTo, HOUR, MINUTE, windowBounds } from '../src/slo/window';
import type { DemoKit, DemoSeed } from './demo-kit';
import { Random, seeded, storyFor, type Story } from './demo-shop';

const FAST: SloAlertPolicy = {
  id: 'fast-burn',
  name: 'Fast burn',
  kind: 'burn',
  burnRate: 14.4,
  longWindowMinutes: 60,
  shortWindowMinutes: 5,
  action: 'page',
  enabled: true,
};
const SLOW: SloAlertPolicy = {
  id: 'slow-burn',
  name: 'Slow burn',
  kind: 'burn',
  burnRate: 6,
  longWindowMinutes: 360,
  shortWindowMinutes: 30,
  action: 'ticket',
  enabled: true,
};
const atRisk = (ops: string): SloBudgetPolicy => ({ id: 'at-risk', name: 'Budget at risk', when: 'at_risk', threshold: 0.25, notifyChannelIds: [ops], enabled: true });
const releaseFreeze = (service: string, ops: string): SloBudgetPolicy => ({
  id: 'exhausted',
  name: `Freeze ${service} releases`,
  when: 'exhausted',
  freeze: true,
  declareIncident: true,
  incidentSeverity: 'SEV-2',
  notifyChannelIds: [ops],
  enabled: true,
});
const spans = (query: string) => ({ source: 'spans' as const, query, entryOnly: true });

// ------------------------------------------------------------------ synthetic history

/** One SLI point to be: an hour before the minute horizon, a minute after it. */
interface Slot {
  ts: number;
  res: number;
  /** Events, or slices for time-slice SLIs. */
  total: number;
  bad: number;
  /** Covered by a correction: left out of the budget. */
  skip?: boolean;
}

type Rate = number | ((t: number) => number);

/** The shop's daily traffic curve: busiest mid-afternoon UTC. */
export const diurnal = (t: number) => 1 + 0.35 * Math.sin((2 * Math.PI * ((t % DAY) / HOUR - 9)) / 24);

/** Share of checkout requests failing because of Stripe timeouts (card orders, ramping up over 12 minutes). */
export function stripeShare(t: number, story: Story): number {
  const since = t - story.stripeOutage;
  if (since < 0) return 0;
  return (0.072 * (0.04 + 0.17 * Math.min(1, since / (12 * MINUTE)))) / 0.21;
}

/** Elasticsearch latency factor: up to 1.7x over the six hours before the start. */
export function searchFactor(t: number, story: Story): number {
  const since = t - story.searchDrift;
  if (since <= 0) return 1;
  return 1 + 0.7 * Math.min(1, since / (story.start - story.searchDrift));
}

/** Slots from `horizon` to now. `perMinute` is the event rate; null lays out one-minute slices. */
function layout(rnd: Random, now: number, horizon: number, perMinute: ((t: number) => number) | null): Slot[] {
  const slots: Slot[] = [];
  const mf = minuteFloor(now);
  const end = floorTo(now, MINUTE);
  const add = (ts: number, res: number) =>
    slots.push({ ts, res, total: perMinute ? rnd.poisson(perMinute(ts + res / 2) * (res / MINUTE)) : res / MINUTE, bad: 0 });
  for (let t = horizon; t < mf; t += HOUR) add(t, HOUR);
  for (let t = mf; t < end; t += MINUTE) add(t, MINUTE);
  return slots;
}

/** Adds bad events at `p` (a share of the events) to the slots overlapping [from, to); returns how many. */
function addErrors(rnd: Random, slots: Slot[], from: number, to: number, p: Rate): number {
  let added = 0;
  for (const s of slots) {
    const a = Math.max(from, s.ts);
    const b = Math.min(to, s.ts + s.res);
    if (b <= a) continue;
    const share = typeof p === 'number' ? p : p((a + b) / 2);
    const k = Math.min(s.total - s.bad, rnd.poisson(s.total * ((b - a) / s.res) * share));
    s.bad += k;
    added += k;
  }
  return added;
}

/** Spreads `count` bad events (or slices) evenly, with jitter, over the slots `ok` accepts; returns how many fit. */
function spread(rnd: Random, slots: Slot[], count: number, ok: (s: Slot) => boolean): number {
  const pool = slots.filter((s) => ok(s) && s.total > s.bad);
  if (count <= 0 || !pool.length) return 0;
  const cum: number[] = [];
  let sum = 0;
  for (const s of pool) cum.push((sum += s.total - s.bad));
  let placed = 0;
  for (let i = 0; i < count * 4 && placed < count; i++) {
    const x = i < count ? ((i + rnd.next()) / count) * sum : rnd.next() * sum;
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid]! > x) hi = mid;
      else lo = mid + 1;
    }
    const s = pool[lo]!;
    if (s.bad < s.total) {
      s.bad++;
      placed++;
    }
  }
  return placed;
}

const within = (from: number, to: number) => (s: Slot) => s.ts >= from && s.ts + s.res <= to;
const overlaps = (from: number, to: number) => (s: Slot) => s.ts < to && s.ts + s.res > from;
const sumOf = (slots: Slot[], ok: (s: Slot) => boolean, key: 'total' | 'bad') => slots.reduce((n, s) => (ok(s) ? n + s[key] : n), 0);

/** First index whose item passes `pred` (false then true along the array). */
function firstWhere<T>(xs: T[], pred: (x: T) => boolean): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pred(xs[mid]!)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Prefix sums of the slots (corrected ones left out), to judge the SLO at any past time. */
class History {
  private readonly ends: number[];
  private readonly total: number[] = [0];
  private readonly bad: number[] = [0];

  /** When the history starts. */
  readonly start: number;

  constructor(private readonly slots: Slot[]) {
    this.start = slots[0]?.ts ?? Infinity;
    this.ends = slots.map((s) => s.ts + s.res);
    for (const s of slots) {
      this.total.push(this.total[this.total.length - 1]! + (s.skip ? 0 : s.total));
      this.bad.push(this.bad[this.bad.length - 1]! + (s.skip ? 0 : s.bad));
    }
  }

  /** Totals of the whole slots in [from, to). */
  sum(from: number, to: number): { total: number; bad: number } {
    const i = firstWhere(this.slots, (s) => s.ts >= from);
    const j = firstWhere(this.ends, (e) => e > to);
    if (j <= i) return { total: 0, bad: 0 };
    return { total: this.total[j]! - this.total[i]!, bad: this.bad[j]! - this.bad[i]! };
  }
}

interface Judgement {
  sli: number | null;
  budget: number | null;
  state: SloState;
}

/** The SLO's state at `t` from the history, with the engine's formulas. */
function judge(slo: SloRow, h: History, t: number): Judgement {
  const w = windowBounds(slo, t);
  const { total, bad } = h.sum(w.from, t);
  if (total <= 0) return { sli: null, budget: null, state: 'no_data' };
  const allowed = allowedErrorRate(slo.target);
  const sli = ((total - bad) / total) * 100;
  const slice = sliceMinutesOf(slo);
  let budget = 1 - bad / total / allowed;
  let stateSli = sli;
  if (slice !== null) {
    const sliceAllowed = (allowed * w.lengthMs) / (slice * MINUTE);
    budget = 1 - bad / sliceAllowed;
    stateSli = Math.min(100, (1 - bad / Math.max(1, sliceAllowed / allowed)) * 100);
  }
  return { sli, budget, state: stateOf(stateSli, slo.target, slo.warningTarget, budget) };
}

async function stateEvent(kit: DemoKit, sloId: string, from: SloState, to: SloState, j: Pick<Judgement, 'sli' | 'budget'>, at: number): Promise<void> {
  const numbers = j.sli === null ? '' : ` (SLI ${j.sli.toFixed(3)}%${j.budget !== null ? `, ${(j.budget * 100).toFixed(1)}% of the budget left` : ''})`;
  await writeSloEvent(kit.ctx, sloId, 'state', `${SLO_STATE_LABEL[from]} → ${SLO_STATE_LABEL[to]}${numbers}`, { from, to, sli: j.sli, budgetRemaining: j.budget }, at);
}

/**
 * State changes since `from` (hourly, then every 5 minutes for the last 6 hours; a change counts once it
 * held for 2 hours), ending in the state the live refresh just computed. A window holding less than 6
 * hours of history (the start of the history or of a calendar period) is too noisy to judge.
 */
async function stateHistory(kit: DemoKit, slo: SloRow, h: History, from: number, now: number, real: RefreshResult | null): Promise<void> {
  const settled = (t: number) => t - Math.max(windowBounds(slo, t).from, h.start) >= 6 * HOUR;
  let current: SloState | null = settled(from) ? judge(slo, h, from).state : null;
  let pending: { state: SloState; since: number; j: Judgement } | null = null;
  for (let t = floorTo(from, HOUR) + HOUR; t < now; t += t < now - 6 * HOUR ? HOUR : 5 * MINUTE) {
    if (!settled(t)) {
      pending = null;
      continue;
    }
    const j = judge(slo, h, t);
    if (current === null) current = j.state;
    if (j.state === current) {
      pending = null;
      continue;
    }
    if (!pending || pending.state !== j.state) pending = { state: j.state, since: t, j };
    if (t - pending.since >= 2 * HOUR) {
      await stateEvent(kit, slo.id, current, pending.state, pending.j, pending.since);
      current = pending.state;
      pending = null;
    }
  }
  const final = real?.evaluation.overall;
  if (!final || current === null || final.state === current) return;
  if (pending?.state === final.state) await stateEvent(kit, slo.id, current, final.state, pending.j, pending.since);
  else await stateEvent(kit, slo.id, current, final.state, { sli: final.sli, budget: final.budgetRemaining }, now);
}

/** A burn-rate policy firing and recovering during a past incident of [start, end) at `rate` (a share of events or slices). */
async function pastAlert(kit: DemoKit, slo: SloRow, h: History, p: SloAlertPolicy, start: number, end: number, rate: number, now: number): Promise<void> {
  const allowed = allowedErrorRate(slo.target);
  const factor = p.burnRate ?? 1;
  const long = p.longWindowMinutes ?? 60;
  const short = p.shortWindowMinutes ?? 5;
  if (rate < factor * allowed) return;
  const firedAt = start + Math.ceil((long * factor * allowed) / rate) * MINUTE;
  const resolvedAt = end + (Math.ceil(short * (1 - (factor * allowed) / rate)) + 1) * MINUTE;
  if (firedAt > end || resolvedAt >= now) return;
  const burnAt = (t: number) => {
    const at = (m: number) => ((Math.max(0, Math.min(end, t) - Math.max(start, t - m * MINUTE)) / MINUTE) * rate) / m / allowed;
    return { [minutesLabel(long)]: at(long), [minutesLabel(short)]: at(short) };
  };
  const fired = burnAt(firedAt);
  await writeSloEvent(
    kit.ctx,
    slo.id,
    'policy_fired',
    `${p.name} fired: is burning its error budget ${(fired[minutesLabel(long)] ?? 0).toFixed(1)}x too fast`,
    { policyId: p.id, grp: '', action: p.action, alertId: null, burn: fired, budgetRemaining: judge(slo, h, firedAt).budget },
    firedAt,
  );
  const minutes = Math.max(1, Math.round((resolvedAt - firedAt) / MINUTE));
  await writeSloEvent(kit.ctx, slo.id, 'policy_resolved', `${p.name} recovered after ${minutesLabel(minutes)}`, { policyId: p.id, grp: '', alertId: null, burn: burnAt(resolvedAt) }, resolvedAt);
}

async function loadSlo(kit: DemoKit, id: string): Promise<SloRow> {
  const [row] = await kit.ctx.db.select().from(slos).where(eq(slos.id, id));
  if (!row) throw new Error(`SLO ${id} is missing`);
  return row;
}

/** Creates an SLO through the API, disabled so that it does not compute its history from (empty) telemetry. */
async function createSlo(kit: DemoKit, body: Record<string, unknown>): Promise<SloRow> {
  const { id } = await kit.api<{ id: string }>('POST', '/slos', { ...body, enabled: false });
  return loadSlo(kit, id);
}

/** Replaces the SLO's points with the slots, marks it backfilled and refreshes it (its policies page). */
async function store(kit: DemoKit, slo: SloRow, slots: Slot[], now: number, createdAt: number): Promise<RefreshResult | null> {
  const { ctx } = kit;
  const mf = minuteFloor(now);
  const end = floorTo(now, MINUTE);
  const point = (s: Slot): SliPoint => ({ grp: '', ts: s.ts, good: s.total - s.bad, total: s.total });
  const horizon = slots[0]?.ts ?? mf;
  await resetPoints(ctx, slo.id);
  await replacePoints(ctx, slo.id, 3600, horizon, mf, slots.filter((s) => s.res === HOUR && s.total > 0).map(point));
  await replacePoints(ctx, slo.id, 60, mf, end, slots.filter((s) => s.res === MINUTE && s.total > 0).map(point));
  await ctx.db.delete(sloStatus).where(eq(sloStatus.sloId, slo.id));
  await ctx.db.delete(sloPolicyState).where(eq(sloPolicyState.sloId, slo.id));
  // the next live pass starts at the current minute rather than recomputing the synthetic ones
  const through = new Date(end + LIVE_LOOKBACK);
  await ctx.db
    .update(slos)
    .set({ enabled: true, pointsThrough: through, backfillCursor: new Date(horizon), backfilledAt: new Date(now), createdAt: new Date(createdAt) })
    .where(eq(slos.id, slo.id));
  await ctx.db
    .update(sloEvents)
    .set({ ts: new Date(createdAt) })
    .where(and(eq(sloEvents.sloId, slo.id), eq(sloEvents.kind, 'definition'), eq(sloEvents.message, 'SLO created')));
  const result = await refreshSlo(ctx, slo.id, { now, budgetMs: 0, policies: true });
  await ctx.db.update(slos).set({ pointsThrough: through }).where(eq(slos.id, slo.id));
  return result;
}

const historyStart = (slo: SloRow, now: number) => floorTo(now - historyMs(slo), HOUR) + HOUR;

// ------------------------------------------------------------------ the SLOs

/** The demo's monitor-based checkout SLO, moved to the checkout service's spans a month ago. */
async function checkoutAvailability(kit: DemoKit, story: Story, now: number): Promise<RefreshResult | null> {
  const { ctx } = kit;
  const ops = kit.story.opsChannelId;
  const migratedAt = now - 30 * DAY + 20 * MINUTE;
  const body = {
    name: 'Checkout availability',
    description: 'Share of checkout requests (entry spans of the checkout service) that do not fail.',
    sliType: 'ratio',
    sli: { ratio: { mode: 'bad', numerator: spans('service:checkout env:prod status:error'), total: spans('service:checkout env:prod') } },
    monitorIds: [],
    target: 99.9,
    warningTarget: 99.97,
    windowType: 'rolling',
    windowDays: 28,
    team: 'checkout',
    tags: ['team:checkout', 'service:checkout', 'tier:1'],
    serviceId: kit.story.services.checkout,
    burnAlert: true,
    alertPolicies: [FAST, SLOW],
    budgetPolicies: [atRisk(ops), releaseFreeze('checkout', ops)],
  };
  const existing = await sloByName(ctx, body.name);
  let row: SloRow;
  if (existing) {
    const values = await resolveSloInput(ctx, sloUpdateSchema.parse(body), existing);
    await ctx.db.update(slos).set({ ...values, updatedAt: new Date(migratedAt) }).where(eq(slos.id, existing.id));
    await writeSloEvent(
      ctx,
      existing.id,
      'definition',
      `Migrated to SLOs v2 by ${kit.story.people.ada.name ?? 'Ada Lovelace'}: request-ratio SLI over checkout spans (was 2 monitors), 28-day rolling window (was 30 days); history recomputed`,
      { changed: ['sliType', 'sli', 'monitorIds', 'windowDays', 'warningTarget', 'team', 'tags', 'burnAlert', 'alertPolicies', 'budgetPolicies'] },
      migratedAt,
    );
    row = await loadSlo(kit, existing.id);
  } else row = await createSlo(kit, body);

  const rnd = new Random(seeded(4101));
  const slots = layout(rnd, now, historyStart(row, now), (t) => 18.5 * diurnal(t));
  // a planned database failover nine days ago, excluded from the SLO by a correction
  const failover = floorTo(now - 9 * DAY, DAY) + 2 * HOUR;
  for (const s of slots) {
    const mid = s.ts + s.res / 2;
    if (mid >= failover && mid < failover + 45 * MINUTE) s.skip = true;
  }
  const inc12 = floorTo(now - 12 * DAY, DAY) + 14 * HOUR + 20 * MINUTE;
  const inc44 = floorTo(now - 44 * DAY, DAY) + 19 * HOUR + 5 * MINUTE;
  addErrors(rnd, slots, story.checkoutDeploy, now, 0.0107);
  addErrors(rnd, slots, story.stripeOutage, now, (t) => stripeShare(t, story));
  addErrors(rnd, slots, inc12, inc12 + 25 * MINUTE, 0.15);
  addErrors(rnd, slots, inc44, inc44 + 45 * MINUTE, 0.25);
  addErrors(rnd, slots, failover + 5 * MINUTE, failover + 25 * MINUTE, 0.25);

  // background errors: 38% of the window's budget is spent now
  const allowed = allowedErrorRate(row.target);
  const win = windowBounds(row, now);
  const counted = (s: Slot) => !s.skip && s.ts >= win.from;
  const calm = (s: Slot) => !s.skip && s.ts + s.res <= now - 6 * HOUR && !overlaps(inc12, inc12 + 25 * MINUTE)(s) && !overlaps(inc44, inc44 + 45 * MINUTE)(s);
  const background = Math.max(0, Math.round(0.38 * allowed * sumOf(slots, counted, 'total')) - sumOf(slots, counted, 'bad'));
  const calmIn = sumOf(slots, (s) => calm(s) && s.ts >= win.from, 'total');
  const calmBefore = sumOf(slots, (s) => calm(s) && s.ts < win.from, 'total');
  spread(rnd, slots, background, (s) => calm(s) && s.ts >= win.from);
  spread(rnd, slots, Math.round((background * calmBefore) / Math.max(1, calmIn)), (s) => calm(s) && s.ts < win.from);

  const grace = kit.story.people.grace;
  const description = 'Planned Postgres primary failover (CHG-2291): checkout errors during the switchover are expected';
  const [correction] = await ctx.db
    .insert(sloCorrections)
    .values({
      sloId: row.id,
      description,
      category: 'scheduled_maintenance',
      kind: 'once',
      startsAt: new Date(failover),
      endsAt: new Date(failover + 45 * MINUTE),
      timezone: 'UTC',
      createdBy: grace.id,
      createdAt: new Date(failover - 2 * DAY),
    })
    .returning({ id: sloCorrections.id });
  await writeSloEvent(ctx, row.id, 'correction', `Correction added by ${grace.name ?? 'Grace Hopper'}: ${description}`, { correctionId: correction!.id }, failover - 2 * DAY);

  const result = await store(kit, row, slots, now, now - 70 * DAY);
  const h = new History(slots);
  await pastAlert(kit, row, h, FAST, inc12, inc12 + 25 * MINUTE, 0.15, now);
  await pastAlert(kit, row, h, SLOW, inc12, inc12 + 25 * MINUTE, 0.15, now);
  await stateHistory(kit, row, h, migratedAt, now, result);
  return result;
}

/** p95 latency of checkout requests under 300 ms, per minute. */
async function checkoutLatency(kit: DemoKit, story: Story, now: number): Promise<RefreshResult | null> {
  const ops = kit.story.opsChannelId;
  const row = await createSlo(kit, {
    name: 'Checkout latency p95 < 300 ms',
    description: 'Minutes in which the 95th percentile latency of checkout requests stays under 300 ms.',
    sliType: 'time_slice',
    sli: {
      timeSlice: {
        query: { ...spans('service:checkout env:prod'), measure: { agg: 'p95', field: '@duration' } },
        op: '<',
        threshold: 300,
        sliceMinutes: 1,
        noData: 'skip',
      },
    },
    target: 99,
    warningTarget: 99.65,
    windowType: 'rolling',
    windowDays: 28,
    team: 'checkout',
    tags: ['team:checkout', 'service:checkout', 'latency'],
    serviceId: kit.story.services.checkout,
    burnAlert: true,
    alertPolicies: [SLOW],
    budgetPolicies: [atRisk(ops)],
  });
  const rnd = new Random(seeded(4102));
  const slots = layout(rnd, now, historyStart(row, now), null);
  // slow minutes: since the deploy, more of them since the Stripe outage, and an incident 18 days ago
  spread(rnd, slots, 5, within(now - 28 * MINUTE, now - 8 * MINUTE));
  spread(rnd, slots, 6, within(story.stripeOutage, now - 8 * MINUTE));
  spread(rnd, slots, 12, within(Math.max(story.checkoutDeploy, now - 6 * HOUR), story.stripeOutage));
  const inc18 = floorTo(now - 18 * DAY, DAY) + 20 * HOUR;
  spread(rnd, slots, 32, within(inc18, inc18 + HOUR));
  spread(rnd, slots, 8, within(inc18 + HOUR, inc18 + 2 * HOUR));
  // scattered slow minutes: 45% of the window's budget is spent now
  const allowed = allowedErrorRate(row.target);
  const win = windowBounds(row, now);
  const quiet = (s: Slot) => s.ts + s.res <= now - 6 * HOUR && !overlaps(inc18, inc18 + 2 * HOUR)(s);
  const scattered = Math.max(0, Math.round((0.45 * allowed * win.lengthMs) / MINUTE) - sumOf(slots, (s) => s.ts >= win.from, 'bad'));
  const quietIn = sumOf(slots, (s) => quiet(s) && s.ts >= win.from, 'total');
  const quietBefore = sumOf(slots, (s) => quiet(s) && s.ts < win.from, 'total');
  spread(rnd, slots, scattered, (s) => quiet(s) && s.ts >= win.from);
  spread(rnd, slots, Math.round((scattered * quietBefore) / Math.max(1, quietIn)), (s) => quiet(s) && s.ts < win.from);

  const result = await store(kit, row, slots, now, now - 45 * DAY);
  const h = new History(slots);
  await pastAlert(kit, row, h, SLOW, inc18, inc18 + 2 * HOUR, 40 / 120, now);
  await stateHistory(kit, row, h, now - 45 * DAY, now, result);
  return result;
}

/** Search requests that do not time out, per calendar month: an Elasticsearch incident used up this month's budget. */
async function searchSuccess(kit: DemoKit, story: Story, now: number): Promise<RefreshResult | null> {
  const { ctx } = kit;
  const ops = kit.story.opsChannelId;
  const row = await createSlo(kit, {
    name: 'Search success',
    description: 'Share of search requests answered without an error (Elasticsearch timeouts fail them).',
    sliType: 'ratio',
    sli: { ratio: { mode: 'bad', numerator: spans('service:search env:prod status:error'), total: spans('service:search env:prod') } },
    target: 99.5,
    windowType: 'calendar',
    calendarUnit: 'month',
    timezone: 'UTC',
    team: 'search',
    tags: ['team:search', 'service:search'],
    serviceId: kit.story.services.search,
    burnAlert: true,
    alertPolicies: [FAST, SLOW],
    budgetPolicies: [releaseFreeze('search', ops)],
  });
  const rnd = new Random(seeded(4103));
  const horizon = historyStart(row, now);
  const slots = layout(rnd, now, horizon, (t) => 13.2 * diurnal(t));
  addErrors(rnd, slots, horizon, now, (t) => 0.0028 * searchFactor(t, story) ** 2);
  // this month's budget is 103% spent: mostly by a 3-hour incident in the last few days
  const allowed = allowedErrorRate(row.target);
  const period = windowBounds(row, now);
  const inPeriod = (s: Slot) => s.ts >= period.from;
  let left = Math.ceil(1.03 * allowed * sumOf(slots, inPeriod, 'total')) - sumOf(slots, inPeriod, 'bad');
  const incStart = floorTo(Math.max(period.from + HOUR, now - 4 * DAY), HOUR);
  const incEnd = Math.min(incStart + 3 * HOUR, floorTo(now - 7 * HOUR, HOUR));
  const incident = left > 0 && incEnd - incStart >= 30 * MINUTE;
  if (incident) {
    left -= spread(rnd, slots, left, within(incStart, incEnd));
    left -= spread(rnd, slots, left, (s) => inPeriod(s) && s.ts + s.res <= now - 6 * HOUR);
  }
  if (left > 0) spread(rnd, slots, left, (s) => inPeriod(s) && s.ts + s.res <= now - 8 * MINUTE);

  const result = await store(kit, row, slots, now, now - 64 * DAY);
  const h = new History(slots);
  if (incident) {
    const inc = h.sum(incStart, incEnd);
    const rate = inc.total ? inc.bad / inc.total : 0;
    await pastAlert(kit, row, h, FAST, incStart, incEnd, rate, now);
    await pastAlert(kit, row, h, SLOW, incStart, incEnd, rate, now);
  }
  await stateHistory(kit, row, h, Math.max(now - 64 * DAY, horizon + HOUR), now, result);
  // the freeze policy was added a couple of minutes ago and triggered on the first evaluation
  const editedAt = now - 2 * MINUTE;
  await ctx.db.update(slos).set({ updatedAt: new Date(editedAt) }).where(eq(slos.id, row.id));
  await writeSloEvent(ctx, row.id, 'definition', `Updated by ${kit.story.people.alan.name ?? 'Alan Turing'}: budgetPolicies`, { changed: ['budgetPolicies'] }, editedAt);
  return result;
}

/** The demo's storefront SLO: recomputed from the monitor history, with policies and a maintenance correction. */
async function storefrontAvailability(kit: DemoKit, now: number): Promise<void> {
  const { ctx } = kit;
  const row = await sloByName(ctx, 'Storefront availability');
  if (!row) return;
  await ctx.db.delete(sloStatus).where(eq(sloStatus.sloId, row.id));
  await resetPoints(ctx, row.id);
  const ops = kit.story.opsChannelId;
  const editedAt = now - 30 * DAY + 20 * MINUTE;
  await kit.api('PUT', `/slos/${row.id}`, {
    warningTarget: 99.7,
    team: 'web',
    tags: ['team:web', 'service:storefront'],
    burnAlert: true,
    alertPolicies: [FAST, SLOW],
    budgetPolicies: [atRisk(ops)],
  });
  await ctx.db.update(slos).set({ createdAt: new Date(now - 60 * DAY), updatedAt: new Date(editedAt) }).where(eq(slos.id, row.id));
  await ctx.db.update(sloEvents).set({ ts: new Date(now - 60 * DAY) }).where(and(eq(sloEvents.sloId, row.id), eq(sloEvents.message, 'SLO created')));
  await ctx.db.update(sloEvents).set({ ts: new Date(editedAt) }).where(and(eq(sloEvents.sloId, row.id), like(sloEvents.message, 'Updated by %')));
  const [mw] = await ctx.db.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(eq(maintenanceWindows.title, 'Redis 7.2 upgrade'));
  if (mw) {
    await kit.api('POST', `/slos/${row.id}/corrections`, {
      kind: 'maintenance',
      maintenanceWindowId: mw.id,
      category: 'scheduled_maintenance',
      description: 'Redis 7.2 upgrade: sign-ins and carts may be slow while the session cache restarts',
    });
  }
}

/** The demo's payments SLO was computed before the monitor history existed: compute it again. */
async function paymentsAvailability(kit: DemoKit, now: number): Promise<void> {
  const row = await sloByName(kit.ctx, 'Payments availability');
  if (!row) return;
  await kit.ctx.db.delete(sloStatus).where(eq(sloStatus.sloId, row.id));
  await resetPoints(kit.ctx, row.id);
  await refreshSlo(kit.ctx, row.id, { now, budgetMs: 2000 });
}

async function firingPolicies(kit: DemoKit, sloId: string): Promise<Set<string>> {
  const list = await kit.ctx.db.select({ policyId: sloPolicyState.policyId, state: sloPolicyState.state }).from(sloPolicyState).where(eq(sloPolicyState.sloId, sloId));
  return new Set(list.filter((s) => s.state === 'firing').map((s) => s.policyId));
}

/** Wraps `text` into banner lines: the first one after the label, the rest indented under it. */
function bannerLines(label: string, text: string, width = 96): string[] {
  const indent = ' '.repeat(14);
  const lines: string[] = [];
  let line = label.padEnd(14);
  for (const word of text.split(' ')) {
    if (line.trim().length > label.length && line.length + word.length + 1 > width) {
      lines.push(line.trimEnd());
      line = indent;
    }
    line += line === indent || line === label.padEnd(14) ? word : ` ${word}`;
  }
  lines.push(line.trimEnd());
  return lines;
}

export const seed: DemoSeed = async (kit) => {
  const now = Date.now();
  const story = storyFor(kit.start);
  const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`SLO demo data: ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const checkout = await attempt('Checkout availability', () => checkoutAvailability(kit, story, now));
  const latency = await attempt('Checkout latency', () => checkoutLatency(kit, story, now));
  const search = await attempt('Search success', () => searchSuccess(kit, story, now));
  await attempt('Storefront availability', () => storefrontAvailability(kit, now));
  await attempt('Payments availability', () => paymentsAvailability(kit, now));
  await attempt('the monthly report', async () => {
    const report = await kit.api<{ id: string }>('POST', '/slos/reports', {
      name: 'Monthly SLO review',
      scope: {},
      schedule: 'monthly',
      channelIds: [kit.story.opsChannelId],
      timezone: 'UTC',
    });
    await kit.api('POST', `/slos/reports/${report.id}/run`, {});
  });

  const parts: string[] = [];
  if (checkout) {
    const o = checkout.evaluation.overall;
    const burn = o.burn['1h'] ?? null;
    const paging = (await firingPolicies(kit, checkout.slo.id)).has(FAST.id);
    parts.push(
      `Checkout availability: ${o.budgetRemaining === null ? 'no data yet' : `${pct(Math.max(0, o.budgetRemaining))} of the budget left`}${burn !== null ? `, ${paging ? 'paging at' : 'burning'} ${burn.toFixed(0)}x` : ''}.`,
    );
  }
  if (latency) {
    const burn = latency.evaluation.overall.burn['6h'] ?? null;
    const ticket = (await firingPolicies(kit, latency.slo.id)).has(SLOW.id);
    parts.push(`Checkout latency: ${burn !== null ? `burning ${burn.toFixed(1)}x` : 'no data yet'}${ticket ? ', ticket open' : ''}.`);
  }
  if (search) {
    const budget = search.evaluation.overall.budgetRemaining;
    const frozen = (await firingPolicies(kit, search.slo.id)).has('budget:exhausted');
    parts.push(`Search success: ${budget !== null && budget <= 0 ? 'out of budget' : `${pct(Math.max(0, budget ?? 0))} of the budget left`}${frozen ? ', releases frozen' : ''}.`);
  }
  const [total] = await kit.ctx.db.select({ n: count() }).from(slos);
  return { lines: bannerLines('SLOs:', `${total?.n ?? 0} SLOs with burn-rate paging and error-budget policies (${kit.baseUrl}/slos). ${parts.join(' ')}`) };
};
