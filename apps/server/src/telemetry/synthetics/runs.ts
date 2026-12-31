// On-demand and CI runs of synthetic tests. A batch groups the runs of one "Run now" click or one CI
// pipeline call: each selected test runs once per location (and device, for browser tests) as a task of
// kind 'synthetics' (runner/tasks.ts), so it runs inside the server or on a private location's runner.
// The task sink below stores live step progress, screenshots, logs and the final result, retries failed
// runs, and settles the batch. These runs never change a monitor's status and never page.
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { locations, monitors, syntheticBatches, syntheticRuns, syntheticSuites } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { monitorLocations, type Monitor } from '../../engine/ingest';
import { badRequest, errorMessage } from '../../lib/util';
import { cancelTask, enqueueTask, getTask, registerTaskSink, type RunnerTask, type TaskLogLine, type TaskOutcome, type TaskSink } from '../../runner/tasks';
import type {
  BatchStatus,
  CiMetadata,
  DeviceId,
  ExecutionRule,
  MobileDevice,
  MobileTestConfig,
  RunCounts,
  RunDevice,
  RunStatus,
  RunTrigger,
  SuiteSelector,
  SyntheticBatch,
  SyntheticDetails,
  SyntheticRunDetail,
  SyntheticRunSummary,
  SyntheticStepResult,
  SyntheticTestType,
  TestOverrides,
} from '../../shared/types';
import { DEFAULT_MOBILE_TIMEOUT_MS, DEVICE_IDS, isSyntheticTestType, matchesTagQuery, MAX_MOBILE_DEVICES, MAX_MOBILE_STEPS, mobileDeviceLabel, mobileDeviceMatches, RESULT_ARTIFACT, SYNTHETIC_TEST_TYPES } from '../../shared/types';
import { recordSyntheticTrace } from '../traces/synthetic';
import type { VisualImages } from '../../checks/browser';
import { imageExt } from '../../checks/mobile/screen';
import { maskBuild } from './secrets';
import type { RunPayload, RunProgress, RunTaskResult } from './handler';

export type RunRow = typeof syntheticRuns.$inferSelect;
export type BatchRow = typeof syntheticBatches.$inferSelect;
type SuiteRow = typeof syntheticSuites.$inferSelect;

export const LIVE_STATUSES: RunStatus[] = ['queued', 'running'];
const MAX_LOG_LINES = 500;
const MAX_RUNS_PER_BATCH = 200;
const MAX_RETRIES = 5;
const MAX_RETRY_INTERVAL_MS = 10 * 60_000;
/** Extra time a task gets past the test's own timeout (browser start, upload of the last screenshot). */
const TASK_GRACE_MS = 30_000;
const STEP_SHOT_MAX_CHARS = 600_000;
/** `assert_visual` PNGs (base64) are lossless and larger: about 6 MB each at most. */
const VISUAL_PNG_MAX_CHARS = 8_000_000;

const isTestType = isSyntheticTestType;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

// ------------------------------------------------------------------ presentation

export function presentRun(r: RunRow, locationNames?: Map<string, string>): SyntheticRunSummary {
  return {
    id: r.id,
    testId: r.testId,
    testName: r.testName,
    testType: r.testType as SyntheticTestType,
    batchId: r.batchId,
    locationId: r.locationId,
    ...(locationNames?.get(r.locationId) ? { locationName: locationNames.get(r.locationId) } : {}),
    device: (r.device as RunDevice | null) ?? null,
    trigger: r.trigger as RunTrigger,
    status: r.status as RunStatus,
    blocking: r.blocking,
    attempt: r.attempt,
    flaky: r.flaky,
    durationMs: r.durationMs,
    message: r.message,
    traceId: r.traceId,
    artifact: r.artifact,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    startedAt: iso(r.startedAt),
    finishedAt: iso(r.finishedAt),
  };
}

export function presentRunDetail(r: RunRow, locationNames: Map<string, string>, lastSuccess: SyntheticRunDetail['lastSuccess']): SyntheticRunDetail {
  return { ...presentRun(r, locationNames), details: r.details ?? null, taskId: r.taskId, logs: r.logs ?? [], lastSuccess };
}

