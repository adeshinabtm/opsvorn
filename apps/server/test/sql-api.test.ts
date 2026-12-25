// Data explorer HTTP API end to end: queries (sync, jobs, cancel), validate/explain/schema, saved
// queries and sharing, history and audit, CSV reference tables and views, scheduled reports
// delivered to a local webhook fake, SQL monitors paging through the real alert engine, the
// dashboard widget runner and role checks.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, auditLog, logs } from '../src/db/schema';
import { runWidgetData, type RunnableWidget } from '../src/dashboards/widget-data';
import { bootApm, type Session } from './apm-fixtures';

const MIN = 60_000;

let s: Session;
let serviceId: string;
let channelId: string;
let responder: { id: string; cookie: string };
let responder2: { id: string; cookie: string };
let viewer: { id: string; cookie: string };
let admin: { id: string; cookie: string };
const hooks: Array<Record<string, unknown>> = [];
let hookServer: http.Server;

const as = (u: { cookie: string } | undefined) => (u ? { cookie: u.cookie } : {});
const run = (sql: string, extra: Record<string, unknown> = {}, user?: { cookie: string }) => s.call('POST', '/explorer/query', { body: { sql, ...extra }, ...as(user) });

async function seedLogs(n: number, at = Date.now()) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const svc = i % 2 ? 'checkout' : 'payments';
    rows.push({
      ts: new Date(at - (i + 1) * 30_000),
      status: svc === 'checkout' ? (i % 5 === 1 ? 'info' : 'error') : i % 20 === 0 ? 'error' : 'info',
      service: svc,
      host: `web-${i % 3}`,
      message: `request ${i}`,
      attributes: { customer_id: `c${i % 3}`, 'http.status_code': i % 4 === 1 ? 500 : 200 },
      tags: {},
    });
  }
  await s.opsvorn.ctx.db.insert(logs).values(rows);
}

async function openAlerts(monitorId: string) {
  return s.opsvorn.ctx.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.source, 'sql_monitor'), like(alerts.dedupKey, `sql:${monitorId}:%`)));
}

beforeAll(async () => {
  s = await bootApm();
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
  serviceId = (await s.ok('POST', '/services', { body: { name: 'checkout' } })).id;
  channelId = (await s.ok('POST', '/channels', { body: { name: 'Reports', type: 'webhook', config: { url: hookUrl } } })).id;
  responder = await s.addUser('Rita', 'responder');
  responder2 = await s.addUser('Remy', 'responder');
  viewer = await s.addUser('Vic', 'viewer');
  admin = await s.addUser('Ada', 'admin');
  // checkout: 16 of 20 are errors; payments: 2 of 20
  await seedLogs(40);
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => hookServer?.close(() => resolve()));
  await s?.opsvorn.close();
});

