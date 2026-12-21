// The ingest pipeline: resolves identities, stores events (dropping duplicates), and maintains
// persons, groups, sessions, the daily rollup, the event/property catalog and source counters.
// A batch is written with a handful of set-based statements, serialized per process so the
// in-memory identity view stays consistent.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { IdentityResolver, setProps } from './identity';
import type { NormalizedMessage } from './segment';
import { recordSourceUsage } from './sources';
import { jsonParam, query } from './sqlutil';

export interface IngestOptions {
  /** Source the messages came from (null for the native API, imports and the RUM bridge). */
  sourceId: string | null;
  receivedAt?: number;
  /** Store each event as received when it happened: for history that was recorded live, like the demo's. */
  receivedOnTime?: boolean;
}

export interface IngestResult {
  /** Messages processed. */
  accepted: number;
  /** Track / page / screen events stored. */
  stored: number;
  /** Events dropped as already received (same messageId). */
  duplicates: number;
}

const INSERT_CHUNK = 2000;
const DEF_REFRESH_MS = 10 * 60_000;
const MAX_SAMPLES = 10;
const MAX_PROPS_PER_EVENT = 200;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const isEvent = (m: NormalizedMessage) => m.type === 'track' || m.type === 'page' || m.type === 'screen';
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function referringDomain(referrer: string | null): string | null {
  if (!referrer) return null;
  try {
    return new URL(referrer).hostname || null;
  } catch {
    return null;
  }
}

/** Person properties computed from an event: latest device facts and first-touch attribution. */
function eventPersonProps(m: NormalizedMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (m.browser) out.$browser = m.browser;
  if (m.os) out.$os = m.os;
  if (m.device) out.$device = m.device;
  if (m.country) out.$country = m.country;
  if (m.version) out.$version = m.version;
  if (m.type === 'page' || m.type === 'screen') {
    if (m.page) out.$initial_page = m.page;
    out.$initial_referrer = m.referrer ?? '$direct';
    const domain = referringDomain(m.referrer);
    out.$initial_referring_domain = domain ?? '$direct';
  }
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
    const v = m.properties[key];
    if (typeof v === 'string' && v) out[`$initial_${key}`] = v;
  }
  return out;
}

export function propType(v: unknown): string {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'object') return 'object';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)) return 'datetime';
  return 'string';
}

function sampleOf(v: unknown): string | null {
  if (v === null || v === undefined || typeof v === 'object') return null;
  const s = String(v);
  return s.length > 80 ? null : s;
}

/** When each catalog entry was last written by this process, per database. */
const defCaches = new WeakMap<object, Map<string, number>>();

function defCache(ctx: Pick<Ctx, 'db'>): Map<string, number> {
  let c = defCaches.get(ctx.db);
  if (!c) defCaches.set(ctx.db, (c = new Map()));
  return c;
}

export function forgetDefinitions(ctx: Pick<Ctx, 'db'>): void {
  defCache(ctx).clear();
}

interface PropSighting {
  scope: 'event' | 'user' | 'group';
  event: string;
  key: string;
  type: string;
  samples: Set<string>;
  ts: number;
}

class DefCollector {
  readonly events = new Map<string, { first: number; last: number }>();
  readonly props = new Map<string, PropSighting>();
  constructor(private readonly seen: Map<string, number>, private readonly now: number) {}

  private fresh(key: string): boolean {
    const at = this.seen.get(key);
    return at !== undefined && this.now - at < DEF_REFRESH_MS;
  }

  event(name: string, ts: number) {
    if (this.fresh(`e\u0001${name}`)) return;
    const cur = this.events.get(name);
    if (!cur) this.events.set(name, { first: ts, last: ts });
    else {
      cur.first = Math.min(cur.first, ts);
      cur.last = Math.max(cur.last, ts);
    }
  }

