import type { Severity } from '../shared/types';

export type MessageState = 'triggered' | 'acknowledged' | 'resolved' | 'down' | 'up' | 'degraded' | 'test' | 'reminder';

export interface OutMessage {
  kind: 'alert' | 'alert_bundle' | 'alert_status' | 'monitor_status' | 'incident' | 'notice' | 'test';
  state: MessageState;
  title: string;
  text: string;
  /** SMS / push sized summary */
  shortText: string;
  severity: Severity;
  url: string;
  ackUrl?: string;
  resolveUrl?: string;
  escalateUrl?: string;
  /** Paging canary: link that confirms a test page was received. */
  confirmUrl?: string;
  /** SMS reply hint, e.g. "Reply 42a to ack, 42c to close" */
  replyHint?: string;
  /** Email Reply-To address; replying "ack" or "resolve" acts on the alert. */
  replyTo?: string;
  /** Voice calls: what to say instead of the default alert read-out. */
  speech?: string;
  /** Voice calls: keypad menu offered after the message (default: the alert menu). */
  voiceMenu?: 'alert' | 'confirm' | 'none';
  alertId?: number;
  alertIds?: number[];
  dedupKey?: string;
  monitorId?: string;
  fields: Array<{ name: string; value: string }>;
  /** Raw objects included in webhook payloads */
  data?: Record<string, unknown>;
}

export const STATE_COLOR: Record<MessageState, string> = {
  triggered: '#dc2626',
  down: '#dc2626',
  reminder: '#dc2626',
  acknowledged: '#d97706',
  degraded: '#ea580c',
  resolved: '#16a34a',
  up: '#16a34a',
  test: '#2563eb',
};

export const STATE_EMOJI: Record<MessageState, string> = {
  triggered: '🔴',
  down: '🔴',
  reminder: '🔁',
  acknowledged: '🟠',
  degraded: '🟡',
  resolved: '✅',
  up: '✅',
  test: '🔔',
};

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function escapeXml(s: string): string {
  return escapeHtml(s);
}

/** Signed alert and canary links also work without a session or the React bundle. */
export function confirmationPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)} · Opsvorn</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<script>try {
  const pref = localStorage.getItem('opsvorn.theme');
  if (pref === 'dark' || (pref === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.classList.add('dark');
} catch { /* Light is the default without storage. */ }</script>
<style>
:root{color-scheme:light;--bg:#f7f7f9;--card:white;--text:#201f28;--muted:#5b5967;--edge:#dcdbe3}
:root.dark{color-scheme:dark;--bg:#131218;--card:#1d1c24;--text:#fffaf5;--muted:#bcb9c7;--edge:#32313b}
body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--text);display:grid;min-height:100vh;place-items:center}
main{box-sizing:border-box;background:var(--card);border:1px solid var(--edge);border-radius:16px;padding:clamp(18px,5vw,32px);width:min(480px,92%);overflow-wrap:anywhere;box-shadow:0 12px 42px #18142012}
h1{font-size:20px;margin:0}p{color:var(--muted);line-height:1.5;margin:8px 0}.muted{font-size:14px}
.badge{display:inline-block;font-size:12px;padding:3px 9px;border-radius:999px;background:var(--edge);margin-left:8px}
form,.brand{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
button,a.btn{display:inline-block;margin-top:12px;padding:12px 16px;border-radius:8px;border:0;font-weight:600;font-size:14px;cursor:pointer;text-decoration:none}
button{background:#b53417;color:white}a.btn{background:var(--edge);color:var(--text)}
.brand{font-weight:700;font-size:19px;margin-bottom:24px;letter-spacing:-.5px}
</style></head><body><main><div class="brand"><img src="/opsvorn-mark.svg" width="32" height="32" alt="">Opsvorn</div>${body}</main></body></html>`;
}

export function renderEmailHtml(msg: OutMessage): string {
  const color = STATE_COLOR[msg.state];
  const rows = msg.fields
    .map((f) => `<tr><td style="padding:4px 12px 4px 0;color:#6b7280">${escapeHtml(f.name)}</td><td style="padding:4px 0">${escapeHtml(f.value)}</td></tr>`)
    .join('');
  const button = (href: string, label: string, bg: string) =>
    `<a href="${escapeHtml(href)}" style="display:inline-block;background:${bg};color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none;margin-right:8px">${label}</a>`;
  const actions = [
    msg.confirmUrl ? button(msg.confirmUrl, 'Confirm receipt', '#b53417') : '',
    msg.ackUrl ? button(msg.ackUrl, 'Acknowledge', '#a33c11') : '',
    msg.resolveUrl ? button(msg.resolveUrl, 'Resolve', '#157741') : '',
    msg.escalateUrl ? button(msg.escalateUrl, 'Escalate', '#dc2626') : '',
    button(msg.url, 'Open in Opsvorn', '#111827'),
  ].join('');
  const reply = msg.replyTo
    ? '<p style="color:#6b7280;font-size:13px;margin-top:16px">Or reply to this email with <b>ack</b>, <b>resolve</b> or <b>escalate</b>.</p>'
    : '';
  return `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f3f4f6;padding:24px">
<div style="max-width:560px;margin:auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
<div style="background:${color};color:#fff;padding:14px 20px;font-weight:600">${escapeHtml(msg.title)}</div>
<div style="padding:20px"><p style="white-space:pre-wrap;margin-top:0">${escapeHtml(msg.text)}</p>
<table style="font-size:14px;margin:12px 0">${rows}</table><div style="margin-top:16px">${actions}</div>${reply}</div></div>
<p style="text-align:center;color:#5b5967;font-size:12px">Sent by Opsvorn</p></body></html>`;
}
