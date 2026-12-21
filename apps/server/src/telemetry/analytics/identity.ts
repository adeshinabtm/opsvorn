// Identity resolution. Every distinct id (`u:<userId>`, `a:<anonymousId>`) maps to one person:
//  - an anonymous visitor becomes a person the first time it is seen;
//  - a message carrying both ids (identify after login, or any call made while logged in) merges
//    the anonymous person into the user's person, unless that device already belongs to another
//    known user (a shared computer), in which case the two stay apart;
//  - alias(previousId, userId) merges unconditionally.
// Merging rewrites the merged person's events, sessions and ids to the surviving person and
// combines their properties (the most recent value of each wins, the earliest for `$initial_*`).
// Batches are resolved in memory under a process-wide lock and written with a few set-based
// statements; see docs/product-analytics.md for the multi-instance caveats.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import type { NormalizedMessage } from './segment';
import { jsonOf, jsonParam, num, query, textArray } from './sqlutil';

export const userDistinct = (id: string) => `u:${id}`;
export const anonDistinct = (id: string) => `a:${id}`;

export interface PersonState {
  personId: string;
  userId: string | null;
  identified: boolean;
  firstSeen: number;
  lastSeen: number;
  properties: Record<string, unknown>;
  propTimes: Record<string, number>;
  groupId: string | null;
  /** Row exists in analytics_users. */
  exists: boolean;
  touched: boolean;
  /** Events added by this batch. */
  delta: number;
}

const MAX_CACHE = 200_000;

/** distinct id -> person id, per database. */
const caches = new WeakMap<object, Map<string, string>>();

function cacheFor(ctx: Pick<Ctx, 'db'>): Map<string, string> {
  let c = caches.get(ctx.db);
  if (!c) caches.set(ctx.db, (c = new Map()));
  return c;
}

function remember(cache: Map<string, string>, distinct: string, person: string) {
  if (cache.size >= MAX_CACHE) {
    // Drop the oldest tenth (Map iteration follows insertion order).
    let n = Math.ceil(MAX_CACHE / 10);
    for (const key of cache.keys()) {
      if (n-- <= 0) break;
      cache.delete(key);
    }
  }
  cache.delete(distinct);
  cache.set(distinct, person);
}

export function forgetIdentities(ctx: Pick<Ctx, 'db'>): void {
  cacheFor(ctx).clear();
}

const firstTouch = (key: string) => key.startsWith('$initial_');