export function countRuns(runs: Array<Pick<RunRow, 'status' | 'blocking' | 'flaky'>>): RunCounts {
  const c: RunCounts = { total: runs.length, queued: 0, running: 0, passed: 0, failed: 0, blockingFailed: 0, nonBlockingFailed: 0, cancelled: 0, flaky: 0 };
  for (const r of runs) {
    if (r.status === 'queued') c.queued++;
    else if (r.status === 'running') c.running++;
    else if (r.status === 'passed') c.passed++;
    else if (r.status === 'cancelled') c.cancelled++;
    else {
      c.failed++;
      if (r.blocking) c.blockingFailed++;
      else c.nonBlockingFailed++;
    }
    if (r.flaky) c.flaky++;
  }
  return c;
}

export function presentBatch(b: BatchRow, runs: Array<Pick<RunRow, 'status' | 'blocking' | 'flaky' | 'testName'>>): SyntheticBatch {
  return {
    id: b.id,
    status: b.status as BatchStatus,
    source: b.source as SyntheticBatch['source'],
    suiteId: b.suiteId,
    suiteName: b.suiteName,
    metadata: b.metadata ?? {},
    overrides: redactOverrides(b.overrides ?? {}),
    counts: countRuns(runs),
    testNames: [...new Set(runs.map((r) => r.testName))].sort((x, y) => x.localeCompare(y)),
    createdBy: b.createdBy,
    createdAt: b.createdAt.toISOString(),
    finishedAt: iso(b.finishedAt),
    durationMs: b.finishedAt ? b.finishedAt.getTime() - b.createdAt.getTime() : null,
  };
}

const MASK = '••••••••';

/** CI overrides can carry credentials: show the names, not the values. */
export function redactOverrides(o: TestOverrides): TestOverrides {
  return {
    ...o,
    ...(o.variables ? { variables: Object.fromEntries(Object.keys(o.variables).map((k) => [k, MASK])) } : {}),
    ...(o.headers ? { headers: Object.fromEntries(Object.keys(o.headers).map((k) => [k, MASK])) } : {}),
    ...(o.cookies ? { cookies: MASK } : {}),
    ...(o.app ? { app: maskBuild(o.app) } : {}),
  };
}

export async function locationNames(ctx: Pick<Ctx, 'db' | 'config'>): Promise<Map<string, string>> {
  const rows = await ctx.db.select({ id: locations.id, name: locations.name }).from(locations);
  const map = new Map(rows.map((r) => [r.id, r.name]));
  if (!map.has(ctx.config.locationId)) map.set(ctx.config.locationId, 'Opsvorn server');
  return map;
}

// ------------------------------------------------------------------ selection

export interface TestSelection {
  testIds?: string[];
  keys?: string[];
  tagQuery?: string;
}

/** API and browser tests matching ids, keys or a tag query (union), in name order. */
export async function selectTests(ctx: Pick<Ctx, 'db'>, sel: TestSelection, keyIds: Map<string, string> = new Map()): Promise<Monitor[]> {
  const all = await ctx.db.select().from(monitors).where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES])).orderBy(asc(monitors.name));
  const ids = new Set(sel.testIds ?? []);
  for (const k of sel.keys ?? []) {
    const id = keyIds.get(k);
    if (id) ids.add(id);
  }
  const query = sel.tagQuery?.trim();
  return all.filter((m) => ids.has(m.id) || (query ? matchesTagQuery(query, { name: m.name, type: m.type, tags: m.tags }) : false));
}

export function suiteTests(all: Monitor[], selector: SuiteSelector): Monitor[] {
  const ids = new Set(selector.testIds ?? []);
  const q = selector.tagQuery?.trim();
  return all.filter((m) => ids.has(m.id) || (q ? matchesTagQuery(q, { name: m.name, type: m.type, tags: m.tags }) : false));
}

