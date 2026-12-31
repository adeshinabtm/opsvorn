// Database Monitoring API under /api/v1/databases: instances (admin, the connection string is write-only),
// query metrics, explain plans, live activity and session samples, recommendations and data monitors.
import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { dbmInstances, dbmMonitors, dbmRecommendations } from '../db/schema';
import { badRequest, conflict, errorMessage, notFound } from '../lib/util';
import { DBM_MAX_DATABASES, DBM_MONITOR_KINDS, DBM_QUERY_SORTS, DBM_RECOMMENDATION_KINDS, type DbmMonitorInput } from '../shared/dbm';
import { collectInstance, loadInstances } from '../telemetry/dbm/collect';
import { chosenLocation } from '../runner/calls';
import { connectionOf, normalizeOptions, testConnection } from '../telemetry/dbm/instances';
import { createInstance, createMonitor, deleteInstance, deleteMonitor, updateInstance, updateMonitor } from '../telemetry/dbm/manage';
import { runMonitor } from '../telemetry/dbm/monitors';
import {
  activity,
  getInstance,
  getMonitor,
  getRecommendation,
  instanceMetrics,
  listInstances,
  listMonitors,
  listPlanChanges,
  listQueries,
  listRecommendations,
  listSamples,
  monitorResults,
  overview,
  planDetail,
  queryDetail,
  tablesOf,
} from '../telemetry/dbm/read';
import { runRecommendations } from '../telemetry/dbm/recommend';
import { audit, parse, pid, type Routes, zId, zSeverity } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_RANGE = 30 * DAY;

const zMs = z.coerce.number().finite().nonnegative();
const zRange = z.object({ from: zMs.optional(), to: zMs.optional() });
const zText = (max: number) => z.string().trim().max(max);
const zOptId = zId.optional().or(z.literal('').transform(() => undefined));

/** `to` defaults to now and `from` to an hour earlier; ranges longer than 30 days keep their end. */
function range(q: { from?: number; to?: number }, def = HOUR): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - def;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) from = to - MAX_RANGE;
  return { from, to };
}

const zIdent = z.string().trim().min(1).max(128);
const zTags = z.record(z.string().trim().min(1).max(100), z.string().max(200)).refine((t) => Object.keys(t).length <= 30, 'At most 30 tags');
const zConnection = z.string().trim().min(1).max(4000);
const zOptions = z
  .object({
    collectStatements: z.boolean(),
    collectSamples: z.boolean(),
    explainPlans: z.boolean(),
    recommendations: z.boolean(),
    databases: z.array(zIdent).max(DBM_MAX_DATABASES),
    longRunningSec: z.number().int().min(1).max(86_400),
    idleInTransactionSec: z.number().int().min(1).max(86_400),
  })
  .partial();

/** Private location to connect from; null connects from Opsvorn. */
const zLocation = z.string().max(100).nullable().optional();

const zInstance = z.object({
  name: z.string().trim().min(1).max(100),
  connectionString: zConnection,
  locationId: zLocation,
  env: z.string().trim().max(50).nullable().optional(),
  tags: zTags.optional(),
  serviceId: zId.nullable().optional(),
  enabled: z.boolean().optional(),
  options: zOptions.optional(),
});
const zInstancePatch = zInstance.partial().extend({ connectionString: zConnection.optional().or(z.literal('')) });

const zMonitorConfig = z
  .object({
    maxAgeMinutes: z.number().positive().max(525_600),
    sensitivity: z.number().min(0.5).max(20),
    minRows: z.number().nonnegative().nullable(),
    maxRows: z.number().nonnegative().nullable(),
    estimate: z.boolean(),
    maxNullPct: z.number().min(0).max(100),
    windowColumn: zIdent.nullable(),
    windowMinutes: z.number().positive().max(525_600).nullable(),
    alertOnChange: z.boolean(),
  })
  .partial();

