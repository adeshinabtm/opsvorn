// Wire formats for destinations. Events are serialized when they are queued (later changes to the
// event cannot leak into a queued batch), so each queued item is a ready-to-send text.
import type { LogStatus } from '../../../shared/telemetry';
import type { WorkingLog } from '../../logs/processors';
import type { SpanInput } from '../../types';

export interface EncodedItem {
  text: string;
  /** Event time (epoch ms). */
  ts: number;
  /** Approximate size in bytes. */
  bytes: number;
  /** Batches are split by group when sent (OTLP resources). */
  group?: string;
  /** When the item was queued (set by the queue). */
  at?: number;
}

const iso = (ms: number) => {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
};

/** The JSON form of a log used by archives and the HTTP, Splunk and Elasticsearch destinations. */
export function logRecord(log: WorkingLog, droppedBy: string | null): Record<string, unknown> {
  const r: Record<string, unknown> = {
    date: iso(log.timestamp),
    status: log.status,
    service: log.service,
    host: log.host,
    source: log.source,
    env: log.env,
    message: log.message,
    attributes: log.attributes,
    tags: log.tags,
    trace_id: log.traceId,
    span_id: log.spanId,
  };
  if (droppedBy) r.dropped_by = droppedBy;
  return r;
}

export function spanRecord(s: SpanInput, droppedBy: string | null): Record<string, unknown> {
  const r: Record<string, unknown> = {
    timestamp: iso(s.startUs / 1000),
    trace_id: s.traceId,
    span_id: s.spanId,
    parent_id: s.parentSpanId ?? null,
    service: s.service,
    name: s.name,
    resource: s.resource ?? null,
    kind: s.kind,
    duration_ms: Number.isFinite(s.durationUs) ? s.durationUs / 1000 : null,
    status: s.status,
    status_message: s.statusMessage ?? null,
    env: s.env ?? null,
    host: s.host ?? null,
    version: s.version ?? null,
    attributes: s.attributes ?? {},
    resource_attributes: s.resourceAttributes ?? {},
    events: Array.isArray(s.events) ? s.events.map((e) => ({ time: iso(e.timeUs / 1000), name: e.name, attributes: e.attributes ?? {} })) : [],
    links: Array.isArray(s.links) ? s.links : [],
  };
  if (droppedBy) r.dropped_by = droppedBy;
  return r;
}

export const item = (text: string, ts: number, group?: string): EncodedItem => ({ text, ts, bytes: text.length + 1, ...(group !== undefined ? { group } : {}) });

// ---------------------------------------------------------------- Splunk HEC

export function splunkEvent(
  signal: 'logs' | 'spans',
  e: WorkingLog | SpanInput,
  droppedBy: string | null,
  cfg: { index?: string; sourcetype?: string; source?: string },
): EncodedItem {
  if (signal === 'logs') {
    const log = e as WorkingLog;
    const ev: Record<string, unknown> = {
      time: log.timestamp / 1000,
      ...(log.host ? { host: log.host } : {}),
      source: cfg.source || log.source || 'opsvorn',
      sourcetype: cfg.sourcetype || 'opsvorn:log',
      ...(cfg.index ? { index: cfg.index } : {}),
      event: logRecord(log, droppedBy),
    };
    if (Object.keys(log.tags).length) ev.fields = log.tags;
    return item(JSON.stringify(ev), log.timestamp);
  }
  const s = e as SpanInput;
  const ms = s.startUs / 1000;
  return item(
    JSON.stringify({
      time: ms / 1000,
      ...(s.host ? { host: s.host } : {}),
      source: cfg.source || s.service || 'opsvorn',
      sourcetype: cfg.sourcetype || 'opsvorn:span',
      ...(cfg.index ? { index: cfg.index } : {}),
      event: spanRecord(s, droppedBy),
    }),
    ms,
  );
}

// ---------------------------------------------------------------- Elasticsearch

const pad = (n: number) => String(n).padStart(2, '0');

/** Index name for an event time: %Y, %m and %d are replaced by the UTC date. */
export function indexName(pattern: string, ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  return pattern
    .replaceAll('%Y', String(d.getUTCFullYear()))
    .replaceAll('%m', pad(d.getUTCMonth() + 1))
    .replaceAll('%d', pad(d.getUTCDate()));
}

