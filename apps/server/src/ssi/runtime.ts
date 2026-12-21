import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the ssi team, already registered in telemetry/runtime.ts: add loops and services.
export const ssiRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
