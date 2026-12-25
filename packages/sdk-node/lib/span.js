// @ts-check
'use strict';

const { performance } = require('perf_hooks');
const { debug } = require('./log');
const stack = require('./stack');

/**
 * @typedef {string | number | boolean | Array<string | number | boolean | null>} AttrValue
 * @typedef {Record<string, AttrValue>} Attributes
 * @typedef {{ name: string, timeMs: number, attributes: Attributes, dropped: number, stack?: string }} SpanEvent
 * @typedef {{ traceId: string, spanId: string, traceFlags: number, traceState?: any, isRemote?: boolean }} SpanContextLike
 * @typedef {{ context: SpanContextLike, attributes: Attributes, dropped: number }} SpanLink
 * @typedef {{ name: string, version?: string }} Scope
 * @typedef {import('./tracer').TraceRecord} TraceRecord
 */

const KIND = { INTERNAL: 0, SERVER: 1, CLIENT: 2, PRODUCER: 3, CONSUMER: 4 };
const STATUS = { UNSET: 0, OK: 1, ERROR: 2 };

const LIMITS = { attributes: 128, events: 64, links: 32, eventAttributes: 32, string: 4096, longString: 32768, array: 128 };
const LONG_KEYS = new Set(['exception.stacktrace', 'error.stack', 'db.statement', 'db.query.text']);
/** Error object -> first span that recorded it. @type {WeakMap<object, Span>} */
const RECORDED_BY = new WeakMap();

