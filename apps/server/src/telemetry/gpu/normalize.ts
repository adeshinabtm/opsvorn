// The DCGM normalizer (leader loop): reads the DCGM exporter series written by any intake path since
// the last pass and turns them into inventory updates, gpu.* metrics and usage buckets. A watermark
// in settings (gpu.dcgm.watermark) makes every 10-second bucket count once.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { getSetting, setSetting } from '../../engine/context';
import { chunk, idList, num, query } from '../metrics/db';
import { type DcgmSeries, isDcgmMetric, samplesFromDcgmSeries } from './dcgm';
import { recordGpuSamples } from './inventory';

export const WATERMARK_KEY = 'gpu.dcgm.watermark';
/** Points younger than this may still be arriving. */
const LAG_MS = 30_000;
const BUCKET_MS = 10_000;
/** After an outage only the most recent half hour is normalized. */
const MAX_BACKLOG_MS = 30 * 60_000;
const FIRST_LOOKBACK_MS = 5 * 60_000;
/** Backlogs are split into usage-sized slices so each 5-minute bucket gets its own sample. */
const SLICE_MS = 5 * 60_000;

export interface NormalizeResult {
  from: number;
  to: number;
  series: number;
  gpus: number;
}

/** DCGM metric names and kinds, from the metric catalog (small, unlike metric_series). */
async function dcgmMetrics(ctx: Ctx): Promise<Map<string, string>> {
  const rows = await query<{ name: string; type: string }>(ctx, sql`select name, type from metric_metadata where name like '%DCGM%'`);
  return new Map(rows.filter((r) => isDcgmMetric(r.name)).map((r) => [r.name, r.type]));
}

/** Normalizes DCGM points in [watermark, now − 30 s). Safe to call at any time (tests, the demo). */
export async function normalizeDcgm(ctx: Ctx, now = Date.now()): Promise<NormalizeResult> {
  const end = Math.floor((now - LAG_MS) / BUCKET_MS) * BUCKET_MS;
  const saved = await getSetting<unknown>(ctx.db, WATERMARK_KEY, null);
  let from = typeof saved === 'number' && Number.isFinite(saved) ? saved : end - FIRST_LOOKBACK_MS;
  if (from < end - MAX_BACKLOG_MS) from = end - MAX_BACKLOG_MS;
  const result: NormalizeResult = { from, to: end, series: 0, gpus: 0 };
  const gpus = new Set<string>();
  if (from >= end) return result;

  const kinds = await dcgmMetrics(ctx);
  if (kinds.size) {
    const series = await query<{ id: unknown; name: string; tags: Record<string, string> | null; host: string | null }>(
      ctx,
      sql`select id, name, tags, host from metric_series
          where name = any(string_to_array(${[...kinds.keys()].join(',')}, ','))
            and last_seen_at >= ${new Date(from - 3_600_000).toISOString()}::timestamptz`,
    );
    const byId = new Map(series.map((s) => [num(s.id), s]));
    for (let sliceFrom = from; sliceFrom < end; sliceFrom += SLICE_MS) {
      const sliceTo = Math.min(end, sliceFrom + SLICE_MS);
      const window: DcgmSeries[] = [];
      for (const ids of chunk([...byId.keys()], 5000)) {
        const points = await query<{ series_id: unknown; s: unknown; t: unknown; last: unknown }>(
          ctx,
          sql`select series_id, sum(sum) as s, extract(epoch from max(ts)) * 1000 as t, (array_agg(last order by ts desc))[1] as last
              from metric_points
              where series_id = any(string_to_array(${idList(ids)}, ',')::bigint[])
                and ts >= ${new Date(sliceFrom).toISOString()}::timestamptz and ts < ${new Date(sliceTo).toISOString()}::timestamptz
              group by series_id`,
        );
        for (const p of points) {
          const s = byId.get(num(p.series_id));
          if (!s) continue;
          window.push({ name: s.name, kind: kinds.get(s.name) ?? 'gauge', tags: s.tags ?? {}, host: s.host, last: num(p.last), sum: num(p.s), ts: num(p.t) });
        }
      }
      result.series += window.length;
      const samples = samplesFromDcgmSeries(window);
      if (samples.length) await recordGpuSamples(ctx, samples, { now });
      for (const sample of samples) gpus.add(sample.uuid);
    }
  }
  await setSetting(ctx.db, WATERMARK_KEY, end);
  result.gpus = gpus.size;
  return result;
}
