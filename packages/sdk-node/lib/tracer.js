// @ts-check
'use strict';

// Span creation and the local trace buffer. Every span belongs to a TraceRecord (one per local
// root: the first span of a trace in this process). Finished spans wait in the record until the
// local root ends, then the whole local trace is kept or dropped at once:
//   - errored local traces (status ERROR or an exception event anywhere) are always kept, with
//     opsvorn.sample_rate = 1, so error counts stay exact;
//   - otherwise the head decision applies: inherited from the parent when it carries one (W3C
//     sampled flag + `ot=th`, Datadog priority, B3), else consistent probability sampling on the
//     trace id with OPSVORN_SAMPLE_RATE or the remote per-operation rules; kept spans carry the
//     probability so Opsvorn weights them by 1 / rate.
// The decision is made lazily (first outgoing propagation or local root end) so per-operation
// rules see the final root name (for example "GET /users/:id" once the router matched).

const { performance } = require('perf_hooks');
const ids = require('./ids');
const ctxm = require('./context');
const { Span, RemoteSpan, toEpochMs } = require('./span');
const { TraceState, parseOt, serializeOt } = require('./tracestate');
const sampling = require('./sampler');
const { debug } = require('./log');

const MAX_TRACE_SPANS = 1000;
const MAX_BUFFERED = 4096;
const STALE_MS = 5 * 60 * 1000;

/**
 * @typedef {object} ParentInfo
 * @property {boolean} [sampled] upstream decision; undefined when the parent carried none
 * @property {number} [rate] upstream probability when known (from `ot=th`)
 * @property {boolean} [random] the trace id is random (W3C level 2 flag, or generated here)
 * @property {TraceState} [traceState]
 * @property {string} [ddTags] Datadog `_dd.p.*` propagation tags (x-datadog-tags)
 * @property {string} [ddOrigin]
 */

/**
 * @typedef {object} SpanOptions
 * @property {number} [kind]
 * @property {Record<string, unknown>} [attributes]
 * @property {Array<{ context: any, attributes?: Record<string, unknown> }>} [links]
 * @property {unknown} [startTime]
 * @property {boolean} [root]
 * @property {unknown} [parent] a Span, SpanContext or Context; null starts a new trace
 */

/**
 * Sampling information carried by a span context. Contexts extracted by Opsvorn's propagator have a
 * hidden `_opsvorn` field; others (OpenTelemetry API users) only have flags and tracestate.
 * @param {any} sc
 * @returns {ParentInfo}
 */
function parentInfo(sc) {
  const extra = sc._opsvorn;
  /** @type {ParentInfo} */
  const info = extra && typeof extra === 'object' ? { ...extra } : { sampled: (Number(sc.traceFlags) & 1) === 1 };
  if (info.random === undefined) info.random = (Number(sc.traceFlags) & 2) === 2;
  const ts = sc.traceState;
  if (ts && typeof ts.get === 'function') {
    info.traceState = ts instanceof TraceState ? ts : TraceState.parse(typeof ts.serialize === 'function' ? ts.serialize() : '');
    if (info.sampled && info.rate === undefined) {
      const rate = sampling.rateFromTh(parseOt(info.traceState.get('ot')).th);
      if (rate !== undefined && rate > 0) info.rate = rate;
    }
  }
  return info;
}

/** Wall clock minus the monotonic clock; re-anchored only when the wall clock moved by more than 2 ms. */
let clockOffset = 0;

/** Offset for a new local trace. Shared so spans of different local traces in this process line up below 1 ms. */
function currentClockOffset() {
  const wall = Date.now();
  const mono = performance.timeOrigin + performance.now();
  if (Math.abs(wall - (mono + clockOffset)) > 2) clockOffset = wall - mono;
  return clockOffset;
}

class TraceRecord {
  /**
   * @param {TracerCore} core
   * @param {string} traceId
   * @param {ParentInfo} info
   */
  constructor(core, traceId, info) {
    this.core = core;
    this.traceId = traceId;
    this.info = info;
    /** Spans of one local trace use one offset, so their durations and order are monotonic. */
    this.clockOffset = currentClockOffset();
    this.createdAt = Date.now();
    /** @type {Span[]} */
    this.spans = [];
    /** @type {Span | undefined} */
    this.root = undefined;
    this.resolved = false;
    this.errored = false;
    /** Rate the local trace was exported with at resolution (0 = dropped). */
    this.keptRate = 0;
    /** @type {{ keep: boolean, rate: number, th: string | undefined } | undefined} */
    this.decision = undefined;
    /** @type {TraceState | undefined} */
    this._ts = undefined;
  }

