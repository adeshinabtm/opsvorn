// Read side of mobile RUM: crash-free rates, crash issues, crash detail with breadcrumbs, vitals and
// releases. Raw SQL selects epoch milliseconds and plain numbers so PGlite and node-postgres agree.
import { and, desc, eq, type SQL, sql } from 'drizzle-orm';
import { mobileCrashes, mobileIssues } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import {
  type BinaryImage,
  type Breadcrumb,
  compareVersions,
  type CountByKey,
  crashFreeRate,
  type CrashFreeStats,
  type CrashKind,
  healthOf,
  type MissingSymbol,
  type MobileCrash,
  type MobileCrashSummary,
  type MobileFrame,
  type MobileIssueDetail,
  type MobileIssueListItem,
  type MobileIssueStatus,
  type MobileOverview,
  type MobileRelease,
  type MobileReleaseCompare,
  type MobileReleases,
  type MobileSeriesPoint,
  type MobileThread,
  type MobileVersionShare,
  type MobileVitals,
  SYMBOLICATION_STATES,
  type SymbolicationState,
  type VitalBreakdown,
  type VitalRow,
} from '../../shared/mobile';
import { andAll, jsonOf, likePattern, num, numOrNull, rows } from '../rum/sqlutil';
import { getMobileApp, requireMobileApp } from './apps';
import { type IssueRow, issueReach, toMobileIssue } from './issues';

type DbCtx = Pick<Ctx, 'db'>;
export type CrashRow = typeof mobileCrashes.$inferSelect;

export interface MobileRange {
  from: number;
  to: number;
  /** Only this app version. */
  version?: string | null;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const STEPS = [5 * MIN, 15 * MIN, 30 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 7 * DAY];

/** A round bucket size giving at most `maxPoints` buckets over `rangeMs`. */
export function bucketFor(rangeMs: number, maxPoints = 100): number {
  for (const s of STEPS) if (rangeMs / s <= maxPoints) return s;
  return STEPS[STEPS.length - 1]!;
}

const iso = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const uuidList = (ids: string[]) => sql.join(
  ids.map((id) => sql`${id}::uuid`),
  sql`, `,
);
/** Start of the bucket containing `col`, epoch ms (bucketMs is ours, never user input). */
const bucketOf = (col: string, bucketMs: number) => sql.raw(`(floor(extract(epoch from ${col}) * 1000 / ${Math.round(bucketMs)}) * ${Math.round(bucketMs)})::float8`);

function bucketStarts(from: number, to: number, bucketMs: number): number[] {
  const out: number[] = [];
  for (let t = Math.floor(from / bucketMs) * bucketMs; t < to && out.length < 1000; t += bucketMs) out.push(t);
  return out;
}

function sessionScope(appId: string, r: MobileRange, alias = ''): SQL {
  const p = alias ? `${alias}.` : '';
  const parts = [
    sql.raw(`${p}app_id = `).append(sql`${appId}::uuid`),
    sql.raw(`${p}started_at >= `).append(iso(r.from)),
    sql.raw(`${p}started_at < `).append(iso(r.to)),
    sql.raw(`not ${p}synthetic`),
  ];
  if (r.version) parts.push(sql.raw(`${p}version = `).append(sql`${r.version}`));
  return andAll(parts);
}

/** `app_id`, `ts` range and version filter for the crashes, views and app starts tables. */
function tsScope(appId: string, r: MobileRange, alias = ''): SQL {
  const p = alias ? `${alias}.` : '';
  const parts = [sql.raw(`${p}app_id = `).append(sql`${appId}::uuid`), sql.raw(`${p}ts >= `).append(iso(r.from)), sql.raw(`${p}ts < `).append(iso(r.to))];
  if (r.version) parts.push(sql.raw(`${p}version = `).append(sql`${r.version}`));
  return andAll(parts);
}

// ---------------------------------------------------------------------------- crash-free rates

interface StatsRaw {
  sessions: unknown;
  crashed: unknown;
  users: unknown;
  crashed_users: unknown;
  anr: unknown;
  hang: unknown;
}

const STATS_COLUMNS = sql.raw(`count(*)::int as sessions,
  count(*) filter (where crashed)::int as crashed,
  count(distinct coalesce(user_id, 'session:' || id))::int as users,
  count(distinct coalesce(user_id, 'session:' || id)) filter (where crashed)::int as crashed_users,
  count(*) filter (where anr_count > 0)::int as anr,
  count(*) filter (where hang_count > 0)::int as hang`);

function toStats(r: StatsRaw | undefined): CrashFreeStats {
  const sessions = num(r?.sessions);
  const crashedSessions = num(r?.crashed);
  const users = num(r?.users);
  const crashedUsers = num(r?.crashed_users);
  return {
    sessions,
    crashedSessions,
    users,
    crashedUsers,
    crashFreeSessions: crashFreeRate(sessions, crashedSessions),
    crashFreeUsers: crashFreeRate(users, crashedUsers),
    anrSessions: num(r?.anr),
    hangSessions: num(r?.hang),
  };
}

/** Crash-free sessions and users (synthetic sessions excluded) for sessions started in the range. */
export async function crashFreeStats(ctx: DbCtx, appId: string, r: MobileRange): Promise<CrashFreeStats> {
  const res = await ctx.db.execute(sql`select ${STATS_COLUMNS} from mobile_sessions where ${sessionScope(appId, r)}`);
  return toStats(rows<StatsRaw>(res)[0]);
}

/** Crash-free stats per app version (sessions without a version are left out). */
export async function crashFreeByVersion(ctx: DbCtx, appId: string, r: MobileRange): Promise<Map<string, CrashFreeStats>> {
  const res = await ctx.db.execute(
    sql`select version, ${STATS_COLUMNS} from mobile_sessions where ${sessionScope(appId, r)} and version is not null group by version`,
  );
  const out = new Map<string, CrashFreeStats>();
  for (const row of rows<StatsRaw & { version: string }>(res)) out.set(row.version, toStats(row));
  return out;
}

/** p90 of cold starts in the range (ms), or null without data. */
export async function coldStartP90(ctx: DbCtx, appId: string, r: MobileRange): Promise<{ p90: number | null; count: number }> {
  const res = await ctx.db.execute(sql`
    select percentile_cont(0.9) within group (order by duration_ms)::float8 as p90, count(*)::int as n
    from mobile_app_starts where ${tsScope(appId, r)} and start_type = 'cold'`);
  const row = rows<{ p90: unknown; n: unknown }>(res)[0];
  return { p90: numOrNull(row?.p90), count: num(row?.n) };
}

// ---------------------------------------------------------------------------- issues

const ISSUE_SORTS = ['count', 'users', 'last', 'first'] as const;
export type IssueSort = (typeof ISSUE_SORTS)[number];
export const MOBILE_ISSUE_SORTS = ISSUE_SORTS;

export interface IssueListQuery extends MobileRange {
  status?: MobileIssueStatus | 'all';
  kind?: CrashKind;
  query?: string;
  sort?: IssueSort;
  limit?: number;
}

interface IssueRaw {
  id: string;
  app_id: string;
  fingerprint: string;
  kind: string;
  error_type: string;
  message: string;
  culprit: string | null;
  status: string;
  count: unknown;
  first_seen_ms: unknown;
  last_seen_ms: unknown;
  first_version: string | null;
  last_version: string | null;
  resolved_ms: unknown;
  resolved_in_version: string | null;
  regressed_ms: unknown;
  regressed_version: string | null;
  created_ms: unknown;
  n: unknown;
  users: unknown;
  sessions: unknown;
  symbolication: string | null;
}

const msDate = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(num(v)));

