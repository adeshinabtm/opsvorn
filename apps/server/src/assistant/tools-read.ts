// Read-only assistant tools over every pillar: alerts, incidents, on-call, monitors, metrics, logs,
// traces/APM, change events, insights, dashboards and SLOs. Each returns facts plus citations that
// open the exact view behind them.
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { rows } from '../api/helpers';
import { alertLogs, alerts, dashboards, monitors, scheduleOverrides, schedules, services, slos, users } from '../db/schema';
import { keyOf } from '../engine/incident-core';
import { listIncidents, loadTimeline, loadVisible, serializeDetail } from '../engine/incidents';
import { onCallAt } from '../engine/oncall';
import { computeSlo } from '../engine/slo';
import { withPowerpacks } from '../dashboards/powerpacks';
import { applyQueryVariables, flattenWidgets, type Widget } from '../shared/dashboards';
import type { ApmServiceSummary } from '../shared/apm';
import { budgetPhrase } from '../shared/slo';
import type { Measure, QuerySource } from '../shared/query';
import { tryParseMetricExpression } from '../shared/metrics-query';
import { analyzeSpans } from '../telemetry/insights/analyze';
import { insightFeed } from '../telemetry/insights/engine';
import { listChangeEvents } from '../telemetry/insights/events';
import { getServiceDefinition, onCallNow } from '../telemetry/insights/ownership';
import { logPatterns, searchLogs } from '../telemetry/logs/query';
import { listMetricNames } from '../telemetry/metrics/catalog';
import { runTelemetryQuery } from '../telemetry/query';
import { fetchTrace, searchSpans } from '../telemetry/traces/spans';
import { apmStats, listServices, serviceDependencies } from '../telemetry/traces/stats';
import { similarIncidents } from './similar';
import { knownServices, telemetryServicesFor } from './targets';
import {
  ago,
  clip,
  DAY,
  defineTool,
  fmtDuration,
  fmtNum,
  fmtPct,
  fmtTime,
  HOUR,
  insightCause,
  likeEscape,
  noteLine,
  plural,
  rangeOf,
  searchValue,
  ToolError,
  urls,
  type ToolCitation,
  type ToolCtx,
  type ToolDef,
  type ToolOutput,
} from './tool-kit';

const rangeFields = {
  range: z.string().max(12).optional().describe('Relative window ending now: "15m", "1h", "4h", "24h", "7d". Defaults to the page time range or a sensible default.'),
  from: z.string().max(40).optional().describe('Window start (ISO-8601 or epoch ms); overrides range.'),
  to: z.string().max(40).optional().describe('Window end (ISO-8601 or epoch ms).'),
};

const SEVERITY_ORDER = sql`case ${alerts.severity} when 'critical' then 0 when 'high' then 1 when 'warning' then 2 else 3 end`;

const viewerOf = (tc: ToolCtx) => ({ id: tc.user.id, role: tc.user.role });

export async function currentOnCall(tc: ToolCtx): Promise<Array<{ scheduleId: string; scheduleName: string; users: Array<{ id: string; name: string }> }>> {
  const now = new Date(tc.now);
  const list = await tc.ctx.db.select().from(schedules).orderBy(asc(schedules.name));
  if (!list.length) return [];
  const overrides = await tc.ctx.db
    .select()
    .from(scheduleOverrides)
    .where(and(inArray(scheduleOverrides.scheduleId, list.map((s) => s.id)), sql`${scheduleOverrides.startAt} <= ${now}`, sql`${scheduleOverrides.endAt} > ${now}`));
  const names = new Map((await tc.ctx.db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
  return list.map((s) => ({
    scheduleId: s.id,
    scheduleName: s.name,
    users: onCallAt(
      s,
      overrides.filter((o) => o.scheduleId === s.id),
      now,
    ).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
  }));
}

function seriesStats(points: Array<[number, number | null]>) {
  const vals = points.map((p) => p[1]).filter((v): v is number => v !== null && Number.isFinite(v));
  if (!vals.length) return null;
  const sum = vals.reduce((a, b) => a + b, 0);
  const q = Math.max(1, Math.floor(vals.length / 4));
  const head = vals.slice(0, vals.length - q);
  const tail = vals.slice(vals.length - q);
  const avgOf = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return { avg: sum / vals.length, min: Math.min(...vals), max: Math.max(...vals), last: vals[vals.length - 1]!, recent: avgOf(tail), before: avgOf(head), points: vals.length };
}

// ------------------------------------------------------------------------------------------ overview

const getOverview = defineTool({
  name: 'get_overview',
  title: 'Platform overview',
  kind: 'read',
  role: 'viewer',
  description:
    'Current state of everything: open alerts by severity, active incidents, failing monitors, who is on call, active insights and the services with the highest error rates. Use first for broad questions such as "what is going on?" or "is anything broken?".',
  schema: z.object({}),
  async run(tc) {
    const db = tc.ctx.db;
    const counts = rows<{ severity: string; status: string; n: number }>(
      await db.execute(sql`select severity, status, count(*)::int as n from alerts where status <> 'resolved' group by severity, status`),
    );
    const bySeverity: Record<string, number> = {};
    let open = 0;
    let triggered = 0;
    for (const r of counts) {
      bySeverity[r.severity] = (bySeverity[r.severity] ?? 0) + r.n;
      open += r.n;
      if (r.status === 'triggered') triggered += r.n;
    }
    const topAlerts = await db
      .select({ id: alerts.id, summary: alerts.summary, severity: alerts.severity, status: alerts.status, createdAt: alerts.createdAt, service: services.name })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .where(sql`${alerts.status} <> 'resolved'`)
      .orderBy(SEVERITY_ORDER, desc(alerts.createdAt))
      .limit(5);
    const monitorCounts = rows<{ status: string; n: number }>(await db.execute(sql`select status, count(*)::int as n from monitors group by status`));
    const failing = await db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, lastMessage: monitors.lastMessage, since: monitors.statusChangedAt })
      .from(monitors)
      .where(inArray(monitors.status, ['down', 'degraded']))
      .orderBy(desc(monitors.statusChangedAt))
      .limit(5);
    const incidentsOpen = await listIncidents(tc.ctx, viewerOf(tc), { status: 'open' }, { limit: 5 });
    const onCall = await currentOnCall(tc);
    let insights: Array<{ id: string; title: string; severity: string; service: string | null }> = [];
    try {
      const feed = await insightFeed(tc.ctx, { from: tc.now - DAY, to: tc.now, limit: 10 }, tc.now);
      insights = feed.stories.filter((s) => s.lead.active).map((s) => ({ id: s.lead.id, title: s.lead.title, severity: s.lead.severity, service: s.lead.service }));
    } catch {
      // insights not available
    }
    let hot: Array<{ service: string; errorRate: number; requests: number; p95: number | null }> = [];
    try {
      hot = (await listServices(tc.ctx, { from: tc.now - HOUR, to: tc.now }))
        .filter((s) => s.requests >= 10)
        .sort((a, b) => b.errorRate - a.errorRate)
        .slice(0, 4)
        .map((s) => ({ service: s.service, errorRate: s.errorRate, requests: s.requests, p95: s.p95 }));
    } catch {
      // no spans
    }
    const monitorsBy: Record<string, number> = {};
    for (const r of monitorCounts) monitorsBy[r.status] = r.n;
    const failingCount = (monitorsBy.down ?? 0) + (monitorsBy.degraded ?? 0);
    const citations: ToolCitation[] = [
      { kind: 'alert', title: 'Open alerts', url: '/alerts' },
      { kind: 'incident', title: 'Incidents', url: urls.incidents() },
      { kind: 'monitor', title: 'Monitors', url: urls.monitors() },
      { kind: 'oncall', title: 'Who is on call', url: urls.oncall() },
      { kind: 'insight', title: 'Insights', url: urls.insights() },
      { kind: 'service', title: 'APM services (last hour)', url: urls.apmServices() },
    ];
    const sevText = ['critical', 'high', 'warning', 'info']
      .filter((s) => bySeverity[s])
      .map((s) => `${bySeverity[s]} ${s}`)
      .join(', ');
    const facts: string[] = [];
    facts.push(
      open
        ? `Alerts: ${plural(open, 'open alert')} (${sevText}), ${triggered} not yet acknowledged; top: ${topAlerts
            .slice(0, 3)
            .map((a) => `#${a.id} "${clip(a.summary, 60)}" (${a.severity}, ${a.service})`)
            .join('; ')} {c0}`
        : 'Alerts: none open {c0}',
    );
    facts.push(
      incidentsOpen.length
        ? `Incidents: ${incidentsOpen.map((i) => `${keyOf(i)} "${clip(i.title, 60)}" (${i.severity}${i.state ? `, ${i.state}` : ''})`).join('; ')} {c1}`
        : 'Incidents: none active {c1}',
    );
    facts.push(
      failingCount
        ? `Monitors: ${failingCount} failing of ${Object.values(monitorsBy).reduce((a, b) => a + b, 0)}: ${failing.map((m) => `"${m.name}" ${m.status}${m.lastMessage ? ` (${clip(m.lastMessage, 60)})` : ''}`).join('; ')} {c2}`
        : `Monitors: all ${Object.values(monitorsBy).reduce((a, b) => a + b, 0)} healthy or paused {c2}`,
    );
    const oc = onCall.filter((s) => s.users.length);
    if (oc.length) facts.push(`On call now: ${oc.map((s) => `${s.scheduleName} → ${s.users.map((u) => u.name).join(', ')}`).join('; ')} {c3}`);
    if (insights.length) facts.push(`Active insights: ${insights.slice(0, 3).map((i) => `"${clip(i.title, 70)}" (${i.severity})`).join('; ')} {c4}`);
    if (hot.length) facts.push(`Highest error rates (last hour): ${hot.map((h) => `${h.service} ${fmtPct(h.errorRate)} of ${fmtNum(h.requests)} requests`).join(', ')} {c5}`);
    const worst = hot[0];
    return {
      summary: `${plural(open, 'open alert')}, ${plural(incidentsOpen.length, 'active incident')}, ${plural(failingCount, 'failing monitor')}, ${plural(insights.length, 'active insight')}`,
      facts,
      insight:
        worst && worst.errorRate >= 2
          ? `${worst.service} has the highest error rate right now (${fmtPct(worst.errorRate)}) {c5}`
          : topAlerts[0]
            ? `The most severe open alert is #${topAlerts[0].id} "${clip(topAlerts[0].summary, 70)}" {c0}`
            : undefined,
      data: {
        alerts: { open, triggered, bySeverity, top: topAlerts.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() })) },
        incidents: incidentsOpen.map((i) => ({ key: keyOf(i), title: i.title, severity: i.severity, state: i.state })),
        monitors: { byStatus: monitorsBy, failing: failing.map((m) => ({ ...m, since: m.since.toISOString() })) },
        onCall: oc,
        insights,
        errorRates: hot,
      },
      citations,
      next: worst && worst.errorRate >= 2 ? [{ tool: 'get_service', args: { name: worst.service } }] : [],
    };
  },
});

