// Synthetic testing and Continuous Testing (docs/synthetics.md): the tests overview, results and runs,
// "Run now" and editor previews, CI batches with JUnit output, suites, global variables, tests as code,
// recording imports, the live recorder, and the context private-location runners fetch while they run
// tests. Scheduled tests are monitors of type api and browser (api/monitors.ts); on-demand and CI runs
// are tasks of kind 'synthetics' (runner/tasks.ts) and never page.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import YAML from 'yaml';
import { z } from 'zod';
import { hasRole, requireRole, type AuthUser } from '../auth';
import { validateConfig } from '../checks';
import { pngSize } from '../checks/visual';
import { locations, monitors, syntheticBaselines, syntheticBatches, syntheticRuns, syntheticSuites, syntheticVariables } from '../db/schema';
import type { Monitor } from '../engine/ingest';
import { sha256 } from '../lib/crypto';
import { badRequest, conflict, errorMessage, forbidden, notFound, sleep, unauthorized } from '../lib/util';
import { liveTasks } from '../runner/tasks';
import type { BatchStatus, BrowserConfig, BrowserStep, CoverageWindow, ExecutionRule, MobileTestConfig, RunStatus, SuiteSelector, SyntheticRunDetail, SyntheticSuite, TestOverrides } from '../shared/types';
import { COVERAGE_WINDOWS, DEFAULT_MOBILE_TIMEOUT_MS, DEVICE_IDS, isSyntheticTestType, KEY_MODIFIERS, MAX_MOBILE_DEVICES, mobileDeviceLabel, mobileDeviceMatches, RUN_STATUSES, RUN_TRIGGERS, SYNTHETIC_TEST_TYPES, TOTP_ALGORITHMS, VARIABLE_KINDS, VARIABLE_NAME_RE, referencedVariables } from '../shared/types';
import { rumCoverage } from '../telemetry/synthetics/coverage';
import { baselineIds, subtestIds } from '../telemetry/synthetics/env';
import { importRecording } from '../telemetry/synthetics/importers';
import {
  closeAllRecorders,
  nextFrame,
  recorderAssert,
  recorderInput,
  recorderInspect,
  recorderState,
  setRecorderSteps,
  startRecorder,
  stopRecorder,
  subscribeRecorder,
  type RecorderEvent,
} from '../telemetry/synthetics/live-recorder';
import { resultDetail, testKeys, testResults, testsOverview, testStats, WINDOWS } from '../telemetry/synthetics/overview';
import {
  batchWithRuns,
  cancelBatch,
  cancelRun,
  createBatch,
  createPreviewRun,
  junitXml,
  lastSuccessfulRun,
  LIVE_STATUSES,
  locationNames,
  manualRunOverrides,
  mergeOverrides,
  presentBatch,
  presentRun,
  presentRunDetail,
  redactOverrides,
  selectTests,
  suiteTests,
  type BatchRow,
  type BatchTest,
  type RunRow,
} from '../telemetry/synthetics/runs';
import { containsMask, redactTestConfig, restoreMasked } from '../telemetry/synthetics/secrets';
import { exportTests, syncTests } from '../telemetry/synthetics/sync';
import { base32Decode, parseTotpInput } from '../telemetry/synthetics/totp';
import { currentTotp, listVariables, loadEnv, openRow, presentVariable, refreshFromTest, registerEnvProvider, sealIfSecure, variableUsage, type VariableRow } from '../telemetry/synthetics/variables';
import { audit, clampInt, parse, pid, UUID_RE, zId, type Routes } from './helpers';
import { createMonitorService } from './monitors';

const MAX_WAIT_S = 60;
const TEST_TYPES = SYNTHETIC_TEST_TYPES;
const zRule = z.enum(['blocking', 'non_blocking', 'skipped']);
const OVERRIDE_VAR_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const mobileDevicesSchema = z.array(z.object({
  name: z.string().max(200).optional(),
  version: z.string().max(50).optional(),
  udid: z.string().max(200).optional(),
}).refine((d) => Boolean(d.name?.trim() || d.udid?.trim()), 'Enter a device name or UDID')).max(MAX_MOBILE_DEVICES);

const overridesSchema = z
  .object({
    startUrl: z.url({ protocol: /^https?$/ }).max(2000).optional(),
    startUrlSubstitution: z.object({ pattern: z.string().min(1).max(500), replacement: z.string().max(2000) }).optional(),
    variables: z.record(z.string().regex(OVERRIDE_VAR_RE, 'Variable names use letters, digits, _, . and -'), z.string().max(10_000)).optional(),
    headers: z.record(z.string().min(1).max(200), z.string().max(8000)).optional(),
    cookies: z.string().max(8000).optional(),
    locations: z.array(z.string().min(1).max(64)).max(20).optional(),
    retries: z.object({ count: z.number().int().min(0).max(5), intervalMs: z.number().int().min(0).max(600_000).default(1000) }).optional(),
    devices: z.array(z.enum(DEVICE_IDS)).max(DEVICE_IDS.length).optional(),
    mobileDevices: mobileDevicesSchema.optional(),
    app: z.string().max(4000).optional(),
    timeoutMs: z.number().int().min(1000).max(1_800_000).optional(),
    executionRule: zRule.optional(),
  })
  .superRefine((o, c) => {
    if (!o.startUrlSubstitution) return;
    try {
      new RegExp(o.startUrlSubstitution.pattern);
    } catch {
      c.addIssue({ code: 'custom', path: ['startUrlSubstitution', 'pattern'], message: 'Not a valid regular expression' });
    }
  });

export const manualRunSchema = z.object({
  locations: z.array(z.string().min(1).max(64)).max(20).optional(),
  devices: z.array(z.enum(DEVICE_IDS)).max(DEVICE_IDS.length).optional(),
  device: z.string().trim().min(1).max(300).optional(),
  mobileDevices: mobileDevicesSchema.optional(),
  overrides: overridesSchema.optional(),
});

const meta = (max = 500) => z.string().trim().max(max).optional();
const metadataSchema = z.object({
  provider: meta(50),
  repository: meta(),
  branch: meta(),
  commit: meta(100),
  commitMessage: meta(2000),
  author: meta(),
  pullRequest: meta(),
  pipelineUrl: meta(2000),
  jobName: meta(),
});

const selectorSchema = z.object({ testIds: z.array(zId).max(500).optional(), tagQuery: z.string().trim().max(500).optional() });

const suiteFields = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000),
  selector: selectorSchema,
  overrides: overridesSchema,
  rules: z.record(zId, zRule),
};
const createSuiteSchema = z.object({
  name: suiteFields.name,
  description: suiteFields.description.default(''),
  selector: suiteFields.selector.default({}),
  overrides: suiteFields.overrides.default({}),
  rules: suiteFields.rules.default({}),
});
const updateSuiteSchema = z.object({
  name: suiteFields.name.optional(),
  description: suiteFields.description.optional(),
  selector: suiteFields.selector.optional(),
  overrides: suiteFields.overrides.optional(),
  rules: suiteFields.rules.optional(),
});

