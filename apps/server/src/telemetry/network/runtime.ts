// Background work for network monitoring. Every instance runs the UDP collectors (flows and traps),
// flushes its flow aggregator and keeps its address index fresh; the leader polls SNMP devices,
// runs path tests, rolls flows up into hourly rows and applies retention.
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { TelemetryLoop, TelemetryRuntime, TelemetryService } from '../runtime';
import { flowAggregator } from './aggregate';
import { networkCollector } from './collector';
import { pollDueDevices } from './devices';
import { settleDiscoveries } from './discovery';
import { networkEnricher } from './enrich';
import { runDuePathTests } from './paths';
import { applyNetworkRetention, rollupNetworkFlows } from './rollup';
import { loadNetworkSettings, networkEnv } from './settings';
import { trapReceiver } from './traps';

/** Re-reads the settings (another instance may have changed them) and re-binds the collectors to match. */
export async function syncNetworkCollectors(ctx: Ctx): Promise<void> {
  const settings = await loadNetworkSettings(ctx);
  await networkCollector(ctx).apply(settings, networkEnv());
}

export const networkRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    const loops: TelemetryLoop[] = [
      { name: 'network.flush', intervalMs: 10_000, leaderOnly: false, firstDelayMs: 10_000, fn: () => flowAggregator(ctx).flush() },
      { name: 'network.settings', intervalMs: 30_000, leaderOnly: false, firstDelayMs: 30_000, fn: () => syncNetworkCollectors(ctx) },
      { name: 'network.enrich', intervalMs: 60_000, leaderOnly: false, firstDelayMs: 2_000, fn: () => networkEnricher(ctx).ensure(55_000) },
      { name: 'network.devices', intervalMs: 5_000, leaderOnly: true, firstDelayMs: 3_000, fn: () => pollDueDevices(ctx) },
      { name: 'network.paths', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 8_000, fn: () => runDuePathTests(ctx) },
      { name: 'network.rollup', intervalMs: 300_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => rollupNetworkFlows(ctx) },
      {
        name: 'network.retention',
        intervalMs: 3_600_000,
        leaderOnly: true,
        firstDelayMs: 180_000,
        fn: async () => {
          const r = await applyNetworkRetention(ctx);
          const removed = r.flows + r.flowsHourly + r.interfaces + r.traps + r.pathRuns + r.discoveries + r.exporters;
          if (removed) ctx.log.info(`network retention removed ${removed} rows`, r);
        },
      },
    ];
    return loops;
  },
  services: (ctx): TelemetryService[] => [
    {
      name: 'network-collector',
      start: async () => {
        networkCollector(ctx).reset();
        try {
          await syncNetworkCollectors(ctx);
        } catch (err) {
          // Collectors are optional: the rest of the server runs without them.
          ctx.log.warn(`network: starting the collectors failed: ${errorMessage(err)}`);
        }
      },
      stop: async () => {
        await networkCollector(ctx).stop();
        await flowAggregator(ctx)
          .flush({ all: true })
          .catch((err: unknown) => ctx.log.warn(`network: final flow flush failed: ${errorMessage(err)}`));
        await trapReceiver(ctx)
          .stop()
          .catch((err: unknown) => ctx.log.warn(`network: final trap flush failed: ${errorMessage(err)}`));
        networkEnricher(ctx).stop();
        await settleDiscoveries(ctx);
      },
    },
  ],
};