// ------------------------------------------------------------------------------------------ alerts

const listAlertsTool = defineTool({
  name: 'list_alerts',
  title: 'List alerts',
  kind: 'read',
  role: 'viewer',
  description: 'Lists alerts (pages) newest first, most severe first. Filter by status, severity, on-call service name or text.',
  schema: z.object({
    status: z.enum(['open', 'triggered', 'acknowledged', 'resolved', 'all']).default('open').describe('open = triggered or acknowledged'),
    severity: z.enum(['critical', 'high', 'warning', 'info']).optional(),
    service: z.string().max(200).optional().describe('On-call service name (substring)'),
    q: z.string().max(200).optional().describe('Text in the alert summary'),
    limit: z.number().int().min(1).max(25).default(10),
  }),
  async run(tc, a) {
    const conds: SQL[] = [];
    if (a.status === 'open') conds.push(sql`${alerts.status} <> 'resolved'`);
    else if (a.status !== 'all') conds.push(eq(alerts.status, a.status));
    if (a.severity) conds.push(eq(alerts.severity, a.severity));
    if (a.service) conds.push(ilike(services.name, `%${likeEscape(a.service)}%`));
    if (a.q) conds.push(or(ilike(alerts.summary, `%${likeEscape(a.q)}%`), ilike(alerts.details, `%${likeEscape(a.q)}%`))!);
    const list = await tc.ctx.db
      .select({ a: alerts, service: services.name, ackedBy: users.name })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(users, eq(users.id, alerts.acknowledgedBy))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(...(a.status === 'resolved' || a.status === 'all' ? [desc(alerts.createdAt)] : [SEVERITY_ORDER, desc(alerts.createdAt)]))
      .limit(a.limit);
    const tz = tc.user.timezone;
    const citations: ToolCitation[] = [{ kind: 'alert', title: 'Alerts', url: urls.alerts() }, ...list.slice(0, 5).map((r) => ({ kind: 'alert' as const, title: `Alert #${r.a.id}: ${clip(r.a.summary, 80)}`, url: urls.alert(r.a.id) }))];
    return {
      summary: list.length ? `${plural(list.length, `${a.status === 'all' ? '' : `${a.status} `}alert`)} found {c0}` : `No ${a.status === 'all' ? '' : `${a.status} `}alerts match {c0}`,
      facts: list.slice(0, 8).map(
        (r, i) =>
          `#${r.a.id} ${r.a.severity} · ${r.a.status}${r.ackedBy ? ` by ${r.ackedBy}` : ''} · ${r.service} · "${clip(r.a.summary, 90)}" · ${fmtTime(r.a.createdAt.getTime(), tz, true)} (${ago(r.a.createdAt.getTime(), tc.now)})${i < 5 ? ` {c${i + 1}}` : ''}`,
      ),
      data: list.map((r) => ({
        id: r.a.id,
        summary: r.a.summary,
        severity: r.a.severity,
        status: r.a.status,
        service: r.service,
        source: r.a.source,
        monitorId: r.a.monitorId,
        acknowledgedBy: r.ackedBy,
        createdAt: r.a.createdAt.toISOString(),
        dedupCount: r.a.dedupCount,
      })),
      citations,
      next: list[0] ? [{ tool: 'get_alert', args: { id: list[0].a.id } }] : [],
    };
  },
});

const getAlert = defineTool({
  name: 'get_alert',
  title: 'Get alert',
  kind: 'read',
  role: 'viewer',
  description: 'Full detail of one alert: summary, details, status history, the monitor that fired it, linked incidents and the telemetry services involved.',
  schema: z.object({ id: z.coerce.number().int().positive().describe('Alert number, e.g. 12') }),
  async run(tc, a) {
    const [row] = await tc.ctx.db
      .select({ a: alerts, service: services.name, ackedBy: users.name })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(users, eq(users.id, alerts.acknowledgedBy))
      .where(eq(alerts.id, a.id));
    if (!row) throw new ToolError(`Alert #${a.id} does not exist`);
    const al = row.a;
    const [monitor] = al.monitorId
      ? await tc.ctx.db
          .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, lastMessage: monitors.lastMessage, config: monitors.config })
          .from(monitors)
          .where(eq(monitors.id, al.monitorId))
      : [];
    const log = await tc.ctx.db
      .select({ event: alertLogs.event, message: alertLogs.message, at: alertLogs.createdAt, user: users.name })
      .from(alertLogs)
      .leftJoin(users, eq(users.id, alertLogs.userId))
      .where(eq(alertLogs.alertId, al.id))
      .orderBy(desc(alertLogs.createdAt))
      .limit(12);
    const linked = await listIncidents(tc.ctx, viewerOf(tc), { alertId: al.id }, { limit: 3 });
    const telemetry = await telemetryServicesFor(tc.ctx, { serviceIds: [al.serviceId], meta: al.meta, monitorConfig: monitor?.config ?? null, texts: [al.summary, al.details] });
    const tz = tc.user.timezone;
    const citations: ToolCitation[] = [{ kind: 'alert', title: `Alert #${al.id}: ${clip(al.summary, 80)}`, url: urls.alert(al.id) }];
    if (monitor) citations.push({ kind: 'monitor', title: `Monitor: ${monitor.name}`, url: urls.monitor(monitor.id) });
    for (const i of linked) citations.push({ kind: 'incident', title: `${keyOf(i)}: ${clip(i.title, 80)}`, url: urls.incident(keyOf(i)) });
    const facts = [
      `#${al.id} "${clip(al.summary, 120)}" — ${al.severity}, ${al.status}${row.ackedBy ? ` (acknowledged by ${row.ackedBy})` : ''}, on-call service ${row.service}, opened ${fmtTime(al.createdAt.getTime(), tz, true)} (${ago(al.createdAt.getTime(), tc.now)}) {c0}`,
    ];
    if (al.details) facts.push(`Details: ${clip(al.details, 300)} {c0}`);
    if (al.dedupCount) facts.push(`Re-fired ${plural(al.dedupCount, 'time')} since it opened {c0}`);
    if (monitor) facts.push(`Fired by ${monitor.type} monitor "${monitor.name}", now ${monitor.status}${monitor.lastMessage ? `: ${clip(monitor.lastMessage, 120)}` : ''} {c1}`);
    linked.forEach((i, n) => facts.push(`Linked incident ${keyOf(i)} "${clip(i.title, 80)}" (${i.severity}, ${i.state ?? 'active'}) {c${(monitor ? 2 : 1) + n}}`));
    if (telemetry.length) facts.push(`Telemetry services involved: ${telemetry.join(', ')}`);
    return {
      summary: `Alert #${al.id} is ${al.status} (${al.severity}) on ${row.service} {c0}`,
      facts,
      data: {
        id: al.id,
        summary: al.summary,
        details: clip(al.details, 1500),
        severity: al.severity,
        status: al.status,
        source: al.source,
        service: row.service,
        serviceId: al.serviceId,
        telemetryServices: telemetry,
        acknowledgedBy: row.ackedBy,
        createdAt: al.createdAt.toISOString(),
        acknowledgedAt: al.acknowledgedAt?.toISOString() ?? null,
        resolvedAt: al.resolvedAt?.toISOString() ?? null,
        meta: al.meta,
        monitor: monitor ? { id: monitor.id, name: monitor.name, type: monitor.type, status: monitor.status, lastMessage: monitor.lastMessage } : null,
        incidents: linked.map((i) => ({ key: keyOf(i), title: i.title, severity: i.severity, state: i.state })),
        log: log.map((l) => ({ at: l.at.toISOString(), event: l.event, message: clip(l.message, 200), user: l.user })),
      },
      citations,
      next: telemetry[0] ? [{ tool: 'get_service', args: { name: telemetry[0] } }] : [],
    };
  },
});

// ------------------------------------------------------------------------------------------ incidents

