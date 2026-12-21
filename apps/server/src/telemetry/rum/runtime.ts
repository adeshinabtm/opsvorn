import type { TelemetryRuntime } from '../runtime';
import { pruneRum } from './retention';

/** Background loops for Real User Monitoring (see ../runtime.ts). */
export const rumRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'rum-retention',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      // Space is reclaimed by the engine's autovacuum on PGlite (autovacuum itself on Postgres).
      fn: () => pruneRum(ctx),
    },
  ],
  services: () => [],
};
