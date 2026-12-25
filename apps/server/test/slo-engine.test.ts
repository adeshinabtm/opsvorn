import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, asc, eq, like, or } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';
import { alerts, checkResults, incidents, monitorDailyStats, monitors, services, sloCorrections, sloEvents, sloPolicyState, sloSliPoints, slos } from '../src/db/schema';
import { computeSlo } from '../src/engine/slo';
import { budgetLeft, budgetPhrase, judgePolicy, LEGACY_BURN_POLICY, type SloAlertPolicy } from '../src/shared/slo';
import { isReleaseFrozen, releaseFreezes } from '../src/slo/freeze';
import { parseSloImport, promqlToMetric } from '../src/slo/openslo';
import { historyMs } from '../src/slo/points';
import { refreshSlo } from '../src/slo/refresh';
import type { SloRow } from '../src/slo/sources';
import { calendarPeriod, DAY, floorTo, HOUR, maxWindowMs, MINUTE, previousPeriod, windowBounds } from '../src/slo/window';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';

let opsvorn: Opsvorn;
let hook: http.Server;
let hookUrl = '';
const hooks: Record<string, any>[] = [];

/** Minute-aligned base time; every scenario offsets from it (the tests run well within a day). */
const BASE = floorTo(Date.now(), MINUTE);

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        hooks.push(JSON.parse(body));
      } catch {
        hooks.push({ raw: body });
      }
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => hook?.close(() => resolve()));
  await opsvorn?.close();
});

const db = () => opsvorn.ctx.db;

async function service(name: string): Promise<string> {
  const [s] = await db().insert(services).values({ name }).returning();
  return s!.id;
}

async function monitor(name: string): Promise<string> {
  const [m] = await db().insert(monitors).values({ name, type: 'http' }).returning();
  return m!.id;
}

/** `ups` good and `downs` bad checks in the minute starting at `minute`. */
async function checks(monitorId: string, minute: number, ups: number, downs: number, locationId = 'local'): Promise<void> {
  const rows = [
    ...Array.from({ length: ups }, (_, i) => ({ status: 'up', at: minute + 1000 + i * 100 })),
    ...Array.from({ length: downs }, (_, i) => ({ status: 'down', at: minute + 20_000 + i * 100 })),
  ].map((r) => ({ monitorId, locationId, status: r.status, latencyMs: 50, createdAt: new Date(r.at) }));
  if (rows.length) await db().insert(checkResults).values(rows);
}

