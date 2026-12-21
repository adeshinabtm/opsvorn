// Background work of the Data explorer (leader only): SQL monitors, scheduled reports and
// materialized view refreshes. Each loop handles what is due and leaves the rest to the next tick.
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { evaluateDueMonitors } from './monitors';
import { runDueReports } from './reports';
import { refreshDueViews } from './tables';

export const explorerRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'explorer-monitors', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => evaluateDueMonitors(ctx) },
    { name: 'explorer-reports', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 10_000, fn: () => runDueReports(ctx) },
    { name: 'explorer-views', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => refreshDueViews(ctx) },
  ],
  services: () => [],
};
