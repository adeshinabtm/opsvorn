import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { INSIGHT_KINDS, INSIGHT_SEVERITIES, INSIGHT_STATUSES, SERVICE_TIERS, type InsightAction } from '../shared/insights';
import { analyzeSpans } from '../telemetry/insights/analyze';
import { compareDeployments, listDeployments } from '../telemetry/insights/deployments';
import { insightSettings } from '../telemetry/insights/events';
import {
  addInsightActivity,
  insightAction,
  insightDetail,
  insightFeed,
  insightFeedback,
  insightSeries,
  insightSummary,
  pageInsight,
  runDetection,
  saveInsightSettings,
  type ActingUser,
} from '../telemetry/insights/engine';
import {
  deleteServiceDefinition,
  getServiceDefinition,
  importServiceDefinitions,
  listServiceDefinitions,
  ownershipSummaries,
  pageOwner,
  serviceOwnership,
  upsertServiceDefinition,
} from '../telemetry/insights/ownership';
import { createMute, createRule, deleteMute, deleteRule, ensureDefaultRule, getRule, listMutes, listRules, updateRule } from '../telemetry/insights/paging';
import { audit, parse, pid, zId, type Routes } from './helpers';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const zMs = z.coerce.number().finite().nonnegative();
const zName = z.string().trim().min(1).max(500);
const zOptText = (max: number) => z.string().trim().max(max).nullish();
const csv = <T extends string>(values: readonly T[]) =>
  z
    .string()
    .max(500)
    .optional()
    .transform((s, c) => {
      const out: T[] = [];
      for (const part of (s ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
        if (!(values as readonly string[]).includes(part)) {
          c.addIssue({ code: 'custom', message: `Unknown value "${part}" (expected ${values.join(', ')})` });
          return z.NEVER;
        }
        out.push(part as T);
      }
      return out;
    });
const zBool = z.enum(['1', '0', 'true', 'false']).optional();
const isTrue = (v: string | undefined) => v === '1' || v === 'true';

function range(q: { from?: number; to?: number }, def: number, max: number): { from: number; to: number } {
  const to = q.to || Date.now();
  let from = q.from || to - def;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > max) from = to - max;
  return { from, to };
}

const actingUser = (req: FastifyRequest): ActingUser => ({ id: req.user?.id ?? null, name: req.user?.name ?? 'Someone' });
const serviceParam = (req: FastifyRequest) => parse(z.object({ service: zName }), req.params).service;

const feedQuery = z.object({
  from: zMs.optional(),
  to: zMs.optional(),
  status: csv(INSIGHT_STATUSES),
  severity: csv(INSIGHT_SEVERITIES),
  kind: csv(INSIGHT_KINDS),
  service: z.string().trim().max(500).optional(),
  env: z.string().trim().max(200).optional(),
  q: z.string().max(500).optional(),
  muted: zBool,
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const ruleBody = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(true),
  service: z.string().trim().min(1).max(500).default('*'),
  env: zOptText(200).transform((v) => v || null),
  kinds: z.array(z.enum(INSIGHT_KINDS)).max(INSIGHT_KINDS.length).default([]),
  minSeverity: z.enum(INSIGHT_SEVERITIES).default('critical'),
  target: z.enum(['owner', 'service']).default('owner'),
  oncallServiceId: zId.nullish().transform((v) => v ?? null),
});
const rulePatch = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  service: z.string().trim().min(1).max(500).optional(),
  env: zOptText(200).transform((v) => (v === undefined ? undefined : v || null)),
  kinds: z.array(z.enum(INSIGHT_KINDS)).max(INSIGHT_KINDS.length).optional(),
  minSeverity: z.enum(INSIGHT_SEVERITIES).optional(),
  target: z.enum(['owner', 'service']).optional(),
  oncallServiceId: zId.nullish(),
});

const muteBody = z.object({
  service: z.string().trim().min(1).max(500),
  env: zOptText(200),
  kinds: z.array(z.enum(INSIGHT_KINDS)).max(INSIGHT_KINDS.length).optional(),
  reason: z.string().trim().max(500).optional(),
  until: zMs.nullish(),
  /** Insight the mute was created from (recorded in its activity). */
  insightId: zId.optional(),
});

const settingsBody = z.object({
  retentionDays: z.number().int().min(1).max(365).optional(),
  eventsRetentionDays: z.number().int().min(1).max(730).optional(),
  resolveAfterMinutes: z.number().int().min(2).max(240).optional(),
  autoDeployEvents: z.boolean().optional(),
});

const analyzeBody = z.object({
  selection: z.object({ query: z.string().max(4000).optional(), from: zMs, to: zMs, entryOnly: z.boolean().optional() }),
  baseline: z.object({ query: z.string().max(4000).optional(), from: zMs.optional(), to: zMs.optional() }).optional(),
});

const zUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => !v || /^https?:\/\//i.test(v), 'Must be an http(s) URL');
const definitionFields = {
  displayName: zOptText(200),
  description: z.string().max(5000).nullish(),
  team: zOptText(200),
  tier: z.enum(SERVICE_TIERS).nullish(),
  lifecycle: zOptText(100),
  oncallServiceId: zId.nullish(),
  runbookUrl: zUrl.nullish(),
  repoUrl: zUrl.nullish(),
  docsUrl: zUrl.nullish(),
  chatChannel: zOptText(300),
  links: z
    .array(z.object({ name: z.string().trim().min(1).max(200), url: zUrl.refine((v) => !!v, 'URL is required'), type: z.string().trim().max(50).default('other') }))
    .max(50)
    .optional(),
  contacts: z
    .array(z.object({ type: z.string().trim().min(1).max(50), contact: z.string().trim().min(1).max(500), name: z.string().trim().max(200).optional() }))
    .max(50)
    .optional(),
  tags: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
};
const definitionBody = z.object(definitionFields);
const definitionCreateBody = z.object({ service: zName, ...definitionFields });

/** Strips nulls the client sent for "not set" into the input shape (undefined = keep, null = clear). */
function definitionInput(b: z.infer<typeof definitionBody>) {
  return { ...b, description: b.description === null ? '' : b.description };
}

/**
 * Insights (anomaly detection, root cause, paging rules), deployments and service ownership under
 * /api/v1. Change events live in api/events.ts.
 */
