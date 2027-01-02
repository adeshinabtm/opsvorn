// Asynchronous explorer queries: POST /explorer/query waits a while for the result, then hands back
// a job id that the editor polls (and can cancel). Jobs live in memory on the instance that runs
// them and are dropped a few minutes after they finish.
import crypto from 'node:crypto';
import type { Ctx } from '../../engine/context';
import { explorerErrorBody, ExplorerError, runSqlQuery, type SqlQueryOptions, type SqlQueryResult } from './execute';

export type JobStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface ExplorerJob {
  id: string;
  userId: string;
  status: JobStatus;
  startedAt: number;
  finishedAt?: number;
  result?: SqlQueryResult;
  error?: { status: number; body: { error: string; code?: string; position?: unknown } };
  controller: AbortController;
  done: Promise<void>;
  lease?: NodeJS.Timeout;
}

const KEEP_MS = 10 * 60_000;
const KEEP_PER_USER = 20;
const jobs = new Map<string, ExplorerJob>();

function prune(now = Date.now()): void {
  const finished = new Map<string, ExplorerJob[]>();
  for (const j of jobs.values()) {
    if (j.status === 'running') continue;
    if (now - (j.finishedAt ?? now) > KEEP_MS) jobs.delete(j.id);
    else finished.set(j.userId, [...(finished.get(j.userId) ?? []), j]);
  }
  for (const list of finished.values()) {
    list.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    for (const j of list.slice(KEEP_PER_USER)) jobs.delete(j.id);
  }
}

/** Starts a query in the background. */
export function startJob(ctx: Ctx, userId: string, opts: SqlQueryOptions): ExplorerJob {
  prune();
  const controller = new AbortController();
  const job = { id: crypto.randomUUID(), userId, status: 'running', startedAt: Date.now(), controller } as ExplorerJob;
  job.done = runSqlQuery(ctx, { ...opts, userId, signal: controller.signal })
    .then(
      (result) => {
        job.result = result;
        job.status = 'done';
      },
      (err: unknown) => {
        const known = explorerErrorBody(err);
        if (!known) ctx.log.error('explorer: query failed', err);
        job.error = known ?? { status: 500, body: { error: 'The query failed unexpectedly' } };
        job.status = err instanceof ExplorerError && err.code === 'cancelled' ? 'cancelled' : 'error';
      },
    )
    .finally(() => {
      job.finishedAt = Date.now();
      if (job.lease) clearTimeout(job.lease);
    });
  jobs.set(job.id, job);
  return job;
}

/** Waits up to `ms` for the job; true when it finished. */
export async function waitForJob(job: ExplorerJob, ms: number): Promise<boolean> {
  if (job.status !== 'running') return true;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([job.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(timer);
  return job.status !== 'running';
}

export function getJob(id: string, userId: string): ExplorerJob | undefined {
  const job = jobs.get(id);
  if (!job || job.userId !== userId) return undefined;
  if (job.lease) armJobLease(job);
  return job;
}

export function forgetJob(id: string): void {
  jobs.delete(id);
}

export function cancelJob(job: ExplorerJob): void {
  if (job.status === 'running') job.controller.abort();
}

/** An editor that goes away after receiving a job ID must not leave SQL running without a poller. */
export function armJobLease(job: ExplorerJob): void {
  if (job.status !== 'running') return;
  if (job.lease) clearTimeout(job.lease);
  job.lease = setTimeout(() => cancelJob(job), 2_000);
  job.lease.unref();
}

/** Public view of a job (the result once it finished). */
export function jobView(job: ExplorerJob) {
  return {
    id: job.id,
    status: job.status,
    startedAt: new Date(job.startedAt).toISOString(),
    elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error.body } : {}),
  };
}
