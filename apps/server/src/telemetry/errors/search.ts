// Inbox search: the shared search syntax compiled to SQL over et_issues, with issue-specific terms
// (Sentry-like): is:unresolved|resolved|ignored|archived|regressed|new|assigned|unassigned|linked,
// assigned:me|none|team:<name>|<email>, team:<name>, env:, source:, release:, age:-24h, lastSeen:-1h,
// id:ERR-12, count:>100, users:>=10, user.email:<email>, any other field is an event tag.
import { sql, type SQL } from 'drizzle-orm';
import { etIssues } from '../../db/schema';
import { badRequest } from '../../lib/util';
import { escapeLike, globToLike, parseSearch, SearchSyntaxError, type SearchNode } from '../../shared/search';
import { compileSearchSql, type SqlSearchSchema } from '../search/sql';
import { DAY, HOUR, MINUTE } from './util';

export interface IssueSearchEnv {
  /** Signed-in user ("assigned:me"). */
  actorId?: string | null;
  now?: number;
}

const TRUE = sql`true`;
const FALSE = sql`false`;

const SCHEMA: SqlSearchSchema = {
  fields: {
    service: { sql: sql`${etIssues.service}`, type: 'text' },
    status: { sql: sql`${etIssues.status}`, type: 'text', lowercase: true },
    level: { sql: sql`${etIssues.level}`, type: 'text', lowercase: true },
    platform: { sql: sql`${etIssues.platform}`, type: 'text' },
    priority: { sql: sql`${etIssues.priority}`, type: 'text', lowercase: true },
    title: { sql: sql`${etIssues.title}`, type: 'text' },
    message: { sql: sql`${etIssues.message}`, type: 'text' },
    culprit: { sql: sql`${etIssues.culprit}`, type: 'text' },
    type: { sql: sql`${etIssues.errorType}`, type: 'text' },
    'error.type': { sql: sql`${etIssues.errorType}`, type: 'text' },
    errortype: { sql: sql`${etIssues.errorType}`, type: 'text' },
    fingerprint: { sql: sql`${etIssues.fingerprint}`, type: 'text' },
    count: { sql: sql`${etIssues.count}`, type: 'number' },
    events: { sql: sql`${etIssues.count}`, type: 'number' },
    times_seen: { sql: sql`${etIssues.count}`, type: 'number' },
    users: { sql: sql`${etIssues.userCount}`, type: 'number' },
    user_count: { sql: sql`${etIssues.userCount}`, type: 'number' },
    first_seen: { sql: sql`${etIssues.firstSeenAt}`, type: 'timestamp' },
    firstseen: { sql: sql`${etIssues.firstSeenAt}`, type: 'timestamp' },
    last_seen: { sql: sql`${etIssues.lastSeenAt}`, type: 'timestamp' },
    lastseen: { sql: sql`${etIssues.lastSeenAt}`, type: 'timestamp' },
    first_release: { sql: sql`${etIssues.firstRelease}`, type: 'text' },
    firstrelease: { sql: sql`${etIssues.firstRelease}`, type: 'text' },
    last_release: { sql: sql`${etIssues.lastRelease}`, type: 'text' },
    lastrelease: { sql: sql`${etIssues.lastRelease}`, type: 'text' },
  },
  tags: sql`(${etIssues.sample} -> 'tags')`,
  attributes: [sql`(${etIssues.sample} -> 'tags')`],
  text: { columns: [sql`${etIssues.title}`, sql`${etIssues.message}`, sql`${etIssues.culprit}`] },
};

const AGE_FIELDS: Record<string, SQL> = {
  age: sql`${etIssues.firstSeenAt}`,
  first_seen: sql`${etIssues.firstSeenAt}`,
  firstseen: sql`${etIssues.firstSeenAt}`,
  last_seen: sql`${etIssues.lastSeenAt}`,
  lastseen: sql`${etIssues.lastSeenAt}`,
};

const UNITS: Record<string, number> = { m: MINUTE, min: MINUTE, h: HOUR, d: DAY, w: 7 * DAY };

/** "-24h" (within the last 24 hours) or "+7d" (more than 7 days ago). */
export function parseRelative(value: string): { within: boolean; ms: number } | null {
  const m = /^([+-])?(\d+(?:\.\d+)?)(m|min|h|d|w)$/i.exec(value.trim());
  if (!m) return null;
  return { within: m[1] !== '+', ms: Number(m[2]) * UNITS[m[3]!.toLowerCase()]! };
}

