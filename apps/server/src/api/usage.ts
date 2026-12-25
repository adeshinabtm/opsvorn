// Usage and cost governance API under /api/v1/usage: the usage overview with the estimated bill and
// forecast, hourly usage and attribution (JSON or CSV), the price list, budgets and usage events,
// settings, and Metrics without Limits (cardinality explorer, metric detail, tag configurations with
// previews, the tag recommender, unused metrics and series caps).
//
// Roles: viewers read and preview; responders manage budgets; admins manage prices, settings, tag
// configurations and series caps (they change what gets indexed for everyone).
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, metricCapHits, metricSeriesCaps, metricTagConfigs, services, usageBudgets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import { DAY_MS, HOUR_MS, monthOf, parseMonth, type SeriesCapRow } from '../shared/metering';
import { attributionCsv, costLines, costLinesCsv, hourlyCsv, hourlyUsage, isUsageDimension, MAX_HOURLY_ROWS, monthModel, usageAttribution, usageSummary } from '../telemetry/metering/billing';
import { budgetRow, evaluateBudgets, listBudgets, listEvents } from '../telemetry/metering/budgets';
import {
  applyTagConfig,
  cardinalityExplorer,
  listTagConfigs,
  metricDetail,
  previewTagConfig,
  recommendTags,
  stopIndexingInput,
  unusedMetrics,
} from '../telemetry/metering/cardinality';
import { collectUsage, rollupUsage } from '../telemetry/metering/collect';
import { getSettings, listPrices, refreshWriteRules, resetPrice, saveSettings, setPrice } from '../telemetry/metering/config';
import { flushMeter } from '../telemetry/metering/flush';
import { capUsage } from '../telemetry/metering/hooks';
import { catalogProduct } from '../telemetry/metering/sources';
import { audit, parse, pid, type Routes, zId } from './helpers';

// ---------------------------------------------------------------- schemas

const zMonth = z.string().refine((m) => Number.isFinite(parseMonth(m)), 'Expected a month (YYYY-MM)');
const zFormat = z.enum(['json', 'csv']).default('json');
const zMetric = z.string().trim().min(1, 'A metric name is required').max(200);
const zTagKey = z.string().trim().min(1).max(100);
const zBool = z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).transform((v) => v === true || v === 'true' || v === '1');
const zProduct = z.string().refine((p) => !!catalogProduct(p), 'Unknown product');
const zDims = z
  .string()
  .max(300)
  .transform((s) => [...new Set(s.split(',').map((d) => d.trim()).filter(Boolean))])
  .refine((d) => d.length <= 4, 'At most four dimensions')
  .refine((d) => d.every(isUsageDimension), 'Unknown dimension (use team, service, env, ingest_key, product or tag:<key>)');
const zLimitValue = z.number().positive().max(1e15).nullable();

const zBudgetBase = z.object({
  name: z.string().trim().min(1, 'A name is required').max(200),
  product: z.string().refine((p) => p === '*' || !!catalogProduct(p), 'Unknown product'),
  measure: z.enum(['cost', 'quantity']),
  dimension: z
    .string()
    .max(110)
    .refine((d) => d === '' || (isUsageDimension(d) && d !== 'product'), 'Unknown dimension'),
  dimensionValue: z.string().max(200),
  softLimit: zLimitValue,
  hardLimit: zLimitValue,
  forecastWarning: z.boolean(),
  anomalyDetection: z.boolean(),
  anomalyFactor: z.number().min(1.5).max(100),
  channelIds: z.array(zId).max(20),
  pageServiceId: zId.nullable(),
  enabled: z.boolean(),
});

const zBudgetCreate = zBudgetBase.partial().required({ name: true });
const zBudgetPatch = zBudgetBase.partial();

const zPrice = z.object({
  unitPrice: z.number().min(0).max(1e9),
  onDemandPrice: z.number().min(0).max(1e9).nullable().optional(),
  committed: z.number().min(0).max(1e12).optional(),
});

const zSettings = z
  .object({
    attributionTags: z.array(zTagKey).max(10),
    currency: z.string().regex(/^[A-Z]{3}$/, 'Expected an ISO currency code'),
    cardinalitySpikeFactor: z.number().min(1.1).max(100),
    cardinalitySpikeMinSeries: z.number().int().min(1).max(1e9),
    cardinalityChannelIds: z.array(zId).max(20),
    cardinalityPageServiceId: zId.nullable(),
    hourlyRetentionDays: z.number().int().min(35).max(400),
  })
  .partial();

