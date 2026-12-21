// Generated metrics (/api/v1/generated-metrics): definitions, previews on retained data, backfills,
// field suggestions and usage. See docs/generated-metrics.md.
import { isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { genmetricDefinitions } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import {
  type GenMetricDetail,
  type GenMetricInput,
  GENMETRIC_LIMITS,
  GENMETRIC_MEASURES,
  GENMETRIC_RUM_EVENTS,
  GENMETRIC_SOURCES,
  type GenMetricListItem,
  type GenMetricStatus,
} from '../shared/genmetrics';
import { cancelBackfill, startBackfill } from '../telemetry/genmetrics/backfill';
import { createDefinition, type DefinitionRow, deleteDefinition, GenMetricInputError, getRow, listRows, toApi, updateDefinition } from '../telemetry/genmetrics/definitions';
import { reloadGenMetrics } from '../telemetry/genmetrics/live';
import { previewGenMetric } from '../telemetry/genmetrics/preview';
import { fieldSuggestions } from '../telemetry/genmetrics/suggest';
import { type GenMetricUsageSummary, usageHours, usageSummaries } from '../telemetry/genmetrics/usage';
import { audit, parse, pid, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A definition shows "over limit" while it folded groups into `other` within this window. */
const OVER_LIMIT_SHOWN_MS = 2 * HOUR;
const MAX_DEFINITIONS = 1000;
const MAX_BACKFILL_HOURS = GENMETRIC_LIMITS.backfillMaxMs / HOUR;

const measureSchema = z.object({
  type: z.enum(GENMETRIC_MEASURES),
  field: z.string().trim().max(300).nullable().optional(),
  percentiles: z.boolean().optional(),
  entryOnly: z.boolean().optional(),
  rumEvent: z.enum(GENMETRIC_RUM_EVENTS).nullable().optional(),
  includeSynthetic: z.boolean().optional(),
});

const zGroupBy = z.array(z.string().trim().min(1).max(100)).max(GENMETRIC_LIMITS.maxGroupBy, `Group by at most ${GENMETRIC_LIMITS.maxGroupBy} fields`);

const shapeFields = {
  query: z.string().max(GENMETRIC_LIMITS.maxQueryLength, `Keep the query under ${GENMETRIC_LIMITS.maxQueryLength} characters`).default(''),
  measure: measureSchema,
  groupBy: zGroupBy.default([]),
  cardinalityLimit: z.number().int().min(1).max(GENMETRIC_LIMITS.maxCardinality).optional(),
};

const metaFields = {
  unit: z.string().trim().max(50).nullable().optional(),
  description: z.string().max(GENMETRIC_LIMITS.maxDescription).nullable().optional(),
  owner: z.string().trim().max(200).nullable().optional(),
  enabled: z.boolean().optional(),
};

const zHours = z.number().min(0).max(MAX_BACKFILL_HOURS, `Backfill at most ${MAX_BACKFILL_HOURS / 24} days`);

const createSchema = z.object({
  name: z.string().trim().min(1, 'Name the metric').max(200),
  source: z.enum(GENMETRIC_SOURCES),
  ...shapeFields,
  ...metaFields,
  /** Recompute this many hours of retained data before the metric was created (0 = none). */
  backfill: z.object({ hours: zHours }).nullable().optional(),
});

const patchSchema = z.object({
  query: z.string().max(GENMETRIC_LIMITS.maxQueryLength, `Keep the query under ${GENMETRIC_LIMITS.maxQueryLength} characters`).optional(),
  measure: measureSchema.optional(),
  // No defaults here: zod applies defaults inside optional fields, which would reset what the patch omits.
  groupBy: zGroupBy.optional(),
  cardinalityLimit: shapeFields.cardinalityLimit,
  ...metaFields,
});

const previewSchema = z.object({
  source: z.enum(GENMETRIC_SOURCES),
  ...shapeFields,
  from: z.number().finite().nonnegative().optional(),
  to: z.number().finite().nonnegative().optional(),
});

const fieldsQuery = z.object({ source: z.enum(GENMETRIC_SOURCES), rumEvent: z.enum(GENMETRIC_RUM_EVENTS).optional() });
const backfillSchema = z.object({ hours: zHours.optional() });

function statusOf(row: DefinitionRow, now: number): GenMetricStatus {
  if (!row.enabled) return 'disabled';
  if (row.backfillState === 'pending' || row.backfillState === 'running') return 'backfilling';
  if (row.overLimitAt && new Date(row.overLimitAt).getTime() >= now - OVER_LIMIT_SHOWN_MS) return 'over_limit';
  return 'active';
}

const EMPTY_USAGE: GenMetricUsageSummary = { series: 0, eventsPerDay: 0, sparkline: new Array<number>(24).fill(0) };

function listItem(row: DefinitionRow, usage: GenMetricUsageSummary | undefined, now: number): GenMetricListItem {
  const u = usage ?? EMPTY_USAGE;
  return { ...toApi(row), status: statusOf(row, now), series: u.series, eventsPerDay: u.eventsPerDay, sparkline: u.sparkline };
}

/** Maps engine validation errors to HTTP errors. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GenMetricInputError) throw err.conflict ? conflict(err.message) : badRequest(err.message);
    throw err;
  }
}

function describe(row: DefinitionRow): Record<string, unknown> {
  return { name: row.name, source: row.source, query: row.query, measure: row.measure, groupBy: row.groupBy, enabled: row.enabled };
}

export const genmetricsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  const load = async (req: FastifyRequest) => {
    const row = await getRow(ctx, pid(req));
    if (!row) throw notFound('Generated metric');
    return row;
  };
  const item = async (c: Ctx, row: DefinitionRow) => {
    const now = Date.now();
    return listItem(row, (await usageSummaries(c, now)).get(row.id), now);
  };

  app.get('/generated-metrics', viewer, async () => {
    const now = Date.now();
    const [rows, usage] = await Promise.all([listRows(ctx), usageSummaries(ctx, now)]);
    return rows.map((r) => listItem(r, usage.get(r.id), now));
  });

  /** Fields of recent events with their top values, for the editor's query box and group-by picker. */
  app.get('/generated-metrics/fields', viewer, async (req) => {
    const q = parse(fieldsQuery, req.query);
    return fieldSuggestions(ctx, q.source, { rumEvent: q.rumEvent ?? null });
  });

  /** What a definition would produce over retained data (default: the last 15 minutes). Nothing is written. */
  app.post('/generated-metrics/preview', viewer, async (req) => {
    const { from, to, ...input } = parse(previewSchema, req.body);
    return guarded(() => previewGenMetric(ctx, input, { from, to }));
  });

  app.get('/generated-metrics/:id', viewer, async (req): Promise<GenMetricDetail> => {
    const row = await load(req);
    const now = Date.now();
    const [metric, usage] = await Promise.all([item(ctx, row), usageHours(ctx, row.id, now - 7 * DAY, now + HOUR)]);
    return { metric, usage };
  });

  app.post('/generated-metrics', responder, async (req, reply) => {
    const body = parse(createSchema, req.body);
    if ((await ctx.db.$count(genmetricDefinitions, isNull(genmetricDefinitions.deletedAt))) >= MAX_DEFINITIONS) {
      throw conflict(`At most ${MAX_DEFINITIONS} generated metrics are supported`);
    }
    const { backfill, ...rest } = body;
    const input: GenMetricInput = rest;
    const hours = backfill?.hours ?? 0;
    const row = await guarded(() => createDefinition(ctx, input, req.user?.id ?? null, hours > 0 ? { ms: hours * HOUR } : null));
    await audit(ctx, req, 'create', 'generated_metric', row.id, { ...describe(row), backfillHours: hours });
    await reloadGenMetrics(ctx);
    reply.code(201);
    return item(ctx, row);
  });

  app.patch('/generated-metrics/:id', responder, async (req) => {
    const before = await load(req);
    const patch = parse(patchSchema, req.body);
    const { row, shapeChanged } = await guarded(() => updateDefinition(ctx, before.id, patch));
    await audit(ctx, req, 'update', 'generated_metric', row.id, { fields: Object.keys(patch), shapeChanged, ...describe(row) });
    await reloadGenMetrics(ctx);
    return { ...(await item(ctx, row)), shapeChanged };
  });

  app.delete('/generated-metrics/:id', responder, async (req) => {
    const before = await load(req);
    const row = await deleteDefinition(ctx, before.id);
    if (!row) throw notFound('Generated metric');
    await audit(ctx, req, 'delete', 'generated_metric', row.id, describe(row));
    await reloadGenMetrics(ctx);
    return { ok: true };
  });

  /** Recomputes retained data from before the metric was created (or extends an earlier backfill). */
  app.post('/generated-metrics/:id/backfill', responder, async (req) => {
    const before = await load(req);
    const { hours } = parse(backfillSchema, req.body ?? {});
    const ms = (hours ?? GENMETRIC_LIMITS.backfillDefaultMs / HOUR) * HOUR;
    if (ms <= 0) throw badRequest('Choose how many hours to backfill');
    const row = await guarded(() => startBackfill(ctx, before, ms));
    await audit(ctx, req, 'backfill', 'generated_metric', row.id, { name: row.name, from: row.backfillFrom, to: row.backfillTo });
    return item(ctx, row);
  });

  app.post('/generated-metrics/:id/backfill/cancel', responder, async (req) => {
    const before = await load(req);
    const row = await guarded(() => cancelBackfill(ctx, before));
    await audit(ctx, req, 'backfill_cancel', 'generated_metric', row.id, { name: row.name });
    return item(ctx, row);
  });
};

/** No root-level routes: generated metrics are fed by the ingest paths' taps. */
export const genmetricsRootRoutes: Routes = () => {};
