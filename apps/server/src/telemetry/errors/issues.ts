// The issue inbox and issue lifecycle: search, detail, events, resolve / ignore / archive, assignment,
// priority, merge and unmerge, similar issues, comments and deletion.
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  errorIssues,
  etActivity,
  etAlertRules,
  etAlertState,
  etAliases,
  etEvents,
  etFingerprints,
  etIssueUsers,
  etIssues,
  etStats,
  rumErrorIssues,
  users,
} from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, forbidden, notFound } from '../../lib/util';
import { normalizeMessage } from '../traces/errors';
import { addActivity, type ActivityActor, type ActivityEntry } from './activity';
import { resolveIssueAlerts } from './alerts';
import { frameLinks, suspectCommits } from './commits';
import { frameSimilarity, groupingFrames } from './grouping';
import { iso, releaseOrder } from './ingest';
import { assigneeNames, ownersOf, resolveOwners } from './ownership';
import { issueFilterSql, mentionsStatus, parseIssueQuery, type IssueSearchEnv } from './search';
import { ISSUE_STATUSES, PRIORITIES, type ErrorFrame, type IssuePriority, type IssueStatus, type NormalizedErrorEvent, type ResolveMode } from './types';
import { DAY, HOUR, compareReleases, isObj, normalizeRelease, num, rows } from './util';

export type IssueRow = typeof etIssues.$inferSelect;
type EventRow = typeof etEvents.$inferSelect;

export const SORTS = ['last_seen', 'first_seen', 'events', 'users', 'priority', 'trend'] as const;
export type IssueSort = (typeof SORTS)[number];
export const SPARK_BUCKETS = 24;
export const MAX_BULK = 500;

// ---------------------------------------------------------------- lookup

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An issue by id, "ERR-12" or 12; follows merges unless `follow` is false. */
export async function findIssue(ctx: Pick<Ctx, 'db'>, ref: string, follow = true): Promise<IssueRow> {
  const short = /^(?:err-)?(\d{1,10})$/i.exec(ref.trim());
  let [row] = UUID.test(ref) ? await ctx.db.select().from(etIssues).where(eq(etIssues.id, ref)) : short ? await ctx.db.select().from(etIssues).where(eq(etIssues.shortId, Number(short[1]))) : [];
  if (!row) throw notFound('Issue');
  for (let i = 0; follow && row.mergedIntoId && i < 5; i++) {
    const [next] = await ctx.db.select().from(etIssues).where(eq(etIssues.id, row.mergedIntoId));
    if (!next) break;
    row = next;
  }
  return row;
}

// ---------------------------------------------------------------- summaries

export interface IssueSummary {
  id: string;
  shortId: number;
  title: string;
  culprit: string | null;
  errorType: string | null;
  message: string | null;
  service: string;
  platform: string | null;
  level: string;
  status: string;
  priority: string;
  priorityManual: boolean;
  sources: string[];
  envs: string[];
  assignee: string | null;
  assigneeName: string | null;
  count: number;
  userCount: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  firstRelease: string | null;
  lastRelease: string | null;
  regressedAt: Date | null;
  regressedInRelease: string | null;
  resolveMode: string | null;
  resolvedInRelease: string | null;
  resolvedAt: Date | null;
  ignoreUntil: IssueRow['ignoreUntil'];
  links: IssueRow['links'];
  handled: boolean | null;
  isNew: boolean;
  isRegressed: boolean;
  mergedIntoId: string | null;
}

export function summarize(row: IssueRow, names: Map<string, string>, now = Date.now()): IssueSummary {
  const handled = row.sample?.handled;
  return {
    id: row.id,
    shortId: row.shortId,
    title: row.title,
    culprit: row.culprit,
    errorType: row.errorType,
    message: row.message,
    service: row.service,
    platform: row.platform,
    level: row.level,
    status: row.status,
    priority: row.priority,
    priorityManual: row.priorityManual,
    sources: row.sources,
    envs: row.envs,
    assignee: row.assignee,
    assigneeName: row.assignee ? names.get(row.assignee) ?? row.assignee.replace(/^(user|team):/, '') : null,
    count: row.count,
    userCount: row.userCount,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    firstRelease: row.firstRelease,
    lastRelease: row.lastRelease,
    regressedAt: row.regressedAt,
    regressedInRelease: row.regressedInRelease,
    resolveMode: row.resolveMode,
    resolvedInRelease: row.resolvedInRelease,
    resolvedAt: row.resolvedAt,
    ignoreUntil: row.ignoreUntil,
    links: row.links,
    handled: typeof handled === 'boolean' ? handled : null,
    isNew: now - row.firstSeenAt.getTime() < DAY,
    isRegressed: !!row.regressedAt && row.status === 'unresolved' && now - row.regressedAt.getTime() < 7 * DAY,
    mergedIntoId: row.mergedIntoId,
  };
}

// ---------------------------------------------------------------- search

export interface IssueListQuery {
  q?: string | null;
  /** Inbox tab: a status, or "all". */
  status?: IssueStatus | 'all' | null;
  from?: number | null;
  to?: number | null;
  sort?: IssueSort | null;
  limit?: number;
  offset?: number;
  actorId?: string | null;
  now?: number;
}

export interface IssueListItem extends IssueSummary {
  /** Events in the time range, and per bucket (sparkline). */
  windowCount: number;
  spark: number[];
}

export interface IssueListResult {
  issues: IssueListItem[];
  total: number;
  counts: Record<IssueStatus | 'all', number>;
  /** The status tab listed: the requested one, else unresolved (all when the search filters on status). */
  status: IssueStatus | 'all';
  from: number;
  to: number;
  step: number;
}

function sortOrder(sort: IssueSort, from: number, to: number): SQL[] {
  switch (sort) {
    case 'first_seen':
      return [sql`${etIssues.firstSeenAt} desc`, sql`${etIssues.id}`];
    case 'events':
      return [sql`(select coalesce(sum(s.count), 0) from et_stats s where s.issue_id = ${etIssues.id} and s.ts >= ${iso(from)} and s.ts < ${iso(to)}) desc`, sql`${etIssues.lastSeenAt} desc`, sql`${etIssues.id}`];
    case 'users':
      return [sql`${etIssues.userCount} desc`, sql`${etIssues.lastSeenAt} desc`, sql`${etIssues.id}`];
    case 'priority':
      return [sql`case ${etIssues.priority} when 'high' then 0 when 'medium' then 1 else 2 end`, sql`${etIssues.lastSeenAt} desc`, sql`${etIssues.id}`];
    case 'trend': {
      // Growth: events in the second half of the range minus events in the first half.
      const mid = iso(from + Math.floor((to - from) / 2));
      return [
        sql`(select coalesce(sum(case when s.ts >= ${mid} then s.count else -s.count end), 0) from et_stats s where s.issue_id = ${etIssues.id} and s.ts >= ${iso(from)} and s.ts < ${iso(to)}) desc`,
        sql`${etIssues.lastSeenAt} desc`,
        sql`${etIssues.id}`,
      ];
    }
    default:
      return [sql`${etIssues.lastSeenAt} desc`, sql`${etIssues.id}`];
  }
}