function issueRowOf(r: IssueRaw): IssueRow {
  return {
    id: r.id,
    appId: r.app_id,
    fingerprint: r.fingerprint,
    kind: r.kind,
    errorType: r.error_type,
    message: r.message,
    culprit: r.culprit,
    status: r.status,
    count: num(r.count),
    firstSeenAt: msDate(r.first_seen_ms)!,
    lastSeenAt: msDate(r.last_seen_ms)!,
    firstVersion: r.first_version,
    lastVersion: r.last_version,
    resolvedAt: msDate(r.resolved_ms),
    resolvedInVersion: r.resolved_in_version,
    regressedAt: msDate(r.regressed_ms),
    regressedVersion: r.regressed_version,
    createdAt: msDate(r.created_ms)!,
  };
}

const ISSUE_ORDER: Record<IssueSort, string> = {
  count: 'a.n desc, i.last_seen_at desc',
  users: 'a.users desc, a.n desc',
  last: 'i.last_seen_at desc',
  first: 'i.first_seen_at desc',
};

/** Issues with crashes in the range, with their in-range counts, reach and a sparkline. */
export async function listMobileIssues(ctx: DbCtx, appId: string, q: IssueListQuery, now = Date.now()): Promise<MobileIssueListItem[]> {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
  const filters: SQL[] = [];
  if (q.status && q.status !== 'all') filters.push(sql`i.status = ${q.status}`);
  if (q.kind) filters.push(sql`i.kind = ${q.kind}`);
  if (q.query?.trim()) {
    const p = likePattern(q.query.trim());
    filters.push(sql`(i.error_type ilike ${p} or i.message ilike ${p} or coalesce(i.culprit, '') ilike ${p})`);
  }
  const res = await ctx.db.execute(sql`
    with a as (
      select c.issue_id as id, count(*)::int as n,
             count(distinct coalesce(c.user_id, 'session:' || c.session_id))::int as users,
             count(distinct c.session_id)::int as sessions,
             (array_agg(c.symbolication order by c.ts desc))[1] as symbolication
      from mobile_crashes c
      where ${tsScope(appId, q, 'c')} and c.issue_id is not null
      group by c.issue_id
    )
    select i.id, i.app_id, i.fingerprint, i.kind, i.error_type, i.message, i.culprit, i.status, i.count,
           (extract(epoch from i.first_seen_at) * 1000)::float8 as first_seen_ms,
           (extract(epoch from i.last_seen_at) * 1000)::float8 as last_seen_ms,
           i.first_version, i.last_version,
           (extract(epoch from i.resolved_at) * 1000)::float8 as resolved_ms, i.resolved_in_version,
           (extract(epoch from i.regressed_at) * 1000)::float8 as regressed_ms, i.regressed_version,
           (extract(epoch from i.created_at) * 1000)::float8 as created_ms,
           a.n, a.users, a.sessions, a.symbolication
    from a join mobile_issues i on i.id = a.id
    where ${andAll(filters)}
    order by ${sql.raw(ISSUE_ORDER[q.sort ?? 'count'])}
    limit ${limit}`);
  const list = rows<IssueRaw>(res);
  const trends = await issueTrends(
    ctx,
    list.map((r) => r.id),
    q,
  );
  return list.map((r) => ({
    ...toMobileIssue(issueRowOf(r), { users: num(r.users), sessions: num(r.sessions), symbolication: (r.symbolication as SymbolicationState | null) ?? null }, now),
    rangeCount: num(r.n),
    trend: trends.get(r.id) ?? new Array<number>(TREND_POINTS).fill(0),
  }));
}

