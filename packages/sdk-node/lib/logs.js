// @ts-check
'use strict';

// Log records for Opsvorn (OTLP logs) and the fields injected into application log lines so logs
// that travel through other pipelines still link to traces.

const ctxm = require('./context');
const stack = require('./stack');

const MAX_BODY = 64 * 1024;
const MAX_ATTRIBUTES = 128;
const MAX_STRING = 32 * 1024;

/** OpenTelemetry severity numbers. */
const SEVERITY = { TRACE: 1, DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17, FATAL: 21 };

/** @param {number} n */
function severityText(n) {
  if (n >= 21) return 'FATAL';
  if (n >= 17) return 'ERROR';
  if (n >= 13) return 'WARN';
  if (n >= 9) return 'INFO';
  if (n >= 5) return 'DEBUG';
  return 'TRACE';
}

const LEVEL_NAMES = /** @type {Record<string, number>} */ ({
  trace: 1,
  silly: 1,
  verbose: 5,
  debug: 5,
  log: 9,
  info: 9,
  http: 9,
  notice: 10,
  warn: 13,
  warning: 13,
  error: 17,
  err: 17,
  crit: 18,
  critical: 18,
  alert: 19,
  emerg: 21,
  emergency: 21,
  fatal: 21,
  panic: 21,
});

/** @param {unknown} level @returns {number} */
function severityOf(level) {
  if (typeof level === 'string') return LEVEL_NAMES[level.toLowerCase()] ?? 9;
  return 9;
}

/** pino/bunyan numeric levels (10 trace … 60 fatal). @param {number} level */
function severityFromPinoLevel(level) {
  if (level >= 60) return 21;
  if (level >= 50) return 17;
  if (level >= 40) return 13;
  if (level >= 30) return 9;
  if (level >= 20) return 5;
  return 1;
}

/** @param {unknown} v */
function isError(v) {
  return v instanceof Error || (!!v && typeof v === 'object' && typeof (/** @type {any} */ (v).stack) === 'string' && typeof (/** @type {any} */ (v).message) === 'string');
}

/**
 * exception.* attributes for an error value.
 * @param {unknown} err
 * @returns {Record<string, string>}
 */
function exceptionAttributes(err) {
  /** @type {Record<string, string>} */
  const out = { 'exception.type': stack.errorType(err), 'exception.message': stack.errorMessage(err).slice(0, MAX_STRING) };
  const s = stack.errorStack(err);
  if (s) out['exception.stacktrace'] = s.slice(0, MAX_STRING);
  return out;
}

/**
 * Attribute values safe to serialize: strings cut, errors expanded, cycles and functions dropped.
 * @param {unknown} v
 * @param {number} depth
 * @param {WeakSet<object>} seen
 * @returns {unknown}
 */
function sanitize(v, depth, seen) {
  if (typeof v === 'string') return v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return v;
  if (v === null || v === undefined) return undefined;
  if (typeof v !== 'object') return undefined;
  if (seen.has(v)) return '[Circular]';
  if (depth >= 5) return '[Object]';
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : 'Invalid Date';
  if (isError(v)) return { type: stack.errorType(v), message: stack.errorMessage(v) };
  seen.add(v);
  if (Array.isArray(v)) return v.slice(0, 128).map((x) => sanitize(x, depth + 1, seen) ?? null);
  if (Buffer.isBuffer(v)) return `<Buffer ${v.length} bytes>`;
  /** @type {Record<string, unknown>} */
  const out = {};
  let n = 0;
  for (const k of Object.keys(v)) {
    if (n++ >= 64) break;
    const x = sanitize(/** @type {any} */ (v)[k], depth + 1, seen);
    if (x !== undefined) out[k] = x;
  }
  return out;
}

/**
 * Flattens structured log fields into OTLP attributes (nested objects become kvlist values).
 * @param {Record<string, unknown>} fields
 * @param {Record<string, unknown>} into
 */
