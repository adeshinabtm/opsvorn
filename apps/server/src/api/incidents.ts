// Incident management API: declaring and running incidents (status updates, timeline, tasks,
// responders, linked alerts and monitors), postmortems, analytics and settings. It also keeps serving
// the original status-page incident API (same paths and payloads).

import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { telemetryServicesFor } from '../assistant/targets';
import { requireRole } from '../auth';
import { incidentResponders, incidents } from '../db/schema';
import { addNote, createTask, deleteNote, deleteTask, editNote, listTasks, listTasksAcross, starEntry, updateTask } from '../engine/incident-activity';
import { emitIncident, incidentWorkIdle, keyOf, loadRoles, loadRules, saveCustomRoles, saveRules, type IncidentActor, type IncidentRow } from '../engine/incident-core';
import { assertChannels, assertPolicies, pagePolicy, pageUser, release, releaseAll, repage } from '../engine/incident-paging';
import { generatePostmortem, getPostmortem, incidentAnalytics, postmortemMarkdown, savePostmortem } from '../engine/incident-reports';
import {
  INCIDENT_SORTS,
  assertServices,
  assertUsers,
  backfillIncidents,
  countIncidents,
  declareIncident,
  linkAlert,
  linkMonitor,
  listIncidents,
  listResponders,
  loadTimeline,
  loadVisible,
  postStatusUpdate,
  serializeDetail,
  serializeList,
  startIncidentSync,
  touchIncident,
  unlinkAlert,
  unlinkMonitor,
  updateIncident,
  type IncidentFilters,
  type Viewer,
} from '../engine/incidents';
import { badRequest, errorMessage, notFound } from '../lib/util';
import { changesAround, envOf } from '../telemetry/insights/around';
import {
  BUILTIN_ROLES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATES,
  LINK_KINDS,
  POSTMORTEM_STATUSES,
  TIMELINE_GROUPS,
  TIMELINE_TYPES,
  normalizeTag,
  roleKeyFromName,
  type IncidentRoleDef,
  type IncidentRule,
  type IncidentSettings,
  type TimelineType,
} from '../shared/incidents';
import { audit, clampInt, parse, zId, type Routes } from './helpers';

const zSeverity = z.enum(INCIDENT_SEVERITIES);
const zState = z.enum(INCIDENT_STATES);
const zStatus = z.enum(['investigating', 'identified', 'monitoring', 'resolved']);
const zImpact = z.enum(['none', 'minor', 'major', 'critical']);
const zAlertId = z.number().int().positive();

/** ISO timestamp or epoch milliseconds. */
const zDate = z.union([z.string().trim().min(1), z.number()]).transform((v, c) => {
  const d = new Date(typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v);
  if (Number.isNaN(d.getTime())) {
    c.addIssue({ code: 'custom', message: 'Expected an ISO timestamp' });
    return z.NEVER;
  }
  return d;
});

const zTags = z
  .array(z.string().max(100))
  .max(50)
  .transform((tags, c) => {
    const out: string[] = [];
    for (const raw of tags) {
      const t = normalizeTag(raw);
      if (!t) {
        c.addIssue({ code: 'custom', message: `Invalid tag "${raw}" (use key:value, lowercase letters, digits, - _ . /)` });
        return z.NEVER;
      }
      if (!out.includes(t)) out.push(t);
    }
    return out;
  });

/** Tag patterns for rules: `key:value`, `key` or `key:*`. */
const zTagPatterns = z
  .array(z.string().max(100))
  .max(20)
  .transform((tags, c) => {
    const out: string[] = [];
    for (const raw of tags) {
      const wildcard = raw.trim().endsWith(':*');
      const t = normalizeTag(wildcard ? raw.trim().slice(0, -2) : raw);
      if (!t || (wildcard && t.includes(':'))) {
        c.addIssue({ code: 'custom', message: `Invalid tag pattern "${raw}"` });
        return z.NEVER;
      }
      const p = wildcard ? `${t}:*` : t;
      if (!out.includes(p)) out.push(p);
    }
    return out;
  });