/** Event counts per issue and bucket in [from, to). */
export async function sparklines(ctx: Pick<Ctx, 'db'>, ids: string[], from: number, to: number, buckets = SPARK_BUCKETS): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>(ids.map((id) => [id, new Array<number>(buckets).fill(0)]));
  if (!ids.length) return out;
  const step = Math.max(1, Math.ceil((to - from) / buckets));
  const list = rows<{ issue_id: string; b: unknown; n: unknown }>(
    await ctx.db.execute(
      sql`select issue_id, floor((extract(epoch from ts) * 1000 - ${from}) / ${step})::int as b, sum(count)::bigint as n from et_stats where issue_id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) and ts >= ${iso(from)} and ts < ${iso(to)} group by 1, 2`,
    ),
  );
  for (const r of list) {
    const b = num(r.b);
    const arr = out.get(r.issue_id);
    if (arr && b >= 0 && b < buckets) arr[b] += num(r.n);
  }
  return out;
}

export async function searchIssues(ctx: Pick<Ctx, 'db'>, query: IssueListQuery = {}): Promise<IssueListResult> {
  const now = query.now ?? Date.now();
  const to = query.to ?? now;
  const from = query.from ?? to - 14 * DAY;
  if (!(from < to)) throw badRequest('from must be before to');
  const env: IssueSearchEnv = { actorId: query.actorId ?? null, now };
  const node = parseIssueQuery(query.q);
  // Without a status tab the inbox shows unresolved issues, unless the search filters on the status itself.
  const tab = query.status ?? (mentionsStatus(node) ? 'all' : 'unresolved');
  const base = and(isNull(etIssues.mergedIntoId), sql`${etIssues.lastSeenAt} >= ${iso(from)}`, sql`${etIssues.firstSeenAt} < ${iso(to)}`)!;
  const where = and(base, issueFilterSql(node, env), tab === 'all' ? undefined : eq(etIssues.status, tab))!;
  const limit = Math.min(Math.max(1, query.limit ?? 25), 100);
  const offset = Math.max(0, query.offset ?? 0);
  const sort = query.sort && (SORTS as readonly string[]).includes(query.sort) ? query.sort : 'last_seen';
  const [list, totals] = await Promise.all([
    ctx.db
      .select()
      .from(etIssues)
      .where(where)
      .orderBy(...sortOrder(sort, from, to))
      .limit(limit)
      .offset(offset),
    ctx.db
      .select({ status: etIssues.status, n: sql<string>`count(*)` })
      .from(etIssues)
      .where(and(base, issueFilterSql(node, env)))
      .groupBy(etIssues.status),
  ]);
  // Per-status counts of the whole search, so each tab's count is what that tab lists.
  const counts = { unresolved: 0, resolved: 0, ignored: 0, archived: 0, all: 0 } as Record<IssueStatus | 'all', number>;
  for (const t of totals) {
    if ((ISSUE_STATUSES as readonly string[]).includes(t.status)) counts[t.status as IssueStatus] = num(t.n);
    counts.all += num(t.n);
  }
  const total = counts[tab];
  const [names, spark] = await Promise.all([assigneeNames(ctx, list.map((r) => r.assignee)), sparklines(ctx, list.map((r) => r.id), from, to)]);
  return {
    issues: list.map((r) => {
      const s = spark.get(r.id) ?? [];
      return { ...summarize(r, names, now), windowCount: s.reduce((a, b) => a + b, 0), spark: s };
    }),
    total,
    counts,
    status: tab,
    from,
    to,
    step: Math.ceil((to - from) / SPARK_BUCKETS),
  };
}

// ---------------------------------------------------------------- detail

export interface IssueLinks {
  apm: string | null;
  rum: string[];
  traces: string[];
  logs: string | null;
  replays: string[];
}

/** Where else the issue lives: the APM and RUM issue pages, traces, logs and session replays. */
export async function issueLinks(ctx: Pick<Ctx, 'db'>, issue: Pick<IssueRow, 'id'>, fingerprints: string[]): Promise<IssueLinks> {
  const out: IssueLinks = { apm: null, rum: [], traces: [], logs: null, replays: [] };
  if (fingerprints.length) {
    const aliases = await ctx.db.select().from(etAliases).where(inArray(etAliases.fingerprint, fingerprints)).limit(200);
    const apmRefs = aliases.filter((a) => a.source === 'apm').map((a) => a.ref);
    if (apmRefs.length) {
      const [apm] = await ctx.db.select({ id: errorIssues.id }).from(errorIssues).where(inArray(errorIssues.fingerprint, apmRefs.slice(0, 50))).orderBy(desc(errorIssues.lastSeenAt)).limit(1);
      if (apm) out.apm = `/apm/errors/${apm.id}`;
    }
    const rum = aliases
      .filter((a) => a.source === 'rum')
      .map((a) => {
        const i = a.ref.indexOf(':');
        return { appId: a.ref.slice(0, i), fingerprint: a.ref.slice(i + 1) };
      })
      .filter((r) => UUID.test(r.appId));
    for (const r of rum.slice(0, 5)) {
      const [hit] = await ctx.db.select({ id: rumErrorIssues.id }).from(rumErrorIssues).where(and(eq(rumErrorIssues.appId, r.appId), eq(rumErrorIssues.fingerprint, r.fingerprint)));
      if (hit) out.rum.push(`/rum/errors/${hit.id}`);
    }
  }
  const recent = await ctx.db
    .select({ traceId: etEvents.traceId, sessionId: etEvents.sessionId, source: etEvents.source })
    .from(etEvents)
    .where(and(eq(etEvents.issueId, issue.id), or(sql`${etEvents.traceId} is not null`, sql`${etEvents.sessionId} is not null`)))
    .orderBy(desc(etEvents.ts))
    .limit(50);
  out.traces = [...new Set(recent.map((r) => r.traceId).filter((t): t is string => !!t))].slice(0, 10);
  out.replays = [...new Set(recent.filter((r) => r.source === 'rum' && r.sessionId).map((r) => r.sessionId!))].slice(0, 10);
  if (out.traces.length) out.logs = `/logs?q=${encodeURIComponent(`trace_id:${out.traces[0]}`)}`;
  return out;
}

export interface TagBreakdown {
  key: string;
  total: number;
  values: Array<{ value: string; count: number; pct: number }>;
}

