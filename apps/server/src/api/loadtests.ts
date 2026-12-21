// Load testing API. Tests (CRUD, clone, export and import, importers), runs (start with overrides,
// detail with a ?wait long-poll for CI, per-second series, APM overlay, compare, trend, stop, JUnit
// and JSON downloads), the target allowlist and the instance's safety settings.
//
// Reads need a viewer, tests and runs a responder, the allowlist an admin and the settings an owner.
import { and, asc, desc, eq, inArray, lt, notInArray, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { requireRole } from '../auth';
import { assertionSchema } from '../checks';
import { channels, loadTestRuns, loadTests, locations as locationsTable, monitors, services } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, HttpError, notFound, sleep } from '../lib/util';
import { createTarget, DNS_PREFIX, deleteTarget, listTargets, updateTarget, VERIFY_FILE_PATH, verifyTarget } from '../loadtest/allowlist';
import { EXPORT_FORMAT, exportTest, IMPORT_SOURCES, importFrom, importMonitor, importVigil, type VigilImport } from '../loadtest/importers';
import { analyzeScript, compileScript, issueText } from '../loadtest/k6';
import {
  DEFAULT_NOTIFY,
  type ListRunRow,
  mergeSecrets,
  nextScheduledRun,
  normalizeConfig,
  normalizeSchedule,
  RUN_LIST_COLUMNS,
  type RunRow,
  scheduleError,
  type TestRow,
  toLoadTest,
  toRunDetail,
  toRunListItem,
} from '../loadtest/model';
import { junitXml, summaryJson } from '../loadtest/reports';
import { deleteRun, getRun, isActive, runSeries, startRun, stopRun } from '../loadtest/runs';
import { loadSettings, SETTINGS_CEILING, saveSettings } from '../loadtest/settings';
import {
  ACTIVE_RUN_STATUSES,
  type ApmOverlay,
  compareSteps,
  compareSummaries,
  configErrors,
  DATA_MODES,
  DATA_ORDERS,
  EXECUTOR_TYPES,
  EXTRACTION_SOURCES,
  HTTP_METHODS,
  type K6Analysis,
  type LoadTestConfig,
  type LoadTestListItem,
  MAX_DATA_BYTES,
  MAX_SCENARIOS,
  MAX_STEPS,
  maxVusOf,
  newStepId,
  NOTIFY_ON,
  parseDuration,
  RUN_STATUSES,
  type RunComparison,
  type RunDetail,
  type RunRef,
  type RunResult,
  type RunStatus,
  type RunSummary,
  type RunTrigger,
  type TrendPoint,
  testDuration,
} from '../shared/loadtest';
import { runTelemetryQuery } from '../telemetry/query';
import { audit, clampInt, type Deps, parse, pid, type Routes, rows, zId } from './helpers';

const ACTIVE = [...ACTIVE_RUN_STATUSES] as string[];
const BIG_BODY = { bodyLimit: 8 * 1024 * 1024 };

// ---------------------------------------------------------------- schemas

/** Seconds as a number or a k6 duration ("30s", "5m", "1h30m"). */
const zSeconds = z.union([z.number(), z.string().max(40)]).transform((v, c) => {
  const n = parseDuration(v);
  if (!Number.isFinite(n) || n < 0 || n > 30 * 86_400) {
    c.addIssue({ code: 'custom', message: `"${v}" is not a duration (use 30, "30s", "5m" or "1h30m")` });
    return z.NEVER;
  }
  return n;
});
const zCount = z.number().int().min(0).max(1_000_000);
const zRate = z.number().min(0).max(1_000_000);
const VAR_NAME = /^[A-Za-z_][\w.-]{0,99}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

const zKeyValue = z.object({ name: z.string().max(1000), value: z.string().max(100_000) });
const zThink = z.object({ min: z.number().min(0).max(3600), max: z.number().min(0).max(3600).optional() });
const zStepBase = { id: z.string().max(64).optional(), name: z.string().trim().max(200).optional() };
const zMethod = z
  .string()
  .transform((m) => m.toUpperCase())
  .pipe(z.enum(HTTP_METHODS));

const zHttpStep = z.object({
  kind: z.literal('http'),
  ...zStepBase,
  method: zMethod,
  url: z.string().trim().max(4000),
  query: z.array(zKeyValue).max(100).optional(),
  headers: z.array(zKeyValue).max(100).optional(),
  bodyType: z.enum(['none', 'json', 'form', 'raw']).optional(),
  body: z.string().max(1_000_000).optional(),
  form: z.array(zKeyValue).max(200).optional(),
  checks: z.array(assertionSchema).max(50).optional(),
  extract: z
    .array(z.object({ name: z.string().regex(VAR_NAME, 'Use letters, digits and _ for variable names'), source: z.enum(EXTRACTION_SOURCES), path: z.string().max(1000).optional() }))
    .max(50)
    .optional(),
  think: zThink.nullable().optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
  followRedirects: z.boolean().optional(),
  expectedStatus: z
    .string()
    .trim()
    .max(200)
    .regex(/^(\d{3}(-\d{3})?)(\s*,\s*\d{3}(-\d{3})?)*$/, 'Expected statuses look like "200-399" or "200,404"')
    .optional(),
});
const zSleepStep = z.object({ kind: z.literal('sleep'), ...zStepBase, think: zThink });
const zWsStep = z.object({
  kind: z.literal('ws'),
  ...zStepBase,
  url: z.string().trim().max(4000),
  headers: z.array(zKeyValue).max(100).optional(),
  messages: z.array(z.string().max(100_000)).max(100).optional(),
  expect: z.string().max(10_000).optional(),
  expectCount: z.number().int().min(0).max(10_000).optional(),
  holdMs: z.number().int().min(0).max(600_000).optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
  think: zThink.nullable().optional(),
});
const zBrowserStep = z.object({
  kind: z.literal('browser'),
  ...zStepBase,
  url: z.string().trim().max(4000),
  waitFor: z.string().max(1000).optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
  think: zThink.nullable().optional(),
});
const zGroupStep = z.object({
  kind: z.literal('group'),
  ...zStepBase,
  get steps() {
    return z.array(zStep).max(MAX_STEPS);
  },
});
const zStep: z.ZodType<unknown> = z.discriminatedUnion('kind', [zHttpStep, zSleepStep, zWsStep, zBrowserStep, zGroupStep]);

