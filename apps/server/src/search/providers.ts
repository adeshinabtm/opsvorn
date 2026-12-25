// Base search providers: one per entity type. Each loads index documents (with `since` for
// incremental refreshes) and answers direct queries with ILIKE over the same rows. Other areas add
// their own providers with registerSearchProvider (see docs/search-and-navigation.md).
import { and, desc, eq, gt, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  alerts,
  apmServices,
  channels,
  dashboards,
  errorIssues,
  escalationPolicies,
  hosts,
  incidents,
  integrationKeys,
  logSavedViews,
  monitors,
  rumApps,
  schedules,
  searchSavedViews,
  searchUserPrefs,
  serviceDefinitions,
  services,
  slos,
  statusPages,
  users,
} from '../db/schema';
import type { Ctx } from '../engine/context';
import { visibilityCond } from '../engine/incidents';
import { serviceLabel } from '../shared/apm';
import { incidentKey, SEVERITY_META, type IncidentSeverity } from '../shared/incidents';
import type { Role } from '../shared/types';
import { aclAllows, isAdmin } from './acl';
import { query, tableExists, toDate } from './db';
import { registerSearchProvider } from './registry';
import { hasPlatformTeams, ownersFromTags, teamSource } from './teams';
import { escapeLike, prepareQuery, prepareText, scoreText } from './text';
import type { BadgeTone, IndexDoc, SearchBadge, SearchHit, SearchProvider, SearchUser } from './types';

// ------------------------------------------------------------------------------------------ helpers

interface LoadOpts {
  /** Only rows changed after this instant (incremental refresh). */
  since?: Date;
  /** Only rows matching every word somewhere (direct query). */
  words?: string[];
  limit: number;
}

export interface TableProviderSpec<R> extends Omit<SearchProvider, 'search' | 'documents'> {
  load(ctx: Ctx, opts: LoadOpts): Promise<R[]>;
  toDocs(ctx: Ctx, rows: R[]): Promise<IndexDoc[]> | IndexDoc[];
}

const iso = (v: IndexDoc['updatedAt']): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function docToHit(type: string, d: IndexDoc, score: number): SearchHit {
  return {
    id: d.id,
    type,
    title: d.title,
    subtitle: d.subtitle,
    url: d.url,
    score,
    updatedAt: iso(d.updatedAt),
    badges: d.badges,
    icon: d.icon,
    owners: d.owners,
    boost: d.boost,
  };
}

/** Rows whose columns contain every word (case-insensitive). */
export function textWhere(words: string[] | undefined, cols: (SQL | unknown)[]): SQL | undefined {
  if (!words?.length) return undefined;
  return and(...words.map((w) => or(...cols.map((c) => sql`${c} ilike ${`%${escapeLike(w)}%`}`))));
}

const sinceCond = (col: unknown, since: Date | undefined): SQL | undefined =>
  since ? sql`${col} > ${since.toISOString()}::timestamptz` : undefined;

/**
 * Builds a provider from a row loader and a row → document mapper. Direct queries load rows matching
 * the words, then apply the same permission checks and scoring as the index.
 */
export function tableProvider<R>(spec: TableProviderSpec<R>): SearchProvider {
  const { load, toDocs, ...meta } = spec;
  return {
    ...meta,
    async documents(ctx, { since, limit }) {
      const rows = await load(ctx, { since: spec.incremental === false ? undefined : since, limit: limit + 1 });
      const docs = await toDocs(ctx, rows.slice(0, limit));
      return { docs, complete: rows.length <= limit };
    },
    async search(ctx, q, opts) {
      const pq = prepareQuery(q);
      if (!pq) return [];
      const rows = await load(ctx, { words: pq.words, limit: Math.max(60, opts.limit * 4) });
      const docs = (await toDocs(ctx, rows)).filter((d) => aclAllows(d, opts.user, opts.teams));
      const restricted = docs.filter((d) => d.restricted).map((d) => d.id);
      let allowed: Set<string> | null = null;
      if (restricted.length && !isAdmin(opts.user)) {
        allowed = spec.visible ? await spec.visible(ctx, opts.user, restricted) : new Set();
      }
      const hits: SearchHit[] = [];
      for (const d of docs) {
        if (d.restricted && allowed && !allowed.has(d.id)) continue;
        const score = scoreText(prepareText(d.title, d.subtitle, d.keywords), pq);
        if (score > 0) hits.push(docToHit(spec.type, d, score));
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit);
    },
  };
}

/**
 * Change token from a table's row count, so a deleted row triggers a full reload at the next refresh
 * instead of waiting for the periodic sweep (incremental loads only see changed rows).
 */
export const countToken =
  (table: string) =>
  async (ctx: Ctx): Promise<string> => {
    if (!(await tableExists(ctx, table))) return 'absent';
    const [row] = await query<{ n: number }>(ctx, sql`select count(*)::int as n from ${sql.identifier(table)}`);
    return String(row?.n ?? 0);
  };

const badge = (label: string, tone: BadgeTone = 'neutral'): SearchBadge => ({ label, tone });
const clip = (s: string | null | undefined, n = 160) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const joinParts = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');

