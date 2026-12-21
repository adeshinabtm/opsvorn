import type { TelemetryRuntime } from '../telemetry/runtime';
import { failStaleEvalRuns } from './evals';
import { autoInvestigate, failStaleInvestigations } from './investigate';
import { pruneUsage } from './usage';

/**
 * Background work of the assistant: automatic investigations of new alerts and incidents (when an
 * admin turned them on), recovery of runs interrupted by a restart, and usage-log retention.
 */
export const assistantRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'ai-auto-investigate', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => autoInvestigate(ctx) },
    {
      name: 'ai-stale-runs',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: async () => (await failStaleInvestigations(ctx)) + (await failStaleEvalRuns(ctx)),
    },
    { name: 'ai-usage-retention', intervalMs: 24 * 3_600_000, leaderOnly: true, firstDelayMs: 10 * 60_000, fn: () => pruneUsage(ctx) },
  ],
  services: () => [],
};
