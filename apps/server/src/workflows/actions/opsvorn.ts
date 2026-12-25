// Opsvorn actions: notify, page, alert and incident operations, maintenance, monitor checks and
// the on-call roster. They call the same functions as the API, as a "Workflow: <name>" actor.
import { and, desc, eq, gt, gte, inArray, isNull, lte, ne } from 'drizzle-orm';
import { alerts, checkResults, incidents, maintenanceWindows, monitors, scheduleOverrides, schedules, services, users } from '../../db/schema';
import { addAlertLog } from '../../engine/alert-log';
import { ackAlert, createAlert, escalateAlert, resolveAlert, type Actor } from '../../engine/alerts';
import { addNote } from '../../engine/incident-activity';
import { keyOf, incidentUrl, stateOf, type IncidentActor } from '../../engine/incident-core';
import { declareIncident, findIncident, updateIncident, type UpdateInput } from '../../engine/incidents';
import { onCallAt } from '../../engine/oncall';
import { UUID_RE } from '../../api/helpers';
import { sleep } from '../../lib/util';
import { notifyChannels, noticeMessage } from '../../notify/send';
import type { MessageState } from '../../notify/messages';
import { INCIDENT_SEVERITIES, INCIDENT_STATES, type IncidentSeverity, type IncidentState } from '../../shared/incidents';
import type { Severity } from '../../shared/types';
import { wfState, workflowEngineRef } from '../state';
import { ActionError, alertNumber, bool, fromHttpError, invalid, list, num, optStr, str, type ActionContext, type ActionHandler } from './types';

const SEVERITIES: Severity[] = ['critical', 'high', 'warning', 'info'];

export const actorName = (ac: ActionContext) => `Workflow: ${ac.run.workflowName}`;
const alertActor = (ac: ActionContext): Actor => ({ userId: null, via: 'workflow', name: actorName(ac), decided: true });
const incidentActor = (ac: ActionContext): IncidentActor => ({ userId: null, name: actorName(ac), via: 'workflow' });

function severity(v: unknown, def: Severity): Severity {
  const s = str(v).toLowerCase();
  if (!s) return def;
  if (!SEVERITIES.includes(s as Severity)) throw invalid(`Unknown severity "${s}" (use ${SEVERITIES.join(', ')})`);
  return s as Severity;
}

function incidentSeverity(v: unknown): IncidentSeverity | undefined {
  const s = str(v).toUpperCase().replace(/^SEV(\d)$/, 'SEV-$1');
  if (!s) return undefined;
  const match = INCIDENT_SEVERITIES.find((x) => x.toUpperCase() === s);
  if (!match) throw invalid(`Unknown incident severity "${str(v)}"`);
  return match;
}

const uuids = (v: unknown, what: string): string[] => {
  const ids = list(v);
  const bad = ids.find((id) => !UUID_RE.test(id));
  if (bad) throw invalid(`"${bad}" is not a valid ${what} id`);
  return [...new Set(ids)];
};

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw fromHttpError(err);
  }
}

async function loadIncident(ac: ActionContext, ref: unknown) {
  const r = str(ref);
  if (!r) throw invalid('Incident is required (this run was not started by an incident)');
  const row = await findIncident(ac.ctx, r);
  if (!row) throw invalid(`Incident "${r}" not found`);
  return row;
}

async function assertMonitors(ac: ActionContext, ids: string[]) {
  if (!ids.length) throw invalid('Choose at least one monitor');
  const found = await ac.ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids));
  if (found.length !== ids.length) throw invalid('One or more monitors do not exist');
}

async function startWindow(ac: ActionContext, title: string, description: string, monitorIds: string[], minutes: number) {
  const startsAt = new Date();
  const endsAt = new Date(startsAt.getTime() + minutes * 60_000);
  const [row] = await ac.ctx.db
    .insert(maintenanceWindows)
    .values({ title: title.slice(0, 200), description, monitorIds, strategy: 'once', startsAt, endsAt, timezone: 'UTC', active: true })
    .returning({ id: maintenanceWindows.id });
  await ac.ctx.maintenance.refresh();
  ac.ctx.wake.scheduler();
  return { id: row!.id, startsAt, endsAt };
}

const NOTIFY_STATE: Record<Severity, MessageState> = { critical: 'triggered', high: 'triggered', warning: 'degraded', info: 'test' };