/** Tag value distribution over the newest events (plus env, release, source, browser… as tags). */
export function tagBreakdown(events: Array<Pick<EventRow, 'tags' | 'env' | 'release' | 'source' | 'platform' | 'level' | 'handled'>>, maxKeys = 30, maxValues = 10): TagBreakdown[] {
  const keys = new Map<string, Map<string, number>>();
  const add = (k: string, v: string | null | undefined) => {
    if (v === null || v === undefined || v === '') return;
    let m = keys.get(k);
    if (!m) keys.set(k, (m = new Map()));
    m.set(v, (m.get(v) ?? 0) + 1);
  };
  for (const e of events) {
    add('environment', e.env);
    add('release', e.release);
    add('source', e.source);
    add('platform', e.platform);
    add('level', e.level);
    if (e.handled !== null) add('handled', e.handled ? 'yes' : 'no');
    for (const [k, v] of Object.entries(e.tags ?? {})) if (k !== 'release' && k !== 'environment') add(k, String(v));
  }
  return [...keys.entries()]
    .map(([key, m]) => {
      const total = [...m.values()].reduce((a, b) => a + b, 0);
      const values = [...m.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, maxValues)
        .map(([value, count]) => ({ value, count, pct: Math.round((count / total) * 1000) / 10 }));
      return { key, total, values };
    })
    .sort((a, b) => b.total - a.total || (a.key < b.key ? -1 : 1))
    .slice(0, maxKeys);
}

async function bucketCounts(ctx: Pick<Ctx, 'db'>, issueId: string, from: number, step: number, buckets: number): Promise<Array<{ ts: number; count: number }>> {
  const out = Array.from({ length: buckets }, (_, i) => ({ ts: from + i * step, count: 0 }));
  const list = rows<{ b: unknown; n: unknown }>(
    await ctx.db.execute(
      sql`select floor((extract(epoch from ts) * 1000 - ${from}) / ${step})::int as b, sum(count)::bigint as n from et_stats where issue_id = ${issueId}::uuid and ts >= ${iso(from)} and ts < ${iso(from + step * buckets)} group by 1`,
    ),
  );
  for (const r of list) {
    const b = num(r.b);
    if (b >= 0 && b < buckets) out[b]!.count += num(r.n);
  }
  return out;
}

function framesOf(sample: Record<string, unknown> | null | undefined): ErrorFrame[] {
  const f = sample?.frames;
  return Array.isArray(f) ? (f.filter(isObj) as unknown as ErrorFrame[]) : [];
}

/** The latest event as an ingest-like event (ownership suggestions). */
function eventLike(issue: IssueRow): Pick<NormalizedErrorEvent, 'frames' | 'service' | 'url' | 'request' | 'errorType' | 'tags'> {
  const s = issue.sample ?? {};
  return {
    frames: framesOf(s),
    service: issue.service,
    url: typeof s.url === 'string' ? s.url : null,
    request: isObj(s.request) ? (s.request as NormalizedErrorEvent['request']) : null,
    errorType: issue.errorType ?? 'Error',
    tags: isObj(s.tags) ? (s.tags as Record<string, string>) : {},
  };
}

export async function issueDetail(ctx: Pick<Ctx, 'db'>, ref: string, now = Date.now()) {
  const issue = await findIssue(ctx, ref);
  const fps = await ctx.db.select().from(etFingerprints).where(eq(etFingerprints.issueId, issue.id)).orderBy(asc(etFingerprints.createdAt));
  const fpCounts = rows<{ fingerprint: string; n: unknown; last: unknown }>(
    await ctx.db.execute(sql`select fingerprint, sum(count)::bigint as n, (extract(epoch from max(ts)) * 1000)::bigint as last from et_stats where issue_id = ${issue.id}::uuid group by fingerprint`),
  );
  const fpMap = new Map(fpCounts.map((r) => [r.fingerprint, { count: num(r.n), lastSeen: num(r.last) }]));
  const originIds = [...new Set(fps.map((f) => f.originIssueId).filter((id): id is string => !!id && id !== issue.id))];
  const origins = originIds.length ? await ctx.db.select({ id: etIssues.id, shortId: etIssues.shortId, title: etIssues.title }).from(etIssues).where(inArray(etIssues.id, originIds)) : [];
  const fingerprints = fps.map((f) => {
    const o = origins.find((x) => x.id === f.originIssueId);
    return { fingerprint: f.fingerprint, own: f.originIssueId === issue.id, origin: o ? { id: o.id, shortId: o.shortId, title: o.title } : null, count: fpMap.get(f.fingerprint)?.count ?? 0, lastSeenAt: fpMap.get(f.fingerprint)?.lastSeen ?? null };
  });
  const merged = await ctx.db.select({ id: etIssues.id, shortId: etIssues.shortId, title: etIssues.title }).from(etIssues).where(eq(etIssues.mergedIntoId, issue.id));
  const [latest] = await ctx.db.select().from(etEvents).where(eq(etEvents.issueId, issue.id)).orderBy(desc(etEvents.ts), desc(etEvents.id)).limit(1);
  const recentEvents = await ctx.db
    .select({ tags: etEvents.tags, env: etEvents.env, release: etEvents.release, source: etEvents.source, platform: etEvents.platform, level: etEvents.level, handled: etEvents.handled })
    .from(etEvents)
    .where(eq(etEvents.issueId, issue.id))
    .orderBy(desc(etEvents.ts))
    .limit(1000);
  const hourStep = HOUR;
  const hourFrom = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const dayFrom = Math.floor(now / DAY) * DAY - 29 * DAY;
  const [stats24h, stats30d] = await Promise.all([bucketCounts(ctx, issue.id, hourFrom, hourStep, 24), bucketCounts(ctx, issue.id, dayFrom, DAY, 30)]);
  const envRows = rows<{ env: string; n: unknown }>(await ctx.db.execute(sql`select env, sum(count)::bigint as n from et_stats where issue_id = ${issue.id}::uuid group by env order by 2 desc limit 20`));
  const relRows = rows<{ release: string; n: unknown; first: unknown; last: unknown }>(
    await ctx.db.execute(
      sql`select release, sum(count)::bigint as n, (extract(epoch from min(ts)) * 1000)::bigint as first, (extract(epoch from max(ts)) * 1000)::bigint as last from et_stats where issue_id = ${issue.id}::uuid and release <> '' group by release`,
    ),
  );
  const order = await releaseOrder(ctx, issue.service);
  const releases = relRows
    .map((r) => ({ release: r.release, count: num(r.n), firstSeenAt: num(r.first), lastSeenAt: num(r.last) }))
    .sort((a, b) => compareReleases(b.release, a.release, order))
    .slice(0, 30);
  const activity = await ctx.db.select().from(etActivity).where(eq(etActivity.issueId, issue.id)).orderBy(desc(etActivity.ts), desc(etActivity.id)).limit(200);
  const alertStates = await ctx.db
    .select({ ruleId: etAlertState.ruleId, ruleName: etAlertRules.name, trigger: etAlertRules.trigger, open: etAlertState.open, firedAt: etAlertState.firedAt, resolvedAt: etAlertState.resolvedAt, alertId: etAlertState.alertId, serviceId: etAlertState.serviceId, lastValue: etAlertState.lastValue })
    .from(etAlertState)
    .innerJoin(etAlertRules, eq(etAlertRules.id, etAlertState.ruleId))
    .where(eq(etAlertState.issueId, issue.id));
  const frames = latest ? framesFromEvent(latest) : framesOf(issue.sample);
  const [names, owners, suspects, links, sourceLinks] = await Promise.all([
    assigneeNames(ctx, [issue.assignee, ...activity.map((a) => (typeof a.data.assignee === 'string' ? a.data.assignee : null))]),
    ownersOf(ctx, eventLike(issue)).catch(() => null),
    suspectCommits(ctx, issue, frames).catch(() => []),
    issueLinks(
      ctx,
      issue,
      fps.map((f) => f.fingerprint),
    ),
    frameLinks(ctx, issue.service, latest?.release ?? issue.lastRelease, frames).catch(() => frames.map(() => null)),
  ]);
  const ownerNames = owners?.owners.length ? await assigneeNames(ctx, owners.owners) : new Map<string, string>();
  return {
    issue: { ...summarize(issue, names, now), sample: issue.sample, fingerprint: issue.fingerprint },
    fingerprints,
    merged,
    latestEvent: latest ? eventView(latest) : null,
    sourceLinks,
    stats24h,
    stats30d,
    envs: envRows.map((r) => ({ env: r.env, count: num(r.n) })),
    releases,
    tags: tagBreakdown(recentEvents),
    activity: activity.map((a) => ({ ...a, data: { ...a.data, ...(typeof a.data.assignee === 'string' ? { assigneeName: names.get(a.data.assignee) ?? a.data.assignee } : {}) } })),
    owners: owners ? { ...owners, names: Object.fromEntries(ownerNames) } : null,
    suspectCommits: suspects,
    alerts: alertStates,
    links,
  };
}

