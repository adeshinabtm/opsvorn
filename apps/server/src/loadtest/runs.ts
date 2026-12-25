// Load test runs: starting one (caps, allowlist, one task per location through the runner seam),
// folding what the engines report into live state, per-second points and metrics, finishing with a
// merged summary and verdict, stopping, and recovering runs whose process went away.
//
// Every task of a run lives in one process (local tasks where the run started, private-location
// tasks on the leader), so the per-run mutex below serializes all writes the sink makes. Other
// instances only ever set `live.stopping` (Stop button) or finish runs whose heartbeat went stale.
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { pgErrorCode } from '../db/client';
import { loadTestPoints, loadTestRuns, loadTests, locations as locationsTable } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../lib/util';
import { cancelTaskByKey, enqueueTask, liveTasks, registerTaskSink, type RunnerTask, type TaskLogLine, type TaskOutcome } from '../runner/tasks';
import {
  ACTIVE_RUN_STATUSES,
  applyOverrides,
  type BreakingPoint,
  type BreakpointOptions,
  breakpointConfig,
  breakpointErrors,
  breakpointSteps,
  configErrors,
  formatDuration,
  formatMs,
  type LoadTestConfig,
  type LocationSummary,
  parseThreshold,
  planTotals,
  type RunLive,
  type RunLiveLocation,
  type RunMode,
  type RunOverrides,
  type RunPoint,
  type RunResult,
  type RunStatus,
  type RunStopping,
  type RunTrigger,
  splitExecutor,
  splitInt,
  testDuration,
  type ThresholdResult,
  compare,
  formatThresholdValue,
} from '../shared/loadtest';
import { assertTargetsAllowed } from './allowlist';
import { afterRunFinished, learnStepNames, type MetricContext, metricContext, recordRunStarted, writeTickMetrics } from './effects';
import type { LoadProgress, LoadTaskPayload, LoadTaskResult } from './handler';
import { type HistJson, mergeHists } from './histogram';
import { liveOf, normalizeConfig, openSecrets, type RunRow, type TestRow, traceIdPrefix } from './model';
import { loadSettings } from './settings';
import { buildSummary, evaluateThresholds, RunStats, type SnapshotJson, type TickPoint } from './stats';

export const RUN_LOG_LIMIT = 500;
export const MAX_RUN_LOCATIONS = 10;
/** How often instances refresh the heartbeat of runs whose tasks they hold. */
export const HEARTBEAT_MS = 10_000;
/** A run whose heartbeat is older than this has lost the process that ran it. */
export const STALE_MS = 60_000;

const ACTIVE = [...ACTIVE_RUN_STATUSES] as string[];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'lost']);
const BROKEN = new Set(['failed', 'timed_out', 'lost']);

export interface RunUser {
  id: string | null;
  name: string | null;
}

export interface StartRunInput {
  overrides?: RunOverrides | null;
  trigger: RunTrigger;
  mode?: RunMode;
  breakpoint?: BreakpointOptions | null;
  user?: RunUser | null;
}

const runLock = (runId: string) => `loadtest:run:${runId}`;
const taskKey = (runId: string, location: string) => `${runId}:${location}`;

// ---------------------------------------------------------------- per-run state in this process

interface RunState {
  runId: string;
  testId: string;
  mode: RunMode;
  config: LoadTestConfig;
  locations: string[];
  live: RunLive;
  snapshots: Record<string, SnapshotJson>;
  mc: MetricContext;
  /** Breakpoint runs: hold windows already judged. */
  judged: number;
  breakpoint: BreakpointOptions | null;
}

const states = new WeakMap<Ctx, Map<string, RunState>>();

function stateMap(ctx: Ctx): Map<string, RunState> {
  let m = states.get(ctx);
  if (!m) {
    m = new Map();
    states.set(ctx, m);
  }
  return m;
}

const blankLocation = (): RunLiveLocation => ({ status: 'queued', elapsed: 0, vus: 0, reqs: 0, failed: 0, rps: 0, p95: null });

export function initialLive(config: LoadTestConfig, locs: string[]): RunLive {
  return {
    elapsed: 0,
    planned: testDuration(config.scenarios),
    stage: null,
    vus: 0,
    rps: 0,
    p95: null,
    failRate: 0,
    thresholds: [],
    locations: Object.fromEntries(locs.map((l) => [l, blankLocation()])),
    stopping: null,
    updatedAt: Date.now(),
  };
}

/** Run-wide live numbers from the locations'. */
function rollUp(live: RunLive): RunLive {
  const locs = Object.values(live.locations);
  const running = locs.filter((l) => l.status === 'running');
  const reqs = locs.reduce((n, l) => n + (l.reqs ?? 0), 0);
  const failed = locs.reduce((n, l) => n + (l.failed ?? 0), 0);
  const p95s = running.map((l) => l.p95).filter((v): v is number => typeof v === 'number');
  return {
    ...live,
    elapsed: Math.max(0, ...locs.map((l) => l.elapsed)),
    vus: running.reduce((n, l) => n + l.vus, 0),
    rps: running.reduce((n, l) => n + (l.rps ?? 0), 0),
    p95: p95s.length ? Math.max(...p95s) : null,
    failRate: reqs ? failed / reqs : 0,
    updatedAt: Date.now(),
  };
}

/** Loads (or returns the cached) state of a run. Call with the run's lock held. */
async function runState(ctx: Ctx, runId: string): Promise<RunState | null> {
  const map = stateMap(ctx);
  const cached = map.get(runId);
  if (cached) return cached;
  const [run] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
  if (!run || !ACTIVE.includes(run.status)) return null;
  const [test] = await ctx.db.select({ id: loadTests.id, name: loadTests.name, apmService: loadTests.apmService }).from(loadTests).where(eq(loadTests.id, run.testId));
  const config = normalizeConfig(run.config);
  const locs = run.locations ?? [];
  const live = liveOf(run) ?? initialLive(config, locs);
  for (const l of locs) live.locations[l] ??= blankLocation();
  const bp = (run.overrides as { breakpoint?: BreakpointOptions } | null)?.breakpoint ?? null;
  const state: RunState = {
    runId,
    testId: run.testId,
    mode: run.mode === 'breakpoint' ? 'breakpoint' : 'test',
    config,
    locations: locs,
    live,
    snapshots: { ...((run.snapshot ?? {}) as Record<string, SnapshotJson>) },
    mc: metricContext(test ?? { id: run.testId, name: 'Deleted test', apmService: null }, run),
    judged: 0,
    breakpoint: run.mode === 'breakpoint' ? bp : null,
  };
  map.set(runId, state);
  return state;
}

