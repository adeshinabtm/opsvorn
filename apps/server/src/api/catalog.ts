import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { createAlert } from '../engine/alerts';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import {
  ENTITY_FIELDS,
  ENTITY_KINDS,
  RELATION_TYPES,
  entityRef,
  isEntityKind,
  parseEntityRef,
  type EntityInput,
  type EntityKind,
} from '../shared/catalog';
import { SERVICE_TIERS } from '../shared/insights';
import { catalogGaps, createService, importDefinitions, type CreateServiceInput } from '../telemetry/catalog/actions';
import { toBackstage, toDatadogV3 } from '../telemetry/catalog/definitions';
import { deleteEntity, loadCatalog, requireEntity, resolveConflict, saveEntity } from '../telemetry/catalog/entities';
import { createGitSource, deleteGitSource, getGitSource, listGitSources, syncGitSource, updateGitSource } from '../telemetry/catalog/git';
import { entityChanges, entityGraph, entityHealth } from '../telemetry/catalog/health';
import {
  createRule,
  deleteRule,
  entityScorecard,
  evaluateCatalog,
  listRules,
  previewRule,
  rescore,
  scorecardsOverview,
  updateRule,
} from '../telemetry/catalog/scorecards';
import { SORTS, catalogCsv, entityDetail, listCatalog } from '../telemetry/catalog/search';
import { audit, parse, pid, zId, zSeverity, type Routes } from './helpers';

const DAY = 86_400_000;

const zMs = z.coerce.number().finite().nonnegative();
const zOptText = (max: number) => z.string().trim().max(max).nullish();
const zUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => !v || /^https?:\/\//i.test(v), 'Must be an http(s) URL');
const zKind = z.enum(ENTITY_KINDS);

const entityFields = {
  title: zOptText(200),
  description: z.string().max(5000).nullish(),
  owner: zOptText(200),
  tier: z.enum(SERVICE_TIERS).nullish(),
  lifecycle: zOptText(100),
  oncallServiceId: zId.nullish(),
  system: zOptText(200),
  type: zOptText(100),
  languages: z.array(z.string().trim().min(1).max(50)).max(20).nullish(),
  runbookUrl: zUrl.nullish(),
  repoUrl: zUrl.nullish(),
  docsUrl: zUrl.nullish(),
  chatChannel: zOptText(300),
  links: z
    .array(z.object({ name: z.string().trim().min(1).max(200), url: zUrl.refine((v) => !!v, 'URL is required'), type: z.string().trim().max(50).default('other') }))
    .max(50)
    .nullish(),
  contacts: z
    .array(z.object({ type: z.string().trim().min(1).max(50), contact: z.string().trim().min(1).max(500), name: z.string().trim().max(200).optional() }))
    .max(50)
    .nullish(),
  tags: z.array(z.string().trim().min(1).max(200)).max(100).nullish(),
  relations: z
    .array(z.object({ type: z.enum(RELATION_TYPES), target: z.string().trim().min(1).max(300) }))
    .max(200)
    .nullish(),
  spec: z
    .record(z.string(), z.unknown())
    .nullish()
    .refine((v) => !v || JSON.stringify(v).length <= 100_000, 'Spec is too large'),
};
const entityBody = z.object(entityFields);
const entityCreateBody = z.object({ kind: zKind, name: z.string().trim().min(1).max(200), ...entityFields });

const TEXT_FIELDS = ['title', 'owner', 'lifecycle', 'system', 'type', 'runbookUrl', 'repoUrl', 'docsUrl', 'chatChannel'] as const;