function framesFromEvent(e: EventRow): ErrorFrame[] {
  const f = e.data?.frames;
  return Array.isArray(f) ? (f.filter(isObj) as unknown as ErrorFrame[]) : [];
}

/** An event as returned by the API (user keys hashed already; IPs never stored). */
export function eventView(e: EventRow) {
  return {
    id: e.id,
    eventId: e.eventId,
    issueId: e.issueId,
    fingerprint: e.fingerprint,
    ts: e.ts,
    receivedAt: e.receivedAt,
    source: e.source,
    service: e.service,
    env: e.env,
    release: e.release,
    platform: e.platform,
    level: e.level,
    errorType: e.errorType,
    message: e.message,
    culprit: e.culprit,
    handled: e.handled,
    user: isObj(e.data?.user) ? e.data.user : null,
    sessionId: e.sessionId,
    traceId: e.traceId,
    spanId: e.spanId,
    url: e.url,
    tags: e.tags,
    frames: framesFromEvent(e),
    causes: Array.isArray(e.data?.causes) ? e.data.causes : [],
    breadcrumbs: Array.isArray(e.data?.breadcrumbs) ? e.data.breadcrumbs : [],
    context: isObj(e.data?.context) ? e.data.context : {},
    request: isObj(e.data?.request) ? e.data.request : null,
    resource: typeof e.data?.resource === 'string' ? e.data.resource : null,
  };
}

// ---------------------------------------------------------------- events

export interface EventListQuery {
  limit?: number;
  /** Cursor from a previous page: "<epoch ms>|<id>". */
  cursor?: string | null;
  env?: string | null;
  release?: string | null;
  source?: string | null;
}

export async function listEvents(ctx: Pick<Ctx, 'db'>, ref: string, q: EventListQuery = {}) {
  const issue = await findIssue(ctx, ref);
  const limit = Math.min(Math.max(1, q.limit ?? 50), 200);
  const [cts, cid] = (q.cursor ?? '').split('|');
  const list = await ctx.db
    .select()
    .from(etEvents)
    .where(
      and(
        eq(etEvents.issueId, issue.id),
        q.env ? eq(etEvents.env, q.env) : undefined,
        q.release ? eq(etEvents.release, q.release) : undefined,
        q.source ? eq(etEvents.source, q.source) : undefined,
        cts && cid && UUID.test(cid) && Number.isFinite(Number(cts)) ? sql`(${etEvents.ts}, ${etEvents.id}) < (${iso(Number(cts))}, ${cid}::uuid)` : undefined,
      ),
    )
    .orderBy(desc(etEvents.ts), desc(etEvents.id))
    .limit(limit + 1);
  const more = list.length > limit;
  const page = list.slice(0, limit);
  const last = page[page.length - 1];
  return {
    events: page.map((e) => {
      const v = eventView(e);
      return { id: v.id, eventId: v.eventId, ts: v.ts, source: v.source, env: v.env, release: v.release, level: v.level, message: v.message, culprit: v.culprit, handled: v.handled, user: v.user, traceId: v.traceId, sessionId: v.sessionId, url: v.url, tags: v.tags, platform: v.platform };
    }),
    next: more && last ? `${last.ts.getTime()}|${last.id}` : null,
  };
}

/** One event ("latest", "oldest" or an id / event id) with its neighbours. */
export async function getEvent(ctx: Pick<Ctx, 'db'>, ref: string, which: string) {
  const issue = await findIssue(ctx, ref);
  let row: EventRow | undefined;
  if (which === 'latest' || which === 'oldest') {
    [row] = await ctx.db
      .select()
      .from(etEvents)
      .where(eq(etEvents.issueId, issue.id))
      .orderBy(...(which === 'latest' ? [desc(etEvents.ts), desc(etEvents.id)] : [asc(etEvents.ts), asc(etEvents.id)]))
      .limit(1);
  } else {
    [row] = await ctx.db
      .select()
      .from(etEvents)
      .where(and(eq(etEvents.issueId, issue.id), UUID.test(which) ? or(eq(etEvents.id, which), eq(etEvents.eventId, which)) : eq(etEvents.eventId, which)));
  }
  if (!row) throw notFound('Event');
  const [prev] = await ctx.db
    .select({ id: etEvents.id })
    .from(etEvents)
    .where(and(eq(etEvents.issueId, issue.id), sql`(${etEvents.ts}, ${etEvents.id}) < (${iso(row.ts)}, ${row.id}::uuid)`))
    .orderBy(desc(etEvents.ts), desc(etEvents.id))
    .limit(1);
  const [next] = await ctx.db
    .select({ id: etEvents.id })
    .from(etEvents)
    .where(and(eq(etEvents.issueId, issue.id), sql`(${etEvents.ts}, ${etEvents.id}) > (${iso(row.ts)}, ${row.id}::uuid)`))
    .orderBy(asc(etEvents.ts), asc(etEvents.id))
    .limit(1);
  const frames = framesFromEvent(row);
  const links = await frameLinks(ctx, row.service, row.release, frames).catch(() => frames.map(() => null));
  return { event: eventView(row), prev: prev?.id ?? null, next: next?.id ?? null, sourceLinks: links };
}

// ---------------------------------------------------------------- lifecycle

export interface IgnoreInput {
  /** Until it occurs this many more times. */
  count?: number;
  /** Until this many more users are affected. */
  users?: number;
  /** For this many minutes. */
  minutes?: number;
  /** Until this date (ISO). */
  until?: string;
}