export function elasticDocument(signal: 'logs' | 'spans', e: WorkingLog | SpanInput, droppedBy: string | null, indexPattern: string): EncodedItem {
  const isLog = signal === 'logs';
  const ms = isLog ? (e as WorkingLog).timestamp : (e as SpanInput).startUs / 1000;
  const record = isLog ? logRecord(e as WorkingLog, droppedBy) : spanRecord(e as SpanInput, droppedBy);
  const { date: _date, timestamp: _ts, ...rest } = record;
  const doc = { '@timestamp': iso(ms), ...rest };
  return item(`${JSON.stringify({ create: { _index: indexName(indexPattern, ms) } })}\n${JSON.stringify(doc)}`, ms);
}

// ---------------------------------------------------------------- Datadog

export function datadogLog(log: WorkingLog, droppedBy: string | null): EncodedItem {
  const tags = Object.entries(log.tags).map(([k, v]) => (v === '' ? k : `${k}:${v}`));
  if (log.env && !log.tags.env) tags.push(`env:${log.env}`);
  if (droppedBy) tags.push(`dropped_by:${droppedBy}`);
  const body: Record<string, unknown> = {
    ...log.attributes,
    ddsource: log.source || 'opsvorn',
    ...(tags.length ? { ddtags: tags.join(',') } : {}),
    ...(log.host ? { hostname: log.host } : {}),
    ...(log.service ? { service: log.service } : {}),
    status: log.status,
    message: log.message,
    timestamp: log.timestamp,
    ...(log.traceId ? { trace_id: log.traceId } : {}),
    ...(log.spanId ? { span_id: log.spanId } : {}),
  };
  return item(JSON.stringify(body), log.timestamp);
}

// ---------------------------------------------------------------- syslog (RFC 5424)

const SYSLOG_SEVERITY: Record<LogStatus, number> = { critical: 2, error: 3, warn: 4, info: 6, debug: 7, trace: 7 };

/** PRINTUSASCII (33-126) only; '-' when empty (the RFC 5424 nil value). */
function header(v: string | null | undefined, max: number): string {
  const out = (v ?? '').replace(/[^\x21-\x7e]/g, '_').slice(0, max);
  return out || '-';
}

const sdName = (v: string) => v.replace(/[^\x21-\x7e]|[= \]"]/g, '_').slice(0, 32);
const sdValue = (v: string) => v.replace(/[\\"\]]/g, (c) => `\\${c}`);

export function syslogLine(log: WorkingLog, droppedBy: string | null, cfg: { facility: number; appName?: string }): string {
  const pri = cfg.facility * 8 + (SYSLOG_SEVERITY[log.status] ?? 6);
  const params: Array<[string, string]> = [['status', log.status]];
  for (const [k, v] of [
    ['service', log.service],
    ['env', log.env],
    ['source', log.source],
    ['trace_id', log.traceId],
    ['span_id', log.spanId],
    ['dropped_by', droppedBy],
  ] as const) {
    if (v) params.push([k, v]);
  }
  let sd = `[opsvorn@32473 ${params.map(([k, v]) => `${k}="${sdValue(v)}"`).join(' ')}]`;
  const tags = Object.entries(log.tags).slice(0, 30);
  if (tags.length) sd += `[tags@32473 ${tags.map(([k, v]) => `${sdName(k) || 'tag'}="${sdValue(v)}"`).join(' ')}]`;
  return `<${pri}>1 ${iso(log.timestamp)} ${header(log.host, 255)} ${header(cfg.appName || log.service || 'opsvorn', 48)} - ${header(log.source, 32)} ${sd} ${log.message}`;
}

/** One framed syslog message for a stream transport. */
export function frameSyslog(line: string, framing: 'octet' | 'newline'): string {
  if (framing === 'newline') return `${line.replace(/\r?\n|\r/g, ' ')}\n`;
  return `${Buffer.byteLength(line)} ${line}`;
}

// ---------------------------------------------------------------- OTLP/JSON

type AnyValue = Record<string, unknown>;

/** An OTLP AnyValue. */
export function anyValue(v: unknown, depth = 0): AnyValue {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isSafeInteger(v) ? { intValue: String(v) } : Number.isFinite(v) ? { doubleValue: v } : { stringValue: String(v) };
  if (typeof v === 'bigint') return { intValue: v.toString() };
  if (v === null || v === undefined) return {};
  if (depth >= 8) return { stringValue: JSON.stringify(v) };
  if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => anyValue(x, depth + 1)) } };
  if (typeof v === 'object') return { kvlistValue: { values: keyValues(v as Record<string, unknown>, depth + 1) } };
  return { stringValue: String(v) };
}

