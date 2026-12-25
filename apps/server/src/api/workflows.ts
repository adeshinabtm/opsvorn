// Workflow automation API: workflows (versioned), runs, approvals, connections, templates and the
// public webhook trigger.
import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, RateLimiter, requireRole } from '../auth';
import { apmServices, channels, incidents, monitors, schedules, serviceDefinitions, services, users, workflowApprovals, workflowConnections, workflowEvents, workflowRuns, workflowSteps, workflowVersions, workflows } from '../db/schema';
import { loadVisible, visibilityCond, type Viewer } from '../engine/incidents';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../lib/util';
import {
  allSteps,
  CONNECTION_KINDS,
  coerceInputs,
  emptyDefinition,
  hasErrors,
  RUN_STATUSES,
  validateWorkflow,
  WORKFLOW_TRIGGER_TYPES,
  type ConnectionKind,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowEventRecord,
  type WorkflowOptions,
  type WorkflowSaveResult,
  type WorkflowVersionInfo,
} from '../shared/workflows';
import { testConnection } from '../workflows/actions';
import { ConnectionError, connectionUsage, loadConnection, mergeSecrets, missingFields, normalizeConfig, openSecrets, presentConnection, sealSecrets, type ConnectionRow } from '../workflows/connections';
import { cancelRun, createRun, decideApproval, kick, rerunRun, runUrl, userNames, type Decider, type RunRow, type WorkflowRow } from '../workflows/engine';
import { presentApprovals, presentRunDetail, presentRuns, presentWorkflow, presentWorkflows, triggerLabel, webhookUrl, workflowNames } from '../workflows/present';
import { startWorkflows, stopWorkflows } from '../workflows/runtime';
import { invalidateTriggers, setWorkflowEngine, wfState } from '../workflows/state';
import { buildTemplate, listTemplates, type TemplateEnv } from '../workflows/templates';
import { alertPayload, incidentPayload, refreshSchedule, startWebhookRun, verifySignature, WEBHOOK_SIGNATURE_HEADERS, webhookPayload } from '../workflows/triggers';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

const MAX_DEFINITION_BYTES = 256 * 1024;
const WEBHOOK_BODY_LIMIT = 1024 * 1024;

const zDefinition = z.record(z.string(), z.unknown());
const zMeta = {
  name: z.string().trim().min(1, 'Name is required').max(120),
  description: z.string().max(4000).optional(),
  team: z.string().trim().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  enabled: z.boolean().optional(),
  runbook: z.boolean().optional(),
};
const createSchema = z.object({ ...zMeta, definition: zDefinition.optional(), triggerType: z.enum(WORKFLOW_TRIGGER_TYPES).optional(), note: z.string().max(500).optional() });
const saveSchema = z.object({ ...zMeta, definition: zDefinition, baseVersion: z.number().int().positive().optional(), note: z.string().max(500).optional() });
const patchSchema = z.object({ ...zMeta, name: zMeta.name.optional() });
const runSchema = z.object({
  inputs: z.record(z.string(), z.unknown()).optional(),
  alertId: z.coerce.number().int().positive().optional(),
  incidentId: z.string().trim().min(1).max(100).optional(),
});
const rerunSchema = z.object({ fromStep: z.string().trim().max(60).nullable().optional(), latest: z.boolean().optional() });
const decideSchema = z.object({ decision: z.enum(['approve', 'reject']), comment: z.string().max(2000).optional() });
const connectionSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  kind: z.enum(CONNECTION_KINDS),
  description: z.string().max(2000).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.string().max(20_000).nullable()).optional(),
});
const connectionTestSchema = connectionSchema.extend({ name: z.string().max(100).optional(), id: zId.optional() });
const webhookSchema = z.object({ signing: z.boolean().optional() });
const versionParams = z.object({ id: zId, version: z.coerce.number().int().positive() });

const newToken = () => crypto.randomBytes(24).toString('base64url');

/** JSON with sorted keys: the database does not keep the key order of stored definitions. */
function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, (x as Record<string, unknown>)[k]]),
        )
      : x,
  );
}

/** A definition from a request: the basic shape is checked here, everything else by validateWorkflow. */
function definitionOf(raw: unknown): WorkflowDefinition {
  const def = raw as WorkflowDefinition;
  if (!def || typeof def !== 'object' || !def.trigger || typeof def.trigger !== 'object') throw badRequest('The definition needs a trigger');
  if (!WORKFLOW_TRIGGER_TYPES.includes(def.trigger.type)) throw badRequest('Unknown trigger type');
  if (!Array.isArray(def.steps)) throw badRequest('The definition needs a list of steps');
  if (Buffer.byteLength(JSON.stringify(def)) > MAX_DEFINITION_BYTES) throw badRequest(`The definition is larger than ${MAX_DEFINITION_BYTES / 1024} KB`);
  return def;
}

