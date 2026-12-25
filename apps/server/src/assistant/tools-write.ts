// Write tools. In chat they only propose a change (shown as a diff card the user confirms); `apply`
// performs it later as the confirming user. Over MCP they are applied directly when allowed.
import { eq, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { createMonitorSchema, createMonitorService } from '../api/monitors';
import { validateConfig } from '../checks';
import { aiDocuments, alerts, monitors, serviceDefinitions, services, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { ackAlert } from '../engine/alerts';
import { addNote } from '../engine/incident-activity';
import { keyOf } from '../engine/incident-core';
import { loadVisible } from '../engine/incidents';
import { hasRole } from '../auth';
import { defaultQueryMonitorConfig } from '../shared/monitorquery';
import { tryParseMetricExpression } from '../shared/metrics-query';
import { tryParseSearch } from '../shared/search';
import { badRequest, forbidden } from '../lib/util';
import { clip, defineTool, likeEscape, plural, searchValue, ToolError, urls, type ToolCtx, type ToolDef } from './tool-kit';

const userName = async (tc: ToolCtx, id: string | null) => {
  if (!id) return null;
  const [u] = await tc.ctx.db.select({ name: users.name }).from(users).where(eq(users.id, id));
  return u?.name ?? null;
};

// ------------------------------------------------------------------------------------------ ack

const ackAlertTool = defineTool({
  name: 'ack_alert',
  title: 'Acknowledge alert',
  kind: 'write',
  role: 'responder',
  description: 'Acknowledges a triggered alert (stops escalation) as the current user, optionally with a note. In chat this is proposed and the user confirms it.',
  schema: z.object({ id: z.coerce.number().int().positive(), note: z.string().max(2000).optional() }),
  async run(tc, a) {
    const [al] = await tc.ctx.db
      .select({ id: alerts.id, summary: alerts.summary, status: alerts.status, severity: alerts.severity, acknowledgedBy: alerts.acknowledgedBy, service: services.name })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .where(eq(alerts.id, a.id));
    if (!al) throw new ToolError(`Alert #${a.id} does not exist`);
    const cite = [{ kind: 'alert' as const, title: `Alert #${al.id}: ${clip(al.summary, 80)}`, url: urls.alert(al.id) }];
    if (al.status === 'resolved') return { summary: `Alert #${al.id} is already resolved; nothing to acknowledge {c0}`, data: { id: al.id, status: al.status }, citations: cite };
    if (al.status === 'acknowledged') {
      const by = await userName(tc, al.acknowledgedBy);
      return { summary: `Alert #${al.id} is already acknowledged${by ? ` by ${by}` : ''} {c0}`, data: { id: al.id, status: al.status, acknowledgedBy: by }, citations: cite };
    }
    return {
      summary: `Proposed: acknowledge alert #${al.id} "${clip(al.summary, 70)}" (${al.severity}, ${al.service}) {c0}`,
      data: { id: al.id, status: al.status },
      citations: cite,
      action: {
        kind: 'ack_alert',
        title: `Acknowledge alert #${al.id}`,
        description: `Stops escalation of "${clip(al.summary, 100)}" and records you as the responder.`,
        diff: [
          { field: 'Status', before: 'triggered', after: 'acknowledged' },
          { field: 'Acknowledged by', before: null, after: tc.user.name },
          ...(a.note ? [{ field: 'Note', before: null, after: clip(a.note, 200) }] : []),
        ],
        payload: { id: al.id, note: a.note ?? null },
      },
    };
  },
  async apply(tc, p) {
    const id = Number(p.id);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('Invalid alert id');
    const via = tc.via === 'mcp' ? 'mcp' : 'ai';
    const { alert, changed } = await ackAlert(tc.ctx, id, { userId: tc.user.id, via });
    if (typeof p.note === 'string' && p.note.trim()) await addAlertLog(tc.ctx.db, id, 'note', p.note.trim(), tc.user.id);
    return {
      message: changed ? `Alert #${id} acknowledged` : `Alert #${id} was already ${alert.status}`,
      url: urls.alert(id),
      data: { id, status: alert.status, changed },
      audit: changed ? { action: 'acknowledge', entityType: 'alert', entityId: id, meta: { via } } : undefined,
    };
  },
});

// ------------------------------------------------------------------------------------------ incident note

const noteTool = defineTool({
  name: 'add_incident_note',
  title: 'Add incident note',
  kind: 'write',
  role: 'responder',
  description: 'Adds a Markdown note to an incident timeline (findings, status, next steps). In chat this is proposed and the user confirms it.',
  schema: z.object({ ref: z.string().min(1).max(64).describe('Incident key, e.g. INC-7'), body: z.string().min(1).max(20_000) }),
  async run(tc, a) {
    let row;
    try {
      row = await loadVisible(tc.ctx, a.ref, { id: tc.user.id, role: tc.user.role });
    } catch {
      throw new ToolError(`Incident ${a.ref} was not found`);
    }
    const key = keyOf(row);
    return {
      summary: `Proposed: add a note to ${key} "${clip(row.title, 60)}" {c0}`,
      data: { incident: key },
      citations: [{ kind: 'incident', title: `${key}: ${clip(row.title, 80)}`, url: urls.incident(key) }],
      action: {
        kind: 'add_incident_note',
        title: `Add a note to ${key}`,
        description: `Posts the note below to the ${key} timeline as you.`,
        diff: [{ field: 'Timeline note', before: null, after: clip(a.body, 600) }],
        payload: { ref: key, body: a.body },
      },
    };
  },
  async apply(tc, p) {
    const row = await loadVisible(tc.ctx, String(p.ref ?? ''), { id: tc.user.id, role: tc.user.role });
    const body = String(p.body ?? '').trim();
    if (!body) throw badRequest('The note is empty');
    const entry = await addNote(tc.ctx, row, { type: 'note', body }, { userId: tc.user.id, name: tc.user.name, via: tc.via === 'mcp' ? 'mcp' : 'ai' });
    const key = keyOf(row);
    return { message: `Note added to ${key}`, url: urls.incident(key), data: { entryId: entry.id }, audit: { action: 'add_note', entityType: 'incident', entityId: row.id, meta: { title: `${key}: ${row.title}`, entryId: entry.id, via: 'ai' } } };
  },
});

// ------------------------------------------------------------------------------------------ create monitor

const MONITOR_KINDS = ['http', 'tls', 'apm', 'log', 'metric'] as const;

async function oncallServiceFor(tc: ToolCtx, name: string | undefined): Promise<{ id: string; name: string } | null> {
  if (!name) return null;
  const [def] = await tc.ctx.db
    .select({ id: services.id, name: services.name })
    .from(serviceDefinitions)
    .innerJoin(services, eq(services.id, serviceDefinitions.oncallServiceId))
    .where(eq(serviceDefinitions.service, name));
  if (def) return def;
  const [svc] = await tc.ctx.db
    .select({ id: services.id, name: services.name })
    .from(services)
    .where(or(ilike(services.name, likeEscape(name)), ilike(services.name, `%${likeEscape(name)}%`)))
    .limit(1);
  return svc ?? null;
}

const createMonitorTool = defineTool({
  name: 'create_monitor',
  title: 'Create monitor',
  kind: 'write',
  role: 'responder',
  description:
    'Creates a monitor. type=http checks a URL (url, expectedStatus, keyword); type=tls watches a certificate (host, minDaysRemaining); type=apm alerts on a service error rate (%) or p95 latency (ms); type=log alerts on the count of matching logs; type=metric alerts on a metric expression. In chat this is proposed and the user confirms it.',
  schema: z.object({
    type: z.enum(MONITOR_KINDS),
    name: z.string().max(200).optional(),
    url: z.string().max(2000).optional().describe('http: URL to check'),
    expectedStatus: z.string().max(40).optional().describe('http: e.g. "200-299"'),
    keyword: z.string().max(200).optional().describe('http: text the body must contain'),
    host: z.string().max(253).optional().describe('tls: host name'),
    port: z.number().int().min(1).max(65535).optional(),
    minDaysRemaining: z.number().int().min(1).max(365).optional().describe('tls: alert when the certificate expires within this many days'),
    service: z.string().max(200).optional().describe('apm: telemetry service; also used to route pages'),
    signal: z.enum(['error_rate', 'latency_p95']).optional().describe('apm: what to watch'),
    query: z.string().max(2000).optional().describe('log: search; metric: expression such as "avg:system.cpu.user{env:prod}"'),
    threshold: z.number().optional().describe('Alert above this value (error rate %, ms, log count or metric value)'),
    windowMinutes: z.number().int().min(1).max(1440).optional(),
    intervalSeconds: z.number().int().min(20).max(86_400).optional(),
    severity: z.enum(['critical', 'high', 'warning', 'info']).optional(),
  }),
  async run(tc, a) {
    let config: Record<string, unknown>;
    let name = a.name?.trim() ?? '';
    const diff: Array<{ field: string; before?: string | null; after: string }> = [];
    let interval = a.intervalSeconds ?? 60;
    if (a.type === 'http') {
      if (!a.url) throw new ToolError('An http monitor needs a url');
      let u: URL;
      try {
        u = new URL(a.url);
      } catch {
        throw new ToolError(`"${a.url}" is not a valid URL`);
      }
      config = { url: u.toString(), method: 'GET', ...(a.expectedStatus ? { expectedStatus: a.expectedStatus } : {}), ...(a.keyword ? { keyword: a.keyword } : {}) };
      name ||= `${u.host}${u.pathname === '/' ? '' : u.pathname} is up`;
      diff.push({ field: 'Checks', after: `GET ${u.toString()}` }, { field: 'Expects', after: `HTTP ${a.expectedStatus ?? '200-299'}${a.keyword ? ` and "${a.keyword}" in the body` : ''}` });
    } else if (a.type === 'tls') {
      const host = (a.host ?? (a.url ? safeHost(a.url) : '')).trim();
      if (!host) throw new ToolError('A tls monitor needs a host');
      const days = a.minDaysRemaining ?? 14;
      config = { host, ...(a.port ? { port: a.port } : {}), minDaysRemaining: days };
      name ||= `TLS certificate: ${host}`;
      interval = a.intervalSeconds ?? 3600;
      diff.push({ field: 'Certificate', after: `${host}:${a.port ?? 443}` }, { field: 'Alerts when', after: `it expires within ${plural(days, 'day')} or is invalid` });
    } else {
      const base = defaultQueryMonitorConfig(a.type);
      const window = (a.windowMinutes ?? 5) * 60;
      if (a.type === 'apm') {
        if (!a.service) throw new ToolError('An apm monitor needs a service');
        const signal = a.signal ?? 'error_rate';
        const threshold = a.threshold ?? (signal === 'error_rate' ? 5 : 1000);
        const query = `service:${searchValue(a.service)}`;
        config = {
          ...base,
          queries: [{ name: 'a', source: 'spans', query, groupBy: [], measure: signal === 'error_rate' ? { agg: 'error_rate' } : { agg: 'p95', field: '@duration' }, entryOnly: true }],
          aggregation: 'overall',
          comparator: '>',
          thresholds: { critical: threshold },
          window,
          message: `${a.service} ${signal === 'error_rate' ? 'error rate' : 'p95 latency'} is {{value}} (threshold ${threshold}${signal === 'error_rate' ? '%' : ' ms'})`,
        };
        name ||= `${a.service} ${signal === 'error_rate' ? `error rate above ${threshold}%` : `p95 latency above ${threshold} ms`}`;
        diff.push({ field: 'Watches', after: `${signal === 'error_rate' ? 'error rate' : 'p95 latency'} of ${a.service} requests` }, { field: 'Alerts when', after: `above ${threshold}${signal === 'error_rate' ? '%' : ' ms'} over ${a.windowMinutes ?? 5} min` });
      } else if (a.type === 'log') {
        const query = a.query?.trim() || (a.service ? `service:${searchValue(a.service)} status:error` : '');
        if (!query) throw new ToolError('A log monitor needs a query');
        const parsed = tryParseSearch(query);
        if (parsed.error) throw new ToolError(`Invalid log search: ${parsed.error.message}`);
        const threshold = a.threshold ?? 50;
        config = { ...base, queries: [{ name: 'a', source: 'logs', query, groupBy: [], measure: { agg: 'count' } }], aggregation: 'sum', comparator: '>', thresholds: { critical: threshold }, window };
        name ||= `More than ${threshold} logs: ${clip(query, 60)}`;
        diff.push({ field: 'Counts logs', after: query }, { field: 'Alerts when', after: `more than ${threshold} in ${a.windowMinutes ?? 5} min` });
      } else {
        const query = a.query?.trim();
        if (!query) throw new ToolError('A metric monitor needs a metric expression');
        const parsed = tryParseMetricExpression(query);
        if (!parsed.ok) throw new ToolError(`Invalid metric expression: ${parsed.error}`);
        if (a.threshold === undefined) throw new ToolError('A metric monitor needs a threshold');
        config = { ...base, queries: [{ name: 'a', source: 'metrics', query }], aggregation: 'avg', comparator: '>', thresholds: { critical: a.threshold }, window };
        name ||= `${clip(query, 80)} above ${a.threshold}`;
        diff.push({ field: 'Metric', after: query }, { field: 'Alerts when', after: `average above ${a.threshold} over ${a.windowMinutes ?? 5} min` });
      }
      interval = a.intervalSeconds ?? 60;
    }
    const v = validateConfig(a.type, config);
    if (!v.ok) throw new ToolError(`Invalid ${a.type} monitor: ${v.error}`);
    const svc = await oncallServiceFor(tc, a.service);
    const severity = a.severity ?? (a.type === 'tls' ? 'warning' : 'high');
    const body = {
      type: a.type,
      name: clip(name, 200),
      intervalSeconds: interval,
      config: v.config,
      severity,
      tags: ['created-by:ai', ...(a.service ? [`service:${a.service}`] : [])],
      ...(svc ? { serviceId: svc.id } : {}),
    };
    createMonitorSchema.parse(body);
    const [dup] = await tc.ctx.db.select({ id: monitors.id }).from(monitors).where(eq(monitors.name, body.name)).limit(1);
    diff.unshift({ field: 'Name', after: body.name }, { field: 'Type', after: a.type });
    diff.push({ field: 'Severity', after: severity }, { field: 'Check every', after: interval >= 3600 ? `${interval / 3600} h` : interval >= 60 ? `${interval / 60} min` : `${interval} s` });
    if (svc) diff.push({ field: 'Pages', after: `${svc.name} on-call` });
    return {
      summary: `Proposed: create ${a.type} monitor "${body.name}"${dup ? ' (a monitor with this name already exists)' : ''}`,
      data: body,
      citations: dup ? [{ kind: 'monitor', title: `Existing monitor: ${body.name}`, url: urls.monitor(dup.id) }] : [],
      action: { kind: 'create_monitor', title: `Create monitor "${clip(body.name, 80)}"`, description: `A new ${a.type} monitor, enabled right away.`, diff, payload: body },
    };
  },
  async apply(tc, p) {
    const body = createMonitorSchema.parse(p);
    const m = await createMonitorService(tc.ctx).create(tc.user, body);
    return { message: `Monitor "${m.name}" created`, url: urls.monitor(m.id), data: { id: m.id, name: m.name }, audit: { action: 'create', entityType: 'monitor', entityId: m.id, meta: { name: m.name, type: m.type, via: 'ai' } } };
  },
});

function safeHost(url: string): string {
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname;
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------------------------------ notebook

const notebookTool = defineTool({
  name: 'create_notebook',
  title: 'Save as notebook',
  kind: 'write',
  role: 'viewer',
  description: 'Saves Markdown (findings, a runbook, an investigation write-up) as a notebook under Assistant → Documents. Defaults to the previous answer.',
  schema: z.object({ title: z.string().min(1).max(200), markdown: z.string().max(100_000).optional() }),
  async run(tc, a) {
    const markdown = (a.markdown?.trim() || tc.lastAnswer?.trim() || '').slice(0, 100_000);
    if (!markdown) throw new ToolError('Nothing to save yet: give the notebook some Markdown');
    return {
      summary: `Proposed: save a notebook "${clip(a.title, 80)}" (${plural(markdown.split('\n').length, 'line')})`,
      data: { title: a.title, chars: markdown.length },
      action: {
        kind: 'create_notebook',
        title: `Save notebook "${clip(a.title, 80)}"`,
        description: 'Saved under Assistant → Documents, where you can edit, copy or export it.',
        diff: [
          { field: 'Title', after: a.title },
          { field: 'Content', after: clip(markdown, 400) },
        ],
        payload: { title: a.title, markdown, conversationId: tc.conversationId ?? null },
      },
    };
  },
  async apply(tc, p) {
    const title = clip(String(p.title ?? 'Notebook'), 200) || 'Notebook';
    const markdown = String(p.markdown ?? '').slice(0, 100_000);
    if (!markdown.trim()) throw badRequest('The notebook is empty');
    const conversationId = typeof p.conversationId === 'string' && /^[0-9a-f-]{36}$/i.test(p.conversationId) ? p.conversationId : null;
    const [doc] = await tc.ctx.db
      .insert(aiDocuments)
      .values({ kind: 'notebook', title, markdown, source: { via: tc.via }, citations: [], conversationId, createdBy: tc.user.id })
      .returning({ id: aiDocuments.id });
    return { message: `Notebook "${title}" saved`, url: urls.document(doc!.id), data: { id: doc!.id }, audit: { action: 'create', entityType: 'ai_document', entityId: doc!.id, meta: { title, kind: 'notebook' } } };
  },
});

export const WRITE_TOOLS: ToolDef[] = [ackAlertTool, noteTool, createMonitorTool, notebookTool];

/** Role check shared by chat confirmations and MCP. */
export function assertCanApply(tc: ToolCtx, tool: ToolDef) {
  if (!hasRole(tc.user, tool.role)) throw forbidden(`Requires the ${tool.role} role`);
}