const zTagConfig = z.object({
  metric: zMetric,
  mode: z.enum(['allow', 'block']).default('allow'),
  tags: z.array(zTagKey).max(100),
  percentiles: z.boolean().default(true),
  enabled: z.boolean().optional(),
});

const zCapBase = z.object({
  scope: z.enum(['metric', 'key']),
  target: z.string().trim().min(1).max(200),
  maxSeries: z.number().int().min(1).max(100_000_000),
  policy: z.enum(['drop', 'aggregate']),
  enabled: z.boolean(),
});

// ---------------------------------------------------------------- helpers

const userId = (req: FastifyRequest) => req.user?.id ?? null;

function sendCsv(reply: FastifyReply, name: string, body: string) {
  return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}"`).send(body);
}

function monthParam(month: string | undefined): string {
  return month ?? monthOf(Date.now());
}

async function checkRefs(ctx: Ctx, channelIds: string[] | undefined, serviceId: string | null | undefined) {
  if (channelIds?.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    if (found.length !== new Set(channelIds).size) throw badRequest('Unknown notification channel');
  }
  if (serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!svc) throw badRequest('Unknown service to page');
  }
}

function checkBudget(b: { measure?: string; product?: string; softLimit?: number | null; hardLimit?: number | null }) {
  if (b.measure === 'quantity' && b.product === '*') throw badRequest('Quantity budgets need a single product');
  if (b.softLimit == null && b.hardLimit == null) throw badRequest('Set a soft or a hard limit');
  if (b.softLimit != null && b.hardLimit != null && b.softLimit > b.hardLimit) throw badRequest('The soft limit must not exceed the hard limit');
}

function capRow(c: typeof metricSeriesCaps.$inferSelect, hits?: number): SeriesCapRow {
  return {
    id: c.id,
    scope: c.scope === 'key' ? 'key' : 'metric',
    target: c.target,
    maxSeries: c.maxSeries,
    policy: c.policy === 'aggregate' ? 'aggregate' : 'drop',
    enabled: c.enabled,
    ...(hits !== undefined ? { hits24h: hits } : {}),
  };
}

// ---------------------------------------------------------------- routes

