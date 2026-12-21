import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the chatops team, already registered in telemetry/runtime.ts: add loops and services.
export const chatopsRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