  prop(scope: PropSighting['scope'], event: string, props: Record<string, unknown>, ts: number) {
    let n = 0;
    for (const [key, value] of Object.entries(props)) {
      if (++n > MAX_PROPS_PER_EVENT) break;
      if (value === undefined || key.length > 200) continue;
      const id = `${scope}\u0001${event}\u0001${key}`;
      if (this.fresh(`p\u0001${id}`)) continue;
      let s = this.props.get(id);
      if (!s) this.props.set(id, (s = { scope, event, key, type: propType(value), samples: new Set(), ts }));
      if (s.type === 'null') s.type = propType(value);
      s.ts = Math.max(s.ts, ts);
      const sample = sampleOf(value);
      if (sample !== null && s.samples.size < MAX_SAMPLES) s.samples.add(sample);
    }
  }

  async flush(ctx: Pick<Ctx, 'db'>) {
    if (this.events.size) {
      const list = [...this.events].map(([name, v]) => ({ name, first: v.first, last: v.last }));
      await ctx.db.execute(sql`
        insert into analytics_event_defs (name, first_seen, last_seen)
        select x.name, to_timestamp(x.first / 1000.0), to_timestamp(x.last / 1000.0)
        from jsonb_to_recordset(${jsonParam(list)}) as x(name text, first float8, last float8)
        on conflict (name) do update set first_seen = least(analytics_event_defs.first_seen, excluded.first_seen),
          last_seen = greatest(analytics_event_defs.last_seen, excluded.last_seen)`);
      for (const name of this.events.keys()) this.seen.set(`e\u0001${name}`, this.now);
    }
    if (this.props.size) {
      const list = [...this.props.values()].map((p) => ({
        scope: p.scope,
        event: p.event,
        key: p.key,
        type: p.type === 'null' ? 'string' : p.type,
        samples: [...p.samples],
        ts: p.ts,
      }));
      for (const part of chunks(list, 1000)) {
        await ctx.db.execute(sql`
          insert into analytics_prop_defs (scope, event, key, type, samples, last_seen)
          select x.scope, x.event, x.key, x.type, x.samples, to_timestamp(x.ts / 1000.0)
          from jsonb_to_recordset(${jsonParam(part)}) as x(scope text, event text, key text, type text, samples jsonb, ts float8)
          on conflict (scope, event, key) do update set
            last_seen = greatest(analytics_prop_defs.last_seen, excluded.last_seen),
            samples = case when jsonb_array_length(analytics_prop_defs.samples) >= ${MAX_SAMPLES} then analytics_prop_defs.samples
              else (select coalesce(jsonb_agg(v), '[]'::jsonb) from (
                select v from (select v, min(o) as o from (
                  select v, o from jsonb_array_elements(analytics_prop_defs.samples) with ordinality as a(v, o)
                  union all select v, o + 1000 from jsonb_array_elements(excluded.samples) with ordinality as b(v, o)
                ) s group by v) d order by o limit ${MAX_SAMPLES}) l) end`);
      }
      for (const id of this.props.keys()) this.seen.set(`p\u0001${id}`, this.now);
    }
    if (this.seen.size > 50_000) this.seen.clear();
  }
}

interface SessionAgg {
  session_id: string;
  person_id: string;
  started: number;
  ended: number;
  pages: number;
  events: number;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  version: string | null;
}

/** Stores a batch of normalized messages. Duplicate events (same dedup key) are dropped. */
export async function ingestMessages(ctx: Pick<Ctx, 'db' | 'mutex'>, messages: NormalizedMessage[], opts: IngestOptions): Promise<IngestResult> {
  if (!messages.length) return { accepted: 0, stored: 0, duplicates: 0 };
  return ctx.mutex.run('analytics:ingest', () => ingestLocked(ctx, messages, opts));
}

