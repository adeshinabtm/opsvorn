// @ts-check
'use strict';

// pino: adds trace_id/span_id/service/env/version to log lines and sends records to Opsvorn.

const path = require('path');
const shimmer = require('../shimmer');
const logs = require('../logs');
const { debug } = require('../log');

const SCOPE_NAME = '@opsvorn/sdk-node/pino';
const DROPPED_BINDINGS = new Set(['pid', 'hostname', 'name']);
const MAX_CACHED_BINDINGS = 1000;

/** @type {import('./util').Integration} */
module.exports = {
  name: 'pino',
  logs: true,
  setup(agent) {
    const scope = { name: SCOPE_NAME };
    /** Parsed child bindings by their serialized form. @type {Map<string, { fields: Record<string, unknown>, name?: string }>} */
    const bindingsCache = new Map();

    /** @param {unknown} chindings serialized bindings (`,"key":value,...`) */
    function parseBindings(chindings) {
      if (typeof chindings !== 'string' || chindings.length < 2) return undefined;
      let b = bindingsCache.get(chindings);
      if (b) return b;
      /** @type {Record<string, unknown>} */
      let fields = {};
      try {
        fields = JSON.parse(`{${chindings.slice(1)}}`);
      } catch {
        // custom serializers can produce non-JSON output
      }
      /** @type {Record<string, unknown>} */
      const kept = {};
      for (const k of Object.keys(fields)) if (!DROPPED_BINDINGS.has(k)) kept[k] = fields[k];
      b = { fields: kept, name: typeof fields.name === 'string' ? fields.name : undefined };
      if (bindingsCache.size >= MAX_CACHED_BINDINGS) bindingsCache.clear();
      bindingsCache.set(chindings, b);
      return b;
    }

    /**
     * The merge object's fields as pino prints them: after `formatters.log`, the serializers and
     * redaction (`redact`). Errors stay errors, so that they become exception.* attributes, unless
     * redaction applies to them.
     * @param {any} logger
     * @param {any} symbols pino's lib/symbols.js
     * @param {unknown} obj
     * @param {string} messageKey
     */
    function printedFields(logger, symbols, obj, messageKey) {
      /** @type {any} */
      let o = obj;
      const formatters = symbols.formattersSym && logger[symbols.formattersSym];
      if (formatters && typeof formatters.log === 'function' && o && typeof o === 'object') o = formatters.log(o);
      /** @type {Record<string, unknown>} */
      const out = {};
      if (!o || typeof o !== 'object') return out;
      const serializers = (symbols.serializersSym && logger[symbols.serializersSym]) || {};
      const stringifiers = (symbols.stringifiersSym && logger[symbols.stringifiersSym]) || {};
      const wildcard = symbols.wildcardFirstSym ? stringifiers[symbols.wildcardFirstSym] : undefined;
      const errorKey = (symbols.errorKeySym && logger[symbols.errorKeySym]) || 'err';
      for (const key in o) {
        if (key === messageKey || !Object.prototype.hasOwnProperty.call(o, key)) continue;
        let value = o[key];
        if (value === undefined) continue;
        const redact = stringifiers[key] || wildcard;
        if (!redact && logs.isError(value)) {
          out[key] = value;
          continue;
        }
        if (typeof serializers[key] === 'function') value = serializers[key](value);
        else if (key === errorKey && typeof serializers.err === 'function') value = serializers.err(value);
        if (redact && value !== undefined && typeof value !== 'function') {
          const text = redact(value);
          if (typeof text !== 'string') continue;
          value = JSON.parse(text);
        }
        out[key] = value;
      }
      return out;
    }

    agent.hooks.add({
      integration: 'pino',
      module: 'pino',
      versions: '>=6',
      files: ['lib/proto.js'],
      patch(exports, info) {
        if (typeof exports !== 'function') return;
        const symbols = require(path.join(info.dir, 'lib', 'symbols.js'));
        const { asJsonSym, chindingsSym, messageKeySym } = symbols;
        if (!asJsonSym) return;
        const prototype = Object.getPrototypeOf(exports());
        shimmer.wrap(prototype, asJsonSym, (asJson) =>
          /** @this {any} */
          function asJsonWithTracing(/** @type {any} */ obj, /** @type {unknown} */ msg, /** @type {number} */ num) {
            const chindings = this[chindingsSym];
            if (agent.logs) {
              try {
                const messageKey = this[messageKeySym] || 'msg';
                const o = obj && typeof obj === 'object' ? obj : {};
                const bindings = parseBindings(chindings);
                /** @type {Record<string, unknown>} */
                const attributes = {};
                if (bindings) logs.addFields(bindings.fields, attributes);
                logs.addFields(printedFields(this, symbols, obj, messageKey), attributes);
                const labels = this.levels && this.levels.labels;
                const text = labels && typeof labels[num] === 'string' ? labels[num].toUpperCase() : undefined;
                agent.logs.emit({
                  severity: logs.severityFromPinoLevel(num),
                  severityText: text,
                  body: msg !== undefined ? msg : o[messageKey],
                  attributes,
                  logger: bindings && bindings.name,
                  scope,
                });
              } catch (err) {
                debug('pino log capture failed', err);
              }
            }
            if (agent.injection) {
              try {
                const fields = agent.injection();
                const source = obj && typeof obj === 'object' ? obj : {};
                /** @type {Record<string, unknown> | undefined} */
                let out;
                for (const k of Object.keys(fields)) {
                  if (source[k] !== undefined) continue;
                  if (typeof chindings === 'string' && chindings.includes(`"${k}":`)) continue;
                  if (!out) out = /** @type {Record<string, unknown>} */ ({ ...source });
                  out[k] = fields[k];
                }
                if (out) {
                  const args = Array.prototype.slice.call(arguments);
                  args[0] = out;
                  return Reflect.apply(asJson, this, args);
                }
              } catch (err) {
                debug('pino log injection failed', err);
              }
            }
            return Reflect.apply(asJson, this, arguments);
          },
        );
      },
    });
  },
};
