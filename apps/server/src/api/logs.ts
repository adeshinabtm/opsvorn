// Logs API under /api/v1/logs: search, histogram, facets, fields, patterns, analytics, single logs
// and their context, live tail (SSE), pipelines and saved views.
import type { ServerResponse } from 'node:http';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { requireRole } from '../auth';
import { logPipelines, logs, logSavedViews, users } from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import type { LogPipeline, LogProcessor, LogSavedView } from '../shared/logs';
import { aggregateLogs } from '../telemetry/logs/aggregate';
import { type LogEntryRow, LOG_ENTRY_COLUMNS, rowToEntry } from '../telemetry/logs/entry';
import { clampRange, logWhere, parseLogQuery } from '../telemetry/logs/fields';
import { normalizeLog } from '../telemetry/logs/normalize';
import { invalidatePipelines, pipelineStats, previewPipeline } from '../telemetry/logs/pipelines';
import type { WorkingLog } from '../telemetry/logs/processors';
import { getLog, logContext, logFacets, logFields, logHistogram, logPatterns, searchLogs } from '../telemetry/logs/query';
import { startTailSession } from '../telemetry/logs/tail';
import { chartTimeout } from '../telemetry/search/timeout';
import {
  zAggregateRequest,
  zContextQuery,
  zFacetsRequest,
  zFieldsRequest,
  zHistogramRequest,
  zPatternsRequest,
  zPipelineCreate,
  zPipelinePatch,
  zPreviewRequest,
  zReorder,
  zSearchRequest,
  zTailQuery,
  zViewCreate,
  zViewPatch,
} from '../telemetry/logs/validation';
import { audit, clampInt, parse, pid, type Routes } from './helpers';

const DAY = 86_400_000;

type PipelineRow = typeof logPipelines.$inferSelect;
type Processors = (typeof logPipelines.$inferInsert)['processors'];

