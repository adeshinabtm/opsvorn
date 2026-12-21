// Profile retention: profiles, span samples and rollups follow profilesDays; frames and stacks no
// upload referenced for longer than that are garbage collected.
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { MetricsDb } from '../metrics/db';
import { getTelemetryRetention } from '../retention';
import { DAY, epochDay, forgetProfileRetention, resetProfileIdCaches } from './store';

const DELETE_BATCH = 5000;
/** Upper bound of batches per table and run so one pass never monopolizes the database. */
const MAX_DELETE_BATCHES = 200;
/**
 * Frames and stacks are kept this many days beyond the retention: an upload refreshes the seen day
 * of everything it references (at most once a day per process), and may start up to the retention
 * before it was written.
 */
const GC_SLACK_DAYS = 2;

async function deleteBatched(ctx: MetricsDb, table: string, where: SQL): Promise<number> {
  const t = sql.raw(table);
  let total = 0;
  for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
    const res = await ctx.db.execute(sql`delete from ${t} where ctid in (select ctid from ${t} where ${where} limit ${DELETE_BATCH}) returning 1 as x`);
    const n = rows(res).length;
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

export interface ProfileRetentionResult {
  profiles: number;
  spanSamples: number;
  rollups: number;
  stacks: number;
  frames: number;
}

export async function applyProfileRetention(ctx: MetricsDb, now = Date.now()): Promise<ProfileRetentionResult> {
  forgetProfileRetention(ctx);
  const { profilesDays } = await getTelemetryRetention(ctx);
  const cut = sql`${new Date(now - profilesDays * DAY).toISOString()}::timestamptz`;
  const gcDay = epochDay(now) - profilesDays - GC_SLACK_DAYS;
  const result: ProfileRetentionResult = {
    spanSamples: await deleteBatched(ctx, 'profile_span_samples', sql`ts < ${cut}`),
    profiles: await deleteBatched(ctx, 'profiles', sql`start < ${cut}`),
    rollups: await deleteBatched(ctx, 'profile_rollups', sql`bucket < ${cut}`),
    stacks: await deleteBatched(ctx, 'profile_stacks', sql`seen_day < ${gcDay}`),
    frames: await deleteBatched(ctx, 'profile_frames', sql`seen_day < ${gcDay}`),
  };
  if (result.stacks || result.frames) resetProfileIdCaches(ctx);
  return result;
}
