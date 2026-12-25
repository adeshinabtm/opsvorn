// Collection end to end on the simulated shop database: statement deltas, session samples and
// blocking, plans and plan changes, recommendations, instance health paging and retention.
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, changeEvents, dbmInstances, dbmPlans, dbmQueryStats, dbmSamples, dbmSnapshots } from '../src/db/schema';
import { collectInstance, HEALTH_ALERT_AFTER, loadInstances, storePlan, type CollectKind } from '../src/telemetry/dbm/collect';
import { activity, listPlanChanges, listQueries, listRecommendations, queryDetail } from '../src/telemetry/dbm/read';
import { runRecommendations } from '../src/telemetry/dbm/recommend';
import { applyDbmRetention } from '../src/telemetry/dbm/retention';
import { setDbmSourceFactory, type DbmSource } from '../src/telemetry/dbm/source';
import { syntheticStatements, syntheticStory, SyntheticSource } from '../src/telemetry/dbm/synthetic';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// A fixed story anchor keeps the simulated server deterministic.
const ANCHOR = Date.UTC(2026, 11, 14, 15, 0, 0);
const story = syntheticStory(ANCHOR);

let clock = ANCHOR;
let primaryDown = false;
const primary = new SyntheticSource('primary', ANCHOR);
const replica = new SyntheticSource('replica', ANCHOR);
primary.clock = replica.clock = () => clock;

/** The primary, failing every call while `primaryDown` is set. */
const flakyPrimary = new Proxy(primary, {
  get(target, prop, receiver) {
    const v = Reflect.get(target, prop, receiver);
    if (typeof v !== 'function' || prop === 'close') return v;
    return (...args: unknown[]) => (primaryDown ? Promise.reject(new Error('connect ECONNREFUSED 10.42.0.11:5432')) : v.apply(target, args));
  },
}) as DbmSource;

let h: Harness;
let serviceId: string;
let primaryId: string;
let replicaId: string;

async function tick(id: string, at: number, kinds: CollectKind[] = ['samples', 'statements']) {
  clock = at;
  const [item] = await loadInstances(h.opsvorn.ctx, { id });
  return collectInstance(h.opsvorn.ctx, item!, kinds, at);
}

async function recommend(id: string, at: number) {
  clock = at;
  const [row] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
  return runRecommendations(h.opsvorn.ctx, row!, { now: at });
}

beforeAll(async () => {
  setDbmSourceFactory((t) => (t.host === 'pg-primary.shop.internal' ? flakyPrimary : t.host === 'pg-replica.shop.internal' ? replica : null));
  h = await bootIntake();
  serviceId = (await h.api<Json>('POST', '/services', { name: 'Checkout' })).id;
  const create = (name: string, host: string) =>
    h.api<Json>('POST', '/databases/instances', { name, connectionString: `postgres://opsvorn:hunter2@${host}:5432/shop`, serviceId, env: 'prod' });
  primaryId = (await create('shop-primary', 'pg-primary.shop.internal')).id;
  replicaId = (await create('shop-replica', 'pg-replica.shop.internal')).id;

  // 50 minutes of minute ticks ending at the anchor: the last 34 are the payments outage.
  for (let at = ANCHOR - 50 * MIN; at <= ANCHOR; at += MIN) {
    expect((await tick(primaryId, at)).ok).toBe(true);
    expect((await tick(replicaId, at)).ok).toBe(true);
    if (at === ANCHOR - 45 * MIN || at === ANCHOR) {
      await recommend(primaryId, at);
      await recommend(replicaId, at);
    }
  }
}, 120_000);

afterAll(async () => {
  setDbmSourceFactory(null);
  await h?.close();
});

describe('statement metrics', () => {
  it('turn cumulative counters into per-minute rows', async () => {
    const list = await listQueries(h.opsvorn.ctx, { from: ANCHOR - 50 * MIN, to: ANCHOR + 1, instanceId: primaryId });
    // pg_stat_statements text and the simulated definitions agree on signatures; inventory_batch
    // stopped running with checkout 2.15.0, hours before this window.
    const want = syntheticStatements('primary').filter((s) => s.key !== 'inventory_batch');
    expect(list.rows.map((r) => r.signature).sort()).toEqual(want.map((s) => s.signature).sort());
    expect(list.rows[0]!.totalMs).toBeGreaterThan(0);
    const insert = syntheticStatements('primary').find((s) => s.key === 'payments_insert')!;
    const row = list.rows.find((r) => r.signature === insert.signature)!;
    expect(row.calls).toBeGreaterThan(0);
    expect(row.query).toMatch(/^INSERT INTO payments/i);
    // The first tick only records the baseline: 50 intervals of deltas.
    const stats = await h.opsvorn.ctx.db.select({ n: sql<number>`count(DISTINCT ts)::int` }).from(dbmQueryStats).where(eq(dbmQueryStats.instanceId, primaryId));
    expect(stats[0]!.n).toBe(50);
  });

  it('search and sort the list', async () => {
    const range = { from: ANCHOR - 50 * MIN, to: ANCHOR + 1 };
    const found = await listQueries(h.opsvorn.ctx, { ...range, search: 'inventory' });
    expect(found.rows.length).toBeGreaterThan(0);
    expect(found.rows.every((r) => /inventory/i.test(r.query))).toBe(true);
    const byCalls = await listQueries(h.opsvorn.ctx, { ...range, instanceId: primaryId, sort: 'calls', limit: 5 });
    expect(byCalls.rows).toHaveLength(5);
    expect(byCalls.rows[0]!.calls).toBeGreaterThanOrEqual(byCalls.rows[4]!.calls);
  });

  it('show a statement in detail with its samples', async () => {
    const insert = syntheticStatements('primary').find((s) => s.key === 'payments_insert')!;
    const detail = (await queryDetail(h.opsvorn.ctx, insert.signature, { from: ANCHOR - 50 * MIN, to: ANCHOR + 1, instanceId: primaryId }))!;
    expect(detail.signature).toBe(insert.signature);
    expect(detail.totals.calls).toBeGreaterThan(0);
  });
});

