// Database Monitoring against a real PostgreSQL server. Skipped unless OPSVORN_DBM_PG_URL points at a
// server where that user may create databases and roles, e.g.
//   OPSVORN_DBM_PG_URL='postgres:///postgres?host=/tmp' pnpm exec vitest run test/dbm-pg.test.ts
// It creates a scratch database and a monitoring role from the documented setup steps, then reads
// the server through the PostgreSQL source, the API and data monitors, and drops both again.
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbmSetupSteps, parsePlan, querySignature, waitGroupOf, type DbmServerInfo } from '../src/shared/dbm';
import { testConnection } from '../src/telemetry/dbm/instances';
import { createDbmSource, type DbmSource } from '../src/telemetry/dbm/source';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { startRunner } from './runner-helpers';

const ADMIN = process.env.OPSVORN_DBM_PG_URL;
const DB = `opsvorn_dbm_target_${process.pid}`;
const ROLE = `opsvorn_dbm_test_${process.pid}`;

function urlWith(base: string, database: string, params: Record<string, string> = {}): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

/** Where that server listens: a host name, or the folder of its socket. */
const server = () => {
  const url = new URL(ADMIN!);
  return { host: url.searchParams.get('host') ?? url.hostname, port: Number(url.port || 5432) };
};

/** The monitoring role's connection string (user and password as parameters so socket URLs work too). */
const roleUrl = () => urlWith(ADMIN!, DB, { user: ROLE, password: 'role-secret-pw' });

