// Data observability API: data jobs, runs, datasets, lineage, data monitors and issues, warehouse
// connections and checks (under /api/v1/data), plus the OpenLineage intake (POST /api/v1/lineage,
// Marquez-compatible, so Airflow, dbt-ol, Spark, Dagster and Flink send to Opsvorn unchanged) and the
// dbt artifact upload (POST /api/v1/data/dbt/runs).
import { and, desc, eq, ilike, inArray, or, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { channels, dataobsCheckResults, dataobsChecks, dataobsConnections, dataobsDatasets, dataobsIssues, dataobsJobs, dataobsMonitors, dataobsRuns, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, forbidden, HttpError, notFound } from '../lib/util';
import {
  COLUMN_METRICS,
  COMPARATORS,
  DATA_MONITOR_TEMPLATES,
  DATA_MONITOR_TYPE_INFO,
  DATA_MONITOR_TYPES,
  DATA_RUN_STATES,
  WAREHOUSE_CHECK_INFO,
  WAREHOUSE_CHECK_TYPES,
  WAREHOUSE_KINDS,
  type DataMonitorConfig,
  type DbtIngestResult,
  type LineageIngestResult,
} from '../shared/dataobs';
import { SECRET_MASK } from '../shared/intake';
import { convertDbt, readDbtUpload } from '../telemetry/dataobs/dbt';
import { afterIngest } from '../telemetry/dataobs/hooks';
import { applyNormalized, ingestOpenLineage } from '../telemetry/dataobs/ingest';
import { impactOf, lineageGraph, parseNodeId } from '../telemetry/dataobs/lineage';
import { evaluateMonitors, monitorsByEntity, previewMonitor, resolveIssue, resolveMonitorIssues, type IssueRow, type MonitorRow } from '../telemetry/dataobs/monitors';
import { eventList } from '../telemetry/dataobs/openlineage';
import * as Q from '../telemetry/dataobs/queries';
import { normalizeCron } from '../telemetry/dataobs/util';
import { chosenLocation } from '../runner/calls';
import { checkCounts, checkSql, executeCheck, linkCheckDataset, runCheck, snapshotSchemas, testConnection, type CheckRow, type ConnectionRow } from '../telemetry/dataobs/warehouse';
import { decodeBody, intakeLimits, isJsonType, mediaType, parseJsonBody, registerRawBodies, unsupportedType } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { sealValue } from '../telemetry/intake/secrets';
import { audit, parse, pid, pnum, zId, zSeverity, type Routes } from './helpers';

const ZERO_ID = '00000000-0000-0000-0000-000000000000';
/** Events per OpenLineage request (clients send one at a time; backfills send batches). */
const MAX_BATCH = 5000;

// ------------------------------------------------------------------------------------------ input schemas

const zBool = z.preprocess((v) => (v === 'true' || v === '1' || v === 'yes' ? true : v === 'false' || v === '0' || v === 'no' ? false : v), z.boolean());
const zLimit = (def: number, max: number) => z.coerce.number().int().min(1).max(max).default(def);
const zText = (max: number) => z.string().trim().max(max);

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Milliseconds or an ISO timestamp from a query parameter. */
function queryTime(v: string | undefined, name: string): Date | undefined {
  if (v === undefined || v === '') return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(ms)) throw badRequest(`"${name}" must be milliseconds or an ISO timestamp`);
  return new Date(ms);
}

const zTarget = z.object({
  kind: z.enum(['job', 'dataset']),
  ids: z.array(zId).max(500).default([]),
  pattern: zText(300).default(''),
  integration: zText(60).optional(),
  topLevelOnly: z.boolean().optional(),
});

const zConfig = z.object({
  consecutive: z.number().int().min(1).max(100).optional(),
  cron: zText(120).optional(),
  timezone: zText(64).optional(),
  graceMinutes: z.number().min(0).max(7 * 1440).optional(),
  slaMinutes: z.number().min(1).max(7 * 1440).optional(),
  expectedEveryMinutes: z.number().min(1).max(31 * 1440).optional(),
  sensitivity: z.number().min(0.5).max(10).optional(),
  minRuns: z.number().int().min(2).max(200).optional(),
  window: z.number().int().min(3).max(200).optional(),
  direction: z.enum(['above', 'below', 'both']).optional(),
  maxHours: z.number().min(0.05).max(24 * 90).optional(),
  minRows: z.number().min(0).optional(),
  maxRows: z.number().min(0).optional(),
  includeAdditive: z.boolean().optional(),
  autoResolveHours: z.number().min(0.1).max(24 * 30).optional(),
  testPattern: zText(300).optional(),
  includeWarnings: z.boolean().optional(),
  column: zText(200).optional(),
  metric: z.enum(COLUMN_METRICS).optional(),
  op: z.enum(COMPARATORS).optional(),
  threshold: z.number().finite().optional(),
});

