// The event and property catalog: what has been sent, how much of it, with descriptions, verified
// and hidden flags, and sample values for building filters.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import { EVENT_COLUMNS, propExpr } from './filters';
import { andAll, DAY_MS, isoOf, jsonOf, likePattern, num, query, textArray } from './sqlutil';
import type { EventDef, PropDef } from './types';

const CATALOG_DAYS = 30;
const VALUE_SCAN_ROWS = 20_000;

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function eventDef(r: Record<string, unknown>, daily: number[]): EventDef {
  return {
    name: String(r.name),
    description: String(r.description ?? ''),
    verified: Boolean(r.verified),
    hidden: Boolean(r.hidden),
    tags: jsonOf<string[]>(r.tags, []),
    firstSeen: isoOf(r.first_seen),
    lastSeen: isoOf(r.last_seen),
    volume30d: daily.reduce((a, b) => a + b, 0),
    daily,
  };
}

async function dailyVolumes(ctx: Pick<Ctx, 'db'>, now: number, names?: string[]): Promise<Map<string, number[]>> {
  const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - (CATALOG_DAYS - 1) * DAY_MS;
  const index = new Map<string, number>();
  for (let i = 0; i < CATALOG_DAYS; i++) index.set(dayKey(start + i * DAY_MS), i);
  const where: SQL[] = [sql`day >= ${dayKey(start)}`];
  if (names) where.push(sql`name = any(${textArray(names)})`);
  const list = await query<{ day: unknown; name: string; count: unknown }>(
    ctx,
    sql`select to_char(day, 'YYYY-MM-DD') as day, name, count from analytics_event_daily where ${andAll(where)}`,
  );
  const out = new Map<string, number[]>();
  for (const r of list) {
    const i = index.get(String(r.day));
    if (i === undefined) continue;
    let arr = out.get(r.name);
    if (!arr) out.set(r.name, (arr = new Array<number>(CATALOG_DAYS).fill(0)));
    arr[i] = num(r.count);
  }
  return out;
}

export async function listEventDefs(ctx: Pick<Ctx, 'db'>, opts: { q?: string; includeHidden?: boolean }, now = Date.now()): Promise<EventDef[]> {
  const where: SQL[] = [];
  if (!opts.includeHidden) where.push(sql`not hidden`);
  if (opts.q?.trim()) where.push(sql`name ilike ${likePattern(opts.q.trim())}`);
  const list = await query<Record<string, unknown>>(ctx, sql`select * from analytics_event_defs where ${andAll(where)} order by last_seen desc limit 2000`);
  const daily = await dailyVolumes(ctx, now);
  const empty = new Array<number>(CATALOG_DAYS).fill(0);
  return list
    .map((r) => eventDef(r, daily.get(String(r.name)) ?? empty))
    .sort((a, b) => b.volume30d - a.volume30d || a.name.localeCompare(b.name));
}

export interface EventDefPatch {
  description?: string;
  verified?: boolean;
  hidden?: boolean;
  tags?: string[];
}

export async function patchEventDef(ctx: Pick<Ctx, 'db'>, name: string, patch: EventDefPatch, now = Date.now()): Promise<EventDef> {
  const sets: SQL[] = [];
  if (patch.description !== undefined) sets.push(sql`description = ${patch.description.slice(0, 2000)}`);
  if (patch.verified !== undefined) sets.push(sql`verified = ${patch.verified}`);
  if (patch.hidden !== undefined) sets.push(sql`hidden = ${patch.hidden}`);
  if (patch.tags !== undefined) sets.push(sql`tags = ${JSON.stringify([...new Set(patch.tags.map((t) => t.trim()).filter(Boolean))].slice(0, 20))}::jsonb`);
  const [row] = sets.length
    ? await query<Record<string, unknown>>(ctx, sql`update analytics_event_defs set ${sql.join(sets, sql`, `)} where name = ${name} returning *`)
    : await query<Record<string, unknown>>(ctx, sql`select * from analytics_event_defs where name = ${name}`);
  if (!row) throw notFound('Event');
  const daily = await dailyVolumes(ctx, now, [name]);
  return eventDef(row, daily.get(name) ?? new Array<number>(CATALOG_DAYS).fill(0));
}

function propDef(r: Record<string, unknown>): PropDef {
  return {
    scope: (r.scope === 'user' || r.scope === 'group' ? r.scope : 'event') as PropDef['scope'],
    event: String(r.event ?? ''),
    key: String(r.key),
    type: String(r.type ?? 'string'),
    samples: jsonOf<string[]>(r.samples, []),
    description: String(r.description ?? ''),
    hidden: Boolean(r.hidden),
    lastSeen: isoOf(r.last_seen),
  };
}

/** Built-in event columns, offered as `$` properties on every event. */
const BUILTIN_EVENT_PROPS = Object.keys(EVENT_COLUMNS).filter((k) => !['$type', '$event', '$session_id', '$anonymous_id'].includes(k));
const BUILTIN_USER_PROPS = ['$user_id', '$identified', '$browser', '$os', '$device', '$country', '$initial_referring_domain', '$initial_utm_source'];