const listIncidentsTool = defineTool({
  name: 'list_incidents',
  title: 'List incidents',
  kind: 'read',
  role: 'viewer',
  description: 'Lists incidents (open by default) with severity (SEV-1 is worst), state and commander. Private incidents are only listed for their members.',
  schema: z.object({
    status: z.enum(['open', 'resolved', 'all']).default('open'),
    severity: z.enum(['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4', 'SEV-5']).optional(),
    q: z.string().max(200).optional().describe('Text in the title or summary'),
    limit: z.number().int().min(1).max(25).default(10),
  }),
  async run(tc, a) {
    const list = await listIncidents(
      tc.ctx,
      viewerOf(tc),
      { ...(a.status === 'all' ? {} : { status: a.status }), ...(a.severity ? { severities: [a.severity] } : {}), ...(a.q ? { q: a.q } : {}) },
      { limit: a.limit, sort: a.status === 'open' ? 'severity' : 'newest' },
    );
    const tz = tc.user.timezone;
    return {
      summary: list.length ? `${plural(list.length, `${a.status === 'all' ? '' : `${a.status} `}incident`)} {c0}` : `No ${a.status === 'all' ? '' : `${a.status} `}incidents {c0}`,
      facts: list
        .slice(0, 8)
        .map(
          (i, n) =>
            `${keyOf(i)} "${clip(i.title, 90)}" — ${i.severity}, ${i.state ?? 'active'}, declared ${fmtTime(i.createdAt.getTime(), tz, true)}${i.resolvedAt ? `, resolved after ${fmtDuration(i.resolvedAt.getTime() - i.createdAt.getTime())}` : ''}${n < 5 ? ` {c${n + 1}}` : ''}`,
        ),
      data: list.map((i) => ({ key: keyOf(i), title: i.title, severity: i.severity, state: i.state, status: i.status, createdAt: i.createdAt.toISOString(), resolvedAt: i.resolvedAt?.toISOString() ?? null })),
      citations: [{ kind: 'incident', title: 'Incidents', url: urls.incidents() }, ...list.slice(0, 5).map((i) => ({ kind: 'incident' as const, title: `${keyOf(i)}: ${clip(i.title, 80)}`, url: urls.incident(keyOf(i)) }))],
      next: list.length === 1 ? [{ tool: 'get_incident', args: { ref: keyOf(list[0]!) } }] : [],
    };
  },
});

const getIncident = defineTool({
  name: 'get_incident',
  title: 'Get incident',
  kind: 'read',
  role: 'viewer',
  description: 'Full detail of an incident: severity, state, commander, impacted services, linked alerts and monitors, summary, root cause and the latest timeline entries.',
  schema: z.object({ ref: z.string().min(1).max(64).describe('Incident key such as "INC-7" or its number') }),
  async run(tc, a) {
    let row;
    try {
      row = await loadVisible(tc.ctx, a.ref, viewerOf(tc));
    } catch {
      throw new ToolError(`Incident ${a.ref} was not found`);
    }
    const d = await serializeDetail(tc.ctx, row);
    const timeline = (await loadTimeline(tc.ctx, row.id)) as Array<{ type: string; body: string; at: string; author: { name: string } | null; system: boolean }>;
    const recent = timeline.slice(-12);
    const tz = tc.user.timezone;
    const declared = new Date(d.declaredAt ?? d.createdAt).getTime();
    const citations: ToolCitation[] = [
      { kind: 'incident', title: `${d.key}: ${clip(d.title, 80)}`, url: urls.incident(d.key) },
      ...d.alerts.slice(0, 3).map((al) => ({ kind: 'alert' as const, title: `Alert #${al.id}: ${clip(al.summary, 80)}`, url: urls.alert(al.id) })),
      ...d.monitors.slice(0, 2).map((m) => ({ kind: 'monitor' as const, title: `Monitor: ${m.name}`, url: urls.monitor(m.id) })),
    ];
    const facts = [
      `${d.key} "${d.title}" — ${d.severity}, ${d.state}${d.commander ? `, commander ${d.commander.name}` : ''}, declared ${fmtTime(declared, tz, true)} (${ago(declared, tc.now)})${d.resolvedAt ? `, resolved after ${fmtDuration(new Date(d.resolvedAt).getTime() - declared)}` : ''} {c0}`,
    ];
    if (d.services.length) facts.push(`Impacted services: ${d.services.map((s) => s.name).join(', ')} {c0}`);
    if (d.summary) facts.push(`Summary: ${clip(d.summary, 300)} {c0}`);
    if (d.rootCause) facts.push(`Root cause: ${clip(d.rootCause, 300)} {c0}`);
    d.alerts.slice(0, 3).forEach((al, i) => facts.push(`Linked alert #${al.id} "${clip(al.summary, 80)}" (${al.status}) {c${i + 1}}`));
    const notes = recent.filter((e) => !e.system).slice(-3);
    for (const n of notes) facts.push(`Note ${fmtTime(new Date(n.at).getTime(), tz)}${n.author ? ` by ${n.author.name}` : ''}: ${noteLine(n.body, 160)} {c0}`);
    const telemetry = await telemetryServicesFor(tc.ctx, { serviceIds: d.serviceIds, tags: d.tags, texts: [d.title, d.summary] });
    return {
      summary: `${d.key} is ${d.state} (${d.severity}): ${clip(d.title, 80)} {c0}`,
      facts,
      data: {
        key: d.key,
        title: d.title,
        severity: d.severity,
        state: d.state,
        status: d.status,
        commander: d.commander?.name ?? null,
        services: d.services.map((s) => s.name),
        telemetryServices: telemetry,
        tags: d.tags,
        summary: clip(d.summary, 1500),
        rootCause: clip(d.rootCause, 1500),
        declaredAt: d.declaredAt,
        resolvedAt: d.resolvedAt,
        alerts: d.alerts.map((al) => ({ id: al.id, summary: al.summary, status: al.status, severity: al.severity, service: al.serviceName })),
        monitors: d.monitors.map((m) => ({ id: m.id, name: m.name, type: m.type, status: m.status })),
        timeline: recent.map((e) => ({ at: e.at, type: e.type, body: clip(e.body, 240), author: e.author?.name ?? null })),
      },
      citations,
      next: telemetry[0] ? [{ tool: 'get_service', args: { name: telemetry[0] } }] : [],
    };
  },
});

const similarTool = defineTool({
  name: 'find_similar_incidents',
  title: 'Find similar incidents',
  kind: 'read',
  role: 'viewer',
  description: 'Finds past incidents similar to an incident (by key) or to a description, with how they were resolved. Useful to reuse earlier fixes.',
  schema: z.object({
    ref: z.string().max(64).optional().describe('Incident key to compare with'),
    text: z.string().max(1000).optional().describe('Description of the problem when there is no incident'),
    limit: z.number().int().min(1).max(10).default(5),
  }),
  async run(tc, a) {
    if (!a.ref && !a.text) throw new ToolError('Give an incident key or a description');
    const res = await similarIncidents(tc.ctx, viewerOf(tc), { ref: a.ref, text: a.text, limit: a.limit });
    const tz = tc.user.timezone;
    return {
      summary: res.length ? `${plural(res.length, 'similar past incident')} found` : 'No similar past incidents',
      facts: res.map(
        (s, i) =>
          `${s.key} "${clip(s.title, 80)}" (${Math.round(s.similarity * 100)}% similar, ${fmtTime(s.createdAt, tz, true)}${s.durationMs ? `, resolved in ${fmtDuration(s.durationMs)}` : ''})${s.rootCause ? ` — root cause: ${clip(s.rootCause, 160)}` : ''} {c${i}}`,
      ),
      insight: res[0]?.rootCause ? `A similar incident (${res[0].key}) was caused by: ${clip(res[0].rootCause, 160)} {c0}` : undefined,
      data: res.map((s) => ({ ...s, createdAt: new Date(s.createdAt).toISOString() })),
      citations: res.map((s) => ({ kind: 'incident' as const, title: `${s.key}: ${clip(s.title, 80)}`, url: urls.incident(s.key) })),
    };
  },
});

// ------------------------------------------------------------------------------------------ services + on-call

