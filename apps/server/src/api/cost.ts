// Cloud Cost Management API under /api/v1/cost: billing imports and sources, the cost explorer,
// allocation rules, budgets, anomalies, unit economics, Opsvorn's own cost and settings.
//
// Roles: viewers read; responders manage rules, budgets, anomalies and unit metrics; admins manage
// billing data (uploads, URL imports, sources, sample data) and settings.
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, costAllocRules, costBudgets, costUnitMetrics, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, notFound } from '../lib/util';
import {
  addDays,
  COST_ANOMALY_STATUSES,
  COST_BUDGET_PERIODS,
  COST_FORMATS,
  COST_METRICS,
  COST_SOURCE_KINDS,
  COST_SPLIT_MODES,
  type CostBudget,
  type CostFilter,
  type CostRule,
  type CostRuleAction,
  type CostSettings,
  dayOf,
  isDay,
} from '../shared/cost';
import { listRules, nextRulePosition, previewMatch, reorderRules, runAllocation, toRule, unallocatedReport } from '../telemetry/cost/allocation';
import { detectAnomalies, getAnomaly, listAnomalies, setAnomalyStatus } from '../telemetry/cost/anomalies';
import { budgetStatus, evaluateBudgets, listBudgets, toBudget } from '../telemetry/cost/budgets';
import { costBounds } from '../telemetry/cost/data';
import { DEFAULT_DECODE_LIMITS } from '../telemetry/cost/decode';
import { costQueryCsv, dimensionValues, queryCost, tagKeys } from '../telemetry/cost/explorer';
import { commitImport, createImport, deleteImport, getImport, importFromUrl, ingestFile, listImports } from '../telemetry/cost/ingest';
import { syncCostMetrics } from '../telemetry/cost/metrics';
import { costOverview } from '../telemetry/cost/overview';
import { costRecommendations } from '../telemetry/cost/recommendations';
import { importSampleData } from '../telemetry/cost/sample';
import { loadCostSettings, saveCostSettings } from '../telemetry/cost/settings';
import { createSource, deleteSource, getSource, inspectSource, listSources, runSource, updateSource } from '../telemetry/cost/sources';
import { cleanFilter } from '../telemetry/cost/sqlbase';
import { getUnitMetric, listUnitMetrics, toUnitMetric, unitSeries } from '../telemetry/cost/unit';
import { opsvornCostReport } from '../telemetry/cost/opsvorn';
import { audit, parse, pid, type Routes, UUID_RE, zId } from './helpers';
import { telemetryQuerySchema } from './query';

// ---------------------------------------------------------------- schemas

const zDay = z.string().refine(isDay, 'Expected a day (YYYY-MM-DD)');
const zName = z.string().trim().min(1, 'A name is required').max(200);
const zText = (max: number) => z.string().trim().min(1).max(max);
const zList = (max = 100) => z.array(zText(200)).max(max);

const zFilter = z.record(z.string(), z.array(z.string().max(512)).max(500)).transform((f, c): CostFilter => {
  try {
    return cleanFilter(f);
  } catch (err) {
    c.addIssue({ code: 'custom', message: errorMessage(err) });
    return z.NEVER;
  }
});

const zRange = z.object({ from: zDay, to: zDay });
const zOptionalRange = z.object({ from: zDay.optional(), to: zDay.optional() });

const zMatch = z.object({
  providers: zList().optional(),
  accounts: zList().optional(),
  services: zList().optional(),
  categories: zList().optional(),
  regions: zList().optional(),
  chargeCategories: zList().optional(),
  tags: z
    .array(z.object({ key: zText(128), values: zList().optional() }))
    .max(20)
    .optional(),
  resource: z.string().trim().max(500).optional(),
  usageType: z.string().trim().max(500).optional(),
});

