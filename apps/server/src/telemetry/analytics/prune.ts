// Retention: analytics events older than OPSVORN_ANALYTICS_RETENTION_DAYS (default 395, so a year
// can be compared with the previous one) are deleted in bounded batches, along with the sessions,
// daily rollups and segment sizes of the same age. Monitor evaluations are kept for 30 days.
// On PGlite, which has no autovacuum, the tables are also vacuumed and analyzed.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { maintainTables, type MaintenanceResult } from '../traces/maintenance';
import { DAY_MS, num, query, tsParam } from './sqlutil';

export const DEFAULT_RETENTION_DAYS = 395;
/** Monitor evaluations are kept for a month. */
const HISTORY_DAYS = 30;

export function retentionDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.OPSVORN_ANALYTICS_RETENTION_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : DEFAULT_RETENTION_DAYS;
}

export interface PruneResult {
  events: number;
  sessions: number;
  history: number;
}

export async function pruneAnalytics(
  ctx: Pick<Ctx, 'db'>,
  now = Date.now(),
  opts: { days?: number; batchSize?: number; budgetMs?: number } = {},
): Promise<PruneResult> {
  const cutoff = tsParam(now - (opts.days ?? retentionDays()) * DAY_MS);
  const batchSize = opts.batchSize ?? 5000;
  const budget = opts.budgetMs ?? 20_000;
  const started = Date.now();
  let events = 0;
  for (;;) {
    const [row] = await query<{ n: unknown }>(
      ctx,
      sql`with doomed as (
            delete from analytics_events where id in (select id from analytics_events where ts < ${cutoff} order by ts limit ${batchSize})
            returning 1
          ) select count(*) as n from doomed`,
    );
    const n = num(row?.n);
    events += n;
    if (n < batchSize || Date.now() - started > budget) break;
  }
  const count = async (statement: ReturnType<typeof sql>) => num((await query<{ n: unknown }>(ctx, statement))[0]?.n);
  const sessions = await count(sql`with doomed as (delete from analytics_sessions where ended_at < ${cutoff} returning 1) select count(*) as n from doomed`);
  await ctx.db.execute(sql`delete from analytics_event_daily where day < (${cutoff})::date`);
  await ctx.db.execute(sql`delete from analytics_segment_sizes where day < (${cutoff})::date`);
  const history = await count(
    sql`with doomed as (delete from analytics_monitor_history where ts < ${tsParam(now - HISTORY_DAYS * DAY_MS)} returning 1) select count(*) as n from doomed`,
  );
  return { events, sessions, history };
}

/** The tables kept vacuumed and analyzed on PGlite. */
export const ANALYTICS_TABLES = [
  'analytics_events',
  'analytics_users',
  'analytics_identities',
  'analytics_sessions',
  'analytics_event_daily',
  'analytics_event_defs',
  'analytics_prop_defs',
  'analytics_groups',
  'analytics_segment_sizes',
  'analytics_monitor_history',
] as const;

/**
 * Vacuums and analyzes the analytics tables when autovacuum would (PGlite only; Postgres runs
 * autovacuum). This keeps the planner's statistics current, lets index-only scans skip the heap, and
 * reuses the space of pruned events and of rows rewritten by identity merges.
 */
export function maintainAnalyticsTables(ctx: Ctx): Promise<MaintenanceResult> {
  return maintainTables(ctx, ANALYTICS_TABLES);
}
