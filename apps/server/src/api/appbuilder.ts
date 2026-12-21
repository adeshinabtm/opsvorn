// App builder API: apps (draft, versions, access, favorites, import and export), running their
// queries and actions, approvals, run history, usage analytics and "Open in app" launchers.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter, requirePermission, userAgentOf, type AuthUser } from '../auth';
import type { Origin } from '../appbuilder/approvals';
import { cancelApproval, decideApproval, getApproval, listApprovals } from '../appbuilder/approvals';
import { cleanParams, launchTarget, loadAppContext } from '../appbuilder/context';
import { listConnections, providerList } from '../appbuilder/providers';
import { analyticsScope, currentUserOf, listRuns, runAppQuery, type RunBody } from '../appbuilder/run';
import { parseDefinition } from '../appbuilder/schema';
import {
  appAnalytics,
  appDetail,
  appSummary,
  assertEdit,
  assertUse,
  bumpUsage,
  createApp,
  deleteApp,
  duplicateApp,
  exportApp,
  importApp,
  launchersFor,
  lintFor,
  listApps,
  listVersions,
  loadApp,
  memberOf,
  publishApp,
  rollbackApp,
  setAccess,
  setFavorite,
  updateApp,
  versionDefinition,
  type PublishResult,
} from '../appbuilder/store';
import { listTemplates, templateDefinition } from '../appbuilder/templates';
import { HttpError, badRequest, notFound } from '../lib/util';
import { APP_COMPONENTS, APPROVAL_STATUSES, type AppLintIssue } from '../shared/appbuilder';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

const zMeta = {
  name: z.string().trim().min(1, 'Name is required').max(120),
  description: z.string().max(2000).optional(),
  icon: z.string().max(60).optional(),
  folder: z.string().trim().max(120).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  ownerTeamId: zId.nullable().optional(),
};
const createSchema = z.object({
  ...zMeta,
  name: zMeta.name.optional(),
  definition: z.unknown().optional(),
  access: z.unknown().optional(),
  templateId: z.string().max(80).optional(),
});
const updateSchema = z.object({
  ...zMeta,
  name: zMeta.name.optional(),
  revision: z.number().int().nonnegative(),
  ownerId: zId.nullable().optional(),
  draft: z.unknown().optional(),
});
const publishSchema = z.object({ note: z.string().max(500).optional(), revision: z.number().int().nonnegative().optional() });
const rollbackSchema = z.object({ version: z.number().int().positive(), note: z.string().max(500).optional(), restoreDraft: z.boolean().optional() });
const duplicateSchema = z.object({ name: z.string().max(120).optional() });
const importSchema = z.object({ app: z.unknown(), name: z.string().max(120).optional(), folder: z.string().max(120).optional() });
const validateSchema = z.object({ definition: z.unknown() });
const decideSchema = z.object({ decision: z.enum(['approve', 'reject']), comment: z.string().max(2000).optional() });
const runSchema = z.object({
  version: z.number().int().nonnegative().optional(),
  scope: z.unknown().optional(),
  context: z
    .object({
      alertId: z.number().int().positive().optional(),
      incidentId: z.string().max(100).optional(),
      service: z.string().max(200).optional(),
      params: z.unknown().optional(),
    })
    .optional(),
  confirmed: z.boolean().optional(),
  confirmText: z.string().max(500).optional(),
  reason: z.string().max(2000).optional(),
});
const versionParams = z.object({ id: zId, version: z.coerce.number().int().positive() });
const runParams = z.object({ id: zId, name: z.string().min(1).max(64) });
const launcherQuery = z.object({ alertId: z.coerce.number().int().positive().optional(), incidentId: z.string().max(100).optional() });

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const userOf = (req: FastifyRequest): AuthUser => {
  if (!req.user) throw new HttpError(401, 'Sign in first');
  return req.user;
};
const originOf = (req: FastifyRequest): Origin => ({ ip: req.ip ?? null, userAgent: userAgentOf(req) });

function lintFailure(reply: FastifyReply, message: string, issues: AppLintIssue[]) {
  const first = issues.find((i) => i.level === 'error');
  return reply.code(400).send({ error: `${message}: ${first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'see the problems'}`, issues });
}