const TREND_POINTS = 24;

async function issueTrends(ctx: DbCtx, ids: string[], r: MobileRange): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!ids.length) return out;
  const step = Math.max(1, (r.to - r.from) / TREND_POINTS);
  const res = await ctx.db.execute(sql`
    select issue_id as id, floor(((extract(epoch from ts) * 1000)::float8 - ${r.from}::float8) / ${step}::float8)::int as b, count(*)::int as n
    from mobile_crashes
    where issue_id in (${uuidList(ids)}) and ts >= ${iso(r.from)} and ts < ${iso(r.to)}${r.version ? sql` and version = ${r.version}` : sql``}
    group by 1, 2`);
  for (const row of rows<{ id: string; b: unknown; n: unknown }>(res)) {
    let arr = out.get(row.id);
    if (!arr) out.set(row.id, (arr = new Array<number>(TREND_POINTS).fill(0)));
    const b = Math.min(TREND_POINTS - 1, Math.max(0, num(row.b)));
    arr[b] = (arr[b] ?? 0) + num(row.n);
  }
  return out;
}

async function countBy(ctx: DbCtx, issueId: string, r: MobileRange, expr: string, limit = 10): Promise<CountByKey[]> {
  const res = await ctx.db.execute(sql`
    select ${sql.raw(expr)} as key, count(*)::int as n from mobile_crashes
    where issue_id = ${issueId}::uuid and ts >= ${iso(r.from)} and ts < ${iso(r.to)}
    group by 1 order by 2 desc limit ${limit}`);
  return rows<{ key: unknown; n: unknown }>(res).map((row) => ({ key: String(row.key ?? 'unknown'), count: num(row.n) }));
}

export async function getMobileIssue(ctx: DbCtx, appId: string, issueId: string, r: MobileRange, now = Date.now()): Promise<MobileIssueDetail> {
  const [row] = await ctx.db
    .select()
    .from(mobileIssues)
    .where(and(eq(mobileIssues.id, issueId), eq(mobileIssues.appId, appId)));
  if (!row) throw notFound('Crash issue');
  const bucketMs = bucketFor(r.to - r.from);
  const [reach, trendRes, versions, os, devices, recent] = await Promise.all([
    issueReach(ctx, [issueId], new Date(r.from)),
    ctx.db.execute(sql`
      select ${bucketOf('ts', bucketMs)} as t, count(*)::int as n from mobile_crashes
      where issue_id = ${issueId}::uuid and ts >= ${iso(r.from)} and ts < ${iso(r.to)} group by 1`),
    countBy(ctx, issueId, r, "coalesce(version, 'unknown')"),
    countBy(ctx, issueId, r, "coalesce(os || ' ' || os_version, os, 'unknown')"),
    countBy(ctx, issueId, r, "coalesce(device_model, 'unknown')"),
    ctx.db
      .select({
        id: mobileCrashes.id,
        ts: mobileCrashes.ts,
        kind: mobileCrashes.kind,
        version: mobileCrashes.version,
        buildVersion: mobileCrashes.buildVersion,
        os: mobileCrashes.os,
        osVersion: mobileCrashes.osVersion,
        deviceModel: mobileCrashes.deviceModel,
        userId: mobileCrashes.userId,
        sessionId: mobileCrashes.sessionId,
        symbolication: mobileCrashes.symbolication,
      })
      .from(mobileCrashes)
      .where(eq(mobileCrashes.issueId, issueId))
      .orderBy(desc(mobileCrashes.ts))
      .limit(50),
  ]);
  const counts = new Map(rows<{ t: unknown; n: unknown }>(trendRes).map((x) => [num(x.t), num(x.n)]));
  const reachOf = reach.get(issueId);
  const latestId = recent[0]?.id;
  return {
    issue: toMobileIssue(row, { users: reachOf?.users ?? 0, sessions: reachOf?.sessions ?? 0, symbolication: reachOf?.symbolication ?? null }, now),
    bucketMs,
    trend: bucketStarts(r.from, r.to, bucketMs).map((t) => ({ t, count: counts.get(t) ?? 0 })),
    versions,
    os,
    devices,
    latest: latestId !== undefined ? await getMobileCrash(ctx, appId, latestId) : null,
    crashes: recent.map(
      (c): MobileCrashSummary => ({
        id: String(c.id),
        ts: c.ts.toISOString(),
        kind: c.kind as CrashKind,
        version: c.version,
        buildVersion: c.buildVersion,
        os: c.os,
        osVersion: c.osVersion,
        deviceModel: c.deviceModel,
        userId: c.userId,
        sessionId: c.sessionId,
        symbolication: c.symbolication as SymbolicationState,
      }),
    ),
  };
}

