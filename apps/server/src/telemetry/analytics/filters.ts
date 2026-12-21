// SQL building blocks shared by every analysis: property filters, event matchers, segments,
// breakdowns and the common time range / filter / segment clause.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { andAll, DAY_MS, likePattern, orAny, query, textArray, tsParam } from './sqlutil';
import type { Breakdown, CommonQuery, EventMatcher, PropFilter, SegmentDefinition } from './types';

/** Event columns addressable as `$name` properties. */
export const EVENT_COLUMNS: Record<string, string> = {
  $browser: 'browser',
  $os: 'os',
  $device: 'device',
  $country: 'country',
  $version: 'version',
  $page: 'page',
  $url: 'url',
  $referrer: 'referrer',
  $type: 'type',
  $event: 'name',
  $session_id: 'session_id',
  $user_id: 'user_id',
  $anonymous_id: 'anonymous_id',
  $group_id: 'group_id',
};

const USER_COLUMNS: Record<string, string> = {
  $user_id: 'user_id',
  $group_id: 'group_id',
};

/** Matches decimal numbers so text properties can be compared numerically without cast errors. */
const NUMERIC_RE = '^\\s*-?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?\\s*$';

const ALIAS_RE = /^[a-z_][a-z0-9_]*$/;

function alias(a: string): SQL {
  if (!ALIAS_RE.test(a)) throw new Error(`invalid alias ${a}`);
  return sql.raw(a);
}

/** The text value of a property: a built-in column or a (possibly dotted) path into `properties`. */
export function propExpr(a: string, key: string, scope: 'event' | 'user' = 'event'): SQL {
  const t = alias(a);
  const column = (scope === 'event' ? EVENT_COLUMNS : USER_COLUMNS)[key];
  if (column) return sql`${t}.${sql.raw(column)}`;
  if (scope === 'user' && key === '$identified') return sql`(${t}.identified)::text`;
  if (key.includes('.')) return sql`coalesce(${t}.properties ->> ${key}, ${t}.properties #>> string_to_array(${key}, '.'))`;
  return sql`${t}.properties ->> ${key}`;
}

/** A numeric property value (null when the value is not a number). */
export function numExpr(x: SQL): SQL {
  return sql`(case when ${x} ~ ${NUMERIC_RE} then (${x})::float8 end)`;
}

function listOf(v: PropFilter['value']): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (v === undefined || v === null) return [];
  return String(v)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function numberOf(f: PropFilter): number {
  const n = typeof f.value === 'number' ? f.value : Number(f.value);
  if (!Number.isFinite(n)) throw badRequest(`Filter "${f.key} ${f.op}" needs a number`);
  return n;
}

function eqSql(x: SQL, v: PropFilter['value']): SQL {
  if (Array.isArray(v)) return sql`${x} = any(${textArray(v.map(String))})`;
  if (typeof v === 'number') return sql`(${x} = ${String(v)} or ${numExpr(x)} = ${v}::float8)`;
  return sql`${x} = ${String(v ?? '')}`;
}

export function opSql(x: SQL, f: PropFilter): SQL {
  switch (f.op) {
    case 'set':
      return sql`${x} is not null`;
    case 'not_set':
      return sql`${x} is null`;
    case 'eq':
      return eqSql(x, f.value);
    case 'neq':
      return sql`not coalesce(${eqSql(x, f.value)}, false)`;
    case 'contains':
      return sql`${x} ilike ${likePattern(String(f.value ?? ''))}`;
    case 'not_contains':
      return sql`coalesce(${x}, '') not ilike ${likePattern(String(f.value ?? ''))}`;
    case 'gt':
      return sql`${numExpr(x)} > ${numberOf(f)}::float8`;
    case 'gte':
      return sql`${numExpr(x)} >= ${numberOf(f)}::float8`;
    case 'lt':
      return sql`${numExpr(x)} < ${numberOf(f)}::float8`;
    case 'lte':
      return sql`${numExpr(x)} <= ${numberOf(f)}::float8`;
    case 'in':
      return sql`${x} = any(${textArray(listOf(f.value))})`;
    case 'not_in':
      return sql`not coalesce(${x} = any(${textArray(listOf(f.value))}), false)`;
    default:
      throw badRequest(`Unknown filter operator ${String((f as { op: unknown }).op)}`);
  }
}

/** Filters on a person row (`analytics_users` alias). */
export function userFilterSql(u: string, f: PropFilter): SQL {
  return opSql(propExpr(u, f.key, 'user'), f);
}

/** Event-scope filters on the event alias; user-scope filters as a person subquery. */
export function eventFiltersSql(a: string, filters: PropFilter[] | undefined): SQL[] {
  const list = filters ?? [];
  const parts = list.filter((f) => (f.scope ?? 'event') === 'event').map((f) => opSql(propExpr(a, f.key, 'event'), f));
  const userFilters = list.filter((f) => f.scope === 'user');
  if (userFilters.length) {
    parts.push(sql`${alias(a)}.person_id in (select fu.person_id from analytics_users fu where ${andAll(userFilters.map((f) => userFilterSql('fu', f)))})`);
  }
  return parts;
}