describe('running queries', () => {
  it('answers with columns, rows and stats', async () => {
    const res = await run(`SELECT service, count(*) AS n, count_if(status = 'error') AS errors FROM logs GROUP BY service ORDER BY service`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.columns).toEqual([
      { name: 'service', type: 'text' },
      { name: 'n', type: 'number' },
      { name: 'errors', type: 'number' },
    ]);
    expect(body.rows).toEqual([
      ['checkout', 20, 16],
      ['payments', 20, 2],
    ]);
    expect(body.stats).toMatchObject({ rowCount: 2, truncated: false, tables: ['logs'] });
    expect(body.stats.timeRanges[0]).toMatchObject({ table: 'logs', source: 'default' });
  });

  it('uses the time picker range, {{params}} and the row limit', async () => {
    const now = Date.now();
    const res = await run(`SELECT message FROM logs WHERE service = {{svc}} ORDER BY ts DESC`, { params: { svc: 'checkout' }, from: now - 5 * MIN, to: now, limit: 3 });
    const body = res.json();
    expect(res.statusCode, res.body).toBe(200);
    expect(body.rows).toEqual([['request 1'], ['request 3'], ['request 5']]);
    expect(body.stats).toMatchObject({ truncated: true, limit: 3 });
    expect(body.stats.timeRanges[0]).toMatchObject({ source: 'picker' });
  });

  it('reports errors with a code and the position in the query', async () => {
    const res = await run('SELECT servce FROM logs');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'invalid', position: { offset: 7, line: 1, column: 8 } });
    expect(res.json().error).toMatch(/servce/);
    for (const sql of ['DELETE FROM logs', 'SELECT 1; DROP TABLE logs', "SELECT pg_sleep(1) AS a", 'SELECT * FROM pg_catalog.pg_tables']) {
      const r = await run(sql);
      expect(r.statusCode, sql).toBe(400);
      expect(r.json().code, sql).toBe('invalid');
    }
    const missing = await run('SELECT {{who}} AS a');
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/Missing value for \{\{who\}\}/);
    expect((await run('')).statusCode).toBe(400);
  });

  it('answers 202 with a job the editor polls, private to its user', async () => {
    const res = await run('SELECT count(*) AS n FROM logs', { waitMs: 0 });
    expect(res.statusCode, res.body).toBe(202);
    const job = res.json();
    expect(job).toMatchObject({ status: 'running' });
    let view = job;
    for (let i = 0; i < 100 && view.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view = await s.ok('GET', `/explorer/jobs/${job.id}`);
    }
    expect(view.status).toBe('done');
    expect(view.result.rows).toEqual([[40]]);
    expect((await s.call('GET', `/explorer/jobs/${job.id}`, as(viewer))).statusCode).toBe(404);
  });

  it('cancels a job', async () => {
    const res = await run('SELECT count(*) AS n FROM logs', { waitMs: 0 });
    expect(res.statusCode).toBe(202);
    const cancelled = await s.ok('DELETE', `/explorer/jobs/${res.json().id}`);
    expect(['cancelled', 'done']).toContain(cancelled.status);
    expect((await s.call('DELETE', '/explorer/jobs/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('validates without running', async () => {
    const ok = await s.ok('POST', '/explorer/validate', { body: { sql: 'SELECT service, count(*) AS n FROM logs WHERE service = {{svc}} GROUP BY service', params: { svc: 'checkout' } } });
    expect(ok).toMatchObject({
      ok: true,
      columns: [
        { name: 'service', type: 'text' },
        { name: 'n', type: 'number' },
      ],
      params: ['svc'],
      tables: ['logs'],
    });
    expect(ok.warnings.join(' ')).toMatch(/No time range/);
    const bad = await s.ok('POST', '/explorer/validate', { body: { sql: 'SELECT count(* FROM logs' } });
    expect(bad).toMatchObject({ ok: false, code: 'invalid', params: [] });
    expect(bad.position.offset).toBeGreaterThan(0);
  });

  it('explains: the plan and SQL for admins, the cost for everyone', async () => {
    const sql = `SELECT service, count(*) AS n FROM logs WHERE message LIKE '%request%' GROUP BY service`;
    const owner = await s.ok('POST', '/explorer/explain', { body: { sql } });
    expect(owner.cost).toBeGreaterThan(0);
    expect(owner.sql).toMatch(/^SELECT/);
    expect(owner.sql).not.toContain('request');
    expect(owner.plan).toBeTruthy();
    const v = await s.ok('POST', '/explorer/explain', { body: { sql }, ...as(viewer) });
    expect(v.cost).toBeGreaterThan(0);
    expect(v.sql).toBeUndefined();
    expect(v.plan).toBeUndefined();
  });

  it('describes the schema, functions and examples for the caller', async () => {
    const owner = await s.ok('GET', '/explorer/schema');
    const names = owner.tables.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(['logs', 'spans', 'metrics', 'incidents', 'alerts', 'audit_log']));
    expect(owner.tables.find((t: { name: string }) => t.name === 'logs').time).toMatchObject({ column: 'ts' });
    expect(owner.functions.length).toBeGreaterThan(50);
    expect(owner.keywords).toContain('SELECT');
    const v = await s.ok('GET', '/explorer/schema', as(viewer));
    expect(v.tables.map((t: { name: string }) => t.name)).not.toContain('audit_log');
    const ex = await s.ok('GET', '/explorer/examples');
    expect(ex.examples.length).toBeGreaterThanOrEqual(10);
    const status = await s.ok('GET', '/explorer/status');
    expect(status).toMatchObject({ running: 0 });
  });

  it('keeps the editor history per user and audits every run', async () => {
    expect((await s.call('DELETE', '/explorer/history')).statusCode).toBe(204);
    await run(`SELECT 'history one' AS a`);
    await run('SELECT nope FROM logs');
    const h = await s.ok('GET', '/explorer/history');
    expect(h.map((x: { sql: string }) => x.sql).slice(0, 2)).toEqual(['SELECT nope FROM logs', `SELECT 'history one' AS a`]);
    expect(h[0]).toMatchObject({ status: 'error' });
    expect(h[1]).toMatchObject({ status: 'ok', rowCount: 1 });
    expect(await s.ok('GET', '/explorer/history', as(viewer))).toEqual([]);
    expect((await s.call('DELETE', `/explorer/history/${h[1].id}`)).statusCode).toBe(204);
    expect((await s.ok('GET', '/explorer/history')).length).toBe(h.length - 1);
    const audited = await s.opsvorn.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'explorer.query'));
    const mine = audited.filter((a) => (a.meta as { sql?: string }).sql === `SELECT 'history one' AS a`);
    expect(mine.length).toBe(1);
    expect(mine[0]!.meta).toMatchObject({ source: 'editor', status: 'ok', rows: 1 });
  });
});

