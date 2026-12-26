// RUM coverage: which real-user views and actions no synthetic test exercises. Browser tests run with
// window.__OPSVORN_SYNTHETICS__ set, so the RUM SDK marks their sessions synthetic and records the test in
// the session context (context.synthetics.testId); every other session is real-user traffic. A route is
// covered when a synthetic session viewed it, and an action when a synthetic session performed it (same
// name) on the same route.
import { inArray, sql, type SQL } from 'drizzle-orm';
import { monitors, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { CoverageAction, CoverageApp, CoverageRoute, CoverageTest, CoverageTestRef, CoverageWindow, SyntheticCoverage } from '../../shared/types';
import { isSyntheticTestType } from '../../shared/types';
import { isoOf, num, rows, strOrNull, tsParam } from '../rum/sqlutil';

type Db = Pick<Ctx, 'db'>;

export const COVERAGE_WINDOW_MS: Record<CoverageWindow, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };
const ROUTE_LIMIT = 300;
const ACTION_LIMIT = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Synthetic sessions without a test id: scheduled runs, which do not know their test yet, and other robots. */
export const UNATTRIBUTED = 'Other synthetic sessions';

const TEST_ID = sql`coalesce(s.context->'synthetics'->>'testId', '')`;

/** A URL without its query string and fragment, which may carry tokens or personal data. */
function bareUrl(raw: unknown): string | null {
  const url = strOrNull(raw);
  if (!url) return null;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

async function apps(ctx: Db): Promise<Array<CoverageApp & { lastMs: number }>> {
  const list = await ctx.db
    .select({ id: rumApps.id, name: rumApps.name, service: rumApps.service, env: rumApps.env, lastEventAt: rumApps.lastEventAt })
    .from(rumApps)
    .orderBy(rumApps.name);
  return list.map((a) => ({ ...a, lastEventAt: a.lastEventAt?.toISOString() ?? null, lastMs: a.lastEventAt?.getTime() ?? 0 }));
}

/** Coverage of one RUM application (the given one, else the one that received events last) over a window. */
export async function rumCoverage(ctx: Db, opts: { appId?: string; window?: CoverageWindow; now?: number } = {}): Promise<SyntheticCoverage> {
  const window = opts.window ?? '7d';
  const all = await apps(ctx);
  const picked = opts.appId ? all.find((a) => a.id === opts.appId) : [...all].sort((a, b) => b.lastMs - a.lastMs)[0];
  const strip = ({ lastMs: _, ...a }: CoverageApp & { lastMs: number }): CoverageApp => a;
  const empty: SyntheticCoverage = {
    apps: all.map(strip),
    app: picked ? strip(picked) : null,
    window,
    summary: { views: 0, coveredViews: 0, routes: 0, coveredRoutes: 0, actions: 0, coveredActions: 0, actionNames: 0, coveredActionNames: 0, syntheticSessions: 0 },
    routes: [],
    actions: [],
    tests: [],
  };
  if (!picked) return empty;

  const since = tsParam((opts.now ?? Date.now()) - COVERAGE_WINDOW_MS[window]);
  const scope = (type: string, synthetic: boolean): SQL =>
    sql`e.app_id = ${picked.id} and e.type = ${type} and ${sql.raw(synthetic ? 'e.synthetic' : 'not e.synthetic')} and e.ts >= ${since}`;
  const q = async <T>(query: SQL) => rows<T>(await ctx.db.execute(query));

  const [viewTotals, actionTotals, realRoutes, routeErrors, synthRoutes, realActions, synthActions, sessions] = await Promise.all([
    q<Record<string, unknown>>(sql`
      with syn as (select distinct e.route from rum_events e where ${scope('view', true)} and e.route is not null)
      select count(*) as views, count(*) filter (where syn.route is not null) as covered_views,
        count(distinct e.route) as routes, count(distinct e.route) filter (where syn.route is not null) as covered_routes
      from rum_events e left join syn on syn.route = e.route
      where ${scope('view', false)} and e.route is not null`),
    q<Record<string, unknown>>(sql`
      with syn as (select distinct coalesce(e.route, '') as route, e.name from rum_events e where ${scope('action', true)} and e.name is not null)
      select count(*) as actions, count(*) filter (where syn.name is not null) as covered,
        count(distinct coalesce(e.route, '') || chr(10) || e.name) as names,
        count(distinct coalesce(e.route, '') || chr(10) || e.name) filter (where syn.name is not null) as covered_names
      from rum_events e left join syn on syn.route = coalesce(e.route, '') and syn.name = e.name
      where ${scope('action', false)} and e.name is not null`),
    q<{ route: string; views: unknown; sessions: unknown; last_ms: unknown; url: unknown }>(sql`
      select e.route, count(*) as views, count(distinct e.session_id) as sessions,
        (extract(epoch from max(e.ts)) * 1000)::float8 as last_ms, min(e.url) as url
      from rum_events e where ${scope('view', false)} and e.route is not null
      group by e.route order by count(*) desc, e.route limit ${sql.raw(String(ROUTE_LIMIT))}`),
    q<{ route: string; n: unknown }>(sql`
      select e.route, count(*) as n from rum_events e where ${scope('error', false)} and e.route is not null group by e.route`),
    q<{ route: string; test_id: string; views: unknown; last_ms: unknown }>(sql`
      select e.route, ${TEST_ID} as test_id, count(*) as views, (extract(epoch from max(e.ts)) * 1000)::float8 as last_ms
      from rum_events e left join rum_sessions s on s.app_id = e.app_id and s.id = e.session_id
      where ${scope('view', true)} and e.route is not null
      group by 1, 2`),
    q<{ route: string | null; name: string; kind: string; n: unknown; sessions: unknown; frustrations: unknown }>(sql`
      select e.route, e.name, coalesce(e.kind, 'custom') as kind, count(*) as n, count(distinct e.session_id) as sessions,
        count(*) filter (where e.frustration is not null) as frustrations
      from rum_events e where ${scope('action', false)} and e.name is not null
      group by 1, 2, 3 order by count(*) desc, e.name limit ${sql.raw(String(ACTION_LIMIT))}`),
    q<{ route: string; name: string; test_id: string; n: unknown; last_ms: unknown }>(sql`
      select coalesce(e.route, '') as route, e.name, ${TEST_ID} as test_id, count(*) as n, (extract(epoch from max(e.ts)) * 1000)::float8 as last_ms
      from rum_events e left join rum_sessions s on s.app_id = e.app_id and s.id = e.session_id
      where ${scope('action', true)} and e.name is not null
      group by 1, 2, 3`),
    q<{ n: unknown }>(sql`select count(*) as n from rum_sessions where app_id = ${picked.id} and synthetic and last_seen_at >= ${since}`),
  ]);

  // The test id comes from the browser, so only ids of existing tests are trusted with a name.
  const ids = [...new Set([...synthRoutes, ...synthActions].map((r) => r.test_id).filter((id) => UUID_RE.test(id)))];
  const known = new Map<string, { name: string; type: string }>();
  if (ids.length) {
    for (const m of await ctx.db.select({ id: monitors.id, name: monitors.name, type: monitors.type }).from(monitors).where(inArray(monitors.id, ids))) {
      known.set(m.id, { name: m.name, type: m.type });
    }
  }
  const refOf = (testId: string): CoverageTestRef => {
    const m = known.get(testId);
    return m ? { id: testId, name: m.name } : { id: null, name: UNATTRIBUTED };
  };

  const tests = new Map<string, CoverageTest & { routeSet: Set<string> }>();
  const testOf = (ref: CoverageTestRef, lastMs: number) => {
    const key = ref.id ?? '';
    let t = tests.get(key);
    if (!t) {
      const type = ref.id ? known.get(ref.id)?.type : null;
      t = { ...ref, type: type && isSyntheticTestType(type) ? type : null, views: 0, actions: 0, routes: 0, lastSeenAt: isoOf(lastMs), routeSet: new Set() };
      tests.set(key, t);
    }
    if (lastMs > Date.parse(t.lastSeenAt)) t.lastSeenAt = isoOf(lastMs);
    return t;
  };
  const addRef = (list: CoverageTestRef[], ref: CoverageTestRef) => {
    if (!list.some((r) => r.id === ref.id)) list.push(ref);
  };

  const byRoute = new Map<string, { views: number; lastMs: number; tests: CoverageTestRef[] }>();
  for (const r of synthRoutes) {
    const ref = refOf(r.test_id);
    const t = testOf(ref, num(r.last_ms));
    t.views += num(r.views);
    t.routeSet.add(r.route);
    const agg = byRoute.get(r.route) ?? { views: 0, lastMs: 0, tests: [] };
    agg.views += num(r.views);
    agg.lastMs = Math.max(agg.lastMs, num(r.last_ms));
    addRef(agg.tests, ref);
    byRoute.set(r.route, agg);
  }
  const actionKey = (route: string | null, name: string) => `${route ?? ''}\n${name}`;
  const byAction = new Map<string, CoverageTestRef[]>();
  for (const r of synthActions) {
    const ref = refOf(r.test_id);
    testOf(ref, num(r.last_ms)).actions += num(r.n);
    const list = byAction.get(actionKey(r.route, r.name)) ?? [];
    addRef(list, ref);
    byAction.set(actionKey(r.route, r.name), list);
  }

  const vt = viewTotals[0] ?? {};
  const at = actionTotals[0] ?? {};
  const totalViews = num(vt.views);
  const errors = new Map(routeErrors.map((r) => [r.route, num(r.n)]));
  const routes: CoverageRoute[] = realRoutes.map((r) => {
    const syn = byRoute.get(r.route);
    return {
      route: r.route,
      url: bareUrl(r.url),
      views: num(r.views),
      sessions: num(r.sessions),
      share: totalViews ? num(r.views) / totalViews : 0,
      errors: errors.get(r.route) ?? 0,
      syntheticViews: syn?.views ?? 0,
      tests: syn?.tests ?? [],
      lastSeenAt: isoOf(r.last_ms),
      lastTestedAt: syn ? isoOf(syn.lastMs) : null,
    };
  });
  const actions: CoverageAction[] = realActions.map((r) => {
    const covering = byAction.get(actionKey(r.route, r.name)) ?? [];
    return {
      route: r.route,
      name: r.name,
      kind: r.kind,
      count: num(r.n),
      sessions: num(r.sessions),
      frustrations: num(r.frustrations),
      covered: covering.length > 0,
      tests: covering,
    };
  });

  return {
    ...empty,
    summary: {
      views: totalViews,
      coveredViews: num(vt.covered_views),
      routes: num(vt.routes),
      coveredRoutes: num(vt.covered_routes),
      actions: num(at.actions),
      coveredActions: num(at.covered),
      actionNames: num(at.names),
      coveredActionNames: num(at.covered_names),
      syntheticSessions: num(sessions[0]?.n),
    },
    routes,
    actions,
    tests: [...tests.values()]
      .map(({ routeSet, ...t }) => ({ ...t, routes: routeSet.size }))
      .sort((a, b) => (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0) || b.views + b.actions - (a.views + a.actions) || a.name.localeCompare(b.name)),
  };
}