/** An event name (or `$any`) with its filters. */
export function matcherSql(a: string, m: Pick<EventMatcher, 'event' | 'filters'>): SQL {
  const parts = m.event === '$any' ? [] : [sql`${alias(a)}.name = ${m.event}`];
  parts.push(...eventFiltersSql(a, m.filters));
  return andAll(parts);
}

/** Whether a person row (alias `u`) belongs to the segment, evaluated as of `nowMs`. */
export function segmentPredicate(u: string, def: SegmentDefinition, nowMs: number): SQL {
  const parts = def.conditions.map((c): SQL => {
    if (c.type === 'property') return userFilterSql(u, c.filter);
    const since = nowMs - Math.max(1, c.days) * DAY_MS;
    const count = Math.max(0, Math.trunc(c.count));
    const did = (having: SQL) =>
      sql`select se.person_id from analytics_events se where ${matcherSql('se', c)} and se.ts >= ${tsParam(since)} and se.ts < ${tsParam(nowMs)} group by se.person_id having ${having}`;
    if (c.op === 'lt' || (c.op === 'eq' && count === 0)) {
      const n = c.op === 'lt' ? count : 1;
      if (n <= 0) return sql`false`;
      return sql`${alias(u)}.person_id not in (${did(sql`count(*) >= ${n}`)})`;
    }
    if (c.op === 'eq') return sql`${alias(u)}.person_id in (${did(sql`count(*) = ${count}`)})`;
    return sql`${alias(u)}.person_id in (${did(sql`count(*) >= ${Math.max(1, count)}`)})`;
  });
  if (!parts.length) return sql`true`;
  return def.match === 'any' ? orAny(parts) : andAll(parts);
}

export async function loadSegmentDefinition(ctx: Pick<Ctx, 'db'>, segmentId: string): Promise<SegmentDefinition> {
  const [row] = await query<{ definition: unknown }>(ctx, sql`select definition from analytics_segments where id = ${segmentId}`);
  if (!row) throw notFound('Segment');
  const def = (typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition) as SegmentDefinition;
  return { match: def?.match === 'any' ? 'any' : 'all', conditions: Array.isArray(def?.conditions) ? def.conditions : [] };
}

/** Restricts the event alias to members of a segment. */
export async function segmentFilterSql(ctx: Pick<Ctx, 'db'>, a: string, segmentId: string, nowMs = Date.now()): Promise<SQL> {
  const def = await loadSegmentDefinition(ctx, segmentId);
  return sql`${alias(a)}.person_id in (select su.person_id from analytics_users su where ${segmentPredicate('su', def, nowMs)})`;
}

/** Time range plus the query's global filters and segment, on the event alias. */
export async function commonWhere(ctx: Pick<Ctx, 'db'>, a: string, q: CommonQuery, fromMs: number, toMs: number): Promise<SQL[]> {
  const parts = [sql`${alias(a)}.ts >= ${tsParam(fromMs)}`, sql`${alias(a)}.ts < ${tsParam(toMs)}`, ...eventFiltersSql(a, q.filters)];
  if (q.segmentId) parts.push(await segmentFilterSql(ctx, a, q.segmentId));
  return parts;
}

export interface BreakdownSql {
  expr: SQL;
  join: SQL;
}

/** The breakdown value of an event row; user properties join the person table under `ua`. */
export function breakdownSql(a: string, b: Breakdown | null | undefined, ua = 'bu'): BreakdownSql | null {
  if (!b?.key) return null;
  if (b.scope === 'user') {
    return { expr: sql`coalesce(${propExpr(ua, b.key, 'user')}, '(none)')`, join: sql`left join analytics_users ${alias(ua)} on ${alias(ua)}.person_id = ${alias(a)}.person_id` };
  }
  return { expr: sql`coalesce(${propExpr(a, b.key, 'event')}, '(none)')`, join: sql`` };
}

/** Event names used by matchers (none when one of them matches any event). */
export function namesOf(matchers: Array<Pick<EventMatcher, 'event'>>): string[] | null {
  if (matchers.some((m) => m.event === '$any')) return null;
  return [...new Set(matchers.map((m) => m.event))];
}

export const DEFAULT_RANGE_MS = 30 * DAY_MS;
export const MAX_RANGE_MS = 400 * DAY_MS;

/** Validates a time range; `to` defaults to now and `from` to 30 days earlier. */
export function rangeOf(q: { from?: number; to?: number }, now = Date.now()): { from: number; to: number } {
  const to = Math.min(q.to && Number.isFinite(q.to) ? q.to : now, now + DAY_MS);
  const from = q.from && Number.isFinite(q.from) ? q.from : to - DEFAULT_RANGE_MS;
  if (from >= to) throw badRequest('"from" must be before "to"');
  if (to - from > MAX_RANGE_MS) throw badRequest('The time range is limited to 400 days');
  return { from, to };
}