describe('saved queries', () => {
  it('are private until shared, and only the owner or an admin changes them', async () => {
    const created = await s.ok('POST', '/explorer/queries', {
      body: { name: 'Errors by service', sql: `SELECT service, count(*) AS n FROM logs WHERE status = {{status}} GROUP BY service ORDER BY service`, params: { status: 'error' }, view: { chart: 'bar' } },
      ...as(responder),
    });
    expect(created).toMatchObject({ name: 'Errors by service', shared: false, canEdit: true, ownerId: responder.id });
    expect((await s.ok('GET', '/explorer/queries', as(viewer))).some((q: { id: string }) => q.id === created.id)).toBe(false);
    expect((await s.call('GET', `/explorer/queries/${created.id}`, as(viewer))).statusCode).toBe(404);
    // admins read everything
    expect((await s.ok('GET', `/explorer/queries/${created.id}`, as(admin))).canEdit).toBe(true);

    await s.ok('PATCH', `/explorer/queries/${created.id}`, { body: { shared: true }, ...as(responder) });
    const listed = (await s.ok('GET', '/explorer/queries', as(viewer))).find((q: { id: string }) => q.id === created.id);
    expect(listed).toMatchObject({ shared: true, canEdit: false });
    const ran = await s.ok('POST', `/explorer/queries/${created.id}/run`, { body: {}, ...as(viewer) });
    expect(ran.rows).toEqual([
      ['checkout', 16],
      ['payments', 2],
    ]);
    const info = await s.ok('POST', `/explorer/queries/${created.id}/run`, { body: { params: { status: 'info' } }, ...as(viewer) });
    expect(info.rows).toEqual([
      ['checkout', 4],
      ['payments', 18],
    ]);

    expect((await s.call('PATCH', `/explorer/queries/${created.id}`, { body: { name: 'Mine now' }, ...as(responder2) })).statusCode).toBe(403);
    expect((await s.call('POST', '/explorer/queries', { body: { name: 'x', sql: 'SELECT 1 AS a' }, ...as(viewer) })).statusCode).toBe(403);
    expect((await s.call('DELETE', `/explorer/queries/${created.id}`, as(responder2))).statusCode).toBe(403);
    expect((await s.ok('PATCH', `/explorer/queries/${created.id}`, { body: { description: 'by admin' }, ...as(admin) })).description).toBe('by admin');
    expect((await s.call('DELETE', `/explorer/queries/${created.id}`, as(responder))).statusCode).toBe(204);
    expect((await s.call('GET', `/explorer/queries/${created.id}`, as(responder))).statusCode).toBe(404);
  });
});

