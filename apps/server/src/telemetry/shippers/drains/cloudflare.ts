// Cloudflare Logpush to an HTTP destination: gzipped NDJSON batches of http_requests,
// firewall_events, workers_trace_events and dns_logs (other datasets get a generic mapping).
import { isObject } from '../../intake/common';
import type { LogInput, LogStatus } from '../../types';
import { httpLogStatus, levelOf, num, setAttr, statusClass, str } from '../common';
import { DerivedMetrics } from './derived';
import {
  addError,
  anyTime,
  checkAuthorization,
  type DrainInput,
  type DrainOutput,
  drainEnv,
  drainService,
  emptyOutput,
  metricTags,
  newLog,
  parseJsonRecords,
} from './common';

const MAX_ATTR_JSON = 4096;
const MAX_CONSOLE_LOGS = 100;
const GENERIC_TIME_KEYS = ['EdgeStartTimestamp', 'Datetime', 'Timestamp', 'EventTimestampMs', 'When', 'CreatedAt', 'Date', 'Time', 'timestamp'];

const DNS_TYPES: Record<number, string> = {
  1: 'A',
  2: 'NS',
  5: 'CNAME',
  6: 'SOA',
  12: 'PTR',
  15: 'MX',
  16: 'TXT',
  28: 'AAAA',
  33: 'SRV',
  35: 'NAPTR',
  43: 'DS',
  48: 'DNSKEY',
  64: 'SVCB',
  65: 'HTTPS',
  255: 'ANY',
  257: 'CAA',
};
const DNS_RCODES: Record<number, string> = { 0: 'NOERROR', 1: 'FORMERR', 2: 'SERVFAIL', 3: 'NXDOMAIN', 4: 'NOTIMP', 5: 'REFUSED' };
const BLOCKING_ACTIONS = new Set(['block', 'connectionclose', 'drop']);

/** Guesses the Logpush dataset of a record from its fields (null when unknown). */
export function detectDataset(r: Record<string, unknown>): string | null {
  if ('ScriptName' in r && ('Outcome' in r || 'EventType' in r || 'CPUTimeMs' in r)) return 'workers_trace_events';
  if ('QueryName' in r && ('QueryType' in r || 'ResponseCode' in r)) return 'dns_logs';
  if ('Action' in r && ('Source' in r || 'RuleID' in r || 'Kind' in r)) return 'firewall_events';
  if ('EdgeStartTimestamp' in r || 'EdgeResponseStatus' in r || 'CacheCacheStatus' in r || ('RayID' in r && 'ClientRequestHost' in r)) return 'http_requests';
  return null;
}

/** Copies the fields not mapped elsewhere as cloudflare.<Field> attributes. */
function keepRest(a: Record<string, unknown>, r: Record<string, unknown>, used: ReadonlySet<string>): void {
  for (const [k, v] of Object.entries(r)) {
    if (used.has(k) || v === null || v === undefined || v === '' || k === '__proto__') continue;
    if (typeof v === 'object') {
      const json = JSON.stringify(v);
      if (json.length > MAX_ATTR_JSON || json === '{}' || json === '[]') continue;
    }
    a[`cloudflare.${k}`] = v;
  }
}

const HTTP_USED = new Set([
  'EdgeStartTimestamp',
  'ClientRequestMethod',
  'ClientRequestHost',
  'ClientRequestURI',
  'EdgeResponseStatus',
  'ClientRequestUserAgent',
  'ClientRequestReferer',
  'ClientIP',
  'ClientCountry',
  'RayID',
  'ZoneName',
]);

