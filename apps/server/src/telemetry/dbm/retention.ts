// Database Monitoring retention: raw activity is kept briefly, aggregates and plans longer.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { at, rows } from './sql';

const DAY = 86_400_000;
const DELETE_BATCH = 5000;
/** Upper bound of batches per table and run so one pass never monopolizes the database. */
const MAX_DELETE_BATCHES = 200;

export const DBM_RETENTION_DAYS = {
  samples: 2,
  snapshots: 2,
  queryStats: 8,
  instanceStats: 8,
  plans: 30,
  queries: 30,
  monitorResults: 30,
  recommendations: 30,
} as const;

async function deleteBatched(ctx: Pick<Ctx, 'db'>, table: string, where: SQL): Promise<number> {
  const t = sql.raw(table);
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const n = (await rows(ctx.db, sql`delete from ${t} where ctid in (select ctid from ${t} where ${where} limit ${DELETE_BATCH}) returning 1 as x`)).length;
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

export type DbmRetentionResult = Record<keyof typeof DBM_RETENTION_DAYS, number>;

export async function applyDbmRetention(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<DbmRetentionResult> {
  const cut = (k: keyof typeof DBM_RETENTION_DAYS) => at(now - DBM_RETENTION_DAYS[k] * DAY);
  return {
    samples: await deleteBatched(ctx, 'dbm_samples', sql`ts < ${cut('samples')}`),
    snapshots: await deleteBatched(ctx, 'dbm_snapshots', sql`ts < ${cut('snapshots')}`),
    queryStats: await deleteBatched(ctx, 'dbm_query_stats', sql`ts < ${cut('queryStats')}`),
    instanceStats: await deleteBatched(ctx, 'dbm_instance_stats', sql`ts < ${cut('instanceStats')}`),
    plans: await deleteBatched(ctx, 'dbm_plans', sql`last_seen_at < ${cut('plans')}`),
    // a normalized query goes once nothing has seen it for the retention period
    queries: await deleteBatched(ctx, 'dbm_queries', sql`last_seen_at < ${cut('queries')}`),
    monitorResults: await deleteBatched(ctx, 'dbm_monitor_results', sql`ts < ${cut('monitorResults')}`),
    recommendations: await deleteBatched(ctx, 'dbm_recommendations', sql`status = 'resolved' AND resolved_at < ${cut('recommendations')}`),
  };
}
