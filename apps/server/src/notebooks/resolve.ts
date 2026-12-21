// Resolves what a notebook cell shows: telemetry queries, log/span/event searches, monitors, SLOs,
// alerts and incidents, over the cell's window. Used to render live cells, take snapshots and build
// exports, shared links and scheduled reports.
import { and, asc, desc, eq, gte, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import { alertLogs, alerts, checkResults, incidents, incidentTimeline, incidentUpdates, monitors, services, slos, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { keyOf, stateOf } from '../engine/incident-core';
import { canView, type Viewer } from '../engine/incidents';
import { computeSlo, PAGE_BURN_RATE } from '../engine/slo';
import { errorMessage, HttpError } from '../lib/util';
import { applyQueryVariables, applyVariables, ALL_VALUES, isScalarWidget, type DataWidget, type TemplateVariable, type VariableValues } from '../shared/dashboards';
import {
  cellToWidget,
  cellWindow,
  isDataCellType,
  type Cell,
  type CellData,
  type CellOf,
  type CellRenderRequest,
  type CellRenderResponse,
  type NotebookAlert,
  type NotebookAlertBrief,
  type NotebookIncident,
  type NotebookMonitor,
  type NotebookTime,
  type WidgetCell,
} from '../shared/notebooks';
import { MIN_STEP_MS, type QueryRequest } from '../shared/query';
import { listChangeEvents } from '../telemetry/insights/events';
import { searchLogs } from '../telemetry/logs/query';
import { runQueryRequest } from '../telemetry/query';
import { searchSpans } from '../telemetry/traces/spans';

/** Buckets per series for a cell `widthPx` wide (about one per 4 px), as dashboards do. */
export function maxPointsFor(widthPx: number): number {
  const raw = Math.round(widthPx / 4 / 25) * 25;
  return Math.min(1500, Math.max(30, raw || 30));
}

const STEPS_S = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];

/** The smallest step on the dashboards' ladder giving at most `maxPoints` buckets. */
export function cellStep(rangeMs: number, maxPoints: number): number {
  const floor = Math.max(MIN_STEP_MS, rangeMs / Math.max(1, maxPoints));
  const s = STEPS_S.find((x) => x * 1000 >= floor);
  return s ? s * 1000 : Math.ceil(floor / 86_400_000) * 86_400_000;
}

/** Selected variable values, defaults filled in. */
export function variableValues(variables: TemplateVariable[] | undefined, values: Record<string, string> | undefined): VariableValues {
  const out: VariableValues = {};
  for (const v of variables ?? []) out[v.name] = values?.[v.name] ?? (v.default || ALL_VALUES);
  return out;
}

/** The query request for a graph cell, or why it can't run yet. */
export function cellQueryRequest(cell: WidgetCell, values: VariableValues, range: { from: number; to: number }, widthPx: number): { request: QueryRequest | null; pending: string | null } {
  const w = cellToWidget(cell) as DataWidget;
  const empty = w.options.queries.find((q) => q.source === 'metrics' && !q.query.trim());
  if (empty) return { request: null, pending: w.options.queries.length > 1 ? `Pick a metric for query ${empty.name}` : 'Pick a metric to graph' };
  const scalar = isScalarWidget(w);
  const formulas = scalar ? [] : w.options.formulas.filter((f) => f.formula.trim()).map((f) => ({ formula: f.formula.trim(), ...(f.alias?.trim() ? { alias: f.alias.trim() } : {}) }));
  const maxPoints = maxPointsFor(widthPx);
  return {
    request: {
      from: range.from,
      to: range.to,
      queries: w.options.queries.map((q) => ({ ...applyQueryVariables(q, values), ...(scalar ? { hidden: false } : {}) })),
      ...(formulas.length ? { formulas } : {}),
      step: cellStep(range.to - range.from, maxPoints),
      maxPoints,
    },
    pending: null,
  };
}

const MONITOR_ORDER = ['down', 'degraded', 'pending', 'maintenance', 'paused', 'up'];
const MAX_MONITORS = 200;
const ALERT_LOG_LIMIT = 50;
const INCIDENT_TIMELINE_LIMIT = 100;

export interface ResolveOptions {
  /** Who is looking (private incidents); null for shared links and reports. */
  viewer: Viewer | null;
  now?: number;
}

/** What one cell shows right now. Errors become `{ kind: 'error' }` so one broken cell never fails a page. */
export async function resolveCell(ctx: Ctx, req: CellRenderRequest, opts: ResolveOptions): Promise<CellRenderResponse> {
  const range = cellWindow(req.cell, req.time, opts.now ?? Date.now());
  try {
    return { ...range, data: await resolveData(ctx, req.cell, range, variableValues(req.variables, req.values), req.width ?? 900, opts.viewer) };
  } catch (err) {
    if (err instanceof HttpError && err.statusCode < 500) return { ...range, data: { kind: 'error', message: err.message } };
    ctx.log.warn(`notebook cell ${req.cell.id} (${req.cell.type}) failed: ${errorMessage(err)}`);
    return { ...range, data: { kind: 'error', message: `Could not load this cell: ${errorMessage(err)}` } };
  }
}

/** Resolves several cells of one notebook, a few at a time. */
export async function resolveCells(
  ctx: Ctx,
  cells: Cell[],
  nb: { time: NotebookTime; variables: TemplateVariable[]; values?: Record<string, string> },
  opts: ResolveOptions & { width?: number },
): Promise<Map<string, CellRenderResponse>> {
  const out = new Map<string, CellRenderResponse>();
  const queue = [...cells];
  const now = opts.now ?? Date.now();
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      out.set(c.id, await resolveCell(ctx, { cell: c, time: nb.time, variables: nb.variables, values: nb.values, width: opts.width }, { ...opts, now }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, cells.length) }, worker));
  return out;
}