function httpRequest(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, m: DerivedMetrics | null): void {
  const { drain } = input;
  const ts = anyTime(r.EdgeStartTimestamp) ?? anyTime(r.EdgeEndTimestamp) ?? input.now;
  const code = num(r.EdgeResponseStatus);
  const method = str(r.ClientRequestMethod);
  const host = str(r.ClientRequestHost);
  const uri = str(r.ClientRequestURI, 4096) ?? str(r.ClientRequestPath, 4096);
  const service = drainService(drain, str(r.ZoneName));
  const log = newLog(drain, 'cloudflare', {
    timestamp: ts,
    message: `${method ?? ''} ${host ?? ''}${uri ?? ''} ${code ?? ''}`.replace(/\s+/g, ' ').trim(),
    status: httpLogStatus(code),
    service,
    env: drainEnv(drain),
  });
  const a = log.attributes;
  a['cloudflare.dataset'] = 'http_requests';
  setAttr(a, 'http.method', method);
  setAttr(a, 'http.host', host);
  setAttr(a, 'http.url', uri);
  if (code !== null) a['http.status_code'] = code;
  setAttr(a, 'http.useragent', str(r.ClientRequestUserAgent, 1024));
  setAttr(a, 'http.referer', str(r.ClientRequestReferer, 2048));
  setAttr(a, 'http.request_id', str(r.RayID));
  setAttr(a, 'network.client.ip', str(r.ClientIP));
  setAttr(a, 'network.client.geoip.country.iso_code', str(r.ClientCountry)?.toUpperCase());
  keepRest(a, r, HTTP_USED);
  out.logs.push(log);
  if (!m) return;
  const cache = str(r.CacheCacheStatus);
  m.count('cloudflare.http.requests', ts, { service, status_class: statusClass(code), cache_status: cache, host });
  const ttfb = num(r.EdgeTimeToFirstByteMs);
  if (ttfb !== null) m.dist('cloudflare.http.edge_ttfb', ts, { service, host }, ttfb, 'millisecond');
  const legacyOrigin = num(r.OriginResponseTime);
  const origin = num(r.OriginResponseDurationMs) ?? (legacyOrigin !== null ? legacyOrigin / 1e6 : null);
  if (origin !== null && origin > 0) m.dist('cloudflare.http.origin_time', ts, { service, host }, origin, 'millisecond');
  const bytes = num(r.EdgeResponseBytes);
  if (bytes !== null && bytes >= 0) m.count('cloudflare.http.bytes', ts, { service, host, cache_status: cache }, bytes, 'byte');
}

const FIREWALL_USED = new Set(['Datetime', 'Action', 'ClientRequestMethod', 'ClientRequestHost', 'ClientRequestPath', 'ClientRequestQuery', 'ClientRequestUserAgent', 'ClientIP', 'ClientCountry', 'RayID', 'EdgeResponseStatus', 'ZoneName']);

function firewallEvent(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, m: DerivedMetrics | null): void {
  const { drain } = input;
  const ts = anyTime(r.Datetime) ?? input.now;
  const action = str(r.Action);
  const source = str(r.Source);
  const host = str(r.ClientRequestHost);
  const path = `${str(r.ClientRequestPath, 4096) ?? ''}${str(r.ClientRequestQuery, 4096) ?? ''}`;
  const service = drainService(drain, str(r.ZoneName));
  const description = str(r.Description, 500);
  const log = newLog(drain, 'cloudflare', {
    timestamp: ts,
    message: `Firewall ${action ?? 'event'}${source ? ` (${source})` : ''}: ${str(r.ClientRequestMethod) ?? ''} ${host ?? ''}${path}${description ? ` — ${description}` : ''}`.replace(/\s+/g, ' ').trim(),
    status: action && BLOCKING_ACTIONS.has(action) ? 'warn' : 'info',
    service,
    env: drainEnv(drain),
  });
  const a = log.attributes;
  a['cloudflare.dataset'] = 'firewall_events';
  setAttr(a, 'cloudflare.Action', action);
  setAttr(a, 'http.method', str(r.ClientRequestMethod));
  setAttr(a, 'http.host', host);
  setAttr(a, 'http.url', path || null);
  setAttr(a, 'http.useragent', str(r.ClientRequestUserAgent, 1024));
  setAttr(a, 'http.request_id', str(r.RayID));
  const code = num(r.EdgeResponseStatus);
  if (code !== null) a['http.status_code'] = code;
  setAttr(a, 'network.client.ip', str(r.ClientIP));
  setAttr(a, 'network.client.geoip.country.iso_code', str(r.ClientCountry)?.toUpperCase());
  keepRest(a, r, FIREWALL_USED);
  out.logs.push(log);
  m?.count('cloudflare.firewall.events', ts, { service, action, source, host });
}

function consoleMessage(parts: unknown): string {
  const list = Array.isArray(parts) ? parts : [parts];
  return list
    .map((p) => (typeof p === 'string' ? p : JSON.stringify(p) ?? String(p)))
    .join(' ')
    .slice(0, 32_768);
}

const WORKER_USED = new Set(['EventTimestampMs', 'ScriptName', 'Outcome', 'EventType', 'Logs', 'Exceptions', 'ScriptVersion', 'Event']);