const monitorBody = z
  .object({
    name: zText(200).min(1, 'Name is required'),
    type: z.enum(DATA_MONITOR_TYPES),
    target: zTarget,
    config: zConfig.default({}),
    severity: zSeverity.default('warning'),
    serviceId: zId.nullable().default(null),
    channelIds: z.array(zId).max(20).default([]),
    enabled: z.boolean().default(true),
    template: zText(60).nullable().optional(),
  })
  .superRefine((m, c) => {
    const info = DATA_MONITOR_TYPE_INFO[m.type];
    if (info.kind !== m.target.kind) c.addIssue({ code: 'custom', path: ['target', 'kind'], message: `${info.label} monitors target ${info.kind}s` });
    if (m.type === 'column_threshold' && (!m.config.metric || !m.config.op || m.config.threshold === undefined)) {
      c.addIssue({ code: 'custom', path: ['config'], message: 'Column threshold monitors need a metric, a comparator and a threshold' });
    }
    if (m.config.cron && !normalizeCron(m.config.cron)) c.addIssue({ code: 'custom', path: ['config', 'cron'], message: `Invalid cron expression "${m.config.cron}"` });
    if (m.config.timezone && !validTimezone(m.config.timezone)) c.addIssue({ code: 'custom', path: ['config', 'timezone'], message: `Unknown time zone "${m.config.timezone}"` });
    if (m.config.minRows !== undefined && m.config.maxRows !== undefined && m.config.minRows > m.config.maxRows) {
      c.addIssue({ code: 'custom', path: ['config', 'minRows'], message: 'The minimum row count is above the maximum' });
    }
  });
type MonitorBody = z.infer<typeof monitorBody>;

const jobPatch = z.object({
  description: z.string().max(5000).optional(),
  owner: zText(200).optional(),
  schedule: zText(120).nullable().optional(),
  tags: z.array(zText(100).min(1)).max(50).optional(),
  expectedEveryMinutes: z.number().int().min(1).max(31 * 1440).nullable().optional(),
  slaMinutes: z.number().int().min(1).max(7 * 1440).nullable().optional(),
  /** Hand fields back to the producers (their facets overwrite them again). */
  reset: z.array(z.enum(['description', 'owner', 'schedule', 'tags'])).optional(),
});

const datasetPatch = z.object({
  description: z.string().max(5000).optional(),
  owner: zText(200).optional(),
  tags: z.array(zText(100).min(1)).max(50).optional(),
  reset: z.array(z.enum(['description', 'owner', 'tags'])).optional(),
});

const connectionBody = z.object({
  name: zText(200).min(1, 'Name is required'),
  kind: z.enum(WAREHOUSE_KINDS).default('postgres'),
  host: zText(255).min(1, 'Host is required'),
  port: z.coerce.number().int().min(1).max(65535).default(5432),
  database: zText(200).min(1, 'Database is required'),
  user: zText(200).min(1, 'User is required'),
  /** Private location to connect from; null connects from Opsvorn. */
  locationId: z.string().max(100).nullable().optional(),
  password: z.string().max(1000).optional(),
  ssl: z.enum(['disable', 'require', 'verify-full']).default('disable'),
  namespace: zText(300).optional(),
  schemas: z.array(zText(128).min(1)).max(50).default([]),
  snapshotEveryMinutes: z.coerce.number().int().min(0).max(7 * 1440).default(360),
});
type ConnectionBody = z.infer<typeof connectionBody>;

const checkBody = z
  .object({
    connectionId: zId,
    name: zText(200).min(1, 'Name is required'),
    type: z.enum(WAREHOUSE_CHECK_TYPES),
    table: zText(400).default(''),
    column: zText(200).default(''),
    sql: z.string().max(20_000).default(''),
    op: z.enum(COMPARATORS).optional(),
    threshold: z.number().finite(),
    everyMinutes: z.coerce.number().int().min(1).max(7 * 1440).default(60),
    enabled: z.boolean().default(true),
    severity: zSeverity.default('warning'),
    serviceId: zId.nullable().default(null),
    channelIds: z.array(zId).max(20).default([]),
  })
  .superRefine((c, issues) => {
    const info = WAREHOUSE_CHECK_INFO[c.type];
    if (c.type !== 'custom_sql' && !c.table) issues.addIssue({ code: 'custom', path: ['table'], message: 'Table is required' });
    if (info.needsColumn && !c.column) issues.addIssue({ code: 'custom', path: ['column'], message: 'Column is required' });
    if (c.type === 'custom_sql' && !c.sql.trim()) issues.addIssue({ code: 'custom', path: ['sql'], message: 'SQL is required' });
    const complete = c.type === 'custom_sql' ? Boolean(c.sql.trim()) : Boolean(c.table) && (!info.needsColumn || Boolean(c.column));
    if (complete) {
      try {
        checkSql(c);
      } catch (err) {
        issues.addIssue({ code: 'custom', path: [c.type === 'custom_sql' ? 'sql' : 'table'], message: err instanceof Error ? err.message : String(err) });
      }
    }
  });
type CheckBody = z.infer<typeof checkBody>;