const getService = defineTool({
  name: 'get_service',
  title: 'Service health',
  kind: 'read',
  role: 'viewer',
  description:
    'Health of a service: request rate, error rate and latency percentiles from traces, upstream/downstream dependencies with their error rates, ownership (team, runbook, repo), who is on call, recent deployments and SLOs. Accepts a telemetry service name (e.g. "checkout") or an on-call service name.',
  schema: z.object({ name: z.string().min(1).max(200), ...rangeFields }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR, 7 * DAY);
    const known = await knownServices(tc.ctx, tc.now);
    const lower = a.name.toLowerCase();
    const telemetry = known.find((s) => s.toLowerCase() === lower) ?? known.find((s) => s.toLowerCase().includes(lower) || lower.includes(s.toLowerCase())) ?? null;
    const [oncallSvc] = await tc.ctx.db
      .select({ id: services.id, name: services.name, description: services.description })
      .from(services)
      .where(ilike(services.name, `%${likeEscape(a.name)}%`))
      .limit(1);
    if (!telemetry && !oncallSvc) throw new ToolError(`No service named "${a.name}". Known services: ${known.slice(0, 20).join(', ') || 'none yet'}`);
    const citations: ToolCitation[] = [];
    const facts: string[] = [];
    const data: Record<string, unknown> = { service: telemetry ?? oncallSvc?.name };
    let insight: string | undefined;
    if (telemetry) {
      const ci = citations.push({ kind: 'service', title: `APM: ${telemetry}`, url: urls.apmService(telemetry, r) }) - 1;
      try {
        const stats = await apmStats(tc.ctx, { service: telemetry, from: r.from, to: r.to });
        const t = stats.totals;
        data.totals = { requests: t.requests, rps: t.rps, errors: t.errors, errorRate: t.errorRate, avgMs: t.avgMs, p50: t.p50, p95: t.p95, p99: t.p99 };
        facts.push(
          `${telemetry}: ${fmtNum(t.requests)} requests (${fmtNum(t.rps)}/s), ${fmtPct(t.errorRate)} errors (${fmtNum(t.errors)}), p50 ${fmtDuration(t.p50)}, p95 ${fmtDuration(t.p95)}, p99 ${fmtDuration(t.p99)} over the last ${fmtDuration(r.to - r.from)} {c${ci}}`,
        );
        if (t.errorRate >= 5) insight = `${telemetry} is failing ${fmtPct(t.errorRate)} of requests {c${ci}}`;
      } catch {
        facts.push(`${telemetry}: no trace data in this window {c${ci}}`);
      }
      try {
        const deps = await serviceDependencies(tc.ctx, { service: telemetry, from: r.from, to: r.to });
        const di = citations.push({ kind: 'service', title: 'Service map', url: urls.serviceMap() }) - 1;
        const fmtDep = (d: (typeof deps.downstream)[number]) => `${d.name} (${fmtNum(d.calls)} calls, ${fmtPct(d.errorRate)} errors${d.avgMs !== null ? `, avg ${fmtDuration(d.avgMs)}` : ''})`;
        if (deps.downstream.length) facts.push(`Calls: ${deps.downstream.slice(0, 5).map(fmtDep).join(', ')} {c${di}}`);
        if (deps.upstream.length) facts.push(`Called by: ${deps.upstream.slice(0, 5).map(fmtDep).join(', ')} {c${di}}`);
        const bad = [...deps.downstream].filter((d) => d.calls >= 5).sort((x, y) => y.errorRate - x.errorRate)[0];
        if (bad && bad.errorRate >= 5) insight = `Its dependency ${bad.name} is failing ${fmtPct(bad.errorRate)} of calls {c${di}}`;
        data.dependencies = {
          downstream: deps.downstream.slice(0, 10).map((d) => ({ name: d.name, type: d.type, calls: d.calls, errorRate: d.errorRate, avgMs: d.avgMs })),
          upstream: deps.upstream.slice(0, 10).map((d) => ({ name: d.name, type: d.type, calls: d.calls, errorRate: d.errorRate, avgMs: d.avgMs })),
        };
      } catch {
        // no map data
      }
      const def = await getServiceDefinition(tc.ctx, telemetry).catch(() => null);
      if (def) {
        data.ownership = { team: def.team, tier: def.tier, runbookUrl: def.runbookUrl, repoUrl: def.repoUrl, chatChannel: def.chatChannel, oncallService: def.oncallServiceName, oncallServiceId: def.oncallServiceId };
        const bits = [def.team && `team ${def.team}`, def.tier && `tier ${def.tier}`, def.chatChannel && `chat ${def.chatChannel}`, def.runbookUrl && `runbook ${def.runbookUrl}`].filter(Boolean);
        if (bits.length) facts.push(`Ownership: ${bits.join(', ')} {c${ci}}`);
        if (def.oncallServiceId) {
          const now = await onCallNow(tc.ctx, def.oncallServiceId, new Date(tc.now)).catch(() => null);
          if (now) {
            const oi = citations.push({ kind: 'oncall', title: `On-call service: ${now.serviceName}`, url: urls.oncallService(now.serviceId) }) - 1;
            facts.push(`On call (${now.serviceName}): ${now.users.map((u) => u.name).join(', ') || 'nobody'}; ${plural(now.openAlerts, 'open alert')} {c${oi}}`);
            data.onCall = { service: now.serviceName, users: now.users.map((u) => u.name), openAlerts: now.openAlerts };
          }
        }
      }
    }
    if (telemetry) {
      const win = { from: tc.now - DAY, to: tc.now };
      const ev = await listChangeEvents(tc.ctx, { ...win, service: telemetry, kinds: ['deployment'], limit: 3 }).catch(() => null);
      if (ev?.events.length) {
        const ei = citations.push({ kind: 'events', title: `Deployments: ${telemetry}`, url: urls.events({ service: telemetry, kind: 'deployment' }, win) }) - 1;
        facts.push(`Recent deployments: ${ev.events.map((e) => `${e.version ?? clip(e.title, 50)} ${ago(e.ts, tc.now)}`).join(', ')} {c${ei}}`);
        data.deployments = ev.events.map((e) => ({ ts: new Date(e.ts).toISOString(), title: e.title, version: e.version, author: e.author }));
      }
    }
    const oncallId = (data.ownership as { oncallServiceId?: string } | undefined)?.oncallServiceId ?? oncallSvc?.id ?? null;
    if (oncallId) {
      const sl = await tc.ctx.db.select().from(slos).where(eq(slos.serviceId, oncallId)).limit(3);
      const out = [];
      for (const s of sl) {
        const st = await computeSlo(tc.ctx.db, s, new Date(tc.now)).catch(() => null);
        const si = citations.push({ kind: 'slo', title: `SLO: ${s.name}`, url: urls.slo(s.id) }) - 1;
        facts.push(`SLO ${s.name}: ${st?.sli === null || !st ? 'no data' : `${fmtPct(st.sli, 3)} vs ${s.target}%`}${st?.budgetRemaining !== null && st ? `, ${budgetPhrase(st.budgetRemaining)}` : ''} {c${si}}`);
        out.push({ name: s.name, target: s.target, sli: st?.sli ?? null, budgetRemaining: st?.budgetRemaining ?? null });
      }
      if (out.length) data.slos = out;
    }
    if (oncallSvc && !data.onCall) {
      const now = await onCallNow(tc.ctx, oncallSvc.id, new Date(tc.now)).catch(() => null);
      const oi = citations.push({ kind: 'oncall', title: `On-call service: ${oncallSvc.name}`, url: urls.oncallService(oncallSvc.id) }) - 1;
      if (now) {
        facts.push(`On call (${now.serviceName}): ${now.users.map((u) => u.name).join(', ') || 'nobody'}; ${plural(now.openAlerts, 'open alert')} {c${oi}}`);
        data.onCall = { service: now.serviceName, users: now.users.map((u) => u.name), openAlerts: now.openAlerts };
      }
    }
    return {
      summary: facts[0] ?? `Service ${a.name}`,
      facts: facts.slice(1),
      insight,
      data,
      citations,
      next: telemetry ? [{ tool: 'find_traces', args: { service: telemetry, errors: true } }] : [],
    };
  },
});

const SERVICE_SORTS = {
  errors: { label: 'errors', value: (s: ApmServiceSummary) => s.errors },
  error_rate: { label: 'error rate', value: (s: ApmServiceSummary) => s.errorRate },
  latency: { label: 'p95 latency', value: (s: ApmServiceSummary) => s.p95 ?? -1 },
  requests: { label: 'traffic', value: (s: ApmServiceSummary) => s.requests },
} as const;

const listServicesTool = defineTool({
  name: 'list_services',
  title: 'Services',
  kind: 'read',
  role: 'viewer',
  description:
    'Instrumented services ranked by errors, error rate, p95 latency or traffic over a time range, with who is on call for each. Use for questions such as "which services have the most errors?", "what is slowest?" or "what are the busiest services?".',
  schema: z.object({
    sort: z.enum(['errors', 'error_rate', 'latency', 'requests']).default('errors'),
    limit: z.number().int().min(1).max(20).default(6),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR, 7 * DAY);
    const span = fmtDuration(r.to - r.from);
    const sort = SERVICE_SORTS[a.sort];
    const active = (await listServices(tc.ctx, { from: r.from, to: r.to })).filter((s) => s.requests > 0);
    const ranked = [...active].sort((x, y) => sort.value(y) - sort.value(x) || y.requests - x.requests).slice(0, a.limit);
    const citations: ToolCitation[] = [{ kind: 'service', title: `APM services (last ${span})`, url: urls.apmServices() }];
    if (!ranked.length) return { summary: `No instrumented service handled requests in the last ${span} {c0}`, data: [], citations };
    const onCall = new Map<string, string[]>();
    await Promise.all(
      ranked.map(async (s) => {
        const def = await getServiceDefinition(tc.ctx, s.service).catch(() => null);
        let id = def?.oncallServiceId ?? null;
        if (!id) {
          const [svc] = await tc.ctx.db.select({ id: services.id }).from(services).where(ilike(services.name, likeEscape(s.service))).limit(1);
          id = svc?.id ?? null;
        }
        const now = id ? await onCallNow(tc.ctx, id, new Date(tc.now)).catch(() => null) : null;
        if (now) onCall.set(s.service, now.users.map((u) => u.name));
      }),
    );
    const facts = ranked.map((s) => {
      const ci = citations.push({ kind: 'service', title: `APM: ${s.service}`, url: urls.apmService(s.service, r) }) - 1;
      const who = onCall.get(s.service);
      return `${s.service}: ${fmtNum(s.errors)} errors in ${fmtNum(s.requests)} requests (${fmtPct(s.errorRate)}), p95 ${fmtDuration(s.p95)}${who ? `; on call: ${who.join(', ') || 'nobody'}` : ''} {c${ci}}`;
    });
    const top = ranked[0]!;
    const insight =
      a.sort === 'latency'
        ? top.p95 !== null
          ? `${top.service} is the slowest, with a p95 of ${fmtDuration(top.p95)} {c1}`
          : undefined
        : a.sort === 'requests'
          ? `${top.service} is the busiest, with ${fmtNum(top.requests)} requests (${fmtNum(top.rps)}/s) {c1}`
          : top.errors > 0
            ? `${top.service} has the ${a.sort === 'errors' ? 'most errors' : 'highest error rate'}: ${fmtNum(top.errors)} of ${fmtNum(top.requests)} requests failed (${fmtPct(top.errorRate)}) {c1}`
            : undefined;
    const noErrors = (a.sort === 'errors' || a.sort === 'error_rate') && top.errors === 0;
    return {
      summary: `${plural(active.length, 'service')} handled requests in the last ${span}${
        noErrors ? ' and none returned errors' : ranked.length < active.length ? `; the top ${ranked.length} by ${sort.label}` : `, ranked by ${sort.label}`
      } {c0}`,
      facts,
      insight,
      data: ranked.map((s) => ({ service: s.service, requests: s.requests, rps: s.rps, errors: s.errors, errorRate: s.errorRate, p50: s.p50, p95: s.p95, p99: s.p99, onCall: onCall.get(s.service) ?? null })),
      citations,
      next: top.errors > 0 ? [{ tool: 'get_service', args: { name: top.service } }] : [],
    };
  },
});

