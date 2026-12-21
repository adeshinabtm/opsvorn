// Background loops of Data Streams Monitoring (leader only): checkpoint linking, Datadog stats waiting
// for their parent, Kafka offset polling, lag metric import, data_streams.* lag gauges, monitors and
// retention.
import type { TelemetryRuntime } from '../runtime';
import { pollKafkaClusters } from './kafka-poller';
import { syncLagMetrics } from './lag';
import { emitLagMetrics } from './metrics';
import { evaluateDsmMonitors } from './monitors';
import { resolveDdPending } from './pipeline-stats';
import { PROCESS_BATCH, processCheckpoints } from './process';
import { pruneDataStreams } from './retention';

/** One dsm.process run keeps claiming batches until caught up or out of this budget. */
const PROCESS_BUDGET_MS = 8_000;

export const dataStreamsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'dsm.process',
      intervalMs: 10_000,
      leaderOnly: true,
      firstDelayMs: 5_000,
      fn: async () => {
        const started = Date.now();
        for (;;) {
          const run = await processCheckpoints(ctx);
          if (run.claimed < PROCESS_BATCH || Date.now() - started > PROCESS_BUDGET_MS) break;
        }
      },
    },
    { name: 'dsm.dd-pending', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 7_000, fn: () => resolveDdPending(ctx) },
    { name: 'dsm.kafka', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 12_000, fn: () => pollKafkaClusters(ctx) },
    { name: 'dsm.lag-metrics', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => syncLagMetrics(ctx) },
    { name: 'dsm.metrics', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 25_000, fn: () => emitLagMetrics(ctx) },
    { name: 'dsm.monitors', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 30_000, fn: () => evaluateDsmMonitors(ctx) },
    { name: 'dsm.retention', intervalMs: 10 * 60_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => pruneDataStreams(ctx) },
  ],
  services: () => [],
};