const jobsQuery = z.object({
  q: zText(200).optional(),
  integration: zText(60).optional(),
  state: z.enum([...DATA_RUN_STATES, 'never']).optional(),
  topLevel: zBool.optional(),
  parentId: zId.optional(),
  sort: z.enum(['recent', 'name', 'failing']).optional(),
  limit: zLimit(100, 500),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

const runsQuery = z.object({
  jobId: zId.optional(),
  withChildren: zBool.optional(),
  state: z.enum(DATA_RUN_STATES).optional(),
  integration: zText(60).optional(),
  q: zText(200).optional(),
  topLevel: zBool.optional(),
  since: z.string().optional(),
  before: z.string().optional(),
  limit: zLimit(100, 500),
});

const datasetsQuery = z.object({
  q: zText(200).optional(),
  platform: zText(60).optional(),
  health: z.enum(['ok', 'stale', 'failing', 'unknown']).optional(),
  sort: z.enum(['name', 'updated', 'stale']).optional(),
  limit: zLimit(100, 500),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

const lineageQuery = z.object({
  focus: zText(100).optional(),
  depth: z.coerce.number().int().min(1).max(10).optional(),
  q: zText(200).optional(),
  integration: zText(60).optional(),
  collapse: zBool.optional(),
  limit: z.coerce.number().int().min(10).max(500).optional(),
});

const issuesQuery = z.object({
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  monitorId: zId.optional(),
  checkId: zId.optional(),
  entityId: zText(100).optional(),
  limit: zLimit(100, 500),
});

const monitorsQuery = z.object({
  q: zText(200).optional(),
  type: z.enum(DATA_MONITOR_TYPES).optional(),
  state: z.enum(['ok', 'alert', 'no_data']).optional(),
  entityKind: z.enum(['job', 'dataset']).optional(),
  entityId: zId.optional(),
});

// ------------------------------------------------------------------------------------------ helpers

async function checkRefs(ctx: Ctx, serviceId: string | null, channelIds: string[]): Promise<void> {
  if (serviceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('Unknown service');
  }
  const ids = [...new Set(channelIds)];
  if (ids.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, ids));
    if (found.length !== ids.length) throw badRequest('Unknown notification channel');
  }
}

/** Drops empty values and normalizes the cron of a monitor config. */
function cleanConfig(cfg: DataMonitorConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = k === 'cron' ? (normalizeCron(v) ?? v) : v;
  }
  return out;
}

function monitorValues(m: MonitorBody) {
  const target: Record<string, unknown> = { kind: m.target.kind, ids: [...new Set(m.target.ids)], pattern: m.target.pattern };
  if (m.target.integration) target.integration = m.target.integration;
  if (m.target.topLevelOnly) target.topLevelOnly = true;
  return {
    name: m.name,
    type: m.type,
    target,
    config: cleanConfig(m.config),
    severity: m.severity,
    serviceId: m.serviceId,
    channelIds: [...new Set(m.channelIds)],
    enabled: m.enabled,
    template: m.template ?? null,
  };
}

async function loadMonitor(ctx: Ctx, id: string): Promise<MonitorRow> {
  const [m] = await ctx.db.select().from(dataobsMonitors).where(eq(dataobsMonitors.id, id));
  if (!m) throw notFound('Monitor');
  return m;
}

async function monitorOut(ctx: Ctx, id: string) {
  const [m] = await Q.toMonitors(ctx, [await loadMonitor(ctx, id)]);
  return m!;
}

/** Resolves the open issues of checks (before they or their connection are deleted, changed or disabled). */
async function resolveCheckIssues(ctx: Ctx, checkIds: string[], reason: string): Promise<void> {
  if (!checkIds.length) return;
  const open = await ctx.db
    .select()
    .from(dataobsIssues)
    .where(and(inArray(dataobsIssues.checkId, checkIds), eq(dataobsIssues.status, 'open')));
  for (const i of open) await resolveIssue(ctx, i, reason);
}

async function loadConnection(ctx: Ctx, id: string): Promise<ConnectionRow> {
  const [c] = await ctx.db.select().from(dataobsConnections).where(eq(dataobsConnections.id, id));
  if (!c) throw notFound('Connection');
  return c;
}

async function loadCheck(ctx: Ctx, id: string): Promise<CheckRow> {
  const [c] = await ctx.db.select().from(dataobsChecks).where(eq(dataobsChecks.id, id));
  if (!c) throw notFound('Check');
  return c;
}

async function checkOut(ctx: Ctx, id: string) {
  const check = await loadCheck(ctx, id);
  const [conn] = await ctx.db.select({ name: dataobsConnections.name }).from(dataobsConnections).where(eq(dataobsConnections.id, check.connectionId));
  return Q.toCheck(check, conn?.name ?? '');
}

async function connectionOut(ctx: Ctx, id: string) {
  const conn = await loadConnection(ctx, id);
  const counts = await checkCounts(ctx.db, [conn.id]);
  return Q.toConnection(conn, counts.get(conn.id) ?? 0);
}

/** The sealed secret to store: the mask (or no password) keeps the current one, '' clears it. */
function nextSecret(ctx: Ctx, password: string | undefined, current: string): string {
  if (password === undefined || password === SECRET_MASK) return current;
  return password ? sealValue(ctx.secret, password) : '';
}

function connectionValues(ctx: Ctx, body: ConnectionBody, currentSecret: string) {
  return {
    name: body.name,
    kind: body.kind,
    host: body.host,
    port: body.port,
    database: body.database,
    user: body.user,
    secret: nextSecret(ctx, body.password, currentSecret),
    ssl: body.ssl,
    namespace: (body.namespace ?? '').replace(/\/+$/, ''),
    schemas: [...new Set(body.schemas)],
    snapshotEveryMinutes: body.snapshotEveryMinutes,
  };
}

function requireCustomSqlRole(req: FastifyRequest, ...types: Array<string | undefined>): void {
  if (types.includes('custom_sql') && !hasRole(req.user, 'admin')) throw forbidden('Custom SQL checks require the admin role');
}

function checkValues(body: CheckBody) {
  const info = WAREHOUSE_CHECK_INFO[body.type];
  return {
    connectionId: body.connectionId,
    name: body.name,
    type: body.type,
    table: body.type === 'custom_sql' ? '' : body.table,
    column: info.needsColumn ? body.column : '',
    sql: body.type === 'custom_sql' ? body.sql.trim() : '',
    op: body.op ?? info.defaultOp,
    threshold: body.threshold,
    everyMinutes: body.everyMinutes,
    enabled: body.enabled,
    severity: body.severity,
    serviceId: body.serviceId,
    channelIds: [...new Set(body.channelIds)],
  };
}

async function runIdOf(ctx: Ctx, id: string): Promise<string | null> {
  const R = dataobsRuns;
  const [r] = await ctx.db
    .select({ runId: R.runId })
    .from(R)
    .where(Q.isUuid(id) ? or(eq(R.id, id), eq(R.runId, id)) : eq(R.runId, id))
    .limit(1);
  return r?.runId ?? null;
}

// ------------------------------------------------------------------------------------------ /api/v1/data

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const dataObsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ---- overview, setup, search

  app.get('/data/overview', viewer, async () => Q.overview(ctx));
  app.get('/data/setup', viewer, async () => Q.setupInfo(ctx));
  app.get('/data/search', viewer, async (req) => {
    const q = parse(z.object({ q: zText(200).default(''), limit: zLimit(10, 50) }), req.query);
    return Q.searchEntities(ctx, q.q, q.limit);
  });

  // ---- jobs

  app.get('/data/jobs', viewer, async (req) => Q.listJobs(ctx, parse(jobsQuery, req.query)));

  app.get('/data/jobs/:id', viewer, async (req) => {
    const detail = await Q.jobDetail(ctx, pid(req));
    if (!detail) throw notFound('Job');
    return detail;
  });

  app.patch('/data/jobs/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(jobPatch, req.body);
    const [job] = await ctx.db.select().from(dataobsJobs).where(eq(dataobsJobs.id, id));
    if (!job) throw notFound('Job');
    const manual = new Set(job.manual);
    const set: Partial<typeof dataobsJobs.$inferInsert> = { updatedAt: new Date() };
    if (body.description !== undefined) {
      set.description = body.description;
      manual.add('description');
    }
    if (body.owner !== undefined) {
      set.owner = body.owner;
      manual.add('owner');
    }
    if (body.schedule !== undefined) {
      const cron = body.schedule ? normalizeCron(body.schedule) : null;
      if (body.schedule && !cron) throw badRequest(`Invalid schedule "${body.schedule}" (use a cron expression or @hourly, @daily …)`);
      set.schedule = cron;
      manual.add('schedule');
    }
    if (body.tags !== undefined) {
      set.tags = [...new Set(body.tags)];
      manual.add('tags');
    }
    if (body.expectedEveryMinutes !== undefined) set.expectedEveryMinutes = body.expectedEveryMinutes;
    if (body.slaMinutes !== undefined) set.slaMinutes = body.slaMinutes;
    for (const k of body.reset ?? []) manual.delete(k);
    set.manual = [...manual];
    await ctx.db.update(dataobsJobs).set(set).where(eq(dataobsJobs.id, id));
    await audit(ctx, req, 'dataobs.job.update', 'dataobs_job', id, { name: job.name, fields: Object.keys(body) });
    if (body.schedule !== undefined || body.expectedEveryMinutes !== undefined || body.slaMinutes !== undefined) {
      await evaluateMonitors(ctx, { jobs: [id] }).catch(() => undefined);
    }
    return (await Q.jobDetail(ctx, id))!;
  });

  app.get('/data/jobs/:id/runs', viewer, async (req) => {
    const q = parse(z.object({ limit: zLimit(50, 500), withChildren: zBool.optional(), state: z.enum(DATA_RUN_STATES).optional() }), req.query);
    return { runs: await Q.listRuns(ctx, { jobId: pid(req), withChildren: q.withChildren, state: q.state, limit: q.limit }) };
  });

  app.get('/data/jobs/:id/durations', viewer, async (req) => {
    const q = parse(z.object({ limit: zLimit(120, 500) }), req.query);
    return { points: await Q.durationSeries(ctx, pid(req), q.limit) };
  });

  app.get('/data/jobs/:id/failures', viewer, async (req) => {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }), req.query);
    return { groups: await Q.failureGroups(ctx, { jobId: pid(req), days: q.days }) };
  });

  // ---- runs and failures

  app.get('/data/runs', viewer, async (req) => {
    const q = parse(runsQuery, req.query);
    return {
      runs: await Q.listRuns(ctx, {
        jobId: q.jobId,
        withChildren: q.withChildren,
        state: q.state,
        integration: q.integration,
        q: q.q,
        topLevel: q.topLevel,
        since: queryTime(q.since, 'since'),
        before: queryTime(q.before, 'before'),
        limit: q.limit,
      }),
    };
  });

  const runParams = z.object({ id: zText(200).min(1) });

  app.get('/data/runs/:id', viewer, async (req) => {
    const detail = await Q.runDetail(ctx, parse(runParams, req.params).id);
    if (!detail) throw notFound('Run');
    return detail;
  });

  app.get('/data/runs/:id/events', viewer, async (req) => {
    const runId = await runIdOf(ctx, parse(runParams, req.params).id);
    if (!runId) throw notFound('Run');
    return { events: await Q.runEvents(ctx, runId) };
  });

  app.get('/data/failures', viewer, async (req) => {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }), req.query);
    return { groups: await Q.failureGroups(ctx, { days: q.days }) };
  });

  // ---- datasets

  app.get('/data/datasets', viewer, async (req) => Q.listDatasets(ctx, parse(datasetsQuery, req.query)));

  app.get('/data/datasets/:id', viewer, async (req) => {
    const detail = await Q.datasetDetail(ctx, pid(req));
    if (!detail) throw notFound('Dataset');
    return detail;
  });

  app.patch('/data/datasets/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(datasetPatch, req.body);
    const [ds] = await ctx.db.select().from(dataobsDatasets).where(eq(dataobsDatasets.id, id));
    if (!ds) throw notFound('Dataset');
    const manual = new Set(ds.manual);
    const set: Partial<typeof dataobsDatasets.$inferInsert> = { updatedAt: new Date() };
    if (body.description !== undefined) {
      set.description = body.description;
      manual.add('description');
    }
    if (body.owner !== undefined) {
      set.owner = body.owner;
      manual.add('owner');
    }
    if (body.tags !== undefined) {
      set.tags = [...new Set(body.tags)];
      manual.add('tags');
    }
    for (const k of body.reset ?? []) manual.delete(k);
    set.manual = [...manual];
    await ctx.db.update(dataobsDatasets).set(set).where(eq(dataobsDatasets.id, id));
    await audit(ctx, req, 'dataobs.dataset.update', 'dataobs_dataset', id, { name: ds.name, fields: Object.keys(body) });
    return (await Q.datasetDetail(ctx, id))!;
  });

  // ---- lineage

  app.get('/data/lineage', viewer, async (req) => lineageGraph(ctx, parse(lineageQuery, req.query)));

  app.get('/data/lineage/impact', viewer, async (req) => {
    const q = parse(z.object({ node: zText(100), depth: z.coerce.number().int().min(1).max(20).optional(), max: z.coerce.number().int().min(1).max(1000).optional() }), req.query);
    if (!parseNodeId(q.node)) throw badRequest('"node" must be job:<id> or dataset:<id>');
    const impact = await impactOf(ctx, q.node, { maxDepth: q.depth, maxNodes: q.max });
    if (!impact) throw notFound('Lineage node');
    return impact;
  });

  // ---- monitors

  app.get('/data/monitors/templates', viewer, async () => ({ templates: DATA_MONITOR_TEMPLATES, types: DATA_MONITOR_TYPE_INFO }));

  app.get('/data/monitors', viewer, async (req) => {
    const q = parse(monitorsQuery, req.query);
    let list: MonitorRow[];
    if (q.entityKind && q.entityId) {
      if (q.entityKind === 'job') {
        const [j] = await ctx.db.select().from(dataobsJobs).where(eq(dataobsJobs.id, q.entityId));
        list = j ? await monitorsByEntity(ctx, 'job', j) : [];
      } else {
        const [d] = await ctx.db.select().from(dataobsDatasets).where(eq(dataobsDatasets.id, q.entityId));
        list = d ? await monitorsByEntity(ctx, 'dataset', d) : [];
      }
    } else {
      const conds: SQL[] = [];
      if (q.type) conds.push(eq(dataobsMonitors.type, q.type));
      if (q.state) conds.push(eq(dataobsMonitors.state, q.state));
      if (q.q) conds.push(ilike(dataobsMonitors.name, `%${q.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`));
      list = await ctx.db
        .select()
        .from(dataobsMonitors)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(dataobsMonitors.name)
        .limit(1000);
    }
    const rank: Record<string, number> = { alert: 0, no_data: 1, ok: 2 };
    const monitors = await Q.toMonitors(ctx, list);
    monitors.sort((a, b) => Number(b.enabled) - Number(a.enabled) || (rank[a.state] ?? 3) - (rank[b.state] ?? 3) || a.name.localeCompare(b.name));
    return { monitors };
  });

  app.post('/data/monitors/preview', viewer, async (req) => {
    const v = monitorValues(parse(monitorBody, req.body));
    return previewMonitor(ctx, { id: ZERO_ID, name: v.name, type: v.type, target: v.target, config: v.config, severity: v.severity });
  });

  app.get('/data/monitors/:id', viewer, async (req) => {
    const id = pid(req);
    const monitor = await monitorOut(ctx, id);
    return { monitor, issues: await Q.listIssues(ctx, { status: 'all', monitorId: id, limit: 100 }) };
  });

  app.post('/data/monitors', responder, async (req, reply) => {
    const m = parse(monitorBody, req.body);
    await checkRefs(ctx, m.serviceId, m.channelIds);
    const [row] = await ctx.db
      .insert(dataobsMonitors)
      .values({ ...monitorValues(m), state: 'no_data', stateReason: 'Not evaluated yet', createdBy: req.user?.id ?? null })
      .returning();
    await audit(ctx, req, 'dataobs.monitor.create', 'dataobs_monitor', row!.id, { name: m.name, type: m.type });
    if (m.enabled) await evaluateMonitors(ctx, { monitorIds: [row!.id] });
    return reply.code(201).send({ monitor: await monitorOut(ctx, row!.id) });
  });

  app.put('/data/monitors/:id', responder, async (req) => {
    const id = pid(req);
    const before = await loadMonitor(ctx, id);
    const m = parse(monitorBody, req.body);
    await checkRefs(ctx, m.serviceId, m.channelIds);
    const values = monitorValues(m);
    // A different rule or target makes the open issues meaningless: start over.
    const reset = before.type !== values.type || JSON.stringify(before.target) !== JSON.stringify(values.target);
    if (!m.enabled || reset) await resolveMonitorIssues(ctx, id, m.enabled ? 'the monitor was changed' : 'the monitor was disabled');
    await ctx.db
      .update(dataobsMonitors)
      .set({ ...values, updatedAt: new Date(), ...(m.enabled ? {} : { state: 'ok', stateReason: 'Disabled' }) })
      .where(eq(dataobsMonitors.id, id));
    await audit(ctx, req, 'dataobs.monitor.update', 'dataobs_monitor', id, { name: m.name, type: m.type, enabled: m.enabled });
    if (m.enabled) await evaluateMonitors(ctx, { monitorIds: [id] });
    return { monitor: await monitorOut(ctx, id) };
  });

  app.patch('/data/monitors/:id', responder, async (req) => {
    const id = pid(req);
    const before = await loadMonitor(ctx, id);
    const body = parse(z.object({ enabled: z.boolean() }), req.body);
    if (body.enabled !== before.enabled) {
      if (!body.enabled) await resolveMonitorIssues(ctx, id, 'the monitor was disabled');
      await ctx.db
        .update(dataobsMonitors)
        .set({ enabled: body.enabled, updatedAt: new Date(), ...(body.enabled ? {} : { state: 'ok', stateReason: 'Disabled' }) })
        .where(eq(dataobsMonitors.id, id));
      await audit(ctx, req, body.enabled ? 'dataobs.monitor.enable' : 'dataobs.monitor.disable', 'dataobs_monitor', id, { name: before.name });
      if (body.enabled) await evaluateMonitors(ctx, { monitorIds: [id] });
    }
    return { monitor: await monitorOut(ctx, id) };
  });

  app.delete('/data/monitors/:id', responder, async (req, reply) => {
    const id = pid(req);
    const before = await loadMonitor(ctx, id);
    await resolveMonitorIssues(ctx, id, 'the monitor was deleted');
    await ctx.db.delete(dataobsMonitors).where(eq(dataobsMonitors.id, id));
    await audit(ctx, req, 'dataobs.monitor.delete', 'dataobs_monitor', id, { name: before.name });
    return reply.code(204).send();
  });

  app.post('/data/monitors/:id/evaluate', responder, async (req) => {
    const id = pid(req);
    const m = await loadMonitor(ctx, id);
    if (!m.enabled) throw badRequest('The monitor is disabled');
    const summary = await evaluateMonitors(ctx, { monitorIds: [id] });
    return { monitor: await monitorOut(ctx, id), opened: summary.opened, resolved: summary.resolved };
  });

  // ---- issues

  app.get('/data/issues', viewer, async (req) => ({ issues: await Q.listIssues(ctx, parse(issuesQuery, req.query)) }));

  const loadIssue = async (id: number): Promise<IssueRow> => {
    const [i] = await ctx.db.select().from(dataobsIssues).where(eq(dataobsIssues.id, id));
    if (!i) throw notFound('Issue');
    return i;
  };

  app.get('/data/issues/:id', viewer, async (req) => {
    const [issue] = await Q.toIssues(ctx, [await loadIssue(pnum(req))]);
    return { issue: issue! };
  });

  app.post('/data/issues/:id/resolve', responder, async (req) => {
    const issue = await loadIssue(pnum(req));
    if (issue.status === 'open') {
      let channelIds: string[] = [];
      if (issue.monitorId) {
        const [m] = await ctx.db.select({ channelIds: dataobsMonitors.channelIds }).from(dataobsMonitors).where(eq(dataobsMonitors.id, issue.monitorId));
        channelIds = m?.channelIds ?? [];
      } else if (issue.checkId) {
        const [c] = await ctx.db.select({ channelIds: dataobsChecks.channelIds }).from(dataobsChecks).where(eq(dataobsChecks.id, issue.checkId));
        channelIds = c?.channelIds ?? [];
      }
      await resolveIssue(ctx, issue, `resolved by ${req.user?.name ?? 'a user'}`, channelIds);
      await audit(ctx, req, 'dataobs.issue.resolve', 'dataobs_issue', issue.id, { summary: issue.summary });
    }
    const [out] = await Q.toIssues(ctx, [await loadIssue(issue.id)]);
    return { issue: out! };
  });

  // ---- warehouse connections

  app.get('/data/connections', viewer, async () => {
    const list = await ctx.db.select().from(dataobsConnections).orderBy(dataobsConnections.name);
    const counts = await checkCounts(
      ctx.db,
      list.map((c) => c.id),
    );
    return { connections: list.map((c) => Q.toConnection(c, counts.get(c.id) ?? 0)) };
  });

  app.get('/data/connections/:id', viewer, async (req) => {
    const id = pid(req);
    const connection = await connectionOut(ctx, id);
    const checks = await ctx.db.select().from(dataobsChecks).where(eq(dataobsChecks.connectionId, id)).orderBy(dataobsChecks.name);
    return { connection, checks: checks.map((c) => Q.toCheck(c, connection.name)) };
  });

  app.post('/data/connections', admin, async (req, reply) => {
    const body = parse(connectionBody, req.body);
    const locationId = await chosenLocation(ctx, body.locationId);
    const [row] = await ctx.db.insert(dataobsConnections).values({ ...connectionValues(ctx, body, ''), locationId }).returning();
    await audit(ctx, req, 'dataobs.connection.create', 'dataobs_connection', row!.id, { name: body.name, host: body.host, database: body.database });
    return reply.code(201).send({ connection: await connectionOut(ctx, row!.id) });
  });

  app.put('/data/connections/:id', admin, async (req) => {
    const id = pid(req);
    const before = await loadConnection(ctx, id);
    const body = parse(connectionBody, req.body);
    const locationId = body.locationId === undefined ? before.locationId : await chosenLocation(ctx, body.locationId);
    await ctx.db
      .update(dataobsConnections)
      .set({ ...connectionValues(ctx, body, before.secret), locationId, updatedAt: new Date() })
      .where(eq(dataobsConnections.id, id));
    await audit(ctx, req, 'dataobs.connection.update', 'dataobs_connection', id, { name: body.name, passwordChanged: body.password !== undefined && body.password !== SECRET_MASK });
    return { connection: await connectionOut(ctx, id) };
  });

  app.delete('/data/connections/:id', admin, async (req, reply) => {
    const id = pid(req);
    const before = await loadConnection(ctx, id);
    const checks = await ctx.db.select({ id: dataobsChecks.id }).from(dataobsChecks).where(eq(dataobsChecks.connectionId, id));
    await resolveCheckIssues(
      ctx,
      checks.map((c) => c.id),
      'the connection was deleted',
    );
    await ctx.db.delete(dataobsConnections).where(eq(dataobsConnections.id, id));
    await audit(ctx, req, 'dataobs.connection.delete', 'dataobs_connection', id, { name: before.name });
    return reply.code(204).send();
  });

  // Unsaved settings ("Test connection" in the form); the stored password is used when `id` is given.
  app.post('/data/connections/test', admin, async (req) => {
    const body = parse(connectionBody.extend({ id: zId.optional() }), req.body);
    const saved = body.id ? await loadConnection(ctx, body.id) : null;
    const now = new Date();
    const pseudo: ConnectionRow = {
      id: ZERO_ID,
      ...connectionValues(ctx, body, saved?.secret ?? ''),
      locationId: body.locationId === undefined ? (saved?.locationId ?? null) : await chosenLocation(ctx, body.locationId),
      status: 'untested',
      lastTestedAt: null,
      lastError: null,
      lastSnapshotAt: null,
      tableCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    return testConnection(ctx, pseudo);
  });

  app.post('/data/connections/:id/test', responder, async (req) => {
    const id = pid(req);
    const result = await testConnection(ctx, await loadConnection(ctx, id));
    return { ...result, connection: await connectionOut(ctx, id) };
  });

  app.post('/data/connections/:id/snapshot', responder, async (req) => {
    const id = pid(req);
    const result = await snapshotSchemas(ctx, await loadConnection(ctx, id));
    await audit(ctx, req, 'dataobs.connection.snapshot', 'dataobs_connection', id, { tables: result.tables, changes: result.changes });
    return { ...result, connection: await connectionOut(ctx, id) };
  });

  // ---- warehouse checks

  app.get('/data/checks', viewer, async (req) => {
    const q = parse(z.object({ connectionId: zId.optional(), datasetId: zId.optional() }), req.query);
    const conds: SQL[] = [];
    if (q.connectionId) conds.push(eq(dataobsChecks.connectionId, q.connectionId));
    if (q.datasetId) conds.push(eq(dataobsChecks.datasetId, q.datasetId));
    const [list, conns] = await Promise.all([
      ctx.db
        .select()
        .from(dataobsChecks)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(dataobsChecks.name)
        .limit(2000),
      ctx.db.select({ id: dataobsConnections.id, name: dataobsConnections.name }).from(dataobsConnections),
    ]);
    const names = new Map(conns.map((c) => [c.id, c.name]));
    return { checks: list.map((c) => Q.toCheck(c, names.get(c.connectionId) ?? '')) };
  });

  app.get('/data/checks/:id', viewer, async (req) => {
    const id = pid(req);
    const check = await checkOut(ctx, id);
    const [results, issues] = await Promise.all([
      ctx.db.select().from(dataobsCheckResults).where(eq(dataobsCheckResults.checkId, id)).orderBy(desc(dataobsCheckResults.at)).limit(100),
      Q.listIssues(ctx, { status: 'all', checkId: id, limit: 50 }),
    ]);
    return { check, results: results.map(Q.toCheckResult), issues };
  });

  app.get('/data/checks/:id/results', viewer, async (req) => {
    const id = pid(req);
    await loadCheck(ctx, id);
    const q = parse(z.object({ limit: zLimit(100, 1000) }), req.query);
    const results = await ctx.db.select().from(dataobsCheckResults).where(eq(dataobsCheckResults.checkId, id)).orderBy(desc(dataobsCheckResults.at)).limit(q.limit);
    return { results: results.map(Q.toCheckResult) };
  });

  // Dry run of unsaved settings ("Run query" in the form): nothing is recorded and nobody is paged.
  app.post('/data/checks/preview', responder, async (req) => {
    const body = parse(checkBody, req.body);
    requireCustomSqlRole(req, body.type);
    const conn = await loadConnection(ctx, body.connectionId);
    const values = checkValues(body);
    const outcome = await executeCheck(ctx, conn, values);
    return { ...outcome, sql: checkSql(values).value };
  });

  app.post('/data/checks', responder, async (req, reply) => {
    const body = parse(checkBody, req.body);
    requireCustomSqlRole(req, body.type);
    const conn = await loadConnection(ctx, body.connectionId);
    await checkRefs(ctx, body.serviceId, body.channelIds);
    const values = checkValues(body);
    const datasetId = await linkCheckDataset(ctx.db, conn, values);
    const [row] = await ctx.db
      .insert(dataobsChecks)
      .values({ ...values, datasetId })
      .returning();
    await audit(ctx, req, 'dataobs.check.create', 'dataobs_check', row!.id, { name: body.name, type: body.type, connection: conn.name });
    return reply.code(201).send({ check: await checkOut(ctx, row!.id) });
  });

  app.put('/data/checks/:id', responder, async (req) => {
    const id = pid(req);
    const before = await loadCheck(ctx, id);
    const body = parse(checkBody, req.body);
    requireCustomSqlRole(req, before.type, body.type);
    const conn = await loadConnection(ctx, body.connectionId);
    await checkRefs(ctx, body.serviceId, body.channelIds);
    const values = checkValues(body);
    const changed = before.type !== values.type || before.table !== values.table || before.column !== values.column || before.sql !== values.sql || before.connectionId !== values.connectionId;
    if (!values.enabled || changed) await resolveCheckIssues(ctx, [id], values.enabled ? 'the check was changed' : 'the check was disabled');
    const datasetId = await linkCheckDataset(ctx.db, conn, values);
    await ctx.db
      .update(dataobsChecks)
      .set({ ...values, datasetId, updatedAt: new Date(), ...(changed ? { lastStatus: null, lastValue: null, lastMessage: '', lastRunAt: null } : {}) })
      .where(eq(dataobsChecks.id, id));
    await audit(ctx, req, 'dataobs.check.update', 'dataobs_check', id, { name: body.name, type: body.type, enabled: body.enabled });
    return { check: await checkOut(ctx, id) };
  });

  app.delete('/data/checks/:id', responder, async (req, reply) => {
    const id = pid(req);
    const before = await loadCheck(ctx, id);
    requireCustomSqlRole(req, before.type);
    await resolveCheckIssues(ctx, [id], 'the check was deleted');
    await ctx.db.delete(dataobsChecks).where(eq(dataobsChecks.id, id));
    await audit(ctx, req, 'dataobs.check.delete', 'dataobs_check', id, { name: before.name });
    return reply.code(204).send();
  });

  app.post('/data/checks/:id/run', responder, async (req) => {
    const id = pid(req);
    const check = await loadCheck(ctx, id);
    const result = await runCheck(ctx, check);
    return { check: await checkOut(ctx, id), result };
  });
};

