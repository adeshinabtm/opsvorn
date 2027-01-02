// Span-level queries over the spans table: search with keyset pagination, facets, aggregations
// (the exact path of aggregateSpans), whole traces, hosts, and the per-resource span summary / sample traces.
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { errorIssues, spans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import type {
  AggregateFn,
  AggregateSeries,
  AggregateSource,
  ApmHostRow,
  ApmSpan,
  ErrorIssueStatus,
  FacetValue,
  Point,
  SpanFacetsResponse,
  SpanSearchResponse,
  SpanSort,
  SpanSummaryRow,
  TraceResponse,
} from '../../shared/apm';
import { SPAN_FACETS } from '../../shared/apm';
import { SQL_NUMBER_PATTERN, tryParseSearch } from '../../shared/search';
import { chartRange } from '../chart-cache';
import { chartAttempt, chartGroupFilter, chartManyGroups, chartTempFileError } from '../chart-groups';
import { compileSearchSql } from '../search/sql';
import { SPAN_SEARCH_SQL } from './search';
import { isoMicros } from './store';
import { buildTrace, coveredMs, type TraceRow } from './trace';

export const MAX_SEARCH_LIMIT = 1000;
export const MAX_TRACE_SPANS = 10_000;
/** Facets are computed over at most this many of the most recent matching spans. */
export const FACET_SAMPLE = 50_000;
/** Group label for spans without a value for a group-by field. */
export const MISSING_GROUP = 'N/A';
const LOW_GROUPS = new Set(['service', 'status', 'kind', 'env']);

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

/** Compiles a span search query (shared search language); throws a 400 error on syntax errors. */
export function spanQuerySql(query: string | null | undefined): SQL {
  const q = (query ?? '').trim();
  if (!q) return sql`true`;
  const parsed = tryParseSearch(q);
  if (parsed.error) throw badRequest(`Invalid query: ${parsed.error.message}`);
  return compileSearchSql(parsed.node, SPAN_SEARCH_SQL);
}

/** Time range, query and entry-span filter for the spans table. */
export function spanWhere(opts: { query?: string | null; from: number; to: number; entryOnly?: boolean }): SQL {
  return sql`${spans.startTime} >= ${at(opts.from)} and ${spans.startTime} < ${at(opts.to)}${opts.entryOnly ? sql` and ${spans.isEntry}` : sql``} and ${spanQuerySql(opts.query)}`;
}

const NUMBER_PATTERN = sql.raw(`'${SQL_NUMBER_PATTERN}'`);

function pathLiteral(path: string): string {
  return `{${path.split('.').map((p) => `"${p.replace(/["\\]/g, '\\$&')}"`).join(',')}}`;
}

/** SQL expression for a search field (as text or a number), resolved like the search language does. */
export function fieldSql(field: string): { expr: SQL; numeric: boolean } {
  const known = SPAN_SEARCH_SQL.fields[field] ?? SPAN_SEARCH_SQL.fields[field.toLowerCase()];
  if (known) return { expr: known.sql, numeric: known.type === 'number' || known.type === 'duration_ms' };
  const path = field.startsWith('@') ? field.slice(1) : field;
  if (!path) throw badRequest('Invalid field');
  const parts: SQL[] = [];
  for (const col of SPAN_SEARCH_SQL.attributes) {
    parts.push(sql`${col} ->> ${path}::text`);
    if (path.includes('.')) parts.push(sql`${col} #>> ${pathLiteral(path)}::text[]`);
  }
  return { expr: sql`coalesce(${sql.join(parts, sql`, `)})`, numeric: false };
}

function groupSql(field: string): SQL {
  const { expr } = fieldSql(field);
  return sql`coalesce((${expr})::text, ${MISSING_GROUP})`;
}

function measureSql(field: string | undefined): SQL {
  if (!field || field === '@duration' || field === 'duration') return sql`${spans.durationMs}`;
  const { expr, numeric } = fieldSql(field);
  return numeric ? sql`(${expr})::float8` : sql`(case when ${expr} ~ ${NUMBER_PATTERN} then (${expr})::float8 end)`;
}

