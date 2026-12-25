// Cloud Logging LogEntry (as a Log Router sink exports it to Pub/Sub, or as entries.write takes
// it) → Opsvorn log. Admin Activity and System Event audit logs also become change events.
import type { ChangeEventInput } from '../intake/changes';
import { decimalIdToHex, normalizeSpanId, normalizeTraceId } from '../intake/common';
import type { Converted } from '../intake/otlp-convert';
import { setPath } from '../logs/attrs';
import { type LogInput, type LogStatus, normalizeLogStatus } from '../types';
import { bool, clipText, httpStatusLevel, noteError, num, type Obj, objectOf, str } from '../azure/util';
import { type GcpResourceInfo, gcpResource, labelMap } from './resource';

/** Everything a GCP push body produced. */
export interface GcpBatch {
  logs: Converted<LogInput>;
  changes: ChangeEventInput[];
  /** Log records per monitored resource type (or event source), for the Cloud page. */
  kinds: Map<string, number>;
}

export const newGcpBatch = (): GcpBatch => ({ logs: { records: [], invalid: 0, errors: [] }, changes: [], kinds: new Map() });

export function countKind(batch: GcpBatch, key: string): void {
  batch.kinds.set(key, (batch.kinds.get(key) ?? 0) + 1);
}

const SEVERITIES: Record<string, LogStatus> = {
  DEBUG: 'debug',
  INFO: 'info',
  NOTICE: 'info',
  WARNING: 'warn',
  ERROR: 'error',
  CRITICAL: 'critical',
  ALERT: 'critical',
  EMERGENCY: 'critical',
};

/** LogSeverity (name or number: DEFAULT 0, DEBUG 100 … EMERGENCY 800) → status; null for DEFAULT. */
export function gcpSeverity(v: unknown): LogStatus | null {
  if (typeof v === 'number' || (typeof v === 'string' && /^\s*\d+\s*$/.test(v))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 200 ? 'debug' : n < 400 ? 'info' : n < 500 ? 'warn' : n < 600 ? 'error' : 'critical';
  }
  const s = str(v)?.toUpperCase();
  return s ? (SEVERITIES[s] ?? null) : null;
}

/** Duration "0.123s" (or {seconds, nanos}) → milliseconds. */
export function durationMs(v: unknown): number | null {
  if (typeof v === 'string') {
    const m = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(v);
    return m ? Math.round(Number(m[1]) * 1e6) / 1e3 : null;
  }
  const o = objectOf(v);
  if (!o) return null;
  const s = num(o.seconds);
  const n = num(o.nanos);
  if (s === null && n === null) return null;
  return (s ?? 0) * 1000 + Math.round((n ?? 0) / 1e3) / 1e3;
}

/** RFC 3339 timestamp (any fractional precision) or {seconds, nanos} → epoch ms. */
export function gcpTime(v: unknown): number | null {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  const o = objectOf(v);
  const s = o ? num(o.seconds) : null;
  if (s === null) return null;
  return s * 1000 + Math.floor((num(o!.nanos) ?? 0) / 1e6);
}

export interface LogName {
  /** "projects/my-project", "organizations/123"… */
  parent: string;
  project: string | null;
  /** Decoded log id: "cloudaudit.googleapis.com/activity", "stdout", "run.googleapis.com/requests". */
  logId: string;
}

export function parseLogName(v: unknown): LogName | null {
  const s = str(v);
  if (!s) return null;
  const m = /^((projects|organizations|folders|billingAccounts)\/([^/]+))\/logs\/(.+)$/.exec(s);
  if (!m) return null;
  let logId = m[4]!;
  try {
    logId = decodeURIComponent(logId);
  } catch {
    // keep the raw id
  }
  return { parent: m[1]!, project: m[2] === 'projects' ? m[3]! : null, logId };
}

/** "projects/<p>/traces/<32 hex>" (or a bare id) → trace id. */
export function gcpTraceId(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const i = s.lastIndexOf('/traces/');
  return normalizeTraceId(i >= 0 ? s.slice(i + 8) : s);
}

/**
 * Span ids are 16 hex characters; services fed by X-Cloud-Trace-Context write the header's
 * decimal span id instead. A 16-character id is read as hex, other all-digit ids as decimal.
 */