// ---------------------------------------------------------------------------- crash detail

interface StoredThreadShape extends MobileThread {
  stack?: string;
  sameAsMain?: boolean;
}

export function toMobileCrash(c: CrashRow, breadcrumbs: Breadcrumb[] = []): MobileCrash {
  const threads = (c.threads as unknown as StoredThreadShape[]).map((t) => ({ name: t.name, crashed: t.crashed, state: t.state ?? null, frames: t.frames ?? [] }));
  return {
    id: String(c.id),
    appId: c.appId,
    issueId: c.issueId ?? '',
    eventId: c.eventId,
    sessionId: c.sessionId,
    viewId: c.viewId,
    viewName: c.viewName,
    ts: c.ts.toISOString(),
    kind: c.kind as CrashKind,
    fatal: c.fatal,
    platform: c.platform,
    errorType: c.errorType,
    message: c.message,
    frames: c.frames as unknown as MobileFrame[],
    threads,
    binaryImages: c.binaryImages as unknown as BinaryImage[],
    symbolication: c.symbolication as SymbolicationState,
    missingSymbols: c.missingSymbols as unknown as MissingSymbol[],
    env: c.env,
    version: c.version,
    buildVersion: c.buildVersion,
    os: c.os,
    osVersion: c.osVersion,
    deviceModel: c.deviceModel,
    deviceBrand: c.deviceBrand,
    deviceType: c.deviceType,
    arch: c.arch,
    country: c.country,
    userId: c.userId,
    state: c.state,
    meta: c.meta,
    stack: c.symbolicatedStack ?? c.stack ?? '',
    rawStack: c.stack ?? '',
    service: c.service,
    buildId: c.buildId,
    breadcrumbs,
  };
}

/** How far before a crash breadcrumbs reach. */
const BREADCRUMB_WINDOW_MS = 15 * MIN;
const MAX_BREADCRUMBS = 80;

function fmtMs(v: unknown): string | null {
  const n = numOrNull(v);
  if (n === null) return null;
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
}

/** The session's views, actions, requests, errors and logs leading up to a crash, oldest first. */
export async function crashBreadcrumbs(ctx: DbCtx, c: Pick<CrashRow, 'appId' | 'sessionId' | 'ts' | 'message'>): Promise<Breadcrumb[]> {
  const end = c.ts.getTime();
  const start = end - BREADCRUMB_WINDOW_MS;
  const [events, logs] = await Promise.all([
    ctx.db.execute(sql`
      select type, kind, (extract(epoch from ts) * 1000)::float8 as ms, name, url, status, duration_ms, attributes
      from rum_events
      where app_id = ${c.appId}::uuid and session_id = ${c.sessionId} and ts >= ${iso(start)} and ts <= ${iso(end + 1)}
      order by ts desc, id desc limit ${MAX_BREADCRUMBS}`),
    ctx.db
      .execute(
        sql`
      select (extract(epoch from ts) * 1000)::float8 as ms, status, message, service
      from logs
      where ts >= ${iso(start)} and ts <= ${iso(end + 1)} and attributes ->> 'session_id' = ${c.sessionId}
      order by ts desc limit 40`,
      )
      .catch(() => ({ rows: [] })),
  ]);
  const out: Array<Breadcrumb & { ms: number }> = [];
  for (const e of rows<{ type: string; kind: string | null; ms: unknown; name: string | null; url: string | null; status: unknown; duration_ms: unknown; attributes: unknown }>(events)) {
    const ms = num(e.ms);
    const attrs = jsonOf<Record<string, unknown>>(e.attributes, {});
    // The crash itself is also a RUM error; it is the crash header, not a breadcrumb.
    if (e.type === 'error' && (attrs.is_crash === true || Math.abs(ms - end) < 2) && (e.name ?? '') === c.message) continue;
    const status = numOrNull(e.status);
    switch (e.type) {
      case 'view':
        out.push({ ms, ts: new Date(ms).toISOString(), type: 'view', title: e.name ?? e.url ?? 'View', detail: e.url && e.url !== e.name ? e.url : null });
        break;
      case 'action':
        out.push({ ms, ts: new Date(ms).toISOString(), type: 'action', title: e.name ?? 'Action', detail: e.kind === 'click' ? 'tap' : e.kind });
        break;
      case 'resource':
        out.push({
          ms,
          ts: new Date(ms).toISOString(),
          type: 'resource',
          title: e.name ?? e.url ?? 'Request',
          detail: [status !== null ? String(status) : null, fmtMs(e.duration_ms)].filter(Boolean).join(' · ') || null,
          level: status !== null && (status >= 400 || status === 0) ? 'error' : null,
        });
        break;
      case 'error':
        out.push({ ms, ts: new Date(ms).toISOString(), type: 'error', title: e.name ?? 'Error', detail: e.kind, level: 'error' });
        break;
      case 'long_task':
        out.push({ ms, ts: new Date(ms).toISOString(), type: 'long_task', title: 'Long task', detail: fmtMs(e.duration_ms), level: 'warn' });
        break;
    }
  }
  for (const l of rows<{ ms: unknown; status: string | null; message: string | null; service: string | null }>(logs)) {
    const ms = num(l.ms);
    out.push({ ms, ts: new Date(ms).toISOString(), type: 'log', title: (l.message ?? '').slice(0, 500), detail: l.service, level: l.status });
  }
  out.sort((a, b) => a.ms - b.ms);
  return out.slice(-MAX_BREADCRUMBS).map(({ ms: _ms, ...b }) => b);
}

