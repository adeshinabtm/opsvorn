import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { sleep } from '../src/lib/util';
import { TaskRunner } from '../src/runner/task-runner';
import {
  cancelTask,
  enqueueTask,
  expireTasks,
  getTask,
  registerTaskSink,
  TASK_HANDLERS,
  taskCounts,
  type RunnerTask,
  type TaskEvent,
  type TaskHandler,
  type TaskLogLine,
  type TaskOutcome,
} from '../src/runner/tasks';

type Json = Record<string, any>;
type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

let opsvorn: Opsvorn;
let cookie: string;
let token: string;

interface Seen {
  started: boolean;
  progress: unknown[];
  logs: TaskLogLine[];
  outcome?: TaskOutcome;
}
const seen = new Map<string, Seen>();
const record = (id: string) => {
  let s = seen.get(id);
  if (!s) seen.set(id, (s = { started: false, progress: [], logs: [] }));
  return s;
};

let handler: TaskHandler = async () => null;
const original = TASK_HANDLERS.loadtest;

/** Resolves when the handler sees its signal abort, with what it returns afterwards. */
const untilAborted =
  (returns: unknown = null): TaskHandler =>
  (_task, io) =>
    new Promise((resolve) => io.signal.addEventListener('abort', () => resolve(returns), { once: true }));

function call(method: string, url: string, opts: { body?: unknown; runner?: boolean } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: opts.runner ? { authorization: `Bearer ${token}` } : cookie ? { cookie } : {},
  });
}

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await sleep(10);
  }
}

const outcomeOf = (task: RunnerTask) => waitFor(() => seen.get(task.id)?.outcome);
const poll = async (body: Json) => (await call('POST', '/runner/poll', { runner: true, body: { waitMs: 0, ...body } })).json();
const report = async (events: Array<Partial<TaskEvent> & { taskId: string; type: string }>) =>
  (await call('POST', '/runner/task-events', { runner: true, body: { events: events.map((e) => ({ at: Date.now(), ...e })) } })).json();

beforeAll(async () => {
  TASK_HANDLERS.loadtest = async () => (task, io) => handler(task, io);
  registerTaskSink('loadtest', {
    onStart: (_ctx, task) => {
      record(task.id).started = true;
    },
    onProgress: (_ctx, task, updates) => {
      record(task.id).progress.push(...updates);
    },
    onLog: (_ctx, task, lines) => {
      record(task.id).logs.push(...lines);
    },
    onResult: (_ctx, task, outcome) => {
      record(task.id).outcome = outcome;
    },
  });
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const res = await call('POST', '/auth/setup', {
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
  });
  cookie = String(res.headers['set-cookie']).split(';')[0]!;
  token = (await call('POST', '/locations', { body: { id: 'lab', name: 'Lab' } })).json().token;
  // Runners talk to the leader; the test instance runs without the engine, so it is never elected.
  opsvorn.ctx.isLeader = () => true;
});

afterAll(async () => {
  TASK_HANDLERS.loadtest = original;
  await opsvorn?.close();
});