  now() {
    return performance.timeOrigin + performance.now() + this.clockOffset;
  }

  get inherited() {
    return this.info.sampled !== undefined;
  }

  decide() {
    if (this.decision) return this.decision;
    const info = this.info;
    if (info.sampled !== undefined) {
      this.decision = info.sampled ? { keep: true, rate: info.rate ?? 1, th: undefined } : { keep: false, rate: 0, th: undefined };
    } else {
      const p = this.core.sampler.rateFor(this.root ? this.root.name : '');
      const t = sampling.thresholdFor(p);
      const keep = sampling.keepTrace(this.traceId, t);
      this.decision = { keep, rate: sampling.rateOfThreshold(t), th: sampling.thHex(t) };
      debug(`sampling ${this.traceId}: p=${p} ${keep ? 'keep' : 'drop'} (root "${this.root ? this.root.name : ''}")`);
    }
    return this.decision;
  }

  flags() {
    return (this.decide().keep ? 1 : 0) | (this.info.random ? 2 : 0);
  }

  /** Outgoing tracestate: the parent's, with `ot=th` set when this process made the decision. */
  traceState() {
    if (this._ts) return this._ts;
    const d = this.decide();
    let ts = this.info.traceState ?? new TraceState();
    if (!this.inherited) {
      const ot = parseOt(ts.get('ot'));
      if (d.keep) ot.th = d.th;
      else delete ot.th;
      const v = serializeOt(ot);
      ts = v ? ts.set('ot', v) : ts.unset('ot');
    }
    this._ts = ts;
    return ts;
  }

  /** @param {Span} span */
  onEnd(span) {
    this.core.onEnd(this, span);
  }
}

/** A span returned when tracing is suppressed or disabled. */
const NOOP_SPAN = new RemoteSpan({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0, isRemote: false });

/** @param {unknown} x @returns {any} */
function spanOf(x) {
  if (!x || typeof x !== 'object') return undefined;
  const o = /** @type {any} */ (x);
  if (typeof o.getValue === 'function') return ctxm.getSpan(o);
  if (typeof o.spanContext === 'function') return o;
  if (typeof o.traceId === 'string' && typeof o.spanId === 'string') return new RemoteSpan(o);
  return undefined;
}

class TracerCore {
  /**
   * @param {import('./sampler').Sampler} sampler
   * @param {{ addSpans(spans: Span[]): void }} sink
   */
  constructor(sampler, sink) {
    this.sampler = sampler;
    this.sink = sink;
    /** @type {Set<TraceRecord>} */
    this.pending = new Set();
    this.buffered = 0;
    this.sampledOut = 0;
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
  }

  /**
   * @param {string} name
   * @param {SpanOptions} [options]
   * @param {any} [context] parent context, default the active one
   * @param {import('./span').Scope} [scope]
   * @returns {Span}
   */
  startSpan(name, options, context, scope = DEFAULT_SCOPE) {
    const opts = options || {};
    /** @type {any} */
    let parent;
    if (!opts.root) parent = opts.parent !== undefined ? spanOf(opts.parent) : ctxm.getSpan(context || ctxm.active());
    /** @type {TraceRecord | undefined} */
    let record;
    /** @type {string | undefined} */
    let parentSpanId;
    /** @type {Span | undefined} */
    let localParent;
    if (parent instanceof Span && parent._record.core === this) {
      record = parent._record;
      parentSpanId = parent.spanContext().spanId;
      localParent = parent;
    } else if (parent && typeof parent.spanContext === 'function') {
      const sc = parent.spanContext();
      if (sc && ids.isValidTraceId(sc.traceId) && ids.isValidSpanId(sc.spanId)) {
        record = new TraceRecord(this, sc.traceId, parentInfo(sc));
        parentSpanId = sc.spanId;
      }
    }
    if (!record) record = new TraceRecord(this, ids.traceId(), { random: true });
    const start = toEpochMs(opts.startTime) ?? record.now();
    const kind = typeof opts.kind === 'number' && opts.kind >= 0 && opts.kind <= 4 ? opts.kind : 0;
    const span = new Span(record, String(name), kind, ids.spanId(), parentSpanId, localParent, scope, start);
    if (opts.attributes) span.setAttributes(opts.attributes);
    if (opts.links) span.addLinks(opts.links);
    if (!record.root) {
      record.root = span;
      this.pending.add(record);
    }
    return span;
  }

