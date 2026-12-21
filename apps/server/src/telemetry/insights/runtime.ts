// Background loops of the insights area (leader only): anomaly detection once a minute, deployment
// change events from newly seen service versions, and retention.
import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { applyInsightRetention, runDetection } from './engine';
import { scanDeployEvents } from './events';

export const insightsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'insights-detect',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: async () => {
        const stats = await runDetection(ctx);
        if (stats.errors.length) ctx.log.warn(`insights: detection run finished with errors: ${stats.errors.slice(0, 3).join('; ')}`);
        return stats;
      },
    },
    {
      name: 'insights-deploy-events',
      intervalMs: 30_000,
      leaderOnly: true,
      firstDelayMs: 10_000,
      fn: () =>
        scanDeployEvents(ctx).catch((err: unknown) => {
          ctx.log.warn(`insights: deployment event scan failed: ${errorMessage(err)}`);
          return 0;
        }),
    },
    {
      name: 'insights-retention',
      intervalMs: 3_600_000,
      leaderOnly: true,
      firstDelayMs: 120_000,
      fn: () => applyInsightRetention(ctx),
    },
  ],
  services: () => [],
};
