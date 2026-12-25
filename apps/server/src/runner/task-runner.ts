/**
 * The runner's side of long-running tasks (runner/tasks.ts): runs the tasks a poll hands out, and
 * streams their progress, logs, heartbeats and results back to POST /api/v1/runner/task-events.
 */
import { errorMessage, sleep } from '../lib/util';
import { executeTask, type RunnerTask, type TaskEvent } from './execute';

/** Thrown by `send` when the server refused a batch for good (such as HTTP 400); the batch is dropped. */
export class TaskEventsRefused extends Error {}

export interface TaskRunnerOptions {
  /** How many tasks may run at once. */
  concurrency: number;
  browserPath?: string;
  /**
   * Posts a batch of events. Resolves with the server's reply: task ids it wants cancelled and ids it
   * no longer knows (those tasks are stopped). Throw to retry the batch later.
   */
  send(events: TaskEvent[]): Promise<{ cancel?: string[]; rejected?: string[] }>;
  log(message: string): void;
  heartbeatMs?: number;
  flushMs?: number;
}

const HEARTBEAT_MS = 20_000;
const FLUSH_MS = 1000;
const BATCH = 200;
/** Past this many unsent events (the server is unreachable), the oldest progress and log events go. */
const MAX_PENDING = 20_000;

interface Running {
  task: RunnerTask;
  abort: AbortController;
  heartbeat: NodeJS.Timeout;
}

export class TaskRunner {
  private readonly running = new Map<string, Running>();
  private pending: TaskEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private sending: Promise<void> | null = null;
  private stopping = false;
  private until = Infinity;
  private dropped = 0;

  constructor(private readonly opts: TaskRunnerOptions) {}

  /** How many more tasks this runner can take right now. */
  get free(): number {
    return this.stopping ? 0 : Math.max(0, this.opts.concurrency - this.running.size);
  }

  get active(): number {
    return this.running.size;
  }

  start(task: RunnerTask): void {
    if (this.stopping || this.running.has(task.id)) return;
    const abort = new AbortController();
    const heartbeat = setInterval(() => this.push({ taskId: task.id, type: 'heartbeat', at: Date.now() }), this.opts.heartbeatMs ?? HEARTBEAT_MS);
    this.running.set(task.id, { task, abort, heartbeat });
    this.opts.log(`${task.kind} task "${task.name}" started`);
    void executeTask(task, {
      where: 'runner',
      signal: abort.signal,
      browserPath: this.opts.browserPath,
      onProgress: (data) => this.push({ taskId: task.id, type: 'progress', at: Date.now(), data }),
      onLog: (line) => this.push({ taskId: task.id, type: 'log', at: line.at, level: line.level, message: line.message }),
    })
      .catch((err: unknown) => ({ status: 'failed' as const, result: undefined, error: errorMessage(err) }))
      .then((outcome) => {
      clearInterval(heartbeat);
      this.running.delete(task.id);
      this.opts.log(`${task.kind} task "${task.name}" ${outcome.status}${outcome.error ? `: ${outcome.error}` : ''}`);
      this.push({ taskId: task.id, type: 'result', at: Date.now(), status: outcome.status, result: outcome.result, error: outcome.error }, true);
    });
  }

  /** Aborts these tasks if they run here; their handlers see `io.signal` abort. */
  cancel(ids: string[], reason = 'Cancelled from Opsvorn'): void {
    for (const id of ids) this.running.get(id)?.abort.abort(new Error(reason));
  }

  /** Aborts every task, waits up to `waitMs` for them to stop, and delivers what it can. */
  async stop(waitMs = 30_000): Promise<void> {
    this.stopping = true;
    const deadline = Date.now() + waitMs;
    this.cancel([...this.running.keys()], 'The runner is shutting down');
    while (this.running.size && Date.now() < deadline) await sleep(100);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.until = deadline;
    await Promise.race([this.deliver(), sleep(Math.max(0, deadline - Date.now()))]);
  }

  private push(event: TaskEvent, urgent = false): void {
    if (this.pending.length >= MAX_PENDING) {
      const i = this.pending.findIndex((e) => e.type !== 'result');
      if (i >= 0) {
        this.pending.splice(i, 1);
        if (this.dropped++ % 1000 === 0) this.opts.log('the server is unreachable; dropping the oldest task progress and logs');
      }
    }
    this.pending.push(event);
    if (this.stopping) return;
    if (urgent || this.pending.length >= BATCH) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      void this.deliver();
    } else {
      this.timer ??= setTimeout(() => {
        this.timer = null;
        void this.deliver();
      }, this.opts.flushMs ?? FLUSH_MS);
    }
  }

  /** Sends pending events in order, one batch at a time, retrying with backoff (until `stop`'s deadline). */
  private deliver(): Promise<void> {
    this.sending ??= (async () => {
      let failures = 0;
      while (this.pending.length && Date.now() < this.until) {
        const batch = this.pending.slice(0, BATCH);
        try {
          const reply = await this.opts.send(batch);
          this.pending.splice(0, batch.length);
          failures = 0;
          if (reply.cancel?.length) this.cancel(reply.cancel);
          const unknown = (reply.rejected ?? []).filter((id) => this.running.has(id));
          if (unknown.length) this.cancel(unknown, 'The Opsvorn server no longer tracks this task');
        } catch (err) {
          if (err instanceof TaskEventsRefused) {
            this.opts.log(`the server refused ${batch.length} task event(s): ${err.message}`);
            this.pending.splice(0, batch.length);
            continue;
          }
          failures++;
          const delay = Math.min(30_000, 500 * 2 ** Math.min(failures, 6));
          if (failures === 1 || failures % 10 === 0) this.opts.log(`could not report task events (${errorMessage(err)}); retrying`);
          await sleep(Math.min(delay, Math.max(0, this.until - Date.now())));
        }
      }
    })().finally(() => {
      this.sending = null;
    });
    return this.sending;
  }
}