/**
 * Saves live state, keeping a `stopping` another instance may have stored meanwhile, and bumps the
 * heartbeat. Returns whether the run is still active and the stored stop request.
 */
async function saveLive(ctx: Ctx, runId: string, live: RunLive, extra: PgUpdateSetSource<typeof loadTestRuns> = {}): Promise<{ active: boolean; stopping: RunStopping | null }> {
  const rows = await ctx.db
    .update(loadTestRuns)
    .set({
      ...extra,
      live: sql`${JSON.stringify(live)}::jsonb || jsonb_strip_nulls(jsonb_build_object('stopping', ${loadTestRuns.live} -> 'stopping'))`,
      heartbeatAt: new Date(),
    })
    .where(and(eq(loadTestRuns.id, runId), inArray(loadTestRuns.status, ACTIVE)))
    .returning({ live: loadTestRuns.live });
  if (!rows.length) return { active: false, stopping: null };
  return { active: true, stopping: (rows[0]!.live as RunLive | null)?.stopping ?? null };
}

const locationStateSql = (location: string, patch: Record<string, unknown>) =>
  sql`coalesce(${loadTestRuns.locationState}, '{}'::jsonb) || jsonb_build_object(${location}::text, coalesce(${loadTestRuns.locationState} -> ${location}::text, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`;

/** Appends lines to a run's log (the last RUN_LOG_LIMIT are kept). Call with the run's lock held. */
async function appendLogs(ctx: Ctx, runId: string, lines: Array<{ at: number; level: string; message: string; location?: string }>): Promise<void> {
  if (!lines.length) return;
  const [run] = await ctx.db.select({ logs: loadTestRuns.logs }).from(loadTestRuns).where(eq(loadTestRuns.id, runId));
  if (!run) return;
  const logs = [...(run.logs ?? []), ...lines].slice(-RUN_LOG_LIMIT);
  await ctx.db.update(loadTestRuns).set({ logs }).where(eq(loadTestRuns.id, runId));
}

function cancelRunTasks(ctx: Ctx, runId: string, locs: string[], reason: string, except?: string): number {
  let n = 0;
  for (const loc of locs) if (loc !== except && cancelTaskByKey(ctx, 'loadtest', taskKey(runId, loc), reason)) n++;
  return n;
}

function runTasksHere(ctx: Ctx, runId: string): number {
  return liveTasks(ctx, { kind: 'loadtest' }).filter((t) => t.task.key.startsWith(`${runId}:`)).length;
}

// ---------------------------------------------------------------- starting

