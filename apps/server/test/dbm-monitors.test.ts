// Data monitors on the simulated shop: freshness and null rate through the payments outage, schema
// changes across the checkout deploy, learned volume bands, failing checks and where alerts go.
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, changeEvents, dbmMonitors } from '../src/db/schema';
import { monitorsDue, runMonitor } from '../src/telemetry/dbm/monitors';
import { setDbmSourceFactory, type DbmSource } from '../src/telemetry/dbm/source';
import { syntheticStory, SyntheticSource } from '../src/telemetry/dbm/synthetic';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ANCHOR = Date.UTC(2026, 11, 14, 15, 0, 0);
const story = syntheticStory(ANCHOR);

let clock = ANCHOR;
let down = false;
const primary = new SyntheticSource('primary', ANCHOR);
primary.clock = () => clock;
const flaky = new Proxy(primary, {
  get(target, prop, receiver) {
    const v = Reflect.get(target, prop, receiver);
    if (typeof v !== 'function' || prop === 'close') return v;
    return (...args: unknown[]) => (down ? Promise.reject(new Error('connect ECONNREFUSED 10.42.0.11:5432')) : v.apply(target, args));
  },
}) as DbmSource;

let h: Harness;
let checkout: string;
let instanceId: string;

const create = (body: Json) => h.api<Json>('POST', '/databases/monitors', { instanceId, ...body });

async function run(id: string, at: number) {
  clock = at;
  const [m] = await h.opsvorn.ctx.db.select().from(dbmMonitors).where(eq(dbmMonitors.id, id));
  return runMonitor(h.opsvorn.ctx, m!, { now: at });
}

const alertsOf = (id: string) => h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `dbm:monitor:${id}`)).orderBy(desc(alerts.id));

beforeAll(async () => {
  setDbmSourceFactory((t) => (t.host === 'pg-primary.shop.internal' ? flaky : null));
  h = await bootIntake();
  checkout = (await h.api<Json>('POST', '/services', { name: 'Checkout' })).id;
  instanceId = (await h.api<Json>('POST', '/databases/instances', { name: 'shop-primary', connectionString: 'postgres://opsvorn@pg-primary.shop.internal:5432/shop', serviceId: checkout })).id;
});

afterAll(async () => {
  setDbmSourceFactory(null);
  await h?.close();
});

describe('freshness', () => {
  it('pages when the ledger stops during the outage and resolves after it', async () => {
    const m = await create({ table: 'ledger_entries', kind: 'freshness', column: 'posted_at', config: { maxAgeMinutes: 15 }, severity: 'high' });
    expect(m).toMatchObject({ name: 'Freshness of ledger_entries (posted_at)', schema: 'public', state: 'no_data', config: { maxAgeMinutes: 15 } });

    expect(await run(m.id, story.outageStart - 5 * MIN)).toMatchObject({ state: 'ok', high: 15 });
    const late = await run(m.id, story.outageStart + 20 * MIN);
    expect(late).toMatchObject({ state: 'alert', message: 'Newest posted_at is 21m old (limit 15m)' });
    expect(late.value).toBeCloseTo(20 + 40 / 60, 5);

    let list = await alertsOf(m.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      serviceId: checkout,
      status: 'triggered',
      severity: 'high',
      source: 'dbm',
      summary: 'Freshness: public.ledger_entries on shop-primary: Newest posted_at is 21m old (limit 15m)',
    });
    expect(list[0]!.details).toContain(`/databases/monitors/${m.id}`);

    // Still late: the open alert is not paged again.
    expect((await run(m.id, story.outageStart + 25 * MIN)).state).toBe('alert');
    expect(await alertsOf(m.id)).toHaveLength(1);

    expect((await run(m.id, story.outageEnd + 5 * MIN)).state).toBe('ok');
    list = await alertsOf(m.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.status).toBe('resolved');

    const { results } = await h.api<Json>('GET', `/databases/monitors/${m.id}/results?from=${ANCHOR - 2 * HOUR}&to=${ANCHOR + HOUR}`);
    expect(results.map((r: Json) => r.state)).toEqual(['ok', 'alert', 'alert', 'ok']);
    const detail = await h.api<Json>('GET', `/databases/monitors/${m.id}`);
    // No service of its own: it pages the instance's.
    expect(detail).toMatchObject({ state: 'ok', instanceName: 'shop-primary', serviceId: null, serviceName: null, lastCheckedAt: story.outageEnd + 5 * MIN });
    expect(detail.lastChangeAt).toBe(story.outageEnd + 5 * MIN);
  });

  it('keeps the alert open through failed checks until the data is fresh again', async () => {
    const m = await create({ table: 'ledger_entries', kind: 'freshness', column: 'posted_at', name: 'Ledger lag (strict)', config: { maxAgeMinutes: 10 } });
    expect((await run(m.id, story.outageStart + 15 * MIN)).state).toBe('alert');
    down = true;
    try {
      expect(await run(m.id, story.outageStart + 20 * MIN)).toMatchObject({ state: 'error', message: 'connect ECONNREFUSED 10.42.0.11:5432' });
    } finally {
      down = false;
    }
    expect((await alertsOf(m.id))[0]!.status).toBe('triggered');
    expect((await run(m.id, story.outageEnd + 5 * MIN)).state).toBe('ok');
    expect((await alertsOf(m.id))[0]!.status).toBe('resolved');
  });
});