/** Parses an inbox query (400 on syntax errors). */
export function parseIssueQuery(q: string | null | undefined): SearchNode {
  try {
    return parseSearch((q ?? '').trim());
  } catch (err) {
    if (err instanceof SearchSyntaxError) throw badRequest(`Invalid search: ${err.message}`);
    throw err;
  }
}

const ts = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;

function jsonArrayHas(col: SQL, value: string, wildcard: boolean): SQL {
  if (!wildcard) return sql`(${col} ? ${value})`;
  return sql`exists (select 1 from jsonb_array_elements_text(${col}) as v(x) where v.x ilike ${globToLike(value)})`;
}

function textIs(col: SQL, value: string, wildcard: boolean): SQL {
  return wildcard ? sql`${col} ilike ${globToLike(value)}` : sql`${col} = ${value}`;
}

const IS: Record<string, (now: number) => SQL> = {
  unresolved: () => sql`${etIssues.status} = 'unresolved'`,
  resolved: () => sql`${etIssues.status} = 'resolved'`,
  ignored: () => sql`${etIssues.status} = 'ignored'`,
  archived: () => sql`${etIssues.status} = 'archived'`,
  regressed: () => sql`(${etIssues.status} = 'unresolved' and ${etIssues.regressedAt} is not null)`,
  new: (now) => sql`${etIssues.firstSeenAt} >= ${ts(now - DAY)}`,
  assigned: () => sql`${etIssues.assignee} is not null`,
  unassigned: () => sql`${etIssues.assignee} is null`,
  linked: () => sql`jsonb_array_length(${etIssues.links}) > 0`,
  unlinked: () => sql`jsonb_array_length(${etIssues.links}) = 0`,
  handled: () => sql`coalesce((${etIssues.sample} ->> 'handled')::boolean, false)`,
  unhandled: () => sql`(${etIssues.sample} ->> 'handled') = 'false'`,
};

export const IS_VALUES = Object.keys(IS);