/** @param {string} s @param {number} max */
function truncate(s, max) {
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Normalizes an attribute value; returns undefined for unsupported values.
 * @param {string} key
 * @param {unknown} v
 * @returns {AttrValue | undefined}
 */
function attrValue(key, v) {
  switch (typeof v) {
    case 'string':
      return truncate(v, LONG_KEYS.has(key) ? LIMITS.longString : LIMITS.string);
    case 'number':
      return Number.isFinite(v) ? v : String(v);
    case 'boolean':
      return v;
    case 'bigint':
      return v.toString();
    default:
      break;
  }
  if (Array.isArray(v)) {
    /** @type {Array<string | number | boolean | null>} */
    const out = [];
    for (const item of v.slice(0, LIMITS.array)) {
      if (item === null || item === undefined) out.push(null);
      else if (typeof item === 'string') out.push(truncate(item, LIMITS.string));
      else if (typeof item === 'number' || typeof item === 'boolean') out.push(item);
      else if (typeof item === 'bigint') out.push(item.toString());
    }
    return out;
  }
  return undefined;
}

/**
 * @param {unknown} attrs
 * @param {number} [limit]
 * @returns {{ attributes: Attributes, dropped: number }}
 */
function cleanAttributes(attrs, limit = LIMITS.eventAttributes) {
  /** @type {Attributes} */
  const attributes = {};
  let dropped = 0;
  if (attrs && typeof attrs === 'object') {
    let n = 0;
    for (const key of Object.keys(attrs)) {
      const v = attrValue(key, /** @type {any} */ (attrs)[key]);
      if (v === undefined) continue;
      if (n >= limit) {
        dropped++;
        continue;
      }
      attributes[key] = v;
      n++;
    }
  }
  return { attributes, dropped };
}

/**
 * OpenTelemetry TimeInput (epoch ms, performance.now() ms, Date or HrTime) to epoch ms.
 * @param {unknown} t
 * @returns {number | undefined}
 */
function toEpochMs(t) {
  if (typeof t === 'number') {
    if (!Number.isFinite(t) || t < 0) return undefined;
    return t < 1e11 ? performance.timeOrigin + t : t;
  }
  if (t instanceof Date) {
    const ms = t.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (Array.isArray(t) && t.length === 2 && typeof t[0] === 'number' && typeof t[1] === 'number') return t[0] * 1e3 + t[1] / 1e6;
  return undefined;
}

/** @param {unknown} v */
function isTimeInput(v) {
  return typeof v === 'number' || v instanceof Date || (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number');
}

/**
 * The `exception` span event for an error value (OpenTelemetry semantic conventions); the thrower's
 * own stack is kept on the event so `opsvorn.exception.frames` can be computed at export time.
 * @param {unknown} err
 * @param {number} timeMs
 * @returns {SpanEvent}
 */
function exceptionEvent(err, timeMs) {
  /** @type {Attributes} */
  const attributes = {
    'exception.type': truncate(stack.errorType(err), 512),
    'exception.message': truncate(stack.errorMessage(err), LIMITS.string),
  };
  const full = stack.errorStack(err);
  if (full) attributes['exception.stacktrace'] = truncate(full, LIMITS.longString);
  const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : undefined;
  if (typeof code === 'string' || typeof code === 'number') attributes['exception.code'] = String(code).slice(0, 128);
  /** @type {SpanEvent} */
  const event = { name: 'exception', timeMs, attributes, dropped: 0 };
  const own = stack.ownStack(err);
  if (own) event.stack = own;
  return event;
}

class LocalSpanContext {
  /** @param {TraceRecord} record @param {string} spanId */
  constructor(record, spanId) {
    this.traceId = record.traceId;
    this.spanId = spanId;
    this.isRemote = false;
    Object.defineProperty(this, '_record', { value: record, enumerable: false });
  }

  /** Sampled (bit 0, decided lazily on first read) and W3C random (bit 1) flags. */
  get traceFlags() {
    return /** @type {any} */ (this)._record.flags();
  }

  get traceState() {
    return /** @type {any} */ (this)._record.traceState();
  }

  toJSON() {
    return { traceId: this.traceId, spanId: this.spanId, traceFlags: this.traceFlags, isRemote: false };
  }
}

/** A span received from another process (or another tracer), used only as a parent. */
class RemoteSpan {
  /** @param {SpanContextLike} sc */
  constructor(sc) {
    this._sc = sc;
  }
  spanContext() {
    return this._sc;
  }
  setAttribute() {
    return this;
  }
  setAttributes() {
    return this;
  }
  addEvent() {
    return this;
  }
  addLink() {
    return this;
  }
  addLinks() {
    return this;
  }
  setStatus() {
    return this;
  }
  updateName() {
    return this;
  }
  end() {}
  isRecording() {
    return false;
  }
  recordException() {}
  fail() {
    return this;
  }
}

class Span {
  /**
   * @param {TraceRecord} record
   * @param {string} name
   * @param {number} kind
   * @param {string} spanId
   * @param {string | undefined} parentSpanId
   * @param {Span | undefined} parent local parent span
   * @param {Scope} scope
   * @param {number} startMs
   */
  constructor(record, name, kind, spanId, parentSpanId, parent, scope, startMs) {
    this._record = record;
    this._ctx = new LocalSpanContext(record, spanId);
    this.name = name;
    this.kind = kind;
    this.parentSpanId = parentSpanId;
    this._parent = parent;
    this.scope = scope;
    this.startMs = startMs;
    /** @type {number | undefined} */
    this.endMs = undefined;
    /** @type {Attributes} */
    this.attributes = {};
    this._attrCount = 0;
    this.droppedAttributes = 0;
    /** @type {SpanEvent[]} */
    this.events = [];
    this.droppedEvents = 0;
    /** @type {SpanLink[]} */
    this.links = [];
    this.droppedLinks = 0;
    /** @type {{ code: number, message?: string }} */
    this.status = { code: STATUS.UNSET };
    this.hasException = false;
    /** Rate this span was kept with, set when it is handed to the exporter. */
    this.rate = 1;
  }

  spanContext() {
    return this._ctx;
  }

  /** @param {string} key @param {unknown} value */
  setAttribute(key, value) {
    if (this.endMs !== undefined || typeof key !== 'string' || !key) return this;
    const v = attrValue(key, value);
    if (v === undefined) return this;
    if (!(key in this.attributes)) {
      if (this._attrCount >= LIMITS.attributes) {
        this.droppedAttributes++;
        return this;
      }
      this._attrCount++;
    }
    this.attributes[key] = v;
    return this;
  }

  /** @param {Record<string, unknown>} attrs */
  setAttributes(attrs) {
    if (attrs && typeof attrs === 'object') for (const k of Object.keys(attrs)) this.setAttribute(k, attrs[k]);
    return this;
  }

  /**
   * @param {string} name
   * @param {unknown} [attributesOrTime]
   * @param {unknown} [time]
   */
  addEvent(name, attributesOrTime, time) {
    if (this.endMs !== undefined) return this;
    if (this.events.length >= LIMITS.events) {
      this.droppedEvents++;
      return this;
    }
    let attrs = attributesOrTime;
    let t = time;
    if (isTimeInput(attributesOrTime)) {
      t = attributesOrTime;
      attrs = undefined;
    }
    const { attributes, dropped } = cleanAttributes(attrs);
    this.events.push({ name: String(name), timeMs: toEpochMs(t) ?? this._record.now(), attributes, dropped });
    return this;
  }

  /** @param {{ context: SpanContextLike, attributes?: Record<string, unknown> }} link */
  addLink(link) {
    if (this.endMs !== undefined || !link || !link.context) return this;
    if (this.links.length >= LIMITS.links) {
      this.droppedLinks++;
      return this;
    }
    const { attributes, dropped } = cleanAttributes(link.attributes);
    this.links.push({ context: link.context, attributes, dropped });
    return this;
  }

  /** @param {Array<{ context: SpanContextLike, attributes?: Record<string, unknown> }>} links */
  addLinks(links) {
    if (Array.isArray(links)) for (const l of links) this.addLink(l);
    return this;
  }

  /** @param {{ code: number, message?: string }} status */
  setStatus(status) {
    if (this.endMs !== undefined || !status) return this;
    const code = status.code;
    if (code !== STATUS.OK && code !== STATUS.ERROR) return this;
    if (this.status.code === STATUS.OK) return this;
    this.status = code === STATUS.ERROR && typeof status.message === 'string' ? { code, message: truncate(status.message, 1024) } : { code };
    return this;
  }

  /** @param {string} name */
  updateName(name) {
    if (this.endMs === undefined && typeof name === 'string') this.name = name;
    return this;
  }

  /** @param {unknown} [endTime] */
  end(endTime) {
    if (this.endMs !== undefined) {
      debug(`span "${this.name}" ended more than once`);
      return;
    }
    let t = toEpochMs(endTime) ?? this._record.now();
    if (t < this.startMs) t = this.startMs;
    this.endMs = t;
    try {
      this._record.onEnd(this);
    } catch (err) {
      debug('span end failed', err);
    }
  }

  isRecording() {
    return this.endMs === undefined;
  }

  /** @param {unknown} exception @param {unknown} [time] */
  recordException(exception, time) {
    if (this.endMs !== undefined) return;
    if (exception !== null && typeof exception === 'object' && !RECORDED_BY.has(exception)) RECORDED_BY.set(exception, this);
    if (this.events.length >= LIMITS.events + 8) {
      this.droppedEvents++;
      return;
    }
    this.events.push(exceptionEvent(exception, toEpochMs(time) ?? this._record.now()));
    this.hasException = true;
  }

  /** Records `err` and marks the span failed (status ERROR with the error message). @param {unknown} err */
  fail(err) {
    if (this.endMs !== undefined) return this;
    this.recordException(err);
    this.setStatus({ code: STATUS.ERROR, message: stack.errorMessage(err) });
    return this;
  }

  get errored() {
    return this.status.code === STATUS.ERROR || this.hasException;
  }

  get ended() {
    return this.endMs !== undefined;
  }

  toJSON() {
    return { name: this.name, traceId: this._ctx.traceId, spanId: this._ctx.spanId, parentSpanId: this.parentSpanId };
  }
}

/**
 * The innermost span that recorded an error, so an error that escapes its span and crashes the
 * process can still be attached to the request it came from.
 * @param {unknown} err
 * @returns {Span | undefined}
 */
function recordedBy(err) {
  return err !== null && typeof err === 'object' ? RECORDED_BY.get(err) : undefined;
}

module.exports = {
  recordedBy,
  Span,
  RemoteSpan,
  LocalSpanContext,
  KIND,
  STATUS,
  LIMITS,
  attrValue,
  cleanAttributes,
  toEpochMs,
  exceptionEvent,
  truncate,
};
