// Runs app JavaScript transforms (a query's `transform` and the js.transform provider) in a small
// pool of worker threads. The isolation rules live in sandbox-worker.cjs: every job gets a fresh
// vm context with ECMAScript built-ins only, data crosses as JSON text, and string code generation,
// dynamic import, WebAssembly and shared memory are unavailable. This side adds the limits the vm
// cannot enforce on its own: a hard deadline that terminates the thread, a heap cap per thread, a
// bounded queue, input and output size caps, and cancellation.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { APP_LIMITS } from '../shared/appbuilder';

export type SandboxFailure = 'syntax' | 'timeout' | 'error' | 'output' | 'input' | 'memory' | 'busy' | 'aborted' | 'transform';

/** A transform that did not produce a value. `logs` holds what it printed before failing. */
export class SandboxError extends Error {
  constructor(
    message: string,
    readonly kind: SandboxFailure,
    readonly logs: string[] = [],
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

export interface SandboxScope {
  inputs?: unknown;
  currentUser?: unknown;
  app?: unknown;
  context?: unknown;
}

export interface SandboxOptions {
  /** CPU budget of the transform itself (clamped to SANDBOX_LIMITS). */
  timeoutMs?: number;
  scope?: SandboxScope;
  signal?: AbortSignal;
  /** Cap on the JSON the transform returns. */
  maxBytes?: number;
}

export interface SandboxResult {
  value: unknown;
  logs: string[];
  durationMs: number;
}

export const SANDBOX_LIMITS = {
  defaultTimeoutMs: 1000,
  minTimeoutMs: 50,
  maxTimeoutMs: 10_000,
  /** JSON size of the data handed to a transform. */
  inputBytes: 5_000_000,
  workers: 2,
  queue: 50,
  /** Heap of one worker thread. */
  heapMb: 128,
  /** Time a worker may overrun its vm timeout (startup, parsing, serialising) before it is killed. */
  graceMs: 2000,
  idleMs: 60_000,
};

interface WorkerReply {
  id: number;
  ms?: number;
  out?: string;
  fail?: string;
  message?: string;
}

interface Job {
  id: number;
  code: string;
  data: string;
  scope: string;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: NodeJS.Timeout;
  done: boolean;
  resolve(result: SandboxResult): void;
  reject(err: SandboxError): void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  idle?: NodeJS.Timeout;
  dead: boolean;
}

let workerSource: string | undefined;
const slots: Slot[] = [];
const queue: Job[] = [];
let nextId = 1;

/** Runs `code` as the body of `function (data, inputs, currentUser, app, context, console)`. */
export function runInSandbox(code: string, data: unknown, options: SandboxOptions = {}): Promise<SandboxResult> {
  if (typeof code !== 'string' || !code.trim()) return Promise.reject(new SandboxError('The transform is empty', 'syntax'));
  if (code.length > APP_LIMITS.transformCode) {
    return Promise.reject(new SandboxError(`The transform is longer than ${APP_LIMITS.transformCode} characters`, 'syntax'));
  }
  if (options.signal?.aborted) return Promise.reject(new SandboxError('The transform was cancelled', 'aborted'));
  let dataText: string;
  let scopeText: string;
  try {
    dataText = JSON.stringify(data === undefined ? null : data);
    scopeText = JSON.stringify(options.scope ?? {});
  } catch (err) {
    return Promise.reject(new SandboxError(`The transform input is not JSON: ${(err as Error).message}`, 'input'));
  }
  if (Buffer.byteLength(dataText) > SANDBOX_LIMITS.inputBytes) {
    return Promise.reject(new SandboxError(`The data passed to the transform is larger than ${SANDBOX_LIMITS.inputBytes / 1_000_000} MB`, 'input'));
  }
  if (queue.length >= SANDBOX_LIMITS.queue) return Promise.reject(new SandboxError('The transform sandbox is busy; try again', 'busy'));
  const timeoutMs = Math.round(
    Math.min(SANDBOX_LIMITS.maxTimeoutMs, Math.max(SANDBOX_LIMITS.minTimeoutMs, options.timeoutMs ?? SANDBOX_LIMITS.defaultTimeoutMs)),
  );
  const maxBytes = Math.max(1, Math.min(options.maxBytes ?? APP_LIMITS.resultBytes, APP_LIMITS.resultBytes * 2));
  return new Promise<SandboxResult>((resolve, reject) => {
    const job: Job = { id: nextId++, code, data: dataText, scope: scopeText, timeoutMs, maxBytes, signal: options.signal, done: false, resolve, reject };
    if (job.signal) {
      job.onAbort = () => abort(job);
      job.signal.addEventListener('abort', job.onAbort, { once: true });
    }
    queue.push(job);
    pump();
  });
}

/** Terminates every worker and fails pending jobs (server shutdown, tests). */
export async function stopSandbox(): Promise<void> {
  for (const job of queue.splice(0)) fail(job, new SandboxError('The transform sandbox stopped', 'aborted'));
  const stopping = slots.splice(0).map((slot) => {
    const job = slot.job;
    slot.job = null;
    if (job) fail(job, new SandboxError('The transform sandbox stopped', 'aborted'));
    return kill(slot);
  });
  await Promise.all(stopping);
}

export function sandboxStats(): { workers: number; busy: number; queued: number } {
  return { workers: slots.length, busy: slots.filter((s) => s.job).length, queued: queue.length };
}

function spawn(): Slot {
  workerSource ??= readFileSync(fileURLToPath(new URL('./sandbox-worker.cjs', import.meta.url)), 'utf8');
  const worker = new Worker(workerSource, {
    eval: true,
    name: 'opsvorn app transform',
    env: {},
    argv: [],
    execArgv: [],
    resourceLimits: {
      maxOldGenerationSizeMb: SANDBOX_LIMITS.heapMb,
      maxYoungGenerationSizeMb: 16,
      codeRangeSizeMb: 16,
      stackSizeMb: 4,
    },
  });
  worker.unref();
  const slot: Slot = { worker, job: null, dead: false };
  worker.on('message', (msg: WorkerReply) => onReply(slot, msg));
  worker.on('error', (err) => onExit(slot, err));
  worker.on('exit', () => onExit(slot));
  slots.push(slot);
  return slot;
}

function pump(): void {
  while (queue.length) {
    let slot = slots.find((s) => !s.job && !s.dead);
    if (!slot && slots.length < SANDBOX_LIMITS.workers) slot = spawn();
    if (!slot) return;
    const job = queue.shift()!;
    if (job.done) continue;
    start(slot, job);
  }
}

function start(slot: Slot, job: Job): void {
  if (slot.idle) clearTimeout(slot.idle);
  slot.idle = undefined;
  slot.job = job;
  // A running job keeps the process alive; idle workers do not.
  slot.worker.ref();
  job.timer = setTimeout(() => {
    if (slot.job !== job) return;
    slot.job = null;
    void kill(slot);
    fail(job, new SandboxError(`The transform ran for more than ${job.timeoutMs} ms`, 'timeout'));
    pump();
  }, job.timeoutMs + SANDBOX_LIMITS.graceMs);
  slot.worker.postMessage({ id: job.id, code: job.code, data: job.data, scope: job.scope, timeoutMs: job.timeoutMs, maxBytes: job.maxBytes });
}

function onReply(slot: Slot, msg: WorkerReply): void {
  const job = slot.job;
  if (!job || !msg || msg.id !== job.id) return;
  slot.job = null;
  settle(job, msg);
  idle(slot);
  pump();
}

function onExit(slot: Slot, err?: unknown): void {
  if (slot.dead) return;
  slot.dead = true;
  if (slot.idle) clearTimeout(slot.idle);
  const at = slots.indexOf(slot);
  if (at >= 0) slots.splice(at, 1);
  const job = slot.job;
  slot.job = null;
  if (job) {
    const oom = (err as { code?: unknown } | undefined)?.code === 'ERR_WORKER_OUT_OF_MEMORY';
    fail(job, oom ? new SandboxError('The transform used too much memory', 'memory') : new SandboxError('The transform sandbox stopped unexpectedly', 'error'));
  }
  pump();
}

function idle(slot: Slot): void {
  if (slot.dead || slot.job) return;
  slot.worker.unref();
  slot.idle = setTimeout(() => {
    if (slot.job || slot.dead) return;
    const at = slots.indexOf(slot);
    if (at >= 0) slots.splice(at, 1);
    void kill(slot);
  }, SANDBOX_LIMITS.idleMs);
  slot.idle.unref();
}

async function kill(slot: Slot): Promise<void> {
  slot.dead = true;
  if (slot.idle) clearTimeout(slot.idle);
  const at = slots.indexOf(slot);
  if (at >= 0) slots.splice(at, 1);
  try {
    await slot.worker.terminate();
  } catch {
    // already gone
  }
}

function abort(job: Job): void {
  if (job.done) return;
  const queued = queue.indexOf(job);
  if (queued >= 0) queue.splice(queued, 1);
  const slot = slots.find((s) => s.job === job);
  if (slot) {
    slot.job = null;
    void kill(slot);
  }
  fail(job, new SandboxError('The transform was cancelled', 'aborted'));
  pump();
}

function finish(job: Job): boolean {
  if (job.done) return false;
  job.done = true;
  if (job.timer) clearTimeout(job.timer);
  if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
  return true;
}

function fail(job: Job, err: SandboxError): void {
  if (finish(job)) job.reject(err);
}

function settle(job: Job, msg: WorkerReply): void {
  if (!finish(job)) return;
  const durationMs = typeof msg.ms === 'number' ? msg.ms : 0;
  if (typeof msg.out !== 'string') {
    const kind = (['syntax', 'timeout', 'output', 'error'] as const).find((k) => k === msg.fail) ?? 'error';
    job.reject(new SandboxError(typeof msg.message === 'string' ? msg.message : 'The transform failed', kind));
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(msg.out);
  } catch {
    job.reject(new SandboxError('The transform returned something that is not JSON', 'error'));
    return;
  }
  const body = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  const logs = Array.isArray(body.logs) ? body.logs.filter((l): l is string => typeof l === 'string').slice(0, 50) : [];
  if (body.ok === true) {
    job.resolve({ value: Object.prototype.hasOwnProperty.call(body, 'value') ? body.value : null, logs, durationMs });
  } else if (body.ok === false && typeof body.error === 'string') {
    job.reject(new SandboxError(body.error.slice(0, 2000), 'transform', logs));
  } else {
    job.reject(new SandboxError('The transform returned an invalid result', 'error', logs));
  }
}
