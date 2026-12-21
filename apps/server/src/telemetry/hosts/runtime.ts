// Background work for the infrastructure area: the server's own host collector (every instance),
// host discovery from metric series and inventory retention (leader only).
import type { Ctx } from '../../engine/context';
import { VERSION } from '../../version';
import { writeMetrics } from '../metrics/store';
import type { TelemetryLoop, TelemetryRuntime } from '../runtime';
import { HostCollector } from './collect';
import { discoverHosts, pruneHosts, recordHosts } from './store';

/** Collects and stores one round of this machine's metrics as the server's host. */
export async function collectServerHost(ctx: Ctx, collector: HostCollector): Promise<void> {
  const { host, samples } = await collector.collect();
  if (samples.length) {
    const res = await writeMetrics(ctx, samples);
    if (res.rejected) ctx.log.debug(`host metrics: ${res.rejected} samples rejected`, res.errors);
  }
  await recordHosts(ctx, [{ ...host, source: 'server' }]);
}

export const hostsRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    const loops: TelemetryLoop[] = [
      {
        name: 'hosts.discovery',
        intervalMs: 60_000,
        leaderOnly: true,
        firstDelayMs: 5_000,
        fn: () => discoverHosts(ctx),
      },
      {
        name: 'hosts.retention',
        intervalMs: 3_600_000,
        leaderOnly: true,
        firstDelayMs: 120_000,
        fn: async () => {
          const removed = await pruneHosts(ctx, ctx.config.hostRetentionDays);
          if (removed) ctx.log.info(`removed ${removed} host${removed === 1 ? '' : 's'} not seen for ${ctx.config.hostRetentionDays} days`);
        },
      },
    ];
    if (ctx.config.hostMetrics) {
      const log = ctx.log.child('hosts');
      const collector = new HostCollector({
        hostName: ctx.config.hostName,
        tags: ctx.config.hostTags,
        agentVersion: VERSION,
        log: (message) => log.warn(message),
      });
      loops.push({ name: 'hosts.collector', intervalMs: 15_000, leaderOnly: false, firstDelayMs: 1_000, fn: () => collectServerHost(ctx, collector) });
    }
    return loops;
  },
  services: () => [],
};
