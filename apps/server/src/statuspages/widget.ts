// Embeds for other sites: a floating status widget script and a frameable, server-rendered status summary.
import { escapeHtml } from '../notify/messages';
import { statusTranslator, type PublicState } from '../shared/statuspages';
import type { PublicCore } from './public';
import { STATE_COLOR } from './state';

export interface WidgetConfig {
  summaryUrl: string;
  pageUrl: string;
  title: string;
}

/** The widget script: loads the page's summary.json and shows a card while something is wrong. */
export function widgetScript(cfg: WidgetConfig): string {
  const json = JSON.stringify(cfg).replace(/</g, '\\u003c');
  return `/* Opsvorn status widget: <script src="..." async data-position="bottom-right" data-always="false" data-theme="auto" data-interval="60"></script> */
(function () {
  'use strict';
  var cfg = ${json};
  var script = document.currentScript;
  var attr = function (name, fallback) { var v = script && script.getAttribute('data-' + name); return v == null || v === '' ? fallback : v; };
  var position = attr('position', 'bottom-right');
  var always = attr('always', 'false') === 'true';
  var theme = attr('theme', 'auto');
  var interval = Math.max(30, Number(attr('interval', '60')) || 60) * 1000;
  var storeKey = 'opsvorn-status-widget:' + cfg.summaryUrl;
  var COLORS = { none: '#16a34a', minor: '#d97706', major: '#ea580c', critical: '#dc2626', maintenance: '#2563eb' };
  var host = null, root = null;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function mount() {
    if (host) return;
    host = document.createElement('div');
    host.setAttribute('data-opsvorn-status-widget', '');
    host.setAttribute('data-theme', theme);
    var v = position.indexOf('top') === 0 ? 'top' : 'bottom';
    var h = position.indexOf('left') >= 0 ? 'left' : 'right';
    host.style.cssText = 'position:fixed;z-index:2147483000;' + v + ':16px;' + h + ':16px;max-width:calc(100vw - 32px);';
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    document.body.appendChild(host);
  }

  function unmount() {
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = root = null;
  }

  var CSS = ':host{all:initial}' +
    '.card{box-sizing:border-box;width:340px;max-width:100%;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;' +
    'background:#fff;color:#1f2328;border:1px solid #d8dee4;border-left:4px solid var(--c);border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.16);padding:12px 14px;position:relative}' +
    '.dark .card{background:#161b22;color:#e6edf3;border-color:#30363d;border-left-color:var(--c);box-shadow:0 8px 24px rgba(0,0,0,.5)}' +
    '@media (prefers-color-scheme:dark){.auto .card{background:#161b22;color:#e6edf3;border-color:#30363d;border-left-color:var(--c);box-shadow:0 8px 24px rgba(0,0,0,.5)}}' +
    '.head{display:flex;align-items:center;gap:8px;padding-right:20px;font-weight:600}' +
    '.dot{width:9px;height:9px;border-radius:50%;background:var(--c);flex:none}' +
    '.body{margin:6px 0 8px;opacity:.85;word-wrap:break-word}' +
    '.link{color:inherit;font-weight:600;text-decoration:underline;text-underline-offset:2px}' +
    '.close{position:absolute;top:6px;right:6px;border:0;background:transparent;color:inherit;opacity:.6;font-size:18px;line-height:1;cursor:pointer;padding:4px 6px}' +
    '.close:hover{opacity:1}';

  function render(data) {
    var status = (data && data.status) || {};
    var incidents = (data && data.incidents || []).filter(function (i) { return i.status !== 'resolved' && i.status !== 'postmortem'; });
    var maint = (data && data.scheduled_maintenances || []).filter(function (m) { return m.status === 'in_progress'; });
    var indicator = status.indicator || 'none';
    var signature = JSON.stringify([indicator, incidents.map(function (i) { return i.id + i.updated_at; }), maint.map(function (m) { return m.id; })]);
    var dismissed = null;
    try { dismissed = sessionStorage.getItem(storeKey); } catch (e) {}
    if ((indicator === 'none' && !incidents.length && !maint.length && !always) || dismissed === signature) return unmount();

    var color = maint.length && indicator === 'none' ? COLORS.maintenance : COLORS[indicator] || COLORS.minor;
    var first = incidents[0] || maint[0];
    var title = first ? first.name : status.description || cfg.title;
    var update = first && first.incident_updates && first.incident_updates[0];
    var text = update && update.body ? update.body : first ? status.description : '';
    if (text && text.length > 220) text = text.slice(0, 217) + '…';

    mount();
    while (root.firstChild) root.removeChild(root.firstChild);
    var style = el('style'); style.textContent = CSS; root.appendChild(style);
    var wrap = el('div', theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : 'auto');
    var card = el('div', 'card');
    card.setAttribute('role', 'status');
    card.style.setProperty('--c', color);
    var head = el('div', 'head');
    head.appendChild(el('span', 'dot'));
    head.appendChild(el('span', '', title));
    card.appendChild(head);
    if (text) card.appendChild(el('div', 'body', text));
    var link = el('a', 'link', (incidents.length > 1 ? '+' + (incidents.length - 1) + ' more · ' : '') + 'View ' + cfg.title);
    link.href = first && incidents.length ? cfg.pageUrl + '?incident=' + encodeURIComponent(first.id) : cfg.pageUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    card.appendChild(link);
    var close = el('button', 'close', '×');
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', function () {
      try { sessionStorage.setItem(storeKey, signature); } catch (e) {}
      unmount();
    });
    card.appendChild(close);
    wrap.appendChild(card);
    root.appendChild(wrap);
  }

  function load() {
    fetch(cfg.summaryUrl, { credentials: 'omit' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) { if (data) render(data); })
      .catch(function () {});
  }

  function start() { load(); setInterval(load, interval); }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
`;
}

