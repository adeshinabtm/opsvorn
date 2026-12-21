import type { TelemetryRuntime } from '../telemetry/runtime';

// Stub owned by the hostagent team, already registered in telemetry/runtime.ts: add loops and services.
export const agentRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