const totpSchema = z.object({
  digits: z.number().int().min(6).max(8).optional(),
  period: z.number().int().min(10).max(120).optional(),
  algorithm: z.enum(TOTP_ALGORITHMS).optional(),
});
const fromTestSchema = z.object({
  testId: zId,
  variable: z.string().trim().min(1).max(64),
  refreshSeconds: z.number().int().min(60).max(7 * 86_400).default(3600),
});
const variableName = z.string().trim().regex(VARIABLE_NAME_RE, 'Names use upper-case letters, digits and _ and start with a letter, like API_TOKEN');
const createVariableSchema = z.object({
  name: variableName,
  kind: z.enum(VARIABLE_KINDS).default('text'),
  description: z.string().trim().max(500).default(''),
  value: z.string().max(10_000).default(''),
  secure: z.boolean().default(false),
  totp: totpSchema.optional(),
  fromTest: fromTestSchema.optional(),
});
const updateVariableSchema = z.object({
  name: variableName.optional(),
  kind: z.enum(VARIABLE_KINDS).optional(),
  description: z.string().trim().max(500).optional(),
  value: z.string().max(10_000).optional(),
  secure: z.boolean().optional(),
  totp: totpSchema.optional(),
  fromTest: fromTestSchema.optional(),
});

const ciBatchSchema = z.object({
  tests: z
    .array(
      z.object({
        id: zId.optional(),
        key: z.string().trim().toLowerCase().max(100).optional(),
        executionRule: zRule.optional(),
        overrides: overridesSchema.optional(),
      }),
    )
    .max(200)
    .default([]),
  tagQuery: z.string().trim().max(500).optional(),
  suite: z.string().trim().max(100).optional(),
  overrides: overridesSchema.optional(),
  metadata: metadataSchema.default({}),
});

const xy = { x: z.number().min(0).max(5000), y: z.number().min(0).max(5000) };
const recorderInputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('click'),
    ...xy,
    button: z.enum(['left', 'right']).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    modifiers: z.array(z.enum(KEY_MODIFIERS)).max(4).optional(),
  }),
  z.object({ type: z.literal('move'), ...xy }),
  z.object({ type: z.literal('scroll'), ...xy, deltaX: z.number().min(-20_000).max(20_000), deltaY: z.number().min(-20_000).max(20_000) }),
  z.object({ type: z.literal('type'), text: z.string().min(1).max(5000) }),
  z.object({ type: z.literal('key'), key: z.string().min(1).max(40) }),
  z.object({ type: z.literal('select'), ...xy, value: z.string().max(2000) }),
  z.object({ type: z.literal('navigate'), url: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal('back') }),
  z.object({ type: z.literal('forward') }),
  z.object({ type: z.literal('reload') }),
]);
const recorderAssertSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['text', 'visible', 'hover']), ...xy }),
  z.object({ kind: z.literal('extract'), ...xy, variable: z.string().trim().regex(OVERRIDE_VAR_RE, 'Use letters, digits and _') }),
  z.object({ kind: z.literal('url') }),
  z.object({ kind: z.literal('title') }),
  z.object({ kind: z.literal('page_contains'), value: z.string().min(1).max(2000) }),
]);

// The CI command line only imports Node built-ins (and types), so it can be served as one file.
const CLI_PATH = fileURLToPath(new URL('../../scripts/synthetics-ci.ts', import.meta.url));

const isTest = (m: Monitor | undefined): m is Monitor => Boolean(m && isSyntheticTestType(m.type));
const userName = (u: AuthUser) => u.name || u.email;

