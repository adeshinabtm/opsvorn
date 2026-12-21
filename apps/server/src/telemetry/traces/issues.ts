// Error tracking queries: issue list with in-range counts and sparklines, issue detail (stack frames,
// occurrences, tag breakdowns, recent traces) and triage updates.
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { errorIssues, errorStats, spans, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { ApmErrorIssue, ErrorIssueDetail, ErrorIssuesResponse, ErrorIssueStatus, FacetValue, Point } from '../../shared/apm';
import { parseStack } from './errors';
import { MISSING_GROUP, selectSpans } from './spans';
import { MINUTE, pickStep } from './stats';

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

export type IssueSort = 'count' | 'last_seen' | 'first_seen';

export interface IssueListOptions {
  from: number;
  to: number;
  status?: ErrorIssueStatus | 'all';
  service?: string | null;
  env?: string | null;
  /** Case-insensitive substring of the type, message, culprit or resource. */
  q?: string | null;
  sort?: IssueSort;
  limit?: number;
}

interface IssueDbRow {
  id: string;
  fingerprint: string;
  service: string | null;
  env: string | null;
  error_type: string | null;
  message: string | null;
  culprit: string | null;
  resource: string | null;
  status: string;
  count: number;
  n_range: number;
  first_seen: number;
  last_seen: number;
  last_trace_id: string | null;
  regressed_at: number | null;
  resolved_at: number | null;
  assignee_id: string | null;
  assignee_name: string | null;
}

const ISSUE_COLUMNS = sql`i.id, i.fingerprint, i.service, i.env, i.error_type, i.message, i.culprit, i.resource, i.status, i.count::float8 as count,
  (extract(epoch from i.first_seen_at) * 1000)::float8 as first_seen, (extract(epoch from i.last_seen_at) * 1000)::float8 as last_seen,
  i.last_trace_id, (extract(epoch from i.regressed_at) * 1000)::float8 as regressed_at, (extract(epoch from i.resolved_at) * 1000)::float8 as resolved_at,
  i.assignee_id, u.name as assignee_name`;

function toIssue(r: IssueDbRow, sparkline: Point[] = []): ApmErrorIssue {
  return {
    id: r.id,
    fingerprint: r.fingerprint,
    service: r.service,
    env: r.env,
    errorType: r.error_type,
    message: r.message,
    culprit: r.culprit,
    resource: r.resource,
    status: (['open', 'resolved', 'ignored'].includes(r.status) ? r.status : 'open') as ErrorIssueStatus,
    count: Number(r.count),
    countInRange: Number(r.n_range ?? 0),
    firstSeen: Number(r.first_seen),
    lastSeen: Number(r.last_seen),
    lastTraceId: r.last_trace_id,
    regressedAt: r.regressed_at === null ? null : Number(r.regressed_at),
    resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at),
    assignee: r.assignee_id ? { id: r.assignee_id, name: r.assignee_name ?? 'Unknown' } : null,
    sparkline,
  };
}

/** Occurrences per bucket for a set of issues. */
async function occurrenceSeries(ctx: Ctx, fingerprints: string[], opts: { from: number; to: number; env?: string | null; points: number }): Promise<{ step: number; series: Map<string, Point[]> }> {
  const from = Math.floor(opts.from / MINUTE) * MINUTE;
  const to = Math.max(from + MINUTE, Math.ceil(opts.to / MINUTE) * MINUTE);
  const step = pickStep(to - from, opts.points);
  const buckets: number[] = [];
  for (let t = Math.floor(from / step) * step; t < to; t += step) buckets.push(t);
  const series = new Map<string, Point[]>();
  if (!fingerprints.length) return { step, series };
  const res = rows<{ fp: string; b: number; n: number }>(
    await ctx.db.execute(sql`
      select ${errorStats.fingerprint} as fp, floor(extract(epoch from ${errorStats.ts})::float8 * 1000 / ${step}::float8) * ${step}::float8 as b, sum(${errorStats.count})::float8 as n
      from ${errorStats}
      where ${errorStats.fingerprint} in (${sql.join(fingerprints.map((f) => sql`${f}`), sql`, `)}) and ${errorStats.ts} >= ${at(from)} and ${errorStats.ts} < ${at(to)}
        ${opts.env ? sql`and ${errorStats.env} = ${opts.env}` : sql``}
      group by 1, 2`),
  );
  const counts = new Map<string, Map<number, number>>();
  for (const r of res) {
    let m = counts.get(r.fp);
    if (!m) counts.set(r.fp, (m = new Map()));
    m.set(Number(r.b), Number(r.n));
  }
  for (const fp of fingerprints) series.set(fp, buckets.map((b) => [b, counts.get(fp)?.get(b) ?? 0]));
  return { step, series };
}

