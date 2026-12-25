import { userInfo } from 'node:os';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECRET_MASK } from '../src/shared/intake';
import { checkDatasetName, checkSql, parseQualifiedName, redactSamples, singleStatement } from '../src/telemetry/dataobs/warehouse';
import { bootIntake, type Harness, type Json } from './intake-helpers';

describe('warehouse SQL helpers', () => {
  it('parses table names like Postgres does', () => {
    expect(parseQualifiedName('Orders')).toEqual(['orders']);
    expect(parseQualifiedName(' Sales.Orders ')).toEqual(['sales', 'orders']);
    expect(parseQualifiedName('"My DB"."Sales"."Order ""Items"""')).toEqual(['My DB', 'Sales', 'Order "Items"']);
    expect(() => parseQualifiedName('a.b.c.d')).toThrow(/table, schema.table/);
    expect(() => parseQualifiedName('orders; drop table users')).toThrow(/Invalid identifier/);
    expect(() => parseQualifiedName('orders.')).toThrow(/Invalid identifier/);
    expect(() => parseQualifiedName('"open')).toThrow(/Unterminated/);
    expect(() => parseQualifiedName('""')).toThrow(/Empty/);
  });

  it('accepts exactly one statement', () => {
    expect(singleStatement('  select 1 ;; ')).toBe('select 1');
    expect(() => singleStatement('select 1; select 2')).toThrow(/Only one statement/);
    expect(() => singleStatement(' ; ')).toThrow(/empty/);
  });

  it('builds quoted check queries', () => {
    expect(checkSql({ type: 'row_count', table: 'Sales.Orders', column: '', sql: '' }).value).toBe('SELECT count(*)::float8 AS value FROM "sales"."orders"');
    expect(checkSql({ type: 'null_pct', table: 'orders', column: 'Email', sql: '' }).value).toContain('"email" IS NULL');
    expect(checkSql({ type: 'max', table: 'orders', column: '"Total"', sql: '' }).value).toBe('SELECT max("Total")::float8 AS value FROM "orders"');
    const custom = checkSql({ type: 'custom_sql', table: '', column: '', sql: 'select * from orders where amount < 0;' });
    expect(custom.value).toBe('SELECT count(*)::float8 AS value FROM (select * from orders where amount < 0) AS opsvorn_check');
    expect(custom.samples).toBe('SELECT * FROM (select * from orders where amount < 0) AS opsvorn_check LIMIT 10');
    expect(() => checkSql({ type: 'max', table: 'orders', column: 'a.b', sql: '' })).toThrow(/single column/);
    expect(() => checkSql({ type: 'nope', table: 'orders', column: '', sql: '' })).toThrow(/Unknown check type/);
  });

  it('maps check tables to OpenLineage dataset names', () => {
    expect(checkDatasetName({ database: 'analytics' }, 'orders')).toBe('analytics.public.orders');
    expect(checkDatasetName({ database: 'analytics' }, 'Sales.Orders')).toBe('analytics.sales.orders');
    expect(checkDatasetName({ database: 'analytics' }, 'other.sales.orders')).toBe('other.sales.orders');
    expect(checkDatasetName({ database: 'analytics' }, 'bad name')).toBeNull();
  });

  it('redacts sample rows', () => {
    const [row] = redactSamples([
      { id: 1, email: 'jane.doe@example.com', note: 'card 4111 1111 1111 1234', password: 'hunter2', at: new Date('2026-01-01T00:00:00Z'), meta: { a: 1 }, gone: null, long: 'x'.repeat(300) },
    ]);
    expect(row).toMatchObject({ id: '1', email: 'j***@example.com', note: 'card ****1234', password: '[redacted]', at: '2026-01-01T00:00:00.000Z', meta: '{"a":1}', gone: 'NULL' });
    expect(row!.long).toHaveLength(200);
    expect(redactSamples(Array.from({ length: 50 }, (_, i) => ({ i })))).toHaveLength(10);
  });
});

// A real PostgreSQL server plays the warehouse: the one in OPSVORN_DBM_PG_URL, otherwise a local one
// (Unix socket in /tmp). Skipped when there is none.
const WH = `opsvorn_dataobs_wh_${process.pid}`;
const SERVER = new URL(process.env.OPSVORN_DBM_PG_URL ?? 'postgres:///postgres?host=/tmp');
const host = SERVER.searchParams.get('host') ?? SERVER.hostname;
const port = Number(SERVER.port || 5432);
const user = SERVER.username || userInfo().username;

