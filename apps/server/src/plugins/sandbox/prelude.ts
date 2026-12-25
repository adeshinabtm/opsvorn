// Trusted code that runs first inside each plugin's vm context (the plugin's own realm). It captures
// the intrinsics it needs before plugin code can touch them, removes off-heap memory primitives,
// and builds the plugin API (opsvorn.*, console, timers, URL, atob/btoa) on top of one bridge
// function. Only primitive strings ever cross between the plugin realm and the worker host, so no
// host object (and no host Function constructor) is ever reachable from plugin code.
// (No backticks or dollar-brace sequences below: this is a template literal.)
export const PRELUDE_SOURCE = String.raw`(function (hostCall) {
  'use strict';
  const G = globalThis;
  const O = Object;
  const S = String;
  const P = Promise;
  const E = Error;
  const TE = TypeError;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const freeze = O.freeze;
  const create = O.create;
  const keysOf = O.keys;
  const defineProperty = O.defineProperty;
  const isArray = Array.isArray;
  const apply = Reflect.apply;
  const encodeURIComponent_ = encodeURIComponent;
  const decodeURIComponent_ = decodeURIComponent;
  const iteratorSymbol = Symbol.iterator;
  const toStringTag = Symbol.toStringTag;

  // Off-heap memory would escape the worker's heap limit; wasm and shared memory are not needed.
  const removed = ['ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Atomics', 'WebAssembly', 'Int8Array', 'Uint8Array',
    'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
    'BigInt64Array', 'BigUint64Array', 'Float16Array', 'eval'];
  for (let i = 0; i < removed.length; i++) delete G[removed[i]];

  const call = function (op, payload) {
    let out;
    try {
      out = hostCall(op, payload);
    } catch {
      throw new E('Opsvorn host call failed');
    }
    return typeof out === 'string' ? out : '';
  };

  const errorInfo = function (err) {
    try {
      if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
        const message = err.message;
        const name = err.name;
        const code = err.code;
        return {
          message: S(message === undefined ? err : message).slice(0, 4000),
          name: typeof name === 'string' ? name.slice(0, 100) : 'Error',
          code: typeof code === 'string' || typeof code === 'number' ? S(code).slice(0, 100) : undefined,
        };
      }
      return { message: S(err).slice(0, 4000), name: 'Error' };
    } catch {
      return { message: 'Unknown error', name: 'Error' };
    }
  };

  const toText = function (v) {
    if (typeof v === 'string') return v;
    try {
      if (v !== null && typeof v === 'object' && typeof v.stack === 'string' && typeof v.message === 'string') return v.stack;
      const s = stringify(v);
      return s === undefined ? S(v) : s;
    } catch {
      try {
        return S(v);
      } catch {
        return '[unprintable]';
      }
    }
  };

  // ---- logging
  const emit = function (level, parts, attrs) {
    let message = '';
    for (let i = 0; i < parts.length; i++) message += (i ? ' ' : '') + toText(parts[i]);
    let attrText = '';
    if (attrs !== undefined && attrs !== null && typeof attrs === 'object') {
      try {
        attrText = stringify(attrs) || '';
      } catch {
        attrText = '';
      }
      if (attrText.length > 4000) attrText = '';
    }
    call('log', stringify([level, message.slice(0, 8000), attrText]));
  };
  const logger = freeze({
    debug: (message, attrs) => emit('debug', [message], attrs),
    info: (message, attrs) => emit('info', [message], attrs),
    warn: (message, attrs) => emit('warn', [message], attrs),
    error: (message, attrs) => emit('error', [message], attrs),
  });
  G.console = freeze({
    log: (...a) => emit('info', a),
    info: (...a) => emit('info', a),
    debug: (...a) => emit('debug', a),
    trace: (...a) => emit('debug', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
  });

  // ---- asynchronous host calls (network, storage, secrets, metrics)
  const pending = create(null);
  let seq = 0;
  const hostAsync = function (op, args) {
    const id = ++seq;
    let text;
    try {
      text = stringify([id, op, args === undefined ? null : args]);
    } catch {
      return P.reject(new TE('Arguments must be JSON-serializable'));
    }
    return new P((resolve, reject) => {
      pending[id] = { resolve, reject };
      try {
        call('host', text);
      } catch (err) {
        delete pending[id];
        reject(err);
      }
    });
  };
  const settle = function (id, ok, payload) {
    const p = pending[id];
    if (!p) return;
    delete pending[id];
    let value;
    try {
      value = payload ? parse(payload) : undefined;
    } catch {
      value = undefined;
    }
    if (ok) p.resolve(value);
    else {
      const err = new E(value && typeof value.message === 'string' ? value.message : 'Host call failed');
      if (value && typeof value.code === 'string') err.code = value.code;
      p.reject(err);
    }
  };

  // ---- synchronous host helpers
  const syncCall = function (op, args) {
    const out = call(op, stringify(args));
    let res;
    try {
      res = parse(out);
    } catch {
      throw new E(op + ' failed');
    }
    if (!isArray(res)) throw new E(op + ' failed');
    if (!res[0]) throw new TE(S(res[1]));
    return res[1];
  };
  const str = (v, name) => {
    if (typeof v !== 'string') throw new TE(name + ' must be a string');
    return v;
  };
  const cryptoApi = freeze({
    hash: (alg, data, encoding) => syncCall('crypto', ['hash', S(alg), str(data, 'data'), encoding || 'hex']),
    sha256: (data, encoding) => syncCall('crypto', ['hash', 'sha256', str(data, 'data'), encoding || 'hex']),
    hmac: (alg, key, data, encoding) => syncCall('crypto', ['hmac', S(alg), str(key, 'key'), str(data, 'data'), encoding || 'hex']),
    hmacSha256: (key, data, encoding) => syncCall('crypto', ['hmac', 'sha256', str(key, 'key'), str(data, 'data'), encoding || 'hex']),
    randomUUID: () => syncCall('crypto', ['uuid']),
    randomHex: (bytes) => syncCall('crypto', ['random', bytes === undefined ? 16 : bytes, 'hex']),
    base64Encode: (text, variant) => syncCall('crypto', ['b64enc', str(text, 'text'), 'utf8', variant || 'base64']),
    base64Decode: (text) => syncCall('crypto', ['b64dec', str(text, 'text'), 'utf8']),
    timingSafeEqual: (a, b) => syncCall('crypto', ['tse', str(a, 'a'), str(b, 'b')]),
  });
  G.btoa = (text) => syncCall('crypto', ['b64enc', S(text), 'latin1', 'base64']);
  G.atob = (text) => syncCall('crypto', ['b64dec', S(text), 'latin1']);

  // ---- timers (the host owns the real timers and fires them by id)
  const timers = create(null);
  let timerSeq = 0;
  let timerCount = 0;
  const addTimer = function (fn, ms, repeat, args) {
    if (typeof fn !== 'function') throw new TE('Timer callbacks must be functions');
    if (timerCount >= 100) throw new E('Plugins may have at most 100 pending timers');
    let delay = Number(ms);
    if (!(delay >= 0)) delay = 0;
    if (delay > 300000) delay = 300000;
    if (repeat && delay < 10) delay = 10;
    const id = ++timerSeq;
    timers[id] = { fn, args, repeat };
    timerCount++;
    call('timer', stringify([id, delay, repeat]));
    return id;
  };
  const removeTimer = function (id) {
    if (!timers[id]) return;
    delete timers[id];
    timerCount--;
    call('clearTimer', S(id));
  };
  const fire = function (id) {
    const t = timers[id];
    if (!t) return;
    if (!t.repeat) {
      delete timers[id];
      timerCount--;
    }
    try {
      apply(t.fn, undefined, t.args);
    } catch (err) {
      emit('error', ['Timer callback failed:', err]);
    }
  };
  G.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, false, args);
  G.setInterval = (fn, ms, ...args) => addTimer(fn, ms, true, args);
  G.clearTimeout = removeTimer;
  G.clearInterval = removeTimer;
  G.queueMicrotask = (fn) => {
    if (typeof fn !== 'function') throw new TE('queueMicrotask needs a function');
    P.resolve().then(() => fn());
  };

  // ---- URL and URLSearchParams (parsing is done by the host's WHATWG parser)
  const formEncode = (s) => encodeURIComponent_(S(s)).replace(/%20/g, '+').replace(/[!'()~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const formDecode = (s) => {
    try {
      return decodeURIComponent_(s.replace(/\+/g, ' '));
    } catch {
      return s;
    }
  };
  class URLSearchParams {
    constructor(init) {
      defineProperty(this, '_list', { value: [], writable: true });
      defineProperty(this, '_url', { value: null, writable: true });
      if (init === undefined || init === null) return;
      if (typeof init === 'string') {
        const text = init.charAt(0) === '?' ? init.slice(1) : init;
        if (!text) return;
        const pairs = text.split('&');
        for (let i = 0; i < pairs.length; i++) {
          if (!pairs[i]) continue;
          const eq = pairs[i].indexOf('=');
          this._list.push(eq === -1 ? [formDecode(pairs[i]), ''] : [formDecode(pairs[i].slice(0, eq)), formDecode(pairs[i].slice(eq + 1))]);
        }
      } else if (typeof init === 'object' && typeof init[iteratorSymbol] === 'function') {
        for (const pair of init) this._list.push([S(pair[0]), S(pair[1])]);
      } else if (typeof init === 'object') {
        const ks = keysOf(init);
        for (let i = 0; i < ks.length; i++) this._list.push([ks[i], S(init[ks[i]])]);
      }
    }
    get size() { return this._list.length; }
    append(name, value) { this._list.push([S(name), S(value)]); this._touch(); }
    delete(name) { const n = S(name); this._list = this._list.filter((p) => p[0] !== n); this._touch(); }
    get(name) { const n = S(name); const p = this._list.find((x) => x[0] === n); return p ? p[1] : null; }
    getAll(name) { const n = S(name); return this._list.filter((x) => x[0] === n).map((x) => x[1]); }
    has(name) { const n = S(name); return this._list.some((x) => x[0] === n); }
    set(name, value) {
      const n = S(name);
      const i = this._list.findIndex((x) => x[0] === n);
      if (i === -1) this._list.push([n, S(value)]);
      else {
        this._list[i] = [n, S(value)];
        this._list = this._list.filter((x, j) => j <= i || x[0] !== n);
      }
      this._touch();
    }
    sort() { this._list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); this._touch(); }
    forEach(fn, thisArg) { for (const pair of this._list) fn.call(thisArg, pair[1], pair[0], this); }
    keys() { return this._list.map((x) => x[0])[iteratorSymbol](); }
    values() { return this._list.map((x) => x[1])[iteratorSymbol](); }
    entries() { return this._list.map((x) => [x[0], x[1]])[iteratorSymbol](); }
    [iteratorSymbol]() { return this.entries(); }
    toString() { return this._list.map((x) => formEncode(x[0]) + '=' + formEncode(x[1])).join('&'); }
    _touch() { if (this._url) this._url._search = this._list.length ? '?' + this.toString() : ''; }
    get [toStringTag]() { return 'URLSearchParams'; }
  }
  const parseUrl = (input, base) => syncCall('url', base === undefined ? [S(input)] : [S(input), S(base)]);
  class URL {
    constructor(input, base) {
      const parts = parseUrl(input, base);
      defineProperty(this, '_p', { value: parts, writable: true });
      defineProperty(this, '_search', { value: parts.search, writable: true });
      defineProperty(this, '_params', { value: null, writable: true });
    }
    static canParse(input, base) {
      try {
        parseUrl(input, base);
        return true;
      } catch {
        return false;
      }
    }
    get href() { return this._p.prefix + this._search + this._p.hash; }
    set href(v) { this._reset(parseUrl(v)); }
    get origin() { return this._p.origin; }
    get protocol() { return this._p.protocol; }
    get username() { return this._p.username; }
    get password() { return this._p.password; }
    get host() { return this._p.host; }
    get hostname() { return this._p.hostname; }
    get port() { return this._p.port; }
    get pathname() { return this._p.pathname; }
    set pathname(v) {
      const p = S(v);
      const root = this._p.prefix.slice(0, this._p.prefix.length - this._p.pathname.length);
      this._reset(parseUrl(root + (p.charAt(0) === '/' ? '' : '/') + p + this._search + this._p.hash));
    }
    get search() { return this._search; }
    set search(v) {
      const s = S(v);
      this._search = s && s !== '?' ? (s.charAt(0) === '?' ? s : '?' + s) : '';
      if (this._params) this._params._list = new URLSearchParams(this._search)._list;
    }
    get hash() { return this._p.hash; }
    set hash(v) {
      const h = S(v);
      this._p.hash = h && h !== '#' ? (h.charAt(0) === '#' ? h : '#' + h) : '';
    }
    get searchParams() {
      if (!this._params) {
        this._params = new URLSearchParams(this._search);
        this._params._url = this;
      }
      return this._params;
    }
    _reset(parts) {
      this._p = parts;
      this._search = parts.search;
      if (this._params) this._params._list = new URLSearchParams(parts.search)._list;
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
    get [toStringTag]() { return 'URL'; }
  }
  G.URL = URL;
  G.URLSearchParams = URLSearchParams;
  G.global = G;

  // ---- the plugin API
  const headerBag = (record) => {
    const lower = create(null);
    const ks = keysOf(record || {});
    for (let i = 0; i < ks.length; i++) lower[ks[i].toLowerCase()] = S(record[ks[i]]);
    const names = keysOf(lower).sort();
    return freeze({
      get: (name) => (lower[S(name).toLowerCase()] === undefined ? null : lower[S(name).toLowerCase()]),
      has: (name) => lower[S(name).toLowerCase()] !== undefined,
      forEach: (fn) => { for (let i = 0; i < names.length; i++) fn(lower[names[i]], names[i]); },
      keys: () => names.slice()[iteratorSymbol](),
      entries: () => names.map((n) => [n, lower[n]])[iteratorSymbol](),
      [iteratorSymbol]: () => names.map((n) => [n, lower[n]])[iteratorSymbol](),
      toJSON: () => {
        const out = {};
        for (let i = 0; i < names.length; i++) out[names[i]] = lower[names[i]];
        return out;
      },
    });
  };
  const normalizeHeaders = (h) => {
    const out = {};
    if (!h) return out;
    if (typeof h.forEach === 'function' && typeof h.get === 'function') {
      h.forEach((v, k) => { out[S(k)] = S(v); });
      return out;
    }
    if (isArray(h)) {
      for (let i = 0; i < h.length; i++) out[S(h[i][0])] = S(h[i][1]);
      return out;
    }
    const ks = keysOf(h);
    for (let i = 0; i < ks.length; i++) if (h[ks[i]] !== undefined && h[ks[i]] !== null) out[ks[i]] = S(h[ks[i]]);
    return out;
  };
  const hasHeader = (headers, name) => keysOf(headers).some((k) => k.toLowerCase() === name);
  const fetch = function (input, init) {
    const opts = init || {};
    let headers;
    let body = opts.body;
    try {
      headers = normalizeHeaders(opts.headers);
      if (body !== undefined && body !== null && typeof body !== 'string') {
        if (body instanceof URLSearchParams) {
          body = body.toString();
          if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
        } else {
          body = stringify(body);
          if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/json';
        }
      }
    } catch {
      return P.reject(new TE('Request headers and body must be strings or JSON-serializable'));
    }
    const req = {
      url: S(input !== null && typeof input === 'object' && input.href ? input.href : input),
      method: opts.method ? S(opts.method).toUpperCase() : 'GET',
      headers,
      body: body === undefined || body === null ? null : body,
      timeoutMs: opts.timeoutMs === undefined ? null : Number(opts.timeoutMs),
      redirect: opts.redirect === 'manual' ? 'manual' : 'follow',
      responseType: opts.responseType === 'base64' ? 'base64' : 'text',
    };
    return hostAsync('http.fetch', req).then((r) => {
      const text = r.body;
      return freeze({
        status: r.status,
        statusText: r.statusText,
        ok: r.status >= 200 && r.status < 300,
        url: r.url,
        redirected: r.redirected,
        headers: headerBag(r.headers),
        body: text,
        durationMs: r.durationMs,
        text: () => P.resolve(text),
        json: () => {
          try {
            return P.resolve(parse(text));
          } catch {
            return P.reject(new TE('The response body is not valid JSON'));
          }
        },
      });
    });
  };
  const kv = freeze({
    get: (key) => hostAsync('kv.get', { key: S(key) }),
    set: (key, value, options) => hostAsync('kv.set', { key: S(key), value: value === undefined ? null : value, ttlSeconds: options && options.ttlSeconds !== undefined ? Number(options.ttlSeconds) : null }),
    delete: (key) => hostAsync('kv.delete', { key: S(key) }),
    list: (prefix, options) => hostAsync('kv.list', { prefix: prefix === undefined ? '' : S(prefix), limit: options && options.limit !== undefined ? Number(options.limit) : null }),
  });
  const secrets = freeze({ get: (name) => hostAsync('secrets.get', { name: S(name) }) });
  const metrics = freeze({
    write: (samples, value, tags) => {
      const list = typeof samples === 'string' ? [{ name: samples, value, tags }] : isArray(samples) ? samples : [samples];
      return hostAsync('metrics.write', { samples: list });
    },
  });
  let settings = freeze({});
  let pluginInfo = freeze({ id: '', version: '' });
  const opsvorn = create(null);
  defineProperty(opsvorn, 'http', { value: freeze({ fetch }), enumerable: true });
  defineProperty(opsvorn, 'fetch', { value: fetch, enumerable: true });
  defineProperty(opsvorn, 'kv', { value: kv, enumerable: true });
  defineProperty(opsvorn, 'secrets', { value: secrets, enumerable: true });
  defineProperty(opsvorn, 'log', { value: logger, enumerable: true });
  defineProperty(opsvorn, 'metrics', { value: metrics, enumerable: true });
  defineProperty(opsvorn, 'crypto', { value: cryptoApi, enumerable: true });
  defineProperty(opsvorn, 'settings', { get: () => settings, enumerable: true });
  defineProperty(opsvorn, 'plugin', { get: () => pluginInfo, enumerable: true });
  freeze(opsvorn);
  G.opsvorn = opsvorn;
  const deepFreeze = (v) => {
    if (v && typeof v === 'object') {
      const ks = keysOf(v);
      for (let i = 0; i < ks.length; i++) deepFreeze(v[ks[i]]);
      freeze(v);
    }
    return v;
  };
  const definePlugin = (def) => def;
  const sdk = freeze({ definePlugin, opsvorn });

  // ---- dispatching contribution calls
  let plugin = null;
  const METHODS = { checks: ['check', 'run'], notifiers: ['send'], datasources: ['query'], actions: ['run'] };
  const listIds = (group) => {
    try {
      return group && typeof group === 'object' ? keysOf(group).slice(0, 100).map(S) : [];
    } catch {
      return [];
    }
  };
  const resolveFn = (kind, name) => {
    const group = plugin && plugin[kind];
    const entry = group && typeof group === 'object' ? group[name] : undefined;
    if (typeof entry === 'function') return { fn: entry, self: group };
    const methods = METHODS[kind] || [];
    for (let i = 0; entry && i < methods.length; i++) if (typeof entry[methods[i]] === 'function') return { fn: entry[methods[i]], self: entry };
    return null;
  };
  const report = function (id, ok, value) {
    let text;
    try {
      text = stringify({ id, ok, value: value === undefined ? null : value });
    } catch {
      text = undefined;
    }
    if (text === undefined) text = stringify({ id, ok: false, value: { message: 'The plugin returned a value that is not JSON-serializable', name: 'TypeError' } });
    call('result', text);
  };
  const callContext = (extra) => {
    const c = create(null);
    const ks = keysOf(extra || {});
    for (let i = 0; i < ks.length; i++) c[ks[i]] = extra[ks[i]];
    c.settings = settings;
    c.plugin = pluginInfo;
    c.log = logger;
    c.http = opsvorn.http;
    c.fetch = fetch;
    c.kv = kv;
    c.secrets = secrets;
    c.metrics = metrics;
    c.crypto = cryptoApi;
    return freeze(c);
  };
  const dispatch = function (id, kind, name, argsJson) {
    let args;
    try {
      args = parse(argsJson) || {};
    } catch {
      args = {};
    }
    P.resolve()
      .then(() => {
        const target = resolveFn(S(kind), S(name));
        if (!target) throw new E('The plugin does not implement ' + S(kind).replace(/s$/, '') + ' "' + S(name) + '"');
        const c = callContext(args.ctx);
        if (kind === 'checks') return apply(target.fn, target.self, [args.config || {}, c]);
        if (kind === 'notifiers') return apply(target.fn, target.self, [args.config || {}, args.message || {}, c]);
        if (kind === 'datasources') return apply(target.fn, target.self, [args.request || {}, c]);
        return apply(target.fn, target.self, [args.input || {}, c]);
      })
      .then(
        (value) => report(id, true, value),
        (err) => report(id, false, errorInfo(err)),
      );
  };

  const load = function (wrapper, metaJson) {
    const ready = (payload) => call('ready', stringify(payload));
    try {
      const meta = parse(metaJson);
      settings = deepFreeze(meta.settings || {});
      pluginInfo = freeze({ id: S(meta.id), version: S(meta.version) });
      if (typeof wrapper !== 'function') throw new E('The plugin entry did not compile to a module');
      const module = { exports: {} };
      const requireFn = (name) => {
        const n = S(name);
        if (n === '@opsvorn/plugin-sdk' || n === 'opsvorn' || n === '@opsvorn/sdk') return sdk;
        throw new E("Cannot find module '" + n + "': plugins can only require '@opsvorn/plugin-sdk' (bundle other dependencies into the entry file)");
      };
      apply(wrapper, module.exports, [module.exports, requireFn, module, opsvorn]);
      let exp = module.exports;
      if (exp && typeof exp === 'object' && exp.default && typeof exp.default === 'object' && !exp.checks && !exp.notifiers && !exp.datasources && !exp.actions) exp = exp.default;
      if (!exp || typeof exp !== 'object') throw new E('The plugin must export an object: module.exports = definePlugin({ ... })');
      plugin = exp;
      const ids = { checks: listIds(exp.checks), notifiers: listIds(exp.notifiers), datasources: listIds(exp.datasources), actions: listIds(exp.actions) };
      P.resolve()
        .then(() => (typeof exp.activate === 'function' ? exp.activate(callContext({})) : undefined))
        .then(
          () => ready({ ok: true, exports: ids }),
          (err) => ready({ ok: false, error: errorInfo(err) }),
        );
    } catch (err) {
      ready({ ok: false, error: errorInfo(err) });
    }
  };

  const api = create(null);
  api.dispatch = dispatch;
  api.settle = settle;
  api.fire = fire;
  api.load = load;
  api.describe = (value) => S(errorInfo(value).message);
  api.makeError = (message) => new E(S(message));
  return freeze(api);
})`;
