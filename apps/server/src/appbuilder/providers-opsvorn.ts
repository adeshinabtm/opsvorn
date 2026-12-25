// Opsvorn providers: alerts, incidents, monitors, on-call, flags, workflows, channels and paging.
// Queries return what the matching API routes show; actions call the same engine functions as
// those routes, as the member running the app (or the approver of an approved action), and write
// the same audit entries with the app in their meta.
import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, gte, ilike, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { hasRole } from '../auth';
import { UUID_RE } from '../api/helpers';
import { createMonitorService } from '../api/monitors';
import {
  alertLogs,
  alerts,
  channels,
  checkResults,
  escalationPolicies,
  maintenanceWindows,
  monitors,
  scheduleOverrides,
  schedules,
  services,
  teamMembers,
  teamResources,
  teams,
  users,
  workflowConnections,
  workflowRuns,
  workflows,
} from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { ackAlert, createAlert, escalateAlert, resolveAlert, type Actor } from '../engine/alerts';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { addNote } from '../engine/incident-activity';
import { incidentUrl, keyOf, stateOf, type IncidentActor, type IncidentRow } from '../engine/incident-core';
import { assertPolicies, pagePolicy, pageUser } from '../engine/incident-paging';
import {
  assertUsers,
  declareIncident,
  listIncidents,
  loadVisible,
  postStatusUpdate,
  serializeDetail,
  serializeList,
  touchIncident,
  updateIncident,
  type IncidentFilters,
  type UpdateInput,
  type Viewer,
} from '../engine/incidents';
import { onCallAt } from '../engine/oncall';
import { proposeEnvChange, userActor } from '../flags/changes';
import { configOf, envConfigRow, getEnvironment, loadFlag } from '../flags/store';
import { flagList } from '../flags/views';
import { sleep } from '../lib/util';
import type { MessageState } from '../notify/messages';
import { notifyChannels, noticeMessage } from '../notify/send';
import { INCIDENT_SEVERITIES, INCIDENT_STATES, INCIDENT_STATUSES, type IncidentSeverity, type IncidentState, type IncidentStatus } from '../shared/incidents';
import { escapeLike } from '../shared/search';
import type { Severity } from '../shared/types';
import { coerceInputs, hasErrors, validateWorkflow, type ConnectionKind, type WorkflowDefinition } from '../shared/workflows';
import { createRun, kick, runUrl } from '../workflows/engine';
import { workflowEngineRef } from '../workflows/state';
import { alertPayload, incidentPayload } from '../workflows/triggers';
import {
  alertRef,
  auditAs,
  clamp,
  F,
  flag,
  listOf,
  numberOr,
  ProviderError,
  text,
  userError,
  wrap,
  type ProviderCall,
  type ServerProvider,
} from './provider-core';

const SEVERITIES: Severity[] = ['critical', 'high', 'warning', 'info'];
const NOTIFY_STATE: Record<Severity, MessageState> = { critical: 'triggered', high: 'triggered', warning: 'degraded', info: 'test' };
const MONITOR_STATUSES = ['up', 'down', 'degraded', 'pending', 'paused', 'maintenance'];
const MAX_ALERTS = 100;
const MAX_MONITORS = 100;
/** Services this module creates to page an escalation policy from an app (one per policy). */
const PAGING_SERVICES_KEY = 'appbuilder_paging_services';

// ------------------------------------------------------------------ helpers

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const alertActor = (call: ProviderCall): Actor => ({ userId: call.user.id, name: call.user.name, via: call.via });
const incidentActor = (call: ProviderCall): IncidentActor => ({ userId: call.user.id, name: call.user.name, via: call.via });
const viewerOf = (call: ProviderCall): Viewer => ({ id: call.user.id, role: call.user.role });
const like = (q: string) => `%${escapeLike(q)}%`;
const alertUrl = (ctx: Ctx, id: number) => `${ctx.config.baseUrl}/alerts/${id}`;
const sameText = (col: Parameters<typeof sql>[1], v: string) => sql`lower(${col}) = ${v.toLowerCase()}`;

function uuids(call: ProviderCall, key: string, what: string, max = 100): string[] {
  const list = [...new Set(listOf(call.inputs, key))];
  const bad = list.find((id) => !UUID_RE.test(id));
  if (bad) throw new ProviderError(`"${bad.slice(0, 60)}" is not a ${what} id`);
  if (list.length > max) throw new ProviderError(`Choose at most ${max} ${what}s`);
  return list;
}

function severityOf(v: string, def: Severity): Severity {
  const s = v.toLowerCase();
  if (!s) return def;
  if (!SEVERITIES.includes(s as Severity)) throw new ProviderError(`Unknown severity "${v}" (use ${SEVERITIES.join(', ')})`);
  return s as Severity;
}

function incidentSeverity(v: string): IncidentSeverity | undefined {
  const s = v.toUpperCase().replace(/^SEV\s*-?\s*(\d)$/, 'SEV-$1');
  if (!s) return undefined;
  const match = INCIDENT_SEVERITIES.find((x) => x.toUpperCase() === s);
  if (!match) throw new ProviderError(`Unknown incident severity "${v}"`);
  return match;
}

/** The incident in the `incident` input (key, number or id), or the one the app was opened from. */
async function incidentOf(call: ProviderCall): Promise<IncidentRow> {
  const ref = text(call.inputs, 'incident') || call.context.incidentId || '';
  if (!ref) throw new ProviderError('Choose an incident (the app was not opened from one)');
  return wrap(() => loadVisible(call.ctx, ref, viewerOf(call)));
}

function alertIdsOf(call: ProviderCall): number[] {
  const raw = listOf(call.inputs, 'alertIds');
  const ids = raw.length ? raw.map((v) => alertRef(v, null)) : [alertRef('', call.context.alertId)];
  const unique = [...new Set(ids)];
  if (unique.length > MAX_ALERTS) throw new ProviderError(`Choose at most ${MAX_ALERTS} alerts at a time`);
  return unique;
}

/** Runs an alert operation on each chosen alert; failures of single alerts are listed, not fatal. */
async function eachAlert(call: ProviderCall, fn: (id: number) => Promise<{ status: string; changed: boolean }>) {
  const done: Array<{ id: number; status: string; changed: boolean; url: string }> = [];
  const failed: Array<{ id: number; error: string }> = [];
  for (const id of alertIdsOf(call)) {
    if (call.signal.aborted) break;
    try {
      const r = await fn(id);
      done.push({ id, ...r, url: alertUrl(call.ctx, id) });
    } catch (err) {
      const e = userError(err);
      if (!(e instanceof ProviderError)) throw e;
      failed.push({ id, error: e.message });
    }
  }
  if (!done.length && failed.length) {
    const first = failed[0]!;
    throw new ProviderError(failed.length === 1 ? `Alert #${first.id}: ${first.error}` : `${failed.length} alerts failed (#${first.id}: ${first.error})`, { failed });
  }
  return { changed: done.filter((d) => d.changed).length, alerts: done, failed };
}

async function assertMonitors(ctx: Ctx, ids: string[]) {
  if (!ids.length) throw new ProviderError('Choose at least one monitor');
  const found = await ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids));
  if (found.length !== ids.length) throw new ProviderError('One or more monitors do not exist');
}

/** The service app pages to an escalation policy are raised on (created once, remembered in settings). */
async function policyPagingService(ctx: Ctx, policy: { id: string; name: string }): Promise<string> {
  return ctx.mutex.run('appbuilder-paging-services', async () => {
    const map = await getSetting<Record<string, string>>(ctx.db, PAGING_SERVICES_KEY, {});
    const known = map[policy.id];
    if (known) {
      const [svc] = await ctx.db.select({ id: services.id, policyId: services.escalationPolicyId }).from(services).where(eq(services.id, known));
      if (svc && svc.policyId === policy.id) return svc.id;
    }
    const [svc] = await ctx.db
      .insert(services)
      .values({
        name: `App paging: ${policy.name}`.slice(0, 200),
        description: `Created by Opsvorn so apps can page the "${policy.name}" escalation policy.`,
        escalationPolicyId: policy.id,
      })
      .returning({ id: services.id });
    await setSetting(ctx.db, PAGING_SERVICES_KEY, { ...map, [policy.id]: svc!.id });
    return svc!.id;
  });
}

