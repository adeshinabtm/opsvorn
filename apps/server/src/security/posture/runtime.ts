import type { TelemetryRuntime } from '../../telemetry/runtime';
import { maybeSendDigest } from './alerting';
import { expireMutes } from './findings';
import { loadCatalog } from './rules';
import { pruneHistory, refreshScores, scanDueAccounts } from './scan';

// Background work of cloud security posture management: scheduled scans of enabled accounts, mute
// expiry, the daily digest and history retention. All leader-only: one instance scans a shared
// database.
export const postureRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'posture-scheduler', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => scanDueAccounts(ctx) },
    {
      name: 'posture-mute-expiry',
      intervalMs: 60_000,
      leaderOnly: true,
      fn: async () => {
        if (await expireMutes(ctx, () => loadCatalog(ctx))) await refreshScores(ctx);
      },
    },
    { name: 'posture-digest', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => maybeSendDigest(ctx) },
    { name: 'posture-retention', intervalMs: 3600_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => pruneHistory(ctx) },
  ],
  services: () => [],
};