const QUANTILE: Partial<Record<AggregateFn, number>> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };

// Counts, error rates and averages weigh each span by its adjusted count (spans.weight, 1 unless
// the span was sampled upstream), so they estimate the traffic before sampling.
function aggSql(agg: AggregateFn, v: SQL, weight: SQL, status: SQL): SQL {
  if (agg === 'count') return sql`coalesce(sum(${weight}), 0)::float8`;
  if (agg === 'error_rate') return sql`(100.0 * sum(case when ${status} = 'error' then ${weight} else 0 end) / nullif(sum(${weight}), 0))::float8`;
  if (agg === 'avg') return sql`(sum((${v}) * ${weight}) / nullif(sum(case when (${v}) is not null then ${weight} end), 0))::float8`;
  if (agg === 'min') return sql`min(${v})::float8`;
  if (agg === 'max') return sql`max(${v})::float8`;
  const q = QUANTILE[agg];
  if (q === undefined) throw badRequest(`Unknown aggregation: ${agg}`);
  return sql`(percentile_cont(${sql.raw(String(q))}) within group (order by ${v}))::float8`;
}

// ------------------------------------------------------------------------------------------ rows

/** Columns of an ApmSpan (start as exact epoch microseconds). */
const SPAN_COLUMNS = sql`${spans.traceId} as trace_id, ${spans.spanId} as span_id, ${spans.parentSpanId} as parent_span_id, ${spans.service} as service,
  ${spans.name} as name, ${spans.resource} as resource, ${spans.kind} as kind, (extract(epoch from ${spans.startTime}) * 1000000)::float8 as start_us,
  ${spans.durationMs} as duration_ms, ${spans.status} as status, ${spans.statusMessage} as status_message, ${spans.env} as env, ${spans.host} as host,
  ${spans.version} as version, ${spans.httpStatus} as http_status, ${spans.peerService} as peer_service, ${spans.isEntry} as is_entry,
  ${spans.errorFingerprint} as error_fingerprint`;

interface SpanDbRow {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service: string;
  name: string;
  resource: string;
  kind: string;
  start_us: number;
  duration_ms: number;
  status: string;
  status_message: string | null;
  env: string | null;
  host: string | null;
  version: string | null;
  http_status: number | null;
  peer_service: string | null;
  is_entry: boolean;
  error_fingerprint: string | null;
}

export function toApmSpan(r: SpanDbRow): ApmSpan {
  return {
    traceId: r.trace_id,
    spanId: r.span_id,
    parentSpanId: r.parent_span_id,
    service: r.service,
    name: r.name,
    resource: r.resource,
    kind: r.kind,
    start: Number(r.start_us) / 1000,
    durationMs: Number(r.duration_ms),
    status: (r.status === 'error' || r.status === 'ok' ? r.status : 'unset') as ApmSpan['status'],
    statusMessage: r.status_message,
    env: r.env,
    host: r.host,
    version: r.version,
    httpStatus: r.http_status === null ? null : Number(r.http_status),
    peerService: r.peer_service,
    isEntry: Boolean(r.is_entry),
    errorFingerprint: r.error_fingerprint,
  };
}

/** Spans matching a condition, newest first (or by `order`). */
export async function selectSpans(ctx: Ctx, where: SQL, opts: { limit: number; order?: SQL }): Promise<ApmSpan[]> {
  const res = await ctx.db.execute(
    sql`select ${SPAN_COLUMNS} from ${spans} where ${where} order by ${opts.order ?? sql`${spans.startTime} desc`} limit ${opts.limit}`,
  );
  return rows<SpanDbRow>(res).map(toApmSpan);
}

// ------------------------------------------------------------------------------------------ search

