import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { and, desc, eq, inArray, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { chaosCloudBound } from '../chaos/cloud';
import { buildDrillReport, type DrillRow, type DrillRunRow, pagingReadiness, startDrill, stopDrill, stopRunningDrills } from '../chaos/drills';
import {
  addGamedayNote,
  DEFAULT_CHECKLIST,
  finishGameday,
  type GamedayRow,
  normalizeChecklist,
  regenerateReport,
  reportOf,
  resolveGamedayItems,
  runGamedayItem,
  setChecklistItem,
  skipGamedayItem,
  startGameday,
} from '../chaos/gamedays';
import { processAllowlist } from '../chaos/faults/host';
import { localHostFaultsAllowed } from '../chaos/handler';
import { KubeClient, noAccess, PROTECTED_NAMESPACES } from '../chaos/k8s';
import { definitionSchema, experimentCreateSchema, experimentUpdateSchema, nextCronRun, plannedSeconds, validateExperiment, validTimezone } from '../chaos/model';
import { getChaosPolicy, setChaosPolicy, terminateAllowed } from '../chaos/policy';
import {
  type Actor,
  checkLease,
  definitionOf,
  disengageKillSwitch,
  drivenRunIds,
  dryRun,
  engageKillSwitch,
  type ExperimentRow,
  getKillSwitch,
  haltRun,
  preflightProblems,
  recoverRun,
  type RunRow,
  runSnapshot,
  shutdownChaos,
  startRun,
} from '../chaos/orchestrator';
import { routeSpec, serverProxyStatus, syncServerProxy } from '../chaos/proxies';
import { computeScores } from '../chaos/score';
import { clusterConfig, resolveTarget } from '../chaos/targets';
import {
  chaosClusters,
  chaosDrillRuns,
  chaosDrills,
  chaosExperiments,
  chaosGamedays,
  chaosProxyRoutes,
  chaosRuns,
  cloudAccounts,
  locations,
  services,
  users,
} from '../db/schema';
import type { Ctx } from '../engine/context';
import { validateCron } from '../engine/maintenance';
import { sha256 } from '../lib/crypto';
import { badRequest, conflict, errorMessage, forbidden, notFound, unauthorized } from '../lib/util';
import { CHAOS_ENVIRONMENTS, type ChaosEnvironment, FAULT_CATALOG, FAULT_CATEGORIES, LIVE_RUN_STATUSES, PROXY_NEEDS_LOCATION, RUN_STATUSES } from '../shared/chaos';
import { sealValue } from '../telemetry/intake/secrets';
import { audit, clampInt, parse, pid, type Routes, zId, zSeverity } from './helpers';

// Chaos engineering API: experiments and runs, the kill switch and policy, proxy routes, clusters,
// paging fire drills, game days and the resilience score. Reads need viewer, running chaos needs
// responder, and the things that widen what chaos can touch (routes, clusters, policy) need admin.

const K8S_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const RUNNER_ONLINE_MS = 2 * 60_000;

const actorOf = (req: FastifyRequest): Actor => ({ id: req.user!.id, name: req.user!.name });
const zCron = z.string().trim().max(200).nullable();
const isLive = (status: string) => (LIVE_RUN_STATUSES as readonly string[]).includes(status);

// ---------------------------------------------------------------- shapes

async function serviceNames(ctx: Ctx, ids: Array<string | null>): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!want.length) return new Map();
  const rows = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function userNames(ctx: Ctx, ids: Array<string | null>): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!want.length) return new Map();
  const rows = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want));
  return new Map(rows.map((r) => [r.id, r.name]));
}

function experimentView(e: ExperimentRow, names: Map<string, string>, people: Map<string, string>) {
  const def = definitionOf(e);
  return {
    ...e,
    definition: def,
    serviceName: e.serviceId ? (names.get(e.serviceId) ?? null) : null,
    approvedByName: e.approvedBy ? (people.get(e.approvedBy) ?? null) : null,
    updatedByName: e.updatedBy ? (people.get(e.updatedBy) ?? null) : null,
    faults: def.steps.flatMap((s) => (s.kind === 'fault' ? [s.fault] : [])),
    plannedSec: plannedSeconds(def),
  };
}

function runSummary(r: RunRow) {
  const { plan: _plan, samples: _samples, journal: _journal, events: _events, phases: _phases, checks, steps, ...rest } = r;
  return {
    ...rest,
    steps: steps.length,
    activeFaults: steps.filter((s) => s.kind === 'fault' && s.status === 'running').length,
    checksFailing: checks.filter((c) => c.ok === false).length,
  };
}

function drillRunSummary(r: DrillRunRow) {
  const rep = r.report;
  return {
    id: r.id,
    drillId: r.drillId,
    serviceId: r.serviceId,
    alertId: r.alertId,
    status: r.status,
    trigger: r.trigger,
    gamedayId: r.gamedayId,
    resolution: rep?.resolution ?? null,
    ttpSec: rep?.ttpSec ?? null,
    ttaSec: rep?.ttaSec ?? null,
    ackedBy: rep?.ackedBy ?? null,
    issues: (rep?.readiness ?? []).filter((i) => i.severity !== 'info').length,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  };
}

// ---------------------------------------------------------------- input schemas

const policySchema = z.object({
  allowedEnvironments: z.array(z.enum(CHAOS_ENVIRONMENTS)).max(3),
  approvalEnvironments: z.array(z.enum(CHAOS_ENVIRONMENTS)).max(3),
  maxDurationMinutes: z.number().int().min(1).max(24 * 60),
  allowTerminate: z.boolean().optional(),
});

const routeFields = {
  name: z.string().trim().min(1).max(200),
  protocol: z.enum(['http', 'tcp']),
  locationId: z.string().trim().min(1).max(100),
  listenHost: z.string().trim().min(1).max(100),
  listenPort: z.number().int().min(1).max(65535),
  upstream: z.string().trim().min(1).max(2000),
  serviceId: zId.nullable(),
  enabled: z.boolean(),
};
const routeCreateSchema = z.object({
  ...routeFields,
  listenHost: routeFields.listenHost.default('127.0.0.1'),
  serviceId: routeFields.serviceId.default(null),
  enabled: routeFields.enabled.default(true),
});
const routeUpdateSchema = z.object(routeFields).partial();
type RouteInput = z.infer<typeof routeCreateSchema>;

