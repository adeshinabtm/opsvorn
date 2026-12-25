/**
 * Runs a task's handler with its timeout, log limits and cancellation. Shared by the server (built-in
 * location) and the private location runner, whose download contains this file but not the task queue.
 */
import { errorMessage } from '../lib/util';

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
  /** Chromium path for browser work (OPSVORN_BROWSER_PATH), when configured. */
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
