import { requireRole } from '../auth';
import { badRequest, notFound } from '../lib/util';
import { createBatch, locationNames, manualRunOverrides, presentBatch, presentRun } from '../telemetry/synthetics/runs';
import { testResults, testsOverview } from '../telemetry/synthetics/overview';
import { audit, clampInt, parse, pid, type Routes } from './helpers';
import { createMonitorService } from './monitors';
import { manualRunSchema } from './synthetics';

/** Mobile monitors share the synthetic run, CI and result machinery. */
export const mobileTestsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const svc = createMonitorService(ctx);
  const load = async (id: string) => {
    const m = await svc.load(id);
    if (m.type !== 'mobile') throw notFound('Mobile test');
    return m;
  };

  app.get('/mobile-tests', viewer, async () => (await testsOverview(ctx)).filter((t) => t.type === 'mobile'));
  app.get('/mobile-tests/:id', viewer, async (req) => svc.present(await load(pid(req)), req.user ?? null));
  app.get('/mobile-tests/:id/results', viewer, async (req) => {
    const m = await load(pid(req));
    const q = req.query as { limit?: string; before?: string };
    const before = q.before ? new Date(q.before) : undefined;
    if (before && !Number.isFinite(before.getTime())) throw badRequest('Invalid results date');
    return testResults(ctx, m, { limit: clampInt(q.limit, 50, 1, 200), before }, await locationNames(ctx));
  });
  app.post('/mobile-tests/:id/run', responder, async (req) => {
    const m = await load(pid(req));
    const body = parse(manualRunSchema, req.body ?? {});
    const created = await createBatch(ctx, {
      source: req.user?.via === 'api_key' ? 'api' : 'manual',
      trigger: 'manual',
      tests: [{ test: m, rule: 'blocking' }],
      overrides: manualRunOverrides(m, body),
      createdBy: req.user?.name || req.user?.email || null,
    });
    await audit(ctx, req, 'run', 'synthetic_test', m.id, { batchId: created.batch.id, runs: created.runs.length });
    const names = await locationNames(ctx);
    return { batch: presentBatch(created.batch, created.runs), runs: created.runs.map((r) => presentRun(r, names)) };
  });
};

/** Mobile tests have no public webhook or intake endpoint. */
export const mobileTestsRootRoutes: Routes = () => {};
