// @ts-check
'use strict';

// Trace context propagation: W3C trace context, Datadog and B3 (single and multi header).
// Extraction tries W3C first, then Datadog, then B3; injection writes every configured style.

const ids = require('./ids');
const ctxm = require('./context');
const { TraceState } = require('./tracestate');
const { RemoteSpan } = require('./span');

/**
 * @typedef {{ get(carrier: any, key: string): unknown, keys?(carrier: any): string[] }} Getter
 * @typedef {{ set(carrier: any, key: string, value: string): void }} Setter
 */

/** @type {Getter} */
const defaultGetter = {
  get(carrier, key) {
    if (!carrier || typeof carrier !== 'object') return undefined;
    if (typeof carrier.get === 'function' && typeof carrier.has === 'function') {
      const v = carrier.get(key);
      return v === null ? undefined : v;
    }
    if (key in carrier) return carrier[key];
    for (const k of Object.keys(carrier)) if (k.toLowerCase() === key) return carrier[k];
    return undefined;
  },
  keys(carrier) {
    return carrier && typeof carrier === 'object' ? Object.keys(carrier) : [];
  },
};

/** @type {Setter} */
const defaultSetter = {
  set(carrier, key, value) {
    if (carrier && typeof carrier === 'object') carrier[key] = value;
  },
};

/** @param {unknown} v @returns {string | undefined} */
function str(v) {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.length ? str(v[0]) : undefined;
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return String(v);
}

/** @param {Getter} getter @param {any} carrier @param {string} key */
function header(getter, carrier, key) {
  try {
    return str(getter.get(carrier, key));
  } catch {
    return undefined;
  }
}

/** tracestate may legally arrive as several headers; join them. @param {Getter} getter @param {any} carrier */
function tracestateHeader(getter, carrier) {
  let raw;
  try {
    raw = getter.get(carrier, 'tracestate');
  } catch {
    return undefined;
  }
  if (Array.isArray(raw)) return raw.map((x) => str(x) ?? '').join(',');
  return str(raw);
}

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * @param {string | undefined} raw
 * @returns {{ traceId: string, spanId: string, flags: number } | undefined}
 */
function parseTraceparent(raw) {
  if (!raw) return undefined;
  const m = TRACEPARENT.exec(raw.trim().toLowerCase());
  if (!m) return undefined;
  const version = m[1];
  if (version === 'ff') return undefined;
  if (version === '00' && m[5] !== undefined) return undefined;
  if (!ids.isValidTraceId(m[2]) || !ids.isValidSpanId(m[3])) return undefined;
  return { traceId: m[2], spanId: m[3], flags: parseInt(m[4], 16) };
}

/** Only Datadog's propagated `_dd.p.*` tags travel. @param {string | undefined} raw */
function ddPropagationTags(raw) {
  /** @type {Map<string, string>} */
  const out = new Map();
  if (!raw || raw.length > 512) return out;
  for (const part of raw.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k.startsWith('_dd.p.') && v) out.set(k, v);
  }
  return out;
}

/** @param {Getter} getter @param {any} carrier */
function extractDatadog(getter, carrier) {
  const low = header(getter, carrier, 'x-datadog-trace-id');
  const parent = header(getter, carrier, 'x-datadog-parent-id');
  if (!low || !parent) return undefined;
  const lowHex = ids.decimalToHex(low.trim(), 16);
  const spanId = ids.decimalToHex(parent.trim(), 16);
  if (!lowHex || !spanId) return undefined;
  const tags = ddPropagationTags(header(getter, carrier, 'x-datadog-tags'));
  const tid = tags.get('_dd.p.tid');
  const high = tid && /^[0-9a-f]{16}$/.test(tid) ? tid : '0'.repeat(16);
  tags.delete('_dd.p.tid');
  const priorityRaw = header(getter, carrier, 'x-datadog-sampling-priority');
  const priority = priorityRaw !== undefined && /^-?\d+$/.test(priorityRaw.trim()) ? Number(priorityRaw.trim()) : undefined;
  const origin = header(getter, carrier, 'x-datadog-origin');
  return {
    traceId: high + lowHex,
    spanId,
    sampled: priority === undefined ? undefined : priority > 0,
    ddTags: [...tags].map(([k, v]) => `${k}=${v}`).join(',') || undefined,
    ddOrigin: origin && /^[\x21-\x7e]{1,64}$/.test(origin) ? origin : undefined,
  };
}

