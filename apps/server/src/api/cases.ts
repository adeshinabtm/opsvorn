// Case management API: projects (statuses, SLAs, automation rules, ticket sync), cases (list, board,
// detail, comments, links, watchers, attachments, tickets), saved views, templates, analytics,
// connections (Jira, ServiceNow, Slack, Teams, video bridge) and the incident collaboration panel.
// Root routes take Jira / ServiceNow webhooks and Slack slash commands and events.

import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { caseAttachments, caseConnections, caseIncidentLinks, caseTickets } from '../db/schema';
import { assertChannels } from '../engine/incident-paging';
import { loadVisible, type Viewer } from '../engine/incidents';
import { badRequest, errorMessage, forbidden, notFound, unauthorized } from '../lib/util';
import { ROLE_RANK } from '../shared/types';
import {
  CASE_LINK_KINDS,
  CASE_PRIORITIES,
  CASE_SOURCE_KINDS,
  CONNECTION_KINDS,
  jiraCategory,
  RULE_TRIGGERS,
  STATUS_CATEGORIES,
  STATUS_COLORS,
} from '../shared/cases';
import {
  connectionByHook,
  connectionView,
  createConnection,
  getConnection,
  listConnections,
  markConnection,
  openConnection,
  rotateHookToken,
  safeEqual,
  updateConnection,
} from '../cases/connections';
import { casesWorkIdle, findProject, requireCase, type CaseActor, type CaseRow, type ProjectView } from '../cases/core';
import { bridgeTest, teamsTest } from '../cases/chat';
import { addIncidentIntegration, incidentIntegrations, removeIncidentIntegration, startCaseIncidentSync } from '../cases/incidents';
import { jiraTest, parseJiraHook } from '../cases/jira';
import { caseAnalytics, caseDetail, caseFacets, exportCsv, listCases, oneProjectSummary, projectSummaries } from '../cases/query';
import { checkRule, ruleOrThrow, saveRules } from '../cases/rules';
import { parseSnHook, snTest } from '../cases/servicenow';
import { handleSlackEvent, handleSlashCommand, slackTest, verifySlack } from '../cases/slack';
import {
  addAttachment,
  addComment,
  addLink,
  addWatchers,
  createCase,
  createProject,
  deleteAttachment,
  deleteCase,
  deleteComment,
  deleteProject,
  editComment,
  MAX_ATTACHMENT_BYTES,
  removeLink,
  removeWatcher,
  updateCase,
  updateProject,
} from '../cases/store';
import { applyInbound, createCaseTicket, deleteTicket, refreshTicket, snCategory } from '../cases/tickets';
import { createTemplate, createView, deleteTemplate, deleteView, filtersFromQuery, listTemplates, listViews, updateTemplate, updateView } from '../cases/views';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

const zPriority = z.enum(CASE_PRIORITIES);
const zLabels = z.array(z.string().max(100)).max(30);

/** ISO timestamp, epoch milliseconds or YYYY-MM-DD; null clears. */
const zDate = z.union([z.string().trim().min(1), z.number()]).transform((v, c) => {
  const d = new Date(typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v);
  if (Number.isNaN(d.getTime())) {
    c.addIssue({ code: 'custom', message: 'Expected an ISO timestamp' });
    return z.NEVER;
  }
  return d;
});

const zLink = z.object({
  kind: z.enum(CASE_LINK_KINDS),
  ref: z.union([z.string().trim().min(1).max(2000), z.number().int().positive()]).transform(String),
  title: z.string().max(300).optional(),
  url: z.string().max(2000).optional(),
});

const zSource = z.object({
  kind: z.enum(CASE_SOURCE_KINDS),
  ref: z.union([z.string().max(200), z.number()]).transform(String).optional(),
  title: z.string().max(300).optional(),
  url: z.string().max(2000).optional(),
});

