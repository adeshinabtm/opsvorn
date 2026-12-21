// Unified error tracking API. Under /api/v1: the issue inbox and detail, lifecycle (resolve, ignore,
// assign, merge), grouping and ownership rules, issue alerts, Sentry-compatible projects (DSNs),
// webhooks, source maps, releases and the generic event intake. At the root: the Sentry store and
// envelope endpoints any Sentry SDK can send to.
import { asc, eq, inArray, isNull, or } from 'drizzle-orm';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { channels, etAlertRules, etFingerprintRules, etOwnershipRules, etSavedFilters, etWebhooks, ingestKeys, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, errorMessage, forbidden, HttpError, notFound, unauthorized } from '../lib/util';
import { ALERT_TRIGGERS, closeRuleAlerts, previewAlertRule } from '../telemetry/errors/alerts';
import { upsertRelease } from '../telemetry/errors/commits';
import { isRuleField } from '../telemetry/errors/grouping';
import { ingestErrorEvents, invalidateFingerprintRules } from '../telemetry/errors/ingest';
import { createIssueCase, issueWriteup, linkIssue, testWebhook, unlinkIssue, WEBHOOK_EVENTS } from '../telemetry/errors/integrations';
import {
  addComment,
  affectedUsers,
  assignableUsers,
  bulkUpdate,
  deleteComment,
  deleteIssue,
  editComment,
  errorOverview,
  getEvent,
  issueDetail,
  issueFacets,
  listEvents,
  MAX_BULK,
  mergeIssues,
  searchIssues,
  similarIssues,
  SORTS,
  unmergeIssue,
  updateIssue,
  type IssuePatch,
} from '../telemetry/errors/issues';
import { importCodeowners, invalidateOwnershipRules, isOwnershipKind, resolveOwners } from '../telemetry/errors/ownership';
import { compareReleaseHealth, listReleases, releaseDetail, releaseServices } from '../telemetry/errors/releases';
import { parseIssueQuery } from '../telemetry/errors/search';
import { deleteSourceMap, listSourceMaps, MAX_SOURCE_MAP_BYTES, uploadSourceMap } from '../telemetry/errors/sourcemaps';
import {
  authenticateProject,
  createProject,
  deleteProject,
  envelopeDsnKey,
  errorsRateLimit,
  getProject,
  ingestSentryEnvelope,
  ingestSentryStore,
  listProjects,
  rotateProjectKey,
  sentryKeyOf,
  updateProject,
} from '../telemetry/errors/sentry';
import { listErrorSources } from '../telemetry/errors/sources';
import { ERROR_LEVELS, ERROR_SOURCES, ISSUE_STATUSES, PRIORITIES, RESOLVE_MODES, type ErrorEventInput } from '../telemetry/errors/types';
import { decodeBody, intakeLimits, parseJsonBody, registerRawBodies, type IntakeLimits } from '../telemetry/intake/body';
import { authenticateIntake } from '../telemetry/intake/keys';
import { sealValue } from '../telemetry/intake/secrets';
import { TokenBucketLimiter } from '../telemetry/rum/ratelimit';
import { audit, parse, pid, pnum, type Routes, zId, zSeverity } from './helpers';

const DAY = 86_400_000;
/** Longest time range the inbox accepts. */
const MAX_RANGE = 90 * DAY;
/** Events per request on the generic intake. */
const MAX_EVENTS_PER_REQUEST = 1000;

// ---------------------------------------------------------------- schemas