async function insertSlo(values: Partial<typeof slos.$inferInsert> & { name: string }): Promise<SloRow> {
  const [s] = await db().insert(slos).values(values).returning();
  return s!;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

describe('SLO windows', () => {
  const rolling = (windowDays: number) => ({ windowType: 'rolling', windowDays, calendarUnit: null, timezone: 'UTC' });
  const calendar = (calendarUnit: string, timezone: string) => ({ windowType: 'calendar', windowDays: 30, calendarUnit, timezone });

  it('measures rolling windows back from now', () => {
    const now = Date.parse('2026-03-15T12:34:56Z');
    const w = windowBounds(rolling(28), now);
    expect(w.from).toBe(now - 28 * DAY);
    expect(w.to).toBe(now);
    expect(w.lengthMs).toBe(28 * DAY);
    expect(historyMs(rolling(7))).toBe(35 * DAY);
    expect(historyMs(rolling(90))).toBe(180 * DAY);
    expect(historyMs(rolling(300))).toBe(400 * DAY);
  });

  it('starts calendar months at local midnight in the SLO timezone, across DST', () => {
    // New York switches to daylight time on 8 March 2026: March has 31 days less one hour
    const w = windowBounds(calendar('month', 'America/New_York'), Date.parse('2026-03-15T12:00:00Z'));
    expect(new Date(w.from).toISOString()).toBe('2026-03-01T05:00:00.000Z');
    expect(w.to).toBe(Date.parse('2026-03-15T12:00:00Z'));
    expect(w.lengthMs).toBe(31 * DAY - HOUR);
    expect(w.label).toBe('March 2026');
  });

  it('computes quarters and Monday weeks, and the previous period', () => {
    const q = calendarPeriod('quarter', 'Asia/Tokyo', Date.parse('2026-05-10T00:00:00Z'));
    expect(new Date(q.from).toISOString()).toBe('2026-03-31T15:00:00.000Z');
    expect(new Date(q.to).toISOString()).toBe('2026-06-30T15:00:00.000Z');
    expect(q.label).toBe('Q2 2026');
    const w = calendarPeriod('week', 'UTC', Date.parse('2026-01-01T12:00:00Z'));
    expect(new Date(w.from).toISOString()).toBe('2025-12-29T00:00:00.000Z');
    expect(w.label).toBe('Week of 29 Dec 2025');
    const prev = previousPeriod('month', 'UTC', Date.parse('2026-03-15T00:00:00Z'));
    expect(prev.label).toBe('February 2026');
    expect(prev.to - prev.from).toBe(28 * DAY);
    expect(maxWindowMs(calendar('quarter', 'UTC'))).toBe(92 * DAY);
    // an unknown timezone falls back to UTC rather than failing
    expect(windowBounds(calendar('month', 'Mars/Olympus'), Date.parse('2026-03-15T12:00:00Z')).from).toBe(Date.parse('2026-03-01T00:00:00Z'));
  });
});

describe('alert policy verdicts', () => {
  const fast: SloAlertPolicy = { id: 'fast', name: 'Fast', kind: 'burn', longWindowMinutes: 60, shortWindowMinutes: 5, burnRate: 14.4, action: 'page', enabled: true };
  const burns = (long: number | null, short: number | null) => (m: number) => (m === 60 ? long : m === 5 ? short : null);

  it('fires only while both windows burn (multi-window AND)', () => {
    expect(judgePolicy(fast, burns(20, 0), 0.5)).toBe('ok');
    expect(judgePolicy(fast, burns(1, 30), 0.5)).toBe('ok');
    expect(judgePolicy(fast, burns(20, 30), 0.5)).toBe('fire');
    expect(judgePolicy(fast, burns(null, 30), 0.5)).toBe('unknown');
    // firing policies recover as soon as one window drops
    expect(judgePolicy(fast, burns(20, 2), 0.5, true)).toBe('ok');
  });

  it('keeps the pre-v2 recovery rule for the legacy page', () => {
    expect(judgePolicy(LEGACY_BURN_POLICY, burns(20, 5), 0.5, true)).toBe('fire');
    expect(judgePolicy(LEGACY_BURN_POLICY, burns(20, 0.5), 0.5, true)).toBe('ok');
    expect(judgePolicy(LEGACY_BURN_POLICY, burns(20, null), 0.5, true)).toBe('ok');
  });

  it('judges budget policies on the remaining budget', () => {
    const low: SloAlertPolicy = { id: 'low', name: 'Low', kind: 'budget', budgetBelow: 0.25, action: 'notify', enabled: true };
    expect(judgePolicy(low, () => null, 0.1)).toBe('fire');
    expect(judgePolicy(low, () => null, 0.5)).toBe('ok');
    expect(judgePolicy(low, () => null, null)).toBe('unknown');
  });
});

describe('budget wording', () => {
  it('never shows a budget below zero', () => {
    expect([budgetLeft(0.62), budgetLeft(0), budgetLeft(-9), budgetLeft(null)]).toEqual(['62%', 'Used up', 'Used up', '—']);
    expect(budgetPhrase(0.62)).toBe('62% of the error budget left');
    expect(budgetPhrase(-0.4)).toBe('error budget used up');
  });
});

describe('monitor SLIs', () => {
  it('counts good checks over all checks, by location', async () => {
    const m = await monitor('Checkout API');
    for (let i = 0; i < 10; i++) {
      await checks(m, BASE - (30 - i) * MINUTE, 5, 0, 'eu-west');
      await checks(m, BASE - (30 - i) * MINUTE, 4, 1, 'us-east');
    }
    const s = await insertSlo({ name: 'Checkout availability', monitorIds: [m], target: 99, windowDays: 7, groupBy: ['location'] });
    const r = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 30_000, budgetMs: 0 }))!;
    const o = r.evaluation.overall;
    expect(o.total).toBe(100);
    expect(o.good).toBe(90);
    expect(o.sli).toBeCloseTo(90, 9);
    expect(o.budgetRemaining).toBeCloseTo(-9, 9);
    expect(o.state).toBe('breached');
    expect(r.evaluation.groups.map((g) => [g.grp, g.good, g.total])).toEqual([
      ['location:us-east', 40, 50],
      ['location:eu-west', 50, 50],
    ]);
    expect(r.evaluation.groups[0]!.sli).toBeCloseTo(80, 9);
    // the status is cached for the API and dashboards
    const fresh = (await db().select().from(slos).where(eq(slos.id, s.id)))[0]!;
    expect(fresh.pointsThrough?.getTime()).toBe(BASE);
  });

  it('keeps the pre-v2 computeSlo shape before and after points exist', async () => {
    const m = await monitor('Storefront');
    const rows = Array.from({ length: 100 }, (_, i) => ({
      monitorId: m,
      locationId: 'local',
      status: i === 7 ? 'down' : 'up',
      latencyMs: 20,
      createdAt: new Date(BASE - 10_000 - i * 9_000),
    }));
    await db().insert(checkResults).values(rows);
    const perDay = new Map<string, { total: number; up: number }>();
    for (const r of rows) {
      const d = perDay.get(day(r.createdAt.getTime())) ?? { total: 0, up: 0 };
      d.total++;
      if (r.status === 'up') d.up++;
      perDay.set(day(r.createdAt.getTime()), d);
    }
    await db()
      .insert(monitorDailyStats)
      .values([...perDay].map(([d, v]) => ({ monitorId: m, day: d, total: v.total, up: v.up, down: v.total - v.up })));
    const s = await insertSlo({ name: 'Storefront availability', monitorIds: [m], target: 98, windowDays: 7 });
    const now = new Date(BASE);

    const before = await computeSlo(db(), s, now);
    expect(before).toMatchObject({ total: 100, good: 99, state: 'ok' });
    expect(before.sli).toBeCloseTo(99, 9);
    expect(before.budgetRemaining).toBeCloseTo(0.5, 9);
    expect(before.burnRate1h).toBeCloseTo(0.5, 9);

    await refreshSlo(opsvorn.ctx, s.id, { now: BASE, budgetMs: 0 });
    const row = (await db().select().from(slos).where(eq(slos.id, s.id)))[0]!;
    const after = await computeSlo(db(), row, now);
    expect(after).toMatchObject({ total: 100, good: 99, state: 'ok', windowLabel: 'Last 7 days' });
    expect(after.sli).toBeCloseTo(99, 9);
    expect(after.budgetRemaining).toBeCloseTo(0.5, 9);
    expect(after.burnRate1h).toBeCloseTo(0.5, 9);
    expect(after.burnRate5m).not.toBeUndefined();
    expect(after.burnRate6h).toBeCloseTo(0.5, 9);
  });

  it('backfills within the history bound, tops up from daily stats and repairs changed days', async () => {
    const m = await monitor('Imported');
    const today = floorTo(BASE, DAY);
    await db()
      .insert(monitorDailyStats)
      .values([
        { monitorId: m, day: day(today - 50 * DAY), total: 100, up: 0, down: 100 },
        { monitorId: m, day: day(today - 20 * DAY), total: 100, up: 50, down: 50 },
        { monitorId: m, day: day(today - 3 * DAY), total: 1000, up: 1000, down: 0 },
      ]);
    const s = await insertSlo({ name: 'Imported availability', monitorIds: [m], target: 99, windowDays: 7 });
    const r = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE, budgetMs: 60_000 }))!;
    expect(r.slo.backfilledAt?.getTime()).toBe(BASE);
    const pts = await db().select().from(sloSliPoints).where(and(eq(sloSliPoints.sloId, s.id), eq(sloSliPoints.grp, ''))).orderBy(asc(sloSliPoints.ts));
    expect(pts[0]!.ts.getTime()).toBeGreaterThanOrEqual(BASE - historyMs(r.slo) - HOUR);
    expect(pts.map((p) => [day(p.ts.getTime()), p.good, p.total])).toEqual([
      [day(today - 20 * DAY), 50, 100],
      [day(today - 3 * DAY), 1000, 1000],
    ]);
    // the 7-day window holds the recent day only
    expect(r.evaluation.overall).toMatchObject({ good: 1000, total: 1000, sli: 100 });

    // history imported after the backfill is noticed and recomputed
    await db().insert(monitorDailyStats).values({ monitorId: m, day: day(today - 5 * DAY), total: 500, up: 400, down: 100 });
    const again = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE + MINUTE, budgetMs: 0 }))!;
    expect(again.evaluation.overall).toMatchObject({ good: 1400, total: 1500 });
  });

  it('leaves corrected time out of the SLI and the budget', async () => {
    const m = await monitor('Deploys');
    for (let i = 40; i > 30; i--) await checks(m, BASE - i * MINUTE, 0, 1);
    for (let i = 30; i > 0; i--) await checks(m, BASE - i * MINUTE, 3, 0);
    const s = await insertSlo({ name: 'Deploy-safe availability', monitorIds: [m], target: 99, windowDays: 7 });
    const before = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 30_000, budgetMs: 0 }))!;
    expect(before.evaluation.overall).toMatchObject({ good: 90, total: 100 });
    await db()
      .insert(sloCorrections)
      .values({ sloId: s.id, kind: 'once', category: 'deployment', description: 'Database failover', startsAt: new Date(BASE - 45 * MINUTE), endsAt: new Date(BASE - 30 * MINUTE) });
    const after = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 30_000, budgetMs: 0 }))!;
    expect(after.evaluation.overall).toMatchObject({ good: 90, total: 90, sli: 100, budgetRemaining: 1 });
    expect(after.evaluation.correctedMs).toBe(15 * MINUTE);
    // the state change was recorded on the timeline
    const events = await db().select().from(sloEvents).where(and(eq(sloEvents.sloId, s.id), eq(sloEvents.kind, 'state')));
    expect(events.map((e) => e.message)).toEqual([expect.stringContaining('Breached → OK')]);
  });
});