const zAction = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('assign'), team: z.string().trim().max(100).optional(), serviceId: zId.optional() }),
    z.object({ type: z.literal('from_tag'), teamTag: z.string().trim().max(128).optional(), serviceTag: z.string().trim().max(128).optional() }),
    z.object({
      type: z.literal('split'),
      dimension: z.enum(['team', 'service']),
      mode: z.enum(COST_SPLIT_MODES),
      targets: z.array(zText(100)).min(1, 'Add at least one target').max(100),
      weights: z.array(z.number().min(0).max(1e9)).max(100).optional(),
      query: telemetryQuerySchema.optional(),
    }),
  ])
  .superRefine((a, c) => {
    if (a.type === 'assign' && !a.team && !a.serviceId) c.addIssue({ code: 'custom', message: 'Assign a team, an Opsvorn service or both' });
    if (a.type === 'from_tag' && !a.teamTag && !a.serviceTag) c.addIssue({ code: 'custom', message: 'Name the tag holding the team, the service or both' });
    if (a.type !== 'split') return;
    if (new Set(a.targets).size !== a.targets.length) c.addIssue({ code: 'custom', path: ['targets'], message: 'Targets must be different' });
    if (a.dimension === 'service' && a.targets.some((t) => !UUID_RE.test(t))) c.addIssue({ code: 'custom', path: ['targets'], message: 'Service targets must be Opsvorn service ids' });
    if (a.mode === 'fixed') {
      const w = a.weights ?? [];
      if (w.length !== a.targets.length) c.addIssue({ code: 'custom', path: ['weights'], message: 'Give one percentage per target' });
      else if (!w.some((v) => v > 0)) c.addIssue({ code: 'custom', path: ['weights'], message: 'At least one percentage must be above zero' });
    }
    if (a.mode === 'proportional_metric' && !a.query) c.addIssue({ code: 'custom', path: ['query'], message: 'A telemetry query is required' });
  });

const zRule = z.object({
  name: zName,
  enabled: z.boolean().default(true),
  match: zMatch.default({}),
  action: zAction,
});

const zBudget = z.object({
  name: zName,
  filter: zFilter.default({}),
  period: z.enum(COST_BUDGET_PERIODS).default('monthly'),
  amount: z.number().positive('The amount must be above zero').max(1e12),
  metric: z.enum(COST_METRICS).default('effective'),
  thresholds: z.array(z.number().positive().max(1000)).max(10).default([50, 80, 100]),
  forecastAlerts: z.boolean().default(true),
  channelIds: z.array(zId).max(20).default([]),
  pageServiceId: zId.nullable().default(null),
  enabled: z.boolean().default(true),
});

const zUnitMetric = z.object({
  name: zName,
  query: telemetryQuerySchema,
  unit: z.string().trim().min(1).max(50).default('unit'),
  filter: zFilter.default({}),
  metric: z.enum(COST_METRICS).default('effective'),
  target: z.number().positive().max(1e9).nullable().default(null),
});

const zFormat = z.enum(['auto', ...COST_FORMATS]);

const zSourceConfig = z.object({
  url: z.string().trim().max(2000).optional(),
  bucket: z.string().trim().max(222).optional(),
  prefix: z.string().max(1024).optional(),
  region: z.string().trim().max(50).optional(),
  endpoint: z.string().trim().max(500).optional(),
  pathStyle: z.boolean().optional(),
  account: z.string().trim().max(24).optional(),
  container: z.string().trim().max(63).optional(),
  cloudAccountId: zId.optional(),
  lookbackDays: z.number().int().min(1).max(400).optional(),
});

const zSourceUpdate = z.object({
  kind: z.enum(COST_SOURCE_KINDS).optional(),
  name: z.string().trim().max(200).optional(),
  format: zFormat.optional(),
  config: zSourceConfig.optional(),
  /** Strings replace, null removes, omitted keeps. */
  secrets: z.record(z.string().max(50), z.string().max(8000).nullable()).optional(),
  scheduleMinutes: z.number().int().min(15).max(10_080).optional(),
  enabled: z.boolean().optional(),
});
const zSourceCreate = zSourceUpdate.extend({ kind: z.enum(COST_SOURCE_KINDS), config: zSourceConfig });

const zUpload = z.object({
  name: z.string().trim().max(200).optional(),
  fileName: z.string().trim().max(300).optional(),
  format: zFormat.optional(),
  commit: z.enum(['true', 'false']).optional(),
});

