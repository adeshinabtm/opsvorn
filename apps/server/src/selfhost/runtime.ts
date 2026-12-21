import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the selfhost team, already registered in telemetry/runtime.ts: add loops and services.
export const selfhostRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
