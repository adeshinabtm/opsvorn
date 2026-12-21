// Background work for status pages: subscriber events and deliveries, maintenance notices, custom domain
// verification, third-party component polling and analytics flushing.
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { flushAnalytics, pruneAnalytics } from './analytics';
import { processDeliveries, stopDeliveries } from './delivery';
import { checkDomains } from './domains';
import { processStatusEvents } from './events';
import { pruneExternal, refreshExternal } from './external';
import { processMaintenanceEvents } from './maintenance';

const PRUNE_EVERY_MS = 3_600_000;
const lastPrune = new WeakMap<Ctx, number>();

/** Incident updates and maintenance milestones become subscriber events. */
export async function runStatusEvents(ctx: Ctx): Promise<void> {
  await processStatusEvents(ctx);
  await processMaintenanceEvents(ctx);
}

async function analytics(ctx: Ctx): Promise<void> {
  await flushAnalytics(ctx);
  if (!ctx.isLeader() || Date.now() - (lastPrune.get(ctx) ?? 0) < PRUNE_EVERY_MS) return;
  lastPrune.set(ctx, Date.now());
  await pruneAnalytics(ctx);
}

export const statusPagesRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'statuspages:events', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => runStatusEvents(ctx) },
    { name: 'statuspages:deliveries', intervalMs: 5_000, leaderOnly: true, firstDelayMs: 6_000, fn: () => processDeliveries(ctx) },
    { name: 'statuspages:domains', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => checkDomains(ctx) },
    {
      name: 'statuspages:external',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 10_000,
      fn: async () => {
        await refreshExternal(ctx);
        await pruneExternal(ctx);
      },
    },
    { name: 'statuspages:analytics', intervalMs: 30_000, leaderOnly: false, fn: () => analytics(ctx) },
  ],
  services: (ctx) => {
    let unsubscribe: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    return [
      {
        // Tells subscribers about incident updates within a second or two instead of waiting for the loop.
        name: 'statuspages:incident-events',
        async start() {
          unsubscribe = ctx.bus.subscribe((e) => {
            if (e.type !== 'incident' || timer || !ctx.isLeader()) return;
            timer = setTimeout(() => {
              timer = null;
              processStatusEvents(ctx)
                .then(() => processDeliveries(ctx))
                .catch((err) => ctx.log.warn(`status page events failed: ${errorMessage(err)}`));
            }, 1_000);
            timer.unref?.();
          });
        },
        async stop() {
          unsubscribe?.();
          unsubscribe = null;
          if (timer) clearTimeout(timer);
          timer = null;
          stopDeliveries(ctx);
          await flushAnalytics(ctx).catch(() => undefined);
        },
      },
    ];
  },
};
