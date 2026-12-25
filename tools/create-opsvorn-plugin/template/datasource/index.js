'use strict';
// {{id}}: a data source for dashboard widgets and UI panels. request holds the widget's query
// (validated against the manifest's schema), the time range and a point budget.
const { definePlugin } = require('@opsvorn/plugin-sdk');

module.exports = definePlugin({
  datasources: {
    'random-walk': (request) => {
      const { fromMs, toMs } = request.range;
      const step = Math.max(request.intervalMs, Math.ceil((toMs - fromMs) / 200));
      const series = [];
      for (let s = 1; s <= request.query.series; s++) {
        let value = 50;
        const points = [];
        for (let t = fromMs; t <= toMs; t += step) {
          value = Math.max(0, value + (Math.random() - 0.5) * request.query.volatility);
          points.push([t, Math.round(value * 100) / 100]);
        }
        series.push({ name: `walk ${s}`, tags: { walk: String(s) }, points });
      }
      // { series: [{ name, tags, points: [[ms, value]] }] } or a table: { columns, rows }.
      return { series };
    },
  },
});
