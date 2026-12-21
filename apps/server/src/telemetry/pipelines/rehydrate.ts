// Rehydration: archived logs read back into the log store, searchable in the Logs explorer.
// A job reads the archive files whose time range overlaps its own (from the manifest), oldest
// first, and loads the events that match its query, tagged rehydrated:<job id> and
// rehydrated_from:<archive name>. Each file is loaded in one transaction together with the job's
// progress, so a restart, a cancel or a second leader never loads a file twice. The leader runs
// jobs a few seconds at a time.
//
// Loaded logs keep their original timestamps and follow the log retention: they are deleted at the
// job's expiry, by a purge, or by the retention, whichever comes first. Events already older than
// the retention would be deleted right away, so they are counted (tooOld) instead of loaded.
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { and, asc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { logRehydrations, logs, pipelineArchiveFiles, pipelineDestinations } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { type RehydrationInfo, type RehydrationStatus, rehydratedLogsUrl } from '../../shared/pipelines';
import { isPlainObject } from '../logs/attrs';
import { type FinalLog, finalizeLog, normalizeLog } from '../logs/normalize';
import { getPipelines, runPipelines } from '../logs/pipelines';
import { rows } from '../logs/sqlrows';
import { logRetentionDays } from '../logs/store';
import type { LogInput } from '../types';
import { storeFor } from './archives/store';
import { openSecrets } from './destinations/config';
import { errorText, PermanentError } from './destinations/queue';
import { LOG_ADAPTER, type Matcher } from './fields';
import type { WorkingLog } from '../logs/processors';

const gunzip = promisify(zlib.gunzip);
const DAY = 86_400_000;
const INSERT_CHUNK = 500;
const MAX_FILE_ATTEMPTS = 3;
const PURGE_BATCH = 5000;
const ACTIVE: RehydrationStatus[] = ['queued', 'running'];

export type RehydrationRow = typeof logRehydrations.$inferSelect;

/** The oldest time a rehydration can load: older logs would be deleted by the log retention right away. */
export async function rehydrationWindow(ctx: Ctx, now = Date.now()): Promise<{ retentionDays: number; oldest: number }> {
  const retentionDays = await logRetentionDays(ctx);
  return { retentionDays, oldest: now - retentionDays * DAY };
}

export function toRehydrationInfo(r: RehydrationRow, createdByName: string | null = null): RehydrationInfo {
  return {
    id: r.id,
    name: r.name,
    destinationId: r.destinationId,
    archiveName: r.archiveName,
    from: r.fromTs.toISOString(),
    to: r.toTs.toISOString(),
    query: r.query,
    onlyDropped: r.onlyDropped,
    maxEvents: r.maxEvents,
    status: r.status as RehydrationStatus,
    filesTotal: r.filesTotal,
    filesDone: r.filesDone,
    scanned: r.scanned,
    loaded: r.loaded,
    skipped: r.skipped,
    tooOld: r.tooOld,
    bytesRead: r.bytesRead,
    capped: r.capped,
    error: r.error,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
    purgedAt: r.purgedAt?.toISOString() ?? null,
    createdByName,
    logsUrl: rehydratedLogsUrl(r.id, r.fromTs.getTime(), r.toTs.getTime()),
  };
}

/** Archive files a job reads: overlapping its range, written before it started (a stable list). */
function filesOf(job: RehydrationRow) {
  return and(
    eq(pipelineArchiveFiles.destinationId, job.destinationId!),
    lte(pipelineArchiveFiles.minTs, job.toTs),
    gte(pipelineArchiveFiles.maxTs, job.fromTs),
    lte(pipelineArchiveFiles.createdAt, job.startedAt ?? new Date()),
  );
}

/** Files, events and compressed bytes of an archive overlapping a time range (from the manifest). */
export async function estimateRehydration(ctx: Ctx, destinationId: string, from: Date, to: Date): Promise<{ files: number; events: number; bytes: number }> {
  const [r] = await ctx.db
    .select({
      files: sql<number>`count(*)::int`,
      events: sql<number>`coalesce(sum(${pipelineArchiveFiles.events}), 0)::bigint`,
      bytes: sql<number>`coalesce(sum(${pipelineArchiveFiles.bytes}), 0)::bigint`,
    })
    .from(pipelineArchiveFiles)
    .where(and(eq(pipelineArchiveFiles.destinationId, destinationId), lte(pipelineArchiveFiles.minTs, to), gte(pipelineArchiveFiles.maxTs, from)));
  return { files: Number(r?.files ?? 0), events: Number(r?.events ?? 0), bytes: Number(r?.bytes ?? 0) };
}

async function finishJob(ctx: Ctx, id: string, status: RehydrationStatus, error: string | null = null): Promise<void> {
  await ctx.db
    .update(logRehydrations)
    .set({ status, error, finishedAt: new Date() })
    .where(and(eq(logRehydrations.id, id), inArray(logRehydrations.status, ACTIVE)));
}

async function startJob(ctx: Ctx, job: RehydrationRow): Promise<RehydrationRow | null> {
  if (!job.destinationId) {
    await finishJob(ctx, job.id, 'failed', 'The archive was deleted');
    return null;
  }
  const [started] = await ctx.db
    .update(logRehydrations)
    .set({ status: 'running', startedAt: sql`now()` })
    .where(and(eq(logRehydrations.id, job.id), eq(logRehydrations.status, 'queued')))
    .returning();
  if (!started) return null;
  const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(pipelineArchiveFiles).where(filesOf(started));
  const [counted] = await ctx.db
    .update(logRehydrations)
    .set({ filesTotal: Number(count?.n ?? 0) })
    .where(and(eq(logRehydrations.id, job.id), eq(logRehydrations.status, 'running')))
    .returning();
  return counted ?? null;
}

/** An archive record (see logRecord) as an intake record. */
function toInput(r: Record<string, unknown>, timestamp: number): LogInput {
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    timestamp,
    status: (text(r.status) ?? 'info') as LogInput['status'],
    message: typeof r.message === 'string' ? r.message : r.message === undefined || r.message === null ? '' : JSON.stringify(r.message),
    service: text(r.service),
    host: text(r.host),
    source: text(r.source),
    env: text(r.env),
    attributes: isPlainObject(r.attributes) ? r.attributes : {},
    tags: isPlainObject(r.tags) ? Object.fromEntries(Object.entries(r.tags).map(([k, v]) => [k, typeof v === 'string' ? v : String(v)])) : {},
    traceId: text(r.trace_id),
    spanId: text(r.span_id),
  };
}

