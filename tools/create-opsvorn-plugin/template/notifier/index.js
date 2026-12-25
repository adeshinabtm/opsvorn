'use strict';
// {{id}}: a notification channel type. Channels of this type call notifiers['chat-webhook'] with the
// channel's config and the message (title, text, state, severity, url, fields, ...). Throw to report
// a failed delivery: Opsvorn records it and retries like any other channel.
const { definePlugin } = require('@opsvorn/plugin-sdk');

const EMOJI = { triggered: '🔴', down: '🔴', reminder: '🔴', acknowledged: '🟡', degraded: '🟠', resolved: '🟢', up: '🟢', test: '🔵' };

module.exports = definePlugin({
  notifiers: {
    'chat-webhook': async (config, message, ctx) => {
      // Secrets are set by an admin on the plugin page; only names declared in permissions.secrets.
      const token = await ctx.secrets.get('WEBHOOK_TOKEN');
      const lines = [`${EMOJI[message.state] || '•'} ${message.title}`, message.text];
      for (const f of message.fields.slice(0, 10)) lines.push(`${f.name}: ${f.value}`);
      if (message.url) lines.push(message.url);
      const res = await ctx.fetch(config.url, {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: { username: config.username || 'Opsvorn', text: lines.filter(Boolean).join('\n'), state: message.state, severity: message.severity },
      });
      if (!res.ok) throw new Error(`The webhook answered HTTP ${res.status}: ${res.body.slice(0, 200)}`);
    },
  },
});