async function resolveLocations(ctx: Ctx, wanted: string[]): Promise<string[]> {
  const ids = [...new Set(wanted.map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) return [ctx.config.locationId];
  const rows = await ctx.db.select({ id: locationsTable.id, kind: locationsTable.kind }).from(locationsTable).where(inArray(locationsTable.id, ids));
  const kinds = new Map(rows.map((r) => [r.id, r.kind]));
  const missing = ids.filter((id) => !kinds.has(id) && id !== ctx.config.locationId);
  if (missing.length) throw badRequest(`Unknown location${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  const out: string[] = [];
  for (const id of ids) {
    // Every built-in location is "this server".
    const resolved = id === ctx.config.locationId || kinds.get(id) === 'builtin' ? ctx.config.locationId : id;
    if (!out.includes(resolved)) out.push(resolved);
  }
  if (out.length > MAX_RUN_LOCATIONS) throw badRequest(`A run can use at most ${MAX_RUN_LOCATIONS} locations`);
  return out;
}

/** The config a run of this test would use (overrides and breakpoint plan applied), validated. */
export function runConfig(test: Pick<TestRow, 'config' | 'kind'>, input: Pick<StartRunInput, 'overrides' | 'mode' | 'breakpoint'>): LoadTestConfig {
  let config = applyOverrides(normalizeConfig(test.config), input.overrides);
  if (test.kind === 'script') config.script ??= '';
  else delete config.script;
  if (input.mode === 'breakpoint') {
    const bp = input.breakpoint;
    if (!bp) throw badRequest('A breakpoint run needs its step plan');
    const errors = breakpointErrors(bp);
    if (errors.length) throw badRequest(errors[0]!);
    config = breakpointConfig(config, bp);
  }
  const errors = configErrors(config);
  if (errors.length) throw badRequest(`This test can't run yet: ${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more problem${errors.length > 2 ? 's' : ''})` : ''}`);
  return config;
}

async function activeRunCount(ctx: Ctx): Promise<number> {
  const [row] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(loadTestRuns).where(inArray(loadTestRuns.status, ACTIVE));
  return Number(row?.n ?? 0);
}

async function insertRun(ctx: Ctx, values: Omit<typeof loadTestRuns.$inferInsert, 'number'>): Promise<RunRow> {
  return ctx.mutex.run(`loadtest:number:${values.testId}`, async () => {
    for (let attempt = 0; ; attempt++) {
      const [last] = await ctx.db.select({ n: sql<number>`coalesce(max(${loadTestRuns.number}), 0)::int` }).from(loadTestRuns).where(eq(loadTestRuns.testId, values.testId));
      try {
        const [row] = await ctx.db
          .insert(loadTestRuns)
          .values({ ...values, number: Number(last?.n ?? 0) + 1 })
          .returning();
        return row!;
      } catch (err) {
        // Another instance took the number.
        if (attempt >= 4 || pgErrorCode(err) !== '23505') throw err;
      }
    }
  });
}

/** Starts a run of a test: validates, applies the safety caps and queues a task per location. */
export async function startRun(ctx: Ctx, testId: string, input: StartRunInput): Promise<RunRow> {
  const [test] = await ctx.db.select().from(loadTests).where(eq(loadTests.id, testId));
  if (!test) throw notFound('Load test');
  const mode: RunMode = input.mode === 'breakpoint' ? 'breakpoint' : 'test';
  const overrides: RunOverrides & { breakpoint?: BreakpointOptions } = { ...(input.overrides ?? {}) };
  if (mode === 'breakpoint' && input.breakpoint) overrides.breakpoint = input.breakpoint;
  const config = runConfig(test, { overrides, mode, breakpoint: input.breakpoint });
  const locs = await resolveLocations(ctx, overrides.locations?.length ? overrides.locations : (test.locations ?? []));
  if (locs.some((l) => l !== ctx.config.locationId) && !ctx.isLeader()) {
    throw new HttpError(503, 'Runs on private locations start on the leader instance; retry the request');
  }
  const settings = await loadSettings(ctx);
  if (test.kind === 'script' && locs.includes(ctx.config.locationId) && !settings.allowScriptsOnServer) {
    throw badRequest(
      ctx.config.organization
        ? 'k6 scripts run on private locations, in your own network. Choose one for this run or for the test.'
        : 'k6 scripts run JavaScript, so they run only on private locations unless an owner allows them on this server under Load tests → Settings. Pick a private location for this run or the test.',
    );
  }
  const plan = planTotals(config.scenarios);
  const over: string[] = [];
  if (plan.vus > settings.maxVus) over.push(`${plan.vus} VUs (the limit is ${settings.maxVus})`);
  if (plan.rps !== null && plan.rps > settings.maxRps) over.push(`about ${Math.round(plan.rps)} requests per second (the limit is ${settings.maxRps})`);
  if (plan.durationSec > settings.maxDurationSec) over.push(`${formatDuration(plan.durationSec)} of load (the limit is ${formatDuration(settings.maxDurationSec)})`);
  if (over.length) throw badRequest(`This run plans ${over.join(' and ')}. An owner can raise the limits under Load tests → Settings.`);
  const allow = await assertTargetsAllowed(ctx, config);

  const run = await ctx.mutex.run('loadtest:start', async () => {
    const active = await activeRunCount(ctx);
    if (active >= settings.maxConcurrentRuns) {
      throw conflict(
        `${active} load test run${active === 1 ? ' is' : 's are'} already in progress (the limit is ${settings.maxConcurrentRuns}). Wait for ${active === 1 ? 'it' : 'one'} to finish, stop ${active === 1 ? 'it' : 'one'}, or raise the limit under Load tests → Settings.`,
      );
    }
    return insertRun(ctx, {
      testId: test.id,
      status: 'queued',
      trigger: input.trigger,
      mode,
      startedBy: input.user?.id ?? null,
      startedByName: input.user?.name ?? (input.trigger === 'schedule' ? 'Schedule' : null),
      version: overrides.version?.trim() || null,
      commit: overrides.commit?.trim() || null,
      note: overrides.note?.trim() || null,
      config: config as unknown as Record<string, unknown>,
      overrides: overrides as Record<string, unknown>,
      locations: locs,
      locationState: Object.fromEntries(locs.map((l) => [l, { status: 'queued' }])),
      live: initialLive(config, locs) as unknown as Record<string, unknown>,
      heartbeatAt: new Date(),
    });
  });

  const secrets = openSecrets(ctx.secret, test.secrets ?? {});
  const options = config.options ?? {};
  const maxErrorRate = options.maxErrorRate === undefined ? settings.defaultMaxErrorRate : options.maxErrorRate || null;
  const timeoutMs = Math.min(24 * 3600, Math.ceil(testDuration(config.scenarios, true)) + 120) * 1000;
  const n = locs.length;
  const queued: string[] = [];
  try {
    for (const [i, loc] of locs.entries()) {
      const payload: LoadTaskPayload = {
        runId: run.id,
        testId: test.id,
        testName: test.name,
        location: loc,
        locationIndex: i,
        locationCount: n,
        config: { ...config, scenarios: config.scenarios.map((s) => ({ ...s, executor: splitExecutor(s.executor, i, n) })) },
        secrets,
        allow,
        limits: { maxVus: settings.maxVus, maxRps: settings.maxRps ? Math.max(1, splitInt(settings.maxRps, i, n)) : 0 },
        maxErrorRate,
        // Thresholds over several locations are judged here, on the merged numbers.
        localAbort: n === 1 && mode === 'test',
        traceIdPrefix: traceIdPrefix(run.id),
        tickHistograms: true,
      };
      const task = await enqueueTask(ctx, {
        kind: 'loadtest',
        key: taskKey(run.id, loc),
        name: `${test.name} #${run.number}`,
        locationId: loc,
        payload: payload as unknown as Record<string, unknown>,
        timeoutMs,
      });
      queued.push(loc);
      await ctx.db
        .update(loadTestRuns)
        .set({ locationState: locationStateSql(loc, { taskId: task.id, queuedAt: Date.now() }) })
        .where(eq(loadTestRuns.id, run.id));
    }
  } catch (err) {
    for (const loc of queued) cancelTaskByKey(ctx, 'loadtest', taskKey(run.id, loc), 'The run could not be started');
    await ctx.db
      .update(loadTestRuns)
      .set({ status: 'error', result: 'failed', error: `Could not start: ${errorMessage(err)}`, finishedAt: new Date() })
      .where(eq(loadTestRuns.id, run.id));
    throw err;
  }

  const who = input.user?.name ? ` by ${input.user.name}` : input.trigger === 'schedule' ? ' by its schedule' : input.trigger === 'api' ? ' through the API' : '';
  await ctx.mutex.run(runLock(run.id), () =>
    appendLogs(ctx, run.id, [
      {
        at: Date.now(),
        level: 'info',
        message: `Run #${run.number} started${who}: ${plan.vus} VUs${plan.rps ? `, up to ${Math.round(plan.rps)} req/s` : ''}, ${formatDuration(plan.durationSec)}, ${n} location${n === 1 ? '' : 's'} (${locs.join(', ')})`,
      },
    ]),
  );
  const [fresh] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, run.id));
  await recordRunStarted(ctx, test, fresh ?? run);
  return fresh ?? run;
}

/** Records a scheduled run that could not start (allowlist, caps…) so the failure is visible and notified. */
export async function recordStartFailure(ctx: Ctx, test: TestRow, trigger: RunTrigger, message: string): Promise<RunRow> {
  const config = normalizeConfig(test.config);
  const now = new Date();
  const run = await insertRun(ctx, {
    testId: test.id,
    status: 'error',
    result: 'failed',
    trigger,
    mode: 'test',
    startedByName: trigger === 'schedule' ? 'Schedule' : null,
    config: config as unknown as Record<string, unknown>,
    overrides: {},
    locations: test.locations?.length ? test.locations : [ctx.config.locationId],
    error: `Could not start: ${message}`,
    finishedAt: now,
    logs: [{ at: now.getTime(), level: 'error', message: `Could not start: ${message}` }],
  });
  await afterRunFinished(ctx, test, run).catch((err) => ctx.log.warn(`load test effects failed: ${errorMessage(err)}`));
  return run;
}

// ---------------------------------------------------------------- what the engines report

function taskRef(task: RunnerTask): { runId: string; location: string } | null {
  const p = task.payload as Partial<LoadTaskPayload> | undefined;
  return p?.runId && p.location ? { runId: p.runId, location: p.location } : null;
}

