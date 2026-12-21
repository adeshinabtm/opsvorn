// Read side of RUM: performance summaries, views, breakdowns, facets, error issues, sessions and
// resources. Every query takes a time range plus the shared filters (see RumFilters).
import { eq, type SQL, sql } from 'drizzle-orm';
import { rumErrorIssues } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { pickStep } from '../../shared/query';
import {
  RUM_LIMITS,
  RUM_SESSION_MAX_MS,
  RUM_SESSION_TIMEOUT_MS,
  type RumBreakdown,
  type RumBreakdownRow,
  type RumErrorSource,
  type RumEvent,
  type RumEventType,
  type RumFacets,
  type RumFacetValue,
  type RumFilters,
  type RumIssue,
  type RumIssueDetail,
  type RumIssueStatus,
  type RumPercentiles,
  type RumPerformance,
  type RumResourceRow,
  type RumSession,
  type RumSessionDetail,
  type RumTraceEvent,
  type RumTrendPoint,
  type RumViewRow,
  type RumVitalSummary,
  VITALS,
  type VitalKey,
} from '../../shared/rum';
import { andAll, epochMs, isoOf, jsonOf, likePattern, num, numOrNull, rows, strOrNull, tsParam } from './sqlutil';

type Db = Pick<Ctx, 'db'>;
type Row = Record<string, unknown>;

export interface RumQuery extends RumFilters {
  from: number;
  to: number;
}

// ---------------------------------------------------------------- filters

const FILTER_COLUMNS = {
  app: 'app_id',
  env: 'env',
  version: 'version',
  view: 'route',
  browser: 'browser',
  os: 'os',
  device: 'device',
  country: 'country',
} as const;
type FilterKey = keyof typeof FILTER_COLUMNS;
const FILTER_KEYS = Object.keys(FILTER_COLUMNS) as FilterKey[];

function syntheticCond(q: RumFilters, alias: string): SQL | null {
  const mode = q.synthetics ?? 'exclude';
  if (mode === 'include') return null;
  return sql.raw(mode === 'only' ? `${alias}.synthetic` : `not ${alias}.synthetic`);
}

/** Conditions on rum_events (aliased) for the range and filters, optionally ignoring one filter. */
function eventConds(q: RumQuery, alias = 'e', skip?: FilterKey): SQL[] {
  const out: SQL[] = [sql`${sql.raw(alias)}.ts >= ${tsParam(q.from)}`, sql`${sql.raw(alias)}.ts < ${tsParam(q.to)}`];
  for (const key of FILTER_KEYS) {
    const v = q[key];
    if (key === skip || v === undefined || v === '') continue;
    out.push(sql`${sql.raw(`${alias}.${FILTER_COLUMNS[key]}`)} = ${v}`);
  }
  const syn = syntheticCond(q, alias);
  if (syn) out.push(syn);
  return out;
}

/** Conditions on rum_sessions `s` for sessions overlapping the range. */
function sessionConds(q: RumQuery): SQL[] {
  const out: SQL[] = [sql`s.last_seen_at >= ${tsParam(q.from)}`, sql`s.started_at < ${tsParam(q.to)}`];
  for (const key of FILTER_KEYS) {
    const v = q[key];
    if (v === undefined || v === '') continue;
    if (key === 'view') {
      out.push(sql`exists (select 1 from rum_events v where v.app_id = s.app_id and v.session_id = s.id and v.type = 'view' and v.route = ${v})`);
    } else out.push(sql`${sql.raw(`s.${FILTER_COLUMNS[key]}`)} = ${v}`);
  }
  const syn = syntheticCond(q, 's');
  if (syn) out.push(syn);
  return out;
}

// ---------------------------------------------------------------- shared aggregates

const VITAL_COLUMN: Record<VitalKey | 'loading', string> = {
  loading: 'loading_time_ms',
  lcp: 'lcp_ms',
  fcp: 'fcp_ms',
  inp: 'inp_ms',
  ttfb: 'ttfb_ms',
  cls: 'cls',
};

const pct = (p: number, col: string) => `percentile_cont(${p}) within group (order by ${col})`;

/** p50/p75/p90/p99 + count of loading time as load_p50… load_n. */
const LOADING_COLUMNS = sql.raw(
  [
    `${pct(0.5, 'e.loading_time_ms')} as load_p50`,
    `${pct(0.75, 'e.loading_time_ms')} as load_p75`,
    `${pct(0.9, 'e.loading_time_ms')} as load_p90`,
    `${pct(0.99, 'e.loading_time_ms')} as load_p99`,
    'count(e.loading_time_ms)::int as load_n',
  ].join(', '),
);