/** @param {string | undefined} v @returns {boolean | undefined} */
function b3Sampled(v) {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'd') return true;
  if (s === '0' || s === 'false') return false;
  return undefined;
}

/** @param {string} id */
function b3TraceId(id) {
  const s = id.trim().toLowerCase();
  if (/^[0-9a-f]{16}$/.test(s)) return '0'.repeat(16) + s;
  return /^[0-9a-f]{32}$/.test(s) ? s : undefined;
}

/** @param {Getter} getter @param {any} carrier */
function extractB3(getter, carrier) {
  const single = header(getter, carrier, 'b3');
  if (single) {
    const parts = single.trim().split('-');
    if (parts.length >= 2) {
      const traceId = b3TraceId(parts[0]);
      const spanId = parts[1].toLowerCase();
      if (traceId && ids.isValidTraceId(traceId) && ids.isValidSpanId(spanId)) return { traceId, spanId, sampled: b3Sampled(parts[2]) };
    }
  }
  const t = header(getter, carrier, 'x-b3-traceid');
  const s = header(getter, carrier, 'x-b3-spanid');
  if (t && s) {
    const traceId = b3TraceId(t);
    const spanId = s.trim().toLowerCase();
    if (traceId && ids.isValidTraceId(traceId) && ids.isValidSpanId(spanId)) {
      const flags = header(getter, carrier, 'x-b3-flags');
      const sampled = flags !== undefined && flags.trim() === '1' ? true : b3Sampled(header(getter, carrier, 'x-b3-sampled'));
      return { traceId, spanId, sampled };
    }
  }
  return undefined;
}

/**
 * Extracts a remote span context. The hidden `_opsvorn` field carries the sampling information the
 * tracer needs (undefined `sampled` = the upstream made no decision).
 * @param {any} carrier
 * @param {Getter} [getter]
 * @returns {import('./span').SpanContextLike | undefined}
 */
function extractContext(carrier, getter = defaultGetter) {
  if (!carrier) return undefined;
  const w3c = parseTraceparent(header(getter, carrier, 'traceparent'));
  const dd = extractDatadog(getter, carrier);
  if (w3c) {
    const traceState = TraceState.parse(tracestateHeader(getter, carrier));
    const sameTrace = dd && dd.traceId.slice(16) === w3c.traceId.slice(16);
    return remote(w3c.traceId, w3c.spanId, w3c.flags, traceState, {
      sampled: (w3c.flags & 1) === 1,
      random: (w3c.flags & 2) === 2,
      ddTags: sameTrace ? dd.ddTags : undefined,
      ddOrigin: sameTrace ? dd.ddOrigin : undefined,
    });
  }
  if (dd) return remote(dd.traceId, dd.spanId, dd.sampled ? 1 : 0, undefined, { sampled: dd.sampled, ddTags: dd.ddTags, ddOrigin: dd.ddOrigin });
  const b3 = extractB3(getter, carrier);
  if (b3) return remote(b3.traceId, b3.spanId, b3.sampled ? 1 : 0, undefined, { sampled: b3.sampled });
  return undefined;
}

/**
 * @param {string} traceId
 * @param {string} spanId
 * @param {number} flags
 * @param {TraceState | undefined} traceState
 * @param {import('./tracer').ParentInfo} info
 */
function remote(traceId, spanId, flags, traceState, info) {
  /** @type {import('./span').SpanContextLike} */
  const sc = { traceId, spanId, traceFlags: flags, isRemote: true };
  if (traceState) sc.traceState = traceState;
  Object.defineProperty(sc, '_opsvorn', { value: info, enumerable: false });
  return sc;
}