/** The stored form of a second: histograms only where they are merged later (several locations, breakpoints). */
function pointData(p: TickPoint, keepHist: boolean): Record<string, unknown> {
  const { at: _at, el: _el, h, sh: _sh, sn: _sn, ...rest } = p;
  return keepHist && h ? { ...rest, h } : rest;
}

async function onStart(ctx: Ctx, task: RunnerTask): Promise<void> {
  const ref = taskRef(task);
  if (!ref) return;
  await ctx.mutex.run(runLock(ref.runId), async () => {
    const st = await runState(ctx, ref.runId);
    if (!st) {
      cancelTaskByKey(ctx, 'loadtest', task.key, 'The run is no longer active');
      return;
    }
    const loc = (st.live.locations[ref.location] ??= blankLocation());
    loc.status = 'running';
    st.live = rollUp(st.live);
    const saved = await saveLive(ctx, ref.runId, st.live, {
      status: 'running',
      startedAt: sql`coalesce(${loadTestRuns.startedAt}, now())`,
      locationState: locationStateSql(ref.location, { status: 'running', startedAt: Date.now(), where: task.locationId === ctx.config.locationId ? 'server' : 'runner' }),
    });
    if (!saved.active) cancelTaskByKey(ctx, 'loadtest', task.key, 'The run is no longer active');
    else if (saved.stopping) {
      st.live.stopping = saved.stopping;
      cancelTaskByKey(ctx, 'loadtest', task.key, saved.stopping.reason);
    }
  });
}

async function onProgress(ctx: Ctx, task: RunnerTask, updates: unknown[]): Promise<void> {
  const ref = taskRef(task);
  if (!ref) return;
  const ticks: TickPoint[] = [];
  let snap: { s: SnapshotJson; elapsed: number } | null = null;
  let stage: string | null | undefined;
  for (const u of updates as LoadProgress[]) {
    if (u?.type === 'tick' && u.p) {
      ticks.push(u.p);
      stage = u.stage;
    } else if (u?.type === 'snapshot' && u.s) {
      snap = { s: u.s, elapsed: u.elapsed };
      stage = u.stage;
    }
  }
  let mc: MetricContext | null = null;
  const stop = await ctx.mutex.run(runLock(ref.runId), async (): Promise<{ reason: string; locations: string[] } | null> => {
    const st = await runState(ctx, ref.runId);
    if (!st) return { reason: 'The run is no longer active', locations: [ref.location] };
    mc = st.mc;
    const keepHist = st.locations.length > 1 || st.mode === 'breakpoint';
    if (ticks.length) {
      await ctx.db
        .insert(loadTestPoints)
        .values(ticks.map((p) => ({ runId: ref.runId, location: ref.location, at: new Date(p.at), elapsed: p.el, data: pointData(p, keepHist) })))
        .onConflictDoNothing();
    }
    const loc = (st.live.locations[ref.location] ??= blankLocation());
    loc.status = 'running';
    for (const p of ticks) {
      loc.reqs = (loc.reqs ?? 0) + p.reqs;
      loc.failed = (loc.failed ?? 0) + p.failed;
      loc.elapsed = Math.max(loc.elapsed, p.el);
      loc.vus = p.vus;
      loc.rps = p.reqs;
      loc.p95 = p.p95;
    }
    if (stage !== undefined) st.live.stage = stage;
    const extra: PgUpdateSetSource<typeof loadTestRuns> = {};
    if (snap) {
      learnStepNames(st.mc, snap.s.steps.map((s): [string, string] => [s.key, s.name]));
      loc.elapsed = Math.max(loc.elapsed, snap.elapsed);
      st.snapshots[ref.location] = snap.s;
      extra.snapshot = st.snapshots;
      const elapsedSec = Math.max(...Object.values(st.snapshots).map((s) => s.elapsed));
      const stats = RunStats.fromSnapshots(Object.entries(st.snapshots).map(([location, snapshot]) => ({ snapshot, location })));
      const byLocation = new Map(Object.entries(st.snapshots).map(([l, s]) => [l, RunStats.fromSnapshots([{ snapshot: s, location: l }])]));
      st.live.thresholds = evaluateThresholds(stats, st.config.thresholds, { elapsedSec, byLocation });
      if (st.locations.length > 1 && st.mode === 'test' && !st.live.stopping) {
        const broken = evaluateThresholds(stats, st.config.thresholds, { elapsedSec, byLocation, abortOnly: true }).find((t) => !t.ok);
        if (broken) {
          st.live.stopping = {
            by: 'threshold',
            reason: `Threshold ${broken.metric} ${broken.condition} failed (observed ${formatThresholdValue(broken.metric, broken.condition, broken.observed)})`,
            at: Date.now(),
            threshold: { metric: broken.metric, condition: broken.condition },
          };
          await appendLogs(ctx, ref.runId, [{ at: Date.now(), level: 'warn', message: `${st.live.stopping.reason}; stopping every location` }]);
        }
      }
    }
    if (st.mode === 'breakpoint' && st.breakpoint && !st.live.stopping && ticks.length) {
      const broke = await judgeBreakpointSteps(ctx, st);
      if (broke) {
        st.live.stopping = { by: 'breakpoint', reason: broke, at: Date.now() };
        await appendLogs(ctx, ref.runId, [{ at: Date.now(), level: 'info', message: broke }]);
      }
    }
    st.live = rollUp(st.live);
    const saved = await saveLive(ctx, ref.runId, st.live, extra);
    if (!saved.active) return { reason: 'The run is no longer active', locations: st.locations };
    if (saved.stopping) {
      st.live.stopping = saved.stopping;
      return { reason: saved.stopping.reason, locations: st.locations };
    }
    return null;
  });
  if (mc && ticks.length) await writeTickMetrics(ctx, mc, ref.location, ticks);
  if (stop) cancelRunTasks(ctx, ref.runId, stop.locations, stop.reason);
}

async function onLog(ctx: Ctx, task: RunnerTask, lines: TaskLogLine[]): Promise<void> {
  const ref = taskRef(task);
  if (!ref) return;
  await ctx.mutex.run(runLock(ref.runId), () => appendLogs(ctx, ref.runId, lines.map((l) => ({ at: l.at, level: l.level, message: l.message, location: ref.location }))));
}