/** Same columns as the log store's own inserts. */
function logRow(l: FinalLog) {
  return {
    ts: new Date(l.timestamp),
    status: l.status,
    service: l.service,
    host: l.host,
    source: l.source,
    env: l.env,
    message: l.message,
    attributes: l.attributes,
    tags: l.tags,
    traceId: l.traceId,
    spanId: l.spanId,
    fingerprint: l.fingerprint,
  };
}

class Superseded extends Error {}

interface JobEnv {
  ctx: Ctx;
  job: RehydrationRow;
  read: (path: string) => Promise<Buffer>;
  matcher: Matcher<WorkingLog> | null;
  pipelines: Awaited<ReturnType<typeof getPipelines>>;
  oldest: number;
}

/** Loads one file; returns the job after its progress was saved. */
async function loadFile(env: JobEnv, file: typeof pipelineArchiveFiles.$inferSelect): Promise<RehydrationRow> {
  const { ctx, job } = env;
  const gz = await env.read(file.path);
  const text = (await gunzip(gz)).toString('utf8');
  const now = Date.now();
  const from = job.fromTs.getTime();
  const to = job.toTs.getTime();
  const room = Math.max(0, job.maxEvents - job.loaded);
  const out: FinalLog[] = [];
  let scanned = 0;
  let skipped = 0;
  let tooOld = 0;
  let capped = false;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    scanned++;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!isPlainObject(r)) {
      skipped++;
      continue;
    }
    const ts = typeof r.date === 'string' ? Date.parse(r.date) : typeof r.date === 'number' ? r.date : Number.NaN;
    if (!Number.isFinite(ts)) {
      skipped++;
      continue;
    }
    if (ts < from || ts > to) continue;
    const droppedBy = typeof r.dropped_by === 'string' ? r.dropped_by : null;
    if (job.onlyDropped && !droppedBy) continue;
    if (ts < env.oldest) {
      tooOld++;
      continue;
    }
    try {
      const n = normalizeLog(toInput(r, ts), now);
      if (runPipelines(env.pipelines, n.log).dropped) {
        skipped++;
        continue;
      }
      if (env.matcher && !env.matcher(n.log)) continue;
      n.log.tags = { ...n.log.tags, rehydrated: job.id, rehydrated_from: job.archiveName.slice(0, 200) || 'archive' };
      if (droppedBy) n.log.tags.dropped_by = droppedBy.slice(0, 200);
      const final = finalizeLog(n, { now, minTimestamp: env.oldest, changed: true });
      if ('error' in final) {
        skipped++;
        continue;
      }
      out.push(final);
    } catch {
      skipped++;
      continue;
    }
    if (out.length >= room) {
      capped = true;
      break;
    }
  }

  return ctx.db.transaction(async (tx) => {
    for (let i = 0; i < out.length; i += INSERT_CHUNK) await tx.insert(logs).values(out.slice(i, i + INSERT_CHUNK).map(logRow));
    const [saved] = await tx
      .update(logRehydrations)
      .set({
        filesDone: sql`${logRehydrations.filesDone} + 1`,
        scanned: sql`${logRehydrations.scanned} + ${scanned}`,
        loaded: sql`${logRehydrations.loaded} + ${out.length}`,
        skipped: sql`${logRehydrations.skipped} + ${skipped}`,
        tooOld: sql`${logRehydrations.tooOld} + ${tooOld}`,
        bytesRead: sql`${logRehydrations.bytesRead} + ${gz.length}`,
        ...(capped ? { capped: true } : {}),
      })
      // Cancelled, deleted or taken over by another node meanwhile: roll back.
      .where(and(eq(logRehydrations.id, job.id), eq(logRehydrations.status, 'running'), eq(logRehydrations.filesDone, job.filesDone)))
      .returning();
    if (!saved) throw new Superseded();
    return saved;
  });
}