/** p75, sample count and good / poor counts for every vital, as lcp_p75, lcp_n, lcp_good, lcp_poor… */
const VITAL_COLUMNS = sql.raw(
  VITALS.map((v) => {
    const c = `e.${VITAL_COLUMN[v.key]}`;
    return [
      `${pct(0.75, c)} as ${v.key}_p75`,
      `count(${c})::int as ${v.key}_n`,
      `(count(*) filter (where ${c} <= ${v.good}))::int as ${v.key}_good`,
      `(count(*) filter (where ${c} > ${v.poor}))::int as ${v.key}_poor`,
    ].join(', ');
  }).join(', '),
);

/** p75 of loading time and every vital as loading, lcp, inp… */
const P75_COLUMNS = sql.raw((['loading', ...VITALS.map((v) => v.key)] as Array<VitalKey | 'loading'>).map((k) => `${pct(0.75, `e.${VITAL_COLUMN[k]}`)} as ${k}`).join(', '));

function loadingOf(r: Row | undefined): RumPercentiles {
  return {
    p50: numOrNull(r?.load_p50),
    p75: numOrNull(r?.load_p75),
    p90: numOrNull(r?.load_p90),
    p99: numOrNull(r?.load_p99),
    count: num(r?.load_n),
  };
}

function vitalOf(r: Row | undefined, key: VitalKey): RumVitalSummary {
  const n = num(r?.[`${key}_n`]);
  const good = n ? num(r?.[`${key}_good`]) / n : 0;
  const poor = n ? num(r?.[`${key}_poor`]) / n : 0;
  return {
    key,
    p75: n ? numOrNull(r?.[`${key}_p75`]) : null,
    count: n,
    good,
    needsImprovement: n ? Math.max(0, 1 - good - poor) : 0,
    poor,
  };
}

/** Bucket start (epoch ms) of `e.ts` for a step. */
const bucketOf = (step: number) => sql`(floor(${epochMs('e.ts')} / ${step}::float8) * ${step}::float8)::float8`;

const FRUSTRATION_SIGNALS = sql.raw(`coalesce(sum(case when e.frustration is null then 0 else array_length(string_to_array(e.frustration, ','), 1) end), 0)::int`);

// ---------------------------------------------------------------- performance

export async function rumPerformance(ctx: Db, q: RumQuery): Promise<RumPerformance> {
  const step = pickStep(q.to - q.from, 120);
  const where = andAll(eventConds(q));
  const [summary] = rows<Row>(
    await ctx.db.execute(sql`
      select count(*)::int as views, ${LOADING_COLUMNS}, ${VITAL_COLUMNS}
      from rum_events e where e.type = 'view' and ${where}`),
  );
  const [counts] = rows<Row>(
    await ctx.db.execute(sql`
      select (count(*) filter (where e.type = 'error'))::int as errors,
             (count(*) filter (where e.type = 'action'))::int as actions,
             ${FRUSTRATION_SIGNALS} as frustrations
      from rum_events e where e.type in ('error', 'action') and ${where}`),
  );
  const [sessions] = rows<Row>(
    await ctx.db.execute(sql`
      select count(*)::int as sessions, (count(*) filter (where s.error_count > 0))::int as with_errors
      from rum_sessions s where ${andAll(sessionConds(q))}`),
  );
  const viewBuckets = rows<Row>(
    await ctx.db.execute(sql`
      select ${bucketOf(step)} as t, count(*)::int as views, count(distinct e.session_id)::int as sessions, ${P75_COLUMNS}
      from rum_events e where e.type = 'view' and ${where} group by 1`),
  );
  const errorBuckets = rows<Row>(
    await ctx.db.execute(sql`
      select ${bucketOf(step)} as t, count(*)::int as errors
      from rum_events e where e.type = 'error' and ${where} group by 1`),
  );

  const byT = new Map<number, RumTrendPoint>();
  const point = (t: number): RumTrendPoint => {
    let p = byT.get(t);
    if (!p) byT.set(t, (p = { t, views: 0, errors: 0, sessions: 0, loading: null, lcp: null, inp: null, cls: null, fcp: null, ttfb: null }));
    return p;
  };
  const start = Math.floor(q.from / step) * step;
  for (let t = start; t < q.to; t += step) point(t);
  for (const r of viewBuckets) {
    const p = point(num(r.t));
    p.views = num(r.views);
    p.sessions = num(r.sessions);
    p.loading = numOrNull(r.loading);
    for (const v of VITALS) p[v.key] = numOrNull(r[v.key]);
  }
  for (const r of errorBuckets) point(num(r.t)).errors = num(r.errors);

  const sessionCount = num(sessions?.sessions);
  const slowestViews = (await rumViews(ctx, q, { sort: 'loading' })).filter((v) => v.loading.count > 0).slice(0, 10);
  return {
    vitals: VITALS.map((v) => vitalOf(summary, v.key)),
    loading: loadingOf(summary),
    sessions: sessionCount,
    views: num(summary?.views),
    errors: num(counts?.errors),
    actions: num(counts?.actions),
    frustrations: num(counts?.frustrations),
    errorSessionRate: sessionCount ? num(sessions?.with_errors) / sessionCount : 0,
    step,
    trend: [...byT.values()].sort((a, b) => a.t - b.t),
    slowestViews,
  };
}

