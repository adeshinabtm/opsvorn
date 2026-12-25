// Drives chaos experiment runs: pre-check the steady state, inject faults as tasks on the task seam
// (inside the server or on private locations' runners), watch guardrails and expected detections,
// roll back through the journal and check that the steady state recovers. One RunDriver per live run
// in this process; its heartbeat lets another instance (or the next boot) recover runs whose process
// died. Faults hold leases (checkLease) so a halted, finished or orphaned run stops them within a TTL.
import { and, eq, inArray, lt } from 'drizzle-orm';
import { chaosExperiments, chaosProxyRoutes, chaosRuns, monitors, services, settings } from '../db/schema';
import { type Ctx, getSetting, setSetting } from '../engine/context';
import { signToken, verifyToken } from '../lib/crypto';
import { conflict, errorMessage, HttpError, notFound, sleep } from '../lib/util';
import type { MessageState } from '../notify/messages';
import { noticeMessage, notifyChannels } from '../notify/send';
import { cancelTaskByKey, enqueueTask, LOCAL_CONCURRENCY, liveTasks, registerTaskSink, type TaskOutcome } from '../runner/tasks';
import {
  type ChaosDefinition,
  type ChaosEnvironment,
  type ChaosFinding,
  type ChaosPhase,
  type ChaosPolicy,
  type ChaosRunStatus,
  type ChaosSample,
  type ChaosStep,
  type ChaosVerdict,
  type CheckState,
  DEFAULT_DEFINITION,
  type DetectionResult,
  type DryRunResult,
  type DryRunStage,
  type FaultType,
  faultSpec,
  type HaltSource,
  type JournalEntry,
  type KillSwitchState,
  LIVE_RUN_STATUSES,
  PHASE_LABELS,
  type PhaseState,
  type PreflightProblem,
  type ResolvedTarget,
  type RunEvent,
  RUN_PHASES,
  stagesOf,
  type StepState,
  type TargetResolution,
  TERMINATE_REFUSED,
} from '../shared/chaos';
import type { Severity } from '../shared/types';
import { recordChangeEvents } from '../telemetry/intake/changes';
import type { AwsSpec, K8sSpec } from './faults/cloud';
import type { RouteSpec } from './faults/proxy';
import { delay } from './faults/types';
import type { ChaosTaskPayload, ChaosTaskResult } from './handler';
import { type ChaosTaskUpdate, clearServerBridge, type LeaseReply, localHandler, type ServerBridge, setServerBridge, type StepTaskState, waitLocalHandlers } from './local';
import { describeWindow, plannedSeconds, windowOpen } from './model';
import { getChaosPolicy, terminateAllowed } from './policy';
import { closeServerProxies, routeSpec, serverProxy } from './proxies';
import { revertJournalEntry } from './recovery';
import { applyReading, type CheckNames, checkLabel, detectionOpen, loadCheckNames, newDetection, readCheck, refreshDetection, severeIncidents } from './signals';
import { awsAccount, clusterConfig, resolveTargets } from './targets';

export type RunRow = typeof chaosRuns.$inferSelect;
export type ExperimentRow = typeof chaosExperiments.$inferSelect;
export type RunTrigger = 'manual' | 'schedule' | 'gameday';

/** Who did something (null id: the scheduler or the system). */
export interface Actor {
  id: string | null;
  name: string;
}

/** Timing knobs; tests shrink them. */
export const CHAOS_TIMING = {
  /** How often a fault renews its lease, and how long a lease lasts without renewal. */
  leaseRenewMs: 10_000,
  leaseTtlMs: 30_000,
  /** The driver writes the run (and its heartbeat) at least this often. */
  heartbeatMs: 5_000,
  saveDebounceMs: 500,
  /** A live run whose heartbeat is older than this has lost its driver and gets recovered. */
  staleRunMs: 90_000,
  /** Delay between a bus event and the evaluation it triggers. */
  pokeMs: 50,
  /** How long rollback waits for faults to report their revert. */
  rollbackWaitMs: 20_000,
  /** Added to a fault's duration for its task timeout (reverting, retries). */
  taskGraceMs: 120_000,
  /** How long a fault may wait for a runner to pick it up. */
  queueTimeoutMs: 120_000,
  pollMs: 500,
};

const KILL_KEY = 'chaos_kill_switch';
const haltKey = (runId: string) => `chaos_halt:${runId}`;

const MAX_EVENTS = 500;
const KEEP_FIRST_EVENTS = 50;
const MAX_SAMPLES = 1500;
const MAX_JOURNAL = 2000;
const MAX_FINDINGS = 200;
const MAX_JSON = 4000;

const TASK_STATES: readonly StepTaskState[] = ['injecting', 'active', 'reverting', 'reverted', 'revert_failed', 'failed'];
const JOURNAL_KINDS: readonly JournalEntry['kind'][] = ['k8s_scale', 'k8s_pods_deleted', 'k8s_restart', 'aws_stopped', 'aws_rebooted', 'aws_terminated', 'aws_fis', 'host', 'proxy', 'process'];
const JOURNAL_STATUSES: readonly JournalEntry['status'][] = ['applied', 'reverted', 'revert_failed', 'irreversible'];
const STATE_TEXT: Record<StepTaskState, string> = {
  injecting: 'injecting',
  active: 'fault active',
  reverting: 'reverting',
  reverted: 'reverted',
  revert_failed: 'revert FAILED',
  failed: 'failed',
};
/** One-shot faults act once and have nothing to undo, so their last two states say nothing new. */
const ONE_SHOT_TEXT: Partial<Record<StepTaskState, string>> = { ...STATE_TEXT, active: 'done', reverting: undefined, reverted: undefined };
const OUTCOME_TEXT: Record<TaskOutcome['status'], string> = {
  succeeded: 'finished',
  failed: 'failed',
  cancelled: 'was cancelled',
  timed_out: 'timed out',
  lost: 'was lost',
};

const isLive = (status: string) => (LIVE_RUN_STATUSES as readonly string[]).includes(status);

function truthy(v: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase());
}