const attempts = new WeakMap<Ctx, Map<string, number>>();

/** Runs one job until it finishes or the deadline passes. Returns whether it stopped for the deadline. */
async function runJob(ctx: Ctx, row: RehydrationRow, deadline: number): Promise<boolean> {
  let job: RehydrationRow | null = row;
  if (job.status === 'queued') job = await startJob(ctx, job);
  if (!job) return false;
  const fail = (message: string) => finishJob(ctx, job!.id, 'failed', message.slice(0, 1000)).then(() => false);
  if (!job.destinationId) return fail('The archive was deleted');
  const [dest] = await ctx.db.select().from(pipelineDestinations).where(eq(pipelineDestinations.id, job.destinationId));
  if (!dest) return fail('The archive was deleted');

  let store: ReturnType<typeof storeFor>;
  let matcher: Matcher<WorkingLog> | null;
  try {
    store = storeFor(ctx, { type: dest.type, config: dest.config }, openSecrets(ctx.secret, dest.secrets));
  } catch (err) {
    return fail(`The archive cannot be read: ${errorText(err)}`);
  }
  try {
    matcher = job.query.trim() ? LOG_ADAPTER.compile(job.query) : null;
  } catch (err) {
    return fail(`Invalid query: ${errorText(err)}`);
  }
  const env: JobEnv = {
    ctx,
    job,
    read: (path) => store.get(path, AbortSignal.timeout(120_000)),
    matcher,
    pipelines: await getPipelines(ctx),
    oldest: (await rehydrationWindow(ctx)).oldest,
  };

  let tries = attempts.get(ctx);
  if (!tries) attempts.set(ctx, (tries = new Map()));
  while (Date.now() < deadline) {
    if (job.capped) {
      await finishJob(ctx, job.id, 'done');
      return false;
    }
    const [file] = await ctx.db
      .select()
      .from(pipelineArchiveFiles)
      .where(filesOf(job))
      .orderBy(asc(pipelineArchiveFiles.minTs), asc(pipelineArchiveFiles.id))
      .offset(job.filesDone)
      .limit(1);
    if (!file) {
      await finishJob(ctx, job.id, 'done');
      return false;
    }
    const key = `${job.id}:${file.id}`;
    try {
      env.job = job = await loadFile(env, file);
      tries.delete(key);
    } catch (err) {
      if (err instanceof Superseded) return false;
      const n = (tries.get(key) ?? 0) + 1;
      if (err instanceof PermanentError || n >= MAX_FILE_ATTEMPTS) {
        tries.delete(key);
        return fail(`Could not read ${file.path}: ${errorText(err)}`);
      }
      tries.set(key, n);
      ctx.log.warn(`pipelines: rehydration ${job.id} could not load ${file.path}, retrying: ${errorText(err)}`);
      return true;
    }
  }
  return true;
}

