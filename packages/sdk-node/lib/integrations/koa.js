// @ts-check
'use strict';

// Koa with @koa/router (or koa-router): names server spans after the matched route, records its
// code origin and keeps the error behind a 5xx response.

const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

/** Code origin of a router layer. */
const ORIGIN = Symbol('opsvorn.koa.origin');
/** Backing field of ctx._matchedRoute. */
const MATCHED = Symbol('opsvorn.koa.matched');

/**
 * The router sets ctx._matchedRoute for every layer it runs, middleware included; only route
 * layers (with methods) name the span.
 * @param {any} ctx
 * @param {unknown} path
 */
function onMatched(ctx, path) {
  const req = ctx.req;
  if (!req || !req[util.SPAN] || typeof path !== 'string') return;
  const matched = ctx.matched;
  if (!Array.isArray(matched)) return;
  const method = typeof ctx.method === 'string' ? ctx.method.toUpperCase() : '';
  let layer;
  for (let i = matched.length - 1; i >= 0; i--) {
    const l = matched[i];
    if (!l || l.path !== path || !Array.isArray(l.methods) || l.methods.length === 0) continue;
    if (l.methods.includes(method)) {
      layer = l;
      break;
    }
    if (!layer) layer = l;
  }
  if (!layer) return;
  util.setRoute(req, path);
  util.setOrigin(req, layer[ORIGIN]);
}

/** @type {util.Integration} */
module.exports = {
  name: 'koa',
  setup(agent) {
    agent.hooks.add({
      integration: 'koa',
      module: 'koa',
      versions: '>=2',
      files: ['lib/context.js'],
      patch(proto) {
        if (!proto || typeof proto !== 'object') return;
        if (!Object.getOwnPropertyDescriptor(proto, '_matchedRoute')) {
          Object.defineProperty(proto, '_matchedRoute', {
            configurable: true,
            enumerable: false,
            get() {
              return this[MATCHED];
            },
            set(v) {
              this[MATCHED] = v;
              try {
                onMatched(this, v);
              } catch (err) {
                debug('koa route capture failed', err);
              }
            },
          });
        }
        shimmer.wrap(proto, 'onerror', (onerror) =>
          /** @this {any} */
          function onerrorWithTracing(/** @type {unknown} */ err) {
            if (err && this) util.setError(this.req, err);
            return Reflect.apply(onerror, this, arguments);
          },
        );
      },
    });

    /** @param {any} Router */
    const patchRouter = (Router) => {
      const proto = Router && Router.prototype;
      shimmer.wrap(proto, 'register', (register) =>
        /** @this {any} */
        function registerWithOrigin(/** @type {unknown} */ path, /** @type {unknown} */ methods, /** @type {unknown} */ middleware) {
          const ret = Reflect.apply(register, this, arguments);
          try {
            if (ret && ret !== this && typeof ret === 'object' && typeof ret.path === 'string' && Array.isArray(methods) && methods.length > 0) {
              const handlers = Array.isArray(middleware) ? middleware : [middleware];
              const origin = util.captureOrigin(util.lastFunction(handlers));
              if (origin) ret[ORIGIN] = origin;
            }
          } catch (err) {
            debug('koa code origin capture failed', err);
          }
          return ret;
        },
      );
    };
    for (const module of ['@koa/router', 'koa-router']) {
      agent.hooks.add({
        integration: 'koa',
        module,
        versions: '>=8',
        files: ['lib/router.js'],
        patch: patchRouter,
      });
    }
  },
};