function fmtSec(sec: number): string {
  if (sec < 120) return `${Math.round(sec)} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** A timer that doesn't keep the process alive (used while shutting down). */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)).unref?.());
}

/** Fills fields an older or partial definition may lack. */
export function definitionOf(exp: { definition: ChaosDefinition }): ChaosDefinition {
  const d = (exp.definition ?? {}) as Partial<ChaosDefinition>;
  return {
    ...DEFAULT_DEFINITION,
    ...d,
    targets: d.targets ?? [],
    steps: d.steps ?? [],
    checks: d.checks ?? [],
    detections: d.detections ?? [],
    stop: { ...DEFAULT_DEFINITION.stop, ...(d.stop ?? {}) },
    blastRadius: { ...DEFAULT_DEFINITION.blastRadius, ...(d.blastRadius ?? {}) },
  };
}

// ---------------------------------------------------------------- kill switch and policy

interface StoredKillSwitch {
  engaged: boolean;
  reason: string;
  by: string | null;
  byName: string | null;
  at: string | null;
}

interface HaltRequest {
  reason: string;
  by: string | null;
  byName: string | null;
  at: string;
}

/** OPSVORN_CHAOS_DISABLED=1 holds the kill switch on for this server regardless of the API. */
function envKillSwitch(ctx: Ctx): string | null {
  if (!truthy(process.env.OPSVORN_CHAOS_DISABLED)) return null;
  return ctx.config.organization ? 'Opsvorn has paused chaos experiments' : 'Chaos is disabled on this server (OPSVORN_CHAOS_DISABLED)';
}

export async function getKillSwitch(ctx: Ctx): Promise<KillSwitchState> {
  const env = envKillSwitch(ctx);
  if (env) return { engaged: true, source: 'env', reason: env, by: null, byName: null, at: null };
  const s = await getSetting<StoredKillSwitch | null>(ctx.db, KILL_KEY, null);
  if (!s) return { engaged: false, source: null, reason: '', by: null, byName: null, at: null };
  return { engaged: Boolean(s.engaged), source: s.engaged ? 'api' : null, reason: s.reason ?? '', by: s.by ?? null, byName: s.byName ?? null, at: s.at ?? null };
}

/** Stops every running experiment and fault on this instance; other instances stop on their next guardrail tick or lease renewal. */
export async function engageKillSwitch(ctx: Ctx, actor: Actor, reason: string): Promise<{ state: KillSwitchState; halted: number; cancelled: number }> {
  const why = reason.trim().slice(0, 500);
  await setSetting(ctx.db, KILL_KEY, { engaged: true, reason: why, by: actor.id, byName: actor.name, at: new Date().toISOString() } satisfies StoredKillSwitch);
  const message = `Kill switch engaged by ${actor.name}${why ? `: ${why}` : ''}`;
  let halted = 0;
  for (const d of registry(ctx).drivers.values()) {
    if (['precheck', 'inject', 'observe'].includes(d.row.phase) && d.halt('kill_switch', message, actor.name)) halted++;
  }
  let cancelled = 0;
  for (const t of liveTasks(ctx, { kind: 'chaos' })) if (cancelTaskByKey(ctx, 'chaos', t.task.key, message)) cancelled++;
  return { state: await getKillSwitch(ctx), halted, cancelled };
}

export async function disengageKillSwitch(ctx: Ctx, actor: Actor, reason = ''): Promise<KillSwitchState> {
  if (envKillSwitch(ctx)) {
    throw conflict(
      ctx.config.organization
        ? 'Opsvorn has paused chaos experiments. Contact support to turn them back on.'
        : 'Chaos is disabled by OPSVORN_CHAOS_DISABLED on the server; unset it and restart the server to re-enable chaos',
    );
  }
  await setSetting(ctx.db, KILL_KEY, { engaged: false, reason: reason.trim().slice(0, 500), by: actor.id, byName: actor.name, at: new Date().toISOString() } satisfies StoredKillSwitch);
  return getKillSwitch(ctx);
}

// ---------------------------------------------------------------- registry

interface Registry {
  drivers: Map<string, RunDriver>;
  closing: boolean;
}

const registries = new WeakMap<Ctx, Registry>();

function registry(ctx: Ctx): Registry {
  let r = registries.get(ctx);
  if (!r) {
    r = { drivers: new Map(), closing: false };
    registries.set(ctx, r);
  }
  return r;
}

type RunListener = (ctx: Ctx, run: RunRow) => void | Promise<void>;
const listeners = new Set<RunListener>();

/** Called with the final record whenever a run ends (here or by recovery). Returns an unsubscribe. */
export function onRunFinished(fn: RunListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitFinished(ctx: Ctx, run: RunRow): void {
  for (const fn of listeners) {
    void Promise.resolve()
      .then(() => fn(ctx, run))
      .catch((err) => ctx.log.warn(`chaos: run listener failed: ${errorMessage(err)}`));
  }
}

/** The in-memory state of a run this instance is driving (fresher than the database). */
export function runSnapshot(ctx: Ctx, runId: string): RunRow | null {
  const d = registry(ctx).drivers.get(runId);
  return d && !d.closed ? d.row : null;
}

/** Ids of the runs this instance is driving. */
export function drivenRunIds(ctx: Ctx): string[] {
  return [...registry(ctx).drivers.keys()];
}

// ---------------------------------------------------------------- journal and updates

function cleanEntry(raw: unknown, stepId: string, index: number, location: string | null): JournalEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== 'string' || !e.id || e.id.length > 200) return null;
  const kind = e.kind as JournalEntry['kind'];
  const status = e.status as JournalEntry['status'];
  if (!JOURNAL_KINDS.includes(kind) || !JOURNAL_STATUSES.includes(status)) return null;
  // Runners never touch clusters or cloud accounts (those faults run inside the server), and the
  // server never acts on undo data a runner sent.
  if (location && (kind.startsWith('k8s_') || kind.startsWith('aws_'))) return null;
  let undo: Record<string, unknown> | undefined;
  if (e.undo && typeof e.undo === 'object' && !Array.isArray(e.undo) && JSON.stringify(e.undo).length <= MAX_JSON) undo = e.undo as Record<string, unknown>;
  const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
  return {
    id: `${e.id}@${index}`,
    stepId,
    kind,
    description: String(e.description ?? '').slice(0, 500),
    ...(undo ? { undo } : {}),
    status,
    at: iso(e.at) ?? new Date().toISOString(),
    revertedAt: iso(e.revertedAt),
    ...(typeof e.error === 'string' && e.error ? { error: e.error.slice(0, 500) } : {}),
    location,
  };
}

/** Inserts or updates an entry by id; a terminal status never goes back to applied. */
function upsertJournal(journal: JournalEntry[], entry: JournalEntry): JournalEntry[] {
  const i = journal.findIndex((j) => j.id === entry.id);
  if (i < 0) return journal.length >= MAX_JOURNAL ? journal : [...journal, entry];
  const prev = journal[i]!;
  if (prev.status !== 'applied' && entry.status === 'applied') return journal;
  const next = [...journal];
  next[i] = { ...prev, ...entry, at: prev.at, location: prev.location ?? entry.location ?? null };
  return next;
}

function parseUpdate(raw: unknown): ChaosTaskUpdate | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const at = typeof u.at === 'string' && !Number.isNaN(Date.parse(u.at)) ? u.at : new Date().toISOString();
  if (u.t === 'journal' && u.entry && typeof u.entry === 'object') return { t: 'journal', entry: u.entry as JournalEntry };
  if (u.t === 'state' && TASK_STATES.includes(u.state as StepTaskState)) {
    return { t: 'state', state: u.state as StepTaskState, at, ...(typeof u.message === 'string' && u.message ? { message: u.message.slice(0, 500) } : {}) };
  }
  if (u.t === 'stats' && u.stats && typeof u.stats === 'object' && !Array.isArray(u.stats) && JSON.stringify(u.stats).length <= MAX_JSON) {
    return { t: 'stats', at, stats: u.stats as Record<string, unknown> };
  }
  return null;
}

function parseResult(raw: unknown): ChaosTaskResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<ChaosTaskResult>;
  const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
  const stats = r.stats && typeof r.stats === 'object' && !Array.isArray(r.stats) && JSON.stringify(r.stats).length <= MAX_JSON ? r.stats : {};
  return {
    fault: r.fault as FaultType,
    target: String(r.target ?? '').slice(0, 300),
    injectedAt: iso(r.injectedAt),
    revertedAt: iso(r.revertedAt),
    stoppedEarly: typeof r.stoppedEarly === 'string' ? r.stoppedEarly.slice(0, 500) : null,
    stats,
  };
}

/** Task keys are `${runId}:${stepId}:${index}`. */
function parseKey(key: string): { runId: string; stepId: string; index: number } | null {
  const parts = key.split(':');
  if (parts.length < 3) return null;
  const index = Number(parts[parts.length - 1]);
  if (!Number.isInteger(index) || index < 0) return null;
  return { runId: parts[0]!, stepId: parts.slice(1, -1).join(':'), index };
}

function mergeStats(list: Array<Record<string, unknown>>): Record<string, unknown> {
  if (list.length === 1) return list[0]!;
  const out: Record<string, unknown> = {};
  for (const s of list) {
    for (const [k, v] of Object.entries(s)) {
      const prev = out[k];
      if (typeof v === 'number' && (prev === undefined || typeof prev === 'number')) out[k] = ((prev as number | undefined) ?? 0) + v;
      else if (Array.isArray(v)) out[k] = [...(Array.isArray(prev) ? prev : []), ...v].slice(0, 50);
      else if (prev === undefined) out[k] = v;
    }
  }
  return out;
}

function capEvents(events: RunEvent[]): RunEvent[] {
  return events.length > MAX_EVENTS ? [...events.slice(0, KEEP_FIRST_EVENTS), ...events.slice(events.length - (MAX_EVENTS - KEEP_FIRST_EVENTS))] : events;
}

/**
 * Applies a task's update to its run: in memory when this instance drives the run, otherwise (the run
 * already ended, or a late revert) journal changes are patched into the database. Both paths share the
 * run's mutex with the driver's final write, so no update is lost in between.
 */
function applyAnywhere(ctx: Ctx, runId: string, taskKey: string, update: ChaosTaskUpdate, location: string | null): void {
  const d = registry(ctx).drivers.get(runId);
  if (d && !d.closed) {
    d.applyUpdate(taskKey, update, location);
    return;
  }
  if (update.t !== 'journal') return;
  const parsed = parseKey(taskKey);
  if (!parsed) return;
  void ctx.mutex
    .run(`chaos:run:${runId}`, async () => {
      const again = registry(ctx).drivers.get(runId);
      if (again && !again.closed) {
        again.applyUpdate(taskKey, update, location);
        return;
      }
      const entry = cleanEntry(update.entry, parsed.stepId, parsed.index, location);
      if (!entry) return;
      const [row] = await ctx.db.select({ journal: chaosRuns.journal }).from(chaosRuns).where(eq(chaosRuns.id, runId));
      if (!row) return;
      const journal = upsertJournal(row.journal, entry);
      if (journal !== row.journal) await ctx.db.update(chaosRuns).set({ journal }).where(eq(chaosRuns.id, runId));
    })
    .catch((err) => ctx.log.warn(`chaos: could not record a late journal entry for run ${runId}: ${errorMessage(err)}`));
}

function driverFor(ctx: Ctx, taskKey: string): RunDriver | null {
  const parsed = parseKey(taskKey);
  if (!parsed) return null;
  const d = registry(ctx).drivers.get(parsed.runId);
  return d && !d.closed ? d : null;
}

registerTaskSink('chaos', {
  onStart(ctx, task) {
    driverFor(ctx, task.key)?.taskStarted(task.key, task.id);
  },
  onProgress(ctx, task, updates) {
    const parsed = parseKey(task.key);
    if (!parsed) return;
    const location = task.locationId === ctx.config.locationId ? null : task.locationId;
    for (const raw of updates) {
      const u = parseUpdate(raw);
      if (u) applyAnywhere(ctx, parsed.runId, task.key, u, location);
    }
  },
  onLog(ctx, task, lines) {
    driverFor(ctx, task.key)?.taskLog(task.key, lines);
  },
  onResult(ctx, task, outcome) {
    clearServerBridge(task.key);
    driverFor(ctx, task.key)?.taskResult(task.key, outcome);
  },
});

// ---------------------------------------------------------------- leases

interface LeaseClaims {
  k: string;
  runId: string;
  stepId: string;
  key: string;
  /** Private location the fault runs on; null = inside the server. */
  loc: string | null;
  exp: number;
}

const refuse = (reason: string): LeaseReply => ({ ok: false, halt: true, reason });

/**
 * Renews a fault's lease. `runnerLocationId` is the caller's private location (null inside the server).
 * Any doubt (halted, finished, stale or unknown run, kill switch) tells the fault to revert now.
 */
export async function checkLease(ctx: Ctx, token: string, runnerLocationId: string | null): Promise<LeaseReply> {
  const claims = verifyToken<LeaseClaims>(token, ctx.secret);
  if (!claims || claims.k !== 'chaos-lease' || typeof claims.runId !== 'string' || typeof claims.key !== 'string') {
    return refuse('The fault lease is invalid or expired');
  }
  if ((claims.loc ?? null) !== runnerLocationId) return refuse('The fault lease belongs to another location');
  const kill = await getKillSwitch(ctx);
  if (kill.engaged) return refuse(`The chaos kill switch is engaged${kill.reason ? `: ${kill.reason}` : ''}`);
  const d = registry(ctx).drivers.get(claims.runId);
  if (d && !d.closed) {
    if (d.haltInfo) return refuse(`The run was halted: ${d.haltInfo.reason}`);
    if (d.row.phase !== 'inject') return refuse('The run is no longer injecting faults');
    const ref = d.tasks.get(claims.key);
    if (!ref || ref.outcome) return refuse('This fault is no longer part of the run');
    return { ok: true, ttlMs: CHAOS_TIMING.leaseTtlMs };
  }
  const [row] = await ctx.db
    .select({ status: chaosRuns.status, phase: chaosRuns.phase, heartbeatAt: chaosRuns.heartbeatAt, createdAt: chaosRuns.createdAt, steps: chaosRuns.steps })
    .from(chaosRuns)
    .where(eq(chaosRuns.id, claims.runId));
  if (!row || !isLive(row.status)) return refuse('The run has finished');
  if (row.phase !== 'inject') return refuse('The run is no longer injecting faults');
  if (Date.now() - (row.heartbeatAt ?? row.createdAt).getTime() > CHAOS_TIMING.staleRunMs) return refuse('The server driving the run stopped');
  const step = row.steps.find((s) => s.stepId === claims.stepId);
  if (!step || !['queued', 'running'].includes(step.status)) return refuse('The step is no longer running');
  const req = await getSetting<HaltRequest | null>(ctx.db, haltKey(claims.runId), null);
  if (req) return refuse(`The run was stopped by ${req.byName ?? 'someone'}`);
  return { ok: true, ttlMs: CHAOS_TIMING.leaseTtlMs };
}

// ---------------------------------------------------------------- pre-flight and dry runs

async function activeRunId(ctx: Ctx, experimentId: string): Promise<string | null> {
  for (const d of registry(ctx).drivers.values()) if (d.row.experimentId === experimentId && !d.closed) return d.row.id;
  const rows = await ctx.db
    .select({ id: chaosRuns.id, heartbeatAt: chaosRuns.heartbeatAt, createdAt: chaosRuns.createdAt })
    .from(chaosRuns)
    .where(and(eq(chaosRuns.experimentId, experimentId), inArray(chaosRuns.status, [...LIVE_RUN_STATUSES])));
  const now = Date.now();
  return rows.find((r) => now - (r.heartbeatAt ?? r.createdAt).getTime() < CHAOS_TIMING.staleRunMs)?.id ?? null;
}

/** Why a run of this experiment can't start right now (empty when it can). */
export async function preflightProblems(ctx: Ctx, exp: ExperimentRow, opts: { policy?: ChaosPolicy; kill?: KillSwitchState; at?: Date } = {}): Promise<PreflightProblem[]> {
  const [policy, kill] = await Promise.all([opts.policy ?? getChaosPolicy(ctx), opts.kill ?? getKillSwitch(ctx)]);
  const at = opts.at ?? new Date();
  const def = definitionOf(exp);
  const env = exp.environment as ChaosEnvironment;
  const problems: PreflightProblem[] = [];
  if (kill.engaged) problems.push({ code: 'kill_switch', status: 409, message: `The chaos kill switch is engaged${kill.reason ? ` (${kill.reason})` : ''}` });
  if (!policy.allowedEnvironments.includes(env)) problems.push({ code: 'environment', status: 403, message: `The chaos policy does not allow experiments in ${env}` });
  if (policy.approvalEnvironments.includes(env) && exp.approvedVersion !== exp.version) {
    problems.push({
      code: 'approval',
      status: 409,
      message: exp.approvedVersion
        ? `Version ${exp.version} needs approval before it runs in ${env} (version ${exp.approvedVersion} was approved)`
        : `The experiment needs approval before it runs in ${env}`,
    });
  }
  if (!def.steps.some((s) => s.kind === 'fault')) problems.push({ code: 'no_faults', status: 400, message: 'The experiment has no fault steps' });
  if (def.steps.some((s) => s.kind === 'fault' && s.fault === 'aws_ec2_terminate') && !terminateAllowed(policy)) {
    problems.push({ code: 'policy', status: 403, message: TERMINATE_REFUSED });
  }
  if (await activeRunId(ctx, exp.id)) problems.push({ code: 'running', status: 409, message: 'The experiment is already running' });
  const w = def.blastRadius.window;
  if (w && !windowOpen(w, at)) problems.push({ code: 'window', status: 409, message: `Runs may only start ${describeWindow(w)}` });
  const minutes = plannedSeconds(def) / 60;
  if (minutes > policy.maxDurationMinutes) {
    problems.push({ code: 'duration', status: 403, message: `A run would take about ${Math.ceil(minutes)} minutes; the chaos policy allows at most ${policy.maxDurationMinutes}` });
  }
  return problems;
}

function stepName(step: ChaosStep, def: ChaosDefinition): string {
  if (step.name?.trim()) return step.name.trim();
  if (step.kind === 'wait') return `Wait ${fmtSec(step.durationSec)}`;
  const target = def.targets.find((t) => t.id === step.targetId);
  return `${faultSpec(step.fault)?.name ?? step.fault} on ${target?.name ?? step.targetId}`;
}

function initialSteps(def: ChaosDefinition): StepState[] {
  return stagesOf(def.steps).flatMap((stage, index) =>
    stage.map(
      (s): StepState => ({
        stepId: s.id,
        kind: s.kind,
        name: stepName(s, def),
        ...(s.kind === 'fault' ? { fault: s.fault, targetId: s.targetId } : {}),
        stage: index,
        status: 'pending',
        targets: [],
        taskIds: [],
        startedAt: null,
        endedAt: null,
      }),
    ),
  );
}

function initialCheck(check: ChaosDefinition['checks'][number], names: CheckNames): CheckState {
  return { checkId: check.id, kind: check.kind, label: checkLabel(check, names), ok: null, value: null, message: 'Not evaluated yet', failures: 0, evaluatedAt: null };
}

const initialPhases = (): PhaseState[] => RUN_PHASES.map((phase) => ({ phase, status: 'pending', startedAt: null, endedAt: null }));

/** What a fault step acts on: one task per target, or one task for a whole cluster or account selection. */
interface Unit {
  target: ResolvedTarget;
  locationId: string | null;
  extra: { route?: RouteSpec; k8s?: K8sSpec; aws?: AwsSpec };
}

function unitPlan(def: ChaosDefinition, targetId: string, selected: ResolvedTarget[]): Array<{ target: ResolvedTarget; locationId: string | null }> {
  const sel = def.targets.find((t) => t.id === targetId)?.selector;
  if (!sel || !selected.length) return [];
  if (sel.kind === 'kubernetes' || sel.kind === 'aws') {
    const label = selected.length === 1 ? selected[0]!.label : `${selected.length} ${sel.kind === 'aws' ? 'instances' : sel.resource} (${selected.map((t) => t.id).join(', ')})`;
    return [{ target: { id: selected.map((t) => t.id).join(',').slice(0, 500), label: label.slice(0, 300), locationId: null }, locationId: null }];
  }
  if (sel.kind === 'aws_fis') return [{ target: selected[0]!, locationId: null }];
  return selected.map((t) => ({ target: t, locationId: t.locationId }));
}

/** Everything a run would do right now, without doing it. */
export async function dryRun(ctx: Ctx, exp: ExperimentRow): Promise<DryRunResult> {
  const def = definitionOf(exp);
  const [policy, kill] = await Promise.all([getChaosPolicy(ctx), getKillSwitch(ctx)]);
  const problems = await preflightProblems(ctx, exp, { policy, kill });
  const warnings: string[] = [];
  const [names, targets] = await Promise.all([loadCheckNames(ctx, def), resolveTargets(ctx, def, 'first')]);
  for (const t of targets) {
    if (t.error) problems.push({ code: 'targets', status: 400, message: `Target "${t.name}": ${t.error}` });
    else if (!t.selected.length) problems.push({ code: 'targets', status: 400, message: `Target "${t.name}" matches nothing right now` });
    for (const w of t.warnings) warnings.push(`Target "${t.name}": ${w}`);
  }
  const now = new Date();
  const checks = await Promise.all(
    def.checks.map(async (c) => {
      const state = initialCheck(c, names);
      applyReading(state, c, await readCheck(ctx, c, now.getTime()), now);
      return state;
    }),
  );
  for (const c of checks) if (c.ok === false) problems.push({ code: 'steady_state', status: 409, message: `Steady state not met: ${c.label} (${c.message})` });
  const detectionMonitors = def.detections.flatMap((d) => (d.kind === 'monitor' ? [d.monitorId] : []));
  if (detectionMonitors.length) {
    const rows = await ctx.db.select({ id: monitors.id, name: monitors.name, status: monitors.status }).from(monitors).where(inArray(monitors.id, detectionMonitors));
    for (const m of rows) if (m.status === 'down') warnings.push(`Monitor "${m.name}" is already down, so its detection can't be measured`);
  }
  const steps = initialSteps(def);
  let offset = 0;
  const stages: DryRunStage[] = stagesOf(def.steps).map((stage, index) => {
    const durationSec = Math.max(0, ...stage.map((s) => s.durationSec));
    let localUnits = 0;
    const out: DryRunStage = {
      index,
      startSec: offset,
      durationSec,
      steps: stage.map((s) => {
        const name = steps.find((x) => x.stepId === s.id)?.name ?? s.id;
        if (s.kind === 'wait') return { stepId: s.id, kind: 'wait', name, durationSec: s.durationSec, targets: 0, where: null };
        const selected = targets.find((t) => t.targetId === s.targetId)?.selected ?? [];
        const units = unitPlan(def, s.targetId, selected);
        localUnits += units.filter((u) => !u.locationId).length;
        const where = new Set(units.map((u) => (u.locationId ? 'runner' : 'server')));
        return {
          stepId: s.id,
          kind: 'fault',
          name,
          fault: s.fault,
          risk: faultSpec(s.fault)?.risk,
          targetId: s.targetId,
          durationSec: s.durationSec,
          targets: selected.length,
          where: where.size === 0 ? null : where.size > 1 ? 'mixed' : (([...where][0] as 'server' | 'runner') ?? null),
        };
      }),
    };
    if (localUnits > LOCAL_CONCURRENCY.chaos) {
      warnings.push(`Stage ${index + 1} starts ${localUnits} faults from Opsvorn, but only ${LOCAL_CONCURRENCY.chaos} run at once; the rest start late`);
    }
    offset += durationSec;
    return out;
  });
  const env = exp.environment as ChaosEnvironment;
  const w = def.blastRadius.window;
  return {
    ok: problems.length === 0,
    problems,
    warnings,
    targets,
    checks,
    detections: def.detections.map((d) => newDetection(d, names)),
    stages,
    plannedSec: plannedSeconds(def),
    killSwitch: kill,
    approval: { required: policy.approvalEnvironments.includes(env), approved: exp.approvedVersion === exp.version, version: exp.version, approvedVersion: exp.approvedVersion },
    window: { open: windowOpen(w, now), description: w ? describeWindow(w) : null },
  };
}

