/**
 * Long-running tasks (load tests, RPA bots, synthetic test suites, chaos experiments) that run either
 * inside this server process or on a private location's runner, with streamed progress, logs,
 * cancellation and a result.
 *
 *   registerTaskSink('loadtest', { onStart, onProgress, onLog, onResult }); // once, at module load
 *   const task = await enqueueTask(ctx, { kind: 'loadtest', key: run.id, name, locationId, payload, timeoutMs });
 *   cancelTask(ctx, task.id);
 *
 * The same handler (TASK_HANDLERS) runs in both places. Tasks live in memory on the leader, like the
 * check job queue: owners persist their own run records, and on startup should mark records that are
 * still "running" as failed, because a restart loses live tasks (their sinks get a `lost` outcome
 * when the server shuts down cleanly).
 */
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { locations } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, HttpError } from '../lib/util';

export const TASK_KINDS = ['loadtest', 'rpa', 'synthetics', 'chaos', 'mobiletest'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskLogLevel = 'info' | 'warn' | 'error';
/** `lost`: the runner went silent, nobody picked the task up in time, or the server shut down. */
export type TaskStatus = 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'lost';
export type RunnerTaskStatus = Exclude<TaskStatus, 'lost'>;

export interface RunnerTask {
  id: string;
  kind: TaskKind;
  /** Owner-defined identity, such as a load test run id. Only one live task per kind and key. */
  key: string;
  name: string;
  /** The built-in location (runs inside the server) or a private location id (runs on its runner). */
  locationId: string;
  payload: Record<string, unknown>;
  timeoutMs: number;
  enqueuedAt: number;
}

export interface TaskIO {
  /** Reports progress (any JSON value). Delivered in order, batched about once a second. */
  progress(data: unknown): void;
  log(message: string, level?: TaskLogLevel): void;
  /** Aborted (with an Error reason) when the task is cancelled or times out. Stop promptly. */
  signal: AbortSignal;
  /** Chromium path for browser work (VIGIL_BROWSER_PATH), when configured. */
  browserPath?: string;
  where: 'server' | 'runner';
}

/** Runs one task and resolves with its result (any JSON value). Throw to fail it. */
export type TaskHandler = (task: RunnerTask, io: TaskIO) => Promise<unknown>;

/** Lazily loaded so the server and runner only load the code for kinds they actually run. */
export const TASK_HANDLERS: Record<TaskKind, () => Promise<TaskHandler>> = {
  loadtest: async () => (await import('../loadtest/handler')).handleTask,
  rpa: async () => (await import('../rpa/handler')).handleTask,
  synthetics: async () => (await import('../telemetry/synthetics/handler')).handleTask,
  chaos: async () => (await import('../chaos/handler')).handleTask,
  mobiletest: async () => (await import('../mobiletest/handler')).handleTask,
};

export interface TaskOutcome {
  status: TaskStatus;
  /** What the handler returned; also kept for cancelled and timed-out tasks that returned partial results. */
  result?: unknown;
  error?: string;
  durationMs: number;
}

export interface TaskLogLine {
  at: number;
  level: TaskLogLevel;
  message: string;
}

/** Receives a task's lifecycle on the server. Calls for one task never overlap and arrive in order. */
export interface TaskSink {
  onStart?(ctx: Ctx, task: RunnerTask): Promise<void> | void;
  onProgress?(ctx: Ctx, task: RunnerTask, updates: unknown[]): Promise<void> | void;
  onLog?(ctx: Ctx, task: RunnerTask, lines: TaskLogLine[]): Promise<void> | void;
  onResult(ctx: Ctx, task: RunnerTask, outcome: TaskOutcome): Promise<void> | void;
}

export interface TaskSpec {
  kind: TaskKind;
  key: string;
  name: string;
  /** A private location id; null, omitted or the built-in location id runs the task inside this server. */
  locationId?: string | null;
  payload: Record<string, unknown>;
  timeoutMs: number;
  /** How long a task may wait for a runner to pick it up before it is `lost` (default 10 minutes). */
  queueTimeoutMs?: number;
}

/** The events a runner reports for its tasks (POST /api/v1/runner/task-events). */
export type TaskEvent =
  | { taskId: string; type: 'progress'; at: number; data: unknown }
  | { taskId: string; type: 'log'; at: number; level: TaskLogLevel; message: string }
  | { taskId: string; type: 'heartbeat'; at: number }
  | { taskId: string; type: 'result'; at: number; status: RunnerTaskStatus; result?: unknown; error?: string };

export const TASK_LIMITS = {
  minTimeoutMs: 1000,
  maxTimeoutMs: 24 * 3_600_000,
  maxPayloadBytes: 2 * 1024 * 1024,
  defaultQueueTimeoutMs: 10 * 60_000,
  /** A runner sends a heartbeat for each running task every 20s; silence this long means it is gone. */
  remoteSilenceMs: 90_000,
  /** How long a cancelled or timed-out handler gets to stop before its task is finished anyway. */
  stopGraceMs: 15_000,
  /** Extra time a runner gets past the task's timeout before the server gives up on it. */
  remoteTimeoutGraceMs: 60_000,
  maxLogLines: 5000,
  maxLogChars: 4000,
  flushMs: 1000,
  maxBuffered: 200,
};

/** How many tasks of each kind may run inside the server process at once; the rest wait in line. */
export const LOCAL_CONCURRENCY: Record<TaskKind, number> = { loadtest: 1, rpa: 2, synthetics: 4, chaos: 2, mobiletest: 2 };

const sinks = new Map<TaskKind, TaskSink>();

/** Registers where a kind's progress, logs and results go. Call once per kind at module load. */
export function registerTaskSink(kind: TaskKind, sink: TaskSink): void {
  sinks.set(kind, sink);
}

const TIMEOUT = new Error('The task timed out');

function stopStatus(signal: AbortSignal): 'cancelled' | 'timed_out' | null {
  if (!signal.aborted) return null;
  return signal.reason === TIMEOUT ? 'timed_out' : 'cancelled';
}

function stopMessage(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Cancelled');
}

export interface ExecuteOptions {
  where: 'server' | 'runner';
  /** Abort to cancel the task (use an Error reason; its message becomes the outcome's error). */
  signal: AbortSignal;
  browserPath?: string;
  onProgress(data: unknown): void;
  onLog(line: TaskLogLine): void;
}

/** Runs a task's handler with its timeout. Shared by the server (built-in location) and runners. */
export async function executeTask(task: RunnerTask, opts: ExecuteOptions): Promise<Omit<TaskOutcome, 'durationMs'> & { status: RunnerTaskStatus }> {
  const ac = new AbortController();
  const forward = () => ac.abort(opts.signal.reason ?? new Error('Cancelled'));
  if (opts.signal.aborted) forward();
  else opts.signal.addEventListener('abort', forward, { once: true });
  const timer = setTimeout(() => ac.abort(TIMEOUT), task.timeoutMs);
  let graceTimer: NodeJS.Timeout | undefined;
  const graceOver = new Promise<'grace'>((resolve) => {
    const start = () => {
      graceTimer = setTimeout(() => resolve('grace'), TASK_LIMITS.stopGraceMs);
    };
    if (ac.signal.aborted) start();
    else ac.signal.addEventListener('abort', start, { once: true });
  });
  let logLines = 0;
  const io: TaskIO = {
    progress: (data) => opts.onProgress(data),
    log: (message, level = 'info') => {
      logLines++;
      if (logLines > TASK_LIMITS.maxLogLines) {
        if (logLines === TASK_LIMITS.maxLogLines + 1) opts.onLog({ at: Date.now(), level: 'warn', message: `Log limit of ${TASK_LIMITS.maxLogLines} lines reached; further lines are dropped` });
        return;
      }
      opts.onLog({ at: Date.now(), level, message: String(message).slice(0, TASK_LIMITS.maxLogChars) });
    },
    signal: ac.signal,
    browserPath: opts.browserPath,
    where: opts.where,
  };
  try {
    let handler: TaskHandler;
    try {
      handler = await TASK_HANDLERS[task.kind]();
    } catch (err) {
      return { status: 'failed', error: `Could not load the ${task.kind} task handler: ${errorMessage(err)}` };
    }
    const run = Promise.resolve()
      .then(() => handler(task, io))
      .then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, err }),
      );
    const settled = await Promise.race([run, graceOver]);
    const stopped = stopStatus(ac.signal);
    if (settled === 'grace') return { status: stopped ?? 'cancelled', error: `${stopMessage(ac.signal)} (the task did not stop within ${TASK_LIMITS.stopGraceMs / 1000}s)` };
    if (settled.ok) return stopped ? { status: stopped, result: settled.value, error: stopMessage(ac.signal) } : { status: 'succeeded', result: settled.value };
    return { status: stopped ?? 'failed', error: stopped ? stopMessage(ac.signal) : errorMessage(settled.err) };
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
    opts.signal.removeEventListener('abort', forward);
  }
}

