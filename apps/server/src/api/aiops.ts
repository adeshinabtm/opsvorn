import { and, count, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { groupDetail, listGroups, removeFromGroup } from '../aiops/groups';
import { LEARN_DAYS, learn, learnedAt, suggestionList } from '../aiops/learn';
import { simulate, valuesOf } from '../aiops/match';
import { invalidateCorrelationRules, listRules, presentRule } from '../aiops/rules';
import { loadHistory, loadTopology } from '../aiops/subjects';
import { alerts, correlationGroups, correlationMembers, correlationRules, correlationSuggestions, monitors, pagingAlertState, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { ackAlert, resolveAlert, type Actor } from '../engine/alerts';
import { badRequest, notFound } from '../lib/util';
import { CORRELATION_FIELDS, CORRELATION_LIMITS, CORRELATION_LINKS, CORRELATION_PAGING, type CorrelationOverview, type CorrelationRuleInput } from '../shared/correlation';
import { requireRole } from '../auth';
import { audit, clampInt, parse, pid, pnum, zId, type Routes } from './helpers';
import { normalizeConditions, zCondition } from './paging';

const DAY = 86_400_000;
const PREVIEW_DAYS = 14;
const PREVIEW_ALERTS = 20_000;
const KNOWN_LINK_FIELDS = new Set(CORRELATION_FIELDS.map((f) => f.value));
const LINK_FIELD = /^(tag:[\p{L}\p{N}_./-]{1,100}|meta\.[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d+\])*)$/u;

const zRule = z.object({
  name: z.string().trim().min(1, 'Give the rule a name').max(CORRELATION_LIMITS.name),
  description: z.string().trim().max(CORRELATION_LIMITS.description).default(''),
  enabled: z.boolean().default(true),
  matchMode: z.enum(['all', 'any']).default('all'),
  conditions: z.array(zCondition).max(CORRELATION_LIMITS.conditions).default([]),
  link: z.enum(CORRELATION_LINKS),
  fields: z.array(z.string().trim().min(1).max(200)).max(CORRELATION_LIMITS.fields).default([]),
  members: z
    .array(z.object({ signature: z.string().min(1).max(400), label: z.string().max(500).default(''), serviceId: zId.nullable().default(null), monitorId: zId.nullable().default(null) }))
    .max(CORRELATION_LIMITS.members)
    .default([]),
  windowMinutes: z.number().int().min(1).max(CORRELATION_LIMITS.maxWindowMinutes).default(15),
  paging: z.enum(CORRELATION_PAGING).default('first'),
});
const zSuggestionId = z.string().regex(/^[a-f0-9]{8,64}$/);

/** Alert correlation: groups across services, the rules that build them and patterns learned from history. */
export const aiopsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const actorOf = (req: { user: { id: string; via: string } | null }): Actor => ({ userId: req.user!.id, via: req.user!.via === 'api_key' ? 'api' : 'web' });

  const checked = (body: unknown): CorrelationRuleInput => {
    const rule = parse(zRule, body);
    const conditions = normalizeConditions(rule.conditions);
    if (rule.link === 'fields') {
      if (!rule.fields.length) throw badRequest('Choose at least one field that the alerts must have in common');
      const unknown = rule.fields.find((f) => !KNOWN_LINK_FIELDS.has(f) && !LINK_FIELD.test(f));
      if (unknown) throw badRequest(`Unknown field "${unknown}" (use tag:<name> for tags and meta.<path> for payload fields)`);
    }
    const members = [...new Map(rule.members.map((m) => [m.signature, m])).values()];
    if (rule.link === 'set' && members.length < 2) throw badRequest('Choose at least two alerts that belong together');
    return { ...rule, conditions, fields: rule.link === 'fields' ? [...new Set(rule.fields)] : [], members: rule.link === 'set' ? members : [] };
  };

  const loadRule = async (id: string) => {
    const [rule] = await ctx.db.select().from(correlationRules).where(eq(correlationRules.id, id));
    if (!rule) throw notFound('Rule');
    return rule;
  };

  const create = async (rule: CorrelationRuleInput, source: 'manual' | 'learned', userId: string | null) => {
    const [at] = await ctx.db.select({ n: count(), last: sql<number>`coalesce(max(${correlationRules.position}), -1)::int` }).from(correlationRules);
    if (at!.n >= CORRELATION_LIMITS.rules) throw badRequest(`There can be at most ${CORRELATION_LIMITS.rules} correlation rules`);
    const [row] = await ctx.db
      .insert(correlationRules)
      .values({ ...rule, source, position: at!.last + 1, createdBy: userId })
      .returning();
    invalidateCorrelationRules(ctx);
    if (rule.link === 'dependencies') loadTopology(ctx).catch(() => undefined);
    return presentRule(row!);
  };

  // ------------------------------------------------------------------------------ groups

  app.get('/correlations/overview', viewer, async (req): Promise<CorrelationOverview> => {
    const days = clampInt((req.query as { days?: string }).days, 30, 1, 90);
    const from = new Date(Date.now() - days * DAY);
    const [[all], [groups], [open], [rules], [fresh], at] = await Promise.all([
      ctx.db
        .select({ n: count(), folded: sql<number>`(count(*) filter (where ${pagingAlertState.parentAlertId} is not null))::int` })
        .from(alerts)
        .leftJoin(pagingAlertState, eq(pagingAlertState.alertId, alerts.id))
        .where(gte(alerts.createdAt, from)),
      ctx.db.select({ n: count() }).from(correlationGroups).where(gte(correlationGroups.startedAt, from)),
      ctx.db.select({ n: count() }).from(correlationGroups).where(isNull(correlationGroups.resolvedAt)),
      ctx.db.select({ n: count() }).from(correlationRules).where(eq(correlationRules.enabled, true)),
      ctx.db.select({ n: count() }).from(correlationSuggestions).where(eq(correlationSuggestions.status, 'new')),
      learnedAt(ctx),
    ]);
    return { days, alerts: all!.n, folded: all!.folded, groups: groups!.n, openGroups: open!.n, rules: rules!.n, suggestions: fresh!.n, learnedAt: at };
  });

  app.get('/correlations/groups', viewer, async (req) => {
    const q = req.query as { status?: string; limit?: string; offset?: string };
    const status = q.status === 'open' || q.status === 'resolved' ? q.status : 'all';
    return listGroups(ctx, { status, limit: clampInt(q.limit, 50, 1, 200), offset: clampInt(q.offset, 0, 0, 100_000) });
  });

  app.get('/correlations/groups/:id', viewer, async (req) => {
    const group = await groupDetail(ctx, pnum(req));
    if (!group) throw notFound('Group');
    return group;
  });

  /** The group an alert belongs to, for the alert page. */
  app.get('/correlations/alerts/:id', viewer, async (req) => {
    const [member] = await ctx.db.select({ groupId: correlationMembers.groupId }).from(correlationMembers).where(eq(correlationMembers.alertId, pnum(req)));
    return { group: member ? await groupDetail(ctx, member.groupId) : null };
  });

  for (const verb of ['ack', 'resolve'] as const) {
    app.post(`/correlations/groups/:id/${verb}`, responder, async (req) => {
      const id = pnum(req);
      const open = await ctx.db
        .select({ id: alerts.id })
        .from(correlationMembers)
        .innerJoin(alerts, eq(alerts.id, correlationMembers.alertId))
        .where(and(eq(correlationMembers.groupId, id), verb === 'ack' ? eq(alerts.status, 'triggered') : ne(alerts.status, 'resolved')))
        .orderBy(alerts.id);
      for (const a of open) await (verb === 'ack' ? ackAlert : resolveAlert)(ctx, a.id, actorOf(req));
      const group = await groupDetail(ctx, id);
      if (!group) throw notFound('Group');
      return group;
    });
  }

  app.delete('/correlations/groups/:id/alerts/:alertId', responder, async (req) => {
    const id = pnum(req);
    const alertId = parse(z.coerce.number().int().positive(), (req.params as { alertId: string }).alertId);
    const res = await removeFromGroup(ctx, id, alertId);
    if (!res.removed) throw notFound('Alert in this group');
    await addAlertLog(ctx.db, alertId, 'ungrouped', res.pages ? 'Taken out of its group: pages by itself now' : 'Taken out of its group', req.user!.id, { correlationGroupId: id });
    return res;
  });

  // ------------------------------------------------------------------------------- rules

  app.get('/correlations/rules', viewer, async () => ({ rules: await listRules(ctx) }));

  app.post('/correlations/rules', admin, async (req) => {
    const rule = await create(checked(req.body), 'manual', req.user!.id);
    await audit(ctx, req, 'create', 'correlation_rule', rule.id, { name: rule.name });
    return rule;
  });

  app.put('/correlations/rules/:id', admin, async (req) => {
    const before = await loadRule(pid(req));
    const [row] = await ctx.db
      .update(correlationRules)
      .set({ ...checked(req.body), updatedAt: new Date() })
      .where(eq(correlationRules.id, before.id))
      .returning();
    invalidateCorrelationRules(ctx);
    await audit(ctx, req, 'update', 'correlation_rule', before.id, { name: row!.name });
    return presentRule(row!);
  });

  app.delete('/correlations/rules/:id', admin, async (req) => {
    const rule = await loadRule(pid(req));
    await ctx.db.delete(correlationRules).where(eq(correlationRules.id, rule.id));
    // Its pattern can be offered again.
    await ctx.db.delete(correlationSuggestions).where(eq(correlationSuggestions.ruleId, rule.id));
    invalidateCorrelationRules(ctx);
    await audit(ctx, req, 'delete', 'correlation_rule', rule.id, { name: rule.name });
    return { ok: true };
  });

  app.post('/correlations/rules/reorder', admin, async (req) => {
    const { ids } = parse(z.object({ ids: z.array(zId).min(1).max(1000) }), req.body);
    const known = (await listRules(ctx)).map((r) => r.id);
    if (ids.some((id) => !known.includes(id))) throw badRequest('Unknown rule');
    const order = [...new Set([...ids, ...known])];
    for (const [i, id] of order.entries()) await ctx.db.update(correlationRules).set({ position: i }).where(eq(correlationRules.id, id));
    invalidateCorrelationRules(ctx);
    await audit(ctx, req, 'reorder', 'correlation_rule', null, { ids: order });
    return { rules: await listRules(ctx) };
  });

  /** What a rule would have done with the alerts of the last two weeks. */
  app.post('/correlations/preview', viewer, async (req) => {
    const rule = checked({ ...(req.body as object), name: 'Preview' });
    const [history, topology] = await Promise.all([loadHistory(ctx, PREVIEW_DAYS, PREVIEW_ALERTS), loadTopology(ctx)]);
    return simulate(rule, history, topology.graph, PREVIEW_DAYS);
  });

  /** Fields and values of recent alerts, and the alerts themselves, for the rule editor. */
  app.get('/correlations/fields', viewer, async () => {
    const history = await loadHistory(ctx, PREVIEW_DAYS, 2_000);
    const names = new Set([...CORRELATION_FIELDS.map((f) => f.value), ...history.flatMap((s) => [...s.tags.keys()].map((t) => `tag:${t}`))]);
    const fields = [...names].map((field) => {
      const values = new Map<string, number>();
      let alertsWith = 0;
      for (const s of history) {
        const list = valuesOf(s, field);
        if (list.length) alertsWith++;
        for (const v of list) values.set(v, (values.get(v) ?? 0) + 1);
      }
      return { field, alerts: alertsWith, values: values.size, examples: [...values].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([v]) => v) };
    });
    const signatures = new Map<string, { signature: string; label: string; serviceId: string | null; serviceName: string; monitorId: string | null; alerts: number }>();
    for (const s of history) {
      const known = signatures.get(s.signature);
      if (known) known.alerts++;
      else signatures.set(s.signature, { signature: s.signature, label: s.view.summary, serviceId: s.serviceId, serviceName: s.serviceName, monitorId: s.monitorId, alerts: 1 });
    }
    return {
      days: PREVIEW_DAYS,
      alerts: history.length,
      fields: fields.filter((f) => f.alerts > 0 || KNOWN_LINK_FIELDS.has(f.field)).sort((a, b) => Number(KNOWN_LINK_FIELDS.has(b.field)) - Number(KNOWN_LINK_FIELDS.has(a.field)) || b.alerts - a.alerts).slice(0, 60),
      signatures: [...signatures.values()].sort((a, b) => b.alerts - a.alerts).slice(0, 300),
    };
  });

  // ---------------------------------------------------------------------------- patterns

  app.get('/correlations/suggestions', viewer, async (req) => {
    const { status } = req.query as { status?: string };
    return { days: LEARN_DAYS, learnedAt: await learnedAt(ctx), items: await suggestionList(ctx, status === 'dismissed' || status === 'accepted' ? status : 'new') };
  });

  app.post('/correlations/learn', admin, async (req) => {
    const res = await ctx.mutex.run('correlation-learning', () => learn(ctx));
    await audit(ctx, req, 'learn', 'correlation_suggestion', null, res);
    return res;
  });

  const loadSuggestion = async (id: string) => {
    const [row] = await ctx.db.select().from(correlationSuggestions).where(eq(correlationSuggestions.id, parse(zSuggestionId, id)));
    if (!row) throw notFound('Pattern');
    return row;
  };

  app.post('/correlations/suggestions/:id/accept', admin, async (req) => {
    const row = await loadSuggestion((req.params as { id: string }).id);
    if (row.status === 'accepted') throw badRequest('This pattern already has a rule');
    const body = parse(z.object({ name: zRule.shape.name.optional(), paging: z.enum(CORRELATION_PAGING).optional() }), req.body ?? {});
    const ids = [...new Set(row.members.map((m) => m.serviceId).filter((id): id is string => id !== null))];
    const names = ids.length ? (await ctx.db.select({ name: services.name }).from(services).where(inArray(services.id, ids))).map((s) => s.name) : [];
    const rule = await create(
      checked({
        name: body.name ?? `${names.slice(0, 3).join(', ') || 'Alerts'}${names.length > 3 ? ` and ${names.length - 3} more` : ''} fire together`.slice(0, CORRELATION_LIMITS.name),
        description: `Learned from ${row.stats.times} times in ${row.stats.days} days.`,
        link: 'set',
        members: row.members,
        windowMinutes: Math.min(CORRELATION_LIMITS.maxWindowMinutes, Math.max(10, Math.ceil(row.stats.secondsApart / 60) * 2)),
        paging: body.paging ?? 'first',
      }),
      'learned',
      req.user!.id,
    );
    await ctx.db.update(correlationSuggestions).set({ status: 'accepted', ruleId: rule.id, updatedAt: new Date() }).where(eq(correlationSuggestions.id, row.id));
    await audit(ctx, req, 'create', 'correlation_rule', rule.id, { name: rule.name, pattern: row.id });
    return rule;
  });

  for (const [verb, status] of [
    ['dismiss', 'dismissed'],
    ['restore', 'new'],
  ] as const) {
    app.post(`/correlations/suggestions/:id/${verb}`, admin, async (req) => {
      const row = await loadSuggestion((req.params as { id: string }).id);
      if (row.status === 'accepted') throw badRequest('This pattern already has a rule');
      await ctx.db.update(correlationSuggestions).set({ status, updatedAt: new Date() }).where(eq(correlationSuggestions.id, row.id));
      await audit(ctx, req, verb, 'correlation_suggestion', null, { pattern: row.id });
      return { ok: true };
    });
  }
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const aiopsRootRoutes: Routes = () => {};