async function findPolicy(ctx: Ctx, ref: string) {
  const [p] = await ctx.db
    .select({ id: escalationPolicies.id, name: escalationPolicies.name })
    .from(escalationPolicies)
    .where(UUID_RE.test(ref) ? eq(escalationPolicies.id, ref) : sameText(escalationPolicies.name, ref))
    .limit(1);
  return p ?? null;
}

async function findService(ctx: Ctx, ref: string) {
  const [s] = await ctx.db
    .select({ id: services.id, name: services.name })
    .from(services)
    .where(UUID_RE.test(ref) ? eq(services.id, ref) : sameText(services.name, ref))
    .limit(1);
  return s ?? null;
}

async function findTeam(ctx: Ctx, ref: string) {
  const handle = ref.replace(/^(@|team:)/i, '');
  const [t] = await ctx.db
    .select({ id: teams.id, name: teams.name, handle: teams.handle })
    .from(teams)
    .where(UUID_RE.test(ref) ? eq(teams.id, ref) : or(sameText(teams.handle, handle), sameText(teams.name, ref)))
    .limit(1);
  return t ?? null;
}

/** Where a page lands: a service (its own policy), a policy (through an app paging service) or a team. */
async function pageTarget(ctx: Ctx, type: string, ref: string): Promise<{ serviceId: string; label: string }> {
  if (type === 'policy') {
    const policy = await findPolicy(ctx, ref);
    if (!policy) throw new ProviderError(`Escalation policy "${ref}" not found`);
    return { serviceId: await policyPagingService(ctx, policy), label: `policy ${policy.name}` };
  }
  if (type === 'team') {
    const team = await findTeam(ctx, ref);
    if (!team) throw new ProviderError(`Team "${ref}" not found`);
    const owned = await ctx.db
      .select({ type: teamResources.entityType, id: teamResources.entityId })
      .from(teamResources)
      .where(and(eq(teamResources.teamId, team.id), inArray(teamResources.entityType, ['escalation_policy', 'service'])));
    const policyIds = owned.filter((o) => o.type === 'escalation_policy' && UUID_RE.test(o.id)).map((o) => o.id);
    if (policyIds.length) {
      const [policy] = await ctx.db
        .select({ id: escalationPolicies.id, name: escalationPolicies.name })
        .from(escalationPolicies)
        .where(inArray(escalationPolicies.id, policyIds))
        .orderBy(asc(escalationPolicies.name))
        .limit(1);
      if (policy) return { serviceId: await policyPagingService(ctx, policy), label: `team ${team.name} (${policy.name})` };
    }
    const serviceIds = owned.filter((o) => o.type === 'service' && UUID_RE.test(o.id)).map((o) => o.id);
    if (serviceIds.length) {
      const [svc] = await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds)).orderBy(asc(services.name)).limit(1);
      if (svc) return { serviceId: svc.id, label: `team ${team.name} (${svc.name})` };
    }
    throw new ProviderError(`Team ${team.name} owns no escalation policy or service to page`);
  }
  const svc = await findService(ctx, ref);
  if (!svc) throw new ProviderError(`Service "${ref}" not found`);
  return { serviceId: svc.id, label: `service ${svc.name}` };
}

// ------------------------------------------------------------------ alerts

const ackUser = alias(users, 'app_ack_user');
const resolveUser = alias(users, 'app_resolve_user');

const alertColumns = {
  id: alerts.id,
  summary: alerts.summary,
  severity: alerts.severity,
  status: alerts.status,
  source: alerts.source,
  serviceId: alerts.serviceId,
  serviceName: services.name,
  monitorId: alerts.monitorId,
  dedupCount: alerts.dedupCount,
  escalationStep: alerts.escalationStep,
  createdAt: alerts.createdAt,
  lastEventAt: alerts.lastEventAt,
  acknowledgedAt: alerts.acknowledgedAt,
  acknowledgedBy: ackUser.name,
  resolvedAt: alerts.resolvedAt,
  resolvedBy: resolveUser.name,
};

type AlertListRow = {
  [K in keyof typeof alertColumns]: unknown;
} & { id: number; createdAt: Date; lastEventAt: Date | null; acknowledgedAt: Date | null; resolvedAt: Date | null };

const presentAlert = (ctx: Ctx, a: AlertListRow) => ({
  ...a,
  createdAt: iso(a.createdAt),
  lastEventAt: iso(a.lastEventAt),
  acknowledgedAt: iso(a.acknowledgedAt),
  resolvedAt: iso(a.resolvedAt),
  url: alertUrl(ctx, a.id),
});

const alertsList: ServerProvider = {
  id: 'opsvorn.alerts.list',
  label: 'Alerts',
  description: 'Alerts, newest first: open (triggered or acknowledged) by default, filtered by service, severity or text.',
  category: 'Alerts & incidents',
  kind: 'query',
  permission: 'alerts.read',
  minRole: 'viewer',
  fields: [
    F.select('status', 'Status', ['open', 'triggered', 'acknowledged', 'resolved', 'all'], { default: 'open' }),
    F.text('service', 'Service', { help: 'Service id or name.' }),
    F.select('severity', 'Severity', ['', ...SEVERITIES], { default: '' }),
    F.text('q', 'Search', { help: 'Text in the summary.' }),
    F.number('limit', 'Limit', { default: 50 }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const conds: SQL[] = [];
    const status = text(inputs, 'status') || 'open';
    if (status === 'open') conds.push(ne(alerts.status, 'resolved'));
    else if (status !== 'all') conds.push(eq(alerts.status, status));
    const service = text(inputs, 'service');
    if (service) {
      const svc = await findService(ctx, service);
      if (!svc) return [];
      conds.push(eq(alerts.serviceId, svc.id));
    }
    const sev = text(inputs, 'severity');
    if (sev) conds.push(eq(alerts.severity, severityOf(sev, 'info')));
    const q = text(inputs, 'q');
    if (q) conds.push(ilike(alerts.summary, like(q)));
    const rows = await ctx.db
      .select(alertColumns)
      .from(alerts)
      .leftJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(ackUser, eq(ackUser.id, alerts.acknowledgedBy))
      .leftJoin(resolveUser, eq(resolveUser.id, alerts.resolvedBy))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(alerts.createdAt), desc(alerts.id))
      .limit(clamp(numberOr(inputs, 'limit', 50), 1, 500));
    return rows.map((r) => presentAlert(ctx, r as AlertListRow));
  },
};

const alertGet: ServerProvider = {
  id: 'opsvorn.alert.get',
  label: 'Alert',
  description: 'One alert with its last 50 log entries. Defaults to the alert the app was opened from.',
  category: 'Alerts & incidents',
  kind: 'query',
  permission: 'alerts.read',
  minRole: 'viewer',
  fields: [F.text('alertId', 'Alert', { help: 'Alert number; empty uses the alert the app was opened from.' })],
  async run(call) {
    const { ctx } = call;
    const id = alertRef(call.inputs.alertId, call.context.alertId);
    const [row] = await ctx.db
      .select({ ...alertColumns, details: alerts.details, meta: alerts.meta, policyId: services.escalationPolicyId })
      .from(alerts)
      .leftJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(ackUser, eq(ackUser.id, alerts.acknowledgedBy))
      .leftJoin(resolveUser, eq(resolveUser.id, alerts.resolvedBy))
      .where(eq(alerts.id, id));
    if (!row) throw new ProviderError(`Alert #${id} not found`);
    const log = await ctx.db
      .select({ at: alertLogs.createdAt, event: alertLogs.event, message: alertLogs.message, user: users.name })
      .from(alertLogs)
      .leftJoin(users, eq(users.id, alertLogs.userId))
      .where(eq(alertLogs.alertId, id))
      .orderBy(desc(alertLogs.createdAt), desc(alertLogs.id))
      .limit(50);
    return { ...presentAlert(ctx, row as AlertListRow), details: row.details, meta: row.meta, policyId: row.policyId, log: log.map((l) => ({ ...l, at: iso(l.at) })) };
  },
};

const alertAck: ServerProvider = {
  id: 'opsvorn.alert.ack',
  label: 'Acknowledge alerts',
  description: 'Acknowledges alerts (stops their escalation). Defaults to the alert the app was opened from.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [F.list('alertIds', 'Alerts', { help: 'Alert numbers, or rows selected in a table; empty uses the alert the app was opened from.' })],
  async run(call) {
    return eachAlert(call, async (id) => {
      const { alert, changed } = await ackAlert(call.ctx, id, alertActor(call));
      if (changed) await auditAs(call, 'ack', 'alert', id, { summary: alert.summary.slice(0, 200) });
      return { status: alert.status, changed };
    });
  },
};