/** Layered overrides: later layers win; variables and headers merge. */
export function mergeOverrides(...layers: Array<TestOverrides | undefined>): TestOverrides {
  const out: TestOverrides = {};
  for (const o of layers) {
    if (!o) continue;
    for (const [k, v] of Object.entries(o) as Array<[keyof TestOverrides, unknown]>) {
      if (v === undefined || v === null || v === '') continue;
      if (k === 'variables' || k === 'headers') (out as Record<string, unknown>)[k] = { ...((out[k] as Record<string, string>) ?? {}), ...(v as Record<string, string>) };
      else (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

/** The UI sends a mobile device's name, UDID or displayed label; preserve its configured version. */
export function manualRunOverrides(test: Monitor, input: { locations?: string[]; devices?: DeviceId[]; device?: string; mobileDevices?: MobileDevice[]; overrides?: TestOverrides }): TestOverrides {
  let mobileDevices = input.mobileDevices;
  if (!mobileDevices && input.device) {
    if (test.type !== 'mobile') throw badRequest('Only mobile app tests accept a single device; use devices for browser tests');
    const config = test.config as unknown as MobileTestConfig;
    const configured = config.devices ?? [];
    const selected = configured.find((d) => d.udid === input.device) ?? configured.find((d) => mobileDeviceLabel(d, config.platform) === input.device) ?? configured.find((d) => mobileDeviceMatches(d, input.device!, config.platform));
    if (configured.length && !selected) throw badRequest(`Unknown mobile device ${input.device}`);
    mobileDevices = [selected ?? { name: input.device }];
  }
  return mergeOverrides(input.overrides, { locations: input.locations, devices: input.devices, mobileDevices });
}

function matchingMobileDevice(configured: MobileDevice[], selected: MobileDevice): MobileDevice | undefined {
  if (selected.udid) return configured.find((d) => d.udid === selected.udid);
  if (selected.name) return configured.find((d) => d.name === selected.name && (!selected.version || d.version === selected.version));
  return undefined;
}

// ------------------------------------------------------------------ batches

export interface BatchTest {
  test: Monitor;
  rule?: ExecutionRule;
  overrides?: TestOverrides;
}

export interface BatchInput {
  source: SyntheticBatch['source'];
  trigger: RunTrigger;
  tests: BatchTest[];
  overrides?: TestOverrides;
  metadata?: CiMetadata;
  suite?: SuiteRow | null;
  createdBy: string | null;
}

export interface CreatedBatch {
  batch: BatchRow;
  runs: RunRow[];
  skipped: string[];
}

function runTimeout(test: Monitor, o: TestOverrides): number {
  const t = o.timeoutMs ?? test.timeoutMs ?? (test.type === 'browser' ? 60_000 : test.type === 'mobile' ? DEFAULT_MOBILE_TIMEOUT_MS : 30_000);
  return Math.min(Math.max(1000, t), 30 * 60_000);
}

/** Creates a batch and its runs, then queues them. */
export async function createBatch(ctx: Ctx, input: BatchInput): Promise<CreatedBatch> {
  const skipped: string[] = [];
  const planned: Array<typeof syntheticRuns.$inferInsert> = [];
  const known = new Set((await ctx.db.select({ id: locations.id }).from(locations)).map((l) => l.id));
  known.add(ctx.config.locationId);
  const batchOverrides = input.overrides ?? {};
  for (const item of input.tests) {
    const { test } = item;
    if (!isTestType(test.type)) continue;
    const suiteLayer = input.suite ? (input.suite.overrides ?? {}) : undefined;
    const o = mergeOverrides(suiteLayer, batchOverrides, item.overrides);
    const rule: ExecutionRule = item.overrides?.executionRule ?? item.rule ?? input.suite?.rules?.[test.id] ?? o.executionRule ?? 'blocking';
    if (rule === 'skipped') {
      skipped.push(test.name);
      continue;
    }
    const locs = o.locations?.length ? o.locations : monitorLocations(test, ctx.config.locationId);
    const unknown = locs.filter((l) => !known.has(l));
    if (unknown.length) throw badRequest(`Unknown location(s) for "${test.name}": ${unknown.join(', ')}`);
    const config = test.config as Record<string, unknown>;
    const devices: Array<DeviceId | null> =
      test.type === 'browser' && !config.script
        ? ((o.devices?.length ? o.devices : (config.devices as DeviceId[] | undefined)) ?? []).filter((d) => (DEVICE_IDS as readonly string[]).includes(d))
        : [];
    const mobileConfig = test.type === 'mobile' ? (config as unknown as MobileTestConfig) : null;
    const mobileDevices: MobileDevice[] = mobileConfig ? (o.mobileDevices?.length ? o.mobileDevices.map((d) => {
      const match = mobileConfig.devices ? matchingMobileDevice(mobileConfig.devices, d) : undefined;
      return { ...match, ...d };
    }) : (mobileConfig.devices ?? [])) : [];
    const retries = Math.min(MAX_RETRIES, Math.max(0, o.retries?.count ?? 0));
    const timeoutMs = runTimeout(test, o);
    const { locations: _l, retries: _r, devices: _d, mobileDevices: _md, timeoutMs: _t, executionRule: _e, ...taskOverrides } = o;
    for (const locationId of [...new Set(locs)]) {
      const plannedDevices = mobileDevices.length ? mobileDevices.map((d) => ({ id: mobileDeviceLabel(d, mobileConfig!.platform), mobile: d })) : (devices.length ? devices : [null]).map((d) => ({ id: d, mobile: undefined }));
      for (const plannedDevice of plannedDevices) {
        const device = plannedDevice.id;
        planned.push({
          testId: test.id,
          testName: test.name,
          testType: test.type,
          locationId,
          device,
          trigger: input.trigger,
          status: 'queued',
          blocking: rule === 'blocking',
          maxAttempts: 1 + retries,
          retryIntervalMs: Math.min(MAX_RETRY_INTERVAL_MS, Math.max(0, o.retries?.intervalMs ?? 1000)),
          payload: { testId: test.id, type: test.type, name: test.name, config, overrides: { ...taskOverrides, ...(plannedDevice.mobile ? { mobileDevices: [plannedDevice.mobile] } : {}) }, device, timeoutMs },
          createdBy: input.createdBy,
        });
      }
    }
  }
  if (!planned.length) throw badRequest(skipped.length ? 'Every selected test is skipped' : 'No synthetic test matches the selection');
  if (planned.length > MAX_RUNS_PER_BATCH) throw badRequest(`A batch can have at most ${MAX_RUNS_PER_BATCH} runs (tests × locations × devices); this one has ${planned.length}`);

  const [batch] = await ctx.db
    .insert(syntheticBatches)
    .values({
      source: input.source,
      suiteId: input.suite?.id ?? null,
      suiteName: input.suite?.name ?? null,
      metadata: input.metadata ?? {},
      overrides: batchOverrides,
      createdBy: input.createdBy,
    })
    .returning();
  const runs = await ctx.db
    .insert(syntheticRuns)
    .values(planned.map((p) => ({ ...p, batchId: batch!.id })))
    .returning();
  for (const run of runs) await startRun(ctx, run);
  return { batch: batch!, runs: await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.batchId, batch!.id)).orderBy(asc(syntheticRuns.createdAt)), skipped };
}

/** One run of an unsaved test (editor and recorder previews). */
export async function createPreviewRun(
  ctx: Ctx,
  input: { type: SyntheticTestType; name: string; config: Record<string, unknown>; locationId: string; device: RunDevice | null; timeoutMs: number; createdBy: string | null; testId?: string | null },
): Promise<RunRow> {
  const [run] = await ctx.db
    .insert(syntheticRuns)
    .values({
      testId: input.testId ?? null,
      testName: input.name,
      testType: input.type,
      locationId: input.locationId,
      device: input.device,
      trigger: 'preview',
      status: 'queued',
      blocking: false,
      payload: { testId: input.testId ?? null, type: input.type, name: input.name, config: input.config, overrides: {}, device: input.device, timeoutMs: input.timeoutMs },
      createdBy: input.createdBy,
    })
    .returning();
  await startRun(ctx, run!);
  const [fresh] = await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.id, run!.id));
  return fresh!;
}