// ---------------------------------------------------------------- starting runs

export interface StartOptions {
  trigger: RunTrigger;
  user?: Actor | null;
  gamedayId?: string | null;
}

/**
 * Starts a run. Manual and game-day runs throw the first pre-flight problem (with all of them in the
 * message); scheduled runs record a skipped run instead, or return null when the experiment is
 * already running or the kill switch is engaged.
 */
export async function startRun(ctx: Ctx, experimentId: string, opts: StartOptions): Promise<RunRow | null> {
  return ctx.mutex.run(`chaos:experiment:${experimentId}`, async () => {
    const reg = registry(ctx);
    if (reg.closing) throw new HttpError(503, 'The server is shutting down');
    const [exp] = await ctx.db.select().from(chaosExperiments).where(eq(chaosExperiments.id, experimentId));
    if (!exp) throw notFound('Experiment');
    await recoverStaleRuns(ctx, { experimentId });
    const def = definitionOf(exp);
    const problems = await preflightProblems(ctx, exp);
    if (problems.length) {
      if (opts.trigger !== 'schedule') throw new HttpError(problems[0]!.status, problems.map((p) => p.message).join('; '));
      if (problems.some((p) => p.code === 'running' || p.code === 'kill_switch')) return null;
      return recordSkippedRun(ctx, exp, def, problems, opts);
    }
    const names = await loadCheckNames(ctx, def);
    const now = new Date();
    const [row] = await ctx.db
      .insert(chaosRuns)
      .values({
        experimentId: exp.id,
        experimentVersion: exp.version,
        name: exp.name,
        serviceId: exp.serviceId,
        environment: exp.environment,
        trigger: opts.trigger,
        gamedayId: opts.gamedayId ?? null,
        triggeredBy: opts.user?.id ?? null,
        status: 'running',
        phase: 'precheck',
        plan: { definition: def, targets: [] },
        phases: initialPhases(),
        steps: initialSteps(def),
        checks: def.checks.map((c) => initialCheck(c, names)),
        samples: [],
        detections: def.detections.map((d) => newDetection(d, names)),
        findings: [],
        events: [{ t: now.toISOString(), level: 'info', message: `Run started (${opts.trigger}${opts.user ? ` by ${opts.user.name}` : ''}, version ${exp.version})` }],
        journal: [],
        startedAt: now,
        heartbeatAt: now,
      })
      .returning();
    await ctx.db.update(chaosExperiments).set({ lastRunId: row!.id, lastRunAt: now, lastStatus: 'running', lastVerdict: null }).where(eq(chaosExperiments.id, exp.id));
    const driver = new RunDriver(ctx, row!, exp, def, names, opts.user ?? null);
    reg.drivers.set(row!.id, driver);
    void driver.run();
    return row!;
  });
}