const alertResolve: ServerProvider = {
  id: 'opsvorn.alert.resolve',
  label: 'Resolve alerts',
  description: 'Resolves alerts, optionally adding a note to each first.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [F.list('alertIds', 'Alerts', { help: 'Empty uses the alert the app was opened from.' }), F.text('note', 'Note', { help: 'Added to the alert log before resolving.' })],
  async run(call) {
    const note = text(call.inputs, 'note').slice(0, 2000);
    return eachAlert(call, async (id) => {
      if (note) {
        const [exists] = await call.ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(eq(alerts.id, id));
        if (exists && exists.status !== 'resolved') await addAlertLog(call.ctx.db, id, 'note', note, call.user.id, { appId: call.app.id, appName: call.app.name });
      }
      const { alert, changed } = await resolveAlert(call.ctx, id, alertActor(call));
      if (changed) await auditAs(call, 'resolve', 'alert', id, { summary: alert.summary.slice(0, 200) });
      return { status: alert.status, changed };
    });
  },
};

const alertEscalate: ServerProvider = {
  id: 'opsvorn.alert.escalate',
  label: 'Escalate alert',
  description: 'Moves an alert to the next escalation step right away.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [F.text('alertId', 'Alert', { help: 'Empty uses the alert the app was opened from.' })],
  async run(call) {
    const id = alertRef(call.inputs.alertId, call.context.alertId);
    const alert = await wrap(() => escalateAlert(call.ctx, id, alertActor(call)));
    await auditAs(call, 'escalate', 'alert', id);
    return { id, status: alert.status, escalationStep: alert.escalationStep, url: alertUrl(call.ctx, id) };
  },
};

const alertNote: ServerProvider = {
  id: 'opsvorn.alert.note',
  label: 'Add alert note',
  description: 'Adds a note to an alert log.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [F.text('alertId', 'Alert', { help: 'Empty uses the alert the app was opened from.' }), F.text('message', 'Note', { required: true })],
  async run(call) {
    const id = alertRef(call.inputs.alertId, call.context.alertId);
    const message = text(call.inputs, 'message');
    if (!message) throw new ProviderError('Note is required');
    if (message.length > 2000) throw new ProviderError('Notes are limited to 2000 characters');
    const [exists] = await call.ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, id));
    if (!exists) throw new ProviderError(`Alert #${id} not found`);
    await addAlertLog(call.ctx.db, id, 'note', message, call.user.id, { appId: call.app.id, appName: call.app.name });
    return { alertId: id, url: alertUrl(call.ctx, id) };
  },
};

const page: ServerProvider = {
  id: 'opsvorn.page',
  label: 'Page',
  description: 'Opens an alert that pages a service, an escalation policy or a team through its escalation policy.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [
    F.select('targetType', 'Page', ['service', 'policy', 'team'], { default: 'service' }),
    F.text('target', 'Target', { required: true, help: 'Id or name of the service, escalation policy or team (handle works too).' }),
    F.text('summary', 'Summary', { required: true }),
    F.text('details', 'Details'),
    F.select('severity', 'Severity', SEVERITIES, { default: 'high' }),
    F.text('dedupKey', 'Dedup key', { help: 'Pages with the same key fold into one open alert. Defaults to the app, query and summary.' }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const summary = text(inputs, 'summary');
    if (!summary) throw new ProviderError('Summary is required');
    const target = await pageTarget(ctx, text(inputs, 'targetType') || 'service', text(inputs, 'target'));
    const hash = crypto.createHash('sha256').update(summary).digest('hex').slice(0, 16);
    const dedupKey = (text(inputs, 'dedupKey') || `app:${call.app.id}:${call.query.id}:${hash}`).slice(0, 255);
    const { alert, created } = await wrap(() =>
      createAlert(
        ctx,
        {
          serviceId: target.serviceId,
          summary: summary.slice(0, 500),
          details: text(inputs, 'details').slice(0, 10_000),
          severity: severityOf(text(inputs, 'severity'), 'high'),
          source: 'app',
          dedupKey,
          meta: { appId: call.app.id, appName: call.app.name, query: call.query.id, pagedBy: call.user.name, ...(call.requester ? { requestedBy: call.requester.name } : {}) },
        },
        alertActor(call),
      ),
    );
    await auditAs(call, 'page', 'alert', alert.id, { target: target.label, created });
    return { alertId: alert.id, created, target: target.label, status: alert.status, url: alertUrl(ctx, alert.id) };
  },
};

// ------------------------------------------------------------------ incidents

const incidentSeverityField = (key: string, label: string, def: string) => F.select(key, label, def ? [...INCIDENT_SEVERITIES] : ['', ...INCIDENT_SEVERITIES], { default: def });