const zExecutor = z.object({
  type: z.enum(EXECUTOR_TYPES),
  vus: zCount.optional(),
  startVUs: zCount.optional(),
  stages: z
    .array(z.object({ duration: zSeconds, target: zRate }))
    .max(100)
    .optional(),
  duration: zSeconds.optional(),
  rate: zRate.optional(),
  startRate: zRate.optional(),
  timeUnit: zSeconds.optional(),
  preAllocatedVUs: zCount.optional(),
  maxVUs: zCount.optional(),
  iterations: zCount.optional(),
  maxDuration: zSeconds.optional(),
  gracefulStop: zSeconds.optional(),
  gracefulRampDown: zSeconds.optional(),
  startTime: zSeconds.optional(),
});

const zScenario = z.object({
  name: z.string().trim().min(1, 'Every scenario needs a name').max(100),
  executor: zExecutor,
  flow: z.array(zStep).max(MAX_STEPS).default([]),
  data: z.object({ file: z.string().max(200), mode: z.enum(DATA_MODES), order: z.enum(DATA_ORDERS) }).nullable().optional(),
  browser: z.boolean().optional(),
  exec: z.string().trim().max(100).optional(),
});

const zConfig = z.object({
  baseUrl: z.string().trim().max(2000).default(''),
  variables: z.record(z.string().regex(VAR_NAME, 'Use letters, digits and _ for variable names'), z.string().max(100_000)).default({}),
  scenarios: z.array(zScenario).max(MAX_SCENARIOS).default([]),
  thresholds: z
    .array(
      z.object({
        metric: z.string().trim().min(1).max(300),
        condition: z.string().trim().min(1).max(100),
        abortOnFail: z.boolean().optional(),
        delayAbortEval: zSeconds.optional(),
      }),
    )
    .max(100)
    .default([]),
  dataFiles: z
    .array(z.object({ name: z.string().trim().min(1).max(200), content: z.string().max(MAX_DATA_BYTES * 2) }))
    .max(20)
    .default([]),
  options: z
    .object({
      freshConnections: z.boolean().optional(),
      insecureTls: z.boolean().optional(),
      httpTimeoutMs: z.number().int().min(100).max(600_000).optional(),
      maxErrorRate: z.number().min(0).max(100).nullable().optional(),
      maxRedirects: z.number().int().min(0).max(50).optional(),
      userAgent: z.string().max(500).optional(),
    })
    .default({}),
  script: z.string().max(500_000).optional(),
});

const zSchedule = z.object({
  enabled: z.boolean().optional(),
  cron: z.string().trim().min(1).max(100),
  timezone: z
    .string()
    .refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone')
    .optional(),
});

const zNotify = z.object({
  channelIds: z.array(zId).max(20).optional(),
  on: z.enum(NOTIFY_ON).optional(),
  page: z.boolean().optional(),
});

// No defaults on the top-level fields: PATCH must not reset what it leaves out.
const testFields = z.object({
  name: z.string().trim().min(1, 'Give the test a name').max(200),
  description: z.string().max(5000),
  tags: z.array(z.string().trim().min(1).max(100)).max(50),
  kind: z.enum(['flow', 'script']),
  serviceId: zId.nullable(),
  apmService: z.string().trim().max(200).nullable(),
  config: zConfig,
  /** Name → new value; the mask keeps the stored value, null or "" removes it. */
  secrets: z.record(z.string().regex(SECRET_NAME, 'Secret names use letters, digits and _'), z.string().max(20_000).nullable()),
  locations: z.array(z.string().trim().min(1).max(100)).max(10),
  schedule: zSchedule.nullable(),
  notify: zNotify,
});
const createBody = testFields.partial().required({ name: true, config: true });
const patchBody = testFields.partial().extend({ baselineRunId: zId.nullable().optional() });

const zOverrides = z.object({
  baseUrl: z.string().trim().max(2000).optional(),
  variables: z.record(z.string().regex(VAR_NAME), z.string().max(100_000)).optional(),
  vus: z.number().int().min(1).max(1_000_000).optional(),
  rate: z.number().positive().max(1_000_000).optional(),
  duration: zSeconds.optional(),
  locations: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  version: z.string().trim().max(200).optional(),
  commit: z.string().trim().max(200).optional(),
  note: z.string().max(2000).optional(),
});
const startBody = zOverrides.extend({
  /** The same fields nested; top-level fields win. */
  overrides: zOverrides.optional(),
  mode: z.enum(['test', 'breakpoint']).optional(),
  breakpoint: z
    .object({
      startRate: z.number().positive().max(1_000_000),
      stepRate: z.number().positive().max(1_000_000),
      stepDuration: zSeconds,
      maxRate: z.number().positive().max(1_000_000),
      rampDuration: zSeconds.optional(),
      maxVUs: z.number().int().min(1).max(1_000_000).optional(),
    })
    .optional(),
});

const runParams = z.object({ runId: zId });
const runIdOf = (req: FastifyRequest) => parse(runParams, req.params).runId;

// ---------------------------------------------------------------- helpers