const INDICATOR_STATES: PublicState[] = ['major_outage', 'partial_outage', 'degraded', 'maintenance'];

/** A compact, frameable status summary (refreshes itself every minute). */
export function embedHtml(core: PublicCore, opts: { dark: boolean; compact: boolean; pageUrl: string }): string {
  const t = statusTranslator(core.locale, core.strings);
  const esc = escapeHtml;
  const brand = core.theme.brandColor || '#2563eb';
  const groups = new Map<string, PublicCore['components']>();
  for (const c of core.components) {
    const key = c.group;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const row = (c: PublicCore['components'][number]) =>
    `<li><span class="name">${esc(c.name)}</span><span class="state" style="color:${STATE_COLOR[c.status]}">${esc(t(`state.${c.status}`))}</span></li>`;
  const list = [...groups.entries()]
    .map(([group, items]) => (group ? `<li class="group">${esc(group)}</li>${items.map(row).join('')}` : items.map(row).join('')))
    .join('');
  const incidents = core.activeIncidents
    .slice(0, 3)
    .map(
      (i) =>
        `<a class="incident" href="${esc(`${opts.pageUrl}?incident=${i.id}`)}" target="_blank" rel="noopener"><b>${esc(i.title)}</b><span>${esc(t(`incident.${i.status}`))}</span></a>`,
    )
    .join('');
  // Compact is a single line: the newest open incident takes the title's place and the link.
  const lead = opts.compact ? core.activeIncidents[0] : undefined;
  const overallHref = lead ? `${opts.pageUrl}?incident=${lead.id}` : opts.pageUrl;
  const color = STATE_COLOR[core.overall];
  const bg = opts.dark ? '#0d1117' : '#ffffff';
  const fg = opts.dark ? '#e6edf3' : '#1f2328';
  const muted = opts.dark ? '#8b949e' : '#57606a';
  const line = opts.dark ? '#30363d' : '#d8dee4';
  return `<!doctype html>
<html lang="${esc(core.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60"><title>${esc(core.title)}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;background:${bg};color:${fg};font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.wrap{border:1px solid ${line};border-radius:8px;overflow:hidden}
.overall{display:flex;align-items:center;gap:10px;padding:12px 14px;text-decoration:none;color:inherit;border-left:4px solid ${color}}
.dot{width:10px;height:10px;border-radius:50%;background:${color};flex:none;${INDICATOR_STATES.includes(core.overall) ? `box-shadow:0 0 0 4px ${color}33;` : ''}}
.overall b{flex:1;font-size:14px;white-space:nowrap}.overall small{color:${muted};min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul{list-style:none;margin:0;padding:0;border-top:1px solid ${line}}
li{display:flex;justify-content:space-between;gap:12px;padding:7px 14px;border-top:1px solid ${line}}li:first-child{border-top:0}
li.group{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:${muted};padding-top:10px}
.state{font-weight:500;white-space:nowrap}.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.incident{display:block;padding:9px 14px;border-top:1px solid ${line};color:inherit;text-decoration:none}.incident span{display:block;color:${muted};font-size:12px}
.incident:hover b,.overall:hover b{text-decoration:underline;text-decoration-color:${brand}}
</style></head><body><div class="wrap">
<a class="overall" href="${esc(overallHref)}" target="_blank" rel="noopener"><span class="dot"></span><b>${esc(t(`overall.${core.overall}`))}</b><small>${esc(lead ? lead.title : core.title)}</small></a>
${opts.compact ? '' : `${incidents}<ul>${list}</ul>`}
</div></body></html>`;
}

/** Shown inside an embed when the page is not public. */
export function embedDeniedHtml(message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Status</title></head><body style="margin:0;font:13px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#57606a;padding:12px">${escapeHtml(message)}</body></html>`;
}