const incidentsList: ServerProvider = {
  id: 'opsvorn.incidents.list',
  label: 'Incidents',
  description: 'Incidents you can see (private ones only if you are involved), open ones by default.',
  category: 'Alerts & incidents',
  kind: 'query',
  permission: 'incidents.read',
  minRole: 'viewer',
  fields: [
    F.select('status', 'Status', ['open', 'resolved', 'all'], { default: 'open' }),
    incidentSeverityField('severity', 'Severity', ''),
    F.text('service', 'Service', { help: 'Service id or name.' }),
    F.text('q', 'Search'),
    F.number('limit', 'Limit', { default: 50 }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const f: IncidentFilters = {};
    const status = text(inputs, 'status') || 'open';
    if (status === 'open' || status === 'resolved') f.status = status;
    const sev = incidentSeverity(text(inputs, 'severity'));
    if (sev) f.severities = [sev];
    const service = text(inputs, 'service');
    if (service) {
      const svc = await findService(ctx, service);
      if (!svc) return [];
      f.serviceId = svc.id;
    }
    const q = text(inputs, 'q');
    if (q) f.q = q.slice(0, 200);
    const rows = await listIncidents(ctx, viewerOf(call), f, { limit: clamp(numberOr(inputs, 'limit', 50), 1, 200) });
    const list = await serializeList(ctx, rows);
    return list.map((item, i) => ({ ...item, url: incidentUrl(ctx, rows[i]!) }));
  },
};

const incidentGet: ServerProvider = {
  id: 'opsvorn.incident.get',
  label: 'Incident',
  description: 'One incident with its services, linked alerts and monitors. Defaults to the incident the app was opened from.',
  category: 'Alerts & incidents',
  kind: 'query',
  permission: 'incidents.read',
  minRole: 'viewer',
  fields: [F.text('incident', 'Incident', { help: 'Key (INC-42), number or id; empty uses the incident the app was opened from.' })],
  async run(call) {
    const row = await incidentOf(call);
    return { ...(await serializeDetail(call.ctx, row)), url: incidentUrl(call.ctx, row) };
  },
};

const incidentDeclare: ServerProvider = {
  id: 'opsvorn.incident.declare',
  label: 'Declare incident',
  description: 'Declares an incident (you are the commander unless you pick someone), optionally linking alerts and paging responders.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'incidents.declare',
  minRole: 'responder',
  fields: [
    F.text('title', 'Title', { required: true }),
    incidentSeverityField('severity', 'Severity', 'SEV-2'),
    F.text('summary', 'Summary'),
    F.list('serviceIds', 'Services', { help: 'Service ids; defaults to the services of the linked alerts.' }),
    F.list('alertIds', 'Alerts to link'),
    F.bool('linkContextAlert', 'Link the alert the app was opened from', { default: true }),
    F.text('commanderId', 'Commander', { help: 'User id; empty makes you the commander.' }),
    F.list('tags', 'Tags'),
    F.bool('private', 'Private'),
    F.text('message', 'First status update'),
    F.list('pagePolicyIds', 'Page escalation policies'),
    F.list('pageUserIds', 'Page people'),
    F.list('notifyChannelIds', 'Notify channels'),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const title = text(inputs, 'title');
    if (!title) throw new ProviderError('Title is required');
    if (title.length > 300) throw new ProviderError('Titles are limited to 300 characters');
    const alertIds = listOf(inputs, 'alertIds').map((v) => alertRef(v, null));
    if (flag(inputs, 'linkContextAlert') && call.context.alertId) alertIds.push(call.context.alertId);
    const serviceIds = uuids(call, 'serviceIds', 'service', 50);
    const policyIds = uuids(call, 'pagePolicyIds', 'escalation policy', 20);
    const userIds = uuids(call, 'pageUserIds', 'user', 50);
    const commanderId = text(inputs, 'commanderId');
    if (commanderId && !UUID_RE.test(commanderId)) throw new ProviderError(`"${commanderId.slice(0, 60)}" is not a user id`);
    const tags = listOf(inputs, 'tags').slice(0, 50).map((t) => t.slice(0, 100));
    const row = await wrap(() =>
      declareIncident(
        ctx,
        {
          title,
          severity: incidentSeverity(text(inputs, 'severity')) ?? 'SEV-2',
          summary: text(inputs, 'summary') || undefined,
          serviceIds: serviceIds.length ? serviceIds : undefined,
          alertIds: [...new Set(alertIds)],
          commanderId: commanderId || call.user.id,
          tags: tags.length ? tags : undefined,
          private: flag(inputs, 'private'),
          message: text(inputs, 'message') || undefined,
          page: policyIds.length || userIds.length ? { policyIds, userIds, message: text(inputs, 'message') || undefined } : undefined,
          notifyChannelIds: uuids(call, 'notifyChannelIds', 'channel', 20),
        },
        incidentActor(call),
      ),
    );
    await auditAs(call, 'create', 'incident', row.id, { title: `${keyOf(row)}: ${row.title}`, severity: row.severity, private: row.private });
    return { incidentId: row.id, key: keyOf(row), number: row.number, severity: row.severity, url: incidentUrl(ctx, row) };
  },
};

const incidentUpdate: ServerProvider = {
  id: 'opsvorn.incident.update',
  label: 'Update incident',
  description: 'Changes the title, severity, state, summary or commander of an incident.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'incidents.manage',
  minRole: 'responder',
  fields: [
    F.text('incident', 'Incident', { help: 'Empty uses the incident the app was opened from.' }),
    F.text('title', 'Title'),
    incidentSeverityField('severity', 'Severity', ''),
    F.select('state', 'State', ['', ...INCIDENT_STATES], { default: '' }),
    F.text('summary', 'Summary'),
    F.text('commanderId', 'Commander', { help: 'User id.' }),
  ],
  async run(call) {
    const { inputs } = call;
    const row = await incidentOf(call);
    const patch: UpdateInput = {};
    const title = text(inputs, 'title');
    if (title) patch.title = title.slice(0, 300);
    const sev = incidentSeverity(text(inputs, 'severity'));
    if (sev) patch.severity = sev;
    const state = text(inputs, 'state');
    if (state) {
      if (!INCIDENT_STATES.includes(state as IncidentState)) throw new ProviderError(`Unknown incident state "${state}"`);
      patch.state = state as IncidentState;
    }
    const summary = text(inputs, 'summary');
    if (summary) patch.summary = summary;
    const commanderId = text(inputs, 'commanderId');
    if (commanderId) {
      if (!UUID_RE.test(commanderId)) throw new ProviderError(`"${commanderId.slice(0, 60)}" is not a user id`);
      patch.commanderId = commanderId;
    }
    if (!Object.keys(patch).length) throw new ProviderError('Set at least one of title, severity, state, summary or commander');
    const { row: next, changed } = await wrap(() => updateIncident(call.ctx, row, patch, incidentActor(call)));
    if (changed.length) await auditAs(call, 'update', 'incident', next.id, { title: `${keyOf(next)}: ${next.title}`, fields: changed });
    return { incidentId: next.id, key: keyOf(next), changed, state: stateOf(next), severity: next.severity, url: incidentUrl(call.ctx, next) };
  },
};

const incidentStatus: ServerProvider = {
  id: 'opsvorn.incident.status',
  label: 'Post incident status update',
  description: 'Posts a status update (investigating, identified, monitoring or resolved) with a message.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'incidents.manage',
  minRole: 'responder',
  fields: [
    F.text('incident', 'Incident', { help: 'Empty uses the incident the app was opened from.' }),
    F.select('status', 'Status', [...INCIDENT_STATUSES], { default: 'investigating', required: true }),
    F.text('message', 'Message', { required: true }),
  ],
  async run(call) {
    const row = await incidentOf(call);
    const status = text(call.inputs, 'status') as IncidentStatus;
    if (!INCIDENT_STATUSES.includes(status)) throw new ProviderError(`Unknown status "${status}"`);
    const message = text(call.inputs, 'message');
    if (!message) throw new ProviderError('Message is required');
    if (message.length > 10_000) throw new ProviderError('Messages are limited to 10,000 characters');
    const next = await wrap(() => postStatusUpdate(call.ctx, row, { status, message }, incidentActor(call)));
    await auditAs(call, 'status_update', 'incident', next.id, { title: `${keyOf(next)}: ${next.title}`, status });
    return { incidentId: next.id, key: keyOf(next), status: next.status, state: stateOf(next), url: incidentUrl(call.ctx, next) };
  },
};

const incidentNote: ServerProvider = {
  id: 'opsvorn.incident.note',
  label: 'Add incident note',
  description: 'Adds a note, or pins a link, on the incident timeline.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'incidents.manage',
  minRole: 'responder',
  fields: [
    F.text('incident', 'Incident', { help: 'Empty uses the incident the app was opened from.' }),
    F.text('body', 'Note'),
    F.text('url', 'Link', { help: 'Pins an http(s) link instead of a plain note.' }),
    F.bool('starred', 'Star it'),
  ],
  async run(call) {
    const row = await incidentOf(call);
    const body = text(call.inputs, 'body');
    const url = text(call.inputs, 'url');
    if (!body && !url) throw new ProviderError('Write a note or a link');
    if (url && !/^https?:\/\/[^\s]+$/i.test(url)) throw new ProviderError('The link must be an http(s) URL');
    if (body.length > (url ? 2000 : 20_000)) throw new ProviderError('The note is too long');
    const starred = flag(call.inputs, 'starred');
    const entry = await wrap(() => addNote(call.ctx, row, url ? { type: 'link', url, body: body || undefined, starred } : { type: 'note', body, starred }, incidentActor(call)));
    await auditAs(call, url ? 'pin_link' : 'add_note', 'incident', row.id, { title: `${keyOf(row)}: ${row.title}`, entryId: entry.id });
    return { incidentId: row.id, key: keyOf(row), entryId: entry.id, url: incidentUrl(call.ctx, row) };
  },
};

const incidentPage: ServerProvider = {
  id: 'opsvorn.incident.page',
  label: 'Page incident responders',
  description: 'Pages escalation policies or people to join an open incident.',
  category: 'Alerts & incidents',
  kind: 'action',
  permission: 'incidents.manage',
  minRole: 'responder',
  fields: [
    F.text('incident', 'Incident', { help: 'Empty uses the incident the app was opened from.' }),
    F.list('policyIds', 'Escalation policies'),
    F.list('userIds', 'People'),
    F.text('message', 'Message'),
  ],
  async run(call) {
    const { ctx } = call;
    const row = await incidentOf(call);
    if (row.resolvedAt || stateOf(row) === 'resolved') throw new ProviderError('This incident is resolved; reopen it before paging anyone');
    const policyIds = uuids(call, 'policyIds', 'escalation policy', 20);
    const userIds = uuids(call, 'userIds', 'user', 50);
    if (!policyIds.length && !userIds.length) throw new ProviderError('Choose an escalation policy or a person to page');
    await wrap(() => assertPolicies(ctx, policyIds));
    await wrap(() => assertUsers(ctx, userIds));
    const message = text(call.inputs, 'message') || row.summary;
    const actor = incidentActor(call);
    let paged = 0;
    let alreadyPaged = 0;
    for (const id of policyIds) ((await wrap(() => pagePolicy(ctx, row, id, message, actor))).created ? paged++ : alreadyPaged++);
    for (const id of userIds) ((await wrap(() => pageUser(ctx, row, id, message, actor))).created ? paged++ : alreadyPaged++);
    await touchIncident(ctx, row.id);
    await auditAs(call, 'page', 'incident', row.id, { title: `${keyOf(row)}: ${row.title}`, policyIds, userIds });
    return { incidentId: row.id, key: keyOf(row), paged, alreadyPaged, url: incidentUrl(ctx, row) };
  },
};

// ------------------------------------------------------------------ monitors

const monitorsList: ServerProvider = {
  id: 'opsvorn.monitors.list',
  label: 'Monitors',
  description: 'Monitors with their current status, latency and last check.',
  category: 'Monitors',
  kind: 'query',
  permission: 'monitors.read',
  minRole: 'viewer',
  fields: [
    F.select('status', 'Status', ['', ...MONITOR_STATUSES], { default: '' }),
    F.text('q', 'Search', { help: 'Text in the name.' }),
    F.text('type', 'Type', { help: 'http, tcp, browser, synthetic…' }),
    F.text('tag', 'Tag'),
    F.text('service', 'Service', { help: 'Service id or name.' }),
    F.number('limit', 'Limit', { default: 60 }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const conds: SQL[] = [];
    const status = text(inputs, 'status');
    if (status) conds.push(eq(monitors.status, status));
    const q = text(inputs, 'q');
    if (q) conds.push(ilike(monitors.name, like(q)));
    const type = text(inputs, 'type');
    if (type) conds.push(eq(monitors.type, type));
    const service = text(inputs, 'service');
    if (service) {
      const svc = await findService(ctx, service);
      if (!svc) return [];
      conds.push(eq(monitors.serviceId, svc.id));
    }
    const tag = text(inputs, 'tag');
    const limit = clamp(numberOr(inputs, 'limit', 60), 1, 500);
    const rows = await ctx.db
      .select({
        id: monitors.id,
        name: monitors.name,
        type: monitors.type,
        enabled: monitors.enabled,
        status: monitors.status,
        statusChangedAt: monitors.statusChangedAt,
        serviceId: monitors.serviceId,
        serviceName: services.name,
        tags: monitors.tags,
        lastCheckAt: monitors.lastCheckAt,
        latencyMs: monitors.lastLatencyMs,
        runbookUrl: monitors.runbookUrl,
      })
      .from(monitors)
      .leftJoin(services, eq(services.id, monitors.serviceId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(monitors.name))
      .limit(tag ? 5000 : limit);
    return rows
      .filter((m) => !tag || (m.tags ?? []).includes(tag))
      .slice(0, limit)
      .map((m) => ({ ...m, statusChangedAt: iso(m.statusChangedAt), lastCheckAt: iso(m.lastCheckAt), url: `${ctx.config.baseUrl}/monitors/${m.id}` }));
  },
};

function monitorToggle(id: 'opsvorn.monitor.pause' | 'opsvorn.monitor.resume'): ServerProvider {
  const pause = id === 'opsvorn.monitor.pause';
  return {
    id,
    label: pause ? 'Pause monitors' : 'Resume monitors',
    description: pause ? 'Pauses monitors (their open alerts resolve).' : 'Resumes paused monitors; they are checked right away.',
    category: 'Monitors',
    kind: 'action',
    permission: 'monitors.write',
    minRole: 'responder',
    fields: [F.list('monitorIds', 'Monitors', { required: true, help: 'Monitor ids, or rows selected in a table.' })],
    async run(call) {
      const ids = uuids(call, 'monitorIds', 'monitor', MAX_MONITORS);
      if (!ids.length) throw new ProviderError('Choose at least one monitor');
      const svc = createMonitorService(call.ctx);
      const out: Array<{ id: string; name: string; status: string; changed: boolean }> = [];
      for (const mid of ids) {
        const m = await wrap(() => svc.load(mid));
        const changed = pause ? m.enabled : !m.enabled;
        if (pause) await svc.pause(m, call.user.name);
        else await svc.resume(m, call.user.name);
        if (changed) await auditAs(call, pause ? 'pause' : 'resume', 'monitor', m.id, { name: m.name });
        const fresh = await svc.load(m.id);
        out.push({ id: m.id, name: m.name, status: fresh.status, changed });
      }
      return { changed: out.filter((m) => m.changed).length, monitors: out };
    },
  };
}

const monitorCheck: ServerProvider = {
  id: 'opsvorn.monitor.check',
  label: 'Check monitor now',
  description: 'Runs a monitor check right away, optionally waiting for the result.',
  category: 'Monitors',
  kind: 'action',
  permission: 'monitors.write',
  minRole: 'responder',
  fields: [F.text('monitorId', 'Monitor', { required: true }), F.bool('wait', 'Wait for the result')],
  async run(call) {
    const id = text(call.inputs, 'monitorId');
    if (!UUID_RE.test(id)) throw new ProviderError('Choose a monitor');
    const [m] = await call.ctx.db.select({ id: monitors.id, type: monitors.type, name: monitors.name }).from(monitors).where(eq(monitors.id, id));
    if (!m) throw new ProviderError('The monitor no longer exists');
    if (m.type === 'heartbeat') throw new ProviderError('Heartbeat monitors cannot be checked on demand');
    const engine = workflowEngineRef(call.ctx);
    if (!engine) throw new ProviderError('Monitor checks are not available on this instance');
    const since = new Date(Date.now() - 1000);
    const dispatched = await engine.scheduler.runNow(id);
    await auditAs(call, 'run', 'monitor', id, { name: m.name });
    if (!flag(call.inputs, 'wait')) return { monitorId: id, dispatched, status: null, message: null, latencyMs: null };
    const deadline = Date.now() + Math.max(2000, call.timeoutMs - 1500);
    while (Date.now() < deadline && !call.signal.aborted) {
      const [r] = await call.ctx.db
        .select({ status: checkResults.status, message: checkResults.message, latencyMs: checkResults.latencyMs })
        .from(checkResults)
        .where(and(eq(checkResults.monitorId, id), gte(checkResults.createdAt, since)))
        .orderBy(desc(checkResults.id))
        .limit(1);
      if (r) return { monitorId: id, dispatched, ...r };
      await sleep(300);
    }
    throw new ProviderError('No check result arrived in time', { dispatched });
  },
};

const maintenanceCreate: ServerProvider = {
  id: 'opsvorn.maintenance.create',
  label: 'Start maintenance',
  description: 'Starts a maintenance window now: the monitors are not checked and do not alert until it ends.',
  category: 'Monitors',
  kind: 'action',
  permission: 'monitors.write',
  minRole: 'responder',
  fields: [
    F.list('monitorIds', 'Monitors', { required: true }),
    F.number('minutes', 'Duration (minutes)', { default: 60 }),
    F.text('title', 'Title'),
    F.text('description', 'Description'),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const monitorIds = uuids(call, 'monitorIds', 'monitor', MAX_MONITORS);
    await assertMonitors(ctx, monitorIds);
    const minutes = numberOr(inputs, 'minutes', 60);
    if (!(minutes >= 1 && minutes <= 7 * 24 * 60)) throw new ProviderError('Duration must be between 1 minute and 7 days');
    const title = (text(inputs, 'title') || `Maintenance from ${call.app.name}`).slice(0, 200);
    const startsAt = new Date();
    const endsAt = new Date(startsAt.getTime() + Math.round(minutes) * 60_000);
    const [row] = await ctx.db
      .insert(maintenanceWindows)
      .values({ title, description: text(inputs, 'description').slice(0, 5000) || `Started by ${call.user.name} from the ${call.app.name} app`, monitorIds, strategy: 'once', startsAt, endsAt, timezone: 'UTC', active: true })
      .returning({ id: maintenanceWindows.id });
    await ctx.maintenance.refresh();
    ctx.wake.scheduler();
    await auditAs(call, 'create', 'maintenance_window', row!.id, { title });
    return { windowId: row!.id, title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), monitors: monitorIds.length };
  },
};

// ------------------------------------------------------------------ on-call

const oncallNow: ServerProvider = {
  id: 'opsvorn.oncall.now',
  label: 'Who is on call',
  description: 'Each schedule with the people on call right now (overrides applied).',
  category: 'On-call',
  kind: 'query',
  permission: 'oncall.read',
  minRole: 'viewer',
  fields: [F.list('scheduleIds', 'Schedules', { help: 'Empty lists every schedule.' })],
  async run(call) {
    const { ctx } = call;
    const ids = uuids(call, 'scheduleIds', 'schedule', 200);
    const list = await ctx.db
      .select()
      .from(schedules)
      .where(ids.length ? inArray(schedules.id, ids) : undefined);
    const now = new Date();
    const overrides = list.length
      ? await ctx.db
          .select()
          .from(scheduleOverrides)
          .where(and(inArray(scheduleOverrides.scheduleId, list.map((s) => s.id)), lte(scheduleOverrides.startAt, now), gt(scheduleOverrides.endAt, now)))
      : [];
    const people = await ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users);
    const byId = new Map(people.map((u) => [u.id, u]));
    return list
      .map((s) => ({
        id: s.id,
        name: s.name,
        timezone: s.timezone,
        users: onCallAt(s, overrides.filter((o) => o.scheduleId === s.id), now).map((id) => ({ id, name: byId.get(id)?.name ?? 'Unknown user', email: byId.get(id)?.email ?? null })),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
};

const oncallOverride: ServerProvider = {
  id: 'opsvorn.oncall.override',
  label: 'Create on-call override',
  description: 'Covers a shift (replace), adds someone to a shift or removes them. Responders can only create overrides that involve themselves.',
  category: 'On-call',
  kind: 'action',
  permission: 'oncall.write',
  minRole: 'responder',
  fields: [
    F.text('scheduleId', 'Schedule', { required: true }),
    F.select('type', 'Type', ['replace', 'add', 'remove'], { default: 'replace' }),
    F.text('userId', 'Who', { help: 'User id; empty means you.' }),
    F.text('replacesUserId', 'Replaces', { help: 'User id of the person being covered (replace only).' }),
    F.text('startAt', 'Starts', { help: 'ISO time; empty means now.' }),
    F.number('minutes', 'Duration (minutes)', { default: 60, help: 'Used when no end time is set.' }),
    F.text('endAt', 'Ends', { help: 'ISO time.' }),
    F.text('note', 'Note'),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const scheduleId = text(inputs, 'scheduleId');
    if (!UUID_RE.test(scheduleId)) throw new ProviderError('Choose a schedule');
    const [s] = await ctx.db.select({ id: schedules.id, name: schedules.name }).from(schedules).where(eq(schedules.id, scheduleId));
    if (!s) throw new ProviderError('The schedule no longer exists');
    const type = text(inputs, 'type') || 'replace';
    const userId = text(inputs, 'userId') || call.user.id;
    const replacesUserId = text(inputs, 'replacesUserId') || null;
    for (const id of [userId, replacesUserId]) if (id && !UUID_RE.test(id)) throw new ProviderError(`"${id.slice(0, 60)}" is not a user id`);
    if (type !== 'replace' && replacesUserId) throw new ProviderError('"Replaces" only applies to replace overrides');
    const startRaw = text(inputs, 'startAt');
    const startAt = startRaw ? new Date(startRaw) : new Date();
    if (Number.isNaN(startAt.getTime())) throw new ProviderError(`"${startRaw.slice(0, 40)}" is not a time`);
    const endRaw = text(inputs, 'endAt');
    const minutes = numberOr(inputs, 'minutes', 60);
    const endAt = endRaw ? new Date(endRaw) : new Date(startAt.getTime() + Math.round(minutes) * 60_000);
    if (Number.isNaN(endAt.getTime())) throw new ProviderError(`"${endRaw.slice(0, 40)}" is not a time`);
    if (!(endAt > startAt)) throw new ProviderError('The override must end after it starts');
    if (endAt.getTime() - startAt.getTime() > 90 * 86_400_000) throw new ProviderError('Overrides are limited to 90 days');
    const note = text(inputs, 'note');
    if (note.length > 500) throw new ProviderError('Notes are limited to 500 characters');
    if (!hasRole(call.user.auth, 'admin') && userId !== call.user.id && replacesUserId !== call.user.id) {
      throw new ProviderError('Responders can only create overrides that involve themselves');
    }
    const ids = [userId, replacesUserId].filter((x): x is string => Boolean(x));
    const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
    if (found.length !== new Set(ids).size) throw new ProviderError('Unknown user');
    const [o] = await ctx.db
      .insert(scheduleOverrides)
      .values({ scheduleId: s.id, type, userId, replacesUserId, startAt, endAt, note, source: 'manual', createdBy: call.user.id })
      .returning();
    await auditAs(call, 'create', 'schedule_override', o!.id, { scheduleId: s.id, type, source: 'manual' });
    return { overrideId: o!.id, schedule: s.name, type, userId, replacesUserId, startAt: startAt.toISOString(), endAt: endAt.toISOString() };
  },
};

const servicesList: ServerProvider = {
  id: 'opsvorn.services.list',
  label: 'Services',
  description: 'Services with their escalation policy and open alert count.',
  category: 'On-call',
  kind: 'query',
  permission: 'oncall.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search'), F.number('limit', 'Limit', { default: 200 })],
  async run(call) {
    const { ctx, inputs } = call;
    const q = text(inputs, 'q');
    const rows = await ctx.db
      .select({
        id: services.id,
        name: services.name,
        description: services.description,
        policyId: services.escalationPolicyId,
        policyName: escalationPolicies.name,
        maintenanceUntil: services.maintenanceUntil,
      })
      .from(services)
      .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
      .where(q ? ilike(services.name, like(q)) : undefined)
      .orderBy(asc(services.name))
      .limit(clamp(numberOr(inputs, 'limit', 200), 1, 1000));
    const counts = rows.length
      ? await ctx.db
          .select({ serviceId: alerts.serviceId, n: sql<number>`count(*)::int` })
          .from(alerts)
          .where(and(ne(alerts.status, 'resolved'), inArray(alerts.serviceId, rows.map((r) => r.id))))
          .groupBy(alerts.serviceId)
      : [];
    const open = new Map(counts.map((c) => [c.serviceId, Number(c.n)]));
    return rows.map((r) => ({ ...r, maintenanceUntil: iso(r.maintenanceUntil), openAlerts: open.get(r.id) ?? 0 }));
  },
};

const schedulesList: ServerProvider = {
  id: 'opsvorn.schedules.list',
  label: 'Schedules',
  description: 'On-call schedules.',
  category: 'On-call',
  kind: 'query',
  permission: 'oncall.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search')],
  async run(call) {
    const q = text(call.inputs, 'q');
    return call.ctx.db
      .select({ id: schedules.id, name: schedules.name, description: schedules.description, timezone: schedules.timezone, team: schedules.team })
      .from(schedules)
      .where(q ? ilike(schedules.name, like(q)) : undefined)
      .orderBy(asc(schedules.name))
      .limit(1000);
  },
};

const policiesList: ServerProvider = {
  id: 'opsvorn.policies.list',
  label: 'Escalation policies',
  description: 'Escalation policies.',
  category: 'On-call',
  kind: 'query',
  permission: 'oncall.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search')],
  async run(call) {
    const q = text(call.inputs, 'q');
    return call.ctx.db
      .select({ id: escalationPolicies.id, name: escalationPolicies.name, description: escalationPolicies.description, repeat: escalationPolicies.repeat })
      .from(escalationPolicies)
      .where(q ? ilike(escalationPolicies.name, like(q)) : undefined)
      .orderBy(asc(escalationPolicies.name))
      .limit(1000);
  },
};

