// Metrics without Limits and cardinality governance: the cardinality explorer (active and new
// series per metric), metric detail (tag key cardinality, growth, ingest keys, references), daily
// snapshots with spike alerts, unused metric detection, the tag recommender and tag configuration
// previews (series before and after, dashboards and monitors that would lose a tag).
import { and, eq, gte, sql, type SQL } from 'drizzle-orm';
import { dashboards, metricCardinalityDaily, metricTagConfigs, monitors, usageEvents } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { notifyChannels, noticeMessage } from '../../notify/send';
import { withAllPowerpacks } from '../../dashboards/powerpacks';
import { applyVariables, flattenWidgets, variableRefs, type Widget } from '../../shared/dashboards';
import {
  DAY_MS,
  dayOf,
  isCustomMetric,
  OVERFLOW_TAG,
  tagIndexed,
  type MetricCardinalityRow,
  type MetricDetail,
  type MetricTagConfigRow,
  type MetricTagMode,
  type MetricUsageRef,
  type TagConfigPreview,
  type TagRecommendation,
  type UnusedMetricRow,
} from '../../shared/metering';
import { metricQueries, tryParseMetricExpression, type MetricQueryNode } from '../../shared/metrics-query';
import { num, query } from '../metrics/db';
import { ingestKeyNames } from './billing';
import { getSettings, priceMap, refreshWriteRules } from './config';
import { queryTagKeys } from './hooks';
import { catalogProduct } from './sources';

type Db = Pick<Ctx, 'db'>;

/** Window for "active" series. */
export const ACTIVE_WINDOW_MS = DAY_MS;
/** Kept by every recommendation (the overflow marker of capped series included). */
const ALWAYS_KEEP = ['service', 'env', 'team', OVERFLOW_TAG];

// ---------------------------------------------------------------- shared lookups

/** Monthly price of one custom metric series (custom_metrics is priced per block of series). */
export async function seriesPrice(ctx: Db): Promise<number> {
  const product = catalogProduct('custom_metrics');
  if (!product) return 0;
  const price = (await priceMap(ctx)).get('custom_metrics');
  return (price ? (price.onDemandPrice ?? price.unitPrice) : 0) / product.blockSize;
}

function configRow(c: typeof metricTagConfigs.$inferSelect): MetricTagConfigRow {
  return {
    metric: c.metric,
    mode: c.mode === 'block' ? 'block' : 'allow',
    tags: c.tags,
    percentiles: c.percentiles,
    enabled: c.enabled,
    seriesBefore: c.seriesBefore,
    seriesAfter: c.seriesAfter,
    updatedAt: c.updatedAt.toISOString(),
  };
}

export async function listTagConfigs(ctx: Db): Promise<MetricTagConfigRow[]> {
  return (await ctx.db.select().from(metricTagConfigs).orderBy(metricTagConfigs.metric)).map(configRow);
}

/** Query nodes of a metric query text, with template variables replaced by a placeholder value. */
export function metricQueryNodes(text: string): MetricQueryNode[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const vars = variableRefs(text);
  const resolved = vars.length ? applyVariables(text, 'metrics', Object.fromEntries(vars.map((v) => [v, 'v']))) : text;
  const parsed = tryParseMetricExpression(resolved);
  return parsed.ok ? metricQueries(parsed.expr) : [];
}

interface RawQuery {
  source?: unknown;
  query?: unknown;
}

function metricTexts(queries: unknown): string[] {
  if (!Array.isArray(queries)) return [];
  return (queries as RawQuery[]).filter((q) => q && q.source === 'metrics' && typeof q.query === 'string').map((q) => q.query as string);
}

