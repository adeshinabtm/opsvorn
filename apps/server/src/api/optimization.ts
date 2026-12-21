// Resource optimization (rightsizing) API under /api/v1/optimization: workload recommendations,
// patches and pull requests, applying and reverting changes with post-apply verification, idle
// nodes and pool packing, policies, settings and uploaded snapshots.
//
// Roles: viewers read; responders run, apply, revert, dismiss and manage policies; admins manage
// settings (including the write-only GitHub token) and snapshots.
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, rightsizingPolicies, services } from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import {
  CPU_LIMIT_POLICIES,
  CPU_PERCENTILES,
  MEMORY_PERCENTILES,
  OPT_MODES,
  OPT_RISKS,
  PATCH_FORMATS,
  WORKLOAD_KINDS,
  type OptPolicyInput,
} from '../shared/optimization';
import { applyRecommendation, markApplied, pullRequestFor, revertChange, setDismissed } from '../telemetry/optimization/apply';
import { startRun } from '../telemetry/optimization/engine';
import { renderPatch } from '../telemetry/optimization/patch';
import { cleanMatch, listPolicies, policyMatches, policyValues, toPolicy } from '../telemetry/optimization/policies';
import { createSnapshot, deleteSnapshot, snapshotFiles } from '../telemetry/optimization/snapshots';
import {
  getChange,
  getRecommendation,
  getRun,
  getSettings,
  getWorkloadDetail,
  listChanges,
  listNodes,
  listRecommendations,
  listRuns,
  listSnapshots,
  overview,
  saveSettings,
} from '../telemetry/optimization/store';
import { verifyChange } from '../telemetry/optimization/verify';
import { audit, parse, pid, type Routes, zId } from './helpers';

// ---------------------------------------------------------------- schemas

const zText = (max: number) => z.string().trim().max(max);
const zCsv = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => (v === undefined ? undefined : (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean)));

