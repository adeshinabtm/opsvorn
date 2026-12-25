// @ts-check
'use strict';

// http and https: a SERVER span for every incoming request and a CLIENT span (with trace context
// headers) for every outgoing one.

const http = require('http');
const https = require('https');
/** @type {any} */
const Module = require('module');
const ctxm = require('../context');
const { KIND, STATUS } = require('../span');
const shimmer = require('../shimmer');
const util = require('./util');
const { debug } = require('../log');

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH', 'QUERY']);

/** Client request bookkeeping (span and the caller's context). */
const CLIENT = Symbol('opsvorn.http.client');

/** @param {unknown} raw @returns {{ method: string, name: string, original?: string }} */
function methodOf(raw) {
  const m = typeof raw === 'string' && raw ? raw : 'GET';
  if (KNOWN_METHODS.has(m)) return { method: m, name: m };
  const up = m.toUpperCase();
  if (KNOWN_METHODS.has(up)) return { method: up, name: up, original: m };
  return { method: '_OTHER', name: 'HTTP', original: m };
}

/**
 * `host[:port]` from a Host header, IPv6 literals included.
 * @param {unknown} value
 * @returns {{ host?: string, port?: number }}
 */
function parseHost(value) {
  if (typeof value !== 'string' || !value) return {};
  let host = value;
  let port;
  if (host[0] === '[') {
    const end = host.indexOf(']');
    if (end > 0) {
      const rest = host.slice(end + 1);
      host = host.slice(1, end);
      if (rest[0] === ':') port = Number(rest.slice(1));
    }
  } else {
    const i = host.lastIndexOf(':');
    if (i > 0 && host.indexOf(':') === i) {
      port = Number(host.slice(i + 1));
      host = host.slice(0, i);
    }
  }
  /** @type {{ host?: string, port?: number }} */
  const out = { host: host.toLowerCase() };
  if (port !== undefined && Number.isInteger(port) && port > 0 && port < 65536) out.port = port;
  return out;
}

/** @param {any} headers @param {any} socket */
function clientAddress(headers, socket) {
  const xff = headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  const real = headers['x-real-ip'];
  if (typeof real === 'string' && real) return real.trim();
  return socket && typeof socket.remoteAddress === 'string' ? socket.remoteAddress : undefined;
}

/** @param {string} url */
function pathOf(url) {
  const q = url.indexOf('?');
  const p = q >= 0 ? url.slice(0, q) : url;
  const h = p.indexOf('#');
  return h >= 0 ? p.slice(0, h) : p;
}

/**
 * @param {util.Agent} agent
 * @param {any} ServerProto
 * @param {string} scheme
 */