/** Optional query parameter: an empty value counts as absent. */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());
const zText = (max: number) => opt(z.string().trim().max(max));
const zMs = opt(z.coerce.number().int().min(0).max(8.64e15));
const zName = z.string().trim().min(1).max(200);
const zRef = z.string().trim().min(1).max(64);
const zHttpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => {
    try {
      return ['http:', 'https:'].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, 'Must be an http(s) URL');

const listQuery = z.object({
  q: zText(2000),
  status: opt(z.enum([...ISSUE_STATUSES, 'all'])),
  from: zMs,
  to: zMs,
  sort: opt(z.enum(SORTS)),
  limit: opt(z.coerce.number().int().min(1).max(100)),
  offset: opt(z.coerce.number().int().min(0).max(100_000)),
});

const zIgnore = z
  .object({
    count: z.number().int().min(1).max(1e9).optional(),
    users: z.number().int().min(1).max(1e9).optional(),
    minutes: z.number().int().min(1).max(366 * 24 * 60).optional(),
    until: z.string().trim().max(40).optional(),
  })
  .nullable();

const zPatch = z
  .object({
    status: z.enum(ISSUE_STATUSES).optional(),
    resolve: z.object({ mode: z.enum(RESOLVE_MODES), version: z.string().trim().max(200).nullish() }).nullish(),
    ignore: zIgnore.optional(),
    assignee: z.string().trim().min(1).max(320).nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), 'Nothing to change');

const zMatcher = z.object({
  field: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((f) => isRuleField(f), 'Unknown field: use type, message, module, path, function, service, env, source, platform, level, resource, url, release, culprit or tag.<key>'),
  pattern: z.string().max(500),
});

const zFingerprintRule = z.object({
  name: zName,
  enabled: z.boolean().optional(),
  position: z.number().int().min(0).max(100_000).optional(),
  matchers: z.array(zMatcher).min(1).max(20),
  fingerprint: z.string().trim().min(1).max(500),
  title: z.string().trim().max(500).nullish(),
});

const zOwnershipRule = z.object({
  kind: z
    .string()
    .trim()
    .refine((k) => isOwnershipKind(k), 'Unknown kind: use path, module, service, url, type or tag.<key>'),
  pattern: z.string().trim().min(1).max(500),
  owners: z.array(z.string().trim().min(1).max(320)).min(1).max(20),
  enabled: z.boolean().optional(),
  position: z.number().int().min(0).max(100_000).optional(),
});

const zNames = z.array(z.string().trim().min(1).max(200)).max(50);
const zFilters = z.object({
  services: zNames.optional(),
  envs: zNames.optional(),
  teams: zNames.optional(),
  sources: z.array(z.enum(ERROR_SOURCES)).max(10).optional(),
  levels: z.array(z.enum(ERROR_LEVELS)).max(10).optional(),
  query: z.string().trim().max(2000).optional(),
});

const zAlertCore = z.object({
  trigger: z.enum(ALERT_TRIGGERS),
  threshold: z.number().min(0).max(1e9).nullish(),
  windowMinutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
  filters: zFilters.optional(),
});

const zAlertRule = zAlertCore.extend({
  name: zName,
  enabled: z.boolean().optional(),
  page: z.boolean().optional(),
  serviceId: zId.nullish(),
  severity: zSeverity.optional(),
  channelIds: z.array(zId).max(20).optional(),
  frequencyMinutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
});

const zProject = z.object({
  name: zName,
  service: zName,
  env: z.string().trim().max(100).nullish(),
  platform: z.string().trim().max(100).nullish(),
  ingestKeyId: zId.nullish(),
});

const zWebhook = z.object({
  name: zName,
  url: zHttpUrl,
  secret: z.string().max(500).nullish(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
  enabled: z.boolean().optional(),
});

const zCommit = z.object({
  sha: z.string().trim().min(4).max(64),
  message: z.string().max(2000).optional(),
  author: z.string().max(320).optional(),
  files: z.array(z.string().max(1000)).max(1000).optional(),
  url: z.string().max(2000).optional(),
  ts: z.string().max(40).optional(),
});

const zRelease = z.object({
  service: zName,
  version: z.string().trim().min(1).max(200),
  env: z.string().trim().max(100).nullish(),
  deployedAt: z.number().int().min(0).max(8.64e15).nullish(),
  repoUrl: zHttpUrl.nullish(),
  commits: z.array(zCommit).max(500).optional(),
});

function checkThreshold(r: { trigger: string; threshold?: number | null }): void {
  if (r.trigger === 'spike' && !(r.threshold && r.threshold > 1)) throw badRequest('Spike rules need a threshold above 1 (times the usual rate)');
  if ((r.trigger === 'users' || r.trigger === 'frequency') && !(r.threshold && r.threshold >= 1)) throw badRequest(`${r.trigger === 'users' ? 'Users' : 'Frequency'} rules need a threshold of at least 1`);
}

function checkQuery(q: string | undefined | null): void {
  if (q?.trim()) parseIssueQuery(q);
}

const actorOf = (req: FastifyRequest) => ({ userId: req.user?.id ?? null, name: req.user?.name ?? 'Someone' });
const refOf = (req: FastifyRequest) => parse(z.object({ ref: zRef }), req.params).ref;

function rangeOf(q: { from?: number; to?: number }, now = Date.now()): { from: number; to: number } {
  const to = q.to ?? now;
  const from = q.from ?? to - 14 * DAY;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE) throw badRequest('The time range is limited to 90 days');
  return { from, to };
}

async function checkRuleTargets(ctx: Ctx, serviceId: string | null | undefined, channelIds: string[] | undefined): Promise<void> {
  if (serviceId) {
    const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
    if (!s) throw badRequest('Unknown on-call service');
  }
  if (channelIds?.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, channelIds));
    if (found.length !== new Set(channelIds).size) throw badRequest('Unknown notification channel');
  }
}

