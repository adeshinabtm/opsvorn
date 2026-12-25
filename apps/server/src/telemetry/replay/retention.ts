// Replay retention: segments, interactions and session index rows older than
// OPSVORN_REPLAY_RETENTION_DAYS (default 30) are deleted in bounded batches by a leader-only loop.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { rows } from '../rum/sqlutil';

const DAY_MS = 86_400_000;
export const DEFAULT_REPLAY_RETENTION_DAYS = 30;

/** Days recordings are kept (OPSVORN_REPLAY_RETENTION_DAYS, 1-3650). */
export function replayRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OPSVORN_REPLAY_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.min(3650, Math.floor(n)) : DEFAULT_REPLAY_RETENTION_DAYS;
}

export interface ReplayPruneOptions {
  retentionDays?: number;
  /** Rows deleted per statement. */
  batchSize?: number;
  /** Stop after this long (the next run continues). */
  budgetMs?: number;
}

export interface ReplayPruneResult {
  segments: number;
  interactions: number;
  sessions: number;
}

export async function pruneReplays(ctx: Pick<Ctx, 'db'>, now = Date.now(), opts: ReplayPruneOptions = {}): Promise<ReplayPruneResult> {
  const cutoff = new Date(now - (opts.retentionDays ?? replayRetentionDays()) * DAY_MS).toISOString();
  const batchSize = opts.batchSize ?? 500;
  const budget = opts.budgetMs ?? 20_000;
  const started = Date.now();
  const count = async (statement: ReturnType<typeof sql>) => Number(rows<{ n: number }>(await ctx.db.execute(statement))[0]?.n ?? 0);
  const drain = async (size: number, statement: (limit: number) => ReturnType<typeof sql>) => {
    let total = 0;
    for (;;) {
      const n = await count(statement(size));
      total += n;
      if (n < size || Date.now() - started > budget) return total;
    }
  };
  // Segments are large (compressed records): small batches keep each statement short.
  const segments = await drain(
    batchSize,
    (limit) => sql`
      with doomed as (
        delete from replay_segments
        where (app_id, session_id, page, seq) in (
          select app_id, session_id, page, seq from replay_segments where start_at < ${cutoff}::timestamptz order by start_at limit ${limit})
        returning 1
      )
      select count(*)::int as n from doomed`,
  );
  const interactions = await drain(
    batchSize * 10,
    (limit) => sql`
      with doomed as (
        delete from replay_interactions
        where id in (select id from replay_interactions where ts < ${cutoff}::timestamptz order by ts limit ${limit})
        returning 1
      )
      select count(*)::int as n from doomed`,
  );
  const sessions = await count(sql`
    with doomed as (delete from replay_sessions where ended_at < ${cutoff}::timestamptz returning 1)
    select count(*)::int as n from doomed`);
  return { segments, interactions, sessions };
}