export async function getMobileCrash(ctx: DbCtx, appId: string, crashId: number | string): Promise<MobileCrash> {
  const id = Number(crashId);
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound('Crash');
  const [row] = await ctx.db
    .select()
    .from(mobileCrashes)
    .where(and(eq(mobileCrashes.id, id), eq(mobileCrashes.appId, appId)));
  if (!row) throw notFound('Crash');
  return toMobileCrash(row, await crashBreadcrumbs(ctx, row));
}

// ---------------------------------------------------------------------------- vitals

const BREAKDOWN_EXPR: Record<VitalBreakdown, string> = {
  version: "coalesce(version, 'unknown')",
  device: "coalesce(device_model, 'unknown')",
  os: "coalesce(os || ' ' || os_version, os, 'unknown')",
  country: "coalesce(country, 'unknown')",
};

const EMPTY_VITALS = (key: string): VitalRow => ({
  key,
  sessions: 0,
  views: 0,
  coldStartP50: null,
  coldStartP90: null,
  warmStartP50: null,
  warmStartP90: null,
  frozenFramesPerHour: null,
  slowFramesPerHour: null,
  refreshRateAvg: null,
  cpuTicksPerSec: null,
  memoryAvgMb: null,
  anrRate: null,
  hangRate: null,
  crashFreeSessions: null,
});

