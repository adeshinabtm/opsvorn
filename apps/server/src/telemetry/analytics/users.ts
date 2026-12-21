// People: the person list (search, segment filter), profiles with properties, merged identities,
// sessions (with RUM performance), top events, segment membership and the event timeline.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import { loadSegmentDefinition, segmentPredicate } from './filters';
import { displayName } from './funnels';
import { andAll, DAY_MS, isoOf, jsonOf, likePattern, num, numOrNull, query, strOrNull, textArray, tsParam } from './sqlutil';
import type { AnalyticsEventRow, PersonProfile, PersonSummary, SessionSummary } from './types';

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

export function personSummary(r: Record<string, unknown>): PersonSummary {
  const props = jsonOf<Record<string, unknown>>(r.properties, {});
  return {
    personId: String(r.person_id),
    userId: strOrNull(r.user_id),
    name: displayName(props),
    email: str(props.email),
    identified: Boolean(r.identified),
    firstSeen: isoOf(r.first_seen),
    lastSeen: isoOf(r.last_seen),
    eventCount: num(r.event_count),
    country: str(props.$country),
    browser: str(props.$browser),
    plan: str(props.plan),
  };
}

export interface UserListQuery {
  q?: string;
  segmentId?: string | null;
  identified?: boolean;
  limit?: number;
  offset?: number;
  sort?: 'last_seen' | 'first_seen' | 'event_count';
}

export async function listUsers(ctx: Pick<Ctx, 'db'>, opts: UserListQuery, now = Date.now()): Promise<{ total: number; users: PersonSummary[] }> {
  const where: SQL[] = [];
  const text = opts.q?.trim();
  if (text) {
    const like = likePattern(text);
    where.push(sql`(u.person_id ilike ${like} or u.user_id ilike ${like} or u.properties ->> 'email' ilike ${like} or u.properties ->> 'name' ilike ${like})`);
  }
  if (opts.identified !== undefined) where.push(sql`u.identified = ${opts.identified}`);
  if (opts.segmentId) where.push(segmentPredicate('u', await loadSegmentDefinition(ctx, opts.segmentId), now));
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  const order = opts.sort === 'first_seen' ? sql`u.first_seen desc` : opts.sort === 'event_count' ? sql`u.event_count desc` : sql`u.last_seen desc`;
  const [count] = await query<{ n: unknown }>(ctx, sql`select count(*) as n from analytics_users u where ${andAll(where)}`);
  const list = await query<Record<string, unknown>>(
    ctx,
    sql`select u.* from analytics_users u where ${andAll(where)} order by ${order}, u.person_id limit ${limit} offset ${offset}`,
  );
  return { total: num(count?.n), users: list.map(personSummary) };
}

/** A person by person id, user id or distinct id (`u:…` / `a:…`). */
export async function resolvePerson(ctx: Pick<Ctx, 'db'>, ref: string): Promise<string | null> {
  const [direct] = await query<{ person_id: string }>(ctx, sql`select person_id from analytics_users where person_id = ${ref}`);
  if (direct) return direct.person_id;
  const [viaId] = await query<{ person_id: string }>(
    ctx,
    sql`select person_id from analytics_identities where distinct_id = any(${textArray([ref, `u:${ref}`, `a:${ref}`])}) order by distinct_id limit 1`,
  );
  return viaId?.person_id ?? null;
}

export function sessionSummary(r: Record<string, unknown>): SessionSummary {
  const rumAppId = strOrNull(r.rum_app_id);
  return {
    sessionId: String(r.session_id),
    startedAt: isoOf(r.started_at),
    endedAt: isoOf(r.ended_at),
    pageCount: num(r.page_count),
    eventCount: num(r.event_count),
    errorCount: num(r.error_count),
    lcpMs: numOrNull(r.lcp_ms),
    inpMs: numOrNull(r.inp_ms),
    slowRequests: jsonOf<Array<{ name: string; ms: number }>>(r.slow_requests, []),
    topError: strOrNull(r.top_error),
    browser: strOrNull(r.browser),
    country: strOrNull(r.country),
    device: strOrNull(r.device),
    version: strOrNull(r.version),
    rum: r.rum && rumAppId ? { id: String(r.session_id), appId: rumAppId } : null,
  };
}

