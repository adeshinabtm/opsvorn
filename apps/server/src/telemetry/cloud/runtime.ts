import type { TelemetryRuntime } from '../runtime';
import { registerCloudModules } from './modules';
import { cloudPoller } from './poller';

export const cloudRuntime: TelemetryRuntime = {
  loops(ctx) {
    registerCloudModules();
    return [{ name: 'cloud-poll', intervalMs: 5_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => cloudPoller(ctx).tick() }];
  },
  services(ctx) {
    registerCloudModules();
    return [{ name: 'cloud-poll', start: async () => cloudPoller(ctx).start(), stop: () => cloudPoller(ctx).stop() }];
  },
};