const zMonitor = z.object({
  instanceId: zId,
  name: z.string().trim().max(200).optional(),
  database: zIdent.nullable().optional(),
  schema: zIdent.optional(),
  table: zIdent,
  kind: z.enum(DBM_MONITOR_KINDS),
  column: zIdent.nullable().optional(),
  config: zMonitorConfig.optional(),
  intervalSec: z.number().int().min(60).max(86_400).optional(),
  severity: zSeverity.optional(),
  serviceId: zId.nullable().optional(),
  channelIds: z.array(zId).max(20).optional(),
  enabled: z.boolean().optional(),
});
const zMonitorPatch = zMonitor.omit({ instanceId: true }).partial();

const zSignature = z.object({ signature: z.string().regex(/^[0-9a-f]{6,64}$/i, 'Invalid query signature') });

const zQueries = zRange.extend({
  instanceId: zOptId,
  database: zText(128).optional(),
  search: zText(500).optional(),
  sort: z.enum(DBM_QUERY_SORTS).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const zSamples = zRange.extend({
  instanceId: zOptId,
  signature: zText(64).optional(),
  waitGroup: zText(50).optional(),
  state: zText(50).optional(),
  search: zText(500).optional(),
  minDurationMs: z.coerce.number().nonnegative().optional(),
  sort: z.enum(['time', 'duration']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const zBool = z
  .enum(['1', '0', 'true', 'false'])
  .transform((v) => v === '1' || v === 'true')
  .optional();

async function instanceRow(ctx: Parameters<Routes>[1]['ctx'], req: FastifyRequest) {
  const id = pid(req);
  const [row] = await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
  if (!row) throw notFound('Database instance');
  return row;
}

/** Audit metadata of an instance change: never the connection string, only where it points. */
function instanceAudit(body: { name?: string; connectionString?: string; enabled?: boolean; serviceId?: string | null; locationId?: string | null }, host?: string) {
  return {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(host ? { host } : {}),
    ...(body.connectionString ? { connectionChanged: true } : {}),
    ...(body.locationId !== undefined ? { location: body.locationId } : {}),
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    ...(body.serviceId !== undefined ? { serviceId: body.serviceId } : {}),
  };
}

export const databaseRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  app.get('/databases/overview', viewer, async (req) => overview(ctx, range(parse(zRange, req.query))));

  // ------------------------------------------------------------------ instances

  app.get('/databases/instances', viewer, async (req) => {
    const q = parse(z.object({ summary: zBool }), req.query);
    return { instances: await listInstances(ctx, { summary: q.summary ?? true }) };
  });

  app.post('/databases/instances/test', admin, async (req) => {
    const body = parse(z.object({ connectionString: zConnection, name: z.string().trim().max(100).optional(), locationId: zLocation }), req.body);
    return testConnection(ctx, body.connectionString, { name: body.name || 'test', locationId: await chosenLocation(ctx, body.locationId) });
  });

  app.post('/databases/instances', admin, async (req, reply) => {
    const body = parse(zInstance, req.body);
    const row = await createInstance(ctx, body);
    await audit(ctx, req, 'create', 'dbm_instance', row.id, instanceAudit(body, row.host));
    return reply.code(201).send(await getInstance(ctx, row.id));
  });

  app.get('/databases/instances/:id', viewer, async (req) => {
    const found = await getInstance(ctx, pid(req));
    if (!found) throw notFound('Database instance');
    return found;
  });

  app.put('/databases/instances/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(zInstancePatch, req.body);
    const row = await updateInstance(ctx, id, body);
    if (!row) throw notFound('Database instance');
    await audit(ctx, req, 'update', 'dbm_instance', id, instanceAudit(body, body.connectionString ? row.host : undefined));
    return getInstance(ctx, id);
  });

  app.delete('/databases/instances/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.select({ name: dbmInstances.name }).from(dbmInstances).where(eq(dbmInstances.id, id));
    if (!row || !(await deleteInstance(ctx, id))) throw notFound('Database instance');
    await audit(ctx, req, 'delete', 'dbm_instance', id, { name: row.name });
    return reply.code(204).send();
  });

  /** Tests the stored connection (the string itself never leaves the server). */
  app.post('/databases/instances/:id/test', responder, async (req) => {
    const row = await instanceRow(ctx, req);
    // A changed location in the form can be tried before saving it.
    const body = parse(z.object({ locationId: zLocation }).default({}), req.body ?? {});
    const locationId = body.locationId === undefined ? row.locationId : await chosenLocation(ctx, body.locationId);
    return testConnection(ctx, connectionOf(ctx, row), { instanceId: row.id, name: row.name, locationId });
  });

  /** Collects now (samples, statements and recommendations) instead of waiting for the loops. */
  app.post('/databases/instances/:id/collect', responder, async (req) => {
    const row = await instanceRow(ctx, req);
    if (!row.enabled) throw conflict('The instance is paused; enable it first');
    const [item] = await loadInstances(ctx, { id: row.id });
    if (!item) throw notFound('Database instance');
    const res = await collectInstance(ctx, item, ['samples', 'statements']);
    let recommendations: string | null = null;
    if (res.ok && normalizeOptions(row.options).recommendations) {
      const [fresh] = await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, row.id));
      if (fresh) recommendations = await runRecommendations(ctx, fresh).then((r) => r.error, errorMessage);
    }
    return { ok: res.ok, error: res.error, recommendationsError: recommendations, instance: await getInstance(ctx, row.id) };
  });

  app.get('/databases/instances/:id/metrics', viewer, async (req) => {
    const row = await instanceRow(ctx, req);
    return instanceMetrics(ctx, row.id, range(parse(zRange, req.query)));
  });

  /** Tables of a monitored database, read live (for the data monitor form). */
  app.get('/databases/instances/:id/tables', responder, async (req) => {
    const row = await instanceRow(ctx, req);
    const q = parse(z.object({ database: zText(128).optional() }), req.query);
    try {
      return { tables: await tablesOf(ctx, row, q.database || null) };
    } catch (err) {
      throw badRequest(`Could not list tables: ${errorMessage(err)}`);
    }
  });

  // ------------------------------------------------------------------ queries and plans

  app.get('/databases/queries', viewer, async (req) => {
    const q = parse(zQueries, req.query);
    return listQueries(ctx, { ...q, ...range(q) });
  });

  app.get('/databases/queries/:signature', viewer, async (req) => {
    const { signature } = parse(zSignature, req.params);
    const q = parse(zRange.extend({ instanceId: zOptId }), req.query);
    const found = await queryDetail(ctx, signature.toLowerCase(), { ...range(q), instanceId: q.instanceId ?? null, callers: true });
    if (!found) throw notFound('Query');
    return found;
  });

  app.get('/databases/plan-changes', viewer, async (req) => {
    const q = parse(zRange.extend({ instanceId: zOptId, limit: z.coerce.number().int().min(1).max(200).optional() }), req.query);
    return { changes: await listPlanChanges(ctx, { ...range(q, DAY), instanceId: q.instanceId ?? null, limit: q.limit }) };
  });

  app.get('/databases/plans/:id', viewer, async (req) => {
    const found = await planDetail(ctx, pid(req));
    if (!found) throw notFound('Plan');
    return found;
  });

  // ------------------------------------------------------------------ activity

  app.get('/databases/activity', viewer, async (req) => {
    const q = parse(zRange.extend({ instanceId: zId, at: zMs.optional() }), req.query);
    const [row] = await ctx.db.select({ id: dbmInstances.id }).from(dbmInstances).where(eq(dbmInstances.id, q.instanceId));
    if (!row) throw notFound('Database instance');
    return activity(ctx, { instanceId: q.instanceId, ...range(q), ...(q.at ? { at: q.at } : {}) });
  });

  app.get('/databases/samples', viewer, async (req) => {
    const q = parse(zSamples, req.query);
    return listSamples(ctx, { ...q, ...range(q) });
  });

  // ------------------------------------------------------------------ recommendations

  app.get('/databases/recommendations', viewer, async (req) => {
    const q = parse(
      z.object({ instanceId: zOptId, status: z.enum(['open', 'dismissed', 'resolved', 'all']).optional(), kind: z.enum(DBM_RECOMMENDATION_KINDS).optional() }),
      req.query,
    );
    return { recommendations: await listRecommendations(ctx, { instanceId: q.instanceId ?? null, status: q.status ?? 'open', kind: q.kind ?? null }) };
  });

  app.get('/databases/recommendations/:id', viewer, async (req) => {
    const found = await getRecommendation(ctx, pid(req));
    if (!found) throw notFound('Recommendation');
    return found;
  });

  for (const [action, status] of [
    ['dismiss', 'dismissed'],
    ['reopen', 'open'],
  ] as const) {
    app.post(`/databases/recommendations/:id/${action}`, responder, async (req) => {
      const id = pid(req);
      const found = await getRecommendation(ctx, id);
      if (!found) throw notFound('Recommendation');
      if (found.status === 'resolved') throw conflict('The recommendation is resolved');
      await ctx.db.update(dbmRecommendations).set({ status }).where(eq(dbmRecommendations.id, id));
      await audit(ctx, req, action, 'dbm_recommendation', id, { kind: found.kind, target: found.target });
      return getRecommendation(ctx, id);
    });
  }

  // ------------------------------------------------------------------ data monitors

  app.get('/databases/monitors', viewer, async (req) => {
    const q = parse(z.object({ instanceId: zOptId, state: z.enum(['ok', 'alert', 'learning', 'changed', 'no_data', 'error']).optional() }), req.query);
    return { monitors: await listMonitors(ctx, { instanceId: q.instanceId ?? null, state: q.state ?? null }) };
  });

  app.post('/databases/monitors', responder, async (req, reply) => {
    const body = parse(zMonitor, req.body) as DbmMonitorInput;
    const row = await createMonitor(ctx, body);
    await audit(ctx, req, 'create', 'dbm_monitor', row.id, { name: row.name, kind: row.kind, table: `${row.schemaName}.${row.tableName}` });
    return reply.code(201).send(await getMonitor(ctx, row.id));
  });

  app.get('/databases/monitors/:id', viewer, async (req) => {
    const found = await getMonitor(ctx, pid(req));
    if (!found) throw notFound('Data monitor');
    return found;
  });

  app.put('/databases/monitors/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(zMonitorPatch, req.body) as Partial<DbmMonitorInput>;
    const row = await updateMonitor(ctx, id, body);
    if (!row) throw notFound('Data monitor');
    await audit(ctx, req, 'update', 'dbm_monitor', id, { name: row.name, fields: Object.keys(body) });
    return getMonitor(ctx, id);
  });

  app.delete('/databases/monitors/:id', responder, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.select({ name: dbmMonitors.name }).from(dbmMonitors).where(eq(dbmMonitors.id, id));
    if (!row || !(await deleteMonitor(ctx, id))) throw notFound('Data monitor');
    await audit(ctx, req, 'delete', 'dbm_monitor', id, { name: row.name });
    return reply.code(204).send();
  });

  app.get('/databases/monitors/:id/results', viewer, async (req) => {
    const id = pid(req);
    const q = parse(zRange, req.query);
    if (!(await getMonitor(ctx, id))) throw notFound('Data monitor');
    return { results: await monitorResults(ctx, id, range(q, DAY)) };
  });

  /** Runs the check now; alerting and notifications behave as in the loop. */
  app.post('/databases/monitors/:id/run', responder, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.select().from(dbmMonitors).where(eq(dbmMonitors.id, id));
    if (!row) throw notFound('Data monitor');
    const result = await runMonitor(ctx, row);
    return { result, monitor: await getMonitor(ctx, id) };
  });
};

/** Database Monitoring has no root-level routes. */
export const databaseRootRoutes: Routes = () => {};
