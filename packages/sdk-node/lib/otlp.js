// @ts-check
'use strict';

// OTLP/JSON encoding (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding): hex ids,
// lowerCamelCase field names, 64-bit integers as decimal strings, enums as numbers.

const { framesAttribute } = require('./stack');

/**
 * @typedef {import('./span').Span} Span
 * @typedef {import('./span').Attributes} Attributes
 * @typedef {{ key: string, value: any }} KeyValue
 * @typedef {object} LogRecord
 * @property {number} timeMs
 * @property {number} observedMs
 * @property {number} severityNumber
 * @property {string} severityText
 * @property {unknown} body
 * @property {Record<string, unknown>} attributes
 * @property {string} [traceId]
 * @property {string} [spanId]
 * @property {{ name: string, version?: string }} scope
 */

/** Epoch milliseconds (fractional) to a nanosecond decimal string. @param {number} ms */
function nanos(ms) {
  const us = Math.round(ms * 1000);
  return us > 0 ? `${us}000` : '0';
}

/**
 * @param {unknown} v
 * @param {number} [depth]
 * @returns {any}
 */
function anyValue(v, depth = 0) {
  switch (typeof v) {
    case 'string':
      return { stringValue: v };
    case 'boolean':
      return { boolValue: v };
    case 'number':
      if (Number.isInteger(v) && Number.isSafeInteger(v)) return { intValue: String(v) };
      return Number.isFinite(v) ? { doubleValue: v } : { stringValue: String(v) };
    case 'bigint':
      return { intValue: v.toString() };
    case 'undefined':
      return {};
    default:
      break;
  }
  if (v === null) return {};
  if (depth > 6) return { stringValue: '[object]' };
  if (Array.isArray(v)) return { arrayValue: { values: v.slice(0, 256).map((x) => anyValue(x, depth + 1)) } };
  if (v instanceof Date) return { stringValue: Number.isFinite(v.getTime()) ? v.toISOString() : 'Invalid Date' };
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { bytesValue: Buffer.from(/** @type {Uint8Array} */ (v)).toString('base64') };
  if (typeof v === 'object') {
    const values = [];
    for (const key of Object.keys(/** @type {object} */ (v)).slice(0, 128)) values.push({ key, value: anyValue(/** @type {any} */ (v)[key], depth + 1) });
    return { kvlistValue: { values } };
  }
  return { stringValue: String(v) };
}

/** @param {Record<string, unknown>} attrs @returns {KeyValue[]} */
function keyValues(attrs) {
  /** @type {KeyValue[]} */
  const out = [];
  for (const key of Object.keys(attrs)) {
    const v = attrs[key];
    if (v === undefined) continue;
    out.push({ key, value: anyValue(v) });
  }
  return out;
}

/** @param {any} ts */
function traceStateString(ts) {
  try {
    return ts && typeof ts.serialize === 'function' ? ts.serialize() : typeof ts === 'string' ? ts : '';
  } catch {
    return '';
  }
}

/** @param {Span} s */
function spanJson(s) {
  const sc = s.spanContext();
  const attributes = keyValues(s.attributes);
  attributes.push({ key: 'opsvorn.sample_rate', value: { doubleValue: s.rate } });
  /** @type {Record<string, any>} */
  const out = {
    traceId: sc.traceId,
    spanId: sc.spanId,
    name: s.name,
    kind: s.kind + 1,
    startTimeUnixNano: nanos(s.startMs),
    endTimeUnixNano: nanos(s.endMs ?? s.startMs),
    attributes,
  };
  const traceState = traceStateString(sc.traceState);
  if (traceState) out.traceState = traceState;
  if (s.parentSpanId) out.parentSpanId = s.parentSpanId;
  if (s.droppedAttributes) out.droppedAttributesCount = s.droppedAttributes;
  if (s.events.length) {
    out.events = s.events.map((e) => {
      const attrs = keyValues(e.attributes);
      if (e.stack) {
        const frames = framesAttribute(e.stack);
        if (frames) attrs.push({ key: 'opsvorn.exception.frames', value: { stringValue: frames } });
      }
      /** @type {Record<string, any>} */
      const ev = { timeUnixNano: nanos(e.timeMs), name: e.name, attributes: attrs };
      if (e.dropped) ev.droppedAttributesCount = e.dropped;
      return ev;
    });
  }
  if (s.droppedEvents) out.droppedEventsCount = s.droppedEvents;
  if (s.links.length) {
    out.links = s.links.map((l) => {
      /** @type {Record<string, any>} */
      const link = { traceId: l.context.traceId, spanId: l.context.spanId, attributes: keyValues(l.attributes) };
      const ts = traceStateString(l.context.traceState);
      if (ts) link.traceState = ts;
      if (l.dropped) link.droppedAttributesCount = l.dropped;
      return link;
    });
  }
  if (s.droppedLinks) out.droppedLinksCount = s.droppedLinks;
  out.status = s.status.code ? (s.status.message ? { code: s.status.code, message: s.status.message } : { code: s.status.code }) : {};
  return out;
}

/**
 * @template T
 * @param {T[]} items
 * @param {(item: T) => { name: string, version?: string }} scopeOf
 */
function byScope(items, scopeOf) {
  /** @type {Map<string, { scope: { name: string, version?: string }, items: T[] }>} */
  const groups = new Map();
  for (const item of items) {
    const scope = scopeOf(item);
    const key = `${scope.name}@${scope.version || ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { scope, items: [] };
      groups.set(key, g);
    }
    g.items.push(item);
  }
  return [...groups.values()];
}

/** @param {{ name: string, version?: string }} scope */
function scopeJson(scope) {
  return scope.version ? { name: scope.name, version: scope.version } : { name: scope.name };
}

/** @param {Span[]} spans @param {KeyValue[]} resource */
function tracesBody(spans, resource) {
  return {
    resourceSpans: [
      {
        resource: { attributes: resource },
        scopeSpans: byScope(spans, (s) => s.scope).map((g) => ({ scope: scopeJson(g.scope), spans: g.items.map(spanJson) })),
      },
    ],
  };
}

/** @param {LogRecord} r */
function logJson(r) {
  /** @type {Record<string, any>} */
  const out = {
    timeUnixNano: nanos(r.timeMs),
    observedTimeUnixNano: nanos(r.observedMs),
    severityNumber: r.severityNumber,
    severityText: r.severityText,
    body: anyValue(r.body),
    attributes: keyValues(r.attributes),
  };
  if (r.traceId && r.spanId) {
    out.traceId = r.traceId;
    out.spanId = r.spanId;
  }
  return out;
}

/** @param {LogRecord[]} records @param {KeyValue[]} resource */
function logsBody(records, resource) {
  return {
    resourceLogs: [
      {
        resource: { attributes: resource },
        scopeLogs: byScope(records, (r) => r.scope).map((g) => ({ scope: scopeJson(g.scope), logRecords: g.items.map(logJson) })),
      },
    ],
  };
}

/** @param {any[]} metrics OTLP metric objects @param {KeyValue[]} resource @param {{ name: string, version?: string }} scope */
function metricsBody(metrics, resource, scope) {
  return { resourceMetrics: [{ resource: { attributes: resource }, scopeMetrics: [{ scope: scopeJson(scope), metrics }] }] };
}

module.exports = { nanos, anyValue, keyValues, spanJson, tracesBody, logsBody, logJson, metricsBody };