export function gcpSpanId(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  if (/^[0-9a-f]{16}$/i.test(s)) return normalizeSpanId(s);
  if (/^\d+$/.test(s)) return decimalIdToHex(s, 16);
  return normalizeSpanId(s);
}

/** A Logs Explorer link showing one entry. */
export function logsExplorerUrl(project: string | null, insertId: string | null, timestamp: number): string | null {
  if (!project || !insertId) return null;
  const q = encodeURIComponent(`insertId="${insertId}"`);
  const at = new Date(timestamp);
  if (!Number.isFinite(at.getTime())) return null;
  const from = new Date(timestamp - 3_600_000).toISOString();
  const to = new Date(timestamp + 3_600_000).toISOString();
  return `https://console.cloud.google.com/logs/query;query=${q};timeRange=${encodeURIComponent(`${from}/${to}`)};cursorTimestamp=${at.toISOString()}?project=${encodeURIComponent(project)}`;
}

/** Keys of structured-logging payloads that Cloud Logging lifts into the entry (when they were not). */
const SPECIAL = {
  trace: 'logging.googleapis.com/trace',
  spanId: 'logging.googleapis.com/spanId',
  sampled: 'logging.googleapis.com/trace_sampled',
  labels: 'logging.googleapis.com/labels',
  insertId: 'logging.googleapis.com/insertId',
  sourceLocation: 'logging.googleapis.com/sourceLocation',
  operation: 'logging.googleapis.com/operation',
};
// MESSAGE: journald entries (GKE node and kubelet logs).
const MESSAGE_KEYS = ['message', 'msg', 'log', 'textPayload', 'MESSAGE'];
const LEVEL_KEYS = ['severity', 'level', 'levelname', 'log.level', 'lvl'];
const MAX_MESSAGE = 32_000;

interface Std {
  [path: string]: unknown;
}

function httpStd(std: Std, h: Obj): void {
  const put = (k: string, v: unknown) => {
    if (v !== null && v !== undefined && v !== '') std[k] = v;
  };
  put('http.method', str(h.requestMethod));
  put('http.url', str(h.requestUrl));
  put('http.status_code', num(h.status));
  put('http.useragent', str(h.userAgent));
  put('http.referer', str(h.referer));
  put('http.version', str(h.protocol));
  put('network.client.ip', str(h.remoteIp));
  put('network.destination.ip', str(h.serverIp));
  put('network.bytes_read', num(h.requestSize));
  put('network.bytes_written', num(h.responseSize));
  put('duration', durationMs(h.latency));
  for (const k of ['cacheLookup', 'cacheHit', 'cacheValidatedWithOriginServer']) {
    const b = bool(h[k]);
    if (b !== null) std[`http.${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`] = b;
  }
  put('http.cache_fill_bytes', num(h.cacheFillBytes));
}

/** "POST /api/cart 503 250ms" for request logs without a message. */
function requestLine(std: Std): string | null {
  const method = std['http.method'];
  const url = std['http.url'];
  if (typeof url !== 'string' && typeof method !== 'string') return null;
  let path = typeof url === 'string' ? url : '';
  try {
    if (path) {
      const u = new URL(path);
      path = u.pathname + u.search;
    }
  } catch {
    // Keep the raw URL.
  }
  const status = std['http.status_code'];
  const duration = std.duration;
  return [method, path, status, typeof duration === 'number' ? `${Math.round(duration * 10) / 10}ms` : null].filter((x) => x !== null && x !== undefined && x !== '').join(' ');
}

/** Pod-template bookkeeping labels that would only add cardinality as tags. */
const LABEL_NOISE = /^k8s-pod\/(pod-template-hash|controller-revision-hash|pod-template-generation|statefulset_kubernetes_io\/pod-name)$/;

/** Message and status of an audit log's protoPayload, plus its standard attributes. */
function auditSummary(p: Obj, std: Std): { message: string; failed: boolean } {
  const method = str(p.methodName) ?? 'unknown method';
  const resource = str(p.resourceName);
  const auth = objectOf(p.authenticationInfo) ?? {};
  const principal = str(auth.principalEmail) ?? str(auth.principalSubject);
  const meta = objectOf(p.requestMetadata) ?? {};
  const status = objectOf(p.status);
  const code = num(status?.code) ?? 0;
  if (principal) std['usr.email'] = principal;
  if (str(meta.callerIp)) std['network.client.ip'] = str(meta.callerIp);
  if (str(meta.callerSuppliedUserAgent)) std['http.useragent'] = str(meta.callerSuppliedUserAgent);
  std['evt.name'] = method;
  std['evt.outcome'] = code === 0 ? 'success' : 'failure';
  const failure = code !== 0 ? ` failed (${code}${str(status?.message) ? `: ${str(status?.message)}` : ''})` : '';
  return { message: `${method}${resource ? ` ${resource}` : ''}${principal ? ` by ${principal}` : ''}${failure}`, failed: code !== 0 };
}