describe('null rate', () => {
  it('alerts when payments lose their processor reference', async () => {
    const m = await create({ table: 'payments', kind: 'null_rate', column: 'processor_ref', config: { maxNullPct: 5, windowColumn: 'created_at', windowMinutes: 30 } });
    expect(m.config).toEqual({ maxNullPct: 5, windowColumn: 'created_at', windowMinutes: 30 });
    const before = await run(m.id, story.outageStart - 10 * MIN);
    expect(before.state).toBe('ok');
    expect(before.message).toMatch(/^0\.2% of [\d,]+ rows in the last 30m have no processor_ref$/);
    const during = await run(m.id, story.outageStart + 10 * MIN);
    expect(during.state).toBe('alert');
    expect(during.value).toBeCloseTo(31, 0);
    expect(during.message).toMatch(/^31% of [\d,]+ rows in the last 30m have no processor_ref \(limit 5%\)$/);
    expect((await alertsOf(m.id))[0]).toMatchObject({ status: 'triggered', severity: 'warning' });
  });
});

describe('schema', () => {
  it('records the column checkout 2.15.0 added', async () => {
    const m = await create({ table: 'products', kind: 'schema', config: { alertOnChange: true } });
    expect(m.column).toBeNull();
    const first = await run(m.id, story.checkoutDeploy - 10 * MIN);
    expect(first.state).toBe('ok');
    expect(first.message).toMatch(/^Watching \d+ columns$/);
    expect((await h.api<Json>('GET', `/databases/monitors/${m.id}`)).columns.map((c: Json) => c.name)).not.toContain('discount_pct');

    const changed = await run(m.id, story.checkoutDeploy + 5 * MIN);
    expect(changed).toMatchObject({ state: 'changed', message: 'Added discount_pct (numeric)' });
    const events = await h.opsvorn.ctx.db.select().from(changeEvents).where(and(eq(changeEvents.source, 'dbm'), eq(changeEvents.title, 'Schema change on public.products (shop-primary)')));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'config', text: 'Added discount_pct (numeric)', tags: { source: 'dbm', instance: 'shop-primary', table: 'public.products' } });
    expect((await alertsOf(m.id))[0]).toMatchObject({ status: 'triggered', summary: 'Schema change: public.products on shop-primary: Added discount_pct (numeric)' });

    // Shows "changed" for a day without recording the change again, then settles.
    expect(await run(m.id, story.checkoutDeploy + 2 * HOUR)).toMatchObject({ state: 'changed', message: 'Added discount_pct (numeric)' });
    const settled = await run(m.id, story.checkoutDeploy + 25 * HOUR);
    expect(settled.state).toBe('ok');
    expect(settled.message).toMatch(/^\d+ columns, unchanged$/);
    expect(await h.opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.title, 'Schema change on public.products (shop-primary)'))).toHaveLength(1);
    // Someone should look at a schema change: its alert is not resolved by time passing.
    expect((await alertsOf(m.id))[0]!.status).toBe('triggered');
  });
});