async function onResult(ctx: Ctx, task: RunnerTask, outcome: TaskOutcome): Promise<void> {
  const ref = taskRef(task);
  if (!ref) return;
  const allDone = await ctx.mutex.run(runLock(ref.runId), async () => {
    const st = await runState(ctx, ref.runId);
    if (!st) return false;
    const result = outcome.result as LoadTaskResult | undefined;
    if (result?.snapshot?.v === 1) st.snapshots[ref.location] = result.snapshot;
    const loc = (st.live.locations[ref.location] ??= blankLocation());
    const broken = BROKEN.has(outcome.status);
    loc.status = outcome.status;
    loc.vus = 0;
    loc.rps = 0;
    loc.p95 = null;
    loc.error = broken ? outcome.error || 'The location failed' : null;
    if (result?.elapsed) loc.elapsed = Math.max(loc.elapsed, result.elapsed);
    const lines: Array<{ at: number; level: string; message: string; location?: string }> = [];
    if (!st.live.stopping) {
      if (result?.abort) {
        st.live.stopping = { by: result.abort.by, reason: result.abort.reason, at: Date.now(), threshold: result.abort.threshold ?? null };
      } else if (broken && st.locations.length > 1) {
        st.live.stopping = { by: 'server', reason: `${ref.location}: ${loc.error}`, at: Date.now() };
        lines.push({ at: Date.now(), level: 'error', message: `${ref.location} failed (${loc.error}); stopping the other locations`, location: ref.location });
      }
    }
    if (broken) lines.push({ at: Date.now(), level: 'error', message: loc.error ?? 'The location failed', location: ref.location });
    await appendLogs(ctx, ref.runId, lines);
    st.live = rollUp(st.live);
    const saved = await saveLive(ctx, ref.runId, st.live, {
      snapshot: st.snapshots,
      locationState: locationStateSql(ref.location, { status: outcome.status, error: loc.error ?? null, finishedAt: Date.now(), durationMs: outcome.durationMs }),
    });
    if (!saved.active) return false;
    if (saved.stopping) {
      st.live.stopping = saved.stopping;
      cancelRunTasks(ctx, ref.runId, st.locations, saved.stopping.reason, ref.location);
    }
    return st.locations.every((l) => TERMINAL.has(st.live.locations[l]?.status ?? ''));
  });
  if (allDone) await finishRun(ctx, ref.runId);
}

registerTaskSink('loadtest', { onStart, onProgress, onLog, onResult });

// ---------------------------------------------------------------- finishing

/** Stops that end a breakpoint run normally: the system broke, which is what the run looks for. */
const BREAKING_STOPS = new Set(['breakpoint', 'threshold', 'error_rate']);

function statusOf(mode: RunMode, stopping: RunStopping | null, locationStatuses: string[], forcedError: boolean): RunStatus {
  if (forcedError) return 'error';
  if (stopping?.by === 'user') return 'stopped';
  if (mode === 'breakpoint' && stopping && BREAKING_STOPS.has(stopping.by)) return 'completed';
  if (stopping && stopping.by !== 'server') return 'aborted';
  if (stopping?.by === 'server' || locationStatuses.some((s) => BROKEN.has(s) || !TERMINAL.has(s))) return 'error';
  return 'completed';
}

function resultOf(status: RunStatus, mode: RunMode, thresholds: ThresholdResult[]): RunResult {
  // A breakpoint run measures where the system breaks; it has no verdict unless it could not run.
  if (mode === 'breakpoint') return status === 'error' || status === 'aborted' ? 'failed' : null;
  const failing = thresholds.some((t) => !t.ok);
  if (status === 'completed') return failing ? 'failed' : 'passed';
  if (status === 'stopped') return failing ? 'failed' : null;
  return 'failed';
}

/**
 * Finishes a run once every location reported (or with `error` when the process running it is gone):
 * merges the locations' stats, judges thresholds and stores the summary. Then the effects run.
 */
export async function finishRun(ctx: Ctx, runId: string, opts: { error?: string } = {}): Promise<RunRow | null> {
  const out = await ctx.mutex.run(runLock(runId), async () => {
    const [run] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
    if (!run || !ACTIVE.includes(run.status)) {
      stateMap(ctx).delete(runId);
      return null;
    }
    const cached = stateMap(ctx).get(runId);
    const config = normalizeConfig(run.config);
    const locs = run.locations ?? [];
    const snapshots: Record<string, SnapshotJson> = { ...((run.snapshot ?? {}) as Record<string, SnapshotJson>), ...(cached?.snapshots ?? {}) };
    const entries = Object.entries(snapshots).filter(([, s]) => s?.v === 1);
    const stats = RunStats.fromSnapshots(entries.map(([location, snapshot]) => ({ snapshot, location })));
    const byLocation = new Map(entries.map(([l, s]) => [l, RunStats.fromSnapshots([{ snapshot: s, location: l }])]));
    const live = liveOf(run) ?? initialLive(config, locs);
    const durationSec = entries.length ? Math.max(...entries.map(([, s]) => s.elapsed)) : live.elapsed;
    const stopping = live.stopping ?? null;
    let thresholds = evaluateThresholds(stats, config.thresholds, { elapsedSec: durationSec, byLocation });
    const abortedBy = stopping?.threshold;
    if (abortedBy) thresholds = thresholds.map((t) => (t.metric === abortedBy.metric && t.condition === abortedBy.condition ? { ...t, aborted: true } : t));

    for (const l of locs) {
      const loc = (live.locations[l] ??= blankLocation());
      if (!TERMINAL.has(loc.status)) {
        loc.status = 'lost';
        loc.error = opts.error ?? loc.error ?? 'No result';
      }
      loc.vus = 0;
      loc.rps = 0;
    }
    const names = new Map(
      locs.length ? (await ctx.db.select({ id: locationsTable.id, name: locationsTable.name }).from(locationsTable).where(inArray(locationsTable.id, locs))).map((r) => [r.id, r.name]) : [],
    );
    const locationSummaries: LocationSummary[] = locs.map((l) => {
      const s = byLocation.get(l);
      const elapsed = snapshots[l]?.elapsed ?? 0;
      const sum = s ? buildSummary(s, { durationSec: elapsed, thresholds: [], locations: [] }) : null;
      return {
        id: l,
        name: names.get(l) ?? l,
        status: live.locations[l]!.status,
        reqs: sum?.reqs ?? 0,
        rps: sum?.rps ?? 0,
        failRate: sum?.failRate ?? 0,
        p95: sum?.timings.duration.p95 ?? null,
        vusMax: sum?.vusMax ?? 0,
        error: live.locations[l]!.error ?? null,
      };
    });
    const summary = buildSummary(stats, { durationSec, thresholds, locations: locationSummaries });
    const mode: RunMode = run.mode === 'breakpoint' ? 'breakpoint' : 'test';
    const status = statusOf(mode, stopping, locs.map((l) => live.locations[l]!.status), Boolean(opts.error));
    const bpOptions = (run.overrides as { breakpoint?: BreakpointOptions } | null)?.breakpoint;
    const breakpoint = mode === 'breakpoint' && bpOptions ? await breakingPoint(ctx, run.id, config, bpOptions, durationSec, stopping) : null;
    const result = resultOf(status, mode, thresholds);
    const errors = locs.filter((l) => BROKEN.has(live.locations[l]!.status)).map((l) => (locs.length > 1 ? `${names.get(l) ?? l}: ` : '') + (live.locations[l]!.error ?? 'failed'));
    const error = status === 'error' ? (opts.error ?? (errors.join('; ') || stopping?.reason || 'The run failed')) : null;
    const finalLive = { ...rollUp(live), vus: 0, rps: 0, thresholds, stopping };
    const [row] = await ctx.db
      .update(loadTestRuns)
      .set({
        status,
        result,
        summary: summary as unknown as Record<string, unknown>,
        snapshot: snapshots,
        live: finalLive as unknown as Record<string, unknown>,
        breakpoint: breakpoint as unknown as Record<string, unknown> | null,
        abortReason: stopping?.reason ?? null,
        error,
        durationSec: Math.round(durationSec * 1000) / 1000,
        reqs: summary.reqs,
        rps: summary.rps,
        p95: summary.timings.duration.p95,
        failRate: summary.failRate,
        vusMax: summary.vusMax,
        finishedAt: new Date(),
        heartbeatAt: new Date(),
      })
      .where(and(eq(loadTestRuns.id, runId), inArray(loadTestRuns.status, ACTIVE)))
      .returning();
    stateMap(ctx).delete(runId);
    if (!row) return null;
    const verdict = result === 'passed' ? 'passed' : result === 'failed' ? 'failed' : status;
    await appendLogs(ctx, runId, [
      {
        at: Date.now(),
        level: result === 'failed' || status === 'error' ? 'error' : 'info',
        message: `Run ${verdict}: ${summary.reqs} requests in ${formatDuration(durationSec)}, ${summary.rps.toFixed(1)} req/s, p95 ${formatMs(summary.timings.duration.p95)}, ${(summary.failRate * 100).toFixed(2)}% failed${error ? ` (${error})` : ''}`,
      },
    ]);
    const [test] = await ctx.db.select().from(loadTests).where(eq(loadTests.id, row.testId));
    const [fresh] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
    return { row: fresh ?? row, test: test ?? null };
  });
  if (!out) return null;
  // Tasks still alive here (finished from outside: reaper, stale stop) have nothing left to report to.
  cancelRunTasks(ctx, runId, out.row.locations ?? [], 'The run finished');
  await afterRunFinished(ctx, out.test, out.row).catch((err) => ctx.log.warn(`load test effects for run ${runId} failed: ${errorMessage(err)}`));
  return out.row;
}