// ---------------------------------------------------------------- views

export const RUM_VIEW_SORTS = ['views', 'sessions', 'errors', 'timeSpent', 'loading', 'lcp', 'inp', 'cls', 'fcp', 'ttfb'] as const;
export type RumViewSort = (typeof RUM_VIEW_SORTS)[number];

function viewSortValue(v: RumViewRow, sort: RumViewSort): number | null {
  switch (sort) {
    case 'views':
    case 'sessions':
    case 'errors':
      return v[sort];
    case 'timeSpent':
      return v.avgTimeSpent;
    case 'loading':
      return v.loading.p75;
    default:
      return v.vitals[sort].p75;
  }
}

export async function rumViews(ctx: Db, q: RumQuery, opts: { sort?: RumViewSort; dir?: 'asc' | 'desc'; limit?: number } = {}): Promise<RumViewRow[]> {
  const where = andAll(eventConds(q));
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select coalesce(e.route, '/') as route, count(*)::int as views, count(distinct e.session_id)::int as sessions,
             avg(e.duration_ms)::float8 as time_spent, ${LOADING_COLUMNS}, ${VITAL_COLUMNS}
      from rum_events e where e.type = 'view' and ${where}
      group by 1 order by 2 desc limit 500`),
  );
  const errors = rows<Row>(
    await ctx.db.execute(sql`
      select coalesce(e.route, '/') as route, count(*)::int as n
      from rum_events e where e.type = 'error' and ${where} group by 1`),
  );
  const errorsBy = new Map(errors.map((r) => [String(r.route), num(r.n)]));
  const out: RumViewRow[] = list.map((r) => ({
    route: String(r.route),
    views: num(r.views),
    sessions: num(r.sessions),
    errors: errorsBy.get(String(r.route)) ?? 0,
    avgTimeSpent: numOrNull(r.time_spent),
    loading: loadingOf(r),
    vitals: Object.fromEntries(VITALS.map((v) => [v.key, vitalOf(r, v.key)])) as Record<VitalKey, RumVitalSummary>,
  }));
  const sort = opts.sort ?? 'views';
  const dir = opts.dir === 'asc' ? 1 : -1;
  out.sort((a, b) => {
    const va = viewSortValue(a, sort);
    const vb = viewSortValue(b, sort);
    if (va === null || vb === null) return va === vb ? b.views - a.views : va === null ? 1 : -1;
    return va === vb ? b.views - a.views : (va - vb) * dir;
  });
  return out.slice(0, opts.limit ?? 200);
}

// ---------------------------------------------------------------- breakdowns and facets

const BREAKDOWN_COLUMN: Record<RumBreakdown, string> = {
  view: 'route',
  browser: 'browser',
  os: 'os',
  device: 'device',
  country: 'country',
  version: 'version',
  env: 'env',
};

export async function rumBreakdown(ctx: Db, q: RumQuery, by: RumBreakdown, limit = 20): Promise<RumBreakdownRow[]> {
  const col = sql.raw(`coalesce(e.${BREAKDOWN_COLUMN[by]}, '')`);
  const where = andAll(eventConds(q));
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select ${col} as value, count(*)::int as views, count(distinct e.session_id)::int as sessions, ${P75_COLUMNS}
      from rum_events e where e.type = 'view' and ${where}
      group by 1 order by 2 desc limit ${limit}`),
  );
  const errors = rows<Row>(
    await ctx.db.execute(sql`
      select ${col} as value, count(*)::int as n
      from rum_events e where e.type = 'error' and ${where} group by 1`),
  );
  const errorsBy = new Map(errors.map((r) => [String(r.value), num(r.n)]));
  return list.map((r) => ({
    value: String(r.value),
    views: num(r.views),
    sessions: num(r.sessions),
    errors: errorsBy.get(String(r.value)) ?? 0,
    loadingP75: numOrNull(r.loading),
    lcpP75: numOrNull(r.lcp),
    inpP75: numOrNull(r.inp),
    clsP75: numOrNull(r.cls),
  }));
}