export const syntheticsRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const svc = createMonitorService(ctx);
  // Scheduled API and browser checks resolve {{ VARIABLES }} and subtests from the database.
  registerEnvProvider(ctx);
  app.addHook('onClose', async () => closeAllRecorders());

  const user = (req: FastifyRequest) => req.user!;
  const sourceOf = (req: FastifyRequest) => (user(req).via === 'api_key' ? 'api' : 'manual') as 'api' | 'manual';

  const loadTest = async (id: string) => {
    const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, id));
    if (!isTest(m)) throw notFound('Test');
    return m;
  };

  /** A test as the monitor API presents it, with every credential masked for read-only users. */
  const presentTest = (m: Monitor, u: AuthUser | null) => {
    const p = svc.present(m, u);
    return hasRole(u, 'responder') ? p : { ...p, config: redactTestConfig(m.config, 'all') };
  };

  const knownLocations = async () => {
    const ids = new Set((await ctx.db.select({ id: locations.id }).from(locations)).map((l) => l.id));
    ids.add(ctx.config.locationId);
    return ids;
  };

  async function presentBatches(list: BatchRow[]) {
    if (!list.length) return [];
    const runs = await ctx.db
      .select({ batchId: syntheticRuns.batchId, status: syntheticRuns.status, blocking: syntheticRuns.blocking, flaky: syntheticRuns.flaky, testName: syntheticRuns.testName })
      .from(syntheticRuns)
      .where(
        inArray(
          syntheticRuns.batchId,
          list.map((b) => b.id),
        ),
      );
    const by = new Map<string, typeof runs>();
    for (const r of runs) by.set(r.batchId!, [...(by.get(r.batchId!) ?? []), r]);
    return list.map((b) => presentBatch(b, by.get(b.id) ?? []));
  }

  async function batchResponse(id: string, u: AuthUser | null) {
    const found = await batchWithRuns(ctx, id);
    if (!found) throw notFound('Batch');
    const names = await locationNames(ctx);
    const batch = presentBatch(found.batch, found.runs);
    // Responders see the overrides they sent; read-only users only their names.
    if (hasRole(u, 'responder')) batch.overrides = found.batch.overrides ?? {};
    else batch.overrides = redactOverrides(found.batch.overrides ?? {});
    return { batch, runs: found.runs.map((r) => presentRun(r, names)), url: `${ctx.config.baseUrl}/synthetics/ci/${found.batch.id}` };
  }

  // ------------------------------------------------------------ tests and results

  app.get('/synthetics/overview', viewer, async () => {
    const [tests, names, recent] = await Promise.all([
      testsOverview(ctx),
      locationNames(ctx),
      ctx.db.select().from(syntheticBatches).orderBy(desc(syntheticBatches.createdAt)).limit(8),
    ]);
    return { tests, locations: [...names].map(([id, name]) => ({ id, name })), batches: await presentBatches(recent) };
  });

  // Real-user routes and actions (from RUM) that no synthetic test exercises.
  app.get('/synthetics/coverage', viewer, async (req) => {
    const q = req.query as { appId?: string; window?: string };
    const window = (COVERAGE_WINDOWS as readonly string[]).includes(q.window ?? '') ? (q.window as CoverageWindow) : '7d';
    if (q.appId && !UUID_RE.test(q.appId)) throw notFound('RUM application');
    const coverage = await rumCoverage(ctx, { appId: q.appId || undefined, window });
    if (q.appId && !coverage.app) throw notFound('RUM application');
    return coverage;
  });

  app.get('/synthetics/tests/:id', viewer, async (req) => {
    const m = await loadTest(pid(req));
    const q = req.query as { window?: string };
    const window = q.window && WINDOWS[q.window] ? q.window : '24h';
    const [stats, keys, names, suites] = await Promise.all([
      testStats(ctx, m.id, window),
      testKeys(ctx, [m.id]),
      locationNames(ctx),
      ctx.db.select().from(syntheticSuites).orderBy(asc(syntheticSuites.name)),
    ]);
    const inSuites = suites.filter((s) => suiteTests([m], s.selector ?? {}).length).map((s) => ({ id: s.id, name: s.name, rule: s.rules?.[m.id] ?? 'blocking' }));
    return {
      test: presentTest(m, req.user ?? null),
      key: keys.get(m.id) ?? null,
      window,
      stats,
      suites: inSuites,
      locations: [...names].map(([id, name]) => ({ id, name })),
    };
  });

  app.get('/synthetics/tests/:id/results', viewer, async (req) => {
    const m = await loadTest(pid(req));
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.iso.datetime({ offset: true }).optional(),
        trigger: z.enum(RUN_TRIGGERS).optional(),
        status: z.enum(['failed']).optional(),
        location: z.string().max(64).optional(),
      }),
      req.query,
    );
    return testResults(ctx, m, { limit: q.limit, before: q.before ? new Date(q.before) : undefined, trigger: q.trigger, status: q.status, locationId: q.location }, await locationNames(ctx));
  });

  app.post('/synthetics/tests/:id/run', responder, async (req) => {
    const m = await loadTest(pid(req));
    const body = parse(manualRunSchema, req.body ?? {});
    const created = await createBatch(ctx, {
      source: sourceOf(req),
      trigger: 'manual',
      tests: [{ test: m, rule: 'blocking' }],
      overrides: manualRunOverrides(m, body),
      createdBy: userName(user(req)),
    });
    await audit(ctx, req, 'run', 'synthetic_test', m.id, { batchId: created.batch.id, runs: created.runs.length });
    const names = await locationNames(ctx);
    return { batch: presentBatch(created.batch, created.runs), runs: created.runs.map((r) => presentRun(r, names)) };
  });

  // ------------------------------------------------------------ runs

  app.get('/synthetics/runs', viewer, async (req) => {
    const q = parse(
      z.object({
        testId: zId.optional(),
        batchId: zId.optional(),
        trigger: z.enum(RUN_TRIGGERS).optional(),
        status: z.enum(RUN_STATUSES).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.iso.datetime({ offset: true }).optional(),
      }),
      req.query,
    );
    const list = await ctx.db
      .select()
      .from(syntheticRuns)
      .where(
        and(
          q.testId ? eq(syntheticRuns.testId, q.testId) : undefined,
          q.batchId ? eq(syntheticRuns.batchId, q.batchId) : undefined,
          q.trigger ? eq(syntheticRuns.trigger, q.trigger) : undefined,
          q.status ? eq(syntheticRuns.status, q.status) : undefined,
          q.before ? lt(syntheticRuns.createdAt, new Date(q.before)) : undefined,
        ),
      )
      .orderBy(desc(syntheticRuns.createdAt))
      .limit(q.limit);
    const names = await locationNames(ctx);
    return { items: list.map((r) => presentRun(r, names)), next: list.length === q.limit ? list[list.length - 1]!.createdAt.toISOString() : null };
  });

  const loadRun = async (id: string): Promise<RunRow> => {
    if (!UUID_RE.test(id)) throw notFound('Run');
    const [run] = await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.id, id));
    if (!run) throw notFound('Run');
    return run;
  };

  // A run id is a UUID (on-demand, CI and preview runs) or a number (a scheduled check result).
  app.get('/synthetics/runs/:id', viewer, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(64) }), req.params);
    const names = await locationNames(ctx);
    if (/^\d{1,15}$/.test(id)) {
      const detail = await resultDetail(ctx, Number(id), names);
      if (!detail) throw notFound('Run');
      return { ...detail, batch: null };
    }
    const run = await loadRun(id);
    const failed = run.status === 'failed' || run.status === 'error';
    const [lastSuccess, batch] = await Promise.all([
      failed ? lastSuccessfulRun(ctx, run) : Promise.resolve(null),
      run.batchId ? ctx.db.select().from(syntheticBatches).where(eq(syntheticBatches.id, run.batchId)) : Promise.resolve([] as BatchRow[]),
    ]);
    const presentedBatch = batch[0] ? (await presentBatches(batch))[0]! : null;
    if (presentedBatch && !hasRole(req.user, 'responder')) presentedBatch.overrides = redactOverrides(batch[0]!.overrides ?? {});
    return { ...presentRunDetail(run, names, lastSuccess), batch: presentedBatch };
  });

  // Visual baselines: immutable PNGs, referenced by id from the assert_visual steps that use them.
  app.get('/synthetics/baselines/:id', viewer, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '').replace(/\.png$/, '');
    if (!UUID_RE.test(id)) throw notFound('Baseline');
    const [row] = await ctx.db.select({ png: syntheticBaselines.png }).from(syntheticBaselines).where(eq(syntheticBaselines.id, id));
    if (!row) throw notFound('Baseline');
    return reply.header('content-type', 'image/png').header('cache-control', 'private, max-age=31536000, immutable').send(Buffer.from(row.png, 'base64'));
  });

  // Accepts the screenshot an assert_visual step took in a run (or scheduled result) as the step's baseline.
  app.post('/synthetics/runs/:id/baselines', responder, async (req) => {
    const { id } = parse(z.object({ id: z.string().min(1).max(64) }), req.params);
    const body = parse(z.object({ step: z.number().int().min(0).max(1000), device: z.enum(DEVICE_IDS).optional() }), req.body ?? {});
    const names = await locationNames(ctx);
    let detail: SyntheticRunDetail | null;
    if (/^\d{1,15}$/.test(id)) detail = await resultDetail(ctx, Number(id), names);
    else if (UUID_RE.test(id)) {
      const [run] = await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.id, id));
      detail = run ? presentRunDetail(run, names, null) : null;
    } else detail = null;
    if (!detail) throw notFound('Run');
    if (detail.trigger === 'preview') throw conflict('Test runs of unsaved changes cannot set baselines: save the test and run it');
    const steps = body.device && detail.details?.devices?.length ? detail.details.devices.find((d) => d.device === body.device)?.steps : detail.details?.steps;
    const visual = steps?.[body.step]?.visual;
    if (!visual || visual.step === undefined) throw notFound('Visual check');
    const ownerId = visual.testId ?? detail.testId;
    if (!ownerId) throw conflict('Save the test before accepting a baseline');
    const png = visual.current ? await ctx.artifacts.read(visual.current) : null;
    if (!png) throw conflict('The screenshot of this run is no longer kept: run the test again');
    const size = pngSize(png);
    if (!size) throw badRequest('The screenshot is not a PNG image');

    const owner = await loadTest(ownerId);
    const config = owner.config as unknown as BrowserConfig;
    const ownSteps = config.steps ?? [];
    const target = ownSteps[visual.step];
    if (owner.type !== 'browser' || config.script || target?.action !== 'assert_visual') {
      throw conflict(`The test changed since this run: step ${visual.step + 1} of ${owner.name} is no longer a visual check`);
    }
    const device = visual.device ?? '';
    const [row] = await ctx.db
      .insert(syntheticBaselines)
      .values({ testId: owner.id, name: `${detail.id}/${body.step}`, device, png: png.toString('base64'), width: size.width, height: size.height })
      .onConflictDoUpdate({
        target: [syntheticBaselines.testId, syntheticBaselines.name, syntheticBaselines.device],
        set: { png: png.toString('base64'), width: size.width, height: size.height, updatedAt: new Date() },
      })
      .returning({ id: syntheticBaselines.id, width: syntheticBaselines.width, height: syntheticBaselines.height, createdAt: syntheticBaselines.createdAt });
    const nextSteps = ownSteps.map((s, i) => (i === visual.step ? { ...s, baselines: { ...(s.baselines ?? {}), [device]: row!.id } } : s));
    const updated = await svc.update(user(req), owner, { config: { ...owner.config, steps: nextSteps } });
    // Baselines that no step refers to any more (replaced or cleared) go.
    const keep = baselineIds(updated.config);
    await ctx.db
      .delete(syntheticBaselines)
      .where(and(eq(syntheticBaselines.testId, owner.id), keep.length ? notInArray(syntheticBaselines.id, keep) : sql`true`));
    await audit(ctx, req, 'accept_baseline', 'synthetic_test', owner.id, { step: visual.step, device, run: detail.id });
    return { baseline: { id: row!.id, width: row!.width, height: row!.height, createdAt: row!.createdAt.toISOString() }, testId: owner.id, step: visual.step, device };
  });

  app.post('/synthetics/runs/:id/cancel', responder, async (req) => {
    const run = await loadRun(String((req.params as { id?: string }).id ?? ''));
    if (!LIVE_STATUSES.includes(run.status as RunStatus)) throw conflict('The run already finished');
    await cancelRun(ctx, run, userName(user(req)));
    return { ok: true };
  });

  // Runs an unsaved test once (the editor's "Test run" and the recorder's replay).
  app.post('/synthetics/preview', responder, async (req) => {
    const body = parse(
      z.object({
        type: z.enum(TEST_TYPES),
        name: z.string().trim().max(200).default(''),
        config: z.record(z.string(), z.unknown()),
        testId: zId.nullable().optional(),
        locationId: z.string().min(1).max(64).optional(),
        device: z.string().max(300).nullable().optional(),
        timeoutMs: z.number().int().min(1000).max(600_000).optional(),
      }),
      req.body,
    );
    const existing = body.testId ? await loadTest(body.testId) : null;
    if (existing && existing.type !== body.type) throw badRequest(`Test ${existing.name} is a ${existing.type} test`);
    const v = validateConfig(body.type, existing ? restoreMasked(body.config, existing.config) : body.config);
    if (!v.ok) throw badRequest(`Invalid ${body.type} test: ${v.error}`);
    if (body.type === 'browser' && body.device && !DEVICE_IDS.some((d) => d === body.device)) throw badRequest(`Unknown browser device ${body.device}`);
    if (body.type === 'browser') {
      const script = String(v.config.script ?? '').trim();
      const saved = String((existing?.config as { script?: string } | undefined)?.script ?? '').trim();
      if (script && script !== saved && !hasRole(req.user, 'admin')) {
        throw forbidden('Only admins can run scripted browser tests because scripts run arbitrary code. Use steps instead.');
      }
    }
    if (containsMask(v.config)) throw badRequest('The test contains masked values; enter the real values or use {{ VARIABLES }}');
    const locationId = body.locationId ?? ctx.config.locationId;
    if (!(await knownLocations()).has(locationId)) throw badRequest(`Unknown location ${locationId}`);
    const mobile = body.type === 'mobile' ? (v.config as unknown as MobileTestConfig) : null;
    if (mobile && body.device && mobile.devices?.length && !mobile.devices.some((d) => mobileDeviceMatches(d, body.device!, mobile.platform))) throw badRequest(`Unknown mobile device ${body.device}`);
    const browserDevices = (v.config.devices as string[] | undefined) ?? [];
    const selectedDevice = body.type === 'mobile'
      ? body.device ?? (mobile?.devices?.[0] ? mobileDeviceLabel(mobile.devices[0], mobile.platform) : null)
      : body.type === 'browser' && !v.config.script ? body.device ?? browserDevices[0] ?? null : null;
    const run = await createPreviewRun(ctx, {
      type: body.type,
      name: body.name || existing?.name || (body.type === 'api' ? 'Unsaved API test' : body.type === 'mobile' ? 'Unsaved mobile app test' : 'Unsaved browser test'),
      config: v.config,
      locationId,
      device: selectedDevice,
      timeoutMs: body.timeoutMs ?? existing?.timeoutMs ?? (body.type === 'browser' ? 60_000 : body.type === 'mobile' ? DEFAULT_MOBILE_TIMEOUT_MS : 30_000),
      createdBy: userName(user(req)),
      testId: existing?.id ?? null,
    });
    return presentRun(run, await locationNames(ctx));
  });

  // ------------------------------------------------------------ CI batches

  app.post('/synthetics/ci/batches', responder, async (req) => {
    const body = parse(ciBatchSchema, req.body ?? {});
    const keyed = await testKeys(ctx);
    const idByKey = new Map([...keyed].map(([id, key]) => [key, id]));
    const unknownKeys = body.tests.filter((t) => t.key && !idByKey.has(t.key)).map((t) => t.key!);
    if (unknownKeys.length) throw badRequest(`Unknown test key(s): ${unknownKeys.join(', ')}`);
    const entries = body.tests.filter((t) => t.id || t.key).map((t) => ({ ...t, id: t.id ?? idByKey.get(t.key!)! }));

    let suite: typeof syntheticSuites.$inferSelect | null = null;
    if (body.suite) {
      const all = await ctx.db.select().from(syntheticSuites);
      suite = all.find((s) => s.id === body.suite) ?? all.find((s) => s.name.toLowerCase() === body.suite!.toLowerCase()) ?? null;
      if (!suite) throw badRequest(`Unknown suite "${body.suite}"`);
    }
    if (!entries.length && !body.tagQuery && !suite) throw badRequest('Select tests by id or key, a tag query, or a suite');

    const all = await selectTests(ctx, { tagQuery: '*' });
    const byId = new Map(all.map((m) => [m.id, m]));
    const missing = entries.filter((e) => !byId.has(e.id)).map((e) => e.id);
    if (missing.length) throw badRequest(`Unknown test id(s): ${missing.join(', ')}`);

    const picked = new Map<string, BatchTest>();
    if (suite) for (const m of suiteTests(all, suite.selector ?? {})) picked.set(m.id, { test: m, rule: suite.rules?.[m.id] });
    if (body.tagQuery) for (const m of await selectTests(ctx, { tagQuery: body.tagQuery })) if (!picked.has(m.id)) picked.set(m.id, { test: m });
    for (const e of entries) {
      const prev = picked.get(e.id);
      picked.set(e.id, { test: byId.get(e.id)!, rule: e.executionRule ?? prev?.rule, overrides: e.overrides });
    }
    if (!picked.size) throw badRequest('No synthetic test matches the selection');

    const created = await createBatch(ctx, {
      source: 'ci',
      trigger: 'ci',
      tests: [...picked.values()],
      overrides: body.overrides,
      metadata: Object.fromEntries(Object.entries(body.metadata).filter(([, v]) => v)),
      suite,
      createdBy: userName(user(req)),
    });
    await audit(ctx, req, 'create', 'synthetic_batch', created.batch.id, { runs: created.runs.length, suite: suite?.name, ...body.metadata });
    return { ...(await batchResponse(created.batch.id, req.user ?? null)), skipped: created.skipped };
  });

  app.get('/synthetics/ci/batches', viewer, async (req) => {
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.iso.datetime({ offset: true }).optional(),
        source: z.enum(['ci', 'manual', 'api']).optional(),
        status: z.enum(['running', 'passed', 'failed', 'cancelled']).optional(),
        suiteId: zId.optional(),
        branch: z.string().max(500).optional(),
      }),
      req.query,
    );
    const list = await ctx.db
      .select()
      .from(syntheticBatches)
      .where(
        and(
          q.before ? lt(syntheticBatches.createdAt, new Date(q.before)) : undefined,
          q.source ? eq(syntheticBatches.source, q.source) : undefined,
          q.status ? eq(syntheticBatches.status, q.status) : undefined,
          q.suiteId ? eq(syntheticBatches.suiteId, q.suiteId) : undefined,
          q.branch ? sql`${syntheticBatches.metadata}->>'branch' = ${q.branch}` : undefined,
        ),
      )
      .orderBy(desc(syntheticBatches.createdAt))
      .limit(q.limit);
    const items = await presentBatches(list);
    if (!hasRole(req.user, 'responder')) for (const b of items) b.overrides = redactOverrides(b.overrides);
    return { items, next: list.length === q.limit ? list[list.length - 1]!.createdAt.toISOString() : null };
  });

  // `?wait=30` holds the request until the batch finishes (at most 60 seconds), for CI polling.
  app.get('/synthetics/ci/batches/:id', viewer, async (req) => {
    const id = pid(req);
    const wait = clampInt((req.query as { wait?: string }).wait, 0, 0, MAX_WAIT_S) * 1000;
    const until = Date.now() + wait;
    let closed = false;
    req.raw.on('close', () => (closed = true));
    for (;;) {
      const [b] = await ctx.db.select({ status: syntheticBatches.status }).from(syntheticBatches).where(eq(syntheticBatches.id, id));
      if (!b) throw notFound('Batch');
      if (b.status !== 'running' || Date.now() >= until || closed) break;
      await sleep(Math.min(1000, until - Date.now()));
    }
    return batchResponse(id, req.user ?? null);
  });

  app.get('/synthetics/ci/batches/:id/junit', viewer, async (req, reply) => {
    const found = await batchWithRuns(ctx, pid(req));
    if (!found) throw notFound('Batch');
    const xml = junitXml(found.batch, found.runs, ctx.config.baseUrl, await locationNames(ctx));
    return reply
      .type('application/xml; charset=utf-8')
      .header('content-disposition', `attachment; filename="opsvorn-synthetics-${found.batch.id.slice(0, 8)}.xml"`)
      .send(xml);
  });

  // The CI command line as a single file, so pipelines need no source checkout:
  // curl it with the API key, then run it with `npx tsx`.
  app.get('/synthetics/ci/cli.ts', viewer, async (_req, reply) =>
    reply
      .type('text/plain; charset=utf-8')
      .header('content-disposition', 'attachment; filename="opsvorn-synthetics.ts"')
      .header('cache-control', 'no-cache')
      .send(await readFile(CLI_PATH, 'utf8')),
  );

  app.post('/synthetics/ci/batches/:id/cancel', responder, async (req) => {
    const id = pid(req);
    const found = await batchWithRuns(ctx, id);
    if (!found) throw notFound('Batch');
    if (found.batch.status !== 'running') throw conflict('The batch already finished');
    await cancelBatch(ctx, id, userName(user(req)));
    await audit(ctx, req, 'cancel', 'synthetic_batch', id);
    return batchResponse(id, req.user ?? null);
  });

  // ------------------------------------------------------------ suites

  async function presentSuites(list: Array<typeof syntheticSuites.$inferSelect>, u: AuthUser | null): Promise<SyntheticSuite[]> {
    if (!list.length) return [];
    const all = await selectTests(ctx, { tagQuery: '*' });
    const last = await ctx.db
      .select({ id: syntheticBatches.id, suiteId: syntheticBatches.suiteId, status: syntheticBatches.status, createdAt: syntheticBatches.createdAt })
      .from(syntheticBatches)
      .where(
        inArray(
          syntheticBatches.suiteId,
          list.map((s) => s.id),
        ),
      )
      .orderBy(desc(syntheticBatches.createdAt));
    const responderView = hasRole(u, 'responder');
    return list.map((s) => {
      const lb = last.find((b) => b.suiteId === s.id);
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        selector: s.selector ?? {},
        overrides: responderView ? (s.overrides ?? {}) : redactOverrides(s.overrides ?? {}),
        rules: s.rules ?? {},
        testCount: suiteTests(all, s.selector ?? {}).length,
        lastBatch: lb ? { id: lb.id, status: lb.status as BatchStatus, createdAt: lb.createdAt.toISOString() } : null,
        createdAt: s.createdAt.toISOString(),
        updatedAt: s.updatedAt.toISOString(),
      };
    });
  }

  const loadSuite = async (id: string) => {
    const [s] = await ctx.db.select().from(syntheticSuites).where(eq(syntheticSuites.id, id));
    if (!s) throw notFound('Suite');
    return s;
  };

  const checkSuite = async (selector: SuiteSelector | undefined, overrides: TestOverrides | undefined, rules: Record<string, ExecutionRule> | undefined) => {
    const ids = [...(selector?.testIds ?? []), ...Object.keys(rules ?? {})];
    if (ids.length) {
      const found = new Set((await ctx.db.select({ id: monitors.id }).from(monitors).where(and(inArray(monitors.id, [...new Set(ids)]), inArray(monitors.type, [...TEST_TYPES])))).map((m) => m.id));
      const missing = [...new Set(ids)].filter((id) => !found.has(id));
      if (missing.length) throw badRequest(`Unknown test id(s): ${missing.join(', ')}`);
    }
    if (overrides?.locations?.length) {
      const known = await knownLocations();
      const bad = overrides.locations.filter((l) => !known.has(l));
      if (bad.length) throw badRequest(`Unknown location(s): ${bad.join(', ')}`);
    }
  };

  app.get('/synthetics/suites', viewer, async (req) => {
    const list = await ctx.db.select().from(syntheticSuites).orderBy(asc(syntheticSuites.name));
    return presentSuites(list, req.user ?? null);
  });

  app.get('/synthetics/suites/:id', viewer, async (req) => {
    const s = await loadSuite(pid(req));
    const [suite] = await presentSuites([s], req.user ?? null);
    const tests = suiteTests(await selectTests(ctx, { tagQuery: '*' }), s.selector ?? {}).map((m) => ({ id: m.id, name: m.name, type: m.type, status: m.status, tags: m.tags, rule: s.rules?.[m.id] ?? 'blocking' }));
    const batches = await presentBatches(await ctx.db.select().from(syntheticBatches).where(eq(syntheticBatches.suiteId, s.id)).orderBy(desc(syntheticBatches.createdAt)).limit(20));
    if (!hasRole(req.user, 'responder')) for (const b of batches) b.overrides = redactOverrides(b.overrides);
    return { suite, tests, batches };
  });

  app.post('/synthetics/suites', responder, async (req) => {
    const body = parse(createSuiteSchema, req.body);
    await checkSuite(body.selector, body.overrides, body.rules);
    const [dupe] = await ctx.db.select({ id: syntheticSuites.id }).from(syntheticSuites).where(sql`lower(${syntheticSuites.name}) = lower(${body.name})`);
    if (dupe) throw conflict('A suite with this name already exists');
    const [s] = await ctx.db.insert(syntheticSuites).values(body).returning();
    await audit(ctx, req, 'create', 'synthetic_suite', s!.id, { name: s!.name });
    return (await presentSuites([s!], req.user ?? null))[0];
  });

  app.put('/synthetics/suites/:id', responder, async (req) => {
    const s = await loadSuite(pid(req));
    const body = parse(updateSuiteSchema, req.body);
    if (body.overrides) body.overrides = restoreMasked(body.overrides, s.overrides ?? {});
    await checkSuite(body.selector, body.overrides, body.rules);
    if (body.name && body.name.toLowerCase() !== s.name.toLowerCase()) {
      const [dupe] = await ctx.db.select({ id: syntheticSuites.id }).from(syntheticSuites).where(sql`lower(${syntheticSuites.name}) = lower(${body.name})`);
      if (dupe) throw conflict('A suite with this name already exists');
    }
    const [updated] = await ctx.db
      .update(syntheticSuites)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(syntheticSuites.id, s.id))
      .returning();
    await audit(ctx, req, 'update', 'synthetic_suite', s.id);
    return (await presentSuites([updated!], req.user ?? null))[0];
  });

  app.delete('/synthetics/suites/:id', responder, async (req) => {
    const s = await loadSuite(pid(req));
    await ctx.db.delete(syntheticSuites).where(eq(syntheticSuites.id, s.id));
    await audit(ctx, req, 'delete', 'synthetic_suite', s.id, { name: s.name });
    return { ok: true };
  });

  app.post('/synthetics/suites/:id/run', responder, async (req) => {
    const s = await loadSuite(pid(req));
    const body = parse(z.object({ overrides: overridesSchema.optional(), metadata: metadataSchema.optional() }), req.body ?? {});
    const tests = suiteTests(await selectTests(ctx, { tagQuery: '*' }), s.selector ?? {}).map((m) => ({ test: m, rule: s.rules?.[m.id] }));
    if (!tests.length) throw badRequest('The suite has no tests');
    const created = await createBatch(ctx, {
      source: sourceOf(req),
      trigger: 'manual',
      tests,
      overrides: body.overrides,
      metadata: body.metadata,
      suite: s,
      createdBy: userName(user(req)),
    });
    await audit(ctx, req, 'run', 'synthetic_suite', s.id, { batchId: created.batch.id, runs: created.runs.length });
    return { ...(await batchResponse(created.batch.id, req.user ?? null)), skipped: created.skipped };
  });

  // ------------------------------------------------------------ global variables

  const loadVariable = async (id: string) => {
    const [row] = await ctx.db.select().from(syntheticVariables).where(eq(syntheticVariables.id, id));
    if (!row) throw notFound('Variable');
    return row;
  };

  /** Normalizes a TOTP seed (base32 or otpauth:// URI) and its parameters. */
  const totpValue = (input: string, spec: z.infer<typeof totpSchema> | undefined, prev: VariableRow['totp'] | null) => {
    let parsed: ReturnType<typeof parseTotpInput>;
    try {
      parsed = parseTotpInput(input);
    } catch {
      throw badRequest('Enter the TOTP seed in base32 (like JBSWY3DPEHPK3PXP) or an otpauth:// URI');
    }
    const secret = parsed.secret.toUpperCase().replace(/[\s=-]/g, '');
    let bytes = 0;
    try {
      bytes = base32Decode(secret).length;
    } catch (err) {
      throw badRequest(errorMessage(err));
    }
    if (bytes < 10) throw badRequest('The TOTP seed is too short: use at least 16 base32 characters (80 bits)');
    const totp = {
      digits: spec?.digits ?? parsed.digits ?? prev?.digits ?? 6,
      period: spec?.period ?? parsed.period ?? prev?.period ?? 30,
      algorithm: spec?.algorithm ?? parsed.algorithm ?? prev?.algorithm ?? 'SHA1',
    };
    if (totp.digits < 6 || totp.digits > 8) throw badRequest('TOTP codes have 6 to 8 digits');
    if (totp.period < 10 || totp.period > 120) throw badRequest('The TOTP period must be 10 to 120 seconds');
    return { secret, totp };
  };

  const checkFromTest = async (spec: z.infer<typeof fromTestSchema> | undefined) => {
    if (!spec) throw badRequest('Choose the API test and the variable it extracts');
    const [m] = await ctx.db.select({ type: monitors.type, config: monitors.config }).from(monitors).where(eq(monitors.id, spec.testId));
    if (!m) throw badRequest('The source test does not exist');
    if (m.type !== 'api') throw badRequest('The source test must be an API test');
    return spec;
  };

  app.get('/synthetics/variables', viewer, async () => listVariables(ctx));

  app.post('/synthetics/variables', responder, async (req) => {
    const body = parse(createVariableSchema, req.body);
    const [dupe] = await ctx.db.select({ id: syntheticVariables.id }).from(syntheticVariables).where(eq(syntheticVariables.name, body.name));
    if (dupe) throw conflict(`A variable named ${body.name} already exists`);
    const secure = body.kind === 'secret' || body.kind === 'totp' || body.secure;
    let value = body.value;
    let totp: VariableRow['totp'] = null;
    let fromTest: VariableRow['fromTest'] = null;
    if (body.kind === 'totp') ({ secret: value, totp } = totpValue(body.value, body.totp, null));
    if (body.kind === 'from_test') fromTest = await checkFromTest(body.fromTest);
    if (body.kind === 'secret' && !value) throw badRequest('Enter the secret value');
    const [row] = await ctx.db
      .insert(syntheticVariables)
      .values({ name: body.name, kind: body.kind, description: body.description, secure, value: sealIfSecure(ctx, { kind: body.kind, secure }, value), totp, fromTest })
      .returning();
    await audit(ctx, req, 'create', 'synthetic_variable', row!.id, { name: row!.name, kind: row!.kind });
    if (row!.kind === 'from_test') {
      await refreshFromTest(ctx, row!);
      const [fresh] = await ctx.db.select().from(syntheticVariables).where(eq(syntheticVariables.id, row!.id));
      return presentVariable(fresh!, []);
    }
    return presentVariable(row!, []);
  });

  app.put('/synthetics/variables/:id', responder, async (req) => {
    const row = await loadVariable(pid(req));
    const body = parse(updateVariableSchema, req.body);
    const force = (req.query as { force?: string }).force === '1' || (req.query as { force?: string }).force === 'true';
    const name = body.name ?? row.name;
    if (name !== row.name) {
      const [dupe] = await ctx.db.select({ id: syntheticVariables.id }).from(syntheticVariables).where(eq(syntheticVariables.name, name));
      if (dupe) throw conflict(`A variable named ${name} already exists`);
      const used = (await variableUsage(ctx)).get(row.name) ?? [];
      if (used.length && !force) throw conflict(`${row.name} is used by ${used.length} test${used.length > 1 ? 's' : ''} (${used.map((u) => u.name).join(', ')}); rename it there too, then retry with force`);
    }
    const kind = body.kind ?? (row.kind as VariableRow['kind']);
    const secure = kind === 'secret' || kind === 'totp' || (body.secure ?? row.secure);
    const keep = body.value === undefined || body.value === '••••••••';
    // The current plain value, kept when the client sends nothing or the mask back.
    const current = keep ? openRow(ctx, row) : body.value!;
    if (current === null) throw badRequest('The stored value cannot be decrypted (was OPSVORN_SECRET changed?); enter it again');
    let value = current;
    let totp: VariableRow['totp'] = kind === 'totp' ? row.totp : null;
    let fromTest: VariableRow['fromTest'] = kind === 'from_test' ? row.fromTest : null;
    if (kind === 'totp' && (!keep || row.kind !== 'totp' || body.totp)) ({ secret: value, totp } = totpValue(current, body.totp, row.kind === 'totp' ? row.totp : null));
    if (kind === 'from_test' && (body.fromTest || row.kind !== 'from_test')) fromTest = await checkFromTest(body.fromTest ?? row.fromTest ?? undefined);
    if (kind === 'secret' && !value) throw badRequest('Enter the secret value');
    const [updated] = await ctx.db
      .update(syntheticVariables)
      .set({
        name,
        kind,
        description: body.description ?? row.description,
        secure,
        value: sealIfSecure(ctx, { kind, secure }, value),
        totp,
        fromTest,
        ...(kind !== row.kind ? { lastError: null, lastRefreshAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(syntheticVariables.id, row.id))
      .returning();
    await audit(ctx, req, 'update', 'synthetic_variable', row.id, { name });
    const usage = await variableUsage(ctx);
    return presentVariable(updated!, usage.get(updated!.name) ?? []);
  });

  app.delete('/synthetics/variables/:id', responder, async (req) => {
    const row = await loadVariable(pid(req));
    const force = (req.query as { force?: string }).force === '1' || (req.query as { force?: string }).force === 'true';
    const used = (await variableUsage(ctx)).get(row.name) ?? [];
    if (used.length && !force) {
      throw conflict(`${row.name} is used by ${used.length} test${used.length > 1 ? 's' : ''} (${used.map((u) => u.name).join(', ')}); they would fail without it. Delete with force to proceed.`);
    }
    await ctx.db.delete(syntheticVariables).where(eq(syntheticVariables.id, row.id));
    await audit(ctx, req, 'delete', 'synthetic_variable', row.id, { name: row.name });
    return { ok: true };
  });

  // The current code of a TOTP variable, to check the seed against the authenticator app.
  app.get('/synthetics/variables/:id/totp', responder, async (req) => {
    const row = await loadVariable(pid(req));
    if (row.kind !== 'totp') throw badRequest(`${row.name} is not a TOTP variable`);
    const code = currentTotp(ctx, row);
    if (!code) throw badRequest('The seed cannot be decrypted (was OPSVORN_SECRET changed?); enter it again');
    return code;
  });

  app.post('/synthetics/variables/:id/refresh', responder, async (req) => {
    const row = await loadVariable(pid(req));
    if (row.kind !== 'from_test') throw badRequest(`${row.name} does not come from a test`);
    const result = await refreshFromTest(ctx, row);
    const fresh = await loadVariable(row.id);
    const usage = await variableUsage(ctx);
    return { ...result, variable: presentVariable(fresh, usage.get(fresh.name) ?? []) };
  });

  // ------------------------------------------------------------ tests as code

  app.get('/synthetics/export', viewer, async (req, reply) => {
    const q = parse(z.object({ format: z.enum(['yaml', 'json']).default('yaml'), ids: z.string().max(20_000).optional() }), req.query);
    const ids = q.ids ? q.ids.split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s)) : null;
    const mode = hasRole(req.user, 'responder') ? 'secrets' : 'all';
    const tests = await exportTests(ctx, ids, (config) => redactTestConfig(config, mode));
    const doc = { version: 1, tests };
    if (q.format === 'json') return doc;
    const header = '# Opsvorn synthetic tests. Apply with: PUT /api/v1/synthetics/sync (see docs/synthetics.md).\n# Credentials are masked; masked values keep what the test stores today.\n';
    return reply.type('text/yaml; charset=utf-8').send(header + YAML.stringify(doc, { lineWidth: 0 }));
  });

  app.put('/synthetics/sync', { preHandler: requireRole(ctx, 'responder'), bodyLimit: 10 * 1024 * 1024 }, async (req) => {
    const body = parse(
      z.object({ tests: z.array(z.unknown()).max(1000).optional(), yaml: z.string().max(10_000_000).optional(), dryRun: z.boolean().default(false), prune: z.boolean().default(false) }),
      req.body,
    );
    let docs = body.tests;
    if (body.yaml !== undefined) {
      let parsed: unknown;
      try {
        parsed = YAML.parse(body.yaml);
      } catch (err) {
        throw badRequest(`Invalid YAML: ${errorMessage(err)}`);
      }
      docs = Array.isArray(parsed) ? parsed : ((parsed as { tests?: unknown[] } | null)?.tests ?? undefined);
      if (!Array.isArray(docs)) throw badRequest('The YAML must be a list of tests or have a top-level "tests" list');
    }
    if (!docs) throw badRequest('Send "tests" (a list) or "yaml"');
    if (docs.length > 1000) throw badRequest('At most 1000 tests per sync');
    const plan = await syncTests(ctx, svc, user(req), docs, { dryRun: body.dryRun, prune: body.prune });
    if (plan.applied) {
      await audit(ctx, req, 'sync', 'synthetic_tests', null, { created: plan.create.length, updated: plan.update.length, deleted: plan.delete.length });
    }
    return plan;
  });

  app.post('/synthetics/import-recording', { preHandler: requireRole(ctx, 'responder'), bodyLimit: 5 * 1024 * 1024 }, async (req) => {
    const body = parse(z.object({ content: z.string().min(1).max(4_000_000) }), req.body);
    try {
      return importRecording(body.content);
    } catch (err) {
      throw badRequest(`Could not import the recording: ${errorMessage(err)}`);
    }
  });

  // ------------------------------------------------------------ live recorder

  const sessionId = (req: FastifyRequest) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!UUID_RE.test(id)) throw notFound('Recording');
    return id;
  };

  app.post('/synthetics/recorder/sessions', responder, async (req) => {
    const body = parse(
      z.object({
        url: z.string().trim().max(2000).optional(),
        device: z.enum(DEVICE_IDS).optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        fromStep: z.number().int().min(0).max(500).optional(),
        testId: zId.nullable().optional(),
      }),
      req.body ?? {},
    );
    const existing = body.testId ? await loadTest(body.testId) : null;
    if (existing && existing.type !== 'browser') throw badRequest('Only browser tests can be recorded');
    let config: Record<string, unknown> | undefined = body.config ?? (existing ? existing.config : undefined);
    let shownSteps: BrowserStep[] | undefined;
    if (config) {
      const v = validateConfig('browser', existing && body.config ? restoreMasked(config, existing.config) : config);
      if (!v.ok) throw badRequest(`Invalid browser test: ${v.error}`);
      // Replayed steps go back to the editor as it sent them: restored secrets stay on the server.
      const shown = existing && body.config ? validateConfig('browser', config) : null;
      if (shown?.ok) shownSteps = (shown.config as BrowserConfig).steps;
      config = v.config;
    }
    return startRecorder(ctx, user(req), { url: body.url, device: body.device, config, fromStep: body.fromStep, testId: existing?.id ?? null, shownSteps });
  });

  app.get('/synthetics/recorder/sessions/:id', responder, async (req) => recorderState(sessionId(req), user(req)));

  // Server-sent events: JPEG frames, recorded steps, page changes and replay progress.
  app.get('/synthetics/recorder/sessions/:id/stream', responder, async (req, reply) => {
    const id = sessionId(req);
    const u = user(req);
    const state = await recorderState(id, u);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const send = (e: RecorderEvent | { type: 'ping' }) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
      if (e.type === 'closed' && !res.writableEnded) res.end();
    };
    if (state.frame) send({ type: 'frame', ...state.frame });
    send({ type: 'steps', steps: state.steps });
    send({ type: 'page', url: state.url, title: state.title });
    let unsubscribe: () => void = () => {};
    try {
      unsubscribe = subscribeRecorder(id, u, send);
    } catch (err) {
      send({ type: 'closed', reason: errorMessage(err) });
      return;
    }
    const ping = setInterval(() => send({ type: 'ping' }), 20_000);
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // Polling fallback when server-sent events are blocked: waits up to `wait` ms for a newer frame.
  app.get('/synthetics/recorder/sessions/:id/frame', responder, async (req) => {
    const q = req.query as { after?: string; wait?: string };
    return { frame: await nextFrame(sessionId(req), user(req), clampInt(q.after, 0, 0, Number.MAX_SAFE_INTEGER), clampInt(q.wait, 5000, 0, 20_000)) };
  });

  app.post('/synthetics/recorder/sessions/:id/input', responder, async (req) => recorderInput(sessionId(req), user(req), parse(recorderInputSchema, req.body)));

  app.post('/synthetics/recorder/sessions/:id/inspect', responder, async (req) => {
    const body = parse(z.object(xy), req.body);
    return { element: await recorderInspect(sessionId(req), user(req), body.x, body.y) };
  });

  app.post('/synthetics/recorder/sessions/:id/assert', responder, async (req) => recorderAssert(sessionId(req), user(req), parse(recorderAssertSchema, req.body)));

  app.put('/synthetics/recorder/sessions/:id/steps', responder, async (req) => {
    const body = parse(z.object({ steps: z.array(z.record(z.string(), z.unknown())).max(200) }), req.body);
    return { steps: setRecorderSteps(sessionId(req), user(req), body.steps) };
  });

  app.delete('/synthetics/recorder/sessions/:id', responder, async (req) => stopRecorder(sessionId(req), user(req)));

  // ------------------------------------------------------------ private-location runners

  // Variables and subtests a runner needs for the tests it runs: only those used by tests assigned to
  // its location or by synthetics tasks queued for it, so a runner token cannot read other secrets.
  app.get('/synthetics/runner/context', async (req) => {
    const header = req.headers.authorization ?? '';
    if (!header.startsWith('Bearer vgr_')) throw unauthorized('Runner token required');
    const [loc] = await ctx.db.select().from(locations).where(eq(locations.tokenHash, sha256(header.slice(7).trim())));
    if (!loc) throw unauthorized('Invalid runner token');
    const q = req.query as { names?: string; tests?: string; baselines?: string };
    const wantNames = (q.names ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 500);
    const wantTests = (q.tests ?? '').split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s)).slice(0, 100);
    const wantBaselines = (q.baselines ?? '').split(',').map((s) => s.trim()).filter((s) => UUID_RE.test(s)).slice(0, 100);
    if (!wantNames.length && !wantTests.length && !wantBaselines.length) return { variables: {}, totp: {}, secrets: [], tests: {} };

    const configs: unknown[] = (
      await ctx.db
        .select({ config: monitors.config })
        .from(monitors)
        .where(and(inArray(monitors.type, [...TEST_TYPES]), sql`${monitors.locations} @> jsonb_build_array(${loc.id}::text)`))
    ).map((m) => m.config);
    for (const t of liveTasks(ctx, { kind: 'synthetics', locationId: loc.id })) configs.push((t.task.payload as { config?: unknown }).config);
    const allowedNames = new Set<string>();
    const allowedTests = new Set<string>();
    const allowedBaselines = new Set<string>();
    for (const c of configs) {
      for (const n of referencedVariables(c)) allowedNames.add(n);
      for (const t of subtestIds(c)) allowedTests.add(t);
      for (const b of baselineIds(c)) allowedBaselines.add(b);
    }
    const names = wantNames.filter((n) => allowedNames.has(n));
    const tests = wantTests.filter((t) => allowedTests.has(t));
    const baselines = wantBaselines.filter((b) => allowedBaselines.has(b));
    if (wantNames.length + wantTests.length + wantBaselines.length > names.length + tests.length + baselines.length) {
      req.log.warn({ location: loc.id }, 'synthetics: a runner asked for variables, tests or baselines none of its tests use');
    }
    return loadEnv(ctx, { names, tests, baselines });
  });
};

/** Root-level routes: none (the runner context lives under /api/v1 with runner-token auth). */
export const syntheticsRootRoutes: Routes = () => {};
