import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the aiops team, already registered in telemetry/runtime.ts: add loops and services.
export const aiopsRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