// ---------------------------------------------------------------------------------------- server side

interface Live {
  task: RunnerTask;
  local: boolean;
  state: 'queued' | 'running';
  startedAt: number | null;
  lastSeenAt: number;
  queueTimeoutMs: number;
  cancelReason: string | null;
  /** Whether a poll or event reply has told the runner about the cancel yet. */
  cancelSent: boolean;
  abort: AbortController | null;
  progress: unknown[];
  logs: TaskLogLine[];
  flushTimer: NodeJS.Timeout | null;
  chain: Promise<void>;
  finished: boolean;
  cancelTimer: NodeJS.Timeout | null;
}

export interface TaskInfo {
  task: RunnerTask;
  state: 'queued' | 'running';
  where: 'server' | 'runner';
  startedAt: number | null;
  cancelRequested: boolean;
}

class TaskManager {
  readonly live = new Map<string, Live>();
  readonly byKey = new Map<string, string>();
  readonly remoteQueues = new Map<string, string[]>();
  readonly wakers = new Map<string, Set<() => void>>();
  readonly localRunning = new Map<TaskKind, number>();
  localQueue: string[] = [];
  closed = false;

  constructor(readonly ctx: Ctx) {}

  sink(live: Live, call: (sink: TaskSink) => Promise<void> | void): void {
    const sink = sinks.get(live.task.kind);
    if (!sink) return;
    live.chain = live.chain
      .then(() => call(sink))
      .catch((err) => this.ctx.log.warn(`${live.task.kind} task ${live.task.id} sink failed: ${errorMessage(err)}`));
  }