export interface IssuePatch {
  status?: IssueStatus;
  /** How to resolve (with status "resolved"; implies it). */
  resolve?: { mode: ResolveMode; version?: string | null } | null;
  /** Ignore conditions (with status "ignored"; implies it); null or {} = until changed by hand. */
  ignore?: IgnoreInput | null;
  /** user:<uuid|email>, team:<name>, "me", or null to unassign. */
  assignee?: string | null;
  priority?: IssuePriority;
}

export interface UpdateActor extends ActivityActor {
  userId?: string | null;
}

/** Newest release the issue was seen in. */
async function newestRelease(ctx: Pick<Ctx, 'db'>, issue: IssueRow): Promise<string | null> {
  const list = await ctx.db.selectDistinct({ release: etStats.release }).from(etStats).where(and(eq(etStats.issueId, issue.id), ne(etStats.release, '')));
  const releases = list.map((r) => r.release);
  if (issue.lastRelease && !releases.includes(issue.lastRelease)) releases.push(issue.lastRelease);
  if (!releases.length) return null;
  const order = await releaseOrder(ctx, issue.service);
  return releases.sort((a, b) => compareReleases(b, a, order))[0]!;
}

async function resolveAssignee(ctx: Pick<Ctx, 'db'>, raw: string, actorId: string | null | undefined): Promise<string> {
  if (raw === 'me') {
    if (!actorId) throw badRequest('"me" needs a signed-in user');
    return `user:${actorId}`;
  }
  const { owners, unknown } = await resolveOwners(ctx, [raw]);
  if (unknown.length || !owners[0]) throw badRequest(`Unknown assignee: ${raw}`);
  return owners[0];
}

const STATUS_TEXT: Record<IssueStatus, string> = { unresolved: 'Unresolved', resolved: 'Resolved', ignored: 'Ignored', archived: 'Archived' };

/** Applies a patch; returns the updated row, or null when nothing changed. */
export async function updateIssue(ctx: Ctx, ref: string, patch: IssuePatch, actor: UpdateActor = {}): Promise<IssueRow> {
  const issue = await findIssue(ctx, ref);
  const now = new Date();
  const set: Partial<typeof etIssues.$inferInsert> = {};
  const activity: ActivityEntry[] = [];
  const status: IssueStatus | undefined = patch.status ?? (patch.resolve ? 'resolved' : patch.ignore !== undefined ? 'ignored' : undefined);
  if (status && !(ISSUE_STATUSES as readonly string[]).includes(status)) throw badRequest(`Unknown status: ${status}`);
  if (status === 'resolved') {
    const mode = patch.resolve?.mode ?? 'now';
    const base = await newestRelease(ctx, issue);
    let inRelease: string | null = null;
    if (mode === 'in_version') {
      inRelease = normalizeRelease(patch.resolve?.version);
      if (!inRelease) throw badRequest('Resolving in a version needs the version');
    }
    Object.assign(set, { status: 'resolved', resolveMode: mode, resolvedInRelease: inRelease, resolveBaseRelease: base, resolvedAt: now, ignoreUntil: null });
    const text = mode === 'next_release' ? `Resolved in the next release${base ? ` (after ${base})` : ''}` : mode === 'in_version' ? `Resolved in ${inRelease}` : 'Resolved';
    activity.push({ issueId: issue.id, kind: 'resolved', text, data: { mode, release: inRelease, base }, actor });
  } else if (status === 'ignored') {
    const ig = patch.ignore ?? null;
    let until: IssueRow['ignoreUntil'] = null;
    const parts: string[] = [];
    if (ig && (ig.count || ig.users || ig.minutes || ig.until)) {
      const untilAt = ig.until ? Date.parse(ig.until) : ig.minutes ? now.getTime() + ig.minutes * 60_000 : NaN;
      if (ig.until && !Number.isFinite(untilAt)) throw badRequest('Invalid ignore date');
      until = {
        ...(ig.count ? { count: Math.max(1, Math.floor(ig.count)) } : {}),
        ...(ig.users ? { users: Math.max(1, Math.floor(ig.users)) } : {}),
        ...(Number.isFinite(untilAt) ? { until: new Date(untilAt).toISOString() } : {}),
        baseCount: issue.count,
        baseUsers: issue.userCount,
      };
      if (until.count) parts.push(`it occurs ${until.count} more time${until.count === 1 ? '' : 's'}`);
      if (until.users) parts.push(`${until.users} more user${until.users === 1 ? ' is' : 's are'} affected`);
      if (until.until) parts.push(`${until.until.slice(0, 16).replace('T', ' ')} UTC`);
    }
    Object.assign(set, { status: 'ignored', ignoreUntil: until, resolveMode: null, resolvedInRelease: null, resolveBaseRelease: null, resolvedAt: null });
    activity.push({ issueId: issue.id, kind: 'ignored', text: parts.length ? `Ignored until ${parts.join(' or ')}` : 'Ignored', data: { until }, actor });
  } else if (status === 'archived') {
    Object.assign(set, { status: 'archived', ignoreUntil: null, resolveMode: null, resolvedInRelease: null, resolveBaseRelease: null, resolvedAt: null });
    activity.push({ issueId: issue.id, kind: 'archived', text: 'Archived', actor });
  } else if (status === 'unresolved' && issue.status !== 'unresolved') {
    Object.assign(set, { status: 'unresolved', ignoreUntil: null, resolveMode: null, resolvedInRelease: null, resolveBaseRelease: null, resolvedAt: null });
    activity.push({ issueId: issue.id, kind: issue.status === 'ignored' ? 'unignored' : 'unresolved', text: issue.status === 'ignored' ? 'Unignored' : `Marked unresolved (was ${STATUS_TEXT[issue.status as IssueStatus]?.toLowerCase() ?? issue.status})`, actor });
  }
  if (patch.assignee !== undefined) {
    const next = patch.assignee === null || patch.assignee === '' ? null : await resolveAssignee(ctx, patch.assignee, actor.userId);
    if (next !== issue.assignee) {
      set.assignee = next;
      const names = await assigneeNames(ctx, [next]);
      activity.push({ issueId: issue.id, kind: 'assigned', text: next ? `Assigned to ${names.get(next) ?? next}` : 'Unassigned', data: { assignee: next, previous: issue.assignee }, actor });
    }
  }
  if (patch.priority !== undefined) {
    if (!(PRIORITIES as readonly string[]).includes(patch.priority)) throw badRequest(`Unknown priority: ${patch.priority}`);
    if (patch.priority !== issue.priority || !issue.priorityManual) {
      Object.assign(set, { priority: patch.priority, priorityManual: true });
      if (patch.priority !== issue.priority) activity.push({ issueId: issue.id, kind: 'priority', text: `Priority set to ${patch.priority}`, data: { priority: patch.priority, previous: issue.priority }, actor });
    }
  }
  if (!Object.keys(set).length) return issue;
  const [row] = await ctx.db
    .update(etIssues)
    .set({ ...set, updatedAt: now })
    .where(eq(etIssues.id, issue.id))
    .returning();
  await addActivity(ctx, activity);
  if (status === 'resolved' || status === 'ignored' || status === 'archived') await resolveIssueAlerts(ctx, [issue.id], STATUS_TEXT[status].toLowerCase());
  return row ?? issue;
}

