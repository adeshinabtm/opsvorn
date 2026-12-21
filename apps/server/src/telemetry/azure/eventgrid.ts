// Azure Event Grid webhook deliveries: the Event Grid schema and CloudEvents 1.0 (structured,
// batched or binary mode), the subscription validation handshake, and the mapping of system
// events to change events (ARM resource writes/deletes/actions, App Service slot swaps and
// restarts, container registry pushes, AKS node pool upgrades) and logs (everything).
import type { ChangeEventInput } from '../intake/changes';
import type { Converted } from '../intake/otlp-convert';
import type { LogInput } from '../types';
import { armDedupKey, changeKind, NOT_A_CHANGE } from './activity';
import { parseResourceId, resourceTags } from './resource-id';
import { azureTime, claimsIdentity, Fields, type Obj, objectOf, str, noteError } from './util';

export interface GridEvent {
  id: string;
  type: string;
  subject: string | null;
  /** Topic (Event Grid schema) or source (CloudEvents): usually an ARM resource id. */
  topic: string | null;
  time: number | null;
  data: Obj;
  dataVersion: string | null;
  schema: 'eventgrid' | 'cloudevents';
}

/** Events of one delivery beyond which the rest are rejected (Event Grid sends ≤ 5,000). */
export const MAX_GRID_EVENTS = 10_000;

export const VALIDATION_EVENT = 'Microsoft.EventGrid.SubscriptionValidationEvent';

type Headers = Record<string, string | string[] | undefined>;
const header = (h: Headers, name: string) => {
  const v = h[name];
  return (Array.isArray(v) ? v[0] : v)?.trim() || null;
};

function dataOf(o: Obj): Obj {
  const d = o.data;
  const obj = objectOf(d);
  if (obj) return obj;
  if (typeof o.data_base64 === 'string') {
    const decoded = objectOf(Buffer.from(o.data_base64, 'base64').toString('utf8'));
    if (decoded) return decoded;
    return { data_base64: o.data_base64 };
  }
  if (d === undefined || d === null) return {};
  return { value: d };
}

function toEvent(raw: unknown): GridEvent | string {
  const o = objectOf(raw);
  if (!o) return 'event is not a JSON object';
  if (typeof o.specversion === 'string') {
    const id = str(o.id);
    const type = str(o.type);
    if (!id || !type) return 'CloudEvent without id or type';
    return { id, type, subject: str(o.subject), topic: str(o.source), time: azureTime(o.time), data: dataOf(o), dataVersion: str(o.dataschema), schema: 'cloudevents' };
  }
  const id = str(o.id);
  const type = str(o.eventType);
  if (!id || !type) return 'Event Grid event without id or eventType';
  return { id, type, subject: str(o.subject), topic: str(o.topic), time: azureTime(o.eventTime), data: dataOf(o), dataVersion: str(o.dataVersion), schema: 'eventgrid' };
}

/** Parses a delivery: an array (either schema), a single event, or a binary-mode CloudEvent. */
export function parseGridBody(body: unknown, headers: Headers = {}): { events: GridEvent[]; invalid: number; errors: string[] } {
  const out = { events: [] as GridEvent[], invalid: 0, errors: [] as string[] };
  const binaryType = header(headers, 'ce-type');
  const binaryId = header(headers, 'ce-id');
  if (header(headers, 'ce-specversion') && binaryType && binaryId && !(objectOf(body) && 'specversion' in objectOf(body)!)) {
    out.events.push({
      id: binaryId,
      type: binaryType,
      subject: header(headers, 'ce-subject'),
      topic: header(headers, 'ce-source'),
      time: azureTime(header(headers, 'ce-time')),
      data: objectOf(body) ?? (body === undefined || body === null ? {} : { value: body }),
      dataVersion: header(headers, 'ce-dataschema'),
      schema: 'cloudevents',
    });
    return out;
  }
  const list = Array.isArray(body) ? body : [body];
  for (let i = 0; i < list.length; i++) {
    if (i >= MAX_GRID_EVENTS) {
      out.invalid += list.length - i;
      noteError(out.errors, `only the first ${MAX_GRID_EVENTS} events of a delivery are accepted`);
      break;
    }
    const ev = toEvent(list[i]);
    if (typeof ev === 'string') {
      out.invalid++;
      noteError(out.errors, ev);
    } else {
      out.events.push(ev);
    }
  }
  return out;
}