async function resolveData(ctx: Ctx, cell: Cell, range: { from: number; to: number }, values: VariableValues, width: number, viewer: Viewer | null): Promise<CellData> {
  if (isDataCellType(cell.type)) {
    const { request, pending } = cellQueryRequest(cell as WidgetCell, values, range, width);
    if (!request) return { kind: 'pending', message: pending! };
    return { kind: 'query', response: await runQueryRequest(ctx, request) };
  }
  switch (cell.type) {
    case 'markdown':
    case 'image':
      return { kind: 'none' };
    case 'log_stream': {
      const o = cell.options;
      const res = await searchLogs(ctx, { query: applyVariables(o.query, 'logs', values), from: Math.round(range.from), to: Math.round(range.to), limit: o.limit, sort: 'desc' });
      return { kind: 'logs', logs: res.logs };
    }
    case 'trace_list': {
      const o = cell.options;
      const res = await searchSpans(ctx, {
        query: applyVariables(o.query, 'spans', values),
        from: Math.round(range.from),
        to: Math.round(range.to),
        limit: o.limit,
        sort: o.sort,
        entryOnly: o.entryOnly,
      });
      return { kind: 'spans', spans: res.spans };
    }
    case 'event_stream': {
      const o = cell.options;
      const res = await listChangeEvents(ctx, { from: Math.round(range.from), to: Math.round(range.to), q: applyVariables(o.query, 'logs', values), kinds: o.kinds, limit: o.limit });
      return { kind: 'events', events: res.events };
    }
    case 'monitor_summary':
      return resolveMonitors(ctx, cell, range);
    case 'slo':
      return resolveSlo(ctx, cell.options.sloId);
    case 'alert_list':
      return resolveAlertList(ctx, cell);
    case 'alert':
      if (!cell.options.alertId) return { kind: 'pending', message: 'Choose an alert' };
      return resolveAlert(ctx, cell.options.alertId);
    case 'incident':
      if (!cell.options.incidentId) return { kind: 'pending', message: 'Choose an incident' };
      return resolveIncident(ctx, cell.options.incidentId, viewer);
  }
  return { kind: 'none' };
}

