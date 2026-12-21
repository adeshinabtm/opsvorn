// Background maintenance for the metric store: 5-minute rollups and retention.
import { sql } from 'drizzle-orm';
import { ROLLUP_BUCKET_MS } from '../../shared/metrics';
import { getTelemetryRetention } from '../retention';
import { idList, num, query, type MetricsDb } from './db';

const DAY = 86_400_000;
/** Contiguous windows recomputed by one statement. */
const WINDOWS_PER_STATEMENT = 12;
const DELETE_BATCH = 5000;
const MAX_DELETE_BATCHES = 40;

export interface RollupRun {
  windows: number;
}

/**
 * Recomputes the 5-minute rollups of every window queued by writes (oldest first). Each window is
 * rebuilt from its raw points, so re-running is idempotent and late points are folded in.
 */
export async function computeMetricRollups(ctx: MetricsDb, opts: { maxWindows?: number } = {}): Promise<RollupRun> {
  const max = Math.max(1, Math.min(opts.maxWindows ?? 200, 100_000));
  // The run start travels as text: JS dates would truncate microseconds and skip fresh marks.
  const [clock] = await query<{ now: string }>(ctx, sql`select now()::text as now`);
  const runStart = sql`${clock!.now}::timestamptz`;
  const queued = await query<{ bucket: Date | string }>(
    ctx,
    sql`select bucket from metric_rollup_queue where marked_at <= ${runStart} order by bucket limit ${max}`,
  );
  if (!queued.length) return { windows: 0 };
  const windows = queued.map((r) => new Date(r.bucket).getTime());

  // contiguous runs of queued windows, at most WINDOWS_PER_STATEMENT each
  const ranges: Array<{ from: number; to: number }> = [];
  for (const w of windows) {
    const last = ranges[ranges.length - 1];
    if (last && w === last.to && (w - last.from) / ROLLUP_BUCKET_MS < WINDOWS_PER_STATEMENT) last.to = w + ROLLUP_BUCKET_MS;
    else ranges.push({ from: w, to: w + ROLLUP_BUCKET_MS });
  }

  const seconds = ROLLUP_BUCKET_MS / 1000;
  const window = sql.raw(`to_timestamp((floor(extract(epoch from p.ts) / ${seconds}) * ${seconds})::float8)`);
  for (const range of ranges) {
    const from = new Date(range.from);
    const to = new Date(range.to);
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into metric_rollups (series_id, ts, count, sum, min, max, last, bins)
        select p.series_id, ${window}, sum(p.count), sum(p.sum), min(p.min), max(p.max), (array_agg(p.last order by p.ts desc))[1], null
        from metric_points p
        where p.ts >= ${from} and p.ts < ${to}
        group by 1, 2
        on conflict (series_id, ts) do update set
          count = excluded.count, sum = excluded.sum, min = excluded.min, max = excluded.max, last = excluded.last, bins = null`);
      await tx.execute(sql`
        update metric_rollups r set bins = x.bins
        from (
          select series_id, w, jsonb_object_agg(k, n) as bins
          from (
            select p.series_id, ${window} as w, e.key as k, sum(e.value::float8) as n
            from metric_points p cross join lateral jsonb_each_text(p.bins) e
            where p.ts >= ${from} and p.ts < ${to} and p.bins is not null
            group by 1, 2, 3
          ) y
          group by 1, 2
        ) x
        where r.series_id = x.series_id and r.ts = x.w`);
    });
  }

  const dates = windows.map((w) => new Date(w).toISOString());
  await ctx.db.execute(sql`delete from metric_rollup_queue where bucket = any(${`{${dates.join(',')}}`}::timestamptz[]) and marked_at <= ${runStart}`);
  return { windows: windows.length };
}

export interface RetentionRun {
  points: number;
  rollups: number;
  series: number;
}

/** Deletes raw points, rollups and idle series past their retention, in bounded batches. */
export async function applyMetricRetention(ctx: MetricsDb, opts: { now?: number } = {}): Promise<RetentionRun> {
  const now = opts.now ?? Date.now();
  const retention = await getTelemetryRetention(ctx);
  const rawCut = new Date(now - retention.metricsRawDays * DAY);
  const rollupCut = new Date(now - retention.metricsRollupDays * DAY);
  const seriesCut = new Date(now - Math.max(retention.metricsRawDays, retention.metricsRollupDays) * DAY);

  const drain = async (statement: () => ReturnType<typeof sql>, batch: number) => {
    let total = 0;
    for (let i = 0; i < MAX_DELETE_BATCHES; i++) {
      const [r] = await query<{ n: unknown }>(ctx, statement());
      const n = num(r?.n);
      total += n;
      if (n < batch) break;
    }
    return total;
  };

  const points = await drain(
    () => sql`with d as (
      delete from metric_points where (series_id, ts) in (select series_id, ts from metric_points where ts < ${rawCut} limit ${DELETE_BATCH})
      returning 1) select count(*) as n from d`,
    DELETE_BATCH,
  );
  const rollups = await drain(
    () => sql`with d as (
      delete from metric_rollups where (series_id, ts) in (select series_id, ts from metric_rollups where ts < ${rollupCut} limit ${DELETE_BATCH})
      returning 1) select count(*) as n from d`,
    DELETE_BATCH,
  );
  const series = await drain(
    () => sql`with d as (
      delete from metric_series where id in (select id from metric_series where last_seen_at < ${seriesCut} limit 1000)
      returning 1) select count(*) as n from d`,
    1000,
  );
  await ctx.db.execute(sql`delete from metric_rollup_queue where bucket < ${rawCut}`);
  return { points, rollups, series };
}

/** Series ids as one bigint[] parameter. */
export function seriesIdArray(ids: number[]) {
  return sql`string_to_array(${idList(ids)}, ',')::bigint[]`;
}
