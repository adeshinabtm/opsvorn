// The /api/v1/databases API: write-only connection strings, roles, validation, CRUD and the
// read endpoints over data collected from the simulated shop.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, auditLog, dbmInstances, dbmPlans, dbmRecommendations } from '../src/db/schema';
import { collectInstance, loadInstances } from '../src/telemetry/dbm/collect';
import { databasesOf, normalizeOptions } from '../src/telemetry/dbm/instances';
import { setDbmSourceFactory } from '../src/telemetry/dbm/source';
import { syntheticStatements, SyntheticSource } from '../src/telemetry/dbm/synthetic';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const PASSWORD = 's3cr3t-Pa55';
const CONN = `postgres://opsvorn:${PASSWORD}@pg-primary.shop.internal:5432/shop?sslmode=require`;
// Anchored at the real clock: the API reads the last hour by default.
const NOW = Date.now();

let clock = NOW;
const primary = new SyntheticSource('primary', NOW);
primary.clock = () => clock;

let h: Harness;
let viewer: string;
let responder: string;
let serviceId: string;
let id: string;

beforeAll(async () => {
  setDbmSourceFactory((t) => (t.host === 'pg-primary.shop.internal' ? primary : null));
  h = await bootIntake();
  viewer = (await h.addUser('Vera', 'viewer')).cookie;
  responder = (await h.addUser('Remy', 'responder')).cookie;
  serviceId = (await h.api<Json>('POST', '/services', { name: 'Checkout' })).id;
});

afterAll(async () => {
  setDbmSourceFactory(null);
  await h?.close();
});

