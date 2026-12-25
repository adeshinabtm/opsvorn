// Metric catalog: name autocomplete, the metrics summary, tag keys / values, per-metric detail,
// cardinality and metadata edits.
import { sql, type SQL } from 'drizzle-orm';
import { escapeLike, globToLike } from '../../shared/search';
import { METRIC_KINDS } from '../../shared/telemetry';
import type {
  MetricCatalogEntry,
  MetricCatalogPage,
  MetricDetail,
  MetricKind,
  MetricMetadataPatch,
  MetricNameSuggestion,
  MetricTagKey,
  MetricTagValue,
  MetricVolume,
} from '../../shared/metrics';
import { tryParseTagFilter } from '../../shared/metrics-query';
import { num, query, type MetricsDb } from './db';
import { filterSql } from './fetch';
import { forgetMetricMetadata } from './store';

const kind = (t: unknown): MetricKind => ((METRIC_KINDS as readonly string[]).includes(String(t)) ? (t as MetricKind) : 'gauge');
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string | Date).toISOString());

/** `q` as a LIKE pattern: globs (`system.*`) match whole names, plain text matches anywhere. */
function namePattern(q: string): string {
  return q.includes('*') || q.includes('?') ? globToLike(q) : `%${escapeLike(q)}%`;
}

/** Metrics most people look at first, in that order: hosts, then web services, then containers. */
const FAMILIAR_METRICS = [
  'system.cpu.utilization',
  'system.cpu.user',
  'system.memory.utilization',
  'system.memory.used',
  'system.memory.usage',
  'system.load.1',
  'system.cpu.load_average.1m',
  'system.disk.in_use',
  'system.filesystem.utilization',
  'system.network.io',
  'http.server.request.duration',
  'http.server.duration',
  'http.server.active_requests',
  'k8s.pod.cpu.utilization',
  'k8s.pod.memory.usage',
  'container.cpu.utilization',
  'container.memory.usage',
];

/** Metrics to start from: familiar ones, then the first of every name family (the part before the first dot), and so on. */
export async function suggestMetricNames(ctx: MetricsDb, opts: { limit?: number; hours?: number } = {}): Promise<MetricNameSuggestion[]> {
  const since = new Date(Date.now() - (opts.hours ?? 24) * 3_600_000);
  const rows = await query<{ name: string; type: string | null; unit: string | null }>(
    ctx,
    sql`with seen as (
          select name, array_position(string_to_array(${FAMILIAR_METRICS.join(',')}, ','), name) as familiar
          from (select distinct name from metric_series where last_seen_at >= ${since}) s
        ), ranked as (
          select name, familiar, row_number() over (partition by split_part(translate(name, '_', '.'), '.', 1) order by familiar nulls last, name) as nth
          from seen
        )
        select r.name, m.type, m.unit from ranked r
        left join metric_metadata m on m.name = r.name
        order by r.familiar nulls last, r.nth, r.name
        limit ${opts.limit ?? 20}`,
  );
  return rows.map((r) => ({ name: r.name, type: kind(r.type), unit: r.unit }));
}

/** Names of metrics with series seen in the last `hours`, prefix matches first. */
export async function listMetricNames(ctx: MetricsDb, opts: { q?: string; limit?: number; hours?: number } = {}): Promise<MetricNameSuggestion[]> {
  const q = opts.q?.trim() ?? '';
  const limit = opts.limit ?? 20;
  const since = new Date(Date.now() - (opts.hours ?? 24) * 3_600_000);
  const rows = await query<{ name: string; type: string | null; unit: string | null }>(
    ctx,
    sql`select a.name, m.type, m.unit
        from (select distinct name from metric_series where last_seen_at >= ${since}
              ${q ? sql`and name ilike ${namePattern(q)}` : sql``}) a
        left join metric_metadata m on m.name = a.name
        order by ${q ? sql`(a.name ilike ${`${escapeLike(q)}%`}) desc,` : sql``} a.name
        limit ${limit}`,
  );
  return rows.map((r) => ({ name: r.name, type: kind(r.type), unit: r.unit }));
}

export class CatalogInputError extends Error {}