describe('activity', () => {
  it('samples idle transactions and lock queues during the outage', async () => {
    const snaps = await h.opsvorn.ctx.db.select({ ts: dbmSnapshots.ts }).from(dbmSnapshots).where(eq(dbmSnapshots.instanceId, primaryId));
    expect(snaps).toHaveLength(51);
    let blocked = 0;
    let idle = 0;
    for (const { ts } of snaps.filter((s) => s.ts.getTime() >= story.outageStart)) {
      const act = await activity(h.opsvorn.ctx, { instanceId: primaryId, from: ANCHOR - 50 * MIN, to: ANCHOR + 1, at: ts.getTime() });
      expect(act.current.at).toBe(ts.getTime());
      idle += act.idleInTransaction.length;
      for (const s of act.idleInTransaction) expect(s.durationMs).toBeGreaterThanOrEqual(60_000);
      for (const tree of act.blocking) {
        expect(tree.session.state).toBe('idle in transaction');
        expect(tree.totalBlocked).toBeGreaterThan(0);
        blocked += tree.totalBlocked;
      }
    }
    expect(idle).toBeGreaterThan(0);
    expect(blocked).toBeGreaterThan(0);
    const act = await activity(h.opsvorn.ctx, { instanceId: primaryId, from: ANCHOR - 50 * MIN, to: ANCHOR + 1 });
    expect(act.series.map((s) => s.key)).toContain('Lock');
    expect(act.maxConnections).toBe(200);
  });

  it('obfuscates sampled statement text', async () => {
    const samples = await h.opsvorn.ctx.db.select({ query: dbmSamples.query }).from(dbmSamples).where(eq(dbmSamples.instanceId, primaryId)).limit(500);
    expect(samples.length).toBeGreaterThan(0);
    expect(samples.some((s) => /FOR UPDATE/.test(s.query))).toBe(true);
    expect(samples.every((s) => !/product_id = \d/.test(s.query))).toBe(true);
  });
});

describe('plans', () => {
  it('stores explained plans and records a plan change once', async () => {
    const stored = await h.opsvorn.ctx.db.select({ n: sql<number>`count(*)::int` }).from(dbmPlans).where(eq(dbmPlans.instanceId, primaryId));
    expect(stored[0]!.n).toBeGreaterThan(0);

    const statement = "SELECT * FROM orders WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20";
    const signature = 'ab12cd34ef56ab78';
    const node = (type: string, extra: Json, cost: number) => [{ Plan: { 'Node Type': 'Limit', 'Total Cost': cost + 1, 'Plan Rows': 20, Plans: [{ 'Node Type': type, 'Relation Name': 'orders', 'Total Cost': cost, 'Plan Rows': 900, ...extra }] } }];
    const base = { instanceId: primaryId, instanceName: 'shop-primary', service: 'Checkout', env: 'prod', signature, database: 'shop', statement };
    const indexed = node('Index Scan', { 'Index Name': 'orders_created_at_idx', 'Index Cond': "(status = 'failed')" }, 120);
    const scanned = node('Seq Scan', { Filter: "(status = 'failed')" }, 41_000);
    expect((await storePlan(h.opsvorn.ctx, { ...base, raw: indexed, at: story.checkoutDeploy - 10 * MIN }))!.changed).toBe(false);
    expect((await storePlan(h.opsvorn.ctx, { ...base, raw: indexed, at: story.checkoutDeploy - 5 * MIN }))!.changed).toBe(false);
    expect((await storePlan(h.opsvorn.ctx, { ...base, raw: scanned, at: story.checkoutDeploy + 2 * MIN }))!.changed).toBe(true);
    // Flapping back to a shape seen before is not a new change.
    expect((await storePlan(h.opsvorn.ctx, { ...base, raw: indexed, at: story.checkoutDeploy + 4 * MIN }))!.changed).toBe(false);

    const events = await h.opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'dbm'));
    const change = events.find((e) => e.tags?.query_signature === signature)!;
    expect(change.title).toBe('Query plan changed for SELECT orders on shop-primary');
    expect(change.text).toContain('Seq Scan on orders');
    expect(change.alertType).toBe('warning');
    expect(change.text).not.toContain('failed');

    const changes = await listPlanChanges(h.opsvorn.ctx, { instanceId: primaryId, from: story.checkoutDeploy - DAY, to: ANCHOR });
    const mine = changes.filter((c) => c.signature === signature);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ at: story.checkoutDeploy + 2 * MIN, fromCost: 121, toCost: 41_001 });
    expect(mine[0]!.toHottest).toBe('Seq Scan on orders');
    expect(mine[0]!.fromHottest).toContain('orders_created_at_idx');
  });
});

