import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the ddcompat team, already registered in telemetry/runtime.ts: add loops and services.
export const ddcompatRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
