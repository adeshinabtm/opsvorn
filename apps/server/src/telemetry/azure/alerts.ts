// Azure Monitor action group webhooks → Opsvorn alerts. Accepts the common alert schema (metric,
// log search, activity log, Service/Resource Health, Prometheus and smart detector variants) and
// the older non-common schemas (metric alerts, activity log alerts, log search alerts v1, budget
// notifications). The URL token is the credential; Secure Webhook's Entra token is ignored.
import type { IntegrationEvent } from '../../api/integrations';
import type { Severity } from '../../shared/types';
import { impactedServices, RESOLVED_STAGES, serviceHealthUrl } from './activity';
import { parseResourceId } from './resource-id';
import { clipText, num, objectOf, type Obj, str, stripHtml } from './util';

export type AzureAlertSchema = 'common' | 'metric' | 'activity_log' | 'log_search' | 'budget';

export interface AzureAlertEvent extends IntegrationEvent {
  meta: Record<string, unknown>;
}

const SEVERITIES: Record<string, Severity> = {
  sev0: 'critical',
  '0': 'critical',
  critical: 'critical',
  sev1: 'high',
  '1': 'high',
  error: 'high',
  sev2: 'warning',
  '2': 'warning',
  warning: 'warning',
  sev3: 'info',
  '3': 'info',
  informational: 'info',
  sev4: 'info',
  '4': 'info',
  verbose: 'info',
};

/** Sev0 → critical, Sev1 → high, Sev2 → warning, Sev3/Sev4 → info (also "0".."4" and Azure's level names). */
export function azureSeverity(v: unknown, fallback: Severity = 'critical'): Severity {
  const s = (str(v) ?? '').toLowerCase().replace(/\s+/g, '');
  return SEVERITIES[s] ?? fallback;
}

const portal = (id: string | null | undefined) => (id ? `https://portal.azure.com/#resource${id}` : null);

