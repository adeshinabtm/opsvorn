// RUM retention: events, sessions and error issues older than OPSVORN_RUM_RETENTION_DAYS are deleted
// in bounded batches by a leader-only loop (see runtime.ts).
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { rows } from './sqlutil';

const DAY_MS = 86_400_000;

export interface RumPruneOptions {
  /** Events deleted per statement. */
  batchSize?: number;
  /** Stop deleting events after this long (the next run continues). */
  budgetMs?: number;
}

export interface RumPruneResult {
  events: number;
  sessions: number;
  issues: number;
}

export async function pruneRum(ctx: Pick<Ctx, 'db' | 'config'>, now = Date.now(), opts: RumPruneOptions = {}): Promise<RumPruneResult> {
  const cutoff = new Date(now - ctx.config.rumRetentionDays * DAY_MS).toISOString();
  const batchSize = opts.batchSize ?? 5000;
  const budget = opts.budgetMs ?? 20_000;
  const started = Date.now();
  let events = 0;
  for (;;) {
    const res = await ctx.db.execute(sql`
      with doomed as (
        delete from rum_events
        where id in (select id from rum_events where ts < ${cutoff}::timestamptz order by ts limit ${batchSize})
        returning 1
      )
      select count(*)::int as n from doomed`);
    const n = Number(rows<{ n: number }>(res)[0]?.n ?? 0);
    events += n;
    if (n < batchSize || Date.now() - started > budget) break;
  }
  const count = async (statement: ReturnType<typeof sql>) => Number(rows<{ n: number }>(await ctx.db.execute(statement))[0]?.n ?? 0);
  const sessions = await count(sql`
    with doomed as (delete from rum_sessions where last_seen_at < ${cutoff}::timestamptz returning 1)
    select count(*)::int as n from doomed`);
  const issues = await count(sql`
    with doomed as (delete from rum_error_issues where last_seen_at < ${cutoff}::timestamptz returning 1)
    select count(*)::int as n from doomed`);
  return { events, sessions, issues };
}