/** The validation code of a SubscriptionValidationEvent delivery, if it is one. */
export function validationCode(events: GridEvent[]): string | null {
  for (const e of events) if (e.type === VALIDATION_EVENT) return str(e.data.validationCode);
  return null;
}

// ------------------------------------------------------------------------------------- mapping

export interface GridBatch {
  logs: Converted<LogInput>;
  changes: ChangeEventInput[];
  /** Events per type, for the Cloud page. */
  types: Map<string, number>;
}

const portal = (id: string | null) => (id ? `https://portal.azure.com/#resource${id}` : null);

function baseLog(e: GridEvent, resourceId: string | null, message: string, status: LogInput['status'], now: number): LogInput {
  const ref = parseResourceId(resourceId ?? e.topic);
  const tags = resourceTags(ref);
  tags.event_type = e.type.toLowerCase();
  return {
    timestamp: e.time ?? now,
    status,
    message,
    service: ref?.name ?? null,
    host: null,
    source: 'azure.eventgrid',
    env: null,
    attributes: {
      azure: { event_id: e.id, event_type: e.type, subject: e.subject, topic: e.topic, schema: e.schema, data_version: e.dataVersion ?? undefined },
      data: e.data,
    },
    tags,
  };
}

function changeTags(resourceId: string | null, extra: Record<string, string | null | undefined> = {}): Record<string, string> {
  const tags = resourceTags(parseResourceId(resourceId));
  for (const [k, v] of Object.entries(extra)) if (v) tags[k] = v.toLowerCase();
  return tags;
}

/** Microsoft.Resources.Resource{Write,Delete,Action}{Success,Failure,Cancel}. */
function resourceEvent(e: GridEvent, out: GridBatch, now: number): void {
  const m = /^Microsoft\.Resources\.Resource(Write|Delete|Action)(Success|Failure|Cancel)$/i.exec(e.type)!;
  const verb = m[1]!.toLowerCase();
  const outcome = m[2]!.toLowerCase();
  const d = new Fields(e.data);
  const resourceId = d.str('resourceUri') ?? e.subject;
  const ref = parseResourceId(resourceId);
  const operation = d.str('operationName') ?? `${verb}`;
  const who = claimsIdentity(d.get('claims'));
  const evidence = objectOf(objectOf(d.get('authorization'))?.evidence);
  const author = who.name ?? str(evidence?.principalId);
  const label = ref?.name ?? resourceId ?? 'resource';
  const status = outcome === 'success' ? 'info' : outcome === 'failure' ? 'error' : 'warn';
  const log = baseLog(e, ref?.id ?? resourceId, `${operation} on ${label}: ${m[2]}${author ? ` by ${author}` : ''}`, status, now);
  if (who.name) (log.attributes as Obj).usr = { name: who.name, ...(who.id ? { id: who.id } : {}) };
  out.logs.records.push(log);
  if (outcome !== 'success' || NOT_A_CHANGE.test(operation)) return;
  const correlationId = d.str('correlationId');
  const kind = changeKind(operation);
  const isDelete = verb === 'delete';
  out.changes.push({
    timestamp: log.timestamp,
    kind,
    title: `${operation} on ${label}`,
    text: [
      ref ? `Resource: \`${ref.id}\`` : resourceId ? `Resource: \`${resourceId}\`` : null,
      `Operation: \`${operation}\` (${d.str('status') ?? 'Succeeded'})`,
      author ? `Caller: ${author}` : null,
      correlationId ? `Correlation id: \`${correlationId}\`` : null,
    ]
      .filter(Boolean)
      .join('\n'),
    service: ref?.name ?? null,
    tags: changeTags(ref?.id ?? null, { operation }),
    source: 'azure',
    url: isDelete ? null : portal(ref?.id ?? null),
    author,
    alertType: isDelete ? 'warning' : kind === 'deployment' ? 'success' : 'info',
    dedupKey: correlationId && ref ? armDedupKey(correlationId, operation, ref.id) : `eventgrid:${e.id}`,
  });
}