const zUrl = z
  .string()
  .trim()
  .max(2000)
  .regex(/^(https?:\/\/\S+|\/\S*)$/i, 'Links must be http(s) URLs or paths in Opsvorn (starting with /)');

const zMarkdown = (max: number) => z.string().max(max);

const declareSchema = z.object({
  /** Optional when declaring from an alert or monitor (their summary/state is used). */
  title: z.string().trim().max(300).optional(),
  severity: zSeverity.optional(),
  state: zState.optional(),
  status: zStatus.optional(),
  summary: zMarkdown(50_000).optional(),
  customerImpact: z.boolean().optional(),
  impactScope: z.string().max(5000).optional(),
  impactStartedAt: zDate.nullable().optional(),
  serviceIds: z.array(zId).max(50).optional(),
  tags: zTags.optional(),
  commanderId: zId.nullable().optional(),
  roles: z.record(z.string().max(40), zId).optional(),
  detectedAt: zDate.nullable().optional(),
  private: z.boolean().optional(),
  statusPageId: zId.nullable().optional(),
  publicTitle: z.string().trim().max(300).nullable().optional(),
  impact: zImpact.optional(),
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  message: z.string().trim().max(10_000).nullable().optional(),
  /** Declare from an alert or a monitor: links it and prefills the title, severity and services. */
  fromAlertId: zAlertId.optional(),
  fromMonitorId: zId.optional(),
  /** Original API: the alert the incident is declared from. */
  alertId: zAlertId.nullable().optional(),
  alertIds: z.array(zAlertId).max(100).optional(),
  monitorIds: z.array(zId).max(100).optional(),
  page: z
    .object({
      policyIds: z.array(zId).max(10).optional(),
      userIds: z.array(zId).max(25).optional(),
      message: z.string().trim().max(5000).optional(),
    })
    .optional(),
  notifyChannelIds: z.array(zId).max(20).optional(),
});

const updateSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  publicTitle: z.string().trim().max(300).nullable().optional(),
  severity: zSeverity.optional(),
  state: zState.optional(),
  summary: zMarkdown(50_000).optional(),
  rootCause: zMarkdown(50_000).optional(),
  customerImpact: z.boolean().optional(),
  impactScope: z.string().max(5000).optional(),
  impactStartedAt: zDate.nullable().optional(),
  impactEndedAt: zDate.nullable().optional(),
  serviceIds: z.array(zId).max(50).optional(),
  tags: zTags.optional(),
  commanderId: zId.nullable().optional(),
  roles: z.record(z.string().max(40), zId.nullable()).optional(),
  detectedAt: zDate.nullable().optional(),
  private: z.boolean().optional(),
  statusPageId: zId.nullable().optional(),
  impact: zImpact.optional(),
  componentIds: z.array(z.string().max(64)).max(100).optional(),
  publicMessage: z.string().trim().max(10_000).nullable().optional(),
});

const statusUpdateSchema = z.object({ status: zStatus, message: z.string().trim().min(1).max(10_000) });

const noteSchema = z.preprocess(
  (v) => (v && typeof v === 'object' && !('type' in v) ? { ...v, type: 'note' } : v),
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('note'), body: z.string().trim().min(1, 'Write something first').max(20_000), at: zDate.optional(), starred: z.boolean().optional() }),
    z.object({
      type: z.literal('link'),
      url: zUrl,
      title: z.string().trim().max(300).optional(),
      kind: z.enum(LINK_KINDS).optional(),
      body: z.string().trim().max(2000).optional(),
      at: zDate.optional(),
      starred: z.boolean().optional(),
    }),
  ]),
);