/** App Engine request log (protoPayload RequestLog). */
function requestLogSummary(p: Obj, std: Std): { message: string; status: LogStatus | null } {
  httpStd(std, {
    requestMethod: p.method,
    requestUrl: p.resource,
    status: p.status,
    userAgent: p.userAgent,
    remoteIp: p.ip,
    responseSize: p.responseSize,
    latency: p.latency,
    referer: p.referrer,
    protocol: p.httpVersion,
  });
  let worst: LogStatus | null = null;
  const order: LogStatus[] = ['trace', 'debug', 'info', 'warn', 'error', 'critical'];
  for (const line of Array.isArray(p.line) ? p.line : []) {
    const s = gcpSeverity(objectOf(line)?.severity);
    if (s && (!worst || order.indexOf(s) > order.indexOf(worst))) worst = s;
  }
  const code = num(p.status);
  return {
    message: `${str(p.method) ?? ''} ${str(p.resource) ?? ''}${code !== null ? ` ${code}` : ''}`.trim() || 'App Engine request',
    status: worst ?? httpStatusLevel(code),
  };
}

const typeName = (t: string | null) => (t ? t.slice(t.lastIndexOf('/') + 1) : null);

function textOf(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.replace(/\s+$/, '') : null;
}

export interface EntryOptions {
  now: number;
  /** Pub/Sub publish time, used when the entry has no timestamp. */
  fallbackTime?: number | null;
  /** Source of the log ("gcp.<resource type>" by default). */
  source?: string;
}

/**
 * Converts one LogEntry. Returns the log and, for admin-write audit logs, a change event.
 */