// ------------------------------------------------------------------ workspace

const channelsList: ServerProvider = {
  id: 'opsvorn.channels.list',
  label: 'Notification channels',
  description: 'Notification channels (name and type only, never their configuration).',
  category: 'Opsvorn',
  kind: 'query',
  permission: 'workspace.read',
  minRole: 'viewer',
  fields: [F.text('type', 'Type', { help: 'slack, email, webhook…' })],
  async run(call) {
    const type = text(call.inputs, 'type');
    return call.ctx.db
      .select({ id: channels.id, name: channels.name, type: channels.type, enabled: channels.enabled })
      .from(channels)
      .where(type ? eq(channels.type, type) : undefined)
      .orderBy(asc(channels.name))
      .limit(1000);
  },
};

const usersList: ServerProvider = {
  id: 'opsvorn.users.list',
  label: 'People',
  description: 'Active members, optionally of one team.',
  category: 'Opsvorn',
  kind: 'query',
  permission: 'users.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search', { help: 'Name or email.' }), F.text('team', 'Team', { help: 'Team id, handle or name.' }), F.number('limit', 'Limit', { default: 200 })],
  async run(call) {
    const { ctx, inputs } = call;
    const conds: SQL[] = [eq(users.kind, 'human'), isNull(users.deactivatedAt)];
    const q = text(inputs, 'q');
    if (q) conds.push(or(ilike(users.name, like(q)), ilike(users.email, like(q)))!);
    const teamRef = text(inputs, 'team');
    if (teamRef) {
      const team = await findTeam(ctx, teamRef);
      if (!team) return [];
      const members = await ctx.db.select({ id: teamMembers.userId }).from(teamMembers).where(eq(teamMembers.teamId, team.id));
      if (!members.length) return [];
      conds.push(inArray(users.id, members.map((m) => m.id)));
    }
    return ctx.db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role, timezone: users.timezone })
      .from(users)
      .where(and(...conds))
      .orderBy(asc(users.name))
      .limit(clamp(numberOr(inputs, 'limit', 200), 1, 1000));
  },
};