/** Body → entity input: blank text clears, relation targets become "kind:name", lists are deduplicated. */
function entityInput(b: z.infer<typeof entityBody>): EntityInput {
  const out: Record<string, unknown> = {};
  for (const f of ENTITY_FIELDS) {
    const v = (b as Record<string, unknown>)[f];
    if (v !== undefined) out[f] = v;
  }
  for (const f of TEXT_FIELDS) if (out[f] === '') out[f] = null;
  if (b.description === null) out.description = '';
  if (typeof out.system === 'string') out.system = out.system.replace(/^system:/i, '').trim() || null;
  if (b.languages) out.languages = [...new Set(b.languages.map((l) => l.toLowerCase()))];
  if (b.tags) out.tags = [...new Set(b.tags)];
  if (b.relations) {
    const seen = new Set<string>();
    const rels: { type: string; target: string }[] = [];
    for (const r of b.relations) {
      const t = parseEntityRef(r.target, r.type === 'providesApi' || r.type === 'consumesApi' ? 'api' : r.type === 'partOf' ? 'system' : 'service');
      if (!t) continue;
      const target = entityRef(t.kind, t.name);
      if (seen.has(`${r.type}|${target}`)) continue;
      seen.add(`${r.type}|${target}`);
      rels.push({ type: r.type, target });
    }
    out.relations = rels;
  }
  return out as EntityInput;
}

const params = z.object({ kind: z.string().trim().min(1).max(20), name: z.string().trim().min(1).max(200) });
function entityParams(req: FastifyRequest): { kind: EntityKind; name: string } {
  const p = parse(params, req.params);
  const kind = p.kind.toLowerCase();
  if (!isEntityKind(kind)) throw notFound('Entity');
  return { kind, name: p.name };
}

function range(q: { from?: number; to?: number }, def: number, max: number): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - def;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > max) from = to - max;
  return { from, to };
}
const rangeQuery = z.object({ from: zMs.optional(), to: zMs.optional() });

const listQuery = z.object({
  q: z.string().max(1000).optional(),
  kind: zKind.optional(),
  sort: z
    .string()
    .max(40)
    .optional()
    .refine((s) => !s || (SORTS as readonly string[]).includes(s.replace(/^-/, '')), `Sort by one of ${SORTS.join(', ')} (prefix - for descending)`),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const ruleBody = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  scorecard: z.string().trim().min(1).max(100),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  expression: z.string().trim().min(1).max(4000),
  enabled: z.boolean().optional(),
  kinds: z.array(zKind).max(ENTITY_KINDS.length).optional(),
});

const gitSourceBody = z.object({
  name: z.string().trim().min(1).max(200),
  repo: z.string().trim().min(3).max(201),
  branch: z.string().trim().min(1).max(200).optional(),
  path: z.string().trim().max(500).optional(),
  apiUrl: zUrl.optional(),
  token: z.string().max(1000).nullish(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  enabled: z.boolean().optional(),
});

const createServiceBody = z.object({
  name: z.string().trim().min(1).max(200),
  title: zOptText(200),
  description: z.string().max(5000).optional(),
  owner: zOptText(200),
  tier: z.enum(SERVICE_TIERS).nullish(),
  lifecycle: zOptText(100),
  system: zOptText(200),
  language: zOptText(50),
  runbookUrl: zUrl.nullish(),
  repoUrl: zUrl.nullish(),
  docsUrl: zUrl.nullish(),
  chatChannel: zOptText(300),
  tags: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  oncall: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('none') }),
    z.object({ mode: z.literal('existing'), serviceId: zId }),
    z.object({
      mode: z.literal('new'),
      policyId: zId.nullish(),
      targets: z.array(z.object({ type: z.enum(['user', 'schedule', 'channel']), id: zId })).max(20).optional(),
    }),
  ]),
  monitors: z
    .object({ latencyP95Ms: z.number().positive().max(3_600_000).nullish(), errorRatePct: z.number().positive().max(100).nullish() })
    .optional(),
});

const SERVICE_TEXT = ['title', 'owner', 'lifecycle', 'system', 'language', 'runbookUrl', 'repoUrl', 'docsUrl', 'chatChannel'] as const;
function createServiceInput(b: z.infer<typeof createServiceBody>): CreateServiceInput {
  const out = { ...b };
  for (const f of SERVICE_TEXT) if (out[f] === '') out[f] = null;
  return out;
}