/** Issues with occurrences in the range (newest data first by default: most occurrences). */
export async function listIssues(ctx: Ctx, opts: IssueListOptions): Promise<ErrorIssuesResponse> {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  const filters: SQL[] = [sql`coalesce(c.n, 0) > 0`];
  if (opts.service) filters.push(sql`i.service = ${opts.service}`);
  if (opts.q?.trim()) {
    const like = `%${opts.q.trim().replace(/[\\%_]/g, '\\$&')}%`;
    filters.push(sql`(i.error_type ilike ${like} or i.message ilike ${like} or i.culprit ilike ${like} or i.resource ilike ${like} or i.service ilike ${like})`);
  }
  const base = sql`
    with c as (
      select ${errorStats.fingerprint} as fingerprint, sum(${errorStats.count})::float8 as n from ${errorStats}
      where ${errorStats.ts} >= ${at(Math.floor(opts.from / MINUTE) * MINUTE)} and ${errorStats.ts} < ${at(opts.to)}${opts.env ? sql` and ${errorStats.env} = ${opts.env}` : sql``}
      group by 1
    )`;
  const where = sql.join(filters, sql` and `);
  const status = opts.status && opts.status !== 'all' ? opts.status : null;
  const order =
    opts.sort === 'last_seen' ? sql`i.last_seen_at desc` : opts.sort === 'first_seen' ? sql`i.first_seen_at desc` : sql`coalesce(c.n, 0) desc, i.last_seen_at desc`;
  const [list, counts] = await Promise.all([
    ctx.db.execute(sql`${base}
      select ${ISSUE_COLUMNS}, coalesce(c.n, 0)::float8 as n_range
      from ${errorIssues} i left join c on c.fingerprint = i.fingerprint left join ${users} u on u.id = i.assignee_id
      where ${where}${status ? sql` and i.status = ${status}` : sql``}
      order by ${order}, i.id limit ${limit}`),
    ctx.db.execute(sql`${base}
      select i.status as status, count(*)::float8 as n from ${errorIssues} i left join c on c.fingerprint = i.fingerprint where ${where} group by 1`),
  ]);
  const issueRows = rows<IssueDbRow>(list);
  const { series } = await occurrenceSeries(
    ctx,
    issueRows.map((r) => r.fingerprint),
    { from: opts.from, to: opts.to, env: opts.env, points: 24 },
  );
  const statusCounts: Record<ErrorIssueStatus, number> = { open: 0, resolved: 0, ignored: 0 };
  for (const r of rows<{ status: string; n: number }>(counts)) if (r.status in statusCounts) statusCounts[r.status as ErrorIssueStatus] = Number(r.n);
  return { from: opts.from, to: opts.to, issues: issueRows.map((r) => toIssue(r, series.get(r.fingerprint))), counts: statusCounts };
}

async function loadIssue(ctx: Ctx, id: string, from: number, to: number): Promise<IssueDbRow | null> {
  const res = rows<IssueDbRow>(
    await ctx.db.execute(sql`
      select ${ISSUE_COLUMNS},
        coalesce((select sum(${errorStats.count}) from ${errorStats} where ${errorStats.fingerprint} = i.fingerprint and ${errorStats.ts} >= ${at(
          Math.floor(from / MINUTE) * MINUTE,
        )} and ${errorStats.ts} < ${at(to)}), 0)::float8 as n_range
      from ${errorIssues} i left join ${users} u on u.id = i.assignee_id where i.id = ${id}`),
  );
  return res[0] ?? null;
}