export function convertLogEntry(entry: Obj, opts: EntryOptions): { log: LogInput; change: ChangeEventInput | null; resourceType: string } {
  const entryLabels = labelMap(entry.labels);
  const json = objectOf(entry.jsonPayload);
  const proto = objectOf(entry.protoPayload);
  const text = textOf(entry.textPayload);
  // Structured-logging fields that were not lifted into the entry.
  if (json) {
    const extra = labelMap(json[SPECIAL.labels]);
    for (const [k, v] of Object.entries(extra)) entryLabels[k] ??= v;
  }
  const info = gcpResource(entry.resource, entryLabels);
  // Audit logs name the VM only in protoPayload.resourceName: use it so the log joins the VM's host.
  if (info.type === 'gce_instance' && proto && !entryLabels['compute.googleapis.com/resource_name']) {
    const vm = /\/instances\/([^/]+)$/.exec(str(proto.resourceName) ?? '')?.[1];
    if (vm) info.host = vm;
  }
  const logName = parseLogName(entry.logName);
  const std: Std = {};
  const gcp: Obj = {};
  const attrs: Obj = {};
  let message: string | null = text;
  let status: LogStatus | null = gcpSeverity(entry.severity);
  let failedAudit = false;

  const httpRequest = objectOf(entry.httpRequest) ?? objectOf(json?.httpRequest);
  if (httpRequest) httpStd(std, httpRequest);

  if (json) {
    const used = new Set<string>(Object.values(SPECIAL));
    if (objectOf(json.httpRequest) && !objectOf(entry.httpRequest)) used.add('httpRequest');
    for (const k of MESSAGE_KEYS) {
      const m = textOf(json[k]);
      if (m && message === null) {
        message = m;
        used.add(k);
        break;
      }
    }
    if (status === null) {
      for (const k of LEVEL_KEYS) {
        const lv = json[k];
        if (typeof lv === 'string' && lv.trim()) {
          status = gcpSeverity(lv) ?? normalizeLogStatus(lv);
          break;
        }
      }
    }
    // Kubernetes events (GKE "events" log).
    if (str(json.kind) === 'Event' && objectOf(json.involvedObject)) {
      const reason = str(json.reason);
      const m = textOf(json.message);
      if (m) message = reason ? `${reason}: ${m}` : m;
      if (status === null || status === 'info') status = str(json.type) === 'Warning' ? 'warn' : 'info';
    }
    // Error Reporting's structured format.
    const ctx = objectOf(json.serviceContext);
    if (ctx) {
      if (!info.service && str(ctx.service)) info.service = str(ctx.service);
      if (!info.version && str(ctx.version)) info.version = str(ctx.version);
    }
    for (const k of ['stack_trace', 'stackTrace']) {
      const stack = textOf(json[k]);
      if (stack) {
        std['error.stack'] = stack;
        used.add(k);
        break;
      }
    }
    for (const [k, v] of Object.entries(json)) if (!used.has(k)) attrs[k] = v;
    // Request logs (load balancers, Cloud Run) without a message get the request line below.
    if (message === null && !httpRequest) {
      const m = JSON.stringify(json);
      message = m === '{}' ? null : clipText(m, 2_000);
    }
  }

  if (proto) {
    const type = str(proto['@type']);
    if (type?.endsWith('google.cloud.audit.AuditLog')) {
      const s = auditSummary(proto, std);
      message ??= s.message;
      failedAudit = s.failed;
      if (status === null && s.failed) status = 'error';
    } else if (type?.endsWith('google.appengine.logging.v1.RequestLog')) {
      const s = requestLogSummary(proto, std);
      message ??= s.message;
      status ??= s.status;
    } else {
      const st = objectOf(proto.status);
      message ??= [typeName(type), str(st?.message)].filter(Boolean).join(': ') || null;
    }
    attrs.protoPayload = proto;
  }

  const trace = gcpTraceId(entry.trace) ?? gcpTraceId(json?.[SPECIAL.trace]);
  const spanId = gcpSpanId(entry.spanId) ?? gcpSpanId(json?.[SPECIAL.spanId]);
  if (status === null) status = httpStatusLevel(typeof std['http.status_code'] === 'number' ? (std['http.status_code'] as number) : null) ?? 'info';

  if (logName) gcp.logName = str(entry.logName);
  const insertId = str(entry.insertId) ?? str(json?.[SPECIAL.insertId]);
  if (insertId) gcp.insertId = insertId;
  const resource = objectOf(entry.resource);
  if (resource) gcp.resource = resource;
  if (Object.keys(entryLabels).length) gcp.labels = entryLabels;
  const severity = str(entry.severity);
  if (severity) gcp.severity = severity;
  const operation = objectOf(entry.operation) ?? objectOf(json?.[SPECIAL.operation]);
  if (operation) gcp.operation = operation;
  const sourceLocation = objectOf(entry.sourceLocation) ?? objectOf(json?.[SPECIAL.sourceLocation]);
  if (sourceLocation) gcp.sourceLocation = sourceLocation;
  const receiveTime = str(entry.receiveTimestamp);
  if (receiveTime) gcp.receiveTimestamp = receiveTime;
  const sampled = bool(entry.traceSampled) ?? bool(json?.[SPECIAL.sampled]);
  if (sampled !== null) gcp.traceSampled = sampled;
  if (objectOf(entry.split)) gcp.split = entry.split;
  if (Array.isArray(entry.errorGroups)) gcp.errorGroups = entry.errorGroups;
  if (str(entry.trace)) gcp.trace = str(entry.trace);

  // Payload keys that collide with Opsvorn's own attributes move under `payload`.
  const roots = new Set(['gcp', ...Object.keys(std).map((k) => k.split('.')[0]!)]);
  const moved: Obj = {};
  for (const k of Object.keys(attrs)) {
    if (roots.has(k)) {
      moved[k] = attrs[k];
      delete attrs[k];
    }
  }
  if (Object.keys(moved).length) attrs.payload = moved;
  if (Object.keys(gcp).length) attrs.gcp = gcp;
  for (const [k, v] of Object.entries(std)) setPath(attrs as Parameters<typeof setPath>[0], k, v);
  if (message === null && httpRequest) message = requestLine(std);

  const timestamp = gcpTime(entry.timestamp) ?? gcpTime(entry.receiveTimestamp) ?? opts.fallbackTime ?? opts.now;
  const tags: Record<string, string> = { ...info.tags };
  if (logName) {
    tags.log = logName.logId;
    if (logName.project && !tags.project_id) tags.project_id = logName.project;
  }
  let n = 0;
  for (const [key, v] of Object.entries(entryLabels)) {
    if (n >= 32) break;
    if (key.startsWith('compute.googleapis.com/') || LABEL_NOISE.test(key)) continue;
    // GKE copies pod labels as "k8s-pod/<label>"; tag them by the label itself.
    const k = key.startsWith('k8s-pod/') ? key.slice(8) : key;
    if (!k || k in tags) continue;
    tags[k] = v.slice(0, 200);
    n++;
  }

  const log: LogInput = {
    timestamp,
    status,
    message: clipText(message ?? (logName ? logName.logId : 'Google Cloud log'), MAX_MESSAGE),
    service: info.service,
    host: info.host,
    env: info.env,
    source: opts.source ?? `gcp.${info.type}`,
    attributes: attrs,
    tags,
    traceId: trace,
    spanId: trace ? spanId : null,
  };
  if (info.version && !tags.version) tags.version = info.version;

  const change = proto && logName && !failedAudit ? auditChange(entry, proto, logName, info, log) : null;
  return { log, change, resourceType: info.type };
}