function invalid(reply: FastifyReply, message: string, issues: ValidationIssue[]) {
  return reply.code(400).send({ error: `${message}: ${issues.find((i) => i.level === 'error')?.message ?? 'see the problems'}`, issues });
}

const pickKeys = (o: Record<string, unknown> | null, keys: string[]) => (o ? Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) : {});

export const workflowRoutes: Routes = async (app, { ctx, engine }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  setWorkflowEngine(ctx, engine);
  startWorkflows(ctx);
  app.addHook('onClose', async () => {
    await stopWorkflows(ctx);
  });

  const viewerOf = (req: FastifyRequest): Viewer => ({ id: req.user!.id, role: req.user!.role });
  const deciderOf = (req: FastifyRequest): Decider => ({ id: req.user!.id, name: req.user!.name, role: req.user!.role });
  const byOf = (req: FastifyRequest) => ({ id: req.user!.id, name: req.user!.name });

  const load = async (id: string): Promise<WorkflowRow> => {
    const [wf] = await ctx.db.select().from(workflows).where(eq(workflows.id, id));
    if (!wf) throw notFound('Workflow');
    return wf;
  };

  const connectionKinds = async () => {
    const list = await ctx.db.select({ id: workflowConnections.id, kind: workflowConnections.kind }).from(workflowConnections);
    return new Map(list.map((c) => [c.id, c.kind as ConnectionKind]));
  };

  const check = async (req: FastifyRequest, def: WorkflowDefinition) =>
    validateWorkflow(def, { allowScripts: hasRole(req.user, 'admin'), connections: await connectionKinds() });

  // Manual runs and turning a workflow on trust stored script steps, so only admins may store them.
  const assertScriptsAllowed = (req: FastifyRequest, def: WorkflowDefinition) => {
    if (!hasRole(req.user, 'admin') && allSteps(def).some((s) => s.kind === 'script')) throw new HttpError(403, 'Only admins can add script steps');
  };

  /** Private incidents the viewer may not see, among the given ids. */
  const hiddenIncidents = async (req: FastifyRequest, ids: Array<string | null>): Promise<Set<string>> => {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    if (!unique.length || hasRole(req.user, 'admin')) return new Set();
    const priv = await ctx.db.select({ id: incidents.id }).from(incidents).where(and(inArray(incidents.id, unique), eq(incidents.private, true)));
    if (!priv.length) return new Set();
    const privIds = priv.map((p) => p.id);
    const visible = await ctx.db
      .select({ id: incidents.id })
      .from(incidents)
      .where(and(inArray(incidents.id, privIds), visibilityCond(viewerOf(req))));
    const ok = new Set(visible.map((v) => v.id));
    return new Set(privIds.filter((id) => !ok.has(id)));
  };

  const redact = <T extends { incidentId: string | null; triggerLabel: string }>(list: T[], hidden: Set<string>): T[] =>
    list.map((r) => (r.incidentId && hidden.has(r.incidentId) ? { ...r, triggerLabel: 'Private incident' } : r));

  /** Stores a new version when the definition changed; metadata changes don't create versions. */
  async function store(req: FastifyRequest, wf: WorkflowRow | null, input: z.infer<typeof saveSchema> | z.infer<typeof createSchema>, def: WorkflowDefinition, issues: ValidationIssue[]): Promise<WorkflowRow> {
    const now = new Date();
    const enabled = (input.enabled ?? wf?.enabled ?? true) && !hasErrors(issues);
    const meta = {
      name: input.name,
      description: input.description ?? wf?.description ?? '',
      team: input.team ?? wf?.team ?? '',
      tags: [...new Set(input.tags ?? wf?.tags ?? [])],
      enabled,
      runbook: input.runbook ?? wf?.runbook ?? false,
      triggerType: def.trigger.type,
      definition: def,
      updatedBy: req.user!.id,
      updatedAt: now,
    };
    const token = def.trigger.type === 'webhook' && !wf?.webhookToken ? newToken() : undefined;
    let row: WorkflowRow;
    if (!wf) {
      const [created] = await ctx.db
        .insert(workflows)
        .values({ ...meta, version: 1, webhookToken: token ?? null, createdBy: req.user!.id })
        .returning();
      row = created!;
      await ctx.db.insert(workflowVersions).values({ workflowId: row.id, version: 1, definition: def, note: input.note ?? 'Created', createdBy: req.user!.id });
    } else {
      const changed = canonicalJson(wf.definition) !== canonicalJson(def);
      const base = 'baseVersion' in input && input.baseVersion ? input.baseVersion : wf.version;
      const version = changed ? wf.version + 1 : wf.version;
      const [updated] = await ctx.db
        .update(workflows)
        .set({ ...meta, version, ...(token ? { webhookToken: token } : {}) })
        .where(and(eq(workflows.id, wf.id), eq(workflows.version, base)))
        .returning();
      if (!updated) throw conflict(`Someone saved version ${wf.version} of this workflow meanwhile; reload to see their changes`);
      row = updated;
      if (changed) await ctx.db.insert(workflowVersions).values({ workflowId: row.id, version, definition: def, note: input.note ?? '', createdBy: req.user!.id });
    }
    invalidateTriggers(ctx);
    const next = await refreshSchedule(ctx, row);
    return { ...row, nextRunAt: next };
  }

  const saved = async (row: WorkflowRow, issues: ValidationIssue[]): Promise<WorkflowSaveResult> => ({ workflow: await presentWorkflow(ctx, row), issues });

  // ---------------------------------------------------------------- workflows

  app.get('/workflows', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const conds = [];
    if (q.trigger && (WORKFLOW_TRIGGER_TYPES as readonly string[]).includes(q.trigger)) conds.push(eq(workflows.triggerType, q.trigger));
    if (q.enabled === 'true' || q.enabled === 'false') conds.push(eq(workflows.enabled, q.enabled === 'true'));
    if (q.runbook === 'true') conds.push(eq(workflows.runbook, true));
    let list = await ctx.db
      .select()
      .from(workflows)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(workflows.name));
    const text = q.q?.trim().toLowerCase();
    if (text) list = list.filter((w) => `${w.name} ${w.description} ${w.team} ${(w.tags ?? []).join(' ')}`.toLowerCase().includes(text));
    return presentWorkflows(ctx, list);
  });

  app.post('/workflows', responder, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const def = body.definition ? definitionOf(body.definition) : emptyDefinition(body.triggerType ?? 'manual');
    assertScriptsAllowed(req, def);
    const issues = await check(req, def);
    const row = await store(req, null, body, def, issues);
    await audit(ctx, req, 'workflow.create', 'workflow', row.id, { name: row.name, trigger: row.triggerType });
    return reply.code(201).send(await saved(row, issues));
  });

  app.post('/workflows/validate', viewer, async (req) => {
    const body = parse(z.object({ definition: zDefinition }), req.body);
    return { issues: await check(req, definitionOf(body.definition)) };
  });

  app.get('/workflows/options', viewer, async (): Promise<WorkflowOptions> => {
    const [ch, svc, mons, us, sch, conns, apm, defs] = await Promise.all([
      ctx.db.select({ id: channels.id, name: channels.name, type: channels.type }).from(channels).orderBy(asc(channels.name)),
      ctx.db.select({ id: services.id, name: services.name }).from(services).orderBy(asc(services.name)),
      ctx.db.select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status }).from(monitors).orderBy(asc(monitors.name)).limit(2000),
      ctx.db.select({ id: users.id, name: users.name, email: users.email, role: users.role }).from(users).orderBy(asc(users.name)),
      ctx.db.select({ id: schedules.id, name: schedules.name }).from(schedules).orderBy(asc(schedules.name)),
      ctx.db.select({ id: workflowConnections.id, name: workflowConnections.name, kind: workflowConnections.kind }).from(workflowConnections).orderBy(asc(workflowConnections.name)),
      ctx.db.selectDistinct({ s: apmServices.service }).from(apmServices).limit(500),
      ctx.db.select({ s: serviceDefinitions.service }).from(serviceDefinitions).limit(500),
    ]);
    const names = [...new Set([...apm.map((a) => a.s), ...defs.map((d) => d.s), ...svc.map((s) => s.name)])].sort((a, b) => a.localeCompare(b));
    return {
      channels: ch,
      services: svc,
      serviceNames: names,
      monitors: mons,
      users: us,
      schedules: sch,
      connections: conns.map((c) => ({ ...c, kind: c.kind as ConnectionKind })),
    };
  });

  // ---------------------------------------------------------------- templates

  app.get('/workflows/templates', viewer, async () => listTemplates());

  app.post('/workflows/templates/:key', responder, async (req, reply) => {
    const key = String((req.params as { key: string }).key);
    const body = parse(z.object({ name: zMeta.name.optional() }), req.body);
    const [first] = await ctx.db.select({ id: channels.id }).from(channels).where(eq(channels.enabled, true)).orderBy(asc(channels.createdAt)).limit(1);
    const conns = await ctx.db.select({ id: workflowConnections.id, kind: workflowConnections.kind }).from(workflowConnections).orderBy(asc(workflowConnections.createdAt));
    const env: TemplateEnv = { channelIds: first ? [first.id] : [], connections: {} };
    for (const c of conns) env.connections[c.kind as ConnectionKind] ??= c.id;
    const built = buildTemplate(key, env);
    if (!built) throw notFound('Template');
    const issues = await check(req, built.definition);
    // Automatic triggers start disabled so nothing fires before someone reviewed the workflow.
    const enabled = built.definition.trigger.type === 'manual';
    const row = await store(req, null, { name: body.name ?? built.name, description: built.description, tags: built.tags, runbook: built.runbook, enabled, note: `Created from the "${built.name}" template` }, built.definition, issues);
    await audit(ctx, req, 'workflow.create', 'workflow', row.id, { name: row.name, template: key });
    return reply.code(201).send(await saved(row, issues));
  });

  // ---------------------------------------------------------------- runs

  app.get('/workflows/runs', viewer, async (req) => {
    const q = parse(
      z.object({
        workflowId: zId.optional(),
        status: z.string().max(200).optional(),
        trigger: z.string().max(20).optional(),
        alertId: z.coerce.number().int().positive().optional(),
        incidentId: z.string().trim().max(100).optional(),
        before: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().optional(),
      }),
      req.query,
    );
    const conds = [];
    if (q.workflowId) conds.push(eq(workflowRuns.workflowId, q.workflowId));
    const statuses = (q.status ?? '').split(',').filter((s) => (RUN_STATUSES as readonly string[]).includes(s));
    if (statuses.length) conds.push(inArray(workflowRuns.status, statuses));
    if (q.trigger) conds.push(eq(workflowRuns.triggerKind, q.trigger));
    if (q.alertId) conds.push(eq(workflowRuns.alertId, q.alertId));
    if (q.incidentId) conds.push(eq(workflowRuns.incidentId, (await loadVisible(ctx, q.incidentId, viewerOf(req))).id));
    if (q.before) conds.push(lt(workflowRuns.number, q.before));
    const list = await ctx.db
      .select()
      .from(workflowRuns)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(workflowRuns.number))
      .limit(clampInt(q.limit, 50, 1, 200));
    const names = await workflowNames(
      ctx,
      list.map((r) => r.workflowId),
    );
    const hidden = await hiddenIncidents(
      req,
      list.map((r) => r.incidentId),
    );
    return redact(await presentRuns(ctx, list, names), hidden);
  });

  const loadRun = async (req: FastifyRequest, id: string): Promise<RunRow> => {
    const [run] = await ctx.db.select().from(workflowRuns).where(eq(workflowRuns.id, id));
    if (!run) throw notFound('Run');
    if ((await hiddenIncidents(req, [run.incidentId])).size) throw notFound('Run');
    return run;
  };

  app.get('/workflows/runs/:id', viewer, async (req) => {
    const run = await loadRun(req, pid(req));
    const [wf] = await ctx.db.select({ name: workflows.name }).from(workflows).where(eq(workflows.id, run.workflowId));
    const [ver] = await ctx.db
      .select({ definition: workflowVersions.definition })
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, run.workflowId), eq(workflowVersions.version, run.version)));
    const steps = await ctx.db.select().from(workflowSteps).where(eq(workflowSteps.runId, run.id)).orderBy(asc(workflowSteps.id));
    const approvalRows = await ctx.db.select().from(workflowApprovals).where(eq(workflowApprovals.runId, run.id)).orderBy(asc(workflowApprovals.createdAt));
    const [summary] = await presentRuns(ctx, [run], new Map([[run.workflowId, wf?.name ?? 'Deleted workflow']]));
    const approvals = await presentApprovals(ctx, approvalRows, deciderOf(req));
    return presentRunDetail(summary!, run, (ver?.definition as WorkflowDefinition) ?? emptyDefinition(), steps, approvals);
  });

  app.post('/workflows/runs/:id/cancel', responder, async (req) => {
    const run = await loadRun(req, pid(req));
    const done = await cancelRun(ctx, run.id, req.user!.name);
    await audit(ctx, req, 'workflow.run.cancel', 'workflow_run', run.id, { workflowId: run.workflowId, number: run.number });
    const [summary] = await presentRuns(ctx, [done], await workflowNames(ctx, [done.workflowId]));
    return summary;
  });

  app.post('/workflows/runs/:id/rerun', responder, async (req, reply) => {
    const orig = await loadRun(req, pid(req));
    const body = parse(rerunSchema, req.body);
    const [wf] = await ctx.db.select().from(workflows).where(eq(workflows.id, orig.workflowId));
    if (wf && body.latest) {
      const issues = await check(req, wf.definition as WorkflowDefinition);
      if (hasErrors(issues)) return invalid(reply, 'Fix the workflow before running it', issues);
    }
    const run = await rerunRun(ctx, orig.id, { fromStep: body.fromStep ?? null, latest: body.latest }, byOf(req));
    await audit(ctx, req, 'workflow.run.rerun', 'workflow_run', run.id, { workflowId: run.workflowId, of: orig.number, fromStep: body.fromStep ?? null });
    const [summary] = await presentRuns(ctx, [run], await workflowNames(ctx, [run.workflowId]));
    return reply.code(202).send(summary);
  });

  // ---------------------------------------------------------------- approvals

  const visibleApprovals = async (req: FastifyRequest, list: Array<typeof workflowApprovals.$inferSelect>) => {
    if (!list.length) return [];
    const runs = await ctx.db
      .select({ id: workflowRuns.id, incidentId: workflowRuns.incidentId })
      .from(workflowRuns)
      .where(
        inArray(
          workflowRuns.id,
          list.map((a) => a.runId),
        ),
      );
    const hidden = await hiddenIncidents(
      req,
      runs.map((r) => r.incidentId),
    );
    const hiddenRuns = new Set(runs.filter((r) => r.incidentId && hidden.has(r.incidentId)).map((r) => r.id));
    return presentApprovals(
      ctx,
      list.filter((a) => !hiddenRuns.has(a.runId)),
      deciderOf(req),
    );
  };

  app.get('/workflows/approvals', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const status = q.status === 'all' ? null : q.status === 'decided' ? 'decided' : 'pending';
    const list = await ctx.db
      .select()
      .from(workflowApprovals)
      .where(status === 'pending' ? eq(workflowApprovals.status, 'pending') : status === 'decided' ? sql`${workflowApprovals.status} <> 'pending'` : undefined)
      .orderBy(desc(workflowApprovals.createdAt))
      .limit(clampInt(q.limit, 100, 1, 500));
    const out = await visibleApprovals(req, list);
    return q.mine === 'true' ? out.filter((a) => a.canDecide) : out;
  });

  app.post('/workflows/approvals/:id', viewer, async (req) => {
    const id = pid(req);
    const body = parse(decideSchema, req.body);
    const [a] = await ctx.db.select().from(workflowApprovals).where(eq(workflowApprovals.id, id));
    if (!a || !(await visibleApprovals(req, [a])).length) throw notFound('Approval');
    const row = await decideApproval(ctx, id, body.decision, body.comment?.trim() ?? '', deciderOf(req));
    await audit(ctx, req, `workflow.approval.${body.decision}`, 'workflow_run', row.runId, { approvalId: row.id, step: row.stepId, comment: row.comment || undefined });
    const [out] = await presentApprovals(ctx, [row], deciderOf(req));
    return out;
  });

  // ---------------------------------------------------------------- trigger log

  app.get('/workflows/events', viewer, async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const list = await ctx.db
      .select()
      .from(workflowEvents)
      .orderBy(desc(workflowEvents.id))
      .limit(clampInt(q.limit, 50, 1, 200));
    const hidden = await hiddenIncidents(
      req,
      list.map((e) => (e.kind === 'incident' ? String((e.payload?.incident as { id?: string } | undefined)?.id ?? '') || null : null)),
    );
    return list.map((e): WorkflowEventRecord => {
      const incidentId = e.kind === 'incident' ? String((e.payload?.incident as { id?: string } | undefined)?.id ?? '') : '';
      return {
        id: e.id,
        kind: e.kind,
        event: e.event,
        label: incidentId && hidden.has(incidentId) ? 'Private incident' : triggerLabel({ triggerKind: e.kind, trigger: e.payload, startedByName: null }),
        status: e.status as WorkflowEventRecord['status'],
        runs: e.runs,
        notes: e.error,
        createdAt: e.createdAt.toISOString(),
        processedAt: e.processedAt?.toISOString() ?? null,
      };
    });
  });

  // ---------------------------------------------------------------- connections

  const loadConnRow = async (id: string): Promise<ConnectionRow> => {
    const [row] = await ctx.db.select().from(workflowConnections).where(eq(workflowConnections.id, id));
    if (!row) throw notFound('Connection');
    return row;
  };

  const previousSecrets = (row: ConnectionRow | null): Record<string, string> => {
    if (!row) return {};
    try {
      return openSecrets(ctx.secret, row.secret);
    } catch {
      return {};
    }
  };

  app.get('/workflows/connections', viewer, async () => {
    const list = await ctx.db.select().from(workflowConnections).orderBy(asc(workflowConnections.name));
    const usage = await connectionUsage(ctx);
    return list.map((c) => presentConnection(ctx, c, usage.get(c.id) ?? 0));
  });

  app.post('/workflows/connections/test', admin, async (req) => {
    const body = parse(connectionTestSchema, req.body);
    const prev = body.id ? await loadConnRow(body.id) : null;
    if (prev && prev.kind !== body.kind) throw badRequest('The kind of a connection cannot change');
    const config = normalizeConfig(body.kind, body.config ?? {});
    const secrets = mergeSecrets(body.kind, body.secrets, previousSecrets(prev));
    const missing = missingFields(body.kind, config, secrets);
    if (missing.length) return { ok: false, message: `Missing: ${missing.join(', ')}`, durationMs: 0 };
    return testConnection({ id: body.id ?? 'unsaved', name: body.name || 'Unsaved connection', kind: body.kind, config, secrets });
  });

  app.post('/workflows/connections', admin, async (req, reply) => {
    const body = parse(connectionSchema, req.body);
    const config = normalizeConfig(body.kind, body.config ?? {});
    const secrets = mergeSecrets(body.kind, body.secrets, {});
    const missing = missingFields(body.kind, config, secrets);
    if (missing.length) throw badRequest(`Missing: ${missing.join(', ')}`);
    const [row] = await ctx.db
      .insert(workflowConnections)
      .values({ name: body.name, kind: body.kind, description: body.description ?? '', config, secret: sealSecrets(ctx.secret, secrets), createdBy: req.user!.id })
      .returning();
    await audit(ctx, req, 'workflow.connection.create', 'workflow_connection', row!.id, { name: row!.name, kind: row!.kind });
    return reply.code(201).send(presentConnection(ctx, row!, 0));
  });

  app.get('/workflows/connections/:id', viewer, async (req) => {
    const row = await loadConnRow(pid(req));
    return presentConnection(ctx, row, (await connectionUsage(ctx)).get(row.id) ?? 0);
  });

  app.put('/workflows/connections/:id', admin, async (req) => {
    const row = await loadConnRow(pid(req));
    const body = parse(connectionSchema, req.body);
    if (body.kind !== row.kind) throw badRequest('The kind of a connection cannot change');
    const kind = row.kind as ConnectionKind;
    const config = normalizeConfig(kind, body.config ?? {});
    const secrets = mergeSecrets(kind, body.secrets, previousSecrets(row));
    const missing = missingFields(kind, config, secrets);
    if (missing.length) throw badRequest(`Missing: ${missing.join(', ')}`);
    const [updated] = await ctx.db
      .update(workflowConnections)
      .set({ name: body.name, description: body.description ?? row.description, config, secret: sealSecrets(ctx.secret, secrets), updatedAt: new Date() })
      .where(eq(workflowConnections.id, row.id))
      .returning();
    const changedSecrets = Object.keys(body.secrets ?? {});
    await audit(ctx, req, 'workflow.connection.update', 'workflow_connection', row.id, { name: updated!.name, ...(changedSecrets.length ? { secretsChanged: changedSecrets } : {}) });
    return presentConnection(ctx, updated!, (await connectionUsage(ctx)).get(row.id) ?? 0);
  });

  app.delete('/workflows/connections/:id', admin, async (req, reply) => {
    const row = await loadConnRow(pid(req));
    const used = (await connectionUsage(ctx)).get(row.id) ?? 0;
    if (used) throw conflict(`${used} workflow${used === 1 ? ' uses' : 's use'} this connection; change ${used === 1 ? 'it' : 'them'} first`);
    await ctx.db.delete(workflowConnections).where(eq(workflowConnections.id, row.id));
    await audit(ctx, req, 'workflow.connection.delete', 'workflow_connection', row.id, { name: row.name, kind: row.kind });
    return reply.code(204).send();
  });

  app.post('/workflows/connections/:id/test', admin, async (req) => {
    const id = pid(req);
    await loadConnRow(id);
    try {
      return await testConnection(await loadConnection(ctx, id));
    } catch (err) {
      if (err instanceof ConnectionError) return { ok: false, message: err.message, durationMs: 0 };
      throw err;
    }
  });

  // ---------------------------------------------------------------- one workflow

  app.get('/workflows/:id', viewer, async (req) => presentWorkflow(ctx, await load(pid(req))));

  app.put('/workflows/:id', responder, async (req, reply) => {
    const wf = await load(pid(req));
    const body = parse(saveSchema, req.body);
    const def = definitionOf(body.definition);
    if (!hasRole(req.user, 'admin') && allSteps(wf.definition as WorkflowDefinition).some((s) => s.kind === 'script')) {
      throw new HttpError(403, 'This workflow has script steps; only admins can change it');
    }
    assertScriptsAllowed(req, def);
    const issues = await check(req, def);
    if (hasErrors(issues) && body.enabled) return invalid(reply, 'Fix the problems before turning the workflow on (or save it turned off)', issues);
    const row = await store(req, wf, body, def, issues);
    await audit(ctx, req, 'workflow.update', 'workflow', row.id, { name: row.name, version: row.version, enabled: row.enabled });
    return saved(row, issues);
  });

  app.patch('/workflows/:id', responder, async (req, reply) => {
    const wf = await load(pid(req));
    const body = parse(patchSchema, req.body);
    if (body.enabled && !wf.enabled) {
      const issues = await check(req, wf.definition as WorkflowDefinition);
      // Script steps were checked when an admin saved them.
      const blocking = issues.filter((i) => i.level === 'error' && !/script/i.test(i.message));
      if (blocking.length) return invalid(reply, 'Fix the problems before turning the workflow on', blocking);
    }
    const [row] = await ctx.db
      .update(workflows)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.team !== undefined ? { team: body.team } : {}),
        ...(body.tags !== undefined ? { tags: [...new Set(body.tags)] } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.runbook !== undefined ? { runbook: body.runbook } : {}),
        updatedBy: req.user!.id,
        updatedAt: new Date(),
      })
      .where(eq(workflows.id, wf.id))
      .returning();
    invalidateTriggers(ctx);
    const next = await refreshSchedule(ctx, row!);
    await audit(ctx, req, body.enabled === undefined ? 'workflow.update' : body.enabled ? 'workflow.enable' : 'workflow.disable', 'workflow', wf.id, { name: row!.name, ...pickKeys(body as Record<string, unknown>, ['name', 'enabled', 'runbook', 'team']) });
    return presentWorkflow(ctx, { ...row!, nextRunAt: next });
  });

  app.delete('/workflows/:id', responder, async (req, reply) => {
    const wf = await load(pid(req));
    const active = await ctx.db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(eq(workflowRuns.workflowId, wf.id), inArray(workflowRuns.status, ['queued', 'running', 'waiting'])));
    for (const r of active) await cancelRun(ctx, r.id, req.user!.name).catch(() => undefined);
    const st = wfState(ctx);
    for (const r of active) st.controllers.get(r.id)?.abort();
    await ctx.db.delete(workflows).where(eq(workflows.id, wf.id));
    invalidateTriggers(ctx);
    await audit(ctx, req, 'workflow.delete', 'workflow', wf.id, { name: wf.name, cancelledRuns: active.length || undefined });
    return reply.code(204).send();
  });

  app.post('/workflows/:id/duplicate', responder, async (req, reply) => {
    const wf = await load(pid(req));
    const body = parse(z.object({ name: zMeta.name.optional() }), req.body);
    const def = wf.definition as WorkflowDefinition;
    const issues = await check(req, def);
    if (issues.some((i) => i.level === 'error' && /script/i.test(i.message))) throw new HttpError(403, 'This workflow has script steps; only admins can copy it');
    const row = await store(req, null, { name: body.name ?? `${wf.name} (copy)`.slice(0, 120), description: wf.description, team: wf.team, tags: wf.tags ?? [], runbook: wf.runbook, enabled: false, note: `Copied from "${wf.name}" v${wf.version}` }, def, issues);
    await audit(ctx, req, 'workflow.create', 'workflow', row.id, { name: row.name, copyOf: wf.id });
    return reply.code(201).send(await saved(row, issues));
  });

  app.get('/workflows/:id/versions', viewer, async (req) => {
    const wf = await load(pid(req));
    const list = await ctx.db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, wf.id)).orderBy(desc(workflowVersions.version)).limit(200);
    const names = await userNames(
      ctx,
      list.map((v) => v.createdBy).filter((x): x is string => !!x),
    );
    return list.map(
      (v): WorkflowVersionInfo => ({
        version: v.version,
        note: v.note,
        createdBy: v.createdBy ? (names.get(v.createdBy) ?? null) : null,
        createdAt: v.createdAt.toISOString(),
        current: v.version === wf.version,
        stepCount: allSteps(v.definition as WorkflowDefinition).length,
        triggerType: (v.definition as WorkflowDefinition).trigger.type,
      }),
    );
  });

  const loadVersion = async (req: FastifyRequest) => {
    const p = parse(versionParams, req.params);
    const wf = await load(p.id);
    const [v] = await ctx.db
      .select()
      .from(workflowVersions)
      .where(and(eq(workflowVersions.workflowId, wf.id), eq(workflowVersions.version, p.version)));
    if (!v) throw notFound('Version');
    return { wf, v };
  };

  app.get('/workflows/:id/versions/:version', viewer, async (req) => {
    const { wf, v } = await loadVersion(req);
    const names = await userNames(ctx, v.createdBy ? [v.createdBy] : []);
    return { version: v.version, note: v.note, createdBy: v.createdBy ? (names.get(v.createdBy) ?? null) : null, createdAt: v.createdAt.toISOString(), current: v.version === wf.version, definition: v.definition };
  });

  app.post('/workflows/:id/versions/:version/restore', responder, async (req, reply) => {
    const { wf, v } = await loadVersion(req);
    const def = v.definition as WorkflowDefinition;
    const issues = await check(req, def);
    if (issues.some((i) => i.level === 'error' && /script/i.test(i.message))) throw new HttpError(403, 'That version has script steps; only admins can restore it');
    if (!hasRole(req.user, 'admin') && allSteps(wf.definition as WorkflowDefinition).some((s) => s.kind === 'script')) throw new HttpError(403, 'This workflow has script steps; only admins can change it');
    const row = await store(req, wf, { name: wf.name, note: `Restored version ${v.version}` }, def, issues);
    await audit(ctx, req, 'workflow.restore', 'workflow', wf.id, { name: wf.name, restored: v.version, version: row.version });
    return reply.code(200).send(await saved(row, issues));
  });

  app.post('/workflows/:id/run', responder, async (req, reply) => {
    const wf = await load(pid(req));
    const body = parse(runSchema, req.body);
    const def = wf.definition as WorkflowDefinition;
    const issues = validateWorkflow(def, { allowScripts: true, connections: await connectionKinds() });
    if (hasErrors(issues)) return invalid(reply, 'Fix the workflow before running it', issues);
    const { values, errors } = coerceInputs(def.trigger.inputs, body.inputs);
    if (errors.length) throw badRequest(errors.join('; '));
    const user = req.user!;
    let trigger: Record<string, unknown> = { event: 'manual', inputs: values, user: { id: user.id, name: user.name, email: user.email } };
    let alertId: number | null = null;
    let incidentId: string | null = null;
    if (body.alertId) {
      const p = await alertPayload(ctx, body.alertId, 'manual');
      if (!p) throw notFound('Alert');
      trigger = { ...pickKeys(p, ['alert', 'service', 'monitor']), ...trigger };
      alertId = body.alertId;
    }
    if (body.incidentId) {
      const row = await loadVisible(ctx, body.incidentId, viewerOf(req));
      const p = await incidentPayload(ctx, row, 'manual');
      trigger = { ...pickKeys(p, ['incident']), ...trigger };
      incidentId = row.id;
    }
    const run = await createRun(ctx, { workflow: wf, triggerKind: 'manual', trigger, startedBy: { id: user.id, name: user.name }, alertId, incidentId });
    if (!run) throw new HttpError(500, 'Could not start the run');
    void kick(ctx, run.id);
    await audit(ctx, req, 'workflow.run', 'workflow_run', run.id, { workflowId: wf.id, name: wf.name, number: run.number, alertId: alertId ?? undefined, incidentId: incidentId ?? undefined });
    const [summary] = await presentRuns(ctx, [run], new Map([[wf.id, wf.name]]));
    return reply.code(202).send(summary);
  });

  app.post('/workflows/:id/webhook', responder, async (req) => {
    const wf = await load(pid(req));
    const body = parse(webhookSchema, req.body);
    const token = newToken();
    const secret = body.signing ? crypto.randomBytes(24).toString('base64url') : null;
    await ctx.db
      .update(workflows)
      .set({ webhookToken: token, webhookSecret: secret ? sealSecrets(ctx.secret, { hmac: secret }) : null, updatedAt: new Date(), updatedBy: req.user!.id })
      .where(eq(workflows.id, wf.id));
    await audit(ctx, req, 'workflow.webhook.rotate', 'workflow', wf.id, { name: wf.name, signing: !!secret });
    return { url: webhookUrl(ctx, token), token, secret };
  });
};

