'use strict';
// {{id}}: the data source behind the panel in ui/. Panels have no network access of their own: they
// call window.opsvorn.query('visits'), and Opsvorn runs this function in the plugin's sandbox.
const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  datasources: {
    visits: async (request, ctx) => {
      const count = ((await ctx.kv.get('visits')) || 0) + 1;
      await ctx.kv.set('visits', count);
      return {
        columns: [
          { name: 'metric', type: 'string' },
          { name: 'value', type: 'number' },
        ],
        rows: [
          ['visits', count],
          ['range minutes', Math.round((request.range.toMs - request.range.fromMs) / 60000)],
        ],
      };
    },
  },
});
