// The RUM bridge: turns Real User Monitoring data into product analytics, so a site instrumented
// with the Opsvorn RUM SDK gets pageviews, custom actions, and per-session performance facts (LCP,
// INP, errors, slow API calls) without sending anything twice. The performance facts are what
// "why did they drop?" correlates with funnel drop-off.
//  - RUM views become `$pageview` events and custom actions (`OpsvornRum.addAction`) track events;
//    the analytics session is the RUM session (linking back to its replay-style timeline).
//  - Visitors are anonymous `rum:<session>` ids, merged into the user when the RUM session has one.
//  - Synthetic sessions (Opsvorn browser tests) and excluded RUM apps are skipped.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { getSetting, setSetting } from '../../engine/context';
import { ingestMessages } from './ingest';
import type { NormalizedMessage } from './segment';
import { jsonParam, num, numOrNull, query, strOrNull, tsParam } from './sqlutil';

export const BRIDGE_SETTINGS_KEY = 'analytics.bridge';
const CURSOR_KEY = 'analytics.bridge.cursor';
const BATCH = 5000;
const BUDGET_MS = 5000;
const SLOW_REQUEST_MS = 1000;
const RECENT_SESSION_MS = 2 * 60_000;

export interface BridgeSettings {
  enabled: boolean;
  /** RUM app ids whose data is not bridged. */
  excludeApps: string[];
}

export async function bridgeSettings(ctx: Pick<Ctx, 'db'>): Promise<BridgeSettings> {
  const raw = await getSetting<Partial<BridgeSettings> | null>(ctx.db, BRIDGE_SETTINGS_KEY, null);
  return { enabled: raw?.enabled !== false, excludeApps: Array.isArray(raw?.excludeApps) ? raw.excludeApps.map(String) : [] };
}

export async function saveBridgeSettings(ctx: Pick<Ctx, 'db'>, s: BridgeSettings): Promise<BridgeSettings> {
  const clean = { enabled: s.enabled, excludeApps: [...new Set(s.excludeApps.map(String))].slice(0, 200) };
  await setSetting(ctx.db, BRIDGE_SETTINGS_KEY, clean);
  return clean;
}

interface RumRow {
  id: unknown;
  app_id: string;
  session_id: string;
  view_id: string | null;
  type: string;
  kind: string | null;
  ts: unknown;
  name: string | null;
  url: string | null;
  route: string | null;
  version: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
  attributes: unknown;
  s_user_id: string | null;
  s_user_name: string | null;
  s_user_email: string | null;
  s_synthetic: boolean | null;
}

function pathOf(url: string | null, route: string | null): string | null {
  if (url) {
    try {
      return new URL(url).pathname || '/';
    } catch {
      /* not absolute */
    }
  }
  return route ?? null;
}

const msOf = (v: unknown) => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());

