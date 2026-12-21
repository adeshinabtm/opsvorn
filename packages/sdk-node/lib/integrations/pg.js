// @ts-check
'use strict';

// node-postgres (pg): a CLIENT span per query.

const EventEmitter = require('events');
const ctxm = require('../context');
const { KIND } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

/** @type {util.Integration} */
module.exports = {
  name: 'pg',
  setup(agent) {
    const tracer = agent.tracer('pg');

    /** @param {any} Client */
    function patchClient(Client) {
      shimmer.wrap(Client && Client.prototype, 'query', (query) =>
        /** @this {any} */
        function queryWithTracing(/** @type {any} */ config, /** @type {any} */ values, /** @type {any} */ callback) {
          const parent = ctxm.active();
          if (config === null || config === undefined || (typeof config !== 'string' && typeof config !== 'object') || ctxm.isSuppressed(parent)) {
            return Reflect.apply(query, this, arguments);
          }
          /** @type {any} */
          let span;
          const args = Array.prototype.slice.call(arguments);
          let settled = false;
          try {
            const text = typeof config === 'string' ? config : config.text;
            const op = util.sqlOperation(text);
            const db = this.database;
            /** @type {Record<string, unknown>} */
            const attributes = { 'db.system': 'postgresql' };
            const stmt = util.statement(text);
            if (stmt !== undefined) attributes['db.statement'] = stmt;
            if (op) attributes['db.operation'] = op;
            if (typeof db === 'string' && db) attributes['db.name'] = db;
            if (typeof this.host === 'string' && this.host) attributes['server.address'] = this.host;
            if (typeof this.port === 'number') attributes['server.port'] = this.port;
            span = tracer.startSpan(util.dbSpanName(op, db, 'postgresql'), { kind: KIND.CLIENT, attributes }, parent);

            if (typeof config === 'object' && typeof config.submit === 'function') {
              // A Query (or pg-cursor/pg-query-stream) object; its callback, if any, wins.
              if (typeof config.callback === 'function') {
                config.callback = util.endingCallback(config.callback, span, parent);
                settled = true;
              } else if (typeof values === 'function') {
                args[1] = util.endingCallback(values, span, parent);
                settled = true;
              } else if (typeof callback === 'function') {
                args[2] = util.endingCallback(callback, span, parent);
                settled = true;
              } else if (typeof config.once === 'function') {
                const s = span;
                const end = () => s.end();
                config.once('end', end);
                config.once(EventEmitter.errorMonitor, (/** @type {unknown} */ err) => {
                  s.fail(err);
                  s.end();
                });
                settled = true;
              }
            } else if (typeof values === 'function') {
              args[1] = util.endingCallback(values, span, parent);
              settled = true;
            } else if (typeof callback === 'function') {
              args[2] = util.endingCallback(callback, span, parent);
              settled = true;
            } else if (typeof config === 'object' && typeof config.callback === 'function') {
              args[0] = { ...config, callback: util.endingCallback(config.callback, span, parent) };
              settled = true;
            }
          } catch (err) {
            debug('pg instrumentation failed', err);
            if (span) span.end();
            return Reflect.apply(query, this, arguments);
          }
          /** @type {any} */
          let result;
          try {
            result = ctxm.run(ctxm.setSpan(parent, span), () => Reflect.apply(query, this, args));
          } catch (err) {
            span.fail(err);
            span.end();
            throw err;
          }
          if (!settled) {
            if (util.isThenable(result)) return util.endOnSettle(result, span);
            span.end();
          }
          return result;
        },
      );
    }

    agent.hooks.add({
      integration: 'pg',
      module: 'pg',
      versions: '>=8',
      files: ['lib/client.js'],
      patch: patchClient,
    });

    // Pooled clients are handed to callbacks from whichever context released them; the callback
    // runs in the context that asked for the client instead.
    agent.hooks.add({
      integration: 'pg',
      module: 'pg-pool',
      versions: '>=2',
      files: ['index.js'],
      patch(Pool) {
        shimmer.wrap(Pool && Pool.prototype, 'connect', (connect) =>
          /** @this {any} */
          function connectInContext(/** @type {unknown} */ cb) {
            if (typeof cb !== 'function') return Reflect.apply(connect, this, arguments);
            return connect.call(this, ctxm.bind(cb));
          },
        );
      },
    });
  },
};
