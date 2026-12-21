import { z } from 'zod';
import { requireRole } from '../auth';
import { MEASURE_AGGS, QUERY_SOURCES } from '../shared/query';
import { MAX_QUERIES, runQueryRequest } from '../telemetry/query';
import { parse, type Routes } from './helpers';

const measureSchema = z.object({
  agg: z.enum(MEASURE_AGGS),
  field: z.string().trim().min(1).max(200).optional(),
});

export const telemetryQuerySchema = z.object({
  source: z.enum(QUERY_SOURCES),
  query: z.string().max(4000).default(''),
  groupBy: z.array(z.string().trim().min(1).max(200)).max(4).optional(),
  measure: measureSchema.optional(),
  entryOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

export const queryRequestSchema = z.object({
  queries: z
    .array(telemetryQuerySchema.extend({ name: z.string().max(20), hidden: z.boolean().optional() }))
    .min(1)
    .max(MAX_QUERIES),
  formulas: z
    .array(z.object({ formula: z.string().trim().min(1).max(1000), alias: z.string().trim().max(100).optional() }))
    .max(10)
    .optional(),
  from: z.number().int().nonnegative(),
  to: z.number().int().positive(),
  step: z.number().int().positive().optional(),
  maxPoints: z.number().int().min(1).max(1500).optional(),
});

/** Unified telemetry queries (metrics, logs, spans and formulas) for dashboards and monitors. */
export const queryRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  app.post('/telemetry/query', viewer, async (req) => runQueryRequest(ctx, parse(queryRequestSchema, req.body)));
};
