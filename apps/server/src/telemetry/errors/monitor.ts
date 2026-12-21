// Error issues for error tracking monitors (engine/querymonitor.ts), from the unified inbox: issues from
// every source (APM, RUM, logs, mobile, SDKs) with their occurrences in the window, filtered by the
// monitor's search ("service:checkout env:prod source:rum").
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import type { ErrorIssue, ErrorIssueQuery } from '../../engine/querymonitor';
import { compileSearchMatcher, searchFields, tryParseSearch, type SearchMatchSchema, type SearchNode } from '../../shared/search';
import { iso } from './ingest';
import { num, rows } from './util';

/** Issues fetched per evaluation, most occurrences in the window first. */
export const MONITOR_ISSUE_LIMIT = 500;

/** An issue as the monitor search sees it. */
export interface MonitorIssue {
  id: string;
  shortId: number;
  fingerprint: string;
  service: string;
  title: string;
  errorType: string | null;
  message: string | null;
  culprit: string | null;
  resource: string | null;
  platform: string | null;
  level: string;
  sources: string[];
  /** unresolved | resolved | ignored | archived */
  status: string;
  assignee: string | null;
  priority: string;
  release: string | null;
  env: string | null;
  firstSeen: number;
  lastSeen: number;
  regressedAt: number | null;
  count: number;
}

/** Inbox status as error tracking monitors see it. */
export function monitorStatus(status: string): ErrorIssue['status'] {
  if (status === 'resolved') return 'resolved';
  if (status === 'ignored' || status === 'archived') return 'ignored';
  return 'open';
}

const issueFields: Record<string, (i: MonitorIssue) => unknown> = {
  service: (i) => i.service,
  env: (i) => i.env,
  // Every issue is made of errors, so "status:error" from a span or log search keeps matching.
  status: () => 'error',
  source: (i) => i.sources,
  release: (i) => i.release,
  version: (i) => i.release,
  level: (i) => i.level,
  platform: (i) => i.platform,
  priority: (i) => i.priority,
  assignee: (i) => i.assignee,
  resource: (i) => i.resource,
  resource_name: (i) => i.resource,
  culprit: (i) => i.culprit,
  issue: (i) => [i.id, `ERR-${i.shortId}`, String(i.shortId)],
  'issue.id': (i) => [i.id, `ERR-${i.shortId}`, String(i.shortId)],
  // Both the monitor wording (open, resolved, ignored) and the inbox wording (unresolved, archived) match.
  'issue.status': (i) => [monitorStatus(i.status), i.status],
};
for (const prefix of ['', '@']) {
  issueFields[`${prefix}error.type`] = (i) => i.errorType;
  issueFields[`${prefix}error.message`] = (i) => i.message;
  issueFields[`${prefix}error.fingerprint`] = (i) => i.fingerprint;
}
issueFields.error_fingerprint = (i) => i.fingerprint;

/** Fields an error tracking monitor query can use. */
export const MONITOR_FIELDS = Object.keys(issueFields);

const ISSUE_SCHEMA: SearchMatchSchema<MonitorIssue> = {
  get: (issue, field) => issueFields[field]?.(issue),
  text: (i) => [i.title, i.errorType, i.message, i.culprit, i.resource].filter(Boolean).join(' '),
  lowercaseFields: new Set(['status', 'issue.status', 'level', 'source', 'priority']),
};

/** The literal value of a field that every match must have (a top-level AND term), for pushing into SQL. */
function requiredTerm(node: SearchNode, field: string): string | null {
  const terms = node.type === 'and' ? node.children : [node];
  const values = terms.flatMap((t) => (t.type === 'term' && t.field === field && !t.wildcard ? [t.value] : []));
  return values.length === 1 ? values[0]! : null;
}

interface Row {
  id: string;
  short_id: unknown;
  fingerprint: string;
  service: string;
  title: string;
  error_type: string | null;
  message: string | null;
  culprit: string | null;
  resource: string | null;
  platform: string | null;
  level: string;
  sources: string[] | null;
  status: string;
  assignee: string | null;
  priority: string;
  last_release: string | null;
  sample_env: string | null;
  first_seen: unknown;
  last_seen: unknown;
  regressed_at: unknown;
  n: unknown;
}