/** @param {any} sc */
function ddInfo(sc) {
  const rec = sc._record;
  const info = rec ? rec.info : sc._opsvorn;
  return info && typeof info === 'object' ? { tags: info.ddTags, origin: info.ddOrigin } : { tags: undefined, origin: undefined };
}

/**
 * Writes the span context into the carrier in every configured style.
 * @param {any} sc
 * @param {any} carrier
 * @param {string[]} styles
 * @param {Setter} [setter]
 */
function injectContext(sc, carrier, styles, setter = defaultSetter) {
  if (!sc || !ids.isValidTraceId(sc.traceId) || !ids.isValidSpanId(sc.spanId)) return;
  const flags = Number(sc.traceFlags) & 0xff;
  const sampled = (flags & 1) === 1;
  for (const style of styles) {
    switch (style) {
      case 'tracecontext': {
        setter.set(carrier, 'traceparent', `00-${sc.traceId}-${sc.spanId}-${flags.toString(16).padStart(2, '0')}`);
        const ts = sc.traceState && typeof sc.traceState.serialize === 'function' ? sc.traceState.serialize() : '';
        if (ts) setter.set(carrier, 'tracestate', ts);
        break;
      }
      case 'datadog': {
        const low = ids.hexToDecimal(sc.traceId.slice(16));
        if (low === '0') break;
        setter.set(carrier, 'x-datadog-trace-id', low);
        setter.set(carrier, 'x-datadog-parent-id', ids.hexToDecimal(sc.spanId));
        setter.set(carrier, 'x-datadog-sampling-priority', sampled ? '1' : '0');
        const dd = ddInfo(sc);
        const tags = [];
        const high = sc.traceId.slice(0, 16);
        if (high !== '0000000000000000') tags.push(`_dd.p.tid=${high}`);
        if (dd.tags) tags.push(dd.tags);
        if (tags.length) setter.set(carrier, 'x-datadog-tags', tags.join(','));
        if (dd.origin) setter.set(carrier, 'x-datadog-origin', dd.origin);
        break;
      }
      case 'b3':
        setter.set(carrier, 'b3', `${sc.traceId}-${sc.spanId}-${sampled ? '1' : '0'}`);
        break;
      case 'b3multi':
        setter.set(carrier, 'x-b3-traceid', sc.traceId);
        setter.set(carrier, 'x-b3-spanid', sc.spanId);
        setter.set(carrier, 'x-b3-sampled', sampled ? '1' : '0');
        break;
      default:
        break;
    }
  }
}

/** @param {string[]} styles */
function fieldsFor(styles) {
  /** @type {string[]} */
  const out = [];
  for (const s of styles) {
    if (s === 'tracecontext') out.push('traceparent', 'tracestate');
    else if (s === 'datadog') out.push('x-datadog-trace-id', 'x-datadog-parent-id', 'x-datadog-sampling-priority', 'x-datadog-tags', 'x-datadog-origin');
    else if (s === 'b3') out.push('b3');
    else if (s === 'b3multi') out.push('x-b3-traceid', 'x-b3-spanid', 'x-b3-sampled');
  }
  return out;
}

/** OpenTelemetry API compatible TextMapPropagator. */
class Propagator {
  /** @param {string[]} styles */
  constructor(styles) {
    this.styles = styles;
  }

  /** @param {any} context @param {any} carrier @param {Setter} [setter] */
  inject(context, carrier, setter) {
    if (!context || ctxm.isSuppressed(context)) return;
    const span = ctxm.getSpan(context);
    if (span && typeof span.spanContext === 'function') injectContext(span.spanContext(), carrier, this.styles, setter || defaultSetter);
  }

  /** @param {any} context @param {any} carrier @param {Getter} [getter] */
  extract(context, carrier, getter) {
    const sc = extractContext(carrier, getter || defaultGetter);
    return sc ? ctxm.setSpan(context || ctxm.ROOT, new RemoteSpan(sc)) : context;
  }

  fields() {
    return fieldsFor(this.styles);
  }
}

module.exports = { extractContext, injectContext, Propagator, defaultGetter, defaultSetter, fieldsFor, parseTraceparent };
