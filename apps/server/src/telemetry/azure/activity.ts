// Azure Activity Log records (streamed to Event Hubs in the resource-log schema): every record
// becomes a log, successful writes/deletes/actions become change events, and Service Health and
// Resource Health events become change events of kind `alert`.
import type { ChangeEventInput } from '../intake/changes';
import { type LogDraft, envelopeMessage, setStd } from './draft';
import { azureLevel, claimsIdentity, clipText, objectOf, type Obj, str, stripHtml } from './util';

/** Activity Log categories; Administrative records carry "Write"/"Delete"/"Action" instead. */
export const ACTIVITY_CATEGORIES = new Set([
  'administrative',
  'write',
  'delete',
  'action',
  'servicehealth',
  'resourcehealth',
  'alert',
  'autoscale',
  'security',
  'policy',
  'recommendation',
]);

/** Event category: `properties.eventCategory`, else the record category ("Write" etc. → Administrative). */
export function activityCategory(d: LogDraft): string {
  const fromProps = d.p.str('eventCategory');
  if (fromProps) return fromProps;
  const c = d.category.toLowerCase();
  if (c === 'write' || c === 'delete' || c === 'action' || c === 'administrative') return 'Administrative';
  return d.category;
}

const SUCCESS = /^(success|succeeded)$/i;
const FAILURE = /^(failure|failed)$/i;

/** Read-only or noisy "actions" that change nothing (listKeys, validate, policy audits…). */
export const NOT_A_CHANGE = /\/(list\w*|read|validate|audit\w*|auditifnotexists|deployifnotexists|check\w*|get\w*|search\w*|query|generate\w*|export\w*|preflight\w*)\/action$|\/read$/i;
const DEPLOYMENT_OPS = /^(microsoft\.resources\/deployments\/write|microsoft\.web\/sites(\/slots)?\/(slotsswap|deployments\/write|publish|syncfunctiontriggers)|microsoft\.web\/sites(\/slots)?\/extensions\/(onedeploy|zipdeploy|msdeploy)\/write|microsoft\.containerservice\/managedclusters\/(agentpools\/)?upgrade)/i;
const CONFIG_OPS = /\/(config|appsettings|connectionstrings|roleassignments|roledefinitions|policyassignments|policydefinitions|policyexemptions|diagnosticsettings|tags|locks|firewallrules|securityrules|accesspolicies|settings|secrets)(\/|$)/i;

/**
 * Dedup key of an ARM change: the same for the Activity Log record and the Event Grid
 * ResourceWriteSuccess event of one operation, so a change arriving by both paths is stored once.
 */
export const armDedupKey = (correlationId: string, operation: string, resourceId: string) =>
  `arm:${correlationId.toLowerCase()}:${operation.toLowerCase()}:${resourceId.toLowerCase()}`;

/** "Microsoft.Web/sites/write" → change kind. */
export function changeKind(operation: string): ChangeEventInput['kind'] {
  if (DEPLOYMENT_OPS.test(operation)) return 'deployment';
  if (CONFIG_OPS.test(operation)) return 'config';
  return 'infrastructure';
}

const portalUrl = (resourceId: string | null) => (resourceId ? `https://portal.azure.com/#resource${resourceId}` : null);

/** Who performed it: `caller` (REST/alert formats), else the Entra claims. */
export function activityAuthor(d: LogDraft): string | null {
  const caller = d.f.str('caller') ?? d.p.str('caller');
  if (caller) return caller;
  const identity = objectOf(d.f.get('identity'));
  return claimsIdentity(identity?.claims ?? d.f.get('claims')).name;
}

function changeTags(d: LogDraft, extra: Record<string, string | null | undefined> = {}): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const k of ['subscription_id', 'resource_group', 'resource_provider', 'resource_type', 'resource_name', 'location']) {
    if (d.log.tags[k]) tags[k] = d.log.tags[k]!;
  }
  for (const [k, v] of Object.entries(extra)) if (v) tags[k] = v.toLowerCase();
  return tags;
}

/** Health event props: Event Hub records nest them under `properties` (sometimes `eventProperties`). */
function eventProps(d: LogDraft): Obj {
  const nested = objectOf(d.p.get('eventProperties'));
  return nested ? { ...d.p.obj, ...nested } : d.p.obj;
}

/**
 * Maps an Activity Log record: refines the log (message, status, usr) and returns the change
 * event it implies, if any.
 */