/** Dashboards and monitors per metric, with the tags each one filters or groups by. */
export async function metricRefs(ctx: Db): Promise<Map<string, Array<Omit<MetricUsageRef, 'broken'>>>> {
  const out = new Map<string, Array<Omit<MetricUsageRef, 'broken'>>>();
  const add = (kind: MetricUsageRef['kind'], id: string, name: string, texts: string[]) => {
    const perMetric = new Map<string, Set<string>>();
    for (const t of texts) {
      for (const node of metricQueryNodes(t)) {
        const tags = perMetric.get(node.metric) ?? new Set<string>();
        for (const k of queryTagKeys(node)) tags.add(k);
        perMetric.set(node.metric, tags);
      }
    }
    for (const [metric, tags] of perMetric) {
      const list = out.get(metric) ?? [];
      list.push({ kind, id, name, tags: [...tags].sort() });
      out.set(metric, list);
    }
  };
  const [dash, mons] = await Promise.all([
    ctx.db.select({ id: dashboards.id, title: dashboards.title, widgets: dashboards.widgets }).from(dashboards),
    ctx.db.select({ id: monitors.id, name: monitors.name, config: monitors.config }).from(monitors),
  ]);
  for (const d of await withAllPowerpacks(ctx.db, dash as unknown as Array<{ id: string; title: string; widgets: Widget[] }>)) {
    const texts: string[] = [];
    for (const w of flattenWidgets(d.widgets)) texts.push(...metricTexts((w.options as { queries?: unknown } | null)?.queries));
    if (texts.length) add('dashboard', d.id, d.title, texts);
  }
  for (const m of mons) {
    const texts = metricTexts((m.config as { queries?: unknown } | null)?.queries);
    if (texts.length) add('monitor', m.id, m.name, texts);
  }
  return out;
}

/** Recorded query usage per metric over the last `days` days. */
async function queryUsage(ctx: Db, days: number, metric?: string): Promise<Map<string, { queries: number; last: number; tags: Record<string, number>; aggregations: Record<string, number> }>> {
  const since = dayOf(Date.now() - days * DAY_MS);
  const rows = await ctx.db.execute(
    sql`select metric, queries, tags, aggregations, last_queried_at from metric_query_usage where day >= ${since}${metric ? sql` and metric = ${metric}` : sql``}`,
  );
  const out = new Map<string, { queries: number; last: number; tags: Record<string, number>; aggregations: Record<string, number> }>();
  for (const r of rowsOf(rows)) {
    const m = String(r.metric);
    const cur = out.get(m) ?? { queries: 0, last: 0, tags: {}, aggregations: {} };
    cur.queries += num(r.queries);
    const last = r.last_queried_at instanceof Date ? r.last_queried_at.getTime() : Date.parse(String(r.last_queried_at));
    if (Number.isFinite(last)) cur.last = Math.max(cur.last, last);
    for (const [k, v] of Object.entries(jsonObject(r.tags))) cur.tags[k] = (cur.tags[k] ?? 0) + num(v);
    for (const [k, v] of Object.entries(jsonObject(r.aggregations))) cur.aggregations[k] = (cur.aggregations[k] ?? 0) + num(v);
    out.set(m, cur);
  }
  return out;
}

function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return ((res as { rows?: Array<Record<string, unknown>> }).rows ?? []) as Array<Record<string, unknown>>;
}