/** Runs queued and running jobs, oldest first, for up to budgetMs. Returns whether work remains. */
export async function runRehydrations(ctx: Ctx, budgetMs = 5000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  const tried = new Set<string>();
  while (Date.now() < deadline) {
    const [job] = await ctx.db
      .select()
      .from(logRehydrations)
      .where(inArray(logRehydrations.status, ACTIVE))
      .orderBy(asc(logRehydrations.createdAt), asc(logRehydrations.id))
      .limit(1);
    if (!job || tried.has(job.id)) return !!job;
    tried.add(job.id);
    if (await runJob(ctx, job, deadline)) return true;
  }
  return true;
}

/** Deletes the logs a job loaded, in batches, for up to budgetMs. */
export async function purgeRehydration(ctx: Ctx, job: Pick<RehydrationRow, 'id' | 'fromTs' | 'toTs'>, budgetMs = 10_000): Promise<{ deleted: number; done: boolean }> {
  const started = Date.now();
  let deleted = 0;
  for (;;) {
    const res = await ctx.db.execute(sql`
      with doomed as (
        delete from ${logs}
        where ${logs.id} in (
          select ${logs.id} from ${logs}
          where ${logs.ts} >= ${job.fromTs} and ${logs.ts} <= ${job.toTs} and ${logs.tags} ->> 'rehydrated' = ${job.id}
          limit ${PURGE_BATCH})
        returning 1)
      select count(*)::int as n from doomed`);
    const n = Number(rows<{ n: number }>(res)[0]?.n ?? 0);
    deleted += n;
    if (n < PURGE_BATCH) return { deleted, done: true };
    if (Date.now() - started > budgetMs) return { deleted, done: false };
  }
}

/** Stops a queued or running job; the logs it loaded stay until it expires. */
export async function cancelRehydration(ctx: Ctx, id: string): Promise<boolean> {
  const res = await ctx.db
    .update(logRehydrations)
    .set({ status: 'cancelled', finishedAt: new Date() })
    .where(and(eq(logRehydrations.id, id), inArray(logRehydrations.status, ACTIVE)))
    .returning({ id: logRehydrations.id });
  return res.length > 0;
}

/**
 * Cancels a job and deletes its logs. Removes the job when the purge finishes within the budget;
 * otherwise marks it expired so the leader finishes the purge (returns 'purging').
 */
export async function deleteRehydration(ctx: Ctx, id: string, budgetMs = 10_000): Promise<'deleted' | 'purging' | null> {
  const [job] = await ctx.db.select().from(logRehydrations).where(eq(logRehydrations.id, id));
  if (!job) return null;
  await cancelRehydration(ctx, id);
  const purge = await purgeRehydration(ctx, job, budgetMs);
  if (purge.done) {
    await ctx.db.delete(logRehydrations).where(eq(logRehydrations.id, id));
    return 'deleted';
  }
  await ctx.db.update(logRehydrations).set({ status: 'expired', expiresAt: new Date() }).where(eq(logRehydrations.id, id));
  return 'purging';
}

/** Purges jobs past their expiry (leader). Returns the number of logs deleted. */
export async function expireRehydrations(ctx: Ctx, now = Date.now(), budgetMs = 15_000): Promise<number> {
  const started = Date.now();
  await ctx.db
    .update(logRehydrations)
    .set({ status: 'cancelled', finishedAt: new Date(now), error: 'Expired before it finished' })
    .where(and(inArray(logRehydrations.status, ACTIVE), lte(logRehydrations.expiresAt, new Date(now))));
  const due = await ctx.db
    .select()
    .from(logRehydrations)
    .where(and(isNull(logRehydrations.purgedAt), lte(logRehydrations.expiresAt, new Date(now))))
    .orderBy(asc(logRehydrations.expiresAt))
    .limit(20);
  let deleted = 0;
  for (const job of due) {
    const left = budgetMs - (Date.now() - started);
    if (left <= 0) break;
    const purge = await purgeRehydration(ctx, job, left);
    deleted += purge.deleted;
    if (!purge.done) break;
    await ctx.db.update(logRehydrations).set({ status: 'expired', purgedAt: new Date() }).where(eq(logRehydrations.id, job.id));
  }
  return deleted;
}
