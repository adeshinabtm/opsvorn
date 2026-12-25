// Opsvorn API for the dev tools pillar: integrations (/api/v1/devtools/integrations), deployments,
// flag changes, releases, DORA, settings and source links (/api/v1/devtools), CI Visibility (/api/v1/ci).
import { z } from 'zod';
import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import {
  DEVTOOLS_PROVIDER_INFO,
  DEVTOOLS_PROVIDERS,
  type CiSettings,
  type DevtoolsIntegrationCreated,
  type DoraSettings,
  providerInfo,
} from '../shared/devtools';
import { ciFacets, listPipelines, listRuns, listTests, recentFailures, runDetail, setQuarantined, slowJobs, testDetail } from '../telemetry/devtools/ci-query';
import { mapRepository, setDeploymentFailed } from '../telemetry/devtools/deployments';
import { doraSummary } from '../telemetry/devtools/dora';
import {
  createIntegration,
  deleteIntegration,
  listDeliveries,
  listIntegrations,
  loadIntegration,
  rotateIntegration,
  toIntegration,
  updateIntegration,
  webhookUrl,
} from '../telemetry/devtools/integrations';
import { deploymentDetail, facets, listDeployments, listFlagChanges, listReleases, sourceLocation, timeline } from '../telemetry/devtools/query';
import { adapterFor } from '../telemetry/devtools/providers';
import { ciSettings, doraSettings, saveCiSettings, saveDoraSettings } from '../telemetry/devtools/settings';
import { testIntegration } from '../telemetry/devtools/webhooks';
import { audit, parse, pid, type Routes } from './helpers';

const DAY = 86_400_000;
const zMs = z.coerce.number().finite().nonnegative();
/** `a,b` or repeated `?k=a&k=b`. */
const zList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) =>
    (Array.isArray(v) ? v : v ? [v] : [])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50)
      .map((s) => s.slice(0, 300)),
  );
const zBool = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1'));
const zLimit = (max: number) => z.coerce.number().int().min(1).max(max).optional();

const rangeQuery = z.object({ from: zMs.optional(), to: zMs.optional() });
function range(q: { from?: number; to?: number }, defaultDays: number): { from: number; to: number } {
  const to = q.to ?? Date.now();
  const from = q.from ?? to - defaultDays * DAY;
  if (from >= to) throw badRequest('"from" must be before "to"');
  return { from: Math.max(from, to - 400 * DAY), to };
}

const deploymentQuery = rangeQuery.extend({
  service: zList,
  env: zList,
  repo: zList,
  status: zList,
  provider: zList,
  failed: zBool,
  q: z.string().trim().max(200).optional(),
  limit: zLimit(500),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});
const changeQuery = rangeQuery.extend({
  service: zList,
  env: zList,
  repo: zList,
  provider: zList,
  q: z.string().trim().max(200).optional(),
  limit: zLimit(1000),
});
const ciQuery = rangeQuery.extend({
  provider: zList,
  repo: zList,
  pipeline: zList,
  branch: zList,
  status: zList,
  defaultBranch: zBool,
  q: z.string().trim().max(200).optional(),
  limit: zLimit(500),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const zServiceRule = z.object({ match: z.string().trim().min(1).max(300), service: z.string().trim().min(1).max(200) });
const zEnvRule = z.object({
  match: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((m) => {
      try {
        new RegExp(m, 'i');
        return true;
      } catch {
        return false;
      }
    }, 'Invalid regular expression'),
  env: z.string().trim().min(1).max(100),
});
const zConfig = z
  .object({
    services: z.array(zServiceRule).max(500),
    envRules: z.array(zEnvRule).max(100),
    branches: z.array(z.string().trim().min(1).max(300)).max(100),
    record: z
      .object({
        commits: z.boolean(),
        pull_requests: z.boolean(),
        deployments: z.boolean(),
        releases: z.boolean(),
        pipelines: z.boolean(),
        flags: z.boolean(),
      })
      .partial(),
    defaultService: z.string().trim().max(200).nullable(),
    defaultEnv: z.string().trim().max(100).nullable(),
  })
  .partial();
const zSecret = z.string().trim().min(8, 'Secrets must be at least 8 characters').max(500);

const createSchema = z.object({
  provider: z.enum(DEVTOOLS_PROVIDERS),
  name: z.string().trim().max(200).default(''),
  secret: zSecret.nullish(),
  config: zConfig.optional(),
});
const updateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  secret: zSecret.nullable().optional(),
  config: zConfig.optional(),
});

const zBands = z.object({ elite: z.number().nonnegative(), high: z.number().nonnegative(), medium: z.number().nonnegative() });
const doraSchema = z
  .object({
    prodEnvs: z.array(z.string().trim().min(1).max(100)).min(1).max(20),
    rollbackWindowHours: z.number().min(0).max(24 * 30),
    alertWindowMinutes: z.number().int().min(0).max(24 * 60),
    hotfixLabels: z.array(z.string().trim().min(1).max(100)).max(50),
    serviceMap: z.array(z.object({ service: z.string().trim().min(1).max(200), oncallServiceId: z.string().uuid() })).max(500),
    thresholds: z.object({ frequencyPerDay: zBands, leadTimeHours: zBands, changeFailurePct: zBands, recoveryHours: zBands }).partial(),
  })
  .partial();