const FACETS: Array<[keyof RumFacets, FilterKey]> = [
  ['env', 'env'],
  ['version', 'version'],
  ['view', 'view'],
  ['browser', 'browser'],
  ['os', 'os'],
  ['device', 'device'],
  ['country', 'country'],
];

/** Values of each filter dimension (views per value), each ignoring its own filter. */
export async function rumFacets(ctx: Db, q: RumQuery, limit = 50): Promise<RumFacets> {
  const out = {} as RumFacets;
  for (const [facet, key] of FACETS) {
    const col = sql.raw(`e.${FILTER_COLUMNS[key]}`);
    const list = rows<Row>(
      await ctx.db.execute(sql`
        select ${col} as value, count(*)::int as count
        from rum_events e where e.type = 'view' and ${col} is not null and ${andAll(eventConds(q, 'e', key))}
        group by 1 order by 2 desc, 1 limit ${limit}`),
    );
    out[facet] = list.map((r) => ({ value: String(r.value), count: num(r.count) }));
  }
  return out;
}

// ---------------------------------------------------------------- events

const EVENT_COLUMNS = sql.raw(
  [
    'e.id::float8 as id',
    'e.app_id::text as app_id',
    'e.session_id',
    'e.view_id',
    'e.type',
    'e.kind',
    '(extract(epoch from e.ts) * 1000)::float8 as ts_ms',
    'e.name',
    'e.url',
    'e.host',
    'e.path',
    'e.route',
    'e.duration_ms',
    'e.status',
    'e.size_bytes::float8 as size_bytes',
    'e.fingerprint',
    'e.trace_id',
    'e.frustration',
    'e.browser',
    'e.os',
    'e.device',
    'e.country',
    'e.version',
    'e.loading_time_ms',
    'e.lcp_ms',
    'e.fcp_ms',
    'e.inp_ms',
    'e.ttfb_ms',
    'e.cls',
    'e.attributes',
  ].join(', '),
);

function toEvent(r: Row): RumEvent {
  const vitals: RumEvent['vitals'] = {};
  for (const k of ['loading', ...VITALS.map((v) => v.key)] as Array<VitalKey | 'loading'>) {
    const v = numOrNull(r[VITAL_COLUMN[k]]);
    if (v !== null) vitals[k] = v;
  }
  return {
    id: num(r.id),
    appId: String(r.app_id),
    sessionId: String(r.session_id),
    viewId: strOrNull(r.view_id),
    type: String(r.type) as RumEventType,
    kind: strOrNull(r.kind),
    ts: isoOf(r.ts_ms),
    name: strOrNull(r.name),
    url: strOrNull(r.url),
    host: strOrNull(r.host),
    path: strOrNull(r.path),
    route: strOrNull(r.route),
    durationMs: numOrNull(r.duration_ms),
    status: numOrNull(r.status),
    sizeBytes: numOrNull(r.size_bytes),
    fingerprint: strOrNull(r.fingerprint),
    traceId: strOrNull(r.trace_id),
    frustration: strOrNull(r.frustration),
    browser: strOrNull(r.browser),
    os: strOrNull(r.os),
    device: strOrNull(r.device),
    country: strOrNull(r.country),
    version: strOrNull(r.version),
    vitals,
    attributes: jsonOf<Record<string, unknown>>(r.attributes, {}),
  };
}

// ---------------------------------------------------------------- error issues

export interface RumIssueQuery extends RumQuery {
  status?: RumIssueStatus | 'all';
  source?: RumErrorSource;
  /** Matches message, type or culprit. */
  query?: string;
  sort?: 'count' | 'sessions' | 'last' | 'first';
  limit?: number;
}

const SPARK_BUCKETS = 24;

const ISSUE_COLUMNS = sql.raw(
  [
    'i.id::text as id',
    'i.app_id::text as app_id',
    'a.name as app_name',
    'i.fingerprint',
    'i.type',
    'i.message',
    'i.source',
    'i.culprit',
    'i.status',
    'i.count::float8 as total',
    '(extract(epoch from i.first_seen_at) * 1000)::float8 as first_ms',
    '(extract(epoch from i.last_seen_at) * 1000)::float8 as last_ms',
    'i.first_version',
    'i.last_version',
  ].join(', '),
);