async function onServer(statement: string): Promise<boolean> {
  const c = new pg.Client({ host, port, user, password: SERVER.password, database: 'postgres' });
  try {
    await c.connect();
    await c.query(statement);
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}
const pgAvailable = await onServer(`CREATE DATABASE ${WH}`);

describe.skipIf(!pgAvailable)('warehouse connections and checks (real PostgreSQL)', () => {
  let h: Harness;
  let wh: pg.Client;
  let connId = '';
  const connBody = (over: Json = {}) => ({
    name: 'Local warehouse',
    host,
    port,
    database: WH,
    user,
    password: 's3cret',
    ssl: 'disable',
    namespace: 'postgres://warehouse.local:5432',
    schemas: ['sales', 'public'],
    snapshotEveryMinutes: 0,
    ...over,
  });
  const checkBody = (over: Json) => ({ connectionId: connId, everyMinutes: 60, ...over });

  beforeAll(async () => {
    wh = new pg.Client({ host, port, user, password: SERVER.password, database: WH });
    await wh.connect();
    await wh.query(`
      CREATE SCHEMA sales;
      CREATE SEQUENCE sales.order_seq;
      CREATE TABLE sales.orders (id int PRIMARY KEY, customer_email text, amount numeric, status text, created_at timestamptz);
      INSERT INTO sales.orders
        SELECT g, CASE WHEN g % 10 = 0 THEN NULL ELSE 'user' || g || '@example.com' END, g * 1.5, CASE WHEN g % 3 = 0 THEN 'shipped' ELSE 'placed' END, now() - make_interval(mins => g)
        FROM generate_series(1, 50) g;
      INSERT INTO sales.orders VALUES (51, 'bad.buyer@example.com', -20, 'refunded', now() - interval '2 hours'), (52, NULL, -5, 'refunded', now() - interval '3 hours');
      CREATE TABLE public.customers (id int PRIMARY KEY, name text);
    `);
    h = await bootIntake();
  });

  afterAll(async () => {
    await h?.close();
    await wh?.end().catch(() => undefined);
    await onServer(`DROP DATABASE IF EXISTS ${WH} WITH (FORCE)`);
  });

  it('stores connections with a sealed password and tests them', async () => {
    const created = await h.apiRaw('POST', '/data/connections', connBody());
    expect(created.statusCode).toBe(201);
    const conn = created.json().connection as Json;
    connId = conn.id;
    expect(conn).toMatchObject({ name: 'Local warehouse', host, database: WH, hasPassword: true, status: 'untested', checkCount: 0 });
    expect(JSON.stringify(created.json())).not.toContain('s3cret');

    const test = await h.api<Json>('POST', `/data/connections/${connId}/test`);
    expect(test).toMatchObject({ ok: true, error: null, connection: { status: 'ok' } });
    expect(test.version).toMatch(/PostgreSQL/);
    expect(test.tables).toBeGreaterThanOrEqual(2);

    // The mask keeps the stored password; an empty one clears it.
    const kept = await h.api<Json>('PUT', `/data/connections/${connId}`, connBody({ password: SECRET_MASK }));
    expect(kept.connection.hasPassword).toBe(true);
    const cleared = await h.api<Json>('PUT', `/data/connections/${connId}`, connBody({ password: '' }));
    expect(cleared.connection.hasPassword).toBe(false);

    const bad = await h.api<Json>('POST', '/data/connections/test', connBody({ port: 1 }));
    expect(bad.ok).toBe(false);
    expect(bad.error).toBeTruthy();
  });

  it('runs every check type against the warehouse', async () => {
    const run = async (body: Json) => {
      const { check } = await h.api<{ check: Json }>('POST', '/data/checks', checkBody(body));
      return (await h.api<{ check: Json; result: Json }>('POST', `/data/checks/${check.id}/run`)).result;
    };
    expect(await run({ name: 'Orders exist', type: 'row_count', table: 'sales.orders', op: '>=', threshold: 10 })).toMatchObject({ status: 'pass', value: 52 });
    expect(await run({ name: 'Orders fresh', type: 'freshness', table: 'sales.orders', column: 'created_at', threshold: 3600 })).toMatchObject({ status: 'pass' });
    const stale = await run({ name: 'Orders very fresh', type: 'freshness', table: 'sales.orders', column: 'created_at', threshold: 5 });
    expect(stale.status).toBe('fail');
    expect(stale.message).toMatch(/^Last row .* old \(expected <= /);
    expect(await run({ name: 'Order states', type: 'distinct_count', table: 'sales.orders', column: 'status', op: '>=', threshold: 3 })).toMatchObject({ status: 'pass', value: 3 });
    expect(await run({ name: 'Largest order', type: 'max', table: 'sales.orders', column: 'amount', threshold: 1000 })).toMatchObject({ status: 'pass', value: 75 });
    expect(await run({ name: 'Smallest order', type: 'min', table: 'sales.orders', column: 'amount', op: '>=', threshold: 0 })).toMatchObject({ status: 'fail', value: -20 });

    const custom = await run({ name: 'No negative amounts', type: 'custom_sql', sql: 'select id, customer_email, amount from sales.orders where amount < 0 order by id;', op: '<=', threshold: 0 });
    expect(custom).toMatchObject({ status: 'fail', value: 2, violations: 2, message: '2 violating rows (expected <= 0)' });
    expect(custom.samples).toEqual([
      { id: '51', customer_email: 'b***@example.com', amount: '-20' },
      { id: '52', customer_email: 'NULL', amount: '-5' },
    ]);

    const missing = await run({ name: 'Missing table', type: 'row_count', table: 'sales.nope', threshold: 1 });
    expect(missing.status).toBe('error');
    expect(missing.message).toMatch(/does not exist/);

    const { checks } = await h.api<{ checks: Json[] }>('GET', `/data/checks?connectionId=${connId}`);
    expect(checks).toHaveLength(8);
    const conn = await h.api<Json>('GET', `/data/connections/${connId}`);
    expect(conn.connection.checkCount).toBe(8);
  });

  it('runs every query read-only and rejects several statements', async () => {
    const preview = await h.api<Json>('POST', '/data/checks/preview', checkBody({ name: 'Writes', type: 'custom_sql', sql: "select nextval('sales.order_seq')", threshold: 0 }));
    expect(preview.status).toBe('error');
    expect(preview.message).toMatch(/read-only transaction/);
    const seq = await wh.query<{ is_called: boolean }>('SELECT is_called FROM sales.order_seq');
    expect(seq.rows[0]!.is_called).toBe(false);

    const multi = await h.apiRaw('POST', '/data/checks', checkBody({ name: 'Two', type: 'custom_sql', sql: 'select 1; drop table sales.orders', threshold: 0 }));
    expect(multi.statusCode).toBe(400);
    expect(multi.json().error).toMatch(/Only one statement/);
    const badTable = await h.apiRaw('POST', '/data/checks', checkBody({ name: 'Bad', type: 'row_count', table: 'orders; drop table x', threshold: 0 }));
    expect(badTable.statusCode).toBe(400);

    // A preview reports the query and records nothing.
    const dry = await h.api<Json>('POST', '/data/checks/preview', checkBody({ name: 'Dry run', type: 'row_count', table: 'sales.orders', threshold: 1 }));
    expect(dry).toMatchObject({ status: 'pass', value: 52, sql: 'SELECT count(*)::float8 AS value FROM "sales"."orders"' });
    const { checks } = await h.api<{ checks: Json[] }>('GET', `/data/checks?connectionId=${connId}`);
    expect(checks.some((c) => c.name === 'Dry run' || c.name === 'Writes')).toBe(false);
  });

  it('pages on failing checks, resolves when they pass and links them to datasets', async () => {
    const service = await h.api<{ id: string }>('POST', '/services', { name: 'Warehouse' });
    const { check } = await h.api<{ check: Json }>(
      'POST',
      '/data/checks',
      checkBody({ name: 'Email null rate', type: 'null_pct', table: 'sales.orders', column: 'customer_email', threshold: 1, severity: 'high', serviceId: service.id }),
    );
    expect(check).toMatchObject({ op: '<=', datasetId: expect.any(String), lastStatus: null });

    const first = await h.api<{ check: Json; result: Json }>('POST', `/data/checks/${check.id}/run`);
    expect(first.result).toMatchObject({ status: 'fail', message: 'Null percentage 11.5% (expected <= 1.0%)' });
    expect(first.check).toMatchObject({ lastStatus: 'fail' });
    let issues = (await h.api<{ issues: Json[] }>('GET', `/data/issues?checkId=${check.id}`)).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ type: 'check_null_pct', entityKind: 'check', severity: 'high', summary: 'Data check failed: Email null rate – Null percentage 11.5% (expected <= 1.0%)' });
    expect(issues[0]!.alertId).toBeTruthy();
    const alerts = (await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}`)).items;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: issues[0]!.alertId, status: 'triggered', severity: 'high' });

    await h.api('POST', `/data/checks/${check.id}/run`);
    expect((await h.api<{ issues: Json[] }>('GET', `/data/issues?checkId=${check.id}`)).issues).toHaveLength(1);

    const ds = await h.api<Json>('GET', `/data/datasets/${check.datasetId}`);
    expect(ds.dataset).toMatchObject({ namespace: 'postgres://warehouse.local:5432', name: `${WH}.sales.orders` });
    expect(ds.checks.map((c: Json) => c.name)).toContain('Email null rate');

    await wh.query(`UPDATE sales.orders SET customer_email = 'fixed@example.com' WHERE customer_email IS NULL`);
    const fixed = await h.api<{ result: Json }>('POST', `/data/checks/${check.id}/run`);
    expect(fixed.result).toMatchObject({ status: 'pass', value: 0 });
    issues = (await h.api<{ issues: Json[] }>('GET', `/data/issues?checkId=${check.id}&status=all`)).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ status: 'resolved' });
    expect((await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}&status=resolved`)).items).toHaveLength(1);

    const detail = await h.api<Json>('GET', `/data/checks/${check.id}`);
    expect(detail.results.map((r: Json) => r.status)).toEqual(['pass', 'fail', 'fail']);
  });

  it('pages only after three consecutive errors', async () => {
    const { check } = await h.api<{ check: Json }>('POST', '/data/checks', checkBody({ name: 'Gone table', type: 'row_count', table: 'sales.gone', threshold: 1 }));
    const issuesOf = async () => (await h.api<{ issues: Json[] }>('GET', `/data/issues?checkId=${check.id}`)).issues;
    await h.api('POST', `/data/checks/${check.id}/run`);
    await h.api('POST', `/data/checks/${check.id}/run`);
    expect(await issuesOf()).toHaveLength(0);
    await h.api('POST', `/data/checks/${check.id}/run`);
    const issues = await issuesOf();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ type: 'check_error', severity: 'warning', summary: 'Data check cannot run: Gone table' });
    expect(issues[0]!.details).toMatch(/does not exist/);

    expect((await h.apiRaw('DELETE', `/data/checks/${check.id}`)).statusCode).toBe(204);
    expect(await issuesOf()).toHaveLength(0);
  });

  it('snapshots schemas and detects breaking changes', async () => {
    const first = await h.api<Json>('POST', `/data/connections/${connId}/snapshot`);
    expect(first).toMatchObject({ error: null, changes: 0, connection: { status: 'ok' } });
    expect(first.tables).toBeGreaterThanOrEqual(2);
    const { datasets } = await h.api<{ datasets: Json[] }>('GET', `/data/datasets?q=${WH}`);
    const names = datasets.map((d) => d.name);
    expect(names).toEqual(expect.arrayContaining([`${WH}.sales.orders`, `${WH}.public.customers`]));
    const orders = datasets.find((d) => d.name === `${WH}.sales.orders`)!;

    const { monitor } = await h.api<{ monitor: Json }>('POST', '/data/monitors', {
      name: 'Warehouse schema',
      type: 'schema_change',
      target: { kind: 'dataset', pattern: `postgres://warehouse.local:5432/${WH}.*` },
      config: {},
      severity: 'high',
    });
    expect(monitor.state).toBe('ok');

    await wh.query('ALTER TABLE sales.orders DROP COLUMN status, ADD COLUMN currency text');
    const second = await h.api<Json>('POST', `/data/connections/${connId}/snapshot`);
    expect(second.changes).toBe(1);

    const detail = await h.api<Json>('GET', `/data/datasets/${orders.id}`);
    expect(detail.fields.map((f: Json) => f.name)).toEqual(['id', 'customer_email', 'amount', 'created_at', 'currency']);
    expect(detail.schemaHistory[0]).toMatchObject({ breaking: true, source: 'warehouse', removed: [{ name: 'status' }], added: [{ name: 'currency' }] });
    const issues = (await h.api<{ issues: Json[] }>('GET', `/data/issues?monitorId=${monitor.id}`)).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ type: 'schema_change', severity: 'high', summary: 'Breaking schema change on sales.orders' });
    expect(issues[0]!.details).toMatch(/status/);
  });

  it('deletes a connection with its checks', async () => {
    expect((await h.apiRaw('DELETE', `/data/connections/${connId}`)).statusCode).toBe(204);
    expect((await h.api<{ checks: Json[] }>('GET', `/data/checks?connectionId=${connId}`)).checks).toHaveLength(0);
    expect((await h.api<{ issues: Json[] }>('GET', '/data/issues')).issues.filter((i) => i.entityKind === 'check')).toHaveLength(0);
  });
});