async function serviceNames(ctx: Ctx, ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return new Map();
  const rows = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, uniq));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ------------------------------------------------------------------------------------------ monitors

const MONITOR_TYPE_LABELS: Record<string, string> = {
  http: 'HTTP',
  tcp: 'TCP',
  dns: 'DNS',
  ping: 'Ping',
  tls: 'TLS certificate',
  heartbeat: 'Heartbeat',
  api: 'API test',
  browser: 'Browser test',
  metric: 'Metric',
  log: 'Log',
  apm: 'APM',
  error_tracking: 'Error tracking',
  composite: 'Composite',
};

export const monitorTypeLabel = (t: string) =>
  MONITOR_TYPE_LABELS[t] ?? t.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const MONITOR_STATUS: Record<string, [string, BadgeTone]> = {
  up: ['Up', 'ok'],
  down: ['Down', 'error'],
  degraded: ['Degraded', 'warn'],
  paused: ['Paused', 'neutral'],
  maintenance: ['Maintenance', 'info'],
  pending: ['Pending', 'neutral'],
};

export const monitorTarget = (config: Record<string, unknown> | null | undefined): string => {
  const c = config ?? {};
  for (const k of ['url', 'hostname', 'host']) {
    const v = c[k];
    if (typeof v === 'string' && v) return v;
  }
  return '';
};

const monitorProvider = tableProvider({
  type: 'monitor',
  changeToken: countToken('monitors'),
  label: 'Monitors',
  icon: 'activity',
  weight: 1.05,
  description: 'Uptime, synthetic and telemetry monitors',
  async load(ctx, o) {
    const target = sql`coalesce(${monitors.config}->>'url', ${monitors.config}->>'hostname', ${monitors.config}->>'host', '')`;
    return ctx.db
      .select({
        id: monitors.id,
        name: monitors.name,
        description: monitors.description,
        type: monitors.type,
        enabled: monitors.enabled,
        config: monitors.config,
        tags: monitors.tags,
        status: monitors.status,
        serviceId: monitors.serviceId,
        statusChangedAt: monitors.statusChangedAt,
        updatedAt: monitors.updatedAt,
      })
      .from(monitors)
      .where(
        and(
          sinceCond(sql`greatest(${monitors.updatedAt}, ${monitors.statusChangedAt})`, o.since),
          textWhere(o.words, [monitors.name, monitors.description, monitors.type, sql`${monitors.tags}::text`, target]),
        ),
      )
      .orderBy(desc(monitors.updatedAt))
      .limit(o.limit);
  },
  async toDocs(ctx, rows) {
    const names = await serviceNames(
      ctx,
      rows.map((r) => r.serviceId ?? ''),
    );
    return rows.map((m) => {
      const target = monitorTarget(m.config);
      const status = m.enabled ? (m.status ?? 'pending') : 'paused';
      const [label, tone] = MONITOR_STATUS[status] ?? [status, 'neutral' as BadgeTone];
      const service = m.serviceId ? names.get(m.serviceId) : undefined;
      const changed = m.statusChangedAt > m.updatedAt ? m.statusChangedAt : m.updatedAt;
      return {
        id: m.id,
        title: m.name,
        subtitle: joinParts(monitorTypeLabel(m.type), target, service),
        url: `/monitors/${m.id}`,
        keywords: [...m.tags, m.type, clip(m.description, 200)],
        updatedAt: changed,
        badges: [badge(label, tone)],
        owners: ownersFromTags(m.tags),
        boost: status === 'down' ? 0.05 : status === 'degraded' ? 0.03 : 0,
      };
    });
  },
});

// ------------------------------------------------------------------------------------------ services

const serviceProvider = tableProvider({
  type: 'service',
  label: 'Services',
  icon: 'layers',
  weight: 1.1,
  incremental: false,
  fullEvery: 30,
  description: 'On-call services that alerts and incidents belong to',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: services.id,
        name: services.name,
        description: services.description,
        maintenanceUntil: services.maintenanceUntil,
        createdAt: services.createdAt,
        policy: escalationPolicies.name,
        open: sql<number>`(select count(*)::int from ${alerts} a where a.service_id = ${services.id} and a.status <> 'resolved')`,
      })
      .from(services)
      .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
      .where(textWhere(o.words, [services.name, services.description]))
      .orderBy(services.name)
      .limit(o.limit);
  },
  async toDocs(ctx, rows) {
    const ids = rows.map((r) => r.id);
    const defs = ids.length
      ? await ctx.db
          .select({ id: serviceDefinitions.oncallServiceId, service: serviceDefinitions.service, team: serviceDefinitions.team, tags: serviceDefinitions.tags })
          .from(serviceDefinitions)
          .where(inArray(serviceDefinitions.oncallServiceId, ids))
      : [];
    const byService = new Map<string, typeof defs>();
    for (const d of defs) if (d.id) byService.set(d.id, [...(byService.get(d.id) ?? []), d]);
    const now = Date.now();
    return rows.map((s) => {
      const ds = byService.get(s.id) ?? [];
      const open = Number(s.open) || 0;
      const badges: SearchBadge[] = [];
      if (open) badges.push(badge(`${open} open alert${open === 1 ? '' : 's'}`, 'error'));
      if (s.maintenanceUntil && s.maintenanceUntil.getTime() > now) badges.push(badge('Maintenance', 'info'));
      const owners = new Set<string>();
      for (const d of ds) {
        for (const o of ownersFromTags(d.tags)) owners.add(o);
        for (const o of d.team ? ownersFromTags([`team:${d.team}`]) : []) owners.add(o);
      }
      return {
        id: s.id,
        title: s.name,
        subtitle: joinParts(clip(s.description, 90) || 'Service', s.policy ? `Policy: ${s.policy}` : null),
        url: `/services/${s.id}`,
        keywords: [...ds.map((d) => d.service), ...ds.flatMap((d) => d.tags ?? []), s.policy ?? ''],
        updatedAt: s.createdAt,
        badges,
        owners: [...owners],
        boost: open ? 0.03 : 0,
      };
    });
  },
});

