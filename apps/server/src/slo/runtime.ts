import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { pruneSloEvents } from './events';
import { reportsTick } from './reports';

// SLO points, statuses and policies run in the engine's minute `slo` loop (engine/slo.ts); this
// leader-only loop runs scheduled SLO reports and prunes the SLO timeline.
export const sloRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'slo-reports',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 60_000,
      fn: async () => {
        await reportsTick(ctx);
        try {
          await pruneSloEvents(ctx, Date.now());
        } catch (err) {
          ctx.log.warn(`Pruning SLO events failed: ${errorMessage(err)}`);
        }
      },
    },
  ],
  services: () => [],
};
