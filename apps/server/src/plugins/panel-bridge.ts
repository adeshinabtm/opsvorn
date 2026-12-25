// The script every plugin UI page gets (injected into its HTML as <script src="__opsvorn-bridge.js">):
// window.opsvorn talks to the Opsvorn page around the panel's sandboxed iframe with postMessage. The
// iframe has an opaque origin and no network access (CSP connect-src 'none'), so the bridge is the
// only way a panel gets data: the host runs data source queries of the same plugin on its behalf.
//
// Panel → host: {source: 'opsvorn-panel', id, method, params}   methods: ready, query, context, theme, resize, open
// Host → panel: {source: 'opsvorn-host', id, ok, result | error} and {source: 'opsvorn-host', event, data}

export const BRIDGE_FILE = '__opsvorn-bridge.js';

export const PANEL_BRIDGE_SOURCE = `(function () {
  'use strict';
  if (window.opsvorn) return;
  var pending = Object.create(null);
  var seq = 0;
  var listeners = { context: [], theme: [] };
  var state = { context: null, theme: null };
  function post(method, params, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = 'm' + (++seq);
      var timer = setTimeout(function () {
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('Opsvorn did not answer ' + method));
      }, timeoutMs || 65000);
      pending[id] = { resolve: resolve, reject: reject, timer: timer };
      window.parent.postMessage({ source: 'opsvorn-panel', id: id, method: method, params: params === undefined ? null : params }, '*');
    });
  }
  function applyTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    var root = document.documentElement;
    if (theme.mode === 'light' || theme.mode === 'dark') {
      root.setAttribute('data-theme', theme.mode);
      root.style.colorScheme = theme.mode;
    }
    var vars = theme.vars || {};
    Object.keys(vars).forEach(function (k) {
      if (/^--[a-z0-9-]+$/i.test(k)) root.style.setProperty(k, String(vars[k]));
    });
  }
  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return;
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.source !== 'opsvorn-host') return;
    if (typeof d.id === 'string') {
      var p = pending[d.id];
      if (!p) return;
      delete pending[d.id];
      clearTimeout(p.timer);
      if (d.ok) p.resolve(d.result);
      else p.reject(new Error(typeof d.error === 'string' ? d.error : 'The request failed'));
      return;
    }
    if (d.event === 'context' || d.event === 'theme') {
      state[d.event] = d.data;
      if (d.event === 'theme') applyTheme(d.data);
      listeners[d.event].slice().forEach(function (fn) {
        try { fn(d.data); } catch (err) { console.error(err); }
      });
    }
  });
  var lastHeight = 0;
  function measure() {
    var h = Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
    if (Math.abs(h - lastHeight) < 2) return;
    lastHeight = h;
    post('resize', { height: h }).catch(function () {});
  }
  function watchSize() {
    if (typeof ResizeObserver === 'function') new ResizeObserver(measure).observe(document.documentElement);
    measure();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watchSize);
  else watchSize();
  window.opsvorn = Object.freeze({
    /** Runs one of this plugin's data sources: opsvorn.query('requests', { path: '/api' }, { from, to }). */
    query: function (datasource, query, range) {
      return post('query', { datasource: String(datasource), query: query || {}, range: range || null });
    },
    /** Where the panel is shown: { pluginId, panelId, placement, range: { from, to }, user: { name }, settings } (settings: the plugin's non-secret settings). */
    context: function () { return state.context ? Promise.resolve(state.context) : post('context'); },
    /** The Opsvorn theme: { mode: 'dark' | 'light', vars: { '--bg': … } }, also applied as CSS variables. */
    theme: function () { return state.theme ? Promise.resolve(state.theme) : post('theme'); },
    /** Opens an http(s) link in a new browser tab (the frame itself cannot open windows or navigate). */
    open: function (url) { return post('open', { url: String(url) }); },
    /** Sets the frame height (it follows the document height on its own). */
    resize: function (height) { return post('resize', { height: Number(height) }); },
    /** Subscribes to 'context' (time range changes) or 'theme' updates; returns an unsubscribe function. */
    on: function (event, fn) {
      if (!listeners[event] || typeof fn !== 'function') throw new Error('Unknown event ' + event);
      listeners[event].push(fn);
      return function () { listeners[event] = listeners[event].filter(function (f) { return f !== fn; }); };
    }
  });
  post('ready', null, 10000).then(function (r) {
    if (r && r.theme) { state.theme = r.theme; applyTheme(r.theme); }
    if (r && r.context) state.context = r.context;
    ['theme', 'context'].forEach(function (k) {
      if (state[k]) listeners[k].slice().forEach(function (fn) { try { fn(state[k]); } catch (err) { console.error(err); } });
    });
  }).catch(function () {});
})();
`;

const TAG = `<script src="${BRIDGE_FILE}"></script>`;

/** Adds the bridge script to a panel page, before any of the page's own scripts. */
export function injectBridge(html: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + TAG + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + TAG + html.slice(doctype[0].length);
  return TAG + html;
}

/** The CSP of plugin UI pages: scripts and styles from the package only, no network, no navigation. */
export const PANEL_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self'",
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** The CSP of plugin icons (SVG can carry scripts). */
export const ICON_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