const retryTimers = new Map<string, NodeJS.Timeout>();

/** Queues the run's current attempt as a task. Marks the run as an error when it cannot be queued. */
export async function startRun(ctx: Ctx, run: RunRow): Promise<void> {
  const stored = (run.payload ?? {}) as Omit<RunPayload, 'runId'>;
  const payload: RunPayload = { ...stored, runId: run.id };
  try {
    const task = await enqueueTask(ctx, {
      kind: stored.type === 'mobile' ? 'mobiletest' : 'synthetics',
      key: `run:${run.id}:${run.attempt}`,
      name: `${run.testName}${run.device ? ` (${run.device})` : ''}`,
      locationId: run.locationId,
      payload: payload as unknown as Record<string, unknown>,
      timeoutMs: (payload.timeoutMs || 60_000) + TASK_GRACE_MS,
    });
    await ctx.db.update(syntheticRuns).set({ taskId: task.id }).where(and(eq(syntheticRuns.id, run.id), eq(syntheticRuns.status, 'queued')));
  } catch (err) {
    await finishRun(ctx, run, { status: 'error', message: `Could not queue the run: ${errorMessage(err)}` });
  }
}

/** Stops every live run of a batch. */
export async function cancelBatch(ctx: Ctx, batchId: string, by: string): Promise<void> {
  await ctx.db.update(syntheticBatches).set({ status: 'cancelled', finishedAt: new Date() }).where(and(eq(syntheticBatches.id, batchId), eq(syntheticBatches.status, 'running')));
  const live = await ctx.db.select().from(syntheticRuns).where(and(eq(syntheticRuns.batchId, batchId), inArray(syntheticRuns.status, LIVE_STATUSES)));
  for (const run of live) await cancelRun(ctx, run, by);
}

