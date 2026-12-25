/*
 * Opsvorn feature flags SDK for browsers and Node.js (18+). No dependencies.
 *
 *   var client = OpsvornFlags.createClient({ url: 'https://opsvorn.example.com', sdkKey: 'vgf_srv_…' });
 *   await client.ready();
 *   if (client.getBooleanValue('new-checkout', false, { targetingKey: user.id, plan: user.plan })) { … }
 *
 * Server keys (vgf_srv_) download the environment's flags and evaluate locally ("local" mode);
 * client keys (vgf_cli_) evaluate client-side flags on the server for one context ("remote" mode).
 * Updates arrive over a server-sent event stream (or by polling). Reads are reported as exposures.
 *
 * The evaluator below mirrors src/shared/flags.ts exactly; test/flags-unit.test.ts checks parity.
 * Source conventions (the server minifies this file): explicit semicolons, the operand of
 * return/throw on the same line, no template substitutions, no "/" right after "}" or ")".
 */
(function (root) {
  'use strict';

  var VERSION = '1.0.0';
  var ROLLOUT_SCALE = 100000;
  var MATCH_INPUT_LENGTH = 4096;
  var REGEX_LENGTH = 500;
  var MAX_DEPTH = 10;
  var SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
  var DIGITS_RE = /^\d+$/;
  var EPOCH_RE = /^-?\d+(\.\d+)?$/;
  var TRAILING_SLASHES_RE = /\/+$/;
  var CRLF_RE = /\r\n?/g;

  function hasOwn(o, k) {
    return Object.prototype.hasOwnProperty.call(o, k);
  }

  // ------------------------------------------------------------------------------ hashing

  function flagHash(input) {
    var h = 0x811c9dc5;
    function add(b) {
      h ^= b;
      h = Math.imul(h, 0x01000193);
    }
    for (var i = 0; i < input.length; i++) {
      var c = input.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < input.length) {
        var d = input.charCodeAt(i + 1);
        if (d >= 0xdc00 && d < 0xe000) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) add(c);
      else if (c < 0x800) {
        add(0xc0 | (c >> 6));
        add(0x80 | (c & 63));
      } else if (c < 0x10000) {
        add(0xe0 | (c >> 12));
        add(0x80 | ((c >> 6) & 63));
        add(0x80 | (c & 63));
      } else {
        add(0xf0 | (c >> 18));
        add(0x80 | ((c >> 12) & 63));
        add(0x80 | ((c >> 6) & 63));
        add(0x80 | (c & 63));
      }
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }

  function flagBucket(flagKey, salt, unit) {
    return Math.floor((flagHash(flagKey + '.' + salt + '.' + unit) / 4294967296) * ROLLOUT_SCALE);
  }

  // ------------------------------------------------------------------------------- semver

  function parseSemver(input) {
    var m = SEMVER_RE.exec(input.trim());
    if (!m) return null;
    var pre = m[4]
      ? m[4].split('.').map(function (p) {
          return DIGITS_RE.test(p) ? Number(p) : p;
        })
      : [];
    for (var i = 0; i < pre.length; i++) if (pre[i] === '') return null;
    return { major: Number(m[1]), minor: Number(m[2] === undefined ? 0 : m[2]), patch: Number(m[3] === undefined ? 0 : m[3]), pre: pre };
  }

  function compareSemver(a, b) {
    var parts = ['major', 'minor', 'patch'];
    for (var k = 0; k < parts.length; k++) {
      var p = parts[k];
      if (a[p] !== b[p]) return a[p] < b[p] ? -1 : 1;
    }
    if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
    for (var i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
      var x = a.pre[i];
      var y = b.pre[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      if (x === y) continue;
      if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
      if (typeof x === 'number') return -1;
      if (typeof y === 'number') return 1;
      return x < y ? -1 : 1;
    }
    return 0;
  }

  // ----------------------------------------------------------------------------- matching

  function targetingKeyOf(ctx) {
    var v = ctx.targetingKey !== undefined && ctx.targetingKey !== null ? ctx.targetingKey : ctx.key;
    if (typeof v === 'string') return v === '' ? undefined : v;
    if (typeof v === 'number' && isFinite(v)) return String(v);
    return undefined;
  }

  function contextValue(ctx, attribute) {
    if (attribute === 'targetingKey' || attribute === 'key') return targetingKeyOf(ctx);
    if (hasOwn(ctx, attribute)) return ctx[attribute];
    if (attribute.indexOf('.') < 0) return undefined;
    var cur = ctx;
    var parts = attribute.split('.');
    for (var i = 0; i < parts.length; i++) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !hasOwn(cur, parts[i])) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function scalarText(v) {
    if (typeof v === 'string') return v.length > MATCH_INPUT_LENGTH ? v.slice(0, MATCH_INPUT_LENGTH) : v;
    if (typeof v === 'number') return isFinite(v) ? String(v) : null;
    if (typeof v === 'boolean') return String(v);
    return null;
  }

  function toNumber(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      var n = Number(v);
      return isFinite(n) ? n : null;
    }
    return null;
  }

  function toTime(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string' && v.trim() !== '') {
      if (EPOCH_RE.test(v.trim())) return Number(v);
      var t = Date.parse(v);
      return isNaN(t) ? null : t;
    }
    return null;
  }

  var regexCache = new Map();

  function compileFlagRegex(pattern) {
    if (regexCache.has(pattern)) return regexCache.get(pattern);
    var re = null;
    if (pattern.length <= REGEX_LENGTH) {
      try {
        re = new RegExp(pattern);
      } catch (e) {
        re = null;
      }
    }
    if (regexCache.size >= 1000) regexCache.clear();
    regexCache.set(pattern, re);
    return re;
  }

  function matchOne(op, v, values) {
    var s, n, t, a;
    switch (op) {
      case 'in':
        s = scalarText(v);
        return s !== null && values.indexOf(s) >= 0;
      case 'contains':
      case 'starts_with':
      case 'ends_with':
        s = scalarText(v);
        if (s === null) return false;
        return values.some(function (x) {
          return op === 'contains' ? s.includes(x) : op === 'starts_with' ? s.startsWith(x) : s.endsWith(x);
        });
      case 'matches':
        s = scalarText(v);
        return (
          s !== null &&
          values.some(function (x) {
            var re = compileFlagRegex(x);
            return re !== null && re.test(s) === true;
          })
        );
      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte':
        n = toNumber(v);
        if (n === null) return false;
        return values.some(function (x) {
          var y = toNumber(x);
          if (y === null) return false;
          return op === 'lt' ? n < y : op === 'lte' ? n <= y : op === 'gt' ? n > y : n >= y;
        });
      case 'semver_eq':
      case 'semver_lt':
      case 'semver_lte':
      case 'semver_gt':
      case 'semver_gte':
        s = scalarText(v);
        a = s === null ? null : parseSemver(s);
        if (!a) return false;
        return values.some(function (x) {
          var b = parseSemver(x);
          if (!b) return false;
          var c = compareSemver(a, b);
          return op === 'semver_eq' ? c === 0 : op === 'semver_lt' ? c < 0 : op === 'semver_lte' ? c <= 0 : op === 'semver_gt' ? c > 0 : c >= 0;
        });
      case 'before':
      case 'after':
        t = toTime(v);
        if (t === null) return false;
        return values.some(function (x) {
          var y = toTime(x);
          return y !== null && (op === 'before' ? t < y : t > y);
        });
      default:
        return false;
    }
  }

  function matchCondition(snap, cond, ctx, depth) {
    var r;
    if (cond.op === 'in_segment') {
      r = cond.values.some(function (k) {
        return segmentContains(snap, k, ctx, depth + 1);
      });
      return cond.negate ? !r : r;
    }
    var actual = contextValue(ctx, cond.attribute);
    if (cond.op === 'exists') {
      r = actual !== undefined && actual !== null;
      return cond.negate ? !r : r;
    }
    if (actual === undefined || actual === null) return false;
    var list = Array.isArray(actual) ? actual : [actual];
    r = list.some(function (v) {
      return matchOne(cond.op, v, cond.values);
    });
    return cond.negate ? !r : r;
  }

  function segmentContains(snap, key, ctx, depth) {
    var seg = hasOwn(snap.segments, key) ? snap.segments[key] : undefined;
    if (!seg || depth > MAX_DEPTH) return false;
    var unit = targetingKeyOf(ctx);
    if (unit !== undefined && seg.included.indexOf(unit) >= 0) return true;
    if (unit !== undefined && seg.excluded.indexOf(unit) >= 0) return false;
    return seg.rules.some(function (r) {
      return (
        r.conditions.length > 0 &&
        r.conditions.every(function (c) {
          return matchCondition(snap, c, ctx, depth);
        })
      );
    });
  }

  // ----------------------------------------------------------------------------- evaluate

  function variationValue(flag, key) {
    for (var i = 0; i < flag.variations.length; i++) if (flag.variations[i].key === key) return { ok: true, value: flag.variations[i].value };
    return { ok: false, value: undefined };
  }

  function errorResult(key, code, details, version) {
    var r = { key: key, value: undefined, reason: 'ERROR', errorCode: code, errorDetails: details };
    if (version !== undefined) r.version = version;
    return r;
  }

  function wholeRollout(rollout) {
    for (var i = 0; i < rollout.weights.length; i++) if (rollout.weights[i].weight >= ROLLOUT_SCALE) return rollout.weights[i].variation;
    return null;
  }

  function serve(flag, s, ctx, reason, ruleId, ruleIndex) {
    var variant = s.variation;
    var bucket;
    var finalReason = reason;
    if (variant === undefined && s.rollout) {
      var whole = wholeRollout(s.rollout);
      if (whole !== null) variant = whole;
      else {
        var attr = s.rollout.bucketBy || 'targetingKey';
        var raw = contextValue(ctx, attr);
        var unit = typeof raw === 'string' && raw !== '' ? raw : typeof raw === 'number' && isFinite(raw) ? String(raw) : undefined;
        if (unit === undefined) return errorResult(flag.key, 'TARGETING_KEY_MISSING', 'The context has no "' + attr + '" for the percentage rollout', flag.version);
        bucket = flagBucket(flag.key, flag.salt, unit);
        var sum = 0;
        for (var i = 0; i < s.rollout.weights.length; i++) {
          sum += s.rollout.weights[i].weight;
          if (bucket < sum) {
            variant = s.rollout.weights[i].variation;
            break;
          }
        }
        if (variant === undefined && s.rollout.weights.length) variant = s.rollout.weights[s.rollout.weights.length - 1].variation;
        finalReason = 'SPLIT';
      }
    }
    var v = variationValue(flag, variant);
    if (!v.ok) return errorResult(flag.key, 'GENERAL', 'Unknown variation "' + (variant === undefined ? '' : variant) + '"', flag.version);
    var res = { key: flag.key, value: v.value, variant: variant, reason: finalReason, version: flag.version };
    if (ruleIndex !== undefined) {
      res.ruleId = ruleId;
      res.ruleIndex = ruleIndex;
    }
    if (bucket !== undefined) res.bucket = bucket;
    return res;
  }

  function evaluateDefinition(snap, flag, ctx, stack) {
    function off(reason) {
      var v = variationValue(flag, flag.offVariation);
      if (!v.ok) return errorResult(flag.key, 'GENERAL', 'Unknown off variation "' + flag.offVariation + '"', flag.version);
      return { key: flag.key, value: v.value, variant: flag.offVariation, reason: reason, version: flag.version };
    }
    if (!flag.enabled) return off('DISABLED');
    for (var p = 0; p < flag.prerequisites.length; p++) {
      var pre = flag.prerequisites[p];
      var dep = hasOwn(snap.flags, pre.flagKey) ? snap.flags[pre.flagKey] : undefined;
      var ok = false;
      if (dep && stack.indexOf(dep.key) < 0 && stack.length <= MAX_DEPTH) {
        var r = evaluateDefinition(snap, dep, ctx, stack.concat([dep.key]));
        ok = (r.reason === 'TARGETING_MATCH' || r.reason === 'SPLIT' || r.reason === 'DEFAULT') && r.variant !== undefined && pre.variations.indexOf(r.variant) >= 0;
      }
      if (!ok) return off('PREREQUISITE_FAILED');
    }
    var unit = targetingKeyOf(ctx);
    if (flag.targets.length && unit !== undefined) {
      for (var t = 0; t < flag.targets.length; t++) {
        if (flag.targets[t].values.indexOf(unit) >= 0) return serve(flag, { variation: flag.targets[t].variation }, ctx, 'TARGETING_MATCH');
      }
    }
    for (var i = 0; i < flag.rules.length; i++) {
      var rule = flag.rules[i];
      var matched = rule.conditions.length > 0;
      for (var c = 0; c < rule.conditions.length; c++) {
        if (!matchCondition(snap, rule.conditions[c], ctx, 0)) {
          matched = false;
          break;
        }
      }
      if (matched) return serve(flag, rule.serve, ctx, 'TARGETING_MATCH', rule.id, i);
    }
    return serve(flag, flag.fallthrough, ctx, 'DEFAULT');
  }

  /** Evaluates one flag of a config document (or snapshot) for a context. */
  function evaluate(snap, key, ctx) {
    var flag = snap && snap.flags && hasOwn(snap.flags, key) ? snap.flags[key] : undefined;
    if (!flag) return errorResult(key, 'FLAG_NOT_FOUND', 'Flag "' + key + '" was not found');
    if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return errorResult(key, 'INVALID_CONTEXT', 'The context must be an object');
    return evaluateDefinition(snap, flag, ctx, [flag.key]);
  }

  function valueMatchesType(type, value) {
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'string') return typeof value === 'string';
    if (type === 'number') return typeof value === 'number' && isFinite(value);
    return value !== undefined;
  }

  // ------------------------------------------------------------------------------- client

  function merge(a, b) {
    var out = {};
    var k;
    if (a) for (k in a) if (hasOwn(a, k)) out[k] = a[k];
    if (b) for (k in b) if (hasOwn(b, k)) out[k] = b[k];
    return out;
  }

  function unref(timer) {
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function Client(opts) {
    if (!opts || typeof opts.sdkKey !== 'string' || !opts.sdkKey) throw new Error('OpsvornFlags: sdkKey is required');
    var fetchFn = opts.fetch || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) throw new Error('OpsvornFlags: no fetch implementation; pass options.fetch');
    var self = this;
    this.url = String(opts.url || '').replace(TRAILING_SLASHES_RE, '');
    this.sdkKey = opts.sdkKey;
    this.mode = opts.mode === 'local' || opts.mode === 'remote' ? opts.mode : opts.sdkKey.indexOf('vgf_cli_') === 0 ? 'remote' : 'local';
    this.context = opts.context && typeof opts.context === 'object' ? opts.context : {};
    this.streaming = opts.stream !== false;
    this.pollMs = Math.max(5000, opts.pollIntervalMs || 30000);
    this.flushMs = Math.max(1000, opts.flushIntervalMs || 10000);
    this.exposuresOn = opts.exposures !== false;
    this.sampleRate = typeof opts.exposureSampleRate === 'number' ? Math.min(1, Math.max(0, opts.exposureSampleRate)) : 1;
    this.fetchFn = function (url, init) {
      return fetchFn(url, init);
    };
    this.logger = opts.logger === undefined ? (typeof console !== 'undefined' ? console : null) : opts.logger;
    this.config = null;
    this.remote = null;
    this.etag = null;
    this.revision = null;
    this.handlers = {};
    this.counts = new Map();
    this.seenUnits = new Map();
    this.tracked = [];
    this.closed = false;
    this.failures = 0;
    this.stream = null;
    this.timers = [];
    this.loaded = false;
    this.lastError = null;
    this.readyPromise = new Promise(function (resolve, reject) {
      self.resolveReady = resolve;
      self.rejectReady = reject;
    });
    this.readyPromise.catch(function () {});
    this.refresh().then(
      function () {
        self.startUpdates();
      },
      function (err) {
        self.rejectReady(err);
        self.startUpdates();
      },
    );
    this.timers.push(
      unref(
        setInterval(function () {
          self.flush();
        }, this.flushMs),
      ),
    );
    if (typeof document !== 'undefined' && document.addEventListener) {
      this.onHidden = function () {
        if (document.visibilityState === 'hidden') self.flush(true);
      };
      document.addEventListener('visibilitychange', this.onHidden);
    }
  }

  Client.prototype.log = function (level, message) {
    if (this.logger && typeof this.logger[level] === 'function') this.logger[level]('[opsvorn-flags] ' + message);
  };

  Client.prototype.headers = function (extra) {
    return merge({ authorization: 'Bearer ' + this.sdkKey }, extra);
  };

  /** Resolves once flags are loaded; rejects if the first load fails (the client keeps retrying). */
  Client.prototype.ready = function () {
    return this.readyPromise;
  };

  Client.prototype.isReady = function () {
    return this.loaded;
  };

  Client.prototype.on = function (event, fn) {
    (this.handlers[event] = this.handlers[event] || []).push(fn);
    return this;
  };

  Client.prototype.off = function (event, fn) {
    var list = this.handlers[event] || [];
    var i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
    return this;
  };

  Client.prototype.emit = function (event, payload) {
    var list = (this.handlers[event] || []).slice();
    for (var i = 0; i < list.length; i++) {
      try {
        list[i](payload);
      } catch (err) {
        this.log('warn', event + ' handler failed: ' + (err && err.message));
      }
    }
  };

  Client.prototype.markLoaded = function (changed) {
    this.failures = 0;
    this.lastError = null;
    if (!this.loaded) {
      this.loaded = true;
      this.resolveReady(true);
      this.emit('ready', { flagKeys: changed });
    } else if (changed.length) this.emit('change', { flagKeys: changed });
  };

  /** Fetches the latest flags now (the stream or polling normally does this). */
  Client.prototype.refresh = function () {
    var self = this;
    if (this.closed) return Promise.resolve();
    var cond = this.etag ? { 'if-none-match': this.etag } : {};
    var req =
      this.mode === 'local'
        ? this.fetchFn(this.url + '/flags/v1/config', { headers: this.headers(cond) })
        : this.fetchFn(this.url + '/ofrep/v1/evaluate/flags', {
            method: 'POST',
            headers: this.headers(merge({ 'content-type': 'application/json' }, cond)),
            body: JSON.stringify({ context: this.context }),
          });
    return req
      .then(function (res) {
        if (res.status === 304) return;
        if (!res.ok) {
          return res.text().then(function (text) {
            var err = new Error('HTTP ' + res.status + ': ' + text.slice(0, 200));
            err.status = res.status;
            throw err;
          });
        }
        var etag = res.headers.get('etag');
        return res.json().then(function (body) {
          self.etag = etag;
          if (self.mode === 'local') self.applyConfig(body);
          else self.applyRemote(body);
        });
      })
      .catch(function (err) {
        self.lastError = err;
        self.emit('error', err);
        self.log('warn', 'loading flags failed: ' + (err && err.message));
        throw err;
      });
  };

  Client.prototype.applyConfig = function (doc) {
    if (!doc || typeof doc !== 'object' || !doc.flags) return;
    var before = this.config ? this.config.flags : {};
    var changed = [];
    var k;
    for (k in doc.flags) if (hasOwn(doc.flags, k) && (!hasOwn(before, k) || JSON.stringify(before[k]) !== JSON.stringify(doc.flags[k]))) changed.push(k);
    for (k in before) if (hasOwn(before, k) && !hasOwn(doc.flags, k)) changed.push(k);
    // A segment edit can change any flag that uses it.
    if (this.config && !changed.length && JSON.stringify(this.config.segments) !== JSON.stringify(doc.segments || {})) changed = Object.keys(doc.flags);
    this.config = { environment: doc.environment, revision: doc.revision, flags: doc.flags, segments: doc.segments || {} };
    if (typeof doc.revision === 'number') this.revision = doc.revision;
    this.markLoaded(changed);
  };

  Client.prototype.applyRemote = function (body) {
    var next = {};
    var list = (body && body.flags) || [];
    for (var i = 0; i < list.length; i++) if (list[i] && typeof list[i].key === 'string') next[list[i].key] = list[i];
    var before = this.remote || {};
    var changed = [];
    var k;
    for (k in next) if (hasOwn(next, k) && (!hasOwn(before, k) || JSON.stringify(before[k]) !== JSON.stringify(next[k]))) changed.push(k);
    for (k in before) if (hasOwn(before, k) && !hasOwn(next, k)) changed.push(k);
    this.remote = next;
    this.markLoaded(changed);
  };

  Client.prototype.startUpdates = function () {
    var self = this;
    if (this.closed) return;
    if (this.streaming && typeof TextDecoder === 'function') this.openStream();
    else {
      this.timers.push(
        unref(
          setInterval(function () {
            self.refresh().catch(function () {});
          }, this.pollMs),
        ),
      );
    }
  };

  Client.prototype.openStream = function () {
    var self = this;
    if (this.closed) return;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var failed = false;
    this.stream = controller;
    var fail = function (err) {
      if (self.closed || failed) return;
      failed = true;
      self.failures++;
      self.log('debug', 'flag stream interrupted: ' + (err && err.message));
      if (controller) controller.abort();
      // Catch up by polling while the stream is down.
      self.refresh().catch(function () {});
      var delay = Math.min(60000, 1000 * Math.pow(2, Math.min(6, self.failures - 1)));
      self.timers.push(
        unref(
          setTimeout(function () {
            self.openStream();
          }, delay),
        ),
      );
    };
    var headers = { accept: 'text/event-stream' };
    if (this.revision !== null) headers['last-event-id'] = String(this.revision);
    this.fetchFn(this.url + '/flags/v1/stream', { headers: this.headers(headers), signal: controller ? controller.signal : undefined })
      .then(function (res) {
        if (!res.ok || !res.body || typeof res.body.getReader !== 'function') throw new Error('stream HTTP ' + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = '';
        // Each read schedules the next one without chaining promises, so a long-lived stream
        // does not build up an ever longer promise chain.
        var next = function () {
          reader
            .read()
            .then(function (chunk) {
              if (chunk.done) return fail(new Error('stream ended'));
              buf = (buf + decoder.decode(chunk.value, { stream: true })).replace(CRLF_RE, '\n');
              var idx = buf.indexOf('\n\n');
              while (idx >= 0) {
                self.onStreamEvent(buf.slice(0, idx));
                buf = buf.slice(idx + 2);
                idx = buf.indexOf('\n\n');
              }
              next();
            })
            .catch(fail);
        };
        next();
      })
      .catch(fail);
  };

  Client.prototype.onStreamEvent = function (block) {
    var lines = block.split('\n');
    var event = 'message';
    var data = [];
    var id = null;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || line.charAt(0) === ':') continue;
      var colon = line.indexOf(':');
      var field = colon < 0 ? line : line.slice(0, colon);
      var value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.charAt(0) === ' ') value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
      else if (field === 'id') id = value;
    }
    if (event !== 'config' && event !== 'change') return;
    this.failures = 0;
    if (id !== null && isFinite(Number(id))) this.revision = Number(id);
    if (event === 'config' && this.mode === 'local') {
      try {
        this.applyConfig(JSON.parse(data.join('\n')));
      } catch (err) {
        this.log('warn', 'bad config event: ' + (err && err.message));
      }
    } else this.refresh().catch(function () {});
  };

  /** Remote mode: evaluates every flag for this context from now on. */
  Client.prototype.setContext = function (context) {
    this.context = context && typeof context === 'object' ? context : {};
    if (this.mode !== 'remote') return Promise.resolve();
    this.etag = null;
    return this.refresh();
  };

  Client.prototype.getContext = function () {
    return this.context;
  };

  Client.prototype.resolve = function (key, ctx) {
    if (this.mode === 'local') {
      if (!this.config) return null;
      var full = merge(this.context, ctx);
      var r = evaluate(this.config, key, full);
      r.unit = targetingKeyOf(full);
      return r;
    }
    if (!this.remote) return null;
    if (!hasOwn(this.remote, key)) return errorResult(key, 'FLAG_NOT_FOUND', 'Flag "' + key + '" was not found');
    var w = this.remote[key];
    if (w.errorCode) return errorResult(key, w.errorCode, w.errorDetails || w.errorCode);
    var out = { key: key, value: w.value, variant: w.variant, reason: w.reason, unit: targetingKeyOf(this.context) };
    if (w.metadata && w.metadata.version !== undefined) out.version = w.metadata.version;
    return out;
  };

  Client.prototype.details = function (type, key, defaultValue, ctx) {
    var r = this.closed ? null : this.resolve(key, ctx);
    if (!r) return { flagKey: key, value: defaultValue, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY', errorMessage: 'Flags are not loaded yet', flagMetadata: {} };
    var meta = {};
    if (r.version !== undefined) meta.version = r.version;
    if (r.reason === 'ERROR' || r.value === undefined) {
      return { flagKey: key, value: defaultValue, reason: 'ERROR', errorCode: r.errorCode || 'GENERAL', errorMessage: r.errorDetails || 'Evaluation failed', flagMetadata: meta };
    }
    if (!valueMatchesType(type, r.value)) {
      return { flagKey: key, value: defaultValue, variant: r.variant, reason: 'ERROR', errorCode: 'TYPE_MISMATCH', errorMessage: 'Flag "' + key + '" is not a ' + (type === 'json' ? 'JSON value' : type), flagMetadata: meta };
    }
    this.expose(key, r.variant, r.unit);
    return { flagKey: key, value: r.value, variant: r.variant, reason: r.reason, flagMetadata: meta };
  };

  Client.prototype.getBooleanDetails = function (key, defaultValue, ctx) {
    return this.details('boolean', key, defaultValue, ctx);
  };
  Client.prototype.getStringDetails = function (key, defaultValue, ctx) {
    return this.details('string', key, defaultValue, ctx);
  };
  Client.prototype.getNumberDetails = function (key, defaultValue, ctx) {
    return this.details('number', key, defaultValue, ctx);
  };
  Client.prototype.getObjectDetails = function (key, defaultValue, ctx) {
    return this.details('json', key, defaultValue, ctx);
  };
  Client.prototype.getBooleanValue = function (key, defaultValue, ctx) {
    return this.details('boolean', key, defaultValue, ctx).value;
  };
  Client.prototype.getStringValue = function (key, defaultValue, ctx) {
    return this.details('string', key, defaultValue, ctx).value;
  };
  Client.prototype.getNumberValue = function (key, defaultValue, ctx) {
    return this.details('number', key, defaultValue, ctx).value;
  };
  Client.prototype.getObjectValue = function (key, defaultValue, ctx) {
    return this.details('json', key, defaultValue, ctx).value;
  };

  /** Every flag's value for a context, without reporting exposures. */
  Client.prototype.allFlags = function (ctx) {
    var out = {};
    var keys = this.mode === 'local' ? (this.config ? Object.keys(this.config.flags) : []) : this.remote ? Object.keys(this.remote) : [];
    for (var i = 0; i < keys.length; i++) {
      var r = this.resolve(keys[i], ctx);
      if (r && r.reason !== 'ERROR') out[keys[i]] = r.value;
    }
    return out;
  };

  Client.prototype.expose = function (key, variant, unit) {
    if (!this.exposuresOn || variant === undefined) return;
    var k = key + '\u0000' + variant;
    var entry = this.counts.get(k);
    if (!entry) {
      if (this.counts.size >= 5000) return;
      entry = { flagKey: key, variant: variant, count: 0, units: [] };
      this.counts.set(k, entry);
    }
    // Counts are sampled per unit (a unit is always in or always out) and scaled back on flush.
    var sampled = this.sampleRate >= 1 || (unit === undefined ? Math.random() < this.sampleRate : flagHash(unit) / 4294967296 < this.sampleRate);
    if (sampled) entry.count++;
    if (unit !== undefined) {
      var uk = k + '\u0000' + unit;
      if (!this.seenUnits.has(uk)) {
        this.seenUnits.set(uk, true);
        if (this.seenUnits.size > 10000) this.seenUnits.delete(this.seenUnits.keys().next().value);
        if (entry.units.length < 1000) entry.units.push(unit);
      }
    }
  };

  /** Records a custom event for experiment metrics; the unit is the context's targeting key. */
  Client.prototype.track = function (name, options) {
    var o = options || {};
    var unit = targetingKeyOf(merge(this.context, o.context));
    if (!name || unit === undefined) {
      this.log('warn', 'track("' + name + '") needs a targetingKey in the context');
      return;
    }
    if (this.tracked.length >= 5000) return;
    var ev = { name: String(name), unit: unit, ts: Date.now() };
    if (typeof o.value === 'number' && isFinite(o.value)) ev.value = o.value;
    this.tracked.push(ev);
  };

  Client.prototype.post = function (path, body, keepalive) {
    return this.fetchFn(this.url + path, { method: 'POST', headers: this.headers({ 'content-type': 'application/json' }), body: JSON.stringify(body), keepalive: !!keepalive }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
    });
  };

  /** Sends pending exposures and events now; never rejects. */
  Client.prototype.flush = function (keepalive) {
    var self = this;
    var jobs = [];
    if (this.counts.size) {
      var list = [];
      var scale = this.sampleRate > 0 ? 1 / this.sampleRate : 0;
      this.counts.forEach(function (e) {
        var n = Math.round(e.count * scale);
        if (n > 0 || e.units.length) list.push({ flagKey: e.flagKey, variant: e.variant, count: n, units: e.units });
      });
      this.counts = new Map();
      if (list.length) jobs.push(this.post('/flags/v1/exposures', { exposures: list }, keepalive));
    }
    if (this.tracked.length) {
      var events = this.tracked;
      this.tracked = [];
      jobs.push(this.post('/flags/v1/track', { events: events }, keepalive));
    }
    return Promise.all(jobs).then(
      function () {},
      function (err) {
        self.log('debug', 'sending flag events failed: ' + (err && err.message));
      },
    );
  };

  Client.prototype.close = function () {
    if (this.closed) return Promise.resolve();
    var p = this.flush();
    this.closed = true;
    for (var i = 0; i < this.timers.length; i++) {
      clearTimeout(this.timers[i]);
      clearInterval(this.timers[i]);
    }
    this.timers = [];
    if (this.stream) this.stream.abort();
    if (this.onHidden) document.removeEventListener('visibilitychange', this.onHidden);
    return p;
  };

  // ------------------------------------------------------------------------- OpenFeature

  function ProviderEvents() {
    this.map = {};
  }
  ProviderEvents.prototype.addHandler = function (type, fn) {
    (this.map[type] = this.map[type] || []).push(fn);
  };
  ProviderEvents.prototype.removeHandler = function (type, fn) {
    var l = this.map[type] || [];
    var i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  };
  ProviderEvents.prototype.removeAllHandlers = function (type) {
    if (type) this.map[type] = [];
    else this.map = {};
  };
  ProviderEvents.prototype.getHandlers = function (type) {
    return (this.map[type] || []).slice();
  };
  ProviderEvents.prototype.emit = function (type, details) {
    var l = this.getHandlers(type);
    for (var i = 0; i < l.length; i++) l[i](details || {});
  };

  function resolution(d) {
    var r = { value: d.value, reason: d.reason, flagMetadata: d.flagMetadata };
    if (d.variant !== undefined) r.variant = d.variant;
    if (d.errorCode) {
      r.errorCode = d.errorCode;
      r.errorMessage = d.errorMessage;
    }
    return r;
  }

  /**
   * OpenFeature provider for @openfeature/server-sdk and @openfeature/web-sdk:
   *   OpenFeature.setProvider(new OpsvornFlags.OpenFeatureProvider({ url, sdkKey }));
   */
  function OpenFeatureProvider(clientOrOptions) {
    var self = this;
    this.client = clientOrOptions instanceof Client ? clientOrOptions : new Client(clientOrOptions);
    this.metadata = { name: 'Opsvorn' };
    this.hooks = [];
    this.events = new ProviderEvents();
    this.client.on('change', function (e) {
      self.events.emit('PROVIDER_CONFIGURATION_CHANGED', { flagsChanged: e.flagKeys });
    });
  }
  OpenFeatureProvider.prototype.initialize = function (context) {
    if (context && this.client.mode === 'remote') return this.client.setContext(context);
    return this.client.ready().then(function () {});
  };
  OpenFeatureProvider.prototype.onContextChange = function (oldContext, newContext) {
    return this.client.setContext(newContext);
  };
  OpenFeatureProvider.prototype.onClose = function () {
    return this.client.close();
  };
  OpenFeatureProvider.prototype.resolveBooleanEvaluation = function (key, defaultValue, context) {
    return resolution(this.client.getBooleanDetails(key, defaultValue, context));
  };
  OpenFeatureProvider.prototype.resolveStringEvaluation = function (key, defaultValue, context) {
    return resolution(this.client.getStringDetails(key, defaultValue, context));
  };
  OpenFeatureProvider.prototype.resolveNumberEvaluation = function (key, defaultValue, context) {
    return resolution(this.client.getNumberDetails(key, defaultValue, context));
  };
  OpenFeatureProvider.prototype.resolveObjectEvaluation = function (key, defaultValue, context) {
    return resolution(this.client.getObjectDetails(key, defaultValue, context));
  };
  OpenFeatureProvider.prototype.track = function (name, context, details) {
    this.client.track(name, { context: context, value: details && details.value });
  };

  /** Span attributes linking telemetry to the variant served: { "feature_flag.<key>": variant }. */
  function spanAttributes(details) {
    var out = {};
    if (details && details.variant !== undefined) out['feature_flag.' + details.flagKey] = details.variant;
    return out;
  }

  var OpsvornFlags = {
    VERSION: VERSION,
    createClient: function (options) {
      return new Client(options);
    },
    Client: Client,
    OpenFeatureProvider: OpenFeatureProvider,
    evaluate: evaluate,
    hash: flagHash,
    bucket: flagBucket,
    spanAttributes: spanAttributes,
  };

  root.OpsvornFlags = OpsvornFlags;
  if (typeof module === 'object' && module && module.exports) module.exports = OpsvornFlags;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