export async function bulkUpdate(ctx: Ctx, ids: string[], patch: IssuePatch, actor: UpdateActor = {}): Promise<{ updated: number; missing: string[] }> {
  const list = [...new Set(ids)];
  if (list.length > MAX_BULK) throw badRequest(`At most ${MAX_BULK} issues at a time`);
  let updated = 0;
  const missing: string[] = [];
  for (const id of list) {
    try {
      await updateIssue(ctx, id, patch, actor);
      updated++;
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) missing.push(id);
      else throw err;
    }
  }
  return { updated, missing };
}

// ---------------------------------------------------------------- merge / unmerge

const LEVEL_RANK: Record<string, number> = { info: 0, warning: 1, error: 2, fatal: 3 };

/** Moves the fingerprints, events, counts and users of `sources` into `target`. */
export async function mergeIssues(ctx: Ctx, targetRef: string, sourceRefs: string[], actor: UpdateActor = {}): Promise<{ target: IssueRow; merged: number }> {
  const target = await findIssue(ctx, targetRef);
  const sources: IssueRow[] = [];
  for (const ref of [...new Set(sourceRefs)]) {
    const s = await findIssue(ctx, ref);
    if (s.id !== target.id && !sources.some((x) => x.id === s.id)) sources.push(s);
  }
  if (!sources.length) throw badRequest('Pick at least one other issue to merge');
  if (sources.length > 100) throw badRequest('At most 100 issues at a time');
  const ids = sources.map((s) => s.id);
  const order = await releaseOrder(ctx, target.service);
  const all = [target, ...sources];
  const byFirst = [...all].sort((a, b) => a.firstSeenAt.getTime() - b.firstSeenAt.getTime());
  const firstRelease = byFirst.find((i) => i.firstRelease)?.firstRelease ?? null;
  const lastReleases = all.map((i) => i.lastRelease).filter((r): r is string => !!r);
  const lastRelease = lastReleases.sort((a, b) => compareReleases(b, a, order))[0] ?? null;
  const newest = [...all].sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())[0]!;
  const union = (k: 'sources' | 'envs') => [...new Set(all.flatMap((i) => i[k]))].sort();
  await ctx.db.transaction(async (tx) => {
    await tx.update(etFingerprints).set({ issueId: target.id }).where(inArray(etFingerprints.issueId, ids));
    await tx.update(etEvents).set({ issueId: target.id }).where(inArray(etEvents.issueId, ids));
    await tx.update(etStats).set({ issueId: target.id }).where(inArray(etStats.issueId, ids));
    await tx.update(etIssueUsers).set({ issueId: target.id }).where(inArray(etIssueUsers.issueId, ids));
    await tx.update(etIssues).set({ mergedIntoId: target.id }).where(inArray(etIssues.mergedIntoId, ids));
    await tx.update(etIssues).set({ mergedIntoId: target.id, updatedAt: new Date() }).where(inArray(etIssues.id, ids));
    await tx
      .update(etIssues)
      .set({
        count: sql`${etIssues.count} + ${sources.reduce((n, s) => n + s.count, 0)}`,
        userCount: sql`(select count(distinct user_key) from et_issue_users where issue_id = ${target.id})`,
        firstSeenAt: byFirst[0]!.firstSeenAt,
        lastSeenAt: newest.lastSeenAt,
        firstRelease,
        lastRelease,
        sources: union('sources'),
        envs: union('envs'),
        level: all.reduce((l, i) => ((LEVEL_RANK[i.level] ?? 2) > (LEVEL_RANK[l] ?? 2) ? i.level : l), target.level),
        ...(newest.id !== target.id ? { sample: newest.sample, message: newest.message } : {}),
        updatedAt: new Date(),
      })
      .where(eq(etIssues.id, target.id));
  });
  await addActivity(ctx, [
    { issueId: target.id, kind: 'merged', text: `Merged ${sources.map((s) => `ERR-${s.shortId}`).join(', ')} into this issue`, data: { sources: sources.map((s) => ({ id: s.id, shortId: s.shortId, title: s.title })) }, actor },
    ...sources.map((s) => ({ issueId: s.id, kind: 'merged' as const, text: `Merged into ERR-${target.shortId}`, data: { target: target.id, targetShortId: target.shortId }, actor })),
  ]);
  await resolveIssueAlerts(ctx, ids, `merged into ERR-${target.shortId}`);
  const [row] = await ctx.db.select().from(etIssues).where(eq(etIssues.id, target.id));
  return { target: row!, merged: sources.length };
}

/** Moves fingerprints out of an issue, back to the issue they came from (or a new one). */
export async function unmergeIssue(ctx: Ctx, ref: string, fingerprints: string[], actor: UpdateActor = {}): Promise<{ issues: Array<{ id: string; shortId: number; fingerprint: string }> }> {
  const issue = await findIssue(ctx, ref);
  const fps = await ctx.db.select().from(etFingerprints).where(eq(etFingerprints.issueId, issue.id));
  const wanted = [...new Set(fingerprints)];
  if (!wanted.length) throw badRequest('Pick the fingerprints to unmerge');
  for (const fp of wanted) if (!fps.some((f) => f.fingerprint === fp)) throw badRequest(`Fingerprint ${fp} is not part of this issue`);
  if (wanted.length >= fps.length) throw badRequest('An issue keeps at least one fingerprint');
  const out: Array<{ id: string; shortId: number; fingerprint: string }> = [];
  for (const fp of wanted) {
    const f = fps.find((x) => x.fingerprint === fp)!;
    let origin: IssueRow | undefined;
    if (f.originIssueId && f.originIssueId !== issue.id) [origin] = await ctx.db.select().from(etIssues).where(eq(etIssues.id, f.originIssueId));
    const [statRow] = rows<{ n: unknown; first: unknown; last: unknown }>(
      await ctx.db.execute(
        sql`select coalesce(sum(count), 0)::bigint as n, (extract(epoch from min(ts)) * 1000)::bigint as first, (extract(epoch from max(ts)) * 1000)::bigint as last from et_stats where fingerprint = ${fp}`,
      ),
    );
    const moved = num(statRow?.n);
    const [latest] = await ctx.db.select().from(etEvents).where(eq(etEvents.fingerprint, fp)).orderBy(desc(etEvents.ts)).limit(1);
    await ctx.db.transaction(async (tx) => {
      let originId = origin?.id;
      if (!origin) {
        // The issue the fingerprint came from was deleted (or the fingerprint is the issue's own): start a new one.
        const first = num(statRow?.first) || Date.now();
        const last = num(statRow?.last) || first;
        const [created] = await tx
          .insert(etIssues)
          .values({
            fingerprint: fp,
            service: latest?.service ?? issue.service,
            title: latest ? `${latest.errorType ?? 'Error'}: ${latest.message ?? ''}`.slice(0, 300) : issue.title,
            errorType: latest?.errorType ?? issue.errorType,
            message: latest?.message ?? issue.message,
            culprit: latest?.culprit ?? issue.culprit,
            platform: latest?.platform ?? issue.platform,
            level: latest?.level ?? issue.level,
            sources: latest ? [latest.source] : issue.sources,
            envs: latest?.env ? [latest.env] : [],
            firstSeenAt: new Date(first),
            lastSeenAt: new Date(last),
            firstRelease: latest?.release ?? null,
            lastRelease: latest?.release ?? null,
            sample: issue.sample,
          })
          .returning();
        originId = created!.id;
        origin = created;
      }
      await tx.update(etFingerprints).set({ issueId: originId!, originIssueId: originId! }).where(eq(etFingerprints.fingerprint, fp));
      await tx.update(etEvents).set({ issueId: originId! }).where(eq(etEvents.fingerprint, fp));
      await tx.update(etStats).set({ issueId: originId! }).where(eq(etStats.fingerprint, fp));
      await tx.update(etIssueUsers).set({ issueId: originId! }).where(eq(etIssueUsers.fingerprint, fp));
      await tx
        .update(etIssues)
        .set({
          mergedIntoId: null,
          count: sql`greatest(${etIssues.count}, ${moved})`,
          userCount: sql`(select count(distinct user_key) from et_issue_users where issue_id = ${originId!})`,
          ...(num(statRow?.last) ? { lastSeenAt: sql`greatest(${etIssues.lastSeenAt}, ${iso(num(statRow?.last))})` } : {}),
          updatedAt: new Date(),
        })
        .where(eq(etIssues.id, originId!));
      await tx
        .update(etIssues)
        .set({
          count: sql`greatest(${etIssues.count} - ${moved}, (select coalesce(sum(count), 0) from et_stats where issue_id = ${issue.id}))`,
          userCount: sql`(select count(distinct user_key) from et_issue_users where issue_id = ${issue.id})`,
          updatedAt: new Date(),
        })
        .where(eq(etIssues.id, issue.id));
    });
    out.push({ id: origin!.id, shortId: origin!.shortId, fingerprint: fp });
    await addActivity(ctx, [
      { issueId: issue.id, kind: 'unmerged', text: `Unmerged a fingerprint into ERR-${origin!.shortId}`, data: { fingerprint: fp, issueId: origin!.id }, actor },
      { issueId: origin!.id, kind: 'unmerged', text: `Unmerged from ERR-${issue.shortId}`, data: { fingerprint: fp, from: issue.id }, actor },
    ]);
  }
  return { issues: out };
}

