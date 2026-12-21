// Error issues for error tracking monitors (engine/querymonitor.ts): APM error issues with occurrences
// in the window, filtered by the monitor's search ("service:checkout env:prod").
import type { Ctx } from '../../engine/context';
import type { ErrorIssue, ErrorIssueQuery } from '../../engine/querymonitor';
import type { ApmErrorIssue } from '../../shared/apm';
import { compileSearchMatcher, searchFields, tryParseSearch, type SearchMatchSchema, type SearchNode } from '../../shared/search';
import { listIssues } from './issues';

/** Issues fetched per evaluation, most occurrences in the window first. */
export const MONITOR_ISSUE_LIMIT = 500;

const issueFields: Record<string, (i: ApmErrorIssue) => unknown> = {
  service: (i) => i.service,
  env: (i) => i.env,
  // Every issue is made of error spans, so "status:error" from a span search keeps matching.
  status: () => 'error',
  resource: (i) => i.resource,
  resource_name: (i) => i.resource,
  culprit: (i) => i.culprit,
  issue: (i) => i.id,
  'issue.id': (i) => i.id,
  'issue.status': (i) => i.status,
};
for (const prefix of ['', '@']) {
  issueFields[`${prefix}error.type`] = (i) => i.errorType;
  issueFields[`${prefix}error.message`] = (i) => i.message;
  issueFields[`${prefix}error.fingerprint`] = (i) => i.fingerprint;
}
issueFields.error_fingerprint = (i) => i.fingerprint;

const ISSUE_SCHEMA: SearchMatchSchema<ApmErrorIssue> = {
  get: (issue, field) => issueFields[field]?.(issue),
  text: (i) => [i.errorType, i.message, i.culprit, i.resource].filter(Boolean).join(' '),
  lowercaseFields: new Set(['status', 'issue.status']),
};

export function issueTitle(i: Pick<ApmErrorIssue, 'errorType' | 'message' | 'culprit' | 'resource'>): string {
  const head = [i.errorType, i.message].filter(Boolean).join(': ');
  return head || i.culprit || i.resource || 'Error';
}

/** The literal value of a field that every match must have (a top-level AND term), for pushing into SQL. */
function requiredTerm(node: SearchNode, field: string): string | null {
  const terms = node.type === 'and' ? node.children : [node];
  const values = terms.flatMap((t) => (t.type === 'term' && t.field === field && !t.wildcard ? [t.value] : []));
  return values.length === 1 ? values[0]! : null;
}

export async function apmErrorIssues(ctx: Ctx, q: ErrorIssueQuery): Promise<{ issues: ErrorIssue[]; warnings: string[] }> {
  const parsed = tryParseSearch(q.query);
  if (parsed.error) return { issues: [], warnings: [`Invalid search: ${parsed.error.message}`] };
  const warnings: string[] = [];
  const unknown = [...searchFields(parsed.node)].filter((f) => !(f in issueFields));
  if (unknown.length) warnings.push(`Error issues can't be filtered by ${unknown.join(', ')}; those terms never match`);
  const env = requiredTerm(parsed.node, 'env');
  const res = await listIssues(ctx, {
    from: q.from,
    to: q.to,
    status: 'all',
    service: requiredTerm(parsed.node, 'service'),
    env,
    limit: MONITOR_ISSUE_LIMIT,
  });
  if (res.issues.length >= MONITOR_ISSUE_LIMIT) warnings.push(`Only the ${MONITOR_ISSUE_LIMIT} issues with the most occurrences were checked`);
  // An issue carries the env of its newest occurrence; the SQL env filter already kept only issues with
  // occurrences in the required env, so that is the env they match on.
  const schema: SearchMatchSchema<ApmErrorIssue> = env ? { ...ISSUE_SCHEMA, get: (i, f) => (f === 'env' ? env : ISSUE_SCHEMA.get(i, f)) } : ISSUE_SCHEMA;
  const matches = compileSearchMatcher(parsed.node, schema);
  const issues = res.issues.filter(matches).map(
    (i): ErrorIssue => ({
      id: i.id,
      title: issueTitle(i),
      service: i.service ?? 'unknown',
      env: env ?? i.env,
      firstSeen: i.firstSeen,
      lastSeen: i.lastSeen,
      count: i.countInRange,
      regressedAt: i.regressedAt,
      status: i.status,
    }),
  );
  return { issues, warnings };
}
