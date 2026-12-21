// @ts-check
'use strict';

// mysql2: a CLIENT span per query() and execute() (callback, promise and pool APIs).

const EventEmitter = require('events');
const ctxm = require('../context');
const { KIND } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

/** @type {util.Integration} */
module.exports = {
  name: 'mysql2',
  setup(agent) {
    const tracer = agent.tracer('mysql2');

    /**
     * @param {Function} orig
     * @param {any} conn
     * @param {IArguments} rawArgs
     */
    function traced(orig, conn, rawArgs) {
      const parent = ctxm.active();
      const args = Array.prototype.slice.call(rawArgs);
      const [sql, values, cb] = args;
      if (sql === null || sql === undefined || ctxm.isSuppressed(parent)) return Reflect.apply(orig, conn, rawArgs);
      /** @type {any} */
      let span;
      let settled = false;
      try {
        const text = typeof sql === 'string' ? sql : sql && typeof sql.sql === 'string' ? sql.sql : undefined;
        const op = util.sqlOperation(text);
        const config = conn.config || {};
        const db = config.database;
        /** @type {Record<string, unknown>} */
        const attributes = { 'db.system': 'mysql' };
        const stmt = util.statement(text);
        if (stmt !== undefined) attributes['db.statement'] = stmt;
        if (op) attributes['db.operation'] = op;
        if (typeof db === 'string' && db) attributes['db.name'] = db;
        if (typeof config.socketPath === 'string' && config.socketPath) attributes['server.address'] = config.socketPath;
        else if (typeof config.host === 'string' && config.host) attributes['server.address'] = config.host;
        if (typeof config.port === 'number') attributes['server.port'] = config.port;
        span = tracer.startSpan(util.dbSpanName(op, db, 'mysql'), { kind: KIND.CLIENT, attributes }, parent);
        if (typeof cb === 'function') {
          args[2] = util.endingCallback(cb, span, parent);
          settled = true;
        } else if (typeof values === 'function') {
          args[1] = util.endingCallback(values, span, parent);
          settled = true;
        } else if (sql && typeof sql === 'object' && typeof sql.onResult === 'function') {
          // A command built by the pool, carrying the caller's callback.
          sql.onResult = util.endingCallback(sql.onResult, span, parent);
          settled = true;
        }
      } catch (err) {
        debug('mysql2 instrumentation failed', err);
        if (span) span.end();
        return Reflect.apply(orig, conn, rawArgs);
      }
      /** @type {any} */
      let cmd;
      try {
        cmd = ctxm.run(ctxm.setSpan(parent, span), () => Reflect.apply(orig, conn, args));
      } catch (err) {
        span.fail(err);
        span.end();
        throw err;
      }
      if (!settled) {
        if (cmd && typeof cmd.once === 'function') {
          cmd.once('end', () => span.end());
          cmd.once(EventEmitter.errorMonitor, (/** @type {unknown} */ err) => {
            span.fail(err);
            span.end();
          });
        } else {
          span.end();
        }
      }
      return cmd;
    }

    /** @param {any} Connection */
    function patchConnection(Connection) {
      const proto = Connection && Connection.prototype;
      for (const name of ['query', 'execute']) {
        shimmer.wrap(proto, name, (orig) =>
          /** @this {any} */
          function queryWithTracing() {
            return traced(orig, this, arguments);
          },
        );
      }
    }

    /** @param {any} Pool */
    function patchPool(Pool) {
      shimmer.wrap(Pool && Pool.prototype, 'getConnection', (getConnection) =>
        /** @this {any} */
        function getConnectionInContext(/** @type {unknown} */ cb) {
          if (typeof cb !== 'function') return Reflect.apply(getConnection, this, arguments);
          return getConnection.call(this, ctxm.bind(cb));
        },
      );
    }

    // mysql2 3.x keeps the implementation in lib/base/*; older versions in lib/connection.js and
    // lib/pool.js. Both are hooked; wrapping is skipped where the inherited method is wrapped.
    agent.hooks.add({
      integration: 'mysql2',
      module: 'mysql2',
      versions: '>=2',
      files: ['lib/base/connection.js', 'lib/connection.js'],
      patch: patchConnection,
    });
    agent.hooks.add({
      integration: 'mysql2',
      module: 'mysql2',
      versions: '>=2',
      files: ['lib/base/pool.js', 'lib/pool.js'],
      patch: patchPool,
    });
  },
};
