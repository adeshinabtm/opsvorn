// Global search and navigation: grouped search over every registered provider, recents, favorites,
// saved views, team preferences, the onboarding checklist and admin analytics. See
// docs/search-and-navigation.md.
import { and, desc, eq, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, requireRole, type AuthUser } from '../auth';
import { alerts, escalationPolicies, escalationSteps, schedules, services, users } from '../db/schema';
import { loadSystemSettings } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import { PREFIX_TYPES, providerCatalog, refreshSearchIndex, runSearch, searchIndexStatus, type SearchUser } from '../search';
import { recordClick, searchAnalytics } from '../search/analytics';
import { ONBOARDING_STEP_IDS, dismissOnboarding, onboardingState, skipOnboardingStep } from '../search/onboarding';
import { onCallSummary, shiftsFor } from '../search/oncall';
import { customTeamSource } from '../search/registry';
import {
  addFavorite,
  clearRecents,
  createView,
  deleteRecent,
  deleteView,
  getPrefs,
  getView,
  listFavorites,
  listRecents,
  listViews,
  removeFavorite,
  renameFavorite,
  reorderFavorites,
  recordRecent,
  updatePrefs,
  updateView,
  zAppUrl,
  zEntry,
  zViewInput,
  zViewPatch,
} from '../search/store';
import { hasPlatformTeams, normalizeHandle, teamSource } from '../search/teams';
import { publicUser } from './auth';
import { audit, parse, pid, zId, type Routes } from './helpers';

const PREFIX_LABELS: Record<string, string> = {
  '>': 'Commands',
  '@': 'People and teams',
  '#': 'Services',
  '!': 'Incidents and alerts',
  '?': 'Help',
};

const zSearchQuery = z.object({
  q: z.string().max(500).default(''),
  types: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().min(0).max(1000).optional(),
  explain: z.enum(['1', 'true', '0', 'false']).optional(),
  origin: z.enum(['palette', 'page', 'api', 'opensearch']).optional(),
});

const searchUser = (u: AuthUser): SearchUser => ({ id: u.id, role: u.role, email: u.email, name: u.name });