function assigneeTerm(value: string, wildcard: boolean, env: IssueSearchEnv): SQL {
  const v = value.trim();
  const lower = v.toLowerCase();
  if (lower === 'me') return env.actorId ? sql`${etIssues.assignee} = ${`user:${env.actorId}`}` : FALSE;
  if (lower === 'none' || lower === 'nobody') return sql`${etIssues.assignee} is null`;
  if (/^(team:|#)/i.test(v)) return textIs(sql`${etIssues.assignee}`, `team:${v.replace(/^(team:|#)/i, '')}`, wildcard);
  if (/^user:/i.test(v)) {
    const ref = v.slice(5);
    if (/^[0-9a-f-]{36}$/i.test(ref)) return sql`${etIssues.assignee} = ${`user:${ref.toLowerCase()}`}`;
    return sql`${etIssues.assignee} in (select 'user:' || u.id::text from users u where lower(u.email) = ${ref.toLowerCase()})`;
  }
  if (v.includes('@')) return sql`${etIssues.assignee} in (select 'user:' || u.id::text from users u where lower(u.email) = ${lower})`;
  return sql`(${etIssues.assignee} = ${`team:${v}`} or ${etIssues.assignee} in (select 'user:' || u.id::text from users u where u.name ilike ${wildcard ? globToLike(v) : escapeLike(v)}))`;
}

function specialTerm(field: string, value: string, wildcard: boolean, env: IssueSearchEnv, now: number): SQL | null {
  switch (field) {
    case 'is': {
      const f = IS[value.toLowerCase()];
      return f ? f(now) : FALSE;
    }
    case 'assigned':
    case 'assignee':
    case 'assigned_to':
      return assigneeTerm(value, wildcard, env);
    case 'team':
      return sql`(${textIs(sql`${etIssues.assignee}`, `team:${value}`, wildcard)} or ${etIssues.service} in (select sd.service from service_definitions sd where ${wildcard ? sql`sd.team ilike ${globToLike(value)}` : sql`sd.team = ${value}`}))`;
    case 'env':
    case 'environment':
      return jsonArrayHas(sql`${etIssues.envs}`, value, wildcard);
    case 'source':
      return jsonArrayHas(sql`${etIssues.sources}`, value.toLowerCase(), wildcard);
    case 'release':
    case 'version':
      return sql`exists (select 1 from et_stats s where s.issue_id = ${etIssues.id} and ${textIs(sql`s.release`, value, wildcard)})`;
    case 'id':
    case 'issue':
    case 'shortid':
    case 'short_id': {
      const n = /^(?:err-)?(\d{1,9})$/i.exec(value.trim());
      if (n) return sql`${etIssues.shortId} = ${Number(n[1])}`;
      return /^[0-9a-f-]{36}$/i.test(value) ? sql`${etIssues.id} = ${value.toLowerCase()}` : FALSE;
    }
    case 'user':
    case 'user.id':
    case 'user.email':
    case 'user.username': {
      const kind = field === 'user.email' ? 'email' : field === 'user.username' ? 'name' : field === 'user.id' ? 'id' : null;
      const keys = kind ? [`${kind === 'email' ? `email:${value.toLowerCase()}` : `${kind}:${value}`}`] : [`id:${value}`, `email:${value.toLowerCase()}`, `name:${value}`];
      const byKey = sql`exists (select 1 from et_issue_users iu where iu.issue_id = ${etIssues.id} and iu.user_key in (${sql.join(
        keys.map((k) => sql`${k}`),
        sql`, `,
      )}))`;
      // Users are counted by their strongest identity (id before e-mail), so stored events answer the other fields.
      const props = kind === 'email' ? ['email'] : kind === 'name' ? ['username'] : kind === 'id' ? ['id'] : ['id', 'email', 'username'];
      const byEvent = sql`exists (select 1 from et_events ev where ev.issue_id = ${etIssues.id} and (${sql.join(
        props.map((p) => (p === 'email' ? sql`lower(ev.data -> 'user' ->> 'email') = ${value.toLowerCase()}` : sql`(ev.data -> 'user' ->> ${p}::text) = ${value}`)),
        sql` or `,
      )}))`;
      return sql`(${byKey} or ${byEvent})`;
    }
  }
  if (field in AGE_FIELDS) {
    const rel = parseRelative(value);
    if (rel) return rel.within ? sql`${AGE_FIELDS[field]} >= ${ts(now - rel.ms)}` : sql`${AGE_FIELDS[field]} < ${ts(now - rel.ms)}`;
    if (field === 'age') return FALSE;
  }
  return null;
}

/** Event tag terms ("browser:Chrome*"): issues with a stored event carrying the tag. */
function tagTerm(field: string, value: string, wildcard: boolean): SQL {
  const key = field.replace(/^tags?\./, '').replace(/^@/, '');
  return sql`exists (select 1 from et_events ev where ev.issue_id = ${etIssues.id} and ${wildcard ? sql`(ev.tags ->> ${key}::text) ilike ${globToLike(value)}` : sql`(ev.tags ->> ${key}::text) = ${value}`})`;
}

/** Compiles an inbox query to a SQL condition over et_issues. */
export function issueFilterSql(node: SearchNode, env: IssueSearchEnv = {}): SQL {
  const now = env.now ?? Date.now();
  const build = (n: SearchNode): SQL => {
    switch (n.type) {
      case 'all':
        return TRUE;
      case 'and':
        return sql`(${sql.join(n.children.map(build), sql` and `)})`;
      case 'or':
        return sql`(${sql.join(n.children.map(build), sql` or `)})`;
      case 'not':
        return sql`((${build(n.child)}) is not true)`;
      case 'text': {
        const id = /^err-(\d{1,9})$/i.exec(n.value.trim());
        if (id && !n.wildcard) return sql`(${etIssues.shortId} = ${Number(id[1])} or ${compileSearchSql(n, SCHEMA)})`;
        return compileSearchSql(n, SCHEMA);
      }
      case 'term': {
        const field = n.field.toLowerCase();
        const special = specialTerm(field, n.value, n.wildcard, env, now);
        if (special) return special;
        if (SCHEMA.fields[field]) return compileSearchSql(n, SCHEMA);
        return tagTerm(n.field, n.value, n.wildcard);
      }
      case 'exists': {
        const field = n.field.toLowerCase();
        if (field === 'assigned' || field === 'assignee') return sql`${etIssues.assignee} is not null`;
        return compileSearchSql(n, SCHEMA);
      }
      default:
        return compileSearchSql(n, SCHEMA);
    }
  };
  return build(node);
}

const STATUS_VALUES = new Set(['unresolved', 'resolved', 'ignored', 'archived']);

/** Whether any part of the query filters on the status: is:resolved, status:ignored, -is:archived, also inside OR and NOT. */
export function mentionsStatus(node: SearchNode): boolean {
  switch (node.type) {
    case 'and':
    case 'or':
      return node.children.some(mentionsStatus);
    case 'not':
      return mentionsStatus(node.child);
    case 'term':
      return node.field.toLowerCase() === 'status' || (node.field.toLowerCase() === 'is' && STATUS_VALUES.has(node.value.toLowerCase()));
    case 'compare':
    case 'range':
    case 'exists':
      return node.field.toLowerCase() === 'status';
    default:
      return false;
  }
}