const getOnCall = defineTool({
  name: 'get_oncall',
  title: 'Who is on call',
  kind: 'read',
  role: 'viewer',
  description: 'Who is on call right now, per schedule, or for one service (telemetry or on-call service name).',
  schema: z.object({ service: z.string().max(200).optional() }),
  async run(tc, a) {
    if (a.service) {
      let serviceId: string | null = null;
      const def = await getServiceDefinition(tc.ctx, a.service).catch(() => null);
      if (def?.oncallServiceId) serviceId = def.oncallServiceId;
      if (!serviceId) {
        const [svc] = await tc.ctx.db
          .select({ id: services.id })
          .from(services)
          .where(ilike(services.name, `%${likeEscape(a.service)}%`))
          .limit(1);
        serviceId = svc?.id ?? null;
      }
      if (serviceId) {
        const now = await onCallNow(tc.ctx, serviceId, new Date(tc.now));
        if (now) {
          return {
            summary: `${now.users.map((u) => u.name).join(', ') || 'Nobody'} on call for ${now.serviceName}${now.policyName ? ` (policy ${now.policyName})` : ''} {c0}`,
            facts: now.schedules.map((s, i) => `Schedule ${s.name}: ${s.users.join(', ') || 'nobody'} {c${i + 1}}`),
            data: now,
            citations: [
              { kind: 'oncall', title: `On-call service: ${now.serviceName}`, url: urls.oncallService(now.serviceId) },
              ...now.schedules.map((s) => ({ kind: 'oncall' as const, title: `Schedule: ${s.name}`, url: urls.schedule(s.id) })),
            ],
          };
        }
      }
    }
    const list = await currentOnCall(tc);
    return {
      summary: list.length ? `On call now across ${plural(list.length, 'schedule')} {c0}` : 'No on-call schedules are configured {c0}',
      facts: list.slice(0, 10).map((s, i) => `${s.scheduleName}: ${s.users.map((u) => u.name).join(', ') || 'nobody'}${i < 5 ? ` {c${i + 1}}` : ''}`),
      data: list.map((s) => ({ schedule: s.scheduleName, users: s.users.map((u) => u.name) })),
      citations: [{ kind: 'oncall', title: 'Who is on call', url: urls.oncall() }, ...list.slice(0, 5).map((s) => ({ kind: 'oncall' as const, title: `Schedule: ${s.scheduleName}`, url: urls.schedule(s.scheduleId) }))],
    };
  },
});

// ------------------------------------------------------------------------------------------ monitors + SLOs

const listMonitorsTool = defineTool({
  name: 'list_monitors',
  title: 'List monitors',
  kind: 'read',
  role: 'viewer',
  description: 'Lists monitors (uptime, API, browser/synthetic, TLS certificate, metric, log and APM monitors) with their status and last result.',
  schema: z.object({
    status: z.enum(['problems', 'down', 'degraded', 'up', 'paused', 'all']).default('all').describe('problems = down or degraded'),
    type: z.string().max(30).optional().describe('http, tcp, dns, ping, tls, heartbeat, api, browser, metric, log, apm…'),
    q: z.string().max(200).optional().describe('Text in the name'),
    limit: z.number().int().min(1).max(30).default(15),
  }),
  async run(tc, a) {
    const conds: SQL[] = [];
    if (a.status === 'problems') conds.push(inArray(monitors.status, ['down', 'degraded']));
    else if (a.status !== 'all') conds.push(eq(monitors.status, a.status));
    if (a.type) conds.push(eq(monitors.type, a.type));
    if (a.q) conds.push(ilike(monitors.name, `%${likeEscape(a.q)}%`));
    const list = await tc.ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, lastMessage: monitors.lastMessage, lastLatencyMs: monitors.lastLatencyMs, since: monitors.statusChangedAt })
      .from(monitors)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(sql`case ${monitors.status} when 'down' then 0 when 'degraded' then 1 when 'pending' then 2 else 3 end`, asc(monitors.name))
      .limit(a.limit);
    return {
      summary: list.length ? `${plural(list.length, 'monitor')}${a.status === 'all' ? '' : ` ${a.status}`} {c0}` : 'No monitors match {c0}',
      facts: list.slice(0, 10).map(
        (m, i) =>
          `"${m.name}" (${m.type}) ${m.status} since ${ago(m.since.getTime(), tc.now)}${m.lastLatencyMs !== null ? `, ${fmtDuration(m.lastLatencyMs)}` : ''}${m.lastMessage && m.status !== 'up' ? ` — ${clip(m.lastMessage, 100)}` : ''}${i < 5 ? ` {c${i + 1}}` : ''}`,
      ),
      data: list.map((m) => ({ ...m, since: m.since.toISOString() })),
      citations: [{ kind: 'monitor', title: 'Monitors', url: urls.monitors() }, ...list.slice(0, 5).map((m) => ({ kind: 'monitor' as const, title: `Monitor: ${m.name}`, url: urls.monitor(m.id) }))],
    };
  },
});

const getSlos = defineTool({
  name: 'get_slos',
  title: 'SLO status',
  kind: 'read',
  role: 'viewer',
  description: 'Service level objectives with their current SLI, target, error budget remaining and burn rates.',
  schema: z.object({ q: z.string().max(200).optional().describe('Text in the SLO name') }),
  async run(tc, a) {
    const list = await tc.ctx.db
      .select()
      .from(slos)
      .where(a.q ? ilike(slos.name, `%${likeEscape(a.q)}%`) : undefined)
      .orderBy(asc(slos.name))
      .limit(20);
    const out = [];
    for (const s of list) {
      const st = await computeSlo(tc.ctx.db, s, new Date(tc.now)).catch(() => null);
      out.push({ id: s.id, name: s.name, target: s.target, windowDays: s.windowDays, sli: st?.sli ?? null, budgetRemaining: st?.budgetRemaining ?? null, burnRate1h: st?.burnRate1h ?? null });
    }
    const atRisk = out.filter((s) => s.budgetRemaining !== null && s.budgetRemaining < 0.25);
    return {
      summary: out.length ? `${plural(out.length, 'SLO')}, ${atRisk.length} at risk {c0}` : 'No SLOs are defined {c0}',
      facts: out.slice(0, 10).map(
        (s, i) =>
          `${s.name}: SLI ${s.sli === null ? 'n/a' : fmtPct(s.sli, 3)} vs target ${s.target}% (${s.windowDays}d), ${s.budgetRemaining === null ? 'error budget n/a' : budgetPhrase(s.budgetRemaining)}${s.burnRate1h !== null ? `, 1h burn ${s.burnRate1h.toFixed(1)}×` : ''}${i < 5 ? ` {c${i + 1}}` : ''}`,
      ),
      data: out,
      citations: [{ kind: 'slo', title: 'SLOs', url: urls.slos() }, ...out.slice(0, 5).map((s) => ({ kind: 'slo' as const, title: `SLO: ${s.name}`, url: urls.slo(s.id) }))],
    };
  },
});

// ------------------------------------------------------------------------------------------ metrics

const listMetrics = defineTool({
  name: 'list_metrics',
  title: 'Find metrics',
  kind: 'read',
  role: 'viewer',
  description: 'Finds metric names (with type and unit) that reported data recently. Use before query_metrics when you do not know the exact metric name.',
  schema: z.object({ q: z.string().max(200).optional().describe('Part of the name, e.g. "cpu", "http.server", or a glob "system.*"'), limit: z.number().int().min(1).max(50).default(20) }),
  async run(tc, a) {
    let list = await listMetricNames(tc.ctx, { q: a.q, limit: a.limit });
    if (!list.length && a.q && a.q.includes(' ')) list = await listMetricNames(tc.ctx, { q: a.q.split(/\s+/)[0], limit: a.limit });
    const r = rangeOf(tc, {}, HOUR);
    const first = list[0];
    return {
      summary: list.length ? `${plural(list.length, 'metric')} match${a.q ? ` "${a.q}"` : ''}` : `No metrics match${a.q ? ` "${a.q}"` : ''}`,
      facts: list.slice(0, 12).map((m, i) => `${m.name} (${m.type}${m.unit ? `, ${m.unit}` : ''})${i === 0 ? ' {c0}' : ''}`),
      data: list,
      citations: first ? [{ kind: 'metrics', title: `Metric: ${first.name}`, url: urls.metrics(`avg:${first.name}{*}`, r) }] : [],
      next: first ? [{ tool: 'query_metrics', args: { query: `${first.type === 'count' || first.type === 'rate' ? 'sum' : 'avg'}:${first.name}{*}` } }] : [],
    };
  },
});