const teamsList: ServerProvider = {
  id: 'opsvorn.teams.list',
  label: 'Teams',
  description: 'Teams with their member counts.',
  category: 'Opsvorn',
  kind: 'query',
  permission: 'users.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search')],
  async run(call) {
    const q = text(call.inputs, 'q');
    const rows = await call.ctx.db
      .select({ id: teams.id, handle: teams.handle, name: teams.name, description: teams.description, color: teams.color })
      .from(teams)
      .where(q ? or(ilike(teams.name, like(q)), ilike(teams.handle, like(q))) : undefined)
      .orderBy(asc(teams.name))
      .limit(1000);
    const counts = rows.length
      ? await call.ctx.db
          .select({ teamId: teamMembers.teamId, n: sql<number>`count(*)::int` })
          .from(teamMembers)
          .where(inArray(teamMembers.teamId, rows.map((r) => r.id)))
          .groupBy(teamMembers.teamId)
      : [];
    const members = new Map(counts.map((c) => [c.teamId, Number(c.n)]));
    return rows.map((r) => ({ ...r, members: members.get(r.id) ?? 0 }));
  },
};

// ------------------------------------------------------------------ flags

const flagsList: ServerProvider = {
  id: 'opsvorn.flags.list',
  label: 'Feature flags',
  description: 'Feature flags with whether they are on in one environment.',
  category: 'Opsvorn',
  kind: 'query',
  permission: 'telemetry.read',
  minRole: 'viewer',
  fields: [F.text('env', 'Environment', { default: 'production' }), F.text('q', 'Search', { help: 'Text in the key or name.' }), F.text('tag', 'Tag')],
  async run(call) {
    const env = text(call.inputs, 'env') || 'production';
    const q = text(call.inputs, 'q').toLowerCase();
    const tag = text(call.inputs, 'tag');
    const res = await flagList(call.ctx);
    return res.flags
      .filter((f) => !f.archived && (!q || f.key.toLowerCase().includes(q) || f.name.toLowerCase().includes(q)) && (!tag || f.tags.includes(tag)))
      .map((f) => {
        const e = f.envs[env];
        return {
          id: f.id,
          key: f.key,
          name: f.name,
          description: f.description,
          type: f.type,
          tags: f.tags,
          env,
          enabled: e?.enabled ?? false,
          serving: e?.serving ?? '',
          pending: e?.pending ?? 0,
          version: e?.version ?? 0,
          updatedAt: e?.updatedAt ?? f.updatedAt,
          evaluations24h: f.evaluations24h,
          url: `${call.ctx.config.baseUrl}/flags/${encodeURIComponent(f.key)}`,
        };
      });
  },
};