const zCreate = z.object({
  projectId: z.string().trim().min(1).max(100),
  title: z.string().max(300).optional(),
  description: z.string().max(50_000).optional(),
  status: z.string().max(40).optional(),
  priority: zPriority.optional(),
  assigneeId: zId.nullable().optional(),
  team: z.string().max(80).nullable().optional(),
  labels: zLabels.optional(),
  dueAt: zDate.nullable().optional(),
  source: zSource.optional(),
  links: z.array(zLink).max(50).optional(),
  templateId: zId.optional(),
  watcherIds: z.array(zId).max(50).optional(),
});

const zPatch = z.object({
  title: z.string().max(300).optional(),
  description: z.string().max(50_000).optional(),
  status: z.string().max(40).optional(),
  priority: zPriority.optional(),
  assigneeId: zId.nullable().optional(),
  team: z.string().max(80).nullable().optional(),
  labels: zLabels.optional(),
  addLabels: zLabels.optional(),
  removeLabels: zLabels.optional(),
  dueAt: zDate.nullable().optional(),
});

const zBulk = z.object({
  ids: z.array(z.string().min(1).max(100)).min(1).max(200),
  patch: zPatch.omit({ title: true, description: true, labels: true }).optional(),
  delete: z.boolean().optional(),
});

const zStatus = z.object({
  key: z.string().max(40).optional(),
  name: z.string().max(40),
  category: z.enum(STATUS_CATEGORIES),
  color: z.enum(STATUS_COLORS),
});

const zMins = z.number().int().min(1).max(525_600).nullable().optional();

const zSync = z
  .object({
    connectionId: zId.nullable().optional(),
    autoCreate: zPriority.nullable().optional(),
    projectKey: z.string().max(100).optional(),
    issueType: z.string().max(100).optional(),
    assignmentGroup: z.string().max(100).optional(),
    statusMap: z.record(z.string(), z.string()).optional(),
    remoteStatusMap: z.record(z.string(), z.string()).optional(),
    priorityMap: z.record(z.string(), z.string()).optional(),
    syncComments: z.boolean().optional(),
    extraFields: z.record(z.string(), z.unknown()).optional(),
  })
  .partial();

const zProject = z
  .object({
    key: z.string().max(10),
    name: z.string().max(100),
    description: z.string().max(2000),
    statuses: z.array(zStatus).max(20),
    slas: z.record(z.string(), z.object({ responseMins: zMins, resolveMins: zMins })),
    notifyChannelIds: z.array(zId).max(20),
    defaultAssigneeId: zId.nullable(),
    defaultTeam: z.string().max(80).nullable(),
    archived: z.boolean(),
    sync: zSync,
  })
  .partial();

const zRule = z
  .object({
    name: z.string().max(100),
    enabled: z.boolean(),
    trigger: z.enum(RULE_TRIGGERS),
    conditions: z
      .object({
        priorities: z.array(zPriority).max(5),
        serviceIds: z.array(zId).max(50),
        labels: zLabels,
        text: z.string().max(200),
        sources: z.array(z.enum(CASE_SOURCE_KINDS)).max(20),
      })
      .partial(),
    actions: z
      .object({
        priority: zPriority,
        assigneeId: zId.nullable(),
        team: z.string().max(80).nullable(),
        addLabels: zLabels,
        status: z.string().max(40),
        comment: z.string().max(5000),
        watcherIds: z.array(zId).max(20),
        notifyChannelIds: z.array(zId).max(20),
      })
      .partial(),
  })
  .partial();

const zView = z
  .object({
    name: z.string().max(80),
    shared: z.boolean(),
    layout: z.enum(['list', 'board']),
    filters: z.record(z.string(), z.unknown()),
  })
  .partial();

const zTemplate = z
  .object({
    projectId: zId.nullable(),
    name: z.string().max(80),
    title: z.string().max(300),
    description: z.string().max(50_000),
    priority: zPriority,
    labels: zLabels,
    team: z.string().max(80).nullable(),
    assigneeId: zId.nullable(),
  })
  .partial();