const noteEditSchema = z.object({
  body: z.string().trim().min(1).max(20_000).optional(),
  at: zDate.optional(),
  url: zUrl.optional(),
  title: z.string().trim().max(300).optional(),
  kind: z.enum(LINK_KINDS).optional(),
});

const taskSchema = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().max(10_000).optional(),
  followUp: z.boolean().optional(),
  assigneeId: zId.nullable().optional(),
  dueAt: zDate.nullable().optional(),
  done: z.boolean().optional(),
});

const pageSchema = z
  .object({
    policyIds: z.array(zId).max(10).default([]),
    userIds: z.array(zId).max(25).default([]),
    message: z.string().trim().max(5000).optional(),
  })
  .refine((b) => b.policyIds.length + b.userIds.length > 0, 'Choose at least one escalation policy or person to page');

const roleSchema = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[a-z0-9_]{1,40}$/, 'Role keys use lowercase letters, digits and underscores')
    .optional(),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).default(''),
});

const matchSchema = z.object({
  severities: z.array(zSeverity).max(INCIDENT_SEVERITIES.length).optional(),
  serviceIds: z.array(zId).max(50).optional(),
  tags: zTagPatterns.optional(),
  includePrivate: z.boolean().optional(),
});
const actionsSchema = z.object({
  channelIds: z.array(zId).max(20).optional(),
  pagePolicyIds: z.array(zId).max(10).optional(),
  notifyStateChanges: z.boolean().optional(),
});
const ruleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().optional(),
  match: matchSchema.optional(),
  actions: actionsSchema.optional(),
});
const rulePatchSchema = ruleSchema.partial();

const MAX_RULES = 50;
const MAX_CUSTOM_ROLES = 20;

const listOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [])
    .map((s) => String(s).trim())
    .filter(Boolean);

function oneOf<T extends string>(values: readonly T[], raw: string[], what: string): T[] {
  const bad = raw.find((v) => !values.includes(v as T));
  if (bad) throw badRequest(`Unknown ${what} "${bad}"`);
  return raw as T[];
}

const boolParam = (v: unknown): boolean | undefined => (v === undefined || v === '' ? undefined : v === 'true' || v === '1');