/** One page of the metrics summary, ordered by name (keyset pagination on the name). */
export async function metricCatalog(ctx: MetricsDb, opts: { q?: string; tag?: string; limit?: number; cursor?: string | null } = {}): Promise<MetricCatalogPage> {
  const limit = opts.limit ?? 50;
  const q = opts.q?.trim() ?? '';
  let tagFilter: SQL | null = null;
  if (opts.tag?.trim()) {
    const parsed = tryParseTagFilter(opts.tag);
    if (!parsed.ok) throw new CatalogInputError(`Invalid tag filter: ${parsed.error}`);
    if (parsed.filter) tagFilter = filterSql(parsed.filter);
  }
  const page = await query<{ name: string; series: unknown; hosts: unknown; last_seen: unknown; type: string | null; unit: string | null; description: string | null }>(
    ctx,
    sql`with agg as (
          select name, count(*) as series, count(distinct host) as hosts, max(last_seen_at) as last_seen
          from metric_series
          where true
            ${opts.cursor ? sql`and name > ${opts.cursor}` : sql``}
            ${q ? sql`and name ilike ${namePattern(q)}` : sql``}
            ${tagFilter ? sql`and ${tagFilter}` : sql``}
          group by name
          order by name
          limit ${limit + 1}
        )
        select agg.*, m.type, m.unit, m.description
        from agg left join metric_metadata m on m.name = agg.name
        order by agg.name`,
  );
  const more = page.length > limit;
  if (more) page.length = limit;
  const keys = await tagKeysByMetric(
    ctx,
    page.map((r) => r.name),
  );
  const metrics: MetricCatalogEntry[] = page.map((r) => ({
    name: r.name,
    type: kind(r.type),
    unit: r.unit,
    description: r.description,
    series: num(r.series),
    hosts: num(r.hosts),
    lastSeen: iso(r.last_seen),
    tagKeys: keys.get(r.name) ?? [],
  }));
  return { metrics, nextCursor: more ? (page[page.length - 1]?.name ?? null) : null };
}

async function tagKeysByMetric(ctx: MetricsDb, names: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!names.length) return out;
  const rows = await query<{ name: string; k: string }>(
    ctx,
    sql`select distinct s.name, t.k
        from metric_series s cross join lateral jsonb_object_keys(s.tags) as t(k)
        where s.name = any(string_to_array(${names.join('\u0001')}, ${'\u0001'}))
        order by 1, 2`,
  );
  for (const r of rows) {
    const list = out.get(r.name);
    if (list) list.push(r.k);
    else out.set(r.name, [r.k]);
  }
  return out;
}

/** Tag keys of a metric (or of every recently active metric), most common first. */
export async function metricTagKeys(ctx: MetricsDb, opts: { metric?: string; q?: string; limit?: number } = {}): Promise<MetricTagKey[]> {
  const q = opts.q?.trim() ?? '';
  const rows = await query<{ key: string; nvalues: unknown; series: unknown }>(
    ctx,
    sql`select t.k as key, count(distinct t.v) as nvalues, count(distinct s.id) as series
        from metric_series s cross join lateral jsonb_each_text(s.tags) as t(k, v)
        where ${opts.metric ? sql`s.name = ${opts.metric}` : sql`s.last_seen_at >= ${new Date(Date.now() - 86_400_000)}`}
          ${q ? sql`and t.k ilike ${namePattern(q)}` : sql``}
        group by t.k
        order by series desc, key
        limit ${opts.limit ?? 100}`,
  );
  return rows.map((r) => ({ key: r.key, values: num(r.nvalues), series: num(r.series) }));
}

/** Values of one tag key (for a metric, or across recently active series), most common first. */
export async function metricTagValues(ctx: MetricsDb, opts: { metric?: string; key: string; q?: string; limit?: number }): Promise<MetricTagValue[]> {
  const q = opts.q?.trim() ?? '';
  const rows = await query<{ value: string; series: unknown }>(
    ctx,
    sql`select tags ->> ${opts.key} as value, count(*) as series
        from metric_series
        where (tags ->> ${opts.key}) is not null
          and ${opts.metric ? sql`name = ${opts.metric}` : sql`last_seen_at >= ${new Date(Date.now() - 86_400_000)}`}
          ${q ? sql`and (tags ->> ${opts.key}) ilike ${namePattern(q)}` : sql``}
        group by 1
        order by series desc, value
        limit ${opts.limit ?? 100}`,
  );
  return rows.map((r) => ({ value: r.value, series: num(r.series) }));
}

const TOP_TAG_VALUES = 10;
const MAX_DETAIL_KEYS = 50;

