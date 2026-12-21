// @ts-check
'use strict';

// node-redis 4 (@redis/client 1.x): a CLIENT span per command.

const ctxm = require('../context');
const { KIND } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { redisAttributes } = require('./ioredis');
const { debug } = require('../log');

/**
 * Own methods of the client prototype, which includes the generated command methods (`set`, `SET`, ...).
 * They call an executor captured before the hook ran, so every method is wrapped rather than just the executors.
 * @param {any} proto
 * @returns {string[]}
 */
function clientMethods(proto) {
  return Object.getOwnPropertyNames(proto).filter((name) => {
    if (name === 'constructor') return false;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    return !!desc && typeof desc.value === 'function';
  });
}

/**
 * Server and database of a client from its options (`url` or `socket.host`/`socket.port`).
 * @param {any} client
 * @returns {{ host?: string, port?: number, path?: string, db?: number }}
 */
function targetOf(client) {
  /** @type {{ host?: string, port?: number, path?: string, db?: number }} */
  const out = {};
  let options;
  try {
    options = client && client.options;
  } catch {
    return out;
  }
  if (!options || typeof options !== 'object') return out;
  const socket = options.socket || {};
  if (typeof socket.path === 'string') out.path = socket.path;
  if (typeof socket.host === 'string') out.host = socket.host;
  if (typeof socket.port === 'number') out.port = socket.port;
  if (typeof options.url === 'string') {
    try {
      const u = new URL(options.url);
      if (!out.host && u.hostname) out.host = u.hostname.replace(/^\[|\]$/g, '');
      if (out.port === undefined && u.port) out.port = Number(u.port);
      const db = u.pathname.replace(/^\//, '');
      if (options.database === undefined && /^\d+$/.test(db)) out.db = Number(db);
    } catch {
      // invalid URL
    }
  }
  if (!out.host && !out.path) out.host = 'localhost';
  if (out.port === undefined && !out.path) out.port = 6379;
  if (typeof options.database === 'number') out.db = options.database;
  return out;
}

/** @type {util.Integration} */
module.exports = {
  name: 'redis',
  setup(agent) {
    const tracer = agent.tracer('redis');
    /** The client whose method is queueing commands right now. @type {any} */
    let current;

    agent.hooks.add({
      integration: 'redis',
      module: '@redis/client',
      versions: '>=1 <2',
      files: ['dist/lib/client/index.js'],
      patch(exports) {
        const proto = exports && exports.default && exports.default.prototype;
        if (!proto) return;
        // Commands queue synchronously inside these calls, so `current` tells addCommand which client (and server) it serves.
        for (const name of clientMethods(proto)) {
          shimmer.wrap(proto, name, (orig) =>
            /** @this {any} */
            function withClient() {
              const prev = current;
              current = this;
              try {
                return Reflect.apply(orig, this, arguments);
              } finally {
                current = prev;
              }
            },
          );
        }
      },
    });

    agent.hooks.add({
      integration: 'redis',
      module: '@redis/client',
      versions: '>=1 <2',
      files: ['dist/lib/client/commands-queue.js'],
      patch(exports) {
        const proto = exports && exports.default && exports.default.prototype;
        shimmer.wrap(proto, 'addCommand', (addCommand) =>
          /** @this {any} */
          function addCommandWithTracing(/** @type {any} */ args, /** @type {any} */ options) {
            const parent = ctxm.active();
            // asap commands are the connection handshake (AUTH, SELECT, CLIENT SETINFO).
            if (!Array.isArray(args) || args.length === 0 || (options && options.asap) || ctxm.isSuppressed(parent)) {
              return Reflect.apply(addCommand, this, arguments);
            }
            /** @type {any} */
            let span;
            try {
              const name = String(args[0]).toUpperCase();
              if (name === 'PING' && !ctxm.getSpan(parent)) return Reflect.apply(addCommand, this, arguments);
              span = tracer.startSpan(name, { kind: KIND.CLIENT, attributes: redisAttributes(name, args.slice(1), targetOf(current)) }, parent);
            } catch (err) {
              debug('redis instrumentation failed', err);
              return Reflect.apply(addCommand, this, arguments);
            }
            /** @type {any} */
            let result;
            try {
              result = Reflect.apply(addCommand, this, arguments);
            } catch (err) {
              span.fail(err);
              span.end();
              throw err;
            }
            if (util.isThenable(result)) return util.endOnSettle(result, span);
            span.end();
            return result;
          },
        );
      },
    });
  },
  targetOf,
};
