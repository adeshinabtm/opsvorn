// Intake normalization (before pipelines) and finalization (after pipelines) of log records.
import { LOG_LIMITS, LOG_TRUNCATED_ATTRIBUTE, type LogSampleInput } from '../../shared/logs';
import { normalizeLogStatus, type LogInput } from '../types';
import { type Attrs, capAttributes, cleanName, cleanString, cleanTags, getPath, isPlainObject, stringify, truncateString } from './attrs';
import { logFingerprint } from './fingerprint';
import type { WorkingLog } from './processors';
import { normalizeSpanId, normalizeTraceId, parseLogDate, statusFrom } from './values';

/** A normalized log plus what intake had to cut. */
export interface NormalizedLog {
  log: WorkingLog;
  truncated: Set<string>;
}

export interface FinalLog extends WorkingLog {
  fingerprint: string;
}

const MESSAGE_KEYS = ['message', 'msg', 'log'];
const STATUS_KEYS = ['level', 'severity', 'loglevel', 'log_level', 'levelname', 'log.level', 'status', 'severity_number', 'severity_text'];
const SERVICE_KEYS = ['service', 'service.name', 'dd.service', 'app', 'application'];
const HOST_KEYS = ['host', 'hostname', 'host.name', 'syslog.hostname'];
const ENV_KEYS = ['env', 'environment', 'dd.env', 'deployment.environment'];
const SOURCE_KEYS = ['source', 'ddsource', 'logger', 'logger.name', 'logger_name'];
const TRACE_KEYS = ['trace_id', 'traceId', 'traceid', 'dd.trace_id', 'trace.id', 'otel.trace_id'];
const SPAN_KEYS = ['span_id', 'spanId', 'spanid', 'dd.span_id', 'span.id', 'otel.span_id'];
const TIME_KEYS = ['timestamp', '@timestamp', 'time', 'ts', 'date', 'datetime'];

function first<T>(attrs: Attrs, keys: string[], pick: (v: unknown) => T | null): T | null {
  for (const key of keys) {
    const v = getPath(attrs, key);
    if (v === undefined || v === null) continue;
    const out = pick(v);
    if (out !== null) return out;
  }
  return null;
}

const shortName = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? cleanName(v) : null);

/**
 * Normalizes an intake record: cleans and caps every field, parses a JSON object message into
 * attributes (when the record has none) and fills reserved fields from well-known JSON keys.
 */
export function normalizeLog(input: LogInput | LogSampleInput, now: number): NormalizedLog {
  const truncated = new Set<string>();
  const raw = input as Partial<LogInput> & Record<string, unknown>;

  let message = typeof raw.message === 'string' ? raw.message : stringify(raw.message);
  if (message.length > LOG_LIMITS.maxMessageLength) {
    message = truncateString(message, LOG_LIMITS.maxMessageLength);
    truncated.add('message');
  }
  message = cleanString(message);

  const attrs = capAttributes(raw.attributes, LOG_LIMITS.maxAttributesSize);
  if (attrs.truncated) truncated.add('attributes');
  const tags = cleanTags(raw.tags, LOG_LIMITS.maxTags);
  if (tags.truncated) truncated.add('tags');

  const log: WorkingLog = {
    timestamp: parseLogDate(raw.timestamp ?? null) ?? now,
    status: normalizeLogStatus(raw.status, 'info'),
    message,
    service: cleanName(raw.service),
    host: cleanName(raw.host),
    source: cleanName(raw.source),
    env: cleanName(raw.env),
    attributes: attrs.value,
    tags: tags.value,
    traceId: normalizeTraceId(raw.traceId),
    spanId: normalizeSpanId(raw.spanId),
  };

  if (Object.keys(log.attributes).length === 0) parseJsonMessage(log, truncated);
  return { log, truncated };
}

/** JSON logs: `{"level":"error","msg":"boom","user":42}` becomes message "boom", status error, @user 42. */
function parseJsonMessage(log: WorkingLog, truncated: Set<string>) {
  const text = log.message.trim();
  if (text.length < 2 || text[0] !== '{' || text[text.length - 1] !== '}') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  if (!isPlainObject(parsed)) return;
  const capped = capAttributes(parsed, LOG_LIMITS.maxAttributesSize);
  if (capped.truncated) truncated.add('attributes');
  const attrs = capped.value;

  for (const key of MESSAGE_KEYS) {
    const v = attrs[key];
    if (v === undefined || v === null || isPlainObject(v)) continue;
    log.message = typeof v === 'string' ? v : stringify(v);
    delete attrs[key];
    break;
  }
  // A JSON log's own level is more specific than the intake default.
  if (log.status === 'info') {
    const status = first(attrs, STATUS_KEYS, (v) => statusFrom(v, { pino: true }));
    if (status) log.status = status;
  }
  log.service ??= first(attrs, SERVICE_KEYS, shortName);
  log.host ??= first(attrs, HOST_KEYS, shortName);
  log.env ??= first(attrs, ENV_KEYS, shortName);
  log.source ??= first(attrs, SOURCE_KEYS, shortName);
  log.traceId ??= first(attrs, TRACE_KEYS, normalizeTraceId);
  log.spanId ??= first(attrs, SPAN_KEYS, normalizeSpanId);
  const ts = first(attrs, TIME_KEYS, (v) => parseLogDate(v));
  if (ts !== null) log.timestamp = ts;
  log.attributes = attrs;
}

export interface FinalizeOptions {
  now: number;
  /** Logs older than this (epoch ms) are rejected: retention would delete them right away. */
  minTimestamp: number;
  /** Whether pipelines changed the log (otherwise the intake cleanup still holds). */
  changed: boolean;
}

/** Re-applies limits after pipelines, clamps the timestamp and computes the fingerprint. */
export function finalizeLog(n: NormalizedLog, opts: FinalizeOptions): FinalLog | { error: string } {
  const log = n.log;
  log.timestamp = Number.isFinite(log.timestamp) ? Math.floor(log.timestamp) : opts.now;
  if (log.timestamp > opts.now + LOG_LIMITS.maxFutureSkewMs) log.timestamp = opts.now;
  if (log.timestamp < opts.minTimestamp) return { error: `timestamp ${new Date(log.timestamp).toISOString()} is older than the log retention` };

  if (opts.changed) {
    if (typeof log.message !== 'string') log.message = stringify(log.message);
    if (log.message.length > LOG_LIMITS.maxMessageLength) {
      log.message = truncateString(log.message, LOG_LIMITS.maxMessageLength);
      n.truncated.add('message');
    }
    log.message = cleanString(log.message);
    const attrs = capAttributes(log.attributes, LOG_LIMITS.maxAttributesSize);
    if (attrs.truncated) n.truncated.add('attributes');
    log.attributes = attrs.value;
    const tags = cleanTags(log.tags, LOG_LIMITS.maxTags);
    if (tags.truncated) n.truncated.add('tags');
    log.tags = tags.value;
    log.service = cleanName(log.service);
    log.host = cleanName(log.host);
    log.source = cleanName(log.source);
    log.env = cleanName(log.env);
    log.status = normalizeLogStatus(log.status, 'info');
  }
  if (n.truncated.size > 0) log.attributes[LOG_TRUNCATED_ATTRIBUTE] = [...n.truncated];
  return Object.assign(log, { fingerprint: logFingerprint(log.message, log.service) });
}