/** POST /workflows/hooks/:token starts a run of a webhook-triggered workflow. */
export const workflowRootRoutes: Routes = async (app, { ctx }) => {
  const perToken = new RateLimiter(60, 60_000);
  const perIp = new RateLimiter(600, 60_000);

  // Signatures are computed over the raw bytes, so every content type is read as a buffer.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, (_req, body, done) => done(null, body));

  const header = (req: FastifyRequest, name: string): string | undefined => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined;
  };

  app.post('/workflows/hooks/:token', async (req, reply) => {
    perIp.check(`ip:${req.ip}`);
    const token = String((req.params as { token?: string }).token ?? '');
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw notFound('Webhook');
    perToken.check(token);
    const [wf] = await ctx.db.select().from(workflows).where(eq(workflows.webhookToken, token));
    if (!wf || wf.triggerType !== 'webhook') throw notFound('Webhook');
    if (!wf.enabled) return reply.code(409).send({ error: 'The workflow is turned off' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (wf.webhookSecret) {
      let secret: string | undefined;
      try {
        secret = openSecrets(ctx.secret, wf.webhookSecret).hmac;
      } catch {
        secret = undefined;
      }
      const sig = WEBHOOK_SIGNATURE_HEADERS.map((h) => header(req, h)).find((v) => !!v);
      if (!secret || !verifySignature(secret, body, sig)) return reply.code(401).send({ error: 'Missing or invalid signature (X-Opsvorn-Signature: sha256=<hex HMAC of the body>)' });
    }
    let payload: Record<string, unknown>;
    try {
      payload = webhookPayload(body, header(req, 'content-type'), req.headers, req.query as Record<string, unknown>);
    } catch (err) {
      throw badRequest(errorMessage(err));
    }
    const idem = header(req, 'idempotency-key') ?? header(req, 'x-request-id') ?? null;
    const res = await startWebhookRun(ctx, wf, payload, idem?.trim() || null);
    if (res.skipped) return reply.code(200).send({ matched: false, reason: res.skipped });
    if (!res.run) return reply.code(200).send({ matched: false, reason: 'No run was started' });
    return reply.code(202).send({ runId: res.run.id, number: res.run.number, url: runUrl(ctx, res.run.id), duplicate: res.duplicate });
  });
};