/**
 * Properties of one scope. For events, `event` narrows to that event's properties; without it every
 * event property key is listed once (with the samples of its most recently seen event).
 */
export async function listPropDefs(
  ctx: Pick<Ctx, 'db'>,
  opts: { scope?: 'event' | 'user' | 'group'; event?: string | null; q?: string; includeHidden?: boolean; builtins?: boolean },
): Promise<PropDef[]> {
  const scope = opts.scope ?? 'event';
  const where: SQL[] = [sql`scope = ${scope}`];
  if (!opts.includeHidden) where.push(sql`not hidden`);
  if (opts.q?.trim()) where.push(sql`key ilike ${likePattern(opts.q.trim())}`);
  let list: Array<Record<string, unknown>>;
  if (scope === 'event' && opts.event) {
    where.push(sql`event = ${opts.event}`);
    list = await query(ctx, sql`select * from analytics_prop_defs where ${andAll(where)} order by key limit 1000`);
  } else if (scope === 'event') {
    list = await query(
      ctx,
      sql`select distinct on (key) scope, '' as event, key, type, samples, description, hidden, last_seen
          from analytics_prop_defs where ${andAll(where)} order by key, (description <> '') desc, last_seen desc limit 2000`,
    );
  } else {
    list = await query(ctx, sql`select * from analytics_prop_defs where ${andAll(where)} order by key limit 1000`);
  }
  const out = list.map(propDef);
  if (opts.builtins !== false && scope !== 'group') {
    const have = new Set(out.map((p) => p.key));
    const builtins = scope === 'event' ? BUILTIN_EVENT_PROPS : BUILTIN_USER_PROPS;
    for (const key of builtins) {
      if (have.has(key) || (opts.q?.trim() && !key.includes(opts.q.trim()))) continue;
      out.push({ scope, event: '', key, type: key === '$identified' ? 'boolean' : 'string', samples: [], description: 'Built in', hidden: false, lastSeen: new Date(0).toISOString() });
    }
  }
  return out;
}

export interface PropDefPatch {
  description?: string;
  hidden?: boolean;
}

/** Updates a property; an event property without an event updates the key on every event. */
export async function patchPropDef(
  ctx: Pick<Ctx, 'db'>,
  id: { scope: 'event' | 'user' | 'group'; event?: string | null; key: string },
  patch: PropDefPatch,
): Promise<PropDef[]> {
  const sets: SQL[] = [];
  if (patch.description !== undefined) sets.push(sql`description = ${patch.description.slice(0, 2000)}`);
  if (patch.hidden !== undefined) sets.push(sql`hidden = ${patch.hidden}`);
  const where: SQL[] = [sql`scope = ${id.scope}`, sql`key = ${id.key}`];
  if (id.scope !== 'event' || id.event) where.push(sql`event = ${id.event ?? ''}`);
  const list = sets.length
    ? await query<Record<string, unknown>>(ctx, sql`update analytics_prop_defs set ${sql.join(sets, sql`, `)} where ${andAll(where)} returning *`)
    : await query<Record<string, unknown>>(ctx, sql`select * from analytics_prop_defs where ${andAll(where)}`);
  if (!list.length) throw notFound('Property');
  return list.map(propDef);
}

/** The most common values of a property among recent events (or people). */
export async function propValues(
  ctx: Pick<Ctx, 'db'>,
  opts: { scope?: 'event' | 'user'; key: string; event?: string | null; q?: string; limit?: number },
  now = Date.now(),
): Promise<Array<{ value: string; count: number }>> {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 200);
  const text = opts.q?.trim();
  if (opts.scope === 'user') {
    const v = propExpr('u', opts.key, 'user');
    const list = await query<{ v: string; n: unknown }>(
      ctx,
      sql`select v, count(*) as n from (select ${v} as v from analytics_users u order by u.last_seen desc limit ${VALUE_SCAN_ROWS}) s
          where v is not null ${text ? sql`and v ilike ${likePattern(text)}` : sql``} group by v order by n desc, v limit ${limit}`,
    );
    return list.map((r) => ({ value: r.v, count: num(r.n) }));
  }
  const where: SQL[] = [sql`e.ts >= ${new Date(now - CATALOG_DAYS * DAY_MS).toISOString()}::timestamptz`];
  if (opts.event && opts.event !== '$any') where.push(sql`e.name = ${opts.event}`);
  const v = propExpr('e', opts.key, 'event');
  const list = await query<{ v: string; n: unknown }>(
    ctx,
    sql`select v, count(*) as n from (select ${v} as v from analytics_events e where ${andAll(where)} order by e.ts desc limit ${VALUE_SCAN_ROWS}) s
        where v is not null ${text ? sql`and v ilike ${likePattern(text)}` : sql``} group by v order by n desc, v limit ${limit}`,
  );
  return list.map((r) => ({ value: r.v, count: num(r.n) }));
}