/** Whether team membership comes from the organization (platform teams or a custom source). */
async function teamsManaged(ctx: Parameters<Routes>[1]['ctx']): Promise<boolean> {
  return customTeamSource() !== null || (await hasPlatformTeams(ctx));
}

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const searchRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  // --------------------------------------------------------------------------------- search

  app.get('/search', viewer, async (req) => {
    const q = parse(zSearchQuery, req.query);
    return runSearch(ctx, {
      q: q.q,
      user: searchUser(req.user!),
      types: q.types
        ?.split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      limit: q.limit,
      offset: q.offset,
      explain: q.explain === '1' || q.explain === 'true',
      origin: q.origin,
    });
  });

  app.get('/search/providers', viewer, async (req) => ({
    providers: providerCatalog(req.user!),
    prefixes: Object.entries(PREFIX_TYPES).map(([prefix, types]) => ({ prefix, label: PREFIX_LABELS[prefix] ?? prefix, types })),
    index: hasRole(req.user, 'admin') ? searchIndexStatus(ctx) : undefined,
  }));

  app.post('/search/reindex', admin, async (req) => {
    const report = await refreshSearchIndex(ctx, { full: true });
    await audit(ctx, req, 'reindex', 'search', null, { docs: report.docs, took: report.took });
    return { report, status: searchIndexStatus(ctx) };
  });

  app.get('/search/analytics', admin, async (req) => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(30).default(7) }), req.query);
    return searchAnalytics(ctx, days);
  });

  // -------------------------------------------------------------------------------- recents

  app.get('/search/recent', viewer, async (req) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(20) }), req.query);
    return { recents: await listRecents(ctx, req.user!.id, limit) };
  });

  /** Records a visit. With `q` (the search that led here) it also counts as a click-through. */
  app.post('/search/recent', viewer, async (req) => {
    const body = parse(zEntry.extend({ q: z.string().max(500).optional() }), req.body);
    const recent = await recordRecent(ctx, req.user!.id, body);
    if (body.q?.trim()) await recordClick(ctx, req.user!.id, body.q.trim(), body.type);
    return { recent };
  });

  app.delete('/search/recent', viewer, async (req) => ({ deleted: await clearRecents(ctx, req.user!.id) }));

  app.delete('/search/recent/:id', viewer, async (req) => {
    if (!(await deleteRecent(ctx, req.user!.id, pid(req)))) throw notFound('Recent page');
    return { deleted: 1 };
  });

  // ------------------------------------------------------------------------------ favorites

  app.get('/search/favorites', viewer, async (req) => ({ favorites: await listFavorites(ctx, req.user!.id) }));

  app.post('/search/favorites', viewer, async (req, reply) => {
    const res = await addFavorite(ctx, req.user!.id, parse(zEntry, req.body));
    reply.code(res.created ? 201 : 200);
    return res;
  });

  app.put('/search/favorites/order', viewer, async (req) => {
    const { ids } = parse(z.object({ ids: z.array(zId).max(200) }), req.body);
    return { favorites: await reorderFavorites(ctx, req.user!.id, ids) };
  });

  app.patch('/search/favorites/:id', viewer, async (req) => {
    const { title } = parse(z.object({ title: z.string().trim().min(1).max(200) }), req.body);
    return { favorite: await renameFavorite(ctx, req.user!.id, pid(req), title) };
  });

  app.delete('/search/favorites/:id', viewer, async (req) => {
    const deleted = await removeFavorite(ctx, req.user!.id, { id: pid(req) });
    if (!deleted) throw notFound('Favorite');
    return { deleted };
  });

  /** Un-stars a page by URL (the star button does not need to know the favorite's id). */
  app.delete('/search/favorites', viewer, async (req) => {
    const { url } = parse(z.object({ url: zAppUrl }), req.query);
    return { deleted: await removeFavorite(ctx, req.user!.id, { url }) };
  });

  // ---------------------------------------------------------------------------- saved views

  app.get('/search/views', viewer, async (req) => {
    const { page } = parse(z.object({ page: z.string().max(40).optional() }), req.query);
    return { views: await listViews(ctx, searchUser(req.user!), page) };
  });

  app.post('/search/views', viewer, async (req, reply) => {
    const view = await createView(ctx, searchUser(req.user!), parse(zViewInput, req.body));
    if (view.visibility !== 'private') await audit(ctx, req, 'create', 'saved_view', view.id, { name: view.name, visibility: view.visibility, teams: view.teams });
    reply.code(201);
    return { view };
  });

  app.get('/search/views/:id', viewer, async (req) => ({ view: await getView(ctx, searchUser(req.user!), pid(req)) }));

  app.patch('/search/views/:id', viewer, async (req) => {
    const id = pid(req);
    const user = searchUser(req.user!);
    const patch = parse(zViewPatch, req.body);
    const before = await getView(ctx, user, id);
    const view = await updateView(ctx, user, id, patch);
    if (before.visibility !== 'private' || view.visibility !== 'private') {
      await audit(ctx, req, 'update', 'saved_view', id, { fields: Object.keys(patch), visibility: view.visibility, teams: view.teams });
    }
    return { view };
  });

  app.delete('/search/views/:id', viewer, async (req) => {
    const id = pid(req);
    const view = await deleteView(ctx, searchUser(req.user!), id);
    if (view.visibility !== 'private') await audit(ctx, req, 'delete', 'saved_view', id, { name: view.name, owner: view.ownerId });
    return { deleted: 1 };
  });

  // --------------------------------------------------------------------------- preferences

  app.get('/search/prefs', viewer, async (req) => {
    const uid = req.user!.id;
    const managed = await teamsManaged(ctx);
    const teams = managed ? await teamSource().teamsOf(ctx, uid) : (await getPrefs(ctx, uid)).teams;
    return { teams, teamsManaged: managed };
  });

  app.put('/search/prefs', viewer, async (req) => {
    const body = parse(z.object({ teams: z.array(z.string().max(80)).max(20) }), req.body);
    if (await teamsManaged(ctx)) throw badRequest('Team membership is managed by your organization');
    const teams: string[] = [];
    for (const raw of body.teams) {
      const h = normalizeHandle(raw);
      if (!h) throw badRequest(`Invalid team "${raw}"`);
      if (!teams.includes(h)) teams.push(h);
    }
    const prefs = await updatePrefs(ctx, req.user!.id, { teams });
    return { teams: prefs.teams, teamsManaged: false };
  });

  app.get('/search/teams', viewer, async () => ({ teams: await teamSource().listTeams(ctx), managed: await teamsManaged(ctx) }));

  // ---------------------------------------------------------------------------- onboarding

  app.get('/search/onboarding', viewer, async (req) => onboardingState(ctx, req.user!.id));
  app.post('/search/onboarding/dismiss', viewer, async (req) => dismissOnboarding(ctx, req.user!.id, true));
  app.delete('/search/onboarding/dismiss', viewer, async (req) => dismissOnboarding(ctx, req.user!.id, false));
  app.post('/search/onboarding/skip', viewer, async (req) => {
    const body = parse(z.object({ step: z.enum(ONBOARDING_STEP_IDS as [string, ...string[]]), skip: z.boolean().default(true) }), req.body);
    return skipOnboardingStep(ctx, req.user!.id, body.step, body.skip);
  });

  // ------------------------------------------------------------------- palette data sources

  /** Open alerts that paged the current user (the "Acknowledge my alerts" command). */
  app.get('/search/my-alerts', viewer, async (req) => {
    const uid = req.user!.id;
    const list = await ctx.db
      .select({
        id: alerts.id,
        summary: alerts.summary,
        severity: alerts.severity,
        status: alerts.status,
        serviceId: alerts.serviceId,
        service: services.name,
        createdAt: alerts.createdAt,
      })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .where(and(ne(alerts.status, 'resolved'), sql`exists (select 1 from notifications n where n.alert_id = ${alerts.id} and n.user_id = ${uid})`))
      .orderBy(desc(alerts.createdAt))
      .limit(200);
    return { alerts: list, triggered: list.filter((a) => a.status === 'triggered').map((a) => a.id) };
  });

  /** A person: profile, teams, on-call now and next, upcoming shifts, schedules and escalation policies. */
  app.get('/search/people/:id', viewer, async (req) => {
    const id = pid(req);
    const [u] = await ctx.db.select().from(users).where(eq(users.id, id));
    if (!u) throw notFound('User');
    const now = new Date();
    const [teams, shifts, scheduleRows, steps, handled] = await Promise.all([
      teamSource()
        .teamsOf(ctx, id)
        .catch(() => [] as string[]),
      shiftsFor(ctx, id, now, new Date(now.getTime() + 14 * 86_400_000)),
      ctx.db.select({ id: schedules.id, name: schedules.name, timezone: schedules.timezone, layers: schedules.layers }).from(schedules).limit(500),
      ctx.db
        .select({ policyId: escalationSteps.policyId, position: escalationSteps.position, targets: escalationSteps.targets, policy: escalationPolicies.name })
        .from(escalationSteps)
        .innerJoin(escalationPolicies, eq(escalationPolicies.id, escalationSteps.policyId))
        .limit(5000),
      ctx.db
        .select({ id: alerts.id, summary: alerts.summary, status: alerts.status, severity: alerts.severity, service: services.name, updatedAt: alerts.updatedAt })
        .from(alerts)
        .innerJoin(services, eq(services.id, alerts.serviceId))
        .where(or(eq(alerts.acknowledgedBy, id), eq(alerts.resolvedBy, id)))
        .orderBy(desc(alerts.updatedAt))
        .limit(10),
    ]);
    const memberOf = scheduleRows.filter((s) => JSON.stringify(s.layers ?? []).includes(id)).map((s) => ({ id: s.id, name: s.name, timezone: s.timezone }));
    for (const sh of shifts) {
      if (!memberOf.some((s) => s.id === sh.scheduleId)) memberOf.push({ id: sh.scheduleId, name: sh.schedule, timezone: 'UTC' });
    }
    const scheduleIds = new Set(memberOf.map((s) => s.id));
    const policies = new Map<string, { id: string; name: string; steps: number[]; via: string[] }>();
    for (const st of steps) {
      for (const t of st.targets ?? []) {
        const direct = t.type === 'user' && t.id === id;
        if (!direct && !(t.type === 'schedule' && scheduleIds.has(t.id))) continue;
        let p = policies.get(st.policyId);
        if (!p) policies.set(st.policyId, (p = { id: st.policyId, name: st.policy, steps: [], via: [] }));
        if (!p.steps.includes(st.position + 1)) p.steps.push(st.position + 1);
        const via = direct ? 'direct' : (memberOf.find((s) => s.id === t.id)?.name ?? 'schedule');
        if (!p.via.includes(via)) p.via.push(via);
      }
    }
    const onCall = onCallSummary(shifts, now);
    return {
      user: publicUser(u),
      teams,
      onCall: { now: onCall.now, next: onCall.next },
      shifts: shifts.slice(0, 50),
      schedules: memberOf.sort((a, b) => a.name.localeCompare(b.name)),
      policies: [...policies.values()].map((p) => ({ ...p, steps: p.steps.sort((a, b) => a - b) })).sort((a, b) => a.name.localeCompare(b.name)),
      recentAlerts: handled,
    };
  });
};

