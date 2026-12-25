// Cloud map API (/api/v1/cloud-map): the resource catalog (now or as of a past time), maps,
// changes, impact and estimates for viewers; collection, rules and diagrams for responders;
// uploaded inventories (fixtures) for admins.
import { desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, cloudmapDiagrams, cloudmapFixtures, cloudmapRules, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import { GROUP_PRESETS, HOST_METRICS, MAP_VIEWS, OVERLAYS, RULE_KINDS, isGroupLevel, type DiagramConfig, type SavedDiagram } from '../shared/cloudmap';
import { collectResources } from '../telemetry/cloudmap/collect';
import { LIMITS, normalizeEdge, normalizeResource } from '../telemetry/cloudmap/graph';
import { buildMap, estimate, exportJson, impactOf, listChanges, listResources, resourceDetail, sourceStatuses, summary, timeline, type ResourceFilter } from '../telemetry/cloudmap/query';
import { listResourceSources } from '../telemetry/cloudmap/registry';
import { ruleToApi, runRule, testRule } from '../telemetry/cloudmap/rules';
import { registerBuiltinSources } from '../telemetry/cloudmap/sources';
import { fixturesSource } from '../telemetry/cloudmap/sources/basic';
import { audit, parse, pid, zId, type Routes } from './helpers';

// ------------------------------------------------------------ query parsing

const blank = (v: unknown) => v === undefined || v === null || v === '';

/** A list from repeated params or a comma-separated value. */
const zList = <T extends z.ZodTypeAny>(item: T, max: number, split = true) =>
  z.preprocess(
    (v) =>
      blank(v)
        ? undefined
        : (Array.isArray(v) ? v : [v])
            .flatMap((x) => (split ? String(x).split(',') : [String(x)]))
            .map((s) => s.trim())
            .filter(Boolean),
    z.array(item).max(max).optional(),
  );

const zBool = z.preprocess(
  (v) => (blank(v) ? undefined : v === true || v === 'true' || v === '1' ? true : v === false || v === 'false' || v === '0' ? false : v),
  z.boolean().optional(),
);

const TIME_ERROR = 'Expected a time (ISO date or epoch milliseconds)';
/** Epoch milliseconds or an ISO date. */
const zTime = z.preprocess(
  (v) => {
    if (blank(v)) return undefined;
    const s = String(v).trim();
    return /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  },
  z.number({ error: TIME_ERROR }).finite(TIME_ERROR).optional(),
);

const zText = (max: number) => z.string().trim().max(max);

const zFilterQuery = z.object({
  q: zText(500).optional(),
  provider: zList(zText(64), 50),
  category: zList(zText(64), 50),
  type: zList(zText(128), 100),
  region: zList(zText(128), 100),
  account: zList(zText(512), 100),
  owner: zList(zText(256), 100),
  service: zList(zText(256), 100),
  tag: zList(zText(400), 20, false),
  untagged: zBool,
  noOwner: zBool,
  ids: zList(zText(LIMITS.id), 500, false),
});

const toFilter = (q: z.infer<typeof zFilterQuery>): ResourceFilter => ({
  q: q.q,
  provider: q.provider,
  category: q.category,
  type: q.type,
  region: q.region,
  account: q.account,
  owner: q.owner,
  service: q.service,
  tag: q.tag,
  untagged: q.untagged,
  noOwner: q.noOwner,
  ids: q.ids,
});

const GROUP_ERROR = 'Unknown group level (use account, region, zone, vpc, subnet, cluster, namespace, provider, category, type, service, owner or tag:<key>)';
const PRESET_IDS = GROUP_PRESETS.map((p) => p.id) as [string, ...string[]];

const zMapQuery = zFilterQuery.extend({
  view: z.enum(MAP_VIEWS).default('blueprint'),
  groupBy: zList(zText(110), 6).refine((l) => !l || l.every(isGroupLevel), GROUP_ERROR),
  preset: z.enum(PRESET_IDS).optional(),
  overlays: zList(z.enum(OVERLAYS), OVERLAYS.length),
  metric: z.enum(HOST_METRICS).optional(),
  at: zTime,
  expand: zList(zText(LIMITS.id + 64), 200, false),
  workloads: zBool,
  focus: zText(LIMITS.id).optional(),
  aggregateAbove: z.coerce.number().int().min(2).max(1000).optional(),
  changeHours: z.coerce.number().int().min(1).max(24 * 90).optional(),
});

const zResourcesQuery = zFilterQuery.extend({
  at: zTime,
  deleted: zBool,
  sort: z.enum(['name', 'type', 'changed', 'created']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const zChangesQuery = z.object({
  from: zTime,
  to: zTime,
  before: zTime,
  resource: zText(LIMITS.id).optional(),
  action: zList(z.enum(['created', 'deleted', 'changed']), 3),
  type: zList(zText(128), 50),
  provider: zList(zText(64), 20),
  q: zText(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  cursor: z
    .string()
    .max(LIMITS.id + 64)
    .regex(/^\d{1,16}\|[0-9a-f-]{36}\|.+$/i, 'Invalid cursor')
    .optional(),
});

const zIdQuery = z.object({ id: zText(LIMITS.id).min(1, 'id is required') });

// ------------------------------------------------------------ bodies

const zScope = z
  .object({
    providers: z.array(zText(64).min(1)).max(50).optional(),
    types: z.array(zText(128).min(1)).max(100).optional(),
    accounts: z.array(zText(512).min(1)).max(100).optional(),
    regions: z.array(zText(128).min(1)).max(100).optional(),
  })
  .strict();

const zRuleConfig = z
  .object({
    scope: zScope.optional(),
    actions: z.array(z.enum(['created', 'deleted', 'changed'])).min(1).max(3).optional(),
    windowMinutes: z.number().int().min(0).max(24 * 60).optional(),
    requiredTags: z.array(zText(LIMITS.tagKey).min(1)).max(20).optional(),
  })
  .strict();

const zRuleBody = z.object({
  name: zText(200).min(1, 'Name is required'),
  enabled: z.boolean().optional(),
  kind: z.enum(RULE_KINDS),
  config: zRuleConfig.optional(),
  serviceId: zId.nullish(),
  channelIds: z.array(zId).max(20).optional(),
  severity: z.enum(['critical', 'high', 'low']).optional(),
});

const zPoint = z.object({ x: z.number().finite().min(-1e6).max(1e6), y: z.number().finite().min(-1e6).max(1e6) });
const zPlanned = zPoint.extend({ id: zText(64).min(1), type: zText(128).min(1), name: zText(LIMITS.name).min(1), monthly: z.number().finite().min(0).max(1e9).nullish() });

const zDiagramConfig = z.object({
  view: z.enum(MAP_VIEWS).default('blueprint'),
  groupBy: z.array(zText(110)).max(6).refine((l) => l.every(isGroupLevel), GROUP_ERROR).default([]),
  filters: z
    .record(z.string(), zText(2000))
    .refine((r) => Object.keys(r).length <= 30, 'Too many filters')
    .default({}),
  overlays: z.array(z.enum(OVERLAYS)).max(OVERLAYS.length).default([]),
  positions: z
    .record(z.string(), zPoint)
    .refine((r) => Object.keys(r).length <= 5000, 'Too many moved nodes')
    .default({}),
  notes: z
    .array(zPoint.extend({ id: zText(64).min(1), text: zText(2000), resourceId: zText(LIMITS.id).nullish() }))
    .max(500)
    .default([]),
  planned: z.array(zPlanned).max(1000).default([]),
  hidden: z.array(zText(LIMITS.id + 64)).max(5000).default([]),
});

const zDiagramBody = z.object({
  name: zText(200).min(1, 'Name is required'),
  description: zText(5000).optional(),
  config: zDiagramConfig,
});

const zEstimateBody = z.object({
  resourceIds: z.array(zText(LIMITS.id)).max(5000).optional(),
  planned: z.array(zPlanned).max(1000).optional(),
});

const zFixtureData = z.object({ resources: z.array(z.unknown()).max(LIMITS.resources), edges: z.array(z.unknown()).max(LIMITS.edges).optional() }).passthrough();
const zFixtureBody = z.object({ name: zText(200).min(1, 'Name is required'), enabled: z.boolean().optional(), data: zFixtureData });

/** Validates an uploaded inventory: every resource and edge must normalize (the first problems are listed). */
export function validateFixture(data: { resources: unknown[]; edges?: unknown[] }): { resources: unknown[]; edges: unknown[] } {
  const problems: string[] = [];
  const ids = new Set<string>();
  data.resources.forEach((raw, i) => {
    const r = normalizeResource(raw, 'fixtures');
    if (!r) problems.push(`resources[${i}]: needs an id, a provider and a type`);
    else if (ids.has(r.id)) problems.push(`resources[${i}]: duplicate id ${r.id}`);
    else ids.add(r.id);
  });
  (data.edges ?? []).forEach((raw, i) => {
    if (!normalizeEdge(raw)) problems.push(`edges[${i}]: needs from, to and a kind (contains, runs_on, calls, routes, uses, attached, replicates)`);
  });
  if (problems.length) throw badRequest(`Invalid inventory: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? ` (and ${problems.length - 5} more)` : ''}`);
  return { resources: data.resources, edges: data.edges ?? [] };
}

async function checkTargets(ctx: Ctx, serviceId: string | null | undefined, channelIds: string[] | undefined): Promise<void> {
  if (serviceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('Unknown on-call service');
  }
  if (channelIds?.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    if (found.length !== new Set(channelIds).size) throw badRequest('Unknown notification channel');
  }
}

function diagramToApi(d: typeof cloudmapDiagrams.$inferSelect): SavedDiagram {
  const parsed = zDiagramConfig.safeParse(d.config ?? {});
  return {
    id: d.id,
    name: d.name,
    description: d.description,
    config: (parsed.success ? parsed.data : zDiagramConfig.parse({})) as DiagramConfig,
    createdBy: d.createdBy,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

/** Re-collects only the uploaded inventories (after a fixture write), keeping every other source as it is. */
const refreshFixtures = (ctx: Ctx) => collectResources(ctx, { sources: [listResourceSources().find((s) => s.id === 'fixtures') ?? fixturesSource] });

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

// ------------------------------------------------------------ routes

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const cloudMapRoutes: Routes = (app, { ctx }) => {
  registerBuiltinSources();
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const upload = { preHandler: requireRole(ctx, 'admin'), bodyLimit: 32 * 1024 * 1024 };

  // ------------------------------------------------------------ catalog and maps

  app.get('/cloud-map/summary', viewer, async () => summary(ctx));
  app.get('/cloud-map/sources', viewer, async () => ({ sources: await sourceStatuses(ctx) }));

  app.get('/cloud-map/resources', viewer, async (req) => {
    const q = parse(zResourcesQuery, req.query);
    return listResources(ctx, { ...toFilter(q), at: q.at, deleted: q.deleted, sort: q.sort, limit: q.limit, offset: q.offset });
  });

  app.get('/cloud-map/resource', viewer, async (req) => {
    const { id } = parse(zIdQuery, req.query);
    const detail = await resourceDetail(ctx, id);
    if (!detail) throw notFound('Resource');
    return detail;
  });

  app.get('/cloud-map/impact', viewer, async (req) => {
    const { id } = parse(zIdQuery, req.query);
    const impact = await impactOf(ctx, id);
    if (!impact) throw notFound('Resource');
    return impact;
  });

  app.get('/cloud-map/map', viewer, async (req) => {
    const q = parse(zMapQuery, req.query);
    const groupBy = q.groupBy?.length ? q.groupBy : q.preset ? GROUP_PRESETS.find((p) => p.id === q.preset)?.groupBy : undefined;
    return buildMap(ctx, {
      view: q.view,
      groupBy,
      filter: toFilter(q),
      at: q.at,
      overlays: q.overlays,
      metric: q.metric,
      expand: q.expand,
      workloads: q.workloads,
      service: q.focus,
      aggregateAbove: q.aggregateAbove,
      changeHours: q.changeHours,
    });
  });

  app.get('/cloud-map/changes', viewer, async (req) => listChanges(ctx, parse(zChangesQuery, req.query)));

  app.get('/cloud-map/timeline', viewer, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(90).optional() }), req.query);
    return timeline(ctx, days ?? 30);
  });

  app.get('/cloud-map/export', viewer, async (req, reply) => {
    const q = parse(zFilterQuery.extend({ at: zTime }), req.query);
    const doc = await exportJson(ctx, { at: q.at, filter: toFilter(q) });
    const stamp = (doc.at ?? doc.exportedAt).slice(0, 19).replace(/[:T]/g, '-');
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="opsvorn-cloud-map-${stamp}.json"`)
      .send(JSON.stringify(doc, null, 2));
  });

  // `evaluate` is a read-only POST for scoped API keys and custom roles (shared/platform.ts).
  app.post('/cloud-map/estimate/evaluate', viewer, async (req) => estimate(ctx, parse(zEstimateBody, req.body)));

  app.post('/cloud-map/collect', responder, async (req) => {
    const res = await collectResources(ctx, { force: true });
    await audit(ctx, req, 'cloudmap.collect', 'cloudmap', null, { resources: res.resources, created: res.created, changed: res.changed, deleted: res.deleted });
    return res;
  });

  // ------------------------------------------------------------ uploaded inventories (fixtures)

  app.get('/cloud-map/fixtures', viewer, async () => {
    const list = await ctx.db
      .select({ id: cloudmapFixtures.id, name: cloudmapFixtures.name, resources: cloudmapFixtures.resources, enabled: cloudmapFixtures.enabled, createdAt: cloudmapFixtures.createdAt, updatedAt: cloudmapFixtures.updatedAt })
      .from(cloudmapFixtures)
      .orderBy(cloudmapFixtures.name);
    return { fixtures: list.map((f) => ({ ...f, createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString() })) };
  });

  app.get('/cloud-map/fixtures/:id', admin, async (req) => {
    const [f] = await ctx.db.select().from(cloudmapFixtures).where(eq(cloudmapFixtures.id, pid(req)));
    if (!f) throw notFound('Inventory');
    return { ...f, createdAt: f.createdAt.toISOString(), updatedAt: f.updatedAt.toISOString() };
  });

  app.post('/cloud-map/fixtures', upload, async (req, reply) => {
    const b = parse(zFixtureBody, req.body);
    const data = validateFixture(b.data);
    const [dupe] = await ctx.db.select({ id: cloudmapFixtures.id }).from(cloudmapFixtures).where(eq(cloudmapFixtures.name, b.name));
    if (dupe) throw badRequest(`An inventory named "${b.name}" already exists`);
    const [row] = await ctx.db
      .insert(cloudmapFixtures)
      .values({ name: b.name, data, resources: data.resources.length, enabled: b.enabled ?? true, createdBy: req.user?.id ?? null })
      .returning({ id: cloudmapFixtures.id });
    await audit(ctx, req, 'cloudmap.fixture.create', 'cloudmap_fixture', row!.id, { name: b.name, resources: data.resources.length });
    const collected = await refreshFixtures(ctx);
    return reply.code(201).send({ id: row!.id, collected });
  });

  app.patch('/cloud-map/fixtures/:id', upload, async (req) => {
    const id = pid(req);
    const b = parse(zFixtureBody.partial(), req.body);
    const [cur] = await ctx.db.select({ id: cloudmapFixtures.id }).from(cloudmapFixtures).where(eq(cloudmapFixtures.id, id));
    if (!cur) throw notFound('Inventory');
    const data = b.data ? validateFixture(b.data) : undefined;
    if (b.name) {
      const [dupe] = await ctx.db.select({ id: cloudmapFixtures.id }).from(cloudmapFixtures).where(eq(cloudmapFixtures.name, b.name));
      if (dupe && dupe.id !== id) throw badRequest(`An inventory named "${b.name}" already exists`);
    }
    await ctx.db
      .update(cloudmapFixtures)
      .set({
        ...(b.name ? { name: b.name } : {}),
        ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        ...(data ? { data, resources: data.resources.length } : {}),
        updatedAt: new Date(),
      })
      .where(eq(cloudmapFixtures.id, id));
    await audit(ctx, req, 'cloudmap.fixture.update', 'cloudmap_fixture', id, {
      ...(b.name ? { name: b.name } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
      ...(data ? { resources: data.resources.length } : {}),
    });
    return { ok: true, collected: await refreshFixtures(ctx) };
  });

  app.delete('/cloud-map/fixtures/:id', admin, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(cloudmapFixtures).where(eq(cloudmapFixtures.id, id)).returning({ name: cloudmapFixtures.name });
    if (!row) throw notFound('Inventory');
    await audit(ctx, req, 'cloudmap.fixture.delete', 'cloudmap_fixture', id, { name: row.name });
    return { ok: true, collected: await refreshFixtures(ctx) };
  });

  // ------------------------------------------------------------ rules

  app.get('/cloud-map/rules', viewer, async () => {
    const list = await ctx.db.select().from(cloudmapRules).orderBy(cloudmapRules.name);
    return { rules: list.map(ruleToApi) };
  });

  app.get('/cloud-map/rules/:id', viewer, async (req) => {
    const [r] = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.id, pid(req)));
    if (!r) throw notFound('Rule');
    return ruleToApi(r);
  });

  app.post('/cloud-map/rules', responder, async (req, reply) => {
    const b = parse(zRuleBody, req.body);
    await checkTargets(ctx, b.serviceId, b.channelIds);
    const [row] = await ctx.db
      .insert(cloudmapRules)
      .values({
        name: b.name,
        enabled: b.enabled ?? true,
        kind: b.kind,
        config: b.config ?? {},
        serviceId: b.serviceId ?? null,
        channelIds: b.channelIds ?? [],
        severity: b.severity ?? 'high',
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'cloudmap.rule.create', 'cloudmap_rule', row!.id, { name: b.name, kind: b.kind });
    return reply.code(201).send(ruleToApi(row!));
  });

  // Dry run of an unsaved rule over the last 7 days (registered before /rules/:id routes match it).
  app.post('/cloud-map/rules/preview', responder, async (req) => {
    const b = parse(zRuleBody, req.body);
    const now = new Date();
    const draft: typeof cloudmapRules.$inferSelect = {
      id: NIL_UUID,
      name: b.name,
      enabled: true,
      kind: b.kind,
      config: b.config ?? {},
      serviceId: null,
      channelIds: [],
      severity: b.severity ?? 'high',
      cursorAt: null,
      lastRunAt: null,
      lastFiredAt: null,
      violations: 0,
      firing: [],
      createdBy: null,
      createdAt: now,
      updatedAt: now,
    };
    return { hits: await testRule(ctx, draft) };
  });

  app.patch('/cloud-map/rules/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zRuleBody.partial(), req.body);
    const [cur] = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.id, id));
    if (!cur) throw notFound('Rule');
    await checkTargets(ctx, b.serviceId, b.channelIds);
    // A rule switched to another kind starts over (cursor and open resources).
    const restart = b.kind !== undefined && b.kind !== cur.kind;
    const [row] = await ctx.db
      .update(cloudmapRules)
      .set({
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        ...(b.kind !== undefined ? { kind: b.kind } : {}),
        ...(b.config !== undefined ? { config: b.config } : {}),
        ...(b.serviceId !== undefined ? { serviceId: b.serviceId } : {}),
        ...(b.channelIds !== undefined ? { channelIds: b.channelIds } : {}),
        ...(b.severity !== undefined ? { severity: b.severity } : {}),
        ...(restart ? { cursorAt: null, firing: [], violations: 0 } : {}),
        updatedAt: new Date(),
      })
      .where(eq(cloudmapRules.id, id))
      .returning();
    await audit(ctx, req, 'cloudmap.rule.update', 'cloudmap_rule', id, { fields: Object.keys(b) });
    return ruleToApi(row!);
  });

  app.delete('/cloud-map/rules/:id', responder, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(cloudmapRules).where(eq(cloudmapRules.id, id)).returning({ name: cloudmapRules.name });
    if (!row) throw notFound('Rule');
    await audit(ctx, req, 'cloudmap.rule.delete', 'cloudmap_rule', id, { name: row.name });
    return { ok: true };
  });

  // Dry run over the last 7 days (nothing is sent).
  app.post('/cloud-map/rules/:id/test', responder, async (req) => {
    const [r] = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.id, pid(req)));
    if (!r) throw notFound('Rule');
    return { hits: await testRule(ctx, r) };
  });

  // Runs the rule now (pages and notifies what it finds).
  app.post('/cloud-map/rules/:id/run', responder, async (req) => {
    const id = pid(req);
    const [r] = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.id, id));
    if (!r) throw notFound('Rule');
    const fired = await runRule(ctx, r);
    await audit(ctx, req, 'cloudmap.rule.run', 'cloudmap_rule', id, { fired });
    const [after] = await ctx.db.select().from(cloudmapRules).where(eq(cloudmapRules.id, id));
    return { fired, rule: ruleToApi(after ?? r) };
  });

  // ------------------------------------------------------------ saved diagrams

  app.get('/cloud-map/diagrams', viewer, async () => {
    const list = await ctx.db.select().from(cloudmapDiagrams).orderBy(desc(cloudmapDiagrams.updatedAt));
    return { diagrams: list.map(diagramToApi) };
  });

  app.get('/cloud-map/diagrams/:id', viewer, async (req) => {
    const [d] = await ctx.db.select().from(cloudmapDiagrams).where(eq(cloudmapDiagrams.id, pid(req)));
    if (!d) throw notFound('Diagram');
    return diagramToApi(d);
  });

  app.post('/cloud-map/diagrams', responder, async (req, reply) => {
    const b = parse(zDiagramBody, req.body);
    const [row] = await ctx.db
      .insert(cloudmapDiagrams)
      .values({ name: b.name, description: b.description ?? '', config: b.config as unknown as Record<string, unknown>, createdBy: req.user?.id ?? null })
      .returning();
    await audit(ctx, req, 'cloudmap.diagram.create', 'cloudmap_diagram', row!.id, { name: b.name });
    return reply.code(201).send(diagramToApi(row!));
  });

  app.patch('/cloud-map/diagrams/:id', responder, async (req) => {
    const id = pid(req);
    const b = parse(zDiagramBody.partial(), req.body);
    const [row] = await ctx.db
      .update(cloudmapDiagrams)
      .set({
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.config !== undefined ? { config: b.config as unknown as Record<string, unknown> } : {}),
        updatedAt: new Date(),
      })
      .where(eq(cloudmapDiagrams.id, id))
      .returning();
    if (!row) throw notFound('Diagram');
    await audit(ctx, req, 'cloudmap.diagram.update', 'cloudmap_diagram', id, { fields: Object.keys(b) });
    return diagramToApi(row);
  });

  app.delete('/cloud-map/diagrams/:id', responder, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(cloudmapDiagrams).where(eq(cloudmapDiagrams.id, id)).returning({ name: cloudmapDiagrams.name });
    if (!row) throw notFound('Diagram');
    await audit(ctx, req, 'cloudmap.diagram.delete', 'cloudmap_diagram', id, { name: row.name });
    return { ok: true };
  });
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const cloudMapRootRoutes: Routes = () => {};