export function mapActivity(d: LogDraft): ChangeEventInput | null {
  const category = activityCategory(d);
  const lc = category.toLowerCase();
  const operation = d.f.str('operationName') ?? d.p.str('operationName') ?? '';
  const result = d.f.str('resultType') ?? '';
  const author = activityAuthor(d);
  d.log.source = 'azure.activity_log';
  (d.log.attributes.azure as Obj).event_category = category;
  d.log.tags.event_category = lc;
  setStd(d, 'usr.name', author);
  const level = azureLevel(d.f.get('level'));
  d.log.status = level ?? (FAILURE.test(result) ? 'error' : 'info');
  const resourceLabel = d.ref?.name ?? d.ref?.resourceGroup ?? d.ref?.subscriptionId ?? null;
  const correlationId = d.f.str('correlationId');
  const eventDataId = d.f.str('eventDataId') ?? d.p.str('eventDataId');

  if (lc === 'servicehealth') return serviceHealth(d);
  if (lc === 'resourcehealth') return resourceHealth(d, resourceLabel);

  // Event Hub records upper-case operationName; `properties.message` keeps ARM's casing.
  const nice = d.p.str('message');
  const opLabel = nice && nice.toLowerCase() === operation.toLowerCase() ? nice : operation;
  const title = `${opLabel || category}${resourceLabel ? ` on ${resourceLabel}` : ''}`;
  d.log.message = `${title}${result ? `: ${result}` : ''}${author ? ` by ${author}` : ''}`;
  if (nice && nice !== opLabel && lc !== 'administrative') d.log.message = nice;
  if (!operation) d.log.message ||= envelopeMessage(d);

  const isChange =
    (lc === 'administrative' && SUCCESS.test(result) && /\/(write|delete|action)$/i.test(operation) && !NOT_A_CHANGE.test(operation)) ||
    (lc === 'autoscale' && SUCCESS.test(result) && /scale(up|down)/i.test(operation));
  if (!isChange) return null;
  const isDelete = /\/delete$/i.test(operation);
  const kind = lc === 'autoscale' ? 'infrastructure' : changeKind(operation);
  const resourceId = d.ref?.id ?? null;
  const lines = [
    resourceId ? `Resource: \`${resourceId}\`` : null,
    `Operation: \`${opLabel}\` (${result}${d.f.str('resultSignature') ? `, ${d.f.str('resultSignature')}` : ''})`,
    author ? `Caller: ${author}` : null,
    correlationId ? `Correlation id: \`${correlationId}\`` : null,
  ].filter(Boolean);
  return {
    timestamp: d.log.timestamp,
    kind,
    title,
    text: lines.join('\n'),
    service: d.ref?.name ?? null,
    tags: changeTags(d, { operation: operation }),
    source: 'azure',
    url: isDelete ? null : portalUrl(resourceId),
    author,
    alertType: isDelete ? 'warning' : kind === 'deployment' ? 'success' : 'info',
    dedupKey:
      correlationId && resourceId
        ? armDedupKey(correlationId, operation, resourceId)
        : eventDataId
          ? `activity:${eventDataId}`
          : `activity:${operation.toLowerCase()}:${resourceId ?? ''}:${d.log.timestamp}`,
  };
}

export const RESOLVED_STAGES = /^(resolved|complete|completed|rca|canceled|cancelled)$/i;

/** `impactedServices`: an escaped JSON string of `[{ServiceName, ImpactedRegions:[{RegionName}]}]`. */
export function impactedServices(v: unknown): { services: string[]; regions: string[] } {
  let list: unknown = v;
  if (typeof v === 'string') {
    try {
      list = JSON.parse(v);
    } catch {
      list = null;
    }
  }
  const services = new Set<string>();
  const regions = new Set<string>();
  for (const item of Array.isArray(list) ? list : []) {
    const o = objectOf(item);
    const name = str(o?.ServiceName ?? o?.serviceName);
    if (name) services.add(name);
    const rs = o?.ImpactedRegions ?? o?.impactedRegions;
    for (const r of Array.isArray(rs) ? rs : []) {
      const region = str(objectOf(r)?.RegionName ?? objectOf(r)?.regionName);
      if (region) regions.add(region);
    }
  }
  return { services: [...services], regions: [...regions] };
}

/**
 * The Service Health link Azure documents for an incident: the tracking id plus the first and last
 * three characters of the subscription id.
 */
export function serviceHealthUrl(trackingId: string | null, subscriptionId: string | null): string {
  if (trackingId && subscriptionId && subscriptionId.length >= 6) {
    return `https://app.azure.com/h/${encodeURIComponent(trackingId)}/${subscriptionId.slice(0, 3)}${subscriptionId.slice(-3)}`;
  }
  return 'https://portal.azure.com/#blade/Microsoft_Azure_Health/AzureHealthBrowseBlade/serviceIssues';
}

