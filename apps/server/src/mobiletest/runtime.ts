import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the mobiletest team, already registered in telemetry/runtime.ts: add loops and services.
export const mobileTestsRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