describe('telemetry SLIs', () => {
  const start = BASE - 70 * MINUTE;

  beforeAll(async () => {
    const samples: MetricSampleInput[] = [];
    for (let i = 0; i < 60; i++) {
      const t = start + i * MINUTE + 5_000;
      samples.push(
        { name: 'http.requests', kind: 'count', timestamp: t, value: 50, tags: { service: 'checkout', region: 'eu', code: '200' } },
        { name: 'http.requests', kind: 'count', timestamp: t, value: 46, tags: { service: 'checkout', region: 'us', code: '200' } },
        { name: 'http.requests', kind: 'count', timestamp: t, value: 4, tags: { service: 'checkout', region: 'us', code: '500' } },
        // 10 slow minutes in the middle of the hour
        { name: 'checkout.latency.p95', kind: 'gauge', timestamp: t, value: i >= 20 && i < 30 ? 500 : 200, tags: { service: 'checkout' } },
      );
    }
    const res = await ingestMetrics(opsvorn.ctx, samples, { maxPastMs: 3 * HOUR });
    expect(res.rejected).toBe(0);
  });

  it('computes request-ratio SLIs from counts, good or bad, by group', async () => {
    const bad = await insertSlo({
      name: 'Checkout requests',
      sliType: 'ratio',
      sli: {
        ratio: {
          mode: 'bad',
          numerator: { source: 'metrics', query: 'sum:http.requests{service:checkout,code:500}' },
          total: { source: 'metrics', query: 'sum:http.requests{service:checkout}' },
        },
      },
      groupBy: ['region'],
      target: 95,
      windowDays: 7,
    });
    const r = (await refreshSlo(opsvorn.ctx, bad.id, { now: BASE, budgetMs: 0 }))!;
    expect(r.evaluation.overall).toMatchObject({ good: 5760, total: 6000 });
    expect(r.evaluation.overall.sli).toBeCloseTo(96, 9);
    expect(r.evaluation.overall.budgetRemaining).toBeCloseTo(0.2, 9);
    expect(r.evaluation.groups.map((g) => [g.grp, g.good, g.total])).toEqual([
      ['region:us', 2760, 3000],
      ['region:eu', 3000, 3000],
    ]);

    const good = await insertSlo({
      name: 'Checkout requests (good)',
      sliType: 'ratio',
      sli: {
        ratio: {
          mode: 'good',
          numerator: { source: 'metrics', query: 'sum:http.requests{service:checkout,code:200}' },
          total: { source: 'metrics', query: 'sum:http.requests{service:checkout}' },
        },
      },
      target: 95,
      windowDays: 7,
    });
    const g = (await refreshSlo(opsvorn.ctx, good.id, { now: BASE, budgetMs: 0 }))!;
    expect(g.evaluation.overall).toMatchObject({ good: 5760, total: 6000 });
  });

  it('judges every minute of a time-slice SLI against the whole window budget', async () => {
    const s = await insertSlo({
      name: 'Checkout latency',
      sliType: 'time_slice',
      sli: { timeSlice: { query: { source: 'metrics', query: 'avg:checkout.latency.p95{service:checkout}' }, op: '<', threshold: 300, sliceMinutes: 1, noData: 'skip' } },
      target: 99,
      windowDays: 7,
    });
    const r = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE, budgetMs: 0 }))!;
    const o = r.evaluation.overall;
    expect(o).toMatchObject({ good: 50, total: 60 });
    // 1% of the 10 080 minutes of the week may be slow: 10 of 100.8 spent
    expect(o.budgetRemaining).toBeCloseTo(1 - 10 / 100.8, 9);
    expect(o.state).toBe('ok');
    expect(r.evaluation.sliceMinutes).toBe(1);
    expect(r.evaluation.budgetUnits).toEqual({ allowed: expect.closeTo(100.8, 9), spent: 10 });
  });
});