  flush(live: Live): void {
    if (live.flushTimer) clearTimeout(live.flushTimer);
    live.flushTimer = null;
    const logs = live.logs.splice(0);
    const progress = live.progress.splice(0);
    if (logs.length) this.sink(live, (s) => s.onLog?.(this.ctx, live.task, logs));
    if (progress.length) this.sink(live, (s) => s.onProgress?.(this.ctx, live.task, progress));
  }

  buffer(live: Live, add: () => void): void {
    if (live.finished) return;
    add();
    if (live.progress.length + live.logs.length >= TASK_LIMITS.maxBuffered) this.flush(live);
    else live.flushTimer ??= setTimeout(() => this.flush(live), TASK_LIMITS.flushMs);
  }

  finish(live: Live, outcome: Omit<TaskOutcome, 'durationMs'>): Promise<void> {
    if (live.finished) return live.chain;
    this.flush(live);
    live.finished = true;
    if (live.cancelTimer) clearTimeout(live.cancelTimer);
    const { task } = live;
    this.live.delete(task.id);
    if (this.byKey.get(`${task.kind}:${task.key}`) === task.id) this.byKey.delete(`${task.kind}:${task.key}`);
    if (live.state === 'queued') {
      if (live.local) this.localQueue = this.localQueue.filter((id) => id !== task.id);
      else this.remoteQueues.set(task.locationId, (this.remoteQueues.get(task.locationId) ?? []).filter((id) => id !== task.id));
    } else if (live.local) {
      this.localRunning.set(task.kind, Math.max(0, (this.localRunning.get(task.kind) ?? 1) - 1));
    }
    const durationMs = live.startedAt ? Date.now() - live.startedAt : 0;
    this.sink(live, (s) => s.onResult(this.ctx, task, { ...outcome, durationMs }));
    if (live.local && !this.closed) this.pumpLocal();
    return live.chain;
  }

