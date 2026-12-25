import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { MAX_RETURNED_SERIES, type MetricQueryRequest } from '../shared/metrics';
import { MAX_EXPRESSION_LENGTH } from '../shared/metrics-query';
import { METRIC_KINDS } from '../shared/telemetry';
import {
  CatalogInputError,
  listMetricNames,
  suggestMetricNames,
  metricCatalog,
  metricDetail,
  metricTagKeys,
  metricTagValues,
  metricVolume,
  updateMetricMetadata,
} from '../telemetry/metrics/catalog';
import { loadMetricInfo, MetricRequestError, runMetricQuery } from '../telemetry/metrics/query';
import { audit, clampInt, parse, type Routes } from './helpers';

/** Epoch milliseconds, a numeric string or an ISO timestamp. */
const zTime = z.union([z.number(), z.string().trim().min(1)]).transform((v, c) => {
  const n = typeof v === 'number' ? v : /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) {
    c.addIssue({ code: 'custom', message: 'Expected epoch milliseconds or an ISO timestamp' });
    return z.NEVER;
  }
  return n;
});
const zExpression = z.string().max(MAX_EXPRESSION_LENGTH);
const zMetricName = z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,199}$/, 'Invalid metric name');

const querySchema = z.object({
  query: zExpression.optional(),
  queries: z.record(z.string().max(40), zExpression).optional(),
  formulas: z
    .array(z.union([zExpression, z.object({ expression: zExpression, alias: z.string().trim().max(200).nullish() })]))
    .max(10)
    .optional(),
  hidden: z.array(z.string().max(40)).max(20).optional(),
  from: zTime.optional(),
  to: zTime.optional(),
  step: z.number().positive().max(30 * 86_400_000).optional(),
  maxSeries: z.number().int().min(1).max(MAX_RETURNED_SERIES).optional(),
});

const getQuerySchema = z.object({
  q: zExpression,
  from: zTime.optional(),
  to: zTime.optional(),
  step: z.coerce.number().positive().max(30 * 86_400_000).optional(),
  maxSeries: z.coerce.number().int().min(1).max(MAX_RETURNED_SERIES).optional(),
});

const metadataSchema = z
  .object({
    type: z.enum(METRIC_KINDS).optional(),
    unit: z.string().trim().max(50).nullish(),
    description: z.string().trim().max(2000).nullish(),
  })
  .refine((b) => b.type !== undefined || b.unit !== undefined || b.description !== undefined, 'Nothing to update');

const DEFAULT_RANGE_MS = 3_600_000;

/** Metric queries, catalog and metadata under /api/v1/metrics. */
export const metricsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const run = async (reply: FastifyReply, req: Omit<MetricQueryRequest, 'from' | 'to'> & { from?: number; to?: number }) => {
    const to = req.to ?? Date.now();
    const from = req.from ?? to - DEFAULT_RANGE_MS;
    try {
      return await runMetricQuery(ctx, { ...req, from, to });
    } catch (err) {
      if (err instanceof MetricRequestError) return reply.code(400).send({ error: err.message, position: err.position, query: err.query ?? undefined });
      throw err;
    }
  };

  app.post('/metrics/query', viewer, async (req, reply) => run(reply, parse(querySchema, req.body)));

  app.get('/metrics/query', viewer, async (req, reply) => {
    const { q, ...rest } = parse(getQuerySchema, req.query);
    return run(reply, { query: q, ...rest });
  });

  app.get('/metrics/names', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    // Monitor drafts can name a metric before its first sample. Don't load the full detail drawer for the type.
    if (q.exact !== undefined) {
      const name = parse(zMetricName, q.exact);
      const meta = (await loadMetricInfo(ctx, [name])).get(name);
      return meta ? [{ name, type: meta.type, unit: meta.unit }] : [];
    }
    if (q.suggest !== undefined) return suggestMetricNames(ctx, { limit: clampInt(q.limit, 20, 1, 100) });
    return listMetricNames(ctx, {
      q: (q.q ?? '').slice(0, 200),
      limit: clampInt(q.limit, 20, 1, 100),
      hours: clampInt(q.hours, 24, 1, 24 * 30),
    });
  });

  app.get('/metrics/catalog', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    try {
      return await metricCatalog(ctx, {
        q: (q.q ?? '').slice(0, 200),
        tag: (q.tag ?? '').slice(0, 1000),
        limit: clampInt(q.limit, 50, 1, 200),
        cursor: q.cursor ? q.cursor.slice(0, 200) : null,
      });
    } catch (err) {
      if (err instanceof CatalogInputError) throw badRequest(err.message);
      throw err;
    }
  });

  app.get('/metrics/tags', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const metric = q.metric ? parse(zMetricName, q.metric) : undefined;
    const search = (q.q ?? '').slice(0, 200);
    const limit = clampInt(q.limit, 100, 1, 500);
    if (q.key) {
      const key = q.key.slice(0, 100);
      return { metric: metric ?? null, key, values: await metricTagValues(ctx, { metric, key, q: search, limit }) };
    }
    return { metric: metric ?? null, keys: await metricTagKeys(ctx, { metric, q: search, limit }) };
  });

  app.get('/metrics/volume', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return metricVolume(ctx, { limit: clampInt(q.limit, 50, 1, 200) });
  });

  app.get('/metrics/:name', viewer, async (req) => {
    const name = parse(zMetricName, (req.params as { name?: string }).name);
    const detail = await metricDetail(ctx, name);
    if (!detail) throw notFound('Metric');
    return detail;
  });

  app.patch('/metrics/:name/metadata', admin, async (req) => {
    const name = parse(zMetricName, (req.params as { name?: string }).name);
    const body = parse(metadataSchema, req.body);
    const patch = {
      type: body.type,
      unit: body.unit === undefined ? undefined : body.unit || null,
      description: body.description === undefined ? undefined : body.description || null,
    };
    const detail = await updateMetricMetadata(ctx, name, patch);
    if (!detail) throw notFound('Metric');
    await audit(ctx, req, 'metric.metadata.update', 'metric', name, patch);
    return detail;
  });
};