// ------------------------------------------------------------------------- audit → change

/** Read-only or bookkeeping methods that still land in the Admin Activity log. */
const NOT_A_CHANGE = /(\.(get|list|search|lookup|query|test|validate|check|batchget|aggregated)[A-Z_]?\w*|\.(Get|List|Search|Lookup|Test|Validate|Check)\w*)$/;
/** Kubernetes API writes that are routine (leases, events, status heartbeats, reviews). */
const K8S_NOISE = /^io\.k8s\.(.*\.(leases|events|endpoints|endpointslices|tokenreviews|subjectaccessreviews|selfsubjectaccessreviews|localsubjectaccessreviews|selfsubjectrulesreviews|certificatesigningrequests|serviceaccounts\.token)\.|.*\.status\.)/i;
const DEPLOYMENT_METHODS =
  /(google\.cloud\.run\.v\d\.(Services|Jobs)\.(Create|Replace|Update)(Service|Job)|google\.cloud\.functions\.v\d\w*\.\w+\.(Create|Update)Function|google\.appengine\.v\d\.Versions\.CreateVersion|^io\.k8s\.apps\.v1\.(deployments|statefulsets|daemonsets)\.(create|update|patch)$)/;
const CONFIG_METHODS =
  /(iampolicy|iampermission|metadata|labels|\.settags|config|setting|secret|firewall|serviceaccount|role|key|policy|\.patch$|\.update$|\.set[A-Z]\w*$|\.Update\w*$|\.Set\w*$)/i;
const DELETE_METHODS = /(\.delete\w*|\.Delete\w*|\.remove\w*|\.Remove\w*)$/;
const SYSTEM_TROUBLE = /(preempt|hosterror|guestterminate|repair|crash|fail|terminat)/i;

/** Last two segments of a resource name ("…/instances/vm-1" → "instances/vm-1"). */
function shortResource(name: string): string {
  const parts = name.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || name;
}

/** First container image in a deploy request (Cloud Run v1/v2, Kubernetes workloads). */
function requestImage(v: unknown, depth = 0): string | null {
  if (depth > 7) return null;
  const o = objectOf(v);
  if (!o) return null;
  for (const [k, x] of Object.entries(o)) {
    if (k === 'containers' && Array.isArray(x)) {
      const image = str(objectOf(x[0])?.image);
      if (image) return image;
    }
  }
  for (const k of ['service', 'job', 'spec', 'template', 'buildConfig', 'body']) {
    const found = requestImage(o[k], depth + 1);
    if (found) return found;
  }
  return null;
}

/** "gcr.io/p/web:1.4.2" → "1.4.2"; a digest → its first 12 hex characters. */
export function imageVersion(image: string | null): string | null {
  if (!image) return null;
  const at = image.indexOf('@');
  if (at >= 0) return image.slice(at + 1).replace(/^sha256:/, '').slice(0, 12) || null;
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  return colon > slash ? image.slice(colon + 1) || null : null;
}

