// Special query shapes resolved before regular search: trace and span ids, request ids, UUIDs, IPs
// and hostnames, incident and alert numbers, URLs and emails. Matchers apply their own permission
// checks and return at most a handful of exact hits, shown above the regular groups.
import { eq, ilike, or, sql } from 'drizzle-orm';
import { alerts, incidents, monitors, services, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { canView, findIncident } from '../engine/incidents';
import { incidentKey, parseIncidentNumber } from '../shared/incidents';
import { aclAllows, roleAtLeast } from './acl';
import { query, tableExists } from './db';
import { onCallSummary, shiftsFor, shortTime } from './oncall';
import { monitorTarget, monitorTypeLabel, STATE_BADGE, visibleIncidentIds } from './providers';
import { AREA_UUID_SOURCES } from './providers-areas';
import { registerSearchMatcher } from './registry';
import { teamSource } from './teams';
import type { SearchHit, SearchMatcher, SearchUser } from './types';

const HEX32 = /^[0-9a-f]{32}$/i;
const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const HEX16 = /^[0-9a-f]{16}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^(?=.*:.*:)[0-9a-f:]{2,39}$/i;
const HOSTNAME = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/i;
const INCIDENT_REF = /^inc-?\d{1,9}$/i;
const NUMBER_REF = /^#?\d{1,9}$/;
const ALERT_REF = /^alert\s*#?(\d{1,9})$/i;
const URL_RE = /^https?:\/\/\S+$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const REQUEST_PREFIX = /^req(uest)?[-_:]?[A-Za-z0-9][A-Za-z0-9_-]{5,}$/i;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$/;

const hit = (h: Omit<SearchHit, 'score'> & { score?: number }): SearchHit => ({ score: 1, ...h });

const isRequestId = (q: string) =>
  UUID.test(q) || REQUEST_PREFIX.test(q) || (OPAQUE_ID.test(q) && (q.match(/\d/g)?.length ?? 0) >= 4 && !HEX32.test(q) && !TRACEPARENT.test(q) && !IPV4.test(q));

// --------------------------------------------------------------------------------- traces & spans

async function traceHits(ctx: Ctx, traceId: string, spanId?: string): Promise<SearchHit[]> {
  const [info] = await query<{ spans: number; start: unknown; ms: number | null; root: string | null; service: string | null; errors: number }>(
    ctx,
    sql`select count(*)::int as spans, min(start_time) as start,
          (extract(epoch from max(start_time + duration_ms * interval '1 millisecond') - min(start_time)) * 1000)::float8 as ms,
          (select name from spans r where r.trace_id = ${traceId} and r.parent_span_id is null limit 1) as root,
          (select service from spans r where r.trace_id = ${traceId} and r.parent_span_id is null limit 1) as service,
          count(*) filter (where status = 'error')::int as errors
        from spans where trace_id = ${traceId}`,
  );
  const [logRow] = await query<{ n: number }>(ctx, sql`select count(*)::int as n from (select 1 from logs where trace_id = ${traceId} limit 1000) l`);
  const spans = info?.spans ?? 0;
  const short = `${traceId.slice(0, 8)}…${traceId.slice(-4)}`;
  const parts = spans
    ? [info?.service, info?.root, `${spans} span${spans === 1 ? '' : 's'}`, info?.ms !== null && info?.ms !== undefined ? `${Math.round(info.ms)} ms` : null]
    : ['Not in the stored spans yet; open the trace explorer'];
  const out: SearchHit[] = [
    hit({
      id: traceId,
      type: 'trace',
      title: `Trace ${short}`,
      subtitle: parts.filter(Boolean).join(' · '),
      url: `/apm/traces/${traceId}${spanId ? `?span=${spanId}` : ''}`,
      icon: 'waypoints',
      badges: info?.errors ? [{ label: `${info.errors} error${info.errors === 1 ? '' : 's'}`, tone: 'error' }] : undefined,
    }),
  ];
  const n = logRow?.n ?? 0;
  out.push(
    hit({
      id: `logs:trace:${traceId}`,
      type: 'logs',
      title: 'Logs for this trace',
      subtitle: n ? `${n >= 1000 ? '1000+' : n} log line${n === 1 ? '' : 's'}` : 'Search logs by trace id',
      url: `/logs?q=${encodeURIComponent(`trace_id:${traceId}`)}&t=7d`,
      icon: 'scroll-text',
      score: n ? 0.95 : 0.7,
    }),
  );
  return out;
}

const traceMatcher: SearchMatcher = {
  id: 'trace-id',
  test: (q) => HEX32.test(q) || TRACEPARENT.test(q),
  async resolve(ctx, q) {
    const m = TRACEPARENT.exec(q);
    return traceHits(ctx, (m ? m[1]! : q).toLowerCase(), m?.[2]?.toLowerCase());
  },
};

const spanMatcher: SearchMatcher = {
  id: 'span-id',
  test: (q) => HEX16.test(q),
  async resolve(ctx, q) {
    const id = q.toLowerCase();
    // span_id alone isn't indexed: only recent spans are scanned.
    const [row] = await query<{ trace_id: string; service: string; name: string }>(
      ctx,
      sql`select trace_id, service, name from spans where span_id = ${id} and start_time > now() - interval '6 hours' limit 1`,
    );
    if (!row) return [];
    return [
      hit({
        id: `${row.trace_id}:${id}`,
        type: 'span',
        title: `Span ${row.name}`,
        subtitle: `${row.service} · in trace ${row.trace_id.slice(0, 8)}…`,
        url: `/apm/traces/${row.trace_id}?span=${id}`,
        icon: 'waypoints',
      }),
    ];
  },
};

// ------------------------------------------------------------------------------------- request ids

const REQUEST_KEYS = ['request_id', 'requestId', 'req_id', 'http.request_id', 'x-request-id', 'correlation_id'];

const requestIdMatcher: SearchMatcher = {
  id: 'request-id',
  test: isRequestId,
  async resolve(ctx, q) {
    const since = sql`now() - interval '7 days'`;
    for (const key of REQUEST_KEYS) {
      const [row] = await query<{ n: number }>(
        ctx,
        sql`select count(*)::int as n from (select 1 from logs where ts > ${since} and attributes @> ${JSON.stringify({ [key]: q })}::jsonb limit 1000) l`,
      );
      if (row?.n) {
        return [
          hit({
            id: `logs:${key}:${q}`,
            type: 'logs',
            title: `Logs with ${key} ${q.length > 24 ? `${q.slice(0, 24)}…` : q}`,
            subtitle: `${row.n >= 1000 ? '1000+' : row.n} log line${row.n === 1 ? '' : 's'} in the last 7 days`,
            url: `/logs?q=${encodeURIComponent(`@${key}:${q}`)}&t=7d`,
            icon: 'scroll-text',
          }),
        ];
      }
    }
    const [row] = await query<{ n: number }>(
      ctx,
      sql`select count(*)::int as n from (select 1 from logs where ts > ${since} and search @@ phraseto_tsquery('simple', ${q}) limit 1000) l`,
    );
    if (!row?.n) return [];
    return [
      hit({
        id: `logs:text:${q}`,
        type: 'logs',
        title: `Logs mentioning ${q.length > 24 ? `${q.slice(0, 24)}…` : q}`,
        subtitle: `${row.n >= 1000 ? '1000+' : row.n} log line${row.n === 1 ? '' : 's'} in the last 7 days`,
        url: `/logs?q=${encodeURIComponent(`"${q}"`)}&t=7d`,
        icon: 'scroll-text',
      }),
    ];
  },
};

// ------------------------------------------------------------------------------------------- UUIDs

interface UuidRow {
  type: string;
  id: string;
  title: string;
  extra: string | null;
}

const UUID_LABELS: Record<string, string> = {
  monitor: 'Monitor',
  service: 'Service',
  incident: 'Incident',
  dashboard: 'Dashboard',
  schedule: 'Schedule',
  policy: 'Escalation policy',
  status_page: 'Status page',
  slo: 'SLO',
  user: 'Person',
  rum_app: 'RUM application',
  error_issue: 'Error issue',
  view: 'Saved view',
  log_view: 'Log view',
  channel: 'Notification channel',
  integration: 'Integration',
  notebook: 'Notebook',
};

const UUID_ICONS: Record<string, string> = {
  monitor: 'activity',
  service: 'layers',
  incident: 'flame',
  dashboard: 'layout-dashboard',
  schedule: 'calendar-clock',
  policy: 'route',
  status_page: 'globe',
  slo: 'target',
  user: 'user',
  rum_app: 'monitor-smartphone',
  error_issue: 'bug',
  view: 'bookmark',
  log_view: 'scroll-text',
  channel: 'plug',
  integration: 'webhook',
  notebook: 'notebook-pen',
};

const uuidLabel = (type: string) => UUID_LABELS[type] ?? AREA_UUID_SOURCES.find((src) => src.type === type)?.label ?? type;

function uuidUrl(r: UuidRow): string {
  switch (r.type) {
    case 'monitor':
      return `/monitors/${r.id}`;
    case 'service':
      return `/services/${r.id}`;
    case 'incident':
      return `/incidents/${incidentKey(Number(r.extra))}`;
    case 'dashboard':
      return `/dashboards/${r.id}`;
    case 'schedule':
      return `/schedules/${r.id}`;
    case 'policy':
      return `/escalation-policies/${r.id}`;
    case 'status_page':
      return `/status-pages/${r.id}`;
    case 'slo':
      return `/slos/${r.id}`;
    case 'user':
      return `/search/people/${r.id}`;
    case 'rum_app':
      return `/rum/apps?id=${r.id}`;
    case 'error_issue':
      return `/apm/errors/${r.id}`;
    case 'view':
      return r.extra ?? '/search';
    case 'log_view':
      return r.extra ? `/logs?q=${encodeURIComponent(r.extra)}` : '/logs';
    case 'channel':
      return `/channels#${r.id}`;
    case 'integration':
      return `/services/${r.extra}#integration-${r.id}`;
    case 'notebook':
      return `/notebooks/${r.id}`;
    default:
      return AREA_UUID_SOURCES.find((src) => src.type === r.type)?.url(r) ?? '/search';
  }
}

const uuidMatcher: SearchMatcher = {
  id: 'uuid',
  test: (q) => UUID.test(q),
  async resolve(ctx, q, user) {
    const id = q.toLowerCase();
    const rows = await query<UuidRow>(
      ctx,
      sql`select 'monitor' as type, id::text as id, name as title, null as extra from monitors where id = ${id}::uuid
        union all select 'service', id::text, name, null from services where id = ${id}::uuid
        union all select 'incident', id::text, title, number::text from incidents where id = ${id}::uuid
        union all select 'dashboard', id::text, title, null from dashboards where id = ${id}::uuid
        union all select 'schedule', id::text, name, null from schedules where id = ${id}::uuid
        union all select 'policy', id::text, name, null from escalation_policies where id = ${id}::uuid
        union all select 'status_page', id::text, title, null from status_pages where id = ${id}::uuid
        union all select 'slo', id::text, name, null from slos where id = ${id}::uuid
        union all select 'user', id::text, name, null from users where id = ${id}::uuid
        union all select 'rum_app', id::text, name, null from rum_apps where id = ${id}::uuid
        union all select 'error_issue', id::text, coalesce(error_type || ': ', '') || coalesce(message, ''), null from error_issues where id = ${id}::uuid
        union all select 'view', id::text, name, url from search_saved_views where id = ${id}::uuid
        union all select 'log_view', id::text, name, query from log_saved_views where id = ${id}::uuid
        union all select 'channel', id::text, name, null from channels where id = ${id}::uuid
        union all select 'integration', id::text, name, service_id::text from integration_keys where id = ${id}::uuid`,
    );
    if (await tableExists(ctx, 'notebooks')) {
      rows.push(
        ...(await query<UuidRow>(ctx, sql`select 'notebook' as type, id::text as id, title, incident_id::text as extra from notebooks where id = ${id}::uuid`)),
      );
    }
    for (const src of AREA_UUID_SOURCES) {
      if (await tableExists(ctx, src.table)) rows.push(...(await query<UuidRow>(ctx, src.select(id))));
    }
    const out: SearchHit[] = [];
    for (const r of rows) {
      if (!(await uuidVisible(ctx, r, user))) continue;
      out.push(
        hit({
          id: r.id,
          type: r.type,
          title: r.title || uuidLabel(r.type),
          subtitle: `${uuidLabel(r.type)} · matched by id`,
          url: uuidUrl(r),
          icon: UUID_ICONS[r.type] ?? AREA_UUID_SOURCES.find((src) => src.type === r.type)?.icon,
        }),
      );
    }
    return out;
  },
};

async function uuidVisible(ctx: Ctx, r: UuidRow, user: SearchUser): Promise<boolean> {
  if (r.type === 'incident') return (await visibleIncidentIds(ctx, user, [r.id])).has(r.id) || roleAtLeast(user, 'admin');
  if (r.type === 'integration') return roleAtLeast(user, 'responder');
  if (r.type === 'notebook' && r.extra) return (await visibleIncidentIds(ctx, user, [r.extra])).has(r.extra) || roleAtLeast(user, 'admin');
  if (r.type === 'view') {
    const [v] = await query<{ owner_id: string; visibility: string; teams: string[] }>(
      ctx,
      sql`select owner_id::text as owner_id, visibility, teams from search_saved_views where id = ${r.id}::uuid`,
    );
    if (!v || v.visibility === 'org') return true;
    const teams = v.visibility === 'teams' ? await teamSource().teamsOf(ctx, user.id) : [];
    return aclAllows({ acl: { users: [v.owner_id], teams: v.visibility === 'teams' ? v.teams : [] } }, user, teams);
  }
  return true;
}

// ------------------------------------------------------------------------------------ IPs & hosts

const hostMatcher: SearchMatcher = {
  id: 'host',
  test: (q) => IPV4.test(q) || IPV6.test(q) || (HOSTNAME.test(q) && !EMAIL.test(q)),
  async resolve(ctx, q) {
    const lower = q.toLowerCase();
    const hostRows = await query<{ name: string; ips: unknown }>(
      ctx,
      sql`select name, meta->'ips' as ips from hosts
          where lower(name) = ${lower} or lower(name) like ${`${lower}.%`} or coalesce(meta->'ips', '[]'::jsonb) @> jsonb_build_array(${q}::text)
          order by last_seen_at desc limit 5`,
    );
    const out: SearchHit[] = hostRows.map((h) =>
      hit({
        id: h.name,
        type: 'host',
        title: h.name,
        subtitle: Array.isArray(h.ips) && h.ips.length ? `Host · ${(h.ips as string[]).slice(0, 3).join(', ')}` : 'Host',
        url: `/infrastructure/hosts/${encodeURIComponent(h.name)}`,
        icon: 'server',
      }),
    );
    const mons = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, config: monitors.config })
      .from(monitors)
      .where(
        or(
          sql`lower(${monitors.config}->>'hostname') = ${lower}`,
          sql`lower(${monitors.config}->>'host') = ${lower}`,
          sql`lower(${monitors.config}->>'url') like ${`%://${lower}%`}`,
        ),
      )
      .limit(5);
    for (const m of mons) {
      out.push(
        hit({
          id: m.id,
          type: 'monitor',
          title: m.name,
          subtitle: `${monitorTypeLabel(m.type)} monitor · ${monitorTarget(m.config)}`,
          url: `/monitors/${m.id}`,
          icon: 'activity',
          score: 0.95,
        }),
      );
    }
    return out;
  },
};