  pumpLocal(): void {
    for (const id of [...this.localQueue]) {
      const live = this.live.get(id);
      if (!live) continue;
      const running = this.localRunning.get(live.task.kind) ?? 0;
      if (running >= Math.max(1, LOCAL_CONCURRENCY[live.task.kind])) continue;
      this.localQueue = this.localQueue.filter((x) => x !== id);
      this.localRunning.set(live.task.kind, running + 1);
      this.startLocal(live);
    }
  }

  startLocal(live: Live): void {
    live.state = 'running';
    live.startedAt = Date.now();
    live.abort = new AbortController();
    this.sink(live, (s) => s.onStart?.(this.ctx, live.task));
    void executeTask(live.task, {
      where: 'server',
      signal: live.abort.signal,
      browserPath: process.env.VIGIL_BROWSER_PATH?.trim() || undefined,
      onProgress: (data) => this.buffer(live, () => live.progress.push(data)),
      onLog: (line) => this.buffer(live, () => live.logs.push(line)),
    }).then((outcome) => this.finish(live, outcome));
  }

  wake(locationId: string): void {
    for (const fn of this.wakers.get(locationId) ?? []) fn();
  }
}

const managers = new WeakMap<Ctx, TaskManager>();

function manager(ctx: Ctx): TaskManager {
  let m = managers.get(ctx);
  if (!m) {
    m = new TaskManager(ctx);
    managers.set(ctx, m);
  }
  return m;
}

/** Queues a task on a private location's runner, or runs it inside this server for the built-in location. */
export async function enqueueTask(ctx: Ctx, spec: TaskSpec): Promise<RunnerTask> {
  const m = manager(ctx);
  if (m.closed) throw badRequest('The server is shutting down');
  if (!TASK_KINDS.includes(spec.kind)) throw badRequest(`Unknown task kind "${spec.kind}"`);
  if (!spec.key || spec.key.length > 200) throw badRequest('A task key of 1 to 200 characters is required');
  if (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs < TASK_LIMITS.minTimeoutMs || spec.timeoutMs > TASK_LIMITS.maxTimeoutMs) {
    throw badRequest(`Task timeout must be between ${TASK_LIMITS.minTimeoutMs}ms and ${TASK_LIMITS.maxTimeoutMs / 3_600_000} hours`);
  }
  if (Buffer.byteLength(JSON.stringify(spec.payload ?? {})) > TASK_LIMITS.maxPayloadBytes) {
    throw badRequest(`Task payload is larger than ${TASK_LIMITS.maxPayloadBytes / 1024 / 1024} MB`);
  }
  let locationId = ctx.config.locationId;
  if (spec.locationId && spec.locationId !== ctx.config.locationId) {
    const [loc] = await ctx.db.select({ id: locations.id, kind: locations.kind }).from(locations).where(eq(locations.id, spec.locationId));
    if (!loc) throw badRequest(`Unknown location "${spec.locationId}"`);
    if (loc.kind !== 'builtin') locationId = loc.id;
  }
  const keyId = `${spec.kind}:${spec.key}`;
  if (m.closed) throw badRequest('The server is shutting down');
  if (m.byKey.has(keyId)) throw conflict(`A ${spec.kind} task for "${spec.key}" is already queued or running`);
  const local = locationId === ctx.config.locationId;
  // Runners poll the leader, so a task queued in another instance's memory would never be picked up.
  if (!local && !ctx.isLeader()) throw new HttpError(503, 'Only the leader instance can queue tasks for private locations; retry the request');
  const task: RunnerTask = {
    id: crypto.randomUUID(),
    kind: spec.kind,
    key: spec.key,
    name: spec.name.slice(0, 200),
    locationId,
    payload: spec.payload ?? {},
    timeoutMs: Math.round(spec.timeoutMs),
    enqueuedAt: Date.now(),
  };
  const live: Live = {
    task,
    local,
    state: 'queued',
    startedAt: null,
    lastSeenAt: task.enqueuedAt,
    queueTimeoutMs: spec.queueTimeoutMs ?? TASK_LIMITS.defaultQueueTimeoutMs,
    cancelReason: null,
    cancelSent: false,
    abort: null,
    progress: [],
    logs: [],
    flushTimer: null,
    chain: Promise.resolve(),
    finished: false,
    cancelTimer: null,
  };
  m.live.set(task.id, live);
  m.byKey.set(keyId, task.id);
  if (local) {
    m.localQueue.push(task.id);
    m.pumpLocal();
  } else {
    m.remoteQueues.set(locationId, [...(m.remoteQueues.get(locationId) ?? []), task.id]);
    m.wake(locationId);
  }
  return task;
}