/** Logs query and management API under /api/v1. */
export const logsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ queries

  app.post('/logs/search', viewer, async (req) => searchLogs(ctx, parse(zSearchRequest, req.body)));
  app.post('/logs/histogram', viewer, async (req) => logHistogram(ctx, parse(zHistogramRequest, req.body)));
  app.post('/logs/facets', viewer, async (req) => logFacets(ctx, parse(zFacetsRequest, req.body)));
  app.get('/logs/fields', viewer, async (req) => logFields(ctx, parse(zFieldsRequest, req.query)));
  app.post('/logs/patterns', viewer, async (req) => logPatterns(ctx, parse(zPatternsRequest, req.body)));
  app.post('/logs/aggregate', viewer, async (req) => chartTimeout(ctx, (c) => aggregateLogs(c, parse(zAggregateRequest, req.body))));

  // ------------------------------------------------------------ live tail (SSE)

  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const res of streams) res.end();
    streams.clear();
  });

  app.get('/logs/tail', viewer, (req, reply) => {
    const { query } = parse(zTailQuery, req.query);
    // Parse before hijacking so a bad query is an ordinary 400 response.
    const node = parseLogQuery(query);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    streams.add(res);
    const stop = startTailSession(ctx, {
      node,
      query: query ?? '',
      sink: {
        event(name, data) {
          if (!res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        },
        comment(text) {
          if (!res.writableEnded) res.write(`: ${text}\n\n`);
        },
      },
    });
    res.on('close', () => {
      stop();
      streams.delete(res);
    });
  });

  // ------------------------------------------------------------ pipelines

  const toPipeline = (row: PipelineRow): LogPipeline => ({
    id: row.id,
    name: row.name,
    filter: row.filter,
    position: row.position,
    enabled: row.enabled,
    processors: row.processors as unknown as LogProcessor[],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    stats: pipelineStats(ctx, row.id),
  });
  const listPipelines = async () =>
    (await ctx.db.select().from(logPipelines).orderBy(asc(logPipelines.position), asc(logPipelines.createdAt))).map(toPipeline);
  const loadPipeline = async (id: string) => {
    const [row] = await ctx.db.select().from(logPipelines).where(eq(logPipelines.id, id));
    if (!row) throw notFound('Pipeline');
    return row;
  };

  app.get('/logs/pipelines', viewer, async () => listPipelines());

  app.post('/logs/pipelines', admin, async (req, reply) => {
    const body = parse(zPipelineCreate, req.body);
    const [last] = await ctx.db.select({ max: sql<number | null>`max(${logPipelines.position})` }).from(logPipelines);
    const [row] = await ctx.db
      .insert(logPipelines)
      .values({
        name: body.name,
        filter: body.filter.trim(),
        enabled: body.enabled,
        processors: body.processors as unknown as Processors,
        position: Number(last?.max ?? -1) + 1,
      })
      .returning();
    invalidatePipelines(ctx);
    await audit(ctx, req, 'log_pipeline.create', 'log_pipeline', row!.id, { name: body.name });
    return reply.code(201).send(toPipeline(row!));
  });

  app.post('/logs/pipelines/reorder', admin, async (req) => {
    const { ids } = parse(zReorder, req.body);
    if (new Set(ids).size !== ids.length) throw badRequest('Duplicate pipeline ids');
    const current = await ctx.db.select({ id: logPipelines.id }).from(logPipelines).orderBy(asc(logPipelines.position), asc(logPipelines.createdAt));
    const known = new Set(current.map((p) => p.id));
    const missing = ids.find((id) => !known.has(id));
    if (missing) throw badRequest(`Pipeline ${missing} does not exist`);
    // The listed pipelines first, in the given order, then the rest in their current order.
    const listed = new Set(ids);
    const order = [...ids, ...current.map((p) => p.id).filter((id) => !listed.has(id))];
    await ctx.db.transaction(async (tx) => {
      for (const [position, id] of order.entries()) await tx.update(logPipelines).set({ position }).where(eq(logPipelines.id, id));
    });
    invalidatePipelines(ctx);
    await audit(ctx, req, 'log_pipeline.reorder', 'log_pipeline', null, { ids: order });
    return listPipelines();
  });

  app.post('/logs/pipelines/preview', admin, async (req) => {
    const body = parse(zPreviewRequest, req.body);
    const now = Date.now();
    let samples: Array<{ id?: string; log: WorkingLog }>;
    if (body.logs?.length) {
      samples = body.logs.map((l) => ({ log: normalizeLog(l, now).log }));
    } else {
      const node = parseLogQuery(body.query ?? body.pipeline.filter ?? '');
      const range = clampRange(body.from ?? now - DAY, body.to ?? now + 1);
      const found = (await ctx.db
        .select(LOG_ENTRY_COLUMNS)
        .from(logs)
        .where(logWhere(node, range))
        .orderBy(desc(logs.ts), desc(logs.id))
        .limit(clampInt(body.limit, 10, 1, 50))) as LogEntryRow[];
      samples = found.map(rowToEntry).map((e) => ({
        id: e.id,
        log: {
          timestamp: Date.parse(e.timestamp),
          status: e.status,
          message: e.message,
          service: e.service,
          host: e.host,
          source: e.source,
          env: e.env,
          attributes: structuredClone(e.attributes),
          tags: { ...e.tags },
          traceId: e.traceId,
          spanId: e.spanId,
        },
      }));
    }
    return { results: previewPipeline(body.pipeline, samples) };
  });

  app.get('/logs/pipelines/:id', viewer, async (req) => toPipeline(await loadPipeline(pid(req))));

  app.patch('/logs/pipelines/:id', admin, async (req) => {
    const id = pid(req);
    await loadPipeline(id);
    const body = parse(zPipelinePatch, req.body);
    const patch: Partial<typeof logPipelines.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.filter !== undefined) patch.filter = body.filter.trim();
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.processors !== undefined) patch.processors = body.processors as unknown as Processors;
    const [row] = await ctx.db.update(logPipelines).set(patch).where(eq(logPipelines.id, id)).returning();
    invalidatePipelines(ctx);
    await audit(ctx, req, 'log_pipeline.update', 'log_pipeline', id, { fields: Object.keys(body) });
    return toPipeline(row!);
  });

  app.delete('/logs/pipelines/:id', admin, async (req, reply) => {
    const id = pid(req);
    const row = await loadPipeline(id);
    await ctx.db.delete(logPipelines).where(eq(logPipelines.id, id));
    invalidatePipelines(ctx);
    await audit(ctx, req, 'log_pipeline.delete', 'log_pipeline', id, { name: row.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ saved views

  const viewColumns = {
    id: logSavedViews.id,
    name: logSavedViews.name,
    query: logSavedViews.query,
    columns: logSavedViews.columns,
    timeRange: logSavedViews.timeRange,
    createdBy: users.name,
    createdAt: logSavedViews.createdAt,
    updatedAt: logSavedViews.updatedAt,
  };
  const selectViews = () => ctx.db.select(viewColumns).from(logSavedViews).leftJoin(users, eq(users.id, logSavedViews.createdBy));
  type ViewRow = Awaited<ReturnType<typeof selectViews>>[number];
  const toView = (r: ViewRow): LogSavedView => ({ ...r, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });
  const loadView = async (id: string): Promise<LogSavedView> => {
    const [row] = await selectViews().where(eq(logSavedViews.id, id));
    if (!row) throw notFound('View');
    return toView(row);
  };

  app.get('/logs/views', viewer, async () => (await selectViews().orderBy(asc(logSavedViews.name))).map(toView));

  app.post('/logs/views', responder, async (req, reply) => {
    const body = parse(zViewCreate, req.body);
    const [row] = await ctx.db
      .insert(logSavedViews)
      .values({ name: body.name, query: body.query.trim(), columns: body.columns, timeRange: body.timeRange, createdBy: req.user?.id ?? null })
      .returning({ id: logSavedViews.id });
    await audit(ctx, req, 'log_view.create', 'log_view', row!.id, { name: body.name });
    return reply.code(201).send(await loadView(row!.id));
  });

  app.patch('/logs/views/:id', responder, async (req) => {
    const id = pid(req);
    await loadView(id);
    const body = parse(zViewPatch, req.body);
    const patch: Partial<typeof logSavedViews.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.query !== undefined) patch.query = body.query.trim();
    if (body.columns !== undefined) patch.columns = body.columns;
    if (body.timeRange !== undefined) patch.timeRange = body.timeRange;
    await ctx.db.update(logSavedViews).set(patch).where(eq(logSavedViews.id, id));
    await audit(ctx, req, 'log_view.update', 'log_view', id, { fields: Object.keys(body) });
    return loadView(id);
  });

  app.delete('/logs/views/:id', responder, async (req, reply) => {
    const id = pid(req);
    const view = await loadView(id);
    await ctx.db.delete(logSavedViews).where(eq(logSavedViews.id, id));
    await audit(ctx, req, 'log_view.delete', 'log_view', id, { name: view.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ single logs (after the static routes)

  app.get('/logs/:id', viewer, async (req) => {
    const log = await getLog(ctx, (req.params as { id: string }).id);
    if (!log) throw notFound('Log');
    return log;
  });

  app.get('/logs/:id/context', viewer, async (req) => {
    const res = await logContext(ctx, (req.params as { id: string }).id, parse(zContextQuery, req.query));
    if (!res) throw notFound('Log');
    return res;
  });
};