function toIssue(r: Row, sparkline: number[]): RumIssue {
  return {
    id: String(r.id),
    appId: String(r.app_id),
    appName: String(r.app_name ?? ''),
    fingerprint: String(r.fingerprint),
    type: String(r.type),
    message: String(r.message ?? ''),
    source: String(r.source) as RumErrorSource,
    culprit: strOrNull(r.culprit),
    status: String(r.status) as RumIssueStatus,
    totalCount: num(r.total),
    firstSeenAt: isoOf(r.first_ms),
    lastSeenAt: isoOf(r.last_ms),
    firstVersion: strOrNull(r.first_version),
    lastVersion: strOrNull(r.last_version),
    count: num(r.n),
    sessions: num(r.sessions),
    sparkline,
  };
}

/** Occurrences per issue in SPARK_BUCKETS equal buckets over the range, keyed by app|fingerprint. */
async function sparklines(ctx: Db, q: RumQuery, keys: Array<{ appId: string; fingerprint: string }>): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!keys.length) return out;
  const size = Math.max(1, (q.to - q.from) / SPARK_BUCKETS);
  const fps = [...new Set(keys.map((k) => k.fingerprint))];
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select e.app_id::text as app_id, e.fingerprint,
             least(${SPARK_BUCKETS - 1}, greatest(0, floor((${epochMs('e.ts')} - ${q.from}::float8) / ${size}::float8)))::int as b,
             count(*)::int as n
      from rum_events e
      where e.type = 'error' and e.fingerprint in ${fps} and ${andAll(eventConds(q))}
      group by 1, 2, 3`),
  );
  for (const r of list) {
    const key = `${r.app_id}|${r.fingerprint}`;
    let arr = out.get(key);
    if (!arr) out.set(key, (arr = new Array<number>(SPARK_BUCKETS).fill(0)));
    arr[num(r.b)] = num(r.n);
  }
  return out;
}

export async function rumIssues(ctx: Db, q: RumIssueQuery): Promise<RumIssue[]> {
  const conds: SQL[] = [];
  if (q.status && q.status !== 'all') conds.push(sql`i.status = ${q.status}`);
  if (q.source) conds.push(sql`i.source = ${q.source}`);
  if (q.query?.trim()) {
    const pat = likePattern(q.query.trim());
    conds.push(sql`(i.message ilike ${pat} or i.type ilike ${pat} or coalesce(i.culprit, '') ilike ${pat})`);
  }
  const order = { count: 'occ.n desc', sessions: 'occ.sessions desc, occ.n desc', last: 'occ.last_ts desc', first: 'i.first_seen_at desc' }[q.sort ?? 'count'];
  const list = rows<Row>(
    await ctx.db.execute(sql`
      with occ as (
        select e.app_id, e.fingerprint, count(*)::int as n, count(distinct e.session_id)::int as sessions, max(e.ts) as last_ts
        from rum_events e
        where e.type = 'error' and e.fingerprint is not null and ${andAll(eventConds(q))}
        group by e.app_id, e.fingerprint
      )
      select ${ISSUE_COLUMNS}, occ.n, occ.sessions
      from occ
      join rum_error_issues i on i.app_id = occ.app_id and i.fingerprint = occ.fingerprint
      join rum_apps a on a.id = i.app_id
      where ${andAll(conds)}
      order by ${sql.raw(order)}, i.id
      limit ${Math.min(500, Math.max(1, q.limit ?? 100))}`),
  );
  const spark = await sparklines(
    ctx,
    q,
    list.map((r) => ({ appId: String(r.app_id), fingerprint: String(r.fingerprint) })),
  );
  return list.map((r) => toIssue(r, spark.get(`${r.app_id}|${r.fingerprint}`) ?? new Array<number>(SPARK_BUCKETS).fill(0)));
}

const ISSUE_BREAKDOWNS: Array<[keyof RumIssueDetail['breakdowns'], string]> = [
  ['browser', 'browser'],
  ['os', 'os'],
  ['device', 'device'],
  ['version', 'version'],
  ['view', 'route'],
];

export async function rumIssueDetail(ctx: Db, id: string, q: RumQuery): Promise<RumIssueDetail | null> {
  const [issue] = rows<Row>(
    await ctx.db.execute(sql`
      select ${ISSUE_COLUMNS}, i.sample
      from rum_error_issues i join rum_apps a on a.id = i.app_id
      where i.id = ${id}`),
  );
  if (!issue) return null;
  const scoped: RumQuery = { ...q, app: String(issue.app_id) };
  const where = andAll([...eventConds(scoped), sql`e.type = 'error'`, sql`e.fingerprint = ${String(issue.fingerprint)}`]);
  const step = pickStep(q.to - q.from, 60);
  const [totals] = rows<Row>(await ctx.db.execute(sql`select count(*)::int as n, count(distinct e.session_id)::int as sessions from rum_events e where ${where}`));
  const series = rows<Row>(await ctx.db.execute(sql`select ${bucketOf(step)} as t, count(*)::int as n from rum_events e where ${where} group by 1`));
  const breakdowns = {} as RumIssueDetail['breakdowns'];
  for (const [key, column] of ISSUE_BREAKDOWNS) {
    const col = sql.raw(`coalesce(e.${column}, '')`);
    const list = rows<Row>(await ctx.db.execute(sql`select ${col} as value, count(*)::int as count from rum_events e where ${where} group by 1 order by 2 desc, 1 limit 10`));
    breakdowns[key] = list.map((r) => ({ value: String(r.value), count: num(r.count) }) satisfies RumFacetValue);
  }
  const recent = rows<Row>(await ctx.db.execute(sql`select ${EVENT_COLUMNS} from rum_events e where ${where} order by e.ts desc, e.id desc limit 20`)).map(toEvent);
  const spark = await sparklines(ctx, scoped, [{ appId: String(issue.app_id), fingerprint: String(issue.fingerprint) }]);

  const counts = new Map(series.map((r) => [num(r.t), num(r.n)]));
  const occurrences: RumIssueDetail['occurrences'] = [];
  for (let t = Math.floor(q.from / step) * step; t < q.to; t += step) occurrences.push({ t, count: counts.get(t) ?? 0 });
  return {
    ...toIssue({ ...issue, n: totals?.n, sessions: totals?.sessions }, spark.get(`${issue.app_id}|${issue.fingerprint}`) ?? new Array<number>(SPARK_BUCKETS).fill(0)),
    sample: jsonOf<Record<string, unknown>>(issue.sample, {}),
    step,
    occurrences,
    breakdowns,
    recent,
  };
}

/** Sets an issue's status; resolving records when, so a later occurrence reopens it. */
export async function setRumIssueStatus(ctx: Db, id: string, status: RumIssueStatus, now = Date.now()): Promise<boolean> {
  const updated = await ctx.db
    .update(rumErrorIssues)
    .set({ status, resolvedAt: status === 'resolved' ? new Date(now) : null })
    .where(eq(rumErrorIssues.id, id))
    .returning({ id: rumErrorIssues.id });
  return updated.length > 0;
}

// ---------------------------------------------------------------- sessions

export const RUM_SESSION_SORTS = ['recent', 'started', 'duration', 'views', 'errors', 'frustrations'] as const;
export type RumSessionSort = (typeof RUM_SESSION_SORTS)[number];

export interface RumSessionQuery extends RumQuery {
  /** Session id, user id / name / email, a URL fragment or the trace id of one of its requests. */
  query?: string;
  hasErrors?: boolean;
  hasFrustration?: boolean;
  minDurationMs?: number;
  sort?: RumSessionSort;
  limit?: number;
  offset?: number;
}

const SESSION_COLUMNS = sql.raw(
  [
    's.id',
    's.app_id::text as app_id',
    'a.name as app_name',
    '(extract(epoch from s.started_at) * 1000)::float8 as started_ms',
    '(extract(epoch from s.last_seen_at) * 1000)::float8 as seen_ms',
    's.service',
    's.env',
    's.version',
    's.user_id',
    's.user_name',
    's.user_email',
    's.browser',
    's.browser_version',
    's.os',
    's.os_version',
    's.device',
    's.country',
    's.synthetic',
    's.view_count',
    's.error_count',
    's.action_count',
    's.frustration_count',
    's.resource_count',
    's.long_task_count',
    's.first_url',
    's.last_url',
  ].join(', '),
);

function toSession(r: Row, now: number): RumSession {
  const started = num(r.started_ms);
  const seen = num(r.seen_ms);
  return {
    id: String(r.id),
    appId: String(r.app_id),
    appName: String(r.app_name ?? ''),
    startedAt: isoOf(started),
    lastSeenAt: isoOf(seen),
    durationMs: Math.max(0, seen - started),
    active: now - seen < RUM_SESSION_TIMEOUT_MS && now - started < RUM_SESSION_MAX_MS,
    service: strOrNull(r.service),
    env: strOrNull(r.env),
    version: strOrNull(r.version),
    user: { id: strOrNull(r.user_id), name: strOrNull(r.user_name), email: strOrNull(r.user_email) },
    browser: strOrNull(r.browser),
    browserVersion: strOrNull(r.browser_version),
    os: strOrNull(r.os),
    osVersion: strOrNull(r.os_version),
    device: strOrNull(r.device),
    country: strOrNull(r.country),
    synthetic: r.synthetic === true || r.synthetic === 't' || r.synthetic === 'true',
    viewCount: num(r.view_count),
    errorCount: num(r.error_count),
    actionCount: num(r.action_count),
    frustrationCount: num(r.frustration_count),
    resourceCount: num(r.resource_count),
    longTaskCount: num(r.long_task_count),
    firstUrl: strOrNull(r.first_url),
    lastUrl: strOrNull(r.last_url),
  };
}

const SESSION_ORDER: Record<RumSessionSort, string> = {
  recent: 's.last_seen_at desc',
  started: 's.started_at desc',
  duration: '(s.last_seen_at - s.started_at) desc',
  views: 's.view_count desc, s.last_seen_at desc',
  errors: 's.error_count desc, s.last_seen_at desc',
  frustrations: 's.frustration_count desc, s.last_seen_at desc',
};

export async function rumSessions(ctx: Db, q: RumSessionQuery, now = Date.now()): Promise<{ sessions: RumSession[]; total: number }> {
  const conds = sessionConds(q);
  if (q.hasErrors) conds.push(sql`s.error_count > 0`);
  if (q.hasFrustration) conds.push(sql`s.frustration_count > 0`);
  if (q.minDurationMs && q.minDurationMs > 0) conds.push(sql`s.last_seen_at - s.started_at >= make_interval(secs => ${q.minDurationMs / 1000}::float8)`);
  const text = q.query?.trim();
  if (text) {
    const pat = likePattern(text);
    // A pasted trace id finds the session whose request started that backend trace.
    const trace = /^[0-9a-f]{32}$/i.test(text)
      ? sql` or (s.app_id, s.id) in (select e.app_id, e.session_id from rum_events e where e.trace_id = ${text.toLowerCase()})`
      : sql``;
    conds.push(
      sql`(s.id = ${text} or s.user_id ilike ${pat} or s.user_name ilike ${pat} or s.user_email ilike ${pat} or s.first_url ilike ${pat} or s.last_url ilike ${pat}${trace})`,
    );
  }
  const where = andAll(conds);
  const limit = Math.min(200, Math.max(1, q.limit ?? 50));
  const offset = Math.max(0, q.offset ?? 0);
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select ${SESSION_COLUMNS}
      from rum_sessions s join rum_apps a on a.id = s.app_id
      where ${where}
      order by ${sql.raw(SESSION_ORDER[q.sort ?? 'recent'])}, s.id
      limit ${limit} offset ${offset}`),
  );
  const [total] = rows<Row>(await ctx.db.execute(sql`select count(*)::int as n from rum_sessions s where ${where}`));
  return { sessions: list.map((r) => toSession(r, now)), total: num(total?.n) };
}