const clusterFields = {
  name: z.string().trim().min(1).max(200),
  apiUrl: z.string().trim().url().max(2000),
  token: z.string().trim().min(1).max(20_000),
  caCert: z.string().trim().max(50_000).nullable(),
  insecureSkipTlsVerify: z.boolean(),
  namespaces: z.array(z.string().regex(K8S_NAME, 'Not a valid namespace name')).min(1, 'List the namespaces chaos may touch').max(100),
};
const clusterCreateSchema = z.object({
  ...clusterFields,
  caCert: clusterFields.caCert.default(null),
  insecureSkipTlsVerify: clusterFields.insecureSkipTlsVerify.default(false),
});
const clusterUpdateSchema = z.object(clusterFields).partial();

const drillFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000),
  serviceId: zId,
  team: z.string().trim().max(100),
  severity: zSeverity,
  autoResolveMinutes: z.number().int().min(1).max(24 * 60),
  resolveOnAck: z.boolean(),
  ackTargetSec: z.number().int().min(10).max(86_400),
  scheduleCron: zCron,
  scheduleTimezone: z.string().trim().min(1).max(100),
  scheduleEnabled: z.boolean(),
};
const drillCreateSchema = z.object({
  ...drillFields,
  description: drillFields.description.default(''),
  team: drillFields.team.default(''),
  severity: drillFields.severity.default('high'),
  autoResolveMinutes: drillFields.autoResolveMinutes.default(15),
  resolveOnAck: drillFields.resolveOnAck.default(true),
  ackTargetSec: drillFields.ackTargetSec.default(300),
  scheduleCron: drillFields.scheduleCron.default(null),
  scheduleTimezone: drillFields.scheduleTimezone.default('UTC'),
  scheduleEnabled: drillFields.scheduleEnabled.default(false),
});
const drillUpdateSchema = z.object(drillFields).partial();

const zItem = z.object({ id: z.string().max(100).optional(), kind: z.enum(['experiment', 'drill']), refId: z.string().max(100) });
const zChecklist = z.array(z.object({ id: z.string().max(100).optional(), text: z.string().max(500), done: z.boolean().optional() })).max(100);
const gamedayFields = {
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(8000),
  scheduledAt: z.string().datetime({ offset: true }).nullable(),
  facilitatorId: zId.nullable(),
  participants: z.array(zId).max(100),
  checklist: zChecklist,
  items: z.array(zItem).max(50),
};
const gamedayCreateSchema = z.object({
  ...gamedayFields,
  description: gamedayFields.description.default(''),
  scheduledAt: gamedayFields.scheduledAt.default(null),
  facilitatorId: gamedayFields.facilitatorId.default(null),
  participants: gamedayFields.participants.default([]),
  checklist: gamedayFields.checklist.optional(),
  items: gamedayFields.items.default([]),
});
const gamedayUpdateSchema = z.object(gamedayFields).partial();
const reportUpdateSchema = z.object({
  summary: z.string().max(8000).optional(),
  whatBroke: z.string().max(8000).optional(),
  actionItems: z
    .array(z.object({ id: z.string().max(100).optional(), text: z.string().trim().min(1).max(1000), owner: z.string().trim().max(200).optional(), done: z.boolean().default(false) }))
    .max(200)
    .optional(),
});