interface Cursor {
  /** Start, epoch µs. */
  s: number;
  t: string;
  i: string;
  /** Duration (duration sort). */
  d?: number;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(raw: string, sort: SpanSort): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.s === 'number' && Number.isFinite(c.s) && typeof c.t === 'string' && typeof c.i === 'string' && (sort === 'time' || (typeof c.d === 'number' && Number.isFinite(c.d)))) return c;
  } catch {
    // fall through
  }
  throw badRequest('Invalid cursor');
}

export interface SpanSearchOptions {
  query?: string | null;
  from: number;
  to: number;
  limit?: number;
  cursor?: string | null;
  sort?: SpanSort;
  entryOnly?: boolean;
}

/** Spans matching a query, newest (or slowest) first, with a keyset cursor for the next page. */
export async function searchSpans(ctx: Ctx, opts: SpanSearchOptions): Promise<SpanSearchResponse> {
  const sort = opts.sort ?? 'time';
  const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(opts.limit ?? 50)));
  let where = spanWhere(opts);
  if (opts.cursor) {
    const c = decodeCursor(opts.cursor, sort);
    const start = sql`${isoMicros(c.s)}::timestamptz`;
    where =
      sort === 'time'
        ? sql`${where} and ${spans.startTime} <= ${start} and (${spans.startTime}, ${spans.traceId}, ${spans.spanId}) < (${start}, ${c.t}, ${c.i})`
        : sql`${where} and ${spans.durationMs} <= ${c.d!} and (${spans.durationMs}, ${spans.startTime}, ${spans.traceId}, ${spans.spanId}) < (${c.d!}::float8, ${start}, ${c.t}, ${c.i})`;
  }
  const order =
    sort === 'time'
      ? sql`${spans.startTime} desc, ${spans.traceId} desc, ${spans.spanId} desc`
      : sql`${spans.durationMs} desc, ${spans.startTime} desc, ${spans.traceId} desc, ${spans.spanId} desc`;
  const res = rows<SpanDbRow>(await ctx.db.execute(sql`select ${SPAN_COLUMNS} from ${spans} where ${where} order by ${order} limit ${limit + 1}`));
  const page = res.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    res.length > limit && last
      ? encodeCursor({ s: Number(last.start_us), t: last.trace_id, i: last.span_id, ...(sort === 'duration' ? { d: Number(last.duration_ms) } : {}) })
      : null;
  return { spans: page.map(toApmSpan), nextCursor };
}

const FACET_COLUMNS: Record<(typeof SPAN_FACETS)[number], SQL> = {
  service: sql`service`,
  resource: sql`resource`,
  status: sql`status`,
  env: sql`env`,
  'http.status_code': sql`http_status::text`,
  version: sql`version`,
  host: sql`host`,
  kind: sql`kind`,
};

/** Top values of the span facets and the duration range for a query (over the most recent matches). */
export async function spanFacets(ctx: Ctx, opts: { query?: string | null; from: number; to: number; entryOnly?: boolean; size?: number }): Promise<SpanFacetsResponse> {
  const size = Math.min(50, Math.max(1, opts.size ?? 10));
  const unions = sql.join(
    SPAN_FACETS.map((f) => sql`select ${f}::text as f, (${FACET_COLUMNS[f]})::text as v, count(*)::float8 as n from m where ${FACET_COLUMNS[f]} is not null group by 2`),
    sql` union all `,
  );
  const res = rows<{ f: string | null; v: string | null; n: number | null; total: number; mn: number | null; mx: number | null; p50: number | null; p95: number | null }>(
    await ctx.db.execute(sql`
      with m as materialized (
        select ${spans.service} as service, ${spans.resource} as resource, ${spans.status} as status, ${spans.env} as env, ${spans.httpStatus} as http_status,
          ${spans.version} as version, ${spans.host} as host, ${spans.kind} as kind, ${spans.durationMs} as duration_ms
        from ${spans} where ${spanWhere(opts)} order by ${spans.startTime} desc limit ${FACET_SAMPLE}
      ),
      s as (
        select count(*)::float8 as total, min(duration_ms)::float8 as mn, max(duration_ms)::float8 as mx,
          (percentile_cont(0.5) within group (order by duration_ms))::float8 as p50, (percentile_cont(0.95) within group (order by duration_ms))::float8 as p95
        from m
      ),
      f as (
        select f, v, n from (select f, v, n, row_number() over (partition by f order by n desc, v) as rn from (${unions}) u) r where rn <= ${size}
      )
      select f.f, f.v, f.n, s.total, s.mn, s.mx, s.p50, s.p95 from s left join f on true`),
  );
  const facets: Record<string, FacetValue[]> = Object.fromEntries(SPAN_FACETS.map((f) => [f, [] as FacetValue[]]));
  for (const r of res) if (r.f && r.v !== null) facets[r.f]?.push({ value: r.v, count: Number(r.n) });
  for (const list of Object.values(facets)) list.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  const first = res[0];
  const total = Number(first?.total ?? 0);
  return {
    facets,
    duration: { min: first?.mn ?? null, max: first?.mx ?? null, p50: first?.p50 ?? null, p95: first?.p95 ?? null },
    total,
    sampled: total >= FACET_SAMPLE,
  };
}