describe('recommendations', () => {
  it('find the problems in the simulated shop', async () => {
    const recs = await listRecommendations(h.opsvorn.ctx, { status: 'open' });
    const of = (id: string) =>
      recs
        .filter((r) => r.instanceId === id)
        .map((r) => `${r.kind} ${r.severity} ${r.target}`)
        .sort();
    const primaryFindings = of(primaryId);
    expect(primaryFindings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^missing_index critical .*orders/),
        expect.stringMatching(/^seq_scan warning .*payments/),
        expect.stringMatching(/^temp_spill warning/),
        expect.stringMatching(/^bloat warning .*inventory/),
        expect.stringMatching(/^unused_index warning .*carts_legacy_token_idx/),
        expect.stringMatching(/^duplicate_index warning .*payments_order_ref_idx/),
      ]),
    );
    const replicaFindings = recs.filter((r) => r.instanceId === replicaId);
    const products = replicaFindings.find((r) => r.kind === 'missing_index')!;
    expect(products.target).toContain('products');
    expect(products.fix).toMatch(/CREATE INDEX CONCURRENTLY .*\(featured, rank\)/);
    expect(products.fix).toContain('Run it on the primary');
  });

  it('resolve a finding once its cause is gone', async () => {
    const before = await listRecommendations(h.opsvorn.ctx, { instanceId: primaryId, status: 'open' });
    const r = await recommend(primaryId, ANCHOR + 2 * DAY);
    // Two days on there are no query stats or sessions in the last hour: statement findings resolve.
    expect(r.resolved).toBeGreaterThan(0);
    const after = await listRecommendations(h.opsvorn.ctx, { instanceId: primaryId, status: 'open' });
    expect(after.length).toBeLessThan(before.length);
    expect(after.some((x) => x.kind === 'unused_index')).toBe(true);
  });
});

describe('instance health', () => {
  const healthAlert = () =>
    h.opsvorn.ctx.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, `dbm:${primaryId}:health`)));

  it(`pages after ${HEALTH_ALERT_AFTER} failed collections and resolves on reconnect`, async () => {
    primaryDown = true;
    for (let i = 1; i <= HEALTH_ALERT_AFTER; i++) {
      const r = await tick(primaryId, ANCHOR + i * MIN, ['samples']);
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('ECONNREFUSED') });
      expect(await healthAlert()).toHaveLength(i === HEALTH_ALERT_AFTER ? 1 : 0);
    }
    const [row] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, primaryId));
    expect(row).toMatchObject({ status: 'error', failures: HEALTH_ALERT_AFTER });
    expect(row!.backoffUntil!.getTime()).toBe(ANCHOR + HEALTH_ALERT_AFTER * MIN + 60_000);
    const [alert] = await healthAlert();
    expect(alert).toMatchObject({ status: 'triggered', source: 'dbm', summary: 'Database shop-primary is unreachable' });

    primaryDown = false;
    expect((await tick(primaryId, ANCHOR + 5 * MIN, ['samples'])).ok).toBe(true);
    const [healed] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, primaryId));
    expect(healed).toMatchObject({ status: 'ok', failures: 0, backoffUntil: null, lastError: null });
    expect((await healthAlert())[0]!.status).toBe('resolved');
  });
});

describe('retention', () => {
  it('drops samples after two days and statement metrics after eight', async () => {
    const count = async (table: typeof dbmSamples | typeof dbmSnapshots | typeof dbmQueryStats) =>
      (await h.opsvorn.ctx.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]!.n;
    expect(await count(dbmSamples)).toBeGreaterThan(0);
    const soon = await applyDbmRetention(h.opsvorn.ctx, ANCHOR + 3 * DAY);
    expect(soon.samples).toBeGreaterThan(0);
    expect(await count(dbmSamples)).toBe(0);
    expect(await count(dbmSnapshots)).toBe(0);
    expect(await count(dbmQueryStats)).toBeGreaterThan(0);
    await applyDbmRetention(h.opsvorn.ctx, ANCHOR + 9 * DAY);
    expect(await count(dbmQueryStats)).toBe(0);
    const list = await listQueries(h.opsvorn.ctx, { from: ANCHOR - DAY, to: ANCHOR + 1 });
    expect(list.total).toBe(0);
  });
});
