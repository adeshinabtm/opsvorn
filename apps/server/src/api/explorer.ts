// Data explorer API: run SELECT-only SQL over telemetry and on-call data (synchronously, or as a
// job the editor polls), the schema browser, saved queries and history, reference tables (CSV) and
// materialized views, scheduled reports and SQL monitors that page.
import { asc, eq, inArray } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { registerWidgetDataRunner } from '../dashboards/widget-data';
import { channels, explorerMonitors, explorerReferenceTables, explorerReports, services } from '../db/schema';
import { dbScope } from '../db/lanes';
import { validateCron } from '../engine/maintenance';
import { badRequest, forbidden, notFound } from '../lib/util';
import type { Role } from '../shared/types';
import { visibleTables } from '../telemetry/explorer/catalog';
import { compileSql, DEFAULT_LIMIT, MAX_LIMIT } from '../telemetry/explorer/compiler';
import { EXAMPLES } from '../telemetry/explorer/examples';
import { compileOptions, explainSqlQuery, ExplorerError, explorerErrorBody, loadUserTables, MAX_TIMEOUT_MS, rangesOut, runSqlQuery, type SqlQueryOptions } from '../telemetry/explorer/execute';
import { FUNCTIONS } from '../telemetry/explorer/functions';
import { armJobLease, cancelJob, forgetJob, getJob, jobView, startJob, waitForJob } from '../telemetry/explorer/jobs';
import { SqlError } from '../telemetry/explorer/lexer';
import { runningQueries } from '../telemetry/explorer/limits';
import { evaluateMonitor, groupValues, MIN_INTERVAL_SECONDS, MONITOR_OPS, resolveMonitorAlerts, runMonitorQuery, type MonitorRow } from '../telemetry/explorer/monitors';
import { queryParams, RESERVED } from '../telemetry/explorer/parser';
import { nextCronRun, reportRuns, runReport, type ReportRow } from '../telemetry/explorer/reports';
import { canEditQuery, clearHistory, createQuery, deleteQuery, getQuery, listHistory, listQueries, updateQuery, type Who } from '../telemetry/explorer/store';
import { createView, deleteUserTable, getUserTable, MIN_REFRESH_MINUTES, previewRows, refreshView, updateUserTable, uploadReferenceTable, type UserTableRow } from '../telemetry/explorer/tables';
import { SQL_WIDGET_TYPE, sqlWidgetRunner } from '../telemetry/explorer/widget';
import { audit, parse, pid, type Routes, zSeverity } from './helpers';

const MAX_SQL = 100_000;
const SYNC_WAIT_MS = 15_000;
const CSV_BODY_LIMIT = 20 * 1024 * 1024;

const zSql = z.string().trim().min(1, 'The query is empty').max(MAX_SQL, 'The query is too long');
const zParams = z.record(z.string().max(100), z.string().max(10_000)).optional();
const zTime = z.union([z.number(), z.string()]).optional().nullable();
const zName = z.string().trim().min(1).max(200);

function epoch(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw badRequest(`Invalid time: ${String(v)}`);
  return n;
}

const runBody = z.object({
  sql: zSql,
  params: zParams,
  from: zTime,
  to: zTime,
  limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
  /** How long to wait before answering 202 with a job id (default 15 s; 0 always answers 202). */
  waitMs: z.number().int().min(0).max(30_000).optional(),
  /** Saved query being run, recorded in the audit log. */
  queryId: z.string().uuid().optional(),
});

const compileBody = z.object({ sql: zSql, params: zParams, from: zTime, to: zTime, limit: z.number().int().min(1).max(MAX_LIMIT).optional() });

const zView = z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= 50_000, 'View settings are too large');
const queryBody = z.object({
  name: zName,
  description: z.string().max(2000).optional(),
  sql: zSql,
  params: zParams,
  view: zView.optional(),
  shared: z.boolean().optional(),
});

