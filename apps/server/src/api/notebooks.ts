// Notebooks API: CRUD with version history, cell rendering and snapshots, templates, comments, live
// presence over SSE, share links, exports and scheduled reports. Plus the public shared page.
import type { ServerResponse } from 'node:http';
import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';
import { requireRole } from '../auth';
import { alerts, notebooks, services, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { addNote } from '../engine/incident-activity';
import { loadVisible, type Viewer } from '../engine/incidents';
import { badRequest, errorMessage, notFound } from '../lib/util';
import { addComment, deleteComment, listComments, listMentions, updateComment } from '../notebooks/comments';
import { cellsToResolve, DARK_THEME, messagePage, notebookHtml } from '../notebooks/html';
import { liveFor } from '../notebooks/live';
import { notebookMarkdown } from '../notebooks/markdown';
import { deleteReport, loadReport, reportSchema, saveReport, sendReport } from '../notebooks/report';
import { loadIncidentData, resolveCell, resolveCells } from '../notebooks/resolve';
import { countShareView, createShare, listShares, revokeShare, verifyShare } from '../notebooks/share';
import { freezeContent, snapshotCells } from '../notebooks/snapshot';
import {
  contentOf,
  createNotebook,
  LIST_VIEWS,
  listNotebooks,
  listVersions,
  loadNotebook,
  loadRow,
  loadVersion,
  notebookTags,
  recordView,
  saveNotebook,
  serializeNotebook,
  setFavorite,
  type NotebookRow,
} from '../notebooks/store';
import { alertNotebook, asTemplate, builtinNotebook, instantiate, isBuiltinTemplate, listTemplates, templateService, type TemplateService } from '../notebooks/templates';
import { parseNotebook, validateCell, type ParsedNotebook } from '../notebooks/validate';
import { BUILTIN_TEMPLATE_META, CELL_ID_RE, NOTEBOOK_LIMITS, SHARE_EXPIRIES, type Cell, type NotebookExport, type NotebookInput, type NotebookLiveEvent } from '../shared/notebooks';
import { audit, clampInt, parse, pid, UUID_RE, zId, type Routes } from './helpers';

/** Notebook bodies carry snapshots and images. */
const BIG_BODY = { bodyLimit: NOTEBOOK_LIMITS.notebookBytes + 1_000_000 };

const zValues = z.record(z.string().max(100), z.string().max(500)).optional();

const listQuery = z.object({
  view: z.enum(LIST_VIEWS).default('all'),
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(NOTEBOOK_LIMITS.tag).optional(),
  serviceId: zId.optional(),
  incidentId: zId.optional(),
  alertId: z.coerce.number().int().positive().optional(),
  limit: z.unknown().optional(),
});

const putBody = z.object({ updatedAt: z.string().refine((s) => Number.isFinite(Date.parse(s)), 'must be a timestamp'), sessionId: z.string().max(64).optional() });

const templateBody = z.object({
  template: z.string().min(1).max(64),
  title: z.string().trim().max(NOTEBOOK_LIMITS.title).optional(),
  serviceId: zId.optional(),
  /** Postmortems: the incident ("INC-42", a number or uuid). */
  incident: z.string().trim().max(64).optional(),
});

const linksBody = z.object({
  serviceId: zId.nullable().optional(),
  incident: z.string().trim().min(1).max(64).nullable().optional(),
  alertId: z.number().int().positive().nullable().optional(),
});

const snapshotBody = z.object({
  cellIds: z.array(z.string().regex(CELL_ID_RE)).max(NOTEBOOK_LIMITS.cells).nullable().optional(),
  values: zValues,
  updatedAt: z.string().optional(),
  sessionId: z.string().max(64).optional(),
});

const renderBody = z.object({
  cell: z.unknown(),
  time: z.unknown(),
  variables: z.array(z.unknown()).max(NOTEBOOK_LIMITS.variables).optional(),
  values: zValues,
  width: z.number().int().min(120).max(4000).optional(),
});

const commentBody = z.object({
  cellId: z.string().regex(CELL_ID_RE).nullable().optional(),
  parentId: zId.nullable().optional(),
  body: z.string().max(NOTEBOOK_LIMITS.comment),
  mentions: z.array(zId).max(NOTEBOOK_LIMITS.mentions).default([]),
});

const commentPatch = z.object({ body: z.string().max(NOTEBOOK_LIMITS.comment).optional(), resolved: z.boolean().optional() });

const presenceBody = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'is not a session id'),
  cellId: z.string().regex(CELL_ID_RE).nullable().default(null),
  editing: z.boolean().default(false),
});