const flagToggle: ServerProvider = {
  id: 'opsvorn.flag.toggle',
  label: 'Toggle feature flag',
  description: 'Turns a flag on or off in an environment (environments that require approval get a pending change).',
  category: 'Opsvorn',
  kind: 'action',
  permission: 'telemetry.write',
  minRole: 'responder',
  fields: [
    F.text('flag', 'Flag key', { required: true }),
    F.text('env', 'Environment', { default: 'production' }),
    F.select('enabled', 'Turn', ['toggle', 'true', 'false'], { default: 'toggle' }),
    F.text('comment', 'Comment'),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const key = text(inputs, 'flag');
    const env = text(inputs, 'env') || 'production';
    const row = await wrap(() => loadFlag(ctx.db, key));
    await wrap(() => getEnvironment(ctx, env));
    const current = configOf(row, await envConfigRow(ctx.db, row.id, env));
    const mode = text(inputs, 'enabled') || 'toggle';
    const enabled = mode === 'toggle' ? !current.enabled : mode === 'true';
    const comment = (text(inputs, 'comment') || `From the ${call.app.name} app`).slice(0, 1000);
    const outcome = await wrap(() => proposeEnvChange(ctx, row, env, { ...current, enabled }, userActor(call.user.auth), { comment }));
    await auditAs(call, 'toggle', 'flag', row.id, { key, env, enabled, status: outcome.status });
    return { flag: key, env, enabled, status: outcome.status, changeId: outcome.change?.id ?? null };
  },
};

// ------------------------------------------------------------------ workflows

async function findWorkflow(ctx: Ctx, ref: string) {
  if (!ref) throw new ProviderError('Choose a workflow');
  const [wf] = await ctx.db
    .select()
    .from(workflows)
    .where(UUID_RE.test(ref) ? eq(workflows.id, ref) : sameText(workflows.name, ref))
    .limit(1);
  if (!wf) throw new ProviderError(`Workflow "${ref.slice(0, 80)}" not found`);
  return wf;
}

const workflowsList: ServerProvider = {
  id: 'opsvorn.workflows.list',
  label: 'Workflows',
  description: 'Workflows and runbooks with the inputs a manual run asks for.',
  category: 'Workflows',
  kind: 'query',
  permission: 'workspace.read',
  minRole: 'viewer',
  fields: [F.text('q', 'Search'), F.bool('runbooks', 'Runbooks only')],
  async run(call) {
    const q = text(call.inputs, 'q');
    const conds: SQL[] = [];
    if (q) conds.push(ilike(workflows.name, like(q)));
    if (flag(call.inputs, 'runbooks')) conds.push(eq(workflows.runbook, true));
    const rows = await call.ctx.db
      .select({ id: workflows.id, name: workflows.name, description: workflows.description, team: workflows.team, enabled: workflows.enabled, runbook: workflows.runbook, version: workflows.version, definition: workflows.definition })
      .from(workflows)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(workflows.name))
      .limit(500);
    return rows.map(({ definition, ...w }) => ({
      ...w,
      trigger: (definition as WorkflowDefinition | null)?.trigger?.type ?? null,
      inputs: (definition as WorkflowDefinition | null)?.trigger?.inputs ?? [],
      url: `${call.ctx.config.baseUrl}/workflows/${w.id}`,
    }));
  },
};

const workflowRuns_: ServerProvider = {
  id: 'opsvorn.workflow.runs',
  label: 'Workflow runs',
  description: 'Recent runs of a workflow (or of every workflow), newest first.',
  category: 'Workflows',
  kind: 'query',
  permission: 'workspace.read',
  minRole: 'viewer',
  fields: [F.text('workflow', 'Workflow', { help: 'Id or name; empty lists runs of every workflow.' }), F.select('status', 'Status', ['', 'queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'], { default: '' }), F.number('limit', 'Limit', { default: 20 })],
  async run(call) {
    const { ctx, inputs } = call;
    const conds: SQL[] = [];
    const ref = text(inputs, 'workflow');
    if (ref) conds.push(eq(workflowRuns.workflowId, (await findWorkflow(ctx, ref)).id));
    const status = text(inputs, 'status');
    if (status) conds.push(eq(workflowRuns.status, status));
    const rows = await ctx.db
      .select({
        id: workflowRuns.id,
        number: workflowRuns.number,
        workflowId: workflowRuns.workflowId,
        workflow: workflows.name,
        status: workflowRuns.status,
        error: workflowRuns.error,
        triggerKind: workflowRuns.triggerKind,
        startedBy: workflowRuns.startedByName,
        createdAt: workflowRuns.createdAt,
        finishedAt: workflowRuns.finishedAt,
      })
      .from(workflowRuns)
      .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(workflowRuns.createdAt))
      .limit(clamp(numberOr(inputs, 'limit', 20), 1, 200));
    return rows.map((r) => ({ ...r, createdAt: iso(r.createdAt), finishedAt: iso(r.finishedAt), url: runUrl(ctx, r.id) }));
  },
};