  /** @param {TraceRecord} record @param {Span} span */
  onEnd(record, span) {
    if (record.resolved) {
      const rate = span.errored ? 1 : record.keptRate;
      if (rate > 0) this.emit([span], rate);
      else this.sampledOut++;
      return;
    }
    if (span.errored) record.errored = true;
    record.spans.push(span);
    this.buffered++;
    if (span === record.root || record.spans.length >= MAX_TRACE_SPANS) this.resolve(record);
    else if (this.buffered > MAX_BUFFERED) this.shed();
  }

  /** @param {TraceRecord} record */
  resolve(record) {
    if (record.resolved) return;
    record.resolved = true;
    this.pending.delete(record);
    this.buffered -= record.spans.length;
    const spans = record.spans;
    record.spans = [];
    const d = record.decide();
    record.keptRate = record.errored ? 1 : d.keep ? d.rate : 0;
    if (record.keptRate > 0) this.emit(spans, record.keptRate);
    else this.sampledOut += spans.length;
  }

  /** @param {Span[]} spans @param {number} rate */
  emit(spans, rate) {
    if (!spans.length) return;
    for (const s of spans) s.rate = rate;
    try {
      this.sink.addSpans(spans);
    } catch (err) {
      debug('span export failed', err);
    }
  }

  shed() {
    for (const r of this.pending) {
      if (this.buffered <= MAX_BUFFERED) break;
      debug(`trace buffer full, resolving trace ${r.traceId} early`);
      this.resolve(r);
    }
  }

  sweep() {
    const cutoff = Date.now() - STALE_MS;
    for (const r of this.pending) if (r.createdAt < cutoff) this.resolve(r);
  }

  /** Resolves every pending local trace (shutdown and fatal errors). */
  resolveAll() {
    for (const r of [...this.pending]) this.resolve(r);
  }

  stop() {
    clearInterval(this.sweepTimer);
  }
}

const SDK_VERSION = require('../package.json').version;
const DEFAULT_SCOPE = { name: '@opsvorn/sdk-node', version: SDK_VERSION };

/** OpenTelemetry API compatible tracer bound to an instrumentation scope. */
class Tracer {
  /** @param {TracerCore} core @param {import('./span').Scope} scope */
  constructor(core, scope) {
    this.core = core;
    this.scope = scope;
  }

  /** @param {string} name @param {SpanOptions} [options] @param {any} [context] */
  startSpan(name, options, context) {
    if (ctxm.isSuppressed(context || ctxm.active())) return NOOP_SPAN;
    return this.core.startSpan(name, options, context, this.scope);
  }

  /**
   * startActiveSpan(name, fn) | (name, options, fn) | (name, options, context, fn)
   * @param {string} name
   * @param {...any} args
   */
  startActiveSpan(name, ...args) {
    const fn = args[args.length - 1];
    if (typeof fn !== 'function') return undefined;
    const options = args.length > 1 ? args[0] : undefined;
    const parent = args.length > 2 && args[1] ? args[1] : ctxm.active();
    const span = this.startSpan(name, options, parent);
    return ctxm.run(ctxm.setSpan(parent, span), fn, undefined, span);
  }
}

class TracerProvider {
  /** @param {TracerCore} core */
  constructor(core) {
    this.core = core;
    /** @type {Map<string, Tracer>} */
    this.tracers = new Map();
  }

  /** @param {string} name @param {string} [version] */
  getTracer(name, version) {
    const key = `${name}@${version || ''}`;
    let t = this.tracers.get(key);
    if (!t) {
      t = new Tracer(this.core, { name: String(name || 'unknown'), version: version ? String(version) : undefined });
      this.tracers.set(key, t);
    }
    return t;
  }
}

module.exports = { TracerCore, TraceRecord, Tracer, TracerProvider, NOOP_SPAN, DEFAULT_SCOPE, SDK_VERSION, parentInfo, spanOf, MAX_TRACE_SPANS, MAX_BUFFERED };