describe('instances', () => {
  it('never returns or logs the connection string', async () => {
    const res = await h.apiRaw('POST', '/databases/instances', { name: 'shop-primary', connectionString: CONN, serviceId, env: 'prod', tags: { team: 'checkout' } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    id = body.id;
    expect(body).toMatchObject({ name: 'shop-primary', engine: 'postgresql', host: 'pg-primary.shop.internal', port: 5432, database: 'shop', username: 'opsvorn', status: 'pending', serviceName: 'Checkout' });
    expect(res.body).not.toContain(PASSWORD);
    expect(body).not.toHaveProperty('connectionString');
    expect(body).not.toHaveProperty('connection');

    for (const path of ['/databases/instances', `/databases/instances/${id}`, '/databases/overview']) {
      const r = await h.apiRaw('GET', path);
      expect(r.statusCode).toBe(200);
      expect(r.body).not.toContain(PASSWORD);
    }
    const [row] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
    expect(row!.connection).not.toContain(PASSWORD);

    await h.api('PUT', `/databases/instances/${id}`, { connectionString: CONN.replace('sslmode=require', 'sslmode=verify-full') });
    const logged = await h.opsvorn.ctx.db.select().from(auditLog).where(eq(auditLog.entityType, 'dbm_instance'));
    expect(logged.map((l) => l.action)).toEqual(expect.arrayContaining(['create', 'update']));
    expect(JSON.stringify(logged)).not.toContain(PASSWORD);
    expect(logged.find((l) => l.action === 'update')!.meta).toMatchObject({ connectionChanged: true, host: 'pg-primary.shop.internal' });
  });

  it('validates input', async () => {
    const post = (body: Json) => h.apiRaw('POST', '/databases/instances', body);
    expect((await post({ name: 'shop-primary', connectionString: CONN })).statusCode).toBe(409);
    expect((await post({ name: '', connectionString: CONN })).statusCode).toBe(400);
    expect((await post({ name: 'no-conn' })).statusCode).toBe(400);
    const mysql = await post({ name: 'mysql', connectionString: 'mysql://root@db:3306/app' });
    expect(mysql.statusCode).toBe(400);
    expect(mysql.json().error).toMatch(/postgres/i);
    expect((await post({ name: 'ghost-service', connectionString: CONN, serviceId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
    expect((await post({ name: 'bad-options', connectionString: CONN, options: { longRunningSec: 0 } })).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/databases/instances/not-a-uuid')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/databases/instances/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('an empty connection string on update keeps the stored one', async () => {
    const [before] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
    const updated = await h.api<Json>('PUT', `/databases/instances/${id}`, { connectionString: '', env: 'production', options: { longRunningSec: 120 } });
    expect(updated).toMatchObject({ env: 'production', options: { longRunningSec: 120, collectStatements: true } });
    const [after] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
    expect(after!.connection).toBe(before!.connection);
  });

  it('keeps all 50 configured databases through creation, updates and collection selection', async () => {
    const databases = Array.from({ length: 50 }, (_, i) => `db_${i + 1}`);
    const created = await h.api<Json>('POST', '/databases/instances', { name: 'many-databases', connectionString: CONN, options: { databases } });
    expect(created.options.databases).toEqual(databases);
    expect((await h.api<Json>('GET', `/databases/instances/${created.id}`)).options.databases).toEqual(databases);
    const changed = [...databases.slice(1), 'db_51'];
    expect((await h.api<Json>('PUT', `/databases/instances/${created.id}`, { options: { databases: changed } })).options.databases).toEqual(changed);
    const [row] = await h.opsvorn.ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, created.id));
    expect(row!.options).toMatchObject({ databases: changed });
    expect(databasesOf({ ...await primary.info(), databases: changed }, normalizeOptions(row!.options))).toEqual(changed);
    expect((await h.apiRaw('POST', '/databases/instances', { name: 'too-many-databases', connectionString: CONN, options: { databases: [...changed, 'db_52'] } })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', `/databases/instances/${created.id}`, { options: { databases: [...changed, 'db_52'] } })).statusCode).toBe(400);
    expect((await h.apiRaw('DELETE', `/databases/instances/${created.id}`)).statusCode).toBe(204);
  });

  it('tests connections', async () => {
    const ok = await h.api<Json>('POST', '/databases/instances/test', { connectionString: CONN });
    expect(ok).toMatchObject({ ok: true, error: null, info: { version: '16.4' } });
    expect(ok.checks.length).toBeGreaterThan(0);
    const stored = await h.api<Json>('POST', `/databases/instances/${id}/test`, undefined, responder);
    expect(stored.ok).toBe(true);
    const unparsable = await h.api<Json>('POST', '/databases/instances/test', { connectionString: 'mysql://db/app' });
    expect(unparsable).toMatchObject({ ok: false, latencyMs: null });
    const refused = await h.api<Json>('POST', '/databases/instances/test', { connectionString: 'postgres://nobody:pw@127.0.0.1:1/x' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/ECONNREFUSED|connect/i);
    expect(JSON.stringify(refused)).not.toContain(':pw@');
  });
});

describe('roles', () => {
  it('viewers read, responders run checks, admins manage instances', async () => {
    expect((await h.apiRaw('GET', '/databases/instances', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/databases/instances', undefined, viewer)).statusCode).toBe(200);
    expect((await h.apiRaw('GET', '/databases/overview', undefined, viewer)).statusCode).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/databases/instances', { name: 'x', connectionString: CONN }],
      ['PUT', `/databases/instances/${id}`, { name: 'x' }],
      ['DELETE', `/databases/instances/${id}`, undefined],
      ['POST', `/databases/instances/${id}/collect`, undefined],
      ['POST', '/databases/monitors', { instanceId: id, table: 'orders', kind: 'volume' }],
    ] as const) {
      expect((await h.apiRaw(method, path, body, viewer)).statusCode, `${method} ${path}`).toBe(403);
    }
    expect((await h.apiRaw('POST', '/databases/instances', { name: 'x', connectionString: CONN }, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/databases/instances/test', { connectionString: CONN }, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/databases/instances/${id}`, undefined, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', `/databases/instances/${id}/tables`, undefined, viewer)).statusCode).toBe(403);
    const tables = await h.api<Json>('GET', `/databases/instances/${id}/tables`, undefined, responder);
    expect(tables.tables.map((t: Json) => t.table)).toContain('ledger_entries');
  });
});

describe('collected data', () => {
  let signature: string;

  beforeAll(async () => {
    // Twelve minutes of minute ticks ending now, as the collection loop would have run them.
    for (let at = NOW - 12 * MIN; at <= NOW; at += MIN) {
      clock = at;
      const [item] = await loadInstances(h.opsvorn.ctx, { id });
      expect((await collectInstance(h.opsvorn.ctx, item!, ['samples', 'statements'], at)).ok).toBe(true);
    }
    clock = NOW;
    signature = syntheticStatements('primary').find((s) => s.key === 'carts')!.signature;
  });

  it('collects on demand and lists recommendations', async () => {
    const res = await h.api<Json>('POST', `/databases/instances/${id}/collect`, undefined, responder);
    expect(res).toMatchObject({ ok: true, error: null, recommendationsError: null, instance: { status: expect.stringMatching(/^(ok|degraded)$/), version: expect.stringContaining('16.4') } });
    const { recommendations } = await h.api<Json>('GET', `/databases/recommendations?instanceId=${id}`, undefined, viewer);
    const kinds = recommendations.map((r: Json) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['duplicate_index', 'unused_index']));
    expect((await h.apiRaw('GET', '/databases/recommendations?kind=nope')).statusCode).toBe(400);
  });

  it('dismisses and reopens recommendations, but not resolved ones', async () => {
    const { recommendations } = await h.api<Json>('GET', `/databases/recommendations?instanceId=${id}&kind=duplicate_index`);
    const rec = recommendations[0];
    expect(rec).toMatchObject({ status: 'open', instanceName: 'shop-primary' });
    expect((await h.apiRaw('POST', `/databases/recommendations/${rec.id}/dismiss`, undefined, viewer)).statusCode).toBe(403);
    expect(await h.api<Json>('POST', `/databases/recommendations/${rec.id}/dismiss`, undefined, responder)).toMatchObject({ status: 'dismissed' });
    const open = await h.api<Json>('GET', `/databases/recommendations?instanceId=${id}`);
    expect(open.recommendations.map((r: Json) => r.id)).not.toContain(rec.id);
    const dismissed = await h.api<Json>('GET', `/databases/recommendations?instanceId=${id}&status=dismissed`);
    expect(dismissed.recommendations.map((r: Json) => r.id)).toEqual([rec.id]);
    expect(await h.api<Json>('POST', `/databases/recommendations/${rec.id}/reopen`, undefined, responder)).toMatchObject({ status: 'open' });

    await h.opsvorn.ctx.db.update(dbmRecommendations).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(dbmRecommendations.id, rec.id));
    expect((await h.apiRaw('POST', `/databases/recommendations/${rec.id}/dismiss`)).statusCode).toBe(409);
    expect((await h.apiRaw('POST', '/databases/recommendations/00000000-0000-4000-8000-000000000000/dismiss')).statusCode).toBe(404);
  });

  it('serves query metrics, details and plans', async () => {
    const list = await h.api<Json>('GET', `/databases/queries?instanceId=${id}&sort=calls&limit=5`, undefined, viewer);
    expect(list.rows).toHaveLength(5);
    expect(list.total).toBeGreaterThan(5);
    expect(list.rows[0].calls).toBeGreaterThanOrEqual(list.rows[1].calls);
    const search = await h.api<Json>('GET', `/databases/queries?search=${encodeURIComponent('cart_items')}`);
    expect(search.rows.map((r: Json) => r.signature)).toContain(signature);

    const detail = await h.api<Json>('GET', `/databases/queries/${signature.toUpperCase()}?instanceId=${id}`);
    expect(detail.signature).toBe(signature);
    expect(detail.totals.calls).toBeGreaterThan(0);
    expect(detail.series.calls.length).toBeGreaterThan(0);
    expect(detail.instances).toEqual([expect.objectContaining({ id, name: 'shop-primary', databases: ['shop'] })]);
    expect(detail.callers).toMatchObject({ services: [], traces: [], truncated: false });
    expect(detail.plans.length).toBeGreaterThan(0);
    expect((await h.apiRaw('GET', '/databases/queries/not-hex!')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/databases/queries/0123456789abcdef')).statusCode).toBe(404);

    const [plan] = await h.opsvorn.ctx.db.select({ id: dbmPlans.id }).from(dbmPlans).where(eq(dbmPlans.signature, signature));
    const shown = await h.api<Json>('GET', `/databases/plans/${plan!.id}`, undefined, viewer);
    expect(shown).toMatchObject({ id: plan!.id, signature, instanceName: 'shop-primary' });
    expect((await h.apiRaw('GET', '/databases/plans/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await h.api<Json>('GET', '/databases/plan-changes')).changes).toEqual(expect.any(Array));
  });

  it('links APM client spans to the query they ran', async () => {
    const attrs = (o: Record<string, string>) => Object.entries(o).map(([key, v]) => ({ key, value: { stringValue: v } }));
    const nanos = (t: number) => String(BigInt(t) * 1_000_000n);
    const span = (traceId: string, spanId: string, statement: string, start: number, durationMs: number, error = false) => ({
      traceId,
      spanId,
      name: 'pg.query:SELECT shop',
      kind: 'SPAN_KIND_CLIENT',
      startTimeUnixNano: nanos(start),
      endTimeUnixNano: nanos(start + durationMs),
      attributes: attrs({ 'db.system': 'postgresql', 'db.name': 'shop', 'db.statement': statement }),
      status: error ? { code: 'STATUS_CODE_ERROR', message: 'canceling statement due to statement timeout' } : {},
    });
    const cartsSql = (session: string) => `SELECT c.id, i.product_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id WHERE c.session_id = '${session}'`;
    const body = {
      resourceSpans: [
        {
          resource: { attributes: attrs({ 'service.name': 'checkout', 'deployment.environment.name': 'prod' }) },
          scopeSpans: [
            {
              scope: { name: '@opentelemetry/instrumentation-pg' },
              spans: [
                span('a1'.repeat(16), 'b1'.repeat(8), cartsSql('sess_1f2e3d'), NOW - 5 * MIN, 12),
                span('a2'.repeat(16), 'b2'.repeat(8), cartsSql('sess_9a8b7c'), NOW - 4 * MIN, 950, true),
                span('a3'.repeat(16), 'b3'.repeat(8), 'SELECT id FROM users WHERE email = $1', NOW - 3 * MIN, 2),
              ],
            },
          ],
        },
      ],
    };
    const res = await h.send('POST', '/v1/traces', JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);

    const { callers } = await h.api<Json>('GET', `/databases/queries/${signature}`, undefined, viewer);
    expect(callers.services).toEqual([expect.objectContaining({ service: 'checkout', env: 'prod', spans: 2, errors: 1 })]);
    expect(callers.services[0].p95Ms).toBeCloseTo(950, 0);
    // Failed and slow traces first.
    expect(callers.traces.map((t: Json) => t.traceId)).toEqual(['a2'.repeat(16), 'a1'.repeat(16)]);
    expect(callers.traces[0]).toMatchObject({ spanId: 'b2'.repeat(8), error: true, service: 'checkout' });
  });

  it('serves activity and samples', async () => {
    const act = await h.api<Json>('GET', `/databases/activity?instanceId=${id}`, undefined, viewer);
    expect(act.current).not.toBeNull();
    expect(act.current.sessions.length).toBeGreaterThan(0);
    expect(act.maxConnections).toBe(200);
    const earlier = await h.api<Json>('GET', `/databases/activity?instanceId=${id}&at=${NOW - 6 * MIN}`);
    expect(earlier.current.at).toBeLessThanOrEqual(NOW - 6 * MIN);
    expect((await h.apiRaw('GET', '/databases/activity')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/databases/activity?instanceId=00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/databases/activity?instanceId=${id}&from=${NOW}&to=${NOW - MIN}`)).statusCode).toBe(400);

    const samples = await h.api<Json>('GET', `/databases/samples?instanceId=${id}&sort=duration&limit=10`);
    expect(samples.rows.length).toBeGreaterThan(0);
    expect(samples.rows[0].durationMs).toBeGreaterThanOrEqual(samples.rows.at(-1).durationMs);
    expect(JSON.stringify(samples)).not.toContain(PASSWORD);
  });

  it('reports instance metrics and the overview', async () => {
    const metrics = await h.api<Json>('GET', `/databases/instances/${id}/metrics`, undefined, viewer);
    expect(metrics).toEqual(expect.any(Object));
    const ov = await h.api<Json>('GET', '/databases/overview', undefined, viewer);
    expect(ov.totals).toMatchObject({ instances: 1, healthy: 1 });
    expect(ov.totals.openRecommendations).toBeGreaterThan(0);
    expect(ov.topQueries.length).toBeGreaterThan(0);
  });
});

describe('data monitors', () => {
  it('validates, creates, runs and deletes as a responder', async () => {
    const post = (body: Json) => h.apiRaw('POST', '/databases/monitors', { instanceId: id, ...body }, responder);
    expect((await post({ table: 'orders', kind: 'freshness' })).statusCode).toBe(400);
    expect((await post({ table: 'orders', kind: 'nope' })).statusCode).toBe(400);
    expect((await post({ table: 'orders', kind: 'volume', config: { minRows: 10, maxRows: 5 } })).statusCode).toBe(400);
    expect((await post({ table: 'orders', kind: 'volume', intervalSec: 5 })).statusCode).toBe(400);
    expect((await post({ table: 'orders', kind: 'volume', instanceId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);

    const created = await post({ table: 'orders', kind: 'freshness', column: 'created_at', config: { maxAgeMinutes: 30 } });
    expect(created.statusCode).toBe(201);
    const m = created.json();
    expect(m).toMatchObject({ name: 'Freshness of orders (created_at)', state: 'no_data', intervalSec: 300, severity: 'warning', instanceName: 'shop-primary' });

    const ran = await h.api<Json>('POST', `/databases/monitors/${m.id}/run`, undefined, responder);
    expect(ran.result.state).toBe('ok');
    expect(ran.monitor.lastCheckedAt).toBe(ran.result.ts);
    const { results } = await h.api<Json>('GET', `/databases/monitors/${m.id}/results`, undefined, viewer);
    expect(results).toHaveLength(1);
    const { monitors } = await h.api<Json>('GET', `/databases/monitors?instanceId=${id}&state=ok`, undefined, viewer);
    expect(monitors.map((x: Json) => x.id)).toEqual([m.id]);

    expect((await h.apiRaw('PUT', `/databases/monitors/${m.id}`, { config: { maxAgeMinutes: 10 } }, viewer)).statusCode).toBe(403);
    expect(await h.api<Json>('PUT', `/databases/monitors/${m.id}`, { config: { maxAgeMinutes: 10 } }, responder)).toMatchObject({ config: { maxAgeMinutes: 10 }, state: 'ok' });
    expect((await h.apiRaw('DELETE', `/databases/monitors/${m.id}`, undefined, responder)).statusCode).toBe(204);
    expect((await h.apiRaw('GET', `/databases/monitors/${m.id}`)).statusCode).toBe(404);
  });
});

describe('removing an instance', () => {
  it('pauses, refuses collection, then deletes with its monitors and resolves their alerts', async () => {
    const m = await h.api<Json>('POST', '/databases/monitors', { instanceId: id, table: 'orders', kind: 'volume', name: 'Orders ceiling', config: { maxRows: 10 } });
    expect((await h.api<Json>('POST', `/databases/monitors/${m.id}/run`)).result.state).toBe('alert');
    const [open] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, `dbm:monitor:${m.id}`));
    expect(open!.status).toBe('triggered');

    expect(await h.api<Json>('PUT', `/databases/instances/${id}`, { enabled: false })).toMatchObject({ enabled: false, status: 'paused' });
    expect((await h.apiRaw('POST', `/databases/instances/${id}/collect`)).statusCode).toBe(409);

    expect((await h.apiRaw('DELETE', `/databases/instances/${id}`)).statusCode).toBe(204);
    expect((await h.apiRaw('GET', `/databases/instances/${id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/databases/monitors/${m.id}`)).statusCode).toBe(404);
    const [after] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, open!.id));
    expect(after!.status).toBe('resolved');
    expect((await h.apiRaw('DELETE', `/databases/instances/${id}`)).statusCode).toBe(404);
  });
});