/**
 * Software catalog and scorecards under /api/v1/catalog: entities (services, systems, APIs,
 * datastores, queues, teams) merged from definitions, git and telemetry; search, health, the
 * dependency graph, scorecard rules, git sources, definition import/export, gaps and actions.
 */
export const catalogRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ entities

  app.get('/catalog/entities', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    return listCatalog(ctx, q);
  });

  app.get('/catalog/export.csv', viewer, async (req, reply) => {
    const q = parse(listQuery, req.query);
    const res = await listCatalog(ctx, { ...q, limit: q.limit ?? 5000 });
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="opsvorn-catalog.csv"')
      .send(catalogCsv(res.entities));
  });

  app.post('/catalog/entities', responder, async (req, reply) => {
    const { kind, name, ...rest } = parse(entityCreateBody, req.body);
    await saveEntity(ctx, kind, name, entityInput(rest), { managedBy: 'ui', mustNotExist: true });
    await rescoreQuietly();
    await audit(ctx, req, 'catalog.entity.create', 'catalog_entity', entityRef(kind, name));
    return reply.code(201).send(await entityDetail(ctx, kind, name.trim()));
  });

  app.get('/catalog/entities/:kind/:name', viewer, async (req) => {
    const { kind, name } = entityParams(req);
    return entityDetail(ctx, kind, name);
  });

  app.patch('/catalog/entities/:kind/:name', responder, async (req) => {
    const { kind, name } = entityParams(req);
    await requireEntity(ctx, kind, name);
    const input = entityInput(parse(entityBody, req.body));
    await saveEntity(ctx, kind, name, input, { managedBy: 'ui' });
    await rescoreQuietly();
    await audit(ctx, req, 'catalog.entity.update', 'catalog_entity', entityRef(kind, name), { fields: Object.keys(input) });
    return entityDetail(ctx, kind, name);
  });

  app.delete('/catalog/entities/:kind/:name', responder, async (req, reply) => {
    const { kind, name } = entityParams(req);
    const e = await requireEntity(ctx, kind, name);
    if (e.git) throw badRequest(`${e.ref} is defined in ${e.git.repo}/${e.git.path}; delete it there and the next sync removes the link`);
    if (!e.managedBy) throw badRequest(`${e.ref} has no definition; it comes from telemetry`);
    await deleteEntity(ctx, kind, name);
    await rescoreQuietly();
    await audit(ctx, req, 'catalog.entity.delete', 'catalog_entity', e.ref);
    return reply.code(204).send();
  });

  app.get('/catalog/entities/:kind/:name/health', viewer, async (req) => {
    const { kind, name } = entityParams(req);
    const snap = await loadCatalog(ctx);
    const e = snap.byRef.get(entityRef(kind, name));
    if (!e) throw notFound('Entity');
    return entityHealth(ctx, snap, e, range(parse(rangeQuery, req.query), DAY, 30 * DAY));
  });

  app.get('/catalog/entities/:kind/:name/graph', viewer, async (req) => {
    const { kind, name } = entityParams(req);
    const q = parse(z.object({ depth: z.coerce.number().int().min(1).max(3).optional() }), req.query);
    const snap = await loadCatalog(ctx);
    const e = snap.byRef.get(entityRef(kind, name));
    if (!e) throw notFound('Entity');
    return entityGraph(ctx, snap, e, q.depth ?? 1);
  });

  app.get('/catalog/entities/:kind/:name/changes', viewer, async (req) => {
    const { kind, name } = entityParams(req);
    const e = await requireEntity(ctx, kind, name);
    return entityChanges(ctx, e, range(parse(rangeQuery, req.query), 7 * DAY, 90 * DAY));
  });

  app.get('/catalog/entities/:kind/:name/scorecard', viewer, async (req) => {
    const { kind, name } = entityParams(req);
    const snap = await loadCatalog(ctx);
    const e = snap.byRef.get(entityRef(kind, name));
    if (!e) throw notFound('Entity');
    return entityScorecard(ctx, e, snap);
  });

  app.get('/catalog/entities/:kind/:name/definition', viewer, async (req, reply) => {
    const { kind, name } = entityParams(req);
    const q = parse(z.object({ format: z.enum(['backstage', 'datadog']).default('backstage') }), req.query);
    const e = await requireEntity(ctx, kind, name);
    if (q.format === 'datadog' && e.kind === 'team') throw badRequest('Datadog entity definitions do not describe teams; use the Backstage format');
    return reply.header('content-type', 'text/yaml; charset=utf-8').send(q.format === 'datadog' ? toDatadogV3(e) : toBackstage(e));
  });

  app.post('/catalog/entities/:kind/:name/page', responder, async (req) => {
    const { kind, name } = entityParams(req);
    const e = await requireEntity(ctx, kind, name);
    const b = parse(
      z.object({ summary: z.string().trim().min(1).max(500).optional(), details: z.string().max(10_000).optional(), severity: zSeverity.optional() }),
      req.body ?? {},
    );
    if (!e.oncallServiceId) throw badRequest(`No on-call service is linked to ${e.ref}`);
    const who = req.user?.name ?? 'Someone';
    const label = e.title || e.name;
    const { alert, created } = await createAlert(
      ctx,
      {
        serviceId: e.oncallServiceId,
        summary: b.summary ?? `${who} needs the owner of ${label}`,
        details: b.details ?? `Paged from the ${label} page in the Opsvorn catalog by ${who}.`,
        severity: b.severity ?? 'high',
        source: 'catalog',
        dedupKey: `catalog:${e.ref}`,
        meta: { entity: e.ref, owner: e.owner, pagedBy: who },
      },
      { userId: req.user?.id ?? null, via: 'web', name: who },
    );
    await audit(ctx, req, 'catalog.entity.page', 'catalog_entity', e.ref, { alertId: alert.id });
    return { alertId: alert.id, created, serviceId: e.oncallServiceId, serviceName: e.oncallServiceName ?? '' };
  });

  app.post('/catalog/entities/:kind/:name/conflicts/resolve', responder, async (req) => {
    const { kind, name } = entityParams(req);
    const b = parse(z.object({ field: z.enum(ENTITY_FIELDS), use: z.enum(['git', 'local']) }), req.body);
    await resolveConflict(ctx, kind, name, b.field, b.use);
    await rescoreQuietly();
    await audit(ctx, req, 'catalog.conflict.resolve', 'catalog_entity', entityRef(kind, name), b);
    return entityDetail(ctx, kind, name);
  });

  app.get('/catalog/conflicts', viewer, async () => {
    const snap = await loadCatalog(ctx);
    return {
      conflicts: snap.entities
        .filter((e) => e.conflicts.length)
        .flatMap((e) => e.conflicts.map((c) => ({ ref: e.ref, kind: e.kind, name: e.name, git: e.git, ...c }))),
    };
  });

  // ------------------------------------------------------------ definitions

  app.post('/catalog/definitions', responder, async (req) => {
    const body = typeof req.body === 'string' ? { content: req.body } : req.body;
    const b = parse(z.object({ content: z.string().min(1).max(1024 * 1024), dryRun: z.boolean().default(false), label: z.string().max(200).optional() }), body);
    const res = await importDefinitions(ctx, b.content, { dryRun: b.dryRun, label: b.label });
    if (!b.dryRun) {
      const counts = { create: 0, update: 0, unchanged: 0, skipped: 0 };
      for (const i of res.items) counts[i.action]++;
      await audit(ctx, req, 'catalog.definitions.import', 'catalog_entity', null, { ...counts, errors: res.errors.length });
    }
    return res;
  });

  // ------------------------------------------------------------ scorecards

  app.get('/catalog/scorecards', viewer, async (req) => {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(90).optional() }), req.query);
    return scorecardsOverview(ctx, { days: q.days ?? 30 });
  });

  app.post('/catalog/scorecards/evaluate', responder, async (req) => {
    const res = await evaluateCatalog(ctx);
    await audit(ctx, req, 'catalog.scorecards.evaluate', 'catalog_rule', null, { entities: res.entities });
    return res;
  });

  app.post('/catalog/scorecards/preview', viewer, async (req) => {
    const b = parse(z.object({ expression: z.string().max(4000), kinds: z.array(zKind).max(ENTITY_KINDS.length).optional() }), req.body);
    return previewRule(ctx, b.expression, b.kinds?.length ? b.kinds : ['service']);
  });

  app.get('/catalog/rules', viewer, async () => ({ rules: await listRules(ctx) }));

  app.post('/catalog/rules', admin, async (req, reply) => {
    const rule = await createRule(ctx, parse(ruleBody, req.body));
    await audit(ctx, req, 'catalog.rule.create', 'catalog_rule', rule.id, { key: rule.key });
    return reply.code(201).send(rule);
  });

  app.patch('/catalog/rules/:id', admin, async (req) => {
    const id = pid(req);
    const rule = await updateRule(ctx, id, parse(ruleBody.partial(), req.body));
    await audit(ctx, req, 'catalog.rule.update', 'catalog_rule', id, { key: rule.key });
    return rule;
  });

  app.delete('/catalog/rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    const rule = await deleteRule(ctx, id);
    await audit(ctx, req, 'catalog.rule.delete', 'catalog_rule', id, { key: rule.key });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ git sources

  app.get('/catalog/git-sources', viewer, async () => ({ sources: await listGitSources(ctx) }));

  app.get('/catalog/git-sources/:id', viewer, async (req) => getGitSource(ctx, pid(req)));

  app.post('/catalog/git-sources', admin, async (req, reply) => {
    const src = await createGitSource(ctx, parse(gitSourceBody, req.body));
    await audit(ctx, req, 'catalog.git_source.create', 'catalog_git_source', src.id, { repo: src.repo });
    return reply.code(201).send(src);
  });

  app.patch('/catalog/git-sources/:id', admin, async (req) => {
    const id = pid(req);
    const src = await updateGitSource(ctx, id, parse(gitSourceBody.partial(), req.body));
    await audit(ctx, req, 'catalog.git_source.update', 'catalog_git_source', id, { repo: src.repo });
    return src;
  });

  app.delete('/catalog/git-sources/:id', admin, async (req) => {
    const id = pid(req);
    const res = await deleteGitSource(ctx, id);
    await audit(ctx, req, 'catalog.git_source.delete', 'catalog_git_source', id, res);
    return res;
  });

  app.post('/catalog/git-sources/:id/sync', admin, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ force: z.boolean().optional() }), req.body ?? {});
    await getGitSource(ctx, id);
    const res = await syncGitSource(ctx, id, { force: b.force });
    await audit(ctx, req, 'catalog.git_source.sync', 'catalog_git_source', id, { status: res.status, created: res.created, updated: res.updated, conflicts: res.conflicts });
    return res;
  });

  // ------------------------------------------------------------ gaps and actions

  app.get('/catalog/gaps', viewer, async () => catalogGaps(ctx));

  app.post('/catalog/actions/create-service', responder, async (req, reply) => {
    if (!req.user) throw badRequest('Creating a service needs a signed-in user');
    const b = parse(createServiceBody, req.body);
    // On-call services and escalation policies are admin-managed everywhere else.
    if (b.oncall.mode === 'new' && !hasRole(req.user, 'admin')) throw forbidden('Creating an on-call service needs the admin role; pick an existing one instead');
    const res = await createService(ctx, req.user, createServiceInput(b));
    await audit(ctx, req, 'catalog.service.create', 'catalog_entity', res.ref, {
      oncallServiceId: res.oncallServiceId,
      escalationPolicyId: res.escalationPolicyId,
      monitors: res.monitorIds.length,
    });
    return reply.code(201).send(res);
  });

  async function rescoreQuietly(): Promise<void> {
    await rescore(ctx).catch((err: unknown) => ctx.log.warn(`catalog: rescore failed: ${errorMessage(err)}`));
  }
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const catalogRootRoutes: Routes = () => {};
