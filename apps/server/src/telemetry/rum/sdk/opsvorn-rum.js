// Opsvorn RUM browser SDK: sessions, views, Core Web Vitals, errors, resources, actions and long
// tasks, batched to the Opsvorn intake. Dependency-free. The server minifies this file for
// /rum/v1/sdk.js (keep to the conventions listed in ../sdk.ts); the output drops unused catch
// bindings, so it needs ES2019 browsers (Chrome/Edge 79+, Firefox 58+, Safari 11.1+). Every entry
// point (public API, listeners, observers, timers and the patched fetch/XHR/history) is guarded, so
// the SDK never throws into the host page. Wire format: ../wire.ts.
//
//   <script src="https://opsvorn.example.com/rum/v1/sdk.js"></script>
//   <script>OpsvornRum.init({ token: 'vrc_...', service: 'shop-web', env: 'prod', version: '1.4.2',
//     traceOrigins: ['https://api.example.com', 'https://*.example.net'], sessionSampleRate: 100 })</script>
//
// Events go to the "events" endpoint next to the script URL unless `endpoint` is given (required
// when the SDK is bundled from /rum/v1/sdk.mjs or served from another path).
(function (root, undefined) {
  'use strict';
  if (!root || root.OpsvornRum) return;

  var VERSION = '1.0.0';
  var KEY = '_opsvorn_rum_s';
  // Sessions end after 15 min without activity and last 4 h at most.
  var TIMEOUT = 9e5;
  var MAX_SESSION = 1.44e7;
  var INITIAL = 'initial_load';
  var ROUTE = 'route_change';
  // Largest request body in characters (sendBeacon and keepalive fetch allow 64 KB).
  var CHUNK = 6e4;
  // Query and fragment parameters whose values never leave the page.
  var SECRET = /token|passw|pwd|secret|api.?key|jwt|signature|credential|session|^(?:key|code|auth|authorization|sid|sig|otp)$/i;
  // A static resource's kind comes from its extension, else from its initiator.
  var EXT = /\.(?:(m?js)|(css)|(png|jpe?g|gif|svg|webp|avif|ico|bmp)|(woff2?|ttf|otf|eot)|(mp4|webm|ogg|mp3|wav|m4a|mov))$/;
  var EXT_KINDS = ['script', 'css', 'image', 'font', 'media'];
  var INITIATOR_KINDS = { img: 'image', script: 'script', link: 'css', video: 'media', audio: 'media', iframe: 'document' };
  // Elements a click is about: the nearest one around the target, else the target itself.
  var CLICKABLE = 'a,button,input,select,summary,label,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch]';

  var doc = root.document;
  var nav = root.navigator || {};
  var loc = root.location;
  var perf = root.performance;
  var origFetch = root.fetch;
  var round = Math.round;
  var T0 = Date.now();
  var SRC = '';
  try {
    T0 = round((perf && (perf.timeOrigin || (perf.timing && perf.timing.navigationStart))) || T0);
    SRC = (doc && doc.currentScript && doc.currentScript.src) || root.__OPSVORN_RUM_SRC__ || '';
  } catch (e) {}

  var cfg; // init options
  var beforeSend;
  var cur; // session
  var view; // current view
  var queue = [];
  var endpoint;
  var base; // the endpoint's directory: requests below it are the SDK's own
  var mem; // the session, when localStorage is unavailable
  var user;
  var context;
  var synthetic;
  var click; // the last click, held for a second to fold repeats into one action
  var touched = 0;
  var hiddenAt = Infinity;
  var busy;
  // Session Replay: share of sessions recorded, started manually, forced, stopped, recorder state.
  var replayRate = 0;
  var replayManual = false;
  var replayStarted = false;
  var replayForce = false;
  var replayOff = false;
  var replayLoading = false;
  var replaySrc;
  var replayHook;
  // Page activity for loading time: last DOM mutation or request end, start times of open requests.
  var act = { last: 0, reqs: [] };

  // ---------------------------------------------------------------- helpers

  var now = () => Date.now();
  var at = (rel) => round(T0 + rel);
  var isFn = (f) => typeof f == 'function';
  var guard = (fn) =>
    function () {
      try {
        return fn.apply(this, arguments);
      } catch (e) {}
    };
  var on = (target, type, fn, opts) => {
    try {
      target.addEventListener(type, guard(fn), opts || true);
    } catch (e) {}
  };
  var later = (fn, ms) => setTimeout(guard(fn), ms);
  var clip = (s, n) => (s == null ? '' : String(s)).slice(0, n);
  var opt = (s) => (s == null ? undefined : String(s));
  var str = (v) => {
    try {
      return typeof v == 'string' ? v : JSON.stringify(v) || String(v);
    } catch (e) {
      return String(v);
    }
  };
  var copy = (v) => (v && typeof v == 'object' ? Object.assign({}, v) : undefined);
  // Random lowercase hex id, never all zeros (invalid as a trace or span id).
  var hex = (bytes) => {
    var s = Array.from(root.crypto.getRandomValues(new Uint8Array(bytes)), (b) => (b + 256).toString(16).slice(1)).join('');
    return /^0+$/.test(s) ? hex(bytes) : s;
  };
  var abs = (url) => {
    try {
      return new URL(url, loc.href).href;
    } catch (e) {
      return String(url);
    }
  };
  var internal = (url) => !!base && String(url).indexOf(base) == 0;
  var navEntry = () => {
    try {
      return perf.getEntriesByType('navigation')[0];
    } catch (e) {}
  };
  var icount = () => (perf && perf.interactionCount) || 0;

  // FNV-1a, shared with the server so that both sampling decisions agree.
  var fnv = (s) => {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  var sampled = (id, rate) => rate >= 100 || (rate > 0 && fnv(id) % 1e4 < round(rate * 100));

  // Drops URL credentials and replaces the values of sensitive query/fragment parameters.
  var redact = (url) =>
    String(url)
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\/?#@]*@/i, '$1')
      .replace(/([?&#;])([^=&#;]*)=[^&#;]*/g, (m, sep, k) => (SECRET.test(k) ? sep + k + '=[redacted]' : m));

  // W3C trace context for requests to traceOrigins: origins or URL prefixes ("*." matches any
  // subdomains) and RegExps.
  var traceparent = (traceId, spanId) => '00-' + traceId + '-' + spanId + '-01';
  var traceMatch = (url, list) =>
    [].concat(list || []).some((o) => {
      try {
        return o.test
          ? o.test(url)
          : RegExp(
              '^' +
                String(o)
                  .replace(/\/+$/, '')
                  .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                  .replace(/\\\*\\\./g, '([a-z0-9-]+\\.)+') +
                '(?=[/?#]|$)',
              'i',
            ).test(url);
      } catch (e) {}
    });

  // ---------------------------------------------------------------- sessions

  // A stored session is "id|created|last activity|sampled".
  var parseSession = (raw) => {
    var p = typeof raw == 'string' ? raw.split('|') : [];
    var s = { id: p[0], created: +p[1], last: +p[2], sampled: p[3] == '1' };
    return /^[0-9a-f]{32}$/.test(s.id) && s.created > 0 && s.last >= s.created && s;
  };
  var sessionAt = (s, t) => !!s && t - s.last < TIMEOUT && t - s.created < MAX_SESSION && t > s.created - 6e4;
  var load = () => {
    try {
      return root.localStorage.getItem(KEY) || mem;
    } catch (e) {
      return mem;
    }
  };
  var save = (s) => {
    mem = [s.id, s.created, s.last, s.sampled ? 1 : 0].join('|');
    try {
      root.localStorage.setItem(KEY, mem);
    } catch (e) {}
  };
  // The live session, shared by the tabs of the origin. Activity extends it, or starts a new one
  // once it has expired; without activity an expired session yields nothing and events are dropped.
  var session = (active) => {
    var t = now();
    var s = parseSession(load());
    if (!sessionAt(s, t)) {
      if (!active) return;
      s = { id: hex(16), created: t, last: 0 };
      s.sampled = !!synthetic || sampled(s.id, cfg.rate);
    }
    if (active && t - s.last >= 1e3) {
      s.last = t;
      save(s);
    }
    cur = s;
    if (view && view.sid != s.id) {
      var prev = view.ctx.url;
      endView();
      newView(undefined, ROUTE, 0, prev);
    }
    return s;
  };
  var activity = () => {
    var t = now();
    if (t - touched >= 1e3) {
      touched = t;
      session(true);
    }
  };

  // ---------------------------------------------------------------- views

  var routeKey = () => {
    var h = loc.hash || '';
    return loc.pathname + (h.charAt(1) == '/' ? h.split('?')[0] : '');
  };
  var newView = (name, type, start, referrer) => {
    var t = now();
    var v = (view = {
      id: hex(16),
      sid: cur.id,
      ok: cur.sampled,
      start: round(start || t),
      created: t,
      type: type,
      initial: type == INITIAL,
      key: routeKey(),
      ctx: { url: redact(loc.href), name: name, referrer: referrer && redact(referrer) },
      n: {},
      dirty: true,
      cls: { v: 0 },
      inp: {},
      ic: icount(),
    });
    measureLoading(v);
    loadReplay();
  };
  // A view can be renamed (OpsvornRum.startView) until it is first sent: within a second of its
  // start, or until the app names the initial view when views are tracked manually.
  var renamable = (v) => {
    var age = now() - v.created;
    return !v.flushed && (age < 1e3 || (cfg.manual && v.initial && !v.ctx.name && age < 1e4));
  };
  var event = (type, ts, v, body) => Object.assign({ type: type, ts: round(ts), session_id: v.sid, view_id: v.id, view: v.ctx }, body);
  var viewEvent = (v, final) => {
    var vitals = v.vitals || final;
    return event('view', v.start, v, {
      loading_type: v.type,
      active: !final,
      time_spent: Math.min(864e5, Math.max(0, now() - v.start)),
      loading_time: v.lt,
      ttfb: v.ttfb,
      fcp: v.fcp,
      lcp: v.lcpFinal ? v.lcp : undefined,
      cls: vitals ? round(v.cls.v * 1e4) / 1e4 : undefined,
      inp: vitals ? inpValue(v.inp, icount() - v.ic) : undefined,
    });
  };
  var finalizeLcp = (v) => {
    if (v && v.lcp != null && !v.lcpFinal) v.lcpFinal = v.dirty = true;
  };
  var endView = () => {
    var v = view;
    if (!v) return;
    view = undefined;
    flushClick();
    if (v.lcp != null) v.lcpFinal = true;
    if (v.ok) enqueue(viewEvent(v, true));
  };
  var route = (name) => {
    var prev = view && view.ctx.url;
    endView();
    session(true);
    if (!view) newView(name, ROUTE, 0, prev);
  };
  var startView = (name) => {
    var v = view;
    if (!cfg) return;
    name = clip(name, 200) || undefined;
    if (v && renamable(v)) {
      v.ctx.name = name;
      v.ctx.url = redact(loc.href);
      v.key = routeKey();
    } else route(name);
  };
  var checkRoute = () => {
    if (cfg && view && !cfg.manual && routeKey() != view.key) route();
  };

  // Loading time: until the page settles (no DOM mutation and no open request for 100 ms), and for
  // the initial load no earlier than the load event. Unknown if it does not settle in time.
  var measureLoading = (v) => {
    var tick = () => {
      var t = now();
      var nt = v.initial && navEntry();
      if (view !== v || t - v.created > (v.initial ? 3e4 : 1e4)) return;
      if ((v.initial && !(nt && nt.loadEventEnd > 0)) || act.reqs.some((s) => t - s < 1e4) || t - act.last < 100) return later(tick, 100);
      if (v.initial || act.last >= v.created) {
        v.lt = round(Math.max(act.last ? act.last - v.start : 0, nt ? nt.loadEventEnd : 0));
        v.dirty = true;
      }
    };
    later(tick, 100);
  };

  // ---------------------------------------------------------------- web vitals

  // CLS: the largest session window (shifts < 1 s apart, window < 5 s), ignoring shifts after input.
  var clsAdd = (s, e) => {
    var t = e.startTime;
    if (!e.hadRecentInput) {
      if (s.c && t - s.l < 1e3 && t - s.f < 5e3) s.c += e.value;
      else {
        s.c = e.value;
        s.f = t;
      }
      s.l = t;
      if (s.c > s.v) s.v = s.c;
    }
    return s.v;
  };
  // INP: the longest interaction (by interactionId), ignoring one outlier per 50 interactions.
  var inpAdd = (s, e) => {
    var id = e.interactionId;
    if (id) s[id] = Math.max(s[id] || 0, e.duration);
  };
  var inpValue = (s, count) => {
    var l = Object.values(s).sort((a, b) => b - a);
    return l.length ? round(l[Math.min(l.length - 1, Math.floor((count > 0 ? count : l.length) / 50))]) : undefined;
  };
  var observe = (type, fn, threshold) => {
    try {
      var P = root.PerformanceObserver;
      if (P && (P.supportedEntryTypes || []).indexOf(type) >= 0) new P((list) => list.getEntries().forEach(guard(fn))).observe({ type: type, buffered: true, durationThreshold: threshold });
    } catch (e) {}
  };
  // CLS and INP are reported with view updates once the page has been hidden, and at the view end.
  var vital = (add, key) => (e) => {
    var v = view;
    if (v) {
      add(v[key], e);
      if (v.vitals) v.dirty = true;
    }
  };
  var observeVitals = () => {
    observe('largest-contentful-paint', (e) => {
      var v = view;
      if (v && v.initial && !v.lcpFinal && e.startTime < hiddenAt) v.lcp = round(e.startTime);
    });
    observe('paint', (e) => {
      var v = view;
      if (v && v.initial && e.name == 'first-contentful-paint' && e.startTime < hiddenAt) {
        v.fcp = round(e.startTime);
        v.dirty = true;
      }
    });
    observe('layout-shift', vital(clsAdd, 'cls'));
    observe('event', vital(inpAdd, 'inp'), 40);
    observe('first-input', vital(inpAdd, 'inp'));
  };

  // ---------------------------------------------------------------- events and transport

  // At most 200 actions and 100 events of each other type per view; fetch/XHR resources ("api")
  // and static assets are capped apart.
  var record = (type, body, ts, cap, v) => {
    var s = cfg && session(false);
    v = v || view;
    cap = cap || type;
    if (!s || !v || !v.ok || v.sid != s.id || (v.n[cap] = (v.n[cap] || 0) + 1) > (cap == 'action' ? 200 : 100)) return;
    v.dirty = true;
    enqueue(event(type, ts || now(), v, body));
  };
  var enqueue = (ev) => {
    try {
      if (beforeSend && beforeSend(ev) === false) return;
    } catch (e) {}
    // The queue only grows past 50 events while offline; beyond 1000 new events are dropped.
    if (queue.length < 1e3 && queue.push(ev) == 50) later(flush, 0);
  };
  var flush = (force, beacon) => {
    var v = view;
    var parts = [];
    var size = 0;
    if (!cfg || (v && !force && renamable(v))) return;
    if (v) {
      v.flushed = true;
      if (v.dirty && v.ok) {
        v.dirty = false;
        enqueue(viewEvent(v));
      }
    }
    if (!queue.length || (!beacon && nav.onLine === false)) return;
    queue.splice(0).forEach((ev) => {
      try {
        var j = JSON.stringify(ev);
      } catch (e) {
        return;
      }
      if (parts.length && (size + j.length > CHUNK || parts.length >= 500)) {
        post(parts, beacon);
        parts = [];
        size = 0;
      }
      parts.push(j);
      size += j.length + 1;
    });
    if (parts.length) post(parts, beacon);
  };
  var post = (parts, beacon, retried) => {
    var body =
      JSON.stringify({
        sent_at: now(),
        sdk: 'opsvorn-rum-js/' + VERSION,
        service: cfg.service,
        env: cfg.env,
        version: cfg.version,
        user: user,
        // Synthetic test runs also tag the session with their test and result ids.
        context: synthetic && synthetic.testId ? Object.assign({}, context, { synthetics: synthetic }) : context,
        synthetic: !!synthetic,
      }).slice(0, -1) +
      ',"events":[' +
      parts.join(',') +
      ']}';
    var retry = () => retried || later(() => post(parts, 0, 1), 3e3);
    try {
      if (beacon && nav.sendBeacon(endpoint, body)) return;
    } catch (e) {}
    if (isFn(origFetch)) {
      origFetch
        // A string body goes out as text/plain, a CORS-simple request that needs no preflight.
        // keepalive lets a batch in flight survive the user navigating away (the retry goes
        // without it, in case the browser's keepalive quota was the problem).
        .call(root, endpoint, { method: 'POST', body: body, keepalive: !retried && body.length < CHUNK })
        .then(
          guard((r) => /^(5..|429|408)$/.test(r.status) && retry()),
          guard(retry),
        );
    }
  };

  // ---------------------------------------------------------------- errors

  var errorFrom = (err) =>
    err && typeof err == 'object' && ('message' in err || 'stack' in err)
      ? { message: clip(err.message || str(err), 2e3), type: clip(err.name, 200), stack: clip(err.stack, 16e3) }
      : { message: clip(str(err), 2e3) };
  var addErr = (e, source, handling, attrs, v) => {
    var c = click;
    // An error within a second of a click makes it an error click.
    if (c && now() - c.t < 1e3) c.err = true;
    e.source = source;
    e.handling = handling || 'unhandled';
    record('error', { error: e, attributes: attrs }, 0, 0, v);
  };
  var trackErrors = () => {
    on(root, 'error', (ev) => {
      var t = ev.target;
      // Failed resource loads reach capturing listeners too: they are reported as resources.
      if (t && t.nodeType) return;
      var e = errorFrom(ev.error || ev.message || 'Script error.');
      if (!e.stack && ev.filename) e.stack = 'at ' + ev.filename + ':' + ev.lineno + ':' + ev.colno;
      addErr(e, 'source');
    });
    on(root, 'unhandledrejection', (ev) => {
      var r = ev.reason;
      var e = errorFrom(r);
      if (!(r instanceof Error)) e.message = 'Unhandled rejection: ' + e.message;
      e.type = e.type || 'UnhandledRejection';
      addErr(e, 'source');
    });
  };
  var trackConsole = () => {
    var c = root.console;
    var orig = c && c.error;
    if (isFn(orig)) {
      c.error = function () {
        if (!busy) {
          busy = true;
          try {
            var args = [].slice.call(arguments);
            var err = args.find((a) => a instanceof Error);
            addErr({ message: clip(args.map((a) => (a instanceof Error ? a.message : str(a))).join(' '), 2e3) || 'console.error', type: err && clip(err.name, 200), stack: err && clip(err.stack, 16e3) }, 'console', 'handled');
          } catch (e) {}
          busy = false;
        }
        return orig.apply(this, arguments);
      };
    }
  };

  // ---------------------------------------------------------------- resources

  var reqStart = (kind, method, url) => {
    var s = cfg && session(false);
    var r;
    url = abs(url);
    if (!cfg || internal(url)) return;
    r = { kind: kind, method: String(method || 'GET').toUpperCase(), url: url, start: now(), v: view };
    act.reqs.push(r.start);
    if (s && s.sampled && traceMatch(url, cfg.traceOrigins)) {
      r.trace = hex(16);
      r.span = hex(8);
    }
    return r;
  };
  // status: undefined when unknown (opaque response), 0 for a network failure.
  var reqEnd = (r, status, size, aborted) => {
    var i = act.reqs.indexOf(r.start);
    var url = redact(r.url);
    if (i >= 0) act.reqs.splice(i, 1);
    act.last = now();
    if (aborted) return;
    if (cfg.resources) record('resource', { resource: { type: r.kind, method: r.method, url: url, status: status, duration: now() - r.start, size: size, trace_id: r.trace, span_id: r.span } }, r.start, 'api', r.v);
    if (status === 0 || status >= 500) {
      addErr(
        {
          message: r.method + ' ' + url.split('?')[0] + ' failed: ' + (status || 'network error'),
          type: status ? 'HttpError' : 'NetworkError',
          resource: { method: r.method, url: url, status: status, trace_id: r.trace, span_id: r.span },
        },
        'network',
        0,
        0,
        r.v,
      );
    }
  };
  var patchFetch = () => {
    if (!isFn(origFetch)) return;
    root.fetch = function (input, init) {
      var r;
      var p;
      try {
        var i = init || {};
        var req = input instanceof Request;
        r = reqStart('fetch', i.method || (req && input.method), req ? input.url : input);
        if (r && r.trace) {
          if ((i.mode || (req && input.mode)) == 'no-cors') r.trace = r.span = undefined;
          else {
            var h = new Headers(i.headers || (req ? input.headers : undefined));
            h.set('traceparent', traceparent(r.trace, r.span));
            init = Object.assign({}, init, { headers: h });
          }
        }
      } catch (e) {
        if (r) r.trace = r.span = undefined;
      }
      p = origFetch.call(root, input, init);
      if (r) {
        p.then(
          guard((res) => reqEnd(r, res.type == 'opaque' ? undefined : res.status, +res.headers.get('content-length') || undefined)),
          guard((err) => reqEnd(r, 0, undefined, err && err.name == 'AbortError')),
        );
      }
      return p;
    };
  };
  var patchXhr = () => {
    var P = root.XMLHttpRequest && root.XMLHttpRequest.prototype;
    var open = P && P.open;
    var send = P && P.send;
    if (!P) return;
    P.open = function (method, url) {
      this.__opsvorn = [method, url];
      return open.apply(this, arguments);
    };
    P.send = function () {
      var x = this;
      var q = x.__opsvorn;
      try {
        var r = q && reqStart('xhr', q[0], q[1]);
        if (r) {
          if (r.trace) {
            try {
              x.setRequestHeader('traceparent', traceparent(r.trace, r.span));
            } catch (e) {
              r.trace = r.span = undefined;
            }
          }
          on(x, 'abort', () => {
            r.aborted = true;
          });
          on(x, 'loadend', () => {
            var m = /content-length:\s*(\d+)/i.exec(x.getAllResponseHeaders());
            reqEnd(r, x.status, m ? +m[1] : undefined, r.aborted);
          });
        }
      } catch (e) {}
      return send.apply(this, arguments);
    };
  };
  var onResource = (e) => {
    var it = e.initiatorType;
    var m = EXT.exec(e.name.split(/[?#]/)[0].toLowerCase());
    if (/^(fetch|xmlhttprequest|beacon)$/.test(it) || internal(e.name)) return;
    record('resource', { resource: { type: m ? EXT_KINDS[m.slice(1).findIndex(Boolean)] : INITIATOR_KINDS[it] || 'other', url: redact(e.name), status: e.responseStatus || undefined, duration: round(e.duration), size: e.transferSize || e.encodedBodySize || undefined } }, at(e.startTime));
  };

  // ---------------------------------------------------------------- actions

  var interactive = (el) => (el.closest && el.closest(CLICKABLE)) || el;
  // A readable name for a clicked element: data-opsvorn-action, aria-label, text, title, alt...
  // Input values are never used, except as a button's own label.
  var actionName = (el) => {
    var n = (el.closest && el.closest('[data-opsvorn-action]')) || interactive(el);
    var a = (k) => n.getAttribute(k);
    var s = a('data-opsvorn-action') || a('aria-label') || (n.tagName == 'INPUT' && /^(button|submit|reset)$/i.test(n.type) && n.value) || n.textContent || a('title') || a('alt') || a('placeholder') || a('name');
    return clip(String(s || '').slice(0, 400).replace(/\s+/g, ' ').trim(), 100) || String(n.tagName || 'element').toLowerCase();
  };
  var describe = (el) => {
    var c = typeof el.className == 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return clip(String(el.tagName || '').toLowerCase() + (el.id ? '#' + el.id : '') + (c ? '.' + c : ''), 300);
  };
  // Rage click: three clicks on the same target within a second.
  var rage = (times) => times.some((t, i) => i > 1 && t - times[i - 2] <= 1e3);
  var onClick = (ev) => {
    var el = ev.target;
    var t = now();
    var c = click;
    if (el && el.nodeType != 1) el = el.parentElement;
    if (!el || !view) return;
    el = interactive(el);
    if (c && c.el === el && t - c.t < 1e3) {
      c.times.push(t);
      clearTimeout(c.timer);
    } else {
      flushClick();
      c = click = { el: el, name: actionName(el), target: describe(el), times: [t], v: view };
    }
    c.t = t;
    c.timer = later(flushClick, 1e3);
  };
  var flushClick = () => {
    var c = click;
    var f = [];
    if (!c) return;
    click = undefined;
    clearTimeout(c.timer);
    if (rage(c.times)) f.push('rage_click');
    if (c.err) f.push('error_click');
    record('action', { action: { type: 'click', name: c.name, target: c.target, count: c.times.length, frustration: f } }, c.times[0], 0, c.v);
  };

  // ---------------------------------------------------------------- session replay

  // The Session Replay recorder (replay.js next to this script) is loaded for sessions sampled for
  // replay. It follows the live session and view through the hook (../../replay/sdk/opsvorn-replay.js).
  // Synthetic browser checks are recorded whenever replay is on, as the intake expects.
  var replayOn = () =>
    !!cur && cur.sampled && !replayOff && (replayForce || ((!replayManual || replayStarted) && (synthetic ? replayRate > 0 : sampled('r' + cur.id, replayRate))));
  var loadReplay = guard(() => {
    var R = root.OpsvornReplay;
    var s;
    if (!replayHook) return;
    if (R) R.attach(replayHook);
    else if (replayOn() && !replayLoading) {
      replayLoading = true;
      s = doc.createElement('script');
      s.src = replaySrc;
      s.async = true;
      s.onload = loadReplay;
      (doc.head || doc.documentElement).appendChild(s);
    }
  });

  // ---------------------------------------------------------------- init

  var init = (o) => {
    var rate;
    var nt;
    var h = root.history;
    if (cfg || !o || !o.token || !doc || !loc) return;
    // By default events go to the "events" endpoint next to the script (…/rum/v1/sdk.js).
    endpoint = String(o.endpoint || SRC.replace(/sdk\.m?js([?#].*)?$/, 'events'));
    if (endpoint == SRC) return;
    base = endpoint.replace(/[^/]*([?#].*)?$/, '');
    endpoint += (endpoint.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(o.token);
    rate = parseFloat(o.sessionSampleRate);
    cfg = {
      service: opt(o.service),
      env: opt(o.env),
      version: opt(o.version),
      traceOrigins: o.traceOrigins,
      rate: isNaN(rate) ? 100 : rate,
      manual: o.trackViewsManually,
      resources: o.trackResources !== false,
    };
    beforeSend = isFn(o.beforeSend) && o.beforeSend;
    replayRate = parseFloat(o.sessionReplaySampleRate) || 0;
    replayManual = !!o.startSessionReplayRecordingManually;
    replaySrc = String(o.replayScriptUrl || base + 'replay.js');
    replayHook = {
      version: VERSION,
      url: endpoint,
      opts: o,
      // The view being recorded, and whether to record it: never changes the SDK's state.
      state: guard(() => {
        var s = parseSession(load());
        var v = view;
        return v && { id: v.sid, view: v.id, url: v.ctx.url, name: v.ctx.name, on: !!s && s.id == v.sid && sessionAt(s, now()) && replayOn() };
      }),
    };
    synthetic = root.__OPSVORN_SYNTHETICS__ || /opsvorn[ -]synthetics/i.test(nav.userAgent);
    if (doc.visibilityState == 'hidden') hiddenAt = 0;

    session(true);
    newView(undefined, INITIAL, T0, doc.referrer);
    nt = navEntry();
    if (nt && nt.responseStart > 0) view.ttfb = round(nt.responseStart);
    try {
      new root.MutationObserver(() => {
        act.last = now();
      }).observe(doc, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
    observeVitals();
    if (cfg.resources) observe('resource', onResource);
    if (o.trackLongTasks !== false) observe('longtask', (e) => record('long_task', { long_task: { duration: round(e.duration) } }, at(e.startTime)));
    trackErrors();
    if (o.captureConsoleErrors) trackConsole();
    patchFetch();
    patchXhr();

    ['pushState', 'replaceState'].forEach((m) => {
      var orig = h && h[m];
      if (isFn(orig)) {
        h[m] = function () {
          var res = orig.apply(this, arguments);
          guard(checkRoute)();
          return res;
        };
      }
    });
    on(root, 'popstate', checkRoute);
    on(root, 'hashchange', checkRoute);
    // Browsers treat document-level touch listeners as passive; scroll is not cancelable.
    ['click', 'keydown', 'scroll', 'touchstart'].forEach((type) => on(doc, type, activity));
    on(doc, 'click', onClick);
    // LCP stops at the first interaction.
    ['pointerdown', 'keydown'].forEach((type) => on(doc, type, () => finalizeLcp(view)));
    on(doc, 'visibilitychange', () => {
      var v = view;
      if (doc.visibilityState == 'hidden') {
        hiddenAt = Math.min(hiddenAt, perf && perf.now ? perf.now() : now() - T0);
        flushClick();
        if (v) {
          finalizeLcp(v);
          v.vitals = v.dirty = true;
        }
        flush(true, true);
      } else activity();
    });
    on(root, 'pagehide', () => {
      endView();
      flush(true, true);
    });
    on(root, 'pageshow', (e) => {
      if (e.persisted) {
        session(true);
        if (!view) newView(undefined, ROUTE, 0);
      }
    });
    setInterval(guard(flush), 5e3);
  };

  root.OpsvornRum = {
    version: VERSION,
    init: guard(init),
    startView: guard(startView),
    addAction: guard((name, attrs) => record('action', { action: { type: 'custom', name: clip(name, 200) || 'custom' }, attributes: copy(attrs) })),
    addError: guard((err, attrs) => {
      if (cfg) addErr(errorFrom(err), 'custom', 'handled', copy(attrs));
    }),
    setUser: guard((u) => {
      user = u ? { id: opt(u.id), name: opt(u.name), email: opt(u.email) } : undefined;
    }),
    clearUser: () => {
      user = undefined;
    },
    setGlobalContext: guard((attrs) => {
      context = copy(attrs);
    }),
    getSessionId: guard(() => cfg && (session(false) || {}).id),
    flush: guard(() => flush(true)),
    startSessionReplayRecording: guard((o) => {
      if (!cfg) return;
      replayStarted = true;
      replayOff = false;
      replayForce = !!(o && o.force);
      loadReplay();
    }),
    stopSessionReplayRecording: guard(() => {
      replayOff = true;
      loadReplay();
    }),
    /*@test*/
    _internal: {
      fnv: fnv,
      sampled: sampled,
      parseSession: parseSession,
      sessionAt: sessionAt,
      clsAdd: clsAdd,
      inpAdd: inpAdd,
      inpValue: inpValue,
      traceparent: traceparent,
      traceMatch: traceMatch,
      redact: redact,
      actionName: actionName,
      describe: describe,
      rage: rage,
    },
    /*@end*/
  };
})(this || globalThis);