/** Fills in the step ids and names an API caller left out. */
function withStepIds(steps: unknown[]): unknown[] {
  return steps.map((raw) => {
    const s = { ...(raw as Record<string, unknown>) };
    if (typeof s.id !== 'string' || !s.id) s.id = newStepId();
    if (s.kind === 'group') s.steps = withStepIds((s.steps as unknown[]) ?? []);
    if (typeof s.name !== 'string' || !s.name.trim()) {
      s.name = s.kind === 'http' ? `${String(s.method)} ${String(s.url)}` : s.kind === 'sleep' ? 'Think time' : s.kind === 'group' ? 'Group' : String(s.url ?? s.kind);
    }
    return s;
  });
}

function cleanConfig(parsed: z.infer<typeof zConfig>): LoadTestConfig {
  const config = normalizeConfig(parsed);
  config.scenarios = config.scenarios.map((s) => ({ ...s, flow: withStepIds(s.flow ?? []) as typeof s.flow }));
  return config;
}

function problems(errors: string[]): string {
  return errors.length === 1 ? errors[0]! : `${errors[0]} (and ${errors.length - 1} more problem${errors.length > 2 ? 's' : ''})`;
}

function scriptEnv(config: Pick<LoadTestConfig, 'baseUrl' | 'variables'>): Record<string, string> {
  return { ...(config.baseUrl ? { BASE_URL: config.baseUrl } : {}), ...config.variables };
}

/** Files a script open()s that the test doesn't have. */
function missingFiles(analysis: Pick<K6Analysis, 'files'>, config: Pick<LoadTestConfig, 'dataFiles'>): string[] {
  const have = new Set(config.dataFiles.map((f) => f.name.split(/[\\/]/).pop()));
  return analysis.files.filter((f) => !have.has(f)).map((f) => `The script opens "${f}": add a data file with that name`);
}

/**
 * Checks that a test can run and returns the config to store. A k6 script's scenarios, thresholds
 * and options come from its `export const options`, read here so that the editor, the run plan and
 * the safety caps all see them. The error-rate guard and the default timeout stay the test's own.
 */
function runnableConfig(kind: string, config: LoadTestConfig): LoadTestConfig {
  let out: LoadTestConfig;
  if (kind === 'script') {
    const script = config.script ?? '';
    const program = compileScript(script, scriptEnv(config));
    const errors = [...program.errors.map(issueText), ...missingFiles(program, config)];
    if (errors.length) throw badRequest(problems(errors));
    const own = config.options;
    out = {
      ...config,
      script,
      scenarios: program.scenarios,
      thresholds: program.thresholds,
      options: {
        ...program.options,
        ...(own.maxErrorRate !== undefined ? { maxErrorRate: own.maxErrorRate } : {}),
        ...(own.httpTimeoutMs !== undefined ? { httpTimeoutMs: own.httpTimeoutMs } : {}),
      },
    };
  } else {
    const { script: _script, ...flow } = config;
    out = flow;
  }
  const errors = configErrors(out);
  if (errors.length) throw badRequest(problems(errors));
  return out;
}

async function assertRefs(ctx: Ctx, input: { serviceId?: string | null; channelIds?: string[]; locations?: string[] }): Promise<void> {
  if (input.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, input.serviceId));
    if (!svc) throw badRequest('Unknown service');
  }
  const ids = [...new Set(input.channelIds ?? [])];
  if (ids.length) {
    const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, ids));
    if (found.length !== ids.length) throw badRequest('Unknown notification channel');
  }
  const locs = [...new Set(input.locations ?? [])].filter((l) => l !== ctx.config.locationId);
  if (locs.length) {
    const found = await ctx.db.select({ id: locationsTable.id }).from(locationsTable).where(inArray(locationsTable.id, locs));
    const known = new Set(found.map((r) => r.id));
    const missing = locs.filter((l) => !known.has(l));
    if (missing.length) throw badRequest(`Unknown location${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  }
}

function checkSchedule(raw: z.infer<typeof zSchedule> | null | undefined) {
  const schedule = raw ? normalizeSchedule({ ...raw, enabled: raw.enabled ?? true, timezone: raw.timezone ?? 'UTC' }) : null;
  if (schedule) {
    const error = scheduleError(schedule);
    if (error) throw badRequest(error);
  }
  return schedule;
}

async function getTest(ctx: Ctx, id: string): Promise<TestRow> {
  const [row] = await ctx.db.select().from(loadTests).where(eq(loadTests.id, id));
  if (!row) throw notFound('Load test');
  return row;
}

const runUrl = (ctx: Ctx, id: string) => `${ctx.config.baseUrl.replace(/\/$/, '')}/load-tests/runs/${id}`;
const userOf = (req: FastifyRequest) => (req.user ? { id: req.user.id, name: req.user.name } : null);
const REF_COLUMNS = { id: loadTestRuns.id, number: loadTestRuns.number, status: loadTestRuns.status, result: loadTestRuns.result };
const refOf = (r: { id: string; number: number; status: string; result: string | null }): RunRef => ({ id: r.id, number: r.number, status: r.status as RunStatus, result: (r.result as RunResult) ?? null });

async function runDetail(ctx: Ctx, run: RunRow, test: TestRow | null): Promise<RunDetail> {
  const detail = toRunDetail(run, test);
  let baseline: RunRef | null = null;
  if (test?.baselineRunId && test.baselineRunId !== run.id) {
    const [b] = await ctx.db.select(REF_COLUMNS).from(loadTestRuns).where(eq(loadTestRuns.id, test.baselineRunId));
    baseline = b ? refOf(b) : null;
  }
  const [prev] = await ctx.db
    .select(REF_COLUMNS)
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.testId, run.testId), lt(loadTestRuns.number, run.number), notInArray(loadTestRuns.status, ACTIVE), sql`${loadTestRuns.summary} is not null`))
    .orderBy(desc(loadTestRuns.number))
    .limit(1);
  return { ...detail, baseline, previous: prev ? refOf(prev) : null, url: runUrl(ctx, run.id) };
}

/** Quotes a search value when it has spaces or search syntax. */
const searchValue = (v: string) => (/^[\w.\-/]+$/.test(v) ? v : `"${v.replace(/(["\\])/g, '\\$1')}"`);

