import { errorMessage } from '../../lib/util';
import type { Ctx } from '../../engine/context';
import type { TelemetryRuntime, TelemetryService } from '../runtime';
import { apmAgentService } from './agent-port';
import { dogstatsdProxyAggregator } from './dogstatsd';
import { fluentService } from './fluent';
import { otlpGrpcService } from './grpc-otlp';
import { recomputeAdaptiveRates } from './sampling';
import { flushSamplingStats, pruneSamplingStats } from './sampling-stats';

/** Flushes the DogStatsD-over-HTTP aggregator at each window boundary, like the UDP listener does. */
function dogstatsdProxyService(ctx: Ctx): TelemetryService {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  const schedule = () => {
    const proxy = dogstatsdProxyAggregator(ctx);
    if (!running || !proxy) return;
    const every = proxy.config.flushMs;
    timer = setTimeout(() => {
      timer = null;
      void proxy.flush().finally(schedule);
    }, every - (Date.now() % every) + 20);
    timer.unref();
  };
  return {
    name: 'wire-dogstatsd-proxy',
    start: async () => {
      running = true;
      schedule();
    },
    stop: async () => {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      await dogstatsdProxyAggregator(ctx, false)
        ?.flush()
        .catch((err: unknown) => ctx.log.warn(`wire: final DogStatsD proxy flush failed: ${errorMessage(err)}`));
    },
  };
}

/** Background work for the wire protocols (see ../runtime.ts). */
export const wireRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Sampling statistics are counted in memory and added to sampling_stats every 10 seconds (all instances).
    { name: 'wire-sampling-stats', intervalMs: 10_000, leaderOnly: false, firstDelayMs: 10_000, fn: () => flushSamplingStats(ctx) },
    { name: 'wire-sampling-stats-prune', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 300_000, fn: () => pruneSamplingStats(ctx) },
    // Adaptive sampling rates follow the observed traffic.
    { name: 'wire-adaptive-sampling', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => recomputeAdaptiveRates(ctx) },
  ],
  services: (ctx) => {
    const services: TelemetryService[] = [dogstatsdProxyService(ctx), apmAgentService(ctx), otlpGrpcService(ctx), fluentService(ctx)];
    const others = [...services];
    services.push({
      // The engine stops services concurrently: the last statistics flush waits for the listeners (idempotent stops).
      name: 'wire-sampling-stats',
      start: async () => undefined,
      stop: async () => {
        await Promise.allSettled(others.map((s) => s.stop()));
        await flushSamplingStats(ctx).catch((err: unknown) => ctx.log.warn(`wire: final sampling statistics flush failed: ${errorMessage(err)}`));
      },
    });
    return services;
  },
};