function auditChange(entry: Obj, proto: Obj, logName: LogName, info: GcpResourceInfo, log: LogInput): ChangeEventInput | null {
  const kindOfLog = /^cloudaudit\.googleapis\.com\/(activity|system_event)$/.exec(logName.logId)?.[1];
  if (!kindOfLog) return null;
  const method = str(proto.methodName);
  if (!method || NOT_A_CHANGE.test(method)) return null;
  const auth = objectOf(proto.authenticationInfo) ?? {};
  const principal = str(auth.principalEmail) ?? str(auth.principalSubject);
  if (method.startsWith('io.k8s.') && (K8S_NOISE.test(method) || /^system:/.test(principal ?? ''))) return null;
  const resourceName = str(proto.resourceName) ?? '';
  const isSystem = kindOfLog === 'system_event';
  const isDelete = DELETE_METHODS.test(method);
  const kind: ChangeEventInput['kind'] = isSystem ? 'infrastructure' : DEPLOYMENT_METHODS.test(method) ? 'deployment' : CONFIG_METHODS.test(method) && !/\.(insert|create)\w*$/i.test(method) ? 'config' : 'infrastructure';
  const image = kind === 'deployment' ? requestImage(proto.request) : null;
  const project = logName.project ?? info.tags.project_id ?? null;
  const insertId = str(entry.insertId);
  const operation = objectOf(entry.operation);
  const opId = str(operation?.id);
  // Long-running operations log a first and a last entry: both map to one change.
  const dedupKey = opId ? `gcp:op:${str(operation?.producer) ?? ''}:${opId}` : insertId ? `gcp:audit:${insertId}` : null;
  if (!dedupKey) return null;
  let service = info.service;
  if (!service && resourceName) {
    const m = /\/(deployments|statefulsets|daemonsets|functions|services|jobs)\/([^/]+)$/.exec(resourceName);
    if (m) service = m[2]!;
  }
  const serviceName = str(proto.serviceName);
  const meta = objectOf(proto.requestMetadata) ?? {};
  const lines = [
    resourceName ? `Resource: \`${resourceName}\`` : null,
    `Method: \`${method}\`${serviceName ? ` (${serviceName})` : ''}`,
    principal ? `Principal: ${principal}` : null,
    str(meta.callerIp) ? `Caller IP: ${str(meta.callerIp)}` : null,
    image ? `Image: \`${image}\`` : null,
    project ? `Project: ${project}` : null,
    opId ? `Operation: \`${opId}\`` : null,
  ].filter(Boolean);
  const tags: Record<string, string> = { ...info.tags, method };
  if (serviceName) tags.gcp_service = serviceName;
  if (project) tags.project_id = project;
  return {
    timestamp: log.timestamp,
    kind,
    title: `${method}${resourceName ? ` on ${shortResource(resourceName)}` : ''}`,
    text: lines.join('\n'),
    service,
    env: info.env,
    version: imageVersion(image),
    tags,
    source: 'gcp',
    url: logsExplorerUrl(project, insertId, log.timestamp),
    author: principal,
    alertType: isDelete || (isSystem && SYSTEM_TROUBLE.test(method)) ? 'warning' : kind === 'deployment' ? 'success' : 'info',
    dedupKey,
  };
}

// ------------------------------------------------------------------------- batches

/** Does this object look like a LogEntry? */
export function isLogEntry(o: Obj): boolean {
  return (
    typeof o.logName === 'string' ||
    ((objectOf(o.resource) !== null || typeof o.insertId === 'string') &&
      (o.textPayload !== undefined || objectOf(o.jsonPayload) !== null || objectOf(o.protoPayload) !== null))
  );
}

/** Adds one LogEntry (or a plain JSON record) to the batch. */
export function addEntry(batch: GcpBatch, entry: unknown, opts: EntryOptions): void {
  const o = objectOf(entry);
  if (!o) {
    batch.logs.invalid++;
    noteError(batch.logs.errors, 'Expected a LogEntry object');
    return;
  }
  const isEntry = isLogEntry(o);
  const { log, change, resourceType } = convertLogEntry(isEntry ? o : { jsonPayload: o }, opts);
  if (!isEntry) {
    log.source = opts.source ?? 'gcp';
    delete log.tags.resource_type;
  }
  batch.logs.records.push(log);
  countKind(batch, isEntry ? resourceType : 'json');
  if (change) batch.changes.push(change);
}
