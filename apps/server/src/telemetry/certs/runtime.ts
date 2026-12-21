// Background work of the certificates area (leader only): scanning due endpoints, discovery from
// monitors, RDAP and certificate transparency polling, alert evaluation, gauges and retention.
import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../runtime';
import { pollDueCt, pruneCt, reconcileCt } from './ct';
import { discover } from './discovery';
import { evaluateAll, scanAllDue } from './engine';
import { writeCertMetrics } from './metrics';
import { checkDueDomains } from './rdap';
import { loadCertSettings } from './settings';
import { pruneHistory } from './store';

export const certsRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    const guard =
      (what: string, fn: () => Promise<unknown>) =>
      async (): Promise<unknown> => {
        try {
          return await fn();
        } catch (err) {
          ctx.log.warn(`certificates: ${what} failed: ${errorMessage(err)}`);
          return null;
        }
      };
    return [
      { name: 'certs-scan', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 5_000, fn: guard('scanning', () => scanAllDue(ctx)) },
      {
        name: 'certs-discover',
        intervalMs: 10 * 60_000,
        leaderOnly: true,
        firstDelayMs: 3_000,
        fn: guard('discovery', async () => {
          const settings = await loadCertSettings(ctx.db);
          return settings.autoDiscover || settings.autoDiscoverDomains ? discover(ctx, settings) : null;
        }),
      },
      {
        name: 'certs-domains',
        intervalMs: 5 * 60_000,
        leaderOnly: true,
        firstDelayMs: 15_000,
        fn: guard('domain checks', async () => ({ rdap: await checkDueDomains(ctx), ct: await pollDueCt(ctx) })),
      },
      {
        name: 'certs-evaluate',
        intervalMs: 5 * 60_000,
        leaderOnly: true,
        firstDelayMs: 60_000,
        fn: guard('alert evaluation', async () => {
          await evaluateAll(ctx);
          return reconcileCt(ctx);
        }),
      },
      { name: 'certs-metrics', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 30_000, fn: guard('metrics', () => writeCertMetrics(ctx)) },
      {
        name: 'certs-retention',
        intervalMs: 3_600_000,
        leaderOnly: true,
        firstDelayMs: 300_000,
        fn: guard('retention', async () => {
          await pruneHistory(ctx, await loadCertSettings(ctx.db));
          await pruneCt(ctx);
        }),
      },
    ];
  },
  services: () => [],
};