export async function getProfile(ctx: Pick<Ctx, 'db'>, ref: string, now = Date.now()): Promise<PersonProfile> {
  const personId = await resolvePerson(ctx, ref);
  if (!personId) throw notFound('Person');
  const [row] = await query<Record<string, unknown>>(ctx, sql`select * from analytics_users where person_id = ${personId}`);
  if (!row) throw notFound('Person');
  const ids = await query<{ distinct_id: string }>(ctx, sql`select distinct_id from analytics_identities where person_id = ${personId} order by distinct_id`);
  const groupId = strOrNull(row.group_id);
  let group: PersonProfile['group'] = null;
  if (groupId) {
    const [g] = await query<Record<string, unknown>>(ctx, sql`select group_id, name, properties from analytics_groups where group_id = ${groupId}`);
    group = g ? { groupId, name: strOrNull(g.name), properties: jsonOf(g.properties, {}) } : { groupId, name: null, properties: {} };
  }
  const sessions = await query<Record<string, unknown>>(
    ctx,
    sql`select * from analytics_sessions where person_id = ${personId} order by started_at desc limit 20`,
  );
  const since = now - 90 * DAY_MS;
  const top = await query<{ name: string; n: unknown }>(
    ctx,
    sql`select name, count(*) as n from analytics_events where person_id = ${personId} and ts >= ${tsParam(since)} group by name order by n desc, name limit 10`,
  );
  const activity = await query<{ day: string; n: unknown }>(
    ctx,
    sql`select to_char(date_trunc('day', ts at time zone 'UTC'), 'YYYY-MM-DD') as day, count(*) as n from analytics_events
        where person_id = ${personId} and ts >= ${tsParam(since)} group by 1 order by 1`,
  );
  const segments = await query<{ id: string; name: string; definition: unknown }>(ctx, sql`select id, name, definition from analytics_segments order by name limit 200`);
  const memberOf: Array<{ id: string; name: string }> = [];
  for (const s of segments) {
    const def = await loadSegmentDefinition(ctx, s.id).catch(() => null);
    if (!def) continue;
    const [hit] = await query<{ one: unknown }>(
      ctx,
      sql`select 1 as one from analytics_users u where u.person_id = ${personId} and ${segmentPredicate('u', def, now)}`,
    );
    if (hit) memberOf.push({ id: s.id, name: s.name });
  }
  return {
    ...personSummary(row),
    properties: jsonOf<Record<string, unknown>>(row.properties, {}),
    identities: ids.map((i) => i.distinct_id),
    groupId,
    group,
    sessions: sessions.map(sessionSummary),
    topEvents: top.map((t) => ({ name: t.name, count: num(t.n) })),
    segments: memberOf,
    activity: activity.map((a) => ({ day: a.day, count: num(a.n) })),
  };
}

export function eventRow(r: Record<string, unknown>): AnalyticsEventRow {
  return {
    id: num(r.id),
    ts: isoOf(r.ts),
    type: String(r.type),
    name: String(r.name),
    personId: String(r.person_id),
    userId: strOrNull(r.user_id),
    anonymousId: strOrNull(r.anonymous_id),
    sessionId: strOrNull(r.session_id),
    page: strOrNull(r.page),
    url: strOrNull(r.url),
    browser: strOrNull(r.browser),
    os: strOrNull(r.os),
    device: strOrNull(r.device),
    country: strOrNull(r.country),
    version: strOrNull(r.version),
    source: strOrNull(r.source_name),
    properties: jsonOf<Record<string, unknown>>(r.properties, {}),
  };
}

export async function personEvents(
  ctx: Pick<Ctx, 'db'>,
  ref: string,
  opts: { before?: number; limit?: number; name?: string | null },
): Promise<AnalyticsEventRow[]> {
  const personId = await resolvePerson(ctx, ref);
  if (!personId) throw notFound('Person');
  const where: SQL[] = [sql`e.person_id = ${personId}`];
  if (opts.before) where.push(sql`e.ts < ${tsParam(opts.before)}`);
  if (opts.name) where.push(sql`e.name = ${opts.name}`);
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const list = await query<Record<string, unknown>>(
    ctx,
    sql`select e.*, s.name as source_name from analytics_events e left join analytics_sources s on s.id = e.source_id
        where ${andAll(where)} order by e.ts desc, e.id desc limit ${limit}`,
  );
  return list.map(eventRow);
}

/** Recently received events (the live debugger), newest first, after an id cursor. */
export async function liveEvents(ctx: Pick<Ctx, 'db'>, opts: { after?: number; limit?: number; sourceId?: string | null; name?: string | null }) {
  const where: SQL[] = [];
  if (opts.after) where.push(sql`e.id > ${Math.trunc(opts.after)}`);
  if (opts.sourceId) where.push(sql`e.source_id = ${opts.sourceId}`);
  if (opts.name) where.push(sql`e.name = ${opts.name}`);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const list = await query<Record<string, unknown>>(
    ctx,
    sql`select e.*, s.name as source_name from analytics_events e left join analytics_sources s on s.id = e.source_id
        where ${andAll(where)} order by e.id desc limit ${limit}`,
  );
  return list.map((r) => ({ ...eventRow(r), receivedAt: isoOf(r.received_at) }));
}

export async function listGroups(ctx: Pick<Ctx, 'db'>, opts: { q?: string; limit?: number }) {
  const where: SQL[] = [];
  if (opts.q?.trim()) {
    const like = likePattern(opts.q.trim());
    where.push(sql`(g.group_id ilike ${like} or g.name ilike ${like})`);
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const list = await query<Record<string, unknown>>(
    ctx,
    sql`select g.*, (select count(*) from analytics_users u where u.group_id = g.group_id) as members
        from analytics_groups g where ${andAll(where)} order by g.last_seen desc, g.group_id limit ${limit}`,
  );
  return list.map((g) => ({
    groupId: String(g.group_id),
    name: strOrNull(g.name),
    properties: jsonOf<Record<string, unknown>>(g.properties, {}),
    members: num(g.members),
    firstSeen: isoOf(g.first_seen),
    lastSeen: isoOf(g.last_seen),
  }));
}