function workerEvent(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, m: DerivedMetrics | null): void {
  const { drain } = input;
  const ts = anyTime(r.EventTimestampMs) ?? input.now;
  const script = str(r.ScriptName);
  const outcome = str(r.Outcome);
  const eventType = str(r.EventType);
  const service = drainService(drain, script);
  const env = drainEnv(drain);
  const event = isObject(r.Event) ? r.Event : {};
  const request = isObject(event.Request) ? event.Request : {};
  const response = isObject(event.Response) ? event.Response : {};
  const url = str(request.URL, 4096);
  const method = str(request.Method);
  const code = num(response.Status);
  const rayId = str(event.RayID) ?? str(r.RayID);
  const version = isObject(r.ScriptVersion) ? (str(r.ScriptVersion.Id) ?? str(r.ScriptVersion.Tag)) : null;
  const common = (l: LogInput) => {
    setAttr(l.attributes, 'cloudflare.dataset', 'workers_trace_events');
    setAttr(l.attributes, 'cloudflare.ScriptName', script);
    setAttr(l.attributes, 'cloudflare.EventType', eventType);
    setAttr(l.attributes, 'http.request_id', rayId);
    if (version) l.tags.version ??= version;
  };
  let status: LogStatus = 'info';
  if (outcome === 'exception') status = 'error';
  else if (outcome && outcome !== 'ok') status = 'warn';
  else if (code !== null && code >= 500) status = 'error';
  const target = url ? `${method ?? ''} ${url}${code !== null ? ` ${code}` : ''}` : str(event.Cron) ? `cron ${str(event.Cron)}` : '';
  const log = newLog(drain, 'cloudflare', {
    timestamp: ts,
    message: `${eventType ?? 'invocation'} ${script ?? ''} ${target} (${outcome ?? 'unknown'})`.replace(/\s+/g, ' ').trim(),
    status,
    service,
    env,
  });
  common(log);
  const a = log.attributes;
  setAttr(a, 'cloudflare.Outcome', outcome);
  setAttr(a, 'http.method', method);
  setAttr(a, 'http.url', url);
  if (code !== null) a['http.status_code'] = code;
  if (isObject(r.ScriptVersion)) a['cloudflare.ScriptVersion'] = r.ScriptVersion;
  const eventJson = JSON.stringify(event);
  if (eventJson.length <= MAX_ATTR_JSON && eventJson !== '{}') a['cloudflare.Event'] = event;
  keepRest(a, r, WORKER_USED);
  out.logs.push(log);

  const logs = Array.isArray(r.Logs) ? r.Logs.filter(isObject) : [];
  for (const entry of logs.slice(0, MAX_CONSOLE_LOGS)) {
    const level = str(entry.Level);
    const l = newLog(drain, 'cloudflare', {
      timestamp: anyTime(entry.TimestampMs) ?? ts,
      message: consoleMessage(entry.Message),
      status: (level && level !== 'log' ? levelOf(level) : null) ?? 'info',
      service,
      env,
    });
    common(l);
    setAttr(l.attributes, 'cloudflare.console.level', level);
    out.logs.push(l);
  }
  if (logs.length > MAX_CONSOLE_LOGS) addError(out, `only the first ${MAX_CONSOLE_LOGS} console messages of an invocation are kept`);
  const exceptions = Array.isArray(r.Exceptions) ? r.Exceptions.filter(isObject) : [];
  for (const ex of exceptions.slice(0, MAX_CONSOLE_LOGS)) {
    const name = str(ex.Name) ?? 'Error';
    const l = newLog(drain, 'cloudflare', {
      timestamp: anyTime(ex.TimestampMs) ?? ts,
      message: `${name}: ${typeof ex.Message === 'string' ? ex.Message : consoleMessage(ex.Message)}`,
      status: 'error',
      service,
      env,
    });
    common(l);
    setAttr(l.attributes, 'error.kind', name);
    setAttr(l.attributes, 'error.message', typeof ex.Message === 'string' ? ex.Message.slice(0, 4096) : null);
    setAttr(l.attributes, 'error.stack', typeof ex.Stack === 'string' ? ex.Stack.slice(0, 16_384) : null);
    out.logs.push(l);
  }

  if (!m) return;
  m.count('cloudflare.workers.invocations', ts, { service, script, outcome, event_type: eventType });
  const cpu = num(r.CPUTimeMs);
  if (cpu !== null) m.dist('cloudflare.workers.cpu_time', ts, { service, script }, cpu, 'millisecond');
  const wall = num(r.WallTimeMs);
  if (wall !== null) m.dist('cloudflare.workers.wall_time', ts, { service, script }, wall, 'millisecond');
  if (exceptions.length) m.count('cloudflare.workers.exceptions', ts, { service, script }, exceptions.length);
}