export async function rumSessionDetail(ctx: Db, id: string, appId?: string, now = Date.now()): Promise<RumSessionDetail | null> {
  const [s] = rows<Row>(
    await ctx.db.execute(sql`
      select ${SESSION_COLUMNS}, s.context
      from rum_sessions s join rum_apps a on a.id = s.app_id
      where s.id = ${id} ${appId ? sql`and s.app_id = ${appId}` : sql``}
      order by s.last_seen_at desc limit 1`),
  );
  if (!s) return null;
  const max = RUM_LIMITS.timelineEvents;
  const events = rows<Row>(
    await ctx.db.execute(sql`
      select ${EVENT_COLUMNS} from rum_events e
      where e.app_id = ${String(s.app_id)} and e.session_id = ${id}
      order by e.ts, e.id limit ${max + 1}`),
  ).map(toEvent);
  const issues = rows<Row>(
    await ctx.db.execute(sql`
      select i.fingerprint, i.id::text as id from rum_error_issues i
      where i.app_id = ${String(s.app_id)} and i.fingerprint in (
        select e.fingerprint from rum_events e
        where e.app_id = ${String(s.app_id)} and e.session_id = ${id} and e.type = 'error' and e.fingerprint is not null)`),
  );
  return {
    session: { ...toSession(s, now), context: jsonOf<Record<string, unknown>>(s.context, {}) },
    events: events.slice(0, max),
    truncated: events.length > max,
    issues: Object.fromEntries(issues.map((r) => [String(r.fingerprint), String(r.id)])),
  };
}