// ------------------------------------------------------------------------------- escalation policies

const policyProvider = tableProvider({
  type: 'policy',
  label: 'Escalation policies',
  icon: 'route',
  weight: 0.9,
  incremental: false,
  fullEvery: 60,
  description: 'Who gets paged, in which order',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: escalationPolicies.id,
        name: escalationPolicies.name,
        description: escalationPolicies.description,
        createdAt: escalationPolicies.createdAt,
        serviceNames: sql<string>`coalesce((select string_agg(s.name, ', ' order by s.name) from ${services} s where s.escalation_policy_id = ${escalationPolicies.id}), '')`,
      })
      .from(escalationPolicies)
      .where(textWhere(o.words, [escalationPolicies.name, escalationPolicies.description]))
      .orderBy(escalationPolicies.name)
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((p) => ({
      id: p.id,
      title: p.name,
      subtitle: joinParts(clip(p.description, 80) || 'Escalation policy', p.serviceNames ? `Used by ${clip(p.serviceNames, 60)}` : 'Not used by any service'),
      url: `/escalation-policies/${p.id}`,
      keywords: p.serviceNames ? p.serviceNames.split(', ') : [],
      updatedAt: p.createdAt,
    }));
  },
});

// ------------------------------------------------------------------------------------------ schedules

const scheduleProvider = tableProvider({
  type: 'schedule',
  changeToken: countToken('schedules'),
  label: 'Schedules',
  icon: 'calendar-clock',
  weight: 0.95,
  fullEvery: 120,
  description: 'On-call rotations',
  async load(ctx, o) {
    return ctx.db
      .select({ id: schedules.id, name: schedules.name, description: schedules.description, timezone: schedules.timezone, layers: schedules.layers, updatedAt: schedules.updatedAt })
      .from(schedules)
      .where(and(sinceCond(schedules.updatedAt, o.since), textWhere(o.words, [schedules.name, schedules.description])))
      .orderBy(desc(schedules.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((s) => {
      const layers = (s.layers ?? []) as { name?: string }[];
      return {
        id: s.id,
        title: s.name,
        subtitle: joinParts(clip(s.description, 80) || 'Schedule', s.timezone, `${layers.length} layer${layers.length === 1 ? '' : 's'}`),
        url: `/schedules/${s.id}`,
        keywords: layers.map((l) => l.name ?? '').filter(Boolean),
        updatedAt: s.updatedAt,
      };
    });
  },
});

// ------------------------------------------------------------------------------------- users & teams

async function userTeams(ctx: Ctx, ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!ids.length) return map;
  const add = (id: string, h: string) => map.set(id, [...new Set([...(map.get(id) ?? []), h])]);
  const prefs = await ctx.db.select({ id: searchUserPrefs.userId, teams: searchUserPrefs.teams }).from(searchUserPrefs).where(inArray(searchUserPrefs.userId, ids));
  for (const p of prefs) for (const t of p.teams ?? []) add(p.id, t);
  if (await hasPlatformTeams(ctx)) {
    const rows = await query<{ user_id: string; handle: string }>(ctx, sql`select m.user_id, t.handle from team_members m join teams t on t.id = m.team_id`);
    const wanted = new Set(ids);
    for (const r of rows) if (wanted.has(r.user_id)) add(r.user_id, r.handle);
  }
  return map;
}

const ROLE_TONE: Record<string, BadgeTone> = { owner: 'info', admin: 'info', responder: 'neutral', viewer: 'neutral' };

const userProvider = tableProvider({
  type: 'user',
  label: 'People',
  icon: 'user',
  weight: 1,
  incremental: false,
  fullEvery: 60,
  description: 'Teammates, their contact details and on-call shifts',
  async load(ctx, o) {
    return ctx.db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role, createdAt: users.createdAt })
      .from(users)
      .where(textWhere(o.words, [users.name, users.email]))
      .orderBy(users.name)
      .limit(o.limit);
  },
  async toDocs(ctx, rows) {
    const teams = await userTeams(
      ctx,
      rows.map((r) => r.id),
    );
    return rows.map((u) => {
      const ts = teams.get(u.id) ?? [];
      return {
        id: u.id,
        title: u.name,
        subtitle: joinParts(u.email, ts.length ? ts.map((t) => `@${t}`).join(' ') : null),
        url: `/search/people/${u.id}`,
        keywords: [u.email, u.email.split('@')[0] ?? '', u.role, ...ts],
        updatedAt: u.createdAt,
        badges: [badge(u.role.charAt(0).toUpperCase() + u.role.slice(1), ROLE_TONE[u.role] ?? 'neutral')],
        owners: ts,
      };
    });
  },
});