/** One issue with its sample, stack frames, occurrences, tag breakdowns and recent traces. */
export async function issueDetail(ctx: Ctx, id: string, opts: { from: number; to: number }): Promise<ErrorIssueDetail | null> {
  const issue = await loadIssue(ctx, id, opts.from, opts.to);
  if (!issue) return null;
  const sampleRow = rows<{ sample: Record<string, unknown> | null }>(await ctx.db.execute(sql`select ${errorIssues.sample} as sample from ${errorIssues} where ${errorIssues.id} = ${id}`))[0];
  const sample = (sampleRow?.sample ?? {}) as ErrorIssueDetail['sample'];
  const frames = parseStack(typeof sample.stack === 'string' ? sample.stack : null).map((f) => ({ raw: f.raw, fn: f.fn, file: f.file, line: f.line, inApp: f.inApp }));
  const spanFilter = sql`${spans.errorFingerprint} = ${issue.fingerprint} and ${spans.startTime} >= ${at(opts.from)} and ${spans.startTime} < ${at(opts.to)}`;
  const [{ series }, tagRows, traces] = await Promise.all([
    occurrenceSeries(ctx, [issue.fingerprint], { from: opts.from, to: opts.to, points: 120 }),
    ctx.db.execute(sql`
      with m as materialized (
        select ${spans.version} as version, ${spans.host} as host, ${spans.env} as env, ${spans.resource} as resource
        from ${spans} where ${spanFilter} order by ${spans.startTime} desc limit 10000
      )
      select t, v, n from (
        select t, v, n, row_number() over (partition by t order by n desc, v) as rn from (
          select 'version'::text as t, coalesce(version, ${MISSING_GROUP}) as v, count(*)::float8 as n from m group by 2
          union all select 'host', coalesce(host, ${MISSING_GROUP}), count(*)::float8 from m group by 2
          union all select 'env', coalesce(env, ${MISSING_GROUP}), count(*)::float8 from m group by 2
          union all select 'resource', resource, count(*)::float8 from m group by 2
        ) u
      ) r where rn <= 10`),
    selectSpans(ctx, spanFilter, { limit: 20 }),
  ]);
  const tags: ErrorIssueDetail['tags'] = { version: [], host: [], env: [], resource: [] };
  for (const r of rows<{ t: keyof ErrorIssueDetail['tags']; v: string; n: number }>(tagRows)) tags[r.t]?.push({ value: r.v, count: Number(r.n) } satisfies FacetValue);
  for (const list of Object.values(tags)) list.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  const occurrences = series.get(issue.fingerprint) ?? [];
  return { ...toIssue(issue, occurrences), sample, frames, occurrences, tags, traces };
}

/** Changes an issue's status and/or assignee; returns the updated issue (null when unknown). */
export async function updateIssue(
  ctx: Ctx,
  id: string,
  patch: { status?: ErrorIssueStatus; assigneeId?: string | null },
): Promise<{ before: { status: string; assigneeId: string | null }; issue: ApmErrorIssue } | null> {
  const current = (await ctx.db.select({ status: errorIssues.status, assigneeId: errorIssues.assigneeId }).from(errorIssues).where(sql`${errorIssues.id} = ${id}`))[0];
  if (!current) return null;
  const set: Partial<typeof errorIssues.$inferInsert> = {};
  if (patch.status && patch.status !== current.status) {
    set.status = patch.status;
    set.resolvedAt = patch.status === 'resolved' ? new Date() : null;
  }
  if (patch.assigneeId !== undefined) set.assigneeId = patch.assigneeId;
  if (Object.keys(set).length) await ctx.db.update(errorIssues).set(set).where(sql`${errorIssues.id} = ${id}`);
  const now = Date.now();
  const row = await loadIssue(ctx, id, now - 86_400_000, now);
  return row ? { before: current, issue: toIssue(row) } : null;
}
