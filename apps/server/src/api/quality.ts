import { eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { qualityRules, qualityRuns, workflows } from '../db/schema';
import { badRequest, notFound } from '../lib/util';
import { coverageDetail, coverageFile, coverageRepos, listReports } from '../quality/reports';
import { listRules, zGateRule, type GateRuleValues } from '../quality/rules';
import { advanceRun, cancelRun, listRuns, loadRun, presentRun, startRun } from '../quality/runs';
import { GATE_LIMITS, GATE_STAGES, type GateSubject, type QualityOverview } from '../shared/quality';
import { normalizeRepo } from '../telemetry/devtools/repo';
import { repoPathKey } from '../telemetry/devtools/sources';
import { audit, clampInt, parse, pid, type Routes } from './helpers';

const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
const sha = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{7,64}$/, 'must be a commit id')
  .nullish()
  .transform((v) => v ?? null);

const zStart = z
  .object({
    stage: z.enum(GATE_STAGES).default('build'),
    repo: text(500),
    sha,
    branch: text(300),
    base: sha,
    pr: z.number().int().positive().nullish().transform((v) => v ?? null),
    service: text(200),
    env: text(200),
    version: text(200),
  })
  .refine((r) => r.stage !== 'build' || (r.repo && r.sha), 'A check before deploying needs "repo" and "sha"')
  .refine((r) => r.stage !== 'deployment' || r.service || r.repo, 'A check after deploying needs "service" or "repo"');

const zRunQuery = z.object({
  stage: z.enum(GATE_STAGES).optional().catch(undefined),
  status: z.enum(['running', 'passed', 'failed', 'cancelled']).optional().catch(undefined),
  repo: z.string().max(300).optional(),
  service: z.string().max(200).optional(),
  before: z.iso.datetime().optional().catch(undefined),
});

/** Quality gates and code coverage. */
export const qualityRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  app.get('/quality/overview', viewer, async (req): Promise<QualityOverview> => {
    const days = clampInt((req.query as { days?: string }).days, 7, 1, 90);
    const [[runs], [rules], repos] = await Promise.all([
      ctx.db
        .select({
          runs: sql<number>`count(*)::int`,
          passed: sql<number>`(count(*) filter (where ${qualityRuns.status} = 'passed'))::int`,
          failed: sql<number>`(count(*) filter (where ${qualityRuns.status} = 'failed'))::int`,
          running: sql<number>`(count(*) filter (where ${qualityRuns.status} = 'running'))::int`,
        })
        .from(qualityRuns)
        .where(gte(qualityRuns.startedAt, new Date(Date.now() - days * 86_400_000))),
      ctx.db.select({ n: sql<number>`count(*)::int` }).from(qualityRules).where(eq(qualityRules.enabled, true)),
      coverageRepos(ctx),
    ]);
    return { days, ...runs!, rules: rules!.n, repos: repos.length };
  });

  app.get('/quality/rules', viewer, async () => ({ items: await listRules(ctx) }));

  const checked = async (body: unknown): Promise<GateRuleValues> => {
    const rule = parse(zGateRule, body);
    if (rule.workflowId) {
      const [found] = await ctx.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.id, rule.workflowId));
      if (!found) throw badRequest('That workflow no longer exists');
    }
    return rule;
  };

  app.post('/quality/rules', responder, async (req, reply) => {
    const values = await checked(req.body);
    const [n] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(qualityRules);
    if (n!.n >= GATE_LIMITS.rules) throw badRequest(`At most ${GATE_LIMITS.rules} rules`);
    const [row] = await ctx.db.insert(qualityRules).values(values).returning();
    await audit(ctx, req, 'quality_rule.create', 'quality_rule', row!.id, { name: row!.name });
    return reply.code(201).send((await listRules(ctx)).find((r) => r.id === row!.id));
  });

  app.put('/quality/rules/:id', responder, async (req) => {
    const values = await checked(req.body);
    const [row] = await ctx.db.update(qualityRules).set({ ...values, updatedAt: new Date() }).where(eq(qualityRules.id, pid(req))).returning();
    if (!row) throw notFound('Rule');
    await audit(ctx, req, 'quality_rule.update', 'quality_rule', row.id, { name: row.name, enabled: row.enabled });
    return (await listRules(ctx)).find((r) => r.id === row.id);
  });

  app.delete('/quality/rules/:id', responder, async (req, reply) => {
    const [row] = await ctx.db.delete(qualityRules).where(eq(qualityRules.id, pid(req))).returning();
    if (!row) throw notFound('Rule');
    await audit(ctx, req, 'quality_rule.delete', 'quality_rule', row.id, { name: row.name });
    return reply.code(204).send();
  });

  app.get('/quality/runs', viewer, async (req) => {
    const q = parse(zRunQuery, req.query);
    const limit = clampInt((req.query as { limit?: string }).limit, 50, 1, 200);
    return { items: await listRuns(ctx, { ...q, before: q.before ? new Date(q.before) : undefined, limit }) };
  });

  app.post('/quality/runs', responder, async (req, reply) => {
    const { stage, ...input } = parse(zStart, req.body);
    if (input.repo && !normalizeRepo(input.repo) && !repoPathKey(input.repo)) throw badRequest('"repo" must be the address of a repository, or owner/name');
    const subject: GateSubject = { ...input, repo: input.repo && repoPathKey(input.repo) };
    const row = await startRun(ctx, { stage, subject, source: req.headers['x-opsvorn-client']?.toString().startsWith('opsvornctl') ? 'cli' : 'api' });
    return reply.code(201).send(presentRun(ctx, row!));
  });

  app.get('/quality/runs/:id', viewer, async (req) => {
    const row = await loadRun(ctx, pid(req));
    // CI polls builds, so they are looked at when it asks and not only by the loop.
    return presentRun(ctx, row.status === 'running' && row.stage === 'build' ? await advanceRun(ctx, row) : row);
  });

  app.post('/quality/runs/:id/cancel', responder, async (req) => {
    const row = await cancelRun(ctx, pid(req));
    await audit(ctx, req, 'quality_run.cancel', 'quality_run', row.id);
    return presentRun(ctx, row);
  });

  app.get('/quality/coverage', viewer, async () => ({ items: await coverageRepos(ctx) }));

  app.get('/quality/coverage/reports', viewer, async (req) => {
    const q = req.query as { repo?: string; branch?: string; limit?: string };
    return { items: await listReports(ctx, { repo: q.repo?.slice(0, 300), branch: q.branch?.slice(0, 300), limit: clampInt(q.limit, 50, 1, 200) }) };
  });

  app.get('/quality/coverage/:id', viewer, async (req) => coverageDetail(ctx, pid(req)));

  app.get('/quality/coverage/:id/file', viewer, async (req) => {
    const path = (req.query as { path?: string }).path;
    if (!path) throw badRequest('"path" is required');
    return coverageFile(ctx, pid(req), path);
  });
};

/** Root-level routes: coverage reports arrive with the other CI data in devtools-intake.ts. */
export const qualityRootRoutes: Routes = () => {};