const notify: ActionHandler = async (inputs, ac) => {
  const channelIds = uuids(inputs.channelIds, 'channel');
  if (!channelIds.length) throw invalid('Choose at least one channel');
  const title = str(inputs.title);
  if (!title) throw invalid('Title is required');
  const sev = severity(inputs.severity, 'info');
  const msg = noticeMessage(ac.ctx, {
    title,
    text: str(inputs.text),
    url: str(inputs.url) || ac.run.url,
    state: NOTIFY_STATE[sev],
    severity: sev,
    data: { workflowId: ac.run.workflowId, workflowRunId: ac.run.id },
  });
  const results = await notifyChannels(ac.ctx, channelIds, msg);
  const sent = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok && !r.skipped);
  for (const r of failed) ac.log(`${r.name}: ${r.error ?? 'failed'}`, 'warn');
  const output = { sent, failed: failed.length, results: results.map((r) => ({ channelId: r.channelId, name: r.name, ok: r.ok, skipped: r.skipped ?? false, error: r.error ?? null })) };
  if (!sent && failed.length) throw new ActionError(`No channel accepted the message (${failed.map((r) => `${r.name}: ${r.error ?? 'failed'}`).join('; ')})`, true, output);
  if (!results.length) throw invalid('None of the channels exist any more');
  return output;
};

const page: ActionHandler = async (inputs, ac) => {
  const serviceId = str(inputs.serviceId);
  if (!UUID_RE.test(serviceId)) throw invalid('Choose the service to page');
  const [svc] = await ac.ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
  if (!svc) throw invalid('The service no longer exists');
  const summary = str(inputs.summary);
  if (!summary) throw invalid('Summary is required');
  const { alert, created } = await wrap(() =>
    createAlert(
      ac.ctx,
      {
        serviceId,
        summary: summary.slice(0, 500),
        details: str(inputs.details),
        severity: severity(inputs.severity, 'high'),
        source: 'workflow',
        dedupKey: optStr(inputs.dedupKey) ?? `wf:${ac.run.id}:${ac.path}`,
        meta: { workflowId: ac.run.workflowId, workflowRunId: ac.run.id, workflowName: ac.run.workflowName, chainDepth: ac.run.chainDepth + 1 },
      },
      alertActor(ac),
    ),
  );
  ac.log(created ? `Opened alert #${alert.id}` : `Merged into open alert #${alert.id}`);
  return { alertId: alert.id, created, url: `${ac.ctx.config.baseUrl}/alerts/${alert.id}` };
};

const ack: ActionHandler = async (inputs, ac) => {
  const id = alertNumber(inputs.alertId);
  const { alert, changed } = await wrap(() => ackAlert(ac.ctx, id, alertActor(ac)));
  return { alertId: alert.id, changed, status: alert.status };
};

const resolve: ActionHandler = async (inputs, ac) => {
  const id = alertNumber(inputs.alertId);
  const note = str(inputs.note);
  const [exists] = await ac.ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, id));
  if (!exists) throw invalid(`Alert #${id} not found`);
  if (note) await addAlertLog(ac.ctx.db, id, 'note', `${actorName(ac)}: ${note}`, null, { workflowId: ac.run.workflowId, workflowRunId: ac.run.id });
  const { alert, changed } = await wrap(() => resolveAlert(ac.ctx, id, alertActor(ac)));
  return { alertId: alert.id, changed, status: alert.status };
};

const escalate: ActionHandler = async (inputs, ac) => {
  const id = alertNumber(inputs.alertId);
  const alert = await wrap(() => escalateAlert(ac.ctx, id, alertActor(ac)));
  return { alertId: alert.id, status: alert.status, escalationStep: alert.escalationStep };
};

const alertNote: ActionHandler = async (inputs, ac) => {
  const id = alertNumber(inputs.alertId);
  const message = str(inputs.message);
  if (!message) throw invalid('Note is required');
  const [exists] = await ac.ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, id));
  if (!exists) throw invalid(`Alert #${id} not found`);
  await addAlertLog(ac.ctx.db, id, 'note', message, null, { workflowId: ac.run.workflowId, workflowRunId: ac.run.id, workflowName: ac.run.workflowName });
  return { alertId: id };
};