/** App Service (Microsoft.Web.*) events. */
function webEvent(e: GridEvent, out: GridBatch, now: number): void {
  const name = e.type.slice('Microsoft.Web.'.length);
  const d = new Fields(e.data);
  const siteId = e.topic && /\/providers\/microsoft\.web\//i.test(e.topic) ? e.topic : null;
  const ref = parseResourceId(siteId);
  const site = d.str('name') ?? ref?.name ?? e.subject?.split('/').pop() ?? 'app';
  const action = str(objectOf(d.get('appEventTypeDetail'))?.action);
  const planAction = objectOf(d.get('appServicePlanEventTypeDetail'));
  const failed = /Failed$/.test(name) || str(planAction?.status) === 'Failed';
  let message = `${name.replace(/([a-z])([A-Z])/g, '$1 $2')} on ${site}`;
  if (action) message += ` (${action})`;
  const slots = d.str('sourceSlot') && d.str('targetSlot') ? `${d.str('sourceSlot')} → ${d.str('targetSlot')}` : null;
  if (slots) message += `: ${slots}`;
  const log = baseLog(e, ref?.id ?? null, message, failed ? 'error' : 'info', now);
  out.logs.records.push(log);
  let change: Pick<ChangeEventInput, 'kind' | 'title' | 'alertType'> | null = null;
  if (name === 'SlotSwapCompleted') change = { kind: 'deployment', title: `Slot swap on ${site}${slots ? `: ${slots}` : ''}`, alertType: 'success' };
  else if (name === 'SlotSwapFailed') change = { kind: 'deployment', title: `Slot swap failed on ${site}${slots ? `: ${slots}` : ''}`, alertType: 'error' };
  else if (name === 'AppUpdated' && action) {
    const config = /ChangedAppSettings/i.test(action);
    change = {
      kind: config ? 'config' : 'infrastructure',
      title: config ? `App settings changed on ${site}` : `${site} ${action.toLowerCase()}`,
      alertType: /Stopped/i.test(action) ? 'warning' : 'info',
    };
  } else if (name === 'AppServicePlanUpdated' && /^completed$/i.test(str(planAction?.status) ?? '')) {
    const sku = objectOf(d.get('sku'));
    change = { kind: 'infrastructure', title: `App Service plan ${site} updated${sku ? ` (${[str(sku.name), str(sku.capacity)].filter(Boolean).join(' × ')})` : ''}`, alertType: 'info' };
  }
  if (!change) return;
  out.changes.push({
    timestamp: log.timestamp,
    ...change,
    text: [ref ? `Resource: \`${ref.id}\`` : null, `Event: \`${e.type}\``, d.str('requestId') ? `Request id: \`${d.str('requestId')}\`` : null].filter(Boolean).join('\n'),
    service: site,
    tags: changeTags(ref?.id ?? null, { source_slot: d.str('sourceSlot'), target_slot: d.str('targetSlot') }),
    source: 'azure',
    url: portal(ref?.id ?? null),
    author: null,
    dedupKey: `eventgrid:${e.id}`,
  });
}