export function keyValues(obj: Record<string, unknown> | null | undefined, depth = 0): Array<{ key: string; value: AnyValue }> {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj).map(([key, value]) => ({ key, value: anyValue(value, depth) }));
}

const OTLP_SEVERITY: Record<LogStatus, number> = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, critical: 21 };
const OTLP_KIND: Record<string, number> = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 };
const OTLP_STATUS: Record<string, number> = { unset: 0, ok: 1, error: 2 };

const nanos = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();
const microsToNanos = (us: number) => (BigInt(Math.round(us)) * 1000n).toString();

/** OTLP log record; the group is the JSON of its resource attributes. */
export function otlpLog(log: WorkingLog, droppedBy: string | null): EncodedItem {
  const resource: Record<string, unknown> = {};
  if (log.service) resource['service.name'] = log.service;
  if (log.host) resource['host.name'] = log.host;
  if (log.env) resource['deployment.environment'] = log.env;
  const attributes: Record<string, unknown> = { ...log.attributes, ...log.tags };
  if (log.source) attributes['log.source'] = log.source;
  if (droppedBy) attributes['opsvorn.dropped_by'] = droppedBy;
  const record: Record<string, unknown> = {
    timeUnixNano: nanos(log.timestamp),
    observedTimeUnixNano: nanos(Date.now()),
    severityNumber: OTLP_SEVERITY[log.status] ?? 9,
    severityText: log.status.toUpperCase(),
    body: { stringValue: log.message },
    attributes: keyValues(attributes),
  };
  if (log.traceId) record.traceId = log.traceId;
  if (log.spanId) record.spanId = log.spanId;
  return item(JSON.stringify(record), log.timestamp, JSON.stringify(keyValues(resource)));
}

export function otlpSpan(s: SpanInput, droppedBy: string | null): EncodedItem {
  const resource: Record<string, unknown> = { ...(s.resourceAttributes ?? {}) };
  resource['service.name'] = s.service;
  if (s.env) resource['deployment.environment'] = s.env;
  if (s.host) resource['host.name'] = s.host;
  if (s.version) resource['service.version'] = s.version;
  const attributes: Record<string, unknown> = { ...(s.attributes ?? {}) };
  if (s.resource) attributes['resource.name'] = s.resource;
  if (droppedBy) attributes['opsvorn.dropped_by'] = droppedBy;
  const span: Record<string, unknown> = {
    traceId: s.traceId,
    spanId: s.spanId,
    ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
    name: s.name,
    kind: OTLP_KIND[s.kind] ?? 1,
    startTimeUnixNano: microsToNanos(s.startUs),
    endTimeUnixNano: microsToNanos(s.startUs + (Number.isFinite(s.durationUs) ? s.durationUs : 0)),
    attributes: keyValues(attributes),
    events: (Array.isArray(s.events) ? s.events : []).map((e) => ({ timeUnixNano: microsToNanos(e.timeUs), name: e.name, attributes: keyValues(e.attributes) })),
    links: (Array.isArray(s.links) ? s.links : []).map((l) => ({ traceId: l.traceId, spanId: l.spanId, attributes: keyValues(l.attributes) })),
    status: { code: OTLP_STATUS[s.status] ?? 0, ...(s.statusMessage ? { message: s.statusMessage } : {}) },
  };
  return item(JSON.stringify(span), s.startUs / 1000, JSON.stringify(keyValues(resource)));
}

/** Request body for a batch of OTLP items (grouped by resource). */
export function otlpBody(signal: 'logs' | 'spans', items: EncodedItem[]): string {
  const groups = new Map<string, string[]>();
  for (const it of items) {
    const g = it.group ?? '[]';
    let list = groups.get(g);
    if (!list) groups.set(g, (list = []));
    list.push(it.text);
  }
  const scope = '{"name":"opsvorn.pipelines"}';
  const parts = [...groups].map(([resource, texts]) =>
    signal === 'logs'
      ? `{"resource":{"attributes":${resource}},"scopeLogs":[{"scope":${scope},"logRecords":[${texts.join(',')}]}]}`
      : `{"resource":{"attributes":${resource}},"scopeSpans":[{"scope":${scope},"spans":[${texts.join(',')}]}]}`,
  );
  return signal === 'logs' ? `{"resourceLogs":[${parts.join(',')}]}` : `{"resourceSpans":[${parts.join(',')}]}`;
}
