// Opsvorn Session Replay recorder. The RUM SDK (../../rum/sdk/opsvorn-rum.js) loads it on demand for
// sessions sampled for replay; it then follows the SDK's session and view through the hook the SDK
// passes to OpsvornReplay.attach. It records the page as a full DOM snapshot at the start of every
// view, followed by incremental changes: DOM mutations, pointer moves, clicks, scrolls, form input,
// viewport and visibility changes, stylesheet rule changes and console warnings and errors, sent
// in gzip-compressed segments to the "replay" endpoint next to the RUM "events" endpoint.
//
// Privacy rules apply in the browser, before anything leaves the page:
//   - defaultPrivacyLevel (a RUM init option): 'allow' records text as shown, 'mask-user-input'
//     (the default) masks form values and editable content, 'mask' masks all text and images;
//   - data-opsvorn-privacy="allow|mask-user-input|mask|hide" on an element sets the level of its
//     subtree; 'hide' records an empty placeholder of the element's size instead;
//   - password, payment card, one-time code and similar fields are always masked, payment card
//     numbers (Luhn-checked) are masked everywhere, scripts, iframes and canvases are never
//     recorded, event handler attributes are dropped and secret URL parameters are redacted.
//
// Same conventions and minifier as the RUM SDK (see ../../rum/sdk.ts). Every entry point is
// guarded, so the recorder never throws into the host page. Format: ../../../shared/replay.ts.
(function (root, undefined) {
  'use strict';
  if (!root || root.OpsvornReplay) return;

  var VERSION = '1.0.0';
  var LEVELS = ['allow', 'mask-user-input', 'mask', 'hide'];
  // Characters buffered before a segment is sent; segments are also sent every FLUSH ms.
  var MAX_BUFFER = 3e5;
  var FLUSH = 5e3;
  // Largest body for sendBeacon and keepalive requests (browsers allow 64 KB).
  var BEACON = 6e4;
  var STOP_KEY = '_opsvorn_replay_stop';
  var SVG = 'http://www.w3.org/2000/svg';
  // Replaced by a placeholder: other documents, and content that is not part of the DOM.
  var OPAQUE = /^(?:iframe|frame|object|embed|canvas|portal)$/;
  // Images, replaced by a placeholder under 'mask'.
  var MEDIA = /^(?:img|video|picture)$/;
  // Children never recorded (a text area's value is recorded as its state).
  var LEAF = /^(?:script|noscript|textarea|template)$/;
  var FIELD = /^(?:input|textarea|select)$/;
  var BUTTON = /^(?:submit|button|reset|image)$/;
  // Attributes holding text, masked under 'mask'.
  var MASKED_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description|aria-valuetext|aria-placeholder|label|value|content|summary|abbr)$/;
  var URL_ATTR = /^(?:href|src|srcset|action|formaction|poster|background|xlink:href|cite)$/;
  var DROP_ATTR = /^(?:on.*|srcdoc|autofocus|autoplay|nonce|integrity|ping)$/;
  // Form fields whose value is never recorded, whatever the privacy level.
  var SENSITIVE = /pass|card|cvv|cvc|ccv|ssn|iban|secret|token|otp|(?:^|[\W_])pin(?:[\W_]|$)/i;
  var SECRET_FILL = /^cc-|one-time-code|password/;
  // Query and fragment parameters whose values never leave the page (as in the RUM SDK).
  var SECRET = /token|passw|pwd|secret|api.?key|jwt|signature|credential|session|^(?:key|code|auth|authorization|sid|sig|otp)$/i;
  var CARD = /\b(?:\d[ -]?){12,18}\d\b/g;
  var EMAIL = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+\.[a-z]{2,}/gi;
  // Clicks on these never count as dead clicks.
  var NO_DEAD = /^(?:input|textarea|select|option|label|video|audio|summary|details|html|body)$/;
  var CLICKABLE = 'a,button,input,select,summary,label,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch]';
  var OBSERVE = { childList: true, subtree: true, attributes: true, characterData: true };

  var doc = root.document;
  var round = Math.round;

  var hook; // the RUM SDK's hook: { version, url, opts, state() }
  var level = 'mask-user-input'; // the page's privacy level
  var endpoint;
  var page = ''; // this page load
  var ids; // recorded node -> id
  var values; // form field -> last recorded state
  var sheets; // <style> and <link> elements recorded with their rules
  var sealed; // elements whose children are not recorded
  var placeholders; // elements recorded as placeholders
  var sheetText; // constructed stylesheet -> its rules as text (dropped when the CSSOM changes it)
  var adoptions; // document or shadow root -> its adopted stylesheets as last recorded
  var roots; // recorded open shadow roots
  var lastId = 0;
  var mo;
  var ready = false; // the document has been parsed
  var rec = false; // recording
  var stopped = false; // the intake asked to stop
  var sess; // RUM session id
  var viewId;
  var viewName;
  var href;
  var buf = []; // serialized records of the current segment
  var size = 0;
  var from = 0;
  var to = 0;
  var seq = 0;
  var fresh; // nodes serialized while handling a batch of mutations
  var moves = [];
  var moveAt = 0;
  var moveT = 0;
  var scrolls; // targets scrolled since the last scroll records
  var scrollTimer = 0;
  var resizeTimer = 0;
  var acted = 0; // last DOM change, scroll or input, for dead clicks

  // ---------------------------------------------------------------- helpers

  var now = () => Date.now();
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
  var lower = (s) => String(s || '').toLowerCase();
  var attr = (el, k) => (el.getAttribute && el.getAttribute(k)) || '';
  var hex = (bytes) => Array.from(root.crypto.getRandomValues(new Uint8Array(bytes)), (b) => (b + 256).toString(16).slice(1)).join('');
  var sx = () => round(root.scrollX || root.pageXOffset || 0);
  var sy = () => round(root.scrollY || root.pageYOffset || 0);
  var absUrl = (u, b) => {
    try {
      return new URL(u, b || doc.baseURI).href;
    } catch (e) {
      return String(u);
    }
  };
  // Drops URL credentials and replaces the values of sensitive query/fragment parameters.
  var redact = (url) =>
    String(url)
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\/?#@]*@/i, '$1')
      .replace(/([?&#;])([^=&#;]*)=[^&#;]*/g, (m, sep, k) => (SECRET.test(k) ? sep + k + '=[redacted]' : m));

  // ---------------------------------------------------------------- privacy

  var own = (n) => {
    var v = n.nodeType == 1 && n.getAttribute('data-opsvorn-privacy');
    return v && LEVELS.indexOf(v) >= 0 ? v : '';
  };
  // The level of a node: the nearest data-opsvorn-privacy around it (across shadow roots), else the page's.
  var levelOf = (n) => {
    var v;
    for (; n; n = n.parentNode || n.host) {
      v = own(n);
      if (v) return v;
    }
    return level;
  };
  var mask = (s) => s.replace(/\S/g, 'x');
  var stars = (s) => '*'.repeat(Math.min(s.length, 50));
  var luhn = (d) => {
    var sum = 0;
    var x;
    for (var i = 0; i < d.length; i++) {
      x = +d.charAt(d.length - 1 - i);
      if (i % 2) x = x > 4 ? x * 2 - 9 : x * 2;
      sum += x;
    }
    return sum % 10 == 0;
  };
  // Payment card numbers (13 to 19 digits passing the Luhn check) become asterisks.
  var scrub = (s) =>
    s.length < 13
      ? s
      : s.replace(CARD, (m) => {
          var d = m.replace(/\D/g, '');
          return luhn(d) ? m.replace(/\d/g, '*') : m;
        });
  var isSecret = (el) =>
    lower(el.type) == 'password' ||
    SECRET_FILL.test(lower(attr(el, 'autocomplete'))) ||
    SENSITIVE.test([attr(el, 'name'), el.id, attr(el, 'autocomplete'), attr(el, 'placeholder'), attr(el, 'aria-label')].join(' '));
  // A form field's state as recorded, {v: value} or {c: checked}, or null when it is not recorded.
  var fieldState = (el, lvl) => {
    var tag = lower(el.tagName);
    var type = lower(el.type);
    var v;
    if (lvl == 'hide' || (tag == 'input' && (BUTTON.test(type) || type == 'hidden' || type == 'file'))) return null;
    if (type == 'checkbox' || type == 'radio') return lvl == 'allow' && !isSecret(el) ? { c: !!el.checked } : null;
    if (tag == 'select' && lvl != 'allow') return null;
    v = el.value == null ? '' : String(el.value);
    if (isSecret(el)) return { v: v ? '***' : '' };
    return { v: lvl == 'allow' ? scrub(v).slice(0, 1e4) : stars(v) };
  };
  var textOf = (n, lvl) => {
    var s = n.nodeValue || '';
    var p = n.parentNode;
    return lvl == 'mask' || (lvl != 'allow' && p && p.isContentEditable) ? mask(s) : scrub(s);
  };
  // An attribute as recorded, or null to leave it out.
  var attrOut = (el, tag, name, v, lvl) => {
    var k = lower(name);
    var p;
    v = String(v);
    if (DROP_ATTR.test(k) || (tag == 'base' && k == 'href') || (tag == 'meta' && attr(el, 'http-equiv'))) return null;
    if (FIELD.test(tag) && (k == 'value' || k == 'checked') && !(tag == 'input' && BUTTON.test(lower(el.type)))) return null;
    if (tag == 'link' && k == 'href' && !/stylesheet|icon/i.test(attr(el, 'rel'))) return null;
    p = el.parentNode;
    if ((k == 'src' || k == 'srcset') && (tag == 'video' || tag == 'audio' || tag == 'track' || (tag == 'source' && lower(p && p.tagName) != 'picture'))) return null;
    if (URL_ATTR.test(k)) {
      v = v.trim();
      if (/^javascript:/i.test(v)) return null;
      if (/^data:/i.test(v)) return v.length > 32768 ? null : v;
      return !v || v.charAt(0) == '#' ? v : redact(k == 'srcset' ? v : absUrl(v));
    }
    if (lvl == 'mask' && MASKED_ATTR.test(k)) return mask(v);
    return k == 'class' || k == 'style' || k == 'id' ? v : scrub(v);
  };
  // A short description of an element, never its text: "button#pay.btn.primary".
  var describe = (el) => {
    var c = typeof el.className == 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return (lower(el.tagName) + (el.id && /^[\w-]{1,40}$/.test(el.id) ? '#' + el.id : '') + (c ? '.' + c : '')).slice(0, 100);
  };

  // ---------------------------------------------------------------- serialization

  // Relative url() references of a stylesheet loaded from elsewhere, made absolute.
  var absCss = (css, base) => css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(u) ? m : 'url(' + q + absUrl(u, base) + q + ')'));
  var rulesOf = (sh) => {
    var out = [];
    for (var i = 0; i < sh.cssRules.length; i++) out.push(sh.cssRules[i].cssText);
    return out.join('\n');
  };
  // The rules of a <style> or <link> stylesheet as text, or null when they can't be read
  // (cross-origin or not loaded yet: the player then loads the stylesheet itself).
  var cssOf = (el) => {
    var sh = el.sheet;
    var css;
    try {
      if (!sh) return lower(el.tagName) == 'style' ? el.textContent || '' : null;
      css = rulesOf(sh);
    } catch (e) {
      return null;
    }
    return sh.href ? absCss(css, sh.href) : css;
  };
  // Constructed stylesheets adopted by the document or a shadow root (web components).
  var adopted = (n) => {
    var list = n.adoptedStyleSheets;
    var out = [];
    var css;
    for (var i = 0; list && i < list.length; i++) {
      css = sheetText.get(list[i]);
      if (css == null) {
        try {
          css = rulesOf(list[i]);
        } catch (e) {
          css = '';
        }
        sheetText.set(list[i], css);
      }
      out.push(css);
    }
    adoptions.set(n, JSON.stringify(out));
    return out;
  };
  var idOf = (n) => {
    var id = ids.get(n);
    if (!id) ids.set(n, (id = ++lastId));
    if (fresh) fresh.add(n);
    return id;
  };
  var watch = (n) => {
    try {
      mo.observe(n, OBSERVE);
    } catch (e) {}
  };
  var kids = (n, lvl, depth) => {
    var out = [];
    var s;
    for (var c = n.firstChild; c; c = c.nextSibling) {
      s = ser(c, lvl, depth + 1);
      if (s) out.push(s);
    }
    return out;
  };
  // A node and its subtree as recorded, or null when it is not recorded (comments, too deep).
  var ser = (n, lvl, depth) => {
    var t = n.nodeType;
    var tag;
    var svg;
    var o;
    var a;
    var v;
    var r;
    var f;
    if (depth > 500) return null;
    if (t == 3) return { id: idOf(n), ty: 3, x: textOf(n, lvl) };
    if (t == 9 || t == 11) {
      if (t == 11) {
        watch(n);
        roots.add(n);
      }
      o = { id: idOf(n), ty: t == 9 ? 0 : 5, c: kids(n, lvl, depth) };
      v = adopted(n);
      if (v.length) o.ss = v;
      return o;
    }
    if (t == 10) return { id: idOf(n), ty: 1, n: n.name || 'html', p: n.publicId || undefined, s: n.systemId || undefined };
    if (t != 1) return null;
    tag = lower(n.tagName);
    svg = n.namespaceURI == SVG;
    lvl = own(n) || lvl;
    o = { id: idOf(n), ty: 2, n: svg ? n.tagName : tag, a: {}, c: [] };
    if (svg) o.ns = 1;
    if (lvl == 'hide' || OPAQUE.test(tag) || (lvl == 'mask' && MEDIA.test(tag))) {
      r = n.getBoundingClientRect();
      o.hid = [round(r.width), round(r.height)];
      ['id', 'class', 'style'].forEach((k) => {
        if (n.hasAttribute(k)) o.a[k] = n.getAttribute(k);
      });
      sealed.add(n);
      placeholders.add(n);
      return o;
    }
    a = n.attributes;
    for (var i = 0; i < a.length; i++) {
      v = attrOut(n, tag, a[i].name, a[i].value, lvl);
      if (v != null) o.a[a[i].name] = v;
    }
    if (FIELD.test(tag)) {
      f = fieldState(n, lvl);
      values.set(n, JSON.stringify(f));
      if (f && f.c) o.a.checked = '';
      else if (f && f.v != null) o.a.value = f.v;
    }
    if (tag == 'style' || (tag == 'link' && /stylesheet/i.test(attr(n, 'rel')))) {
      v = cssOf(n);
      if (v != null) {
        o.a._css = v;
        sheets.add(n);
      }
    }
    if (tag != 'html' && tag != 'body' && (n.scrollTop || n.scrollLeft)) o.sc = [round(n.scrollLeft), round(n.scrollTop)];
    if (LEAF.test(tag) || tag == 'style') sealed.add(n);
    else o.c = kids(n, lvl, depth);
    if (n.shadowRoot && !LEAF.test(tag)) o.sr = ser(n.shadowRoot, lvl, depth + 1);
    return o;
  };

  // ---------------------------------------------------------------- recording

  var push = (r) => {
    var s;
    if (!rec || stopped) return;
    s = JSON.stringify(r);
    buf.push(s);
    size += s.length + 1;
    if (!from || r.t < from) from = r.t;
    if (r.t > to) to = r.t;
    if (size >= MAX_BUFFER || buf.length >= 5e3) flush();
  };
  var flushMoves = () => {
    var p = moves;
    moves = [];
    if (p.length) push({ t: moveAt, k: 'move', p: p });
  };
  var snapshot = () => {
    fresh = null;
    mo.takeRecords();
    flushMoves();
    acted = now();
    push({ t: acted, k: 'meta', href: href, w: root.innerWidth, h: root.innerHeight, dh: doc.documentElement ? doc.documentElement.scrollHeight : 0 });
    push({ t: acted, k: 'full', node: ser(doc, level, 0), sx: sx(), sy: sy() });
    flush();
  };

  // A batch of DOM changes. Removals are listed first; added subtrees are recorded in their final
  // state, each before its previous sibling so that the player can insert it before a known node.
  var mutated = (list) => {
    var removed = [];
    var adds = [];
    var at = [];
    var tx = [];
    var cand = new Set();
    var parents = new Set();
    var changed = new Map();
    var texts = new Set();
    var css = new Set();
    var out = { t: now(), k: 'mut' };
    if (!rec || !list.length) return;
    acted = out.t;
    list.forEach((m) => {
      var n = m.target;
      var p = n.parentNode;
      var i;
      if (m.type == 'childList') {
        if (sealed.has(n)) {
          if (sheets.has(n)) css.add(n);
          return;
        }
        for (i = 0; i < m.removedNodes.length; i++) if (ids.has(m.removedNodes[i]) && ids.has(n)) removed.push(ids.get(m.removedNodes[i]));
        for (i = 0; i < m.addedNodes.length; i++) cand.add(m.addedNodes[i]);
      } else if (m.type == 'attributes') {
        if (!changed.has(n)) changed.set(n, {});
        changed.get(n)[m.attributeName] = 1;
      } else if (p && sheets.has(p)) css.add(p);
      else texts.add(n);
    });
    cand.forEach((n) => {
      var p = n.parentNode;
      if (!n.isConnected || !p || !ids.has(p) || sealed.has(p)) cand.delete(n);
    });
    cand.forEach((n) => {
      for (var a = n.parentNode || n.host; a; a = a.parentNode || a.host) {
        if (cand.has(a)) return;
      }
      parents.add(n.parentNode);
    });
    fresh = new Set();
    parents.forEach((p) => {
      var next = null;
      var lvl = levelOf(p);
      var s;
      for (var c = p.lastChild; c; c = c.previousSibling) {
        if (cand.has(c)) {
          s = ser(c, lvl, 0);
          if (s) adds.push({ p: ids.get(p), n: next, s: s });
        }
        if (ids.has(c)) next = ids.get(c);
      }
    });
    changed.forEach((names, el) => {
      var a = {};
      var any = false;
      var lvl;
      var tag = lower(el.tagName);
      if (fresh.has(el) || !ids.has(el)) return;
      lvl = levelOf(el);
      Object.keys(names).forEach((k) => {
        var v = el.getAttribute(k);
        var ph = placeholders.has(el);
        if (ph && k != 'class' && k != 'style' && k != 'id') return;
        // A removed attribute is null; one the privacy rules leave out is not sent.
        if (v != null && !ph) v = attrOut(el, tag, k, v, lvl);
        if (v == null && el.hasAttribute(k)) return;
        a[k] = v;
        any = true;
      });
      if (any) at.push({ id: ids.get(el), a: a });
    });
    texts.forEach((n) => {
      var p = n.parentNode;
      if (!fresh.has(n) && ids.has(n) && p && !sealed.has(p)) tx.push({ id: ids.get(n), x: textOf(n, levelOf(p)) });
    });
    css.forEach((el) => {
      var v = !fresh.has(el) && ids.has(el) && cssOf(el);
      if (v != null && v !== false) at.push({ id: ids.get(el), a: { _css: v } });
    });
    fresh = null;
    if (removed.length) out.r = removed;
    if (adds.length) out.a = adds;
    if (at.length) out.at = at;
    if (tx.length) out.tx = tx;
    if (out.r || out.a || out.at || out.tx) push(out);
  };

  // ---------------------------------------------------------------- interactions

  var known = (n) => {
    while (n && !ids.has(n)) n = n.parentNode || n.host;
    return n;
  };
  var targetOf = (e) => {
    var n = (e.composedPath && e.composedPath()[0]) || e.target;
    return n && n.nodeType != 1 ? n.parentNode : n;
  };
  var pointer = (el) => {
    try {
      return root.getComputedStyle(el).cursor == 'pointer';
    } catch (e) {
      return false;
    }
  };
  // Dead clicks are only counted on elements that look clickable.
  var deadCandidate = (el) => {
    var tag = lower(el.tagName);
    if (NO_DEAD.test(tag) || el.isContentEditable || (tag == 'a' && el.hasAttribute('href'))) return false;
    return (el.matches && el.matches(CLICKABLE)) || pointer(el);
  };
  var selected = () => {
    var s = root.getSelection && root.getSelection();
    return !!s && !s.isCollapsed && String(s).length > 0;
  };
  var onClick = (e) => {
    var target = targetOf(e);
    var el;
    var n;
    var r;
    var c;
    var x = e.clientX;
    var y = e.clientY;
    if (!rec || !target) return;
    el = (target.closest && target.closest(CLICKABLE)) || target;
    n = known(el);
    if (!n) return;
    // Keyboard activation: no pointer position.
    if (!e.detail && !x && !y && el.getBoundingClientRect) {
      r = el.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    // A click inside a hidden element is described as a click on the hidden element.
    c = { t: now(), k: 'click', id: ids.get(n), x: round(x), y: round(y), px: round(x) + sx(), py: round(y) + sy(), tg: describe(placeholders.has(n) ? n : el) };
    push(c);
    if (deadCandidate(el)) {
      later(() => {
        if (rec && acted < c.t && !selected()) push(Object.assign({}, c, { k: 'dead' }));
      }, 1e3);
    }
  };
  var flushScrolls = () => {
    var t = now();
    var de = doc.documentElement;
    scrollTimer = 0;
    scrolls.forEach((n) => {
      if (n == doc) push({ t: t, k: 'scroll', id: ids.get(doc), x: sx(), y: sy(), dh: de ? de.scrollHeight : 0 });
      else if (ids.has(n)) push({ t: t, k: 'scroll', id: ids.get(n), x: round(n.scrollLeft), y: round(n.scrollTop) });
    });
    scrolls.clear();
  };
  var onScroll = (e) => {
    var n = e.target;
    if (!rec || !n) return;
    acted = now();
    scrolls.add(n == doc.documentElement || n == doc.body ? doc : n);
    if (!scrollTimer) scrollTimer = later(flushScrolls, 100);
  };
  var onInput = (e) => {
    var el = targetOf(e);
    var f;
    var s;
    if (!rec || !el || !ids.has(el) || !FIELD.test(lower(el.tagName))) return;
    acted = now();
    f = fieldState(el, levelOf(el));
    s = JSON.stringify(f);
    if (!f || values.get(el) == s) return;
    values.set(el, s);
    push(f.c != null ? { t: acted, k: 'input', id: ids.get(el), c: f.c } : { t: acted, k: 'input', id: ids.get(el), v: f.v });
  };
  var onMove = (e) => {
    var p = e.touches ? e.touches[0] : e;
    var t = now();
    if (!rec || !p || t - moveT < 50) return;
    moveT = t;
    if (!moves.length) moveAt = t;
    moves.push([round(p.clientX), round(p.clientY), t - moveAt]);
    if (t - moveAt >= 500) flushMoves();
  };
  var onFocus = (e) => {
    var n = rec && known(targetOf(e));
    if (n) push({ t: now(), k: 'focus', id: ids.get(n) });
  };
  var onBlur = (e) => {
    if (rec && !e.relatedTarget) push({ t: now(), k: 'focus', id: null });
  };
  var onResize = () => {
    if (rec && !resizeTimer) {
      resizeTimer = later(() => {
        resizeTimer = 0;
        push({ t: now(), k: 'vp', w: root.innerWidth, h: root.innerHeight });
      }, 200);
    }
  };
  var onVisibility = () => {
    var hidden = doc.visibilityState == 'hidden';
    push({ t: now(), k: 'vis', v: !hidden });
    if (hidden) flush(true);
    // Back in view: a new full snapshot, so that the player can switch between the session's tabs.
    else sync(true);
  };

  // Adopted stylesheets change without DOM mutations: compared on every tick.
  var checkAdopted = () => {
    if (!rec) return;
    [doc].concat(Array.from(roots)).forEach((r) => {
      var before = adoptions.get(r);
      var css;
      if (r != doc && !(r.host && r.host.isConnected)) return roots.delete(r);
      if (!ids.has(r)) return;
      css = adopted(r);
      if (adoptions.get(r) != before) push({ t: now(), k: 'adopt', id: ids.get(r), ss: css });
    });
  };
  // Rules added to or removed from a recorded stylesheet through the CSSOM (CSS-in-JS libraries).
  var patchCss = () => {
    var P = root.CSSStyleSheet && root.CSSStyleSheet.prototype;
    var ins = P && P.insertRule;
    var del = P && P.deleteRule;
    var note = guard((sh, op) => {
      var el = sh.ownerNode;
      if (!el) sheetText.delete(sh);
      else if (rec && sheets.has(el) && ids.has(el)) push(Object.assign({ t: now(), k: 'css', id: ids.get(el) }, op));
    });
    if (typeof ins != 'function' || typeof del != 'function') return;
    ['replace', 'replaceSync'].forEach((m) => {
      var orig = P[m];
      if (typeof orig != 'function') return;
      P[m] = function () {
        var sh = this;
        var r = orig.apply(this, arguments);
        var drop = guard(() => sheetText.delete(sh));
        drop();
        if (r && typeof r.then == 'function') r.then(drop, drop);
        return r;
      };
    });
    P.insertRule = function (rule) {
      var i = ins.apply(this, arguments);
      note(this, { add: [String(rule), i] });
      return i;
    };
    P.deleteRule = function (index) {
      var r = del.apply(this, arguments);
      note(this, { del: index });
      return r;
    };
  };
  var logText = (args) => {
    var s = Array.prototype.map
      .call(args, (a) => {
        if (a instanceof Error) return a.name + ': ' + a.message;
        if (typeof a == 'string') return a;
        try {
          return String(JSON.stringify(a)).slice(0, 500);
        } catch (e) {
          return String(a);
        }
      })
      .join(' ')
      .slice(0, 500);
    return level == 'mask' ? mask(s) : scrub(s).replace(EMAIL, '[email]');
  };
  var patchConsole = () => {
    var c = root.console;
    ['warn', 'error'].forEach((l) => {
      var orig = c && c[l];
      if (typeof orig != 'function') return;
      c[l] = function () {
        var args = arguments;
        guard(() => {
          if (rec) push({ t: now(), k: 'log', l: l, m: logText(args) });
        })();
        return orig.apply(this, arguments);
      };
    });
  };

  // ---------------------------------------------------------------- transport

  var gzip = (s) =>
    new Promise((ok) => {
      ok(root.CompressionStream ? new root.Response(new root.Blob([s]).stream().pipeThrough(new root.CompressionStream('gzip'))).arrayBuffer() : s);
    });
  var halt = () => {
    stopped = true;
    buf = [];
    size = 0;
    try {
      root.localStorage.setItem(STOP_KEY, sess);
    } catch (e) {}
    pause();
  };
  var post = (body, keepalive) =>
    fetch(endpoint, { method: 'POST', body: body, keepalive: keepalive, credentials: 'omit' })
      .then((res) => res.json())
      .then((r) => {
        if (r && r.stop) halt();
      });
  var send = (json) => {
    var go = (body) => {
      var big = (body.byteLength || body.length) > BEACON;
      return post(body, !big).catch(() => (big ? undefined : post(body, false)));
    };
    gzip(json)
      .then(go, () => go(json))
      .catch(() => {});
  };
  // When the page is hidden or unloads: uncompressed (compression is asynchronous) and in pieces
  // small enough for sendBeacon.
  var beacon = (json) => {
    var ok = false;
    try {
      ok = root.navigator.sendBeacon(endpoint, json);
    } catch (e) {}
    if (!ok) post(json, json.length <= BEACON).catch(() => {});
  };
  var flush = (unload) => {
    var head;
    var recs;
    var part = [];
    var len = 0;
    var envelope = (list) => {
      head.seq = seq++;
      head.sent_at = now();
      return JSON.stringify(head).slice(0, -1) + ',"records":[' + list.join(',') + ']}';
    };
    if (unload && scrolls && scrolls.size) flushScrolls();
    flushMoves();
    if (!buf.length || !sess) return;
    recs = buf;
    head = { v: 1, session: sess, view: viewId, page: page, seq: 0, from: from, to: to, url: href, name: viewName, w: root.innerWidth, h: root.innerHeight, privacy: level, sdk: VERSION, sent_at: 0 };
    buf = [];
    size = from = to = 0;
    if (!unload) return send(envelope(recs));
    recs.forEach((s) => {
      if (part.length && len + s.length > BEACON - 1e3) {
        beacon(envelope(part));
        part = [];
        len = 0;
      }
      part.push(s);
      len += s.length + 1;
    });
    beacon(envelope(part));
  };

  // ---------------------------------------------------------------- lifecycle

  var pause = () => {
    if (!rec) return;
    mutated(mo.takeRecords());
    flush();
    mo.disconnect();
    rec = false;
  };
  // Follows the RUM SDK: records while its session is sampled for replay, from a full snapshot at
  // the start of every view (or now, with `again`).
  var sync = (again) => {
    var st = ready && hook.state();
    var off = !st || !st.on || stopped;
    try {
      off = off || root.localStorage.getItem(STOP_KEY) == st.id;
    } catch (e) {}
    if (off) return pause();
    viewName = st.name || undefined;
    if (rec && st.id == sess && st.view == viewId && again !== true) return;
    if (rec) {
      mutated(mo.takeRecords());
      flush();
    }
    sess = st.id;
    viewId = st.view;
    href = redact(st.url || root.location.href);
    if (!rec) {
      rec = true;
      watch(doc);
    }
    snapshot();
  };
  var attach = (h) => {
    var o;
    if (hook) {
      if (h === hook) sync();
      return rec;
    }
    if (!h || typeof h.state != 'function' || !doc || !root.MutationObserver || !root.WeakMap || !root.WeakSet) return false;
    o = h.opts || {};
    endpoint = o.replayEndpoint ? String(o.replayEndpoint) : String(h.url || '').replace(/\/events(?=[?#]|$)/, '/replay');
    if (!endpoint || endpoint == h.url) return false;
    if (o.replayEndpoint && o.token && endpoint.indexOf('token=') < 0) endpoint += (endpoint.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(o.token);
    if (LEVELS.indexOf(o.defaultPrivacyLevel) >= 0 && o.defaultPrivacyLevel != 'hide') level = o.defaultPrivacyLevel;
    hook = h;
    ids = new root.WeakMap();
    values = new root.WeakMap();
    sheets = new root.WeakSet();
    sealed = new root.WeakSet();
    placeholders = new root.WeakSet();
    sheetText = new root.WeakMap();
    adoptions = new root.WeakMap();
    roots = new Set();
    scrolls = new Set();
    try {
      page = hex(8);
    } catch (e) {
      page = (now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 16);
    }
    mo = new root.MutationObserver(guard(mutated));
    patchCss();
    patchConsole();
    on(doc, 'click', onClick);
    on(doc, 'input', onInput);
    on(doc, 'change', onInput);
    on(doc, 'scroll', onScroll, { capture: true, passive: true });
    on(doc, 'mousemove', onMove, { capture: true, passive: true });
    on(doc, 'touchmove', onMove, { capture: true, passive: true });
    on(doc, 'focusin', onFocus);
    on(doc, 'focusout', onBlur);
    on(doc, 'visibilitychange', onVisibility);
    on(root, 'resize', onResize);
    on(root, 'pagehide', () => flush(true));
    setInterval(
      guard(() => {
        sync();
        checkAdopted();
        flush();
      }),
      FLUSH,
    );
    var begin = () => {
      ready = true;
      sync();
    };
    if (doc.readyState == 'loading') on(doc, 'DOMContentLoaded', begin);
    else begin();
    return true;
  };

  root.OpsvornReplay = {
    version: VERSION,
    attach: guard(attach),
    /*@test*/
    _internal: {
      scrub: scrub,
      luhn: luhn,
      redact: redact,
      levelOf: levelOf,
      fieldState: fieldState,
      attrOut: attrOut,
      describe: describe,
      absCss: absCss,
      flush: flush,
      sync: sync,
      mutated: (list) => mutated(list),
      checkAdopted: checkAdopted,
      info: () => ({ rec: rec, sess: sess, view: viewId, page: page, seq: seq, buffered: buf.length, level: level, endpoint: endpoint, stopped: stopped }),
    },
    /*@end*/
  };
})(this || globalThis);