const queryMetrics = defineTool({
  name: 'query_metrics',
  title: 'Query time series',
  kind: 'read',
  role: 'viewer',
  description:
    'Runs a time-series query and returns per-series stats (avg, min, max, last, recent change). source=metrics takes a metric expression such as "avg:system.cpu.user{env:prod} by {host}"; source=logs or spans takes a search ("service:checkout status:error") with an optional measure (count, avg/p95/p99 of a field such as @duration, error_rate) and groupBy fields.',
  schema: z.object({
    query: z.string().max(2000),
    source: z.enum(['metrics', 'logs', 'spans']).default('metrics'),
    measure: z
      .object({ agg: z.enum(['count', 'cardinality', 'sum', 'avg', 'min', 'max', 'p50', 'p75', 'p90', 'p95', 'p99', 'error_rate']), field: z.string().max(200).optional() })
      .optional()
      .describe('logs/spans only; defaults to count'),
    groupBy: z.array(z.string().max(200)).max(3).optional().describe('logs/spans only, e.g. ["service"]'),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR);
    if (a.source === 'metrics') {
      const parsed = tryParseMetricExpression(a.query);
      if (!parsed.ok) throw new ToolError(`Invalid metric query: ${parsed.error}`);
    }
    const res = await runTelemetryQuery(
      tc.ctx,
      { source: a.source as QuerySource, query: a.query, ...(a.source !== 'metrics' ? { groupBy: a.groupBy ?? [], measure: (a.measure as Measure | undefined) ?? { agg: 'count' }, entryOnly: a.source === 'spans' } : {}) },
      { from: r.from, to: r.to, maxPoints: 60 },
    );
    const series = res.series
      .map((s) => ({ label: s.label, group: s.group, unit: s.unit ?? null, stats: seriesStats(s.points) }))
      .filter((s) => s.stats)
      .sort((x, y) => (y.stats!.avg ?? 0) - (x.stats!.avg ?? 0));
    const url =
      a.source === 'metrics'
        ? urls.metrics(a.query, r)
        : a.source === 'logs'
          ? urls.logs(a.query, r)
          : urls.traces(a.query, r, { view: 'timeseries', ...(a.measure ? { agg: a.measure.field ? `${a.measure.agg}:${a.measure.field}` : a.measure.agg } : {}) });
    const unit = (u: string | null) => (u ? ` ${u}` : '');
    let insight: string | undefined;
    const facts = series.slice(0, 8).map((s) => {
      const st = s.stats!;
      const change = st.before && st.recent !== null && st.before > 0 ? st.recent / st.before : null;
      if (!insight && change !== null && (change >= 2 || change <= 0.5) && st.points >= 8)
        insight = `${s.label} ${change >= 2 ? 'rose' : 'fell'} ${change >= 2 ? `${change.toFixed(1)}×` : `to ${Math.round(change * 100)}%`} in the most recent quarter of the window {c0}`;
      return `${s.label}: avg ${fmtNum(st.avg)}${unit(s.unit)}, max ${fmtNum(st.max)}, last ${fmtNum(st.last)}${change !== null && Math.abs(change - 1) >= 0.25 ? ` (recent ${change > 1 ? '+' : ''}${Math.round((change - 1) * 100)}%)` : ''} {c0}`;
    });
    return {
      summary: series.length
        ? `${plural(series.length, 'series')} for ${a.source === 'metrics' ? a.query : `${a.measure?.agg ?? 'count'} of ${a.source} "${a.query || '*'}"`} over ${fmtDuration(r.to - r.from)} {c0}`
        : `No data for ${a.query || '*'} in the last ${fmtDuration(r.to - r.from)} {c0}`,
      facts,
      insight,
      data: { from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString(), step: res.step, warnings: res.warnings, series: series.slice(0, 20) },
      citations: [{ kind: 'metrics', title: a.source === 'metrics' ? `Metrics: ${clip(a.query, 80)}` : `${a.source === 'logs' ? 'Log' : 'Span'} analytics: ${clip(a.query || '*', 80)}`, url }],
    };
  },
});

// ------------------------------------------------------------------------------------------ logs

const searchLogsTool = defineTool({
  name: 'search_logs',
  title: 'Search logs',
  kind: 'read',
  role: 'viewer',
  description:
    'Searches logs and groups them into patterns. Query syntax: service:checkout status:error host:web-* @http.status_code:>=500 "exact phrase" -env:dev. Returns the newest matching lines and the top message patterns with counts.',
  schema: z.object({
    query: z.string().max(2000).describe('Log search, e.g. "service:checkout status:error"'),
    limit: z.number().int().min(1).max(50).default(15),
    patterns: z.boolean().default(true),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR, 7 * DAY);
    let res;
    try {
      res = await searchLogs(tc.ctx, { query: a.query, from: r.from, to: r.to, limit: a.limit });
    } catch (err) {
      throw new ToolError(`Invalid log query: ${(err as Error).message}`);
    }
    const pats = a.patterns ? await logPatterns(tc.ctx, { query: a.query, from: r.from, to: r.to, limit: 6, sampleSize: 3000 }).catch(() => null) : null;
    const statuses: Record<string, number> = {};
    for (const l of res.logs) statuses[l.status] = (statuses[l.status] ?? 0) + 1;
    const svc = [...new Set(res.logs.map((l) => l.service).filter(Boolean))];
    const citations: ToolCitation[] = [{ kind: 'logs', title: `Logs: ${clip(a.query || '*', 80)}`, url: urls.logs(a.query, r) }];
    const facts: string[] = [];
    let insight: string | undefined;
    if (pats && pats.patterns.length) {
      citations.push({ kind: 'logs', title: `Log patterns: ${clip(a.query || '*', 80)}`, url: urls.patterns(a.query, r) });
      for (const p of pats.patterns.slice(0, 5))
        facts.push(`${fmtNum(p.count)}× "${clip(p.template, 140)}"${p.services.length ? ` (${p.services.slice(0, 3).join(', ')})` : ''}, first seen ${fmtTime(new Date(p.firstSeen).getTime(), tc.user.timezone)} {c1}`);
      const top = pats.patterns[0]!;
      insight = `The dominant log pattern is "${clip(top.template, 120)}" (${fmtNum(top.count)} of ${fmtNum(pats.total)} matching lines) {c1}`;
    }
    for (const l of res.logs.slice(0, 3)) facts.push(`${fmtTime(new Date(l.timestamp).getTime(), tc.user.timezone)} ${l.status} ${l.service ?? ''}: ${clip(l.message, 160)} {c0}`);
    const total = pats?.total ?? res.logs.length;
    return {
      summary: res.logs.length
        ? `${fmtNum(total)}${pats?.sampled ? '+' : ''} logs match "${a.query || '*'}" in the last ${fmtDuration(r.to - r.from)}${svc.length ? ` from ${svc.slice(0, 3).join(', ')}` : ''} {c0}`
        : `No logs match "${a.query || '*'}" in the last ${fmtDuration(r.to - r.from)} {c0}`,
      facts,
      insight,
      data: {
        total,
        byStatus: statuses,
        patterns: (pats?.patterns ?? []).map((p) => ({ template: p.template, count: p.count, statuses: p.statuses, services: p.services, firstSeen: p.firstSeen, lastSeen: p.lastSeen })),
        logs: res.logs.map((l) => ({ timestamp: l.timestamp, status: l.status, service: l.service, host: l.host, message: clip(l.message, 300), traceId: l.traceId })),
      },
      citations,
      next: res.logs.find((l) => l.traceId) ? [{ tool: 'get_trace', args: { traceId: res.logs.find((l) => l.traceId)!.traceId } }] : [],
    };
  },
});

// ------------------------------------------------------------------------------------------ traces