const teamProvider: SearchProvider = {
  type: 'team',
  label: 'Teams',
  icon: 'users',
  weight: 0.95,
  incremental: false,
  fullEvery: 60,
  description: 'Teams and everything they own',
  async documents(ctx) {
    const teams = await teamSource().listTeams(ctx);
    return {
      docs: teams.map((t) => ({
        id: t.handle,
        title: t.name,
        subtitle: joinParts(`@${t.handle}`, t.members !== undefined ? `${t.members} member${t.members === 1 ? '' : 's'}` : null),
        url: t.url ?? `/search?team=${encodeURIComponent(t.handle)}`,
        keywords: [t.handle],
        owners: [t.handle],
      })),
      complete: true,
    };
  },
  async search(ctx, q, opts) {
    const pq = prepareQuery(q);
    if (!pq) return [];
    const { docs } = await teamProvider.documents!(ctx, { limit: 500 });
    return docs
      .map((d) => docToHit('team', d, scoreText(prepareText(d.title, d.subtitle, d.keywords), pq)))
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.limit);
  },
};

// ---------------------------------------------------------------------------------- incidents/alerts

export const STATE_BADGE: Record<string, [string, BadgeTone]> = {
  active: ['Active', 'error'],
  stable: ['Stable', 'warn'],
  resolved: ['Resolved', 'ok'],
};

const sevLabel = (s: string) => SEVERITY_META[s as IncidentSeverity]?.label ?? s;

export async function visibleIncidentIds(ctx: Ctx, user: SearchUser, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await ctx.db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(inArray(incidents.id, ids), visibilityCond({ id: user.id, role: user.role })));
  return new Set(rows.map((r) => r.id));
}

const incidentProvider = tableProvider({
  type: 'incident',
  changeToken: countToken('incidents'),
  label: 'Incidents',
  icon: 'flame',
  weight: 1,
  description: 'Declared incidents (private ones only for the people involved)',
  visible: visibleIncidentIds,
  async load(ctx, o) {
    const numberMatch = o.words?.length === 1 && /^\d+$/.test(o.words[0]!) ? sql`${incidents.number}::text = ${o.words[0]}` : undefined;
    const text = textWhere(o.words, [incidents.title, incidents.summary, sql`${incidents.tags}::text`]);
    return ctx.db
      .select({
        id: incidents.id,
        number: incidents.number,
        title: incidents.title,
        severity: incidents.severity,
        state: incidents.state,
        status: incidents.status,
        private: incidents.private,
        serviceIds: incidents.serviceIds,
        tags: incidents.tags,
        summary: incidents.summary,
        updatedAt: incidents.updatedAt,
      })
      .from(incidents)
      .where(and(sinceCond(incidents.updatedAt, o.since), numberMatch && text ? or(numberMatch, text) : (numberMatch ?? text)))
      .orderBy(desc(incidents.updatedAt))
      .limit(o.limit);
  },
  async toDocs(ctx, rows) {
    const names = await serviceNames(
      ctx,
      rows.flatMap((r) => r.serviceIds ?? []),
    );
    return rows.map((i) => {
      const state = i.state ?? (i.status === 'resolved' ? 'resolved' : 'active');
      const [label, tone] = STATE_BADGE[state] ?? [state, 'neutral' as BadgeTone];
      const svc = (i.serviceIds ?? []).map((id) => names.get(id)).filter((n): n is string => Boolean(n));
      const key = incidentKey(i.number);
      const badges = [badge(label, tone)];
      if (i.severity && i.severity !== 'unknown') badges.unshift(badge(sevLabel(i.severity), i.severity === 'SEV-1' || i.severity === 'SEV-2' ? 'error' : 'warn'));
      if (i.private) badges.push(badge('Private', 'neutral'));
      return {
        id: i.id,
        title: i.title,
        subtitle: joinParts(key, svc.join(', ')),
        url: `/incidents/${key}`,
        keywords: [key, String(i.number), ...svc, ...(i.tags ?? []), clip(i.summary, 200)],
        updatedAt: i.updatedAt,
        badges,
        owners: ownersFromTags(i.tags),
        boost: state === 'active' ? 0.08 : state === 'stable' ? 0.04 : 0,
        // Always re-checked at query time, so an incident made private is hidden before the next refresh.
        restricted: true,
      };
    });
  },
});

const ALERT_STATUS: Record<string, [string, BadgeTone]> = {
  triggered: ['Triggered', 'error'],
  acknowledged: ['Acknowledged', 'warn'],
  resolved: ['Resolved', 'ok'],
};

