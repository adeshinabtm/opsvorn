// Application Insights telemetry exported through diagnostic settings (workspace-based tables
// AppRequests, AppDependencies, AppTraces, AppExceptions, AppEvents…): requests and dependencies
// become spans, traces/exceptions/events become logs carrying the trace and span ids.
//
// Ids: with W3C trace context (the default in current SDKs) OperationId is the 32-hex trace id
// and Id/ParentId are 16-hex span ids, so the spans join traces from OpenTelemetry. Legacy
// hierarchical ids ("|abc.1.2.") and other shapes are hashed to valid ids instead: the tree within
// Application Insights survives, joining with other sources does not.
import { createHash } from 'node:crypto';
import type { LogInput, SpanInput } from '../types';
import { type LogDraft, finishDraft, newDraft, setStd } from './draft';
import { azureLevel, azureTime, Fields, isoToUs, num, type Obj, objectOf, str } from './util';

export const APP_INSIGHTS_TABLES = new Set(['apprequests', 'appdependencies', 'apptraces', 'appexceptions', 'appevents']);

const HEX32 = /^[0-9a-f]{32}$/i;
const HEX16 = /^[0-9a-f]{16}$/i;
/** W3C-style legacy Request-Id: "|<trace>.<span>." */
const PIPE_W3C = /^\|([0-9a-f]{32})\.([0-9a-f]{16})\.?$/i;

const digest = (s: string, len: number) => createHash('sha256').update(s).digest('hex').slice(0, len);
const nonZero = (hex: string) => (/^0+$/.test(hex) ? `${hex.slice(0, -1)}1` : hex);

/** OperationId → trace id (W3C ids as they are, anything else hashed). */
export function aiTraceId(operationId: string | null): string | null {
  if (!operationId) return null;
  if (HEX32.test(operationId)) return nonZero(operationId.toLowerCase());
  const pipe = PIPE_W3C.exec(operationId);
  if (pipe) return nonZero(pipe[1]!.toLowerCase());
  return nonZero(digest(`trace:${operationId}`, 32));
}

/** Id/ParentId → span id (16 hex as they are, "|trace.span." unwrapped, anything else hashed). */
export function aiSpanId(id: string | null): string | null {
  if (!id) return null;
  if (HEX16.test(id)) return nonZero(id.toLowerCase());
  const pipe = PIPE_W3C.exec(id);
  if (pipe) return nonZero(pipe[2]!.toLowerCase());
  return nonZero(digest(`span:${id}`, 16));
}

/** The parent span id: none when ParentId is empty or names the operation itself (roots). */
function aiParent(parentId: string | null, operationId: string | null): string | null {
  if (!parentId || parentId === operationId) return null;
  if (HEX32.test(parentId)) return null;
  return aiSpanId(parentId);
}

/** Columns of an exported row: flat (Log Analytics export) or under `properties`. */
function columns(raw: Obj): Obj {
  const f = new Fields(raw);
  if (f.key('OperationId', 'Id', 'Message', 'Name') !== null) return raw;
  return objectOf(f.get('properties')) ?? raw;
}

/** Custom dimensions and measurements (merged into attributes). */
function custom(c: Fields): Obj {
  const out: Obj = {};
  const dims = objectOf(c.get('Properties', 'customDimensions'));
  if (dims) Object.assign(out, dims);
  const measures = objectOf(c.get('Measurements', 'customMeasurements'));
  if (measures) Object.assign(out, measures);
  return out;
}

const CLIENT_KEYS: Array<[string, string]> = [
  ['ClientIP', 'network.client.ip'],
  ['ClientCity', 'network.client.geoip.city.name'],
  ['ClientCountryOrRegion', 'network.client.geoip.country.name'],
  ['ClientStateOrProvince', 'network.client.geoip.subdivision.name'],
  ['ClientBrowser', 'http.browser'],
  ['ClientOS', 'os.name'],
  ['UserId', 'usr.id'],
  ['UserAuthenticatedId', 'usr.name'],
  ['SessionId', 'session.id'],
];

function clientAttrs(c: Fields, into: Obj): void {
  for (const [from, to] of CLIENT_KEYS) {
    const v = c.str(from);
    if (v && v !== '0.0.0.0') into[to] = v;
  }
}

