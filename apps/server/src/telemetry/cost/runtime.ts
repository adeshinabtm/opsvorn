// Background work of Cloud Cost Management, all leader only: scheduled export sources, budget
// notices, anomaly detection, re-allocation of the latest days (metric-proportional splits follow
// live telemetry), the cost.amortized metric and the cleanup of abandoned uploads.
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { addDays } from '../../shared/cost';
import { runAllocation } from './allocation';
import { detectAnomalies } from './anomalies';
import { evaluateBudgets } from './budgets';
import { costBounds } from './data';
import { pruneStagedImports } from './ingest';
import { syncCostMetrics } from './metrics';
import { runDueSources } from './sources';

const MINUTE = 60_000;
/** Days re-allocated every hour (bills keep changing for a few days). */
const REALLOCATE_DAYS = 3;

export const costRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'cost.sources', intervalMs: MINUTE, leaderOnly: true, firstDelayMs: 30_000, fn: () => runDueSources(ctx) },
    { name: 'cost.budgets', intervalMs: 15 * MINUTE, leaderOnly: true, firstDelayMs: 60_000, fn: () => evaluateBudgets(ctx) },
    { name: 'cost.anomalies', intervalMs: 60 * MINUTE, leaderOnly: true, firstDelayMs: 90_000, fn: () => detectAnomalies(ctx) },
    {
      name: 'cost.allocation',
      intervalMs: 60 * MINUTE,
      leaderOnly: true,
      firstDelayMs: 120_000,
      fn: async () => {
        const { last } = await costBounds(ctx);
        if (last) await runAllocation(ctx, { from: addDays(last, -(REALLOCATE_DAYS - 1)) });
      },
    },
    { name: 'cost.metrics', intervalMs: 10 * MINUTE, leaderOnly: true, firstDelayMs: 150_000, fn: () => syncCostMetrics(ctx) },
    { name: 'cost.cleanup', intervalMs: 60 * MINUTE, leaderOnly: true, firstDelayMs: 180_000, fn: () => pruneStagedImports(ctx) },
  ],
  services: () => [],
};