const zWorkloadQuery = z.object({
  cluster: zText(200).optional(),
  namespace: zText(200).optional(),
  kind: z.enum(WORKLOAD_KINDS).optional(),
  action: zCsv,
  status: z.enum(['open', 'applied', 'dismissed', 'all']).optional(),
  risk: z.enum(OPT_RISKS).optional(),
  q: zText(200).optional(),
  sort: z.enum(['savings', 'cost', 'risk', 'name', 'efficiency', 'confidence']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const zGlobList = z.array(zText(200)).max(50).optional();

const zMatch = z
  .object({
    clusters: zGlobList,
    namespaces: zGlobList,
    workloads: zGlobList,
    labels: z.record(zText(200), zText(200)).optional(),
  })
  .default({});

const zPolicy = z.object({
  name: z.string().trim().min(1, 'A name is required').max(200),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(100_000).default(100),
  match: zMatch,
  exclude: z.boolean().default(false),
  mode: z.enum(OPT_MODES).nullable().default(null),
  cpuPercentile: z.enum(CPU_PERCENTILES).nullable().default(null),
  memoryPercentile: z.enum(MEMORY_PERCENTILES).nullable().default(null),
  cpuHeadroomPct: z.number().min(0).max(500).nullable().default(null),
  memoryHeadroomPct: z.number().min(0).max(500).nullable().default(null),
  minCpu: z.number().min(0).max(256).nullable().default(null),
  minMemory: z.number().int().min(0).max(2 ** 40).nullable().default(null),
  cpuLimitPolicy: z.enum(CPU_LIMIT_POLICIES).nullable().default(null),
  cpuLimitRatio: z.number().min(1).max(20).nullable().default(null),
  autoApply: z.enum(['off', 'dry_run']).default('off'),
});

const zSettings = z
  .object({
    windowDays: z.number().int().min(1).max(90),
    minDataDays: z.number().int().min(1).max(90),
    mode: z.enum(OPT_MODES),
    latencyCpuPercentile: z.enum(CPU_PERCENTILES),
    latencyLabel: zText(200),
    cpuLimitPolicy: z.enum(CPU_LIMIT_POLICIES),
    cpuLimitRatio: z.number().min(1).max(20),
    memoryLimitSafetyPct: z.number().min(0).max(200),
    throttlingThresholdPct: z.number().min(0.1).max(100),
    startupMinutes: z.number().int().min(0).max(240),
    minCpu: z.number().min(0.001).max(64),
    minMemory: z.number().int().min(2 ** 20).max(2 ** 40),
    minChangePct: z.number().min(0).max(90),
    idleCpuCores: z.number().min(0).max(4),
    idleDays: z.number().int().min(1).max(90),
    nodeIdleCpuPct: z.number().min(0).max(100),
    nodeIdleMemPct: z.number().min(0).max(100),
    targetPackingPct: z.number().min(10).max(100),
    verificationHours: z.number().min(1).max(24 * 14),
    alertServiceId: zId.nullable(),
    channelIds: z.array(zId).max(20),
    pullRequest: z
      .object({
        provider: z.enum(['draft', 'github']),
        apiUrl: z.string().trim().url().max(500).refine((u) => /^https?:\/\//.test(u), 'Expected an http(s) URL'),
        repo: zText(200).refine((r) => r === '' || /^[\w.-]+\/[\w.-]+$/.test(r), 'Expected owner/repo'),
        baseBranch: z.string().trim().min(1).max(200),
      })
      .partial(),
    autoApply: z.enum(['off', 'dry_run']),
    recomputeHours: z.number().min(1).max(24 * 7),
  })
  .partial()
  .extend({ githubToken: z.string().trim().max(500).nullable().optional() });

const zRepoFile = z.object({ path: z.string().trim().min(1).max(500), content: z.string().max(5 * 2 ** 20) });

const zSnapshot = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manifests'), name: zText(200).optional(), cluster: z.string().trim().min(1, 'Name the cluster').max(200), content: z.unknown() }),
  z.object({ kind: z.literal('repo'), name: zText(200).optional(), cluster: zText(200).optional(), files: z.array(zRepoFile).min(1).max(500) }),
]);

const SNAPSHOT_BODY_LIMIT = 30 * 2 ** 20;
const RUN_WAIT_MS = 20_000;

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- routes

export const optimizationRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const user = (req: { user: { id: string; name: string } | null }) => ({ userId: req.user?.id ?? null, userName: req.user?.name ?? null });

  app.get('/optimization/overview', viewer, async () => overview(ctx));

  // ---- workloads

  app.get('/optimization/workloads', viewer, async (req) => listRecommendations(ctx, parse(zWorkloadQuery, req.query)));
  app.get('/optimization/workloads/:id', viewer, async (req) => getWorkloadDetail(ctx, pid(req)));

  app.get('/optimization/workloads/:id/patch', viewer, async (req) => {
    const { format } = parse(z.object({ format: z.enum(PATCH_FORMATS).default('patch') }), req.query);
    const rec = await getRecommendation(ctx, pid(req));
    const ext = format === 'kubectl' ? 'sh' : 'yaml';
    return { format, content: renderPatch(rec, format), filename: `${rec.namespace}-${rec.name}-${format}.${ext}` };
  });

  app.post('/optimization/workloads/:id/apply', responder, async (req, reply) => {
    const body = parse(z.object({ method: z.enum(['patch', 'kubectl', 'helm', 'manual']).default('manual'), note: zText(2000).optional() }), req.body);
    const change = await applyRecommendation(ctx, pid(req), { ...user(req), method: body.method, note: body.note ?? null });
    await audit(ctx, req, 'optimization.apply', 'rightsizing_change', change.id, { workload: change.key, method: change.method });
    return reply.code(201).send(change);
  });

  app.post('/optimization/workloads/:id/pull-request', responder, async (req, reply) => {
    const body = parse(
      z.object({ open: z.boolean().default(false), branch: z.string().trim().max(200).regex(/^[\w./-]+$/, 'Invalid branch name').optional() }),
      req.body,
    );
    const result = await pullRequestFor(ctx, pid(req), { open: body.open, branch: body.branch, userId: req.user?.id ?? null });
    if (!body.open) return result;
    await audit(ctx, req, 'optimization.pull_request', 'rightsizing_change', result.change?.id, { provider: result.pullRequest.provider, url: result.pullRequest.url });
    return reply.code(201).send(result);
  });

  app.post('/optimization/workloads/:id/dismiss', responder, async (req) => {
    const { reason } = parse(z.object({ reason: zText(1000).optional() }), req.body);
    const rec = await setDismissed(ctx, pid(req), true, { userId: req.user?.id ?? null, reason });
    await audit(ctx, req, 'optimization.dismiss', 'rightsizing_recommendation', rec.id, { workload: rec.key });
    return rec;
  });

  app.post('/optimization/workloads/:id/reopen', responder, async (req) => {
    const rec = await setDismissed(ctx, pid(req), false, { userId: req.user?.id ?? null });
    await audit(ctx, req, 'optimization.reopen', 'rightsizing_recommendation', rec.id, { workload: rec.key });
    return rec;
  });

  // ---- runs

  app.post('/optimization/run', responder, async (req, reply) => {
    const started = await startRun(ctx, { trigger: 'manual' });
    await audit(ctx, req, 'optimization.run', 'rightsizing_run', started.id);
    const run = await within(started.done, RUN_WAIT_MS);
    if (run) return run;
    return reply.code(202).send(await getRun(ctx, started.id));
  });

  app.get('/optimization/runs', viewer, async (req) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
    return { runs: await listRuns(ctx, limit) };
  });
  app.get('/optimization/runs/:id', viewer, async (req) => getRun(ctx, pid(req)));

  // ---- nodes

  app.get('/optimization/nodes', viewer, async (req) => {
    const q = parse(z.object({ cluster: zText(200).optional(), pool: zText(200).optional(), state: z.enum(['idle', 'underutilized', 'ok', 'unknown']).optional() }), req.query);
    return listNodes(ctx, q);
  });

  // ---- changes

  app.get('/optimization/changes', viewer, async (req) => {
    const q = parse(
      z.object({
        status: z.enum(['applied', 'proposed', 'reverted']).optional(),
        verify: z.enum(['watching', 'ok', 'regressed', 'insufficient_data', 'skipped']).optional(),
        cluster: zText(200).optional(),
        key: zText(800).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      req.query,
    );
    return { changes: await listChanges(ctx, q) };
  });
  app.get('/optimization/changes/:id', viewer, async (req) => getChange(ctx, pid(req)));

  app.post('/optimization/changes/:id/verify', responder, async (req) => {
    const change = await verifyChange(ctx, pid(req));
    await audit(ctx, req, 'optimization.verify', 'rightsizing_change', change.id, { status: change.verification.status });
    return change;
  });

  app.post('/optimization/changes/:id/revert', responder, async (req, reply) => {
    const { note } = parse(z.object({ note: zText(2000).optional() }), req.body);
    const change = await revertChange(ctx, pid(req), { ...user(req), note: note ?? null });
    await audit(ctx, req, 'optimization.revert', 'rightsizing_change', change.id, { revertOf: change.revertOf, workload: change.key });
    return reply.code(201).send(change);
  });

  app.post('/optimization/changes/:id/mark-applied', responder, async (req) => {
    const change = await markApplied(ctx, pid(req), req.user?.id ?? null);
    await audit(ctx, req, 'optimization.mark_applied', 'rightsizing_change', change.id, { workload: change.key });
    return change;
  });

  // ---- policies

  app.get('/optimization/policies', viewer, async () => ({ policies: await listPolicies(ctx) }));

  app.post('/optimization/policies', responder, async (req, reply) => {
    const input = parse(zPolicy, req.body) as OptPolicyInput;
    const [row] = await ctx.db
      .insert(rightsizingPolicies)
      .values({ ...policyValues(input), createdBy: req.user?.id ?? null })
      .returning();
    await audit(ctx, req, 'optimization.policy.create', 'rightsizing_policy', row!.id, { name: row!.name });
    return reply.code(201).send(toPolicy(row!));
  });

  app.put('/optimization/policies/:id', responder, async (req) => {
    const id = pid(req);
    const input = parse(zPolicy, req.body) as OptPolicyInput;
    const [row] = await ctx.db
      .update(rightsizingPolicies)
      .set({ ...policyValues(input), updatedAt: new Date() })
      .where(eq(rightsizingPolicies.id, id))
      .returning();
    if (!row) throw notFound('Policy');
    await audit(ctx, req, 'optimization.policy.update', 'rightsizing_policy', id, { name: row.name });
    return toPolicy(row);
  });

  app.delete('/optimization/policies/:id', responder, async (req, reply) => {
    const id = pid(req);
    const gone = await ctx.db.delete(rightsizingPolicies).where(eq(rightsizingPolicies.id, id)).returning({ name: rightsizingPolicies.name });
    if (!gone.length) throw notFound('Policy');
    await audit(ctx, req, 'optimization.policy.delete', 'rightsizing_policy', id, { name: gone[0]!.name });
    return reply.code(204).send();
  });

  /** Workloads (from the latest recommendations) that a match would select. */
  app.post('/optimization/policies/preview', viewer, async (req) => {
    const { match } = parse(z.object({ match: zMatch }), req.body);
    const m = cleanMatch(match);
    const { workloads } = await listRecommendations(ctx, { status: 'all', sort: 'name', limit: 500 });
    const hits = workloads.filter((w) => policyMatches(m, w));
    return { matched: hits.length, total: workloads.length, sample: hits.slice(0, 20).map((w) => ({ id: w.id, cluster: w.cluster, namespace: w.namespace, kind: w.kind, name: w.name })) };
  });

  // ---- settings

  app.get('/optimization/settings', viewer, async () => getSettings(ctx));

  app.put('/optimization/settings', admin, async (req) => {
    const { githubToken, ...patch } = parse(zSettings, req.body);
    const current = await getSettings(ctx);
    const windowDays = patch.windowDays ?? current.windowDays;
    const minDataDays = patch.minDataDays ?? current.minDataDays;
    if (minDataDays > windowDays) throw badRequest('Minimum data days cannot exceed the analysis window.');
    if (patch.alertServiceId) {
      const [s] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, patch.alertServiceId));
      if (!s) throw badRequest('Unknown on-call service');
    }
    if (patch.channelIds?.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels);
      const known = new Set(found.map((c) => c.id));
      const missing = patch.channelIds.find((id) => !known.has(id));
      if (missing) throw badRequest(`Unknown channel ${missing}`);
    }
    const saved = await saveSettings(ctx, patch, githubToken, req.user?.id ?? null);
    const pr = saved.pullRequest;
    if (pr.provider === 'github' && (!pr.repo || !pr.tokenSet)) {
      // Saved anyway: the pull request endpoint explains what is missing when it is used.
      ctx.log.debug('rightsizing: GitHub pull requests need a repository and a token');
    }
    await audit(ctx, req, 'optimization.settings', 'rightsizing_settings', 'default', {
      keys: Object.keys(patch),
      token: githubToken === undefined ? 'unchanged' : githubToken ? 'set' : 'cleared',
    });
    return saved;
  });

  // ---- snapshots

  app.get('/optimization/snapshots', viewer, async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(['manifests', 'repo']).optional() }), req.query);
    return { snapshots: await listSnapshots(ctx, kind) };
  });
  app.get('/optimization/snapshots/:id', viewer, async (req) => snapshotFiles(ctx, pid(req)));

  app.post('/optimization/snapshots', { ...admin, bodyLimit: SNAPSHOT_BODY_LIMIT }, async (req, reply) => {
    const input = parse(zSnapshot, req.body);
    const result = await createSnapshot(ctx, input, req.user?.id ?? null);
    await audit(ctx, req, 'optimization.snapshot.create', 'rightsizing_snapshot', result.snapshot.id, {
      kind: result.snapshot.kind,
      cluster: result.snapshot.cluster,
      objects: result.snapshot.objects,
      files: result.snapshot.files,
    });
    return reply.code(201).send(result);
  });

  app.delete('/optimization/snapshots/:id', admin, async (req, reply) => {
    const id = pid(req);
    await deleteSnapshot(ctx, id);
    await audit(ctx, req, 'optimization.snapshot.delete', 'rightsizing_snapshot', id);
    return reply.code(204).send();
  });
};

/** Root-level routes: none (everything is under /api/v1/optimization). */
export const optimizationRootRoutes: Routes = () => {};