const shareBody = z.object({ expiresIn: z.enum(SHARE_EXPIRIES).default('7d'), frozen: z.boolean().default(false), values: zValues });

const exportQuery = z.object({ format: z.enum(['json', 'markdown']).default('json'), values: z.string().max(5000).optional() });

const viewerOf = (req: FastifyRequest): Viewer => ({ id: req.user!.id, role: req.user!.role });
const actorOf = (req: FastifyRequest) => ({ id: req.user!.id, name: req.user!.name });

const fileSlug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'notebook';

function parseValues(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    return parse(z.record(z.string().max(100), z.string().max(500)), JSON.parse(raw));
  } catch {
    throw badRequest('values must be a JSON object of variable values');
  }
}

/** Variables whose defaults are the values picked when the content was frozen. */
function withValues(content: NotebookInput, values: Record<string, string> | undefined): NotebookInput {
  if (!values) return content;
  return { ...content, variables: content.variables.map((v) => (values[v.name] !== undefined ? { ...v, default: values[v.name]! } : v)) };
}

async function serviceRef(ctx: Parameters<Routes>[1]['ctx'], id: string | undefined): Promise<TemplateService | null> {
  return id ? templateService(ctx, id) : null;
}

/** The time zone pages for anonymous readers use: `?tz=`, else the owner's, else UTC. */
async function pageZone(ctx: Parameters<Routes>[1]['ctx'], row: NotebookRow, tz: unknown): Promise<string> {
  if (typeof tz === 'string' && IANAZone.isValidZone(tz)) return tz;
  if (row.ownerId) {
    const [u] = await ctx.db.select({ timezone: users.timezone }).from(users).where(eq(users.id, row.ownerId));
    if (u?.timezone && IANAZone.isValidZone(u.timezone)) return u.timezone;
  }
  return 'UTC';
}

