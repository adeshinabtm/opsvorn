import type { TelemetryRuntime } from '../runtime';
import { maintainLogs, pruneLogs } from './store';

/** Background loops and listeners for the logs area (see ../runtime.ts). */
export const logsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'logs-retention',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: async () => {
        await pruneLogs(ctx);
        await maintainLogs(ctx);
      },
    },
  ],
  services: () => [],
};
