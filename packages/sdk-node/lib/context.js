// @ts-check
'use strict';

// Async context propagation on AsyncLocalStorage. The context object is compatible with the
// OpenTelemetry API's Context interface (getValue/setValue/deleteValue) and uses the same
// well-known keys, so the OTel bridge can share it.

const { AsyncLocalStorage } = require('async_hooks');

/**
 * @typedef {object} Ctx
 * @property {(key: symbol) => unknown} getValue
 * @property {(key: symbol, value: unknown) => Ctx} setValue
 * @property {(key: symbol) => Ctx} deleteValue
 */

const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN');
const SUPPRESS_KEY = Symbol.for('OpenTelemetry SDK Context Key SUPPRESS_TRACING');

class Context {
  /** @param {Map<symbol, unknown>} [map] */
  constructor(map) {
    /** @type {Map<symbol, unknown>} */
    this._map = map ?? new Map();
  }

  /** @param {symbol} key */
  getValue(key) {
    return this._map.get(key);
  }

  /** @param {symbol} key @param {unknown} value @returns {Ctx} */
  setValue(key, value) {
    const map = new Map(this._map);
    map.set(key, value);
    return new Context(map);
  }

  /** @param {symbol} key @returns {Ctx} */
  deleteValue(key) {
    if (!this._map.has(key)) return this;
    const map = new Map(this._map);
    map.delete(key);
    return new Context(map);
  }
}

/** @type {Ctx} */
const ROOT = new Context();

/** @type {AsyncLocalStorage<Ctx>} */
const storage = new AsyncLocalStorage();

/** @returns {Ctx} */
function active() {
  return storage.getStore() ?? ROOT;
}

/**
 * Runs fn with ctx as the active context.
 * @template {(...args: any[]) => any} F
 * @param {Ctx} ctx
 * @param {F} fn
 * @param {unknown} [thisArg]
 * @param {...any} args
 * @returns {ReturnType<F>}
 */
function run(ctx, fn, thisArg, ...args) {
  if (thisArg === undefined) return storage.run(ctx, fn, ...args);
  return storage.run(ctx, () => fn.apply(thisArg, args));
}

/**
 * Binds fn to ctx (default: the active context).
 * @template {Function} F
 * @param {F} fn
 * @param {Ctx} [ctx]
 * @returns {F}
 */
function bind(fn, ctx = active()) {
  if (typeof fn !== 'function') return fn;
  const bound = /** @this {unknown} */ function (/** @type {any[]} */ ...args) {
    return storage.run(ctx, () => fn.apply(this, args));
  };
  Object.defineProperty(bound, 'length', { value: fn.length, configurable: true });
  return /** @type {F} */ (/** @type {unknown} */ (bound));
}

/** @param {Ctx} ctx @returns {any} */
function getSpan(ctx) {
  return ctx.getValue(SPAN_KEY);
}

/** @param {Ctx} ctx @param {unknown} span */
function setSpan(ctx, span) {
  return ctx.setValue(SPAN_KEY, span);
}

/** @param {Ctx} [ctx] */
function isSuppressed(ctx = active()) {
  return ctx.getValue(SUPPRESS_KEY) === true;
}

/** @param {Ctx} [ctx] */
function suppressed(ctx = active()) {
  return ctx.setValue(SUPPRESS_KEY, true);
}

module.exports = { Context, ROOT, storage, active, run, bind, getSpan, setSpan, isSuppressed, suppressed, SPAN_KEY, SUPPRESS_KEY };