const zTableName = z.string().trim().regex(/^[a-z][a-z0-9_]{0,62}$/, 'Names start with a letter and use lower-case letters, digits and underscores');
const zColType = z.enum(['number', 'text', 'bool', 'timestamp', 'json']);
const uploadBody = z.object({
  name: zTableName,
  description: z.string().max(2000).optional(),
  csv: z.string().min(1, 'The CSV is empty'),
  types: z.record(z.string(), zColType).optional(),
  replace: z.boolean().optional(),
});
// zod applies defaults inside .partial() too, so patch schemas are built from fields without defaults
const viewFields = {
  name: zTableName,
  description: z.string().max(2000).optional(),
  sql: zSql,
  params: zParams,
  rangeMinutes: z.number().int().min(1).max(366 * 24 * 60).nullable().optional(),
  refreshMinutes: z.number().int().min(MIN_REFRESH_MINUTES).max(7 * 24 * 60),
};
const viewBody = z.object({ ...viewFields, refreshMinutes: viewFields.refreshMinutes.default(60) });
const tablePatch = z.object(viewFields).partial();

const zTz = z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone');
const zCron = z.string().trim().refine((c) => validateCron(c) === null, 'Invalid cron expression');
const reportFields = {
  name: zName,
  queryId: z.string().uuid(),
  cron: zCron,
  timezone: zTz,
  rangeMinutes: z.number().int().min(1).max(366 * 24 * 60),
  format: z.enum(['table', 'csv']),
  maxRows: z.number().int().min(1).max(500),
  channelIds: z.array(z.string().uuid()).max(20),
  params: zParams,
  enabled: z.boolean(),
};
const reportBody = z.object({
  ...reportFields,
  timezone: reportFields.timezone.default('UTC'),
  rangeMinutes: reportFields.rangeMinutes.default(7 * 24 * 60),
  format: reportFields.format.default('table'),
  maxRows: reportFields.maxRows.default(50),
  channelIds: reportFields.channelIds.default([]),
  enabled: reportFields.enabled.default(true),
});
const reportPatch = z.object(reportFields).partial();

const monitorFields = {
  name: zName,
  description: z.string().max(2000).optional(),
  sql: zSql,
  params: zParams,
  queryId: z.string().uuid().nullable().optional(),
  valueColumn: z.string().min(1).max(200),
  groupColumns: z.array(z.string().min(1).max(200)).max(10),
  op: z.enum(MONITOR_OPS),
  threshold: z.number().finite(),
  rangeMinutes: z.number().int().min(1).max(7 * 24 * 60),
  intervalSeconds: z.number().int().min(MIN_INTERVAL_SECONDS).max(24 * 3600),
  serviceId: z.string().uuid(),
  severity: zSeverity,
  enabled: z.boolean(),
};
const monitorDefaults = {
  groupColumns: monitorFields.groupColumns.default([]),
  op: monitorFields.op.default('>'),
  rangeMinutes: monitorFields.rangeMinutes.default(15),
};
const monitorBody = z.object({
  ...monitorFields,
  ...monitorDefaults,
  intervalSeconds: monitorFields.intervalSeconds.default(60),
  severity: monitorFields.severity.default('critical'),
  enabled: monitorFields.enabled.default(true),
});
const monitorPatch = z.object(monitorFields).partial();
const previewBody = z.object({
  sql: zSql,
  params: zParams,
  valueColumn: monitorFields.valueColumn,
  threshold: monitorFields.threshold,
  ...monitorDefaults,
});

function who(req: FastifyRequest): Who & { role: Role } {
  const u = req.user!;
  return { id: u.id, role: u.role };
}

function canEditOwned(req: FastifyRequest, ownerId: string | null): boolean {
  return ownerId === req.user!.id || hasRole(req.user, 'admin');
}

/** Compiles a query as the caller, so problems are reported when something is saved. */
async function checkCompiles(deps: { ctx: Parameters<typeof compileOptions>[0] }, req: FastifyRequest, o: Pick<SqlQueryOptions, 'sql' | 'params'>, roleOverride?: Role) {
  return compileSql(o.sql, await compileOptions(deps.ctx, { ...o, role: roleOverride ?? req.user!.role, userId: req.user!.id }));
}