/** Lint issues for a definition; a definition that fails validation yields a single error issue. */
function validationIssues(raw: unknown): AppLintIssue[] {
  try {
    return lintFor(parseDefinition(raw));
  } catch (err) {
    if (err instanceof HttpError) return [{ level: 'error', path: '', message: err.message }];
    throw err;
  }
}

/** Page views counted per member and minute (more are accepted but not counted). */
const viewLimiter = new RateLimiter(120, 60_000);
function withinLimit(l: RateLimiter, key: string): boolean {
  try {
    l.check(key);
    return true;
  } catch {
    return false;
  }
}

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const appBuilderRoutes: Routes = (app, { ctx }) => {
  const canUse = { preHandler: requirePermission(ctx, 'apps.run', 'apps.write') };
  const canRun = { preHandler: requirePermission(ctx, 'apps.run') };
  const canBuild = { preHandler: requirePermission(ctx, 'apps.write') };

  // ---------------------------------------------------------------- catalog

  app.get('/apps/providers', canUse, async () => providerList());
  app.get('/apps/components', canUse, async () => APP_COMPONENTS);
  app.get('/apps/templates', canUse, async () => listTemplates());
  app.get('/apps/templates/:key', canUse, async (req) => {
    const key = str((req.params as Record<string, unknown>).key) ?? '';
    const t = templateDefinition(key);
    if (!t) throw notFound('Template');
    return t;
  });
  app.get('/apps/connections', canBuild, async (req) => {
    const kinds = str((req.query as Record<string, unknown>).kind)
      ?.split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    return listConnections(ctx, kinds?.length ? kinds : undefined);
  });
  app.post('/apps/validate', canBuild, async (req) => ({ issues: validationIssues(parse(validateSchema, req.body).definition) }));

  // ---------------------------------------------------------------- runs, approvals, analytics

  app.get('/apps/runs', canUse, async (req) => {
    const q = req.query as Record<string, unknown>;
    const kind = str(q.kind);
    const appId = str(q.appId);
    if (appId && !zId.safeParse(appId).success) throw badRequest('Invalid app id');
    return listRuns(ctx, userOf(req), {
      appId,
      status: str(q.status),
      kind: kind === 'query' || kind === 'action' ? kind : undefined,
      before: q.before ? clampInt(q.before, 0, 1, Number.MAX_SAFE_INTEGER) : undefined,
      limit: clampInt(q.limit, 100, 1, 500),
    });
  });

  app.get('/apps/analytics', canUse, async (req) => {
    const q = req.query as Record<string, unknown>;
    const appId = str(q.appId);
    if (appId && !zId.safeParse(appId).success) throw badRequest('Invalid app id');
    const ids = await analyticsScope(ctx, userOf(req), appId);
    return appAnalytics(ctx, ids, clampInt(q.days, 30, 1, 90));
  });

  app.get('/apps/approvals', canRun, async (req) => {
    const q = req.query as Record<string, unknown>;
    const status = str(q.status);
    const appId = str(q.appId);
    if (status && !(APPROVAL_STATUSES as readonly string[]).includes(status)) throw badRequest('Unknown approval status');
    if (appId && !zId.safeParse(appId).success) throw badRequest('Invalid app id');
    return listApprovals(ctx, userOf(req), {
      status: status as (typeof APPROVAL_STATUSES)[number] | undefined,
      appId,
      decidable: q.decidable === 'true' || q.decidable === '1',
      limit: clampInt(q.limit, 100, 1, 500),
    });
  });
  app.get('/apps/approvals/:id', canRun, async (req) => getApproval(ctx, userOf(req), pid(req)));
  app.post('/apps/approvals/:id/decide', canRun, async (req) => {
    const body = parse(decideSchema, req.body);
    return decideApproval(ctx, userOf(req), pid(req), { approve: body.decision === 'approve', comment: body.comment }, originOf(req));
  });
  app.post('/apps/approvals/:id/cancel', canRun, async (req) => cancelApproval(ctx, userOf(req), pid(req), originOf(req)));

  app.get('/apps/launchers', canRun, async (req) => {
    const q = parse(launcherQuery, req.query);
    if (!q.alertId && !q.incidentId) throw badRequest('Pass alertId or incidentId');
    const user = userOf(req);
    const target = await launchTarget(ctx, user, q);
    return launchersFor(ctx, await memberOf(ctx, user), target);
  });

  // ---------------------------------------------------------------- apps

  app.get('/apps', canUse, async (req) => {
    const q = req.query as Record<string, unknown>;
    const user = userOf(req);
    const owner = str(q.owner);
    const team = str(q.team);
    if (team && !zId.safeParse(team).success) throw badRequest('Invalid team id');
    if (owner && owner !== 'me' && !zId.safeParse(owner).success) throw badRequest('Invalid owner id');
    return listApps(ctx, await memberOf(ctx, user), {
      q: str(q.q)?.slice(0, 200),
      folder: str(q.folder),
      favorites: q.favorites === 'true' || q.favorites === '1',
      ownerId: owner === 'me' ? user.id : owner,
      teamId: team,
      editable: q.editable === 'true' || q.editable === '1',
    });
  });

  app.post('/apps', canBuild, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    let definition = body.definition;
    let name = body.name;
    let icon = body.icon;
    let description = body.description;
    if (body.templateId) {
      const t = templateDefinition(body.templateId);
      if (!t) throw badRequest(`Unknown template "${body.templateId.slice(0, 80)}"`);
      definition ??= t.definition;
      name ??= t.info.name;
      icon ??= t.info.icon;
      description ??= t.info.description;
    }
    if (!name) throw badRequest('Name is required');
    const row = await createApp(ctx, m, { ...body, name, icon, description, definition, templateId: body.templateId ?? null });
    await audit(ctx, req, 'app.create', 'app', row.id, { name: row.name, template: body.templateId });
    return reply.code(201).send(await appDetail(ctx, m, row));
  });

  app.post('/apps/import', canBuild, async (req, reply) => {
    const body = parse(importSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    const { row, warnings } = await importApp(ctx, m, body.app, { name: body.name, folder: body.folder });
    await audit(ctx, req, 'app.import', 'app', row.id, { name: row.name, warnings: warnings.length || undefined });
    return reply.code(201).send({ app: await appDetail(ctx, m, row), warnings });
  });

  app.get('/apps/:id', canUse, async (req) => {
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertUseOrEdit(row, m);
    return appDetail(ctx, m, row);
  });

  // Autosaves of the draft are audited once per editor and app every ten minutes, not on every save.
  const draftAudits = new Map<string, number>();
  const auditDraft = (key: string) => {
    const now = Date.now();
    const last = draftAudits.get(key);
    if (last !== undefined && now - last < 10 * 60_000) return false;
    if (draftAudits.size > 5000) draftAudits.clear();
    draftAudits.set(key, now);
    return true;
  };

  app.put('/apps/:id', canBuild, async (req, reply) => {
    const body = parse(updateSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const next = await updateApp(ctx, m, row, body);
    if (!next) {
      return reply.code(409).send({ error: 'Someone else saved this app since you opened it; reload to see their changes', current: await appSummary(ctx, m, row.id) });
    }
    const fields = Object.keys(body).filter((k) => k !== 'revision' && (body as Record<string, unknown>)[k] !== undefined);
    if (fields.join() !== 'draft' || auditDraft(`${row.id}:${m.id}`)) await audit(ctx, req, 'app.update', 'app', row.id, { name: next.name, fields });
    return appDetail(ctx, m, next);
  });

  app.delete('/apps/:id', canBuild, async (req, reply) => {
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    await deleteApp(ctx, row.id);
    await audit(ctx, req, 'app.delete', 'app', row.id, { name: row.name });
    return reply.code(204).send();
  });

  const published = async (req: FastifyRequest, reply: FastifyReply, res: PublishResult, action: string, meta: Record<string, unknown>) => {
    if ('issues' in res) return lintFailure(reply, 'The app has errors', res.issues);
    await audit(ctx, req, action, 'app', pid(req), { ...meta, version: res.version });
    return { version: res.version, app: await appSummary(ctx, await memberOf(ctx, userOf(req)), pid(req)) };
  };

  app.post('/apps/:id/publish', canBuild, async (req, reply) => {
    const body = parse(publishSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const res = await publishApp(ctx, m, row.id, body.note?.trim() ?? '', body.revision);
    return published(req, reply, res, 'app.publish', { name: row.name, note: body.note || undefined });
  });

  app.post('/apps/:id/rollback', canBuild, async (req, reply) => {
    const body = parse(rollbackSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const res = await rollbackApp(ctx, m, row.id, body.version, body.note?.trim() ?? '', body.restoreDraft ?? false);
    return published(req, reply, res, 'app.rollback', { name: row.name, from: body.version, restoreDraft: body.restoreDraft || undefined });
  });

  app.post('/apps/:id/duplicate', canBuild, async (req, reply) => {
    const body = parse(duplicateSchema, req.body);
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const copy = await duplicateApp(ctx, m, row, body.name);
    await audit(ctx, req, 'app.duplicate', 'app', copy.id, { name: copy.name, from: row.id });
    return reply.code(201).send(await appDetail(ctx, m, copy));
  });

  app.get('/apps/:id/versions', canBuild, async (req) => {
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    return listVersions(ctx, row.id);
  });

  app.get('/apps/:id/versions/:version', canBuild, async (req) => {
    const p = parse(versionParams, req.params);
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, p.id);
    assertEdit(row, m);
    const definition = await versionDefinition(ctx, row.id, p.version);
    if (!definition) throw notFound(`Version ${p.version}`);
    return { version: p.version, definition };
  });

  app.get('/apps/:id/export', canBuild, async (req) => {
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const version = clampInt((req.query as Record<string, unknown>).version, 0, 0, Number.MAX_SAFE_INTEGER);
    return exportApp(ctx, row, version || undefined);
  });

  app.put('/apps/:id/access', canBuild, async (req) => {
    const m = await memberOf(ctx, userOf(req));
    const row = await loadApp(ctx, pid(req));
    assertEdit(row, m);
    const access = await setAccess(ctx, m, row, req.body);
    await audit(ctx, req, 'app.access', 'app', row.id, { name: row.name, access });
    return access;
  });

  app.put('/apps/:id/favorite', canRun, async (req, reply) => {
    const user = userOf(req);
    const row = await loadApp(ctx, pid(req));
    assertUse(row, await memberOf(ctx, user));
    await setFavorite(ctx, row.id, user.id, true);
    return reply.code(204).send();
  });
  app.delete('/apps/:id/favorite', canRun, async (req, reply) => {
    const user = userOf(req);
    await setFavorite(ctx, pid(req), user.id, false);
    return reply.code(204).send();
  });

  app.post('/apps/:id/views', canRun, async (req, reply) => {
    const user = userOf(req);
    const row = await loadApp(ctx, pid(req));
    assertUse(row, await memberOf(ctx, user));
    if (withinLimit(viewLimiter, user.id)) await bumpUsage(ctx, row.id, user.id, { views: 1 });
    return reply.code(204).send();
  });

  // What expressions see as `context` and `currentUser`; runs load the context again themselves.
  app.get('/apps/:id/context', canUse, async (req) => {
    const user = userOf(req);
    const m = await memberOf(ctx, user);
    const row = await loadApp(ctx, pid(req));
    assertUseOrEdit(row, m);
    const { alertId, incidentId, service, ...params } = req.query as Record<string, unknown>;
    const alert = Number(str(alertId) ?? NaN);
    const appCtx = await loadAppContext(ctx, user, {
      alertId: Number.isSafeInteger(alert) && alert > 0 ? alert : undefined,
      incidentId: str(incidentId)?.slice(0, 100),
      service: str(service)?.slice(0, 200),
      params: cleanParams(params),
    });
    return { context: appCtx.value, currentUser: currentUserOf(user, m) };
  });

  app.post('/apps/:id/run/:name', canRun, async (req) => {
    const p = parse(runParams, req.params);
    const body = parse(runSchema, req.body) as RunBody;
    return runAppQuery(ctx, userOf(req), p.id, p.name, body, originOf(req));
  });
};

function assertUseOrEdit(row: Parameters<typeof assertUse>[0], m: Parameters<typeof assertUse>[1]): void {
  try {
    assertUse(row, m);
  } catch (err) {
    try {
      assertEdit(row, m);
    } catch {
      throw err;
    }
  }
}

/** Root-level routes: none (embedded apps are served by the web app, same-origin). */
export const appBuilderRootRoutes: Routes = () => {};