const round = (v: number | null, digits = 1): number | null => (v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const perHour = (count: number, spentMs: number): number | null => (spentMs > 0 ? round((count / spentMs) * HOUR, 2) : null);
const pct = (part: number, total: number): number | null => (total > 0 ? round((100 * part) / total, 2) : null);

/** App vitals for the whole range (summary) and per breakdown key, plus a time series. */
export async function mobileVitals(ctx: DbCtx, appId: string, r: MobileRange & { by?: VitalBreakdown; limit?: number }): Promise<MobileVitals> {
  const by = r.by ?? 'version';
  const key = sql.raw(BREAKDOWN_EXPR[by]);
  const limit = Math.min(Math.max(r.limit ?? 25, 1), 100);
  const bucketMs = bucketFor(r.to - r.from);
  const [sess, views, starts, sSeries, vSeries, aSeries] = await Promise.all([
    ctx.db.execute(sql`
      select k, grouping(k) as total, count(*)::int as sessions, count(*) filter (where crashed)::int as crashed,
             count(*) filter (where anr_count > 0)::int as anr, count(*) filter (where hang_count > 0)::int as hang
      from (select ${key} as k, crashed, anr_count, hang_count from mobile_sessions where ${sessionScope(appId, r)}) s
      group by grouping sets ((k), ())`),
    ctx.db.execute(sql`
      select k, grouping(k) as total, count(*)::int as views, coalesce(sum(frozen_frames), 0)::float8 as frozen,
             coalesce(sum(slow_frames), 0)::float8 as slow, coalesce(sum(time_spent_ms), 0)::float8 as spent,
             avg(refresh_rate_avg)::float8 as refresh, avg(cpu_ticks_per_sec)::float8 as cpu, avg(memory_avg)::float8 as mem
      from (select ${key} as k, * from mobile_views where ${tsScope(appId, r)}) v
      group by grouping sets ((k), ())`),
    ctx.db.execute(sql`
      select k, grouping(k) as total,
             percentile_cont(0.5) within group (order by duration_ms) filter (where start_type = 'cold') as c50,
             percentile_cont(0.9) within group (order by duration_ms) filter (where start_type = 'cold') as c90,
             percentile_cont(0.5) within group (order by duration_ms) filter (where start_type = 'warm') as w50,
             percentile_cont(0.9) within group (order by duration_ms) filter (where start_type = 'warm') as w90
      from (select ${key} as k, start_type, duration_ms from mobile_app_starts where ${tsScope(appId, r)}) a
      group by grouping sets ((k), ())`),
    ctx.db.execute(sql`
      select ${bucketOf('started_at', bucketMs)} as t, count(*)::int as sessions, count(*) filter (where anr_count > 0 or hang_count > 0)::int as anr
      from mobile_sessions where ${sessionScope(appId, r)} group by 1`),
    ctx.db.execute(sql`
      select ${bucketOf('ts', bucketMs)} as t, coalesce(sum(frozen_frames), 0)::float8 as frozen, coalesce(sum(time_spent_ms), 0)::float8 as spent,
             avg(memory_avg)::float8 as mem
      from mobile_views where ${tsScope(appId, r)} group by 1`),
    ctx.db.execute(sql`
      select ${bucketOf('ts', bucketMs)} as t, percentile_cont(0.9) within group (order by duration_ms)::float8 as p90
      from mobile_app_starts where ${tsScope(appId, r)} and start_type = 'cold' group by 1`),
  ]);

  const byKey = new Map<string, VitalRow>();
  const summary = EMPTY_VITALS('all');
  const rowOf = (k: unknown, total: unknown): VitalRow => {
    if (num(total) === 1) return summary;
    const name = String(k ?? 'unknown');
    let v = byKey.get(name);
    if (!v) byKey.set(name, (v = EMPTY_VITALS(name)));
    return v;
  };
  for (const s of rows<{ k: unknown; total: unknown; sessions: unknown; crashed: unknown; anr: unknown; hang: unknown }>(sess)) {
    const v = rowOf(s.k, s.total);
    v.sessions = num(s.sessions);
    v.crashFreeSessions = round(crashFreeRate(v.sessions, num(s.crashed)), 3);
    v.anrRate = pct(num(s.anr), v.sessions);
    v.hangRate = pct(num(s.hang), v.sessions);
  }
  for (const s of rows<{ k: unknown; total: unknown; views: unknown; frozen: unknown; slow: unknown; spent: unknown; refresh: unknown; cpu: unknown; mem: unknown }>(views)) {
    const v = rowOf(s.k, s.total);
    v.views = num(s.views);
    v.frozenFramesPerHour = perHour(num(s.frozen), num(s.spent));
    v.slowFramesPerHour = perHour(num(s.slow), num(s.spent));
    v.refreshRateAvg = round(numOrNull(s.refresh));
    v.cpuTicksPerSec = round(numOrNull(s.cpu));
    const mem = numOrNull(s.mem);
    v.memoryAvgMb = mem === null ? null : round(mem / (1024 * 1024));
  }
  for (const s of rows<{ k: unknown; total: unknown; c50: unknown; c90: unknown; w50: unknown; w90: unknown }>(starts)) {
    const v = rowOf(s.k, s.total);
    v.coldStartP50 = round(numOrNull(s.c50), 0);
    v.coldStartP90 = round(numOrNull(s.c90), 0);
    v.warmStartP50 = round(numOrNull(s.w50), 0);
    v.warmStartP90 = round(numOrNull(s.w90), 0);
  }

  const sMap = new Map(rows<{ t: unknown; sessions: unknown; anr: unknown }>(sSeries).map((x) => [num(x.t), x]));
  const vMap = new Map(rows<{ t: unknown; frozen: unknown; spent: unknown; mem: unknown }>(vSeries).map((x) => [num(x.t), x]));
  const aMap = new Map(rows<{ t: unknown; p90: unknown }>(aSeries).map((x) => [num(x.t), x]));
  const series = bucketStarts(r.from, r.to, bucketMs).map((t) => {
    const s = sMap.get(t);
    const v = vMap.get(t);
    const a = aMap.get(t);
    const mem = numOrNull(v?.mem);
    return {
      t,
      coldStartP90: round(numOrNull(a?.p90), 0),
      frozenFramesPerHour: v ? perHour(num(v.frozen), num(v.spent)) : null,
      memoryAvgMb: mem === null ? null : round(mem / (1024 * 1024)),
      anrRate: s ? pct(num(s.anr), num(s.sessions)) : null,
    };
  });
  const list = [...byKey.values()].sort((a, b) => b.sessions - a.sessions || b.views - a.views || (by === 'version' ? compareVersions(b.key, a.key) : a.key.localeCompare(b.key)));
  return { by, bucketMs, summary, rows: list.slice(0, limit), series };
}

// ---------------------------------------------------------------------------- releases

interface ReleaseFacts {
  version: string;
  firstSeenAt: number;
  lastSeenAt: number;
  builds: string[];
}

async function releaseFacts(ctx: DbCtx, appId: string, versions?: string[]): Promise<ReleaseFacts[]> {
  const res = await ctx.db.execute(sql`
    select version, (extract(epoch from first_seen_at) * 1000)::float8 as first_ms, (extract(epoch from last_seen_at) * 1000)::float8 as last_ms, builds
    from mobile_releases where app_id = ${appId}::uuid${versions ? sql` and version in (${sql.join(
      versions.map((v) => sql`${v}`),
      sql`, `,
    )})` : sql``}
    order by last_seen_at desc limit 200`);
  return rows<{ version: string; first_ms: unknown; last_ms: unknown; builds: unknown }>(res).map((r) => ({
    version: r.version,
    firstSeenAt: num(r.first_ms),
    lastSeenAt: num(r.last_ms),
    builds: jsonOf<string[]>(r.builds, []),
  }));
}

async function buildReleases(ctx: DbCtx, appId: string, r: MobileRange, facts: ReleaseFacts[]): Promise<MobileRelease[]> {
  const scope: MobileRange = { from: r.from, to: r.to };
  const [byVersion, total, crashes, newIssues, starts] = await Promise.all([
    crashFreeByVersion(ctx, appId, scope),
    crashFreeStats(ctx, appId, scope),
    ctx.db.execute(sql`select version, count(*) filter (where fatal)::int as n from mobile_crashes where ${tsScope(appId, scope)} and version is not null group by version`),
    ctx.db.execute(sql`select first_version as version, count(*)::int as n from mobile_issues where app_id = ${appId}::uuid and first_version is not null group by first_version`),
    ctx.db.execute(sql`
      select version, percentile_cont(0.5) within group (order by duration_ms)::float8 as p50, percentile_cont(0.9) within group (order by duration_ms)::float8 as p90
      from mobile_app_starts where ${tsScope(appId, scope)} and start_type = 'cold' and version is not null group by version`),
  ]);
  const crashMap = new Map(rows<{ version: string; n: unknown }>(crashes).map((x) => [x.version, num(x.n)]));
  const issueMap = new Map(rows<{ version: string; n: unknown }>(newIssues).map((x) => [x.version, num(x.n)]));
  const startMap = new Map(rows<{ version: string; p50: unknown; p90: unknown }>(starts).map((x) => [x.version, x]));
  return facts
    .map((f): MobileRelease => {
      const stats = byVersion.get(f.version) ?? toStats(undefined);
      const st = startMap.get(f.version);
      return {
        version: f.version,
        firstSeenAt: new Date(f.firstSeenAt).toISOString(),
        lastSeenAt: new Date(f.lastSeenAt).toISOString(),
        builds: f.builds,
        adoption: total.sessions ? round((100 * stats.sessions) / total.sessions, 2)! : 0,
        stats,
        health: healthOf(stats.crashFreeSessions, stats.sessions),
        crashes: crashMap.get(f.version) ?? 0,
        newIssues: issueMap.get(f.version) ?? 0,
        coldStartP50: round(numOrNull(st?.p50), 0),
        coldStartP90: round(numOrNull(st?.p90), 0),
      };
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

const ADOPTION_SERIES = 6;

/** Releases (newest version first) with crash-free rates and adoption in the range. */
export async function mobileReleases(ctx: DbCtx, appId: string, r: MobileRange): Promise<MobileReleases> {
  const releases = await buildReleases(ctx, appId, r, await releaseFacts(ctx, appId));
  const bucketMs = bucketFor(r.to - r.from, 60);
  const buckets = bucketStarts(r.from, r.to, bucketMs);
  const top = [...releases].sort((a, b) => b.stats.sessions - a.stats.sessions).slice(0, ADOPTION_SERIES).filter((x) => x.stats.sessions > 0);
  const res = await ctx.db.execute(sql`
    select ${bucketOf('started_at', bucketMs)} as t, version, count(*)::int as n
    from mobile_sessions where ${sessionScope(appId, { from: r.from, to: r.to })} group by 1, 2`);
  const index = new Map(buckets.map((t, i) => [t, i]));
  const topSet = new Set(top.map((x) => x.version));
  const series = new Map<string, number[]>(top.map((x) => [x.version, new Array<number>(buckets.length).fill(0)]));
  const other = new Array<number>(buckets.length).fill(0);
  for (const row of rows<{ t: unknown; version: string | null; n: unknown }>(res)) {
    const i = index.get(num(row.t));
    if (i === undefined) continue;
    const target = row.version && topSet.has(row.version) ? series.get(row.version)! : other;
    target[i] = (target[i] ?? 0) + num(row.n);
  }
  const list = [...series.entries()].sort((a, b) => compareVersions(b[0], a[0])).map(([version, values]) => ({ version, values }));
  if (other.some((n) => n > 0)) list.push({ version: 'other', values: other });
  return { releases, adoption: { bucketMs, buckets, series: list } };
}

/** Two releases side by side, with the crash issues that are new in, gone from or shared by them. */
export async function compareMobileReleases(ctx: DbCtx, appId: string, base: string, target: string, r: MobileRange, now = Date.now()): Promise<MobileReleaseCompare> {
  const facts = await releaseFacts(ctx, appId, [base, target]);
  const releases = await buildReleases(ctx, appId, r, facts);
  const find = (v: string) => {
    const rel = releases.find((x) => x.version === v);
    if (!rel) throw notFound(`Release ${v}`);
    return rel;
  };
  const baseRel = find(base);
  const targetRel = find(target);
  const res = await ctx.db.execute(sql`
    select issue_id as id, count(*) filter (where version = ${base})::int as b, count(*) filter (where version = ${target})::int as t
    from mobile_crashes
    where app_id = ${appId}::uuid and ts >= ${iso(r.from)} and ts < ${iso(r.to)} and version in (${base}, ${target}) and issue_id is not null
    group by issue_id order by 3 desc, 2 desc limit 200`);
  const counts = rows<{ id: string; b: unknown; t: unknown }>(res);
  const issueRows = counts.length ? await ctx.db.select().from(mobileIssues).where(sql`${mobileIssues.id} in (${uuidList(counts.map((c) => c.id))})`) : [];
  const byId = new Map(issueRows.map((i) => [i.id, i]));
  const rank = { new: 0, ongoing: 1, gone: 2 } as const;
  const issues = counts
    .filter((c) => byId.has(c.id))
    .map((c) => {
      const b = num(c.b);
      const t = num(c.t);
      return { issue: toMobileIssue(byId.get(c.id)!, {}, now), baseCount: b, targetCount: t, change: b === 0 ? ('new' as const) : t === 0 ? ('gone' as const) : ('ongoing' as const) };
    })
    .sort((x, y) => rank[x.change] - rank[y.change] || y.targetCount - x.targetCount || y.baseCount - x.baseCount);
  return { base: baseRel, target: targetRel, issues };
}

// ---------------------------------------------------------------------------- overview

export async function mobileOverview(ctx: DbCtx, appId: string, r: MobileRange, now = Date.now()): Promise<MobileOverview> {
  await requireMobileApp(ctx, appId);
  const bucketMs = bucketFor(r.to - r.from);
  const span = r.to - r.from;
  const [app, stats, previous, sessSeries, crashSeries, topIssues, byVersion, vitals, symbolication] = await Promise.all([
    getMobileApp(ctx, appId, now),
    crashFreeStats(ctx, appId, r),
    crashFreeStats(ctx, appId, { ...r, from: r.from - span, to: r.from }),
    ctx.db.execute(sql`
      select ${bucketOf('started_at', bucketMs)} as t, count(*)::int as sessions, count(*) filter (where crashed)::int as crashed
      from mobile_sessions where ${sessionScope(appId, r)} group by 1`),
    ctx.db.execute(sql`
      select ${bucketOf('ts', bucketMs)} as t, count(*) filter (where fatal)::int as crashes, count(*) filter (where kind in ('anr', 'app_hang'))::int as anrs
      from mobile_crashes where ${tsScope(appId, r)} group by 1`),
    listMobileIssues(ctx, appId, { ...r, status: 'open', sort: 'count', limit: 5 }, now),
    crashFreeByVersion(ctx, appId, r),
    mobileVitals(ctx, appId, { ...r, by: 'version', limit: 1 }),
    ctx.db.execute(sql`select symbolication as s, count(*)::int as n from mobile_crashes where ${tsScope(appId, r)} group by 1`),
  ]);
  const sMap = new Map(rows<{ t: unknown; sessions: unknown; crashed: unknown }>(sessSeries).map((x) => [num(x.t), x]));
  const cMap = new Map(rows<{ t: unknown; crashes: unknown; anrs: unknown }>(crashSeries).map((x) => [num(x.t), x]));
  const series = bucketStarts(r.from, r.to, bucketMs).map((t): MobileSeriesPoint => {
    const s = sMap.get(t);
    const c = cMap.get(t);
    const sessions = num(s?.sessions);
    const crashed = num(s?.crashed);
    return { t, sessions, crashedSessions: crashed, crashFreeSessions: crashFreeRate(sessions, crashed), crashes: num(c?.crashes), anrs: num(c?.anrs) };
  });
  const versions: MobileVersionShare[] = [...byVersion.entries()]
    .map(([version, s]) => ({
      version,
      sessions: s.sessions,
      share: stats.sessions ? round((100 * s.sessions) / stats.sessions, 2)! : 0,
      crashFreeSessions: s.crashFreeSessions,
      health: healthOf(s.crashFreeSessions, s.sessions),
    }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 6);
  const sym = Object.fromEntries(SYMBOLICATION_STATES.map((s) => [s, 0])) as Record<SymbolicationState, number>;
  for (const row of rows<{ s: string; n: unknown }>(symbolication)) if (row.s in sym) sym[row.s as SymbolicationState] = num(row.n);
  return {
    app: app!,
    from: new Date(r.from).toISOString(),
    to: new Date(r.to).toISOString(),
    bucketMs,
    stats,
    previous,
    series,
    topIssues,
    versions,
    vitals: vitals.summary,
    symbolication: sym,
  };
}