function patchServer(agent, ServerProto, scheme) {
  const tracer = agent.tracer('http');
  const propagator = agent.propagator;
  shimmer.wrap(ServerProto, 'emit', (emit) =>
    /** @this {any} */
    function emitWithTracing(/** @type {string} */ event, /** @type {any} */ req, /** @type {any} */ res) {
      if (event !== 'request' || !req || !res || typeof req !== 'object' || req[util.SPAN] || typeof res.once !== 'function') {
        return Reflect.apply(emit, this, arguments);
      }
      const headers = req.headers || {};
      const ua = headers['user-agent'];
      if (typeof ua === 'string' && ua.startsWith('opsvorn-sdk')) return Reflect.apply(emit, this, arguments);

      /** @type {any} */
      let span;
      /** @type {import('../context').Ctx} */
      let ctx;
      try {
        const parent = propagator.extract(ctxm.ROOT, headers);
        const m = methodOf(req.method);
        const socket = req.socket;
        const secure = scheme === 'https' || !!(socket && socket.encrypted);
        /** @type {Record<string, unknown>} */
        const attributes = {
          'http.request.method': m.method,
          'url.path': typeof req.url === 'string' ? pathOf(req.url) : '/',
          'url.scheme': secure ? 'https' : 'http',
        };
        if (m.original) attributes['http.request.method_original'] = m.original;
        const host = parseHost(headers.host);
        if (host.host) attributes['server.address'] = host.host;
        if (host.port) attributes['server.port'] = host.port;
        else if (host.host) attributes['server.port'] = secure ? 443 : 80;
        if (typeof req.httpVersion === 'string') attributes['network.protocol.version'] = req.httpVersion;
        if (typeof ua === 'string') attributes['user_agent.original'] = ua;
        const client = clientAddress(headers, socket);
        if (client) attributes['client.address'] = client;
        if (socket) {
          if (typeof socket.remoteAddress === 'string') attributes['network.peer.address'] = socket.remoteAddress;
          if (typeof socket.remotePort === 'number') attributes['network.peer.port'] = socket.remotePort;
        }
        span = tracer.startSpan(m.name, { kind: KIND.SERVER, attributes }, parent);
        ctx = ctxm.setSpan(parent, span);
        req[util.SPAN] = span;
        req[util.METHOD] = m.name;
        res[util.SPAN] = span;

        // Body and other request events come from the connection's context; run their listeners
        // in the request's so work done after reading the body stays in the trace.
        const reqEmit = req.emit;
        req.emit = function emit(/** @type {any[]} */ ...args) {
          return ctxm.storage.run(ctx, () => reqEmit.apply(this, args));
        };

        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try {
            if (res.headersSent || res.writableEnded) {
              const code = res.statusCode;
              span.setAttribute('http.response.status_code', code);
              if (code >= 500) {
                const err = req[util.ERROR];
                if (err !== undefined && err !== null) span.fail(err);
                else span.setStatus({ code: STATUS.ERROR });
              }
            }
          } catch (err) {
            debug('http server span failed to finish', err);
          }
          span.end();
        };
        res.once('finish', finish);
        res.once('close', finish);
      } catch (err) {
        debug('http server instrumentation failed', err);
        return Reflect.apply(emit, this, arguments);
      }
      const args = arguments;
      try {
        return ctxm.storage.run(ctx, () => Reflect.apply(emit, this, args));
      } catch (err) {
        req[util.ERROR] = err;
        span.fail(err);
        throw err;
      }
    },
  );
}

/**
 * Adds trace context headers to an outgoing request unless they were rendered already (raw
 * header arrays and `Expect` render them in the constructor) or the caller set them.
 * @param {util.Agent} agent
 * @param {any} req
 * @param {import('../context').Ctx} ctx
 */
function injectHeaders(agent, req, ctx) {
  if (req.headersSent || typeof req.setHeader !== 'function') return;
  try {
    const fields = agent.propagator.fields();
    for (const f of fields) if (req.getHeader(f) !== undefined) return;
    agent.propagator.inject(ctx, req, {
      set(/** @type {any} */ carrier, /** @type {string} */ key, /** @type {string} */ value) {
        carrier.setHeader(key, value);
      },
    });
  } catch (err) {
    debug('could not add trace headers to an outgoing request', err);
  }
}

/** @param {util.Agent} agent @param {any} mod @param {string} defaultProtocol */
function patchClient(agent, mod, defaultProtocol) {
  const tracer = agent.tracer('http');

  shimmer.wrap(mod, 'request', (request) =>
    /** @this {any} */
    function requestWithTracing() {
      const callerCtx = ctxm.active();
      if (ctxm.isSuppressed(callerCtx)) return Reflect.apply(request, this, arguments);
      const args = Array.prototype.slice.call(arguments);
      const last = args.length ? args[args.length - 1] : undefined;
      if (typeof last === 'function') args[args.length - 1] = ctxm.bind(last, callerCtx);

      const span = tracer.startSpan('HTTP', { kind: KIND.CLIENT }, callerCtx);
      const ctx = ctxm.setSpan(callerCtx, span);
      /** @type {any} */
      let req;
      try {
        req = ctxm.storage.run(ctx, () => Reflect.apply(request, this, args));
      } catch (err) {
        span.fail(err);
        span.end();
        throw err;
      }
      try {
        instrumentClientRequest(agent, req, span, ctx, callerCtx, defaultProtocol);
      } catch (err) {
        debug('http client instrumentation failed', err);
        span.end();
      }
      return req;
    },
  );

  // get() calls the module's own request(), not the export, so it is rebuilt on the wrapped one.
  shimmer.wrap(mod, 'get', () =>
    /** @this {any} */
    function get() {
      const req = Reflect.apply(mod.request, this, arguments);
      req.end();
      return req;
    },
  );
  void tracer;
}