const alertProvider = tableProvider({
  type: 'alert',
  label: 'Alerts',
  icon: 'bell',
  weight: 0.85,
  maxDocs: 3000,
  description: 'Open alerts and those from the last two weeks',
  async load(ctx, o) {
    const recent = o.words ? undefined : or(ne(alerts.status, 'resolved'), gt(alerts.updatedAt, new Date(Date.now() - 14 * 86_400_000)));
    const idMatch = o.words?.length === 1 && /^\d{1,9}$/.test(o.words[0]!) ? eq(alerts.id, Number(o.words[0])) : undefined;
    const text = textWhere(o.words, [alerts.summary, alerts.dedupKey, alerts.source]);
    return ctx.db
      .select({
        id: alerts.id,
        summary: alerts.summary,
        severity: alerts.severity,
        status: alerts.status,
        source: alerts.source,
        dedupKey: alerts.dedupKey,
        serviceId: alerts.serviceId,
        service: services.name,
        updatedAt: alerts.updatedAt,
      })
      .from(alerts)
      .leftJoin(services, eq(services.id, alerts.serviceId))
      .where(and(recent, sinceCond(alerts.updatedAt, o.since), idMatch && text ? or(idMatch, text) : (idMatch ?? text)))
      .orderBy(desc(alerts.id))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((a) => {
      const [label, tone] = ALERT_STATUS[a.status] ?? [a.status, 'neutral' as BadgeTone];
      return {
        id: String(a.id),
        title: a.summary,
        subtitle: joinParts(`Alert #${a.id}`, a.service, a.severity),
        url: `/alerts/${a.id}`,
        keywords: [`#${a.id}`, String(a.id), a.source, a.service ?? ''],
        updatedAt: a.updatedAt,
        badges: [badge(label, tone)],
        boost: a.status === 'triggered' ? 0.06 : a.status === 'acknowledged' ? 0.03 : -0.02,
      };
    });
  },
});

// ------------------------------------------------------------------- dashboards, status pages, SLOs

const dashboardProvider = tableProvider({
  type: 'dashboard',
  changeToken: countToken('dashboards'),
  label: 'Dashboards',
  icon: 'layout-dashboard',
  weight: 1,
  description: 'Dashboards',
  async load(ctx, o) {
    return ctx.db
      .select({ id: dashboards.id, title: dashboards.title, description: dashboards.description, tags: dashboards.tags, updatedAt: dashboards.updatedAt })
      .from(dashboards)
      .where(and(sinceCond(dashboards.updatedAt, o.since), textWhere(o.words, [dashboards.title, dashboards.description, sql`${dashboards.tags}::text`])))
      .orderBy(desc(dashboards.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((d) => ({
      id: d.id,
      title: d.title,
      subtitle: clip(d.description, 100) || 'Dashboard',
      url: `/dashboards/${d.id}`,
      keywords: d.tags ?? [],
      updatedAt: d.updatedAt,
      owners: ownersFromTags(d.tags),
    }));
  },
});

const statusPageProvider = tableProvider({
  type: 'status_page',
  changeToken: countToken('status_pages'),
  label: 'Status pages',
  icon: 'globe',
  weight: 0.9,
  description: 'Public status pages',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: statusPages.id,
        slug: statusPages.slug,
        title: statusPages.title,
        description: statusPages.description,
        published: statusPages.published,
        components: statusPages.components,
        updatedAt: statusPages.updatedAt,
      })
      .from(statusPages)
      .where(and(sinceCond(statusPages.updatedAt, o.since), textWhere(o.words, [statusPages.title, statusPages.slug, statusPages.description])))
      .orderBy(desc(statusPages.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((p) => ({
      id: p.id,
      title: p.title,
      subtitle: joinParts(`/status/${p.slug}`, clip(p.description, 80)),
      url: `/status-pages/${p.id}`,
      keywords: [p.slug, ...((p.components ?? []) as { name?: string }[]).map((c) => c.name ?? '')],
      updatedAt: p.updatedAt,
      badges: [p.published ? badge('Published', 'ok') : badge('Draft')],
    }));
  },
});

const sloProvider = tableProvider({
  type: 'slo',
  label: 'SLOs',
  icon: 'target',
  weight: 0.95,
  incremental: false,
  fullEvery: 60,
  description: 'Service level objectives',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: slos.id,
        name: slos.name,
        description: slos.description,
        target: slos.target,
        windowDays: slos.windowDays,
        createdAt: slos.createdAt,
        service: services.name,
      })
      .from(slos)
      .leftJoin(services, eq(services.id, slos.serviceId))
      .where(textWhere(o.words, [slos.name, slos.description]))
      .orderBy(slos.name)
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((s) => ({
      id: s.id,
      title: s.name,
      subtitle: joinParts(`${s.target}% over ${s.windowDays} days`, s.service),
      url: `/slos/${s.id}`,
      keywords: [s.service ?? '', clip(s.description, 120)],
      updatedAt: s.createdAt,
    }));
  },
});

// ------------------------------------------------------------------------------------ infrastructure

const HOST_OFFLINE_MS = 15 * 60_000;