export async function cancelRun(ctx: Ctx, run: RunRow, by: string): Promise<void> {
  const timer = retryTimers.get(run.id);
  if (timer) {
    clearTimeout(timer);
    retryTimers.delete(run.id);
  }
  const reason = `Cancelled by ${by}`;
  if (run.taskId && cancelTask(ctx, run.taskId, reason)) return;
  // No live task here (waiting for a retry, or lost): finish it directly.
  await finishRun(ctx, run, { status: 'cancelled', message: reason });
}

async function finishRun(ctx: Ctx, run: RunRow, patch: Partial<typeof syntheticRuns.$inferInsert> & { status: RunStatus; message: string }) {
  const now = new Date();
  const [done] = await ctx.db
    .update(syntheticRuns)
    .set({
      ...patch,
      finishedAt: now,
      payload: null,
      durationMs: patch.durationMs ?? (run.startedAt ? now.getTime() - run.startedAt.getTime() : null),
    })
    .where(and(eq(syntheticRuns.id, run.id), inArray(syntheticRuns.status, LIVE_STATUSES)))
    .returning();
  if (done?.batchId) await settleBatch(ctx, done.batchId);
  return done;
}

/** Finishes the batch once no run is live: failed when a blocking run failed. */
export async function settleBatch(ctx: Pick<Ctx, 'db'>, batchId: string): Promise<void> {
  const runs = await ctx.db.select({ status: syntheticRuns.status, blocking: syntheticRuns.blocking }).from(syntheticRuns).where(eq(syntheticRuns.batchId, batchId));
  if (runs.some((r) => LIVE_STATUSES.includes(r.status as RunStatus))) return;
  const failed = runs.some((r) => r.blocking && (r.status === 'failed' || r.status === 'error'));
  await ctx.db
    .update(syntheticBatches)
    .set({ status: failed ? 'failed' : 'passed', finishedAt: new Date() })
    .where(and(eq(syntheticBatches.id, batchId), eq(syntheticBatches.status, 'running')));
}

// ------------------------------------------------------------------ the task sink

const runIdOf = (task: RunnerTask) => String((task.payload as { runId?: unknown }).runId ?? '');

async function loadRun(ctx: Pick<Ctx, 'db'>, task: RunnerTask): Promise<RunRow | null> {
  const id = runIdOf(task);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [run] = await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.id, id));
  // A late event of an earlier attempt must not touch the current one.
  return run && (!run.taskId || run.taskId === task.id) ? run : null;
}

async function saveShot(ctx: Ctx, b64: string | undefined): Promise<string | undefined> {
  if (!b64 || typeof b64 !== 'string' || b64.length > STEP_SHOT_MAX_CHARS) return undefined;
  return ctx.artifacts.save(b64, imageExt(b64)).catch(() => undefined);
}

async function savePng(ctx: Ctx, b64: unknown): Promise<string | undefined> {
  if (!b64 || typeof b64 !== 'string' || b64.length > VISUAL_PNG_MAX_CHARS) return undefined;
  return ctx.artifacts.save(b64, 'png').catch(() => undefined);
}

/** Stores an `assert_visual` step's screenshot and difference, and names them in its result. */
async function withVisual(ctx: Ctx, result: SyntheticStepResult, images: Partial<VisualImages> | undefined): Promise<SyntheticStepResult> {
  if (!result.visual || !images || typeof images !== 'object') return result;
  const current = await savePng(ctx, images.current);
  const diff = await savePng(ctx, images.diff);
  return { ...result, visual: { ...result.visual, ...(current ? { current } : {}), ...(diff ? { diff } : {}) } };
}

function clipLogs(prev: RunRow['logs'], lines: Array<{ at: number; level: string; message: string }>) {
  const all = [...(prev ?? []), ...lines];
  return all.length > MAX_LOG_LINES ? all.slice(all.length - MAX_LOG_LINES) : all;
}