describe('reference tables and views', () => {
  const csv = 'id,name,tier,mrr\nc0,Acme Corp,enterprise,12000\nc1,"Globex, Inc.",pro,800\nc2,Initech,free,0\n';
  let tableId: string;

  it('uploads a CSV with inferred column types', async () => {
    const res = await s.call('POST', '/explorer/tables', { body: { name: 'customers', description: 'CRM export', csv }, ...as(responder) });
    expect(res.statusCode, res.body).toBe(201);
    const t = res.json();
    tableId = t.id;
    expect(t).toMatchObject({ fullName: 'reference.customers', rowCount: 3 });
    expect(t.columns.map((c: { name: string; type: string }) => [c.name, c.type])).toEqual([
      ['id', 'text'],
      ['name', 'text'],
      ['tier', 'text'],
      ['mrr', 'number'],
    ]);
    const detail = await s.ok('GET', `/explorer/tables/${tableId}`);
    expect(detail.preview.length).toBe(3);
    expect(JSON.stringify(detail.preview)).toContain('Globex, Inc.');
    expect((await s.ok('GET', '/explorer/schema', as(viewer))).tables.some((x: { name: string }) => x.name === 'reference.customers')).toBe(true);
  });

  it('joins telemetry with the reference table', async () => {
    const res = await run(`SELECT c.tier, count(*) AS errors, sum(c.mrr) AS mrr_at_risk
      FROM logs l JOIN reference.customers c ON c.id = l.attributes['customer_id']
      WHERE l.status = 'error' GROUP BY c.tier ORDER BY errors DESC, c.tier`);
    expect(res.statusCode, res.body).toBe(200);
    const rows = res.json().rows as Array<[string, number, number]>;
    expect(rows.map((r) => r[0]).sort()).toEqual(['enterprise', 'free', 'pro']);
    expect(rows.reduce((n, r) => n + r[1], 0)).toBe(18);
  });

  it('refuses duplicates, bad names and other people changing the table', async () => {
    expect((await s.call('POST', '/explorer/tables', { body: { name: 'customers', csv } })).statusCode).toBe(409);
    expect((await s.call('POST', '/explorer/tables', { body: { name: 'Customers!', csv } })).statusCode).toBe(400);
    expect((await s.call('POST', '/explorer/tables', { body: { name: 'empty', csv: 'a,b\n' } })).statusCode).toBe(201);
    expect((await s.call('POST', '/explorer/tables', { body: { name: 'nope', csv }, ...as(viewer) })).statusCode).toBe(403);
    expect((await s.call('POST', '/explorer/tables', { body: { name: 'customers', csv, replace: true }, ...as(responder2) })).statusCode).toBe(403);
    expect((await s.call('DELETE', `/explorer/tables/${tableId}`, as(responder2))).statusCode).toBe(403);
    expect((await s.call('POST', `/explorer/tables/${tableId}/refresh`, as(responder))).statusCode).toBe(400);
  });

  it('replaces the rows of a table', async () => {
    const res = await s.call('POST', '/explorer/tables', { body: { name: 'customers', csv: `${csv}c3,Umbrella,enterprise,30000\n`, replace: true }, ...as(responder) });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: tableId, rowCount: 4 });
    const n = await run(`SELECT count(*) AS n FROM reference.customers WHERE tier = 'enterprise'`);
    expect(n.json().rows).toEqual([[2]]);
  });

  it('materializes a view, queryable and refreshable', async () => {
    const res = await s.call('POST', '/explorer/views', {
      body: { name: 'errors_by_service', sql: `SELECT service, count_if(status = 'error') AS errors FROM logs GROUP BY service`, rangeMinutes: 60, refreshMinutes: 15 },
      ...as(responder),
    });
    expect(res.statusCode, res.body).toBe(201);
    const view = res.json();
    expect(view).toMatchObject({ fullName: 'views.errors_by_service', rowCount: 2, refreshMinutes: 15, lastError: null });
    expect(view.refreshedAt).toBeTruthy();
    const read = await run('SELECT service, errors FROM views.errors_by_service ORDER BY service');
    expect(read.json().rows).toEqual([
      ['checkout', 16],
      ['payments', 2],
    ]);
    await s.opsvorn.ctx.db.insert(logs).values({ ts: new Date(Date.now() - 1000), status: 'error', service: 'search', message: 'late', attributes: {}, tags: {} });
    const refreshed = await s.ok('POST', `/explorer/tables/${view.id}/refresh`, as(responder));
    expect(refreshed.rowCount).toBe(3);
    // views are read by everyone: they may only use what a viewer can read
    const hidden = await s.call('POST', '/explorer/views', { body: { name: 'audit_copy', sql: 'SELECT action FROM audit_log' } });
    expect(hidden.statusCode).toBe(400);
    expect(hidden.json().error).toMatch(/audit_log/);
    expect((await s.call('POST', '/explorer/views', { body: { name: 'too_often', sql: 'SELECT 1 AS a', refreshMinutes: 1 } })).statusCode).toBe(400);
    expect((await s.call('PATCH', `/explorer/tables/${view.id}`, { body: { refreshMinutes: 30 }, ...as(responder2) })).statusCode).toBe(403);
    expect((await s.ok('PATCH', `/explorer/tables/${view.id}`, { body: { refreshMinutes: 30 }, ...as(responder) })).refreshMinutes).toBe(30);
    expect((await s.call('DELETE', `/explorer/tables/${view.id}`, as(admin))).statusCode).toBe(204);
    expect((await run('SELECT * FROM views.errors_by_service')).statusCode).toBe(400);
  });
});