export const notebookRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const live = liveFor(ctx);

  const created = async (req: FastifyRequest, row: NotebookRow, action: string, meta: Record<string, unknown> = {}) => {
    await audit(ctx, req, action, 'notebook', row.id, { title: row.title, ...meta });
    return serializeNotebook(ctx, row, viewerOf(req));
  };

  const saved = (id: string, row: NotebookRow, req: FastifyRequest, sessionId: string | null) =>
    live.publish(id, { type: 'saved', version: row.version, updatedAt: row.updatedAt.toISOString(), by: row.updatedById ? actorOf(req) : null, sessionId });

  // ------------------------------------------------------------ lists

  app.get('/notebooks', viewer, async (req) => {
    const q = parse(listQuery, req.query);
    return listNotebooks(ctx, viewerOf(req), {
      view: q.view,
      q: q.q || undefined,
      tag: q.tag || undefined,
      serviceId: q.serviceId,
      incidentId: q.incidentId,
      alertId: q.alertId,
      limit: clampInt(q.limit, 100, 1, 500),
    });
  });

  app.get('/notebooks/tags', viewer, async () => notebookTags(ctx));

  app.get('/notebooks/templates', viewer, async () => listTemplates(ctx));

  app.get('/notebooks/mentions', viewer, async (req) => listMentions(ctx, req.user!.id, clampInt((req.query as { limit?: unknown }).limit, 50, 1, 200)));

  /** People who can be mentioned. */
  app.get('/notebooks/people', viewer, async () => ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).orderBy(users.name).limit(2000));

  // ------------------------------------------------------------ rendering

  app.post('/notebooks/render', viewer, async (req) => {
    const b = parse(renderBody, req.body);
    const raw = b.cell && typeof b.cell === 'object' ? { ...(b.cell as Record<string, unknown>), snapshot: undefined } : b.cell;
    const cell = { id: 'render', ...validateCell(raw, 0) } as Cell;
    const nb = parseNotebook({ title: 'render', time: b.time, variables: b.variables ?? [], cells: [] });
    return resolveCell(ctx, { cell, time: nb.time, variables: nb.variables, values: b.values, width: b.width }, { viewer: viewerOf(req) });
  });

  // ------------------------------------------------------------ create

  app.post('/notebooks', { ...responder, ...BIG_BODY }, async (req) => {
    const row = await createNotebook(ctx, parseNotebook(req.body), { actorId: req.user!.id });
    return created(req, row, 'create');
  });

  app.post('/notebooks/import', { ...responder, ...BIG_BODY }, async (req) => {
    const body = req.body as Partial<NotebookExport> | null;
    const raw = body && typeof body === 'object' && body.opsvorn === 'notebook' ? body.notebook : body;
    const row = await createNotebook(ctx, parseNotebook(raw, { regenerateIds: true }), { actorId: req.user!.id, summary: 'Imported' });
    return created(req, row, 'import');
  });

  app.post('/notebooks/from-template', responder, async (req) => {
    const b = parse(templateBody, req.body);
    const now = Date.now();
    let input: ParsedNotebook;
    let name: string;
    let service: TemplateService | null = null;
    let incidentId: string | null = null;
    if (isBuiltinTemplate(b.template)) {
      const meta = BUILTIN_TEMPLATE_META[b.template];
      service = await serviceRef(ctx, b.serviceId);
      if (meta.needsService && !service) throw badRequest(`The ${meta.name.toLowerCase()} template needs a service`);
      const inc = b.incident ? await loadVisible(ctx, b.incident, viewerOf(req)) : null;
      const incident = inc ? await loadIncidentData(ctx, inc.id, viewerOf(req)) : null;
      if (incident === 'missing' || incident === 'private') throw notFound('Incident');
      incidentId = inc?.id ?? null;
      if (!service && incident?.services[0]) service = await templateService(ctx, incident.services[0].id).catch(() => null);
      input = builtinNotebook(b.template, { title: b.title, service, incident, now });
      name = meta.name;
    } else {
      if (!UUID_RE.test(b.template)) throw badRequest('Unknown template');
      const tpl = await loadRow(ctx, b.template).catch(() => null);
      if (!tpl || !tpl.isTemplate) throw notFound('Template');
      input = instantiate(contentOf(tpl), b.title);
      name = tpl.title;
      service = await serviceRef(ctx, b.serviceId);
    }
    const row = await createNotebook(ctx, input, { actorId: req.user!.id, serviceId: service?.id ?? null, incidentId, summary: `Created from the ${name} template` });
    return created(req, row, 'create', { template: b.template });
  });

  app.post('/notebooks/from-alert/:id', responder, async (req) => {
    const alertId = z.coerce.number().int().positive().parse((req.params as { id: string }).id);
    const { notebook, alert } = await alertNotebook(ctx, alertId);
    const row = await createNotebook(ctx, notebook, { actorId: req.user!.id, alertId: alert.id, serviceId: alert.serviceId, summary: `Created from alert #${alert.id}` });
    await addAlertLog(ctx.db, alert.id, 'note', `Notebook created: ${row.title}`, req.user!.id, { notebookId: row.id, url: `/notebooks/${row.id}` });
    return created(req, row, 'create', { alertId: alert.id });
  });

  app.post('/notebooks/from-incident/:ref', responder, async (req) => {
    const ref = String((req.params as { ref: string }).ref);
    const inc = await loadVisible(ctx, ref, viewerOf(req));
    const incident = await loadIncidentData(ctx, inc.id, viewerOf(req));
    if (incident === 'missing' || incident === 'private') throw notFound('Incident');
    const service = incident.services[0] ? await templateService(ctx, incident.services[0].id).catch(() => null) : null;
    const row = await createNotebook(ctx, builtinNotebook('postmortem', { incident, service }), {
      actorId: req.user!.id,
      incidentId: inc.id,
      serviceId: service?.id ?? null,
      summary: `Created from ${incident.key}`,
    });
    await addNote(ctx, inc, { type: 'link', url: `/notebooks/${row.id}`, title: `Notebook: ${row.title}`, kind: 'other' }, { userId: req.user!.id, name: req.user!.name, via: 'web' });
    return created(req, row, 'create', { incidentId: inc.id });
  });

  // ------------------------------------------------------------ one notebook

  app.get('/notebooks/:id', viewer, async (req) => {
    const row = await loadRow(ctx, pid(req));
    await recordView(ctx, row.id, req.user!.id);
    return serializeNotebook(ctx, row, viewerOf(req));
  });

  app.put('/notebooks/:id', { ...responder, ...BIG_BODY }, async (req, reply) => {
    const id = pid(req);
    const b = parse(putBody, req.body);
    const input = parseNotebook(req.body);
    const before = await loadRow(ctx, id);
    const row = await saveNotebook(ctx, id, input, { actorId: req.user!.id, basedOn: new Date(Date.parse(b.updatedAt)) });
    if (!row) {
      return reply.code(409).send({ error: 'Someone else changed this notebook since you opened it', notebook: await loadNotebook(ctx, id, viewerOf(req)) });
    }
    if (row.updatedAt.getTime() !== before.updatedAt.getTime()) saved(id, row, req, b.sessionId ?? null);
    if (row.version !== before.version) await audit(ctx, req, 'update', 'notebook', id, { title: row.title, version: row.version });
    return serializeNotebook(ctx, row, viewerOf(req));
  });

  app.patch('/notebooks/:id/links', responder, async (req) => {
    const id = pid(req);
    const b = parse(linksBody, req.body);
    await loadRow(ctx, id);
    const set: Partial<typeof notebooks.$inferInsert> = {};
    if (b.serviceId !== undefined) {
      if (b.serviceId) {
        const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, b.serviceId));
        if (!svc) throw badRequest('Unknown service');
      }
      set.serviceId = b.serviceId;
    }
    if (b.incident !== undefined) set.incidentId = b.incident ? (await loadVisible(ctx, b.incident, viewerOf(req))).id : null;
    if (b.alertId !== undefined) {
      if (b.alertId) {
        const [a] = await ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, b.alertId));
        if (!a) throw badRequest('Unknown alert');
      }
      set.alertId = b.alertId;
    }
    if (Object.keys(set).length) await ctx.db.update(notebooks).set(set).where(eq(notebooks.id, id));
    await audit(ctx, req, 'link', 'notebook', id, b);
    return loadNotebook(ctx, id, viewerOf(req));
  });

  app.delete('/notebooks/:id', responder, async (req) => {
    const row = await loadRow(ctx, pid(req));
    await ctx.db.delete(notebooks).where(eq(notebooks.id, row.id));
    live.close(row.id);
    await audit(ctx, req, 'delete', 'notebook', row.id, { title: row.title });
    return { ok: true };
  });

  app.post('/notebooks/:id/clone', responder, async (req) => {
    const src = await loadRow(ctx, pid(req));
    const title = `Copy of ${src.title}`.slice(0, NOTEBOOK_LIMITS.title);
    const row = await createNotebook(ctx, { ...instantiate(contentOf(src), title), description: src.description }, {
      actorId: req.user!.id,
      serviceId: src.serviceId,
      summary: `Copied from "${src.title}"`,
    });
    return created(req, row, 'clone', { from: src.id });
  });

  app.post('/notebooks/:id/template', responder, async (req) => {
    const src = await loadRow(ctx, pid(req));
    const b = parse(z.object({ title: z.string().trim().min(1).max(NOTEBOOK_LIMITS.title).optional(), description: z.string().trim().max(2000).default('') }), req.body);
    const input = asTemplate({ ...contentOf(src), title: b.title ?? src.title }, b.description);
    const row = await createNotebook(ctx, input, { actorId: req.user!.id, isTemplate: true, summary: `Saved from "${src.title}"` });
    return created(req, row, 'template', { from: src.id });
  });

  app.put('/notebooks/:id/favorite', viewer, async (req) => {
    const id = pid(req);
    const b = parse(z.object({ favorite: z.boolean() }), req.body);
    await loadRow(ctx, id);
    await setFavorite(ctx, id, req.user!.id, b.favorite);
    return { favorite: b.favorite };
  });

  // ------------------------------------------------------------ versions

  app.get('/notebooks/:id/versions', viewer, async (req) => {
    const id = pid(req);
    await loadRow(ctx, id);
    return listVersions(ctx, id);
  });

  const versionParam = (req: FastifyRequest) => parse(z.object({ v: z.coerce.number().int().positive() }), req.params).v;

  app.get('/notebooks/:id/versions/:v', viewer, async (req) => loadVersion(ctx, pid(req), versionParam(req)));

  app.post('/notebooks/:id/versions/:v/restore', responder, async (req) => {
    const id = pid(req);
    const v = versionParam(req);
    const row = await loadRow(ctx, id);
    const old = await loadVersion(ctx, id, v);
    const next = await saveNotebook(ctx, id, { ...parseNotebook(old.content), description: row.description }, { actorId: req.user!.id, basedOn: null, summary: `Restored version ${v}` });
    saved(id, next!, req, null);
    await audit(ctx, req, 'restore', 'notebook', id, { title: next!.title, version: v });
    return serializeNotebook(ctx, next!, viewerOf(req));
  });

  // ------------------------------------------------------------ snapshots

  app.post('/notebooks/:id/snapshot', responder, async (req, reply) => {
    const id = pid(req);
    const b = parse(snapshotBody, req.body);
    const row = await loadRow(ctx, id);
    if (b.updatedAt && Date.parse(b.updatedAt) !== row.updatedAt.getTime()) {
      return reply.code(409).send({ error: 'Someone else changed this notebook since you opened it', notebook: await serializeNotebook(ctx, row, viewerOf(req)) });
    }
    const content = contentOf(row);
    const result = await snapshotCells(ctx, content, b.cellIds ?? null, req.user!.name, { viewer: viewerOf(req), values: b.values });
    if (!result.taken.length) {
      return reply.code(400).send({ error: result.skipped[0]?.reason ?? 'Nothing to snapshot', skipped: result.skipped });
    }
    const n = result.taken.length;
    const next = await saveNotebook(ctx, id, { ...content, description: row.description, cells: result.cells }, {
      actorId: req.user!.id,
      basedOn: row.updatedAt,
      summary: b.cellIds?.length === 1 ? 'Snapshot of 1 cell' : `Snapshot of ${n} cell${n === 1 ? '' : 's'}`,
    });
    if (!next) return reply.code(409).send({ error: 'Someone else changed this notebook while the snapshot was taken', notebook: await loadNotebook(ctx, id, viewerOf(req)) });
    saved(id, next, req, b.sessionId ?? null);
    return { notebook: await serializeNotebook(ctx, next, viewerOf(req)), taken: result.taken, skipped: result.skipped };
  });

  // ------------------------------------------------------------ comments

  app.get('/notebooks/:id/comments', viewer, async (req) => {
    const id = pid(req);
    await loadRow(ctx, id);
    return listComments(ctx, id);
  });

  app.post('/notebooks/:id/comments', viewer, async (req) => {
    const row = await loadRow(ctx, pid(req));
    const b = parse(commentBody, req.body);
    const c = await addComment(ctx, row, { cellId: b.cellId ?? null, parentId: b.parentId ?? null, body: b.body, mentions: b.mentions }, actorOf(req));
    live.publish(row.id, { type: 'comments', cellId: c.cellId });
    return c;
  });

  const commentParams = (req: FastifyRequest) => parse(z.object({ id: zId, cid: zId }), req.params);

  app.patch('/notebooks/:id/comments/:cid', viewer, async (req) => {
    const p = commentParams(req);
    const c = await updateComment(ctx, p.id, p.cid, viewerOf(req), parse(commentPatch, req.body));
    live.publish(p.id, { type: 'comments', cellId: c.cellId });
    return c;
  });

  app.delete('/notebooks/:id/comments/:cid', viewer, async (req) => {
    const p = commentParams(req);
    const c = await deleteComment(ctx, p.id, p.cid, viewerOf(req));
    live.publish(p.id, { type: 'comments', cellId: c.cellId });
    return { ok: true };
  });

  // ------------------------------------------------------------ live collaboration

  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const res of streams) res.end();
    streams.clear();
  });

  app.get('/notebooks/:id/live', viewer, async (req, reply: FastifyReply) => {
    const id = pid(req);
    const session = parse(z.object({ session: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }), req.query).session ?? null;
    await loadRow(ctx, id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    streams.add(res);
    const send = (e: NotebookLiveEvent | { type: 'ping'; at: string }) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    send({ type: 'presence', ...live.state(id) });
    const unsubscribe = live.subscribe(id, (e) => {
      send(e);
      if (e.type === 'deleted') res.end();
    });
    const ping = setInterval(() => send({ type: 'ping', at: new Date().toISOString() }), 25_000);
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
      streams.delete(res);
      if (session) live.leave(id, session);
    });
  });

  app.post('/notebooks/:id/presence', viewer, async (req) => {
    const id = pid(req);
    const b = parse(presenceBody, req.body);
    await loadRow(ctx, id);
    const canEdit = req.user!.role !== 'viewer';
    return live.heartbeat(id, { sessionId: b.sessionId, userId: req.user!.id, name: req.user!.name, cellId: b.cellId, editing: canEdit && b.editing });
  });

  app.delete('/notebooks/:id/presence/:session', viewer, async (req) => {
    const p = parse(z.object({ id: zId, session: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }), req.params);
    live.leave(p.id, p.session);
    return { ok: true };
  });

  // ------------------------------------------------------------ share links

  app.get('/notebooks/:id/shares', responder, async (req) => {
    const id = pid(req);
    await loadRow(ctx, id);
    return listShares(ctx, id);
  });

  app.post('/notebooks/:id/shares', responder, async (req) => {
    const row = await loadRow(ctx, pid(req));
    const b = parse(shareBody, req.body);
    const now = Date.now();
    const frozen = b.frozen ? (await freezeContent(ctx, withValues(contentOf(row), b.values), req.user!.name, { viewer: null, now })).content : null;
    const share = await createShare(ctx, row.id, { expiresIn: b.expiresIn, createdById: req.user!.id, frozen, now });
    await audit(ctx, req, 'share', 'notebook', row.id, { title: row.title, expiresIn: b.expiresIn, frozen: b.frozen, shareId: share.id });
    return share;
  });

  app.delete('/notebooks/:id/shares/:sid', responder, async (req) => {
    const p = parse(z.object({ id: zId, sid: zId }), req.params);
    await revokeShare(ctx, p.id, p.sid);
    await audit(ctx, req, 'unshare', 'notebook', p.id, { shareId: p.sid });
    return { ok: true };
  });

  // ------------------------------------------------------------ export

  app.get('/notebooks/:id/export', viewer, async (req, reply) => {
    const row = await loadRow(ctx, pid(req));
    const q = parse(exportQuery, req.query);
    const nb = await serializeNotebook(ctx, row, viewerOf(req));
    const name = fileSlug(row.title);
    if (q.format === 'json') {
      const out: NotebookExport = { opsvorn: 'notebook', version: 1, exportedAt: new Date().toISOString(), notebook: { ...contentOf(row), description: row.description } };
      return reply.header('content-disposition', `attachment; filename="${name}.json"`).send(out);
    }
    const values = parseValues(q.values);
    const now = Date.now();
    const results = await resolveCells(ctx, cellsToResolve(nb.cells), { time: nb.time, variables: nb.variables, values }, { viewer: viewerOf(req), now, width: 800 });
    const zone = req.user!.timezone && IANAZone.isValidZone(req.user!.timezone) ? req.user!.timezone : 'UTC';
    const text = notebookMarkdown(nb, results, { zone, now, baseUrl: ctx.config.baseUrl, values });
    return reply.type('text/markdown; charset=utf-8').header('content-disposition', `attachment; filename="${name}.md"`).send(text);
  });

  // ------------------------------------------------------------ scheduled report

  app.get('/notebooks/:id/report', viewer, async (req) => {
    const id = pid(req);
    await loadRow(ctx, id);
    return { report: await loadReport(ctx, id) };
  });

  app.put('/notebooks/:id/report', responder, async (req) => {
    const id = pid(req);
    const row = await loadRow(ctx, id);
    const b = parse(reportSchema, req.body);
    const report = await saveReport(ctx, id, b, req.user!.id);
    await audit(ctx, req, 'report', 'notebook', id, { title: row.title, enabled: b.enabled, weekday: b.weekday, hour: b.hour });
    return { report };
  });

  app.delete('/notebooks/:id/report', responder, async (req) => {
    const id = pid(req);
    await loadRow(ctx, id);
    await deleteReport(ctx, id);
    return { ok: true };
  });

  app.post('/notebooks/:id/report/send', responder, async (req) => {
    const id = pid(req);
    const row = await loadRow(ctx, id);
    const out = await sendReport(ctx, id, { manual: true });
    await audit(ctx, req, 'report_sent', 'notebook', id, { title: row.title, emailed: out.emailed, error: out.error });
    return out;
  });
};