const xmlEscape = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

/** Root-level routes: the OpenSearch description, so browsers can add Vigil as a search engine. */
export const searchRootRoutes: Routes = (app, { ctx }) => {
  app.get('/opensearch.xml', async (_req, reply) => {
    const settings = await loadSystemSettings(ctx.db).catch(() => null);
    const org = settings?.general.orgName?.trim();
    const shortName = (org ? `Opsvorn ${org}` : 'Opsvorn').slice(0, 16);
    const base = ctx.config.baseUrl;
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/" xmlns:moz="http://www.mozilla.org/2006/browser/search/">',
      `  <ShortName>${xmlEscape(shortName)}</ShortName>`,
      `  <Description>${xmlEscape(`Search monitors, services, incidents, people and more in Opsvorn${org ? ` (${org})` : ''}`)}</Description>`,
      '  <InputEncoding>UTF-8</InputEncoding>',
      `  <Image height="32" width="32" type="image/svg+xml">${xmlEscape(`${base}/favicon.svg`)}</Image>`,
      `  <Url type="text/html" method="get" template="${xmlEscape(`${base}/search?q={searchTerms}&src=opensearch`)}"/>`,
      `  <moz:SearchForm>${xmlEscape(`${base}/search`)}</moz:SearchForm>`,
      '</OpenSearchDescription>',
      '',
    ].join('\n');
    reply.type('application/opensearchdescription+xml; charset=utf-8').header('cache-control', 'public, max-age=3600');
    return xml;
  });
};
