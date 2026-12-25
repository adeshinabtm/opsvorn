// One k6 virtual user on a worker thread. The transformed script (k6.ts) runs in its own V8 context
// with a k6-compatible API that is built inside that context. http.* calls and sleep() block this
// thread with Atomics.wait while the main thread does the I/O (k6-host.ts), so scripts keep k6's
// synchronous style. The context has no Node globals and no eval or new Function, and it reaches the
// outside only through a closure-held bridge that passes primitives. That is defense in depth, not a
// security boundary: only run scripts you trust (see "k6 scripts" in docs/load-testing.md).
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';

const { code, replyPort, sync: syncBuffer, vuId, env, files, options, testStart } = workerData;
const sync = new Int32Array(syncBuffer);
const ERR = '\u0000';
const post = (msg) => parentPort.postMessage(msg);
const stopped = () => Atomics.load(sync, 1) === 1;

/** Sends a request to the main thread and blocks until it replies (with a JSON string). */
function call(msg) {
  Atomics.store(sync, 0, 0);
  post(msg);
  Atomics.wait(sync, 0, 0);
  const got = receiveMessageOnPort(replyPort);
  return got ? String(got.message) : JSON.stringify({ throw: 'The load generator did not reply' });
}

/** Bridge functions never throw into the script's realm: failures come back as ERR + message. */
const safe =
  (fn) =>
  (...args) => {
    try {
      return fn(...args);
    } catch (e) {
      return ERR + String((e && e.message) || e);
    }
  };

const HASHES = {
  md4: 'md4',
  md5: 'md5',
  sha1: 'sha1',
  sha256: 'sha256',
  sha384: 'sha384',
  sha512: 'sha512',
  sha512_224: 'sha512-224',
  sha512_256: 'sha512-256',
  ripemd160: 'ripemd160',
};

function encodeDigest(buf, enc) {
  if (enc === 'binary') return buf.toString('latin1');
  if (enc === 'base64') return buf.toString('base64');
  if (enc === 'base64url' || enc === 'base64rawurl') return buf.toString('base64url');
  return buf.toString('hex');
}

const outerTimers = new Map();
let inner = null;

const bridge = {
  request: safe((json) => call({ t: 'req', req: json })),
  batch: safe((json) => call({ t: 'batch', reqs: json })),
  jar: safe((json) => call({ t: 'jar', op: json })),
  sleep: safe((ms) => {
    if (stopped()) return 'stop';
    const wait = Math.max(0, Math.min(Number(ms) || 0, 2_147_483_647));
    if (wait > 0) Atomics.wait(sync, 1, 0, wait);
    return stopped() ? 'stop' : 'ok';
  }),
  stopped: () => stopped(),
  now: () => performance.now(),
  log: safe((level, text) => post({ t: 'log', level: String(level), text: String(text).slice(0, 4000) })),
  check: safe((name, ok, step, group) => post({ t: 'check', name: String(name).slice(0, 300), ok: Boolean(ok), step: String(step), group: String(group) })),
  group: safe((path, ms) => post({ t: 'group', path: String(path).slice(0, 500), ms: Number(ms) })),
  abort: safe((reason) => post({ t: 'abort', reason: String(reason).slice(0, 500) })),
  done: safe((ok, interrupted, error, data, dirty) =>
    post({ t: 'done', ok: Boolean(ok), interrupted: Boolean(interrupted), error: ok ? null : String(error), data: data === '' ? null : String(data), dirty: Boolean(dirty) }),
  ),
  open: safe((name, binary) => {
    const key = String(name).split(/[\\/]/).pop();
    if (!Object.prototype.hasOwnProperty.call(files, key)) {
      throw new Error(`open("${name}"): the test has no data file named "${key}" (add it under Data files)`);
    }
    return binary ? Buffer.from(files[key], 'utf8').toString('latin1') : files[key];
  }),
  hash: safe((algo, data, enc, key) => {
    const name = HASHES[algo];
    if (!name) throw new Error(`Unknown hash algorithm "${algo}"`);
    const input = Buffer.from(String(data), 'latin1');
    const h = typeof key === 'string' ? crypto.createHmac(name, Buffer.from(key, 'latin1')) : crypto.createHash(name);
    return encodeDigest(h.update(input).digest(), String(enc));
  }),
  randomBytes: safe((n) => crypto.randomBytes(Math.max(0, Math.min(Number(n) || 0, 65_536))).toString('latin1')),
  b64encode: safe((data, variant) => {
    const buf = Buffer.from(String(data), 'latin1');
    if (variant === 'url') return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    if (variant === 'rawurl') return buf.toString('base64url');
    if (variant === 'rawstd') return buf.toString('base64').replace(/=+$/, '');
    return buf.toString('base64');
  }),
  b64decode: safe((text, variant) => {
    const t = String(text);
    return Buffer.from(variant === 'url' || variant === 'rawurl' ? t.replace(/-/g, '+').replace(/_/g, '/') : t, 'base64').toString('latin1');
  }),
  parseUrl: safe((input, base) => {
    const u = typeof base === 'string' ? new URL(String(input), base) : new URL(String(input));
    return JSON.stringify({ protocol: u.protocol, username: u.username, password: u.password, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash });
  }),
  timer: safe((id, ms) => {
    outerTimers.set(
      id,
      setTimeout(
        () => {
          outerTimers.delete(id);
          inner.fireTimer(id);
        },
        Math.max(0, Math.min(Number(ms) || 0, 2_147_483_647)),
      ),
    );
  }),
  clearTimer: safe((id) => {
    clearTimeout(outerTimers.get(id));
    outerTimers.delete(id);
  }),
};