function jsonObject(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------- explorer

export interface CardinalityOverview {
  windowHours: number;
  metrics: number;
  totalSeries: number;
  customSeries: number;
  newSeries: number;
  /** Estimated monthly cost of the active custom series. */
  monthlyCost: number;
  rows: MetricCardinalityRow[];
}

export async function cardinalityExplorer(
  ctx: Db,
  opts: { windowHours?: number; search?: string; customOnly?: boolean; limit?: number; sort?: 'series' | 'new' | 'name' } = {},
): Promise<CardinalityOverview> {
  const windowHours = Math.min(24 * 7, Math.max(1, opts.windowHours ?? 24));
  const now = Date.now();
  const since = new Date(now - windowHours * 3_600_000);
  const newSince = new Date(now - DAY_MS);
  const rows = await query<{ name: string; series: unknown; new_series: unknown; type: string | null }>(
    ctx,
    sql`select s.name, count(*)::bigint as series, count(*) filter (where s.created_at >= ${newSince})::bigint as new_series, max(mm.type) as type
        from metric_series s left join metric_metadata mm on mm.name = s.name
        where s.last_seen_at >= ${since} group by s.name`,
  );
  const [configs, usage, price] = await Promise.all([ctx.db.select({ metric: metricTagConfigs.metric }).from(metricTagConfigs), queryUsage(ctx, 90), seriesPrice(ctx)]);
  const configured = new Set(configs.map((c) => c.metric));
  let total = 0;
  let custom = 0;
  let fresh = 0;
  for (const r of rows) {
    const n = num(r.series);
    total += n;
    fresh += num(r.new_series);
    if (isCustomMetric(r.name)) custom += n;
  }
  const search = opts.search?.trim().toLowerCase();
  let list: MetricCardinalityRow[] = rows
    .filter((r) => (!search || r.name.toLowerCase().includes(search)) && (!opts.customOnly || isCustomMetric(r.name)))
    .map((r) => {
      const series = num(r.series);
      const isCustom = isCustomMetric(r.name);
      const last = usage.get(r.name)?.last;
      return {
        metric: r.name,
        series,
        newSeries: num(r.new_series),
        type: r.type,
        share: isCustom ? (custom > 0 ? series / custom : 0) : total > 0 ? series / total : 0,
        configured: configured.has(r.name),
        lastQueriedDays: last ? Math.floor((now - last) / DAY_MS) : null,
        custom: isCustom,
      };
    });
  const sort = opts.sort ?? 'series';
  list.sort((a, b) => (sort === 'name' ? a.metric.localeCompare(b.metric) : sort === 'new' ? b.newSeries - a.newSeries || b.series - a.series : b.series - a.series || a.metric.localeCompare(b.metric)));
  list = list.slice(0, Math.min(1000, Math.max(1, opts.limit ?? 200)));
  return { windowHours, metrics: rows.length, totalSeries: total, customSeries: custom, newSeries: fresh, monthlyCost: custom * price, rows: list };
}

/** Distinct values per tag key of a metric's active series (host included as `host`). */
async function tagCardinality(ctx: Db, metric: string, since: Date): Promise<Map<string, number>> {
  const rows = await query<{ k: string; n: unknown }>(
    ctx,
    sql`select t.k, count(distinct t.v)::bigint as n from metric_series s, jsonb_each_text(s.tags) as t(k, v)
        where s.name = ${metric} and s.last_seen_at >= ${since} group by t.k`,
  );
  const out = new Map(rows.map((r) => [r.k, num(r.n)]));
  if (!out.has('host')) {
    const [h] = await query<{ n: unknown }>(ctx, sql`select count(distinct host)::bigint as n from metric_series where name = ${metric} and last_seen_at >= ${since} and host is not null and host <> ''`);
    if (num(h?.n) > 0) out.set('host', num(h?.n));
  }
  return out;
}

/** Active series of a metric once re-aggregated onto `keep` (host counts as a tag). */
export async function seriesAfter(ctx: Db, metric: string, keep: string[], since: Date): Promise<number> {
  if (!keep.length) {
    const [r] = await query<{ n: unknown }>(ctx, sql`select least(count(*), 1)::bigint as n from metric_series where name = ${metric} and last_seen_at >= ${since}`);
    return num(r?.n);
  }
  const parts: SQL[] = keep.map((k) => (k === 'host' ? sql`coalesce(tags->>'host', host, chr(30))` : sql`coalesce(tags->>${k}, chr(30))`));
  const [r] = await query<{ n: unknown }>(
    ctx,
    sql`select count(distinct concat_ws(chr(31), ${sql.join(parts, sql`, `)}))::bigint as n from metric_series where name = ${metric} and last_seen_at >= ${since}`,
  );
  return num(r?.n);
}

async function activeSeries(ctx: Db, metric: string, since: Date): Promise<{ series: number; newSeries: number; hosts: number }> {
  const [r] = await query<{ series: unknown; new_series: unknown; hosts: unknown }>(
    ctx,
    sql`select count(*)::bigint as series, count(*) filter (where created_at >= ${new Date(Date.now() - DAY_MS)})::bigint as new_series,
          count(distinct host)::bigint as hosts
        from metric_series where name = ${metric} and last_seen_at >= ${since}`,
  );
  return { series: num(r?.series), newSeries: num(r?.new_series), hosts: num(r?.hosts) };
}

export async function metricDetail(ctx: Db, metric: string): Promise<MetricDetail> {
  const now = Date.now();
  const since = new Date(now - ACTIVE_WINDOW_MS);
  const [active, tagCounts, topValues, growth, keys, services, configs, usage, refs, typeRow, price, keyNames] = await Promise.all([
    activeSeries(ctx, metric, since),
    tagCardinality(ctx, metric, since),
    query<{ k: string; v: string; n: unknown }>(
      ctx,
      sql`select k, v, n from (
            select t.k, t.v, count(*)::bigint as n, row_number() over (partition by t.k order by count(*) desc, t.v) as rn
            from metric_series s, jsonb_each_text(s.tags) as t(k, v)
            where s.name = ${metric} and s.last_seen_at >= ${since} group by t.k, t.v
          ) x where rn <= 5`,
    ),
    ctx.db
      .select()
      .from(metricCardinalityDaily)
      .where(and(eq(metricCardinalityDaily.metric, metric), gte(metricCardinalityDaily.day, dayOf(now - 30 * DAY_MS))))
      .orderBy(metricCardinalityDaily.day),
    query<{ ingest_key: string; points: unknown }>(
      ctx,
      sql`select ingest_key, sum(points)::bigint as points from metric_key_usage where metric = ${metric} and day >= ${dayOf(now - 7 * DAY_MS)} group by 1 order by 2 desc limit 20`,
    ),
    query<{ service: string; n: unknown }>(
      ctx,
      sql`select coalesce(tags->>'service', '') as service, count(*)::bigint as n from metric_series where name = ${metric} and last_seen_at >= ${since} group by 1 order by 2 desc limit 20`,
    ),
    ctx.db.select().from(metricTagConfigs).where(eq(metricTagConfigs.metric, metric)),
    queryUsage(ctx, 30, metric),
    metricRefs(ctx),
    query<{ type: string }>(ctx, sql`select type from metric_metadata where name = ${metric}`),
    seriesPrice(ctx),
    ingestKeyNames(ctx),
  ]);
  const config = configs[0] ? configRow(configs[0]) : null;
  const u = usage.get(metric);
  const values = new Map<string, Array<{ value: string; series: number }>>();
  for (const r of topValues) {
    const list = values.get(r.k) ?? [];
    list.push({ value: r.v, series: num(r.n) });
    values.set(r.k, list);
  }
  const growthRows = growth.map((g) => ({ day: g.day, series: g.series, newSeries: g.newSeries }));
  const today = dayOf(now);
  const live = { day: today, series: active.series, newSeries: active.newSeries };
  const idx = growthRows.findIndex((g) => g.day === today);
  if (idx >= 0) growthRows[idx] = { day: today, series: Math.max(growthRows[idx].series, live.series), newSeries: live.newSeries };
  else growthRows.push(live);
  const custom = isCustomMetric(metric);
  const metricRefsList = refs.get(metric) ?? [];
  return {
    metric,
    type: typeRow[0]?.type ?? null,
    custom,
    series: active.series,
    newSeries: active.newSeries,
    hosts: active.hosts,
    tagKeys: [...tagCounts]
      .sort((a, b) => b[1] - a[1])
      .map(([key, n]) => ({
        key,
        values: n,
        indexed: config ? tagIndexed(config, key) : true,
        queried: u?.tags[key] ?? 0,
        topValues: values.get(key) ?? [],
      })),
    growth: growthRows,
    keys: keys.map((k) => ({ key: k.ingest_key, name: k.ingest_key ? (keyNames.get(k.ingest_key) ?? k.ingest_key) : '(no key)', points: num(k.points) })),
    services: services.map((s) => ({ service: s.service, series: num(s.n) })),
    config,
    queries30d: u?.queries ?? 0,
    lastQueriedAt: u?.last ? new Date(u.last).toISOString() : null,
    aggregations: u?.aggregations ?? {},
    refs: metricRefsList.map((r) => ({ ...r, broken: config ? r.tags.filter((t) => !tagIndexed(config, t)) : [] })),
    monthlyCost: custom ? active.series * price : 0,
  };
}

// ---------------------------------------------------------------- snapshots and spikes

/** Records today's cardinality per metric (the day's high-water mark), with tag values for the largest. */
export async function snapshotCardinality(ctx: Db, now = Date.now()): Promise<number> {
  const day = dayOf(now);
  const dayStart = new Date(Date.parse(`${day}T00:00:00Z`));
  const res = await ctx.db.execute(sql`
    insert into metric_cardinality_daily (day, metric, series, new_series, tag_values, updated_at)
    select ${day}, name, count(*)::int, (count(*) filter (where created_at >= ${dayStart}))::int, '{}'::jsonb, now()
    from metric_series where last_seen_at >= ${dayStart} group by name
    on conflict (day, metric) do update set
      series = greatest(metric_cardinality_daily.series, excluded.series),
      new_series = greatest(metric_cardinality_daily.new_series, excluded.new_series),
      updated_at = now()
    returning metric`);
  const top = await query<{ metric: string }>(ctx, sql`select metric from metric_cardinality_daily where day = ${day} order by series desc limit 20`);
  for (const { metric } of top) {
    const counts = await tagCardinality(ctx, metric, dayStart);
    await ctx.db
      .update(metricCardinalityDaily)
      .set({ tagValues: Object.fromEntries(counts) })
      .where(and(eq(metricCardinalityDaily.day, day), eq(metricCardinalityDaily.metric, metric)));
  }
  return rowsOf(res).length;
}

export interface CardinalitySpike {
  metric: string;
  series: number;
  baseline: number;
  topTag: string | null;
}

/** Metrics whose active series today are well above the median of the previous seven days. */
export async function findCardinalitySpikes(ctx: Db, now = Date.now()): Promise<CardinalitySpike[]> {
  const settings = await getSettings(ctx);
  const today = dayOf(now);
  const rows = await ctx.db
    .select()
    .from(metricCardinalityDaily)
    .where(gte(metricCardinalityDaily.day, dayOf(now - 7 * DAY_MS)));
  const byMetric = new Map<string, { today: typeof rows[number] | null; history: number[] }>();
  for (const r of rows) {
    const e = byMetric.get(r.metric) ?? { today: null, history: [] };
    if (r.day === today) e.today = r;
    else e.history.push(r.series);
    byMetric.set(r.metric, e);
  }
  const spikes: CardinalitySpike[] = [];
  for (const [metric, e] of byMetric) {
    if (!e.today || e.history.length < 3) continue;
    const sorted = e.history.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const baseline = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const series = e.today.series;
    if (series >= Math.max(1, baseline) * settings.cardinalitySpikeFactor && series - baseline >= settings.cardinalitySpikeMinSeries) {
      const tv = Object.entries(e.today.tagValues ?? {}).sort((a, b) => Number(b[1]) - Number(a[1]));
      spikes.push({ metric, series, baseline, topTag: tv[0]?.[0] ?? null });
    }
  }
  return spikes.sort((a, b) => b.series - a.series);
}

/** Snapshots cardinality and raises an event (and a page, when configured) per new spike. */
export async function checkCardinality(ctx: Ctx, now = Date.now()): Promise<CardinalitySpike[]> {
  await snapshotCardinality(ctx, now);
  const spikes = await findCardinalitySpikes(ctx, now);
  const settings = await getSettings(ctx);
  const day = dayOf(now);
  for (const s of spikes) {
    const title = `Cardinality spike on ${s.metric}: ${s.series.toLocaleString('en-US')} active series, usually ${Math.round(s.baseline).toLocaleString('en-US')}`;
    const [row] = await ctx.db
      .insert(usageEvents)
      .values({
        kind: 'cardinality_spike',
        severity: 'warning',
        title,
        product: 'custom_metrics',
        metric: s.metric,
        details: { series: s.series, baseline: s.baseline, topTag: s.topTag, day },
        dedupKey: `cardinality_spike:${s.metric}:${day}`,
      })
      .onConflictDoNothing()
      .returning({ id: usageEvents.id });
    if (!row) continue;
    const url = `/usage/metrics/detail?metric=${encodeURIComponent(s.metric)}`;
    const text = `${s.metric} has ${(s.series / Math.max(1, s.baseline)).toFixed(1)}x its usual number of series${s.topTag ? ` (most distinct values: ${s.topTag})` : ''}. Consider a tag configuration or a series cap.`;
    const fields = [
      { name: 'Metric', value: s.metric },
      { name: 'Active series', value: s.series.toLocaleString('en-US') },
      { name: 'Usual', value: Math.round(s.baseline).toLocaleString('en-US') },
    ];
    if (settings.cardinalityPageServiceId) {
      try {
        const { alert } = await createAlert(ctx, {
          serviceId: settings.cardinalityPageServiceId,
          summary: title,
          details: `${text}\n\n${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
          severity: 'warning',
          source: 'metering',
          dedupKey: `metering:cardinality:${s.metric}`,
          meta: { metric: s.metric, eventId: row.id },
        });
        await ctx.db.update(usageEvents).set({ alertId: alert.id }).where(eq(usageEvents.id, row.id));
      } catch (err) {
        ctx.log.warn(`metering: paging for cardinality spike on ${s.metric} failed: ${errorMessage(err)}`);
      }
    }
    if (settings.cardinalityChannelIds.length) {
      const msg = noticeMessage(ctx, { title, text, url, state: 'triggered', severity: 'warning', fields, dedupKey: `metering:cardinality:${s.metric}` });
      await notifyChannels(ctx, settings.cardinalityChannelIds, msg).catch((err) => ctx.log.warn(`metering: cardinality notification failed: ${errorMessage(err)}`));
    }
  }
  // Resolve pages of earlier spikes that are over.
  if (settings.cardinalityPageServiceId) {
    const spiking = new Set(spikes.map((s) => s.metric));
    const recent = await query<{ metric: string }>(
      ctx,
      sql`select distinct metric from usage_events where kind = 'cardinality_spike' and created_at >= ${new Date(now - 3 * DAY_MS)} and metric is not null`,
    );
    for (const { metric } of recent) {
      if (!spiking.has(metric)) await resolveServiceAlerts(ctx, settings.cardinalityPageServiceId, `metering:cardinality:${metric}`, 'cardinality back to normal').catch(() => 0);
    }
  }
  return spikes;
}

// ---------------------------------------------------------------- unused metrics

export async function unusedMetrics(ctx: Db, opts: { days?: number; customOnly?: boolean; limit?: number } = {}): Promise<{ days: number; rows: UnusedMetricRow[]; series: number; monthlyCost: number }> {
  const days = opts.days === 90 ? 90 : 30;
  const since = new Date(Date.now() - ACTIVE_WINDOW_MS);
  const [active, usage, refs, configs, price] = await Promise.all([
    query<{ name: string; series: unknown }>(ctx, sql`select name, count(*)::bigint as series from metric_series where last_seen_at >= ${since} group by name`),
    queryUsage(ctx, days),
    metricRefs(ctx),
    ctx.db.select({ metric: metricTagConfigs.metric }).from(metricTagConfigs),
    seriesPrice(ctx),
  ]);
  const lastEver = await query<{ metric: string; last: unknown }>(ctx, sql`select metric, max(last_queried_at) as last from metric_query_usage group by 1`);
  const lastBy = new Map(lastEver.map((r) => [r.metric, r.last instanceof Date ? r.last.toISOString() : r.last ? new Date(String(r.last)).toISOString() : null]));
  const configured = new Set(configs.map((c) => c.metric));
  const rows: UnusedMetricRow[] = active
    .filter((r) => !usage.has(r.name) && (!opts.customOnly || isCustomMetric(r.name)))
    .map((r) => {
      const series = num(r.series);
      const custom = isCustomMetric(r.name);
      const rr = refs.get(r.name) ?? [];
      return {
        metric: r.name,
        series,
        custom,
        configured: configured.has(r.name),
        lastQueriedAt: lastBy.get(r.name) ?? null,
        dashboards: rr.filter((x) => x.kind === 'dashboard').length,
        monitors: rr.filter((x) => x.kind === 'monitor').length,
        monthlyCost: custom ? series * price : 0,
      };
    })
    .sort((a, b) => b.monthlyCost - a.monthlyCost || b.series - a.series || a.metric.localeCompare(b.metric));
  return {
    days,
    rows: rows.slice(0, Math.min(2000, opts.limit ?? 500)),
    series: rows.reduce((a, r) => a + r.series, 0),
    monthlyCost: rows.reduce((a, r) => a + r.monthlyCost, 0),
  };
}

// ---------------------------------------------------------------- recommender and previews

/**
 * Recommends tag allowlists for the largest custom metrics: keep the tags queries, dashboards and
 * monitors use, plus service, env, team and the attribution tags; drop the rest.
 */
export async function recommendTags(ctx: Db, opts: { metric?: string; limit?: number; minSeries?: number } = {}): Promise<TagRecommendation[]> {
  const since = new Date(Date.now() - ACTIVE_WINDOW_MS);
  const settings = await getSettings(ctx);
  const [candidates, configs, usage, refs, price] = await Promise.all([
    opts.metric
      ? query<{ name: string; series: unknown }>(ctx, sql`select name, count(*)::bigint as series from metric_series where name = ${opts.metric} and last_seen_at >= ${since} group by name`)
      : query<{ name: string; series: unknown }>(
          ctx,
          sql`select name, count(*)::bigint as series from metric_series where last_seen_at >= ${since} group by name having count(*) >= ${opts.minSeries ?? 100} order by 2 desc limit 100`,
        ),
    ctx.db.select({ metric: metricTagConfigs.metric }).from(metricTagConfigs),
    queryUsage(ctx, 30),
    metricRefs(ctx),
    seriesPrice(ctx),
  ]);
  const configured = new Set(configs.map((c) => c.metric));
  const out: TagRecommendation[] = [];
  for (const c of candidates) {
    if (out.length >= (opts.limit ?? 20)) break;
    if (!opts.metric && (configured.has(c.name) || !isCustomMetric(c.name))) continue;
    const tags = await tagCardinality(ctx, c.name, since);
    const used = new Set<string>([...ALWAYS_KEEP, ...settings.attributionTags]);
    const u = usage.get(c.name);
    for (const k of Object.keys(u?.tags ?? {})) used.add(k);
    const rr = refs.get(c.name) ?? [];
    for (const r of rr) for (const t of r.tags) used.add(t);
    const keep = [...tags.keys()].filter((k) => used.has(k)).sort();
    const drop = [...tags.keys()].filter((k) => !used.has(k)).sort((a, b) => (tags.get(b) ?? 0) - (tags.get(a) ?? 0));
    if (!drop.length && !opts.metric) continue;
    const series = num(c.series);
    const after = drop.length ? await seriesAfter(ctx, c.name, keep, since) : series;
    const saved = Math.max(0, series - after);
    if (!opts.metric && saved <= 0) continue;
    out.push({
      metric: c.name,
      series,
      keep,
      drop,
      seriesAfter: after,
      saved,
      savedCost: saved * price,
      usedBy: { queries: u?.queries ?? 0, dashboards: rr.filter((r) => r.kind === 'dashboard').length, monitors: rr.filter((r) => r.kind === 'monitor').length },
    });
  }
  return out.sort((a, b) => b.savedCost - a.savedCost || b.saved - a.saved);
}

export interface TagConfigInput {
  metric: string;
  mode: MetricTagMode;
  tags: string[];
  percentiles: boolean;
}

/** What a tag configuration would do: series before and after, and what would lose a tag. */
export async function previewTagConfig(ctx: Db, input: TagConfigInput): Promise<TagConfigPreview> {
  const since = new Date(Date.now() - ACTIVE_WINDOW_MS);
  const [active, tags, usage, refs, price] = await Promise.all([activeSeries(ctx, input.metric, since), tagCardinality(ctx, input.metric, since), queryUsage(ctx, 30, input.metric), metricRefs(ctx), seriesPrice(ctx)]);
  const cfg = { mode: input.mode, tags: input.tags };
  const keep = [...tags.keys()].filter((k) => tagIndexed(cfg, k));
  const dropped = [...tags.keys()].filter((k) => !tagIndexed(cfg, k)).sort();
  const after = dropped.length ? await seriesAfter(ctx, input.metric, keep, since) : active.series;
  const saved = Math.max(0, active.series - after);
  const isDropped = (t: string) => !tagIndexed(cfg, t);
  const affected = (refs.get(input.metric) ?? []).map((r) => ({ ...r, broken: r.tags.filter(isDropped) })).filter((r) => r.broken.length);
  const queried = usage.get(input.metric)?.tags ?? {};
  return {
    metric: input.metric,
    mode: input.mode,
    tags: input.tags,
    percentiles: input.percentiles,
    seriesBefore: active.series,
    seriesAfter: after,
    saved,
    savedCost: isCustomMetric(input.metric) ? saved * price : 0,
    dropped,
    affected,
    brokenQueryTags: Object.entries(queried)
      .filter(([t]) => isDropped(t))
      .map(([tag, queries]) => ({ tag, queries }))
      .sort((a, b) => b.queries - a.queries),
  };
}

/** Saves a tag configuration (with its series estimate) and reloads the write rules. */
export async function applyTagConfig(ctx: Db, input: TagConfigInput & { enabled?: boolean }, userId: string | null): Promise<{ config: MetricTagConfigRow; preview: TagConfigPreview }> {
  const preview = await previewTagConfig(ctx, input);
  const values = {
    mode: input.mode,
    tags: [...new Set(input.tags)].sort(),
    percentiles: input.percentiles,
    enabled: input.enabled ?? true,
    seriesBefore: preview.seriesBefore,
    seriesAfter: preview.seriesAfter,
    updatedAt: new Date(),
  };
  const [row] = await ctx.db
    .insert(metricTagConfigs)
    .values({ metric: input.metric, ...values, createdBy: userId })
    .onConflictDoUpdate({ target: metricTagConfigs.metric, set: values })
    .returning();
  await refreshWriteRules(ctx);
  return { config: configRow(row), preview };
}

/** Stops indexing every tag of a metric (and its percentiles): one series per host-less aggregate. */
export function stopIndexingInput(metric: string): TagConfigInput {
  return { metric, mode: 'allow', tags: [], percentiles: false };
}