async function resolveMonitors(ctx: Ctx, cell: CellOf<'monitor_summary'>, range: { from: number; to: number }): Promise<CellData> {
  const o = cell.options;
  const q = o.query?.trim().toLowerCase();
  const all = await ctx.db
    .select({
      id: monitors.id,
      name: monitors.name,
      type: monitors.type,
      status: monitors.status,
      tags: monitors.tags,
      lastLatencyMs: monitors.lastLatencyMs,
      statusChangedAt: monitors.statusChangedAt,
    })
    .from(monitors);
  const list = all
    .filter(
      (m) =>
        (!q || m.name.toLowerCase().includes(q) || m.tags.some((t) => t.toLowerCase().includes(q))) &&
        (!o.types?.length || (o.types as string[]).includes(m.type)) &&
        (!o.statuses?.length || (o.statuses as string[]).includes(m.status)),
    )
    .sort((a, b) => MONITOR_ORDER.indexOf(a.status) - MONITOR_ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
  const shown = list.slice(0, MAX_MONITORS);
  const uptime = new Map<string, number>();
  if (shown.length) {
    const stats = await ctx.db
      .select({
        id: checkResults.monitorId,
        total: sql<number>`count(*)::int`,
        up: sql<number>`(count(*) filter (where ${checkResults.status} <> 'down'))::int`,
      })
      .from(checkResults)
      .where(
        and(
          inArray(
            checkResults.monitorId,
            shown.map((m) => m.id),
          ),
          gte(checkResults.createdAt, new Date(range.from)),
          lt(checkResults.createdAt, new Date(range.to)),
        ),
      )
      .groupBy(checkResults.monitorId);
    for (const s of stats) if (Number(s.total)) uptime.set(s.id, (Number(s.up) / Number(s.total)) * 100);
  }
  const out: NotebookMonitor[] = shown.map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    status: m.status,
    tags: m.tags,
    lastLatencyMs: m.lastLatencyMs,
    uptime: uptime.get(m.id) ?? null,
    statusChangedAt: m.statusChangedAt ? m.statusChangedAt.toISOString() : null,
  }));
  return { kind: 'monitors', monitors: out, total: list.length };
}

async function resolveSlo(ctx: Ctx, id: string): Promise<CellData> {
  if (!id) return { kind: 'pending', message: 'Choose an SLO' };
  const [row] = await ctx.db.select().from(slos).where(eq(slos.id, id));
  if (!row) return { kind: 'missing', message: 'This SLO was deleted' };
  const status = await computeSlo(ctx.db, row);
  return { kind: 'slo', slo: { id: row.id, name: row.name, target: row.target, windowDays: row.windowDays, pageBurnRate: PAGE_BURN_RATE, status } };
}

const alertBriefColumns = {
  id: alerts.id,
  summary: alerts.summary,
  severity: alerts.severity,
  status: alerts.status,
  source: alerts.source,
  serviceId: alerts.serviceId,
  serviceName: services.name,
  monitorId: alerts.monitorId,
  monitorName: monitors.name,
  createdAt: alerts.createdAt,
};

interface AlertBriefRow {
  id: number;
  summary: string;
  severity: string;
  status: string;
  source: string;
  serviceId: string;
  serviceName: string | null;
  monitorId: string | null;
  monitorName: string | null;
  createdAt: Date;
}

const briefOf = (r: AlertBriefRow): NotebookAlertBrief => ({
  id: r.id,
  summary: r.summary,
  severity: r.severity,
  status: r.status as NotebookAlertBrief['status'],
  source: r.source,
  serviceId: r.serviceId,
  serviceName: r.serviceName,
  monitorId: r.monitorId,
  monitorName: r.monitorName,
  createdAt: r.createdAt.toISOString(),
});

async function resolveAlertList(ctx: Ctx, cell: CellOf<'alert_list'>): Promise<CellData> {
  const o = cell.options;
  const conds: SQL[] = [o.status === 'open' ? ne(alerts.status, 'resolved') : eq(alerts.status, o.status)];
  if (o.serviceId) conds.push(eq(alerts.serviceId, o.serviceId));
  const where = and(...conds);
  const [list, [count]] = await Promise.all([
    ctx.db
      .select(alertBriefColumns)
      .from(alerts)
      .leftJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
      .where(where)
      .orderBy(sql`case ${alerts.status} when 'triggered' then 0 when 'acknowledged' then 1 else 2 end`, desc(alerts.createdAt))
      .limit(o.limit),
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(where),
  ]);
  return { kind: 'alerts', alerts: list.map(briefOf), total: Number(count?.n ?? 0) };
}

