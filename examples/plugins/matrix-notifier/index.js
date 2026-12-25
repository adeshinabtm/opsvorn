'use strict';
// Matrix notifier: a notification channel type that posts Opsvorn messages to a Matrix room.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const ICONS = { triggered: '🔴', down: '🔴', reminder: '🔁', acknowledged: '🟠', degraded: '🟡', resolved: '✅', up: '✅', test: '🔵' };

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function render(message) {
  const icon = ICONS[message.state] || '🔔';
  const fields = (message.fields || []).slice(0, 10);
  const plain = [`${icon} ${message.title}`, message.text, ...fields.map((f) => `${f.name}: ${f.value}`), message.url].filter(Boolean).join('\n');
  const html = [
    `<p>${icon} <strong>${escapeHtml(message.title)}</strong></p>`,
    message.text ? `<p>${escapeHtml(message.text).replace(/\n/g, '<br>')}</p>` : '',
    fields.length ? `<ul>${fields.map((f) => `<li><strong>${escapeHtml(f.name)}</strong>: ${escapeHtml(f.value)}</li>`).join('')}</ul>` : '',
    message.url ? `<p><a href="${escapeHtml(message.url)}">Open in Opsvorn</a></p>` : '',
  ].join('');
  return { plain, html };
}

module.exports = definePlugin({
  notifiers: {
    matrix: {
      async send(config, message, ctx) {
        const token = await ctx.secrets.get('MATRIX_TOKEN');
        if (!token) throw new Error('Set the MATRIX_TOKEN secret on the plugin page first');
        const { plain, html } = render(message);
        const txn = `opsvorn-${Date.now()}-${ctx.crypto.randomHex(4)}`;
        const url = `${config.homeserver.replace(/\/+$/, '')}/_matrix/client/v3/rooms/${encodeURIComponent(config.roomId)}/send/m.room.message/${txn}`;
        const res = await ctx.http.fetch(url, {
          method: 'PUT',
          headers: { authorization: `Bearer ${token}` },
          body: { msgtype: config.msgtype || 'm.notice', body: plain, format: 'org.matrix.custom.html', formatted_body: html },
        });
        if (!res.ok) {
          let reason = '';
          try {
            reason = (await res.json()).error || '';
          } catch {
            reason = res.body.slice(0, 200);
          }
          throw new Error(`Matrix answered HTTP ${res.status}${reason ? `: ${reason}` : ''}`);
        }
        const { event_id: eventId } = await res.json();
        ctx.log.info(`Sent ${message.kind} message to ${config.roomId}`, { eventId });
      },
    },
  },
});