// ------------------------------------------------------------------------------------------ intake

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const dataObsRootRoutes: Routes = (app, { ctx }) => {
  const limits = intakeLimits();
  // Raw bodies so gzip/deflate-compressed batches and large dbt artifacts are accepted (this scope only).
  registerRawBodies(app, limits);

  const readJson = async (req: FastifyRequest): Promise<unknown> => {
    const mt = mediaType(req);
    if (mt && !isJsonType(mt) && mt !== 'text/plain') throw unsupportedType(mt, 'application/json');
    const { buffer } = await decodeBody(req, limits);
    return parseJsonBody(buffer);
  };

  // OpenLineage HTTP transport (Marquez-compatible path): one event, an array or {events: [...]}.
  app.post('/api/v1/lineage', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
    await authenticateIntake(ctx, req);
    const events = eventList(await readJson(req));
    if (!events.length) throw badRequest('The request has no events');
    if (events.length > MAX_BATCH) throw new HttpError(413, `At most ${MAX_BATCH} events per request`);
    const out = await ingestOpenLineage(ctx, events);
    await afterIngest(ctx, out.touched);
    const result: LineageIngestResult = { accepted: out.accepted, duplicates: out.duplicates, rejected: out.rejected, ...(out.errors?.length ? { errors: out.errors } : {}) };
    if (!out.accepted && !out.duplicates && out.rejected) return reply.code(400).send({ error: out.errors?.[0] ?? 'No valid OpenLineage events', ...result });
    return reply.code(201).send(result);
  });

  // dbt artifacts: {run_results, manifest, catalog?} (query parameters: namespace, job, jobNamespace, schedule).
  app.post('/api/v1/data/dbt/runs', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
    await authenticateIntake(ctx, req);
    const upload = readDbtUpload(await readJson(req), (req.query ?? {}) as Record<string, unknown>);
    if (typeof upload === 'string') throw badRequest(upload);
    const conv = convertDbt(upload);
    if (typeof conv === 'string') throw badRequest(conv);
    const out = await applyNormalized(ctx, conv.events, conv.keyPrefix);
    await afterIngest(ctx, out.touched);
    const result: DbtIngestResult = {
      accepted: out.accepted,
      duplicates: out.duplicates,
      rejected: out.rejected,
      ...(out.errors?.length ? { errors: out.errors } : {}),
      invocationId: conv.invocationId,
      job: conv.job,
      runs: conv.runs,
      tests: conv.tests,
      failures: conv.failures,
    };
    return reply.code(201).send(result);
  });
};