async function apmOverlay(ctx: Ctx, run: RunRow, test: TestRow | null): Promise<ApmOverlay> {
  let service = test?.apmService ?? null;
  if (!service && test?.serviceId) {
    const [svc] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, test.serviceId));
    service = svc?.name ?? null;
  }
  const start = (run.startedAt ?? run.createdAt).getTime();
  // A live run's overlay stops at now: buckets past it would only be empty or partial.
  const range = { from: start - 60_000, to: run.finishedAt ? Math.max(run.finishedAt.getTime() + 30_000, start + 60_000) : Date.now(), maxPoints: 720 };
  if (!service) return { service: null, step: 10_000, from: range.from, to: range.to, points: [], warnings: [] };
  const base = { source: 'spans' as const, query: `service:${searchValue(service)}`, entryOnly: true };
  const [count, errors, p95] = await Promise.all([
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'count' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'error_rate' } }, range),
    runTelemetryQuery(ctx, { ...base, measure: { agg: 'p95', field: '@duration' } }, range),
  ]);
  const step = count.step;
  const byTime = (res: typeof count) => new Map((res.series[0]?.points ?? []).map(([t, v]) => [t, v] as const));
  const c = byTime(count);
  const e = byTime(errors);
  const p = byTime(p95);
  const times = [...new Set([...c.keys(), ...e.keys(), ...p.keys()])].sort((a, b) => a - b);
  return {
    service,
    step,
    from: count.from,
    to: count.to,
    points: times.map((t) => {
      const n = c.get(t);
      return { t, rps: n === null || n === undefined ? null : n / (step / 1000), errorRate: e.get(t) ?? null, p95: p.get(t) ?? null };
    }),
    warnings: [...new Set([...count.warnings, ...errors.warnings, ...p95.warnings])],
  };
}

async function compareRuns(ctx: Ctx, run: RunRow, test: TestRow | null, baselineId: string | null): Promise<RunComparison> {
  let base: RunRow | undefined;
  if (baselineId) {
    [base] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, baselineId));
    if (!base) throw notFound('Baseline run');
  } else if (test?.baselineRunId && test.baselineRunId !== run.id) {
    [base] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, test.baselineRunId));
  }
  if (!base) {
    [base] = await ctx.db
      .select()
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, run.testId), lt(loadTestRuns.number, run.number), sql`${loadTestRuns.summary} is not null`))
      .orderBy(desc(loadTestRuns.number))
      .limit(1);
  }
  if (!base) throw badRequest('There is no earlier run of this test to compare with');
  if (base.id === run.id) throw badRequest('Pick a different run to compare with');
  const cur = run.summary as RunSummary | null;
  const old = base.summary as RunSummary | null;
  if (!cur) throw badRequest(isActive(run) ? 'The run is still in progress' : 'This run has no results to compare');
  if (!old) throw badRequest(`Run #${base.number} has no results to compare`);
  const deltas = compareSummaries(old, cur);
  const steps = compareSteps(old, cur);
  const keys = new Map<string, { metric: string; condition: string }>();
  for (const t of [...old.thresholds, ...cur.thresholds]) keys.set(`${t.metric}\u0000${t.condition}`, { metric: t.metric, condition: t.condition });
  const find = (list: RunSummary['thresholds'], k: { metric: string; condition: string }) => list.find((t) => t.metric === k.metric && t.condition === k.condition) ?? null;
  const [baseTest] = base.testId === run.testId ? [test] : await ctx.db.select().from(loadTests).where(eq(loadTests.id, base.testId));
  return {
    run: toRunListItem(run, test?.name ?? 'Deleted test'),
    baseline: toRunListItem(base, baseTest?.name ?? 'Deleted test'),
    deltas,
    steps,
    thresholds: [...keys.values()].map((k) => ({ ...k, base: find(old.thresholds, k), current: find(cur.thresholds, k) })),
    regressions: deltas.filter((d) => d.regression).length + steps.filter((s) => s.regression).length,
  };
}

interface RecentRow {
  id: string;
  test_id: string;
  number: number | string;
  status: string;
  result: string | null;
  p95: number | string | null;
  rps: number | string | null;
  started_at: string | Date | null;
  rn: number | string;
}

async function listItems(ctx: Ctx, tests: TestRow[]): Promise<LoadTestListItem[]> {
  if (!tests.length) return [];
  const ids = sql.join(
    tests.map((t) => sql`${t.id}`),
    sql`, `,
  );
  const recent = rows<RecentRow>(
    await ctx.db.execute(sql`
      select id, test_id, number, status, result, p95, rps, started_at, rn from (
        select id, test_id, number, status, result, p95, rps, started_at,
               row_number() over (partition by test_id order by number desc) as rn
        from load_test_runs where test_id in (${ids})
      ) r where rn <= 20`),
  );
  const lastIds = recent.filter((r) => Number(r.rn) === 1).map((r) => r.id);
  const lastRows: ListRunRow[] = lastIds.length ? await ctx.db.select(RUN_LIST_COLUMNS).from(loadTestRuns).where(inArray(loadTestRuns.id, lastIds)) : [];
  const lastByTest = new Map(lastRows.map((r) => [r.testId, r]));
  const num = (v: number | string | null) => (v === null ? null : Number(v));
  return tests.map((row) => {
    const t = toLoadTest(row);
    const mine = recent.filter((r) => r.test_id === row.id).sort((a, b) => Number(a.number) - Number(b.number));
    const last = lastByTest.get(row.id);
    return {
      id: t.id,
      name: t.name,
      description: t.description,
      tags: t.tags,
      kind: t.kind,
      serviceId: t.serviceId,
      apmService: t.apmService,
      locations: t.locations,
      schedule: t.schedule,
      nextRunAt: t.nextRunAt,
      updatedAt: t.updatedAt,
      scenarios: t.config.scenarios.length,
      maxVus: t.config.scenarios.reduce((n, s) => n + maxVusOf(s.executor), 0),
      durationSec: testDuration(t.config.scenarios),
      lastRun: last ? toRunListItem(last, t.name) : null,
      recent: mine.map((r) => ({
        id: r.id,
        number: Number(r.number),
        status: r.status as RunStatus,
        result: (r.result as RunResult) ?? null,
        p95: num(r.p95),
        rps: num(r.rps),
        startedAt: r.started_at === null ? null : new Date(r.started_at).toISOString(),
      })),
      running: mine.filter((r) => ACTIVE.includes(r.status)).length,
    };
  });
}

