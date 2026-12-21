// @ts-check
'use strict';

// Fastify 4 and 5: names server spans after the route (`GET /users/:id`, prefixes included),
// records the route's code origin and keeps the error behind a 5xx response.

const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

const MAX_ORIGINS = 5000;

/** @type {util.Integration} */
module.exports = {
  name: 'fastify',
  setup(agent) {
    /** Code origin by `METHOD url`. @type {Map<string, Record<string, string | number>>} */
    const origins = new Map();

    /** @param {any} routeOptions */
    function onRoute(routeOptions) {
      try {
        if (!routeOptions || typeof routeOptions.url !== 'string' || origins.size >= MAX_ORIGINS) return;
        const origin = util.captureOrigin(typeof routeOptions.handler === 'function' ? routeOptions.handler : undefined);
        if (!origin) return;
        const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
        for (const m of methods) {
          const key = `${String(m).toUpperCase()} ${routeOptions.url}`;
          if (!origins.has(key)) origins.set(key, origin);
        }
      } catch (err) {
        debug('fastify code origin capture failed', err);
      }
    }

    /** @this {any} @param {any} request @param {any} reply @param {Function} done */
    function onRequest(request, reply, done) {
      try {
        const raw = request && request.raw;
        if (raw && raw[util.SPAN]) {
          const opts = request.routeOptions;
          const url = opts ? opts.url : request.routerPath;
          if (typeof url === 'string' && url) {
            util.setRoute(raw, url);
            const method = typeof raw.method === 'string' ? raw.method.toUpperCase() : 'GET';
            util.setOrigin(raw, origins.get(`${method} ${url}`) || (method === 'HEAD' ? origins.get(`GET ${url}`) : undefined));
          }
        }
      } catch (err) {
        debug('fastify route capture failed', err);
      }
      done();
    }

    /** @this {any} @param {any} request @param {any} reply @param {unknown} error @param {Function} done */
    function onError(request, reply, error, done) {
      if (request) util.setError(request.raw, error);
      done();
    }

    agent.hooks.add({
      integration: 'fastify',
      module: 'fastify',
      versions: '>=4',
      files: ['fastify.js'],
      patch(exports) {
        if (typeof exports !== 'function') return undefined;
        const wrapped = shimmer.wrapFunction(exports, (factory) =>
          /** @this {any} */
          function fastifyWithTracing() {
            const app = Reflect.apply(factory, this, arguments);
            try {
              if (app && typeof app.addHook === 'function') {
                app.addHook('onRoute', onRoute);
                app.addHook('onRequest', onRequest);
                app.addHook('onError', onError);
              }
            } catch (err) {
              debug('fastify instrumentation failed', err);
            }
            return app;
          },
        );
        if (wrapped !== exports) {
          /** @type {any} */ (wrapped).fastify = wrapped;
          /** @type {any} */ (wrapped).default = wrapped;
        }
        return wrapped;
      },
    });
  },
};