async function client(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!ADMIN)('Database Monitoring on a real PostgreSQL server', () => {
  let admin: pg.Client;
  let target: pg.Client;
  let source: DbmSource;
  let info: DbmServerInfo;
  let h: Harness;

  beforeAll(async () => {
    admin = await client(ADMIN!);
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    target = await client(urlWith(ADMIN!, DB));
    await target.query(`
      CREATE TABLE orders (id bigserial PRIMARY KEY, status text NOT NULL, note text, created_at timestamptz NOT NULL);
      INSERT INTO orders (status, note, created_at)
        SELECT CASE WHEN i % 10 = 0 THEN 'failed' ELSE 'paid' END, CASE WHEN i % 4 = 0 THEN NULL ELSE 'gift' END, now() - make_interval(mins => i)
          FROM generate_series(1, 2000) i;
      CREATE TABLE audit_events (id bigserial PRIMARY KEY, kind text, at timestamptz NOT NULL DEFAULT now() - interval '3 hours');
      INSERT INTO audit_events (kind) SELECT 'login' FROM generate_series(1, 50);
      ANALYZE;`);
    // The documented setup, as written in the UI and docs (with this run's role name).
    for (const step of dbmSetupSteps(ROLE)) {
      if (step.language !== 'sql') continue;
      await target.query(step.code.replace(/'choose-a-strong-password'/, `'role-secret-pw'`).replace('public.orders, public.payments', 'public.orders, public.audit_events'));
    }
    h = await bootIntake();
    const res = await testConnection(h!.opsvorn.ctx, roleUrl(), { name: 'scratch' });
    expect(res.error).toBeNull();
    info = res.info!;
    source = createDbmSource({ instanceId: 'pg-test', name: 'scratch', connectionString: roleUrl(), host: 'localhost', port: 5432, database: DB, username: ROLE });
  }, 60_000);

  afterAll(async () => {
    await source?.close();
    await h?.close();
    await target?.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
      await admin.end();
    }
  });

  it('reads server info as the monitoring role and reports setup checks', async () => {
    expect(info.database).toBe(DB);
    expect(info.user).toBe(ROLE);
    expect(info.versionNum).toBeGreaterThanOrEqual(120000);
    expect(info.monitorRole).toBe(true);
    expect(info.explainFunction).toBe(true);
    expect(info.extensions).toContain('pg_stat_statements');
    const res = await testConnection(h!.opsvorn.ctx, roleUrl());
    expect(res.ok).toBe(true);
    const keys = res.checks.map((c) => c.key);
    expect(keys).toContain('statements');
    const statements = res.checks.find((c) => c.key === 'statements')!;
    expect(statements.ok).toBe(info.statementsEnabled);
    if (!info.statementsEnabled) expect(statements.fix).toMatch(/shared_preload_libraries/);
  });

  it('reports a wrong password as a failed connection with a hint', async () => {
    const res = await testConnection(h!.opsvorn.ctx, urlWith(ADMIN!, DB, { user: 'no_such_role_opsvorn', password: 'x' }));
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it('reads tables, columns, freshness, counts and null counts', async () => {
    const tables = await source.listTables(DB);
    const orders = tables.find((t) => t.table === 'orders')!;
    expect(orders.schema).toBe('public');
    expect(orders.rows).toBe(2000);
    expect(orders.columns.map((c) => c.name)).toEqual(['id', 'status', 'note', 'created_at']);
    expect(await source.columns(DB, 'public', 'orders')).toContainEqual({ name: 'note', type: 'text', nullable: true });
    const newest = await source.newest(DB, 'public', 'orders', 'created_at');
    expect(Date.now() - newest!).toBeGreaterThan(50_000);
    expect(Date.now() - newest!).toBeLessThan(5 * 60_000);
    expect(await source.rowCount(DB, 'public', 'orders', {})).toBe(2000);
    expect(await source.rowCount(DB, 'public', 'orders', { estimate: true })).toBe(2000);
    expect(await source.rowCount(DB, 'public', 'orders', { windowColumn: 'created_at', windowMinutes: 100 })).toBe(99);
    expect(await source.nullCount(DB, 'public', 'orders', 'note', {})).toEqual({ total: 2000, nulls: 500 });
    await expect(source.rowCount(DB, 'public', 'missing_table', {})).rejects.toThrow(/does not exist/);
  });

  it('explains a statement through the helper without running it', async () => {
    const raw = await source.explain(`SELECT * FROM orders WHERE status = 'failed' ORDER BY created_at DESC LIMIT 10`, DB, info);
    const plan = parsePlan(raw);
    expect(plan?.type).toBe('Limit');
    await expect(source.explain(`SELECT 1; DROP TABLE orders`, DB, info)).rejects.toThrow();
    expect((await source.rowCount(DB, 'public', 'orders', {})) > 0).toBe(true);
  });

  it('samples sessions with wait events and who blocks whom', async () => {
    const holder = await client(urlWith(ADMIN!, DB));
    const waiter = await client(urlWith(ADMIN!, DB));
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE');
      const holderPid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      const waiterPid = (await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      const blocked = waiter.query('SELECT count(*) FROM audit_events');
      await sleep(400);
      const act = await source.activity(info);
      expect(act.connections).toBeGreaterThanOrEqual(2);
      const w = act.sessions.find((s) => s.pid === waiterPid)!;
      expect(w.state).toBe('active');
      expect(w.blockedBy).toEqual([holderPid]);
      expect(waitGroupOf(w.state, w.waitEventType)).toBe('Lock');
      expect(w.query).toContain('audit_events');
      const hs = act.sessions.find((s) => s.pid === holderPid)!;
      expect(hs.state).toBe('idle in transaction');
      expect(hs.xactStart).not.toBeNull();
      await holder.query('ROLLBACK');
      await blocked;
    } finally {
      await holder.end();
      await waiter.end();
    }
  });

  it('reads statement counters when pg_stat_statements is loaded', async () => {
    if (!info.statementsEnabled) {
      await expect(source.statements(info)).rejects.toThrow();
      return;
    }
    await target.query(`SELECT count(*) FROM orders WHERE status = 'failed'`);
    const list = await source.statements(info);
    const ours = list.find((s) => s.database === DB && /FROM orders WHERE status = \$1/.test(s.query));
    expect(ours).toBeTruthy();
    expect(ours!.calls).toBeGreaterThanOrEqual(1);
    expect(querySignature(ours!.query)).toBe(querySignature(`SELECT count(*) FROM orders WHERE status = 'failed'`));
    expect((await source.databaseStats()).some((d) => d.database === DB)).toBe(true);
    expect((await source.indexes(DB)).some((i) => i.table === 'orders' && i.primary)).toBe(true);
    expect((await source.tables(DB)).find((t) => t.table === 'orders')?.liveTup).toBeGreaterThan(0);
    expect((await source.replication()).isReplica).toBe(false);
  });

  it('collects through the API and runs data monitors against the database', async () => {
    const created = await h.api('POST', '/databases/instances', { name: 'scratch-pg', connectionString: roleUrl(), env: 'test' });
    expect(JSON.stringify(created)).not.toContain('role-secret-pw');
    const first = await h.api<Json>('POST', `/databases/instances/${created.id}/collect`);
    expect(first.error ?? null).toBe(info.statementsEnabled ? null : first.error);
    expect(first.ok).toBe(true);
    expect(first.instance.status).toMatch(/ok|degraded/);
    for (let i = 0; i < 5; i++) await target.query(`SELECT * FROM orders WHERE id = ${i + 1}`);
    await sleep(1100);
    expect((await h.api<Json>('POST', `/databases/instances/${created.id}/collect`)).ok).toBe(true);
    if (info.statementsEnabled) {
      const list = await h.api<Json>('GET', `/databases/queries?instanceId=${created.id}&search=orders`);
      const row = list.rows.find((q: Json) => /FROM orders WHERE id = \$1/.test(q.query));
      expect(row?.calls).toBeGreaterThanOrEqual(5);
      const detail = await h.api<Json>('GET', `/databases/queries/${row.signature}`);
      expect(detail.totals.calls).toBe(row.calls);
      expect(detail.instances[0].name).toBe('scratch-pg');
    }
    const act = await h.api<Json>('GET', `/databases/activity?instanceId=${created.id}`);
    expect(act.current.at).toBeGreaterThan(Date.now() - 60_000);
    const tables = await h.api<Json>('GET', `/databases/instances/${created.id}/tables`);
    expect(tables.tables.map((t: Json) => t.table).sort()).toEqual(['audit_events', 'orders']);

    const fresh = await h.api<Json>('POST', '/databases/monitors', { instanceId: created.id, table: 'orders', kind: 'freshness', column: 'created_at', config: { maxAgeMinutes: 30 } });
    expect((await h.api<Json>('POST', `/databases/monitors/${fresh.id}/run`)).monitor.state).toBe('ok');
    const stale = await h.api<Json>('POST', '/databases/monitors', { instanceId: created.id, table: 'audit_events', kind: 'freshness', column: 'at', config: { maxAgeMinutes: 60 } });
    const staleRun = await h.api<Json>('POST', `/databases/monitors/${stale.id}/run`);
    expect(staleRun.monitor.state).toBe('alert');
    expect(staleRun.result.value).toBeGreaterThan(170);
    const nulls = await h.api<Json>('POST', '/databases/monitors', { instanceId: created.id, table: 'orders', kind: 'null_rate', column: 'note', config: { maxNullPct: 30 } });
    const nullRun = await h.api<Json>('POST', `/databases/monitors/${nulls.id}/run`);
    expect(nullRun.result.value).toBeCloseTo(25, 5);
    expect(nullRun.monitor.state).toBe('ok');
    const schema = await h.api<Json>('POST', '/databases/monitors', { instanceId: created.id, table: 'orders', kind: 'schema' });
    expect((await h.api<Json>('POST', `/databases/monitors/${schema.id}/run`)).monitor.columns).toHaveLength(4);
    await target.query('ALTER TABLE orders ADD COLUMN coupon text');
    const changed = await h.api<Json>('POST', `/databases/monitors/${schema.id}/run`);
    expect(changed.monitor.state).toBe('changed');
    expect(changed.result.message).toMatch(/coupon/);
    const missing = await h.api<Json>('POST', '/databases/monitors', { instanceId: created.id, table: 'nope', kind: 'volume' });
    const missingRun = await h.api<Json>('POST', `/databases/monitors/${missing.id}/run`);
    expect(missingRun.monitor.state).toBe('error');

    expect((await h.apiRaw('DELETE', `/databases/instances/${created.id}`)).statusCode).toBe(204);
  });

  it('reads databases and warehouses through a private location', async () => {
    // The role may hold five connections, and this reader has kept three open.
    await source.close();
    h.opsvorn.ctx.isLeader = () => true;
    const { token } = await h.api<Json>('POST', '/locations', { id: 'dc', name: 'Data center', region: '' });
    const url = await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    const runner = await startRunner(url, token);
    try {
      expect(await h.api<Json>('POST', '/databases/instances/test', { connectionString: roleUrl(), locationId: 'dc' })).toMatchObject({ ok: true });

      const db = await h.api<Json>('POST', '/databases/instances', { name: 'remote-pg', connectionString: roleUrl(), locationId: 'dc' });
      expect(db.locationId).toBe('dc');
      expect(await h.api<Json>('POST', `/databases/instances/${db.id}/collect`)).toMatchObject({ ok: true });
      expect((await h.api<Json>('GET', `/databases/instances/${db.id}/tables`)).tables.map((t: Json) => t.name ?? t.table)).toContain('orders');
      const fresh = await h.api<Json>('POST', '/databases/monitors', { instanceId: db.id, table: 'orders', kind: 'freshness', column: 'created_at', config: { maxAgeMinutes: 30 } });
      expect((await h.api<Json>('POST', `/databases/monitors/${fresh.id}/run`)).monitor.state).toBe('ok');

      const warehouse = { name: 'remote-warehouse', ...server(), database: DB, user: ROLE, password: 'role-secret-pw', locationId: 'dc' };
      expect(await h.api<Json>('POST', '/data/connections/test', warehouse)).toMatchObject({ ok: true });
      const { connection } = await h.api<Json>('POST', '/data/connections', warehouse);
      expect(connection.locationId).toBe('dc');
      expect(await h.api<Json>('POST', `/data/connections/${connection.id}/snapshot`)).toMatchObject({ connection: { locationId: 'dc', lastError: null } });

      // Offline is said as such, and nothing about the database itself is claimed.
      await runner.stop();
      await h.opsvorn.ctx.db.execute(sql`update locations set last_seen_at = now() - interval '2 hours' where id = 'dc'`);
      expect(await h.api<Json>('POST', `/databases/instances/${db.id}/collect`)).toMatchObject({ ok: false, error: '“Data center” is offline: its runner last connected 2 hours ago.' });
    } finally {
      await runner.stop();
    }
  }, 60_000);
});