/** Issues with occurrences in [from, to), most occurrences first; counts are for `env` when given. */
export async function issuesInWindow(ctx: Pick<Ctx, 'db'>, q: { from: number; to: number; service?: string | null; env?: string | null; limit?: number }): Promise<MonitorIssue[]> {
  const limit = Math.min(Math.max(1, q.limit ?? MONITOR_ISSUE_LIMIT), 5000);
  const res = await ctx.db.execute(sql`
    select i.id, i.short_id, i.fingerprint, i.service, i.title, i.error_type, i.message, i.culprit, i.platform, i.level,
      i.sources, i.status, i.assignee, i.priority, i.last_release,
      i.sample->>'resource' as resource, i.sample->>'env' as sample_env,
      (extract(epoch from i.first_seen_at) * 1000)::bigint as first_seen,
      (extract(epoch from i.last_seen_at) * 1000)::bigint as last_seen,
      (extract(epoch from i.regressed_at) * 1000)::bigint as regressed_at,
      c.n
    from (
      select s.issue_id, sum(s.count)::bigint as n from et_stats s
      where s.ts >= ${iso(q.from)} and s.ts < ${iso(q.to)}${q.env ? sql` and s.env = ${q.env}` : sql``}
      group by s.issue_id
    ) c
    join et_issues i on i.id = c.issue_id
    where i.merged_into_id is null and c.n > 0${q.service ? sql` and i.service = ${q.service}` : sql``}
    order by c.n desc, i.last_seen_at desc
    limit ${limit}
  `);
  return rows<Row>(res).map((r) => ({
    id: r.id,
    shortId: num(r.short_id),
    fingerprint: r.fingerprint,
    service: r.service,
    title: r.title,
    errorType: r.error_type,
    message: r.message,
    culprit: r.culprit,
    resource: r.resource,
    platform: r.platform,
    level: r.level,
    sources: Array.isArray(r.sources) ? r.sources : [],
    status: r.status,
    assignee: r.assignee,
    priority: r.priority,
    release: r.last_release,
    // An issue carries the env of its newest occurrence; with an env filter, the counts are that env's.
    env: q.env ?? r.sample_env ?? null,
    firstSeen: num(r.first_seen),
    lastSeen: num(r.last_seen),
    regressedAt: r.regressed_at === null || r.regressed_at === undefined ? null : num(r.regressed_at),
    count: num(r.n),
  }));
}

/** The default error issue provider: unified issues with occurrences in the window that match the search. */
export async function unifiedErrorIssues(ctx: Ctx, q: ErrorIssueQuery): Promise<{ issues: ErrorIssue[]; warnings: string[] }> {
  const parsed = tryParseSearch(q.query);
  if (parsed.error) return { issues: [], warnings: [`Invalid search: ${parsed.error.message}`] };
  const warnings: string[] = [];
  const unknown = [...searchFields(parsed.node)].filter((f) => !(f in issueFields));
  if (unknown.length) warnings.push(`Error issues can't be filtered by ${unknown.join(', ')}; those terms never match`);
  const env = requiredTerm(parsed.node, 'env');
  const found = await issuesInWindow(ctx, { from: q.from, to: q.to, service: requiredTerm(parsed.node, 'service'), env, limit: MONITOR_ISSUE_LIMIT });
  if (found.length >= MONITOR_ISSUE_LIMIT) warnings.push(`Only the ${MONITOR_ISSUE_LIMIT} issues with the most occurrences were checked`);
  const matches = compileSearchMatcher(parsed.node, ISSUE_SCHEMA);
  const issues = found.filter(matches).map(
    (i): ErrorIssue => ({
      id: i.id,
      title: i.title,
      service: i.service || 'unknown',
      env: i.env,
      firstSeen: i.firstSeen,
      lastSeen: i.lastSeen,
      count: i.count,
      regressedAt: i.regressedAt,
      status: monitorStatus(i.status),
    }),
  );
  return { issues, warnings };
}