/** "SQL", "Azure Service Bus", "InProc"… → span kind. */
function dependencyKind(type: string): SpanInput['kind'] {
  if (/^inproc$/i.test(type)) return 'internal';
  if (/service ?bus|event ?hubs?|queue|kafka|rabbit/i.test(type)) return 'producer';
  return 'client';
}

const DB_SYSTEMS: Array<[RegExp, string]> = [
  [/^sql$|sql server/i, 'mssql'],
  [/cosmos|documentdb/i, 'cosmosdb'],
  [/redis/i, 'redis'],
  [/postgres/i, 'postgresql'],
  [/mysql/i, 'mysql'],
  [/mongo/i, 'mongodb'],
];

/** One AppRequests/AppDependencies row → span (null with a reason when unusable). */
export function appInsightsSpan(raw: Obj, table: 'apprequests' | 'appdependencies', resourceName: string | null): SpanInput | string {
  const c = new Fields(columns(raw));
  const traceId = aiTraceId(c.str('OperationId', 'operation_Id'));
  const spanId = aiSpanId(c.str('Id', 'id'));
  if (!traceId || !spanId) return `${table === 'apprequests' ? 'AppRequests' : 'AppDependencies'} row without OperationId/Id`;
  const time = c.get('TimeGenerated', 'time', 'timestamp');
  const startUs = isoToUs(time) ?? (azureTime(time) !== null ? azureTime(time)! * 1000 : null);
  if (startUs === null) return `${table} row without a valid TimeGenerated`;
  const durationMs = c.num('DurationMs', 'duration') ?? 0;
  const name = c.str('Name', 'name') ?? c.str('OperationName') ?? (table === 'apprequests' ? 'request' : 'dependency');
  const success = c.get('Success', 'success');
  const failed = success === false || (typeof success === 'string' && success.toLowerCase() === 'false');
  const resultCode = c.str('ResultCode', 'resultCode');
  const code = num(resultCode);
  const attributes: Obj = custom(c);
  const set = (k: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== '') attributes[k] = v;
  };
  let kind: SpanInput['kind'] = 'server';
  let resource: string | null = name;
  if (table === 'apprequests') {
    const method = /^([A-Z]+) /.exec(name)?.[1];
    set('http.method', method);
    set('http.url', c.str('Url', 'url'));
    if (code !== null && code >= 100 && code < 600) set('http.status_code', code);
    else set('appinsights.result_code', resultCode);
    set('appinsights.source', c.str('Source'));
    clientAttrs(c, attributes);
  } else {
    const type = c.str('DependencyType', 'type') ?? '';
    kind = dependencyKind(type);
    const target = c.str('Target', 'target');
    const data = c.str('Data', 'data');
    // SQL and messaging targets read "server | database" / "namespace | entity".
    const [peer, entity] = (target ?? '').split('|').map((s) => s.trim());
    set('appinsights.dependency_type', type);
    set('appinsights.target', target);
    set('peer.service', peer);
    if (/^http/i.test(type)) {
      const method = /^([A-Z]+) /.exec(name)?.[1];
      set('http.method', method);
      set('http.url', data);
      if (code !== null && code >= 100 && code < 600) set('http.status_code', code);
      else set('appinsights.result_code', resultCode);
    } else {
      const db = DB_SYSTEMS.find(([re]) => re.test(type))?.[1];
      if (db) {
        set('db.system', db);
        set('db.statement', data);
        set('db.name', entity);
      } else if (/service ?bus|event ?hubs?/i.test(type)) {
        set('messaging.system', /service ?bus/i.test(type) ? 'servicebus' : 'eventhubs');
        set('messaging.destination.name', entity);
        set('appinsights.data', data);
      } else {
        set('appinsights.data', data);
      }
      set('appinsights.result_code', resultCode);
    }
    resource = name;
  }
  const items = c.num('ItemCount');
  if (items !== null && items > 1) set('appinsights.item_count', items);
  set('synthetic.source', c.str('SyntheticSource'));
  return {
    traceId,
    spanId,
    parentSpanId: aiParent(c.str('ParentId', 'operation_ParentId'), c.str('OperationId', 'operation_Id')),
    service: c.str('AppRoleName', 'cloud_RoleName') ?? resourceName ?? 'unknown',
    name,
    resource,
    kind,
    startUs,
    durationUs: Math.max(0, Math.round(durationMs * 1000)),
    status: failed ? 'error' : 'unset',
    statusMessage: failed ? (resultCode ? `Result code ${resultCode}` : 'Failed') : null,
    env: null,
    host: c.str('AppRoleInstance', 'cloud_RoleInstance'),
    version: c.str('AppVersion', 'application_Version'),
    attributes,
    resourceAttributes: { 'cloud.provider': 'azure', ...(c.str('SDKVersion') ? { 'telemetry.sdk.version': c.str('SDKVersion') } : {}) },
    events: [],
    links: [],
  };
}

