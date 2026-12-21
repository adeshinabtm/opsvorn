import { setArtifactSaver } from '../../checks/browser';
import type { TelemetryRuntime } from '../runtime';
import { syntheticsService } from './recorder';
import { sweepStaleRuns } from './runs';
import { refreshDueVariables, registerEnvProvider } from './variables';

/**
 * Synthetics: check results become synthetics.check.* metrics on every instance; scheduled checks
 * resolve global variables from the database and keep their step screenshots; the leader refreshes
 * "from test" variables and finishes on-demand runs whose task went away.
 */
export const syntheticsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'synthetics-variables', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => refreshDueVariables(ctx) },
    { name: 'synthetics-stale-runs', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 30_000, fn: () => sweepStaleRuns(ctx) },
  ],
  services: (ctx) => [
    syntheticsService(ctx),
    {
      name: 'synthetics-env',
      async start() {
        registerEnvProvider(ctx);
        setArtifactSaver((b64, ext) => ctx.artifacts.save(b64, ext));
      },
      async stop() {
        setArtifactSaver(null);
      },
    },
  ],
};
