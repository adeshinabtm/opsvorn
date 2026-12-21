import type { TelemetryRuntime } from '../../telemetry/runtime';

// Stub owned by the serverless team, already registered in telemetry/runtime.ts: add loops and services.
export const serverlessRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