function toMessages(list: RumRow[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const identified = new Set<string>();
  for (const e of list) {
    const isView = e.type === 'view';
    const isAction = e.type === 'action' && e.kind === 'custom' && e.name;
    if (!isView && !isAction) continue;
    const anonymousId = `rum:${e.session_id}`;
    const userId = e.s_user_id || null;
    const ts = msOf(e.ts);
    const base = {
      userId,
      anonymousId,
      previousId: null,
      groupId: null,
      context: { library: { name: 'opsvorn-rum-bridge' }, rum: { appId: e.app_id, sessionId: e.session_id } },
      ts,
      messageId: null,
      sessionId: e.session_id,
      referrer: null,
      browser: e.browser,
      os: e.os,
      device: e.device,
      country: e.country,
      version: e.version,
    };
    if (userId && !identified.has(e.session_id) && (e.s_user_email || e.s_user_name)) {
      identified.add(e.session_id);
      const traits: Record<string, unknown> = {};
      if (e.s_user_email) traits.email = e.s_user_email;
      if (e.s_user_name) traits.name = e.s_user_name;
      out.push({ ...base, type: 'identify', name: null, traits, properties: {}, dedupKey: null, page: null, url: null });
    }
    const attributes = e.attributes && typeof e.attributes === 'object' ? (e.attributes as Record<string, unknown>) : {};
    if (isView) {
      const page = pathOf(e.url, e.route);
      const properties: Record<string, unknown> = { path: page };
      if (e.name) properties.title = e.name;
      if (e.route) properties.route = e.route;
      if (e.url) properties.url = e.url;
      out.push({ ...base, type: 'page', name: '$pageview', traits: null, properties, dedupKey: `rum:${num(e.id)}`, page, url: e.url });
    } else {
      out.push({
        ...base,
        type: 'track',
        name: String(e.name).slice(0, 200),
        traits: null,
        properties: { ...attributes },
        dedupKey: `rum:${num(e.id)}`,
        page: pathOf(e.url, e.route),
        url: e.url,
      });
    }
  }
  return out;
}

/** Recomputes the performance facts of RUM sessions that have an analytics session. */
export async function summarizeRumSessions(ctx: Pick<Ctx, 'db'>, sessions: Array<{ appId: string; sessionId: string }>): Promise<number> {
  if (!sessions.length) return 0;
  const keys = [...new Map(sessions.map((s) => [`${s.appId}\u0001${s.sessionId}`, s])).values()];
  let updated = 0;
  for (let i = 0; i < keys.length; i += 500) {
    const part = keys.slice(i, i + 500).map((k) => ({ app_id: k.appId, session_id: k.sessionId }));
    const stats = await query<Record<string, unknown>>(
      ctx,
      sql`select e.app_id, e.session_id,
            max(e.lcp_ms) filter (where e.type = 'view') as lcp,
            max(e.inp_ms) filter (where e.type = 'view') as inp,
            count(*) filter (where e.type = 'error') as errors,
            mode() within group (order by e.name) filter (where e.type = 'error' and e.name is not null) as top_error
          from rum_events e
          join jsonb_to_recordset(${jsonParam(part)}) as k(app_id uuid, session_id text) on e.app_id = k.app_id and e.session_id = k.session_id
          group by e.app_id, e.session_id`,
    );
    const slow = await query<{ session_id: string; name: string; ms: unknown }>(
      ctx,
      sql`select e.session_id, e.name, max(e.duration_ms) as ms
          from rum_events e
          join jsonb_to_recordset(${jsonParam(part)}) as k(app_id uuid, session_id text) on e.app_id = k.app_id and e.session_id = k.session_id
          where e.type = 'resource' and e.kind in ('fetch', 'xhr') and e.duration_ms >= ${SLOW_REQUEST_MS} and e.name is not null
          group by e.session_id, e.name`,
    );
    const slowBySession = new Map<string, Array<{ name: string; ms: number }>>();
    for (const r of slow) {
      let arr = slowBySession.get(r.session_id);
      if (!arr) slowBySession.set(r.session_id, (arr = []));
      arr.push({ name: r.name, ms: Math.round(num(r.ms)) });
    }
    const rowsJson = stats.map((s) => ({
      session_id: String(s.session_id),
      app_id: String(s.app_id),
      lcp: numOrNull(s.lcp),
      inp: numOrNull(s.inp),
      errors: num(s.errors),
      top_error: strOrNull(s.top_error)?.slice(0, 300) ?? null,
      slow: (slowBySession.get(String(s.session_id)) ?? []).sort((a, b) => b.ms - a.ms).slice(0, 5),
    }));
    if (!rowsJson.length) continue;
    const res = await query<{ session_id: string }>(
      ctx,
      sql`update analytics_sessions a set rum = true, rum_app_id = x.app_id, lcp_ms = x.lcp, inp_ms = x.inp, error_count = x.errors,
            top_error = x.top_error, slow_requests = coalesce(x.slow, '[]'::jsonb), updated_at = now()
          from jsonb_to_recordset(${jsonParam(rowsJson)}) as x(session_id text, app_id uuid, lcp float8, inp float8, errors int, top_error text, slow jsonb)
          where a.session_id = x.session_id
          returning a.session_id`,
    );
    updated += res.length;
  }
  return updated;
}

export interface BridgeResult {
  scanned: number;
  messages: number;
  stored: number;
  sessions: number;
}

/** Bridges RUM events received since the last run (leader-only loop). */
export async function runRumBridge(ctx: Pick<Ctx, 'db' | 'mutex'>, now = Date.now()): Promise<BridgeResult> {
  const result: BridgeResult = { scanned: 0, messages: 0, stored: 0, sessions: 0 };
  const settings = await bridgeSettings(ctx);
  if (!settings.enabled) return result;
  const excluded = new Set(settings.excludeApps);
  let cursor = await getSetting<number | null>(ctx.db, CURSOR_KEY, null);
  if (cursor === null || !Number.isFinite(Number(cursor))) {
    // First run: start with the last hour rather than the whole RUM history.
    const [row] = await query<{ id: unknown }>(
      ctx,
      sql`select coalesce((select min(id) from rum_events where type in ('view', 'action') and ts >= ${tsParam(now - 3_600_000)}),
            (select coalesce(max(id), 0) + 1 from rum_events)) - 1 as id`,
    );
    cursor = num(row?.id);
  }
  const started = Date.now();
  const touched = new Map<string, { appId: string; sessionId: string }>();
  for (;;) {
    const list = await query<RumRow>(
      ctx,
      sql`select e.id, e.app_id, e.session_id, e.view_id, e.type, e.kind, e.ts, e.name, e.url, e.route, e.version, e.browser, e.os,
            e.device, e.country, e.synthetic, e.attributes,
            s.user_id as s_user_id, s.user_name as s_user_name, s.user_email as s_user_email, s.synthetic as s_synthetic
          from rum_events e left join rum_sessions s on s.id = e.session_id and s.app_id = e.app_id
          where e.id > ${Math.trunc(Number(cursor))} order by e.id limit ${BATCH}`,
    );
    if (!list.length) break;
    result.scanned += list.length;
    const usable = list.filter((e) => !e.synthetic && !e.s_synthetic && !excluded.has(String(e.app_id)));
    for (const e of usable) touched.set(`${e.app_id}\u0001${e.session_id}`, { appId: String(e.app_id), sessionId: e.session_id });
    const messages = toMessages(usable);
    if (messages.length) {
      const res = await ingestMessages(ctx, messages, { sourceId: null, receivedAt: now });
      result.messages += messages.length;
      result.stored += res.stored;
    }
    cursor = num(list[list.length - 1]!.id);
    await setSetting(ctx.db, CURSOR_KEY, cursor);
    if (list.length < BATCH || Date.now() - started > BUDGET_MS) break;
  }
  // Views are updated in place with their final metrics, so recently active sessions are refreshed too.
  const recent = await query<{ app_id: string; id: string }>(
    ctx,
    sql`select s.app_id, s.id from rum_sessions s join analytics_sessions a on a.session_id = s.id
        where s.last_seen_at >= ${tsParam(now - RECENT_SESSION_MS)} and not s.synthetic limit 2000`,
  );
  for (const r of recent) {
    if (excluded.has(String(r.app_id))) continue;
    touched.set(`${r.app_id}\u0001${r.id}`, { appId: String(r.app_id), sessionId: r.id });
  }
  result.sessions = await summarizeRumSessions(ctx, [...touched.values()]);
  return result;
}

/** Forgets the bridge position (tests and re-imports). */
export async function resetRumBridge(ctx: Pick<Ctx, 'db'>): Promise<void> {
  await ctx.db.execute(sql`delete from settings where key = ${CURSOR_KEY}`);
}