const findTraces = defineTool({
  name: 'find_traces',
  title: 'Find traces',
  kind: 'read',
  role: 'viewer',
  description:
    'Finds request traces (service entry spans). Filter with a span search (service:checkout resource_name:"POST /pay" @http.status_code:>=500), or the service/errors/minDurationMs shortcuts. sort=duration returns the slowest first.',
  schema: z.object({
    query: z.string().max(2000).optional(),
    service: z.string().max(200).optional(),
    errors: z.boolean().optional().describe('Only failed requests'),
    minDurationMs: z.number().min(0).optional(),
    sort: z.enum(['time', 'duration']).default('time'),
    limit: z.number().int().min(1).max(25).default(10),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR, 7 * DAY);
    const parts = [a.query?.trim(), a.service ? `service:${searchValue(a.service)}` : '', a.errors ? 'status:error' : '', a.minDurationMs ? `@duration:>${Math.round(a.minDurationMs)}ms` : ''].filter(Boolean);
    const q = parts.join(' ');
    let res;
    try {
      res = await searchSpans(tc.ctx, { query: q, from: r.from, to: r.to, limit: a.limit, sort: a.sort, entryOnly: true });
    } catch (err) {
      throw new ToolError(`Invalid span query: ${(err as Error).message}`);
    }
    const list = res.spans;
    const errs = list.filter((s) => s.status === 'error').length;
    const citations: ToolCitation[] = [{ kind: 'traces', title: `Traces: ${clip(q || '*', 80)}`, url: urls.traces(q, r, a.sort === 'duration' ? { sort: 'duration' } : {}) }];
    const top = a.sort === 'duration' ? list[0] : (list.find((s) => s.status === 'error') ?? list[0]);
    if (top) citations.push({ kind: 'trace', title: `Trace ${top.traceId.slice(0, 12)}: ${clip(top.resource || top.name, 60)}`, url: urls.trace(top.traceId) });
    const durations = list.map((s) => s.durationMs).sort((x, y) => x - y);
    return {
      summary: list.length
        ? `${plural(list.length, 'trace')} for "${q || '*'}"${errs ? ` (${errs} failed)` : ''}; slowest ${fmtDuration(durations[durations.length - 1])} {c0}`
        : `No traces match "${q || '*'}" in the last ${fmtDuration(r.to - r.from)} {c0}`,
      facts: list
        .slice(0, 6)
        .map(
          (s) =>
            `${s.service} ${clip(s.resource || s.name, 70)} — ${fmtDuration(s.durationMs)}, ${s.status}${s.httpStatus ? ` (HTTP ${s.httpStatus})` : ''}${s.statusMessage ? `: ${clip(s.statusMessage, 100)}` : ''} at ${fmtTime(s.start, tc.user.timezone)}${top && s.traceId === top.traceId ? ' {c1}' : ''}`,
        ),
      data: list.map((s) => ({
        traceId: s.traceId,
        service: s.service,
        resource: s.resource || s.name,
        durationMs: s.durationMs,
        status: s.status,
        httpStatus: s.httpStatus,
        statusMessage: s.statusMessage ? clip(s.statusMessage, 200) : null,
        start: new Date(s.start).toISOString(),
        version: s.version,
        host: s.host,
      })),
      citations,
      next: top ? [{ tool: 'get_trace', args: { traceId: top.traceId } }] : [],
    };
  },
});

const getTrace = defineTool({
  name: 'get_trace',
  title: 'Explain a trace',
  kind: 'read',
  role: 'viewer',
  description: 'Loads one trace and explains where the time went: per-service time share, the critical path, the slowest spans and error spans with their messages.',
  schema: z.object({ traceId: z.string().min(4).max(64) }),
  async run(tc, a) {
    const t = await fetchTrace(tc.ctx, a.traceId);
    if (!t) throw new ToolError(`Trace ${a.traceId} was not found`);
    const spansList = t.spans;
    const errorSpans = spansList.filter((s) => s.status === 'error').slice(0, 5);
    const slow = [...spansList].sort((x, y) => y.selfMs - x.selfMs).slice(0, 5);
    const svcs = [...t.services].sort((x, y) => y.timeMs - x.timeMs);
    const root = spansList[0];
    const share = (pct: number) => `${Math.round(pct)}%`;
    const facts = [
      `${plural(spansList.length, 'span')} across ${plural(svcs.length, 'service')}; time by service: ${svcs
        .slice(0, 4)
        .map((s) => `${s.service} ${share(s.share)}`)
        .join(', ')} {c0}`,
      ...slow.slice(0, 3).map((s) => `Slow: ${s.service} ${clip(s.resource || s.name, 70)} — ${fmtDuration(s.selfMs)} self time${s.critical ? ' (critical path)' : ''} {c0}`),
      ...errorSpans.map((s) => `Error in ${s.service} ${clip(s.resource || s.name, 70)}${s.statusMessage ? `: ${clip(s.statusMessage, 140)}` : ''} {c0}`),
    ];
    const worst = svcs[0];
    // Errors propagate up to the root, so the deepest error span is where the failure starts.
    const origin = spansList.filter((s) => s.status === 'error').sort((x, y) => y.depth - x.depth || x.offsetMs - y.offsetMs)[0];
    return {
      summary: `Trace ${a.traceId.slice(0, 12)}${root ? ` (${root.service} ${clip(root.resource || root.name, 60)})` : ''} took ${fmtDuration(t.durationMs)}${t.errorCount ? ` with ${plural(t.errorCount, 'error')}` : ''} {c0}`,
      facts,
      insight: origin
        ? `The error starts in ${origin.service} ${clip(origin.resource || origin.name, 70)}${origin.statusMessage ? `: ${clip(origin.statusMessage, 120)}` : ''} {c0}`
        : worst
          ? `${worst.service} accounts for ${share(worst.share)} of the trace time {c0}`
          : undefined,
      data: {
        traceId: t.traceId,
        durationMs: t.durationMs,
        errorCount: t.errorCount,
        services: svcs.map((s) => ({ service: s.service, spans: s.spans, errors: s.errors, timeMs: s.timeMs, share: s.share })),
        slowest: slow.map((s) => ({ service: s.service, resource: s.resource || s.name, durationMs: s.durationMs, selfMs: s.selfMs, critical: s.critical })),
        errors: errorSpans.map((s) => ({ service: s.service, resource: s.resource || s.name, message: s.statusMessage, peer: s.peerService })),
        issues: t.issues,
      },
      citations: [{ kind: 'trace', title: `Trace ${a.traceId.slice(0, 12)}`, url: urls.trace(a.traceId) }],
    };
  },
});

// ------------------------------------------------------------------------------------------ changes + insights

const changeEventsTool = defineTool({
  name: 'get_change_events',
  title: 'Recent changes',
  kind: 'read',
  role: 'viewer',
  description: 'Deployments, config changes, feature flags and infrastructure events, newest first. Use to answer "what changed?" before an incident.',
  schema: z.object({
    service: z.string().max(200).optional(),
    kinds: z.array(z.enum(['deployment', 'config', 'feature_flag', 'infrastructure', 'alert', 'custom'])).optional(),
    q: z.string().max(500).optional().describe('Free text or key:value terms (version:2.4.0, author:alice)'),
    limit: z.number().int().min(1).max(30).default(15),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, 6 * HOUR);
    const res = await listChangeEvents(tc.ctx, { from: r.from, to: r.to, service: a.service ?? null, kinds: a.kinds?.length ? a.kinds : null, q: a.q ?? null, limit: a.limit });
    const tz = tc.user.timezone;
    const list = res.events;
    const deploy = list.find((e) => e.kind === 'deployment');
    const deployed = deploy ? [deploy.service, deploy.version].filter(Boolean).join(' ') : '';
    // Only quote the title when it says more than "<service> <version>".
    const quoteTitle = !!deploy && !(deploy.version ? deploy.title.includes(deploy.version) : !!deploy.service && deploy.title.includes(deploy.service));
    return {
      summary: list.length
        ? `${plural(res.total, 'change')} in the last ${fmtDuration(r.to - r.from)}${a.service ? ` for ${a.service}` : ''}${deploy ? `; latest deployment ${ago(deploy.ts, tc.now)}: ${clip(deploy.title, 60)}` : ''} {c0}`
        : `No changes recorded in the last ${fmtDuration(r.to - r.from)}${a.service ? ` for ${a.service}` : ''} {c0}`,
      facts: list.slice(0, 8).map((e) => `${fmtTime(e.ts, tz, true)} ${e.kind} — ${clip(e.title, 100)}${e.service ? ` (${e.service}${e.version ? ` ${e.version}` : ''})` : ''}${e.author ? ` by ${e.author}` : ''} {c0}`),
      insight: deploy
        ? `The latest deployment was ${deployed || `"${clip(deploy.title, 80)}"`}, ${ago(deploy.ts, tc.now)}${deployed && quoteTitle ? ` ("${clip(deploy.title, 80)}")` : ''} {c0}`
        : undefined,
      data: list.map((e) => ({ ts: new Date(e.ts).toISOString(), kind: e.kind, title: e.title, text: clip(e.text, 300), service: e.service, env: e.env, version: e.version, author: e.author, source: e.source })),
      citations: [{ kind: 'events', title: `Change events${a.service ? `: ${a.service}` : ''}`, url: urls.events({ service: a.service, q: a.q }, r) }],
    };
  },
});

const insightsTool = defineTool({
  name: 'get_insights',
  title: 'Insights',
  kind: 'read',
  role: 'viewer',
  description: 'Automatically detected anomalies (error-rate and latency spikes, new errors, log anomalies, faulty deployments) with their likely cause.',
  schema: z.object({ service: z.string().max(200).optional(), activeOnly: z.boolean().default(true), ...rangeFields }),
  async run(tc, a) {
    const r = rangeOf(tc, a, DAY);
    const feed = await insightFeed(tc.ctx, { from: r.from, to: r.to, service: a.service ?? null, limit: 20 }, tc.now);
    const list = feed.stories.map((s) => ({ lead: s.lead, members: s.members.length })).filter((s) => !a.activeOnly || s.lead.active);
    const tz = tc.user.timezone;
    return {
      summary: list.length ? `${plural(list.length, `${a.activeOnly ? 'active ' : ''}insight`)}${a.service ? ` for ${a.service}` : ''} {c0}` : `No ${a.activeOnly ? 'active ' : ''}insights${a.service ? ` for ${a.service}` : ''} {c0}`,
      facts: list
        .slice(0, 6)
        .map((s, i) => `${s.lead.severity} · ${clip(s.lead.title, 100)} (since ${fmtTime(s.lead.startedAt, tz, true)})${s.lead.cause ? ` — likely cause: ${clip(insightCause(s.lead.cause), 120)}` : ''}${i < 5 ? ` {c${i + 1}}` : ''}`),
      insight: list[0]?.lead.cause ? `Insights flagged "${clip(list[0].lead.title, 80)}" and named the likely cause: ${clip(insightCause(list[0].lead.cause), 140)} {c1}` : undefined,
      data: list.map((s) => ({ id: s.lead.id, kind: s.lead.kind, severity: s.lead.severity, title: s.lead.title, service: s.lead.service, startedAt: new Date(s.lead.startedAt).toISOString(), summary: clip(s.lead.summary, 300), cause: s.lead.cause, related: s.members })),
      citations: [{ kind: 'insight', title: 'Insights', url: urls.insights() }, ...list.slice(0, 5).map((s) => ({ kind: 'insight' as const, title: `Insight: ${clip(s.lead.title, 80)}`, url: urls.insight(s.lead.id) }))],
    };
  },
});