/** Sets properties observed at `ts`: newer values win (older ones for `$initial_*` keys). */
export function setProps(p: PersonState, props: Record<string, unknown>, ts: number): void {
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || key.length > 255) continue;
    const at = p.propTimes[key];
    const wins = at === undefined || (firstTouch(key) ? ts < at : ts >= at);
    if (!wins || (at === ts && p.properties[key] === value)) continue;
    p.properties[key] = value;
    p.propTimes[key] = ts;
    p.touched = true;
  }
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export class IdentityResolver {
  private readonly ids = new Map<string, string>();
  private readonly persons = new Map<string, PersonState>();
  private readonly merged = new Map<string, string>();
  /** Persons with a row that were merged away (their rows must be rewritten). */
  private readonly mergedRows: string[] = [];
  private readonly newIds = new Map<string, string>();

  constructor(private readonly ctx: Pick<Ctx, 'db'>) {}

  /** Loads the identities and persons a batch refers to. */
  async prefetch(messages: NormalizedMessage[]): Promise<void> {
    const distinct = new Set<string>();
    for (const m of messages) {
      if (m.userId) distinct.add(userDistinct(m.userId));
      if (m.anonymousId) distinct.add(anonDistinct(m.anonymousId));
      if (m.previousId) {
        distinct.add(userDistinct(m.previousId));
        distinct.add(anonDistinct(m.previousId));
      }
    }
    const cache = cacheFor(this.ctx);
    const missing: string[] = [];
    for (const d of distinct) {
      const p = cache.get(d);
      if (p) this.ids.set(d, p);
      else missing.push(d);
    }
    await this.loadIds(missing);
    const unknown = await this.loadPersons([...new Set(this.ids.values())]);
    if (unknown.length) {
      // Cached ids pointing to persons that no longer exist (merged elsewhere): ask the database.
      const stale = [...this.ids].filter(([, p]) => unknown.includes(p)).map(([d]) => d);
      for (const d of stale) {
        this.ids.delete(d);
        cache.delete(d);
      }
      await this.loadIds(stale);
      await this.loadPersons([...new Set(stale.map((d) => this.ids.get(d)).filter((p): p is string => Boolean(p)))].filter((p) => !this.persons.has(p)));
    }
  }

  private async loadIds(list: string[]) {
    const cache = cacheFor(this.ctx);
    for (const part of chunks(list, 2000)) {
      const found = await query<{ distinct_id: string; person_id: string }>(
        this.ctx,
        sql`select distinct_id, person_id from analytics_identities where distinct_id = any(${textArray(part)})`,
      );
      for (const r of found) {
        this.ids.set(r.distinct_id, r.person_id);
        remember(cache, r.distinct_id, r.person_id);
      }
    }
  }

  /** Loads person rows; returns the ids that have no row. */
  private async loadPersons(list: string[]): Promise<string[]> {
    const seen = new Set<string>();
    for (const part of chunks(list, 2000)) {
      const found = await query<Record<string, unknown>>(
        this.ctx,
        sql`select person_id, user_id, identified, (extract(epoch from first_seen) * 1000)::float8 as first_seen,
                   (extract(epoch from last_seen) * 1000)::float8 as last_seen, properties, prop_times, group_id
            from analytics_users where person_id = any(${textArray(part)})`,
      );
      for (const r of found) {
        const id = String(r.person_id);
        seen.add(id);
        this.persons.set(id, {
          personId: id,
          userId: r.user_id === null ? null : String(r.user_id),
          identified: Boolean(r.identified),
          firstSeen: num(r.first_seen),
          lastSeen: num(r.last_seen),
          properties: jsonOf<Record<string, unknown>>(r.properties, {}),
          propTimes: jsonOf<Record<string, number>>(r.prop_times, {}),
          groupId: r.group_id === null ? null : String(r.group_id),
          exists: true,
          touched: false,
          delta: 0,
        });
      }
    }
    return list.filter((id) => !seen.has(id));
  }

  /** The surviving person of a (possibly merged) person id. */
  find(personId: string): string {
    let p = personId;
    while (this.merged.has(p)) p = this.merged.get(p)!;
    return p;
  }

  state(personId: string, ts = Date.now()): PersonState {
    const id = this.find(personId);
    let p = this.persons.get(id);
    if (!p) {
      p = { personId: id, userId: null, identified: false, firstSeen: ts, lastSeen: ts, properties: {}, propTimes: {}, groupId: null, exists: false, touched: true, delta: 0 };
      this.persons.set(id, p);
    }
    return p;
  }

  private lookup(distinct: string): string | null {
    const p = this.ids.get(distinct);
    return p ? this.find(p) : null;
  }

  private map(distinct: string, personId: string) {
    this.ids.set(distinct, personId);
    this.newIds.set(distinct, personId);
  }

  private create(distinct: string, ts: number, userId: string | null): string {
    // A fresh person takes the distinct id as its id (unless that id is taken by a merged person).
    let id = distinct;
    for (let i = 2; this.persons.has(id) || this.merged.has(id); i++) id = `${distinct}#${i}`;
    const p = this.state(id, ts);
    if (userId) {
      p.userId = userId;
      p.identified = true;
    }
    this.map(distinct, id);
    return id;
  }

  /** Merges `from` into `into` (both surviving ids). */
  merge(from: string, into: string): void {
    if (from === into) return;
    const f = this.state(from);
    const t = this.state(into);
    for (const [key, value] of Object.entries(f.properties)) {
      const at = f.propTimes[key] ?? 0;
      const cur = t.propTimes[key];
      if (cur === undefined || (firstTouch(key) ? at < cur : at > cur)) {
        t.properties[key] = value;
        t.propTimes[key] = at;
      }
    }
    t.firstSeen = Math.min(t.firstSeen, f.firstSeen);
    t.lastSeen = Math.max(t.lastSeen, f.lastSeen);
    t.delta += f.delta;
    t.groupId = t.groupId ?? f.groupId;
    if (!t.userId && f.userId) {
      t.userId = f.userId;
      t.identified = true;
    }
    t.touched = true;
    this.merged.set(from, into);
    this.persons.delete(from);
    if (f.exists) this.mergedRows.push(from);
  }

  /** Resolves the person of a message, merging and creating persons as needed. */
  resolve(m: NormalizedMessage): string | null {
    if (m.type === 'alias' && m.previousId && m.userId) return this.alias(m.previousId, m.userId, m.ts);
    const u = m.userId ? userDistinct(m.userId) : null;
    const a = m.anonymousId ? anonDistinct(m.anonymousId) : null;
    const pu = u ? this.lookup(u) : null;
    const pa = a ? this.lookup(a) : null;
    if (u && a) {
      if (pu && pa) {
        if (pu !== pa && !this.state(pa).identified) this.merge(pa, pu);
        return pu;
      }
      if (pu) {
        this.map(a, pu);
        return pu;
      }
      if (pa) {
        const anon = this.state(pa, m.ts);
        if (anon.identified && anon.userId !== m.userId) return this.create(u, m.ts, m.userId);
        anon.userId = m.userId;
        anon.identified = true;
        anon.touched = true;
        this.map(u, pa);
        return pa;
      }
      const id = this.create(u, m.ts, m.userId);
      this.map(a, id);
      return id;
    }
    if (u) return pu ?? this.create(u, m.ts, m.userId);
    if (a) return pa ?? this.create(a, m.ts, null);
    return null;
  }

  private alias(previousId: string, userId: string, ts: number): string {
    const u = userDistinct(userId);
    const target = this.lookup(u) ?? this.create(u, ts, userId);
    const prev = this.lookup(userDistinct(previousId)) ?? this.lookup(anonDistinct(previousId));
    if (prev && prev !== target) this.merge(prev, target);
    if (!prev) this.map(anonDistinct(previousId), target);
    return this.find(target);
  }

  /** Persons touched by the batch (surviving ids only). */
  touched(): PersonState[] {
    return [...this.persons.values()].filter((p) => p.touched || p.delta > 0);
  }

  /** Writes merges and new identities. Call before inserting the batch's events. */
  async flushIdentities(): Promise<void> {
    const cache = cacheFor(this.ctx);
    if (this.mergedRows.length) {
      const pairs = this.mergedRows.map((src) => ({ src, target: this.find(src) }));
      const map = jsonParam(pairs);
      const m = sql`(select * from jsonb_to_recordset(${map}) as x(src text, target text))`;
      await this.ctx.db.execute(sql`update analytics_events e set person_id = m.target from ${m} m where e.person_id = m.src`);
      await this.ctx.db.execute(sql`update analytics_sessions s set person_id = m.target from ${m} m where s.person_id = m.src`);
      const remapped = await query<{ distinct_id: string; person_id: string }>(
        this.ctx,
        sql`update analytics_identities i set person_id = m.target from ${m} m where i.person_id = m.src returning i.distinct_id, i.person_id`,
      );
      for (const r of remapped) remember(cache, r.distinct_id, r.person_id);
      const removed = await query<{ person_id: string; event_count: unknown }>(
        this.ctx,
        sql`delete from analytics_users where person_id = any(${textArray(this.mergedRows)}) returning person_id, event_count`,
      );
      // The surviving person takes over the merged person's event count.
      for (const r of removed) this.state(r.person_id).delta += num(r.event_count);
      this.mergedRows.length = 0;
    }
    if (this.newIds.size) {
      const list = [...this.newIds].map(([distinct, person]) => ({ d: distinct, p: this.find(person) }));
      for (const part of chunks(list, 2000)) {
        await this.ctx.db.execute(sql`
          insert into analytics_identities (distinct_id, person_id)
          select x.d, x.p from jsonb_to_recordset(${jsonParam(part)}) as x(d text, p text)
          on conflict (distinct_id) do update set person_id = excluded.person_id`);
      }
      for (const { d, p } of list) remember(cache, d, p);
      this.newIds.clear();
    }
    // Cached ids of merged persons now point to the survivor.
    for (const [d, p] of this.ids) if (this.merged.has(p)) remember(cache, d, this.find(p));
  }

  /** Upserts touched persons: event counts are added and the batch's view of the properties wins. */
  async flushPersons(): Promise<number> {
    const list = this.touched().map((p) => ({
      person_id: p.personId,
      user_id: p.userId,
      identified: p.identified,
      first_seen: p.firstSeen,
      last_seen: p.lastSeen,
      properties: p.properties,
      prop_times: p.propTimes,
      group_id: p.groupId,
      delta: p.delta,
    }));
    for (const part of chunks(list, 1000)) {
      await this.ctx.db.execute(sql`
        insert into analytics_users (person_id, user_id, identified, first_seen, last_seen, properties, prop_times, group_id, event_count)
        select x.person_id, x.user_id, x.identified, to_timestamp(x.first_seen / 1000.0), to_timestamp(x.last_seen / 1000.0),
               x.properties, x.prop_times, x.group_id, x.delta
        from jsonb_to_recordset(${jsonParam(part)}) as x(person_id text, user_id text, identified boolean, first_seen float8,
             last_seen float8, properties jsonb, prop_times jsonb, group_id text, delta bigint)
        on conflict (person_id) do update set
          user_id = coalesce(excluded.user_id, analytics_users.user_id),
          identified = analytics_users.identified or excluded.identified,
          first_seen = least(analytics_users.first_seen, excluded.first_seen),
          last_seen = greatest(analytics_users.last_seen, excluded.last_seen),
          properties = analytics_users.properties || excluded.properties,
          prop_times = analytics_users.prop_times || excluded.prop_times,
          group_id = coalesce(excluded.group_id, analytics_users.group_id),
          event_count = analytics_users.event_count + excluded.event_count`);
    }
    for (const p of this.touched()) {
      p.exists = true;
      p.touched = false;
      p.delta = 0;
    }
    return list.length;
  }
}