/** Display name of a resource id, keeping the sender's casing (parsed ids are lower-cased). */
function nameOf(raw: string | null | undefined): string | null {
  const ref = parseResourceId(raw);
  if (!ref) return null;
  if (!ref.name) return ref.resourceGroup ?? ref.subscriptionId;
  const last = raw!.trim().replace(/\/+$/, '').split('/').pop()!;
  return last.toLowerCase() === ref.name ? last : ref.name;
}
const MAX_DETAILS = 9_000;

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function dims(v: unknown): string {
  const parts = list(v)
    .map((d) => objectOf(d))
    .filter((d): d is Obj => !!d && !!str(d.name))
    .map((d) => `${str(d.name)}=${str(d.value) ?? ''}`);
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

const OPERATORS: Record<string, string> = {
  greaterthan: '>',
  greaterthanorequal: '≥',
  lessthan: '<',
  lowerthan: '<',
  lessthanorequal: '≤',
  lowerthanorequal: '≤',
  equals: '=',
  equal: '=',
  notequals: '≠',
  greaterorlessthan: '> or <',
};
const op = (v: unknown) => {
  const s = str(v);
  return s ? (OPERATORS[s.toLowerCase().replace(/\s+/g, '')] ?? s) : null;
};

const fmt = (v: unknown) => {
  const n = num(v);
  return n === null ? (str(v) ?? '?') : String(Math.round(n * 1000) / 1000);
};

/** One line per criterion of a metric or log (v2) alert condition. */
function conditionLines(condition: Obj | null): string[] {
  if (!condition) return [];
  const out: string[] = [];
  const window = str(condition.windowSize);
  for (const raw of list(condition.allOf)) {
    const c = objectOf(raw);
    if (!c) continue;
    const query = str(c.searchQuery);
    const metric = str(c.metricName) ?? (query ? str(c.metricMeasureColumn) ?? 'results' : null) ?? 'metric';
    const ns = str(c.metricNamespace);
    const agg = str(c.timeAggregation);
    const operator = op(c.operator);
    const threshold = c.threshold === null || c.threshold === undefined ? null : fmt(c.threshold);
    let line = `${agg ? `${agg} ` : ''}${metric}${ns ? ` (${ns})` : ''}`;
    if (str(c.webTestName)) line += ` of availability test ${str(c.webTestName)}`;
    line += ` = ${fmt(c.metricValue)}`;
    if (operator && threshold !== null) line += `, threshold ${operator} ${threshold}`;
    if (str(c.alertSensitivity)) line += ` (dynamic, ${str(c.alertSensitivity)!.toLowerCase()} sensitivity)`;
    if (window) line += ` over ${window}`;
    line += dims(c.dimensions);
    out.push(line);
    if (query) out.push(`Query: ${clipText(query, 1500)}`);
    const link = str(c.linkToFilteredSearchResultsUI) ?? str(c.linkToSearchResultsUI);
    if (link) out.push(`Search results: ${link}`);
    for (const row of list(c.event).slice(0, 5)) {
      const pairs = list(row)
        .map((p) => objectOf(p))
        .filter((p): p is Obj => !!p)
        .map((p) => `${str(p.name)}=${clipText(str(p.value) ?? '', 200)}`);
      if (pairs.length) out.push(`Event: ${pairs.join(', ')}`);
    }
  }
  const start = str(condition.windowStartTime);
  const end = str(condition.windowEndTime);
  if (start && end) out.push(`Window: ${start} – ${end}`);
  return out;
}

/** Log search alerts v1 (common-schema context or the old flat payload). */
function logSearchLines(c: Obj): string[] {
  const out: string[] = [];
  const query = str(c.SearchQuery);
  if (query) out.push(`Query: ${clipText(query, 1500)}`);
  const count = num(c.ResultCount);
  const operator = op(c.Operator ?? c.AlertThresholdOperator);
  const threshold = c.Threshold ?? c.AlertThresholdValue;
  if (count !== null) out.push(`Results: ${count}${operator && threshold !== undefined ? `, threshold ${operator} ${fmt(threshold)}` : ''}${dims(c.Dimensions)}`);
  const start = str(c.SearchIntervalStartTimeUtc);
  const end = str(c.SearchIntervalEndtimeUtc) ?? str(c.SearchIntervalEndTimeUtc);
  if (start && end) out.push(`Window: ${start} – ${end}`);
  const link = str(c.LinkToFilteredSearchResultsUI) ?? str(c.LinkToSearchResults);
  if (link) out.push(`Search results: ${link}`);
  return out;
}

type ActivityAlertEvent = Omit<AzureAlertEvent, 'severity'> & { severity?: Severity };

/** Activity log alert context (common `alertContext` or legacy `context.activityLog`). */
function activityAlert(a: Obj, rule: string | null, fallbackKey: string, subscriptionId: string | null, target: string | null = null): ActivityAlertEvent {
  const source = str(a.eventSource) ?? '';
  const operation = str(a.operationName) ?? '';
  const props = objectOf(a.properties) ?? {};
  const resourceId = str(a.resourceId) ?? str(objectOf(a.authorization)?.scope) ?? str(props.entity) ?? target;
  const ref = parseResourceId(resourceId);
  const label = nameOf(resourceId) ?? resourceId;
  const sub = subscriptionId ?? str(a.subscriptionId) ?? ref?.subscriptionId ?? null;
  const meta: Record<string, unknown> = { eventSource: source || null, operationName: operation || null };

  if (/^servicehealth$/i.test(source)) {
    const title = str(props.title) ?? str(props.defaultLanguageTitle) ?? 'Azure Service Health event';
    const stage = str(props.stage) ?? '';
    const type = str(props.incidentType) ?? 'Incident';
    const tracking = str(props.trackingId);
    const impacted = impactedServices(props.impactedServices);
    const body = str(props.communication) ?? str(props.defaultLanguageContent);
    const url = serviceHealthUrl(tracking, sub);
    const resolved = RESOLVED_STAGES.test(stage) || /^resolved$/i.test(str(a.status) ?? '');
    return {
      // Stateless in Azure: every communication is a new alert, so key by tracking id.
      action: resolved ? 'resolve' : 'trigger',
      dedupKey: tracking ? `azure:servicehealth:${tracking}` : fallbackKey,
      summary: `Azure ${type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}: ${title}`,
      details: [
        str(props.service) ?? (impacted.services.join(', ') || null) ? `Service: ${str(props.service) ?? impacted.services.join(', ')}` : null,
        str(props.region) ?? (impacted.regions.join(', ') || null) ? `Regions: ${str(props.region) ?? impacted.regions.join(', ')}` : null,
        tracking ? `Tracking id: ${tracking}` : null,
        stage ? `Stage: ${stage}` : null,
        str(props.impactStartTime) ? `Impact start: ${str(props.impactStartTime)}` : null,
        body ? `\n${clipText(stripHtml(body), 4000)}` : null,
        `\nService Health: ${url}`,
      ]
        .filter(Boolean)
        .join('\n'),
      severity: /^incident$/i.test(type) ? (props.isHIR === 'true' || props.isHIR === true ? 'critical' : 'high') : /^(actionrequired|security)$/i.test(type) ? 'warning' : 'info',
      meta: { ...meta, trackingId: tracking, stage: stage || null, incidentType: type, link: url },
    };
  }

  if (/^resourcehealth$/i.test(source)) {
    const status = str(props.currentHealthStatus) ?? '';
    const stage = /\/healthevent\/(\w+)\/action$/i.exec(operation)?.[1] ?? '';
    const resolved = /^resolved$/i.test(stage) || /^available$/i.test(status);
    const head = `${label ?? 'Resource'} is ${status ? status.toLowerCase() : 'reported by Resource Health'}`;
    return {
      action: resolved ? 'resolve' : 'trigger',
      dedupKey: ref ? `azure:resourcehealth:${ref.id}` : fallbackKey,
      summary: `${head}${str(props.title) ? `: ${str(props.title)}` : ''}`,
      details: [
        ref ? `Resource: ${ref.id}` : null,
        status ? `Health: ${status}${str(props.previousHealthStatus) ? ` (was ${str(props.previousHealthStatus)})` : ''}` : null,
        str(props.cause) ? `Cause: ${str(props.cause)}` : null,
        str(props.type) ? `Type: ${str(props.type)}` : null,
        str(props.details) ? `\n${clipText(stripHtml(str(props.details)!), 3000)}` : null,
        ref ? `\nPortal: ${portal(ref.id)}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
      severity: /^unavailable$/i.test(status) ? 'high' : /^degraded$/i.test(status) ? 'warning' : 'info',
      meta: { ...meta, resource: ref?.id ?? null, healthStatus: status || null, link: portal(ref?.id) },
    };
  }

  const caller = str(a.caller);
  const status = str(a.status) ?? '';
  const summary = `${rule ?? 'Activity log alert'}: ${operation || source}${label ? ` on ${label}` : ''}${status ? ` (${status})` : ''}`;
  const extra = Object.entries(props)
    .filter(([k, v]) => !['hierarchy', 'activeAutoscaleProfile', 'ancestors', 'policies'].includes(k) && v !== null && v !== '')
    .slice(0, 20)
    .map(([k, v]) => `  ${k}: ${clipText(str(v) ?? '', 300)}`);
  return {
    action: 'trigger',
    dedupKey: fallbackKey,
    summary,
    details: [
      operation ? `Operation: ${operation}` : null,
      source ? `Category: ${source}` : null,
      status ? `Status: ${status}${str(a.subStatus) ? ` (${str(a.subStatus)})` : ''}` : null,
      caller ? `Caller: ${caller}` : null,
      ref ? `Resource: ${ref.id}` : resourceId ? `Scope: ${resourceId}` : null,
      str(a.correlationId) ? `Correlation id: ${str(a.correlationId)}` : null,
      str(a.eventTimestamp) ? `Event time: ${str(a.eventTimestamp)}` : null,
      extra.length ? `Properties:\n${extra.join('\n')}` : null,
      ref ? `\nPortal: ${portal(ref.id)}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
    severity: /^(critical)$/i.test(str(a.level) ?? '') ? 'critical' : /^error$/i.test(str(a.level) ?? '') ? 'high' : /^warning$/i.test(str(a.level) ?? '') ? 'warning' : undefined,
    meta: { ...meta, caller, resource: ref?.id ?? resourceId ?? null, link: portal(ref?.id) },
  };
}

function customLines(v: unknown): string[] {
  const o = objectOf(v);
  if (!o) return [];
  const entries = Object.entries(o).filter(([, x]) => x !== null && x !== undefined && x !== '');
  return entries.length ? [`Custom properties:\n${entries.map(([k, x]) => `  ${k}: ${clipText(str(x) ?? '', 300)}`).join('\n')}`] : [];
}

const finish = (ev: AzureAlertEvent): AzureAlertEvent => ({
  ...ev,
  summary: clipText(ev.summary.replace(/\s+/g, ' ').trim(), 480),
  details: ev.details ? clipText(ev.details, MAX_DETAILS) : ev.details,
  dedupKey: ev.dedupKey ? ev.dedupKey.slice(0, 500) : ev.dedupKey,
});

/** Common alert schema payload → event. */
function commonEvent(data: Obj): AzureAlertEvent {
  const e = objectOf(data.essentials) ?? {};
  const ctx = objectOf(data.alertContext) ?? {};
  const alertId = str(e.alertId);
  const rule = str(e.alertRule) ?? 'Azure Monitor alert';
  const targets = list(e.alertTargetIDs).map(str).filter((s): s is string => !!s);
  const items = list(e.configurationItems).map(str).filter((s): s is string => !!s);
  const target = targets.length ? parseResourceId(targets[0]) : null;
  const targetLabel = items.length ? items.slice(0, 3).join(', ') + (items.length > 3 ? ` +${items.length - 3}` : '') : nameOf(targets[0]);
  const condition = (str(e.monitorCondition) ?? 'Fired').toLowerCase();
  const signal = str(e.signalType) ?? '';
  const service = str(e.monitoringService) ?? '';
  const dedupKey = alertId ? alertId.toLowerCase() : `azure:${rule}:${targets.join(',')}`.toLowerCase();
  const subscriptionId = target?.subscriptionId ?? parseResourceId(alertId)?.subscriptionId ?? null;
  const investigation = str(e.investigationLink);
  const meta: Record<string, unknown> = {
    alertRule: rule,
    signalType: signal || null,
    monitoringService: service || null,
    severity: str(e.severity),
    target: targets[0] ?? null,
    firedAt: str(e.firedDateTime),
    resolvedAt: str(e.resolvedDateTime),
    link: investigation ?? portal(targets[0]),
  };
  const head: string[] = [];
  if (str(e.description)) head.push(str(e.description)!);
  const where = [
    targets.length ? `Target: ${targets.slice(0, 5).join(', ')}${targets.length > 5 ? ` (+${targets.length - 5})` : ''}` : null,
    items.length && !(items.length === 1 && target?.name === items[0]?.toLowerCase()) ? `Configuration items: ${items.slice(0, 10).join(', ')}` : null,
    `Signal: ${[signal, service].filter(Boolean).join(' / ') || 'unknown'}, ${str(e.severity) ?? 'no severity'}`,
    str(e.firedDateTime) ? `Fired: ${str(e.firedDateTime)}` : null,
    str(e.resolvedDateTime) ? `Resolved: ${str(e.resolvedDateTime)}` : null,
  ].filter((s): s is string => !!s);
  const links = [
    investigation ? `Investigate: ${investigation}` : null,
    targets[0] ? `Resource: ${portal(targets[0])}` : null,
    str(e.alertRuleID) ?? str(e.alertRuleId) ? `Alert rule: ${portal(str(e.alertRuleID) ?? str(e.alertRuleId))}` : null,
  ].filter((s): s is string => !!s);

  // Activity log, Service Health and Resource Health alerts (signal "Activity Log").
  if (/activity\s*log/i.test(signal) || str(ctx.eventSource)) {
    const ev = activityAlert(ctx, rule, dedupKey, subscriptionId, targets[0] ?? null);
    const extraLinks = links.filter((l) => !ev.details?.includes(l.slice(l.indexOf(': ') + 2)));
    return finish({
      ...ev,
      severity: ev.severity ?? azureSeverity(e.severity),
      details: [ev.details, ...customLines(data.customProperties), extraLinks.length ? `\n${extraLinks.join('\n')}` : null].filter(Boolean).join('\n'),
      meta: { ...meta, ...ev.meta, link: ev.meta.link ?? meta.link },
    });
  }

  let body: string[];
  if (/^prometheus$/i.test(service) || str(ctx.expression)) {
    const labels = objectOf(ctx.labels) ?? {};
    const annotations = objectOf(ctx.annotations) ?? {};
    body = [
      str(annotations.description) ?? str(annotations.summary),
      `Expression: ${str(ctx.expression) ?? '?'} = ${str(ctx.expressionValue) ?? '?'}${str(ctx.for) ? ` for ${str(ctx.for)}` : ''}`,
      Object.keys(labels).length ? `Labels: ${Object.entries(labels).map(([k, v]) => `${k}=${str(v)}`).join(', ')}` : null,
      str(ctx.ruleGroup) ? `Rule group: ${str(ctx.ruleGroup)}` : null,
    ].filter((s): s is string => !!s);
    if (str(annotations.summary)) meta.prometheusSummary = str(annotations.summary);
  } else if (objectOf(ctx.condition)) {
    body = conditionLines(objectOf(ctx.condition));
  } else if (str(ctx.SearchQuery)) {
    body = logSearchLines(ctx);
  } else {
    // Smart detector and other services: their context fields as they are.
    body = Object.entries(ctx)
      .filter(([, v]) => v !== null && v !== undefined && v !== '' && typeof v !== 'object')
      .slice(0, 25)
      .map(([k, v]) => `${k}: ${clipText(String(v), 400)}`);
  }
  const summaryTarget = targetLabel ? ` on ${targetLabel}` : '';
  const promSummary = meta.prometheusSummary as string | undefined;
  return finish({
    action: condition === 'resolved' ? 'resolve' : 'trigger',
    dedupKey,
    summary: `${rule}${summaryTarget}${promSummary ? `: ${promSummary}` : ''}`,
    details: [...head, ...where, body.length ? '' : null, ...body, ...customLines(data.customProperties), links.length ? `\n${links.join('\n')}` : null]
      .filter((s): s is string => s !== null)
      .join('\n'),
    severity: azureSeverity(e.severity),
    meta,
  });
}

/** Legacy metric alert (`schemaId: AzureMonitorMetricAlert`). */
function legacyMetricEvent(data: Obj): AzureAlertEvent {
  const c = objectOf(data.context) ?? {};
  const rule = str(c.name) ?? 'Azure metric alert';
  const resourceId = str(c.resourceId);
  const ref = parseResourceId(resourceId);
  const status = (str(data.status) ?? 'Activated').toLowerCase();
  const ruleId = str(c.id) ?? rule;
  return finish({
    action: status === 'resolved' || status === 'deactivated' ? 'resolve' : 'trigger',
    dedupKey: `azure:metricalert:${ruleId}:${resourceId ?? ''}`.toLowerCase(),
    summary: `${rule}${str(c.resourceName) ?? nameOf(resourceId) ? ` on ${str(c.resourceName) ?? nameOf(resourceId)}` : ''}`,
    details: [
      str(c.description),
      resourceId ? `Target: ${resourceId}` : null,
      ...conditionLines(objectOf(c.condition)),
      ...customLines(data.properties),
      str(c.portalLink) ?? portal(resourceId) ? `\nResource: ${str(c.portalLink) ?? portal(resourceId)}` : null,
    ]
      .filter((s): s is string => !!s)
      .join('\n'),
    severity: azureSeverity(c.severity),
    meta: { alertRule: rule, schema: 'AzureMonitorMetricAlert', severity: str(c.severity), target: resourceId, firedAt: str(c.timestamp), link: str(c.portalLink) ?? portal(resourceId) },
  });
}

/** Legacy activity log alert (`schemaId: Microsoft.Insights/activityLogs`). */
function legacyActivityEvent(data: Obj): AzureAlertEvent {
  const a = objectOf(objectOf(data.context)?.activityLog) ?? objectOf(data.context) ?? {};
  const id = str(a.eventDataId) ?? str(a.operationId) ?? str(a.correlationId) ?? `${str(a.operationName)}:${str(a.eventTimestamp)}`;
  const ev = activityAlert(a, null, `azure:activitylog:${id}`.toLowerCase(), str(a.subscriptionId));
  return finish({
    ...ev,
    severity: ev.severity ?? 'warning',
    details: [str(a.description), ev.details, ...customLines(data.properties)].filter(Boolean).join('\n'),
    meta: { ...ev.meta, schema: 'Microsoft.Insights/activityLogs' },
  });
}

/** Legacy log search alert (v1, no schemaId: `AlertRuleName`, `SearchQuery`…). */
function legacyLogEvent(body: Obj): AzureAlertEvent {
  const rule = str(body.AlertRuleName) ?? 'Azure log search alert';
  const resourceId = str(body.ResourceId) ?? str(body.ResourceID);
  const ref = parseResourceId(resourceId);
  return finish({
    action: 'trigger',
    // Log search alerts v1 never resolve: repeated firings fold into one open alert per rule.
    dedupKey: `azure:logalert:${str(body.SubscriptionId) ?? ''}:${rule}`.toLowerCase(),
    summary: `${rule}${nameOf(resourceId) ? ` on ${nameOf(resourceId)}` : ''}`,
    details: [str(body.Description), str(body.AlertType) ? `Type: ${str(body.AlertType)}` : null, ...logSearchLines(body), ref ? `\nResource: ${portal(ref.id)}` : null]
      .filter((s): s is string => !!s)
      .join('\n'),
    severity: azureSeverity(body.Severity),
    meta: { alertRule: rule, schema: 'log search v1', severity: str(body.Severity), target: resourceId, link: str(body.LinkToSearchResults) },
  });
}

/** Cost budget notification (`schemaId: AIP Budget Notification`). */
function budgetEvent(data: Obj): AzureAlertEvent {
  const name = str(data.BudgetName) ?? 'budget';
  const unit = str(data.Unit) ?? '';
  const spent = str(data.SpendingAmount);
  const budget = str(data.Budget);
  const threshold = str(data.NotificationThresholdAmount);
  const scope = str(data.ResourceGroup) ?? str(data.SubscriptionName) ?? str(data.SubscriptionId);
  return finish({
    action: 'trigger',
    dedupKey: `azure:budget:${str(data.SubscriptionId) ?? ''}:${name}:${threshold ?? ''}`.toLowerCase(),
    summary: `Budget ${name}${scope ? ` (${scope})` : ''}: ${spent ?? '?'} ${unit} spent of ${budget ?? '?'} ${unit}`,
    details: [
      `Spent: ${spent ?? '?'} ${unit}`,
      `Budget: ${budget ?? '?'} ${unit}${str(data.BudgetType) ? ` (${str(data.BudgetType)})` : ''}`,
      threshold ? `Notification threshold: ${threshold} ${unit}` : null,
      str(data.BudgetStartDate) ? `Budget start: ${str(data.BudgetStartDate)}` : null,
      str(data.BudgetCreator) ? `Created by: ${str(data.BudgetCreator)}` : null,
    ]
      .filter((s): s is string => !!s)
      .join('\n'),
    severity: 'warning',
    meta: { budget: name, schema: 'AIP Budget Notification', subscription: str(data.SubscriptionName) ?? str(data.SubscriptionId) },
  });
}

/** Normalizes an action group webhook body into alert events; throws a message for unknown payloads. */
export function azureAlertEvents(body: unknown): { schema: AzureAlertSchema; events: AzureAlertEvent[] } {
  const o = objectOf(body);
  if (!o) throw new Error('Expected a JSON object from an Azure Monitor action group');
  const schemaId = (str(o.schemaId) ?? '').toLowerCase();
  const data = objectOf(o.data);
  if (schemaId === 'azuremonitorcommonalertschema' || (data && objectOf(data.essentials))) return { schema: 'common', events: [commonEvent(data ?? {})] };
  if (schemaId === 'azuremonitormetricalert' && data) return { schema: 'metric', events: [legacyMetricEvent(data)] };
  if (schemaId === 'microsoft.insights/activitylogs' && data) return { schema: 'activity_log', events: [legacyActivityEvent(data)] };
  if (schemaId === 'aip budget notification' && data) return { schema: 'budget', events: [budgetEvent(data)] };
  if (str(o.AlertRuleName) || str(o.SearchQuery)) return { schema: 'log_search', events: [legacyLogEvent(o)] };
  // Older classic metric alert webhooks: {status, context: {name, condition, resourceId, ...}}.
  if (objectOf(o.context) && str(o.status)) {
    return { schema: 'metric', events: [legacyMetricEvent({ status: o.status, context: o.context, properties: o.properties })] };
  }
  throw new Error('Not an Azure Monitor alert payload: enable the common alert schema on the action group webhook');
}
