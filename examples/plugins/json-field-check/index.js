'use strict';
// JSON field check: a monitor type that fetches a URL and asserts on one field of the JSON body.
const { definePlugin } = require('@opsvorn/plugin-sdk');

/** Reads a dot path ("checks.0.state", "items.length") from a parsed JSON value. */
function readPath(value, path) {
  let cur = value;
  for (const part of String(path).split('.').map((p) => p.trim()).filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined;
    if (part === 'length' && (Array.isArray(cur) || typeof cur === 'string')) cur = cur.length;
    else if (typeof cur === 'object') cur = Object.prototype.hasOwnProperty.call(cur, part) ? cur[part] : undefined;
    else return undefined;
  }
  return cur;
}

function parseHeaders(text) {
  const headers = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return headers;
}

const show = (v) => (typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v));

function compare(actual, operator, expected) {
  const exp = expected === undefined || expected === null ? '' : String(expected);
  const text = actual !== null && typeof actual === 'object' ? JSON.stringify(actual) : String(actual);
  switch (operator) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'not-equals':
      return text !== exp;
    case 'contains':
      return text.includes(exp);
    case 'matches':
      return new RegExp(exp).test(text);
    case 'greater-than':
      return Number(actual) > Number(exp);
    case 'less-than':
      return Number(actual) < Number(exp);
    default:
      return text === exp;
  }
}

const WORDS = {
  equals: 'to equal',
  'not-equals': 'not to equal',
  contains: 'to contain',
  matches: 'to match',
  'greater-than': 'to be greater than',
  'less-than': 'to be less than',
};

module.exports = definePlugin({
  checks: {
    'json-field': {
      async check(config, ctx) {
        const res = await ctx.http.fetch(config.url, { method: config.method, headers: { accept: 'application/json', ...parseHeaders(config.headers) } });
        if (!res.ok) return { status: 'down', message: `HTTP ${res.status} ${res.statusText}`.trim(), latencyMs: res.durationMs, metrics: { 'HTTP status': res.status } };
        let body;
        try {
          body = await res.json();
        } catch {
          return { status: 'down', message: 'The response is not JSON', latencyMs: res.durationMs, metrics: { 'HTTP status': res.status } };
        }
        const actual = readPath(body, config.path);
        const ok = compare(actual, config.operator, config.expected);
        if (config.writeMetric && typeof actual === 'number') {
          await ctx.metrics.write('json_field.value', actual, { url: new URL(config.url).host, path: config.path }).catch((err) => ctx.log.warn(`Could not write the metric: ${err.message}`));
        }
        const message = ok
          ? `${config.path} is ${show(actual)}`
          : actual === undefined
            ? `${config.path} is missing from the response`
            : config.operator === 'exists'
              ? `${config.path} is null`
              : `Expected ${config.path} ${WORDS[config.operator] || 'to equal'} ${show(config.expected)}, got ${show(actual)}`;
        return { status: ok ? 'up' : 'down', message, latencyMs: res.durationMs, metrics: { Field: config.path, Value: actual === undefined ? 'missing' : actual, 'HTTP status': res.status } };
      },
    },
  },
});
