import type { TelemetryRuntime } from '../../telemetry/runtime';

// Stub owned by the promql team, already registered in telemetry/runtime.ts: add loops and services.
export const promqlRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