const syntheticSink: TaskSink = {
  async onStart(ctx, task) {
    const run = await loadRun(ctx, task);
    if (!run) return;
    await ctx.db
      .update(syntheticRuns)
      .set({ status: 'running', startedAt: run.startedAt ?? new Date(), taskId: task.id, details: null })
      .where(and(eq(syntheticRuns.id, run.id), inArray(syntheticRuns.status, LIVE_STATUSES)));
  },

  async onProgress(ctx, task, updates) {
    const run = await loadRun(ctx, task);
    if (!run || !LIVE_STATUSES.includes(run.status as RunStatus)) return;
    const steps = [...(run.details?.steps ?? [])];
    let changed = false;
    for (const u of updates as RunProgress[]) {
      if (!u || u.type !== 'step' || !Number.isInteger(u.index) || u.index < 0 || u.index >= MAX_MOBILE_DEVICES * (MAX_MOBILE_STEPS + 1) || !u.result) continue;
      const screenshot = await saveShot(ctx, u.screenshot);
      steps[u.index] = await withVisual(ctx, { ...u.result, ...(screenshot ? { screenshot } : {}) }, u.visual);
      changed = true;
    }
    if (!changed) return;
    const filled = Array.from(steps, (s) => s ?? ({ name: '…', status: 'skipped', durationMs: 0 } as SyntheticStepResult));
    await ctx.db
      .update(syntheticRuns)
      .set({ status: 'running', details: { ...(run.details ?? {}), steps: filled } })
      .where(eq(syntheticRuns.id, run.id));
  },

  async onLog(ctx, task, lines: TaskLogLine[]) {
    const run = await loadRun(ctx, task);
    if (!run) return;
    await ctx.db
      .update(syntheticRuns)
      .set({ logs: clipLogs(run.logs, lines.map((l) => ({ at: l.at, level: l.level, message: l.message.slice(0, 2000) }))) })
      .where(eq(syntheticRuns.id, run.id));
  },

  async onResult(ctx, task, outcome: TaskOutcome) {
    const run = await loadRun(ctx, task);
    if (!run || !LIVE_STATUSES.includes(run.status as RunStatus)) return;
    const res = outcome.result as RunTaskResult | undefined;
    let status: RunStatus;
    let message: string;
    if (outcome.status === 'succeeded' && res && res.status === 'up') {
      status = 'passed';
      message = res.message;
    } else if (outcome.status === 'succeeded' && res) {
      status = 'failed';
      message = res.message;
    } else if (outcome.status === 'cancelled') {
      status = 'cancelled';
      message = outcome.error ?? 'Cancelled';
    } else if (outcome.status === 'timed_out') {
      status = 'failed';
      message = res?.message ? `Timed out: ${res.message}` : `Timed out after ${Math.round(outcome.durationMs / 1000)}s`;
    } else if (outcome.status === 'lost') {
      status = 'error';
      message = outcome.error ?? 'The run was lost (the runner stopped responding or never picked it up)';
    } else {
      status = 'error';
      message = outcome.error ?? res?.message ?? 'The run failed';
    }

    // Screenshots arrived with the progress events; the final steps take them over by index.
    const live = run.details?.steps ?? [];
    const details: SyntheticDetails | null = res?.details ? { ...res.details } : (run.details ?? null);
    if (details?.steps && res?.details) {
      details.steps = details.steps.map((s, i) => {
        const was = live[i];
        const pending = s.screenshot === RESULT_ARTIFACT;
        const saved = was && was.device === s.device && was.screenshot !== RESULT_ARTIFACT ? was.screenshot : undefined;
        let next = pending || !s.screenshot ? { ...s, screenshot: saved } : s;
        if (was && was.device === s.device && s.visual && was.visual && (was.visual.current || was.visual.diff)) {
          next = { ...next, visual: { ...s.visual, ...(was.visual.current ? { current: was.visual.current } : {}), ...(was.visual.diff ? { diff: was.visual.diff } : {}) } };
        }
        return next;
      });
    }
    let artifact: string | null = null;
    if (res?.artifactStep !== undefined && details?.steps?.[res.artifactStep]) {
      const step = details.steps[res.artifactStep]!;
      artifact = step.screenshot ?? (await saveShot(ctx, res.artifactBase64)) ?? null;
      if (artifact && step.screenshot !== artifact) details.steps[res.artifactStep] = { ...step, screenshot: artifact };
    }
    const lines = [...(run.logs ?? [])];

    if ((status === 'failed' || status === 'error') && run.attempt < run.maxAttempts) {
      const [batch] = run.batchId ? await ctx.db.select({ status: syntheticBatches.status }).from(syntheticBatches).where(eq(syntheticBatches.id, run.batchId)) : [];
      if (!batch || batch.status === 'running') {
        const wait = run.retryIntervalMs;
        lines.push({ at: Date.now(), level: 'warn', message: `Attempt ${run.attempt} ${status === 'error' ? 'errored' : 'failed'}: ${message}. Retrying in ${Math.round(wait / 1000)}s` });
        const [next] = await ctx.db
          .update(syntheticRuns)
          .set({ status: 'queued', attempt: run.attempt + 1, taskId: null, message, details, logs: clipLogs([], lines) })
          .where(eq(syntheticRuns.id, run.id))
          .returning();
        const timer = setTimeout(() => {
          retryTimers.delete(run.id);
          void startRun(ctx, next!).catch((err) => ctx.log.warn(`synthetics: retry of run ${run.id} failed: ${errorMessage(err)}`));
        }, wait);
        timer.unref?.();
        retryTimers.set(run.id, timer);
        return;
      }
    }

    const done = await finishRun(ctx, run, {
      status,
      message: message.slice(0, 2000),
      durationMs: res?.latencyMs ?? outcome.durationMs,
      traceId: res?.traceId ?? null,
      artifact,
      details,
      flaky: status === 'passed' && run.attempt > 1,
      logs: clipLogs([], lines),
    });
    if (done && res?.traceId && res.details?.trace) {
      await recordSyntheticTrace(ctx, { id: run.testId ?? run.id, name: run.testName, type: run.testType }, run.locationId, {
        status: res.status,
        latencyMs: res.latencyMs,
        message: res.message,
        traceId: res.traceId,
        details: res.details,
      }).catch((err) => ctx.log.warn(`synthetics: could not record the trace of run ${run.id}: ${errorMessage(err)}`));
    }
  },
};
registerTaskSink('synthetics', syntheticSink);
registerTaskSink('mobiletest', syntheticSink);

