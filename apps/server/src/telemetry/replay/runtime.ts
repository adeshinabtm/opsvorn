import type { TelemetryRuntime } from '../../telemetry/runtime';
import { pruneReplays } from './retention';

/** Background loops of session replay (see ../runtime.ts). */
export const replayRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'replay-retention',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 45_000,
      fn: () => pruneReplays(ctx),
    },
  ],
  services: () => [],
};