const workflowRun: ServerProvider = {
  id: 'opsvorn.workflow.run',
  label: 'Run workflow',
  description:
    'Starts a workflow or runbook run with inputs, like its Run button. The alert or incident the app was opened from is passed as the trigger, so its steps can use it.',
  category: 'Workflows',
  kind: 'action',
  permission: 'workflows.run',
  minRole: 'responder',
  fields: [
    F.text('workflow', 'Workflow', { required: true, help: 'Id or name.' }),
    F.json('inputs', 'Inputs', { help: 'Object of the workflow inputs, e.g. {"service": "checkout"}.' }),
    F.bool('withContext', 'Pass the alert or incident', { default: true }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const wf = await findWorkflow(ctx, text(inputs, 'workflow'));
    const def = wf.definition as WorkflowDefinition;
    const kinds = await ctx.db.select({ id: workflowConnections.id, kind: workflowConnections.kind }).from(workflowConnections);
    const issues = validateWorkflow(def, { allowScripts: true, connections: new Map(kinds.map((c) => [c.id, c.kind as ConnectionKind])) });
    if (hasErrors(issues)) throw new ProviderError(`Fix the workflow before running it: ${issues.find((i) => i.level === 'error')?.message ?? 'see its problems'}`);
    const raw = inputs.inputs;
    if (raw !== undefined && raw !== null && raw !== '' && (typeof raw !== 'object' || Array.isArray(raw))) throw new ProviderError('Inputs must be an object');
    const { values, errors } = coerceInputs(def.trigger.inputs, (raw as Record<string, unknown> | undefined) ?? {});
    if (errors.length) throw new ProviderError(errors.join('; '));
    let trigger: Record<string, unknown> = {
      event: 'manual',
      inputs: values,
      user: { id: call.user.id, name: call.user.name, email: call.user.email },
      app: { id: call.app.id, name: call.app.name },
    };
    let alertId: number | null = null;
    let incidentId: string | null = null;
    if (flag(inputs, 'withContext')) {
      if (call.context.alertId) {
        const p = await alertPayload(ctx, call.context.alertId, 'manual');
        if (p) {
          trigger = { ...Object.fromEntries(['alert', 'service', 'monitor'].filter((k) => p[k] !== undefined).map((k) => [k, p[k]])), ...trigger };
          alertId = call.context.alertId;
        }
      }
      if (call.context.incidentId) {
        const row = await wrap(() => loadVisible(ctx, call.context.incidentId!, viewerOf(call)));
        const p = await incidentPayload(ctx, row, 'manual');
        if (p.incident !== undefined) trigger = { incident: p.incident, ...trigger };
        incidentId = row.id;
      }
    }
    const run = await createRun(ctx, { workflow: wf, triggerKind: 'manual', trigger, startedBy: { id: call.user.id, name: call.user.name }, alertId, incidentId });
    if (!run) throw new Error('Could not start the run');
    void kick(ctx, run.id);
    await auditAs(call, 'workflow.run', 'workflow_run', run.id, { workflowId: wf.id, name: wf.name, number: run.number, alertId: alertId ?? undefined, incidentId: incidentId ?? undefined });
    return { runId: run.id, number: run.number, workflowId: wf.id, workflow: wf.name, status: run.status, url: runUrl(ctx, run.id) };
  },
};

// ------------------------------------------------------------------ notify

const notify: ServerProvider = {
  id: 'opsvorn.notify',
  label: 'Send notification',
  description: 'Posts a message to notification channels (Slack, email, webhooks…).',
  category: 'Opsvorn',
  kind: 'action',
  permission: 'alerts.ack',
  minRole: 'responder',
  fields: [
    F.list('channelIds', 'Channels', { required: true }),
    F.text('title', 'Title', { required: true }),
    F.text('text', 'Message'),
    F.select('severity', 'Severity', SEVERITIES, { default: 'info' }),
    F.text('url', 'Link', { help: 'Defaults to the app.' }),
  ],
  async run(call) {
    const { ctx, inputs } = call;
    const channelIds = uuids(call, 'channelIds', 'channel', 20);
    if (!channelIds.length) throw new ProviderError('Choose at least one channel');
    const title = text(inputs, 'title');
    if (!title) throw new ProviderError('Title is required');
    const sev = severityOf(text(inputs, 'severity'), 'info');
    const url = text(inputs, 'url');
    if (url && !/^https?:\/\//i.test(url)) throw new ProviderError('The link must be an http(s) URL');
    const msg = noticeMessage(ctx, {
      title: title.slice(0, 300),
      text: text(inputs, 'text').slice(0, 4000),
      url: url || `${ctx.config.baseUrl}/app-builder/apps/${call.app.id}`,
      state: NOTIFY_STATE[sev],
      severity: sev,
      data: { appId: call.app.id, appName: call.app.name, sentBy: call.user.name },
    });
    const results = await notifyChannels(ctx, channelIds, msg);
    if (!results.length) throw new ProviderError('None of the channels exist any more');
    const sent = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok && !r.skipped);
    const output = { sent, failed: failed.length, results: results.map((r) => ({ channelId: r.channelId, name: r.name, ok: r.ok, skipped: r.skipped ?? false, error: r.error ?? null })) };
    await auditAs(call, 'notify', 'channel', null, { channelIds, title: title.slice(0, 200), sent, failed: failed.length });
    if (!sent && failed.length) throw new ProviderError(`No channel accepted the message (${failed.map((r) => `${r.name}: ${r.error ?? 'failed'}`).join('; ')})`, output);
    return output;
  },
};

/** Counts for headline stats: open alerts by severity and active incidents. */
const summaryQuery: ServerProvider = {
  id: 'opsvorn.summary',
  label: 'On-call summary',
  description: 'Open alerts (by severity and status), active incidents and monitors that are down, for stat tiles.',
  category: 'Opsvorn',
  kind: 'query',
  permission: 'alerts.read',
  minRole: 'viewer',
  fields: [],
  async run(call) {
    const { ctx } = call;
    const open = await ctx.db
      .select({ severity: alerts.severity, status: alerts.status, n: sql<number>`count(*)::int` })
      .from(alerts)
      .where(ne(alerts.status, 'resolved'))
      .groupBy(alerts.severity, alerts.status);
    const bySeverity: Record<string, number> = { critical: 0, high: 0, warning: 0, info: 0 };
    let triggered = 0;
    let acknowledged = 0;
    for (const r of open) {
      bySeverity[r.severity] = (bySeverity[r.severity] ?? 0) + Number(r.n);
      if (r.status === 'acknowledged') acknowledged += Number(r.n);
      else triggered += Number(r.n);
    }
    const activeIncidents = (await listIncidents(ctx, viewerOf(call), { status: 'open' }, { limit: 500 })).length;
    const down = await ctx.db
      .select({ status: monitors.status, n: sql<number>`count(*)::int` })
      .from(monitors)
      .where(and(eq(monitors.enabled, true), inArray(monitors.status, ['down', 'degraded'])))
      .groupBy(monitors.status);
    const monitorsDown = down.find((d) => d.status === 'down')?.n ?? 0;
    const monitorsDegraded = down.find((d) => d.status === 'degraded')?.n ?? 0;
    return { openAlerts: triggered + acknowledged, triggered, acknowledged, bySeverity, activeIncidents, monitorsDown: Number(monitorsDown), monitorsDegraded: Number(monitorsDegraded) };
  },
};

export const OPSVORN_PROVIDERS: ServerProvider[] = [
  summaryQuery,
  alertsList,
  alertGet,
  alertAck,
  alertResolve,
  alertEscalate,
  alertNote,
  page,
  incidentsList,
  incidentGet,
  incidentDeclare,
  incidentUpdate,
  incidentStatus,
  incidentNote,
  incidentPage,
  monitorsList,
  monitorToggle('opsvorn.monitor.pause'),
  monitorToggle('opsvorn.monitor.resume'),
  monitorCheck,
  maintenanceCreate,
  oncallNow,
  oncallOverride,
  servicesList,
  schedulesList,
  policiesList,
  channelsList,
  usersList,
  teamsList,
  flagsList,
  flagToggle,
  workflowsList,
  workflowRuns_,
  workflowRun,
  notify,
];