async function resolveAlert(ctx: Ctx, id: number): Promise<CellData> {
  const [r] = await ctx.db
    .select({ ...alertBriefColumns, details: alerts.details, acknowledgedAt: alerts.acknowledgedAt, acknowledgedBy: alerts.acknowledgedBy, resolvedAt: alerts.resolvedAt, resolvedBy: alerts.resolvedBy, dedupCount: alerts.dedupCount })
    .from(alerts)
    .leftJoin(services, eq(services.id, alerts.serviceId))
    .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
    .where(eq(alerts.id, id));
  if (!r) return { kind: 'missing', message: `Alert #${id} was deleted` };
  const logs = await ctx.db
    .select({ event: alertLogs.event, message: alertLogs.message, user: users.name, at: alertLogs.createdAt })
    .from(alertLogs)
    .leftJoin(users, eq(users.id, alertLogs.userId))
    .where(eq(alertLogs.alertId, id))
    .orderBy(asc(alertLogs.createdAt), asc(alertLogs.id))
    .limit(ALERT_LOG_LIMIT);
  const peopleIds = [r.acknowledgedBy, r.resolvedBy].filter((x): x is string => Boolean(x));
  const people = peopleIds.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, peopleIds)) : [];
  const nameOf = (uid: string | null) => (uid ? (people.find((p) => p.id === uid)?.name ?? 'Unknown user') : null);
  const alert: NotebookAlert = {
    ...briefOf(r),
    details: r.details,
    acknowledgedAt: r.acknowledgedAt ? r.acknowledgedAt.toISOString() : null,
    acknowledgedBy: nameOf(r.acknowledgedBy),
    resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
    resolvedBy: nameOf(r.resolvedBy),
    dedupCount: r.dedupCount,
    logs: logs.map((l) => ({ event: l.event, message: l.message, user: l.user, at: l.at.toISOString() })),
  };
  return { kind: 'alert', alert };
}

/** One incident as a cell shows it; private incidents need a viewer who may see them. */
export async function loadIncidentData(ctx: Ctx, id: string, viewer: Viewer | null): Promise<NotebookIncident | 'missing' | 'private'> {
  const [row] = await ctx.db.select().from(incidents).where(eq(incidents.id, id));
  if (!row) return 'missing';
  if (row.private && (!viewer || !(await canView(ctx, row, viewer)))) return 'private';
  const [updates, timeline, svc, commander] = await Promise.all([
    ctx.db
      .select({ status: incidentUpdates.status, message: incidentUpdates.message, at: incidentUpdates.createdAt })
      .from(incidentUpdates)
      .where(eq(incidentUpdates.incidentId, id))
      .orderBy(desc(incidentUpdates.createdAt))
      .limit(20),
    ctx.db
      .select({ type: incidentTimeline.type, body: incidentTimeline.body, author: users.name, at: incidentTimeline.createdAt })
      .from(incidentTimeline)
      .leftJoin(users, eq(users.id, incidentTimeline.authorId))
      .where(eq(incidentTimeline.incidentId, id))
      .orderBy(asc(incidentTimeline.createdAt), asc(incidentTimeline.seq))
      .limit(INCIDENT_TIMELINE_LIMIT),
    row.serviceIds.length ? ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, row.serviceIds)) : [],
    row.commanderId ? ctx.db.select({ name: users.name }).from(users).where(eq(users.id, row.commanderId)) : [],
  ]);
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    id: row.id,
    key: keyOf(row),
    title: row.title,
    severity: row.severity,
    state: stateOf(row),
    status: row.status,
    summary: row.summary,
    rootCause: row.rootCause,
    customerImpact: row.customerImpact,
    commander: commander[0]?.name ?? null,
    services: row.serviceIds.map((sid) => ({ id: sid, name: svc.find((s) => s.id === sid)?.name ?? 'Deleted service' })),
    declaredAt: row.createdAt.toISOString(),
    detectedAt: iso(row.detectedAt),
    resolvedAt: iso(row.resolvedAt),
    impactStartedAt: iso(row.impactStartedAt),
    impactEndedAt: iso(row.impactEndedAt),
    updates: updates.map((u) => ({ status: u.status, message: u.message, at: u.at.toISOString() })),
    timeline: timeline.map((t) => ({ type: t.type, body: t.body, author: t.author, at: t.at.toISOString() })),
  };
}

async function resolveIncident(ctx: Ctx, id: string, viewer: Viewer | null): Promise<CellData> {
  const inc = await loadIncidentData(ctx, id, viewer);
  if (inc === 'missing') return { kind: 'missing', message: 'This incident was deleted' };
  if (inc === 'private') return { kind: 'missing', message: 'This incident is private' };
  return { kind: 'incident', incident: inc };
}
