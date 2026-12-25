'use strict';
// {{id}}: a check type. Each run of a monitor of this type calls checks['http-text'] with the
// monitor's config (validated against the manifest's schema) and ctx, the capability-gated host API.
const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  checks: {
    'http-text': async (config, ctx) => {
      const expected = Number(config.expectStatus || 200);
      // ctx.fetch only reaches the hosts in permissions.network ("*" here, since the URL is configurable).
      const res = await ctx.fetch(config.url, { timeoutMs: Math.max(1000, ctx.timeoutMs - 500) });
      const facts = { 'Status code': res.status, 'Body size': res.body.length };
      if (res.status !== expected) return { status: 'down', message: `Expected HTTP ${expected}, got ${res.status}`, metrics: facts };
      if (config.contains && !res.body.includes(config.contains)) {
        return { status: 'down', message: `The response does not contain "${config.contains}"`, metrics: facts };
      }
      // up, degraded (shown as "Degraded: …") or down; latencyMs defaults to the call's duration.
      return { status: 'up', message: `HTTP ${res.status} in ${res.durationMs} ms`, latencyMs: res.durationMs, metrics: facts };
    },
  },
});