async function recordSkippedRun(ctx: Ctx, exp: ExperimentRow, def: ChaosDefinition, problems: PreflightProblem[], opts: StartOptions): Promise<RunRow> {
  const now = new Date();
  const iso = now.toISOString();
  const reason = problems.map((p) => p.message).join('; ');
  const names = await loadCheckNames(ctx, def);
  const [row] = await ctx.db
    .insert(chaosRuns)
    .values({
      experimentId: exp.id,
      experimentVersion: exp.version,
      name: exp.name,
      serviceId: exp.serviceId,
      environment: exp.environment,
      trigger: opts.trigger,
      gamedayId: opts.gamedayId ?? null,
      triggeredBy: opts.user?.id ?? null,
      status: 'halted',
      phase: 'precheck',
      verdict: 'inconclusive',
      haltReason: `Skipped: ${reason}`.slice(0, 1000),
      haltedBy: 'precheck',
      plan: { definition: def, targets: [] },
      phases: RUN_PHASES.map((phase) =>
        phase === 'precheck' ? { phase, status: 'failed', startedAt: iso, endedAt: iso, message: reason } : { phase, status: 'skipped', startedAt: null, endedAt: null },
      ),
      steps: initialSteps(def).map((s) => ({ ...s, status: 'skipped' as const })),
      checks: def.checks.map((c) => initialCheck(c, names)),
      detections: def.detections.map((d) => newDetection(d, names)),
      events: [{ t: iso, level: 'warn', message: `Scheduled run skipped: ${reason}` }],
      startedAt: now,
      endedAt: now,
      heartbeatAt: now,
    })
    .returning();
  await ctx.db.update(chaosExperiments).set({ lastRunId: row!.id, lastRunAt: now, lastStatus: 'halted', lastVerdict: 'inconclusive' }).where(eq(chaosExperiments.id, exp.id));
  return row!;
}

// ---------------------------------------------------------------- the driver

interface TaskRef {
  key: string;
  stepId: string;
  index: number;
  target: ResolvedTarget;
  local: boolean;
  /** Private location the task runs on (null = this server). */
  locationId: string | null;
  taskId: string | null;
  state: 'queued' | StepTaskState;
  injected: boolean;
  outcome: TaskOutcome | null;
  result: ChaosTaskResult | null;
  stats: Record<string, unknown> | null;
  error: string | null;
  /** A finding was already recorded for this task. */
  flagged: boolean;
  done: { promise: Promise<void>; resolve: () => void };
}

interface HaltInfo {
  source: HaltSource;
  reason: string;
  by: string | null;
  at: number;
}

class RunDriver {
  readonly abort = new AbortController();
  readonly shutdownAbort = new AbortController();
  readonly tasks = new Map<string, TaskRef>();
  readonly finished = deferred();
  haltInfo: HaltInfo | null = null;
  shuttingDown = false;
  /** Set (inside the run's mutex) right before the final write; later updates go to the database. */
  closed = false;
  private stopped = false;
  /** The database row stopped being live under us (recovered elsewhere or deleted). */
  private orphaned = false;
  private observeCompleted = false;
  private readonly breached = new Set<string>();
  private readonly incidentSeen = new Set<string>();
  private readonly deadline: number;
  private readonly watchedMonitors: Set<string>;
  private serviceName: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private guardTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private pokeTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private flushQueued = false;
  private evaluating: Promise<void> | null = null;
  private evalAgain = false;

  constructor(
    readonly ctx: Ctx,
    public row: RunRow,
    private readonly exp: ExperimentRow,
    private readonly def: ChaosDefinition,
    private readonly names: CheckNames,
    private readonly user: Actor | null,
  ) {
    this.deadline = Date.now() + (plannedSeconds(def) * 1.2 + 300) * 1000;
    this.watchedMonitors = new Set([
      ...def.checks.flatMap((c) => (c.kind === 'monitor' ? [c.monitorId] : [])),
      ...def.detections.flatMap((d) => (d.kind === 'monitor' ? [d.monitorId] : [])),
    ]);
  }

  get halted(): boolean {
    return this.haltInfo !== null;
  }

  // ---------------------------------------------------------------- persistence

  markDirty(): void {
    if (this.closed || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, CHAOS_TIMING.saveDebounceMs);
    this.saveTimer.unref?.();
  }