/** Browser events that carried a trace id (API calls and their network errors), oldest first. */
export async function rumTraceEvents(ctx: Db, traceId: string, limit = 20): Promise<RumTraceEvent[]> {
  const res = await ctx.db.execute(sql`
    select ${EVENT_COLUMNS}, a.name as app_name
    from rum_events e join rum_apps a on a.id = e.app_id
    where e.trace_id = ${traceId.toLowerCase()}
    order by e.ts, e.id limit ${limit}`);
  return rows<Row>(res).map((r) => ({ ...toEvent(r), appName: String(r.app_name) }));
}

// ---------------------------------------------------------------- resources

export const RUM_RESOURCE_SORTS = ['count', 'errors', 'errorRate', 'p50', 'p75', 'p95', 'p99', 'size'] as const;
export type RumResourceSort = (typeof RUM_RESOURCE_SORTS)[number];

export interface RumResourceQuery extends RumQuery {
  groupBy?: 'endpoint' | 'host';
  /** A resource kind, or "api" for fetch + XHR calls. */
  kind?: string;
  /** Matches the host or the endpoint name. */
  query?: string;
  host?: string;
  sort?: RumResourceSort;
  limit?: number;
}

function resourceSortValue(r: RumResourceRow, sort: RumResourceSort): number | null {
  return sort === 'size' ? r.avgSize : r[sort];
}

