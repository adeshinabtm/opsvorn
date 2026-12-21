// @ts-check
'use strict';

// fetch (Node's built-in undici) and the undici package: a CLIENT span per request through
// undici's diagnostics channels, with trace context headers added to the request.

const dc = require('diagnostics_channel');
const ctxm = require('../context');
const { KIND, STATUS } = require('../span');
const { debug } = require('../log');

/**
 * @param {any} request undici Request
 * @param {string} name lower-case header name
 */
function hasHeader(request, name) {
  const h = request.headers;
  if (typeof h === 'string') {
    const lower = h.toLowerCase();
    return lower.startsWith(`${name}:`) || lower.includes(`\r\n${name}:`);
  }
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2) if (String(h[i]).toLowerCase() === name) return true;
  }
  return false;
}

/** @param {unknown} err */
function isAbort(err) {
  const e = /** @type {any} */ (err);
  return !!e && (e.name === 'AbortError' || e.code === 'UND_ERR_ABORTED');
}

/** @type {import('./util').Integration & { channels?: unknown[] }} */
module.exports = {
  name: 'fetch',
  setup(agent) {
    const tracer = agent.tracer('fetch');
    /** @type {WeakMap<object, { span: any, headers: boolean }>} */
    const spans = new WeakMap();

    /** @param {any} message */
    const onCreate = (message) => {
      const request = message && message.request;
      if (!request || typeof request !== 'object') return;
      const ctx = ctxm.active();
      if (ctxm.isSuppressed(ctx)) return;
      try {
        const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
        const origin = String(request.origin || '');
        const rawPath = typeof request.path === 'string' ? request.path : '/';
        const q = rawPath.indexOf('?');
        const path = q >= 0 ? rawPath.slice(0, q) : rawPath;
        /** @type {Record<string, unknown>} */
        const attributes = { 'http.request.method': method };
        try {
          const url = new URL(origin);
          const scheme = url.protocol.replace(/:$/, '');
          attributes['url.scheme'] = scheme;
          attributes['server.address'] = url.hostname.replace(/^\[|\]$/g, '');
          attributes['server.port'] = url.port ? Number(url.port) : scheme === 'https' ? 443 : 80;
          attributes['url.full'] = `${url.origin}${path}`;
        } catch {
          // a non-URL origin (unix socket dispatchers)
        }
        const span = tracer.startSpan(method, { kind: KIND.CLIENT, attributes }, ctx);
        spans.set(request, { span, headers: false });
        if (typeof request.addHeader === 'function') {
          const fields = agent.propagator.fields();
          if (!fields.some((f) => hasHeader(request, f))) {
            agent.propagator.inject(ctxm.setSpan(ctx, span), request, {
              set(/** @type {any} */ carrier, /** @type {string} */ key, /** @type {string} */ value) {
                carrier.addHeader(key, value);
              },
            });
          }
        }
      } catch (err) {
        debug('fetch instrumentation failed', err);
      }
    };

    /** @param {any} message */
    const onHeaders = (message) => {
      const entry = message && message.request ? spans.get(message.request) : undefined;
      if (!entry) return;
      entry.headers = true;
      const code = message.response && message.response.statusCode;
      if (typeof code === 'number') {
        entry.span.setAttribute('http.response.status_code', code);
        if (code >= 400) entry.span.setStatus({ code: STATUS.ERROR });
      }
    };

    /** @param {any} message */
    const onTrailers = (message) => {
      const entry = message && message.request ? spans.get(message.request) : undefined;
      if (!entry) return;
      spans.delete(message.request);
      entry.span.end();
    };

    /** @param {any} message */
    const onError = (message) => {
      const entry = message && message.request ? spans.get(message.request) : undefined;
      if (!entry) return;
      spans.delete(message.request);
      // Once the response arrived, an abort means the body was not read to the end (a caller that
      // only needed the status, or a garbage-collected response), not a failed request.
      if (!(entry.headers && isAbort(message.error))) entry.span.fail(message.error);
      entry.span.end();
    };

    /** @type {Array<[string, (message: any) => void]>} */
    const subs = [
      ['undici:request:create', onCreate],
      ['undici:request:headers', onHeaders],
      ['undici:request:trailers', onTrailers],
      ['undici:request:error', onError],
    ];
    // Channels are held strongly: older Node versions dropped the subscribers of channels that
    // were garbage collected.
    this.channels = subs.map(([name, fn]) => {
      const channel = dc.channel(name);
      channel.subscribe(fn);
      return channel;
    });
  },
  hasHeader,
};
