// @ts-check
'use strict';

// winston 3: adds trace_id/span_id/service/env/version to log entries and sends them to Opsvorn.

const nodeUtil = require('util');
const shimmer = require('../shimmer');
const logs = require('../logs');
const { debug } = require('../log');

const SCOPE_NAME = '@opsvorn/sdk-node/winston';
const LEVEL = Symbol.for('level');
const SPLAT = Symbol.for('splat');
const TOKENS = /%[scdjifoO%]/g;
const ESCAPED = /%%/g;
const SKIPPED_FIELDS = new Set(['level', 'message', 'splat']);

/**
 * The message as format.splat() would print it, and any trailing metadata objects it would merge.
 * @param {any} info
 * @returns {{ message: unknown, metas: object[] }}
 */
function messageAndMeta(info) {
  const message = info.message;
  /** @type {object[]} */
  const metas = [];
  const splat = info[SPLAT];
  if (typeof message !== 'string' || !Array.isArray(splat) || splat.length === 0) return { message, metas };
  const tokens = message.match(TOKENS);
  if (!tokens) return { message, metas };
  const expected = tokens.length - (message.match(ESCAPED) || []).length;
  for (const extra of splat.slice(Math.max(expected, 0))) if (extra && typeof extra === 'object') metas.push(extra);
  return { message: nodeUtil.format(message, ...splat.slice(0, Math.max(expected, 0))), metas };
}

/**
 * Attributes of a winston info object.
 * @param {any} info
 * @param {object[]} metas
 */
function attributesOf(info, metas) {
  /** @type {Record<string, unknown>} */
  const attributes = {};
  if (logs.isError(info)) Object.assign(attributes, logs.exceptionAttributes(info));
  /** @type {Record<string, unknown>} */
  const fields = {};
  for (const k of Object.keys(info)) {
    if (SKIPPED_FIELDS.has(k)) continue;
    // `logger.error('msg', err)` copies err.stack onto the entry.
    if (k === 'stack' && typeof info.stack === 'string') {
      if (attributes['exception.stacktrace'] === undefined) attributes['exception.stacktrace'] = info.stack;
      continue;
    }
    fields[k] = info[k];
  }
  for (const meta of metas) Object.assign(fields, meta);
  return logs.addFields(fields, attributes);
}

/**
 * @param {any} logger
 * @param {string} level
 */
function isEnabled(logger, level) {
  if (typeof logger.isLevelEnabled === 'function') return logger.isLevelEnabled(level);
  const levels = logger.levels || {};
  const max = levels[logger.level];
  return typeof max !== 'number' || typeof levels[level] !== 'number' || levels[level] <= max;
}

/** @type {import('./util').Integration} */
module.exports = {
  name: 'winston',
  logs: true,
  setup(agent) {
    const scope = { name: SCOPE_NAME };
    agent.hooks.add({
      integration: 'winston',
      module: 'winston',
      versions: '>=3',
      files: ['lib/winston/logger.js'],
      patch(Logger) {
        // Every entry passes through write() synchronously with the logging call (child loggers
        // forward to their parent's write), so the active span is the caller's.
        shimmer.wrap(Logger && Logger.prototype, 'write', (write) =>
          /** @this {any} */
          function writeWithTracing(/** @type {any} */ info) {
            if (!info || typeof info !== 'object' || this.silent) return Reflect.apply(write, this, arguments);
            if (agent.logs) {
              try {
                const level = info[LEVEL] ?? info.level;
                if (typeof level === 'string' && isEnabled(this, level)) {
                  const { message, metas } = messageAndMeta(info);
                  agent.logs.emit({
                    severity: logs.severityOf(level),
                    severityText: level.toUpperCase(),
                    body: message,
                    attributes: attributesOf(info, metas),
                    scope,
                  });
                }
              } catch (err) {
                debug('winston log capture failed', err);
              }
            }
            if (agent.injection) {
              try {
                const fields = agent.injection();
                for (const k of Object.keys(fields)) if (info[k] === undefined) info[k] = fields[k];
              } catch (err) {
                debug('winston log injection failed', err);
              }
            }
            return Reflect.apply(write, this, arguments);
          },
        );
      },
    });
  },
  messageAndMeta,
};
