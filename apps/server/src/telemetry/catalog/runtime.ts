// Background loops of the catalog (leader only): scorecard evaluation every 5 minutes (facts from
// telemetry, monitors, SLOs, paging… then every rule) and due git syncs every minute.
import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { gitSyncTick } from './git';
import { evaluateCatalog } from './scorecards';

export const catalogRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'catalog.scorecards',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: () =>
        evaluateCatalog(ctx).catch((err: unknown) => {
          ctx.log.warn(`catalog: scorecard evaluation failed: ${errorMessage(err)}`);
          return null;
        }),
    },
    {
      name: 'catalog.git-sync',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: () =>
        gitSyncTick(ctx).catch((err: unknown) => {
          ctx.log.warn(`catalog: git sync failed: ${errorMessage(err)}`);
          return 0;
        }),
    },
  ],
  services: () => [],
};