// ------------------------------------------------------------------------------------------ aggregate

export interface AggregateSpansOptions {
  /** Span search query ('' or '*' for all spans). */
  query: string;
  from: number;
  to: number;
  /** Bucket size in ms; omitted → one value per group (top list / query value). */
  step?: number;
  /** Up to 4 fields (search-language names: service, resource, @http.method…). */
  groupBy?: string[];
  /** Default: count. `field` defaults to @duration (milliseconds). */
  measure?: { agg: AggregateFn; field?: string };
  entryOnly?: boolean;
  /** Top groups by the measure (default 10, max 100). */
  limit?: number;
  /**
   * 'spans' reads span rows (exact; spans retention); 'metrics' reads the trace metrics when the
   * request allows it (see aggregate.ts); 'auto' (default) uses the trace metrics for long ranges.
   */
  source?: 'auto' | AggregateSource;
  /** Monitor evaluations use exact windows and do not share chart data. */
  fresh?: boolean;
}

export const MAX_AGGREGATE_BUCKETS = 1500;

export function spanAggregateStep(from: number, to: number, requested?: number): number | null {
  return requested && requested > 0 ? Math.max(1000, Math.ceil(requested), Math.ceil((to - from) / MAX_AGGREGATE_BUCKETS)) : null;
}

/**
 * Aggregates span rows matching a query into series per group: a timeseries when `step` is given
 * (empty buckets are 0 for count and null otherwise), else one point per group at `from` (top list).
 * Groups are the top `limit` by the measure over the whole range, in descending order. This is the
 * exact path of aggregateSpans (aggregate.ts), which may answer from the trace metrics instead.
 */