export const notebookRootRoutes: Routes = (app, { ctx }) => {
  /** The read-only page a share link opens: no login, no scripts, data as anonymous readers may see it. */
  app.get('/shared/notebooks/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'none'; img-src https: data: 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
      .header('x-frame-options', 'DENY')
      .header('x-robots-tag', 'noindex, nofollow');
    const share = await verifyShare(ctx, token);
    if (!share) {
      return reply
        .code(404)
        .header('cache-control', 'no-store')
        .send(messagePage('This link is no longer available', 'It has expired, was revoked, or the notebook was deleted. Ask whoever shared it for a new link.'));
    }
    const [row] = await ctx.db.select().from(notebooks).where(eq(notebooks.id, share.notebookId));
    if (!row) return reply.code(404).header('cache-control', 'no-store').send(messagePage('This link is no longer available', 'The notebook was deleted.'));
    const nb = await serializeNotebook(ctx, row, null);
    const zone = await pageZone(ctx, row, (req.query as { tz?: unknown }).tz);
    const now = Date.now();
    const expires = DateTime.fromJSDate(share.expiresAt, { zone }).toFormat('LLL d, yyyy');
    try {
      let html: string;
      if (share.frozen) {
        const frozenAt = share.createdAt.toISOString();
        html = notebookHtml({ ...share.frozen, owner: nb.owner, updatedAt: null, links: nb.links }, new Map(), {
          theme: DARK_THEME,
          zone,
          now,
          baseUrl: ctx.config.baseUrl,
          frozenAt,
          banner: `Read-only snapshot · data as of ${DateTime.fromJSDate(share.createdAt, { zone }).toFormat('LLL d, HH:mm ZZZZ')} · link expires ${expires}`,
        });
      } else {
        const results = await resolveCells(ctx, cellsToResolve(nb.cells), { time: nb.time, variables: nb.variables }, { viewer: null, now, width: 900 });
        html = notebookHtml(nb, results, { theme: DARK_THEME, zone, now, baseUrl: ctx.config.baseUrl, banner: `Read-only live view · link expires ${expires}` });
      }
      void countShareView(ctx, share.shareId).catch((err) => ctx.log.warn(`notebook share view count: ${errorMessage(err)}`));
      return reply.header('cache-control', 'private, max-age=30').send(html);
    } catch (err) {
      ctx.log.warn(`shared notebook ${share.notebookId} failed to render: ${errorMessage(err)}`);
      return reply.code(500).header('cache-control', 'no-store').send(messagePage('Something went wrong', 'The notebook could not be shown. Try again in a minute.'));
    }
  });
};