const DNS_USED = new Set(['Timestamp', 'QueryName', 'QueryType', 'ResponseCode', 'SourceIP']);

function dnsQuery(input: DrainInput, r: Record<string, unknown>, out: DrainOutput, m: DerivedMetrics | null): void {
  const { drain } = input;
  const ts = anyTime(r.Timestamp) ?? input.now;
  const qtype = num(r.QueryType);
  const rcode = num(r.ResponseCode);
  const typeName = qtype !== null ? (DNS_TYPES[qtype] ?? `TYPE${qtype}`) : null;
  const rcodeName = rcode !== null ? (DNS_RCODES[rcode] ?? `RCODE${rcode}`) : null;
  const service = drainService(drain);
  const log = newLog(drain, 'cloudflare', {
    timestamp: ts,
    message: `${str(r.QueryName, 1024) ?? '?'} ${typeName ?? ''} ${rcodeName ?? ''}`.replace(/\s+/g, ' ').trim(),
    status: rcode === 2 ? 'error' : rcode === 5 ? 'warn' : 'info',
    service,
    env: drainEnv(drain),
  });
  const a = log.attributes;
  a['cloudflare.dataset'] = 'dns_logs';
  setAttr(a, 'dns.question.name', str(r.QueryName, 1024));
  setAttr(a, 'dns.question.type', typeName);
  setAttr(a, 'dns.response.code', rcodeName);
  setAttr(a, 'network.client.ip', str(r.SourceIP));
  keepRest(a, r, DNS_USED);
  out.logs.push(log);
  m?.count('cloudflare.dns.queries', ts, { service, query_type: typeName, response_code: rcodeName, cached: typeof r.ResponseCached === 'boolean' ? String(r.ResponseCached) : null });
}

function genericRecord(input: DrainInput, dataset: string | null, r: Record<string, unknown>, out: DrainOutput): void {
  const { drain } = input;
  let ts: number | null = null;
  for (const k of GENERIC_TIME_KEYS) if (ts === null && k in r) ts = anyTime(r[k]);
  const text = str(r.Message, 4096) ?? str(r.message, 4096) ?? str(r.Description, 4096);
  const level = str(r.Level) ?? str(r.level) ?? str(r.Status);
  const log = newLog(drain, 'cloudflare', {
    timestamp: ts ?? input.now,
    message: text ?? `${dataset ?? 'Cloudflare'} event`,
    status: (level ? levelOf(level) : null) ?? 'info',
    service: drainService(drain, str(r.ZoneName) ?? str(r.ScriptName)),
    env: drainEnv(drain),
  });
  setAttr(log.attributes, 'cloudflare.dataset', dataset);
  keepRest(log.attributes, r, new Set());
  out.logs.push(log);
}

const VALID_DATASET = /^[a-z0-9_]{1,64}$/;

export function handleCloudflare(input: DrainInput): DrainOutput {
  checkAuthorization(input.drain, input.headers);
  const out = emptyOutput();
  const parsed = parseJsonRecords(input.body.toString('utf8'));
  out.invalid += parsed.invalid;
  if (parsed.error) addError(out, parsed.error);
  const only = parsed.records.length === 1 ? parsed.records[0]! : null;
  if (only && only.content === 'test' && Object.keys(only).length === 1) {
    out.note = 'Cloudflare Logpush destination validated';
    return out;
  }
  const hinted = input.kind ?? input.query.dataset ?? null;
  const dataset = hinted && VALID_DATASET.test(hinted) ? hinted : null;
  const metrics = input.drain.config.derivedMetrics ? new DerivedMetrics(metricTags(input.drain, drainService(input.drain), drainEnv(input.drain))) : null;
  for (const r of parsed.records) {
    switch (dataset ?? detectDataset(r)) {
      case 'http_requests':
        httpRequest(input, r, out, metrics);
        break;
      case 'firewall_events':
        firewallEvent(input, r, out, metrics);
        break;
      case 'workers_trace_events':
        workerEvent(input, r, out, metrics);
        break;
      case 'dns_logs':
        dnsQuery(input, r, out, metrics);
        break;
      default:
        genericRecord(input, dataset, r, out);
    }
  }
  if (metrics) out.metrics = metrics.samples();
  return out;
}