/** Everything the summary drawer shows for one metric; null when the metric is unknown. */
export async function metricDetail(ctx: MetricsDb, name: string): Promise<MetricDetail | null> {
  const hourAgo = new Date(Date.now() - 3_600_000);
  const tenMinAgo = new Date(Date.now() - 600_000);
  const [[meta], [stats], tagRows, [rate]] = await Promise.all([
    query<{ type: string; unit: string | null; description: string | null }>(ctx, sql`select type, unit, description from metric_metadata where name = ${name}`),
    query<{ series: unknown; active: unknown; hosts: unknown; first_seen: unknown; last_seen: unknown }>(
      ctx,
      sql`select count(*) as series, count(*) filter (where last_seen_at >= ${hourAgo}) as active, count(distinct host) as hosts,
                 min(created_at) as first_seen, max(last_seen_at) as last_seen
          from metric_series where name = ${name}`,
    ),
    query<{ k: string; v: string; n: unknown }>(
      ctx,
      sql`select t.k, t.v, count(*) as n
          from metric_series s cross join lateral jsonb_each_text(s.tags) as t(k, v)
          where s.name = ${name}
          group by 1, 2`,
    ),
    query<{ samples: unknown; points: unknown }>(
      ctx,
      sql`select coalesce(sum(p.count), 0)::float8 as samples, count(*) as points
          from metric_points p
          where p.ts >= ${tenMinAgo}
            and p.series_id in (select id from metric_series where name = ${name} and last_seen_at >= ${tenMinAgo})`,
    ),
  ]);
  const series = num(stats?.series);
  if (!meta && !series) return null;

  const byKey = new Map<string, MetricTagValue[]>();
  for (const r of tagRows) {
    const list = byKey.get(r.k);
    if (list) list.push({ value: r.v, series: num(r.n) });
    else byKey.set(r.k, [{ value: r.v, series: num(r.n) }]);
  }
  const tags = [...byKey.entries()]
    .map(([key, values]) => ({
      key,
      distinct: values.length,
      coverage: values.reduce((a, v) => a + v.series, 0),
      values: values.sort((a, b) => b.series - a.series || (a.value < b.value ? -1 : 1)).slice(0, TOP_TAG_VALUES),
    }))
    .sort((a, b) => b.coverage - a.coverage || (a.key < b.key ? -1 : 1))
    .slice(0, MAX_DETAIL_KEYS)
    .map(({ key, distinct, values }) => ({ key, distinct, values }));

  return {
    name,
    type: kind(meta?.type),
    unit: meta?.unit ?? null,
    description: meta?.description ?? null,
    hasMetadata: !!meta,
    series,
    activeSeries: num(stats?.active),
    hosts: num(stats?.hosts),
    firstSeen: iso(stats?.first_seen),
    lastSeen: iso(stats?.last_seen),
    tags,
    samplesPerMinute: num(rate?.samples) / 10,
    pointsPerMinute: num(rate?.points) / 10,
  };
}

/** Saves admin-edited metadata. Returns null when the metric is unknown. */
export async function updateMetricMetadata(ctx: MetricsDb, name: string, patch: MetricMetadataPatch): Promise<MetricDetail | null> {
  const [exists] = await query<{ ok: number }>(
    ctx,
    sql`select 1 as ok where exists (select 1 from metric_metadata where name = ${name}) or exists (select 1 from metric_series where name = ${name})`,
  );
  if (!exists) return null;
  const set: SQL[] = [sql`updated_at = now()`];
  if (patch.type !== undefined) set.push(sql`type = ${patch.type}`);
  if (patch.unit !== undefined) set.push(sql`unit = ${patch.unit}`);
  if (patch.description !== undefined) set.push(sql`description = ${patch.description}`);
  await ctx.db.execute(
    sql`insert into metric_metadata (name, type, unit, description)
        values (${name}, ${patch.type ?? 'gauge'}, ${patch.unit ?? null}, ${patch.description ?? null})
        on conflict (name) do update set ${sql.join(set, sql`, `)}`,
  );
  forgetMetricMetadata(ctx, name);
  return metricDetail(ctx, name);
}

/** Series counts per metric (cardinality), the largest first. */
export async function metricVolume(ctx: MetricsDb, opts: { limit?: number } = {}): Promise<MetricVolume> {
  const hourAgo = new Date(Date.now() - 3_600_000);
  const [[totals], top] = await Promise.all([
    query<{ total: unknown; active: unknown; metrics: unknown }>(
      ctx,
      sql`select count(*) as total, count(*) filter (where last_seen_at >= ${hourAgo}) as active, count(distinct name) as metrics from metric_series`,
    ),
    query<{ name: string; series: unknown; active: unknown; hosts: unknown; type: string | null }>(
      ctx,
      sql`select s.name, s.series, s.active, s.hosts, m.type
          from (select name, count(*) as series, count(*) filter (where last_seen_at >= ${hourAgo}) as active, count(distinct host) as hosts
                from metric_series group by name order by series desc, name limit ${opts.limit ?? 50}) s
          left join metric_metadata m on m.name = s.name
          order by s.series desc, s.name`,
    ),
  ]);
  const topTags = new Map<string, { key: string; distinct: number }>();
  if (top.length) {
    const rows = await query<{ name: string; k: string; nd: unknown }>(
      ctx,
      sql`select s.name, t.k, count(distinct t.v) as nd
          from metric_series s cross join lateral jsonb_each_text(s.tags) as t(k, v)
          where s.name = any(string_to_array(${top.map((t) => t.name).join('\u0001')}, ${'\u0001'}))
          group by 1, 2`,
    );
    for (const r of rows) {
      const cur = topTags.get(r.name);
      const d = num(r.nd);
      if (!cur || d > cur.distinct || (d === cur.distinct && r.k < cur.key)) topTags.set(r.name, { key: r.k, distinct: d });
    }
  }
  return {
    totalSeries: num(totals?.total),
    activeSeries: num(totals?.active),
    metrics: num(totals?.metrics),
    top: top.map((t) => ({
      name: t.name,
      type: kind(t.type),
      series: num(t.series),
      activeSeries: num(t.active),
      hosts: num(t.hosts),
      topTag: topTags.get(t.name) ?? null,
    })),
  };
}
