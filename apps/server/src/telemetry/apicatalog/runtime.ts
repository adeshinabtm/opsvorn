import type { TelemetryRuntime } from '../../telemetry/runtime';

// Stub owned by the apicatalog team, already registered in telemetry/runtime.ts: add loops and services.
export const apiCatalogRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
