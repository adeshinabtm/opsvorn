import type { TelemetryRuntime } from '../../telemetry/runtime';

// Stub owned by the workload team, already registered in telemetry/runtime.ts: add loops and services.
export const workloadRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
