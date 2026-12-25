// Writes out what the hot-path hooks counted in memory (hooks.ts): metric points per ingest key,
// which key sends which metric, query usage per metric and series cap hits. Runs on every instance
// (each one counts its own traffic); a failed write puts the counters back for the next flush.
import { inArray, sql, type SQL } from 'drizzle-orm';
import { metricCapHits, metricKeyUsage, metricQueryUsage, metricSeriesCaps, usageEvents } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { dayOf, HOUR_MS } from '../../shared/metering';
import { chunk } from '../metrics/db';
import { ingestKeyNames } from './billing';
import { writeUsage } from './collect';
import { getSettings } from './config';
import { drainMeterState, KEY_SAMPLE_STRIDE, restoreMeterState, type DrainedMeterState } from './hooks';

export interface FlushResult {
  points: number;
  metrics: number;
  queries: number;
  capHits: number;
}

function isEmpty(d: DrainedMeterState): boolean {
  return !d.keyPoints.length && !d.keyMetrics.length && !d.queries.length && !d.capHits.length;
}

/** Writes the counters accumulated by the hooks since the last flush. */
export async function flushMeter(ctx: Pick<Ctx, 'db' | 'log'>, now = Date.now()): Promise<FlushResult> {
  const drained = drainMeterState(ctx.db);
  const result: FlushResult = { points: 0, metrics: drained.keyMetrics.length, queries: drained.queries.length, capHits: drained.capHits.length };
  if (isEmpty(drained)) return result;
  try {
    await writeDrained(ctx, drained, now);
  } catch (err) {
    restoreMeterState(ctx.db, drained);
    throw err;
  }
  result.points = drained.keyPoints.reduce((a, b) => a + b.points, 0);
  return result;
}

async function writeDrained(ctx: Pick<Ctx, 'db' | 'log'>, d: DrainedMeterState, now: number): Promise<void> {
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const day = dayOf(now);
  if (d.keyPoints.length) {
    const settings = await getSettings(ctx);
    await writeUsage(
      ctx,
      d.keyPoints.map((k) => ({ hour, product: 'metric_points', ingestKey: k.key, quantity: k.points })),
      'add',
      settings.attributionTags,
    );
  }
  for (const part of chunk(d.keyMetrics, 500)) {
    await ctx.db
      .insert(metricKeyUsage)
      .values(part.map((m) => ({ day, metric: m.metric, ingestKey: m.key, points: m.samples * KEY_SAMPLE_STRIDE })))
      .onConflictDoUpdate({
        target: [metricKeyUsage.day, metricKeyUsage.metric, metricKeyUsage.ingestKey],
        set: { points: sql`${metricKeyUsage.points} + excluded.points` },
      });
  }
  for (const part of chunk(d.queries, 200)) {
    await ctx.db
      .insert(metricQueryUsage)
      .values(
        part.map((q) => ({
          day,
          metric: q.metric,
          queries: q.queries,
          tags: q.tags,
          aggregations: q.aggregations,
          lastQueriedAt: new Date(q.last),
        })),
      )
      .onConflictDoUpdate({
        target: [metricQueryUsage.day, metricQueryUsage.metric],
        set: {
          queries: sql`${metricQueryUsage.queries} + excluded.queries`,
          tags: sql`${mergeCounts(sql`${metricQueryUsage.tags}`, sql`excluded.tags`)}`,
          aggregations: sql`${mergeCounts(sql`${metricQueryUsage.aggregations}`, sql`excluded.aggregations`)}`,
          lastQueriedAt: sql`greatest(${metricQueryUsage.lastQueriedAt}, excluded.last_queried_at)`,
        },
      });
  }
  if (d.capHits.length) await writeCapHits(ctx, d, hour);
}

/** Adds two jsonb objects of counters key by key. */
function mergeCounts(a: SQL, b: SQL): SQL {
  return sql`(select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) from (
      select k, sum(v::numeric) as v from (
        select key as k, value as v from jsonb_each_text(${a})
        union all select key as k, value as v from jsonb_each_text(${b})
      ) u group by k
    ) s)`;
}

async function writeCapHits(ctx: Pick<Ctx, 'db' | 'log'>, d: DrainedMeterState, hour: number): Promise<void> {
  // Caps deleted since the hits were counted are skipped (their hit rows cascade away anyway).
  const ids = [...new Set(d.capHits.map((h) => h.capId))];
  const caps = await ctx.db.select({ id: metricSeriesCaps.id, scope: metricSeriesCaps.scope, target: metricSeriesCaps.target, maxSeries: metricSeriesCaps.maxSeries, policy: metricSeriesCaps.policy }).from(metricSeriesCaps).where(inArray(metricSeriesCaps.id, ids));
  const byId = new Map(caps.map((c) => [c.id, c]));
  const keyNames = caps.some((c) => c.scope === 'key' && c.target !== '*') ? await ingestKeyNames(ctx) : new Map<string, string>();
  const at = new Date(hour);
  for (const h of d.capHits) {
    const cap = byId.get(h.capId);
    if (!cap) continue;
    const metrics = Object.fromEntries(
      Object.entries(h.metrics)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50),
    );
    await ctx.db
      .insert(metricCapHits)
      .values({ capId: h.capId, hour: at, dropped: h.dropped, aggregated: h.aggregated, blockedSeries: h.blockedSeries, metrics, examples: h.examples, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [metricCapHits.capId, metricCapHits.hour],
        set: {
          dropped: sql`${metricCapHits.dropped} + excluded.dropped`,
          aggregated: sql`${metricCapHits.aggregated} + excluded.aggregated`,
          blockedSeries: sql`greatest(${metricCapHits.blockedSeries}, excluded.blocked_series)`,
          metrics: sql`${mergeCounts(sql`${metricCapHits.metrics}`, sql`excluded.metrics`)}`,
          examples: sql`case when jsonb_array_length(${metricCapHits.examples}) >= 5 then ${metricCapHits.examples} else excluded.examples end`,
          updatedAt: new Date(),
        },
      });
    const what = cap.scope === 'metric' ? `metric ${cap.target}` : cap.target === '*' ? 'an ingest key (default per-key cap)' : `ingest key ${keyNames.get(cap.target) ?? cap.target}`;
    const verb = cap.policy === 'aggregate' ? 'folded into an overflow series' : 'dropped';
    const top = Object.keys(metrics).slice(0, 3);
    await ctx.db
      .insert(usageEvents)
      .values({
        kind: 'cap_hit',
        severity: 'warning',
        title: `Series cap of ${cap.maxSeries.toLocaleString('en-US')} reached for ${what}: new series are ${verb}`,
        product: 'custom_metrics',
        metric: cap.scope === 'metric' ? cap.target : (top[0] ?? null),
        capId: cap.id,
        details: { scope: cap.scope, target: cap.target, maxSeries: cap.maxSeries, policy: cap.policy, hour: at.toISOString(), topMetrics: top, examples: h.examples.slice(0, 3) },
        // One entry a day: the cap's own page has the hourly counts.
        dedupKey: `cap_hit:${cap.id}:${at.toISOString().slice(0, 10)}`,
      })
      .onConflictDoNothing();
  }
}
