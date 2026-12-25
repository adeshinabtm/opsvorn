// @ts-check
'use strict';

// ioredis: a CLIENT span per command.

const ctxm = require('../context');
const { KIND } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

/** Span of a command (null: not traced). Commands can pass through sendCommand more than once. */
const SPAN = Symbol('opsvorn.redis.span');

/** Commands ioredis sends while connecting. */
const HANDSHAKE = new Set(['info', 'select', 'auth', 'client', 'hello', 'readonly', 'cluster', 'ping']);
/** Commands whose arguments are all redacted. */
const SECRET = new Set(['AUTH', 'HELLO', 'MIGRATE']);

const MAX_STATEMENT = 1000;

/**
 * `COMMAND key ? ?`: the command and its first argument (usually the key), other arguments
 * replaced with `?` so values are not recorded.
 * @param {string} name upper-case command
 * @param {unknown[]} args
 */
function redisStatement(name, args) {
  if (!Array.isArray(args) || args.length === 0) return name;
  const parts = [name];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (i === 0 && !SECRET.has(name) && (typeof a === 'string' || typeof a === 'number')) parts.push(String(a));
    else parts.push('?');
  }
  const s = parts.join(' ');
  return s.length > MAX_STATEMENT ? `${s.slice(0, MAX_STATEMENT - 1)}\u2026` : s;
}

/**
 * @param {string} name
 * @param {unknown[]} args
 * @param {{ host?: unknown, port?: unknown, path?: unknown, db?: unknown }} target
 */
function redisAttributes(name, args, target) {
  /** @type {Record<string, unknown>} */
  const attributes = { 'db.system': 'redis', 'db.operation': name, 'db.statement': redisStatement(name, args) };
  if (typeof target.host === 'string' && target.host) attributes['server.address'] = target.host;
  else if (typeof target.path === 'string' && target.path) attributes['server.address'] = target.path;
  if (typeof target.port === 'number') attributes['server.port'] = target.port;
  else if (typeof target.port === 'string' && /^\d+$/.test(target.port)) attributes['server.port'] = Number(target.port);
  if (typeof target.db === 'number') attributes['db.redis.database_index'] = target.db;
  return attributes;
}

/** @type {util.Integration & { redisStatement: typeof redisStatement, redisAttributes: typeof redisAttributes }} */
module.exports = {
  name: 'ioredis',
  setup(agent) {
    const tracer = agent.tracer('ioredis');

    /** @param {any} RedisProto */
    function patch(RedisProto) {
      shimmer.wrap(RedisProto, 'sendCommand', (sendCommand) =>
        /** @this {any} */
        function sendCommandWithTracing(/** @type {any} */ command) {
          if (!command || typeof command !== 'object' || command[SPAN] !== undefined) return Reflect.apply(sendCommand, this, arguments);
          const parent = ctxm.active();
          const lower = typeof command.name === 'string' ? command.name.toLowerCase() : '';
          if (!lower || ctxm.isSuppressed(parent) || (this.status !== 'ready' && HANDSHAKE.has(lower) && !ctxm.getSpan(parent))) {
            command[SPAN] = null;
            return Reflect.apply(sendCommand, this, arguments);
          }
          try {
            const name = lower.toUpperCase();
            const options = this.options || {};
            const span = tracer.startSpan(name, { kind: KIND.CLIENT, attributes: redisAttributes(name, command.args, options) }, parent);
            command[SPAN] = span;
            const resolve = command.resolve;
            const reject = command.reject;
            if (typeof resolve === 'function' && typeof reject === 'function') {
              command.resolve = function (/** @type {unknown} */ value) {
                span.end();
                return resolve.call(this, value);
              };
              command.reject = function (/** @type {unknown} */ err) {
                span.fail(err);
                span.end();
                return reject.call(this, err);
              };
            } else {
              span.end();
            }
          } catch (err) {
            debug('ioredis instrumentation failed', err);
          }
          return Reflect.apply(sendCommand, this, arguments);
        },
      );
    }

    agent.hooks.add({
      integration: 'ioredis',
      module: 'ioredis',
      versions: '>=5',
      files: ['built/Redis.js'],
      patch(exports) {
        patch(exports && exports.default && exports.default.prototype);
      },
    });
    agent.hooks.add({
      integration: 'ioredis',
      module: 'ioredis',
      versions: '>=4 <5',
      files: ['built/redis/index.js'],
      patch(exports) {
        const Redis = exports && exports.default ? exports.default : exports;
        patch(Redis && Redis.prototype);
      },
    });
  },
  redisStatement,
  redisAttributes,
};