export const incidentRoutes: Routes = async (app, { ctx }) => {
  const viewerOnly = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  try {
    const n = await backfillIncidents(ctx);
    if (n) ctx.log.info(`incidents: brought ${n} existing incident(s) up to date`);
  } catch (err) {
    ctx.log.warn(`incidents: backfill failed: ${errorMessage(err)}`);
  }
  const stopSync = startIncidentSync(ctx);
  app.addHook('onClose', async () => {
    stopSync();
    await incidentWorkIdle(ctx);
  });

  const viewerOf = (req: FastifyRequest): Viewer => ({ id: req.user!.id, role: req.user!.role });
  const actorOf = (req: FastifyRequest): IncidentActor => ({
    userId: req.user!.id,
    name: req.user!.name,
    via: req.user!.via === 'api_key' ? 'api' : 'web',
  });
  const ref = (req: FastifyRequest) => String((req.params as { id: string }).id);
  const sub = (req: FastifyRequest, key: string) => parse(zId, (req.params as Record<string, string>)[key]);
  const load = (req: FastifyRequest) => loadVisible(ctx, ref(req), viewerOf(req));
  const label = (row: IncidentRow) => `${keyOf(row)}: ${row.title}`;
  const record = (req: FastifyRequest, action: string, row: IncidentRow, meta: Record<string, unknown> = {}) =>
    audit(ctx, req, action, 'incident', row.id, { title: label(row), ...meta });
  const detail = (row: IncidentRow) => serializeDetail(ctx, row);
  const reload = async (row: IncidentRow) => {
    const [fresh] = await ctx.db.select().from(incidents).where(eq(incidents.id, row.id));
    if (!fresh) throw notFound('Incident');
    return fresh;
  };

  const filtersOf = (req: FastifyRequest): IncidentFilters => {
    const q = req.query as Record<string, unknown>;
    const str = (k: string) => (typeof q[k] === 'string' && q[k] ? (q[k] as string) : undefined);
    const f: IncidentFilters = {
      states: oneOf(INCIDENT_STATES, listOf(q.state ?? q.states), 'state'),
      severities: oneOf(INCIDENT_SEVERITIES, listOf(q.severity ?? q.severities), 'severity'),
    };
    if (str('serviceId')) f.serviceId = parse(zId, str('serviceId'));
    const commander = str('commanderId');
    if (commander) f.commanderId = commander === 'me' ? req.user!.id : parse(zId, commander);
    if (str('q')) f.q = str('q')!.slice(0, 200);
    if (str('from')) f.from = parse(zDate, str('from'));
    if (str('to')) f.to = parse(zDate, str('to'));
    if (str('statusPageId')) f.statusPageId = parse(zId, str('statusPageId'));
    if (str('alertId')) f.alertId = parse(z.coerce.number().int().positive(), str('alertId'));
    if (str('monitorId')) f.monitorId = parse(zId, str('monitorId'));
    if (str('tag')) f.tag = str('tag')!.slice(0, 100);
    const impact = boolParam(q.customerImpact);
    if (impact !== undefined) f.customerImpact = impact;
    const status = str('status');
    if (status === 'open' || status === 'resolved') f.status = status;
    return f;
  };

  // ------------------------------------------------------------ list, counts, analytics, settings

  app.get('/incidents', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const sort = q.sort ? oneOf(INCIDENT_SORTS, [q.sort], 'sort')[0] : undefined;
    const rows = await listIncidents(ctx, viewerOf(req), filtersOf(req), {
      sort,
      limit: clampInt(q.limit, 50, 1, 500),
      offset: clampInt(q.offset, 0, 0, 1_000_000),
    });
    return serializeList(ctx, rows);
  });

  app.get('/incidents/counts', viewerOnly, async (req) => countIncidents(ctx, viewerOf(req), filtersOf(req)));

  app.get('/incidents/analytics', viewerOnly, async (req) => {
    const q = req.query as Record<string, unknown>;
    const now = new Date();
    const to = typeof q.to === 'string' && q.to ? parse(zDate, q.to) : now;
    const from = typeof q.from === 'string' && q.from ? parse(zDate, q.from) : new Date(to.getTime() - 90 * 86_400_000);
    if (from >= to) throw badRequest('"from" must be before "to"');
    if (to.getTime() - from.getTime() > 731 * 86_400_000) throw badRequest('The range cannot exceed two years');
    const serviceId = typeof q.serviceId === 'string' && q.serviceId ? parse(zId, q.serviceId) : undefined;
    const severities = oneOf(INCIDENT_SEVERITIES, listOf(q.severity ?? q.severities), 'severity');
    return incidentAnalytics(ctx, viewerOf(req), { from, to, serviceId, severities }, now);
  });

  app.get('/incidents/follow-ups', viewerOnly, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const status = q.status === 'done' || q.status === 'all' ? q.status : 'open';
    const assignee = q.assigneeId === 'me' ? req.user!.id : q.assigneeId ? parse(zId, q.assigneeId) : undefined;
    return listTasksAcross(ctx, viewerOf(req), {
      status,
      assigneeId: assignee,
      followUpsOnly: q.all !== '1' && q.all !== 'true',
      limit: clampInt(q.limit, 200, 1, 500),
    });
  });

  const settings = async (): Promise<IncidentSettings> => ({ roles: await loadRoles(ctx.db), rules: await loadRules(ctx.db) });

  app.get('/incidents/settings', viewerOnly, async () => settings());

  app.put('/incidents/settings/roles', admin, async (req) => {
    const body = parse(z.object({ roles: z.array(roleSchema).max(MAX_CUSTOM_ROLES) }), req.body);
    const reserved = new Set(['commander', ...BUILTIN_ROLES.map((r) => r.key)]);
    const roles: IncidentRoleDef[] = [];
    for (const r of body.roles) {
      const key = r.key ?? roleKeyFromName(r.name);
      if (!key) throw badRequest(`Role "${r.name}" needs a name with letters or digits`);
      if (reserved.has(key)) throw badRequest(`"${r.name}" is a built-in role`);
      if (roles.some((x) => x.key === key)) throw badRequest(`Duplicate role "${r.name}"`);
      roles.push({ key, name: r.name, description: r.description, builtin: false });
    }
    await ctx.mutex.run('incident-settings', () => saveCustomRoles(ctx.db, roles));
    await audit(ctx, req, 'update', 'settings', 'incident_roles', { name: 'Incident roles', roles: roles.map((r) => r.name) });
    return settings();
  });

  const checkRule = async (rule: IncidentRule) => {
    if (!rule.actions.channelIds.length && !rule.actions.pagePolicyIds.length) {
      throw badRequest('A rule needs at least one channel to notify or escalation policy to page');
    }
    await assertChannels(ctx, rule.actions.channelIds);
    await assertPolicies(ctx, rule.actions.pagePolicyIds);
    await assertServices(ctx, rule.match.serviceIds);
  };

  app.post('/incidents/settings/rules', admin, async (req) => {
    const body = parse(ruleSchema, req.body);
    const rule: IncidentRule = {
      id: crypto.randomUUID(),
      name: body.name,
      enabled: body.enabled ?? true,
      match: {
        severities: body.match?.severities ?? [],
        serviceIds: [...new Set(body.match?.serviceIds ?? [])],
        tags: body.match?.tags ?? [],
        includePrivate: body.match?.includePrivate ?? false,
      },
      actions: {
        channelIds: [...new Set(body.actions?.channelIds ?? [])],
        pagePolicyIds: [...new Set(body.actions?.pagePolicyIds ?? [])],
        notifyStateChanges: body.actions?.notifyStateChanges ?? true,
      },
    };
    await checkRule(rule);
    await ctx.mutex.run('incident-settings', async () => {
      const rules = await loadRules(ctx.db);
      if (rules.length >= MAX_RULES) throw badRequest(`At most ${MAX_RULES} incident rules`);
      await saveRules(ctx.db, [...rules, rule]);
    });
    await audit(ctx, req, 'create', 'settings', 'incident_rules', { name: `Incident rule "${rule.name}"`, ruleId: rule.id });
    return rule;
  });

  app.patch('/incidents/settings/rules/:ruleId', admin, async (req) => {
    const ruleId = sub(req, 'ruleId');
    const body = parse(rulePatchSchema, req.body);
    const rule = await ctx.mutex.run('incident-settings', async () => {
      const rules = await loadRules(ctx.db);
      const cur = rules.find((r) => r.id === ruleId);
      if (!cur) throw notFound('Incident rule');
      const next: IncidentRule = {
        ...cur,
        name: body.name ?? cur.name,
        enabled: body.enabled ?? cur.enabled,
        match: {
          severities: body.match?.severities ?? cur.match.severities,
          serviceIds: body.match?.serviceIds ? [...new Set(body.match.serviceIds)] : cur.match.serviceIds,
          tags: body.match?.tags ?? cur.match.tags,
          includePrivate: body.match?.includePrivate ?? cur.match.includePrivate,
        },
        actions: {
          channelIds: body.actions?.channelIds ? [...new Set(body.actions.channelIds)] : cur.actions.channelIds,
          pagePolicyIds: body.actions?.pagePolicyIds ? [...new Set(body.actions.pagePolicyIds)] : cur.actions.pagePolicyIds,
          notifyStateChanges: body.actions?.notifyStateChanges ?? cur.actions.notifyStateChanges,
        },
      };
      await checkRule(next);
      await saveRules(
        ctx.db,
        rules.map((r) => (r.id === ruleId ? next : r)),
      );
      return next;
    });
    await audit(ctx, req, 'update', 'settings', 'incident_rules', { name: `Incident rule "${rule.name}"`, ruleId });
    return rule;
  });

  app.delete('/incidents/settings/rules/:ruleId', admin, async (req) => {
    const ruleId = sub(req, 'ruleId');
    const removed = await ctx.mutex.run('incident-settings', async () => {
      const rules = await loadRules(ctx.db);
      const cur = rules.find((r) => r.id === ruleId);
      if (!cur) throw notFound('Incident rule');
      await saveRules(
        ctx.db,
        rules.filter((r) => r.id !== ruleId),
      );
      return cur;
    });
    await audit(ctx, req, 'delete', 'settings', 'incident_rules', { name: `Incident rule "${removed.name}"`, ruleId });
    return { ok: true };
  });

  // ------------------------------------------------------------ incidents

  app.post('/incidents', responder, async (req) => {
    const { fromAlertId, fromMonitorId, alertId, ...body } = parse(declareSchema, req.body);
    const alertIds = [...new Set([...(fromAlertId ? [fromAlertId] : []), ...(alertId ? [alertId] : []), ...(body.alertIds ?? [])])];
    const monitorIds = [...new Set([...(fromMonitorId ? [fromMonitorId] : []), ...(body.monitorIds ?? [])])];
    const row = await declareIncident(ctx, { ...body, alertIds, monitorIds }, actorOf(req));
    await record(req, 'create', row, { severity: row.severity, private: row.private });
    return detail(row);
  });

  app.get('/incidents/:id', viewerOnly, async (req) => detail(await load(req)));

  app.get('/incidents/:id/changes', viewerOnly, async (req) => {
    const row = await load(req);
    const services = await telemetryServicesFor(ctx, { serviceIds: row.serviceIds, tags: row.tags, texts: [row.title, row.summary] });
    return changesAround(ctx, { start: (row.impactStartedAt ?? row.detectedAt ?? row.createdAt).getTime(), services, env: envOf({ tags: row.tags }) });
  });

  app.patch('/incidents/:id', responder, async (req) => {
    const row = await load(req);
    const body = parse(updateSchema, req.body);
    const { row: next, changed } = await updateIncident(ctx, row, body, actorOf(req));
    if (changed.length) await record(req, 'update', next, { fields: changed });
    return detail(next);
  });

  app.delete('/incidents/:id', admin, async (req) => {
    const row = await load(req);
    // Close open pages first so nobody keeps getting paged for an incident that no longer exists.
    await releaseAll(ctx, row.id, actorOf(req));
    await ctx.db.delete(incidents).where(eq(incidents.id, row.id));
    await record(req, 'delete', row);
    emitIncident(ctx, row);
    return { ok: true };
  });

  app.post('/incidents/:id/updates', responder, async (req) => {
    const row = await load(req);
    const body = parse(statusUpdateSchema, req.body);
    const next = await postStatusUpdate(ctx, row, body, actorOf(req));
    await record(req, 'status_update', next, { status: body.status });
    return detail(next);
  });

  // ------------------------------------------------------------ timeline

  app.get('/incidents/:id/timeline', viewerOnly, async (req) => {
    const row = await load(req);
    const q = req.query as Record<string, unknown>;
    const types = new Set<TimelineType>(oneOf(TIMELINE_TYPES, listOf(q.types ?? q.type), 'timeline entry type'));
    for (const g of oneOf(Object.keys(TIMELINE_GROUPS) as Array<keyof typeof TIMELINE_GROUPS>, listOf(q.group ?? q.groups), 'timeline group')) {
      for (const t of TIMELINE_GROUPS[g]) types.add(t);
    }
    return loadTimeline(ctx, row.id, [...types], boolParam(q.starred) ?? false);
  });

  app.post('/incidents/:id/timeline', responder, async (req) => {
    const row = await load(req);
    const body = parse(noteSchema, req.body);
    const entry = await addNote(ctx, row, body, actorOf(req));
    await record(req, body.type === 'link' ? 'pin_link' : 'add_note', row, { entryId: entry.id });
    return entry;
  });

  app.patch('/incidents/:id/timeline/:entryId', responder, async (req) => {
    const row = await load(req);
    const body = parse(noteEditSchema, req.body);
    const entry = await editNote(ctx, row, sub(req, 'entryId'), body, viewerOf(req));
    await record(req, 'edit_note', row, { entryId: entry.id });
    return entry;
  });

  app.delete('/incidents/:id/timeline/:entryId', responder, async (req) => {
    const row = await load(req);
    const entryId = sub(req, 'entryId');
    await deleteNote(ctx, row, entryId, viewerOf(req));
    await record(req, 'delete_note', row, { entryId });
    return { ok: true };
  });

  app.post('/incidents/:id/timeline/:entryId/star', responder, async (req) => {
    const row = await load(req);
    const body = parse(z.object({ starred: z.boolean().default(true) }), req.body);
    const entry = await starEntry(ctx, row, sub(req, 'entryId'), body.starred);
    await record(req, body.starred ? 'star' : 'unstar', row, { entryId: entry.id });
    return entry;
  });

  // ------------------------------------------------------------ tasks

  app.get('/incidents/:id/tasks', viewerOnly, async (req) => listTasks(ctx, await load(req)));

  app.post('/incidents/:id/tasks', responder, async (req) => {
    const row = await load(req);
    const body = parse(taskSchema, req.body);
    const task = await createTask(ctx, row, body, actorOf(req));
    await record(req, 'create_task', row, { taskId: task.id, task: task.title });
    return task;
  });

  app.patch('/incidents/:id/tasks/:taskId', responder, async (req) => {
    const row = await load(req);
    const body = parse(taskSchema.partial(), req.body);
    const task = await updateTask(ctx, row, sub(req, 'taskId'), body, actorOf(req));
    await record(req, 'update_task', row, { taskId: task.id, task: task.title, fields: Object.keys(body) });
    return task;
  });

  app.delete('/incidents/:id/tasks/:taskId', responder, async (req) => {
    const row = await load(req);
    const taskId = sub(req, 'taskId');
    await deleteTask(ctx, row, taskId, actorOf(req));
    await record(req, 'delete_task', row, { taskId });
    return { ok: true };
  });

  // ------------------------------------------------------------ responders

  app.get('/incidents/:id/responders', viewerOnly, async (req) => listResponders(ctx, (await load(req)).id));

  const assertOpen = (row: IncidentRow) => {
    if (row.resolvedAt || row.state === 'resolved') throw badRequest('This incident is resolved; reopen it before paging anyone');
  };

  app.post('/incidents/:id/responders', responder, async (req) => {
    const row = await load(req);
    assertOpen(row);
    const body = parse(pageSchema, req.body);
    await assertPolicies(ctx, body.policyIds);
    await assertUsers(ctx, body.userIds);
    const actor = actorOf(req);
    const message = body.message || row.summary;
    let paged = 0;
    let alreadyPaged = 0;
    for (const policyId of [...new Set(body.policyIds)]) {
      const r = await pagePolicy(ctx, row, policyId, message, actor);
      if (r.created) paged += 1;
      else alreadyPaged += 1;
    }
    for (const userId of [...new Set(body.userIds)]) {
      const r = await pageUser(ctx, row, userId, message, actor);
      if (r.created) paged += 1;
      else alreadyPaged += 1;
    }
    await touchIncident(ctx, row.id);
    await record(req, 'page', row, { policyIds: body.policyIds, userIds: body.userIds });
    return { paged, alreadyPaged, responders: await listResponders(ctx, row.id) };
  });

  const loadResponder = async (row: IncidentRow, req: FastifyRequest) => {
    const [r] = await ctx.db
      .select()
      .from(incidentResponders)
      .where(and(eq(incidentResponders.id, sub(req, 'rid')), eq(incidentResponders.incidentId, row.id)));
    if (!r) throw notFound('Responder');
    return r;
  };

  app.post('/incidents/:id/responders/:rid/repage', responder, async (req) => {
    const row = await load(req);
    assertOpen(row);
    const r = await loadResponder(row, req);
    await repage(ctx, row, r, actorOf(req));
    await touchIncident(ctx, row.id);
    await record(req, 'repage', row, { responderId: r.id });
    return listResponders(ctx, row.id);
  });

  app.post('/incidents/:id/responders/:rid/release', responder, async (req) => {
    const row = await load(req);
    const r = await loadResponder(row, req);
    await release(ctx, r, actorOf(req));
    await touchIncident(ctx, row.id);
    await record(req, 'release', row, { responderId: r.id });
    return listResponders(ctx, row.id);
  });

  // ------------------------------------------------------------ linked alerts and monitors

  app.post('/incidents/:id/alerts', responder, async (req) => {
    const row = await load(req);
    const { alertId } = parse(z.object({ alertId: z.coerce.number().int().positive() }), req.body);
    if (await linkAlert(ctx, row, alertId, actorOf(req))) await record(req, 'link_alert', row, { alertId });
    return detail(await reload(row));
  });

  app.delete('/incidents/:id/alerts/:alertId', responder, async (req) => {
    const row = await load(req);
    const alertId = parse(z.coerce.number().int().positive(), (req.params as { alertId: string }).alertId);
    if (!(await unlinkAlert(ctx, row, alertId, actorOf(req)))) throw notFound('Linked alert');
    await record(req, 'unlink_alert', row, { alertId });
    return detail(await reload(row));
  });

  app.post('/incidents/:id/monitors', responder, async (req) => {
    const row = await load(req);
    const { monitorId } = parse(z.object({ monitorId: zId }), req.body);
    if (await linkMonitor(ctx, row, monitorId, actorOf(req))) await record(req, 'link_monitor', row, { monitorId });
    return detail(await reload(row));
  });

  app.delete('/incidents/:id/monitors/:monitorId', responder, async (req) => {
    const row = await load(req);
    const monitorId = sub(req, 'monitorId');
    if (!(await unlinkMonitor(ctx, row, monitorId, actorOf(req)))) throw notFound('Linked monitor');
    await record(req, 'unlink_monitor', row, { monitorId });
    return detail(await reload(row));
  });

  // ------------------------------------------------------------ postmortem

  app.get('/incidents/:id/postmortem', viewerOnly, async (req) => getPostmortem(ctx, await load(req)));

  app.post('/incidents/:id/postmortem/generate', responder, async (req) => {
    const row = await load(req);
    const body = parse(z.object({ overwrite: z.boolean().default(false) }), req.body);
    const pm = await generatePostmortem(ctx, row, actorOf(req), body.overwrite);
    await record(req, 'generate_postmortem', row, { overwrite: body.overwrite });
    return pm;
  });

  app.put('/incidents/:id/postmortem', responder, async (req) => {
    const row = await load(req);
    const body = parse(z.object({ content: z.string().max(200_000).optional(), status: z.enum(POSTMORTEM_STATUSES).optional() }), req.body);
    const pm = await savePostmortem(ctx, row, body, actorOf(req));
    await record(req, 'update_postmortem', row, { status: pm.status, ...(body.content !== undefined ? { content: true } : {}) });
    return pm;
  });

  app.get('/incidents/:id/postmortem/export', viewerOnly, async (req, reply) => {
    const row = await load(req);
    const md = await postmortemMarkdown(ctx, row);
    reply
      .header('content-type', 'text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="${keyOf(row)}-postmortem.md"`)
      .header('cache-control', 'no-store');
    return md;
  });
};