describe('scheduled reports', () => {
  it('runs a saved query and delivers it to a webhook channel', async () => {
    const query = await s.ok('POST', '/explorer/queries', {
      body: { name: 'Errors per service', description: 'weekly', sql: `SELECT service, count_if(status = 'error') AS errors FROM logs GROUP BY service ORDER BY errors DESC` },
    });
    const bad = { name: 'Weekly', queryId: query.id, cron: '0 9 * * 1', channelIds: [channelId] };
    expect((await s.call('POST', '/explorer/reports', { body: { ...bad, cron: 'every monday' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/explorer/reports', { body: { ...bad, timezone: 'Mars/Olympus' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/explorer/reports', { body: { ...bad, channelIds: ['00000000-0000-4000-8000-000000000000'] } })).statusCode).toBe(400);
    expect((await s.call('POST', '/explorer/reports', { body: bad, ...as(viewer) })).statusCode).toBe(403);

    const report = await s.ok('POST', '/explorer/reports', { body: { ...bad, timezone: 'Europe/Berlin', maxRows: 10, rangeMinutes: 24 * 60 } });
    expect(report).toMatchObject({ name: 'Weekly', format: 'table', enabled: true, canEdit: true });
    const next = new Date(report.nextRunAt);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.getUTCDay()).toBe(1);

    hooks.length = 0;
    const out = await s.ok('POST', `/explorer/reports/${report.id}/run`);
    expect(out).toMatchObject({ status: 'ok', rowCount: 3, error: null });
    expect(out.deliveries).toEqual([expect.objectContaining({ channelId, ok: true })]);
    expect(hooks.length).toBe(1);
    const payload = JSON.stringify(hooks[0]);
    expect(payload).toContain('Report: Weekly');
    expect(payload).toContain('checkout');
    expect(payload).toMatch(/errors/);

    const runs = await s.ok('GET', `/explorer/reports/${report.id}/runs`, as(viewer));
    expect(runs[0]).toMatchObject({ status: 'ok', trigger: 'manual', rowCount: 3 });
    expect((await s.call('POST', `/explorer/reports/${report.id}/run`, as(responder))).statusCode).toBe(403);

    const csv = await s.ok('PATCH', `/explorer/reports/${report.id}`, { body: { format: 'csv' } });
    expect(csv.format).toBe('csv');
    hooks.length = 0;
    await s.ok('POST', `/explorer/reports/${report.id}/run`);
    expect(JSON.stringify(hooks[0])).toContain('service,errors');
    expect((await s.call('DELETE', `/explorer/reports/${report.id}`)).statusCode).toBe(204);
  });
});

describe('SQL monitors', () => {
  const sql = `SELECT service, count_if(status = 'error') AS errors FROM logs GROUP BY service`;

  it('checks the definition when it is saved', async () => {
    const base = { name: 'Errors', sql, valueColumn: 'errors', groupColumns: ['service'], threshold: 5, serviceId };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ valueColumn: 'nope' }, /no column named nope/],
      [{ valueColumn: 'service', groupColumns: [] }, /not numeric/],
      [{ groupColumns: ['host'] }, /no group column named host/],
      [{ sql: 'SELECT nope FROM logs' }, /nope/],
      [{ serviceId: '00000000-0000-4000-8000-000000000000' }, /Unknown service/],
      [{ intervalSeconds: 5 }, /./],
    ];
    for (const [patch, message] of cases) {
      const res = await s.call('POST', '/explorer/monitors', { body: { ...base, ...patch } });
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
      expect(res.json().error ?? res.body, JSON.stringify(patch)).toMatch(message);
    }
    expect((await s.call('POST', '/explorer/monitors', { body: base, ...as(viewer) })).statusCode).toBe(403);
  });

  it('previews the value of each group without paging', async () => {
    const p = await s.ok('POST', '/explorer/monitors/preview', { body: { sql, valueColumn: 'errors', groupColumns: ['service'], threshold: 5 }, ...as(viewer) });
    expect(p.breaching).toBe(1);
    expect(p.groups.find((g: { labels: { service: string } }) => g.labels.service === 'checkout')).toMatchObject({ breach: true });
  });

  it('pages each breaching group, resolves on recovery and when deleted', async () => {
    const m = await s.ok('POST', '/explorer/monitors', {
      body: { name: 'Errors per service', sql, valueColumn: 'errors', groupColumns: ['service'], op: '>', threshold: 5, serviceId, severity: 'high', rangeMinutes: 60 },
      ...as(responder),
    });
    expect(m).toMatchObject({ status: 'pending', enabled: true, canEdit: true });

    const first = await s.ok('POST', `/explorer/monitors/${m.id}/evaluate`, as(responder));
    expect(first).toMatchObject({ status: 'alert', paged: 1, resolved: 0 });
    let open = (await openAlerts(m.id)).filter((a) => a.status !== 'resolved');
    expect(open.length).toBe(1);
    expect(open[0]!.serviceId).toBe(serviceId);
    expect(open[0]!.summary).toMatch(/errors is 16 for checkout \(threshold > 5\)/);
    expect(open[0]!.meta).toMatchObject({ sqlMonitorId: m.id, labels: { service: 'checkout' } });
    expect(open[0]!.severity).toBe('high');

    // still breaching: no second page
    expect(await s.ok('POST', `/explorer/monitors/${m.id}/evaluate`, as(responder))).toMatchObject({ paged: 0, resolved: 0 });

    expect((await s.call('PATCH', `/explorer/monitors/${m.id}`, { body: { threshold: 100 }, ...as(responder2) })).statusCode).toBe(403);
    await s.ok('PATCH', `/explorer/monitors/${m.id}`, { body: { threshold: 100 }, ...as(responder) });
    expect(await s.ok('POST', `/explorer/monitors/${m.id}/evaluate`, as(responder))).toMatchObject({ status: 'ok', paged: 0, resolved: 1 });
    expect((await openAlerts(m.id)).every((a) => a.status === 'resolved')).toBe(true);

    await s.ok('PATCH', `/explorer/monitors/${m.id}`, { body: { threshold: 0 }, ...as(admin) });
    expect(await s.ok('POST', `/explorer/monitors/${m.id}/evaluate`, as(responder))).toMatchObject({ status: 'alert', paged: 3 });
    open = (await openAlerts(m.id)).filter((a) => a.status !== 'resolved');
    expect(open.length).toBe(3);

    expect((await s.call('DELETE', `/explorer/monitors/${m.id}`, as(responder))).statusCode).toBe(204);
    expect((await openAlerts(m.id)).every((a) => a.status === 'resolved')).toBe(true);
    expect((await s.call('GET', `/explorer/monitors/${m.id}`)).statusCode).toBe(404);
  });

  it('stops paging when disabled', async () => {
    const m = await s.ok('POST', '/explorer/monitors', { body: { name: 'Any errors', sql: `SELECT count_if(status = 'error') AS errors FROM logs`, valueColumn: 'errors', threshold: 1, serviceId } });
    expect(await s.ok('POST', `/explorer/monitors/${m.id}/evaluate`)).toMatchObject({ status: 'alert', paged: 1 });
    const off = await s.ok('PATCH', `/explorer/monitors/${m.id}`, { body: { enabled: false } });
    expect(off).toMatchObject({ status: 'disabled', nextRunAt: null });
    expect((await openAlerts(m.id)).every((a) => a.status === 'resolved')).toBe(true);
    expect((await s.call('POST', `/explorer/monitors/${m.id}/evaluate`)).statusCode).toBe(400);
  });

  it('does not page a group again after its alert is resolved by hand, until it recovers', async () => {
    const m = await s.ok('POST', '/explorer/monitors', {
      body: { name: 'Checkout errors', sql, valueColumn: 'errors', groupColumns: ['service'], threshold: 5, serviceId, rangeMinutes: 60 },
    });
    const evaluate = () => s.ok('POST', `/explorer/monitors/${m.id}/evaluate`);
    const unresolved = async () => (await openAlerts(m.id)).filter((a) => a.status !== 'resolved');

    expect(await evaluate()).toMatchObject({ status: 'alert', paged: 1 });
    const [alert] = await unresolved();
    await s.ok('POST', `/alerts/${alert!.id}/resolve`);
    expect(await evaluate()).toMatchObject({ status: 'alert', paged: 0 });
    expect(await unresolved()).toHaveLength(0);

    await s.ok('PATCH', `/explorer/monitors/${m.id}`, { body: { threshold: 100 } });
    expect(await evaluate()).toMatchObject({ status: 'ok', paged: 0 });
    await s.ok('PATCH', `/explorer/monitors/${m.id}`, { body: { threshold: 5 } });
    expect(await evaluate()).toMatchObject({ status: 'alert', paged: 1 });
    const again = await unresolved();
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(alert!.id);

    expect((await s.call('DELETE', `/explorer/monitors/${m.id}`)).statusCode).toBe(204);
  });
});