/**
 * @param {util.Agent} agent
 * @param {any} req ClientRequest
 * @param {any} span
 * @param {import('../context').Ctx} ctx
 * @param {import('../context').Ctx} callerCtx
 * @param {string} defaultProtocol
 */
function instrumentClientRequest(agent, req, span, ctx, callerCtx, defaultProtocol) {
  if (!req || typeof req.emit !== 'function') {
    span.end();
    return;
  }
  const m = methodOf(req.method);
  span.updateName(m.name);
  const protocol = typeof req.protocol === 'string' ? req.protocol : defaultProtocol;
  const scheme = protocol.replace(/:$/, '');
  const hostHeader = typeof req.getHeader === 'function' ? req.getHeader('host') : undefined;
  const parsed = parseHost(typeof hostHeader === 'string' ? hostHeader : undefined);
  const host = typeof req.host === 'string' && req.host ? req.host : parsed.host;
  const port = parsed.port ?? (scheme === 'https' ? 443 : 80);
  const path = typeof req.path === 'string' ? pathOf(req.path) : '/';
  /** @type {Record<string, unknown>} */
  const attributes = { 'http.request.method': m.method, 'url.scheme': scheme };
  if (m.original) attributes['http.request.method_original'] = m.original;
  if (host) {
    attributes['server.address'] = host;
    attributes['server.port'] = port;
    const hostPart = host.includes(':') ? `[${host}]` : host;
    const defaultPort = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80);
    attributes['url.full'] = `${scheme}://${hostPart}${defaultPort ? '' : `:${port}`}${path}`;
  }
  span.setAttributes(attributes);
  injectHeaders(agent, req, ctx);

  let done = false;
  /** @param {unknown} [err] */
  const finish = (err) => {
    if (done) return;
    done = true;
    if (err) span.fail(err);
    span.end();
  };
  req[CLIENT] = span;

  // Events are intercepted on the instance instead of with listeners so Node still dumps unread
  // responses and reports unhandled 'error' events as before. Listeners run in the caller's
  // context: a pooled socket would otherwise carry the context of the request that opened it.
  const reqEmit = req.emit;
  req.emit = function emit(/** @type {string} */ event, /** @type {any[]} */ ...rest) {
    try {
      if (event === 'response') {
        const res = rest[0];
        if (res && typeof res.emit === 'function') {
          const code = res.statusCode;
          if (typeof code === 'number') {
            span.setAttribute('http.response.status_code', code);
            if (code >= 400) span.setStatus({ code: STATUS.ERROR });
          }
          if (typeof res.httpVersion === 'string') span.setAttribute('network.protocol.version', res.httpVersion);
          const resEmit = res.emit;
          res.emit = function emit(/** @type {string} */ ev, /** @type {any[]} */ ...a) {
            if (ev === 'end' || ev === 'close') finish();
            else if (ev === 'error') finish(a[0]);
            return ctxm.storage.run(callerCtx, () => resEmit.call(this, ev, ...a));
          };
        }
      } else if (event === 'error') {
        finish(rest[0]);
      } else if (event === 'close' || event === 'abort') {
        finish();
      }
    } catch (err) {
      debug('http client event handling failed', err);
    }
    return ctxm.storage.run(callerCtx, () => reqEmit.call(this, event, ...rest));
  };
}

/** @type {util.Integration} */
module.exports = {
  name: 'http',
  setup(agent) {
    patchServer(agent, http.Server && http.Server.prototype, 'http');
    patchServer(agent, https.Server && https.Server.prototype, 'https');
    patchClient(agent, http, 'http:');
    patchClient(agent, https, 'https:');
    try {
      if (typeof Module.syncBuiltinESMExports === 'function') Module.syncBuiltinESMExports();
    } catch (err) {
      debug('syncBuiltinESMExports failed', err);
    }
  },
  parseHost,
  methodOf,
};