/**
 * Leader loop: finishes runs whose task is gone (server restart, lost runner) so batches settle.
 * A run is stale when no task here knows it, no retry is pending, and it has been quiet for longer
 * than its timeout plus a margin (a minute on the embedded database, which has a single instance).
 */
export async function sweepStaleRuns(ctx: Ctx, now = Date.now()): Promise<number> {
  const live = await ctx.db.select().from(syntheticRuns).where(inArray(syntheticRuns.status, LIVE_STATUSES));
  let swept = 0;
  for (const run of live) {
    if (retryTimers.has(run.id)) continue;
    if (run.taskId && getTask(ctx, run.taskId)) continue;
    const timeout = Number((run.payload as { timeoutMs?: number } | null)?.timeoutMs ?? 60_000);
    const margin = ctx.dbKind === 'pglite' ? 60_000 : timeout + TASK_GRACE_MS + 10 * 60_000;
    const since = (run.startedAt ?? run.createdAt).getTime();
    if (now - since < margin) continue;
    await finishRun(ctx, run, { status: 'error', message: 'The run was interrupted (the server restarted or the runner went away)' });
    swept++;
  }
  return swept;
}

// ------------------------------------------------------------------ queries

export async function batchWithRuns(ctx: Pick<Ctx, 'db'>, id: string): Promise<{ batch: BatchRow; runs: RunRow[] } | null> {
  const [batch] = await ctx.db.select().from(syntheticBatches).where(eq(syntheticBatches.id, id));
  if (!batch) return null;
  const runs = await ctx.db.select().from(syntheticRuns).where(eq(syntheticRuns.batchId, id)).orderBy(asc(syntheticRuns.testName), asc(syntheticRuns.locationId), asc(syntheticRuns.device));
  return { batch, runs };
}

