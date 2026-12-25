// @ts-check
'use strict';

// OpenTelemetry API bridge: registers the SDK as the global tracer provider, context manager and
// propagator of @opentelemetry/api, so spans created with the OpenTelemetry API (by the app or by
// libraries that ship OpenTelemetry instrumentation) join Opsvorn traces. If another OpenTelemetry
// SDK registered first, it keeps those globals.

const path = require('path');
const { createRequire } = require('module');
const ctxm = require('../context');
const { debug } = require('../log');

/** A ContextManager for the OpenTelemetry API backed by the SDK's AsyncLocalStorage. */
const contextManager = {
  active() {
    return ctxm.active();
  },
  /**
   * @param {import('../context').Ctx} context
   * @param {(...args: any[]) => any} fn
   * @param {unknown} [thisArg]
   * @param {...unknown} args
   */
  with(context, fn, thisArg, ...args) {
    return ctxm.run(context, fn, thisArg, ...args);
  },
  /**
   * Binds functions; other targets (EventEmitters) are returned as they are.
   * @template T
   * @param {import('../context').Ctx} context
   * @param {T} target
   * @returns {T}
   */
  bind(context, target) {
    if (typeof target !== 'function') return target;
    return /** @type {T} */ (/** @type {unknown} */ (ctxm.bind(/** @type {any} */ (target), context)));
  },
  enable() {
    return contextManager;
  },
  disable() {
    return contextManager;
  },
};

/** @type {import('./util').Integration & { contextManager: typeof contextManager }} */
module.exports = {
  name: 'otel',
  contextManager,
  setup(agent) {
    let done = false;

    /** @param {any} api */
    function register(api) {
      if (done || !api || !api.trace || !api.context || !api.propagation) return;
      done = true;
      try {
        const results = {
          trace: api.trace.setGlobalTracerProvider(agent.provider),
          context: api.context.setGlobalContextManager(contextManager),
          propagation: api.propagation.setGlobalPropagator(agent.propagator),
        };
        debug('registered with @opentelemetry/api', api.VERSION || '', results);
      } catch (err) {
        debug('@opentelemetry/api registration failed', err);
      }
    }

    agent.hooks.add({
      integration: 'otel',
      module: '@opentelemetry/api',
      versions: '>=1 <2',
      files: ['dist/index.cjs', 'build/src/index.js'],
      patch(api) {
        register(api);
      },
    });

    // ES module importers get the API's ESM build, which shares the same globals: register now
    // through the application's copy, looked up from the main script, the app root and the cwd.
    const main = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
    const bases = [main, path.join(agent.config.appRoot, 'package.json'), path.join(process.cwd(), 'package.json')];
    for (const base of bases) {
      if (done) break;
      if (!base) continue;
      try {
        register(createRequire(base)('@opentelemetry/api'));
      } catch {
        // not installed there
      }
    }
  },
};