// ---------------------------------------------------------------------------- incidents & alerts

async function incidentHit(ctx: Ctx, ref: string, user: SearchUser): Promise<SearchHit | null> {
  const row = await findIncident(ctx, ref);
  if (!row || !(await canView(ctx, row, { id: user.id, role: user.role }))) return null;
  const state = row.state ?? (row.status === 'resolved' ? 'resolved' : 'active');
  const [label, tone] = STATE_BADGE[state] ?? [state, 'neutral'];
  return hit({
    id: row.id,
    type: 'incident',
    title: row.title,
    subtitle: `${incidentKey(row.number)} · ${row.severity}`,
    url: `/incidents/${incidentKey(row.number)}`,
    icon: 'flame',
    badges: [{ label, tone }],
  });
}

async function alertHit(ctx: Ctx, n: number): Promise<SearchHit | null> {
  const [row] = await ctx.db
    .select({ id: alerts.id, summary: alerts.summary, status: alerts.status, service: services.name })
    .from(alerts)
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .where(eq(alerts.id, n));
  if (!row) return null;
  const tone = row.status === 'triggered' ? 'error' : row.status === 'acknowledged' ? 'warn' : 'ok';
  return hit({
    id: String(row.id),
    type: 'alert',
    title: row.summary,
    subtitle: `Alert #${row.id}${row.service ? ` · ${row.service}` : ''}`,
    url: `/alerts/${row.id}`,
    icon: 'bell',
    badges: [{ label: row.status.charAt(0).toUpperCase() + row.status.slice(1), tone }],
    score: 0.97,
  });
}