async function ingestLocked(ctx: Pick<Ctx, 'db' | 'mutex'>, messages: NormalizedMessage[], opts: IngestOptions): Promise<IngestResult> {
  const receivedAt = opts.receivedAt ?? Date.now();
  const resolver = new IdentityResolver(ctx);
  await resolver.prefetch(messages);
  const defs = new DefCollector(defCache(ctx), receivedAt);
  const groups = new Map<string, { name: string | null; traits: Record<string, unknown>; first: number; last: number }>();

  const events: Array<{ m: NormalizedMessage; person: string; group: string | null }> = [];
  const keys = new Set<string>();
  let duplicates = 0;
  for (const m of messages) {
    const personId = resolver.resolve(m);
    if (!personId) continue;
    const p = resolver.state(personId, m.ts);
    p.firstSeen = Math.min(p.firstSeen, m.ts);
    p.lastSeen = Math.max(p.lastSeen, m.ts);
    if (m.type === 'identify' && m.traits) {
      setProps(p, m.traits, m.ts);
      defs.prop('user', '', m.traits, m.ts);
    }
    if (m.type === 'group' && m.groupId) {
      p.groupId = m.groupId;
      p.touched = true;
      const traits = m.traits ?? {};
      const g = groups.get(m.groupId);
      const name = typeof traits.name === 'string' ? traits.name : null;
      if (!g) groups.set(m.groupId, { name, traits: { ...traits }, first: m.ts, last: m.ts });
      else {
        Object.assign(g.traits, traits);
        g.name = name ?? g.name;
        g.first = Math.min(g.first, m.ts);
        g.last = Math.max(g.last, m.ts);
      }
      defs.prop('group', '', traits, m.ts);
    }
    if (!isEvent(m) || !m.name) continue;
    if (m.dedupKey) {
      if (keys.has(m.dedupKey)) {
        duplicates++;
        continue;
      }
      keys.add(m.dedupKey);
    }
    setProps(p, eventPersonProps(m), m.ts);
    if (m.context.traits && typeof m.context.traits === 'object') setProps(p, m.context.traits as Record<string, unknown>, m.ts);
    events.push({ m, person: personId, group: m.groupId ?? p.groupId });
    defs.event(m.name, m.ts);
    defs.prop('event', m.name, m.properties, m.ts);
  }

  await resolver.flushIdentities();

  // Events (duplicates of earlier batches are skipped by the dedup index).
  const insertedKeys = new Set<string>();
  const received = opts.receivedOnTime ? sql`to_timestamp(x.ts / 1000.0)` : sql`${new Date(receivedAt).toISOString()}::timestamptz`;
  for (const part of chunks(events, INSERT_CHUNK)) {
    const rowsJson = part.map(({ m, person, group }) => ({
      ts: m.ts,
      type: m.type,
      name: m.name,
      person_id: resolver.find(person),
      anonymous_id: m.anonymousId,
      user_id: m.userId,
      group_id: group,
      session_id: m.sessionId,
      source_id: opts.sourceId,
      message_id: m.messageId,
      dedup_key: m.dedupKey,
      page: m.page,
      url: m.url,
      referrer: m.referrer,
      browser: m.browser,
      os: m.os,
      device: m.device,
      country: m.country,
      version: m.version,
      properties: m.properties,
      context: m.context,
    }));
    const inserted = await query<{ dedup_key: string | null }>(
      ctx,
      sql`insert into analytics_events (ts, received_at, type, name, person_id, anonymous_id, user_id, group_id, session_id, source_id,
            message_id, dedup_key, page, url, referrer, browser, os, device, country, version, properties, context)
          select to_timestamp(x.ts / 1000.0), ${received}, x.type, x.name, x.person_id, x.anonymous_id,
            x.user_id, x.group_id, x.session_id, x.source_id, x.message_id, x.dedup_key, x.page, x.url, x.referrer, x.browser, x.os,
            x.device, x.country, x.version, coalesce(x.properties, '{}'::jsonb), coalesce(x.context, '{}'::jsonb)
          from jsonb_to_recordset(${jsonParam(rowsJson)}) as x(ts float8, type text, name text, person_id text, anonymous_id text,
            user_id text, group_id text, session_id text, source_id uuid, message_id text, dedup_key text, page text, url text,
            referrer text, browser text, os text, device text, country text, version text, properties jsonb, context jsonb)
          on conflict (dedup_key) where dedup_key is not null do nothing
          returning dedup_key`,
    );
    for (const r of inserted) if (r.dedup_key) insertedKeys.add(r.dedup_key);
  }
  const stored = events.filter(({ m }) => !m.dedupKey || insertedKeys.has(m.dedupKey));
  duplicates += events.length - stored.length;

  // Event counts of persons, sessions and the daily rollup count stored events only.
  const sessions = new Map<string, SessionAgg>();
  const daily = new Map<string, { day: string; name: string; count: number }>();
  for (const { m, person } of stored) {
    const finalPerson = resolver.find(person);
    resolver.state(finalPerson).delta++;
    const dk = `${dayOf(m.ts)}\u0001${m.name}`;
    const d = daily.get(dk);
    if (d) d.count++;
    else daily.set(dk, { day: dayOf(m.ts), name: m.name!, count: 1 });
    if (!m.sessionId) continue;
    const s = sessions.get(m.sessionId);
    const page = m.type === 'page' || m.type === 'screen' ? 1 : 0;
    if (!s) {
      sessions.set(m.sessionId, {
        session_id: m.sessionId,
        person_id: finalPerson,
        started: m.ts,
        ended: m.ts,
        pages: page,
        events: 1,
        browser: m.browser,
        os: m.os,
        device: m.device,
        country: m.country,
        version: m.version,
      });
    } else {
      s.person_id = finalPerson;
      s.started = Math.min(s.started, m.ts);
      s.ended = Math.max(s.ended, m.ts);
      s.pages += page;
      s.events++;
      s.browser ??= m.browser;
      s.os ??= m.os;
      s.device ??= m.device;
      s.country ??= m.country;
      s.version ??= m.version;
    }
  }

  await resolver.flushPersons();

  if (groups.size) {
    const list = [...groups].map(([group_id, g]) => ({ group_id, name: g.name, traits: g.traits, first: g.first, last: g.last }));
    await ctx.db.execute(sql`
      insert into analytics_groups (group_id, name, properties, first_seen, last_seen)
      select x.group_id, x.name, coalesce(x.traits, '{}'::jsonb), to_timestamp(x.first / 1000.0), to_timestamp(x.last / 1000.0)
      from jsonb_to_recordset(${jsonParam(list)}) as x(group_id text, name text, traits jsonb, first float8, last float8)
      on conflict (group_id) do update set name = coalesce(excluded.name, analytics_groups.name),
        properties = analytics_groups.properties || excluded.properties,
        first_seen = least(analytics_groups.first_seen, excluded.first_seen),
        last_seen = greatest(analytics_groups.last_seen, excluded.last_seen)`);
  }

  for (const part of chunks([...sessions.values()], INSERT_CHUNK)) {
    await ctx.db.execute(sql`
      insert into analytics_sessions (session_id, person_id, started_at, ended_at, page_count, event_count, browser, os, device, country, version)
      select x.session_id, x.person_id, to_timestamp(x.started / 1000.0), to_timestamp(x.ended / 1000.0), x.pages, x.events,
        x.browser, x.os, x.device, x.country, x.version
      from jsonb_to_recordset(${jsonParam(part)}) as x(session_id text, person_id text, started float8, ended float8, pages int,
        events int, browser text, os text, device text, country text, version text)
      on conflict (session_id) do update set person_id = excluded.person_id,
        started_at = least(analytics_sessions.started_at, excluded.started_at),
        ended_at = greatest(analytics_sessions.ended_at, excluded.ended_at),
        page_count = analytics_sessions.page_count + excluded.page_count,
        event_count = analytics_sessions.event_count + excluded.event_count,
        browser = coalesce(analytics_sessions.browser, excluded.browser), os = coalesce(analytics_sessions.os, excluded.os),
        device = coalesce(analytics_sessions.device, excluded.device), country = coalesce(analytics_sessions.country, excluded.country),
        version = coalesce(excluded.version, analytics_sessions.version), updated_at = now()`);
  }

  if (daily.size) {
    await ctx.db.execute(sql`
      insert into analytics_event_daily (day, name, count)
      select x.day::date, x.name, x.count from jsonb_to_recordset(${jsonParam([...daily.values()])}) as x(day text, name text, count bigint)
      on conflict (day, name) do update set count = analytics_event_daily.count + excluded.count`);
  }

  await defs.flush(ctx);
  if (opts.sourceId) await recordSourceUsage(ctx, opts.sourceId, messages.length - duplicates);
  return { accepted: messages.length, stored: stored.length, duplicates };
}