export async function aggregateSpanRows(ctx: Ctx, opts: AggregateSpansOptions): Promise<{ series: AggregateSeries[] }> {
  const rounded = opts.fresh ? { from: opts.from, to: opts.to } : chartRange(opts.from, opts.to);
  const from = Math.floor(rounded.from);
  const to = Math.max(from + 1, Math.ceil(rounded.to));
  const measure = opts.measure ?? { agg: 'count' as const };
  const groupBy = (opts.groupBy ?? []).filter((g) => g && g.trim()).slice(0, 4);
  if ((opts.groupBy ?? []).length > 4) throw badRequest('At most 4 group-by fields');
  const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 10)));
  const where = spanWhere({ query: opts.query, from, to, entryOnly: opts.entryOnly });
  const groups = groupBy.map(groupSql);
  const step = spanAggregateStep(from, to, opts.step);
  const names = groups.map((_, i) => sql.raw(`g${i}`));
  const dims = groups.map((_, i) => sql`s.${names[i]}`);
  const gcols = groups.map((g, i) => sql`${g} as ${names[i]}`);
  const list = (items: SQL[]) => sql.join(items, sql`, `);
  const bucket = step ? sql`(floor(extract(epoch from ${spans.startTime})::float8 * 1000 / ${step}::float8) * ${step}::float8)` : sql`0::float8`;
  const v = measure.agg === 'count' || measure.agg === 'error_rate' ? sql`null::float8` : measureSql(measure.field);
  const base = (filter = where) => sql`(select ${list([...gcols, sql`${bucket} as b`, sql`${spans.weight} as w`, sql`${spans.status} as status`, sql`${v} as m`])} from ${spans} where ${filter}) s`;
  const value = aggSql(measure.agg, sql`s.m`, sql`s.w`, sql`s.status`);
  const selected = groups.length ? sql`${list(names)}, ` : sql``;
  const number = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const topSql = () => sql`select ${selected}${value} as v from ${base()} group by ${list(dims)} order by v desc nulls last, ${list(names)} limit ${limit}`;
  if (!step) {
    if (groups.length) {
      const top = rows<Record<string, string | number | null>>(await ctx.db.execute(topSql()));
      return { series: top.map((r) => {
        const group = Object.fromEntries(groupBy.map((g, i) => [g, String(r[`g${i}`])]));
        return { group, points: [[from, number(r.v)]], value: number(r.v) };
      }) };
    }
    const total = number(rows<{ v: unknown }>(await ctx.db.execute(sql`select ${value} as v from ${base()}`))[0]?.v);
    return { series: [{ group: {}, points: [[from, total]], value: total }] };
  }

  // Every group overall and each of its buckets is computed from the same raw scan. The global
  // total is needed only without group-by; percentiles and weighted averages are exact there too.
  const sets = [sql`(${list(dims)})`, sql`(${list([...dims, sql`s.b`])})`];
  if (!groups.length) sets[0] = sql`()`;
  const kind = groups.length ? sql`case when grouping(s.b) = 1 then 1 else 2 end` : sql`case when grouping(s.b) = 1 then 0 else 2 end`;
  const grouped = sql`
    select ${selected}s.b as b, ${kind} as kind, ${value} as v from ${base()}
    group by grouping sets (${list(sets)})`;
  const top = groups.length ? sql`, top as (
    select ${list(names)} from grouped where kind = 1 order by v desc nulls last, ${list(names)} limit ${limit}
  )` : sql``;
  const topWhere = groups.length ? sql`exists (select 1 from top t where ${sql.join(groups.map((_, i) => sql`c.${names[i]} = t.${names[i]}`), sql` and `)})` : sql`true`;
  const singleSql = sql`
    with grouped as materialized (${grouped})${top}
    select * from grouped c where ${topWhere} order by kind, v desc nulls last${groups.length ? sql`, ${list(names)}` : sql``}, b`;
  type Row = Record<string, string | number | null> & { kind: number; b: number | null };
  const single = async (c: Ctx) => rows<Row>(await c.db.execute(singleSql));
  const twoScans = async (): Promise<Row[]> => {
    const top = rows<Record<string, string | number | null>>(await ctx.db.execute(topSql()));
    if (!top.length) return [];
    const keys = top.map((r) => groups.map((_, i) => String(r[`g${i}`])));
    const filtered = sql`${where} and ${chartGroupFilter(groups, keys)}`;
    const buckets = rows<Record<string, string | number | null>>(await ctx.db.execute(sql`
      select ${selected}s.b as b, ${value} as v from ${base(filtered)} group by ${list([...dims, sql`s.b`])} order by ${list(names)}, b`));
    return [...top.map((r) => ({ ...r, kind: 1, b: null })), ...buckets.map((r) => ({ ...r, kind: 2 }))] as Row[];
  };
  let res: Row[];
  if (groups.length) {
    const many = await chartManyGroups(ctx, { table: sql`${spans}`, where, range: spanWhere({ from, to }), time: sql`${spans.startTime}`, groups, known: groups.length === 1 && LOW_GROUPS.has(groupBy[0]!.toLowerCase()) });
    if (many) res = await twoScans();
    else {
      try { res = await chartAttempt(ctx, single); }
      catch (err) { if (!chartTempFileError(err)) throw err; res = await twoScans(); }
    }
  } else res = await single(ctx);
  const empty = measure.agg === 'count' ? 0 : null;
  const buckets: number[] = [];
  for (let t = Math.floor(from / step) * step; t < to; t += step) buckets.push(t);
  const order: Array<{ key: string; group: Record<string, string>; value: number | null }> = [];
  const values = new Map<string, Map<number, number | null>>();
  const keyOf = (r: Record<string, unknown>) => JSON.stringify(groups.map((_, i) => String(r[`g${i}`])));
  for (const r of res) {
    const kind = Number(r.kind);
    const key = keyOf(r);
    if (kind < 2) {
      order.push({ key, group: Object.fromEntries(groupBy.map((g, i) => [g, String(r[`g${i}`])])), value: number(r.v) });
    } else {
      let m = values.get(key);
      if (!m) values.set(key, (m = new Map()));
      m.set(Number(r.b), number(r.v));
    }
  }
  if (!groups.length && !order.length) order.push({ key: '[]', group: {}, value: empty });
  const series = order.map((s) => {
    const m = values.get(s.key);
    const points = buckets.map((b): Point => [b, m?.get(b) ?? empty]);
    return { group: s.group, points, value: s.value ?? empty };
  });
  return { series };
}

