import type { TelemetryRuntime } from '../telemetry/runtime';
import { cleanCoverage } from './reports';
import { advanceOpenRuns, cleanRuns, watchDeployments } from './runs';

export const qualityRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'quality-gates',
      intervalMs: 15_000,
      leaderOnly: true,
      fn: async () => {
        await watchDeployments(ctx);
        await advanceOpenRuns(ctx);
      },
      firstDelayMs: 20_000,
    },
    {
      name: 'quality-retention',
      intervalMs: 6 * 3_600_000,
      leaderOnly: true,
      fn: async () => {
        await cleanCoverage(ctx);
        await cleanRuns(ctx);
      },
      firstDelayMs: 600_000,
    },
  ],
  services: () => [],
};