const analysisTool = defineTool({
  name: 'run_insights_analysis',
  title: 'What is different?',
  kind: 'read',
  role: 'viewer',
  description:
    'Compares a selection of requests (e.g. "service:checkout status:error") with a baseline (all requests of the service by default) and ranks the attributes that differ most: version, host, region, endpoint, customer tier, error type… Use to find what failing or slow requests have in common.',
  schema: z.object({
    query: z.string().max(2000).describe('Selection, e.g. "service:checkout status:error" or "service:checkout @duration:>2s"'),
    baselineQuery: z.string().max(2000).optional().describe('Defaults to the selection without its status/duration terms'),
    ...rangeFields,
  }),
  async run(tc, a) {
    const r = rangeOf(tc, a, HOUR, 2 * DAY);
    const baseline =
      a.baselineQuery ??
      a.query
        .replace(/(^|\s)-?status:\S+/g, ' ')
        .replace(/(^|\s)@duration:\S+/g, ' ')
        .replace(/(^|\s)@http\.status_code:\S+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    let res;
    try {
      res = await analyzeSpans(tc.ctx, { selection: { query: a.query, from: r.from, to: r.to, entryOnly: true }, baseline: { query: baseline } });
    } catch (err) {
      throw new ToolError(`Analysis failed: ${(err as Error).message}`);
    }
    const dims = res.dimensions.filter((d) => d.score >= 10).slice(0, 5);
    const facts = dims.map((d) => {
      const v = [...d.values].sort((x, y) => y.diff - x.diff)[0]!;
      return `${d.label} = ${v.value}: ${fmtPct(v.selectionPct, 0)} of the selection vs ${fmtPct(v.baselinePct, 0)} of the baseline (${v.diff >= 0 ? '+' : ''}${Math.round(v.diff)} pts) {c0}`;
    });
    const top = dims[0] ? [...dims[0].values].sort((x, y) => y.diff - x.diff)[0] : null;
    return {
      summary: `Compared ${fmtNum(res.selection.count)} selected requests with ${fmtNum(res.baseline.count)} baseline requests; ${dims.length ? `${plural(dims.length, 'attribute')} stand out` : 'no attribute stands out'} {c0}`,
      facts,
      insight: top && dims[0] ? `${dims[0].label} ${top.value} is over-represented: ${fmtPct(top.selectionPct, 0)} of the selection vs ${fmtPct(top.baselinePct, 0)} normally {c0}` : undefined,
      data: {
        selection: res.selection,
        baseline: res.baseline,
        dimensions: dims.map((d) => ({ field: d.field, label: d.label, score: d.score, values: d.values.slice(0, 4).map((v) => ({ value: v.value, selectionPct: v.selectionPct, baselinePct: v.baselinePct, diff: v.diff })) })),
      },
      citations: [{ kind: 'traces', title: `Analysis: ${clip(a.query, 80)}`, url: urls.traces(a.query, r, { analyze: '1' }) }],
    };
  },
});

// ------------------------------------------------------------------------------------------ dashboards

const listDashboards = defineTool({
  name: 'list_dashboards',
  title: 'Find dashboards',
  kind: 'read',
  role: 'viewer',
  description: 'Finds dashboards by title, description or tag.',
  schema: z.object({ q: z.string().max(200).optional() }),
  async run(tc, a) {
    const like = a.q ? `%${likeEscape(a.q)}%` : null;
    const list = await tc.ctx.db
      .select({ id: dashboards.id, title: dashboards.title, description: dashboards.description, tags: dashboards.tags, widgets: dashboards.widgets, updatedAt: dashboards.updatedAt })
      .from(dashboards)
      .where(like ? or(ilike(dashboards.title, like), ilike(dashboards.description, like), sql`${dashboards.tags}::text ilike ${like}`) : undefined)
      .orderBy(desc(dashboards.updatedAt))
      .limit(15);
    return {
      summary: list.length ? `${plural(list.length, 'dashboard')}${a.q ? ` match "${a.q}"` : ''}` : `No dashboards${a.q ? ` match "${a.q}"` : ''}`,
      facts: list.slice(0, 8).map((d, i) => `"${d.title}" — ${plural(d.widgets.length, 'widget')}${d.description ? `: ${clip(d.description, 100)}` : ''}${i < 5 ? ` {c${i}}` : ''}`),
      data: list.map((d) => ({ id: d.id, title: d.title, description: clip(d.description, 200), tags: d.tags, widgets: d.widgets.length })),
      citations: list.slice(0, 5).map((d) => ({ kind: 'dashboard' as const, title: `Dashboard: ${d.title}`, url: urls.dashboard(d.id) })),
      next: list[0] ? [{ tool: 'explain_dashboard', args: { id: list[0].id } }] : [],
    };
  },
});

const explainDashboard = defineTool({
  name: 'explain_dashboard',
  title: 'Explain a dashboard',
  kind: 'read',
  role: 'viewer',
  description: 'Explains what a dashboard shows: each widget, its queries, and the current values of the main charts (template variables use their defaults).',
  schema: z.object({ id: z.string().uuid(), ...rangeFields }),
  async run(tc, a) {
    const [d] = await tc.ctx.db.select().from(dashboards).where(eq(dashboards.id, a.id));
    if (!d) throw new ToolError('Dashboard not found');
    const r = rangeOf(tc, { range: a.range ?? d.defaultRange, from: a.from, to: a.to }, HOUR);
    const values: Record<string, string> = {};
    for (const v of d.variables) if (typeof v.name === 'string') values[v.name] = typeof v.default === 'string' ? v.default : '*';
    const { widgets } = await withPowerpacks(tc.ctx.db, { widgets: d.widgets as unknown as Widget[] });
    const out: Array<{ title: string; type: string; queries: string[]; value?: string }> = [];
    let ran = 0;
    for (const w of flattenWidgets(widgets).filter((x) => x.type !== 'group').slice(0, 40)) {
      const opts = (w.options ?? {}) as { queries?: Array<{ name: string; source: QuerySource; query: string; groupBy?: string[]; measure?: Measure; entryOnly?: boolean; hidden?: boolean }>; text?: string };
      const qs = Array.isArray(opts.queries) ? opts.queries : [];
      const item: (typeof out)[number] = { title: w.title || w.type, type: w.type, queries: qs.map((q) => `${q.source}: ${clip(q.query, 120)}`) };
      const q = qs.find((x) => !x.hidden) ?? qs[0];
      if (q && ran < 6) {
        ran++;
        try {
          const qq = applyQueryVariables(q, values);
          const res = await runTelemetryQuery(tc.ctx, { source: qq.source, query: qq.query, groupBy: qq.groupBy, measure: qq.measure, entryOnly: qq.entryOnly }, { from: r.from, to: r.to, maxPoints: 30 });
          const stats = res.series.map((s) => ({ label: s.label, st: seriesStats(s.points) })).filter((s) => s.st);
          if (stats.length) {
            const top = stats.sort((x, y) => y.st!.avg - x.st!.avg).slice(0, 3);
            item.value = top.map((s) => `${s.label}: avg ${fmtNum(s.st!.avg)}, last ${fmtNum(s.st!.last)}`).join('; ');
          } else item.value = 'no data';
        } catch (err) {
          item.value = `query error: ${clip((err as Error).message, 80)}`;
        }
      }
      if (w.type === 'note' && typeof opts.text === 'string') item.value = clip(opts.text, 160);
      out.push(item);
    }
    return {
      summary: `"${d.title}" has ${plural(widgets.length, 'widget')}${d.description ? `: ${clip(d.description, 120)}` : ''} {c0}`,
      facts: out.slice(0, 10).map((w) => `${w.title} (${w.type})${w.value ? ` — ${w.value}` : w.queries.length ? ` — ${w.queries[0]}` : ''} {c0}`),
      data: { id: d.id, title: d.title, description: d.description, variables: values, range: { from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString() }, widgets: out },
      citations: [{ kind: 'dashboard', title: `Dashboard: ${d.title}`, url: urls.dashboard(d.id) }],
    };
  },
});

export const READ_TOOLS: ToolDef[] = [
  getOverview,
  listAlertsTool,
  getAlert,
  listIncidentsTool,
  getIncident,
  similarTool,
  getService,
  listServicesTool,
  getOnCall,
  listMonitorsTool,
  getSlos,
  listMetrics,
  queryMetrics,
  searchLogsTool,
  findTraces,
  getTrace,
  changeEventsTool,
  insightsTool,
  analysisTool,
  listDashboards,
  explainDashboard,
];

export type { ToolOutput };