describe('volume', () => {
  it('learns the normal order rate and flags the outage dip', async () => {
    const m = await create({ table: 'orders', kind: 'volume', config: { windowColumn: 'created_at', windowMinutes: 5, sensitivity: 3, estimate: true } });
    // A window counts rows exactly; the estimate flag only applies to whole tables.
    expect(m.config).toMatchObject({ estimate: false, windowColumn: 'created_at', windowMinutes: 5, sensitivity: 3 });
    const start = story.outageStart - 70 * MIN;
    for (let i = 0; i < 6; i++) expect((await run(m.id, start + i * 8 * MIN)).state).toBe('learning');
    const normal = await run(m.id, story.outageStart - 15 * MIN);
    expect(normal.state).toBe('ok');
    expect(normal.low).toBeLessThan(normal.value!);
    expect(normal.high).toBeGreaterThan(normal.value!);
    expect(normal.message).toMatch(/^[\d,]+ rows in the last 5m; expected [\d,]+–[\d,]+$/);
    const dip = await run(m.id, story.outageStart + 15 * MIN);
    expect(dip.state).toBe('alert');
    expect(dip.value!).toBeLessThan(dip.low!);
    expect(dip.message).toContain('below the expected');
  });

  it('checks fixed limits from the first run', async () => {
    const m = await create({ table: 'orders', kind: 'volume', name: 'Orders floor', config: { minRows: 5_000_000 } });
    const res = await run(m.id, ANCHOR);
    expect(res.state).toBe('alert');
    expect(res.message).toMatch(/^[\d,]+ rows, below the minimum of 5,000,000$/);
  });
});

describe('failing checks and moving alerts', () => {
  it('reports a missing table as an error without paging', async () => {
    const m = await create({ table: 'orders_archive', kind: 'volume' });
    expect(await run(m.id, ANCHOR)).toMatchObject({ state: 'error', message: 'relation "public.orders_archive" does not exist' });
    expect(await alertsOf(m.id)).toHaveLength(0);
  });

  it('moves an open alert with the service and resolves it when disabled', async () => {
    const payments = (await h.api<Json>('POST', '/services', { name: 'Payments' })).id;
    const m = await create({ table: 'ledger_entries', kind: 'freshness', column: 'posted_at', name: 'Ledger lag (moving)', config: { maxAgeMinutes: 10 } });
    await run(m.id, story.outageStart + 15 * MIN);
    expect((await alertsOf(m.id))[0]).toMatchObject({ serviceId: checkout, status: 'triggered' });

    expect(await h.api<Json>('PUT', `/databases/monitors/${m.id}`, { serviceId: payments })).toMatchObject({ serviceId: payments, state: 'no_data' });
    expect((await alertsOf(m.id))[0]!.status).toBe('resolved');
    await run(m.id, story.outageStart + 20 * MIN);
    expect((await alertsOf(m.id))[0]).toMatchObject({ serviceId: payments, status: 'triggered' });

    expect(await h.api<Json>('PUT', `/databases/monitors/${m.id}`, { enabled: false })).toMatchObject({ enabled: false, state: 'no_data' });
    expect((await alertsOf(m.id)).every((a) => a.status === 'resolved')).toBe(true);
  });

  it('changing the target starts over', async () => {
    const m = await create({ table: 'orders', kind: 'volume', name: 'Retargeted' });
    await run(m.id, ANCHOR);
    const moved = await h.api<Json>('PUT', `/databases/monitors/${m.id}`, { table: 'payments' });
    expect(moved).toMatchObject({ table: 'payments', state: 'no_data', lastValue: null, lastCheckedAt: null });
    expect((await h.api<Json>('GET', `/databases/monitors/${m.id}/results?from=${ANCHOR - HOUR}&to=${ANCHOR + HOUR}`)).results).toEqual([]);
  });

  it('the loop runs due monitors of healthy instances only', async () => {
    const m = await create({ table: 'carts', kind: 'volume', name: 'Loop check', intervalSec: 60 });
    clock = Date.now();
    expect(await monitorsDue(h.opsvorn.ctx)).toBeGreaterThan(0);
    const [row] = await h.opsvorn.ctx.db.select().from(dbmMonitors).where(eq(dbmMonitors.id, m.id));
    expect(row!.lastCheckedAt).not.toBeNull();
    expect(row!.state).toBe('learning');
  });
});
