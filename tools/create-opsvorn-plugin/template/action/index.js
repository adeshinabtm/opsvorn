'use strict';
// {{id}}: a workflow action. Workflow steps (and the plugin page's "Run" button) call
// actions['post-json'] with the step's input; later steps can use the result keys declared in the
// manifest's "output" as {{steps.<step id>.output.<key>}}.
const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  actions: {
    'post-json': async (input, ctx) => {
      let payload;
      try {
        payload = JSON.parse(input.payload || '{}');
      } catch {
        throw new Error('The payload is not valid JSON');
      }
      const res = await ctx.fetch(input.url, { method: 'POST', body: payload });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`);
      // A per-plugin key-value store (permissions.storage).
      const sent = ((await ctx.kv.get('sent')) || 0) + 1;
      await ctx.kv.set('sent', sent);
      ctx.log.info(`Posted to ${new URL(input.url).host}`, { status: res.status, workflow: ctx.run ? ctx.run.workflowName : null });
      return { status: res.status, durationMs: res.durationMs, sent };
    },
  },
});
