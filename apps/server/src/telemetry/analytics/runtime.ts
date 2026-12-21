import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { runRumBridge } from './bridge';
import { MONITOR_LOOP_MS, runDueMonitors } from './monitors';
import { maintainAnalyticsTables, pruneAnalytics } from './prune';
import { snapshotSegments } from './segments';

/** Background loops for product analytics (see ../runtime.ts); all leader-only. */
export const analyticsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'analytics-rum-bridge',
      intervalMs: 15_000,
      leaderOnly: true,
      firstDelayMs: 10_000,
      fn: () => runRumBridge(ctx),
    },
    {
      name: 'analytics-monitors',
      intervalMs: MONITOR_LOOP_MS,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: () => runDueMonitors(ctx),
    },
    {
      name: 'analytics-segments',
      intervalMs: 60 * 60_000,
      leaderOnly: true,
      firstDelayMs: 60_000,
      fn: () => snapshotSegments(ctx).catch((err) => ctx.log.warn(`analytics: segment snapshot failed: ${errorMessage(err)}`)),
    },
    {
      name: 'analytics-retention',
      intervalMs: 30 * 60_000,
      leaderOnly: true,
      firstDelayMs: 45_000,
      fn: () => pruneAnalytics(ctx),
    },
    // Postgres has autovacuum; embedded PGlite needs explicit VACUUM and ANALYZE.
    ...(ctx.dbKind === 'pglite'
      ? [{ name: 'analytics-maintenance', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 75_000, fn: () => maintainAnalyticsTables(ctx) }]
      : []),
  ],
  services: () => [],
};