// ---------------------------------------------------------------- stopping

export async function stopRun(ctx: Ctx, runId: string, user: RunUser | null): Promise<RunRow> {
  const [run] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
  if (!run) throw notFound('Load test run');
  if (!ACTIVE.includes(run.status)) throw conflict('This run has already finished');
  const stopping: RunStopping = { by: 'user', reason: `Stopped by ${user?.name || 'a user'}`, at: Date.now(), name: user?.name ?? null };
  await ctx.mutex.run(runLock(runId), async () => {
    await ctx.db
      .update(loadTestRuns)
      .set({
        live: sql`coalesce(${loadTestRuns.live}, '{}'::jsonb) || jsonb_build_object('stopping', coalesce(nullif(${loadTestRuns.live} -> 'stopping', 'null'::jsonb), ${JSON.stringify(stopping)}::jsonb))`,
      })
      .where(eq(loadTestRuns.id, runId));
    const st = stateMap(ctx).get(runId);
    if (st && !st.live.stopping) st.live.stopping = stopping;
    await appendLogs(ctx, runId, [{ at: Date.now(), level: 'warn', message: stopping.reason }]);
  });
  const cancelled = cancelRunTasks(ctx, runId, run.locations ?? [], stopping.reason);
  if (!cancelled && !runTasksHere(ctx, runId)) {
    // Nothing runs it here. With one process (PGlite) or a stale heartbeat nothing runs it anywhere;
    // otherwise the instance holding its tasks sees the stop on its next report.
    const beat = (run.heartbeatAt ?? run.createdAt).getTime();
    if (ctx.dbKind === 'pglite' || Date.now() - beat > STALE_MS) await finishRun(ctx, runId);
  }
  const [fresh] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
  return fresh ?? run;
}

// ---------------------------------------------------------------- heartbeats and recovery

/** Refreshes the heartbeat of runs whose tasks this process holds, and passes on stop requests. */
export async function heartbeatRuns(ctx: Ctx): Promise<void> {
  const ids = [...new Set(liveTasks(ctx, { kind: 'loadtest' }).map((t) => (t.task.payload as Partial<LoadTaskPayload>).runId).filter((x): x is string => Boolean(x)))];
  if (!ids.length) return;
  const rows = await ctx.db
    .update(loadTestRuns)
    .set({ heartbeatAt: new Date() })
    .where(and(inArray(loadTestRuns.id, ids), inArray(loadTestRuns.status, ACTIVE)))
    .returning({ id: loadTestRuns.id, live: loadTestRuns.live, locations: loadTestRuns.locations });
  const active = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const stopping = (r.live as RunLive | null)?.stopping;
    if (stopping) cancelRunTasks(ctx, r.id, r.locations ?? [], stopping.reason);
  }
  for (const id of ids) {
    if (active.has(id)) continue;
    for (const t of liveTasks(ctx, { kind: 'loadtest' })) if (t.task.key.startsWith(`${id}:`)) cancelTaskByKey(ctx, 'loadtest', t.task.key, 'The run is no longer active');
  }
}

/**
 * Finishes active runs nobody is running any more: their heartbeat is older than `staleMs` and no
 * task of theirs lives in this process. The leader calls this periodically; startup calls it for
 * runs created before the process started.
 */
