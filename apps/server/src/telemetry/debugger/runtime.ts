import type { TelemetryRuntime } from '../runtime';

// Stub owned by the debugger team, already registered in telemetry/runtime.ts: add loops and services.
export const debuggerRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