const ciSettingsSchema = z
  .object({
    retentionDays: z.number().int().min(1).max(730),
    maxRunsPerRepo: z.number().int().min(100).max(1_000_000),
    maxTestRunsPerRepo: z.number().int().min(1000).max(10_000_000),
    flakyWindowDays: z.number().int().min(1).max(90),
  })
  .partial();

export const devtoolsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // ---------------------------------------------------------------- integrations

  app.get('/devtools/providers', viewer, async () => Object.values(DEVTOOLS_PROVIDER_INFO).map((p) => ({ ...p, sampleEvents: adapterFor(p.id)?.sampleEvents ?? [] })));

  app.get('/devtools/integrations', viewer, async () => (await listIntegrations(ctx)).map((r) => toIntegration(ctx, r)));

  app.get('/devtools/integrations/:id', viewer, async (req) => toIntegration(ctx, await loadIntegration(ctx, pid(req))));

  app.post('/devtools/integrations', admin, async (req, reply): Promise<DevtoolsIntegrationCreated> => {
    const body = parse(createSchema, req.body);
    const info = providerInfo(body.provider)!;
    if (!info.available) throw badRequest(`${info.label} is not available in this version of Opsvorn yet`);
    if (body.secret && info.secretMode === 'none') throw badRequest(`${info.label} cannot sign deliveries: leave the secret empty (the URL token authenticates)`);
    const created = await createIntegration(ctx, {
      provider: body.provider,
      name: body.name,
      secret: body.secret ?? null,
      config: body.config as never,
      createdBy: req.user?.id ?? null,
    });
    await audit(ctx, req, 'devtools.integration.create', 'devtools_integration', created.row.id, { provider: body.provider, name: created.row.name });
    reply.code(201);
    return { integration: toIntegration(ctx, created.row), webhookUrl: webhookUrl(ctx, created.row.provider, created.token), secret: created.secret };
  });

  app.patch('/devtools/integrations/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(updateSchema, req.body);
    const row = await updateIntegration(ctx, id, { ...body, config: body.config as never });
    await audit(ctx, req, 'devtools.integration.update', 'devtools_integration', id, {
      fields: Object.keys(body),
      ...(body.secret !== undefined ? { secret: body.secret ? 'replaced' : 'removed' } : {}),
    });
    return toIntegration(ctx, row);
  });

  app.delete('/devtools/integrations/:id', admin, async (req, reply) => {
    const id = pid(req);
    const row = await loadIntegration(ctx, id);
    await deleteIntegration(ctx, id);
    await audit(ctx, req, 'devtools.integration.delete', 'devtools_integration', id, { provider: row.provider, name: row.name });
    return reply.code(204).send();
  });

  app.post('/devtools/integrations/:id/rotate', admin, async (req): Promise<DevtoolsIntegrationCreated> => {
    const id = pid(req);
    const rotated = await rotateIntegration(ctx, id);
    await audit(ctx, req, 'devtools.integration.rotate', 'devtools_integration', id, { secretRotated: Boolean(rotated.secret) });
    return { integration: toIntegration(ctx, rotated.row), webhookUrl: webhookUrl(ctx, rotated.row.provider, rotated.token), secret: rotated.secret };
  });

  app.get('/devtools/integrations/:id/deliveries', viewer, async (req) => {
    const id = pid(req);
    await loadIntegration(ctx, id);
    const { limit } = parse(z.object({ limit: zLimit(200) }), req.query);
    return listDeliveries(ctx, id, limit ?? 50);
  });

  app.post('/devtools/integrations/:id/test', responder, async (req) => {
    const row = await loadIntegration(ctx, pid(req));
    const { event } = parse(z.object({ event: z.string().trim().min(1).max(100).optional() }), req.body ?? {});
    return testIntegration(ctx, row, event);
  });

  // ---------------------------------------------------------------- deployments and changes

  app.get('/devtools/deployments', viewer, async (req) => {
    const q = parse(deploymentQuery, req.query);
    const r = range(q, 30);
    return listDeployments(ctx, {
      ...r,
      services: q.service,
      envs: q.env,
      repos: q.repo,
      statuses: q.status,
      providers: q.provider,
      failed: q.failed,
      q: q.q,
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.get('/devtools/deployments/:id', viewer, async (req) => deploymentDetail(ctx, pid(req)));

  app.post('/devtools/deployments/:id/failure', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ failed: z.boolean(), reason: z.string().trim().max(500).nullish() }), req.body);
    const row = await setDeploymentFailed(ctx, id, body.failed, body.reason ?? null);
    if (!row) throw notFound('Deployment');
    await audit(ctx, req, body.failed ? 'devtools.deployment.mark_failed' : 'devtools.deployment.clear_failed', 'devtools_deployment', id, {
      service: row.service,
      env: row.env,
      version: row.version,
    });
    return deploymentDetail(ctx, id);
  });

  app.post('/devtools/repos/map', admin, async (req) => {
    const body = parse(z.object({ repo: z.string().trim().min(1).max(300), service: z.string().trim().min(1).max(200) }), req.body);
    const result = await mapRepository(ctx, body.repo, body.service);
    await audit(ctx, req, 'devtools.repo.map', 'devtools_repo', body.repo, { service: body.service, ...result });
    return result;
  });

  app.get('/devtools/flags', viewer, async (req) => {
    const q = parse(changeQuery, req.query);
    return listFlagChanges(ctx, { ...range(q, 30), services: q.service, envs: q.env, repos: q.repo, providers: q.provider, q: q.q, limit: q.limit });
  });

  app.get('/devtools/releases', viewer, async (req) => {
    const q = parse(changeQuery, req.query);
    return listReleases(ctx, { ...range(q, 30), services: q.service, envs: q.env, repos: q.repo, providers: q.provider, q: q.q, limit: q.limit });
  });

  app.get('/devtools/timeline', viewer, async (req) => {
    const q = parse(deploymentQuery, req.query);
    return timeline(ctx, { ...range(q, 7), services: q.service, envs: q.env, repos: q.repo, providers: q.provider, q: q.q, limit: q.limit });
  });

  app.get('/devtools/facets', viewer, async () => facets(ctx));

  app.get('/devtools/dora', viewer, async (req) => {
    const q = parse(rangeQuery.extend({ service: zList, env: zList, repo: zList }), req.query);
    return doraSummary(ctx, { ...range(q, 30), services: q.service, envs: q.env.length ? q.env : undefined, repos: q.repo });
  });

  app.get('/devtools/settings', viewer, async (): Promise<{ dora: DoraSettings; ci: CiSettings }> => ({
    dora: await doraSettings(ctx),
    ci: await ciSettings(ctx),
  }));

  app.put('/devtools/settings', admin, async (req): Promise<{ dora: DoraSettings; ci: CiSettings }> => {
    const body = parse(z.object({ dora: doraSchema.optional(), ci: ciSettingsSchema.optional() }), req.body);
    const dora = body.dora ? await saveDoraSettings(ctx, body.dora as Partial<DoraSettings>) : await doraSettings(ctx);
    const ci = body.ci ? await saveCiSettings(ctx, body.ci) : await ciSettings(ctx);
    await audit(ctx, req, 'devtools.settings.update', 'settings', 'devtools', { dora: Object.keys(body.dora ?? {}), ci: Object.keys(body.ci ?? {}) });
    return { dora, ci };
  });

  app.get('/devtools/source', viewer, async (req) => {
    const q = parse(
      z.object({
        service: z.string().trim().min(1).max(200),
        env: z.string().trim().max(100).optional(),
        version: z.string().trim().max(200).optional(),
      }),
      req.query,
    );
    const loc = await sourceLocation(ctx, q.service, q.env || null, q.version || null);
    if (!loc) throw notFound('Source location');
    return loc;
  });

  // ---------------------------------------------------------------- CI Visibility

  const ciFilter = (q: z.infer<typeof ciQuery>, defaultDays: number) => ({
    ...range(q, defaultDays),
    providers: q.provider,
    repos: q.repo,
    pipelines: q.pipeline,
    branches: q.branch,
    statuses: q.status,
    defaultBranch: q.defaultBranch,
    q: q.q,
    limit: q.limit,
    offset: q.offset,
  });

  app.get('/ci/pipelines', viewer, async (req) => listPipelines(ctx, ciFilter(parse(ciQuery, req.query), 30)));
  app.get('/ci/runs', viewer, async (req) => listRuns(ctx, ciFilter(parse(ciQuery, req.query), 30)));
  app.get('/ci/runs/:id', viewer, async (req) => runDetail(ctx, pid(req)));
  app.get('/ci/slow-jobs', viewer, async (req) => slowJobs(ctx, ciFilter(parse(ciQuery, req.query), 30)));
  app.get('/ci/facets', viewer, async () => ciFacets(ctx));

  app.get('/ci/tests', viewer, async (req) => {
    const q = parse(
      z.object({ repo: zList, view: z.enum(['flaky', 'failing', 'slowest', 'all']).optional(), q: z.string().trim().max(200).optional(), limit: zLimit(500) }),
      req.query,
    );
    return listTests(ctx, { repos: q.repo, view: q.view ?? 'all', q: q.q, limit: q.limit });
  });

  app.get('/ci/tests/failures', viewer, async (req) => {
    const q = parse(z.object({ repo: zList, limit: zLimit(500) }), req.query);
    return recentFailures(ctx, { repos: q.repo, limit: q.limit });
  });

  app.get('/ci/tests/:id', viewer, async (req) => testDetail(ctx, pid(req)));

  app.patch('/ci/tests/:id', responder, async (req) => {
    const id = pid(req);
    const body = parse(z.object({ quarantined: z.boolean() }), req.body);
    const test = await setQuarantined(ctx, id, body.quarantined);
    await audit(ctx, req, body.quarantined ? 'ci.test.quarantine' : 'ci.test.unquarantine', 'ci_test', id, { repo: test.repo, name: test.name });
    return test;
  });
};