/** A .NET-style stack from AppExceptions `Details` (parsedStack frames or rawStack). */
function exceptionStack(details: unknown): string | null {
  let list: unknown = details;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return list as string;
    }
  }
  if (!Array.isArray(list)) return null;
  const out: string[] = [];
  for (const d of list) {
    const o = objectOf(d);
    if (!o) continue;
    const head = [str(o.type), str(o.message)].filter(Boolean).join(': ');
    if (head) out.push(head);
    const raw = str(o.rawStack);
    if (raw) out.push(raw);
    else if (Array.isArray(o.parsedStack)) {
      for (const f of o.parsedStack) {
        const fr = objectOf(f);
        if (!fr) continue;
        const where = [str(fr.fileName), str(fr.line)].filter(Boolean).join(':');
        out.push(`   at ${str(fr.method) ?? '?'}${where ? ` in ${where}` : ''}`);
      }
    }
  }
  return out.length ? out.join('\n') : null;
}

/** One AppTraces/AppExceptions/AppEvents row → log with trace context. */
export function appInsightsLog(raw: Obj, table: string, now: number): LogInput {
  const cols = columns(raw);
  const d: LogDraft = newDraft({ ...raw, ...cols, properties: undefined }, table === 'apptraces' ? 'AppTraces' : table === 'appexceptions' ? 'AppExceptions' : 'AppEvents', now, true);
  const c = new Fields(cols);
  d.p = new Fields({});
  const log = d.log;
  log.source = 'azure.appinsights';
  log.service = c.str('AppRoleName', 'cloud_RoleName') ?? log.service;
  log.host = c.str('AppRoleInstance', 'cloud_RoleInstance');
  const traceId = aiTraceId(c.str('OperationId', 'operation_Id'));
  if (traceId) log.traceId = traceId;
  const parent = c.str('ParentId', 'operation_ParentId');
  if (parent && parent !== c.str('OperationId') && !HEX32.test(parent)) log.spanId = aiSpanId(parent);
  const time = azureTime(c.get('TimeGenerated', 'time', 'timestamp'));
  if (time !== null) log.timestamp = time;
  const attrs = custom(c);
  const operation = c.str('OperationName');
  if (operation) attrs['appinsights.operation_name'] = operation;
  const version = c.str('AppVersion');
  if (version) log.tags.version = version.toLowerCase();
  clientAttrs(c, d.std);
  if (table === 'apptraces') {
    log.message = c.str('Message', 'message') ?? '';
    log.status = azureLevel(c.get('SeverityLevel', 'severityLevel')) ?? 'info';
  } else if (table === 'appexceptions') {
    const type = c.str('ExceptionType', 'OuterType', 'type') ?? 'Exception';
    const message = c.str('OuterMessage', 'Message', 'InnermostMessage', 'message');
    log.message = `${type}${message ? `: ${message}` : ''}`;
    log.status = azureLevel(c.get('SeverityLevel', 'severityLevel')) ?? 'error';
    if (log.status === 'info' || log.status === 'debug' || log.status === 'trace') log.status = 'warn';
    setStd(d, 'error.kind', type);
    setStd(d, 'error.message', message);
    setStd(d, 'error.stack', exceptionStack(c.get('Details', 'details')));
    if (c.str('ProblemId')) attrs['appinsights.problem_id'] = c.str('ProblemId');
    if (c.str('Method', 'OuterMethod')) attrs['code.function'] = c.str('Method', 'OuterMethod');
  } else {
    log.message = `Event: ${c.str('Name', 'name') ?? 'custom event'}`;
    log.status = 'info';
  }
  const items = c.num('ItemCount');
  if (items !== null && items > 1) attrs['appinsights.item_count'] = items;
  log.attributes = { azure: log.attributes.azure, ...attrs };
  return finishDraft(d, true);
}
