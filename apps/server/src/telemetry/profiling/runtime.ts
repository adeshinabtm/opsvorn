// Background work of the profiling area (see ../runtime.ts): hourly rollups, retention and the
// optional self-profiler.
import type { TelemetryRuntime } from '../runtime';
import { applyProfileRetention } from './retention';
import { rollupProfiles } from './rollup';
import { SelfProfiler, selfProfilingEnabled } from './selfprofile';

export const profilingRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'profiling-rollup', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => rollupProfiles(ctx) },
    { name: 'profiling-retention', intervalMs: 10 * 60_000, leaderOnly: true, firstDelayMs: 90_000, fn: () => applyProfileRetention(ctx) },
  ],
  services: (ctx) => (selfProfilingEnabled() ? [new SelfProfiler(ctx)] : []),
};
