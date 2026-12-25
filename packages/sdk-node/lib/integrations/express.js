// @ts-check
'use strict';

// Express 4 and 5 (and the standalone `router` package): names server spans after the matched
// route template (`GET /api/users/:id`, mount paths included), records the code origin of the
// route, keeps the error a handler passed on for 5xx responses and optionally adds a span per
// middleware.

const ctxm = require('../context');
const { KIND } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

/** Mount path of a layer added with use(path, ...). */
const PATH = Symbol('opsvorn.express.path');
/** Mount paths the request is currently in. */
const STACK = Symbol('opsvorn.express.stack');
/** Code origin of a route's handlers, by method. */
const ORIGINS = Symbol('opsvorn.express.origins');

const HTTP_METHODS = require('http').METHODS.map((m) => m.toLowerCase());

/** @param {unknown} p @returns {string} */
function pathString(p) {
  if (typeof p === 'string') return p;
  if (p instanceof RegExp) return String(p);
  if (Array.isArray(p)) return p.map(pathString).join(',');
  return '';
}

/**
 * Mount path of a use() call: the first argument unless it is a handler (or an array starting
 * with one). '/' is no mount path.
 * @param {IArguments | unknown[]} args
 * @returns {string | undefined}
 */
function mountPath(args) {
  const first = args[0];
  if (typeof first === 'function') return undefined;
  let arg = first;
  while (Array.isArray(arg) && arg.length !== 0) arg = arg[0];
  if (typeof arg === 'function') return undefined;
  const p = pathString(first);
  return p && p !== '/' ? p : undefined;
}

/** @param {string[] | undefined} stack @param {unknown} routePath */
function joinRoute(stack, routePath) {
  const rp = pathString(routePath);
  const prefix = stack && stack.length ? stack.join('') : '';
  let route = (prefix + rp).replace(/\/{2,}/g, '/');
  if (prefix && rp === '/' && route.length > 1 && route.endsWith('/')) route = route.slice(0, -1);
  return route || '/';
}

/** @param {unknown} err */
function isControlSignal(err) {
  return err === 'route' || err === 'router';
}

/**
 * @param {util.Agent} agent
 */