/**
 * Cancels a queued or running task. Running handlers see `io.signal` abort; a runner learns about it
 * on its next poll or event report. Returns false when the task is not live (already finished).
 */
export function cancelTask(ctx: Ctx, taskId: string, reason = 'Cancelled'): boolean {
  const m = manager(ctx);
  const live = m.live.get(taskId);
  if (!live || live.finished) return false;
  if (live.state === 'queued') {
    void m.finish(live, { status: 'cancelled', error: reason });
    return true;
  }
  if (live.cancelReason) return true;
  live.cancelReason = reason;
  if (live.local) {
    live.abort?.abort(new Error(reason));
  } else {
    m.wake(live.task.locationId);
    live.cancelTimer = setTimeout(() => {
      void m.finish(live, { status: 'cancelled', error: `${reason} (the runner did not confirm in time)` });
    }, TASK_LIMITS.remoteTimeoutGraceMs);
  }
  return true;
}

/** Cancels the live task of a kind with this key, if any. */
export function cancelTaskByKey(ctx: Ctx, kind: TaskKind, key: string, reason?: string): boolean {
  const id = manager(ctx).byKey.get(`${kind}:${key}`);
  return id ? cancelTask(ctx, id, reason) : false;
}

const info = (live: Live): TaskInfo => ({
  task: live.task,
  state: live.state,
  where: live.local ? 'server' : 'runner',
  startedAt: live.startedAt,
  cancelRequested: Boolean(live.cancelReason),
});

export function getTask(ctx: Ctx, taskId: string): TaskInfo | null {
  const live = manager(ctx).live.get(taskId);
  return live ? info(live) : null;
}

export function liveTasks(ctx: Ctx, filter: { kind?: TaskKind; locationId?: string } = {}): TaskInfo[] {
  return [...manager(ctx).live.values()]
    .filter((l) => (!filter.kind || l.task.kind === filter.kind) && (!filter.locationId || l.task.locationId === filter.locationId))
    .map(info);
}

export function taskCounts(ctx: Ctx, locationId: string): { queued: number; running: number } {
  let queued = 0;
  let running = 0;
  for (const l of manager(ctx).live.values()) {
    if (l.task.locationId !== locationId) continue;
    if (l.state === 'queued') queued++;
    else running++;
  }
  return { queued, running };
}

// ------------------------------------------------------------------------------- runner protocol side

/** Leases up to `max` queued tasks to a runner at this location. */
export function takeRemoteTasks(ctx: Ctx, locationId: string, max: number): RunnerTask[] {
  const m = manager(ctx);
  const queue = m.remoteQueues.get(locationId) ?? [];
  const taken = queue.splice(0, Math.max(0, max));
  const now = Date.now();
  const tasks: RunnerTask[] = [];
  for (const id of taken) {
    const live = m.live.get(id);
    if (!live) continue;
    live.state = 'running';
    live.startedAt = now;
    live.lastSeenAt = now;
    m.sink(live, (s) => s.onStart?.(ctx, live.task));
    tasks.push(live.task);
  }
  return tasks;
}

/** Ids of this location's running tasks that were cancelled; runners abort them when they see this list. */
export function remoteCancels(ctx: Ctx, locationId: string): string[] {
  const ids: string[] = [];
  for (const l of manager(ctx).live.values()) {
    if (!l.local && l.state === 'running' && l.cancelReason && l.task.locationId === locationId) {
      l.cancelSent = true;
      ids.push(l.task.id);
    }
  }
  return ids;
}

