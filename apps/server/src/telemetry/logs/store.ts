// The log store: writeLogs (normalize → pipelines → finalize → batched insert), retention pruning
// and conversions between stored rows and API entries.
import { sql } from 'drizzle-orm';
import { rows } from './sqlrows';
import { pgErrorCode } from '../../db/client';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { LogEntry } from '../../shared/logs';
import { applyPipelines } from '../pipelines/apply';
import { getTelemetryRetention } from '../retention';
import type { LogInput, WriteResult } from '../types';
import { type FinalLog, finalizeLog, normalizeLog } from './normalize';
import { getPipelines, runPipelines } from './pipelines';
import type { WorkingLog } from './processors';
import { hasIngestTaps, tapLogs } from '../taps';
import { hasTailSubscribers, publishTail, type TailItem } from './tail';

const DAY = 86_400_000;
/** Rows per INSERT statement (12 parameters each). */
const INSERT_CHUNK = 1000;
const MAX_ERRORS = 20;

const RETENTION = new WeakMap<Ctx, { days: number; at: number }>();

/** Log retention in days (cached for a minute; settings live in the database). */
export async function logRetentionDays(ctx: Ctx): Promise<number> {
  const hit = RETENTION.get(ctx);
  if (hit && Date.now() - hit.at < 60_000) return hit.days;
  const days = (await getTelemetryRetention(ctx)).logsDays;
  RETENTION.set(ctx, { days, at: Date.now() });
  return days;
}

export function toLogEntry(log: FinalLog, id: string): LogEntry {
  return {
    id,
    timestamp: new Date(log.timestamp).toISOString(),
    status: log.status,
    service: log.service,
    host: log.host,
    source: log.source,
    env: log.env,
    message: log.message,
    attributes: log.attributes,
    tags: log.tags,
    traceId: log.traceId,
    spanId: log.spanId,
    fingerprint: log.fingerprint,
  };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Stores log records after running the log pipelines. Bad records are rejected individually
 * (never thrown); logs dropped by exclusion processors count as accepted. Throws only when the
 * database fails.
 */
export async function writeLogs(ctx: Ctx, input: LogInput[]): Promise<WriteResult> {
  // Observability pipelines at the ingest edge (scanner, filters, quotas, forwarding); what they drop counts as accepted.
  const { records, dropped } = await applyPipelines(ctx, 'logs', input);
  if (!Array.isArray(records) || records.length === 0) return { accepted: dropped, rejected: 0 };
  const now = Date.now();
  const [pipelines, retentionDays] = await Promise.all([getPipelines(ctx), logRetentionDays(ctx)]);
  const minTimestamp = now - retentionDays * DAY;

  let accepted = dropped;
  let rejected = 0;
  const errors: string[] = [];
  const fail = (index: number, reason: string) => {
    rejected++;
    if (errors.length < MAX_ERRORS) errors.push(`log ${index}: ${reason}`);
  };

  const tapped: WorkingLog[] | null = hasIngestTaps() ? [] : null;
  for (let start = 0; start < records.length; start += INSERT_CHUNK) {
    const batch: Array<{ index: number; log: FinalLog }> = [];
    const end = Math.min(records.length, start + INSERT_CHUNK);
    for (let i = start; i < end; i++) {
      const record = records[i];
      if (!record || typeof record !== 'object') {
        fail(i, 'not an object');
        continue;
      }
      try {
        const normalized = normalizeLog(record, now);
        const run = runPipelines(pipelines, normalized.log);
        tapped?.push(normalized.log);
        if (run.dropped) {
          accepted++;
          continue;
        }
        const final = finalizeLog(normalized, { now, minTimestamp, changed: run.changed });
        if ('error' in final) fail(i, final.error);
        else batch.push({ index: i, log: final });
      } catch (err) {
        fail(i, errorText(err));
      }
    }
    if (batch.length > 0) accepted += await insertBatch(ctx, batch, fail);
  }
  if (tapped) tapLogs(ctx.db, { logs: tapped });
  return errors.length > 0 ? { accepted, rejected, errors } : { accepted, rejected };
}

function toRow(l: FinalLog) {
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

/** Data errors (class 22, e.g. invalid JSON escapes) and limits (class 54) are per-row problems. */
const isRowError = (err: unknown) => /^(22|54)/.test(pgErrorCode(err) ?? '');

/** Inserts logs, isolating rows Postgres refuses by bisecting the batch. Returns the stored count. */
async function insertBatch(ctx: Ctx, batch: Array<{ index: number; log: FinalLog }>, fail: (index: number, reason: string) => void): Promise<number> {
  try {
    const values = batch.map((b) => toRow(b.log));
    if (hasTailSubscribers(ctx)) {
      const ids = await ctx.db
        .insert(logs)
        .values(values)
        .returning({ id: sql<string>`${logs.id}::text` });
      const items: TailItem[] = batch.map((b, i) => ({ entry: toLogEntry(b.log, String(ids[i]?.id ?? '')), record: b.log }));
      publishTail(ctx, items);
    } else {
      await ctx.db.insert(logs).values(values);
    }
    return batch.length;
  } catch (err) {
    if (!isRowError(err)) throw err;
    if (batch.length === 1) {
      fail(batch[0]!.index, `rejected by the database: ${errorText(err)}`);
      return 0;
    }
    const mid = Math.ceil(batch.length / 2);
    return (await insertBatch(ctx, batch.slice(0, mid), fail)) + (await insertBatch(ctx, batch.slice(mid), fail));
  }
}

export interface PruneOptions {
  batchSize?: number;
  /** Stop after this long; the next run continues. */
  budgetMs?: number;
}

/** Deletes logs older than the retention in bounded batches. Returns the number deleted. */
export async function pruneLogs(ctx: Ctx, now = Date.now(), opts: PruneOptions = {}): Promise<number> {
  const days = (await getTelemetryRetention(ctx)).logsDays;
  RETENTION.set(ctx, { days, at: Date.now() });
  const cutoff = new Date(now - days * DAY);
  const batchSize = opts.batchSize ?? 5000;
  const budget = opts.budgetMs ?? 20_000;
  const started = Date.now();
  let total = 0;
  for (;;) {
    const res = await ctx.db.execute(sql`
      with doomed as (
        delete from ${logs}
        where ${logs.id} in (select ${logs.id} from ${logs} where ${logs.ts} < ${cutoff} order by ${logs.ts} limit ${batchSize})
        returning 1
      )
      select count(*)::int as n from doomed`);
    const n = Number(rows<{ n: number }>(res)[0]?.n ?? 0);
    total += n;
    if (n < batchSize || Date.now() - started > budget) break;
  }
  return total;
}

const VACUUM_EVERY_MS = 60 * 60_000;
const LAST_VACUUM = new WeakMap<Ctx, number>();

/**
 * Hourly `VACUUM (ANALYZE)` of the logs table on embedded PGlite, which has no autovacuum. It
 * reclaims the space of pruned logs and refreshes the planner statistics and the visibility map
 * that index-only histogram scans rely on. On Postgres, autovacuum does this. Returns whether it ran.
 */
export async function maintainLogs(ctx: Ctx, now = Date.now()): Promise<boolean> {
  if (ctx.dbKind !== 'pglite') return false;
  const last = LAST_VACUUM.get(ctx);
  if (last !== undefined && now - last < VACUUM_EVERY_MS) return false;
  LAST_VACUUM.set(ctx, now);
  await ctx.db.execute(sql`vacuum (analyze) ${logs}`);
  return true;
}
