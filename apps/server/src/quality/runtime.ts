import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the quality team, already registered in telemetry/runtime.ts: add loops and services.
export const qualityRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