function addFields(fields, into) {
  const seen = new WeakSet();
  let n = Object.keys(into).length;
  for (const k of Object.keys(fields)) {
    if (n >= MAX_ATTRIBUTES) break;
    const raw = fields[k];
    if (isError(raw)) {
      if (!into['exception.type']) Object.assign(into, exceptionAttributes(raw));
      continue;
    }
    const v = sanitize(raw, 0, seen);
    if (v === undefined) continue;
    into[k] = v;
    n++;
  }
  return into;
}

/** @param {unknown} body */
function bodyValue(body) {
  if (typeof body === 'string') return body.length > MAX_BODY ? body.slice(0, MAX_BODY) : body;
  if (body === undefined || body === null) return '';
  return sanitize(body, 0, new WeakSet()) ?? '';
}

class Logs {
  /**
   * @param {{ addLog(record: import('./otlp').LogRecord): void }} sink
   * @param {import('./config').Config} config
   */
  constructor(sink, config) {
    this.sink = sink;
    this.config = config;
    /** Records seen per severity, for tests and debugging. */
    this.count = 0;
    /** Records below this severity number are dropped (the fleet remote configuration's log level). */
    this.minSeverity = 0;
    this.dropped = 0;
  }

  /** @param {number} severity OpenTelemetry severity number, 0 to keep everything */
  setMinSeverity(severity) {
    this.minSeverity = severity;
  }

  /**
   * @param {object} r
   * @param {number} r.severity OpenTelemetry severity number
   * @param {string} [r.severityText]
   * @param {unknown} r.body
   * @param {Record<string, unknown>} [r.attributes]
   * @param {string} [r.logger] logger.name
   * @param {number} [r.timeMs]
   * @param {any} [r.span] span to link to (default: the active span)
   * @param {{ name: string, version?: string }} r.scope instrumentation scope
   * @returns {import('./otlp').LogRecord | undefined} undefined when the record is below the minimum level
   */
  emit(r) {
    if (r.severity > 0 && r.severity < this.minSeverity) {
      this.dropped++;
      return undefined;
    }
    const now = Date.now();
    /** @type {Record<string, unknown>} */
    const attributes = r.attributes ?? {};
    if (r.logger && attributes['logger.name'] === undefined) attributes['logger.name'] = r.logger;
    /** @type {import('./otlp').LogRecord} */
    const record = {
      timeMs: r.timeMs ?? now,
      observedMs: now,
      severityNumber: r.severity,
      severityText: r.severityText ?? severityText(r.severity),
      body: bodyValue(r.body),
      attributes,
      scope: r.scope,
    };
    const span = r.span !== undefined ? r.span : ctxm.getSpan(ctxm.active());
    const sc = span && typeof span.spanContext === 'function' ? span.spanContext() : undefined;
    if (sc && sc.traceId && sc.traceId !== '00000000000000000000000000000000') {
      record.traceId = sc.traceId;
      record.spanId = sc.spanId;
    }
    this.count++;
    this.sink.addLog(record);
    return record;
  }

  /**
   * Fields added to application log lines: trace_id/span_id (hex, as Opsvorn's log pipeline reads
   * them) plus service/env/version.
   * @param {any} [span]
   * @returns {Record<string, string>}
   */
  injection(span) {
    const s = span !== undefined ? span : ctxm.getSpan(ctxm.active());
    /** @type {Record<string, string>} */
    const out = {};
    const sc = s && typeof s.spanContext === 'function' ? s.spanContext() : undefined;
    if (sc && sc.traceId && sc.traceId !== '00000000000000000000000000000000') {
      out.trace_id = sc.traceId;
      out.span_id = sc.spanId;
    }
    out.service = this.config.service;
    if (this.config.env) out.env = this.config.env;
    if (this.config.version) out.version = this.config.version;
    return out;
  }
}

module.exports = {
  Logs,
  SEVERITY,
  severityText,
  severityOf,
  severityFromPinoLevel,
  exceptionAttributes,
  addFields,
  sanitize,
  isError,
  bodyValue,
};