const hostProvider = tableProvider({
  type: 'host',
  changeToken: countToken('hosts'),
  label: 'Hosts',
  icon: 'server',
  weight: 0.9,
  maxDocs: 20_000,
  description: 'Infrastructure hosts reporting metrics',
  async load(ctx, o) {
    return ctx.db
      .select({ name: hosts.name, tags: hosts.tags, meta: hosts.meta, sources: hosts.sources, firstSeenAt: hosts.firstSeenAt, lastSeenAt: hosts.lastSeenAt, mutedUntil: hosts.mutedUntil })
      .from(hosts)
      .where(and(sinceCond(hosts.firstSeenAt, o.since), textWhere(o.words, [hosts.name, sql`${hosts.meta}::text`, sql`${hosts.tags}::text`])))
      .orderBy(desc(hosts.lastSeenAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    const now = Date.now();
    return rows.map((h) => {
      const meta = (h.meta ?? {}) as { os?: string; platform?: string; ips?: string[]; cloud?: { provider?: string; region?: string; instanceType?: string } };
      const tags = (h.tags ?? {}) as Record<string, string>;
      const badges: SearchBadge[] = [];
      if (now - h.lastSeenAt.getTime() > HOST_OFFLINE_MS) badges.push(badge('Not reporting'));
      if (h.mutedUntil && h.mutedUntil.getTime() > now) badges.push(badge('Muted', 'info'));
      return {
        id: h.name,
        title: h.name,
        subtitle: joinParts(meta.os ?? meta.platform, meta.cloud?.provider && joinParts(meta.cloud.provider, meta.cloud.region, meta.cloud.instanceType), meta.ips?.[0]),
        url: `/infrastructure/hosts/${encodeURIComponent(h.name)}`,
        keywords: [...(meta.ips ?? []), ...Object.entries(tags).map(([k, v]) => `${k}:${v}`), ...(h.sources ?? [])],
        updatedAt: h.lastSeenAt,
        badges,
        owners: ownersFromTags(tags),
      };
    });
  },
});

// -------------------------------------------------------------------------------------- APM and RUM

const apmServiceProvider = tableProvider({
  type: 'apm_service',
  changeToken: countToken('apm_services'),
  label: 'APM services',
  icon: 'zap',
  weight: 1,
  description: 'Instrumented services sending traces',
  async load(ctx, o) {
    return ctx.db
      .select({
        service: apmServices.service,
        env: apmServices.env,
        type: apmServices.type,
        language: apmServices.language,
        firstSeenAt: apmServices.firstSeenAt,
        lastSeenAt: apmServices.lastSeenAt,
        displayName: serviceDefinitions.displayName,
        team: serviceDefinitions.team,
        tags: serviceDefinitions.tags,
      })
      .from(apmServices)
      .leftJoin(serviceDefinitions, eq(serviceDefinitions.service, apmServices.service))
      .where(and(sinceCond(apmServices.firstSeenAt, o.since), textWhere(o.words, [apmServices.service, apmServices.env, serviceDefinitions.displayName, serviceDefinitions.team])))
      .orderBy(desc(apmServices.lastSeenAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((s) => ({
      id: `${s.service}|${s.env}`,
      title: s.displayName && s.displayName !== s.service ? `${s.service} (${s.displayName})` : serviceLabel(s.service),
      subtitle: joinParts('APM service', s.env || null, s.language, s.type !== 'custom' ? s.type : null),
      url: `/apm/services/${encodeURIComponent(s.service)}${s.env ? `?env=${encodeURIComponent(s.env)}` : ''}`,
      keywords: [s.service, s.env, s.language ?? '', s.type, s.team ?? '', ...(s.tags ?? [])],
      updatedAt: s.lastSeenAt,
      owners: [...new Set([...(s.team ? ownersFromTags([`team:${s.team}`]) : []), ...ownersFromTags(s.tags)])],
    }));
  },
});

const rumAppProvider = tableProvider({
  type: 'rum_app',
  changeToken: countToken('rum_apps'),
  label: 'RUM applications',
  icon: 'monitor-smartphone',
  weight: 0.9,
  description: 'Browser and mobile applications sending real-user data',
  async load(ctx, o) {
    return ctx.db
      .select({ id: rumApps.id, name: rumApps.name, service: rumApps.service, env: rumApps.env, updatedAt: rumApps.updatedAt })
      .from(rumApps)
      .where(and(sinceCond(rumApps.updatedAt, o.since), textWhere(o.words, [rumApps.name, rumApps.service, rumApps.env])))
      .orderBy(desc(rumApps.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((a) => ({
      id: a.id,
      title: a.name,
      subtitle: joinParts('RUM application', a.service, a.env),
      url: `/rum/apps?id=${a.id}`,
      keywords: [a.service, a.env],
      updatedAt: a.updatedAt,
    }));
  },
});

const ISSUE_STATUS: Record<string, [string, BadgeTone]> = {
  open: ['Open', 'error'],
  resolved: ['Resolved', 'ok'],
  ignored: ['Ignored', 'neutral'],
};

const errorIssueProvider = tableProvider({
  type: 'error_issue',
  changeToken: countToken('error_issues'),
  label: 'Error issues',
  icon: 'bug',
  weight: 0.85,
  maxDocs: 5000,
  description: 'Grouped application errors',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: errorIssues.id,
        service: errorIssues.service,
        env: errorIssues.env,
        errorType: errorIssues.errorType,
        message: errorIssues.message,
        culprit: errorIssues.culprit,
        status: errorIssues.status,
        count: errorIssues.count,
        lastSeenAt: errorIssues.lastSeenAt,
      })
      .from(errorIssues)
      .where(
        and(
          sinceCond(errorIssues.lastSeenAt, o.since),
          textWhere(o.words, [errorIssues.errorType, errorIssues.message, errorIssues.culprit, errorIssues.service]),
        ),
      )
      .orderBy(desc(errorIssues.lastSeenAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((e) => {
      const [label, tone] = ISSUE_STATUS[e.status] ?? [e.status, 'neutral' as BadgeTone];
      const title = clip(joinParts(e.errorType, e.message).replace(' · ', ': ') || 'Error', 140);
      return {
        id: e.id,
        title,
        subtitle: joinParts(e.service, e.env, e.culprit ? clip(e.culprit, 60) : null, `${e.count} event${e.count === 1 ? '' : 's'}`),
        url: `/apm/errors/${e.id}`,
        keywords: [e.service ?? '', e.culprit ?? '', e.errorType ?? ''],
        updatedAt: e.lastSeenAt,
        badges: [badge(label, tone)],
        boost: e.status === 'open' ? 0.03 : -0.02,
      };
    });
  },
});

// ------------------------------------------------------------------------------------------- views

const logViewProvider = tableProvider({
  type: 'log_view',
  changeToken: countToken('log_saved_views'),
  label: 'Log views',
  icon: 'scroll-text',
  weight: 0.9,
  description: 'Saved log searches',
  async load(ctx, o) {
    return ctx.db
      .select({ id: logSavedViews.id, name: logSavedViews.name, query: logSavedViews.query, timeRange: logSavedViews.timeRange, updatedAt: logSavedViews.updatedAt })
      .from(logSavedViews)
      .where(and(sinceCond(logSavedViews.updatedAt, o.since), textWhere(o.words, [logSavedViews.name, logSavedViews.query])))
      .orderBy(desc(logSavedViews.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((v) => {
      const params = new URLSearchParams();
      if (v.query) params.set('q', v.query);
      if (v.timeRange) params.set('t', v.timeRange);
      const qs = params.toString();
      return {
        id: v.id,
        title: v.name,
        subtitle: joinParts('Log view', v.query ? clip(v.query, 80) : 'all logs', v.timeRange),
        url: `/logs${qs ? `?${qs}` : ''}`,
        keywords: [v.query],
        updatedAt: v.updatedAt,
      };
    });
  },
});

export const PAGE_LABELS: Record<string, string> = {
  monitors: 'Monitors',
  incidents: 'Incidents',
  alerts: 'Alerts',
  logs: 'Logs',
  apm: 'APM',
  traces: 'Traces',
  infrastructure: 'Infrastructure',
  dashboards: 'Dashboards',
  search: 'Search',
};

export const pageLabel = (page: string) => PAGE_LABELS[page] ?? page.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const savedViewProvider = tableProvider({
  type: 'view',
  changeToken: countToken('search_saved_views'),
  label: 'Saved views',
  icon: 'bookmark',
  weight: 0.9,
  fullEvery: 60,
  description: 'Saved filters on any list page',
  async load(ctx, o) {
    return ctx.db
      .select({
        id: searchSavedViews.id,
        name: searchSavedViews.name,
        description: searchSavedViews.description,
        page: searchSavedViews.page,
        url: searchSavedViews.url,
        ownerId: searchSavedViews.ownerId,
        owner: users.name,
        visibility: searchSavedViews.visibility,
        teams: searchSavedViews.teams,
        updatedAt: searchSavedViews.updatedAt,
      })
      .from(searchSavedViews)
      .leftJoin(users, eq(users.id, searchSavedViews.ownerId))
      .where(and(sinceCond(searchSavedViews.updatedAt, o.since), textWhere(o.words, [searchSavedViews.name, searchSavedViews.description, searchSavedViews.page])))
      .orderBy(desc(searchSavedViews.updatedAt))
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((v) => {
      const shared = v.visibility === 'org' ? 'Everyone' : v.visibility === 'teams' ? (v.teams ?? []).map((t) => `@${t}`).join(' ') : 'Only me';
      return {
        id: v.id,
        title: v.name,
        subtitle: joinParts(`${pageLabel(v.page)} view`, v.owner ? `by ${v.owner}` : null, shared),
        url: v.url,
        keywords: [v.page, clip(v.description, 120)],
        updatedAt: v.updatedAt,
        owners: v.visibility === 'teams' ? (v.teams ?? []) : [],
        acl: v.visibility === 'org' ? undefined : { users: [v.ownerId], teams: v.visibility === 'teams' ? (v.teams ?? []) : [] },
      };
    });
  },
});

// ---------------------------------------------------------------------------- notebooks (optional)

interface NotebookRow {
  id: string;
  title: string;
  description: string | null;
  tags: unknown;
  is_template: boolean | null;
  incident_id: string | null;
  incident_private: boolean | null;
  updated_at: unknown;
}

const notebookProvider = tableProvider<NotebookRow>({
  type: 'notebook',
  changeToken: countToken('notebooks'),
  label: 'Notebooks',
  icon: 'notebook-pen',
  weight: 0.9,
  description: 'Investigation notebooks and postmortems',
  async visible(ctx, user, ids) {
    if (!ids.length || !(await tableExists(ctx, 'notebooks'))) return new Set();
    const rows = await query<{ id: string; incident_id: string | null }>(
      ctx,
      sql`select id::text as id, incident_id::text as incident_id from notebooks where id::text in (${sql.join(
        ids.map((i) => sql`${i}`),
        sql`, `,
      )})`,
    );
    const incidentIds = rows.map((r) => r.incident_id).filter((v): v is string => Boolean(v));
    const ok = await visibleIncidentIds(ctx, user, incidentIds);
    return new Set(rows.filter((r) => !r.incident_id || ok.has(r.incident_id)).map((r) => r.id));
  },
  async load(ctx, o) {
    if (!(await tableExists(ctx, 'notebooks'))) return [];
    const conds: SQL[] = [];
    if (o.since) conds.push(sql`n.updated_at > ${o.since.toISOString()}::timestamptz`);
    for (const w of o.words ?? []) {
      const like = `%${escapeLike(w)}%`;
      conds.push(sql`(n.title ilike ${like} or coalesce(n.description, '') ilike ${like} or n.tags::text ilike ${like})`);
    }
    const where = conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
    return query<NotebookRow>(
      ctx,
      sql`select n.id::text as id, n.title, n.description, n.tags, n.is_template, n.incident_id::text as incident_id,
            i.private as incident_private, n.updated_at
          from notebooks n left join incidents i on i.id = n.incident_id
          ${where} order by n.updated_at desc limit ${o.limit}`,
    );
  },
  toDocs(_ctx, rows) {
    return rows.map((n) => {
      const tags = Array.isArray(n.tags) ? (n.tags as string[]) : [];
      return {
        id: n.id,
        title: n.title,
        subtitle: clip(n.description, 100) || (n.incident_id ? 'Incident notebook' : 'Notebook'),
        url: `/notebooks/${n.id}`,
        keywords: tags,
        updatedAt: toDate(n.updated_at),
        badges: n.is_template ? [badge('Template', 'info')] : undefined,
        owners: ownersFromTags(tags),
        restricted: n.incident_private ? true : undefined,
      };
    });
  },
});

// ------------------------------------------------------------------------------- channels/integrations

const channelProvider = tableProvider({
  type: 'channel',
  label: 'Notification channels',
  icon: 'plug',
  weight: 0.8,
  incremental: false,
  fullEvery: 60,
  description: 'Slack, email, webhook and other notification channels',
  async load(ctx, o) {
    return ctx.db
      .select({ id: channels.id, name: channels.name, type: channels.type, enabled: channels.enabled, createdAt: channels.createdAt })
      .from(channels)
      .where(textWhere(o.words, [channels.name, channels.type]))
      .orderBy(channels.name)
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((c) => ({
      id: c.id,
      title: c.name,
      subtitle: `${c.type.charAt(0).toUpperCase()}${c.type.slice(1)} channel`,
      url: `/channels#${c.id}`,
      keywords: [c.type],
      updatedAt: c.createdAt,
      badges: c.enabled ? undefined : [badge('Disabled')],
    }));
  },
});

const integrationProvider = tableProvider({
  type: 'integration',
  label: 'Integrations',
  icon: 'webhook',
  weight: 0.8,
  minRole: 'responder' as Role,
  incremental: false,
  fullEvery: 60,
  description: 'Alert integrations attached to services',
  async load(ctx, o) {
    return ctx.db
      .select({ id: integrationKeys.id, name: integrationKeys.name, type: integrationKeys.type, serviceId: integrationKeys.serviceId, service: services.name, createdAt: integrationKeys.createdAt })
      .from(integrationKeys)
      .leftJoin(services, eq(services.id, integrationKeys.serviceId))
      .where(textWhere(o.words, [integrationKeys.name, integrationKeys.type, services.name]))
      .orderBy(integrationKeys.name)
      .limit(o.limit);
  },
  toDocs(_ctx, rows) {
    return rows.map((k) => ({
      id: k.id,
      title: k.name,
      subtitle: joinParts(`${k.type} integration`, k.service),
      url: `/services/${k.serviceId}#integration-${k.id}`,
      keywords: [k.type, k.service ?? ''],
      updatedAt: k.createdAt,
    }));
  },
});

// ------------------------------------------------------------------------------------- registration

export const BASE_PROVIDERS: SearchProvider[] = [
  serviceProvider,
  monitorProvider,
  userProvider,
  teamProvider,
  incidentProvider,
  alertProvider,
  dashboardProvider,
  apmServiceProvider,
  scheduleProvider,
  policyProvider,
  sloProvider,
  statusPageProvider,
  hostProvider,
  rumAppProvider,
  errorIssueProvider,
  logViewProvider,
  savedViewProvider,
  notebookProvider,
  channelProvider,
  integrationProvider,
];

let registered = false;

export function registerBaseProviders(): void {
  if (registered) return;
  registered = true;
  for (const p of BASE_PROVIDERS) registerSearchProvider(p);
}