describe('tasks on the built-in location', () => {
  it('runs them inside the server and delivers progress, logs and the result in order', async () => {
    handler = async (_task, io) => {
      io.progress({ step: 1 });
      io.log('warming up');
      io.progress({ step: 2 });
      io.log('slow response', 'warn');
      expect(io.where).toBe('server');
      return { requests: 2 };
    };
    const task = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'local-1', name: 'Local', payload: { vus: 1 }, timeoutMs: 5000 });
    expect(task.locationId).toBe(opsvorn.ctx.config.locationId);
    const outcome = await outcomeOf(task);
    expect(outcome).toMatchObject({ status: 'succeeded', result: { requests: 2 } });
    const s = seen.get(task.id)!;
    expect(s.started).toBe(true);
    expect(s.progress).toEqual([{ step: 1 }, { step: 2 }]);
    expect(s.logs.map((l) => [l.level, l.message])).toEqual([
      ['info', 'warming up'],
      ['warn', 'slow response'],
    ]);
    expect(getTask(opsvorn.ctx, task.id)).toBeNull();
  });

  it('cancels and times out running tasks, keeping partial results', async () => {
    handler = untilAborted({ partial: true });
    const cancelled = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'cancel-me', name: 'Cancel', payload: {}, timeoutMs: 60_000 });
    await waitFor(() => seen.get(cancelled.id)?.started);
    expect(cancelTask(opsvorn.ctx, cancelled.id, 'Stopped by Olive')).toBe(true);
    expect(await outcomeOf(cancelled)).toMatchObject({ status: 'cancelled', error: 'Stopped by Olive', result: { partial: true } });
    expect(cancelTask(opsvorn.ctx, cancelled.id)).toBe(false);

    const slow = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'too-slow', name: 'Slow', payload: {}, timeoutMs: 1000 });
    expect(await outcomeOf(slow)).toMatchObject({ status: 'timed_out', error: 'The task timed out' });
  });

  it('runs one load test at a time and rejects duplicate keys and unknown locations', async () => {
    handler = untilAborted();
    const first = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'busy', name: 'First', payload: {}, timeoutMs: 60_000 });
    const second = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'waiting', name: 'Second', payload: {}, timeoutMs: 60_000 });
    expect(getTask(opsvorn.ctx, first.id)?.state).toBe('running');
    expect(getTask(opsvorn.ctx, second.id)?.state).toBe('queued');
    await expect(enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'busy', name: 'Again', payload: {}, timeoutMs: 60_000 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'x', name: 'X', locationId: 'mars', payload: {}, timeoutMs: 60_000 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'y', name: 'Y', payload: {}, timeoutMs: 10 })).rejects.toMatchObject({ statusCode: 400 });

    cancelTask(opsvorn.ctx, first.id);
    await outcomeOf(first);
    await waitFor(() => getTask(opsvorn.ctx, second.id)?.state === 'running');
    cancelTask(opsvorn.ctx, second.id);
    expect(await outcomeOf(second)).toMatchObject({ status: 'cancelled' });
  });
});