// ------------------------------------------------------------------------------------------ traces

interface TraceDbRow extends SpanDbRow {
  attributes: Record<string, unknown> | null;
  resource_attributes: Record<string, unknown> | null;
  events: Array<{ timeUs?: number; name?: string; attributes?: Record<string, unknown> }> | null;
  links: Array<{ traceId?: string; spanId?: string; attributes?: Record<string, unknown> }> | null;
}

function toTraceRow(r: TraceDbRow): TraceRow {
  return {
    ...toApmSpan(r),
    attributes: r.attributes ?? {},
    resourceAttributes: r.resource_attributes ?? {},
    events: (r.events ?? []).map((e) => ({ time: Number(e.timeUs ?? 0) / 1000, name: String(e.name ?? ''), attributes: e.attributes ?? {} })),
    links: (r.links ?? []).map((l) => ({ traceId: String(l.traceId ?? ''), spanId: String(l.spanId ?? ''), attributes: l.attributes ?? {} })),
  };
}

/** A whole trace (up to MAX_TRACE_SPANS spans, earliest first) as a tree; null when unknown. */
export async function fetchTrace(ctx: Ctx, traceId: string, maxSpans = MAX_TRACE_SPANS): Promise<TraceResponse | null> {
  const res = rows<TraceDbRow>(
    await ctx.db.execute(sql`
      select ${SPAN_COLUMNS}, ${spans.attributes} as attributes, ${spans.resourceAttributes} as resource_attributes, ${spans.events} as events, ${spans.links} as links
      from ${spans} where ${spans.traceId} = ${traceId} order by ${spans.startTime}, ${spans.spanId} limit ${maxSpans + 1}`),
  );
  if (!res.length) return null;
  let total = res.length;
  if (res.length > maxSpans) {
    res.length = maxSpans;
    total = Number(rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::float8 as n from ${spans} where ${spans.traceId} = ${traceId}`))[0]?.n ?? maxSpans + 1);
  }
  const trace = buildTrace(traceId, res.map(toTraceRow), total);
  const fingerprints = [...new Set(trace.spans.map((s) => s.errorFingerprint).filter((f): f is string => Boolean(f)))].slice(0, 500);
  if (fingerprints.length) {
    const found = rows<{ id: string; fingerprint: string; status: string; error_type: string | null; message: string | null }>(
      await ctx.db.execute(sql`
        select ${errorIssues.id} as id, ${errorIssues.fingerprint} as fingerprint, ${errorIssues.status} as status, ${errorIssues.errorType} as error_type, ${errorIssues.message} as message
        from ${errorIssues} where ${errorIssues.fingerprint} in (${sql.join(fingerprints.map((f) => sql`${f}`), sql`, `)})`),
    );
    for (const r of found) trace.issues[r.fingerprint] = { id: r.id, status: r.status as ErrorIssueStatus, errorType: r.error_type, message: r.message };
  }
  return trace;
}

// ------------------------------------------------------------------------------------------ services

/** Hosts serving a service's entry spans in the range (from retained spans). */
export async function serviceHosts(ctx: Ctx, opts: { service: string; env?: string | null; from: number; to: number }): Promise<ApmHostRow[]> {
  const res = rows<{ host: string | null; n: number; errors: number; avg: number | null; p95: number | null; last: number | null }>(
    await ctx.db.execute(sql`
      select ${spans.host} as host, count(*)::float8 as n, count(*) filter (where ${spans.status} = 'error')::float8 as errors,
        avg(${spans.durationMs})::float8 as avg, (percentile_cont(0.95) within group (order by ${spans.durationMs}))::float8 as p95,
        (extract(epoch from max(${spans.startTime})) * 1000)::float8 as last
      from ${spans}
      where ${spans.isEntry} and ${spans.service} = ${opts.service} and ${spans.startTime} >= ${at(opts.from)} and ${spans.startTime} < ${at(opts.to)}
        ${opts.env ? sql`and ${spans.env} = ${opts.env}` : sql``}
      group by 1 order by 2 desc limit 200`),
  );
  return res.map((r) => ({
    host: r.host ?? MISSING_GROUP,
    requests: Number(r.n),
    errors: Number(r.errors),
    errorRate: Number(r.n) ? (Number(r.errors) / Number(r.n)) * 100 : 0,
    avgMs: r.avg,
    p95: r.p95,
    lastSeen: r.last,
  }));
}

/** Entry-span filter for one resource of a service. */
function resourceWhere(opts: { service: string; resource: string; env?: string | null; from: number; to: number }): SQL {
  return sql`${spans.isEntry} and ${spans.service} = ${opts.service} and ${spans.resource} = ${opts.resource} and ${spans.startTime} >= ${at(opts.from)} and ${spans.startTime} < ${at(
    opts.to,
  )}${opts.env ? sql` and ${spans.env} = ${opts.env}` : sql``}`;
}

/**
 * The slowest and the latest failed requests of a resource (retained spans). `minDurationMs` — a
 * duration the slowest requests are known to reach (from the trace metrics sketch) — lets the index
 * skip faster requests; when fewer than `limit` spans reach it (e.g. older spans were deleted), the
 * query is repeated without it.
 */
export async function resourceSamples(
  ctx: Ctx,
  opts: { service: string; resource: string; env?: string | null; from: number; to: number; limit?: number; minDurationMs?: number | null },
) {
  const where = resourceWhere(opts);
  const limit = opts.limit ?? 10;
  const slowestWhere = (min: number | null | undefined) => (min !== null && min !== undefined && Number.isFinite(min) && min > 0 ? sql`${where} and ${spans.durationMs} >= ${min}` : where);
  const [slowestFirst, errors] = await Promise.all([
    selectSpans(ctx, slowestWhere(opts.minDurationMs), { limit, order: sql`${spans.durationMs} desc` }),
    selectSpans(ctx, sql`${where} and ${spans.status} = 'error'`, { limit }),
  ]);
  const slowest =
    slowestFirst.length < limit && opts.minDurationMs ? await selectSpans(ctx, where, { limit, order: sql`${spans.durationMs} desc` }) : slowestFirst;
  return { slowest, errors };
}

interface SummarySpan {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service: string;
  name: string;
  start_us: number;
  duration_ms: number;
  status: string;
}

/**
 * Span summary for a resource: for up to `sample` recent requests, the spans below the entry span
 * grouped by (service, resource — the span name when it has none) — average count per request, share of requests containing it,
 * average duration and share of execution (self) time.
 */
export async function resourceSpanSummary(
  ctx: Ctx,
  opts: { service: string; resource: string; env?: string | null; from: number; to: number; sample?: number },
): Promise<{ sampledRequests: number; rows: SpanSummaryRow[] }> {
  const sample = Math.min(500, Math.max(1, opts.sample ?? 100));
  const entries = rows<{ trace_id: string; span_id: string }>(
    await ctx.db.execute(sql`select ${spans.traceId} as trace_id, ${spans.spanId} as span_id from ${spans} where ${resourceWhere(opts)} order by ${spans.startTime} desc limit ${sample}`),
  );
  if (!entries.length) return { sampledRequests: 0, rows: [] };
  const traceIds = [...new Set(entries.map((e) => e.trace_id))];
  const all = rows<SummarySpan>(
    await ctx.db.execute(sql`
      select ${spans.traceId} as trace_id, ${spans.spanId} as span_id, ${spans.parentSpanId} as parent_span_id, ${spans.service} as service, coalesce(${spans.resource}, ${spans.name}) as name,
        (extract(epoch from ${spans.startTime}) * 1000000)::float8 as start_us, ${spans.durationMs} as duration_ms, ${spans.status} as status
      from ${spans} where ${spans.traceId} in (${sql.join(traceIds.map((t) => sql`${t}`), sql`, `)}) limit 50000`),
  );
  const byTrace = new Map<string, Map<string, SummarySpan>>();
  const children = new Map<string, SummarySpan[]>();
  for (const s of all) {
    let m = byTrace.get(s.trace_id);
    if (!m) byTrace.set(s.trace_id, (m = new Map()));
    m.set(s.span_id, s);
    if (s.parent_span_id) {
      const key = `${s.trace_id}:${s.parent_span_id}`;
      const list = children.get(key);
      if (list) list.push(s);
      else children.set(key, [s]);
    }
  }
  const groups = new Map<string, { service: string; name: string; count: number; requests: number; durSum: number; selfSum: number; errors: number }>();
  let selfTotal = 0;
  let sampled = 0;
  for (const e of entries) {
    const root = byTrace.get(e.trace_id)?.get(e.span_id);
    if (!root) continue;
    sampled++;
    const seenInRequest = new Set<string>();
    const stack: SummarySpan[] = [root];
    const visited = new Set<string>();
    while (stack.length) {
      const s = stack.pop()!;
      if (visited.has(s.span_id)) continue;
      visited.add(s.span_id);
      const kids = children.get(`${s.trace_id}:${s.span_id}`) ?? [];
      const start = Number(s.start_us) / 1000;
      const dur = Number(s.duration_ms);
      const self = Math.max(0, dur - coveredMs(kids.map((k) => [Number(k.start_us) / 1000, Number(k.start_us) / 1000 + Number(k.duration_ms)]), start, start + dur));
      const key = `${s.service}\u0000${s.name}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { service: s.service, name: s.name, count: 0, requests: 0, durSum: 0, selfSum: 0, errors: 0 }));
      g.count++;
      g.durSum += dur;
      g.selfSum += self;
      if (s.status === 'error') g.errors++;
      if (!seenInRequest.has(key)) {
        seenInRequest.add(key);
        g.requests++;
      }
      selfTotal += self;
      for (const k of kids) stack.push(k);
    }
  }
  const out: SpanSummaryRow[] = [...groups.values()].map((g) => ({
    service: g.service,
    name: g.name,
    avgSpans: sampled ? g.count / sampled : 0,
    presence: sampled ? (g.requests / sampled) * 100 : 0,
    avgMs: g.count ? g.durSum / g.count : 0,
    execShare: selfTotal > 0 ? (g.selfSum / selfTotal) * 100 : 0,
    errors: g.errors,
  }));
  out.sort((a, b) => b.execShare - a.execShare || a.service.localeCompare(b.service) || a.name.localeCompare(b.name));
  return { sampledRequests: sampled, rows: out.slice(0, 100) };
}
