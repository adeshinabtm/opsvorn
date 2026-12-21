import type { TelemetryRuntime } from '../../telemetry/runtime';
import { genMetricsMaintenance, runBackfillTick } from './backfill';
import { registerUsageSource } from '../metering/sources';
import { genMetricsTick, startGenMetrics, stopGenMetrics } from './live';
import { generatedMetricsUsageSources } from './usage';

/**
 * Generated metrics: the ingest taps and their flush run on every instance (each counts what it
 * ingests); backfills and registry maintenance run on the leader.
 */
export const genmetricsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'genmetrics.flush',
      intervalMs: 10_000,
      leaderOnly: false,
      firstDelayMs: 10_000,
      fn: () => genMetricsTick(ctx),
    },
    {
      name: 'genmetrics.backfill',
      intervalMs: 5_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: () => runBackfillTick(ctx),
    },
    {
      name: 'genmetrics.maintenance',
      intervalMs: 10 * 60_000,
      leaderOnly: true,
      firstDelayMs: 5 * 60_000,
      fn: async () => {
        const run = await genMetricsMaintenance(ctx);
        if (run.series || run.claims || run.usage) ctx.log.debug('generated metrics maintenance', run);
      },
    },
  ],
  services: (ctx) => {
    let unregister: Array<() => void> = [];
    return [
      {
        name: 'genmetrics.taps',
        start: async () => {
          await startGenMetrics(ctx);
          unregister = generatedMetricsUsageSources.map((s) => registerUsageSource(s));
        },
        stop: async () => {
          for (const off of unregister.splice(0)) off();
          await stopGenMetrics(ctx);
        },
      },
    ];
  },
};
