import type { TelemetryRuntime } from '../../telemetry/runtime';
import { evaluateAlertRules } from './alerts';
import { syncDeployReleases } from './commits';
import { deliverWebhooks } from './integrations';
import { consumeErrorLogs } from './logs-consumer';
import { errorMaintenance } from './maintenance';
import { pollErrorSources } from './sources';

/** Background loops for unified error tracking (see ../runtime.ts). All run on the leader only. */
export const errorTrackingRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Error and critical log lines that carry an exception become error events.
    { name: 'errors-logs', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => consumeErrorLogs(ctx) },
    // Pull sources registered by other areas (mobile crashes, cloud error feeds).
    { name: 'errors-sources', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => pollErrorSources(ctx) },
    // Issue alert rules: new issues, regressions, spikes, users and frequency, paged through on-call.
    { name: 'errors-alerts', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 10_000, fn: () => evaluateAlertRules(ctx) },
    { name: 'errors-webhooks', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 10_000, fn: () => deliverWebhooks(ctx) },
    // Deployment change events become releases (with commits for suspect commits).
    { name: 'errors-releases', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => syncDeployReleases(ctx) },
    // Ignore periods, automatic priority and retention.
    { name: 'errors-maintenance', intervalMs: 10 * 60_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => errorMaintenance(ctx) },
  ],
  services: () => [],
};