const incidentMatcher: SearchMatcher = {
  id: 'incident-ref',
  test: (q) => INCIDENT_REF.test(q) || NUMBER_REF.test(q),
  async resolve(ctx, q, user) {
    const out: SearchHit[] = [];
    const n = parseIncidentNumber(q.replace(/^#/, '').replace(/^inc(\d)/i, 'INC-$1'));
    if (n === null) return out;
    const inc = await incidentHit(ctx, `INC-${n}`, user);
    if (inc) out.push(inc);
    if (!INCIDENT_REF.test(q)) {
      const a = await alertHit(ctx, n);
      if (a) out.push(a);
    }
    return out;
  },
};

const alertMatcher: SearchMatcher = {
  id: 'alert-ref',
  test: (q) => ALERT_REF.test(q),
  async resolve(ctx, q) {
    const n = Number(ALERT_REF.exec(q)![1]);
    const a = await alertHit(ctx, n);
    return a ? [a] : [];
  },
};

// -------------------------------------------------------------------------------------------- URLs

const urlMatcher: SearchMatcher = {
  id: 'url',
  test: (q) => URL_RE.test(q),
  async resolve(ctx, q) {
    let url: URL;
    try {
      url = new URL(q);
    } catch {
      return [];
    }
    const out: SearchHit[] = [];
    const base = (() => {
      try {
        return new URL(ctx.config.baseUrl);
      } catch {
        return null;
      }
    })();
    if (base && url.host === base.host) {
      const path = `${url.pathname}${url.search}${url.hash}` || '/';
      out.push(hit({ id: path, type: 'page', title: `Open ${url.pathname}`, subtitle: 'Link to a page in Opsvorn', url: path, icon: 'link' }));
      return out;
    }
    const bare = `${url.host}${url.pathname}`.replace(/\/$/, '').toLowerCase();
    const mons = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, config: monitors.config })
      .from(monitors)
      .where(or(sql`lower(${monitors.config}->>'url') like ${`%://${bare}%`}`, ilike(monitors.name, `%${url.host}%`)))
      .limit(8);
    for (const m of mons) {
      out.push(
        hit({
          id: m.id,
          type: 'monitor',
          title: m.name,
          subtitle: `${monitorTypeLabel(m.type)} monitor · ${monitorTarget(m.config)}`,
          url: `/monitors/${m.id}`,
          icon: 'activity',
        }),
      );
    }
    out.push(
      hit({
        id: `new-monitor:${q}`,
        type: 'action',
        title: mons.length ? 'Create another monitor for this URL' : 'Create a monitor for this URL',
        subtitle: url.host,
        url: `/monitors/new?type=http`,
        icon: 'plus',
        score: 0.6,
      }),
    );
    return out;
  },
};

// ------------------------------------------------------------------------------------------- emails

const emailMatcher: SearchMatcher = {
  id: 'email',
  test: (q) => EMAIL.test(q),
  async resolve(ctx, q) {
    const rows = await ctx.db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role })
      .from(users)
      .where(sql`lower(${users.email}) = ${q.toLowerCase()}`)
      .limit(1);
    const out: SearchHit[] = [];
    for (const u of rows) {
      const now = new Date();
      const shifts = await shiftsFor(ctx, u.id, now, new Date(now.getTime() + 14 * 86_400_000));
      const s = onCallSummary(shifts, now);
      const oncall = s.now.length
        ? `On call now: ${s.now.map((x) => x.schedule).join(', ')} until ${shortTime(s.now[0]!.end)}`
        : s.next
          ? `Next on call: ${s.next.schedule} from ${shortTime(s.next.start)}`
          : 'Not on call in the next 14 days';
      out.push(
        hit({
          id: u.id,
          type: 'user',
          title: u.name,
          subtitle: `${u.email} · ${oncall}`,
          url: `/search/people/${u.id}`,
          icon: 'user',
          badges: s.now.length ? [{ label: 'On call', tone: 'ok' }] : undefined,
        }),
      );
    }
    return out;
  },
};

// ------------------------------------------------------------------------------------- registration

export const BASE_MATCHERS: SearchMatcher[] = [
  traceMatcher,
  spanMatcher,
  uuidMatcher,
  requestIdMatcher,
  hostMatcher,
  incidentMatcher,
  alertMatcher,
  urlMatcher,
  emailMatcher,
];

let registered = false;

export function registerBaseMatchers(): void {
  if (registered) return;
  registered = true;
  for (const m of BASE_MATCHERS) registerSearchMatcher(m);
}

/** True when the query is a pure identifier, so regular text search can be skipped. */
export function isIdentifier(q: string): boolean {
  return HEX32.test(q) || TRACEPARENT.test(q) || UUID.test(q) || INCIDENT_REF.test(q) || IPV4.test(q);
}

