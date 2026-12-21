import type { TelemetryRuntime } from '../../telemetry/runtime';
import { runFindingAlerts } from './alerting';
import { refreshAllContexts } from './context';
import { expireIgnores } from './lifecycle';
import { failStaleScans, pruneScans, stopScans } from './scan';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Code security background work: runtime context, alerts, ignore expiry and scan housekeeping. */
export const codeSecRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      // Production reachability from APM, then pages/notifications for findings that became reachable.
      name: 'codesec-context',
      intervalMs: 10 * MIN,
      leaderOnly: true,
      firstDelayMs: 45_000,
      fn: async () => {
        await refreshAllContexts(ctx);
        return runFindingAlerts(ctx);
      },
    },
    { name: 'codesec-ignore-expiry', intervalMs: HOUR, leaderOnly: true, firstDelayMs: 2 * MIN, fn: () => expireIgnores(ctx) },
    { name: 'codesec-stale-scans', intervalMs: 5 * MIN, leaderOnly: true, firstDelayMs: MIN, fn: () => failStaleScans(ctx) },
    { name: 'codesec-retention', intervalMs: 24 * HOUR, leaderOnly: true, firstDelayMs: 10 * MIN, fn: () => pruneScans(ctx) },
  ],
  services: (ctx) => [
    {
      // Scans run in-process; stopping drops queued jobs (marked failed) and gives the running one a moment.
      name: 'codesec-scans',
      start: async () => {},
      stop: () => stopScans(ctx),
    },
  ],
};