export async function reapRuns(ctx: Ctx, opts: { staleMs?: number; createdBefore?: Date; reason?: string } = {}): Promise<number> {
  const cutoff = new Date(Date.now() - (opts.staleMs ?? STALE_MS)).toISOString();
  const conds = [inArray(loadTestRuns.status, ACTIVE), sql`coalesce(${loadTestRuns.heartbeatAt}, ${loadTestRuns.createdAt}) <= ${cutoff}::timestamptz`];
  if (opts.createdBefore) conds.push(sql`${loadTestRuns.createdAt} < ${opts.createdBefore.toISOString()}::timestamptz`);
  const rows = await ctx.db.select({ id: loadTestRuns.id }).from(loadTestRuns).where(and(...conds));
  let n = 0;
  for (const r of rows) {
    if (runTasksHere(ctx, r.id)) continue;
    const done = await finishRun(ctx, r.id, { error: opts.reason ?? 'Lost contact with the run: the Opsvorn instance running it stopped responding' });
    if (done) n++;
  }
  return n;
}

// ---------------------------------------------------------------- series

interface SecondAcc {
  t: number;
  el: number;
  vus: number;
  reqs: number;
  failed: number;
  iterations: number;
  dropped: number;
  bytesIn: number;
  bytesOut: number;
  checksPass: number;
  checksFail: number;
  sum: number;
  max: number | null;
  hists: HistJson[];
  /** Rows with requests but no histogram (their percentiles are weighted instead). */
  plain: Array<{ reqs: number; p50: number | null; p90: number | null; p95: number | null; p99: number | null }>;
}

type StoredPoint = Omit<TickPoint, 'at' | 'el'>;

function emptyAcc(t: number): SecondAcc {
  return { t, el: 0, vus: 0, reqs: 0, failed: 0, iterations: 0, dropped: 0, bytesIn: 0, bytesOut: 0, checksPass: 0, checksFail: 0, sum: 0, max: null, hists: [], plain: [] };
}

function addPoint(acc: SecondAcc, d: StoredPoint, el: number): void {
  acc.el = Math.max(acc.el, el);
  acc.vus += d.vus ?? 0;
  acc.reqs += d.reqs ?? 0;
  acc.failed += d.failed ?? 0;
  acc.iterations += d.iters ?? 0;
  acc.dropped += d.dropped ?? 0;
  acc.bytesIn += d.bin ?? 0;
  acc.bytesOut += d.bout ?? 0;
  acc.checksPass += d.cp ?? 0;
  acc.checksFail += d.cf ?? 0;
  acc.sum += (d.avg ?? 0) * (d.reqs ?? 0);
  if (d.max !== null && d.max !== undefined) acc.max = Math.max(acc.max ?? 0, d.max);
  if (!d.reqs) return;
  if (d.h) acc.hists.push(d.h);
  else acc.plain.push({ reqs: d.reqs, p50: d.p50, p90: d.p90, p95: d.p95, p99: d.p99 });
}

const r3 = (n: number | null) => (n === null ? null : Math.round(n * 1000) / 1000);

function finishAcc(acc: SecondAcc, seconds: number, vusDivisor: number): RunPoint {
  let pcts: Array<number | null> = [null, null, null, null];
  if (acc.reqs) {
    if (acc.hists.length && !acc.plain.length) pcts = mergeHists(acc.hists).percentiles([50, 90, 95, 99]);
    else {
      // Weighted by requests: exact for one location, an approximation otherwise.
      const parts = [
        ...acc.plain,
        ...acc.hists.map((h) => {
          const [p50, p90, p95, p99] = mergeHists([h]).percentiles([50, 90, 95, 99]);
          return { reqs: h.n, p50: p50 ?? null, p90: p90 ?? null, p95: p95 ?? null, p99: p99 ?? null };
        }),
      ];
      pcts = (['p50', 'p90', 'p95', 'p99'] as const).map((k) => {
        let w = 0;
        let v = 0;
        for (const p of parts) {
          const x = p[k];
          if (x === null) continue;
          w += p.reqs;
          v += x * p.reqs;
        }
        return w ? v / w : null;
      });
    }
  }
  const per = (n: number) => (seconds > 1 ? Math.round((n / seconds) * 100) / 100 : n);
  return {
    t: acc.t,
    el: acc.el,
    vus: Math.round(acc.vus / Math.max(1, vusDivisor)),
    reqs: per(acc.reqs),
    failed: per(acc.failed),
    iterations: per(acc.iterations),
    dropped: per(acc.dropped),
    bytesIn: per(acc.bytesIn),
    bytesOut: per(acc.bytesOut),
    checksPass: per(acc.checksPass),
    checksFail: per(acc.checksFail),
    avg: acc.reqs ? r3(acc.sum / acc.reqs) : null,
    p50: r3(pcts[0] ?? null),
    p90: r3(pcts[1] ?? null),
    p95: r3(pcts[2] ?? null),
    p99: r3(pcts[3] ?? null),
    max: acc.max,
  };
}

/**
 * A run's seconds, merged across locations (or one location's). Long runs are downsampled to at
 * most `maxPoints` windows of `step` seconds; counts are then per-second averages over the window.
 */
export async function runSeries(ctx: Ctx, runId: string, opts: { location?: string | null; since?: number | null; maxPoints?: number } = {}): Promise<{ step: number; points: RunPoint[] }> {
  const conds = [eq(loadTestPoints.runId, runId)];
  if (opts.location) conds.push(eq(loadTestPoints.location, opts.location));
  if (opts.since) conds.push(gte(loadTestPoints.at, new Date(opts.since - 2000)));
  const rows = await ctx.db
    .select({ at: loadTestPoints.at, elapsed: loadTestPoints.elapsed, data: loadTestPoints.data })
    .from(loadTestPoints)
    .where(and(...conds))
    .orderBy(asc(loadTestPoints.at));
  if (!rows.length) return { step: 1, points: [] };
  const maxPoints = Math.max(10, opts.maxPoints ?? 1500);
  const first = rows[0]!.at.getTime();
  const last = rows[rows.length - 1]!.at.getTime();
  const span = Math.floor((last - first) / 1000) + 1;
  const step = opts.since ? 1 : Math.max(1, Math.ceil(span / maxPoints));
  const windows = new Map<number, { acc: SecondAcc; seconds: Set<number> }>();
  for (const r of rows) {
    const at = r.at.getTime();
    const w = Math.floor((at - first) / 1000 / step);
    let entry = windows.get(w);
    if (!entry) {
      entry = { acc: emptyAcc(first + w * step * 1000), seconds: new Set() };
      windows.set(w, entry);
    }
    entry.seconds.add(at);
    addPoint(entry.acc, r.data as unknown as StoredPoint, r.elapsed);
  }
  const points = [...windows.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, { acc, seconds }]) => finishAcc(acc, step > 1 ? seconds.size : 1, step > 1 ? seconds.size : 1));
  return { step, points };
}

// ---------------------------------------------------------------- breaking point