export const usageRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ---- overview, bill, attribution, hourly usage

  app.get('/usage/summary', viewer, async (req) => {
    const q = parse(z.object({ month: zMonth.optional() }), req.query);
    const [summary, budgets, events] = await Promise.all([usageSummary(ctx, monthParam(q.month)), listBudgets(ctx), listEvents(ctx, { limit: 20 })]);
    return { ...summary, budgets, events };
  });

  app.get('/usage/estimated-cost', viewer, async (req, reply) => {
    const q = parse(z.object({ month: zMonth.optional(), format: zFormat }), req.query);
    const month = monthParam(q.month);
    const [model, settings] = await Promise.all([monthModel(ctx, month, { now: Date.now(), previous: false }), getSettings(ctx)]);
    const lines = costLines(model);
    if (q.format === 'csv') return sendCsv(reply, `opsvorn-usage-cost-${month}.csv`, costLinesCsv(lines));
    return {
      month,
      currency: settings.currency,
      current: model.current,
      daysElapsed: model.daysElapsed,
      daysInMonth: model.daysInMonth,
      cost: lines.reduce((a, l) => a + l.cost, 0),
      forecastCost: lines.reduce((a, l) => a + l.forecastCost, 0),
      lines,
    };
  });

  app.get('/usage/attribution', viewer, async (req, reply) => {
    const q = parse(z.object({ month: zMonth.optional(), by: zDims.optional(), product: zProduct.optional(), format: zFormat }), req.query);
    const month = monthParam(q.month);
    const dims = q.by?.length ? q.by : ['team'];
    const res = await usageAttribution(ctx, month, dims, q.product ?? null);
    if (q.format === 'csv') return sendCsv(reply, `opsvorn-usage-attribution-${month}.csv`, attributionCsv(res));
    return res;
  });

  app.get('/usage/hourly', viewer, async (req, reply) => {
    const q = parse(
      z.object({
        from: z.coerce.number().int().optional(),
        to: z.coerce.number().int().optional(),
        product: zProduct.optional(),
        by: zDims.optional(),
        format: zFormat,
      }),
      req.query,
    );
    const to = q.to ?? Math.ceil(Date.now() / HOUR_MS) * HOUR_MS;
    const from = q.from ?? to - DAY_MS;
    if (from >= to) throw badRequest('`from` must be before `to`');
    if (to - from > 62 * DAY_MS) throw badRequest('At most 62 days of hourly usage at a time');
    const dims = q.by ?? [];
    const res = await hourlyUsage(ctx, { from, to, product: q.product ?? null, dims });
    if (q.format === 'csv') return sendCsv(reply, `opsvorn-usage-hourly-${new Date(from).toISOString().slice(0, 13)}.csv`, hourlyCsv(dims, res.rows));
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), dims, limit: MAX_HOURLY_ROWS, ...res };
  });

  /** Collects usage now (normally every five minutes) and re-evaluates budgets. */
  app.post('/usage/refresh', admin, async (req) => {
    await flushMeter(ctx);
    const report = await collectUsage(ctx);
    await rollupUsage(ctx);
    const budgets = await evaluateBudgets(ctx);
    await audit(ctx, req, 'refresh', 'usage');
    return { collectors: report.collectors, budgets: budgets.length };
  });

  // ---- price list

  app.get('/usage/prices', viewer, async () => ({ currency: (await getSettings(ctx)).currency, prices: await listPrices(ctx) }));

  app.put('/usage/prices/:product', admin, async (req) => {
    const { product } = parse(z.object({ product: zProduct }), req.params);
    const b = parse(zPrice, req.body);
    if (catalogProduct(product)?.external) throw badRequest('This product is priced by its own source');
    await setPrice(ctx, product, { unitPrice: b.unitPrice, onDemandPrice: b.onDemandPrice ?? null, committed: b.committed ?? 0 }, userId(req));
    await audit(ctx, req, 'update', 'usage_price', product, { unitPrice: b.unitPrice, onDemandPrice: b.onDemandPrice ?? null, committed: b.committed ?? 0 });
    return (await listPrices(ctx)).find((p) => p.product === product);
  });

  app.delete('/usage/prices/:product', admin, async (req) => {
    const { product } = parse(z.object({ product: zProduct }), req.params);
    const removed = await resetPrice(ctx, product);
    if (removed) await audit(ctx, req, 'reset', 'usage_price', product);
    return (await listPrices(ctx)).find((p) => p.product === product);
  });

  // ---- budgets and events

  app.get('/usage/budgets', viewer, async () => listBudgets(ctx));

  app.post('/usage/budgets', responder, async (req, reply) => {
    const b = parse(zBudgetCreate, req.body);
    const values = {
      name: b.name,
      product: b.product ?? '*',
      measure: b.measure ?? 'cost',
      dimension: b.dimension ?? '',
      dimensionValue: b.dimension ? (b.dimensionValue ?? '') : '',
      softLimit: b.softLimit ?? null,
      hardLimit: b.hardLimit ?? null,
      forecastWarning: b.forecastWarning ?? true,
      anomalyDetection: b.anomalyDetection ?? true,
      anomalyFactor: b.anomalyFactor ?? 3,
      channelIds: [...new Set(b.channelIds ?? [])],
      pageServiceId: b.pageServiceId ?? null,
      enabled: b.enabled ?? true,
    };
    checkBudget(values);
    if (values.dimension && !values.dimensionValue) throw badRequest('A scoped budget needs a value');
    await checkRefs(ctx, values.channelIds, values.pageServiceId);
    const [row] = await ctx.db
      .insert(usageBudgets)
      .values({ ...values, createdBy: userId(req) })
      .returning();
    await audit(ctx, req, 'create', 'usage_budget', row.id, { name: row.name, product: row.product, measure: row.measure });
    const [evaluated] = await evaluateBudgets(ctx, Date.now(), row.id).catch(() => [budgetRow(row)]);
    reply.code(201);
    return evaluated ?? budgetRow(row);
  });

  app.patch('/usage/budgets/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zBudgetPatch, req.body);
    const [cur] = await ctx.db.select().from(usageBudgets).where(eq(usageBudgets.id, id));
    if (!cur) throw notFound('Budget not found');
    const next = { ...cur, ...b };
    if (b.dimension !== undefined && !b.dimension) next.dimensionValue = '';
    checkBudget(next);
    if (next.dimension && !next.dimensionValue) throw badRequest('A scoped budget needs a value');
    await checkRefs(ctx, b.channelIds, b.pageServiceId);
    const scopeChanged = next.product !== cur.product || next.measure !== cur.measure || next.dimension !== cur.dimension || next.dimensionValue !== cur.dimensionValue;
    await ctx.db
      .update(usageBudgets)
      .set({
        ...b,
        dimensionValue: next.dimensionValue,
        ...(b.channelIds ? { channelIds: [...new Set(b.channelIds)] } : {}),
        // A different scope starts over: earlier events are about other usage.
        ...(scopeChanged ? { status: 'ok' } : {}),
        updatedAt: new Date(),
      })
      .where(eq(usageBudgets.id, id));
    await audit(ctx, req, 'update', 'usage_budget', id, { fields: Object.keys(b) });
    const [evaluated] = await evaluateBudgets(ctx, Date.now(), id).catch(() => []);
    if (evaluated) return evaluated;
    const [row] = await ctx.db.select().from(usageBudgets).where(eq(usageBudgets.id, id));
    return budgetRow(row);
  });

  app.delete('/usage/budgets/:id', responder, async (req, reply) => {
    const id = pid(req);
    const res = await ctx.db.delete(usageBudgets).where(eq(usageBudgets.id, id)).returning({ id: usageBudgets.id, name: usageBudgets.name });
    if (!res.length) throw notFound('Budget not found');
    await audit(ctx, req, 'delete', 'usage_budget', id, { name: res[0].name });
    reply.code(204);
  });

  app.post('/usage/budgets/:id/evaluate', responder, async (req) => {
    const id = pid(req);
    const [cur] = await ctx.db.select({ id: usageBudgets.id }).from(usageBudgets).where(eq(usageBudgets.id, id));
    if (!cur) throw notFound('Budget not found');
    const [row] = await evaluateBudgets(ctx, Date.now(), id);
    return row;
  });

  app.get('/usage/events', viewer, async (req) => {
    const q = parse(
      z.object({
        kind: z.string().max(40).optional(),
        budgetId: zId.optional(),
        days: z.coerce.number().int().min(1).max(180).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      req.query,
    );
    return listEvents(ctx, q);
  });

  // ---- settings

  app.get('/usage/settings', viewer, async () => getSettings(ctx));

  app.put('/usage/settings', admin, async (req) => {
    const b = parse(zSettings, req.body);
    await checkRefs(ctx, b.cardinalityChannelIds, b.cardinalityPageServiceId);
    const saved = await saveSettings(ctx, b);
    await audit(ctx, req, 'update', 'usage_settings', null, { fields: Object.keys(b) });
    return saved;
  });

  // ---- Metrics without Limits

  app.get('/usage/metrics/cardinality', viewer, async (req) => {
    const q = parse(
      z.object({
        window: z.coerce.number().int().min(1).max(168).optional(),
        search: z.string().max(200).optional(),
        custom: zBool.optional(),
        sort: z.enum(['series', 'new', 'name']).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
      }),
      req.query,
    );
    return cardinalityExplorer(ctx, { windowHours: q.window, search: q.search, customOnly: q.custom, sort: q.sort, limit: q.limit });
  });

  app.get('/usage/metrics/detail', viewer, async (req) => {
    const { metric } = parse(z.object({ metric: zMetric }), req.query);
    return metricDetail(ctx, metric);
  });

  app.get('/usage/metrics/recommendations', viewer, async (req) => {
    const q = parse(z.object({ metric: zMetric.optional(), limit: z.coerce.number().int().min(1).max(100).optional(), minSeries: z.coerce.number().int().min(1).optional() }), req.query);
    return recommendTags(ctx, q);
  });

  app.get('/usage/metrics/unused', viewer, async (req) => {
    const q = parse(z.object({ days: z.coerce.number().int().optional(), custom: zBool.optional(), limit: z.coerce.number().int().min(1).max(2000).optional() }), req.query);
    if (q.days !== undefined && q.days !== 30 && q.days !== 90) throw badRequest('`days` must be 30 or 90');
    return unusedMetrics(ctx, { days: q.days, customOnly: q.custom, limit: q.limit });
  });

  app.get('/usage/metrics/tag-configs', viewer, async () => listTagConfigs(ctx));

  app.post('/usage/metrics/tag-configs/preview', viewer, async (req) => {
    const b = parse(zTagConfig, req.body);
    return previewTagConfig(ctx, b);
  });

  app.put('/usage/metrics/tag-configs', admin, async (req) => {
    const b = parse(zTagConfig, req.body);
    const res = await applyTagConfig(ctx, b, userId(req));
    await audit(ctx, req, 'update', 'metric_tag_config', b.metric, { mode: b.mode, tags: b.tags, percentiles: b.percentiles, seriesBefore: res.preview.seriesBefore, seriesAfter: res.preview.seriesAfter });
    return res;
  });

  /** Stops indexing the tags of one or more metrics (typically unused ones). */
  app.post('/usage/metrics/tag-configs/stop-indexing', admin, async (req) => {
    const b = parse(z.object({ metrics: z.array(zMetric).min(1).max(500) }), req.body);
    const out = [];
    for (const metric of [...new Set(b.metrics)]) {
      const res = await applyTagConfig(ctx, stopIndexingInput(metric), userId(req));
      out.push(res.config);
    }
    await audit(ctx, req, 'stop_indexing', 'metric_tag_config', null, { metrics: out.map((c) => c.metric) });
    return out;
  });

  app.delete('/usage/metrics/tag-configs', admin, async (req, reply) => {
    const { metric } = parse(z.object({ metric: zMetric }), req.query);
    const res = await ctx.db.delete(metricTagConfigs).where(eq(metricTagConfigs.metric, metric)).returning({ metric: metricTagConfigs.metric });
    if (!res.length) throw notFound('No tag configuration for this metric');
    await refreshWriteRules(ctx);
    await audit(ctx, req, 'delete', 'metric_tag_config', metric);
    reply.code(204);
  });

  // ---- series caps

  app.get('/usage/metrics/caps', viewer, async () => {
    const since = new Date(Date.now() - DAY_MS);
    const [caps, hits] = await Promise.all([
      ctx.db.select().from(metricSeriesCaps).orderBy(metricSeriesCaps.scope, metricSeriesCaps.target),
      ctx.db
        .select({ capId: metricCapHits.capId, n: sql<string>`sum(${metricCapHits.dropped} + ${metricCapHits.aggregated})` })
        .from(metricCapHits)
        .where(gte(metricCapHits.hour, since))
        .groupBy(metricCapHits.capId),
    ]);
    const hitBy = new Map(hits.map((h) => [h.capId, Number(h.n) || 0]));
    const live = new Map<string, number>();
    for (const u of capUsage(ctx.db)) live.set(u.capId, (live.get(u.capId) ?? 0) + u.series);
    return caps.map((c) => ({ ...capRow(c, hitBy.get(c.id) ?? 0), liveSeries: live.get(c.id) ?? 0 }));
  });

  app.post('/usage/metrics/caps', admin, async (req, reply) => {
    const b = parse(zCapBase.partial({ policy: true, enabled: true }), req.body);
    const [dup] = await ctx.db
      .select({ id: metricSeriesCaps.id })
      .from(metricSeriesCaps)
      .where(and(eq(metricSeriesCaps.scope, b.scope), eq(metricSeriesCaps.target, b.target)));
    if (dup) throw conflict('A cap already exists for this target');
    const [row] = await ctx.db
      .insert(metricSeriesCaps)
      .values({ scope: b.scope, target: b.target, maxSeries: b.maxSeries, policy: b.policy ?? 'drop', enabled: b.enabled ?? true, createdBy: userId(req) })
      .returning();
    await refreshWriteRules(ctx);
    await audit(ctx, req, 'create', 'metric_series_cap', row.id, { scope: row.scope, target: row.target, maxSeries: row.maxSeries, policy: row.policy });
    reply.code(201);
    return capRow(row);
  });

  app.patch('/usage/metrics/caps/:id', admin, async (req) => {
    const id = pid(req);
    const b = parse(zCapBase.omit({ scope: true, target: true }).partial(), req.body);
    const [row] = await ctx.db
      .update(metricSeriesCaps)
      .set({ ...b, updatedAt: new Date() })
      .where(eq(metricSeriesCaps.id, id))
      .returning();
    if (!row) throw notFound('Series cap not found');
    await refreshWriteRules(ctx);
    await audit(ctx, req, 'update', 'metric_series_cap', id, b);
    return capRow(row);
  });

  app.delete('/usage/metrics/caps/:id', admin, async (req, reply) => {
    const id = pid(req);
    const res = await ctx.db.delete(metricSeriesCaps).where(eq(metricSeriesCaps.id, id)).returning({ id: metricSeriesCaps.id, target: metricSeriesCaps.target });
    if (!res.length) throw notFound('Series cap not found');
    await refreshWriteRules(ctx);
    await audit(ctx, req, 'delete', 'metric_series_cap', id, { target: res[0].target });
    reply.code(204);
  });
};

/** No root-level routes: usage is only reachable through the authenticated API. */
export const usageRootRoutes: Routes = () => {};