const zPrices = z.record(z.string(), z.number().min(0).max(1e6));
const zSettings = z.object({
  opsvornMonthlyCost: z.number().min(0).max(1e9).nullable().optional(),
  datadogPrices: zPrices.optional(),
  opsvornInfraFilter: zFilter.optional(),
  anomaly: z
    .object({
      minScore: z.number().min(1).max(100),
      minIncrease: z.number().min(0).max(1e9),
      minPercent: z.number().min(0).max(100_000),
      pageAbove: z.number().min(0).max(1e9),
      pageServiceId: zId.nullable(),
      channelIds: z.array(zId).max(20),
    })
    .partial()
    .optional(),
});

// ---------------------------------------------------------------- helpers

const userId = (req: FastifyRequest) => req.user?.id ?? null;

async function assertServices(ctx: Ctx, ids: (string | null | undefined)[]): Promise<void> {
  const want = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!want.length) return;
  const found = new Set((await ctx.db.select({ id: services.id }).from(services).where(inArray(services.id, want))).map((s) => s.id));
  const missing = want.find((id) => !found.has(id));
  if (missing) throw badRequest(`Unknown Opsvorn service ${missing}`);
}

async function assertChannels(ctx: Ctx, ids: string[]): Promise<void> {
  const want = [...new Set(ids)];
  if (!want.length) return;
  const found = new Set((await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, want))).map((c) => c.id));
  const missing = want.find((id) => !found.has(id));
  if (missing) throw badRequest(`Unknown notification channel ${missing}`);
}

const ruleServices = (a: CostRuleAction) => (a.type === 'assign' ? [a.serviceId] : a.type === 'split' && a.dimension === 'service' ? a.targets : []);

/** Rule edits re-allocate all the data at once so the explorer and budgets agree with the rules. */
async function reallocate(ctx: Ctx): Promise<void> {
  try {
    await runAllocation(ctx);
  } catch (err) {
    ctx.log.warn(`cost: allocation after a rule change failed: ${errorMessage(err)}`);
  }
}

async function loadRule(ctx: Ctx, id: string): Promise<CostRule> {
  const [row] = await ctx.db.select().from(costAllocRules).where(eq(costAllocRules.id, id));
  if (!row) throw notFound('Allocation rule');
  return toRule(row);
}

async function loadBudget(ctx: Ctx, id: string): Promise<CostBudget> {
  const [row] = await ctx.db.select().from(costBudgets).where(eq(costBudgets.id, id));
  if (!row) throw notFound('Budget');
  return toBudget(row);
}

/** A range from optional query params, defaulting to the `days` ending at the latest data. */
async function rangeOrRecent(ctx: Ctx, input: { from?: string; to?: string }, days: number): Promise<{ from: string; to: string }> {
  if (input.from && input.to) return { from: input.from, to: input.to };
  const { last } = await costBounds(ctx);
  const to = input.to ?? last ?? dayOf(Date.now());
  return { from: input.from ?? addDays(to, -(days - 1)), to };
}

/** Routes that take the export file itself as the request body (streamed, up to 512 MiB). */
function rawUploadRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  const admin = { preHandler: requireRole(ctx, 'admin'), bodyLimit: DEFAULT_DECODE_LIMITS.maxBytes };
  const bodyOf = (req: FastifyRequest): AsyncIterable<Uint8Array> => {
    const body = req.body as Partial<AsyncIterable<Uint8Array>> | undefined;
    if (!body || typeof body[Symbol.asyncIterator] !== 'function') throw badRequest('Send the export file (CSV or CSV.GZ) as the request body');
    return body as AsyncIterable<Uint8Array>;
  };

  app.post('/cost/imports/upload', admin, async (req, reply) => {
    const q = parse(zUpload, req.query);
    const body = bodyOf(req);
    const id = await createImport(ctx, { name: q.name || q.fileName || 'Upload', userId: userId(req) });
    const file = await ingestFile(ctx, id, body, { format: q.format, fileName: q.fileName });
    const imp = q.commit === 'false' ? await getImport(ctx, id) : await commitImport(ctx, id);
    await audit(ctx, req, 'upload', 'cost_import', id, { name: imp.name, format: file.format, rows: file.rowsRead, bytes: file.bytes });
    return reply.code(201).send(imp);
  });

  app.post('/cost/imports/:id/files', admin, async (req) => {
    const id = pid(req);
    const q = parse(zUpload, req.query);
    const file = await ingestFile(ctx, id, bodyOf(req), { format: q.format, fileName: q.fileName });
    return { file, import: await getImport(ctx, id) };
  });
}