export interface StepJudgement {
  targetRps: number;
  rps: number;
  iterationRate: number;
  p95: number | null;
  p99: number | null;
  failRate: number;
  ok: boolean;
  failing: string[];
}

/** Judges one hold window against the run's latency and error-rate thresholds. */
export function judgeWindow(config: LoadTestConfig, target: number, points: RunPoint[]): StepJudgement | null {
  if (!points.length) return null;
  const reqs = points.reduce((n, p) => n + p.reqs, 0);
  const failed = points.reduce((n, p) => n + p.failed, 0);
  const iters = points.reduce((n, p) => n + p.iterations, 0);
  const dropped = points.reduce((n, p) => n + p.dropped, 0);
  const secs = points.length;
  const weighted = (k: 'p95' | 'p99' | 'avg' | 'p50' | 'p90') => {
    let w = 0;
    let v = 0;
    for (const p of points) {
      const x = p[k];
      if (x === null || !p.reqs) continue;
      w += p.reqs;
      v += x * p.reqs;
    }
    return w ? v / w : null;
  };
  const p95 = weighted('p95');
  const p99 = weighted('p99');
  const failRate = reqs ? failed / reqs : 0;
  const failing: string[] = [];
  for (const spec of config.thresholds) {
    try {
      const t = parseThreshold(spec);
      if (Object.keys(t.tags).length) continue;
      let observed: number | null = null;
      if (t.metric === 'http_req_duration') {
        if (t.agg === 'p') observed = t.p === 95 ? p95 : t.p === 99 ? p99 : t.p === 90 ? weighted('p90') : t.p === 50 ? weighted('p50') : p95;
        else if (t.agg === 'avg') observed = weighted('avg');
        else if (t.agg === 'med') observed = weighted('p50');
        else if (t.agg === 'max') observed = Math.max(0, ...points.map((p) => p.max ?? 0));
      } else if (t.metric === 'http_req_failed' && t.agg === 'rate') observed = failRate;
      else if (t.metric === 'checks' && t.agg === 'rate') {
        const pass = points.reduce((n, p) => n + p.checksPass, 0);
        const fail = points.reduce((n, p) => n + p.checksFail, 0);
        observed = pass + fail ? pass / (pass + fail) : null;
      }
      if (observed !== null && !compare(observed, t.op, t.value)) failing.push(`${spec.metric} ${spec.condition}`);
    } catch {
      // Invalid thresholds were refused when the run started.
    }
  }
  // Iterations the executor had to drop mean the system (or the VU pool) could not keep up.
  if (dropped > Math.max(2, (iters + dropped) * 0.05)) failing.push(`could not sustain ${target} iterations/s (${dropped} dropped)`);
  return { targetRps: target, rps: Math.round((reqs / secs) * 100) / 100, iterationRate: Math.round((iters / secs) * 100) / 100, p95: r3(p95), p99: r3(p99), failRate, ok: !failing.length, failing };
}

/** Breakpoint runs: judges hold windows that just completed; returns why the run should stop, if a step broke. */
async function judgeBreakpointSteps(ctx: Ctx, st: RunState): Promise<string | null> {
  if (!st.breakpoint) return null;
  const steps = breakpointSteps(st.breakpoint);
  const elapsed = Math.max(0, ...Object.values(st.live.locations).map((l) => l.elapsed));
  let reason: string | null = null;
  while (st.judged < steps.length && steps[st.judged]!.to <= elapsed) {
    const step = steps[st.judged]!;
    const series = await runSeries(ctx, st.runId, { maxPoints: 100_000 });
    const window = series.points.filter((p) => p.el > step.from + 1 && p.el <= step.to);
    const j = judgeWindow(st.config, step.target, window);
    st.judged++;
    if (j && !j.ok) {
      reason = `Breaking point at ${step.target} iterations/s: ${j.failing.join(', ')}`;
      break;
    }
  }
  return reason;
}

export async function breakingPoint(ctx: Ctx, runId: string, config: LoadTestConfig, o: BreakpointOptions, durationSec: number, stopping: RunStopping | null): Promise<BreakingPoint> {
  const series = await runSeries(ctx, runId, { maxPoints: 100_000 });
  const out: BreakingPoint = { maxSustainableRps: null, brokeAtRps: null, brokenBy: null, steps: [] };
  const steps = breakpointSteps(o);
  for (const step of steps) {
    if (step.from >= durationSec) break;
    const window = series.points.filter((p) => p.el > step.from + 1 && p.el <= step.to);
    const j = judgeWindow(config, step.target, window);
    if (!j) break;
    out.steps.push({ targetRps: j.targetRps, rps: j.rps, p95: j.p95, p99: j.p99, failRate: j.failRate, ok: j.ok, failing: j.failing });
    if (!j.ok) {
      out.brokeAtRps = step.target;
      out.brokenBy = j.failing[0] ?? null;
      return out;
    }
    if (step.to <= durationSec + 1) out.maxSustainableRps = j.rps;
  }
  // Stopped mid-step by an abort threshold or the error-rate guard: that step is where it broke.
  if (stopping && BREAKING_STOPS.has(stopping.by) && stopping.by !== 'breakpoint') {
    const current = steps.find((s) => durationSec <= s.to + 1) ?? steps[steps.length - 1];
    if (current) {
      out.brokeAtRps = current.target;
      out.brokenBy = stopping.reason;
      const last = out.steps[out.steps.length - 1];
      if (last && last.targetRps === current.target) {
        last.ok = false;
        last.failing = [...last.failing, stopping.reason];
        out.maxSustainableRps = out.steps.length > 1 ? out.steps[out.steps.length - 2]!.rps : null;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- reads

export async function getRun(ctx: Ctx, runId: string): Promise<{ run: RunRow; test: TestRow | null }> {
  const [run] = await ctx.db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId));
  if (!run) throw notFound('Load test run');
  const [test] = await ctx.db.select().from(loadTests).where(eq(loadTests.id, run.testId));
  return { run, test: test ?? null };
}

export function isActive(run: Pick<RunRow, 'status'>): boolean {
  return ACTIVE.includes(run.status);
}

export async function deleteRun(ctx: Ctx, runId: string): Promise<RunRow> {
  const { run, test } = await getRun(ctx, runId);
  if (isActive(run)) throw conflict('Stop the run before deleting it');
  await ctx.db.delete(loadTestRuns).where(eq(loadTestRuns.id, runId));
  if (test?.baselineRunId === runId) await ctx.db.update(loadTests).set({ baselineRunId: null }).where(eq(loadTests.id, test.id));
  return run;
}