const declare: ActionHandler = async (inputs, ac) => {
  const title = str(inputs.title);
  if (!title) throw invalid('Title is required');
  const alertIds = list(inputs.alertIds).map((v) => alertNumber(v));
  const serviceIds = uuids(inputs.serviceIds, 'service');
  const state = wfState(ac.ctx);
  // The incident's bus event is matched against incident workflows only after this settles, so
  // the declaring workflow (and its chain depth) is known: a workflow never re-triggers itself.
  const declaring = declareIncident(
    ac.ctx,
    {
      title: title.slice(0, 200),
      severity: incidentSeverity(inputs.severity) ?? 'SEV-2',
      summary: str(inputs.summary) || undefined,
      serviceIds: serviceIds.length ? serviceIds : undefined,
      alertIds: [...new Set(alertIds)],
      notifyChannelIds: uuids(inputs.notifyChannelIds, 'channel'),
      commanderId: null,
    },
    incidentActor(ac),
  ).then((row) => {
    state.declaredBy.set(row.id, { workflowId: ac.run.workflowId, chainDepth: ac.run.chainDepth + 1 });
    if (state.declaredBy.size > 500) state.declaredBy.delete(state.declaredBy.keys().next().value!);
    return row;
  });
  state.declaring.add(declaring);
  const row = await wrap(() => declaring).finally(() => state.declaring.delete(declaring));
  ac.log(`Declared ${keyOf(row)}`);
  return { incidentId: row.id, key: keyOf(row), url: incidentUrl(ac.ctx, row) };
};

