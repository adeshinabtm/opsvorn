// @ts-check
'use strict';

// Helpers shared by the integrations: the per-request server span, routes, framework errors, code
// origin, callback and promise wrapping.

const ctxm = require('../context');
const stack = require('../stack');
const { debug } = require('../log');

/**
 * @typedef {object} Agent
 * @property {import('../config').Config} config
 * @property {(integration: string) => import('../tracer').Tracer} tracer tracer scoped to `@opsvorn/sdk-node/<integration>`
 * @property {import('../tracer').TracerProvider} provider
 * @property {import('../propagation').Propagator} propagator
 * @property {import('../logs').Logs | undefined} logs set when log capture is on
 * @property {((span?: unknown) => Record<string, string>) | undefined} injection set when log injection is on
 * @property {import('../hook').ModuleHooks} hooks
 */

/**
 * @typedef {object} Integration
 * @property {string} name name used by OPSVORN_INSTRUMENTATIONS
 * @property {boolean} [logs] a log integration: set up only when log capture or injection is on
 * @property {(agent: Agent) => void} setup
 */

/** The server span of an incoming request (on the IncomingMessage). */
const SPAN = Symbol('opsvorn.span');
/** Error a framework handled for the request (recorded if the response is a 5xx). */
const ERROR = Symbol('opsvorn.error');
/** Route template of the request. */
const ROUTE = Symbol('opsvorn.route');
/** HTTP method name used in span names. */
const METHOD = Symbol('opsvorn.method');

/** @param {any} req @returns {import('../span').Span | undefined} */
function serverSpan(req) {
  return req ? req[SPAN] : undefined;
}

/**
 * Names the request's server span after its route template (`GET /users/:id`) and sets `http.route`.
 * @param {any} req
 * @param {unknown} route
 */
function setRoute(req, route) {
  const span = req && req[SPAN];
  if (!span || typeof route !== 'string' || !route) return;
  const r = route.length > 512 ? route.slice(0, 512) : route;
  req[ROUTE] = r;
  span.setAttribute('http.route', r);
  span.updateName(`${req[METHOD] || 'HTTP'} ${r}`);
}

/** @param {any} req @returns {string | undefined} */
function routeOf(req) {
  return req ? req[ROUTE] : undefined;
}

/**
 * Remembers the error a framework handled for the request; the server span records it when the
 * response status is 5xx.
 * @param {any} req
 * @param {unknown} err
 */
function setError(req, err) {
  if (req && req[SPAN] && err !== undefined && err !== null) req[ERROR] = err;
}

/**
 * Code origin of a route: the in-app call that registered it (captured once at registration).
 * @param {Function} [handler] the route handler (its name is used as `code.function` when it has one)
 * @returns {Record<string, string | number> | undefined}
 */
function captureOrigin(handler) {
  try {
    const f = stack.callerInApp();
    if (!f) return undefined;
    let name = handler && typeof handler.name === 'string' ? handler.name : '';
    if (name.startsWith('bound ')) name = name.slice(6);
    /** @type {Record<string, string | number>} */
    const out = { 'code.file.path': f.file, 'code.line.number': f.line };
    if (name && name !== 'anonymous') out['code.function'] = name;
    const rel = stack.relativePath(f.file);
    if (rel) out['opsvorn.code.path'] = rel;
    return out;
  } catch (err) {
    debug('code origin capture failed', err);
    return undefined;
  }
}

/** @param {any} req @param {Record<string, string | number> | undefined} origin */
function setOrigin(req, origin) {
  const span = req && req[SPAN];
  if (span && origin) span.setAttributes(origin);
}

/**
 * Ends `span` when the promise settles (recording a rejection) and returns a promise that settles
 * the same way. The returned promise rejects exactly when the original does, so unhandled
 * rejections are reported as before.
 * @template T
 * @param {PromiseLike<T>} promise
 * @param {import('../span').Span} span
 * @returns {PromiseLike<T>}
 */
function endOnSettle(promise, span) {
  return promise.then(
    (value) => {
      span.end();
      return value;
    },
    (err) => {
      span.fail(err);
      span.end();
      throw err;
    },
  );
}

/** @param {unknown} v @returns {v is PromiseLike<unknown>} */
function isThenable(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof (/** @type {any} */ (v).then) === 'function';
}

/**
 * Wraps a node-style callback: ends the span (recording an error argument) and runs the callback in
 * `ctx` (the caller's context).
 * @param {Function} cb
 * @param {import('../span').Span} span
 * @param {import('../context').Ctx} ctx
 */
function endingCallback(cb, span, ctx) {
  const wrapped = /** @this {unknown} */ function (/** @type {any[]} */ ...args) {
    const err = args[0];
    if (err) span.fail(err);
    span.end();
    return ctxm.run(ctx, () => cb.apply(this, args));
  };
  Object.defineProperty(wrapped, 'length', { value: cb.length, configurable: true });
  return wrapped;
}

const SQL_OPERATION = /^\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*([a-zA-Z]+)/;

/** First keyword of a SQL statement, upper-cased (SELECT, INSERT, ...). @param {unknown} sql */
function sqlOperation(sql) {
  if (typeof sql !== 'string') return undefined;
  const m = SQL_OPERATION.exec(sql);
  return m ? m[1].toUpperCase() : undefined;
}

const MAX_STATEMENT = 16 * 1024;
let captureStatements = true;

/** Whether SQL text is recorded as `db.statement` (the `capture_sql` remote configuration toggle). @param {boolean} on */
function setCaptureStatements(on) {
  captureStatements = on;
}

/** @param {unknown} s */
function statement(s) {
  if (!captureStatements || typeof s !== 'string') return undefined;
  return s.length > MAX_STATEMENT ? s.slice(0, MAX_STATEMENT) : s;
}

/**
 * Database span name: `OPERATION db` (`SELECT shop`), the operation or the system.
 * @param {string | undefined} op
 * @param {unknown} db
 * @param {string} system
 */
function dbSpanName(op, db, system) {
  if (op && typeof db === 'string' && db) return `${op} ${db}`;
  return op || system;
}

/**
 * Last function in a list of handlers (express/koa route handlers).
 * @param {unknown[]} list
 * @returns {Function | undefined}
 */
function lastFunction(list) {
  for (let i = list.length - 1; i >= 0; i--) {
    const v = list[i];
    if (typeof v === 'function') return v;
    if (Array.isArray(v)) {
      const f = lastFunction(v);
      if (f) return f;
    }
  }
  return undefined;
}

module.exports = {
  SPAN,
  ERROR,
  ROUTE,
  METHOD,
  serverSpan,
  setRoute,
  routeOf,
  setError,
  captureOrigin,
  setOrigin,
  endOnSettle,
  isThenable,
  endingCallback,
  sqlOperation,
  statement,
  setCaptureStatements,
  dbSpanName,
  lastFunction,
};
