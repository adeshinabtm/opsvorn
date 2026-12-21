// dsm.retention: trims the data streams tables (fixed windows, see docs/data-streams.md "Limits").
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { HOUR_MS, iso } from './sql';

const DAY_MS = 24 * HOUR_MS;

export const DSM_RETENTION = {
  /** Linking state: late spans still link within this window. */
  checkpointsMs: 6 * HOUR_MS,
  minuteStatsMs: 3 * DAY_MS,
  hourStatsMs: 30 * DAY_MS,
  /** Offsets, lag and depth observations (long-term lag history lives in data_streams.* metrics). */
  backlogMs: 2 * DAY_MS,
  ddPendingMs: HOUR_MS,
  ddHashesMs: 7 * DAY_MS,
  samplesMs: 3 * DAY_MS,
  samplesPerTopic: 50,
  pathwaysMs: 30 * DAY_MS,
} as const;

export async function pruneDataStreams(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<void> {
  const before = (age: number) => sql`${iso(now - age)}::timestamptz`;
  const r = DSM_RETENTION;
  await ctx.db.execute(sql`delete from dsm_checkpoints where ingested_at < ${before(r.checkpointsMs)}`);
  await ctx.db.execute(sql`delete from dsm_stats where res = 60 and ts < ${before(r.minuteStatsMs)}`);
  await ctx.db.execute(sql`delete from dsm_stats where res = 3600 and ts < ${before(r.hourStatsMs)}`);
  await ctx.db.execute(sql`delete from dsm_backlog where ts < ${before(r.backlogMs)}`);
  await ctx.db.execute(sql`delete from dsm_dd_pending where received_at < ${before(r.ddPendingMs)}`);
  await ctx.db.execute(sql`delete from dsm_dd_hashes where last_seen < ${before(r.ddHashesMs)}`);
  await ctx.db.execute(sql`
    delete from dsm_message_samples where at < ${before(r.samplesMs)} or id in (
      select id from (select id, row_number() over (partition by system, topic order by at desc, id desc) as rn from dsm_message_samples) x
      where x.rn > ${r.samplesPerTopic})`);
  await ctx.db.execute(sql`delete from dsm_pathways where last_seen < ${before(r.pathwaysMs)}`);
  await ctx.db.execute(sql`delete from dsm_schemas where last_seen < ${before(r.pathwaysMs)}`);
}