// ---------------------------------------------------------------- routes

/** Cloud cost management under /api/v1/cost. */
export const costRoutes: Routes = async (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  await app.register(async (raw) => rawUploadRoutes(raw, ctx));

  // ------------------------------------------------------------ overview and explorer

  app.get('/cost/overview', viewer, async () => costOverview(ctx));
  app.get('/cost/bounds', viewer, async () => costBounds(ctx));

  const zQuery = zRange.extend({
    groupBy: z.string().max(140).nullish(),
    filter: zFilter.optional(),
    metric: z.enum(COST_METRICS).optional(),
    granularity: z.enum(['day', 'month']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  });

  app.post('/cost/query', viewer, async (req) => queryCost(ctx, parse(zQuery, req.body)));

  app.post('/cost/export', viewer, async (req, reply) => {
    const q = parse(zQuery, req.body);
    const csv = costQueryCsv(await queryCost(ctx, q));
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="opsvorn-cost-${q.from}-to-${q.to}.csv"`)
      .send(csv);
  });

  app.post('/cost/values', viewer, async (req) => {
    const b = parse(
      zRange.extend({
        dimension: z.string().min(1).max(140),
        search: z.string().max(100).optional(),
        filter: zFilter.optional(),
        metric: z.enum(COST_METRICS).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      req.body,
    );
    return { values: await dimensionValues(ctx, b) };
  });

  app.get('/cost/tag-keys', viewer, async (req) => {
    const q = parse(zOptionalRange, req.query);
    return { keys: await tagKeys(ctx, await rangeOrRecent(ctx, q, 90)) };
  });

  // ------------------------------------------------------------ imports

  app.get('/cost/imports', viewer, async (req) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }), req.query);
    return { imports: await listImports(ctx, limit ?? 100) };
  });

  app.get('/cost/imports/:id', viewer, async (req) => getImport(ctx, pid(req)));

  app.post('/cost/imports', admin, async (req, reply) => {
    const b = parse(z.object({ name: zName }), req.body);
    const id = await createImport(ctx, { name: b.name, userId: userId(req) });
    await audit(ctx, req, 'create', 'cost_import', id, { name: b.name });
    return reply.code(201).send(await getImport(ctx, id));
  });

  app.post('/cost/imports/:id/commit', admin, async (req) => {
    const id = pid(req);
    const imp = await commitImport(ctx, id);
    await audit(ctx, req, 'commit', 'cost_import', id, { name: imp.name, total: imp.total });
    return imp;
  });

  app.post('/cost/imports/url', admin, async (req, reply) => {
    const b = parse(
      z.object({
        url: z.string().trim().min(1).max(2000),
        name: z.string().trim().max(200).optional(),
        format: zFormat.optional(),
        authorization: z.string().max(8000).optional(),
        commit: z.boolean().optional(),
      }),
      req.body,
    );
    const imp = await importFromUrl(ctx, {
      url: b.url,
      name: b.name,
      format: b.format,
      headers: b.authorization ? { authorization: b.authorization } : undefined,
      userId: userId(req),
      commit: b.commit,
    });
    await audit(ctx, req, 'import_url', 'cost_import', imp.id, { name: imp.name, total: imp.total });
    return reply.code(201).send(imp);
  });

  app.delete('/cost/imports/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteImport(ctx, id);
    await audit(ctx, req, 'delete', 'cost_import', id);
    return reply.code(204).send();
  });

  app.post('/cost/sample', admin, async (req, reply) => {
    const b = parse(z.object({ days: z.number().int().min(7).max(400).optional() }), req.body);
    if (!(await listRules(ctx)).length) {
      await ctx.db.insert(costAllocRules).values({
        name: 'Team and service from tags',
        position: 0,
        match: {},
        action: { type: 'from_tag', teamTag: 'team', serviceTag: 'service' },
        createdBy: userId(req),
      });
    }
    const imp = await importSampleData(ctx, { days: b.days, userId: userId(req) });
    await audit(ctx, req, 'sample', 'cost_import', imp.id, { total: imp.total });
    return reply.code(201).send(imp);
  });

  // ------------------------------------------------------------ sources

  app.get('/cost/sources', viewer, async () => ({ sources: await listSources(ctx) }));
  app.get('/cost/sources/:id', viewer, async (req) => getSource(ctx, pid(req)));

  app.post('/cost/sources', admin, async (req, reply) => {
    const b = parse(zSourceCreate, req.body);
    const source = await createSource(ctx, { ...b, name: b.name ?? '' }, userId(req));
    await audit(ctx, req, 'create', 'cost_source', source.id, { name: source.name, kind: source.kind });
    return reply.code(201).send(source);
  });

  app.put('/cost/sources/:id', admin, async (req) => {
    const id = pid(req);
    const source = await updateSource(ctx, id, parse(zSourceUpdate, req.body));
    await audit(ctx, req, 'update', 'cost_source', id, { name: source.name });
    return source;
  });

  app.delete('/cost/sources/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteSource(ctx, id);
    await audit(ctx, req, 'delete', 'cost_source', id);
    return reply.code(204).send();
  });

  app.post('/cost/sources/:id/test', admin, async (req) => inspectSource(ctx, pid(req)));

  app.post('/cost/sources/:id/run', admin, async (req) => {
    const id = pid(req);
    const { force } = parse(z.object({ force: z.boolean().optional() }), req.body);
    const result = await runSource(ctx, id, { force });
    await audit(ctx, req, 'run', 'cost_source', id, { imports: result.imports.length, errors: result.errors.length, force: Boolean(force) });
    return result;
  });

  // ------------------------------------------------------------ allocation

  app.get('/cost/rules', viewer, async () => ({ rules: await listRules(ctx) }));
  app.get('/cost/rules/:id', viewer, async (req) => loadRule(ctx, pid(req)));

  app.post('/cost/rules', responder, async (req, reply) => {
    const b = parse(zRule, req.body);
    await assertServices(ctx, ruleServices(b.action));
    const [row] = await ctx.db
      .insert(costAllocRules)
      .values({ name: b.name, enabled: b.enabled, match: b.match, action: b.action, position: await nextRulePosition(ctx), createdBy: userId(req) })
      .returning({ id: costAllocRules.id });
    await reallocate(ctx);
    await audit(ctx, req, 'create', 'cost_rule', row!.id, { name: b.name });
    return reply.code(201).send(await loadRule(ctx, row!.id));
  });

  app.put('/cost/rules/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zRule, req.body);
    await assertServices(ctx, ruleServices(b.action));
    const res = await ctx.db
      .update(costAllocRules)
      .set({ name: b.name, enabled: b.enabled, match: b.match, action: b.action, updatedAt: new Date() })
      .where(eq(costAllocRules.id, id))
      .returning({ id: costAllocRules.id });
    if (!res.length) throw notFound('Allocation rule');
    await reallocate(ctx);
    await audit(ctx, req, 'update', 'cost_rule', id, { name: b.name });
    return loadRule(ctx, id);
  });

  app.delete('/cost/rules/:id', responder, async (req, reply) => {
    const id = pid(req);
    const res = await ctx.db.delete(costAllocRules).where(eq(costAllocRules.id, id)).returning({ name: costAllocRules.name });
    if (!res.length) throw notFound('Allocation rule');
    await reallocate(ctx);
    await audit(ctx, req, 'delete', 'cost_rule', id, { name: res[0]!.name });
    return reply.code(204).send();
  });

  app.post('/cost/rules/reorder', responder, async (req) => {
    const { ids } = parse(z.object({ ids: z.array(zId).max(1000) }), req.body);
    await reorderRules(ctx, ids);
    await reallocate(ctx);
    await audit(ctx, req, 'reorder', 'cost_rule', null, { count: ids.length });
    return { rules: await listRules(ctx) };
  });

  app.post('/cost/rules/preview', viewer, async (req) => previewMatch(ctx, parse(z.object({ match: zMatch.default({}) }), req.body).match));

  app.get('/cost/allocation/unallocated', viewer, async (req) => {
    const q = parse(zOptionalRange, req.query);
    return unallocatedReport(ctx, q.from && q.to ? { from: q.from, to: q.to } : undefined);
  });

  app.post('/cost/allocation/run', responder, async (req) => {
    const result = await runAllocation(ctx);
    await audit(ctx, req, 'run', 'cost_allocation', null, { rules: result.rules, ms: result.ms });
    return result;
  });

  // ------------------------------------------------------------ budgets

  app.get('/cost/budgets', viewer, async () => ({ budgets: await listBudgets(ctx) }));

  app.get('/cost/budgets/:id', viewer, async (req) => {
    const b = await loadBudget(ctx, pid(req));
    return { ...b, status: await budgetStatus(ctx, b) };
  });

  const checkBudget = async (b: z.infer<typeof zBudget>) => {
    await assertServices(ctx, [b.pageServiceId]);
    await assertChannels(ctx, b.channelIds);
  };

  app.post('/cost/budgets/preview', viewer, async (req) => {
    const b = parse(zBudget.extend({ name: z.string().max(200).default('Budget') }), req.body);
    const now = new Date().toISOString();
    return budgetStatus(ctx, { ...b, id: '', state: {}, createdAt: now, updatedAt: now });
  });

  app.post('/cost/budgets', responder, async (req, reply) => {
    const b = parse(zBudget, req.body);
    await checkBudget(b);
    const [row] = await ctx.db
      .insert(costBudgets)
      .values({ ...b, createdBy: userId(req) })
      .returning();
    await audit(ctx, req, 'create', 'cost_budget', row!.id, { name: b.name, amount: b.amount });
    const budget = toBudget(row!);
    return reply.code(201).send({ ...budget, status: await budgetStatus(ctx, budget) });
  });

  app.put('/cost/budgets/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zBudget, req.body);
    await checkBudget(b);
    const before = await loadBudget(ctx, id);
    const changed = (['filter', 'period', 'amount', 'metric', 'thresholds'] as const).some((k) => JSON.stringify(before[k]) !== JSON.stringify(b[k]));
    // A different budget gets fresh threshold notices; an open page stays linked.
    const state = changed ? { ...before.state, sent: [] } : before.state;
    const [row] = await ctx.db
      .update(costBudgets)
      .set({ ...b, state, updatedAt: new Date() })
      .where(eq(costBudgets.id, id))
      .returning();
    await audit(ctx, req, 'update', 'cost_budget', id, { name: b.name, amount: b.amount });
    const budget = toBudget(row!);
    return { ...budget, status: await budgetStatus(ctx, budget) };
  });

  app.delete('/cost/budgets/:id', responder, async (req, reply) => {
    const id = pid(req);
    const res = await ctx.db.delete(costBudgets).where(eq(costBudgets.id, id)).returning({ name: costBudgets.name });
    if (!res.length) throw notFound('Budget');
    await audit(ctx, req, 'delete', 'cost_budget', id, { name: res[0]!.name });
    return reply.code(204).send();
  });

  app.post('/cost/budgets/evaluate', responder, async (req) => {
    const result = await evaluateBudgets(ctx);
    await audit(ctx, req, 'evaluate', 'cost_budget', null, { ...result });
    return result;
  });

  // ------------------------------------------------------------ anomalies

  app.get('/cost/anomalies', viewer, async (req) => {
    const q = parse(
      zOptionalRange.extend({
        status: z.enum([...COST_ANOMALY_STATUSES, 'active']).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      req.query,
    );
    return { anomalies: await listAnomalies(ctx, q) };
  });

  app.get('/cost/anomalies/:id', viewer, async (req) => getAnomaly(ctx, pid(req)));

  app.post('/cost/anomalies/:id/status', responder, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ status: z.enum(COST_ANOMALY_STATUSES), note: z.string().max(2000).optional() }), req.body);
    const updated = await setAnomalyStatus(ctx, id, b.status, { userId: userId(req), name: req.user?.name }, b.note);
    await audit(ctx, req, b.status === 'open' ? 'reopen' : b.status, 'cost_anomaly', id);
    return updated;
  });

  app.post('/cost/anomalies/detect', responder, async (req) => {
    const result = await detectAnomalies(ctx);
    await audit(ctx, req, 'detect', 'cost_anomaly', null, { ...result });
    return result;
  });

  // ------------------------------------------------------------ unit economics

  app.get('/cost/unit-metrics', viewer, async () => ({ metrics: await listUnitMetrics(ctx) }));
  app.get('/cost/unit-metrics/:id', viewer, async (req) => getUnitMetric(ctx, pid(req)));

  app.get('/cost/unit-metrics/:id/series', viewer, async (req) => {
    const m = await getUnitMetric(ctx, pid(req));
    const q = parse(zOptionalRange, req.query);
    return unitSeries(ctx, m, await rangeOrRecent(ctx, q, 30));
  });

  app.post('/cost/unit-metrics/preview', viewer, async (req) => {
    const b = parse(zUnitMetric.pick({ query: true, filter: true, metric: true }).extend(zOptionalRange.shape), req.body);
    return unitSeries(ctx, b, await rangeOrRecent(ctx, b, 30));
  });

  app.post('/cost/unit-metrics', responder, async (req, reply) => {
    const b = parse(zUnitMetric, req.body);
    const [row] = await ctx.db
      .insert(costUnitMetrics)
      .values({ ...b, createdBy: userId(req) })
      .returning();
    await audit(ctx, req, 'create', 'cost_unit_metric', row!.id, { name: b.name });
    return reply.code(201).send(toUnitMetric(row!));
  });

  app.put('/cost/unit-metrics/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zUnitMetric, req.body);
    const [row] = await ctx.db
      .update(costUnitMetrics)
      .set({ ...b, updatedAt: new Date() })
      .where(eq(costUnitMetrics.id, id))
      .returning();
    if (!row) throw notFound('Unit metric');
    await audit(ctx, req, 'update', 'cost_unit_metric', id, { name: b.name });
    return toUnitMetric(row);
  });

  app.delete('/cost/unit-metrics/:id', responder, async (req, reply) => {
    const id = pid(req);
    const res = await ctx.db.delete(costUnitMetrics).where(eq(costUnitMetrics.id, id)).returning({ name: costUnitMetrics.name });
    if (!res.length) throw notFound('Unit metric');
    await audit(ctx, req, 'delete', 'cost_unit_metric', id, { name: res[0]!.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ Opsvorn cost, recommendations, settings

  app.get('/cost/opsvorn', viewer, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(90).optional() }), req.query);
    return opsvornCostReport(ctx, { days });
  });

  app.get('/cost/recommendations', viewer, async () => costRecommendations(ctx));

  app.get('/cost/settings', viewer, async () => loadCostSettings(ctx));

  app.put('/cost/settings', admin, async (req) => {
    const b = parse(zSettings, req.body);
    if (b.anomaly?.channelIds) await assertChannels(ctx, b.anomaly.channelIds);
    if (b.anomaly?.pageServiceId) await assertServices(ctx, [b.anomaly.pageServiceId]);
    const current = await loadCostSettings(ctx);
    const next: CostSettings = {
      opsvornMonthlyCost: b.opsvornMonthlyCost === undefined ? current.opsvornMonthlyCost : b.opsvornMonthlyCost,
      datadogPrices: { ...current.datadogPrices, ...(b.datadogPrices ?? {}) },
      opsvornInfraFilter: b.opsvornInfraFilter ?? current.opsvornInfraFilter,
      anomaly: { ...current.anomaly, ...(b.anomaly ?? {}) },
    };
    const saved = await saveCostSettings(ctx, next);
    await audit(ctx, req, 'update', 'cost_settings', null, { keys: Object.keys(b) });
    return saved;
  });

  app.post('/cost/metrics/sync', admin, async (req) => {
    const result = await syncCostMetrics(ctx);
    await audit(ctx, req, 'sync', 'cost_metrics', null, { ...result });
    return result;
  });
};

/** No root-level cost endpoints: billing data arrives through the API or scheduled sources. */
export const costRootRoutes: Routes = () => {};