// ---------------------------------------------------------------- similar issues

const tokens = (s: string | null | undefined) => new Set(normalizeMessage(s ?? '').toLowerCase().split(/[^a-z0-9<>_]+/).filter((t) => t.length > 1));

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const groupingKeys = (sample: Record<string, unknown> | null | undefined) => groupingFrames(framesOf(sample)).map((f) => f.normalized);

/** Issues with similar stack traces and messages (merge candidates). */
export async function similarIssues(ctx: Pick<Ctx, 'db'>, ref: string, limit = 20) {
  const issue = await findIssue(ctx, ref);
  const candidates = await ctx.db
    .select()
    .from(etIssues)
    .where(and(isNull(etIssues.mergedIntoId), ne(etIssues.id, issue.id), or(eq(etIssues.errorType, issue.errorType ?? ''), eq(etIssues.service, issue.service))))
    .orderBy(desc(etIssues.lastSeenAt))
    .limit(500);
  const mine = groupingKeys(issue.sample);
  const myTokens = tokens(issue.message);
  const names = await assigneeNames(ctx, candidates.map((c) => c.assignee));
  return candidates
    .map((c) => {
      const theirs = groupingKeys(c.sample);
      const frames = mine.length && theirs.length ? frameSimilarity(mine, theirs) : null;
      const message = jaccard(myTokens, tokens(c.message));
      const sameType = (c.errorType ?? '') === (issue.errorType ?? '') ? 1 : 0;
      const score = frames === null ? 0.7 * message + 0.3 * sameType : 0.5 * frames + 0.35 * message + 0.15 * sameType;
      return { issue: summarize(c, names), score: Math.round(score * 1000) / 1000, frames: frames === null ? null : Math.round(frames * 1000) / 1000, message: Math.round(message * 1000) / 1000 };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ---------------------------------------------------------------- comments

export async function addComment(ctx: Pick<Ctx, 'db'>, ref: string, text: string, actor: UpdateActor) {
  const issue = await findIssue(ctx, ref);
  const body = text.trim();
  if (!body) throw badRequest('Comment is empty');
  const [row] = await ctx.db
    .insert(etActivity)
    .values({ issueId: issue.id, kind: 'comment', text: body.slice(0, 10_000), userId: actor.userId ?? null, actor: (actor.name ?? 'Opsvorn').slice(0, 200) })
    .returning();
  return row!;
}

async function ownComment(ctx: Pick<Ctx, 'db'>, issueId: string, commentId: string, actor: UpdateActor, isAdmin: boolean) {
  if (!UUID.test(commentId)) throw notFound('Comment');
  const [row] = await ctx.db.select().from(etActivity).where(and(eq(etActivity.id, commentId), eq(etActivity.issueId, issueId), eq(etActivity.kind, 'comment')));
  if (!row) throw notFound('Comment');
  if (!isAdmin && (!actor.userId || row.userId !== actor.userId)) throw forbidden('Only the author can change this comment');
  return row;
}

export async function editComment(ctx: Pick<Ctx, 'db'>, ref: string, commentId: string, text: string, actor: UpdateActor, isAdmin = false) {
  const issue = await findIssue(ctx, ref);
  await ownComment(ctx, issue.id, commentId, actor, isAdmin);
  const body = text.trim();
  if (!body) throw badRequest('Comment is empty');
  const [row] = await ctx.db.update(etActivity).set({ text: body.slice(0, 10_000), editedAt: new Date() }).where(eq(etActivity.id, commentId)).returning();
  return row!;
}

export async function deleteComment(ctx: Pick<Ctx, 'db'>, ref: string, commentId: string, actor: UpdateActor, isAdmin = false): Promise<void> {
  const issue = await findIssue(ctx, ref);
  await ownComment(ctx, issue.id, commentId, actor, isAdmin);
  await ctx.db.delete(etActivity).where(eq(etActivity.id, commentId));
}

// ---------------------------------------------------------------- delete

/** Deletes an issue with its events, counts and aliases (and the issues merged into it). */
export async function deleteIssue(ctx: Ctx, ref: string): Promise<{ deleted: number }> {
  const issue = await findIssue(ctx, ref, false);
  const merged = await ctx.db.select({ id: etIssues.id }).from(etIssues).where(eq(etIssues.mergedIntoId, issue.id));
  const ids = [issue.id, ...merged.map((m) => m.id)];
  await resolveIssueAlerts(ctx, ids, 'issue deleted');
  const fps = await ctx.db.select({ fingerprint: etFingerprints.fingerprint }).from(etFingerprints).where(inArray(etFingerprints.issueId, ids));
  await ctx.db.transaction(async (tx) => {
    if (fps.length) await tx.delete(etAliases).where(inArray(etAliases.fingerprint, fps.map((f) => f.fingerprint)));
    await tx.update(etFingerprints).set({ originIssueId: null }).where(inArray(etFingerprints.originIssueId, ids));
    await tx.delete(etIssues).where(inArray(etIssues.id, ids));
  });
  return { deleted: ids.length };
}

// ---------------------------------------------------------------- users

/** Users affected recently (keys are hashed or ids; e-mails and usernames show when the SDK sent them). */
export async function affectedUsers(ctx: Pick<Ctx, 'db'>, ref: string, limit = 50) {
  const issue = await findIssue(ctx, ref);
  const list = await ctx.db
    .select({ userKey: etIssueUsers.userKey, firstSeenAt: etIssueUsers.firstSeenAt, lastSeenAt: etIssueUsers.lastSeenAt })
    .from(etIssueUsers)
    .where(eq(etIssueUsers.issueId, issue.id))
    .orderBy(desc(etIssueUsers.lastSeenAt))
    .limit(Math.min(Math.max(1, limit), 200));
  // Each user's newest stored event that names them (events keep the SDK's id, e-mail and username).
  const named = new Map<string, Record<string, unknown>>();
  if (list.length) {
    const keys = list.map((u) => u.userKey);
    const userJson = sql`${etEvents.data}->'user'`;
    const latest = await ctx.db
      .selectDistinctOn([etEvents.userKey], { userKey: etEvents.userKey, user: sql<unknown>`${userJson}` })
      .from(etEvents)
      .where(and(eq(etEvents.issueId, issue.id), inArray(etEvents.userKey, keys), sql`(${userJson}->>'email' is not null or ${userJson}->>'username' is not null)`))
      .orderBy(etEvents.userKey, desc(etEvents.ts));
    for (const l of latest) if (l.userKey && isObj(l.user)) named.set(l.userKey, l.user);
  }
  return list.map((u) => {
    const known = named.get(u.userKey);
    const email = typeof known?.email === 'string' ? known.email : null;
    const username = typeof known?.username === 'string' ? known.username : null;
    const id = u.userKey.startsWith('id:') ? u.userKey.slice(3) : null;
    const display = email ?? username ?? (u.userKey.startsWith('ip:') ? 'IP address (hashed)' : u.userKey.replace(/^(id|email|name|session):/, ''));
    return { ...u, display, id, email, username };
  });
}

/** Users who can be assigned (for pickers). */
export async function assignableUsers(ctx: Pick<Ctx, 'db'>) {
  return ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).orderBy(asc(users.name)).limit(500);
}


// ---------------------------------------------------------------- facets

export interface IssueFacets {
  services: Array<{ value: string; count: number }>;
  envs: Array<{ value: string; count: number }>;
  releases: Array<{ value: string; count: number }>;
  sources: Array<{ value: string; count: number }>;
  teams: string[];
}

/** Values to filter the inbox by (issues seen in the last 30 days). */
export async function issueFacets(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<IssueFacets> {
  const since = iso(now - 30 * DAY);
  const live = sql`merged_into_id is null and last_seen_at >= ${since}`;
  const pairs = (res: unknown) => rows<{ v: string; n: unknown }>(res).map((r) => ({ value: r.v, count: num(r.n) }));
  const [services, envs, releases, sources, teams] = await Promise.all([
    ctx.db.execute(sql`select service as v, count(*)::bigint as n from et_issues where ${live} group by service order by 2 desc, 1 limit 100`),
    ctx.db.execute(sql`select e.x as v, count(*)::bigint as n from et_issues, jsonb_array_elements_text(et_issues.envs) as e(x) where ${live} group by e.x order by 2 desc, 1 limit 50`),
    ctx.db.execute(sql`select last_release as v, count(*)::bigint as n from et_issues where ${live} and last_release is not null group by last_release order by 2 desc, 1 limit 50`),
    ctx.db.execute(sql`select s.x as v, count(*)::bigint as n from et_issues, jsonb_array_elements_text(et_issues.sources) as s(x) where ${live} group by s.x order by 2 desc, 1 limit 20`),
    ctx.db.execute(sql`select distinct substr(assignee, 6) as v from et_issues where assignee like 'team:%' order by 1 limit 100`),
  ]);
  return { services: pairs(services), envs: pairs(envs), releases: pairs(releases), sources: pairs(sources), teams: rows<{ v: string }>(teams).map((r) => r.v) };
}

export interface ErrorOverview {
  from: number;
  to: number;
  step: number;
  /** Events per bucket of the issues matching the search. */
  series: number[];
  events: number;
  issues: number;
  newIssues: number;
  regressed: number;
  unresolved: number;
}

/** Totals and an event series for the inbox header (the search applies; the status tab doesn't). */
export async function errorOverview(ctx: Pick<Ctx, 'db'>, query: Pick<IssueListQuery, 'q' | 'from' | 'to' | 'actorId' | 'now'> = {}): Promise<ErrorOverview> {
  const now = query.now ?? Date.now();
  const to = query.to ?? now;
  const from = query.from ?? to - 14 * DAY;
  if (!(from < to)) throw badRequest('from must be before to');
  const filter = issueFilterSql(parseIssueQuery(query.q), { actorId: query.actorId ?? null, now });
  const buckets = 48;
  const step = Math.max(60_000, Math.ceil((to - from) / buckets));
  const [seriesRes, totalsRes] = await Promise.all([
    ctx.db.execute(
      sql`select floor((extract(epoch from s.ts) * 1000 - ${from}) / ${step})::int as b, sum(s.count)::bigint as n, count(distinct s.issue_id)::bigint as i
        from et_stats s join et_issues on et_issues.id = s.issue_id
        where s.ts >= ${iso(from)} and s.ts < ${iso(to)} and et_issues.merged_into_id is null and ${filter}
        group by 1`,
    ),
    ctx.db.execute(
      sql`select count(*) filter (where first_seen_at >= ${iso(from)})::bigint as new, count(*) filter (where regressed_at >= ${iso(from)} and regressed_at < ${iso(to)})::bigint as regressed,
          count(*) filter (where status = 'unresolved')::bigint as unresolved, count(*)::bigint as issues
        from et_issues where merged_into_id is null and last_seen_at >= ${iso(from)} and first_seen_at < ${iso(to)} and ${filter}`,
    ),
  ]);
  const series = new Array<number>(Math.ceil((to - from) / step)).fill(0);
  for (const r of rows<{ b: unknown; n: unknown }>(seriesRes)) {
    const b = num(r.b);
    if (b >= 0 && b < series.length) series[b] += num(r.n);
  }
  const t = rows<{ new: unknown; regressed: unknown; unresolved: unknown; issues: unknown }>(totalsRes)[0];
  return {
    from,
    to,
    step,
    series,
    events: series.reduce((a, b) => a + b, 0),
    issues: num(t?.issues),
    newIssues: num(t?.new),
    regressed: num(t?.regressed),
    unresolved: num(t?.unresolved),
  };
}