export async function rumResources(ctx: Db, q: RumResourceQuery): Promise<RumResourceRow[]> {
  const conds = eventConds(q);
  if (q.kind === 'api') conds.push(sql`e.kind in ('fetch', 'xhr')`);
  else if (q.kind) conds.push(sql`e.kind = ${q.kind}`);
  if (q.host) conds.push(sql`e.host = ${q.host}`);
  if (q.query?.trim()) {
    const pat = likePattern(q.query.trim());
    conds.push(sql`(e.name ilike ${pat} or coalesce(e.host, '') ilike ${pat})`);
  }
  const byHost = q.groupBy === 'host';
  const keys = byHost
    ? sql.raw(`coalesce(e.host, '') as host, coalesce(e.host, '') as name, coalesce(mode() within group (order by e.kind), 'other') as kind`)
    : sql.raw(`coalesce(e.host, '') as host, coalesce(e.name, '') as name, coalesce(e.kind, 'other') as kind`);
  const groupBy = sql.raw(byHost ? '1' : '1, 2, 3');
  const list = rows<Row>(
    await ctx.db.execute(sql`
      select ${keys}, count(*)::int as n,
             (count(*) filter (where e.status >= 400 or e.status = 0))::int as errors,
             ${sql.raw(`${pct(0.5, 'e.duration_ms')} as p50, ${pct(0.75, 'e.duration_ms')} as p75, ${pct(0.95, 'e.duration_ms')} as p95, ${pct(0.99, 'e.duration_ms')} as p99`)},
             avg(e.size_bytes)::float8 as avg_size,
             count(e.trace_id)::int as traced,
             (array_agg(e.trace_id order by e.duration_ms desc) filter (where e.trace_id is not null))[1] as sample_trace
      from rum_events e
      where e.type = 'resource' and ${andAll(conds)}
      group by ${groupBy} order by n desc limit 500`),
  );
  const out: RumResourceRow[] = list.map((r) => {
    const count = num(r.n);
    const errors = num(r.errors);
    return {
      host: String(r.host),
      name: String(r.name),
      kind: String(r.kind),
      count,
      errors,
      errorRate: count ? errors / count : 0,
      p50: numOrNull(r.p50),
      p75: numOrNull(r.p75),
      p95: numOrNull(r.p95),
      p99: numOrNull(r.p99),
      avgSize: numOrNull(r.avg_size),
      traced: num(r.traced),
      sampleTraceId: strOrNull(r.sample_trace),
    };
  });
  const sort = q.sort ?? 'count';
  out.sort((a, b) => {
    const va = resourceSortValue(a, sort);
    const vb = resourceSortValue(b, sort);
    if (va === null || vb === null) return va === vb ? b.count - a.count : va === null ? 1 : -1;
    return va === vb ? b.count - a.count : vb - va;
  });
  return out.slice(0, Math.min(500, Math.max(1, q.limit ?? 100)));
}
