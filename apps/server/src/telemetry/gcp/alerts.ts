// Google Cloud alert notifications → Opsvorn alerts: Cloud Monitoring webhook channels (payload
// versions 1.2 and 1.1: incident open → trigger, closed → resolve, keyed by incident_id) and
// Error Reporting webhooks (version 1.0: a new or reopened error group triggers). The URL token
// is the credential.
import type { IntegrationEvent } from '../../api/integrations';
import { mapSeverity } from '../../api/integrations';
import type { Severity } from '../../shared/types';
import { clipText, num, type Obj, objectOf, str } from '../azure/util';
import { labelMap } from './resource';

export type GcpAlertSchema = 'monitoring' | 'error_reporting' | 'test';

export interface GcpAlertEvent extends IntegrationEvent {
  meta: Record<string, unknown>;
}

const MAX_DETAILS = 9_000;

const SEVERITIES: Record<string, Severity> = { critical: 'critical', error: 'high', warning: 'warning' };

/**
 * The policy's severity (CRITICAL → critical, ERROR → high, WARNING → warning); without one
 * ("no severity"), a `severity` or `priority` user label; else critical.
 */
export function gcpIncidentSeverity(incident: Obj): Severity {
  const s = (str(incident.severity) ?? '').toLowerCase();
  if (SEVERITIES[s]) return SEVERITIES[s]!;
  for (const labels of [incident.policy_user_labels, incident.policyUserLabels, objectOf(incident.metadata)?.user_labels]) {
    const l = labelMap(labels);
    const v = l.severity ?? l.priority;
    if (v) return mapSeverity(v);
  }
  return 'critical';
}

const COMPARISONS: Record<string, string> = {
  COMPARISON_GT: '>',
  COMPARISON_GE: '≥',
  COMPARISON_LT: '<',
  COMPARISON_LE: '≤',
  COMPARISON_EQ: '=',
  COMPARISON_NE: '≠',
};

const epochIso = (v: unknown): string | null => {
  const n = num(v);
  return n && n > 0 ? new Date(n * 1000).toISOString() : null;
};

const labelText = (labels: Record<string, string>) =>
  Object.entries(labels)
    .slice(0, 12)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');

function conditionLines(incident: Obj): string[] {
  const c = objectOf(incident.condition);
  const out: string[] = [];
  const name = str(incident.condition_name) ?? str(c?.displayName);
  const threshold = objectOf(c?.conditionThreshold) ?? objectOf(c?.condition_threshold);
  const absent = objectOf(c?.conditionAbsent);
  const mql = objectOf(c?.conditionMonitoringQueryLanguage);
  const promql = objectOf(c?.conditionPrometheusQueryLanguage);
  const matchedLog = objectOf(c?.conditionMatchedLog);
  if (name) out.push(`Condition: ${name}`);
  const observed = str(incident.observed_value);
  const limit = str(incident.threshold_value) ?? str(threshold?.thresholdValue);
  if (threshold) {
    const cmp = COMPARISONS[str(threshold.comparison) ?? ''] ?? str(threshold.comparison) ?? '';
    const forDur = str(threshold.duration);
    out.push(`Threshold: ${cmp ? `${cmp} ` : ''}${limit ?? '?'}${forDur && forDur !== '0s' ? ` for ${forDur}` : ''}`);
    if (str(threshold.filter)) out.push(`Filter: ${str(threshold.filter)}`);
  } else if (limit) {
    out.push(`Threshold: ${limit}`);
  }
  if (absent) out.push(`Metric absent for ${str(absent.duration) ?? '?'}${str(absent.filter) ? `: ${str(absent.filter)}` : ''}`);
  if (mql && str(mql.query)) out.push(`MQL: ${str(mql.query)}`);
  if (promql && str(promql.query)) out.push(`PromQL: ${str(promql.query)}${str(promql.duration) ? ` for ${str(promql.duration)}` : ''}`);
  if (matchedLog && str(matchedLog.filter)) out.push(`Log filter: ${str(matchedLog.filter)}`);
  if (observed) out.push(`Observed value: ${observed}`);
  return out;
}