const incidentNote: ActionHandler = async (inputs, ac) => {
  const row = await loadIncident(ac, inputs.incident);
  const body = str(inputs.body);
  const url = str(inputs.url);
  if (!body && !url) throw invalid('Note is required');
  if (url && !/^https?:\/\//i.test(url)) throw invalid('The link must be an http(s) URL');
  const starred = bool(inputs.starred);
  const entry = await wrap(() => addNote(ac.ctx, row, url ? { type: 'link', url, body: body || undefined, starred } : { type: 'note', body, starred }, incidentActor(ac)));
  return { incidentId: row.id, entryId: entry.id };
};

const incidentUpdate: ActionHandler = async (inputs, ac) => {
  const row = await loadIncident(ac, inputs.incident);
  const patch: UpdateInput = {};
  const sev = incidentSeverity(inputs.severity);
  if (sev) patch.severity = sev;
  const state = str(inputs.state).toLowerCase();
  if (state) {
    if (!INCIDENT_STATES.includes(state as IncidentState)) throw invalid(`Unknown incident state "${state}"`);
    patch.state = state as IncidentState;
  }
  const summary = str(inputs.summary);
  if (summary) patch.summary = summary;
  if (!Object.keys(patch).length) throw invalid('Set at least one of severity, state or summary');
  const { changed } = await wrap(() => updateIncident(ac.ctx, row, patch, incidentActor(ac)));
  return { incidentId: row.id, changed };
};

const maintenance: ActionHandler = async (inputs, ac) => {
  const monitorIds = uuids(inputs.monitorIds, 'monitor');
  await assertMonitors(ac, monitorIds);
  const minutes = num(inputs.durationMinutes, 'Duration', 30);
  if (minutes <= 0 || minutes > 7 * 24 * 60) throw invalid('Duration must be between 1 minute and 7 days');
  const w = await startWindow(ac, str(inputs.title) || `Automated maintenance (${ac.run.workflowName})`, str(inputs.description) || `Started by workflow run #${ac.run.number}`, monitorIds, minutes);
  return { windowId: w.id, startsAt: w.startsAt.toISOString(), endsAt: w.endsAt.toISOString() };
};

const mute: ActionHandler = async (inputs, ac) => {
  const monitorIds = uuids(inputs.monitorId, 'monitor').slice(0, 1);
  await assertMonitors(ac, monitorIds);
  const [m] = await ac.ctx.db.select({ name: monitors.name }).from(monitors).where(eq(monitors.id, monitorIds[0]!));
  const minutes = num(inputs.minutes, 'Minutes', 30);
  if (minutes <= 0 || minutes > 7 * 24 * 60) throw invalid('Minutes must be between 1 and 10080');
  const reason = str(inputs.reason);
  const w = await startWindow(ac, `Muted ${m!.name} (${ac.run.workflowName})`, reason || `Muted by workflow run #${ac.run.number}`, monitorIds, minutes);
  return { windowId: w.id, until: w.endsAt.toISOString() };
};

const check: ActionHandler = async (inputs, ac) => {
  const id = str(inputs.monitorId);
  if (!UUID_RE.test(id)) throw invalid('Choose a monitor');
  const [m] = await ac.ctx.db.select({ id: monitors.id, type: monitors.type }).from(monitors).where(eq(monitors.id, id));
  if (!m) throw invalid('The monitor no longer exists');
  if (m.type === 'heartbeat') throw invalid('Heartbeat monitors cannot be checked on demand');
  const engine = workflowEngineRef(ac.ctx);
  if (!engine) throw invalid('Monitor checks are not available on this instance');
  const since = new Date(Date.now() - 1000);
  const dispatched = await engine.scheduler.runNow(id);
  if (!bool(inputs.wait, true)) return { dispatched, status: null, message: null, latencyMs: null };
  const deadline = Date.now() + Math.max(5000, ac.timeoutMs - 2000);
  while (Date.now() < deadline) {
    if (ac.signal.aborted) throw new ActionError('Cancelled', false);
    const [r] = await ac.ctx.db
      .select({ status: checkResults.status, message: checkResults.message, latencyMs: checkResults.latencyMs })
      .from(checkResults)
      .where(and(eq(checkResults.monitorId, id), gte(checkResults.createdAt, since)))
      .orderBy(desc(checkResults.id))
      .limit(1);
    if (r) {
      ac.log(`Check result: ${r.status}${r.message ? ` (${r.message})` : ''}`);
      return { dispatched, status: r.status, message: r.message, latencyMs: r.latencyMs };
    }
    await sleep(500);
  }
  throw new ActionError('No check result arrived in time', true, { dispatched });
};

const oncall: ActionHandler = async (inputs, ac) => {
  const ids = uuids(inputs.scheduleIds, 'schedule');
  const list = await ac.ctx.db
    .select()
    .from(schedules)
    .where(ids.length ? inArray(schedules.id, ids) : undefined);
  const now = new Date();
  const overrides = list.length
    ? await ac.ctx.db
        .select()
        .from(scheduleOverrides)
        .where(and(inArray(scheduleOverrides.scheduleId, list.map((s) => s.id)), lte(scheduleOverrides.startAt, now), gt(scheduleOverrides.endAt, now)))
    : [];
  const people = await ac.ctx.db.select({ id: users.id, name: users.name }).from(users);
  const names = new Map(people.map((u) => [u.id, u.name]));
  const result = list
    .map((s) => ({
      id: s.id,
      name: s.name,
      users: onCallAt(s, overrides.filter((o) => o.scheduleId === s.id), now).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const openAlerts = (await ac.ctx.db.select({ id: alerts.id }).from(alerts).where(ne(alerts.status, 'resolved'))).length;
  const open = await ac.ctx.db.select({ state: incidents.state, status: incidents.status }).from(incidents).where(isNull(incidents.resolvedAt));
  const activeIncidents = open.filter((r) => stateOf(r) !== 'resolved').length;
  const lines = result.map((s) => `${s.name}: ${s.users.length ? s.users.map((u) => u.name).join(', ') : 'nobody'}`);
  lines.push(`${openAlerts} open alert${openAlerts === 1 ? '' : 's'}, ${activeIncidents} active incident${activeIncidents === 1 ? '' : 's'}`);
  return { schedules: result, text: lines.join('\n'), openAlerts, activeIncidents };
};

export const OPSVORN_ACTIONS: Record<string, ActionHandler> = {
  'opsvorn.notify': notify,
  'opsvorn.page': page,
  'opsvorn.alert.ack': ack,
  'opsvorn.alert.resolve': resolve,
  'opsvorn.alert.escalate': escalate,
  'opsvorn.alert.note': alertNote,
  'opsvorn.incident.declare': declare,
  'opsvorn.incident.note': incidentNote,
  'opsvorn.incident.update': incidentUpdate,
  'opsvorn.maintenance': maintenance,
  'opsvorn.monitor.mute': mute,
  'opsvorn.monitor.check': check,
  'opsvorn.oncall': oncall,
};