async function ownersOrThrow(ctx: Ctx, raw: string[]): Promise<string[]> {
  const { owners, unknown } = await resolveOwners(ctx, raw);
  if (unknown.length) throw badRequest(`Unknown owner${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (use user:<email> or team:<name>)`);
  return owners;
}

type WebhookRow = typeof etWebhooks.$inferSelect;
const presentWebhook = ({ secret, ...w }: WebhookRow) => ({ ...w, hasSecret: !!secret });

// ---------------------------------------------------------------- /api/v1

export const errorTrackingRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ------------------------------------------------------------ inbox

  app.get('/errors/issues', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    return searchIssues(ctx, { ...q, ...rangeOf(q), actorId: req.user?.id ?? null });
  });

  app.get('/errors/overview', viewer, async (req) => {
    const q = parse(listQuery.pick({ q: true, from: true, to: true }), req.query);
    return errorOverview(ctx, { q: q.q, ...rangeOf(q), actorId: req.user?.id ?? null });
  });

  app.get('/errors/facets', viewer, async () => issueFacets(ctx));

  app.get('/errors/assignees', viewer, async () => {
    const [people, teams] = await Promise.all([assignableUsers(ctx), issueFacets(ctx).then((f) => f.teams)]);
    return { users: people, teams };
  });

  app.post('/errors/issues/bulk', responder, async (req) => {
    const b = parse(z.object({ ids: z.array(zRef).min(1).max(MAX_BULK), patch: zPatch }), req.body);
    const result = await bulkUpdate(ctx, b.ids, b.patch as IssuePatch, actorOf(req));
    await audit(ctx, req, 'errors.issue.bulk', 'error_issue', null, { ids: b.ids.length, patch: b.patch });
    return result;
  });

  app.post('/errors/issues/merge', responder, async (req) => {
    const b = parse(z.object({ target: zRef.optional(), ids: z.array(zRef).min(1).max(100) }), req.body);
    const target = b.target ?? b.ids[0]!;
    const result = await mergeIssues(ctx, target, b.ids, actorOf(req));
    await audit(ctx, req, 'errors.issue.merge', 'error_issue', result.target.id, { merged: result.merged });
    return { target: { id: result.target.id, shortId: result.target.shortId, title: result.target.title }, merged: result.merged };
  });

  // ------------------------------------------------------------ one issue

  app.get('/errors/issues/:ref', viewer, async (req) => issueDetail(ctx, refOf(req)));

  app.get('/errors/issues/:ref/events', viewer, async (req) => {
    const q = parse(z.object({ limit: opt(z.coerce.number().int().min(1).max(200)), cursor: zText(200), env: zText(100), release: zText(200), source: opt(z.enum(ERROR_SOURCES)) }), req.query);
    return listEvents(ctx, refOf(req), q);
  });

  app.get('/errors/issues/:ref/events/:which', viewer, async (req) => {
    const p = parse(z.object({ ref: zRef, which: z.string().trim().min(1).max(64) }), req.params);
    return getEvent(ctx, p.ref, p.which);
  });

  app.get('/errors/issues/:ref/users', viewer, async (req) => {
    const q = parse(z.object({ limit: opt(z.coerce.number().int().min(1).max(500)) }), req.query);
    return { users: await affectedUsers(ctx, refOf(req), q.limit ?? 50) };
  });

  app.get('/errors/issues/:ref/similar', viewer, async (req) => ({ issues: await similarIssues(ctx, refOf(req)) }));

  app.get('/errors/issues/:ref/writeup', viewer, async (req) => {
    const q = parse(z.object({ flavor: opt(z.enum(['github', 'jira', 'markdown'])) }), req.query);
    return issueWriteup(ctx, refOf(req), q.flavor ?? 'github');
  });

  app.patch('/errors/issues/:ref', responder, async (req) => {
    const patch = parse(zPatch, req.body) as IssuePatch;
    const row = await updateIssue(ctx, refOf(req), patch, actorOf(req));
    await audit(ctx, req, 'errors.issue.update', 'error_issue', row.id, patch as Record<string, unknown>);
    return issueDetail(ctx, row.id);
  });

  app.delete('/errors/issues/:ref', admin, async (req, reply) => {
    const ref = refOf(req);
    const result = await deleteIssue(ctx, ref);
    await audit(ctx, req, 'errors.issue.delete', 'error_issue', ref, result);
    return reply.code(204).send();
  });

  app.post('/errors/issues/:ref/unmerge', responder, async (req) => {
    const b = parse(z.object({ fingerprints: z.array(z.string().trim().min(1).max(200)).min(1).max(100) }), req.body);
    const result = await unmergeIssue(ctx, refOf(req), b.fingerprints, actorOf(req));
    await audit(ctx, req, 'errors.issue.unmerge', 'error_issue', refOf(req), { fingerprints: b.fingerprints.length });
    return result;
  });

  app.post('/errors/issues/:ref/comments', responder, async (req, reply) => {
    const b = parse(z.object({ text: z.string().trim().min(1).max(10_000) }), req.body);
    return reply.code(201).send(await addComment(ctx, refOf(req), b.text, actorOf(req)));
  });

  app.patch('/errors/issues/:ref/comments/:commentId', responder, async (req) => {
    const p = parse(z.object({ ref: zRef, commentId: zId }), req.params);
    const b = parse(z.object({ text: z.string().trim().min(1).max(10_000) }), req.body);
    return editComment(ctx, p.ref, p.commentId, b.text, actorOf(req), hasRole(req.user, 'admin'));
  });

  app.delete('/errors/issues/:ref/comments/:commentId', responder, async (req, reply) => {
    const p = parse(z.object({ ref: zRef, commentId: zId }), req.params);
    await deleteComment(ctx, p.ref, p.commentId, actorOf(req), hasRole(req.user, 'admin'));
    return reply.code(204).send();
  });

  app.post('/errors/issues/:ref/links', responder, async (req, reply) => {
    const b = parse(z.object({ kind: z.string().trim().regex(/^[a-z][a-z0-9_-]{0,30}$/, 'Invalid link kind'), id: z.string().trim().max(200).nullish(), url: zHttpUrl, title: z.string().trim().max(500).nullish() }), req.body);
    const row = await linkIssue(ctx, refOf(req), b, actorOf(req));
    return reply.code(201).send({ links: row.links });
  });

  app.delete('/errors/issues/:ref/links/:kind/:linkId', responder, async (req, reply) => {
    const p = parse(z.object({ ref: zRef, kind: z.string().max(32), linkId: z.string().max(200) }), req.params);
    await unlinkIssue(ctx, p.ref, p.kind, p.linkId, actorOf(req));
    return reply.code(204).send();
  });

  /** Opens a case (or declares an incident) for the issue and links it. */
  app.post('/errors/issues/:ref/case', responder, async (req, reply) => {
    const b = parse(z.object({ title: z.string().trim().max(500).optional(), kind: z.enum(['case', 'incident']).optional() }), req.body ?? {});
    const result = await createIssueCase(ctx, refOf(req), actorOf(req), b);
    await audit(ctx, req, 'errors.issue.case', 'error_issue', result.issue.id, { kind: result.link.kind, id: result.link.id });
    return reply.code(201).send({ link: result.link });
  });

  // ------------------------------------------------------------ saved searches

  app.get('/errors/saved-filters', viewer, async (req) => ({
    filters: await ctx.db
      .select()
      .from(etSavedFilters)
      .where(or(isNull(etSavedFilters.createdBy), eq(etSavedFilters.createdBy, req.user!.id)))
      .orderBy(asc(etSavedFilters.name)),
  }));

  app.post('/errors/saved-filters', viewer, async (req, reply) => {
    const b = parse(z.object({ name: zName, query: z.string().trim().max(2000), sort: z.enum(SORTS).optional() }), req.body);
    checkQuery(b.query);
    const [row] = await ctx.db
      .insert(etSavedFilters)
      .values({ name: b.name, query: b.query, sort: b.sort ?? 'last_seen', createdBy: req.user!.id })
      .returning();
    return reply.code(201).send(row);
  });

  app.delete('/errors/saved-filters/:id', viewer, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.select().from(etSavedFilters).where(eq(etSavedFilters.id, id));
    if (!row) throw notFound('Saved search');
    if (row.createdBy !== req.user!.id && !hasRole(req.user, 'admin')) throw forbidden('You can only delete your own saved searches');
    await ctx.db.delete(etSavedFilters).where(eq(etSavedFilters.id, id));
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ grouping rules

  app.get('/errors/fingerprint-rules', viewer, async () => ({
    rules: await ctx.db.select().from(etFingerprintRules).orderBy(asc(etFingerprintRules.position), asc(etFingerprintRules.createdAt)),
  }));

  app.post('/errors/fingerprint-rules', admin, async (req, reply) => {
    const b = parse(zFingerprintRule, req.body);
    const [row] = await ctx.db
      .insert(etFingerprintRules)
      .values({ ...b, title: b.title || null })
      .returning();
    invalidateFingerprintRules();
    await audit(ctx, req, 'errors.fingerprint_rule.create', 'error_fingerprint_rule', row!.id, { name: b.name });
    return reply.code(201).send(row);
  });

  app.put('/errors/fingerprint-rules/:id', admin, async (req) => {
    const id = pid(req);
    const b = parse(zFingerprintRule, req.body);
    const [row] = await ctx.db
      .update(etFingerprintRules)
      .set({ ...b, title: b.title || null, updatedAt: new Date() })
      .where(eq(etFingerprintRules.id, id))
      .returning();
    if (!row) throw notFound('Fingerprint rule');
    invalidateFingerprintRules();
    await audit(ctx, req, 'errors.fingerprint_rule.update', 'error_fingerprint_rule', id, { name: b.name });
    return row;
  });

  app.delete('/errors/fingerprint-rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(etFingerprintRules).where(eq(etFingerprintRules.id, id)).returning({ id: etFingerprintRules.id });
    if (!row) throw notFound('Fingerprint rule');
    invalidateFingerprintRules();
    await audit(ctx, req, 'errors.fingerprint_rule.delete', 'error_fingerprint_rule', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ ownership

  app.get('/errors/ownership-rules', viewer, async () => ({
    rules: await ctx.db.select().from(etOwnershipRules).orderBy(asc(etOwnershipRules.position), asc(etOwnershipRules.createdAt)),
  }));

  app.post('/errors/ownership-rules', admin, async (req, reply) => {
    const b = parse(zOwnershipRule, req.body);
    const owners = await ownersOrThrow(ctx, b.owners);
    const [row] = await ctx.db
      .insert(etOwnershipRules)
      .values({ ...b, owners, source: 'manual' })
      .returning();
    invalidateOwnershipRules();
    await audit(ctx, req, 'errors.ownership_rule.create', 'error_ownership_rule', row!.id, { kind: b.kind, pattern: b.pattern });
    return reply.code(201).send(row);
  });

  app.put('/errors/ownership-rules/:id', admin, async (req) => {
    const id = pid(req);
    const b = parse(zOwnershipRule, req.body);
    const owners = await ownersOrThrow(ctx, b.owners);
    const [row] = await ctx.db.update(etOwnershipRules).set({ ...b, owners }).where(eq(etOwnershipRules.id, id)).returning();
    if (!row) throw notFound('Ownership rule');
    invalidateOwnershipRules();
    await audit(ctx, req, 'errors.ownership_rule.update', 'error_ownership_rule', id, { kind: b.kind, pattern: b.pattern });
    return row;
  });

  app.delete('/errors/ownership-rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(etOwnershipRules).where(eq(etOwnershipRules.id, id)).returning({ id: etOwnershipRules.id });
    if (!row) throw notFound('Ownership rule');
    invalidateOwnershipRules();
    await audit(ctx, req, 'errors.ownership_rule.delete', 'error_ownership_rule', id);
    return reply.code(204).send();
  });

  /** Replaces the CODEOWNERS-sourced rules with an uploaded CODEOWNERS file. */
  app.post('/errors/ownership-rules/codeowners', { ...admin, bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const b = parse(z.object({ text: z.string().max(1024 * 1024) }), req.body);
    const result = await importCodeowners(ctx, b.text);
    invalidateOwnershipRules();
    await audit(ctx, req, 'errors.ownership_rule.codeowners', 'error_ownership_rule', null, { rules: result.rules, skipped: result.skipped.length });
    return result;
  });

  // ------------------------------------------------------------ issue alerts

  app.get('/errors/alert-rules', viewer, async () => ({
    rules: await ctx.db.select().from(etAlertRules).orderBy(asc(etAlertRules.name)),
  }));

  app.post('/errors/alert-rules/preview', viewer, async (req) => {
    const b = parse(zAlertCore, req.body);
    checkThreshold(b);
    checkQuery(b.filters?.query);
    return { issues: await previewAlertRule(ctx, { trigger: b.trigger, threshold: b.threshold ?? null, windowMinutes: b.windowMinutes ?? 60, filters: b.filters ?? {} }) };
  });

  app.post('/errors/alert-rules', admin, async (req, reply) => {
    const b = parse(zAlertRule, req.body);
    checkThreshold(b);
    checkQuery(b.filters?.query);
    await checkRuleTargets(ctx, b.serviceId, b.channelIds);
    const [row] = await ctx.db
      .insert(etAlertRules)
      .values({ ...b, threshold: b.threshold ?? null, serviceId: b.serviceId ?? null, filters: b.filters ?? {}, createdBy: req.user!.id })
      .returning();
    await audit(ctx, req, 'errors.alert_rule.create', 'error_alert_rule', row!.id, { name: b.name, trigger: b.trigger });
    return reply.code(201).send(row);
  });

  app.put('/errors/alert-rules/:id', admin, async (req) => {
    const id = pid(req);
    const b = parse(zAlertRule, req.body);
    checkThreshold(b);
    checkQuery(b.filters?.query);
    await checkRuleTargets(ctx, b.serviceId, b.channelIds);
    const [row] = await ctx.db
      .update(etAlertRules)
      .set({ ...b, threshold: b.threshold ?? null, serviceId: b.serviceId ?? null, filters: b.filters ?? {}, updatedAt: new Date() })
      .where(eq(etAlertRules.id, id))
      .returning();
    if (!row) throw notFound('Alert rule');
    if (!row.enabled) await closeRuleAlerts(ctx, id, `rule "${row.name}" was disabled`);
    await audit(ctx, req, 'errors.alert_rule.update', 'error_alert_rule', id, { name: b.name, enabled: row.enabled });
    return row;
  });

  app.delete('/errors/alert-rules/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [rule] = await ctx.db.select({ id: etAlertRules.id, name: etAlertRules.name }).from(etAlertRules).where(eq(etAlertRules.id, id));
    if (!rule) throw notFound('Alert rule');
    await closeRuleAlerts(ctx, id, `rule "${rule.name}" was deleted`);
    await ctx.db.delete(etAlertRules).where(eq(etAlertRules.id, id));
    await audit(ctx, req, 'errors.alert_rule.delete', 'error_alert_rule', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ projects (DSNs)

  app.get('/errors/projects', viewer, async () => ({ projects: await listProjects(ctx) }));

  app.post('/errors/projects', admin, async (req, reply) => {
    const b = parse(zProject, req.body);
    if (b.ingestKeyId) {
      const [k] = await ctx.db.select({ id: ingestKeys.id }).from(ingestKeys).where(eq(ingestKeys.id, b.ingestKeyId));
      if (!k) throw badRequest('Unknown ingest key');
    }
    const project = await createProject(ctx, b, req.user!.id);
    await audit(ctx, req, 'errors.project.create', 'error_project', project.id, { name: b.name, service: b.service });
    return reply.code(201).send(project);
  });

  app.get('/errors/projects/:id', viewer, async (req) => {
    const project = await getProject(ctx, pnum(req));
    if (!project) throw notFound('Project');
    return project;
  });

  app.patch('/errors/projects/:id', admin, async (req) => {
    const id = pnum(req);
    const b = parse(zProject.omit({ ingestKeyId: true }).partial(), req.body);
    const project = await updateProject(ctx, id, b);
    if (!project) throw notFound('Project');
    await audit(ctx, req, 'errors.project.update', 'error_project', id, b);
    return project;
  });

  /** New public key (the old DSN stops working at once). */
  app.post('/errors/projects/:id/rotate', admin, async (req) => {
    const id = pnum(req);
    const project = await rotateProjectKey(ctx, id, req.user!.id);
    if (!project) throw notFound('Project');
    await audit(ctx, req, 'errors.project.rotate', 'error_project', id);
    return project;
  });

  app.delete('/errors/projects/:id', admin, async (req, reply) => {
    const id = pnum(req);
    if (!(await deleteProject(ctx, id))) throw notFound('Project');
    await audit(ctx, req, 'errors.project.delete', 'error_project', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ webhooks

  app.get('/errors/webhooks', admin, async () => ({ webhooks: (await ctx.db.select().from(etWebhooks).orderBy(asc(etWebhooks.name))).map(presentWebhook) }));

  app.post('/errors/webhooks', admin, async (req, reply) => {
    const b = parse(zWebhook, req.body);
    const [row] = await ctx.db
      .insert(etWebhooks)
      .values({ name: b.name, url: b.url, events: b.events, enabled: b.enabled ?? true, secret: b.secret ? sealValue(ctx.secret, b.secret) : null })
      .returning();
    await audit(ctx, req, 'errors.webhook.create', 'error_webhook', row!.id, { name: b.name });
    return reply.code(201).send(presentWebhook(row!));
  });

  app.put('/errors/webhooks/:id', admin, async (req) => {
    const id = pid(req);
    const b = parse(zWebhook, req.body);
    const [row] = await ctx.db
      .update(etWebhooks)
      .set({ name: b.name, url: b.url, events: b.events, enabled: b.enabled ?? true, ...(b.secret === undefined ? {} : { secret: b.secret ? sealValue(ctx.secret, b.secret) : null }) })
      .where(eq(etWebhooks.id, id))
      .returning();
    if (!row) throw notFound('Webhook');
    await audit(ctx, req, 'errors.webhook.update', 'error_webhook', id, { name: b.name });
    return presentWebhook(row);
  });

  app.delete('/errors/webhooks/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(etWebhooks).where(eq(etWebhooks.id, id)).returning({ id: etWebhooks.id });
    if (!row) throw notFound('Webhook');
    await audit(ctx, req, 'errors.webhook.delete', 'error_webhook', id);
    return reply.code(204).send();
  });

  app.post('/errors/webhooks/:id/test', admin, async (req) => {
    const [row] = await ctx.db.select().from(etWebhooks).where(eq(etWebhooks.id, pid(req)));
    if (!row) throw notFound('Webhook');
    return testWebhook(ctx, row);
  });

  // ------------------------------------------------------------ source maps

  app.get('/errors/sourcemaps', viewer, async (req) => {
    const q = parse(z.object({ service: zText(200) }), req.query);
    return { sourceMaps: await listSourceMaps(ctx, q.service ?? null) };
  });

  /** Uploads a source map ({service, release, file, map}); the map may be a JSON string or object. */
  app.post('/errors/sourcemaps', { ...responder, bodyLimit: MAX_SOURCE_MAP_BYTES + 1024 * 1024 }, async (req, reply) => {
    const b = parse(z.object({ service: zName, release: z.string().trim().min(1).max(200), file: z.string().trim().min(1).max(1000), map: z.union([z.string().min(2), z.record(z.string(), z.unknown())]) }), req.body);
    const result = await uploadSourceMap(ctx, { ...b, map: typeof b.map === 'string' ? b.map : JSON.stringify(b.map) });
    await audit(ctx, req, 'errors.sourcemap.upload', 'error_sourcemap', result.id, { service: b.service, release: b.release, file: result.file });
    return reply.code(201).send(result);
  });

  app.delete('/errors/sourcemaps/:id', responder, async (req, reply) => {
    const id = pid(req);
    if (!(await deleteSourceMap(ctx, id))) throw notFound('Source map');
    await audit(ctx, req, 'errors.sourcemap.delete', 'error_sourcemap', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ releases

  app.get('/errors/releases', viewer, async (req) => {
    const q = parse(z.object({ service: zText(200), env: zText(100), q: zText(200), limit: opt(z.coerce.number().int().min(1).max(200)) }), req.query);
    return { releases: await listReleases(ctx, q) };
  });

  app.get('/errors/releases/services', viewer, async () => ({ services: await releaseServices(ctx) }));

  app.get('/errors/releases/detail', viewer, async (req) => {
    const q = parse(z.object({ service: zName, version: z.string().trim().min(1).max(200), env: zText(100) }), req.query);
    const detail = await releaseDetail(ctx, q.service, q.version, { env: q.env ?? null });
    if (!detail) throw notFound('Release');
    return detail;
  });

  app.get('/errors/releases/compare', viewer, async (req) => {
    const q = parse(z.object({ service: zName, a: z.string().trim().min(1).max(200), b: z.string().trim().min(1).max(200), env: zText(100) }), req.query);
    return compareReleaseHealth(ctx, q.service, q.a, q.b, { env: q.env ?? null });
  });

  /** Registers a release with its commits (CI), for suspect commits and "resolve in next release". */
  app.post('/errors/releases', responder, async (req, reply) => {
    const b = parse(zRelease, req.body);
    const result = await upsertRelease(ctx, { ...b, env: b.env ?? null, deployedAt: b.deployedAt ?? null, repoUrl: b.repoUrl ?? null });
    await audit(ctx, req, 'errors.release.upsert', 'error_release', `${b.service}@${b.version}`, { commits: b.commits?.length ?? 0 });
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.get('/errors/sources', viewer, async () => {
    const facets = await issueFacets(ctx);
    const counts = new Map(facets.sources.map((s) => [s.value, s.count]));
    return {
      builtIn: ERROR_SOURCES.map((kind) => ({ kind, issues: counts.get(kind) ?? 0 })),
      registered: listErrorSources(),
    };
  });

  // ------------------------------------------------------------ generic intake

  // Raw bodies (gzip, deflate, br, zstd) in a scope of their own, so the JSON routes above keep the default parser.
  app.register(async (scope) => {
    const limits = intakeLimits();
    registerRawBodies(scope, limits);
    /**
     * Error events from any client: one event, an array, or {events: [...]}. Authenticated with an
     * ingest key (or a user API key, or a signed-in responder).
     */
    scope.post('/errors/events', { bodyLimit: limits.maxBodyBytes }, async (req, reply) => {
      await authenticateIntake(ctx, req);
      const { buffer } = await decodeBody(req, limits);
      const json = parseJsonBody(buffer);
      const list = Array.isArray(json) ? json : json && typeof json === 'object' && Array.isArray((json as { events?: unknown }).events) ? (json as { events: unknown[] }).events : [json];
      if (!list.length) throw badRequest('No events');
      if (list.length > MAX_EVENTS_PER_REQUEST) throw badRequest(`At most ${MAX_EVENTS_PER_REQUEST} events per request`);
      if (list.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) throw badRequest('Each event must be a JSON object');
      const result = await ingestErrorEvents(ctx, list as ErrorEventInput[], { source: 'sdk' });
      if (!result.accepted && !result.duplicates) throw badRequest(result.errors?.[0] ?? 'No valid events');
      return reply.code(202).send({ accepted: result.accepted, rejected: result.rejected, duplicates: result.duplicates, errors: result.errors ?? [], events: result.events });
    });
  });
};

// ---------------------------------------------------------------- Sentry intake (root)

const SENTRY_PATHS = ['/api/:projectId/store/', '/api/:projectId/envelope/'];
const SENTRY_ALLOW_HEADERS = 'x-sentry-auth, content-type, content-encoding, authorization, sentry-trace, baggage';

function sentryCors(req: FastifyRequest, reply: FastifyReply): void {
  const origin = req.headers.origin;
  reply.header('access-control-allow-origin', typeof origin === 'string' && origin ? origin : '*');
  reply.header('vary', 'Origin');
  reply.header('access-control-expose-headers', 'x-sentry-error, x-sentry-rate-limits, retry-after');
}

/**
 * Sentry SDK endpoints: /api/<project>/store/ (one event) and /api/<project>/envelope/ (events and
 * sessions). The DSN's public key comes from X-Sentry-Auth, ?sentry_key= or the envelope header.
 */
export const errorTrackingRootRoutes: Routes = (app, { ctx }) => {
  const base = intakeLimits();
  const limits: IntakeLimits = { maxBodyBytes: Math.min(base.maxBodyBytes, 20 * 1024 * 1024), maxDecompressedBytes: base.maxDecompressedBytes };
  const rate = errorsRateLimit();
  const limiter = new TokenBucketLimiter(rate, rate * 5);

  registerRawBodies(app, limits);

  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url && SENTRY_PATHS.includes(req.routeOptions.url)) sentryCors(req, reply);
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    let status = err instanceof HttpError ? err.statusCode : err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    let message = err.message;
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      status = 413;
      message = `Request body exceeds ${Math.round(limits.maxBodyBytes / (1024 * 1024))} MB`;
    } else if (status >= 500 && !(err instanceof HttpError)) {
      ctx.log.error(`${req.method} ${req.routeOptions.url ?? 'sentry intake'} failed: ${errorMessage(err)}`, err);
      message = 'Internal server error';
    }
    reply.header('x-sentry-error', message.slice(0, 200));
    return reply.code(status).send({ detail: message });
  });

  for (const path of SENTRY_PATHS) {
    app.options(path, async (req, reply) => {
      sentryCors(req, reply);
      return reply
        .header('access-control-allow-methods', 'POST, OPTIONS')
        .header('access-control-allow-headers', SENTRY_ALLOW_HEADERS)
        .header('access-control-max-age', '86400')
        .code(204)
        .send();
    });
  }

  const take = (reply: FastifyReply, projectId: number, cost: number) => {
    const wait = limiter.take(String(projectId), Math.max(1, cost));
    if (wait > 0) {
      reply.header('retry-after', String(wait)).header('x-sentry-rate-limits', `${wait}::project`);
      throw new HttpError(429, `Rate limit exceeded: at most ${rate} events per second per project`);
    }
  };

  app.post('/api/:projectId/store/', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const project = await authenticateProject(ctx, projectId, sentryKeyOf(req.headers, req.query));
    take(reply, project.id, 1);
    const { buffer } = await decodeBody(req, limits);
    const result = await ingestSentryStore(ctx, project, parseJsonBody(buffer));
    return reply.code(200).send({ id: result.id });
  });

  app.post('/api/:projectId/envelope/', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const { buffer } = await decodeBody(req, limits);
    let key = sentryKeyOf(req.headers, req.query);
    if (!key) {
      const fromDsn = envelopeDsnKey(buffer);
      if (fromDsn && (fromDsn.projectId === null || fromDsn.projectId === projectId)) key = fromDsn.key;
    }
    if (!key) throw unauthorized('Missing DSN key: send X-Sentry-Auth, ?sentry_key= or a "dsn" envelope header');
    const project = await authenticateProject(ctx, projectId, key);
    take(reply, project.id, 1);
    const result = await ingestSentryEnvelope(ctx, project, buffer);
    // The other events of a batch are charged after the fact (best effort: they're stored already).
    if (result.events > 1) limiter.take(String(project.id), result.events - 1);
    if (result.result?.rejected && !result.events && !result.sessions) {
      throw new HttpError(400, result.result.errors?.[0] ?? 'Invalid event');
    }
    return reply.code(200).send({ id: result.id });
  });
};
