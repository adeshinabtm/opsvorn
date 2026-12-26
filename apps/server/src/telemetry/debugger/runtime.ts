import type { TelemetryRuntime } from '../runtime';
import { debuggerHousekeeping } from './probes';

export const debuggerRuntime: TelemetryRuntime = {
  services: () => [],
  loops: (ctx) => [{ name: 'debugger.housekeeping', intervalMs: 10 * 60_000, leaderOnly: true, firstDelayMs: 90_000, fn: () => debuggerHousekeeping(ctx) }],
};