// ---------------------------------------------------------------- validation helpers

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** Upstreams are parsed here so a typo fails on save rather than mid-experiment. */
function checkRoute(input: RouteInput): void {
  if (input.listenHost !== 'localhost' && !isIP(input.listenHost)) throw badRequest('The listen host must be an IP address (127.0.0.1 keeps the listener local)');
  const self = (host: string, port: number) => port === input.listenPort && (host === input.listenHost || (LOOPBACK_NAMES.includes(host) && LOOPBACK_NAMES.includes(input.listenHost)));
  if (input.protocol === 'http') {
    let url: URL;
    try {
      url = new URL(input.upstream);
    } catch {
      throw badRequest('The upstream of an HTTP route is a URL such as http://127.0.0.1:8080');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw badRequest('The upstream URL must use http or https');
    if (self(url.hostname, Number(url.port || (url.protocol === 'https:' ? 443 : 80)))) throw badRequest('The route would proxy to itself');
    return;
  }
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(input.upstream);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw badRequest('The upstream of a TCP route is host:port, such as 127.0.0.1:6379');
  if (self(m[1]!, Number(m[2]))) throw badRequest('The route would proxy to itself');
}

function checkNamespaces(namespaces: string[]): void {
  const bad = namespaces.filter((n) => PROTECTED_NAMESPACES.includes(n));
  if (bad.length) throw badRequest(`Chaos never touches ${bad.join(', ')}`);
}

function scheduleError(cron: string | null, tz: string, enabled: boolean): string | null {
  if (cron) {
    const err = validateCron(cron);
    if (err) return `Schedule: ${err}`;
  }
  if (enabled && !cron) return 'Schedule: add a cron expression to enable the schedule';
  if (!validTimezone(tz)) return `Unknown time zone "${tz}"`;
  return null;
}

const nextRun = (cron: string | null, tz: string, enabled: boolean) => (enabled && cron ? nextCronRun(cron, tz) : null);

const uniqueRouteError = (err: unknown) =>
  /unique|duplicate/i.test(errorMessage(err)) ? conflict('Another route already listens on that host and port at this location') : err;

export const chaosRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // Halt everything this instance drives and close the proxies when the server stops.
  app.addHook('onClose', async () => shutdownChaos(ctx));

  const loadExperiment = async (id: string) => {
    const [e] = await ctx.db.select().from(chaosExperiments).where(eq(chaosExperiments.id, id));
    if (!e) throw notFound('Experiment');
    return e;
  };

  const checkService = async (id: string | null | undefined) => {
    if (!id) return;
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, id));
    if (!svc) throw badRequest(`Service ${id} does not exist`);
  };

  // Hosted organizations share no machine with Opsvorn, so its server is never a target.
  const ownServer = () => !ctx.config.organization;

  const experimentOut = async (e: ExperimentRow) => {
    const [names, people] = await Promise.all([serviceNames(ctx, [e.serviceId]), userNames(ctx, [e.approvedBy, e.updatedBy])]);
    return experimentView(e, names, people);
  };

  // ------------------------------------------------------------ overview, catalog, kill switch, policy

  app.get('/chaos/overview', viewer, async () => {
    const [killSwitch, policy, liveRuns, runningDrills, runningGamedays] = await Promise.all([
      getKillSwitch(ctx),
      getChaosPolicy(ctx),
      ctx.db.select().from(chaosRuns).where(inArray(chaosRuns.status, [...LIVE_RUN_STATUSES])).orderBy(desc(chaosRuns.createdAt)).limit(50),
      ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.status, 'running')).orderBy(desc(chaosDrillRuns.startedAt)).limit(50),
      ctx.db.select({ id: chaosGamedays.id, name: chaosGamedays.name }).from(chaosGamedays).where(eq(chaosGamedays.status, 'running')),
    ]);
    return {
      killSwitch,
      policy,
      guardrails: {
        localHostFaults: ownServer() && localHostFaultsAllowed(),
        processFaults: processAllowlist().length > 0,
        cloudTerminate: terminateAllowed(policy),
        cloudApi: chaosCloudBound(),
      },
      liveRuns: liveRuns.map((r) => runSummary(runSnapshot(ctx, r.id) ?? r)),
      runningDrills: runningDrills.map(drillRunSummary),
      runningGamedays,
    };
  });

  app.get('/chaos/faults', viewer, async () => ({ faults: FAULT_CATALOG, categories: FAULT_CATEGORIES }));

  app.get('/chaos/kill-switch', viewer, async () => getKillSwitch(ctx));

  // Anyone who can run chaos can stop all of it; only admins turn it back on.
  app.post('/chaos/kill-switch', responder, async (req) => {
    const body = parse(z.object({ engaged: z.boolean(), reason: z.string().trim().max(500).default('') }), req.body);
    const actor = actorOf(req);
    if (body.engaged) {
      const res = await engageKillSwitch(ctx, actor, body.reason);
      const drills = await stopRunningDrills(ctx, actor);
      await audit(ctx, req, 'engage', 'chaos_kill_switch', null, { reason: body.reason, halted: res.halted, cancelled: res.cancelled, drills });
      return { ...res, drills };
    }
    if (!hasRole(req.user, 'admin')) throw forbidden('Only admins can disengage the chaos kill switch');
    const state = await disengageKillSwitch(ctx, actor, body.reason);
    await audit(ctx, req, 'disengage', 'chaos_kill_switch', null, { reason: body.reason });
    return { state, halted: 0, cancelled: 0, drills: 0 };
  });

  app.get('/chaos/policy', viewer, async () => getChaosPolicy(ctx));

  app.put('/chaos/policy', admin, async (req) => {
    const body = parse(policySchema, req.body);
    const policy = await setChaosPolicy(ctx, {
      allowedEnvironments: [...new Set(body.allowedEnvironments)],
      approvalEnvironments: [...new Set(body.approvalEnvironments)],
      maxDurationMinutes: body.maxDurationMinutes,
      allowTerminate: body.allowTerminate ?? (await getChaosPolicy(ctx)).allowTerminate,
    });
    await audit(ctx, req, 'update', 'chaos_policy', null, { ...policy });
    return policy;
  });

  // ------------------------------------------------------------ builder helpers

  app.get('/chaos/target-options', viewer, async () => {
    const [locs, routes, clusters, accounts] = await Promise.all([
      ctx.db.select({ id: locations.id, name: locations.name, kind: locations.kind, lastSeenAt: locations.lastSeenAt }).from(locations).orderBy(locations.name),
      ctx.db.select().from(chaosProxyRoutes).orderBy(chaosProxyRoutes.name),
      ctx.db.select({ id: chaosClusters.id, name: chaosClusters.name, namespaces: chaosClusters.namespaces }).from(chaosClusters).orderBy(chaosClusters.name),
      ctx.db.select({ id: cloudAccounts.id, name: cloudAccounts.name }).from(cloudAccounts).where(eq(cloudAccounts.provider, 'aws')),
    ]);
    const builtin = ctx.config.locationId;
    return {
      locations: locs
        .filter((l) => (l.id === builtin ? ownServer() : l.kind !== 'public'))
        .map((l) => ({
          id: l.id,
          name: l.name,
          builtin: l.id === builtin,
          online: l.id === builtin || Boolean(l.lastSeenAt && Date.now() - l.lastSeenAt.getTime() < RUNNER_ONLINE_MS),
        })),
      routes: routes.map((r) => ({ id: r.id, name: r.name, protocol: r.protocol, locationId: r.locationId, listen: `${r.listenHost}:${r.listenPort}`, upstream: r.upstream, enabled: r.enabled })),
      clusters,
      awsAccounts: accounts,
      cloudApi: chaosCloudBound(),
      localHostFaults: ownServer() && localHostFaultsAllowed(),
    };
  });

  // The builder's live count: what one target selector matches right now (nothing is injected).
  app.post('/chaos/targets/preview', responder, async (req) => {
    const body = parse(z.object({ target: z.unknown(), blastRadius: z.unknown().optional() }), req.body);
    const def = parse(definitionSchema, { targets: [body.target], ...(body.blastRadius ? { blastRadius: body.blastRadius } : {}) });
    return resolveTarget(ctx, def.targets[0]!, def.blastRadius, 'first');
  });

  // ------------------------------------------------------------ experiments

  app.get('/chaos/experiments', viewer, async (req) => {
    const q = parse(z.object({ serviceId: zId.optional(), environment: z.enum(CHAOS_ENVIRONMENTS).optional() }), req.query);
    const where: SQL[] = [];
    if (q.serviceId) where.push(eq(chaosExperiments.serviceId, q.serviceId));
    if (q.environment) where.push(eq(chaosExperiments.environment, q.environment));
    const rows = await ctx.db
      .select()
      .from(chaosExperiments)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(chaosExperiments.updatedAt))
      .limit(500);
    const [names, people] = await Promise.all([serviceNames(ctx, rows.map((r) => r.serviceId)), userNames(ctx, rows.flatMap((r) => [r.approvedBy, r.updatedBy]))]);
    return rows.map((r) => experimentView(r, names, people));
  });

  app.post('/chaos/experiments', responder, async (req, reply) => {
    const body = parse(experimentCreateSchema, req.body);
    await validateExperiment(ctx, body, await getChaosPolicy(ctx));
    const [row] = await ctx.db
      .insert(chaosExperiments)
      .values({
        ...body,
        nextRunAt: nextRun(body.scheduleCron, body.scheduleTimezone, body.scheduleEnabled),
        createdBy: req.user!.id,
        updatedBy: req.user!.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'chaos_experiment', row!.id, { name: row!.name, environment: row!.environment });
    reply.code(201);
    return experimentOut(row!);
  });

  app.get('/chaos/experiments/:id', viewer, async (req) => {
    const e = await loadExperiment(pid(req));
    const [runs, names, people, problems, policy] = await Promise.all([
      ctx.db.select().from(chaosRuns).where(eq(chaosRuns.experimentId, e.id)).orderBy(desc(chaosRuns.createdAt)).limit(25),
      serviceNames(ctx, [e.serviceId]),
      userNames(ctx, [e.approvedBy, e.updatedBy, e.createdBy]),
      preflightProblems(ctx, e),
      getChaosPolicy(ctx),
    ]);
    return {
      ...experimentView(e, names, people),
      createdByName: e.createdBy ? (people.get(e.createdBy) ?? null) : null,
      runs: runs.map((r) => runSummary(runSnapshot(ctx, r.id) ?? r)),
      problems,
      approvalRequired: policy.approvalEnvironments.includes(e.environment as ChaosEnvironment),
    };
  });

  app.patch('/chaos/experiments/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(experimentUpdateSchema, req.body);
    const row = await ctx.mutex.run(`chaos:experiment:${id}`, async () => {
      const e = await loadExperiment(id);
      const merged = {
        serviceId: body.serviceId !== undefined ? body.serviceId : e.serviceId,
        channelIds: body.channelIds ?? e.channelIds,
        definition: body.definition ?? definitionOf(e),
        scheduleCron: body.scheduleCron !== undefined ? body.scheduleCron : e.scheduleCron,
        scheduleTimezone: body.scheduleTimezone ?? e.scheduleTimezone,
        scheduleEnabled: body.scheduleEnabled ?? e.scheduleEnabled,
      };
      await validateExperiment(ctx, merged, await getChaosPolicy(ctx));
      // A change to what it injects or where is a new version, which needs approving again.
      const material =
        (body.definition !== undefined && JSON.stringify(body.definition) !== JSON.stringify(definitionOf(e))) ||
        (body.environment !== undefined && body.environment !== e.environment);
      const scheduleChanged = body.scheduleCron !== undefined || body.scheduleTimezone !== undefined || body.scheduleEnabled !== undefined;
      const [updated] = await ctx.db
        .update(chaosExperiments)
        .set({
          ...body,
          ...(material ? { version: e.version + 1 } : {}),
          ...(scheduleChanged ? { nextRunAt: nextRun(merged.scheduleCron, merged.scheduleTimezone, merged.scheduleEnabled) } : {}),
          updatedBy: req.user!.id,
          updatedAt: new Date(),
        })
        .where(eq(chaosExperiments.id, id))
        .returning();
      return updated!;
    });
    await audit(ctx, req, 'update', 'chaos_experiment', id, { fields: Object.keys(body), version: row.version });
    return experimentOut(row);
  });

  app.delete('/chaos/experiments/:id', responder, async (req, reply) => {
    const e = await loadExperiment(pid(req));
    const [running] = await ctx.db
      .select({ id: chaosRuns.id })
      .from(chaosRuns)
      .where(and(eq(chaosRuns.experimentId, e.id), inArray(chaosRuns.status, [...LIVE_RUN_STATUSES])));
    if (running) throw conflict('The experiment is running; halt it first');
    await ctx.db.delete(chaosExperiments).where(eq(chaosExperiments.id, e.id));
    await audit(ctx, req, 'delete', 'chaos_experiment', e.id, { name: e.name });
    reply.code(204);
  });

  app.post('/chaos/experiments/:id/clone', responder, async (req, reply) => {
    const e = await loadExperiment(pid(req));
    const [row] = await ctx.db
      .insert(chaosExperiments)
      .values({
        name: `Copy of ${e.name}`.slice(0, 200),
        hypothesis: e.hypothesis,
        serviceId: e.serviceId,
        team: e.team,
        environment: e.environment,
        tags: e.tags,
        definition: definitionOf(e),
        channelIds: e.channelIds,
        scheduleCron: e.scheduleCron,
        scheduleTimezone: e.scheduleTimezone,
        scheduleEnabled: false,
        createdBy: req.user!.id,
        updatedBy: req.user!.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'chaos_experiment', row!.id, { name: row!.name, clonedFrom: e.id });
    reply.code(201);
    return experimentOut(row!);
  });

  app.post('/chaos/experiments/:id/dry-run', responder, async (req) => dryRun(ctx, await loadExperiment(pid(req))));

  // Runs in environments that need approval run only an approved version; the approver must be
  // someone other than the last editor, except that admins may approve their own changes.
  app.post('/chaos/experiments/:id/approve', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ version: z.number().int().min(1) }), req.body);
    const row = await ctx.mutex.run(`chaos:experiment:${id}`, async () => {
      const e = await loadExperiment(id);
      if (body.version !== e.version) throw conflict(`The experiment changed: version ${e.version} is current and you reviewed version ${body.version}`);
      if (e.updatedBy === req.user!.id && !hasRole(req.user, 'admin')) throw forbidden('Someone other than the last editor must approve this version');
      const [updated] = await ctx.db
        .update(chaosExperiments)
        .set({ approvedVersion: e.version, approvedBy: req.user!.id, approvedAt: new Date() })
        .where(and(eq(chaosExperiments.id, id), eq(chaosExperiments.version, e.version)))
        .returning();
      if (!updated) throw conflict('The experiment changed while it was being approved');
      return updated;
    });
    await audit(ctx, req, 'approve', 'chaos_experiment', id, { version: row.version });
    return experimentOut(row);
  });

  app.post('/chaos/experiments/:id/run', responder, async (req, reply) => {
    const id = pid(req);
    const run = await startRun(ctx, id, { trigger: 'manual', user: actorOf(req) });
    if (!run) throw conflict('The experiment did not start');
    await audit(ctx, req, 'run', 'chaos_experiment', id, { runId: run.id });
    reply.code(201);
    return runSummary(run);
  });

  // ------------------------------------------------------------ runs

  app.get('/chaos/runs', viewer, async (req) => {
    const q = parse(
      z.object({
        experimentId: zId.optional(),
        gamedayId: zId.optional(),
        serviceId: zId.optional(),
        status: z.enum(RUN_STATUSES).optional(),
        live: z.enum(['1', 'true']).optional(),
        limit: z.string().optional(),
      }),
      req.query,
    );
    const where: SQL[] = [];
    if (q.experimentId) where.push(eq(chaosRuns.experimentId, q.experimentId));
    if (q.gamedayId) where.push(eq(chaosRuns.gamedayId, q.gamedayId));
    if (q.serviceId) where.push(eq(chaosRuns.serviceId, q.serviceId));
    if (q.status) where.push(eq(chaosRuns.status, q.status));
    if (q.live) where.push(inArray(chaosRuns.status, [...LIVE_RUN_STATUSES]));
    const rows = await ctx.db
      .select()
      .from(chaosRuns)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(chaosRuns.createdAt))
      .limit(clampInt(q.limit, 50, 1, 200));
    return rows.map((r) => runSummary(runSnapshot(ctx, r.id) ?? r));
  });

  app.get('/chaos/runs/:id', viewer, async (req) => {
    const id = pid(req);
    const snapshot = runSnapshot(ctx, id);
    const [row] = snapshot ? [snapshot] : await ctx.db.select().from(chaosRuns).where(eq(chaosRuns.id, id));
    if (!row) throw notFound('Run');
    const [people, names] = await Promise.all([userNames(ctx, [row.triggeredBy]), serviceNames(ctx, [row.serviceId])]);
    return {
      ...row,
      live: isLive(row.status),
      driven: drivenRunIds(ctx).includes(row.id),
      triggeredByName: row.triggeredBy ? (people.get(row.triggeredBy) ?? null) : null,
      serviceName: row.serviceId ? (names.get(row.serviceId) ?? null) : null,
    };
  });

  app.post('/chaos/runs/:id/halt', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ reason: z.string().trim().max(500).default('') }), req.body ?? {});
    const result = await haltRun(ctx, id, actorOf(req), body.reason);
    await audit(ctx, req, 'halt', 'chaos_run', id, { result, reason: body.reason });
    return { result };
  });

  // A run whose driving server died: roll back its journal and close it now instead of waiting.
  app.post('/chaos/runs/:id/recover', admin, async (req) => {
    const id = pid(req);
    const result = drivenRunIds(ctx).includes(id)
      ? await haltRun(ctx, id, actorOf(req), 'Recovered by an admin')
      : (await recoverRun(ctx, id, `Recovered by ${req.user!.name}`, { force: true }))
        ? 'recovered'
        : 'finished';
    await audit(ctx, req, 'recover', 'chaos_run', id, { result });
    return { result };
  });

  // ------------------------------------------------------------ proxy routes

  const routeView = (r: typeof chaosProxyRoutes.$inferSelect) => ({
    ...r,
    builtin: r.locationId === ctx.config.locationId,
    status: r.locationId === ctx.config.locationId ? serverProxyStatus(ctx, r.id) : null,
  });

  const checkRouteInput = async (input: RouteInput) => {
    const [loc] = await ctx.db.select({ id: locations.id, kind: locations.kind }).from(locations).where(eq(locations.id, input.locationId));
    if (!loc) throw badRequest(`Location "${input.locationId}" does not exist`);
    if (loc.id === ctx.config.locationId && ctx.config.organization) throw badRequest(PROXY_NEEDS_LOCATION);
    if (loc.kind === 'public' && loc.id !== ctx.config.locationId) throw badRequest('Proxy routes run on the Opsvorn server or a private location runner');
    await checkService(input.serviceId);
    checkRoute(input);
  };

  const routeInUse = async (routeId: string) => {
    const runs = await ctx.db.select({ plan: chaosRuns.plan }).from(chaosRuns).where(inArray(chaosRuns.status, [...LIVE_RUN_STATUSES]));
    return runs.some((r) => r.plan?.definition?.targets?.some((t) => t.selector.kind === 'proxy' && t.selector.routeIds.includes(routeId)));
  };

  app.get('/chaos/routes', viewer, async () => {
    const rows = await ctx.db.select().from(chaosProxyRoutes).orderBy(chaosProxyRoutes.name);
    return rows.map(routeView);
  });

  app.post('/chaos/routes', admin, async (req, reply) => {
    const body = parse(routeCreateSchema, req.body);
    await checkRouteInput(body);
    const [row] = await ctx.db
      .insert(chaosProxyRoutes)
      .values(body)
      .returning()
      .catch((err: unknown) => {
        throw uniqueRouteError(err);
      });
    await syncServerProxy(ctx, row!.id);
    await audit(ctx, req, 'create', 'chaos_route', row!.id, { name: row!.name, listen: `${row!.listenHost}:${row!.listenPort}`, upstream: row!.upstream });
    reply.code(201);
    return routeView(row!);
  });

  app.patch('/chaos/routes/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(routeUpdateSchema, req.body);
    const [current] = await ctx.db.select().from(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, id));
    if (!current) throw notFound('Proxy route');
    const merged: RouteInput = {
      name: body.name ?? current.name,
      protocol: body.protocol ?? (current.protocol as 'http' | 'tcp'),
      locationId: body.locationId ?? current.locationId,
      listenHost: body.listenHost ?? current.listenHost,
      listenPort: body.listenPort ?? current.listenPort,
      upstream: body.upstream ?? current.upstream,
      serviceId: body.serviceId !== undefined ? body.serviceId : current.serviceId,
      enabled: body.enabled ?? current.enabled,
    };
    await checkRouteInput(merged);
    const moves = merged.locationId !== current.locationId || merged.listenHost !== current.listenHost || merged.listenPort !== current.listenPort || merged.protocol !== current.protocol;
    if ((moves || !merged.enabled) && (await routeInUse(id))) throw conflict('A running experiment injects faults through this route; halt it first');
    const [row] = await ctx.db
      .update(chaosProxyRoutes)
      .set({ ...merged, updatedAt: new Date() })
      .where(eq(chaosProxyRoutes.id, id))
      .returning()
      .catch((err: unknown) => {
        throw uniqueRouteError(err);
      });
    await syncServerProxy(ctx, id);
    await audit(ctx, req, 'update', 'chaos_route', id, { fields: Object.keys(body) });
    return routeView(row!);
  });

  app.delete('/chaos/routes/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.select().from(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, id));
    if (!row) throw notFound('Proxy route');
    if (await routeInUse(id)) throw conflict('A running experiment injects faults through this route; halt it first');
    await ctx.db.delete(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, id));
    await syncServerProxy(ctx, id);
    await audit(ctx, req, 'delete', 'chaos_route', id, { name: row.name });
    reply.code(204);
  });

  // ------------------------------------------------------------ Kubernetes clusters

  const clusterView = (c: typeof chaosClusters.$inferSelect) => {
    const { token: _token, caCert, ...rest } = c;
    return { ...rest, hasCaCert: Boolean(caCert) };
  };

  app.get('/chaos/clusters', viewer, async () => {
    const rows = await ctx.db.select().from(chaosClusters).orderBy(chaosClusters.name);
    return rows.map(clusterView);
  });

  app.post('/chaos/clusters', admin, async (req, reply) => {
    const body = parse(clusterCreateSchema, req.body);
    checkNamespaces(body.namespaces);
    const [row] = await ctx.db
      .insert(chaosClusters)
      .values({ ...body, namespaces: [...new Set(body.namespaces)], token: sealValue(ctx.secret, body.token) })
      .returning();
    await audit(ctx, req, 'create', 'chaos_cluster', row!.id, { name: row!.name, apiUrl: row!.apiUrl });
    reply.code(201);
    return clusterView(row!);
  });

  app.patch('/chaos/clusters/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(clusterUpdateSchema, req.body);
    if (body.namespaces) checkNamespaces(body.namespaces);
    const { token, namespaces, ...rest } = body;
    const [row] = await ctx.db
      .update(chaosClusters)
      .set({
        ...rest,
        ...(namespaces ? { namespaces: [...new Set(namespaces)] } : {}),
        ...(token ? { token: sealValue(ctx.secret, token) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(chaosClusters.id, id))
      .returning();
    if (!row) throw notFound('Kubernetes cluster');
    await audit(ctx, req, 'update', 'chaos_cluster', id, { fields: Object.keys(body) });
    return clusterView(row);
  });

  app.delete('/chaos/clusters/:id', admin, async (req, reply) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(chaosClusters).where(eq(chaosClusters.id, id)).returning();
    if (!row) throw notFound('Kubernetes cluster');
    await audit(ctx, req, 'delete', 'chaos_cluster', id, { name: row.name });
    reply.code(204);
  });

  // Connection test: reads the API server version with the stored credentials (read-only).
  app.post('/chaos/clusters/:id/test', admin, async (req) => {
    const id = pid(req);
    const cfg = await clusterConfig(ctx, id);
    let version: string | null = null;
    let error: string | null = null;
    try {
      const kube = new KubeClient(cfg, 8000);
      version = await kube.version();
      for (const namespace of cfg.namespaces) {
        const missing = await kube.missingAccess(namespace);
        if (missing.length) {
          error = noAccess(namespace, missing);
          break;
        }
      }
    } catch (err) {
      error = errorMessage(err);
    }
    await ctx.db.update(chaosClusters).set({ lastCheckedAt: new Date(), lastError: error }).where(eq(chaosClusters.id, id));
    return { ok: !error, version, error };
  });

  // ------------------------------------------------------------ paging fire drills

  const loadDrill = async (id: string) => {
    const [d] = await ctx.db.select().from(chaosDrills).where(eq(chaosDrills.id, id));
    if (!d) throw notFound('Drill');
    return d;
  };

  const drillOut = async (d: DrillRow) => {
    const [names, last] = await Promise.all([
      serviceNames(ctx, [d.serviceId]),
      d.lastRunId ? ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.id, d.lastRunId)) : Promise.resolve([] as DrillRunRow[]),
    ]);
    return { ...d, serviceName: names.get(d.serviceId) ?? null, lastRun: last[0] ? drillRunSummary(last[0]) : null };
  };

  app.get('/chaos/drills', viewer, async () => {
    const rows = await ctx.db.select().from(chaosDrills).orderBy(chaosDrills.name).limit(500);
    const lastIds = rows.flatMap((r) => (r.lastRunId ? [r.lastRunId] : []));
    const [names, lastRuns] = await Promise.all([
      serviceNames(ctx, rows.map((r) => r.serviceId)),
      lastIds.length ? ctx.db.select().from(chaosDrillRuns).where(inArray(chaosDrillRuns.id, lastIds)) : Promise.resolve([] as DrillRunRow[]),
    ]);
    return rows.map((d) => {
      const last = lastRuns.find((r) => r.id === d.lastRunId);
      return { ...d, serviceName: names.get(d.serviceId) ?? null, lastRun: last ? drillRunSummary(last) : null };
    });
  });

  app.post('/chaos/drills', responder, async (req, reply) => {
    const body = parse(drillCreateSchema, req.body);
    await checkService(body.serviceId);
    const err = scheduleError(body.scheduleCron, body.scheduleTimezone, body.scheduleEnabled);
    if (err) throw badRequest(err);
    const [row] = await ctx.db
      .insert(chaosDrills)
      .values({ ...body, nextRunAt: nextRun(body.scheduleCron, body.scheduleTimezone, body.scheduleEnabled), createdBy: req.user!.id })
      .returning();
    await audit(ctx, req, 'create', 'chaos_drill', row!.id, { name: row!.name, serviceId: row!.serviceId });
    reply.code(201);
    return drillOut(row!);
  });

  app.get('/chaos/drills/:id', viewer, async (req) => {
    const d = await loadDrill(pid(req));
    const [base, runs, readiness] = await Promise.all([
      drillOut(d),
      ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.drillId, d.id)).orderBy(desc(chaosDrillRuns.startedAt)).limit(25),
      pagingReadiness(ctx, d.serviceId).catch(() => null),
    ]);
    return { ...base, runs: runs.map(drillRunSummary), readiness };
  });

  app.patch('/chaos/drills/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(drillUpdateSchema, req.body);
    const d = await loadDrill(id);
    if (body.serviceId) await checkService(body.serviceId);
    const cron = body.scheduleCron !== undefined ? body.scheduleCron : d.scheduleCron;
    const tz = body.scheduleTimezone ?? d.scheduleTimezone;
    const enabled = body.scheduleEnabled ?? d.scheduleEnabled;
    const err = scheduleError(cron, tz, enabled);
    if (err) throw badRequest(err);
    const [row] = await ctx.db
      .update(chaosDrills)
      .set({ ...body, nextRunAt: nextRun(cron, tz, enabled), updatedAt: new Date() })
      .where(eq(chaosDrills.id, id))
      .returning();
    if (!row) throw notFound('Drill');
    await audit(ctx, req, 'update', 'chaos_drill', id, { fields: Object.keys(body) });
    return drillOut(row);
  });

  app.delete('/chaos/drills/:id', responder, async (req, reply) => {
    const d = await loadDrill(pid(req));
    const running = await ctx.db
      .select({ id: chaosDrillRuns.id })
      .from(chaosDrillRuns)
      .where(and(eq(chaosDrillRuns.drillId, d.id), eq(chaosDrillRuns.status, 'running')));
    for (const r of running) await stopDrill(ctx, r.id, actorOf(req));
    await ctx.db.delete(chaosDrills).where(eq(chaosDrills.id, d.id));
    await audit(ctx, req, 'delete', 'chaos_drill', d.id, { name: d.name });
    reply.code(204);
  });

  app.post('/chaos/drills/:id/run', responder, async (req, reply) => {
    const id = pid(req);
    const run = await startDrill(ctx, id, { trigger: 'manual', user: actorOf(req) });
    await audit(ctx, req, 'run', 'chaos_drill', id, { runId: run.id });
    reply.code(201);
    return run;
  });

  app.get('/chaos/drill-runs/:id', viewer, async (req) => {
    const [run] = await ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.id, pid(req)));
    if (!run) throw notFound('Drill run');
    const [[drill], names] = await Promise.all([
      ctx.db.select({ name: chaosDrills.name, ackTargetSec: chaosDrills.ackTargetSec }).from(chaosDrills).where(eq(chaosDrills.id, run.drillId)),
      serviceNames(ctx, [run.serviceId]),
    ]);
    // A running drill's report is rebuilt on read so pages and acks show up as they happen.
    const report = run.status === 'running' ? await buildDrillReport(ctx, run, null) : run.report;
    return { ...run, report, drillName: drill?.name ?? null, ackTargetSec: drill?.ackTargetSec ?? null, serviceName: run.serviceId ? (names.get(run.serviceId) ?? null) : null };
  });

  app.post('/chaos/drill-runs/:id/stop', responder, async (req) => {
    const id = pid(req);
    const run = await stopDrill(ctx, id, actorOf(req));
    if (!run) throw conflict('The drill is not running');
    await audit(ctx, req, 'stop', 'chaos_drill_run', id);
    return run;
  });

  // Who a page on this service would reach right now, and what would stop it.
  app.get('/chaos/readiness', viewer, async (req) => {
    const q = parse(z.object({ serviceId: zId }), req.query);
    return pagingReadiness(ctx, q.serviceId);
  });

  // ------------------------------------------------------------ game days

  const loadGameday = async (id: string) => {
    const [g] = await ctx.db.select().from(chaosGamedays).where(eq(chaosGamedays.id, id));
    if (!g) throw notFound('Game day');
    return g;
  };

  const checkPeople = async (ids: Array<string | null | undefined>) => {
    const want = [...new Set(ids.filter((x): x is string => Boolean(x)))];
    if (!want.length) return;
    const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, want));
    const missing = want.find((id) => !found.some((f) => f.id === id));
    if (missing) throw badRequest(`Unknown user ${missing}`);
  };

  const gamedaySummary = (g: GamedayRow, people: Map<string, string>) => {
    const { timeline, report: _report, ...rest } = g;
    return {
      ...rest,
      facilitatorName: g.facilitatorId ? (people.get(g.facilitatorId) ?? null) : null,
      notes: timeline.filter((n) => n.kind === 'note').length,
      done: g.items.filter((i) => i.runId || i.status === 'skipped').length,
    };
  };

  const gamedayOut = async (g: GamedayRow) => {
    const [people, runs, drillRunRows] = await Promise.all([
      userNames(ctx, [...g.participants, g.facilitatorId]),
      ctx.db.select().from(chaosRuns).where(eq(chaosRuns.gamedayId, g.id)).orderBy(chaosRuns.createdAt),
      ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.gamedayId, g.id)).orderBy(chaosDrillRuns.startedAt),
    ]);
    return {
      ...g,
      report: reportOf(g),
      facilitatorName: g.facilitatorId ? (people.get(g.facilitatorId) ?? null) : null,
      people: g.participants.map((id) => ({ id, name: people.get(id) ?? 'Unknown user' })),
      runs: runs.map((r) => runSummary(runSnapshot(ctx, r.id) ?? r)),
      drillRuns: drillRunRows.map(drillRunSummary),
    };
  };

  app.get('/chaos/gamedays', viewer, async () => {
    const rows = await ctx.db.select().from(chaosGamedays).orderBy(desc(chaosGamedays.createdAt)).limit(200);
    const people = await userNames(ctx, rows.map((g) => g.facilitatorId));
    return rows.map((g) => gamedaySummary(g, people));
  });

  app.post('/chaos/gamedays', responder, async (req, reply) => {
    const body = parse(gamedayCreateSchema, req.body);
    await checkPeople([...body.participants, body.facilitatorId]);
    const items = await resolveGamedayItems(ctx, body.items);
    const checklist = normalizeChecklist(body.checklist ?? DEFAULT_CHECKLIST.map((text) => ({ text })));
    const [row] = await ctx.db
      .insert(chaosGamedays)
      .values({
        name: body.name,
        description: body.description,
        scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null,
        facilitatorId: body.facilitatorId ?? req.user!.id,
        participants: [...new Set(body.participants)],
        checklist,
        items,
        createdBy: req.user!.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'chaos_gameday', row!.id, { name: row!.name });
    reply.code(201);
    return gamedayOut(row!);
  });

  app.get('/chaos/gamedays/:id', viewer, async (req) => gamedayOut(await loadGameday(pid(req))));

  app.patch('/chaos/gamedays/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(gamedayUpdateSchema, req.body);
    await checkPeople([...(body.participants ?? []), body.facilitatorId]);
    const row = await ctx.mutex.run(`chaos:gameday:${id}`, async () => {
      const g = await loadGameday(id);
      if (g.status === 'completed' || g.status === 'cancelled') throw conflict(`This game day is ${g.status}`);
      let items = g.items;
      if (body.items) {
        items = await resolveGamedayItems(ctx, body.items, g.items);
        const dropped = g.items.find((i) => i.runId && !items.some((n) => n.id === i.id));
        if (dropped) throw conflict(`"${dropped.name}" already ran and can't be removed`);
      }
      const [updated] = await ctx.db
        .update(chaosGamedays)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.scheduledAt !== undefined ? { scheduledAt: body.scheduledAt ? new Date(body.scheduledAt) : null } : {}),
          ...(body.facilitatorId !== undefined ? { facilitatorId: body.facilitatorId } : {}),
          ...(body.participants ? { participants: [...new Set(body.participants)] } : {}),
          ...(body.checklist ? { checklist: normalizeChecklist(body.checklist, g.checklist) } : {}),
          items,
          updatedAt: new Date(),
        })
        .where(eq(chaosGamedays.id, id))
        .returning();
      return updated!;
    });
    await audit(ctx, req, 'update', 'chaos_gameday', id, { fields: Object.keys(body) });
    return gamedayOut(row);
  });

  app.delete('/chaos/gamedays/:id', responder, async (req, reply) => {
    const g = await loadGameday(pid(req));
    if (g.status === 'running') throw conflict('End the game day before deleting it');
    await ctx.db.delete(chaosGamedays).where(eq(chaosGamedays.id, g.id));
    await audit(ctx, req, 'delete', 'chaos_gameday', g.id, { name: g.name });
    reply.code(204);
  });

  app.post('/chaos/gamedays/:id/start', responder, async (req) => {
    const g = await startGameday(ctx, pid(req), actorOf(req));
    await audit(ctx, req, 'start', 'chaos_gameday', g.id);
    return gamedayOut(g);
  });

  // Game days advance by hand: this runs the next queued item (or the one named).
  app.post('/chaos/gamedays/:id/run-next', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ itemId: z.string().max(100).nullable().default(null) }), req.body ?? {});
    const g = await runGamedayItem(ctx, id, body.itemId, actorOf(req));
    await audit(ctx, req, 'run_item', 'chaos_gameday', id, { itemId: body.itemId });
    return gamedayOut(g);
  });

  app.post('/chaos/gamedays/:id/items/:itemId/skip', responder, async (req) => {
    const { id, itemId } = parse(z.object({ id: zId, itemId: z.string().min(1).max(100) }), req.params);
    const g = await skipGamedayItem(ctx, id, itemId, actorOf(req));
    await audit(ctx, req, 'skip_item', 'chaos_gameday', id, { itemId });
    return gamedayOut(g);
  });

  app.post('/chaos/gamedays/:id/notes', responder, async (req) => {
    const body = parse(z.object({ text: z.string().max(4000) }), req.body);
    return gamedayOut(await addGamedayNote(ctx, pid(req), body.text, actorOf(req)));
  });

  app.post('/chaos/gamedays/:id/checklist/:itemId', responder, async (req) => {
    const { id, itemId } = parse(z.object({ id: zId, itemId: z.string().min(1).max(100) }), req.params);
    const body = parse(z.object({ done: z.boolean() }), req.body);
    return gamedayOut(await setChecklistItem(ctx, id, itemId, body.done, actorOf(req)));
  });

  app.post('/chaos/gamedays/:id/finish', responder, async (req) => {
    const body = parse(z.object({ outcome: z.enum(['completed', 'cancelled']).default('completed') }), req.body ?? {});
    const g = await finishGameday(ctx, pid(req), body.outcome, actorOf(req));
    await audit(ctx, req, body.outcome === 'completed' ? 'finish' : 'cancel', 'chaos_gameday', g.id);
    return gamedayOut(g);
  });

  app.post('/chaos/gamedays/:id/report', responder, async (req) => gamedayOut(await regenerateReport(ctx, pid(req))));

  app.patch('/chaos/gamedays/:id/report', responder, async (req) => {
    const id = pid(req);
    const body = parse(reportUpdateSchema, req.body);
    const row = await ctx.mutex.run(`chaos:gameday:${id}`, async () => {
      const g = await loadGameday(id);
      const current = reportOf(g) ?? { summary: '', whatBroke: '', fired: [], missed: [], actionItems: [], generatedAt: null };
      const [updated] = await ctx.db
        .update(chaosGamedays)
        .set({
          report: {
            ...current,
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...(body.whatBroke !== undefined ? { whatBroke: body.whatBroke } : {}),
            ...(body.actionItems ? { actionItems: body.actionItems.map((a) => ({ id: a.id || randomUUID(), text: a.text, owner: a.owner || undefined, done: a.done })) } : {}),
          },
          updatedAt: new Date(),
        })
        .where(eq(chaosGamedays.id, id))
        .returning();
      return updated!;
    });
    await audit(ctx, req, 'update_report', 'chaos_gameday', id);
    return gamedayOut(row);
  });

  // ------------------------------------------------------------ resilience score

  app.get('/chaos/score', viewer, async (req) => {
    const q = parse(z.object({ serviceId: zId.optional(), days: z.string().optional() }), req.query);
    return computeScores(ctx, { serviceId: q.serviceId, days: clampInt(q.days, 90, 1, 365) });
  });

  // ------------------------------------------------------------ runner protocol (runner token)

  const authRunner = async (req: FastifyRequest) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer vgr_')) throw unauthorized('Runner token required');
    const [loc] = await ctx.db.select({ id: locations.id }).from(locations).where(eq(locations.tokenHash, sha256(header.slice(7).trim())));
    if (!loc) throw unauthorized('Invalid runner token');
    return loc;
  };

  // Faults on a runner renew their lease here; any doubt tells the runner to revert.
  app.post('/chaos/lease', async (req) => {
    const loc = await authRunner(req);
    const body = parse(z.object({ token: z.string().min(1).max(4000) }), req.body);
    return checkLease(ctx, body.token, loc.id);
  });

  // The proxy routes a runner serves, so it can open their listeners ahead of any fault.
  app.get('/chaos/runner/routes', async (req) => {
    const loc = await authRunner(req);
    const rows = await ctx.db
      .select()
      .from(chaosProxyRoutes)
      .where(and(eq(chaosProxyRoutes.locationId, loc.id), eq(chaosProxyRoutes.enabled, true)));
    return { routes: rows.map(routeSpec) };
  });
};

/** No root-level routes: the runner protocol lives under /api/v1/chaos with runner-token auth. */
export const chaosRootRoutes: Routes = () => {};
