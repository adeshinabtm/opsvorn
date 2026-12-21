// Background loops of the dev tools area (leader only): finishing CI runs into traces and metrics,
// reading pipeline runs from OpenTelemetry CI/CD spans, failure detection from alerts after deploys,
// version reconciliation and retention.
import { errorMessage } from '../../lib/util';
import type { TelemetryLoop, TelemetryRuntime } from '../runtime';
import { finalizeCiRuns, purgeCi } from './ci';
import { checkDeploymentAlerts, reconcileVersions } from './deployments';
import { trimDeliveries } from './integrations';
import { scanOtelCi } from './otel-ci';

export const devtoolsRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    const loop = (name: string, intervalMs: number, firstDelayMs: number, fn: () => Promise<unknown>): TelemetryLoop => ({
      name,
      intervalMs,
      leaderOnly: true,
      firstDelayMs,
      fn: () =>
        fn().catch((err: unknown) => {
          ctx.log.warn(`devtools: ${name} failed: ${errorMessage(err)}`);
          return null;
        }),
    });
    return [
      loop('devtools-ci-finalize', 10_000, 5_000, () => finalizeCiRuns(ctx)),
      loop('devtools-otel-ci', 60_000, 45_000, () => scanOtelCi(ctx)),
      loop('devtools-deploy-alerts', 60_000, 15_000, () => checkDeploymentAlerts(ctx)),
      loop('devtools-versions', 120_000, 30_000, () => reconcileVersions(ctx)),
      loop('devtools-deliveries', 600_000, 60_000, () => trimDeliveries(ctx)),
      loop('devtools-ci-retention', 3_600_000, 180_000, () => purgeCi(ctx)),
    ];
  },
  services: () => [],
};