describe('alert and budget policies', () => {
  const openAlerts = (key: string) => db().select().from(alerts).where(eq(alerts.dedupKey, key));

  it('pages only while both windows burn, once, and resolves on recovery', async () => {
    const svc = await service('Payments');
    const m = await monitor('Payments API');
    const T = BASE;
    // the last hour burns, the last ten minutes are clean
    for (let i = 50; i > 10; i--) await checks(m, T - i * MINUTE, 4, 1);
    for (let i = 10; i >= 0; i--) await checks(m, T - i * MINUTE, 5, 0);
    const s = await insertSlo({
      name: 'Payments availability',
      monitorIds: [m],
      target: 99,
      windowDays: 7,
      serviceId: svc,
      burnAlert: true,
      alertPolicies: [{ id: 'fast', name: 'Fast burn', kind: 'burn', longWindowMinutes: 60, shortWindowMinutes: 5, burnRate: 10, action: 'page', enabled: true }],
    });
    const key = `slo:${s.id}:fast`;
    const r1 = (await refreshSlo(opsvorn.ctx, s.id, { now: T + 30_000, budgetMs: 0, policies: true }))!;
    expect(r1.evaluation.overall.burn['1h']).toBeGreaterThan(10);
    expect(r1.evaluation.overall.burn['5m']).toBe(0);
    expect(await openAlerts(key)).toHaveLength(0);

    // now the short window burns too
    for (let i = 1; i <= 3; i++) await checks(m, T + i * MINUTE, 2, 3);
    await refreshSlo(opsvorn.ctx, s.id, { now: T + 3 * MINUTE + 30_000, budgetMs: 0, policies: true });
    let list = await openAlerts(key);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ serviceId: svc, severity: 'high', source: 'slo' });
    expect(list[0]!.status).not.toBe('resolved');
    const [state] = await db().select().from(sloPolicyState).where(and(eq(sloPolicyState.sloId, s.id), eq(sloPolicyState.policyId, 'fast')));
    expect(state).toMatchObject({ state: 'firing', alertId: list[0]!.id });

    // still burning: no second page
    await refreshSlo(opsvorn.ctx, s.id, { now: T + 3 * MINUTE + 50_000, budgetMs: 0, policies: true });
    expect(await openAlerts(key)).toHaveLength(1);

    // clean minutes bring the short window down: the page resolves
    for (let i = 4; i <= 10; i++) await checks(m, T + i * MINUTE, 5, 0);
    await refreshSlo(opsvorn.ctx, s.id, { now: T + 10 * MINUTE + 30_000, budgetMs: 0, policies: true });
    list = await openAlerts(key);
    expect(list).toHaveLength(1);
    expect(list[0]!.status).toBe('resolved');
    const kinds = (await db().select().from(sloEvents).where(eq(sloEvents.sloId, s.id))).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['policy_fired', 'policy_resolved']));
  });

  it('keeps paging pre-v2 SLOs with burnAlert on their old dedup key', async () => {
    const svc = await service('Legacy shop');
    const m = await monitor('Legacy shop');
    const T = BASE;
    for (let i = 9; i >= 0; i--) await checks(m, T - i * MINUTE, 0, 2);
    const s = await insertSlo({ name: 'Legacy shop availability', monitorIds: [m], target: 99.5, windowDays: 30, serviceId: svc, burnAlert: true });
    await refreshSlo(opsvorn.ctx, s.id, { now: T + 30_000, budgetMs: 0, policies: true });
    let list = await openAlerts(`slo:${s.id}`);
    expect(list).toHaveLength(1);
    expect(list[0]!.status).not.toBe('resolved');

    for (let i = 1; i <= 6; i++) await checks(m, T + i * MINUTE, 5, 0);
    await refreshSlo(opsvorn.ctx, s.id, { now: T + 6 * MINUTE + 30_000, budgetMs: 0, policies: true });
    list = await openAlerts(`slo:${s.id}`);
    expect(list.map((a) => a.status)).toEqual(['resolved']);
  });

  it('freezes releases, declares an incident and calls the webhook when the budget runs out', async () => {
    const svc = await service('Search');
    const m = await monitor('Search API');
    for (let i = 20; i > 0; i--) await checks(m, BASE - i * MINUTE, i <= 12 ? 1 : 0, i <= 12 ? 0 : 1);
    const s = await insertSlo({
      name: 'Search availability',
      monitorIds: [m],
      target: 99,
      windowDays: 7,
      serviceId: svc,
      tags: ['service:search-api'],
      budgetPolicies: [
        { id: 'stop-ship', name: 'Stop shipping', when: 'exhausted', declareIncident: true, incidentSeverity: 'SEV-2', freeze: true, webhookUrl: hookUrl, enabled: true },
      ],
    });
    hooks.length = 0;
    const r = (await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 30_000, budgetMs: 0, policies: true }))!;
    expect(r.evaluation.overall.budgetRemaining).toBeLessThan(0);

    expect(await isReleaseFrozen(opsvorn.ctx, 'search')).toBe(true);
    expect(await isReleaseFrozen(opsvorn.ctx, svc)).toBe(true);
    expect(await isReleaseFrozen(opsvorn.ctx, 'search-api')).toBe(true);
    expect(await isReleaseFrozen(opsvorn.ctx, 'payments')).toBe(false);
    const [freeze] = await releaseFreezes(opsvorn.ctx, 'search');
    expect(freeze).toMatchObject({ sloId: s.id, source: 'policy', policyId: 'stop-ship' });

    const [inc] = await db().select().from(incidents).where(like(incidents.title, '%Search availability%'));
    expect(inc).toMatchObject({ severity: 'SEV-2', serviceIds: [svc] });
    const [ev] = await db().select().from(sloEvents).where(and(eq(sloEvents.sloId, s.id), eq(sloEvents.kind, 'budget_policy')));
    expect(ev!.meta).toMatchObject({ incidentId: inc!.id, freezeId: freeze!.id });
    expect(hooks).toEqual([expect.objectContaining({ event: 'slo.budget_policy.triggered', slo: expect.objectContaining({ id: s.id }) })]);

    // a second evaluation while still exhausted does nothing new
    await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 50_000, budgetMs: 0, policies: true });
    expect(hooks).toHaveLength(1);
    expect(await db().select().from(incidents).where(like(incidents.title, '%Search availability%'))).toHaveLength(1);

    // a looser target leaves budget again: the freeze lifts
    await db().update(slos).set({ target: 50 }).where(eq(slos.id, s.id));
    await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 70_000, budgetMs: 0, policies: true });
    expect(await isReleaseFrozen(opsvorn.ctx, 'search')).toBe(false);
    expect(hooks.map((h) => h.event)).toEqual(['slo.budget_policy.triggered', 'slo.budget_policy.cleared']);
  });

  it('does not page without a service, and never for a disabled SLO', async () => {
    const m = await monitor('Unrouted');
    for (let i = 9; i >= 0; i--) await checks(m, BASE - i * MINUTE, 0, 2);
    const s = await insertSlo({
      name: 'Unrouted availability',
      monitorIds: [m],
      target: 99,
      windowDays: 7,
      alertPolicies: [{ id: 'fast', name: 'Fast burn', kind: 'burn', longWindowMinutes: 60, shortWindowMinutes: 5, burnRate: 10, action: 'page', enabled: true }],
    });
    await refreshSlo(opsvorn.ctx, s.id, { now: BASE + 30_000, budgetMs: 0, policies: true });
    const raised = await db()
      .select()
      .from(alerts)
      .where(or(eq(alerts.dedupKey, `slo:${s.id}`), like(alerts.dedupKey, `slo:${s.id}:%`)));
    expect(raised).toHaveLength(0);
    // the policy still fired: it is recorded on the timeline
    const [state] = await db().select().from(sloPolicyState).where(eq(sloPolicyState.sloId, s.id));
    expect(state).toMatchObject({ policyId: 'fast', state: 'firing', alertId: null });
  });
});