function tableView(t: UserTableRow) {
  return {
    id: t.id,
    schema: t.schema,
    name: t.name,
    fullName: `${t.schema}.${t.name}`,
    description: t.description,
    columns: t.columns,
    rowCount: t.rowCount,
    ownerId: t.ownerId,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    ...(t.schema === 'views'
      ? { sql: t.sql, params: t.params, rangeMinutes: t.rangeMinutes, refreshMinutes: t.refreshMinutes, refreshedAt: t.refreshedAt, nextRefreshAt: t.nextRefreshAt, lastError: t.lastError }
      : {}),
  };
}

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const explorerRoutes: Routes = (app, deps) => {
  const { ctx } = deps;
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  registerWidgetDataRunner(SQL_WIDGET_TYPE, sqlWidgetRunner);

  // query errors carry a code and the position in the query, for the editor
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof SqlError || err instanceof ExplorerError) {
      const k = explorerErrorBody(err)!;
      return reply.code(k.status).send(k.body);
    }
    throw err;
  });

  // ---------------------------------------------------------------- running queries

  app.post('/explorer/query', viewer, async (req, reply) => {
    const b = parse(runBody, req.body);
    const user = req.user!;
    const job = startJob(ctx, user.id, {
      sql: b.sql,
      params: b.params,
      from: epoch(b.from),
      to: epoch(b.to),
      limit: b.limit,
      timeoutMs: b.timeoutMs,
      role: user.role,
      source: user.via === 'session' ? 'editor' : 'api',
      entityId: b.queryId ?? null,
      history: user.via === 'session',
    });
    const wait = b.waitMs ?? SYNC_WAIT_MS;
    const signal = dbScope()?.signal;
    const abort = () => cancelJob(job);
    if (signal?.aborted) abort();
    else if (wait > 0) signal?.addEventListener('abort', abort, { once: true });
    let finished = false;
    try { finished = wait > 0 && await waitForJob(job, wait); }
    finally { signal?.removeEventListener('abort', abort); }
    if (!finished) {
      if (user.via === 'session') armJobLease(job);
      return reply.code(202).send(jobView(job));
    }
    forgetJob(job.id);
    if (job.error) return reply.code(job.error.status).send(job.error.body);
    return job.result;
  });

  app.get('/explorer/jobs/:id', viewer, async (req) => {
    const job = getJob(pid(req), req.user!.id);
    if (!job) throw notFound('Job');
    return jobView(job);
  });

  app.delete('/explorer/jobs/:id', viewer, async (req) => {
    const job = getJob(pid(req), req.user!.id);
    if (!job) throw notFound('Job');
    cancelJob(job);
    await waitForJob(job, 5000);
    return jobView(job);
  });

  /** Compiles without running: output columns, {{params}}, time ranges and warnings, or the error. */
  app.post('/explorer/validate', viewer, async (req) => {
    const b = parse(compileBody, req.body);
    const params = queryParams(b.sql);
    try {
      const c = compileSql(b.sql, await compileOptions(ctx, { ...b, from: epoch(b.from), to: epoch(b.to), role: req.user!.role, userId: req.user!.id }));
      return {
        ok: true,
        columns: c.columns.map((col) => ({ name: col.name, type: col.type })),
        params,
        tables: c.tables,
        limit: c.limit,
        timeRanges: rangesOut(c),
        warnings: c.warnings,
      };
    } catch (err) {
      const k = explorerErrorBody(err);
      if (!k || k.status >= 500) throw err;
      return { ok: false, params, ...k.body };
    }
  });

  app.post('/explorer/explain', viewer, async (req) => {
    const b = parse(compileBody, req.body);
    return explainSqlQuery(ctx, { ...b, from: epoch(b.from), to: epoch(b.to), role: req.user!.role, userId: req.user!.id, source: 'editor' });
  });

  app.get('/explorer/schema', viewer, async (req) => {
    const role = req.user!.role;
    const tables = visibleTables(role).map((t) => ({
      name: t.name,
      group: t.group,
      description: t.description,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, description: c.desc })),
      time: t.time ? { column: t.time.column, defaultWindowMs: t.time.defaultWindowMs } : null,
    }));
    const user = (await loadUserTables(ctx)).map((t) => ({
      name: `${t.schema}.${t.name}`,
      group: t.schema === 'reference' ? 'Reference tables' : 'Views',
      description: t.description,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, description: '' })),
      time: null,
      id: t.id,
      rowCount: t.rowCount,
    }));
    return { tables: [...tables, ...user], functions: FUNCTIONS, keywords: [...RESERVED].sort(), limits: { defaultLimit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT, maxTimeoutMs: MAX_TIMEOUT_MS } };
  });

  app.get('/explorer/examples', viewer, async () => ({ examples: EXAMPLES }));

  app.get('/explorer/status', viewer, async (req) => ({ running: runningQueries(req.user!.id), dbKind: ctx.dbKind }));

  // ---------------------------------------------------------------- saved queries and history

  app.get('/explorer/queries', viewer, async (req) => {
    const list = await listQueries(ctx, who(req));
    return list.map((q) => ({ ...q, canEdit: canEditQuery(who(req), q) }));
  });

  app.post('/explorer/queries', responder, async (req, reply) => {
    const b = parse(queryBody, req.body);
    const row = await createQuery(ctx, who(req), b);
    await audit(ctx, req, 'explorer.query.create', 'explorer_query', row.id, { name: row.name, shared: row.shared });
    return reply.code(201).send({ ...row, canEdit: true });
  });

  app.get('/explorer/queries/:id', viewer, async (req) => {
    const row = await getQuery(ctx, who(req), pid(req));
    return { ...row, canEdit: canEditQuery(who(req), row) };
  });

  app.patch('/explorer/queries/:id', responder, async (req) => {
    const b = parse(queryBody.partial(), req.body);
    const row = await updateQuery(ctx, who(req), pid(req), b);
    await audit(ctx, req, 'explorer.query.update', 'explorer_query', row.id, { fields: Object.keys(b) });
    return { ...row, canEdit: true };
  });

  app.delete('/explorer/queries/:id', responder, async (req, reply) => {
    const row = await deleteQuery(ctx, who(req), pid(req));
    await audit(ctx, req, 'explorer.query.delete', 'explorer_query', row.id, { name: row.name });
    return reply.code(204).send();
  });

  /** Runs a saved query with its default {{params}} (overridable). */
  app.post('/explorer/queries/:id/run', viewer, async (req) => {
    const q = await getQuery(ctx, who(req), pid(req));
    const b = parse(runBody.omit({ sql: true, queryId: true, waitMs: true }), req.body);
    return runSqlQuery(ctx, {
      sql: q.sql,
      params: { ...q.params, ...b.params },
      from: epoch(b.from),
      to: epoch(b.to),
      limit: b.limit,
      timeoutMs: b.timeoutMs,
      role: req.user!.role,
      userId: req.user!.id,
      source: 'api',
      entityId: q.id,
    });
  });

  app.get('/explorer/history', viewer, async (req) => {
    const limit = Number((req.query as { limit?: string }).limit ?? 100);
    return listHistory(ctx, req.user!.id, Number.isFinite(limit) ? limit : 100);
  });

  app.delete('/explorer/history', viewer, async (req, reply) => {
    await clearHistory(ctx, req.user!.id);
    return reply.code(204).send();
  });

  app.delete('/explorer/history/:id', viewer, async (req, reply) => {
    await clearHistory(ctx, req.user!.id, pid(req));
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- reference tables and views

  app.get('/explorer/tables', viewer, async () => (await loadUserTablesRows(ctx)).map(tableView));

  app.post('/explorer/tables', { ...responder, bodyLimit: CSV_BODY_LIMIT }, async (req, reply) => {
    const b = parse(uploadBody, req.body);
    const existing = (await loadUserTablesRows(ctx)).find((t) => t.schema === 'reference' && t.name === b.name);
    if (existing && b.replace && !canEditOwned(req, existing.ownerId)) throw forbidden('Only the owner or an admin can replace this table');
    const row = await uploadReferenceTable(ctx, b, req.user!.id);
    await audit(ctx, req, existing ? 'explorer.table.replace' : 'explorer.table.create', 'explorer_table', row.id, { name: `reference.${row.name}`, rows: row.rowCount, columns: row.columns.length });
    return reply.code(existing ? 200 : 201).send(tableView(row));
  });

  app.get('/explorer/tables/:id', viewer, async (req) => {
    const row = await getUserTable(ctx, pid(req));
    if (!row) throw notFound('Table');
    const limit = Math.min(1000, Math.max(1, Number((req.query as { limit?: string }).limit ?? 100) || 100));
    return { ...tableView(row), preview: await previewRows(ctx, row.id, limit) };
  });

  app.patch('/explorer/tables/:id', responder, async (req) => {
    const row = await getUserTable(ctx, pid(req));
    if (!row) throw notFound('Table');
    if (!canEditOwned(req, row.ownerId)) throw forbidden('Only the owner or an admin can change this table');
    const b = parse(tablePatch, req.body);
    if (row.schema !== 'views' && Object.keys(b).some((k) => k !== 'name' && k !== 'description')) throw badRequest('Reference tables only have a name and a description; upload a CSV to change the rows');
    if (b.sql !== undefined) await checkCompiles(deps, req, { sql: b.sql, params: b.params ?? row.params }, 'viewer');
    const updated = await updateUserTable(ctx, row, b);
    await audit(ctx, req, 'explorer.table.update', 'explorer_table', row.id, { fields: Object.keys(b) });
    if (updated.schema === 'views' && b.sql !== undefined) return tableView(await refreshView(ctx, updated));
    return tableView(updated);
  });

  app.delete('/explorer/tables/:id', responder, async (req, reply) => {
    const row = await getUserTable(ctx, pid(req));
    if (!row) throw notFound('Table');
    if (!canEditOwned(req, row.ownerId)) throw forbidden('Only the owner or an admin can delete this table');
    await deleteUserTable(ctx, row.id);
    await audit(ctx, req, 'explorer.table.delete', 'explorer_table', row.id, { name: `${row.schema}.${row.name}` });
    return reply.code(204).send();
  });

  /** Materialized view: the result of a query, refreshed on a schedule and queryable as views.<name>. */
  app.post('/explorer/views', responder, async (req, reply) => {
    const b = parse(viewBody, req.body);
    // views are read by everyone, so the query may only use what a viewer can read
    await checkCompiles(deps, req, b, 'viewer');
    const row = await createView(ctx, b, req.user!.id);
    await audit(ctx, req, 'explorer.view.create', 'explorer_table', row.id, { name: `views.${row.name}`, refreshMinutes: row.refreshMinutes });
    return reply.code(201).send(tableView(await refreshView(ctx, row)));
  });

  app.post('/explorer/tables/:id/refresh', responder, async (req) => {
    const row = await getUserTable(ctx, pid(req));
    if (!row) throw notFound('Table');
    if (row.schema !== 'views') throw badRequest('Only views can be refreshed');
    return tableView(await refreshView(ctx, row));
  });

  // ---------------------------------------------------------------- scheduled reports

  const reportView = (r: ReportRow, req: FastifyRequest) => ({ ...r, canEdit: canEditOwned(req, r.ownerId) });

  async function checkReport(req: FastifyRequest, b: { queryId?: string; channelIds?: string[] }) {
    if (b.queryId) await getQuery(ctx, who(req), b.queryId);
    if (b.channelIds?.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, b.channelIds));
      const missing = b.channelIds.filter((id) => !found.some((c) => c.id === id));
      if (missing.length) throw badRequest(`Unknown channel: ${missing[0]}`);
    }
  }

  async function loadReport(req: FastifyRequest): Promise<ReportRow> {
    const [r] = await ctx.db.select().from(explorerReports).where(eq(explorerReports.id, pid(req)));
    if (!r) throw notFound('Report');
    return r;
  }

  app.get('/explorer/reports', viewer, async (req) => {
    const list = await ctx.db.select().from(explorerReports).orderBy(asc(explorerReports.name));
    return list.map((r) => reportView(r, req));
  });

  app.post('/explorer/reports', responder, async (req, reply) => {
    const b = parse(reportBody, req.body);
    await checkReport(req, b);
    const now = Date.now();
    const [row] = await ctx.db
      .insert(explorerReports)
      .values({ ...b, params: b.params ?? {}, ownerId: req.user!.id, nextRunAt: b.enabled ? nextCronRun(b.cron, b.timezone, now) : null })
      .returning();
    await audit(ctx, req, 'explorer.report.create', 'explorer_report', row!.id, { name: row!.name, cron: row!.cron });
    return reply.code(201).send(reportView(row!, req));
  });

  app.get('/explorer/reports/:id', viewer, async (req) => reportView(await loadReport(req), req));

  app.patch('/explorer/reports/:id', responder, async (req) => {
    const r = await loadReport(req);
    if (!canEditOwned(req, r.ownerId)) throw forbidden('Only the owner or an admin can change this report');
    const b = parse(reportPatch, req.body);
    await checkReport(req, b);
    const merged = { ...r, ...b };
    const schedule = b.cron !== undefined || b.timezone !== undefined || b.enabled !== undefined;
    const [row] = await ctx.db
      .update(explorerReports)
      .set({ ...b, updatedAt: new Date(), ...(schedule ? { nextRunAt: merged.enabled ? nextCronRun(merged.cron, merged.timezone, Date.now()) : null } : {}) })
      .where(eq(explorerReports.id, r.id))
      .returning();
    await audit(ctx, req, 'explorer.report.update', 'explorer_report', r.id, { fields: Object.keys(b) });
    return reportView(row!, req);
  });

  app.delete('/explorer/reports/:id', responder, async (req, reply) => {
    const r = await loadReport(req);
    if (!canEditOwned(req, r.ownerId)) throw forbidden('Only the owner or an admin can delete this report');
    await ctx.db.delete(explorerReports).where(eq(explorerReports.id, r.id));
    await audit(ctx, req, 'explorer.report.delete', 'explorer_report', r.id, { name: r.name });
    return reply.code(204).send();
  });

  /** Runs and delivers the report now (does not move the schedule). */
  app.post('/explorer/reports/:id/run', responder, async (req) => {
    const r = await loadReport(req);
    if (!canEditOwned(req, r.ownerId)) throw forbidden('Only the owner or an admin can run this report');
    const out = await runReport(ctx, r, 'manual');
    await audit(ctx, req, 'explorer.report.run', 'explorer_report', r.id, { status: out.status, rows: out.rowCount });
    return out;
  });

  app.get('/explorer/reports/:id/runs', viewer, async (req) => {
    const r = await loadReport(req);
    return reportRuns(ctx, r.id, 50);
  });

  // ---------------------------------------------------------------- SQL monitors

  const monitorView = (m: MonitorRow, req: FastifyRequest) => ({ ...m, canEdit: canEditOwned(req, m.ownerId) });

  async function loadMonitor(req: FastifyRequest): Promise<MonitorRow> {
    const [m] = await ctx.db.select().from(explorerMonitors).where(eq(explorerMonitors.id, pid(req)));
    if (!m) throw notFound('Monitor');
    return m;
  }

  /** The query must compile for its owner and return the value and group columns. */
  async function checkMonitor(req: FastifyRequest, m: { sql: string; params?: Record<string, string>; valueColumn: string; groupColumns: string[]; serviceId?: string; queryId?: string | null }) {
    if (m.serviceId) {
      const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, m.serviceId));
      if (!svc) throw badRequest('Unknown service');
    }
    if (m.queryId) await getQuery(ctx, who(req), m.queryId);
    const c = await checkCompiles(deps, req, m);
    const cols = new Map(c.columns.map((col) => [col.name, col.type]));
    const vt = cols.get(m.valueColumn);
    if (!vt) throw badRequest(`The query has no column named ${m.valueColumn} (it returns ${[...cols.keys()].join(', ')})`);
    if (vt !== 'number') throw badRequest(`The value column ${m.valueColumn} is not numeric (${vt})`);
    for (const g of m.groupColumns) if (!cols.has(g)) throw badRequest(`The query has no group column named ${g}`);
    if (m.groupColumns.includes(m.valueColumn)) throw badRequest('The value column cannot also be a group column');
  }

  app.get('/explorer/monitors', viewer, async (req) => {
    const list = await ctx.db.select().from(explorerMonitors).orderBy(asc(explorerMonitors.name));
    return list.map((m) => monitorView(m, req));
  });

  app.post('/explorer/monitors', responder, async (req, reply) => {
    const b = parse(monitorBody, req.body);
    await checkMonitor(req, b);
    const [row] = await ctx.db
      .insert(explorerMonitors)
      .values({ ...b, params: b.params ?? {}, queryId: b.queryId ?? null, description: b.description ?? '', ownerId: req.user!.id, status: b.enabled ? 'pending' : 'disabled', nextRunAt: b.enabled ? new Date() : null })
      .returning();
    await audit(ctx, req, 'explorer.monitor.create', 'explorer_monitor', row!.id, { name: row!.name, serviceId: row!.serviceId, op: row!.op, threshold: row!.threshold });
    return reply.code(201).send(monitorView(row!, req));
  });

  app.get('/explorer/monitors/:id', viewer, async (req) => monitorView(await loadMonitor(req), req));

  app.patch('/explorer/monitors/:id', responder, async (req) => {
    const m = await loadMonitor(req);
    if (!canEditOwned(req, m.ownerId)) throw forbidden('Only the owner or an admin can change this monitor');
    const b = parse(monitorPatch, req.body);
    const merged = { ...m, ...b, params: b.params ?? m.params };
    if (b.sql !== undefined || b.params !== undefined || b.valueColumn !== undefined || b.groupColumns !== undefined || b.serviceId !== undefined || b.queryId !== undefined) {
      await checkMonitor(req, { ...merged, serviceId: b.serviceId, queryId: b.queryId });
    }
    // alerts of the old definition no longer match what is evaluated
    const reset = !merged.enabled || (b.serviceId !== undefined && b.serviceId !== m.serviceId) || (b.groupColumns !== undefined && b.groupColumns.join('\u0000') !== m.groupColumns.join('\u0000'));
    if (reset) await resolveMonitorAlerts(ctx, m, merged.enabled ? 'monitor changed' : 'monitor disabled');
    const [row] = await ctx.db
      .update(explorerMonitors)
      .set({
        ...b,
        updatedAt: new Date(),
        ...(reset ? { state: {}, status: merged.enabled ? 'pending' : 'disabled' } : {}),
        ...(merged.enabled ? (m.enabled ? {} : { nextRunAt: new Date(), status: 'pending' }) : { nextRunAt: null }),
      })
      .where(eq(explorerMonitors.id, m.id))
      .returning();
    await audit(ctx, req, 'explorer.monitor.update', 'explorer_monitor', m.id, { fields: Object.keys(b) });
    return monitorView(row!, req);
  });

  app.delete('/explorer/monitors/:id', responder, async (req, reply) => {
    const m = await loadMonitor(req);
    if (!canEditOwned(req, m.ownerId)) throw forbidden('Only the owner or an admin can delete this monitor');
    await resolveMonitorAlerts(ctx, m, 'monitor deleted');
    await ctx.db.delete(explorerMonitors).where(eq(explorerMonitors.id, m.id));
    await audit(ctx, req, 'explorer.monitor.delete', 'explorer_monitor', m.id, { name: m.name });
    return reply.code(204).send();
  });

  /** Evaluates the monitor now: pages and resolves like a scheduled evaluation. */
  app.post('/explorer/monitors/:id/evaluate', responder, async (req) => {
    const m = await loadMonitor(req);
    if (!m.enabled) throw badRequest('The monitor is disabled');
    const out = await evaluateMonitor(ctx, m, Date.now(), 0);
    const [row] = await ctx.db.select().from(explorerMonitors).where(eq(explorerMonitors.id, m.id));
    return { ...out, monitor: row ? monitorView(row, req) : null };
  });

  /** Runs a monitor definition without saving or paging: the value of each group. */
  app.post('/explorer/monitors/preview', viewer, async (req) => {
    const b = parse(previewBody, req.body);
    const now = Date.now();
    const result = await runSqlQuery(ctx, {
      sql: b.sql,
      params: b.params,
      from: now - b.rangeMinutes * 60_000,
      to: now,
      limit: 5000,
      role: req.user!.role,
      userId: req.user!.id,
      source: 'monitor',
      audit: false,
      now,
    });
    let groups;
    try {
      groups = groupValues(b, result);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
    return { columns: result.columns, rows: result.rows.slice(0, 200), stats: result.stats, groups: groups.slice(0, 500), breaching: groups.filter((g) => g.breach).length };
  });
};

async function loadUserTablesRows(ctx: Parameters<typeof getUserTable>[0]): Promise<UserTableRow[]> {
  return ctx.db.select().from(explorerReferenceTables).orderBy(asc(explorerReferenceTables.schema), asc(explorerReferenceTables.name));
}

/** Root-level routes: none (everything lives under /api/v1). */
export const explorerRootRoutes: Routes = () => {};
