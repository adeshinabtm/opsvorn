import type { TelemetryRuntime } from '../runtime';
import { applyMetricRetention, computeMetricRollups } from './rollups';
import { resetMetricCaches } from './store';

/** Background loops for the metrics area: 5-minute rollups and retention (leader only). */
export const metricsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'metrics.rollups',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 15_000,
      fn: async () => {
        // drain the queue in slices so one run never holds the loop for long
        for (let i = 0; i < 10; i++) {
          const run = await computeMetricRollups(ctx, { maxWindows: 200 });
          if (run.windows < 200) break;
        }
      },
    },
    {
      name: 'metrics.retention',
      intervalMs: 10 * 60_000,
      leaderOnly: true,
      firstDelayMs: 60_000,
      fn: async () => {
        const run = await applyMetricRetention(ctx);
        if (run.series) resetMetricCaches(ctx);
        if (run.points || run.rollups || run.series) ctx.log.debug('metric retention', run);
      },
    },
  ],
  services: () => [],
};
