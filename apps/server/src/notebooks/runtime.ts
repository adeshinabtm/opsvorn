import type { TelemetryRuntime } from '../telemetry/runtime';
import { liveFor } from './live';
import { runDueReports } from './report';
import { pruneShares } from './share';

export const notebooksRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'notebook-reports', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => runDueReports(ctx) },
    // Presence lives in each instance's memory, so every instance sweeps its own.
    { name: 'notebook-presence', intervalMs: 15_000, leaderOnly: false, fn: async () => liveFor(ctx).sweep() },
    { name: 'notebook-share-prune', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => pruneShares(ctx) },
  ],
  services: () => [],
};