const zConnection = z
  .object({
    kind: z.enum(CONNECTION_KINDS),
    name: z.string().max(100),
    enabled: z.boolean(),
    config: z.record(z.string(), z.unknown()),
    secrets: z.record(z.string(), z.string().max(4000).nullable()),
  })
  .partial();

const zIntegration = z.object({
  kind: z.enum(['slack', 'teams', 'bridge', 'ticket']),
  connectionId: zId.nullable().optional(),
  externalKey: z.string().trim().max(100).nullable().optional(),
});

const zAttachment = z.object({
  name: z.string().min(1).max(300),
  contentType: z.string().max(200).optional(),
  data: z.string().min(1),
});

const isAdmin = (req: FastifyRequest) => ROLE_RANK[req.user!.role] >= ROLE_RANK.admin;
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'application/pdf']);

export const caseRoutes: Routes = (app, { ctx }) => {
  const viewerOnly = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const stopSync = startCaseIncidentSync(ctx);
  app.addHook('onClose', async () => {
    stopSync();
    await casesWorkIdle(ctx);
  });

  const viewerOf = (req: FastifyRequest): Viewer => ({ id: req.user!.id, role: req.user!.role });
  const actorOf = (req: FastifyRequest): CaseActor => ({ userId: req.user!.id, name: req.user!.name, via: req.user!.via === 'api_key' ? 'api' : 'web' });
  const param = (req: FastifyRequest, key: string) => String((req.params as Record<string, string>)[key] ?? '');
  const sub = (req: FastifyRequest, key: string) => parse(zId, param(req, key));
  const loadCase = (req: FastifyRequest) => requireCase(ctx.db, param(req, 'ref'));
  const project = async (req: FastifyRequest): Promise<ProjectView> => {
    const p = await findProject(ctx.db, param(req, 'id'));
    if (!p) throw notFound('Project');
    return p;
  };
  const detail = async (req: FastifyRequest, row: CaseRow) => {
    const fresh = await requireCase(ctx.db, row.id);
    return caseDetail(ctx, fresh.row, fresh.project, viewerOf(req));
  };
  const record = (req: FastifyRequest, action: string, c: { row: CaseRow; project: ProjectView }, meta: Record<string, unknown> = {}) =>
    audit(ctx, req, action, 'case', c.row.id, { key: `${c.project.row.key}-${c.row.number}`, title: c.row.title, ...meta });
  const filters = async (req: FastifyRequest) => {
    const f = filtersFromQuery(req.query as Record<string, unknown>);
    if (f.projectId) {
      const p = await findProject(ctx.db, f.projectId);
      if (!p) throw notFound('Project');
      f.projectId = p.row.id;
    }
    return f;
  };

  // ------------------------------------------------------------ projects

  app.get('/case-projects', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return projectSummaries(ctx, q.archived === '1' || q.archived === 'true');
  });

  app.post('/case-projects', admin, async (req) => {
    const body = parse(zProject, req.body);
    if (body.notifyChannelIds) await assertChannels(ctx, body.notifyChannelIds);
    const p = await createProject(ctx, body);
    await audit(ctx, req, 'case_project.create', 'case_project', p.row.id, { key: p.row.key, name: p.row.name });
    return oneProjectSummary(ctx, p);
  });

  app.get('/case-projects/:id', viewerOnly, async (req) => oneProjectSummary(ctx, await project(req)));

  app.patch('/case-projects/:id', admin, async (req) => {
    const p = await project(req);
    const body = parse(zProject.omit({ key: true }), req.body);
    if (body.notifyChannelIds) await assertChannels(ctx, body.notifyChannelIds);
    const next = await updateProject(ctx, p, body);
    await audit(ctx, req, 'case_project.update', 'case_project', p.row.id, { key: p.row.key, fields: Object.keys(body) });
    return oneProjectSummary(ctx, next);
  });

  app.delete('/case-projects/:id', admin, async (req) => {
    const p = await project(req);
    await deleteProject(ctx, p);
    await audit(ctx, req, 'case_project.delete', 'case_project', p.row.id, { key: p.row.key });
    return { ok: true };
  });

  app.post('/case-projects/:id/rules', admin, async (req) => {
    const p = await project(req);
    const rule = await checkRule(ctx, p, parse(zRule, req.body));
    const rules = await saveRules(ctx, p.row.id, (list) => {
      if (list.length >= 50) throw badRequest('Up to 50 rules per project');
      return [...list, rule];
    });
    await audit(ctx, req, 'case_rule.create', 'case_project', p.row.id, { rule: rule.name });
    return rules;
  });

  app.patch('/case-projects/:id/rules/:ruleId', admin, async (req) => {
    const p = await project(req);
    const prev = ruleOrThrow(p, param(req, 'ruleId'));
    const rule = await checkRule(ctx, p, parse(zRule, req.body), prev);
    const rules = await saveRules(ctx, p.row.id, (list) => list.map((r) => (r.id === rule.id ? { ...rule, fired: r.fired, lastFiredAt: r.lastFiredAt } : r)));
    await audit(ctx, req, 'case_rule.update', 'case_project', p.row.id, { rule: rule.name });
    return rules;
  });

  app.post('/case-projects/:id/rules/reorder', admin, async (req) => {
    const p = await project(req);
    const { ids } = parse(z.object({ ids: z.array(z.string()).max(50) }), req.body);
    const rules = await saveRules(ctx, p.row.id, (list) => {
      if (ids.length !== list.length || !list.every((r) => ids.includes(r.id))) throw badRequest('Send every rule id once');
      return ids.map((id) => list.find((r) => r.id === id)!);
    });
    return rules;
  });

  app.delete('/case-projects/:id/rules/:ruleId', admin, async (req) => {
    const p = await project(req);
    const rule = ruleOrThrow(p, param(req, 'ruleId'));
    const rules = await saveRules(ctx, p.row.id, (list) => list.filter((r) => r.id !== rule.id));
    await audit(ctx, req, 'case_rule.delete', 'case_project', p.row.id, { rule: rule.name });
    return rules;
  });

  // ------------------------------------------------------------ cases

  app.get('/cases', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return listCases(ctx, await filters(req), viewerOf(req), { limit: clampInt(q.limit, 50, 1, 500), offset: clampInt(q.offset, 0, 0, 1_000_000) });
  });

  app.get('/cases/export.csv', viewerOnly, async (req, reply) => {
    const csv = await exportCsv(ctx, await filters(req), viewerOf(req));
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="cases-${new Date().toISOString().slice(0, 10)}.csv"`);
    return csv;
  });

  app.get('/cases/facets', viewerOnly, async () => caseFacets(ctx));

  app.get('/cases/analytics', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    let projectId: string | undefined;
    if (q.projectId || q.project) {
      const p = await findProject(ctx.db, String(q.projectId ?? q.project));
      if (!p) throw notFound('Project');
      projectId = p.row.id;
    }
    return caseAnalytics(ctx, { days: clampInt(q.days, 30, 7, 365), ...(projectId ? { projectId } : {}) });
  });

  app.post('/cases', responder, async (req) => {
    const body = parse(zCreate, req.body);
    const p = await findProject(ctx.db, body.projectId);
    if (!p) throw notFound('Project');
    const row = await createCase(ctx, { ...body, projectId: p.row.id, ...(body.source ? { source: { ...body.source } } : {}) }, actorOf(req));
    await record(req, 'case.create', { row, project: p });
    return detail(req, row);
  });

  app.post('/cases/bulk', responder, async (req) => {
    const body = parse(zBulk, req.body);
    if (body.delete && !isAdmin(req)) throw forbidden('Only admins can delete cases');
    if (!body.delete && !body.patch) throw badRequest('Nothing to change');
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const ref of body.ids) {
      try {
        const c = await requireCase(ctx.db, ref);
        if (body.delete) {
          await deleteCase(ctx, c.row);
          await record(req, 'case.delete', c, { bulk: true });
        } else {
          const { changes } = await updateCase(ctx, c.row.id, body.patch!, actorOf(req));
          if (changes.length) await record(req, 'case.update', c, { bulk: true, fields: changes.map((x) => x.field) });
        }
        results.push({ id: c.row.id, ok: true });
      } catch (err) {
        results.push({ id: ref, ok: false, error: errorMessage(err) });
      }
    }
    return { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) };
  });

  app.get('/cases/:ref', viewerOnly, async (req) => {
    const c = await loadCase(req);
    return caseDetail(ctx, c.row, c.project, viewerOf(req));
  });

  app.patch('/cases/:ref', responder, async (req) => {
    const c = await loadCase(req);
    const body = parse(zPatch, req.body);
    const { row, changes } = await updateCase(ctx, c.row.id, body, actorOf(req));
    if (changes.length) await record(req, 'case.update', c, { fields: changes.map((x) => x.field) });
    return detail(req, row);
  });

  app.delete('/cases/:ref', admin, async (req) => {
    const c = await loadCase(req);
    await deleteCase(ctx, c.row);
    await record(req, 'case.delete', c);
    return { ok: true };
  });

  // ------------------------------------------------------------ comments, links, watchers

  app.post('/cases/:ref/comments', responder, async (req) => {
    const c = await loadCase(req);
    const { body } = parse(z.object({ body: z.string().trim().min(1).max(20_000) }), req.body);
    await addComment(ctx, c.row, { body }, actorOf(req));
    return detail(req, c.row);
  });

  app.patch('/cases/:ref/comments/:commentId', responder, async (req) => {
    const c = await loadCase(req);
    const { body } = parse(z.object({ body: z.string().trim().min(1).max(20_000) }), req.body);
    await editComment(ctx, c.row, sub(req, 'commentId'), body, actorOf(req), isAdmin(req));
    return detail(req, c.row);
  });

  app.delete('/cases/:ref/comments/:commentId', responder, async (req) => {
    const c = await loadCase(req);
    await deleteComment(ctx, c.row, sub(req, 'commentId'), actorOf(req), isAdmin(req));
    return detail(req, c.row);
  });

  app.post('/cases/:ref/links', responder, async (req) => {
    const c = await loadCase(req);
    const link = parse(zLink, req.body);
    if (link.kind === 'incident') await loadVisible(ctx, link.ref, viewerOf(req));
    const added = await addLink(ctx, c.row, link, actorOf(req));
    if (!added) throw badRequest('Already linked');
    return detail(req, c.row);
  });

  app.delete('/cases/:ref/links/:linkId', responder, async (req) => {
    const c = await loadCase(req);
    await removeLink(ctx, c.row, sub(req, 'linkId'), actorOf(req));
    return detail(req, c.row);
  });

  app.post('/cases/:ref/watch', viewerOnly, async (req) => {
    const c = await loadCase(req);
    await addWatchers(ctx, c.row.id, [req.user!.id]);
    return detail(req, c.row);
  });

  app.delete('/cases/:ref/watch', viewerOnly, async (req) => {
    const c = await loadCase(req);
    await removeWatcher(ctx, c.row.id, req.user!.id);
    return detail(req, c.row);
  });

  app.post('/cases/:ref/watchers', responder, async (req) => {
    const c = await loadCase(req);
    const { userIds } = parse(z.object({ userIds: z.array(zId).min(1).max(50) }), req.body);
    await addWatchers(ctx, c.row.id, userIds);
    return detail(req, c.row);
  });

  app.delete('/cases/:ref/watchers/:userId', responder, async (req) => {
    const c = await loadCase(req);
    await removeWatcher(ctx, c.row.id, sub(req, 'userId'));
    return detail(req, c.row);
  });

  // ------------------------------------------------------------ attachments

  app.post('/cases/:ref/attachments', { ...responder, bodyLimit: Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 64 * 1024 }, async (req) => {
    const c = await loadCase(req);
    const body = parse(zAttachment, req.body);
    const a = await addAttachment(ctx, c.row, body, actorOf(req));
    await record(req, 'case.attachment', c, { name: a.name, size: a.size });
    return detail(req, c.row);
  });

  app.get('/cases/:ref/attachments/:attachmentId', viewerOnly, async (req, reply: FastifyReply) => {
    const c = await loadCase(req);
    const [a] = await ctx.db
      .select()
      .from(caseAttachments)
      .where(and(eq(caseAttachments.id, sub(req, 'attachmentId')), eq(caseAttachments.caseId, c.row.id)));
    if (!a) throw notFound('Attachment');
    const inline = (req.query as Record<string, string | undefined>).inline === '1' && INLINE_TYPES.has(a.contentType);
    reply
      .header('content-type', a.contentType)
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename="${a.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(a.name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
      .header('cache-control', 'private, max-age=300');
    return reply.send(Buffer.from(a.data, 'base64'));
  });

  app.delete('/cases/:ref/attachments/:attachmentId', responder, async (req) => {
    const c = await loadCase(req);
    await deleteAttachment(ctx, c.row, sub(req, 'attachmentId'), actorOf(req));
    return detail(req, c.row);
  });

  // ------------------------------------------------------------ tickets

  app.post('/cases/:ref/tickets', responder, async (req) => {
    const c = await loadCase(req);
    const body = parse(z.object({ connectionId: zId.nullable().optional(), externalKey: z.string().trim().max(100).nullable().optional() }), req.body);
    const t = await createCaseTicket(ctx, c.row.id, body.connectionId ?? null, actorOf(req), body.externalKey ?? undefined);
    await record(req, body.externalKey ? 'case.ticket_link' : 'case.ticket_create', c, { ticket: t.externalKey });
    return detail(req, c.row);
  });

  app.post('/cases/:ref/tickets/:ticketId/refresh', responder, async (req) => {
    const c = await loadCase(req);
    const [t] = await ctx.db
      .select()
      .from(caseTickets)
      .where(and(eq(caseTickets.id, sub(req, 'ticketId')), eq(caseTickets.caseId, c.row.id)));
    if (!t) throw notFound('Ticket');
    await refreshTicket(ctx, t);
    return detail(req, c.row);
  });

  app.delete('/cases/:ref/tickets/:ticketId', responder, async (req) => {
    const c = await loadCase(req);
    const t = await deleteTicket(ctx, { caseId: c.row.id }, sub(req, 'ticketId'));
    await record(req, 'case.ticket_unlink', c, { ticket: t.externalKey });
    return detail(req, c.row);
  });

  // ------------------------------------------------------------ saved views and templates

  app.get('/case-views', viewerOnly, async (req) => listViews(ctx, req.user!.id));

  app.post('/case-views', viewerOnly, async (req) => createView(ctx, req.user!.id, parse(zView, req.body)));

  app.patch('/case-views/:id', viewerOnly, async (req) => updateView(ctx, pid(req), { id: req.user!.id, admin: isAdmin(req) }, parse(zView, req.body)));

  app.delete('/case-views/:id', viewerOnly, async (req) => {
    await deleteView(ctx, pid(req), { id: req.user!.id, admin: isAdmin(req) });
    return { ok: true };
  });

  app.get('/case-templates', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return listTemplates(ctx, q.projectId && /^[0-9a-f-]{36}$/i.test(q.projectId) ? q.projectId : undefined);
  });

  app.post('/case-templates', responder, async (req) => {
    const t = await createTemplate(ctx, parse(zTemplate, req.body));
    await audit(ctx, req, 'case_template.create', 'case_template', t.id, { name: t.name });
    return t;
  });

  app.patch('/case-templates/:id', responder, async (req) => {
    const t = await updateTemplate(ctx, pid(req), parse(zTemplate, req.body));
    await audit(ctx, req, 'case_template.update', 'case_template', t.id, { name: t.name });
    return t;
  });

  app.delete('/case-templates/:id', responder, async (req) => {
    await deleteTemplate(ctx, pid(req));
    await audit(ctx, req, 'case_template.delete', 'case_template', pid(req));
    return { ok: true };
  });

  // ------------------------------------------------------------ connections

  /** Names only, for pickers available to every signed-in user. */
  app.get('/case-connections/options', viewerOnly, async () =>
    (await listConnections(ctx)).map((r) => ({ id: r.id, kind: r.kind, name: r.name, enabled: r.enabled, status: r.status })),
  );

  app.get('/case-connections', admin, async () => (await listConnections(ctx)).map((r) => connectionView(ctx, r)));

  app.post('/case-connections', admin, async (req) => {
    const body = parse(zConnection, req.body);
    const row = await createConnection(ctx, body);
    await audit(ctx, req, 'case_connection.create', 'case_connection', row.id, { kind: row.kind, name: row.name });
    return connectionView(ctx, row);
  });

  app.patch('/case-connections/:id', admin, async (req) => {
    const row = await getConnection(ctx, pid(req));
    const next = await updateConnection(ctx, row, parse(zConnection.omit({ kind: true }), req.body));
    await audit(ctx, req, 'case_connection.update', 'case_connection', row.id, { kind: row.kind, name: next.name });
    return connectionView(ctx, next);
  });

  app.delete('/case-connections/:id', admin, async (req) => {
    const row = await getConnection(ctx, pid(req));
    await ctx.db.delete(caseConnections).where(eq(caseConnections.id, row.id));
    await audit(ctx, req, 'case_connection.delete', 'case_connection', row.id, { kind: row.kind, name: row.name });
    return { ok: true };
  });

  app.post('/case-connections/:id/test', admin, async (req) => {
    const row = await getConnection(ctx, pid(req));
    let message = '';
    let error: string | null = null;
    let identity: Record<string, unknown> | undefined;
    try {
      const conn = openConnection(ctx, row);
      switch (conn.kind) {
        case 'jira': {
          const me = await jiraTest(conn);
          identity = { ...me };
          message = `Signed in to Jira as ${me.displayName}`;
          break;
        }
        case 'servicenow': {
          const r = await snTest(conn);
          identity = { ...r };
          message = `Connected to ${r.instance} as ${r.user}`;
          break;
        }
        case 'slack': {
          const id = await slackTest(conn);
          identity = { ...id };
          message = `Connected to the ${id.team} workspace as @${id.user}`;
          break;
        }
        case 'teams':
          await teamsTest(conn);
          message = 'Posted a test card to the channel';
          break;
        case 'bridge':
          message = `Sample meeting link: ${bridgeTest(conn).url}`;
          break;
      }
    } catch (err) {
      error = errorMessage(err);
    }
    await markConnection(ctx, row.id, error, identity);
    return { ok: !error, message: error ?? message, connection: connectionView(ctx, await getConnection(ctx, row.id)) };
  });

  app.post('/case-connections/:id/rotate-hook', admin, async (req) => {
    const row = await getConnection(ctx, pid(req));
    const next = await rotateHookToken(ctx, row);
    await audit(ctx, req, 'case_connection.rotate_hook', 'case_connection', row.id, { kind: row.kind, name: row.name });
    return connectionView(ctx, next);
  });

  // ------------------------------------------------------------ incident collaboration

  const incidentOf = (req: FastifyRequest) => loadVisible(ctx, param(req, 'id'), viewerOf(req));

  app.get('/incidents/:id/integrations', viewerOnly, async (req) => incidentIntegrations(ctx, await incidentOf(req)));

  app.post('/incidents/:id/integrations', responder, async (req) => {
    const inc = await incidentOf(req);
    const body = parse(zIntegration, req.body);
    await addIncidentIntegration(ctx, inc, body, { userId: req.user!.id, name: req.user!.name });
    await audit(ctx, req, 'incident.integration_add', 'incident', inc.id, { kind: body.kind });
    return incidentIntegrations(ctx, inc);
  });

  app.post('/incidents/:id/integrations/:linkId/refresh', responder, async (req) => {
    const inc = await incidentOf(req);
    const [t] = await ctx.db
      .select()
      .from(caseTickets)
      .where(and(eq(caseTickets.id, sub(req, 'linkId')), eq(caseTickets.incidentId, inc.id)));
    if (!t) throw notFound('Ticket');
    await refreshTicket(ctx, t);
    return incidentIntegrations(ctx, inc);
  });

  app.delete('/incidents/:id/integrations/:linkId', responder, async (req) => {
    const inc = await incidentOf(req);
    const id = sub(req, 'linkId');
    const [link] = await ctx.db.select({ kind: caseIncidentLinks.kind }).from(caseIncidentLinks).where(eq(caseIncidentLinks.id, id));
    await removeIncidentIntegration(ctx, inc, id, { userId: req.user!.id, name: req.user!.name });
    await audit(ctx, req, 'incident.integration_remove', 'incident', inc.id, { kind: link?.kind ?? 'ticket' });
    return incidentIntegrations(ctx, inc);
  });
};

// ------------------------------------------------------------------ webhooks (root)

const parseJson = (raw: unknown): any => {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    throw badRequest('Expected a JSON body');
  }
};

export const caseRootRoutes: Routes = (app, { ctx }) => {
  // Every request here is signed or token-checked against its exact bytes, so bodies stay raw strings.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/cases/hooks/jira/:token', async (req) => {
    const row = await connectionByHook(ctx, 'jira', String((req.params as { token: string }).token));
    if (!row) throw notFound('Webhook');
    const conn = openConnection(ctx, row);
    const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {});
    const secret = conn.secrets.webhookSecret;
    if (secret) {
      const sig = String(req.headers['x-hub-signature'] ?? '');
      const want = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
      if (!safeEqual(sig, want)) throw unauthorized('Bad webhook signature');
    }
    const ev = parseJiraHook(parseJson(raw));
    if (ev.event === 'other') return { ok: true, matched: 0 };
    const matched = await applyInbound(ctx, conn, {
      externalId: ev.issueId,
      externalKey: ev.issueKey,
      status: ev.status ? { name: ev.status, category: jiraCategory(ev.statusCategory) } : null,
      comment: ev.comment ? { id: ev.comment.id, body: ev.comment.body, authorName: ev.comment.authorName, authorId: ev.comment.authorId, at: ev.comment.created } : null,
      deleted: ev.event === 'issue_deleted',
    });
    return { ok: true, matched };
  });

  app.post('/cases/hooks/servicenow/:token', async (req) => {
    const row = await connectionByHook(ctx, 'servicenow', String((req.params as { token: string }).token));
    if (!row) throw notFound('Webhook');
    const conn = openConnection(ctx, row);
    const secret = conn.secrets.webhookSecret;
    if (secret && !safeEqual(String(req.headers['x-opsvorn-token'] ?? ''), secret)) throw unauthorized('Bad webhook token');
    const ev = parseSnHook(parseJson(req.body));
    const matched = await applyInbound(ctx, conn, {
      externalId: ev.sysId,
      externalKey: ev.number,
      status: ev.state ? { value: ev.state, category: snCategory(ev.state) } : null,
      comment: ev.comment ? { id: ev.comment.id, body: ev.comment.body, authorName: ev.comment.author, authorId: ev.updatedBy } : null,
    });
    return { ok: true, matched };
  });

  app.post('/integrations/slack/commands', async (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    const conn = await verifySlack(ctx, req.headers as Record<string, unknown>, raw);
    if (!conn) return reply.code(401).send({ error: 'Bad Slack signature' });
    const form = Object.fromEntries(new URLSearchParams(raw)) as Record<string, string>;
    return handleSlashCommand(ctx, conn, form);
  });

  app.post('/integrations/slack/events', async (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    const conn = await verifySlack(ctx, req.headers as Record<string, unknown>, raw);
    if (!conn) return reply.code(401).send({ error: 'Bad Slack signature' });
    return handleSlackEvent(ctx, conn, parseJson(raw));
  });
};