/** Whether a poll from this location should return at once: tasks wait for it, or it has unseen cancels. */
export function hasTaskWork(ctx: Ctx, locationId: string, wantTasks: number): boolean {
  const m = manager(ctx);
  if (wantTasks > 0 && (m.remoteQueues.get(locationId)?.length ?? 0) > 0) return true;
  for (const l of m.live.values()) {
    if (!l.local && l.state === 'running' && l.cancelReason && !l.cancelSent && l.task.locationId === locationId) return true;
  }
  return false;
}

/** Calls `fn` when a task is queued for (or cancelled at) this location. Returns an unsubscribe function. */
export function onTaskActivity(ctx: Ctx, locationId: string, fn: () => void): () => void {
  const m = manager(ctx);
  const set = m.wakers.get(locationId) ?? new Set();
  set.add(fn);
  m.wakers.set(locationId, set);
  return () => {
    set.delete(fn);
    if (!set.size) m.wakers.delete(locationId);
  };
}

/** Applies events a runner reported. Events for tasks not running at this location are rejected. */
export async function applyTaskEvents(
  ctx: Ctx,
  locationId: string,
  events: TaskEvent[],
): Promise<{ accepted: number; rejected: string[]; cancel: string[] }> {
  const m = manager(ctx);
  let accepted = 0;
  const rejected = new Set<string>();
  const done: Promise<void>[] = [];
  for (const e of events) {
    const live = m.live.get(e.taskId);
    if (!live || live.local || live.finished || live.state !== 'running' || live.task.locationId !== locationId) {
      rejected.add(e.taskId);
      continue;
    }
    accepted++;
    live.lastSeenAt = Date.now();
    if (e.type === 'progress') m.buffer(live, () => live.progress.push(e.data));
    else if (e.type === 'log') m.buffer(live, () => live.logs.push({ at: e.at, level: e.level, message: e.message.slice(0, TASK_LIMITS.maxLogChars) }));
    else if (e.type === 'result') {
      const status: TaskStatus = live.cancelReason && e.status === 'failed' ? 'cancelled' : e.status;
      done.push(m.finish(live, { status, result: e.result, error: e.error }));
    }
  }
  await Promise.all(done);
  return { accepted, rejected: [...rejected], cancel: remoteCancels(ctx, locationId) };
}

/** Fails remote tasks nobody picked up in time, whose runner went silent, or that overran their timeout. */
export function expireTasks(ctx: Ctx, now = Date.now()): number {
  const m = manager(ctx);
  let expired = 0;
  for (const live of [...m.live.values()]) {
    if (live.local || live.finished) continue;
    const { task } = live;
    if (live.state === 'queued' && now - task.enqueuedAt > live.queueTimeoutMs) {
      const waited = live.queueTimeoutMs < 120_000 ? `${Math.round(live.queueTimeoutMs / 1000)}s` : `${Math.round(live.queueTimeoutMs / 60_000)} minutes`;
      void m.finish(live, { status: 'lost', error: `No runner at location "${task.locationId}" picked up the task within ${waited}` });
      expired++;
    } else if (live.state === 'running' && live.startedAt && now - live.startedAt > task.timeoutMs + TASK_LIMITS.remoteTimeoutGraceMs) {
      void m.finish(live, { status: 'timed_out', error: `The runner did not report a result within the ${Math.round(task.timeoutMs / 1000)}s timeout` });
      expired++;
    } else if (live.state === 'running' && now - live.lastSeenAt > TASK_LIMITS.remoteSilenceMs) {
      void m.finish(live, { status: 'lost', error: `Lost contact with the runner at location "${task.locationId}"` });
      expired++;
    }
  }
  return expired;
}

/** Stops everything on shutdown: aborts tasks running here and reports every live task as lost. */
export async function closeTasks(ctx: Ctx): Promise<void> {
  const m = managers.get(ctx);
  if (!m || m.closed) return;
  m.closed = true;
  const pending: Promise<void>[] = [];
  for (const live of [...m.live.values()]) {
    live.abort?.abort(new Error('The server shut down'));
    pending.push(m.finish(live, { status: 'lost', error: 'The server shut down while the task was queued or running' }));
  }
  for (const set of m.wakers.values()) for (const fn of set) fn();
  await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, 5000).unref())]);
}
