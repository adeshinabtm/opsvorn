import type { TelemetryRuntime, TelemetryService } from '../runtime';
import { scrapeScheduler } from './scrape';
import { statsdListener } from './statsd-listener';
import { pruneUsage, usageMeter } from './usage';

/** Background loops and listeners for the intake area (see ../runtime.ts). */
export const intakeRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Usage rows older than the usage retention are deleted once an hour.
    { name: 'intake-usage-prune', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => pruneUsage(ctx) },
    // Prometheus scrape targets: due scrapes are started every second (they run in the background).
    { name: 'intake-scrape', intervalMs: 1_000, leaderOnly: true, firstDelayMs: 2_000, fn: () => scrapeScheduler(ctx).tick() },
  ],
  services: (ctx) => {
    const statsd = statsdListener(ctx);
    const services: TelemetryService[] = [
      {
        // Scrapes in progress are cancelled when the engine stops.
        name: 'intake-scrape',
        start: async () => scrapeScheduler(ctx).start(),
        stop: () => scrapeScheduler(ctx).stop(),
      },
    ];
    // StatsD/DogStatsD over UDP when OPSVORN_STATSD_PORT is set; stopping writes the current window.
    if (statsd) services.push({ name: 'intake-statsd', start: () => statsd.start(), stop: () => statsd.stop() });
    services.push({
      // Usage counters are buffered in memory. The engine stops services concurrently, so the final usage
      // flush first waits for the other intake services (whose last writes record usage); their stops are idempotent.
      name: 'intake-usage',
      start: async () => usageMeter(ctx).open(),
      stop: async () => {
        await Promise.allSettled([scrapeScheduler(ctx).stop(), statsd?.stop()]);
        await usageMeter(ctx).close();
      },
    });
    return services;
  },
};
