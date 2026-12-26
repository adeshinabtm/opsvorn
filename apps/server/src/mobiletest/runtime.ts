import type { TelemetryRuntime } from '../telemetry/runtime';

// Mobile monitors use the ordinary scheduler and synthetic task sink; there is no separate loop.
export const mobileTestsRuntime: TelemetryRuntime = {
  loops: () => [],
  services: () => [],
};