  /** At most one write in flight plus one queued; the queued write reads the state when it starts. */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.flushQueued) return this.flushing;
    this.flushQueued = true;
    this.flushing = this.flushing
      .then(async () => {
        this.flushQueued = false;
        await this.ctx.mutex.run(`chaos:run:${this.row.id}`, async () => {
          if (!this.closed) await this.writeNow();
        });
      })
      .catch((err) => this.ctx.log.warn(`chaos: could not save run ${this.row.id}: ${errorMessage(err)}`));
    return this.flushing;
  }

  private async writeNow(): Promise<void> {
    if (this.orphaned) return;
    const r = this.row;
    r.heartbeatAt = new Date();
    const updated = await this.ctx.db
      .update(chaosRuns)
      .set({
        status: r.status,
        phase: r.phase,
        verdict: r.verdict,
        haltReason: r.haltReason,
        haltedBy: r.haltedBy,
        plan: r.plan,
        phases: r.phases,
        steps: r.steps,
        checks: r.checks,
        samples: r.samples,
        detections: r.detections,
        findings: r.findings,
        events: r.events,
        journal: r.journal,
        faultStartedAt: r.faultStartedAt,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        heartbeatAt: r.heartbeatAt,
      })
      .where(and(eq(chaosRuns.id, r.id), inArray(chaosRuns.status, [...LIVE_RUN_STATUSES])))
      .returning({ id: chaosRuns.id });
    if (!updated.length) {
      this.orphaned = true;
      this.ctx.log.warn(`chaos: run ${r.id} was taken over or deleted; stopping it here`);
      if (!this.halted) this.halt('error', 'The run record was taken over by recovery or deleted', null);
    }
  }

  /** Final write and unregister, inside the run's mutex so late updates land in the database after it. */
  private async close(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.flushing;
    await this.ctx.mutex.run(`chaos:run:${this.row.id}`, async () => {
      this.closed = true;
      try {
        await this.writeNow();
      } finally {
        if (registry(this.ctx).drivers.get(this.row.id) === this) registry(this.ctx).drivers.delete(this.row.id);
      }
    });
  }

  // ---------------------------------------------------------------- records

  event(level: RunEvent['level'], message: string, stepId?: string): void {
    this.row.events.push({ t: new Date().toISOString(), level, message: message.slice(0, 1000), ...(stepId ? { stepId } : {}) });
    if (this.row.events.length > MAX_EVENTS) this.row.events = capEvents(this.row.events);
    this.markDirty();
  }

  private finding(f: ChaosFinding): void {
    if (this.row.findings.length >= MAX_FINDINGS) return;
    this.row.findings.push({ ...f, title: f.title.slice(0, 300), detail: f.detail.slice(0, 1000) });
    this.markDirty();
  }

  private addSample(s: ChaosSample): void {
    const samples = this.row.samples;
    samples.push(s);
    if (samples.length > MAX_SAMPLES) {
      // Halve the resolution of the oldest samples, keeping the ones where a check failed.
      const old = samples.slice(0, 1000).filter((x, i) => i % 2 === 0 || Boolean(x.bad?.length));
      this.row.samples = [...old, ...samples.slice(1000)];
    }
  }

  private phase(name: ChaosPhase): PhaseState {
    let p = this.row.phases.find((x) => x.phase === name);
    if (!p) {
      p = { phase: name, status: 'pending', startedAt: null, endedAt: null };
      this.row.phases.push(p);
    }
    return p;
  }

  private beginPhase(name: ChaosPhase): void {
    const p = this.phase(name);
    p.status = 'running';
    p.startedAt = new Date().toISOString();
    this.row.phase = name;
    this.markDirty();
  }

  private endPhase(name: ChaosPhase, status: 'passed' | 'failed' | 'skipped', message?: string | null): void {
    const p = this.phase(name);
    p.status = status;
    if (status !== 'skipped' || p.startedAt) p.endedAt = new Date().toISOString();
    if (message) p.message = message.slice(0, 1000);
    if (status !== 'skipped') this.event(status === 'passed' ? 'info' : 'warn', `${PHASE_LABELS[name]} ${status}${message ? `: ${message}` : ''}`);
    this.markDirty();
  }

  private stepState(stepId: string): StepState | undefined {
    return this.row.steps.find((s) => s.stepId === stepId);
  }

  private anyInjected(): boolean {
    return Boolean(this.row.faultStartedAt) || [...this.tasks.values()].some((r) => r.injected);
  }

  private markFaultStarted(at?: string | null): void {
    if (this.row.faultStartedAt) return;
    const now = Date.now();
    const t = at ? Date.parse(at) : Number.NaN;
    this.row.faultStartedAt = new Date(Number.isFinite(t) && Math.abs(now - t) <= 60_000 ? Math.min(now, t) : now);
    if (this.def.detections.length) this.event('info', 'First fault is active; detection windows start now');
    this.markDirty();
  }

  // ---------------------------------------------------------------- halting

  /** Stops the run (the first halt wins): faults are cancelled and revert, then rollback runs. */
  halt(source: HaltSource, reason: string, by: string | null): boolean {
    if (this.haltInfo) return false;
    this.haltInfo = { source, reason, by, at: Date.now() };
    this.row.haltReason = reason.slice(0, 1000);
    this.row.haltedBy = source;
    this.event(source === 'manual' || source === 'shutdown' || source === 'precheck' ? 'warn' : 'error', `Halted: ${reason}`);
    this.abort.abort(new Error(reason));
    for (const ref of this.tasks.values()) if (!ref.outcome) cancelTaskByKey(this.ctx, 'chaos', ref.key, `The run was halted: ${reason}`);
    void this.flush();
    return true;
  }

  /** Server shutdown: halt, cut every wait short and let rollback undo what it can. */
  shutdown(): void {
    this.shuttingDown = true;
    this.shutdownAbort.abort(new Error('The server is shutting down'));
    this.halt('shutdown', 'The server is shutting down', null);
  }

  // ---------------------------------------------------------------- task updates

  taskStarted(key: string, taskId: string): void {
    const ref = this.tasks.get(key);
    if (!ref) return;
    ref.taskId = taskId;
    const step = this.stepState(ref.stepId);
    if (step) {
      if (!step.taskIds.includes(taskId)) step.taskIds.push(taskId);
      if (step.status === 'queued') step.status = 'running';
    }
    this.markDirty();
  }

  taskLog(key: string, lines: Array<{ level: RunEvent['level']; message: string }>): void {
    const ref = this.tasks.get(key);
    if (!ref) return;
    for (const line of lines.slice(-50)) this.event(line.level, `[${ref.target.label}] ${line.message}`, ref.stepId);
  }

  taskResult(key: string, outcome: TaskOutcome): void {
    const ref = this.tasks.get(key);
    if (!ref) return;
    if (ref.outcome) {
      this.event('info', `Late result from ${ref.target.label}: ${OUTCOME_TEXT[outcome.status]}`, ref.stepId);
      return;
    }
    this.settleRef(ref, outcome, parseResult(outcome.result));
  }

  private settleRef(ref: TaskRef, outcome: TaskOutcome, result: ChaosTaskResult | null): void {
    if (ref.outcome) return;
    ref.outcome = outcome;
    ref.result = result;
    ref.error = outcome.error ?? null;
    if (result) {
      if (Object.keys(result.stats).length) ref.stats = result.stats;
      if (result.injectedAt) {
        ref.injected = true;
        this.markFaultStarted(result.injectedAt);
      }
      if (result.revertedAt && ref.state !== 'revert_failed') ref.state = 'reverted';
    }
    const step = this.stepState(ref.stepId);
    if (step && ref.stats) step.stats = mergeStats([...this.tasks.values()].filter((r) => r.stepId === ref.stepId && r.stats).map((r) => r.stats!));
    const level: RunEvent['level'] = outcome.status === 'succeeded' ? 'info' : outcome.status === 'cancelled' && this.halted ? 'warn' : 'error';
    this.event(level, `Fault on ${ref.target.label} ${OUTCOME_TEXT[outcome.status]}${outcome.error ? `: ${outcome.error}` : ''}`, ref.stepId);
    ref.done.resolve();
    this.markDirty();
  }

  applyUpdate(key: string, u: ChaosTaskUpdate, location: string | null): void {
    const ref = this.tasks.get(key);
    if (!ref) return;
    const step = this.stepState(ref.stepId);
    if (u.t === 'journal') {
      const entry = cleanEntry(u.entry, ref.stepId, ref.index, location);
      if (!entry) return;
      this.row.journal = upsertJournal(this.row.journal, entry);
      this.markDirty();
      return;
    }
    if (u.t === 'stats') {
      ref.stats = u.stats;
      if (step) step.stats = mergeStats([...this.tasks.values()].filter((r) => r.stepId === ref.stepId && r.stats).map((r) => r.stats!));
      this.markDirty();
      return;
    }
    const prev = ref.state;
    if (prev === 'revert_failed' && u.state !== 'revert_failed') return;
    ref.state = u.state;
    if (u.state === 'active') {
      ref.injected = true;
      this.markFaultStarted(u.at);
    }
    const oneShot = Boolean(step?.fault && faultSpec(step.fault)?.oneShot);
    const text = (oneShot ? ONE_SHOT_TEXT : STATE_TEXT)[u.state];
    if (prev !== u.state && text) {
      const level: RunEvent['level'] = u.state === 'revert_failed' || u.state === 'failed' ? 'error' : 'info';
      this.event(level, `${ref.target.label}: ${text}${u.message ? ` (${u.message})` : ''}`, ref.stepId);
    }
    if (step && ['queued', 'running', 'reverting'].includes(step.status)) {
      if (u.state === 'injecting' || u.state === 'active') step.status = 'running';
      else if (u.state === 'reverting' && !oneShot) step.status = 'reverting';
    }
    if (step && u.state === 'reverted') step.revertedAt = u.at;
    this.markDirty();
  }

  // ---------------------------------------------------------------- evaluation

  private poke(ms = CHAOS_TIMING.pokeMs): void {
    if (this.stopped || this.pokeTimer) return;
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = null;
      void this.evaluate();
    }, ms);
    this.pokeTimer.unref?.();
  }

  /** Single-flight: a call while one runs makes it go around once more. */
  evaluate(): Promise<void> {
    if (this.evaluating) {
      this.evalAgain = true;
      return this.evaluating;
    }
    this.evaluating = (async () => {
      try {
        do {
          this.evalAgain = false;
          await this.evaluateOnce();
        } while (this.evalAgain && !this.stopped);
      } catch (err) {
        this.ctx.log.warn(`chaos: evaluating run ${this.row.id} failed: ${errorMessage(err)}`);
      } finally {
        this.evaluating = null;
      }
    })();
    return this.evaluating;
  }

  private async evaluateOnce(): Promise<void> {
    const now = new Date();
    const phase = this.row.phase as ChaosPhase;
    const guarding = phase === 'inject' || phase === 'observe';
    if (this.def.checks.length) {
      const readings = await Promise.all(this.def.checks.map((c) => readCheck(this.ctx, c, now.getTime())));
      const sample: ChaosSample = { t: now.getTime(), v: {} };
      const bad: string[] = [];
      this.def.checks.forEach((check, i) => {
        const state = this.row.checks.find((s) => s.checkId === check.id);
        if (!state) return;
        const breached = applyReading(state, check, readings[i]!, now);
        sample.v[check.id] = state.value;
        if (state.ok === false) bad.push(check.id);
        if (breached && guarding && !this.breached.has(check.id)) {
          this.breached.add(check.id);
          this.finding({ severity: 'critical', kind: 'guardrail_breach', title: `Guardrail breached: ${state.label}`, detail: state.message });
          if (this.def.stop.haltOnCheckFailure) this.halt('guardrail', `Guardrail breached: ${state.label} (${state.message})`, null);
          else this.event('error', `Guardrail breached (recorded only): ${state.label} (${state.message})`);
        }
      });
      if (bad.length) sample.bad = bad;
      this.addSample(sample);
    }
    if (guarding && this.def.stop.incidentSeverity && this.row.startedAt) {
      const found = await severeIncidents(this.ctx, this.row.startedAt, this.def.stop.incidentSeverity);
      for (const inc of found) {
        if (this.incidentSeen.has(inc.id)) continue;
        this.incidentSeen.add(inc.id);
        this.finding({ severity: 'critical', kind: 'incident', title: `Incident #${inc.number} (${inc.severity}) was declared during the run`, detail: inc.title });
        this.halt('incident', `Incident #${inc.number} (${inc.severity}) was declared: ${inc.title}`, null);
      }
    }
    if (!this.halted && (phase === 'precheck' || guarding)) {
      const kill = await getKillSwitch(this.ctx);
      if (kill.engaged) this.halt('kill_switch', `The kill switch is engaged${kill.reason ? `: ${kill.reason}` : ''}`, kill.byName);
      else {
        const req = await getSetting<HaltRequest | null>(this.ctx.db, haltKey(this.row.id), null);
        if (req) this.halt('manual', `Stopped by ${req.byName ?? 'someone'}${req.reason ? `: ${req.reason}` : ''}`, req.byName);
        else if (Date.now() > this.deadline) this.halt('deadline', 'The run went past its deadline', null);
      }
    }
    if (this.row.faultStartedAt && this.def.detections.length) await this.refreshDetections(false);
    this.markDirty();
  }

  private async refreshDetections(final: boolean): Promise<void> {
    const start = this.row.faultStartedAt;
    if (!start) return;
    const now = new Date();
    const next: DetectionResult[] = await Promise.all(
      this.def.detections.map(async (det) => {
        const current = this.row.detections.find((d) => d.detectionId === det.id) ?? newDetection(det, this.names);
        try {
          return await refreshDetection(this.ctx, det, current, start, now, final);
        } catch (err) {
          this.ctx.log.warn(`chaos: detection ${det.id} of run ${this.row.id}: ${errorMessage(err)}`);
          return current;
        }
      }),
    );
    for (const d of next) {
      const prev = this.row.detections.find((x) => x.detectionId === d.detectionId);
      if (prev?.status !== d.status) {
        if (d.status === 'fired') this.event('info', `Detected in ${fmtSec(d.ttdSec ?? 0)}: ${d.label}`);
        else if (d.status === 'late') this.event('warn', `Detected late (${fmtSec(d.ttdSec ?? 0)}): ${d.label}`);
        else if (d.status === 'missed') this.event('error', `Not detected: ${d.label}`);
      }
      if (d.pagedAt && !prev?.pagedAt) this.event('info', `Paged in ${fmtSec(d.ttpSec ?? 0)}: ${d.label}`);
    }
    this.row.detections = next;
  }

  // ---------------------------------------------------------------- phases

  async run(): Promise<void> {
    try {
      this.startTimers();
      if (this.row.serviceId) {
        const [svc] = await this.ctx.db.select({ name: services.name }).from(services).where(eq(services.id, this.row.serviceId));
        this.serviceName = svc?.name ?? null;
      }
      void this.announceStart();
      await this.safely('precheck', () => this.precheck());
      if (!this.halted) this.startGuard();
      await this.safely('inject', () => this.inject());
      await this.safely('observe', () => this.observe());
      await this.safely('rollback', () => this.rollback());
      await this.safely('postcheck', () => this.postcheck());
    } catch (err) {
      this.ctx.log.error(`chaos: run ${this.row.id} failed: ${errorMessage(err)}`);
      this.halt('error', errorMessage(err), null);
    } finally {
      try {
        await this.finalize();
      } catch (err) {
        this.ctx.log.error(`chaos: finishing run ${this.row.id} failed: ${errorMessage(err)}`);
      } finally {
        this.closed = true;
        if (registry(this.ctx).drivers.get(this.row.id) === this) registry(this.ctx).drivers.delete(this.row.id);
        this.finished.resolve();
      }
    }
  }

  private async safely(phase: ChaosPhase, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      const message = errorMessage(err);
      this.ctx.log.warn(`chaos: ${phase} of run ${this.row.id} failed: ${message}`);
      const p = this.phase(phase);
      p.status = 'failed';
      p.endedAt ??= new Date().toISOString();
      p.message = message.slice(0, 1000);
      this.event('error', `${PHASE_LABELS[phase]} failed: ${message}`);
      this.halt('error', `${PHASE_LABELS[phase]} failed: ${message}`, null);
    }
  }

  private startTimers(): void {
    this.heartbeatTimer = setInterval(() => void this.flush(), CHAOS_TIMING.heartbeatMs);
    this.heartbeatTimer.unref?.();
    this.unsubscribe = this.ctx.bus.subscribe((ev) => {
      if (this.stopped) return;
      if (this.row.phase !== 'inject' && this.row.phase !== 'observe') return;
      if (ev.type === 'monitor' ? this.watchedMonitors.has(ev.monitorId) : ev.type === 'alert' || ev.type === 'incident') this.poke();
    });
  }

  private startGuard(): void {
    if (this.guardTimer) return;
    this.guardTimer = setInterval(() => this.poke(0), Math.max(1, this.def.guardrailIntervalSec) * 1000);
    this.guardTimer.unref?.();
  }

  private stopGuard(): void {
    if (this.guardTimer) clearInterval(this.guardTimer);
    this.guardTimer = null;
  }

  private clearTimers(): void {
    this.stopGuard();
    for (const t of [this.heartbeatTimer, this.pokeTimer, this.saveTimer]) if (t) clearTimeout(t);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = this.pokeTimer = this.saveTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async precheck(): Promise<void> {
    this.beginPhase('precheck');
    const problems: string[] = [];
    const kill = await getKillSwitch(this.ctx);
    if (kill.engaged) problems.push(`The kill switch is engaged${kill.reason ? ` (${kill.reason})` : ''}`);
    const resolutions: TargetResolution[] = await resolveTargets(this.ctx, this.def, 'random');
    for (const r of resolutions) {
      if (r.error) problems.push(`Target "${r.name}": ${r.error}`);
      else if (!r.selected.length) problems.push(`Target "${r.name}" matches nothing`);
      for (const w of r.warnings) this.event('warn', `Target "${r.name}": ${w}`);
    }
    this.row.plan = { definition: this.def, targets: resolutions };
    for (const step of this.row.steps) {
      if (step.kind === 'fault') step.targets = resolutions.find((r) => r.targetId === step.targetId)?.selected ?? [];
    }
    const remote = this.row.steps.some((s) => s.targets.some((t) => t.locationId && t.locationId !== this.ctx.config.locationId));
    if (remote && !this.ctx.isLeader()) problems.push('Faults on private locations can only be started by the leader instance; start the run again');
    if (this.def.checks.length) {
      await this.evaluate();
      for (const c of this.row.checks) if (c.ok === false) problems.push(`Steady state not met before the experiment: ${c.label} (${c.message})`);
    }
    const detectionMonitors = this.def.detections.flatMap((d) => (d.kind === 'monitor' ? [d.monitorId] : []));
    if (detectionMonitors.length) {
      const rows = await this.ctx.db.select({ id: monitors.id, name: monitors.name, status: monitors.status }).from(monitors).where(inArray(monitors.id, detectionMonitors));
      for (const m of rows) if (m.status === 'down') this.event('warn', `Monitor "${m.name}" is already down, so its detection can't be measured`);
    }
    if (this.halted) {
      this.endPhase('precheck', 'failed', this.haltInfo!.reason);
      return;
    }
    if (problems.length) {
      const message = problems.join('; ');
      this.endPhase('precheck', 'failed', message);
      this.halt('precheck', message, null);
      return;
    }
    const count = this.row.steps.reduce((n, s) => n + s.targets.length, 0);
    this.endPhase('precheck', 'passed', `${count} target${count === 1 ? '' : 's'} selected${this.def.checks.length ? '; the steady state holds' : ''}`);
  }

  private async inject(): Promise<void> {
    if (this.halted) {
      for (const s of this.row.steps) if (s.status === 'pending') s.status = 'skipped';
      this.endPhase('inject', 'skipped');
      return;
    }
    this.beginPhase('inject');
    for (const stage of stagesOf(this.def.steps)) {
      if (this.halted) break;
      await Promise.all(stage.map((step) => this.runStep(step)));
    }
    for (const s of this.row.steps) if (s.status === 'pending') s.status = 'skipped';
    const failed = this.row.steps.filter((s) => s.status === 'failed');
    if (this.halted) this.endPhase('inject', 'failed', `Halted: ${this.haltInfo!.reason}`);
    else if (failed.length) this.endPhase('inject', 'failed', `${failed.length} step${failed.length === 1 ? '' : 's'} failed: ${failed.map((s) => s.name).join(', ')}`);
    else this.endPhase('inject', 'passed', 'Every fault ran as planned');
  }

  private async runStep(step: ChaosStep): Promise<void> {
    const state = this.stepState(step.id);
    if (!state || this.halted) return;
    state.startedAt = new Date().toISOString();
    if (step.kind === 'wait') {
      state.status = 'running';
      this.markDirty();
      await delay(step.durationSec * 1000, this.abort.signal);
      state.status = this.halted ? 'cancelled' : 'completed';
      state.endedAt = new Date().toISOString();
      this.markDirty();
      return;
    }
    const spec = faultSpec(step.fault);
    const units = await this.unitsFor(step, state);
    if (!units.length) {
      state.status = 'failed';
      state.error = 'Nothing to inject the fault into';
      state.endedAt = new Date().toISOString();
      this.event('error', `${state.name}: nothing to inject the fault into`, step.id);
      return;
    }
    state.status = 'queued';
    this.markDirty();
    const plannedEnd = Date.now() + step.durationSec * 1000;
    const refs = await Promise.all(units.map((u, i) => this.enqueueUnit(step, state, u, i)));
    await this.waitRefs(refs, step.durationSec * 1000);
    if (spec?.oneShot && !this.halted && plannedEnd > Date.now()) {
      // A kill or reboot acts once; the step lasts its duration so the effects can be watched.
      await delay(plannedEnd - Date.now(), this.abort.signal);
    }
    this.settleStep(state, refs);
  }

  private async unitsFor(step: Extract<ChaosStep, { kind: 'fault' }>, state: StepState): Promise<Unit[]> {
    const sel = this.def.targets.find((t) => t.id === step.targetId)?.selector;
    const planned = unitPlan(this.def, step.targetId, state.targets);
    if (!sel || !planned.length) return [];
    if (sel.kind === 'kubernetes') {
      return [{ ...planned[0]!, extra: { k8s: { clusterId: sel.clusterId, namespace: sel.namespace, selector: sel.selector, names: state.targets.map((t) => t.id) } } }];
    }
    if (sel.kind === 'aws') return [{ ...planned[0]!, extra: { aws: { accountId: sel.accountId, region: sel.region, instanceIds: state.targets.map((t) => t.id) } } }];
    if (sel.kind === 'aws_fis') return [{ ...planned[0]!, extra: { aws: { accountId: sel.accountId, region: sel.region, templateId: sel.templateId } } }];
    if (sel.kind === 'proxy') {
      const rows = await this.ctx.db.select().from(chaosProxyRoutes).where(inArray(chaosProxyRoutes.id, planned.map((u) => u.target.id)));
      return planned.flatMap((u) => {
        const row = rows.find((r) => r.id === u.target.id);
        if (!row) {
          this.event('warn', `Proxy route ${u.target.label} no longer exists`, step.id);
          return [];
        }
        return [{ ...u, extra: { route: routeSpec(row) } }];
      });
    }
    return planned.map((u) => ({ ...u, extra: {} }));
  }

  private bridge(): ServerBridge {
    const ctx = this.ctx;
    return {
      ctx,
      checkLease: (token) => checkLease(ctx, token, null),
      report: (taskKey, update) => applyAnywhere(ctx, this.row.id, taskKey, update, null),
      proxy: (routeId) => serverProxy(ctx, routeId),
      cluster: (clusterId) => clusterConfig(ctx, clusterId),
      awsAccount: (accountId) => awsAccount(ctx, accountId),
      terminateAllowed: async () => terminateAllowed(await getChaosPolicy(ctx)),
    };
  }

  private async enqueueUnit(step: Extract<ChaosStep, { kind: 'fault' }>, state: StepState, unit: Unit, index: number): Promise<TaskRef> {
    const key = `${this.row.id}:${step.id}:${index}`;
    const local = !unit.locationId || unit.locationId === this.ctx.config.locationId;
    const ref: TaskRef = {
      key,
      stepId: step.id,
      index,
      target: unit.target,
      local,
      locationId: local ? null : unit.locationId,
      taskId: null,
      state: 'queued',
      injected: false,
      outcome: null,
      result: null,
      stats: null,
      error: null,
      flagged: false,
      done: deferred(),
    };
    // Registered before the task exists: a local task starts (and reports) before enqueueTask returns.
    this.tasks.set(key, ref);
    const durationMs = step.durationSec * 1000;
    const exp = Math.ceil((Date.now() + durationMs + CHAOS_TIMING.taskGraceMs + CHAOS_TIMING.queueTimeoutMs + 60_000) / 1000);
    const lease = signToken({ k: 'chaos-lease', runId: this.row.id, stepId: step.id, key, loc: ref.locationId, exp }, this.ctx.secret);
    const payload: ChaosTaskPayload = {
      v: 1,
      runId: this.row.id,
      stepId: step.id,
      fault: step.fault,
      params: step.params,
      durationMs,
      target: { id: unit.target.id, label: unit.target.label },
      lease: { token: lease, renewMs: CHAOS_TIMING.leaseRenewMs, ttlMs: CHAOS_TIMING.leaseTtlMs },
      ...unit.extra,
    };
    if (local) setServerBridge(key, this.bridge());
    try {
      const task = await enqueueTask(this.ctx, {
        kind: 'chaos',
        key,
        name: `${this.row.name}: ${state.name} (${unit.target.label})`.slice(0, 200),
        locationId: ref.locationId,
        payload: payload as unknown as Record<string, unknown>,
        timeoutMs: durationMs + CHAOS_TIMING.taskGraceMs,
        queueTimeoutMs: CHAOS_TIMING.queueTimeoutMs,
      });
      ref.taskId ??= task.id;
      if (!state.taskIds.includes(task.id)) state.taskIds.push(task.id);
      this.event('info', `Queued ${faultSpec(step.fault)?.name ?? step.fault} on ${unit.target.label}${local ? '' : ' (runner)'}`, step.id);
    } catch (err) {
      clearServerBridge(key);
      this.settleRef(ref, { status: 'failed', error: `Could not queue the fault: ${errorMessage(err)}`, durationMs: 0 }, null);
    }
    return ref;
  }

  /** Waits for the step's tasks; gives up a while after a halt, or long after their deadline. */
  private async waitRefs(refs: TaskRef[], durationMs: number): Promise<void> {
    const backstop = Date.now() + durationMs + CHAOS_TIMING.taskGraceMs + CHAOS_TIMING.queueTimeoutMs + 90_000;
    let cancelledAt: number | null = null;
    while (refs.some((r) => !r.outcome)) {
      await Promise.race([Promise.all(refs.map((r) => r.done.promise)), sleep(CHAOS_TIMING.pollMs)]);
      if (refs.every((r) => r.outcome)) break;
      const now = Date.now();
      if (this.haltInfo && now - this.haltInfo.at > (this.shuttingDown ? 5000 : CHAOS_TIMING.rollbackWaitMs)) break;
      if (now > backstop) {
        if (cancelledAt === null) {
          cancelledAt = now;
          for (const r of refs) if (!r.outcome) cancelTaskByKey(this.ctx, 'chaos', r.key, 'The fault ran past its deadline');
          this.event('warn', 'A fault ran past its deadline and was cancelled', refs[0]?.stepId);
        } else if (now - cancelledAt > CHAOS_TIMING.rollbackWaitMs) break;
      }
    }
  }

  private settleStep(state: StepState, refs: TaskRef[]): void {
    for (const ref of refs) {
      if (ref.flagged) continue;
      if (ref.state === 'revert_failed') {
        ref.flagged = true;
        this.finding({ severity: 'critical', kind: 'fault_error', title: `Could not revert ${state.name} on ${ref.target.label}`, detail: ref.error ?? 'The revert failed' });
        this.halt('error', `Could not revert ${state.name} on ${ref.target.label}`, null);
      } else if (ref.outcome && ['failed', 'lost', 'timed_out'].includes(ref.outcome.status) && !this.halted) {
        ref.flagged = true;
        this.finding({ severity: 'warning', kind: 'fault_error', title: `${state.name} failed on ${ref.target.label}`, detail: ref.error ?? OUTCOME_TEXT[ref.outcome.status] });
      }
    }
    state.status = this.stepStatus(refs);
    if (!state.endedAt && !refs.some((r) => !r.outcome)) state.endedAt = new Date().toISOString();
    const reverted = refs.map((r) => r.result?.revertedAt).filter((x): x is string => Boolean(x)).sort();
    if (reverted.length) state.revertedAt = reverted[reverted.length - 1]!;
    const errors = [...new Set(refs.map((r) => r.error).filter((e): e is string => Boolean(e)))];
    if (errors.length) state.error = errors.join('; ').slice(0, 1000);
    this.markDirty();
  }

  private stepStatus(refs: TaskRef[]): StepState['status'] {
    if (!refs.length) return this.halted ? 'cancelled' : 'failed';
    if (refs.some((r) => !r.outcome)) return 'reverting';
    if (refs.some((r) => r.state === 'revert_failed' || (r.injected && r.state !== 'reverted'))) return 'failed';
    if (!refs.some((r) => r.injected)) return this.halted ? 'cancelled' : 'failed';
    if (refs.every((r) => r.outcome!.status === 'succeeded')) return 'completed';
    return this.halted ? 'reverted' : 'failed';
  }

  /** Recomputes the status of every fault step that ran (late reverts can change them). */
  private resettleSteps(): void {
    for (const state of this.row.steps) {
      if (state.kind !== 'fault' || ['pending', 'skipped'].includes(state.status)) continue;
      const refs = [...this.tasks.values()].filter((r) => r.stepId === state.stepId);
      if (refs.length) this.settleStep(state, refs);
    }
  }

  private async observe(): Promise<void> {
    if (this.halted || !this.anyInjected()) {
      this.endPhase('observe', 'skipped', this.halted ? 'The run was halted' : 'No fault was injected');
      return;
    }
    this.beginPhase('observe');
    const observeEnd = Date.now() + this.def.observeSec * 1000;
    const start = this.row.faultStartedAt?.getTime() ?? Date.now();
    const detectEnd = start + Math.max(0, ...this.def.detections.map((d) => d.withinSec)) * 1000;
    const end = Math.max(observeEnd, detectEnd);
    while (!this.halted && Date.now() < end) {
      if (Date.now() >= observeEnd && !this.row.detections.some(detectionOpen)) break;
      await delay(Math.min(CHAOS_TIMING.pollMs, end - Date.now()), this.abort.signal);
    }
    this.observeCompleted = !this.halted;
    await this.evaluate();
    if (this.halted) {
      this.endPhase('observe', 'failed', `Halted: ${this.haltInfo!.reason}`);
      return;
    }
    const fired = this.row.detections.filter((d) => d.status === 'fired' || d.status === 'late').length;
    this.endPhase('observe', 'passed', this.row.detections.length ? `${fired} of ${this.row.detections.length} expected detections fired` : undefined);
  }

  private async waitFor(cond: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await sleep(Math.min(CHAOS_TIMING.pollMs, end - Date.now()));
  }

  private async rollback(): Promise<void> {
    const refs = [...this.tasks.values()];
    if (!refs.length && !this.row.journal.length) {
      this.endPhase('rollback', 'skipped', 'Nothing to roll back');
      return;
    }
    this.beginPhase('rollback');
    const wait = this.shuttingDown ? 5000 : CHAOS_TIMING.rollbackWaitMs;
    for (const r of refs) if (!r.outcome) cancelTaskByKey(this.ctx, 'chaos', r.key, 'Rolling back');
    await this.waitFor(() => refs.every((r) => r.outcome), wait);
    // The task manager stops waiting for a cancelled handler after a grace period; it may still be reverting.
    const handlers = refs.filter((r) => r.local).flatMap((r) => localHandler(r.key) ?? []);
    if (handlers.length) await Promise.race([Promise.allSettled(handlers), sleep(wait)]);
    for (const r of refs) if (!r.outcome) this.settleRef(r, { status: 'lost', error: 'No result from the fault before the rollback ended', durationMs: 0 }, null);
    this.resettleSteps();
    let reverted = 0;
    const manual: string[] = [];
    for (const entry of this.row.journal.filter((e) => e.status === 'applied')) {
      const out = await revertJournalEntry(this.ctx, this.row.id, entry);
      this.row.journal = upsertJournal(this.row.journal, out);
      if (out.status === 'reverted') {
        reverted++;
        this.event('info', `Rolled back: ${entry.description}`, entry.stepId);
      } else if (out.status === 'revert_failed') {
        if (entry.location) {
          this.event('warn', `Not confirmed by the runner: ${entry.description} (${out.error ?? 'no reply'})`, entry.stepId);
          this.finding({
            severity: 'warning',
            kind: 'fault_error',
            title: `Runner revert not confirmed: ${entry.description}`,
            detail: `${out.error ?? ''} The fault's lease ends it within ${fmtSec(CHAOS_TIMING.leaseTtlMs / 1000)} if the runner is alive; check the host.`,
          });
        } else {
          manual.push(entry.description);
          this.event('error', `Manual cleanup needed: ${entry.description} (${out.error ?? 'revert failed'})`, entry.stepId);
          this.finding({ severity: 'critical', kind: 'fault_error', title: `Manual cleanup needed: ${entry.description}`, detail: out.error ?? 'The revert failed' });
        }
      }
    }
    this.markDirty();
    if (manual.length) this.endPhase('rollback', 'failed', `${manual.length} change${manual.length === 1 ? '' : 's'} need manual cleanup`);
    else this.endPhase('rollback', 'passed', reverted ? `Rolled back ${reverted} leftover change${reverted === 1 ? '' : 's'}` : this.def.steps.every((s) => s.kind !== 'fault' || faultSpec(s.fault)?.oneShot) ? 'Nothing to undo' : 'Every fault reverted');
  }

  private async postcheck(): Promise<void> {
    this.stopGuard();
    if (!this.def.checks.length || !this.anyInjected() || this.shuttingDown) {
      this.endPhase('postcheck', 'skipped', this.shuttingDown ? 'The server is shutting down' : !this.def.checks.length ? 'No steady-state checks' : 'No fault was injected');
      return;
    }
    this.beginPhase('postcheck');
    const quick = ['manual', 'kill_switch', 'deadline'].includes(this.haltInfo?.source ?? '');
    const haltedBefore = this.haltInfo;
    const end = Date.now() + (quick ? 0 : this.def.recoverySec * 1000);
    const failing = () => this.row.checks.filter((c) => c.ok === false);
    for (;;) {
      await this.evaluate();
      if (!failing().length || this.shuttingDown || this.haltInfo !== haltedBefore || Date.now() >= end) break;
      const next = Date.now() + Math.min(Math.max(1, this.def.guardrailIntervalSec) * 1000, end - Date.now());
      while (Date.now() < next && !this.shuttingDown && this.haltInfo === haltedBefore) {
        await delay(Math.min(CHAOS_TIMING.pollMs, next - Date.now()), this.shutdownAbort.signal);
      }
    }
    const still = failing();
    if (!still.length) {
      this.endPhase('postcheck', 'passed', 'The steady state recovered');
      return;
    }
    const cutShort = quick || this.haltInfo !== haltedBefore || this.shuttingDown;
    this.finding({
      severity: cutShort ? 'warning' : 'critical',
      kind: 'no_recovery',
      title: cutShort ? 'The steady state had not recovered when the run stopped' : `The steady state did not recover within ${fmtSec(this.def.recoverySec)}`,
      detail: still.map((c) => `${c.label}: ${c.message}`).join('; '),
    });
    this.endPhase('postcheck', 'failed', `${still.length} check${still.length === 1 ? '' : 's'} still failing`);
  }

  private async finalize(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    if (this.evaluating) await this.evaluating.catch(() => undefined);
    if (this.row.faultStartedAt && this.def.detections.length) await this.refreshDetections(this.observeCompleted).catch(() => undefined);
    for (const d of this.row.detections) {
      if (d.status === 'missed') {
        this.finding({ severity: 'critical', kind: 'detection_gap', title: `Not detected: ${d.label}`, detail: `Nothing fired within ${fmtSec(d.withinSec)} of the first fault.` });
      } else if (d.status === 'late') {
        this.finding({ severity: 'warning', kind: 'slow_detection', title: `Detected late: ${d.label}`, detail: `Detected after ${fmtSec(d.ttdSec ?? 0)}; expected within ${fmtSec(d.withinSec)}.` });
      }
      if ((d.status === 'fired' || d.status === 'late') && d.requirePage && !d.pagedAt) {
        this.finding({
          severity: 'critical',
          kind: 'paging_gap',
          title: `Nobody was paged: ${d.label}`,
          detail: d.alertId ? `Alert #${d.alertId} opened but no page was sent to a person.` : 'The monitor went down but no alert paged anyone.',
        });
      }
    }
    const source = this.haltInfo?.source ?? null;
    const failedFinding = this.row.findings.some(
      (f) => f.kind === 'guardrail_breach' || f.kind === 'detection_gap' || f.kind === 'paging_gap' || (f.kind === 'no_recovery' && f.severity === 'critical'),
    );
    let verdict: ChaosVerdict;
    if (!this.anyInjected()) verdict = 'inconclusive';
    else if (source === 'guardrail' || source === 'incident' || failedFinding) verdict = 'failed';
    else if (source) verdict = 'inconclusive';
    else verdict = 'held';
    const status: ChaosRunStatus = !source ? 'completed' : source === 'manual' ? 'cancelled' : source === 'error' ? 'failed' : 'halted';
    const nowIso = new Date().toISOString();
    for (const p of this.row.phases) {
      if (p.status === 'running') {
        p.status = 'failed';
        p.endedAt = nowIso;
        p.message ??= this.haltInfo?.reason ?? 'Did not finish';
      } else if (p.status === 'pending') p.status = 'skipped';
    }
    for (const s of this.row.steps) {
      if (s.status === 'pending') s.status = 'skipped';
      else if (['queued', 'running', 'reverting'].includes(s.status)) {
        s.status = 'failed';
        s.endedAt ??= nowIso;
      }
    }
    this.row.verdict = verdict;
    this.row.status = status;
    this.row.endedAt = new Date();
    this.event(verdict === 'held' ? 'info' : 'warn', `Run ${status}; verdict: ${verdict}`);
    await this.close();
    if (this.orphaned) return;
    await this.ctx.db
      .update(chaosExperiments)
      .set({ lastStatus: status, lastVerdict: verdict })
      .where(and(eq(chaosExperiments.id, this.row.experimentId), eq(chaosExperiments.lastRunId, this.row.id)));
    await this.ctx.db.delete(settings).where(eq(settings.key, haltKey(this.row.id)));
    void this.announceEnd(verdict, status);
    emitFinished(this.ctx, this.row);
  }

  // ---------------------------------------------------------------- notices and change events

  /** service and env of change events: the experiment's `service:` and `env:` tags (unified service tagging), else its service and environment. */
  private eventScope(): { service: string | null; env: string } {
    const tag = (key: string) => this.exp.tags.find((t) => t.startsWith(`${key}:`))?.slice(key.length + 1).trim() || null;
    return { service: tag('service') ?? this.serviceName?.toLowerCase() ?? null, env: tag('env') ?? this.row.environment };
  }

  private faultSummary(): string {
    const faults = [...new Set(this.def.steps.flatMap((s) => (s.kind === 'fault' ? [faultSpec(s.fault)?.name ?? s.fault] : [])))];
    return faults.join(', ') || 'no faults';
  }

  private async announceStart(): Promise<void> {
    const url = `/chaos/runs/${this.row.id}`;
    const text = `Injecting ${this.faultSummary()} in ${this.row.environment}. Halt it from Opsvorn or engage the chaos kill switch.`;
    const title = `Chaos experiment started: ${this.row.name}`;
    try {
      if (this.exp.channelIds.length) {
        await notifyChannels(
          this.ctx,
          this.exp.channelIds,
          noticeMessage(this.ctx, {
            title,
            text,
            url,
            state: 'degraded',
            severity: 'warning',
            dedupKey: `chaos:run:${this.row.id}`,
            fields: [
              { name: 'Environment', value: this.row.environment },
              { name: 'Planned', value: fmtSec(plannedSeconds(this.def)) },
              ...(this.user ? [{ name: 'Started by', value: this.user.name }] : []),
            ],
            data: { runId: this.row.id, experimentId: this.row.experimentId },
          }),
        );
      }
      await recordChangeEvents(this.ctx, [
        {
          timestamp: Date.now(),
          kind: 'custom',
          title,
          text,
          ...this.eventScope(),
          tags: { chaos: 'true', experiment: this.row.experimentId, run: this.row.id },
          source: 'chaos',
          alertType: 'warning',
          dedupKey: `chaos:${this.row.id}:start`,
          url: `${this.ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
          author: this.user?.name ?? null,
        },
      ]);
    } catch (err) {
      this.ctx.log.warn(`chaos: start notice for run ${this.row.id} failed: ${errorMessage(err)}`);
    }
  }

  private async announceEnd(verdict: ChaosVerdict, status: ChaosRunStatus): Promise<void> {
    const url = `/chaos/runs/${this.row.id}`;
    const meta: Record<ChaosVerdict, { state: MessageState; severity: Severity; alertType: 'success' | 'error' | 'warning'; word: string }> = {
      held: { state: 'up', severity: 'info', alertType: 'success', word: 'held' },
      failed: { state: 'down', severity: 'high', alertType: 'error', word: 'failed' },
      inconclusive: { state: 'degraded', severity: 'warning', alertType: 'warning', word: status === 'completed' ? 'was inconclusive' : status },
    };
    const m = meta[verdict];
    const title = `Chaos experiment ${m.word}: ${this.row.name}`;
    const lines = [
      ...(this.row.haltReason ? [`Halted: ${this.row.haltReason}`] : []),
      ...this.row.findings.filter((f) => f.severity !== 'info').slice(0, 5).map((f) => `${f.severity === 'critical' ? '✗' : '!'} ${f.title}`),
    ];
    const text = lines.join('\n') || 'The steady state held and every expected detection fired.';
    try {
      if (this.exp.channelIds.length) {
        await notifyChannels(
          this.ctx,
          this.exp.channelIds,
          noticeMessage(this.ctx, {
            title,
            text,
            url,
            state: m.state,
            severity: m.severity,
            dedupKey: `chaos:run:${this.row.id}`,
            fields: [
              { name: 'Verdict', value: verdict },
              { name: 'Environment', value: this.row.environment },
            ],
            data: { runId: this.row.id, experimentId: this.row.experimentId, verdict, status },
          }),
        );
      }
      await recordChangeEvents(this.ctx, [
        {
          timestamp: Date.now(),
          kind: 'custom',
          title,
          text,
          ...this.eventScope(),
          tags: { chaos: 'true', experiment: this.row.experimentId, run: this.row.id },
          source: 'chaos',
          alertType: m.alertType,
          dedupKey: `chaos:${this.row.id}:end`,
          url: `${this.ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
          author: this.user?.name ?? null,
        },
      ]);
    } catch (err) {
      this.ctx.log.warn(`chaos: end notice for run ${this.row.id} failed: ${errorMessage(err)}`);
    }
  }
}

// ---------------------------------------------------------------- halting, recovery and shutdown

/**
 * Stops a run. 'halted': this instance drives it; 'requested': another instance does and stops it on
 * its next guardrail tick; 'recovered': nobody drives it any more, so it was rolled back here.
 */
export async function haltRun(ctx: Ctx, runId: string, actor: Actor, reason = ''): Promise<'halted' | 'requested' | 'recovered' | 'finished'> {
  const why = reason.trim().slice(0, 500);
  const text = `Stopped by ${actor.name}${why ? `: ${why}` : ''}`;
  const d = registry(ctx).drivers.get(runId);
  if (d && !d.closed) {
    d.halt('manual', text, actor.name);
    return 'halted';
  }
  const [row] = await ctx.db.select({ status: chaosRuns.status, heartbeatAt: chaosRuns.heartbeatAt, createdAt: chaosRuns.createdAt }).from(chaosRuns).where(eq(chaosRuns.id, runId));
  if (!row) throw notFound('Run');
  if (!isLive(row.status)) return 'finished';
  if (Date.now() - (row.heartbeatAt ?? row.createdAt).getTime() < CHAOS_TIMING.staleRunMs) {
    await setSetting(ctx.db, haltKey(runId), { reason: why, by: actor.id, byName: actor.name, at: new Date().toISOString() } satisfies HaltRequest);
    return 'requested';
  }
  return (await recoverRun(ctx, runId, text, { force: true })) ? 'recovered' : 'finished';
}

/**
 * Finishes live runs nobody drives any more (their process died): replays the journal, closes the
 * record and cancels this instance's tasks for them. `all` takes every live run not driven here
 * (single-process databases at boot); `experimentId` limits it to one experiment.
 */
export async function recoverStaleRuns(ctx: Ctx, opts: { all?: boolean; experimentId?: string } = {}): Promise<number> {
  const rows = await ctx.db
    .select({ id: chaosRuns.id, heartbeatAt: chaosRuns.heartbeatAt, createdAt: chaosRuns.createdAt })
    .from(chaosRuns)
    .where(and(inArray(chaosRuns.status, [...LIVE_RUN_STATUSES]), ...(opts.experimentId ? [eq(chaosRuns.experimentId, opts.experimentId)] : [])))
    .limit(50);
  const drivers = registry(ctx).drivers;
  const now = Date.now();
  let n = 0;
  for (const r of rows) {
    if (drivers.has(r.id)) continue;
    if (!opts.all && now - (r.heartbeatAt ?? r.createdAt).getTime() < CHAOS_TIMING.staleRunMs) continue;
    if (await recoverRun(ctx, r.id, 'The server driving the run stopped before it finished', { force: Boolean(opts.all) })) n++;
    if (n >= 20) break;
  }
  return n;
}

/** Claims a live run that has no driver (atomically, so only one instance recovers it) and rolls it back. */
export async function recoverRun(ctx: Ctx, runId: string, reason: string, opts: { force?: boolean } = {}): Promise<boolean> {
  return ctx.mutex.run(`chaos:run:${runId}`, async () => {
    if (registry(ctx).drivers.has(runId)) return false;
    const cutoff = new Date(Date.now() - CHAOS_TIMING.staleRunMs);
    const now = new Date();
    const [claimed] = await ctx.db
      .update(chaosRuns)
      .set({ status: 'failed', heartbeatAt: now })
      .where(and(eq(chaosRuns.id, runId), inArray(chaosRuns.status, [...LIVE_RUN_STATUSES]), ...(opts.force ? [] : [lt(chaosRuns.heartbeatAt, cutoff)])))
      .returning();
    if (!claimed) return false;
    let journal = claimed.journal;
    const findings: ChaosFinding[] = [...claimed.findings, { severity: 'warning', kind: 'fault_error', title: 'The run was interrupted', detail: reason }];
    const events: RunEvent[] = [...claimed.events, { t: now.toISOString(), level: 'error', message: `Recovered: ${reason}` }];
    for (const entry of journal.filter((e) => e.status === 'applied')) {
      const out = await revertJournalEntry(ctx, runId, entry);
      journal = upsertJournal(journal, out);
      if (out.status === 'reverted') events.push({ t: new Date().toISOString(), level: 'info', message: `Rolled back: ${entry.description}`, stepId: entry.stepId });
      else if (out.status === 'revert_failed') {
        findings.push({
          severity: entry.location ? 'warning' : 'critical',
          kind: 'fault_error',
          title: entry.location ? `Runner revert not confirmed: ${entry.description}` : `Manual cleanup needed: ${entry.description}`,
          detail: out.error ?? 'The revert failed',
        });
      }
    }
    const iso = new Date().toISOString();
    const phases = claimed.phases.map((p): PhaseState =>
      p.status === 'running' ? { ...p, status: 'failed', endedAt: iso, message: reason } : p.status === 'pending' ? { ...p, status: 'skipped' } : p,
    );
    const steps = claimed.steps.map((s): StepState =>
      s.status === 'pending' ? { ...s, status: 'skipped' } : ['queued', 'running', 'reverting'].includes(s.status) ? { ...s, status: 'failed', endedAt: s.endedAt ?? iso, error: s.error ?? 'Interrupted' } : s,
    );
    const verdict: ChaosVerdict = findings.some((f) => f.kind === 'guardrail_breach') ? 'failed' : 'inconclusive';
    const [final] = await ctx.db
      .update(chaosRuns)
      .set({
        verdict,
        haltReason: claimed.haltReason ?? reason,
        haltedBy: claimed.haltedBy ?? 'error',
        phases,
        steps,
        journal,
        findings: findings.slice(0, MAX_FINDINGS),
        events: capEvents(events),
        endedAt: new Date(),
      })
      .where(eq(chaosRuns.id, runId))
      .returning();
    await ctx.db
      .update(chaosExperiments)
      .set({ lastStatus: 'failed', lastVerdict: verdict })
      .where(and(eq(chaosExperiments.id, claimed.experimentId), eq(chaosExperiments.lastRunId, runId)));
    await ctx.db.delete(settings).where(eq(settings.key, haltKey(runId)));
    for (const t of liveTasks(ctx, { kind: 'chaos' })) if (t.task.key.startsWith(`${runId}:`)) cancelTaskByKey(ctx, 'chaos', t.task.key, reason);
    ctx.log.warn(`chaos: recovered run ${runId}: ${reason}`);
    if (final) emitFinished(ctx, final);
    return true;
  });
}

const shutdowns = new WeakMap<Ctx, Promise<void>>();

/** Halts every run this instance drives, waits (bounded) for faults to revert and closes the proxies. */
export function shutdownChaos(ctx: Ctx): Promise<void> {
  let p = shutdowns.get(ctx);
  if (!p) {
    p = (async () => {
      const reg = registry(ctx);
      reg.closing = true;
      const list = [...reg.drivers.values()];
      for (const d of list) d.shutdown();
      await waitLocalHandlers(ctx, 10_000);
      await Promise.race([Promise.allSettled(list.map((d) => d.finished.promise)), idle(15_000)]);
      await closeServerProxies(ctx).catch((err) => ctx.log.warn(`chaos: closing proxies failed: ${errorMessage(err)}`));
    })();
    shutdowns.set(ctx, p);
  }
  return p;
}

/** Lets runs start again after shutdownChaos (the engine was stopped and started on the same context). */
export function reopenChaos(ctx: Ctx): void {
  registry(ctx).closing = false;
  shutdowns.delete(ctx);
}

/** Waits for a run this instance drives to finish (tests and game days). */
export async function waitForRun(ctx: Ctx, runId: string, timeoutMs = 60_000): Promise<RunRow | null> {
  const d = registry(ctx).drivers.get(runId);
  if (d) await Promise.race([d.finished.promise, idle(timeoutMs)]);
  const [row] = await ctx.db.select().from(chaosRuns).where(eq(chaosRuns.id, runId));
  return row ?? null;
}