export const insightRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ feed

  app.get('/insights', viewer, async (req) => {
    const q = parse(feedQuery, req.query);
    return insightFeed(ctx, {
      ...range(q, DAY, 90 * DAY),
      status: q.status,
      severity: q.severity,
      kind: q.kind,
      service: q.service || null,
      env: q.env || null,
      q: q.q || null,
      muted: isTrue(q.muted),
      limit: q.limit,
    });
  });

  app.get('/insights/summary', viewer, async () => insightSummary(ctx));

  app.post('/insights/run', admin, async (req) => {
    const stats = await runDetection(ctx);
    await audit(ctx, req, 'insights.run', 'insights', null, { opened: stats.opened, resolved: stats.resolved });
    return stats;
  });

  app.post('/insights/analyze', viewer, async (req) => analyzeSpans(ctx, parse(analyzeBody, req.body)));

  // ------------------------------------------------------------ settings

  app.get('/insights/settings', viewer, async () => insightSettings(ctx));

  app.put('/insights/settings', admin, async (req) => {
    const b = parse(settingsBody, req.body);
    const next = await saveInsightSettings(ctx, b);
    await audit(ctx, req, 'insights.settings', 'insights', null, b);
    return next;
  });

  // ------------------------------------------------------------ rules

  app.get('/insights/rules', viewer, async () => ({ rules: await listRules(ctx) }));

  app.post('/insights/rules', admin, async (req, reply) => {
    const rule = await createRule(ctx, parse(ruleBody, req.body), req.user?.id ?? null);
    await audit(ctx, req, 'insights.rule.create', 'insight_rule', rule.id, { name: rule.name });
    return reply.code(201).send(rule);
  });

  app.post('/insights/rules/default', admin, async (req, reply) => {
    const rule = await ensureDefaultRule(ctx, req.user?.id ?? null);
    await audit(ctx, req, 'insights.rule.default', 'insight_rule', rule.id);
    return reply.code(201).send(rule);
  });

  app.get('/insights/rules/:id', viewer, async (req) => getRule(ctx, pid(req)));

  app.put('/insights/rules/:id', admin, async (req) => {
    const id = pid(req);
    const rule = await updateRule(ctx, id, parse(rulePatch, req.body));
    await audit(ctx, req, 'insights.rule.update', 'insight_rule', id, { name: rule.name });
    return rule;
  });

  app.delete('/insights/rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    if (!(await deleteRule(ctx, id))) throw notFound('Rule');
    await audit(ctx, req, 'insights.rule.delete', 'insight_rule', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ mutes

  app.get('/insights/mutes', viewer, async (req) => {
    const q = parse(z.object({ all: zBool }), req.query);
    return { mutes: await listMutes(ctx, { all: isTrue(q.all) }) };
  });

  app.post('/insights/mutes', responder, async (req, reply) => {
    const b = parse(muteBody, req.body);
    const mute = await createMute(ctx, b, req.user?.id ?? null);
    if (b.insightId) {
      const until = mute.until ? ` until ${new Date(mute.until).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
      const scope = `${mute.service}${mute.env ? ` (env ${mute.env})` : ''}${mute.kinds.length ? ` · ${mute.kinds.join(', ')}` : ''}`;
      await addInsightActivity(ctx, b.insightId, {
        at: Date.now(),
        type: 'muted',
        message: `${actingUser(req).name} muted insights for ${scope}${until}${mute.reason ? `: ${mute.reason}` : ''}`,
        user: actingUser(req).name,
      }).catch(() => undefined);
    }
    await audit(ctx, req, 'insights.mute.create', 'insight_mute', mute.id, { service: mute.service });
    return reply.code(201).send(mute);
  });

  app.delete('/insights/mutes/:id', responder, async (req, reply) => {
    const id = pid(req);
    if (!(await deleteMute(ctx, id))) throw notFound('Mute');
    await audit(ctx, req, 'insights.mute.delete', 'insight_mute', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ deployments

  app.get('/insights/deployments', viewer, async (req) => {
    const q = parse(z.object({ service: zName, env: z.string().trim().max(200).optional(), from: zMs.optional(), to: zMs.optional() }), req.query);
    return listDeployments(ctx, { service: q.service, env: q.env || null, ...range(q, 7 * DAY, 90 * DAY) });
  });

  app.get('/insights/deployments/compare', viewer, async (req) => {
    const q = parse(z.object({ service: zName, env: z.string().trim().max(200).optional(), a: z.string().trim().min(1).max(200), b: z.string().trim().min(1).max(200) }), req.query);
    if (q.a === q.b) throw badRequest('Choose two different versions');
    return compareDeployments(ctx, { service: q.service, env: q.env || null, a: q.a, b: q.b });
  });

  // ------------------------------------------------------------ one insight

  app.get('/insights/:id', viewer, async (req) => insightDetail(ctx, pid(req)));

  app.get('/insights/:id/series', viewer, async (req) => insightSeries(ctx, pid(req)));

  for (const action of ['resolve', 'dismiss', 'reopen'] as InsightAction[]) {
    app.post(`/insights/:id/${action}`, responder, async (req) => {
      const id = pid(req);
      const insight = await insightAction(ctx, id, action, actingUser(req));
      await audit(ctx, req, `insights.${action}`, 'insight', id);
      return insight;
    });
  }

  app.post('/insights/:id/feedback', responder, async (req) => {
    const b = parse(z.object({ value: z.enum(['useful', 'not_useful']).nullable() }), req.body);
    return insightFeedback(ctx, pid(req), b.value, actingUser(req));
  });

  app.post('/insights/:id/page', responder, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ oncallServiceId: zId.nullish(), message: z.string().max(2000).nullish() }), req.body ?? {});
    const res = await pageInsight(ctx, id, b, actingUser(req));
    await audit(ctx, req, 'insights.page', 'insight', id, { alertId: res.alertId, serviceId: res.serviceId });
    return res;
  });

  // ------------------------------------------------------------ service ownership

  app.get('/service-definitions', viewer, async () => ({ definitions: await listServiceDefinitions(ctx) }));

  app.get('/service-definitions/:service', viewer, async (req) => {
    const def = await getServiceDefinition(ctx, serviceParam(req));
    if (!def) throw notFound('Service definition');
    return def;
  });

  app.post('/service-definitions', responder, async (req, reply) => {
    const { service, ...rest } = parse(definitionCreateBody, req.body);
    const { definition } = await upsertServiceDefinition(ctx, service, definitionInput(rest), { mustNotExist: true });
    await audit(ctx, req, 'service_definition.create', 'service_definition', definition.service);
    return reply.code(201).send(definition);
  });

  app.put('/service-definitions/:service', responder, async (req) => {
    const service = serviceParam(req);
    const { definition, created } = await upsertServiceDefinition(ctx, service, definitionInput(parse(definitionBody, req.body)));
    await audit(ctx, req, created ? 'service_definition.create' : 'service_definition.update', 'service_definition', definition.service);
    return definition;
  });

  app.delete('/service-definitions/:service', responder, async (req, reply) => {
    const service = serviceParam(req);
    if (!(await deleteServiceDefinition(ctx, service))) throw notFound('Service definition');
    await audit(ctx, req, 'service_definition.delete', 'service_definition', service);
    return reply.code(204).send();
  });

  app.post('/service-definitions/import', responder, async (req) => {
    const result = await importServiceDefinitions(ctx, req.body);
    await audit(ctx, req, 'service_definition.import', 'service_definition', null, { imported: result.imported.length, errors: result.errors.length });
    return result;
  });

  app.get('/service-ownership', viewer, async (req) => {
    const q = parse(z.object({ oncallServiceId: zId.optional() }), req.query);
    return { services: await ownershipSummaries(ctx, { oncallServiceId: q.oncallServiceId ?? null }) };
  });

  app.get('/service-ownership/:service', viewer, async (req) => serviceOwnership(ctx, serviceParam(req)));

  app.post('/service-ownership/:service/page', responder, async (req) => {
    const service = serviceParam(req);
    const b = parse(
      z.object({ summary: z.string().trim().min(1).max(500).optional(), details: z.string().max(10_000).optional(), severity: z.enum(INSIGHT_SEVERITIES).optional() }),
      req.body ?? {},
    );
    const user = actingUser(req);
    const res = await pageOwner(
      ctx,
      service,
      {
        summary: b.summary ?? `${user.name} needs the owner of ${service}`,
        details: b.details ?? `Paged from the ${service} service page in Opsvorn by ${user.name}.`,
        severity: b.severity ?? 'high',
        meta: { pagedBy: user.name },
      },
      { userId: user.id, via: 'web', name: user.name },
    );
    await audit(ctx, req, 'service_ownership.page', 'service_definition', service, { alertId: res.alertId });
    return res;
  });
};