/** The latest passing run (task run or scheduled result) of the same test and location, before `before`. */
export async function lastSuccessfulRun(ctx: Pick<Ctx, 'db'>, run: RunRow): Promise<SyntheticRunDetail['lastSuccess']> {
  if (!run.testId) return null;
  const [prev] = await ctx.db
    .select({ id: syntheticRuns.id, details: syntheticRuns.details, createdAt: syntheticRuns.createdAt })
    .from(syntheticRuns)
    .where(
      and(
        eq(syntheticRuns.testId, run.testId),
        eq(syntheticRuns.locationId, run.locationId),
        eq(syntheticRuns.status, 'passed'),
        sql`${syntheticRuns.createdAt} < ${run.createdAt.toISOString()}::timestamptz`,
        run.device ? eq(syntheticRuns.device, run.device) : sql`true`,
      ),
    )
    .orderBy(desc(syntheticRuns.createdAt))
    .limit(1);
  return prev ? { id: prev.id, details: prev.details ?? null, createdAt: prev.createdAt.toISOString() } : null;
}

// ------------------------------------------------------------------ JUnit

const xml = (s: unknown) =>
  String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** JUnit XML of a batch: one test suite per test, one test case per location (and device). */
export function junitXml(batch: BatchRow, runs: RunRow[], baseUrl: string, names: Map<string, string>): string {
  const byTest = new Map<string, RunRow[]>();
  for (const r of runs) {
    const key = r.testId ?? r.testName;
    byTest.set(key, [...(byTest.get(key) ?? []), r]);
  }
  const secs = (ms: number | null) => ((ms ?? 0) / 1000).toFixed(3);
  const counts = countRuns(runs);
  const total = runs.reduce((n, r) => n + (r.durationMs ?? 0), 0);
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  out.push(
    `<testsuites name="${xml(`Opsvorn synthetics${batch.suiteName ? ` · ${batch.suiteName}` : ''}`)}" tests="${runs.length}" failures="${counts.blockingFailed}" errors="0" skipped="${counts.cancelled}" time="${secs(total)}" batch_id="${batch.id}">`,
  );
  for (const [, list] of byTest) {
    const first = list[0]!;
    const failures = list.filter((r) => r.blocking && (r.status === 'failed' || r.status === 'error')).length;
    const skipped = list.filter((r) => r.status === 'cancelled').length;
    out.push(`  <testsuite name="${xml(first.testName)}" tests="${list.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${secs(list.reduce((n, r) => n + (r.durationMs ?? 0), 0))}">`);
    out.push('    <properties>');
    out.push(`      <property name="type" value="${xml(first.testType)}"/>`);
    if (first.testId) out.push(`      <property name="test_url" value="${xml(`${baseUrl}/synthetics/tests/${first.testId}`)}"/>`);
    for (const [k, v] of Object.entries(batch.metadata ?? {})) if (v) out.push(`      <property name="ci.${xml(k)}" value="${xml(v)}"/>`);
    out.push('    </properties>');
    for (const r of list) {
      const where = `${names.get(r.locationId) ?? r.locationId}${r.device ? ` · ${r.device}` : ''}`;
      out.push(`    <testcase classname="${xml(first.testName)}" name="${xml(`${first.testName} [${where}]`)}" time="${secs(r.durationMs)}" file="${xml(`${baseUrl}/synthetics/runs/${r.id}`)}">`);
      const steps = (r.details?.steps ?? []).map((s) => `${s.status === 'passed' ? '✓' : s.status === 'skipped' ? '-' : '✗'} ${s.name} (${s.durationMs}ms)${s.error ? ` — ${s.error}` : ''}`).join('\n');
      if (r.status === 'cancelled') out.push(`      <skipped message="${xml(r.message || 'Cancelled')}"/>`);
      else if (r.status === 'failed' || r.status === 'error') {
        const tag = r.blocking ? 'failure' : 'system-err';
        if (r.blocking) out.push(`      <failure message="${xml(r.message)}" type="${r.status === 'error' ? 'error' : 'assertion'}">${xml(steps || r.message)}</failure>`);
        else out.push(`      <${tag}>${xml(`Non-blocking failure: ${r.message}\n${steps}`)}</${tag}>`);
      }
      const props = [`Run: ${baseUrl}/synthetics/runs/${r.id}`, `Attempts: ${r.attempt}${r.flaky ? ' (flaky: passed on retry)' : ''}`, ...(r.traceId ? [`Trace: ${baseUrl}/apm/traces/${r.traceId}`] : [])];
      out.push(`      <system-out>${xml(`${props.join('\n')}${steps && r.status === 'passed' ? `\n${steps}` : ''}`)}</system-out>`);
      out.push('    </testcase>');
    }
    out.push('  </testsuite>');
  }
  out.push('</testsuites>');
  return `${out.join('\n')}\n`;
}