// The k6 API, built inside the script's context so every object the script can reach belongs to it.
// (No template literals in here: this is a String.raw template.)
const RUNTIME = String.raw`(function (raw, config) {
  'use strict';
  const ERR = '\u0000';
  const NONE = Symbol('none');
  const STEP = Symbol('step');
  const FILE = Symbol('file');
  const EXPECTED = Symbol('expected');
  const URLTAG = Symbol('url');
  const g = globalThis;
  const cfg = JSON.parse(config);

  // Outer-realm errors (even a stack overflow inside a bridge call) never reach the script.
  const bridge = Object.create(null);
  for (const k of Object.keys(raw)) {
    const f = raw[k];
    bridge[k] = function () {
      let r;
      try {
        r = Reflect.apply(f, undefined, Array.prototype.slice.call(arguments));
      } catch (e) {
        throw new Error('Opsvorn runtime error');
      }
      return r;
    };
  }
  function unwrap(r) {
    if (typeof r === 'string' && r.charCodeAt(0) === 0) throw new Error(r.slice(1));
    return r;
  }

  class Interrupt extends Error {
    constructor() {
      super('The iteration was interrupted');
      this.name = 'Interrupt';
    }
  }

  const state = { phase: 'init', vu: cfg.vuId, iter: 0, iterInScenario: 0, iterInTest: 0, scenario: '', executor: '', startTime: 0 };
  let groupPath = '';
  let lastStep = '';
  /** The default callback (200-399 pass) until setResponseCallback changes it; null means nothing fails. */
  const DEFAULT_CALLBACK = {};
  let responseCallback = DEFAULT_CALLBACK;
  let data;
  let timerSeq = 0;
  const timers = new Map();
  let timerError = NONE;
  let current = null;

  // ---- bytes
  function bytesOf(v) {
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return null;
  }
  function latin1Of(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return s;
  }
  function bytesFromLatin1(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
    return out;
  }
  function utf8Latin1(s) {
    try {
      return unescape(encodeURIComponent(s));
    } catch (e) {
      return unescape(encodeURIComponent(s.replace(/[\uD800-\uDFFF]/g, '\uFFFD')));
    }
  }
  function latin1Utf8(s) {
    try {
      return decodeURIComponent(escape(s));
    } catch (e) {
      return s;
    }
  }
  /** Any input (a string as UTF-8, an ArrayBuffer or a typed array) as a byte string. */
  function byteString(v) {
    const b = bytesOf(v);
    return b ? latin1Of(b) : utf8Latin1(String(v === undefined || v === null ? '' : v));
  }

  function describe(e) {
    if (e instanceof Interrupt) return 'interrupted';
    let message;
    let line = null;
    try {
      if (e && typeof e === 'object' && 'message' in e) {
        const name = typeof e.name === 'string' && e.name !== 'Error' ? e.name + ': ' : '';
        message = name + String(e.message);
      } else message = String(e);
      const at = e && typeof e.stack === 'string' ? /script\.js:(\d+)/.exec(e.stack) : null;
      if (at) line = at[1];
    } catch (x) {
      message = message || 'Unknown error';
    }
    return line ? message + ' (line ' + line + ')' : message;
  }

  // ---- console
  function show(v) {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return describe(v);
    try {
      const s = JSON.stringify(v);
      return s === undefined ? String(v) : s;
    } catch (e) {
      return String(v);
    }
  }
  const out = (level) => (...args) => {
    bridge.log(level, args.map(show).join(' '));
  };
  const console = { log: out('info'), info: out('info'), debug: out('info'), trace: out('info'), warn: out('warn'), error: out('error') };

  // ---- timers (an iteration ends once its pending timers have run, like k6)
  function setTimeout(fn, ms, ...args) {
    if (typeof fn !== 'function') throw new TypeError('setTimeout needs a function');
    const id = ++timerSeq;
    timers.set(id, { fn, args, every: 0 });
    unwrap(bridge.timer(id, Number(ms) || 0));
    return id;
  }
  function setInterval(fn, ms, ...args) {
    if (typeof fn !== 'function') throw new TypeError('setInterval needs a function');
    const id = ++timerSeq;
    const every = Math.max(1, Number(ms) || 0);
    timers.set(id, { fn, args, every });
    unwrap(bridge.timer(id, every));
    return id;
  }
  function clearTimeout(id) {
    if (timers.delete(id)) bridge.clearTimer(id);
  }
  function clearTimers() {
    for (const id of timers.keys()) bridge.clearTimer(id);
    timers.clear();
  }

  // ---- URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa
  const enc = (s) => encodeURIComponent(s).replace(/%20/g, '+');
  const dec = (s) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, ' '));
    } catch (e) {
      return s;
    }
  };
  class URLSearchParams {
    constructor(init) {
      this._list = [];
      this._url = null;
      if (typeof init === 'string') {
        for (const part of init.replace(/^\?/, '').split('&')) {
          if (!part) continue;
          const i = part.indexOf('=');
          this._list.push(i < 0 ? [dec(part), ''] : [dec(part.slice(0, i)), dec(part.slice(i + 1))]);
        }
      } else if (init && typeof init[Symbol.iterator] === 'function') {
        for (const pair of init) this._list.push([String(pair[0]), String(pair[1])]);
      } else if (init && typeof init === 'object') {
        for (const k of Object.keys(init)) this._list.push([k, String(init[k])]);
      }
    }
    _touch() {
      if (this._url) this._url._search = this._list.length ? '?' + this.toString() : '';
    }
    get size() {
      return this._list.length;
    }
    append(k, v) {
      this._list.push([String(k), String(v)]);
      this._touch();
    }
    delete(k) {
      this._list = this._list.filter((p) => p[0] !== String(k));
      this._touch();
    }
    get(k) {
      const p = this._list.find((x) => x[0] === String(k));
      return p ? p[1] : null;
    }
    getAll(k) {
      return this._list.filter((x) => x[0] === String(k)).map((x) => x[1]);
    }
    has(k) {
      return this._list.some((x) => x[0] === String(k));
    }
    set(k, v) {
      const key = String(k);
      const i = this._list.findIndex((x) => x[0] === key);
      if (i < 0) this._list.push([key, String(v)]);
      else this._list = this._list.filter((x, j) => j <= i || x[0] !== key).map((x, j) => (j === i ? [key, String(v)] : x));
      this._touch();
    }
    sort() {
      this._list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      this._touch();
    }
    forEach(fn, thisArg) {
      for (const p of this._list) fn.call(thisArg, p[1], p[0], this);
    }
    keys() {
      return this._list.map((p) => p[0])[Symbol.iterator]();
    }
    values() {
      return this._list.map((p) => p[1])[Symbol.iterator]();
    }
    entries() {
      return this._list.map((p) => [p[0], p[1]])[Symbol.iterator]();
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return this._list.map((p) => enc(p[0]) + '=' + enc(p[1])).join('&');
    }
  }
  class URL {
    constructor(input, base) {
      this._parse(String(input), base === undefined ? null : String(base));
    }
    _parse(input, base) {
      const p = JSON.parse(unwrap(bridge.parseUrl(input, base)));
      this._p = p;
      this._search = p.search;
      this._params = null;
    }
    get protocol() { return this._p.protocol; }
    get username() { return this._p.username; }
    set username(v) { this._p.username = encodeURIComponent(String(v)); }
    get password() { return this._p.password; }
    set password(v) { this._p.password = encodeURIComponent(String(v)); }
    get hostname() { return this._p.hostname; }
    set hostname(v) { this._p.hostname = String(v); }
    get port() { return this._p.port; }
    set port(v) { this._p.port = String(v); }
    get host() { return this._p.hostname + (this._p.port ? ':' + this._p.port : ''); }
    get origin() { return this._p.protocol + '//' + this.host; }
    get pathname() { return this._p.pathname; }
    set pathname(v) { const s = String(v); this._p.pathname = s.charAt(0) === '/' ? s : '/' + s; }
    get search() { return this._search; }
    set search(v) {
      const s = String(v);
      this._search = s && s !== '?' ? (s.charAt(0) === '?' ? s : '?' + s) : '';
      this._params = null;
    }
    get hash() { return this._p.hash; }
    set hash(v) { const s = String(v); this._p.hash = s && s !== '#' ? (s.charAt(0) === '#' ? s : '#' + s) : ''; }
    get searchParams() {
      if (!this._params) {
        this._params = new URLSearchParams(this._search);
        this._params._url = this;
      }
      return this._params;
    }
    get href() {
      const auth = this._p.username ? this._p.username + (this._p.password ? ':' + this._p.password : '') + '@' : '';
      return this._p.protocol + '//' + auth + this.host + this._p.pathname + this._search + this._p.hash;
    }
    set href(v) { this._parse(String(v), null); }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(s) { return bytesFromLatin1(utf8Latin1(String(s === undefined ? '' : s))); }
  }
  class TextDecoder {
    get encoding() { return 'utf-8'; }
    decode(b) {
      const bytes = b === undefined ? null : bytesOf(b);
      return bytes ? latin1Utf8(latin1Of(bytes)) : '';
    }
  }
  const btoa = (s) => unwrap(bridge.b64encode(String(s), 'std'));
  const atob = (s) => unwrap(bridge.b64decode(String(s), 'std'));

  // ---- k6
  function check(val, sets) {
    let all = true;
    let step = lastStep;
    try {
      if (val !== null && typeof val === 'object' && typeof val[STEP] === 'string') step = val[STEP];
    } catch (e) {
      step = lastStep;
    }
    for (const name of Object.keys(sets || {})) {
      const c = sets[name];
      const ok = typeof c === 'function' ? Boolean(c(val)) : Boolean(c);
      bridge.check(name, ok, step, groupPath);
      if (!ok) all = false;
    }
    return all;
  }
  function group(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('group() needs a name and a function');
    const parent = groupPath;
    groupPath = parent + '::' + String(name);
    const t0 = bridge.now();
    try {
      return fn();
    } finally {
      bridge.group(groupPath, bridge.now() - t0);
      groupPath = parent;
    }
  }
  function sleep(seconds) {
    if (unwrap(bridge.sleep(Number(seconds) * 1000)) === 'stop') throw new Interrupt();
  }
  function fail(message) {
    throw new Error(message === undefined ? 'fail()' : String(message));
  }
  const k6 = { check, group, sleep, fail, randomSeed() {} };

  // ---- k6/http
  function durationMs(v) {
    if (v === undefined || v === null) return null;
    if (typeof v === 'number') return v;
    const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(v).trim());
    if (!m) return null;
    const n = Number(m[1]);
    return m[2] === 'ms' ? n : m[2] === 'm' ? n * 60000 : m[2] === 'h' ? n * 3600000 : n * 1000;
  }
  function rangesOf(cb) {
    if (cb === DEFAULT_CALLBACK) return null;
    if (cb === null) return [];
    return cb && Array.isArray(cb[EXPECTED]) ? cb[EXPECTED] : null;
  }
  function prepare(method, url, body, params) {
    params = params || {};
    let name = null;
    if (url && typeof url === 'object' && url[URLTAG]) {
      name = url.name;
      url = url.url;
    } else if (url instanceof URL) url = url.href;
    const headers = {};
    if (params.headers) for (const k of Object.keys(params.headers)) headers[k.toLowerCase()] = String(params.headers[k]);
    let payload = null;
    let binary = false;
    if (body !== null && body !== undefined) {
      const bytes = bytesOf(body);
      if (typeof body === 'string') payload = body;
      else if (bytes) {
        payload = latin1Of(bytes);
        binary = true;
      } else if (typeof body === 'object') {
        const keys = Object.keys(body);
        if (keys.some((k) => body[k] && body[k][FILE])) {
          const boundary = '----OpsvornFormBoundary' + Math.random().toString(16).slice(2);
          let s = '';
          for (const k of keys) {
            const v = body[k];
            if (v && v[FILE]) {
              s += '--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"; filename="' + v.filename + '"\r\nContent-Type: ' + v.content_type + '\r\n\r\n' + byteString(v.data) + '\r\n';
            } else s += '--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + utf8Latin1(String(v)) + '\r\n';
          }
          payload = s + '--' + boundary + '--\r\n';
          binary = true;
          if (!headers['content-type']) headers['content-type'] = 'multipart/form-data; boundary=' + boundary;
        } else {
          payload = keys.map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(body[k]))).join('&');
          if (!headers['content-type']) headers['content-type'] = 'application/x-www-form-urlencoded';
        }
      } else payload = String(body);
    }
    if (params.cookies) {
      const pairs = Object.keys(params.cookies).map((k) => {
        const c = params.cookies[k];
        return k + '=' + (c && typeof c === 'object' ? String(c.value) : String(c));
      });
      if (pairs.length) headers.cookie = (headers.cookie ? headers.cookie + '; ' : '') + pairs.join('; ');
    }
    const tags = params.tags || {};
    let responseType = params.responseType || (cfg.options.discardResponseBodies ? 'none' : 'text');
    if (responseType !== 'text' && responseType !== 'binary' && responseType !== 'none') responseType = 'text';
    return {
      method,
      url: String(url),
      body: payload,
      binary,
      headers,
      name: tags.name !== undefined ? String(tags.name) : name,
      group: groupPath,
      timeout: durationMs(params.timeout),
      redirects: typeof params.redirects === 'number' ? params.redirects : null,
      responseType,
      auth: params.auth ? String(params.auth) : null,
      expected: params.responseCallback !== undefined ? rangesOf(params.responseCallback) : rangesOf(responseCallback),
    };
  }
  function jsonPath(v, path) {
    for (const part of String(path).split('.')) {
      if (v === null || v === undefined) return undefined;
      if (part === '#' && Array.isArray(v)) return v.length;
      v = v[part];
    }
    return v;
  }
  function response(r, req) {
    if (r.interrupted) throw new Interrupt();
    if (r.throw) throw new Error(r.throw);
    if (cfg.options.throwOnError && r.error) throw new Error(r.error);
    const res = {
      status: r.status,
      status_text: r.statusText,
      proto: r.proto,
      url: r.url,
      remote_ip: r.remoteIp,
      remote_port: r.remotePort,
      headers: r.headers,
      cookies: r.cookies,
      timings: r.timings,
      error: r.error,
      error_code: r.errorCode,
      body: r.body === null ? null : r.binary ? bytesFromLatin1(r.body).buffer : r.body,
      request: { method: req.method, url: req.url, headers: req.headers, body: req.body === null ? '' : req.body, cookies: {} },
      json(selector) {
        if (typeof this.body !== 'string') throw new Error('The response has no text body (responseType is ' + req.responseType + ')');
        const v = JSON.parse(this.body);
        return selector === undefined ? v : jsonPath(v, selector);
      },
      html() {
        throw new Error('res.html() isn’t supported in Opsvorn: use findBetween from k6-utils or a regular expression');
      },
      submitForm() {
        throw new Error('res.submitForm() isn’t supported in Opsvorn');
      },
      clickLink() {
        throw new Error('res.clickLink() isn’t supported in Opsvorn');
      },
    };
    Object.defineProperty(res, STEP, { value: r.step });
    lastStep = r.step;
    return res;
  }
  function guardPhase() {
    if (state.phase === 'init') throw new Error('HTTP requests aren’t allowed in the init context: move them into setup() or a VU function');
    if (bridge.stopped()) throw new Interrupt();
  }
  function request(method, url, body, params) {
    guardPhase();
    const req = prepare(String(method).toUpperCase(), url, body, params);
    return response(JSON.parse(unwrap(bridge.request(JSON.stringify(req)))), req);
  }
  function batch(reqs) {
    guardPhase();
    const list = Array.isArray(reqs);
    const keys = list ? reqs.map((_, i) => i) : Object.keys(reqs || {});
    const prepared = keys.map((k) => {
      const q = reqs[k];
      if (typeof q === 'string' || q instanceof URL || (q && q[URLTAG])) return prepare('GET', q, null, null);
      if (Array.isArray(q)) return prepare(String(q[0]).toUpperCase(), q[1], q[2], q[3]);
      return prepare(String((q && q.method) || 'GET').toUpperCase(), q.url, q.body, q.params);
    });
    const r = JSON.parse(unwrap(bridge.batch(JSON.stringify(prepared))));
    if (r.interrupted) throw new Interrupt();
    if (r.throw) throw new Error(r.throw);
    const results = list ? [] : {};
    keys.forEach((k, i) => {
      results[k] = response(r.responses[i], prepared[i]);
    });
    return results;
  }
  function jarCall(op) {
    const r = JSON.parse(unwrap(bridge.jar(JSON.stringify(op))));
    if (r.throw) throw new Error(r.throw);
    return r.value;
  }
  const jar = {
    cookiesForURL: (url) => jarCall({ op: 'get', url: String(url) }),
    set: (url, name, value, opts) => jarCall({ op: 'set', url: String(url), name: String(name), value: String(value), opts: opts || {} }),
    delete: (url, name) => jarCall({ op: 'delete', url: String(url), name: String(name) }),
    clear: (url) => jarCall({ op: 'clear', url: String(url) }),
  };
  const http = {
    get: (url, params) => request('GET', url, null, params),
    head: (url, params) => request('HEAD', url, null, params),
    post: (url, body, params) => request('POST', url, body, params),
    put: (url, body, params) => request('PUT', url, body, params),
    patch: (url, body, params) => request('PATCH', url, body, params),
    del: (url, body, params) => request('DELETE', url, body, params),
    options: (url, body, params) => request('OPTIONS', url, body, params),
    request: (method, url, body, params) => request(method, url, body, params),
    asyncRequest(method, url, body, params) {
      try {
        return Promise.resolve(request(method, url, body, params));
      } catch (e) {
        return Promise.reject(e);
      }
    },
    batch,
    file: (content, filename, contentType) => ({ [FILE]: true, data: content, filename: filename || 'file', content_type: contentType || 'application/octet-stream' }),
    cookieJar: () => jar,
    setResponseCallback(cb) {
      responseCallback = cb === undefined ? DEFAULT_CALLBACK : cb;
    },
    expectedStatuses(...args) {
      const ranges = args.map((a) => (typeof a === 'number' ? [a, a] : [Number(a.min), Number(a.max)]));
      return { [EXPECTED]: ranges };
    },
    url(strings, ...values) {
      let u = strings[0];
      for (let i = 0; i < values.length; i++) u += String(values[i]) + strings[i + 1];
      return { [URLTAG]: true, url: u, name: strings.join('$' + '{}') };
    },
    TLS_1_0: 'tls1.0',
    TLS_1_1: 'tls1.1',
    TLS_1_2: 'tls1.2',
    TLS_1_3: 'tls1.3',
  };

  // ---- k6/execution (stable objects with live getters, so destructured imports stay current)
  function live(getters) {
    const o = {};
    for (const k of Object.keys(getters)) Object.defineProperty(o, k, { get: getters[k], enumerable: true });
    return o;
  }
  const execution = {
    vu: live({
      idInTest: () => state.vu,
      idInInstance: () => state.vu,
      iterationInInstance: () => state.iter,
      iterationInScenario: () => state.iterInScenario,
      tags: () => ({}),
      metrics: () => ({ tags: {}, metadata: {} }),
    }),
    scenario: live({
      name: () => state.scenario,
      executor: () => state.executor,
      startTime: () => state.startTime,
      progress: () => 0,
      iterationInInstance: () => state.iterInTest,
      iterationInTest: () => state.iterInTest,
    }),
    instance: live({
      currentTestRunDuration: () => Date.now() - cfg.testStart,
      iterationsCompleted: () => 0,
      iterationsInterrupted: () => 0,
      vusActive: () => 0,
      vusInitialized: () => 0,
    }),
    test: {
      abort(reason) {
        bridge.abort(reason === undefined ? 'exec.test.abort() was called' : String(reason));
        throw new Interrupt();
      },
      options: {},
    },
  };

  // ---- k6/encoding, k6/crypto, k6/data, k6/metrics
  const encoding = {
    b64encode: (input, variant) => unwrap(bridge.b64encode(byteString(input), variant || 'std')),
    b64decode(input, variant, format) {
      const s = unwrap(bridge.b64decode(String(input), variant || 'std'));
      return format === 's' ? latin1Utf8(s) : bytesFromLatin1(s).buffer;
    },
  };
  function digest(algo, input, outEnc, key) {
    const r = unwrap(bridge.hash(String(algo), input, outEnc || 'hex', key === undefined ? null : key));
    return outEnc === 'binary' ? bytesFromLatin1(r).buffer : r;
  }
  function hasher(algo, key) {
    const parts = [];
    return {
      update(d) {
        parts.push(byteString(d));
        return this;
      },
      digest: (outEnc) => digest(algo, parts.join(''), outEnc, key),
    };
  }
  const cryptoModule = {
    hmac: (algo, secret, input, outEnc) => digest(algo, byteString(input), outEnc, byteString(secret)),
    createHash: (algo) => hasher(algo),
    createHMAC: (algo, secret) => hasher(algo, byteString(secret)),
    randomBytes: (n) => bytesFromLatin1(unwrap(bridge.randomBytes(n))).buffer,
  };
  for (const algo of ['md4', 'md5', 'sha1', 'sha256', 'sha384', 'sha512', 'sha512_224', 'sha512_256', 'ripemd160']) {
    cryptoModule[algo] = (input, outEnc) => digest(algo, byteString(input), outEnc);
  }
  function SharedArray(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('SharedArray needs a name and a function that returns an array');
    const v = fn();
    if (!Array.isArray(v)) throw new TypeError('The SharedArray function must return an array');
    return Object.freeze(v);
  }
  class Metric {
    constructor(name) {
      this.name = String(name);
    }
    add() {}
  }
  class Counter extends Metric {}
  class Gauge extends Metric {}
  class Rate extends Metric {}
  class Trend extends Metric {}

  // ---- jslib k6-utils
  function uuidv4() {
    const b = bytesFromLatin1(unwrap(bridge.randomBytes(16)));
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const h = Array.from(b, (x) => (x + 256).toString(16).slice(1)).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  function findBetween(content, left, right, repeat) {
    const s = String(content);
    const found = [];
    let from = 0;
    for (;;) {
      const a = s.indexOf(left, from);
      if (a < 0) break;
      const b = s.indexOf(right, a + left.length);
      if (b < 0) break;
      found.push(s.slice(a + left.length, b));
      if (!repeat) break;
      from = b + right.length;
    }
    return repeat ? found : found.length ? found[0] : null;
  }
  const utils = {
    randomIntBetween: (min, max) => Math.floor(Math.random() * (max - min + 1) + min),
    randomItem: (arr) => arr[Math.floor(Math.random() * arr.length)],
    randomString(length, charset) {
      const chars = charset || 'abcdefghijklmnopqrstuvwxyz';
      let s = '';
      for (let i = 0; i < length; i++) s += chars[Math.floor(Math.random() * chars.length)];
      return s;
    },
    uuidv4,
    findBetween,
  };

  const modules = {
    k6,
    'k6/http': http,
    'k6/execution': execution,
    'k6/encoding': encoding,
    'k6/crypto': cryptoModule,
    'k6/data': { SharedArray },
    'k6/metrics': { Counter, Gauge, Rate, Trend },
    'k6/timers': { setTimeout, clearTimeout, setInterval, clearInterval: clearTimeout },
    'k6-utils': utils,
    url: { URL, URLSearchParams },
  };
  const exportsObj = {};
  const system = {
    exports: exportsObj,
    require(id) {
      const m = modules[id];
      if (!m) throw new Error('Unknown module ' + id);
      return Object.assign({ default: m }, m);
    },
  };

  function open(path, mode) {
    const r = unwrap(bridge.open(String(path), mode === 'b'));
    return mode === 'b' ? bytesFromLatin1(r).buffer : r;
  }

  const globals = {
    __ENV: cfg.env,
    __VU: cfg.vuId,
    __ITER: 0,
    open,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval: clearTimeout,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
  };
  for (const k of Object.keys(globals)) Object.defineProperty(g, k, { value: globals[k], writable: true, configurable: true, enumerable: false });

  // ---- iterations: the inner realm drives each call to completion and reports primitives only
  function finish(cur, error, value) {
    if (cur.finished) return;
    cur.finished = true;
    if (current === cur) current = null;
    clearTimers();
    const interrupted = bridge.stopped() || (error !== NONE && error instanceof Interrupt);
    let err = '';
    let out = '';
    if (error !== NONE) err = describe(error);
    else if (cur.fn === 'setup' && value !== undefined) {
      try {
        const s = JSON.stringify(value);
        out = s === undefined ? '' : s;
      } catch (e) {
        err = 'setup() returned data that can’t be serialized: ' + describe(e);
      }
    }
    bridge.done(err === '', interrupted, err, out, !cur.settled);
  }
  function progress(cur) {
    if (cur.finished || !cur.settled) return;
    if (cur.error !== NONE) return finish(cur, cur.error);
    if (timerError !== NONE) return finish(cur, timerError);
    if (timers.size === 0 || bridge.stopped()) return finish(cur, NONE, cur.value);
  }
  function settle(cur, error, value) {
    if (cur.settled) return;
    cur.settled = true;
    cur.error = error;
    cur.value = value;
    progress(cur);
  }

  return {
    system,
    initDone() {
      clearTimers();
      state.phase = 'vu';
      return Object.keys(exportsObj).filter((k) => typeof exportsObj[k] === 'function');
    },
    setData(json) {
      data = json === null ? undefined : JSON.parse(json);
    },
    run(fn, info) {
      const s = JSON.parse(info);
      state.iter = s.iter;
      state.iterInScenario = s.iter;
      state.iterInTest = s.iterInTest;
      state.scenario = s.scenario;
      state.executor = s.executor;
      state.startTime = s.startTime;
      g.__ITER = s.iter;
      groupPath = '';
      lastStep = '';
      timerError = NONE;
      const cur = { fn, settled: false, finished: false, error: NONE, value: undefined };
      current = cur;
      let r;
      try {
        const f = exportsObj[fn];
        if (typeof f !== 'function') throw new TypeError('The script doesn’t export a function named "' + fn + '"');
        r = fn === 'setup' ? f() : f(data);
      } catch (e) {
        return settle(cur, e);
      }
      if (r !== null && (typeof r === 'object' || typeof r === 'function')) {
        let then;
        try {
          then = r.then;
        } catch (e) {
          return settle(cur, e);
        }
        if (typeof then === 'function') {
          try {
            then.call(
              r,
              (v) => settle(cur, NONE, v),
              (e) => settle(cur, e === NONE ? new Error('rejected') : e),
            );
          } catch (e) {
            settle(cur, e);
          }
          return;
        }
      }
      settle(cur, NONE, r);
    },
    fireTimer(id) {
      const t = timers.get(id);
      if (!t) return;
      if (t.every) bridge.timer(id, t.every);
      else timers.delete(id);
      try {
        t.fn(...t.args);
      } catch (e) {
        if (timerError === NONE) timerError = e;
      }
      if (current) progress(current);
    },
    /** The VU is being stopped: end the current call now, even if it is still waiting on a promise. */
    poke() {
      if (current && bridge.stopped()) finish(current, new Interrupt());
    },
    describe,
  };
})`;

const context = vm.createContext(Object.create(null), { name: `k6 VU ${vuId}`, codeGeneration: { strings: false, wasm: false } });
inner = vm.runInContext(RUNTIME, context, { filename: 'k6-runtime.js' })(bridge, JSON.stringify({ vuId, env, options, testStart }));

process.on('unhandledRejection', (reason) => {
  post({ t: 'log', level: 'warn', text: `Unhandled promise rejection: ${inner.describe(reason)}`.slice(0, 4000) });
});

parentPort.on('message', (m) => {
  if (m.t === 'run') {
    if (m.data !== undefined) inner.setData(m.data);
    inner.run(m.fn, JSON.stringify(m.info));
  } else if (m.t === 'stop') inner.poke();
});

try {
  vm.runInContext(code, context, { filename: 'script.js' })(inner.system);
  post({ t: 'ready', error: null, exports: inner.initDone() });
} catch (e) {
  post({ t: 'ready', error: inner.describe(e), exports: [] });
}