/** Change event for a Service Health notification (Activity Log record or activity-log alert). */
export function serviceHealthEvent(
  p: Obj,
  opts: { timestamp: number; subscriptionId: string | null; correlationId: string | null; tags: Record<string, string> },
): ChangeEventInput & { status: 'info' | 'warn' | 'error' } {
  const title = str(p.title) ?? str(p.defaultLanguageTitle) ?? str(p.incidentTitle) ?? 'Azure Service Health event';
  const stage = str(p.stage) ?? '';
  const type = str(p.incidentType) ?? '';
  const impacted = impactedServices(p.impactedServices);
  const service = str(p.service) ?? (impacted.services.join(', ') || null);
  const region = str(p.region) ?? (impacted.regions.join(', ') || null);
  const trackingId = str(p.trackingId);
  const body = str(p.communication) ?? str(p.defaultLanguageContent) ?? '';
  const resolved = RESOLVED_STAGES.test(stage);
  const alertType: ChangeEventInput['alertType'] = resolved
    ? 'success'
    : /^incident$/i.test(type)
      ? 'error'
      : /^(actionrequired|security)$/i.test(type)
        ? 'warning'
        : 'info';
  const lines = [
    service ? `Service: ${service}` : null,
    region ? `Regions: ${region}` : null,
    trackingId ? `Tracking id: ${trackingId}` : null,
    stage ? `Stage: ${stage}` : null,
    body ? `\n${clipText(stripHtml(body))}` : null,
  ].filter(Boolean);
  const tags: Record<string, string> = { ...opts.tags };
  const extra: Record<string, string | null> = {
    azure_service: impacted.services.length === 1 ? impacted.services[0]! : str(p.service),
    incident_type: type,
    tracking_id: trackingId,
    stage,
  };
  for (const [k, v] of Object.entries(extra)) if (v) tags[k] = v.toLowerCase();
  return {
    timestamp: opts.timestamp,
    kind: 'alert',
    title: `Azure ${type ? type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() : 'service health'}: ${title}${stage ? ` (${stage})` : ''}`,
    text: lines.join('\n'),
    service: null,
    tags,
    source: 'azure',
    url: serviceHealthUrl(trackingId, opts.subscriptionId),
    author: 'Azure Service Health',
    alertType,
    dedupKey: `servicehealth:${trackingId ?? opts.correlationId ?? title}:${str(p.communicationId) ?? stage}:${str(p.version) ?? ''}`,
    status: alertType === 'error' ? 'error' : alertType === 'warning' ? 'warn' : 'info',
  };
}

function serviceHealth(d: LogDraft): ChangeEventInput | null {
  const p = eventProps(d);
  const { status, ...event } = serviceHealthEvent(p, {
    timestamp: d.log.timestamp,
    subscriptionId: d.ref?.subscriptionId ?? d.f.str('subscriptionId') ?? null,
    correlationId: d.f.str('correlationId'),
    tags: changeTags(d),
  });
  d.log.message = event.title;
  d.log.status = status;
  return event;
}

function resourceHealth(d: LogDraft, resourceLabel: string | null): ChangeEventInput | null {
  const p = eventProps(d);
  const status = str(p.currentHealthStatus) ?? str(p.healthStatus) ?? '';
  const op = d.f.str('operationName') ?? '';
  const stage = str(p.stage) ?? /\/healthevent\/(\w+)\/action$/i.exec(op)?.[1] ?? '';
  const title = str(p.title);
  const cause = str(p.cause) ?? str(p.healthEventCause);
  const alertType: ChangeEventInput['alertType'] =
    /^resolved$/i.test(stage) || /^available$/i.test(status) ? 'success' : /^unavailable$/i.test(status) ? 'error' : /^degraded$/i.test(status) ? 'warning' : 'info';
  const head = `${resourceLabel ?? 'Resource'} is ${status ? status.toLowerCase() : 'reported by Resource Health'}`;
  d.log.message = `${head}${title ? `: ${title}` : ''}`;
  d.log.status = alertType === 'error' ? 'error' : alertType === 'warning' ? 'warn' : 'info';
  const details = str(p.details);
  const lines = [
    d.ref?.id ? `Resource: \`${d.ref.id}\`` : null,
    status ? `Health: ${status}${str(p.previousHealthStatus) ? ` (was ${str(p.previousHealthStatus)})` : ''}` : null,
    cause ? `Cause: ${cause}` : null,
    stage ? `Stage: ${stage}` : null,
    details ? `\n${clipText(stripHtml(details))}` : null,
  ].filter(Boolean);
  return {
    timestamp: d.log.timestamp,
    kind: 'alert',
    title: `${head}${title ? `: ${title}` : ''}`,
    text: lines.join('\n'),
    service: d.ref?.name ?? null,
    tags: changeTags(d, { health_status: status, cause }),
    source: 'azure',
    url: portalUrl(d.ref?.id ?? null),
    author: 'Azure Resource Health',
    alertType,
    dedupKey: `resourcehealth:${d.ref?.id ?? ''}:${d.f.str('eventDataId') ?? d.f.str('correlationId') ?? d.log.timestamp}:${status.toLowerCase()}:${stage.toLowerCase()}`,
  };
}