/** Monitoring incident (webhook payload 1.2 or 1.1). */
export function monitoringIncidentEvent(incident: Obj, version: string | null): GcpAlertEvent {
  const id = str(incident.incident_id) ?? str(incident.incidentId);
  const policy = str(incident.policy_name) ?? str(incident.policyName);
  const condition = str(incident.condition_name) ?? str(objectOf(incident.condition)?.displayName);
  const state = (str(incident.state) ?? 'open').toLowerCase();
  const generated = str(incident.summary);
  const resource = objectOf(incident.resource);
  const resourceType = str(resource?.type);
  const resourceLabels = labelMap(resource?.labels);
  const resourceName = str(incident.resource_display_name) ?? str(incident.resource_name) ?? resourceLabels.instance_id ?? null;
  const metric = objectOf(incident.metric);
  const metricLabels = labelMap(metric?.labels);
  const project = str(incident.scoping_project_id) ?? resourceLabels.project_id ?? null;
  const url = str(incident.url);
  const doc = objectOf(incident.documentation);
  const links = (Array.isArray(doc?.links) ? doc.links : [])
    .map((l) => objectOf(l))
    .filter((l): l is Obj => !!l && !!str(l.url))
    .map((l) => `${str(l.displayName) ?? str(l.display_name) ?? 'Link'}: ${str(l.url)}`);
  const severity = gcpIncidentSeverity(incident);
  const lead = policy ?? condition ?? 'Google Cloud Monitoring incident';
  const summary = generated ? `${policy ? `${policy}: ` : ''}${generated}` : `${lead}${condition && condition !== lead ? `: ${condition}` : ''}${resourceName ? ` on ${resourceName}` : ''}`;

  const details = [
    generated,
    '',
    policy ? `Policy: ${policy}` : null,
    ...conditionLines(incident),
    resourceType || resourceName
      ? `Resource: ${resourceName ?? '?'}${str(incident.resource_type_display_name) ?? resourceType ? ` (${str(incident.resource_type_display_name) ?? resourceType})` : ''}`
      : null,
    Object.keys(resourceLabels).length ? `Resource labels: ${labelText(resourceLabels)}` : null,
    metric ? `Metric: ${str(metric.displayName) ?? str(metric.type) ?? '?'}${str(metric.displayName) && str(metric.type) ? ` (${str(metric.type)})` : ''}` : null,
    Object.keys(metricLabels).length ? `Metric labels: ${labelText(metricLabels)}` : null,
    `Severity: ${str(incident.severity) ?? 'no severity'}`,
    epochIso(incident.started_at) ? `Started: ${epochIso(incident.started_at)}` : null,
    epochIso(incident.ended_at) ? `Ended: ${epochIso(incident.ended_at)}` : null,
    doc && str(doc.content) ? `\n${clipText(str(doc.content)!, 4_000)}` : null,
    url || links.length ? '' : null,
    url ? `Incident: ${url}` : null,
    ...links,
  ].filter((s): s is string => s !== null);
  while (details[0] === '') details.shift();

  return finish({
    action: state === 'closed' ? 'resolve' : 'trigger',
    dedupKey: id ? `gcp:incident:${id}` : `gcp:incident:${policy ?? ''}:${condition ?? ''}:${resourceName ?? ''}`,
    summary,
    details: details.join('\n'),
    severity,
    meta: {
      schema: `monitoring ${version ?? '1.2'}`,
      incidentId: id,
      state,
      policy,
      condition,
      severity: str(incident.severity),
      project,
      resourceType,
      resource: resourceName,
      metricType: str(metric?.type),
      link: url,
      renotify: incident.renotify === true,
    },
  });
}

/** Error Reporting notification (payload 1.0). */
function errorReportingEvent(o: Obj): GcpAlertEvent {
  const group = objectOf(o.group_info) ?? {};
  const exception = objectOf(o.exception_info) ?? {};
  const event = objectOf(o.event_info) ?? {};
  const link = str(group.detail_link);
  const type = str(exception.type);
  const message = str(exception.message);
  const service = str(event.service);
  const version = str(event.version);
  const subject = str(o.subject);
  const summary = subject ?? `${type ?? 'Error'}${message ? `: ${message}` : ''}${service ? ` in ${service}` : ''}`;
  const request = [str(event.request_method), str(event.request_url)].filter(Boolean).join(' ');
  const details = [
    type || message ? `${type ?? 'Exception'}: ${message ?? ''}` : null,
    service ? `Service: ${service}${version ? ` (${version})` : ''}` : null,
    request ? `Request: ${request}${str(event.response_status) ? ` → ${str(event.response_status)}` : ''}` : null,
    str(event.user_agent) ? `User agent: ${str(event.user_agent)}` : null,
    str(event.referrer) ? `Referrer: ${str(event.referrer)}` : null,
    str(group.project_id) ? `Project: ${str(group.project_id)}` : null,
    str(event.log_message) ? `\n${clipText(str(event.log_message)!, 5_000)}` : null,
    link ? `\nError group: ${link}` : null,
  ].filter((s): s is string => s !== null);
  return finish({
    action: 'trigger',
    dedupKey: link ? `gcp:errorreporting:${link}` : `gcp:errorreporting:${str(group.project_id) ?? ''}:${service ?? ''}:${type ?? ''}:${message ?? ''}`,
    summary,
    details: details.join('\n'),
    severity: 'high',
    meta: { schema: 'error_reporting 1.0', project: str(group.project_id), service, version, exceptionType: type, link },
  });
}

const finish = (ev: GcpAlertEvent): GcpAlertEvent => ({
  ...ev,
  summary: clipText(ev.summary.replace(/\s+/g, ' ').trim(), 480),
  details: ev.details ? clipText(ev.details, MAX_DETAILS) : ev.details,
  dedupKey: ev.dedupKey ? ev.dedupKey.slice(0, 500) : ev.dedupKey,
});

/** A Monitoring incident payload's incident object, or null. */
export function incidentOf(body: unknown): Obj | null {
  const o = objectOf(body);
  const incident = objectOf(o?.incident);
  return incident && (str(incident.incident_id) || str(incident.incidentId) || str(incident.policy_name) || str(incident.state)) ? incident : null;
}

/**
 * Normalizes a notification body into alert events; throws a message for unknown payloads. The
 * console's "Test connection" sends a sample incident with version "test": it opens no alert.
 */
export function gcpAlertEvents(body: unknown): { schema: GcpAlertSchema; events: GcpAlertEvent[]; test?: string } {
  const o = objectOf(body);
  if (!o) throw new Error('Expected a JSON object from a Google Cloud webhook notification channel');
  const incident = incidentOf(o);
  if (str(o.version)?.toLowerCase() === 'test') {
    return { schema: 'test', events: [], test: `Test notification${incident && str(incident.summary) ? ` (${str(incident.summary)})` : ''} from a Cloud Monitoring webhook channel` };
  }
  if (incident) return { schema: 'monitoring', events: [monitoringIncidentEvent(incident, str(o.version))] };
  if (objectOf(o.group_info) || objectOf(o.exception_info)) return { schema: 'error_reporting', events: [errorReportingEvent(o)] };
  throw new Error('Not a Cloud Monitoring or Error Reporting notification (expected {"version": "1.2", "incident": {...}})');
}