function makePatches(agent) {
  const tracer = agent.tracer('express');
  const middlewareSpans = agent.config.middlewareSpans;

  /** @param {any} RouterProto object with use() and handle() (express 4's router proto, router's Router.prototype) */
  function patchRouter(RouterProto) {
    shimmer.wrap(RouterProto, 'use', (use) =>
      /** @this {any} */
      function useWithMountPath() {
        const stack = this && Array.isArray(this.stack) ? this.stack : undefined;
        const before = stack ? stack.length : 0;
        const ret = Reflect.apply(use, this, arguments);
        try {
          const path = mountPath(arguments);
          if (stack && path !== undefined) for (let i = before; i < stack.length; i++) if (stack[i]) stack[i][PATH] = path;
        } catch (err) {
          debug('express mount path capture failed', err);
        }
        return ret;
      },
    );
    shimmer.wrap(RouterProto, 'handle', (handle) =>
      /** @this {any} */
      function handleWithErrors(/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ callback) {
        if (!req || !req[util.SPAN] || typeof callback !== 'function') return Reflect.apply(handle, this, arguments);
        /** @this {any} */
        const done = function (/** @type {unknown} */ err) {
          if (err && !isControlSignal(err)) util.setError(req, err);
          return Reflect.apply(callback, this, arguments);
        };
        return handle.call(this, req, res, done);
      },
    );
  }

  /** @param {any} LayerProto */
  function patchLayer(LayerProto) {
    for (const name of ['handleRequest', 'handle_request']) {
      shimmer.wrap(LayerProto, name, (orig) =>
        /** @this {any} */
        function handleRequest(/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) {
          const path = this[PATH];
          if ((path === undefined && !middlewareSpans) || this.route || !req || !req[util.SPAN] || typeof next !== 'function') {
            return Reflect.apply(orig, this, arguments);
          }
          let nextFn = next;
          if (path !== undefined) {
            const stack = req[STACK] || (req[STACK] = []);
            const depth = stack.length;
            stack.push(path);
            const inner = nextFn;
            /** @this {any} */
            nextFn = function () {
              stack.length = depth;
              return Reflect.apply(inner, this, arguments);
            };
          }
          if (!middlewareSpans || typeof this.handle !== 'function' || this.handle.length > 3) {
            return orig.call(this, req, res, nextFn);
          }
          return middlewareSpan(this, orig, req, res, nextFn);
        },
      );
    }
    for (const name of ['handleError', 'handle_error']) {
      shimmer.wrap(LayerProto, name, (orig) =>
        /** @this {any} */
        function handleError(/** @type {unknown} */ error, /** @type {any} */ req) {
          if (error && !isControlSignal(error)) util.setError(req, error);
          return Reflect.apply(orig, this, arguments);
        },
      );
    }
  }

  /**
   * Runs a middleware or route handler in its own span (OPSVORN_MIDDLEWARE_SPANS). The span ends
   * when the handler passes control on or the response finishes; the next handler runs in the
   * request's context so middleware spans are siblings.
   * @param {any} layer
   * @param {Function} orig
   * @param {any} req
   * @param {any} res
   * @param {Function} next
   */
  function middlewareSpan(layer, orig, req, res, next) {
    const ctx = ctxm.active();
    const fnName = layer.handle.name || layer.name || '<anonymous>';
    const name = layer.method !== undefined ? `request handler - ${util.routeOf(req) || fnName}` : `middleware - ${fnName}`;
    const span = tracer.startSpan(name, { kind: KIND.INTERNAL, attributes: { 'express.type': layer.method !== undefined ? 'request_handler' : 'middleware', 'express.name': fnName } }, ctx);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      span.end();
    };
    if (typeof res.once === 'function') res.once('finish', end);
    /** @this {any} */
    const wrappedNext = function (/** @type {unknown} */ err) {
      if (err && !isControlSignal(err)) span.fail(err);
      end();
      return ctxm.run(ctx, () => Reflect.apply(next, this, arguments));
    };
    return ctxm.run(ctxm.setSpan(ctx, span), () => orig.call(layer, req, res, wrappedNext));
  }

  /** @param {any} RouteProto */
  function patchRoute(RouteProto) {
    shimmer.wrap(RouteProto, 'dispatch', (dispatch) =>
      /** @this {any} */
      function dispatchWithRoute(/** @type {any} */ req) {
        try {
          if (req && req[util.SPAN]) {
            util.setRoute(req, joinRoute(req[STACK], this.path));
            const origins = this[ORIGINS];
            if (origins) {
              const m = typeof req.method === 'string' ? req.method.toLowerCase() : '';
              util.setOrigin(req, origins[m] || (m === 'head' ? origins.get : undefined) || origins._all);
            }
          }
        } catch (err) {
          debug('express route capture failed', err);
        }
        return Reflect.apply(dispatch, this, arguments);
      },
    );
    for (const method of [...HTTP_METHODS, 'all']) {
      shimmer.wrap(RouteProto, method, (orig) =>
        /** @this {any} */
        function routeMethod() {
          try {
            if (this && typeof this === 'object') {
              const origins = this[ORIGINS] || (this[ORIGINS] = {});
              const key = method === 'all' ? '_all' : method;
              if (!origins[key]) {
                const origin = util.captureOrigin(util.lastFunction(Array.prototype.slice.call(arguments)));
                if (origin) origins[key] = origin;
              }
            }
          } catch (err) {
            debug('express code origin capture failed', err);
          }
          return Reflect.apply(orig, this, arguments);
        },
      );
    }
  }

  return { patchRouter, patchLayer, patchRoute };
}

/** @type {util.Integration} */
module.exports = {
  name: 'express',
  setup(agent) {
    const p = makePatches(agent);
    // Express 4 ships its router; Express 5 uses the `router` package.
    agent.hooks.add({
      integration: 'express',
      module: 'express',
      versions: '>=4 <5',
      files: ['lib/router/index.js', 'lib/router/layer.js', 'lib/router/route.js'],
      patch(exports, info) {
        if (info.file === 'lib/router/index.js') p.patchRouter(exports);
        else if (info.file === 'lib/router/layer.js') p.patchLayer(exports && exports.prototype);
        else p.patchRoute(exports && exports.prototype);
      },
    });
    agent.hooks.add({
      integration: 'express',
      module: 'router',
      versions: '>=1',
      files: ['index.js', 'lib/layer.js', 'lib/route.js'],
      patch(exports, info) {
        if (info.file === 'index.js') p.patchRouter(exports && exports.prototype);
        else if (info.file === 'lib/layer.js') p.patchLayer(exports && exports.prototype);
        else p.patchRoute(exports && exports.prototype);
      },
    });
  },
  joinRoute,
  mountPath,
};