describe('tasks on private locations', () => {
  it('hands tasks only to runners that ask for them and applies their events', async () => {
    const task = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'remote-1', name: 'Remote', locationId: 'lab', payload: { vus: 5 }, timeoutMs: 60_000 });
    expect(taskCounts(opsvorn.ctx, 'lab')).toEqual({ queued: 1, running: 0 });
    const lab = (await call('GET', '/locations')).json().find((l: Json) => l.id === 'lab');
    expect(lab.tasks).toEqual({ queued: 1, running: 0 });

    const old = await poll({});
    expect(old.tasks).toBeUndefined();
    const busy = await poll({ tasks: 0 });
    expect(busy).toMatchObject({ tasks: [], cancel: [] });

    const leased = await poll({ tasks: 2 });
    expect(leased.tasks).toEqual([task]);
    expect(taskCounts(opsvorn.ctx, 'lab')).toEqual({ queued: 0, running: 1 });
    expect(seen.get(task.id)?.started).toBe(true);

    const reply = await report([
      { taskId: task.id, type: 'progress', data: { rps: 40 } },
      { taskId: task.id, type: 'log', message: 'ramping up' },
      { taskId: task.id, type: 'heartbeat' },
      { taskId: 'ghost', type: 'heartbeat' },
      { taskId: task.id, type: 'result', status: 'succeeded', result: { p95: 120 } },
    ]);
    expect(reply).toEqual({ accepted: 4, rejected: ['ghost'], cancel: [] });
    expect(await outcomeOf(task)).toMatchObject({ status: 'succeeded', result: { p95: 120 } });
    expect(seen.get(task.id)).toMatchObject({ progress: [{ rps: 40 }], logs: [{ level: 'info', message: 'ramping up' }] });
    expect(await report([{ taskId: task.id, type: 'heartbeat' }])).toMatchObject({ accepted: 0, rejected: [task.id] });

    const bad = await call('POST', '/runner/task-events', { runner: true, body: { events: [{ taskId: task.id, type: 'result', at: 1, status: 'exploded' }] } });
    expect(bad.statusCode).toBe(400);
  });

  it('wakes a waiting runner when a task is queued or cancelled', async () => {
    const started = Date.now();
    const waiting = poll({ tasks: 1, waitMs: 20_000 });
    await sleep(50);
    const task = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'remote-2', name: 'Wake', locationId: 'lab', payload: {}, timeoutMs: 60_000 });
    expect((await waiting).tasks).toEqual([task]);
    expect(Date.now() - started).toBeLessThan(5000);

    const busy = poll({ tasks: 0, waitMs: 20_000 });
    await sleep(50);
    cancelTask(opsvorn.ctx, task.id, 'Stopped by Olive');
    expect((await busy).cancel).toEqual([task.id]);
    // Delivered once: the next poll waits again instead of returning at once.
    const next = poll({ tasks: 0, waitMs: 300 });
    const t0 = Date.now();
    expect((await next).cancel).toEqual([task.id]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);

    // A runner whose handler throws on abort reports "failed"; the server records the cancel.
    await report([{ taskId: task.id, type: 'result', status: 'failed', error: 'aborted' }]);
    expect(await outcomeOf(task)).toMatchObject({ status: 'cancelled', error: 'aborted' });
  });

  it('expires tasks nobody picks up, that overrun their timeout or whose runner goes silent', async () => {
    const unclaimed = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'remote-3', name: 'Unclaimed', locationId: 'lab', payload: {}, timeoutMs: 60_000, queueTimeoutMs: 1000 });
    expireTasks(opsvorn.ctx, Date.now() + 2000);
    expect((await outcomeOf(unclaimed)).status).toBe('lost');

    const silent = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'remote-4', name: 'Silent', locationId: 'lab', payload: {}, timeoutMs: 3_600_000 });
    const overrun = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'remote-5', name: 'Overrun', locationId: 'lab', payload: {}, timeoutMs: 1000 });
    expect((await poll({ tasks: 2 })).tasks).toHaveLength(2);
    expireTasks(opsvorn.ctx, Date.now() + 62_000);
    expect(await outcomeOf(overrun)).toMatchObject({ status: 'timed_out' });
    expect(seen.get(silent.id)?.outcome).toBeUndefined();
    expireTasks(opsvorn.ctx, Date.now() + 91_000);
    expect(await outcomeOf(silent)).toMatchObject({ status: 'lost', error: 'Lost contact with the runner at location "lab"' });
  });

  it('runs end to end on a TaskRunner, including cancellation', async () => {
    const runner = new TaskRunner({
      concurrency: 2,
      heartbeatMs: 50,
      flushMs: 20,
      log: () => {},
      async send(events) {
        const res = await call('POST', '/runner/task-events', { runner: true, body: { events } });
        if (res.statusCode >= 400) throw new Error(`HTTP ${res.statusCode}`);
        return res.json();
      },
    });
    handler = async (task, io) => {
      if (task.payload.hang) return untilAborted({ stopped: true })(task, io);
      expect(io.where).toBe('runner');
      for (let i = 1; i <= 3; i++) {
        io.progress(i);
        io.log(`step ${i}`);
        await sleep(5);
      }
      return { sum: 6 };
    };
    const quick = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'runner-1', name: 'Quick', locationId: 'lab', payload: {}, timeoutMs: 60_000 });
    const hang = await enqueueTask(opsvorn.ctx, { kind: 'loadtest', key: 'runner-2', name: 'Hang', locationId: 'lab', payload: { hang: true }, timeoutMs: 60_000 });
    const res = await poll({ tasks: runner.free });
    for (const t of res.tasks) runner.start(t);
    expect(runner.active).toBe(2);
    expect(runner.free).toBe(0);

    expect(await outcomeOf(quick)).toMatchObject({ status: 'succeeded', result: { sum: 6 } });
    expect(seen.get(quick.id)?.progress).toEqual([1, 2, 3]);
    expect(seen.get(quick.id)?.logs.map((l) => l.message)).toEqual(['step 1', 'step 2', 'step 3']);

    // The cancel reaches the runner in the reply to its next heartbeat.
    cancelTask(opsvorn.ctx, hang.id, 'Stopped by Olive');
    expect(await outcomeOf(hang)).toMatchObject({ status: 'cancelled', result: { stopped: true }, error: 'Cancelled from Opsvorn' });
    await waitFor(() => runner.active === 0);
    await runner.stop(1000);
  });
});

describe('shutdown', () => {
  it('aborts running tasks and reports every live task as lost', async () => {
    const other = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    let aborted = false;
    handler = (_task, io) =>
      new Promise((resolve) =>
        io.signal.addEventListener('abort', () => {
          aborted = true;
          resolve(null);
        }),
      );
    const task = await enqueueTask(other.ctx, { kind: 'loadtest', key: 'shutdown', name: 'Shutdown', payload: {}, timeoutMs: 60_000 });
    await waitFor(() => seen.get(task.id)?.started);
    await other.close();
    expect(aborted).toBe(true);
    expect(seen.get(task.id)?.outcome).toMatchObject({ status: 'lost' });
    await expect(enqueueTask(other.ctx, { kind: 'loadtest', key: 'late', name: 'Late', payload: {}, timeoutMs: 60_000 })).rejects.toMatchObject({ statusCode: 400 });
  });
});