describe('access', () => {
  it('hides admin tables from other roles', async () => {
    expect((await run('SELECT action FROM audit_log LIMIT 1')).statusCode).toBe(200);
    const v = await run('SELECT action FROM audit_log LIMIT 1', {}, viewer);
    expect(v.statusCode).toBe(400);
    expect(v.json().error).toMatch(/audit_log/);
    expect((await run('SELECT action FROM audit_log LIMIT 1', {}, responder)).statusCode).toBe(400);
  });

  it('needs a session or an API key', async () => {
    expect((await s.call('POST', '/explorer/query', { body: { sql: 'SELECT 1 AS a' }, cookie: null })).statusCode).toBe(401);
    expect((await s.call('GET', '/explorer/schema', { cookie: null })).statusCode).toBe(401);
  });
});

describe('dashboard widget', () => {
  it('runs inline SQL and shared saved queries as a viewer', async () => {
    const now = Date.now();
    const widget = (options: Extract<RunnableWidget, { type: 'sql' }>['options']): RunnableWidget => ({
      type: 'sql', title: 'SQL', options, layout: { x: 0, y: 0, w: 6, h: 6 },
    });
    const r = (await runWidgetData(s.opsvorn.ctx, { widget: widget({ sql: `SELECT service, count(*) AS n FROM logs WHERE service = {{svc}} GROUP BY service`, params: { svc: 'payments' } }), from: now - 3 * 60 * MIN, to: now, values: {} })) as { rows: unknown[][] };
    expect(r.rows).toEqual([['payments', 20]]);
    const viaVar = (await runWidgetData(s.opsvorn.ctx, { widget: widget({ sql: `SELECT count(*) AS n FROM logs WHERE service = {{svc}}`, params: { svc: 'payments' } }), from: now - 3 * 60 * MIN, to: now, values: { svc: 'checkout' } })) as { rows: unknown[][] };
    expect(viaVar.rows).toEqual([[20]]);
    await expect(runWidgetData(s.opsvorn.ctx, { widget: widget({ sql: 'SELECT action FROM audit_log' }), from: now - MIN, to: now, values: {} })).rejects.toThrow(/SQL widget: .*audit_log/);
    const priv = await s.ok('POST', '/explorer/queries', { body: { name: 'private', sql: 'SELECT 1 AS a' } });
    await expect(runWidgetData(s.opsvorn.ctx, { widget: widget({ queryId: priv.id }), from: now - MIN, to: now, values: {} })).rejects.toThrow(/not shared/);
    await s.ok('PATCH', `/explorer/queries/${priv.id}`, { body: { shared: true } });
    expect(((await runWidgetData(s.opsvorn.ctx, { widget: widget({ queryId: priv.id }), from: now - MIN, to: now, values: {} })) as { rows: unknown[][] }).rows).toEqual([[1]]);
  });
});