describe('OpenSLO and Sloth', () => {
  it('translates PromQL counter queries to count queries', () => {
    const t = promqlToMetric('sum(rate(http_requests_total{job="api",code=~"5.."}[5m]))');
    expect(t.error).toBeUndefined();
    expect(t.query).toContain('sum:http_requests_total{');
    expect(t.query).toContain('job:api');
    expect(t.query).toContain('code:5??');
    expect(t.query).toContain('.as_count()');
  });

  it('turns a Sloth spec into ratio SLO drafts with burn-rate policies', () => {
    const res = parseSloImport(`
version: prometheus/v1
service: checkout
slos:
  - name: requests-availability
    objective: 99.9
    description: Checkout requests succeed
    sli:
      events:
        error_query: sum(rate(http_requests_total{job="checkout",code=~"5.."}[{{.window}}]))
        total_query: sum(rate(http_requests_total{job="checkout"}[{{.window}}]))
    alerting:
      name: CheckoutAvailability
`);
    expect(res.format).toBe('sloth');
    expect(res.errors).toEqual([]);
    expect(res.drafts).toHaveLength(1);
    const d = res.drafts[0]!;
    expect(d).toMatchObject({ sliType: 'ratio', target: 99.9, serviceName: 'checkout' });
    expect(d.name).toContain('requests-availability');
    expect(d.sli.ratio?.mode).toBe('bad');
    expect(d.sli.ratio?.numerator.query).toContain('code:5??');
    expect(d.alertPolicies.some((p) => p.kind === 'burn' && p.action === 'page')).toBe(true);
  });
});