/** Re-reads the run every second until it finishes, the time is up or the client goes away. */
async function waitForRun(ctx: Ctx, id: string, seconds: number, gone: () => boolean): Promise<{ run: RunRow; test: TestRow | null }> {
  let current = await getRun(ctx, id);
  const deadline = Date.now() + seconds * 1000;
  while (isActive(current.run) && Date.now() < deadline && !gone()) {
    await sleep(Math.min(1000, Math.max(20, deadline - Date.now())));
    current = await getRun(ctx, id);
  }
  return current;
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'load-test'
  );
}

/** Importers throw plain errors for bad input: those are the caller's problem (400). */
function asBadRequest(err: unknown): never {
  if (err instanceof HttpError) throw err;
  throw badRequest(errorMessage(err));
}

// ---------------------------------------------------------------- routes

export const loadTestRoutes: Routes = (app, { ctx }: Deps) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const owner = { preHandler: requireRole(ctx, 'owner') };

  // ---- tests

  app.get('/load-tests', viewer, async () => {
    const list = await ctx.db.select().from(loadTests).orderBy(asc(loadTests.name));
    return listItems(ctx, list);
  });

  app.post('/load-tests', { ...responder, ...BIG_BODY }, async (req, reply) => {
    const body = parse(createBody, req.body);
    const kind = body.kind ?? 'flow';
    const config = runnableConfig(kind, cleanConfig(body.config));
    const notify = { ...DEFAULT_NOTIFY, ...body.notify, channelIds: [...new Set(body.notify?.channelIds ?? [])] };
    const serviceId = body.serviceId ?? null;
    if (notify.page && !serviceId) throw badRequest('Paging needs a service: pick the service whose on-call should be paged');
    await assertRefs(ctx, { serviceId, channelIds: notify.channelIds, locations: body.locations });
    const schedule = checkSchedule(body.schedule);
    const [row] = await ctx.db
      .insert(loadTests)
      .values({
        name: body.name,
        description: body.description ?? '',
        tags: [...new Set(body.tags ?? [])],
        kind,
        serviceId,
        apmService: body.apmService || null,
        config: config as unknown as Record<string, unknown>,
        secrets: mergeSecrets(ctx.secret, {}, body.secrets),
        locations: [...new Set(body.locations ?? [])],
        schedule: schedule as unknown as Record<string, unknown> | null,
        notify: notify as unknown as Record<string, unknown>,
        nextRunAt: nextScheduledRun(schedule),
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'loadtest.create', 'load_test', row!.id, { name: row!.name });
    return reply.code(201).send(toLoadTest(row!));
  });

  app.post('/load-tests/import/preview', { ...responder, bodyLimit: 32 * 1024 * 1024 }, async (req) => {
    const body = parse(
      z.object({
        source: z.enum(IMPORT_SOURCES),
        content: z
          .string()
          .max(30 * 1024 * 1024)
          .optional(),
        monitorId: zId.optional(),
        operations: z.array(z.string().max(2000)).max(1000).nullable().optional(),
        keepStatic: z.boolean().optional(),
      }),
      req.body,
    );
    if (body.source === 'monitor') {
      if (!body.monitorId) throw badRequest('Pick a monitor to import');
      const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, body.monitorId));
      if (!m) throw notFound('Monitor');
      try {
        return importMonitor({ name: m.name, type: m.type, timeoutMs: m.timeoutMs, config: (m.config ?? {}) as Record<string, unknown>, tags: m.tags ?? [] });
      } catch (err) {
        asBadRequest(err);
      }
    }
    if (!body.content?.trim()) throw badRequest('Paste or upload something to import');
    try {
      return importFrom(body.source, body.content, { operations: body.operations ?? null, keepStatic: body.keepStatic });
    } catch (err) {
      asBadRequest(err);
    }
  });

  app.post('/load-tests/import', { ...responder, ...BIG_BODY }, async (req, reply) => {
    let imported: VigilImport;
    try {
      imported = importVigil(req.body as Record<string, unknown>);
    } catch (err) {
      asBadRequest(err);
    }
    const config = runnableConfig(imported.kind, cleanConfig(parse(zConfig, imported.config)));
    await assertRefs(ctx, { locations: imported.locations });
    // importVigil switches imported schedules and paging off.
    const schedule = checkSchedule(imported.schedule);
    const [row] = await ctx.db
      .insert(loadTests)
      .values({
        name: imported.name.trim().slice(0, 200) || 'Imported test',
        description: imported.description.slice(0, 5000),
        tags: imported.tags.slice(0, 50),
        kind: imported.kind,
        apmService: imported.apmService,
        config: config as unknown as Record<string, unknown>,
        secrets: {},
        locations: imported.locations,
        schedule: schedule as unknown as Record<string, unknown> | null,
        notify: imported.notify as unknown as Record<string, unknown>,
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'loadtest.import', 'load_test', row!.id, { name: row!.name });
    return reply.code(201).send({ test: toLoadTest(row!), warnings: imported.warnings });
  });

  // ---- k6 scripts

  /** What Vigil reads from a k6 script (scenarios, thresholds, URLs, problems with line numbers), for the editor. */
  app.post('/load-tests/script/analyze', { ...responder, ...BIG_BODY }, async (req): Promise<K6Analysis> => {
    const body = parse(
      z.object({
        script: z.string().max(500_000),
        baseUrl: z.string().trim().max(2000).default(''),
        variables: z.record(z.string().max(100), z.string().max(100_000)).default({}),
        dataFiles: zConfig.shape.dataFiles,
      }),
      req.body,
    );
    const analysis = analyzeScript(body.script, scriptEnv(body));
    if (!analysis.errors.length) {
      const config: LoadTestConfig = { ...body, script: body.script, scenarios: analysis.scenarios, thresholds: analysis.thresholds, options: analysis.options };
      for (const message of [...missingFiles(analysis, config), ...configErrors(config)]) analysis.errors.push({ line: null, message });
    }
    return analysis;
  });

  // ---- settings and allowlist (static paths before /load-tests/:id)

  app.get('/load-tests/settings', viewer, async () => {
    const [active] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(loadTestRuns)
      .where(inArray(loadTestRuns.status, ACTIVE));
    return { settings: await loadSettings(ctx), ceiling: SETTINGS_CEILING, activeRuns: Number(active?.n ?? 0) };
  });

  app.put('/load-tests/settings', owner, async (req) => {
    const body = parse(
      z.object({
        maxVus: z.number().int().min(1).optional(),
        maxRps: z.number().int().min(1).optional(),
        maxDurationSec: z.number().int().min(10).optional(),
        maxConcurrentRuns: z.number().int().min(1).optional(),
        defaultMaxErrorRate: z.number().min(1).max(100).nullable().optional(),
        allowScriptsOnServer: z.boolean().optional(),
      }),
      req.body,
    );
    const settings = await saveSettings(ctx, body);
    await audit(ctx, req, 'loadtest.settings', 'setting', 'loadtest.settings', body);
    return { settings, ceiling: SETTINGS_CEILING };
  });

  app.get('/load-tests/allowlist', viewer, async () => ({ targets: await listTargets(ctx), filePath: VERIFY_FILE_PATH, dnsPrefix: DNS_PREFIX }));

  app.post('/load-tests/allowlist', admin, async (req, reply) => {
    const body = parse(z.object({ host: z.string().trim().min(1).max(300), method: z.enum(['manual', 'dns', 'file']).default('dns'), note: z.string().max(500).optional() }), req.body);
    let entry: Awaited<ReturnType<typeof createTarget>>;
    try {
      entry = await createTarget(ctx, body, req.user ?? null);
    } catch (err) {
      asBadRequest(err);
    }
    await audit(ctx, req, 'loadtest.allowlist.add', 'load_test_target', entry.id, { host: entry.host, method: entry.method });
    return reply.code(201).send(entry);
  });

  app.patch('/load-tests/allowlist/:id', admin, async (req) => {
    const body = parse(z.object({ note: z.string().max(500).optional(), method: z.enum(['manual', 'dns', 'file']).optional() }), req.body);
    const entry = await updateTarget(ctx, pid(req), body);
    await audit(ctx, req, 'loadtest.allowlist.update', 'load_test_target', entry.id, { host: entry.host, ...body });
    return entry;
  });

  app.post('/load-tests/allowlist/:id/verify', admin, async (req) => {
    const entry = await verifyTarget(ctx, pid(req));
    if (entry.verified) await audit(ctx, req, 'loadtest.allowlist.verify', 'load_test_target', entry.id, { host: entry.host });
    return entry;
  });

  app.delete('/load-tests/allowlist/:id', admin, async (req, reply) => {
    const entry = await deleteTarget(ctx, pid(req));
    await audit(ctx, req, 'loadtest.allowlist.remove', 'load_test_target', entry.id, { host: entry.host });
    return reply.code(204).send();
  });

  // ---- runs across tests

  app.get('/load-tests/runs', viewer, async (req) => {
    const q = parse(
      z.object({
        testId: zId.optional(),
        status: z.enum(['active', 'finished', ...RUN_STATUSES]).optional(),
        limit: z.coerce.number().optional(),
        before: z.iso.datetime({ offset: true }).optional(),
      }),
      req.query,
    );
    const where = [
      q.testId ? eq(loadTestRuns.testId, q.testId) : undefined,
      q.status === 'active' ? inArray(loadTestRuns.status, ACTIVE) : q.status === 'finished' ? notInArray(loadTestRuns.status, ACTIVE) : q.status ? eq(loadTestRuns.status, q.status) : undefined,
      q.before ? lt(loadTestRuns.createdAt, new Date(q.before)) : undefined,
    ].filter((w) => w !== undefined);
    const list = await ctx.db
      .select({ ...RUN_LIST_COLUMNS, testName: loadTests.name })
      .from(loadTestRuns)
      .leftJoin(loadTests, eq(loadTests.id, loadTestRuns.testId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(loadTestRuns.createdAt))
      .limit(clampInt(q.limit, 100, 1, 500));
    return list.map((r) => toRunListItem(r, r.testName ?? 'Deleted test'));
  });

  app.get('/load-tests/runs/:runId', viewer, async (req, reply) => {
    const id = runIdOf(req);
    const wait = clampInt((req.query as { wait?: unknown }).wait, 0, 0, 300);
    let gone = false;
    reply.raw.once('close', () => {
      gone = true;
    });
    const { run, test } = wait ? await waitForRun(ctx, id, wait, () => gone) : await getRun(ctx, id);
    return runDetail(ctx, run, test);
  });

  app.get('/load-tests/runs/:runId/series', viewer, async (req) => {
    const q = parse(z.object({ location: z.string().max(100).optional(), since: z.coerce.number().optional(), maxPoints: z.coerce.number().optional() }), req.query);
    return runSeries(ctx, runIdOf(req), { location: q.location ?? null, since: q.since ?? null, maxPoints: clampInt(q.maxPoints, 600, 10, 5000) });
  });

  app.get('/load-tests/runs/:runId/apm', viewer, async (req) => {
    const { run, test } = await getRun(ctx, runIdOf(req));
    return apmOverlay(ctx, run, test);
  });

  app.get('/load-tests/runs/:runId/compare', viewer, async (req) => {
    const q = parse(z.object({ baseline: zId.optional() }), req.query);
    const { run, test } = await getRun(ctx, runIdOf(req));
    return compareRuns(ctx, run, test, q.baseline ?? null);
  });

  app.get('/load-tests/runs/:runId/junit.xml', viewer, async (req, reply) => {
    const { run, test } = await getRun(ctx, runIdOf(req));
    const detail = toRunDetail(run, test);
    return reply
      .header('content-type', 'application/xml; charset=utf-8')
      .header('content-disposition', `attachment; filename="${slug(detail.testName ?? '')}-run-${run.number}.junit.xml"`)
      .send(junitXml(detail, runUrl(ctx, run.id)));
  });

  app.get('/load-tests/runs/:runId/summary.json', viewer, async (req, reply) => {
    const { run, test } = await getRun(ctx, runIdOf(req));
    const detail = toRunDetail(run, test);
    return reply.header('content-disposition', `attachment; filename="${slug(detail.testName ?? '')}-run-${run.number}.summary.json"`).send(summaryJson(detail, runUrl(ctx, run.id)));
  });

  app.post('/load-tests/runs/:runId/stop', responder, async (req) => {
    const id = runIdOf(req);
    await stopRun(ctx, id, userOf(req));
    await audit(ctx, req, 'loadtest.run.stop', 'load_test_run', id);
    const { run, test } = await getRun(ctx, id);
    return runDetail(ctx, run, test);
  });

  app.patch('/load-tests/runs/:runId', responder, async (req) => {
    const id = runIdOf(req);
    const body = parse(z.object({ note: z.string().max(2000).nullable().optional(), baseline: z.boolean().optional() }), req.body);
    const { run, test } = await getRun(ctx, id);
    if (body.note !== undefined) await ctx.db.update(loadTestRuns).set({ note: body.note?.trim() || null }).where(eq(loadTestRuns.id, id));
    if (body.baseline !== undefined && test) {
      if (body.baseline && !run.summary) throw badRequest('Only a finished run with results can be the baseline');
      const next = body.baseline ? id : test.baselineRunId === id ? null : test.baselineRunId;
      await ctx.db.update(loadTests).set({ baselineRunId: next }).where(eq(loadTests.id, test.id));
      await audit(ctx, req, body.baseline ? 'loadtest.baseline.set' : 'loadtest.baseline.clear', 'load_test', test.id, { runId: id });
    }
    const fresh = await getRun(ctx, id);
    return runDetail(ctx, fresh.run, fresh.test);
  });

  app.delete('/load-tests/runs/:runId', responder, async (req, reply) => {
    const id = runIdOf(req);
    await deleteRun(ctx, id);
    await audit(ctx, req, 'loadtest.run.delete', 'load_test_run', id);
    return reply.code(204).send();
  });

  // ---- one test

  app.get('/load-tests/:id', viewer, async (req) => toLoadTest(await getTest(ctx, pid(req))));

  app.patch('/load-tests/:id', { ...responder, ...BIG_BODY }, async (req) => {
    const id = pid(req);
    const body = parse(patchBody, req.body);
    const row = await getTest(ctx, id);
    const values: Partial<typeof loadTests.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) values.name = body.name;
    if (body.description !== undefined) values.description = body.description;
    if (body.tags !== undefined) values.tags = [...new Set(body.tags)];
    if (body.apmService !== undefined) values.apmService = body.apmService || null;
    if (body.serviceId !== undefined) values.serviceId = body.serviceId;
    if (body.locations !== undefined) values.locations = [...new Set(body.locations)];
    if (body.kind !== undefined) values.kind = body.kind;
    if (body.config !== undefined || body.kind !== undefined) {
      const config = body.config !== undefined ? cleanConfig(body.config) : normalizeConfig(row.config);
      values.config = runnableConfig(body.kind ?? row.kind, config) as unknown as Record<string, unknown>;
    }
    if (body.secrets !== undefined) values.secrets = mergeSecrets(ctx.secret, row.secrets ?? {}, body.secrets);
    const current = toLoadTest(row).notify;
    const notify = body.notify ? { ...current, ...body.notify, channelIds: [...new Set(body.notify.channelIds ?? current.channelIds)] } : current;
    if (body.notify) values.notify = notify as unknown as Record<string, unknown>;
    const serviceId = body.serviceId !== undefined ? body.serviceId : row.serviceId;
    if (notify.page && !serviceId) throw badRequest('Paging needs a service: pick the service whose on-call should be paged');
    await assertRefs(ctx, { serviceId: body.serviceId, channelIds: body.notify?.channelIds, locations: body.locations });
    if (body.schedule !== undefined) {
      const schedule = checkSchedule(body.schedule);
      values.schedule = schedule as unknown as Record<string, unknown> | null;
      values.nextRunAt = nextScheduledRun(schedule);
    }
    if (body.baselineRunId !== undefined) {
      if (body.baselineRunId) {
        const [b] = await ctx.db
          .select({ testId: loadTestRuns.testId, done: sql<boolean>`${loadTestRuns.summary} is not null` })
          .from(loadTestRuns)
          .where(eq(loadTestRuns.id, body.baselineRunId));
        if (!b || b.testId !== id) throw badRequest('The baseline must be a run of this test');
        if (!b.done) throw badRequest('Only a finished run with results can be the baseline');
      }
      values.baselineRunId = body.baselineRunId;
    }
    const [updated] = await ctx.db.update(loadTests).set(values).where(eq(loadTests.id, id)).returning();
    await audit(ctx, req, 'loadtest.update', 'load_test', id, { fields: Object.keys(body) });
    return toLoadTest(updated!);
  });

  app.delete('/load-tests/:id', responder, async (req, reply) => {
    const id = pid(req);
    const row = await getTest(ctx, id);
    const [active] = await ctx.db
      .select({ id: loadTestRuns.id })
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, id), inArray(loadTestRuns.status, ACTIVE)))
      .limit(1);
    if (active) throw conflict('A run of this test is in progress: stop it before deleting the test');
    await ctx.db.delete(loadTests).where(eq(loadTests.id, id));
    await audit(ctx, req, 'loadtest.delete', 'load_test', id, { name: row.name });
    return reply.code(204).send();
  });

  app.post('/load-tests/:id/clone', responder, async (req, reply) => {
    const row = await getTest(ctx, pid(req));
    const body = parse(z.object({ name: z.string().trim().min(1).max(200).optional() }).default({}), req.body ?? {});
    const schedule = normalizeSchedule(row.schedule);
    const [copy] = await ctx.db
      .insert(loadTests)
      .values({
        name: body.name ?? `${row.name} (copy)`.slice(0, 200),
        description: row.description,
        tags: row.tags,
        kind: row.kind,
        serviceId: row.serviceId,
        apmService: row.apmService,
        config: row.config,
        secrets: row.secrets,
        locations: row.locations,
        // A copy must not double the scheduled load.
        schedule: schedule ? ({ ...schedule, enabled: false } as unknown as Record<string, unknown>) : null,
        notify: row.notify,
        createdBy: req.user?.id ?? null,
      })
      .returning();
    await audit(ctx, req, 'loadtest.clone', 'load_test', copy!.id, { from: row.id });
    return reply.code(201).send(toLoadTest(copy!));
  });

  app.get('/load-tests/:id/export', viewer, async (req, reply) => {
    const row = await getTest(ctx, pid(req));
    return reply.header('content-disposition', `attachment; filename="${slug(row.name)}.${EXPORT_FORMAT}.json"`).send(exportTest(toLoadTest(row)));
  });

  app.get('/load-tests/:id/runs', viewer, async (req) => {
    const id = pid(req);
    await getTest(ctx, id);
    const q = parse(z.object({ limit: z.coerce.number().optional(), before: z.coerce.number().int().optional() }), req.query);
    const list = await ctx.db
      .select(RUN_LIST_COLUMNS)
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, id), q.before ? lt(loadTestRuns.number, q.before) : undefined))
      .orderBy(desc(loadTestRuns.number))
      .limit(clampInt(q.limit, 50, 1, 500));
    return list.map((r) => toRunListItem(r));
  });

  app.post('/load-tests/:id/runs', responder, async (req, reply) => {
    const id = pid(req);
    const body = parse(startBody, req.body ?? {});
    const { overrides: nested, mode, breakpoint, ...top } = body;
    const overrides = { ...(nested ?? {}), ...Object.fromEntries(Object.entries(top).filter(([, v]) => v !== undefined)) };
    const test = await getTest(ctx, id);
    const trigger: RunTrigger = req.user?.via === 'api_key' ? 'api' : 'manual';
    const run = await startRun(ctx, id, { overrides, mode: mode ?? 'test', breakpoint: breakpoint ?? null, trigger, user: userOf(req) });
    await audit(ctx, req, 'loadtest.run.start', 'load_test_run', run.id, { testId: id, number: run.number, mode: run.mode, trigger });
    return reply.code(201).send(await runDetail(ctx, run, test));
  });

  app.get('/load-tests/:id/trend', viewer, async (req) => {
    const id = pid(req);
    await getTest(ctx, id);
    const limit = clampInt((req.query as { limit?: unknown }).limit, 30, 2, 200);
    const list = await ctx.db
      .select({
        id: loadTestRuns.id,
        number: loadTestRuns.number,
        status: loadTestRuns.status,
        result: loadTestRuns.result,
        mode: loadTestRuns.mode,
        trigger: loadTestRuns.trigger,
        startedAt: loadTestRuns.startedAt,
        durationSec: loadTestRuns.durationSec,
        reqs: loadTestRuns.reqs,
        rps: loadTestRuns.rps,
        p95: loadTestRuns.p95,
        p99: sql<number | string | null>`(${loadTestRuns.summary} #>> '{timings,duration,p99}')::float8`,
        failRate: loadTestRuns.failRate,
        vusMax: loadTestRuns.vusMax,
        version: loadTestRuns.version,
        commit: loadTestRuns.commit,
      })
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, id), notInArray(loadTestRuns.status, ACTIVE), sql`${loadTestRuns.summary} is not null`))
      .orderBy(desc(loadTestRuns.number))
      .limit(limit);
    return list.reverse().map(
      (r): TrendPoint => ({
        ...r,
        status: r.status as RunStatus,
        result: (r.result as RunResult) ?? null,
        mode: r.mode === 'breakpoint' ? 'breakpoint' : 'test',
        trigger: r.trigger as RunTrigger,
        startedAt: r.startedAt?.toISOString() ?? null,
        p99: r.p99 === null ? null : Number(r.p99),
      }),
    );
  });
};

/** No root-level routes: everything lives under /api/v1. */
export const loadTestRootRoutes: Routes = () => {};
