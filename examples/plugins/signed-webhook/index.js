'use strict';
// Signed webhook: a workflow action that POSTs JSON with an HMAC-SHA256 signature.
const { definePlugin } = require('@vigil/plugin-sdk');

module.exports = definePlugin({
  actions: {
    send: {
      async run(input, ctx) {
        const secret = await ctx.secrets.get('WEBHOOK_SECRET');
        if (!secret) throw new Error('Set the WEBHOOK_SECRET secret on the plugin page first');
        let payload;
        try {
          payload = JSON.parse(input.payload || '{}');
        } catch {
          throw new Error('The payload is not valid JSON');
        }
        const deliveryId = ctx.crypto.randomUUID();
        const timestamp = String(Math.floor(Date.now() / 1000));
        const body = JSON.stringify({ event: input.event, deliveryId, sentAt: new Date().toISOString(), run: ctx.run || null, payload });
        const signature = `sha256=${ctx.crypto.hmacSha256(secret, `${timestamp}.${body}`)}`;
        const res = await ctx.http.fetch(input.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [ctx.settings.header || 'X-Vigil-Signature']: signature,
            'x-vigil-timestamp': timestamp,
            'x-vigil-event': input.event,
            'x-vigil-delivery': deliveryId,
          },
          body,
        });
        if (!res.ok) throw new Error(`The endpoint answered HTTP ${res.status}: ${res.body.slice(0, 200)}`);
        ctx.log.info(`Delivered ${input.event} to ${new URL(input.url).host}`, { deliveryId, status: res.status });
        return { status: res.status, deliveryId, signature, durationMs: res.durationMs };
      },
    },
  },
});