/** Container registry pushes (images and Helm charts). */
function registryEvent(e: GridEvent, out: GridBatch, now: number): void {
  const name = e.type.slice('Microsoft.ContainerRegistry.'.length);
  const d = new Fields(e.data);
  const target = objectOf(d.get('target')) ?? {};
  const repo = str(target.repository) ?? e.subject?.split(':')[0] ?? 'image';
  const tag = str(target.tag) ?? str(target.version);
  const digest = str(target.digest);
  const registry = parseResourceId(e.topic);
  const host = str(objectOf(d.get('request'))?.host) ?? registry?.name ?? null;
  const ref = `${repo}${tag ? `:${tag}` : digest ? `@${digest}` : ''}`;
  const pushed = name === 'ImagePushed' || name === 'ChartPushed';
  const log = baseLog(e, registry?.id ?? null, `${name.replace(/([a-z])([A-Z])/g, '$1 $2')}: ${host ? `${host}/` : ''}${ref}`, 'info', now);
  out.logs.records.push(log);
  if (!pushed) return;
  const service = repo.split('/').pop() ?? repo;
  out.changes.push({
    timestamp: log.timestamp,
    kind: 'deployment',
    title: `${name === 'ChartPushed' ? 'Chart' : 'Image'} pushed: ${ref}`,
    text: [
      host ? `Registry: ${host}` : null,
      digest ? `Digest: \`${digest}\`` : null,
      str(target.size) ? `Size: ${str(target.size)} bytes` : null,
      str(objectOf(d.get('actor'))?.name) ? `Pushed by ${str(objectOf(d.get('actor'))?.name)}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
    service,
    version: tag,
    tags: changeTags(registry?.id ?? null, { image_repository: repo, image_tag: tag }),
    source: 'azure',
    url: portal(registry?.id ?? null),
    author: str(objectOf(d.get('actor'))?.name),
    alertType: 'info',
    dedupKey: `eventgrid:${e.id}`,
  });
}

/** AKS (Microsoft.ContainerService.*) events. */
function aksEvent(e: GridEvent, out: GridBatch, now: number): void {
  const name = e.type.slice('Microsoft.ContainerService.'.length);
  const d = new Fields(e.data);
  const cluster = parseResourceId(e.topic);
  const clusterName = cluster?.name ?? e.subject ?? 'cluster';
  const pool = d.str('nodePoolName');
  let message: string;
  let status: LogInput['status'] = 'info';
  let change: Pick<ChangeEventInput, 'kind' | 'title' | 'alertType'> | null = null;
  switch (name) {
    case 'NodePoolRollingStarted':
    case 'NodePoolRollingSucceeded':
    case 'NodePoolRollingFailed': {
      const phase = name.slice('NodePoolRolling'.length).toLowerCase();
      message = `Node pool ${pool ?? '?'} rolling upgrade ${phase} on ${clusterName}`;
      status = phase === 'failed' ? 'error' : 'info';
      change = { kind: 'infrastructure', title: message, alertType: phase === 'failed' ? 'error' : phase === 'succeeded' ? 'success' : 'info' };
      break;
    }
    case 'ClusterSupportEnding':
    case 'ClusterSupportEnded': {
      const ended = name === 'ClusterSupportEnded';
      message = `Kubernetes ${d.str('kubernetesVersion') ?? ''} support ${ended ? 'ended' : 'ending'} on ${clusterName}`.replace(/\s+/g, ' ');
      status = ended ? 'error' : 'warn';
      change = { kind: 'alert', title: message, alertType: ended ? 'error' : 'warning' };
      break;
    }
    case 'NewKubernetesVersionAvailable':
      message = `Kubernetes ${d.str('latestSupportedKubernetesVersion') ?? d.str('latestStableKubernetesVersion') ?? 'update'} available for ${clusterName}`;
      break;
    default:
      message = `${name.replace(/([a-z])([A-Z])/g, '$1 $2')} on ${clusterName}`;
  }
  const log = baseLog(e, cluster?.id ?? null, message, status, now);
  out.logs.records.push(log);
  if (!change) return;
  out.changes.push({
    timestamp: log.timestamp,
    ...change,
    text: [cluster ? `Cluster: \`${cluster.id}\`` : null, `Event: \`${e.type}\``].filter(Boolean).join('\n'),
    service: clusterName,
    tags: changeTags(cluster?.id ?? null, { node_pool: pool, kube_cluster_name: clusterName }),
    source: 'azure',
    url: portal(cluster?.id ?? null),
    author: null,
    dedupKey: `eventgrid:${e.id}`,
  });
}

function otherEvent(e: GridEvent, out: GridBatch, now: number): void {
  const status: LogInput['status'] = e.type === 'Microsoft.EventGrid.SubscriptionDeletedEvent' || /fail|error/i.test(e.type) ? 'warn' : 'info';
  const resourceId = parseResourceId(e.topic)?.id ?? null;
  out.logs.records.push(baseLog(e, resourceId, `${e.type}${e.subject ? ` ${e.subject}` : ''}`, status, now));
}

/** Maps parsed events (validation events are skipped). */
export function convertGridEvents(events: GridEvent[], now = Date.now()): GridBatch {
  const out: GridBatch = { logs: { records: [], invalid: 0, errors: [] }, changes: [], types: new Map() };
  for (const e of events) {
    if (e.type === VALIDATION_EVENT) continue;
    out.types.set(e.type, (out.types.get(e.type) ?? 0) + 1);
    try {
      if (/^Microsoft\.Resources\.Resource(Write|Delete|Action)(Success|Failure|Cancel)$/i.test(e.type)) resourceEvent(e, out, now);
      else if (e.type.startsWith('Microsoft.Web.')) webEvent(e, out, now);
      else if (e.type.startsWith('Microsoft.ContainerRegistry.')) registryEvent(e, out, now);
      else if (e.type.startsWith('Microsoft.ContainerService.')) aksEvent(e, out, now);
      else otherEvent(e, out, now);
    } catch (err) {
      out.logs.invalid++;
      noteError(out.logs.errors, `event ${e.id}: ${(err as Error).message}`);
    }
  }
  return out;
}
