'use strict';
// Zulip notifier: a notification channel type that posts Opsvorn messages to a Zulip stream topic.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const ICONS = { triggered: ':red_circle:', down: ':red_circle:', reminder: ':repeat:', acknowledged: ':orange_circle:', degraded: ':yellow_circle:', resolved: ':check:', up: ':check:', test: ':blue_circle:' };

function topicFor(config, message) {
  if (config.topic) return config.topic;
  // Strip the state words so "Checkout API is down" and "Checkout API is up" share one topic.
  const base = message.title.replace(/\s+(is\s+)?(down|up|degraded|resolved|acknowledged|triggered)\b.*$/i, '').trim();
  return (base || message.title).slice(0, 60);
}

function render(message) {
  const lines = [`${ICONS[message.state] || ':bell:'} **${message.title}**`];
  if (message.text) lines.push(message.text);
  const fields = (message.fields || []).slice(0, 10);
  if (fields.length) lines.push(fields.map((f) => `* **${f.name}**: ${f.value}`).join('\n'));
  if (message.url) lines.push(`[Open in Opsvorn](${message.url})`);
  return lines.join('\n\n');
}

module.exports = definePlugin({
  notifiers: {
    zulip: {
      async send(config, message, ctx) {
        const key = await ctx.secrets.get('ZULIP_API_KEY');
        if (!key) throw new Error('Set the ZULIP_API_KEY secret on the plugin page first');
        const res = await ctx.http.fetch(`${config.site.replace(/\/+$/, '')}/api/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Basic ${btoa(`${config.botEmail}:${key}`)}` },
          body: new URLSearchParams({ type: 'stream', to: config.stream, topic: topicFor(config, message), content: render(message) }),
        });
        let body = {};
        try {
          body = await res.json();
        } catch {
          // Not JSON: fall through to the HTTP status.
        }
        if (!res.ok || body.result !== 'success') throw new Error(`Zulip answered HTTP ${res.status}${body.msg ? `: ${body.msg}` : ''}`);
        ctx.log.info(`Sent ${message.kind} message to #${config.stream}`, { messageId: body.id });
      },
    },
  },
});
