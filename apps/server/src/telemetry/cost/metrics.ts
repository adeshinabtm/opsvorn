// Daily cost as the `cost.amortized` metric (kind count, one point per UTC day and tag set) so
// dashboards, notebooks and metric monitors can use cost like any other metric.
//
// Bills are restated for days after the fact, so each sync writes only the difference with what
// was written before (kept in cost_metric_days). Each revision of a day lands in its own 5-minute
// window of that day: windows already rolled up are never recomputed from partial raw points.
import { gte, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { costMetricDays } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { COST_DAY_MS, dayMs, dayOf } from '../../shared/cost';
import { computeMetricRollups } from '../metrics/rollups';
import { ingestMetrics } from '../metrics/store';
import { getTelemetryRetention } from '../retention';
import type { MetricSample } from '../types';
import { costBounds } from './data';
import { fromSql, joinsFor, num, valueSql } from './sqlbase';

export const COST_METRIC_NAME = 'cost.amortized';
/** Series per day; smaller ones are folded into cloud_service:other. */
export const MAX_SERIES_PER_DAY = 2000;
const WINDOW_MS = 300_000;
const WINDOWS_PER_DAY = COST_DAY_MS / WINDOW_MS;
const EPSILON = 1e-6;

const TAG_COLUMNS = ['provider', 'account', 'cloud_service', 'region', 'team', 'service'] as const;

/** Canonical key of a tag set (empty values left out). */
export function tagKey(tags: Record<string, string>): string {
  return JSON.stringify(
    Object.keys(tags)
      .filter((k) => tags[k])
      .sort()
      .map((k) => [k, tags[k]]),
  );
}

const tagsOfKey = (key: string): Record<string, string> => Object.fromEntries(JSON.parse(key) as [string, string][]);

/** Keeps the largest series of a day and folds the rest into one "other" series per provider. */
export function capSeries(values: Map<string, number>, max = MAX_SERIES_PER_DAY): Map<string, number> {
  if (values.size <= max) return values;
  const sorted = [...values.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  // Room for one "other" series per provider keeps the result within `max`.
  const providers = new Set(sorted.map(([key]) => tagsOfKey(key).provider ?? '')).size;
  const keep = Math.max(1, max - providers);
  const out = new Map(sorted.slice(0, keep));
  for (const [key, v] of sorted.slice(keep)) {
    const tags = tagsOfKey(key);
    const other = tagKey({ provider: tags.provider ?? '', cloud_service: 'other' });
    out.set(other, (out.get(other) ?? 0) + v);
  }
  return out;
}

export interface MetricSyncResult {
  days: number;
  samples: number;
  rejected: number;
}

/** Brings cost.amortized up to date for the days still kept by metric rollup retention. */
export async function syncCostMetrics(ctx: Ctx, opts: { now?: number } = {}): Promise<MetricSyncResult> {
  return ctx.mutex.run('cost:metrics', async () => {
    const now = opts.now ?? Date.now();
    const retention = await getTelemetryRetention(ctx);
    const keepFrom = dayOf(now - (retention.metricsRollupDays - 1) * COST_DAY_MS);
    const bounds = await costBounds(ctx);
    const stored = await ctx.db.select().from(costMetricDays).where(gte(costMetricDays.day, keepFrom));
    const storedByDay = new Map(stored.map((s) => [s.day, s]));

    const current = new Map<string, Map<string, number>>();
    if (bounds.last && bounds.last >= keepFrom) {
      const from = bounds.first && bounds.first > keepFrom ? bounds.first : keepFrom;
      const joins = joinsFor('team', 'opsvorn_service');
      const list = rows<Record<(typeof TAG_COLUMNS)[number], string> & { day: string; cost: number | string }>(
        await ctx.db.execute(sql`
          select ci.day::text as day, ci.provider, coalesce(nullif(ci.sub_account_id, ''), ci.billing_account_id) as account,
            ci.service as cloud_service, ci.region, coalesce(ts.target, ci.team, '') as team, coalesce(s.name, '') as service,
            sum(${valueSql('effective', joins)}) as cost
          from ${fromSql(joins)}
          left join services s on s.id::text = coalesce(ss.target, ci.service_id::text)
          where ci.day between ${from}::date and ${bounds.last}::date
          group by 1, 2, 3, 4, 5, 6, 7`),
      );
      for (const r of list) {
        const tags: Record<string, string> = {};
        for (const c of TAG_COLUMNS) if (r[c]) tags[c] = r[c];
        const key = tagKey(tags);
        let day = current.get(r.day);
        if (!day) current.set(r.day, (day = new Map()));
        day.set(key, (day.get(key) ?? 0) + num(r.cost));
      }
    }

    const samples: MetricSample[] = [];
    const updates: { day: string; values: Record<string, number>; revision: number }[] = [];
    for (const day of new Set([...current.keys(), ...storedByDay.keys()])) {
      const next = capSeries(current.get(day) ?? new Map());
      const prev = storedByDay.get(day);
      const before = prev?.values ?? {};
      const revision = (prev?.revision ?? -1) + 1;
      const ts = dayMs(day) + (revision % WINDOWS_PER_DAY) * WINDOW_MS;
      let changed = false;
      for (const key of new Set([...next.keys(), ...Object.keys(before)])) {
        const delta = (next.get(key) ?? 0) - (before[key] ?? 0);
        if (Math.abs(delta) < EPSILON) continue;
        changed = true;
        samples.push({ name: COST_METRIC_NAME, kind: 'count', timestamp: ts, value: delta, tags: tagsOfKey(key), unit: 'dollar' });
      }
      if (changed) {
        const values: Record<string, number> = {};
        for (const [k, v] of next) if (Math.abs(v) >= EPSILON) values[k] = v;
        updates.push({ day, values, revision });
      }
    }
    if (!samples.length) return { days: 0, samples: 0, rejected: 0 };

    const res = await ingestMetrics(ctx, samples, { maxPastMs: (retention.metricsRollupDays + 1) * COST_DAY_MS, now });
    for (const u of updates) {
      await ctx.db
        .insert(costMetricDays)
        .values({ day: u.day, values: u.values, revision: u.revision, updatedAt: new Date(now) })
        .onConflictDoUpdate({ target: costMetricDays.day, set: { values: u.values, revision: u.revision, updatedAt: new Date(now) } });
    }
    await ctx.db.delete(costMetricDays).where(sql`${costMetricDays.day} < ${keepFrom}::date`);
    for (let i = 0; i < 50; i++) {
      const run = await computeMetricRollups(ctx, { maxWindows: 500 });
      if (run.windows < 500) break;
    }
    return { days: updates.length, samples: res.accepted, rejected: res.rejected };
  });
}
