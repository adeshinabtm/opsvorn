// @ts-check
'use strict';

// bunyan: adds trace_id/span_id/service/env/version to log records and sends them to Opsvorn.

const shimmer = require('../shimmer');
const logs = require('../logs');
const { debug } = require('../log');

const SCOPE_NAME = '@opsvorn/sdk-node/bunyan';
const SKIPPED_FIELDS = new Set(['name', 'hostname', 'pid', 'level', 'msg', 'time', 'v', 'src', 'err']);
const LEVEL_TEXT = /** @type {Record<number, string>} */ ({ 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' });

/**
 * Attributes of a bunyan record: its fields, the serialized `err` as exception.* and `src` (with
 * `src: true`) as code.*.
 * @param {any} rec
 */
function attributesOf(rec) {
  /** @type {Record<string, unknown>} */
  const attributes = {};
  /** @type {Record<string, unknown>} */
  const fields = {};
  const err = rec.err;
  if (logs.isError(err)) {
    Object.assign(attributes, logs.exceptionAttributes(err));
  } else if (err && typeof err === 'object' && (typeof err.stack === 'string' || typeof err.message === 'string')) {
    attributes['exception.type'] = typeof err.name === 'string' && err.name ? err.name : 'Error';
    if (typeof err.message === 'string') attributes['exception.message'] = err.message;
    if (typeof err.stack === 'string') attributes['exception.stacktrace'] = err.stack;
  } else if (err !== undefined) {
    fields.err = err;
  }
  const src = rec.src;
  if (src && typeof src === 'object') {
    if (typeof src.file === 'string') attributes['code.filepath'] = src.file;
    if (typeof src.line === 'number') attributes['code.lineno'] = src.line;
    if (typeof src.func === 'string') attributes['code.function'] = src.func;
  }
  for (const k of Object.keys(rec)) if (!SKIPPED_FIELDS.has(k)) fields[k] = rec[k];
  return logs.addFields(fields, attributes);
}

/** @type {import('./util').Integration} */
module.exports = {
  name: 'bunyan',
  logs: true,
  setup(agent) {
    const scope = { name: SCOPE_NAME };
    agent.hooks.add({
      integration: 'bunyan',
      module: 'bunyan',
      versions: '>=1',
      files: ['lib/bunyan.js'],
      patch(Logger) {
        // _emit runs synchronously from log.info() & co. once the level check has passed;
        // noemit only renders a record (dtrace probes).
        shimmer.wrap(Logger && Logger.prototype, '_emit', (emit) =>
          /** @this {any} */
          function emitWithTracing(/** @type {any} */ rec, /** @type {unknown} */ noemit) {
            if (noemit || !rec || typeof rec !== 'object') return Reflect.apply(emit, this, arguments);
            if (agent.logs) {
              try {
                const level = typeof rec.level === 'number' ? rec.level : 30;
                agent.logs.emit({
                  severity: logs.severityFromPinoLevel(level),
                  severityText: LEVEL_TEXT[level],
                  body: rec.msg,
                  attributes: attributesOf(rec),
                  logger: typeof rec.name === 'string' ? rec.name : undefined,
                  timeMs: rec.time instanceof Date ? rec.time.getTime() : undefined,
                  scope,
                });
              } catch (err) {
                debug('bunyan log capture failed', err);
              }
            }
            if (agent.injection) {
              try {
                const fields = agent.injection();
                for (const k of Object.keys(fields)) if (rec[k] === undefined) rec[k] = fields[k];
              } catch (err) {
                debug('bunyan log injection failed', err);
              }
            }
            return Reflect.apply(emit, this, arguments);
          },
        );
      },
    });
  },
};
