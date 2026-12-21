import type { TelemetryRuntime } from '../telemetry/runtime';
import { flushSearchAnalytics, pruneSearchAnalytics } from './analytics';
import { disposeSearchIndex, refreshSearchIndex, searchIndex } from './live';
import { ensureSearchRegistered } from './setup';

// Every instance keeps its own in-process index fresh (cheap incremental reads); analytics are
// buffered per instance and flushed in batches; old analytics are pruned by the leader.
export const searchRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    ensureSearchRegistered();
    return [
      { name: 'search-index', intervalMs: 5_000, leaderOnly: false, firstDelayMs: 1_500, fn: () => refreshSearchIndex(ctx) },
      { name: 'search-analytics-flush', intervalMs: 15_000, leaderOnly: false, firstDelayMs: 15_000, fn: () => flushSearchAnalytics(ctx) },
      { name: 'search-analytics-prune', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => pruneSearchAnalytics(ctx) },
    ];
  },
  services: (ctx) => [
    {
      name: 'search-index',
      async start() {
        ensureSearchRegistered();
        // Creates the index and its bus subscription, so entity changes are picked up right away.
        searchIndex(ctx);
      },
      async stop() {
        await flushSearchAnalytics(ctx, true).catch(() => undefined);
        disposeSearchIndex(ctx);
      },
    },
  ],
};
