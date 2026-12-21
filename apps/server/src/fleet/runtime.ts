// Background work for fleet automation: discovery, rollout steps, health and alert rules, retention
// (leader only), and the ingest tap that notices SDK senders (every instance).
import { and, inArray, isNull, lt, or } from 'drizzle-orm';
import { fleetAgents, fleetEvents } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryRuntime, TelemetryService } from '../telemetry/runtime';
import { busyAgents } from './configs';
import { discoverFleet, FleetTap } from './discovery';
import { evaluateRules, refreshHealth } from './health';
import { tickRollouts } from './rollouts';
import { EVENT_RETENTION_MS } from './store';

const TAP_FLUSH_MS = 30_000;

/** Drops old events, and senders not heard from for the retention period (unless a rollout targets them). */
export async function pruneFleet(ctx: Ctx, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - EVENT_RETENTION_MS);
  await ctx.db.delete(fleetEvents).where(lt(fleetEvents.at, cutoff));
  const stale = await ctx.db
    .select({ id: fleetAgents.id })
    .from(fleetAgents)
    .where(and(lt(fleetAgents.lastSeenAt, cutoff), or(isNull(fleetAgents.lastDataAt), lt(fleetAgents.lastDataAt, cutoff))));
  if (!stale.length) return 0;
  const busy = await busyAgents(ctx);
  const ids = stale.map((s) => s.id).filter((id) => !busy.has(id));
  for (let i = 0; i < ids.length; i += 500) await ctx.db.delete(fleetAgents).where(inArray(fleetAgents.id, ids.slice(i, i + 500)));
  return ids.length;
}

function tapService(ctx: Ctx): TelemetryService {
  const tap = new FleetTap(ctx);
  let timer: NodeJS.Timeout | null = null;
  return {
    name: 'fleet.tap',
    async start() {
      tap.start();
      timer = setInterval(() => void tap.flush(), TAP_FLUSH_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      tap.stop();
      await tap.flush();
    },
  };
}

export const fleetRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'fleet.discovery', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 10_000, fn: () => discoverFleet(ctx).then(() => undefined) },
    { name: 'fleet.rollouts', intervalMs: 5_000, leaderOnly: true, firstDelayMs: 3_000, fn: () => tickRollouts(ctx) },
    {
      name: 'fleet.health',
      intervalMs: 30_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: async () => {
        await refreshHealth(ctx);
        await evaluateRules(ctx);
      },
    },
    {
      name: 'fleet.retention',
      intervalMs: 3_600_000,
      leaderOnly: true,
      firstDelayMs: 300_000,
      fn: async () => {
        try {
          const removed = await pruneFleet(ctx);
          if (removed) ctx.log.info(`fleet: removed ${removed} sender${removed === 1 ? '' : 's'} not heard from for 30 days`);
        } catch (err) {
          ctx.log.warn(`fleet: retention failed: ${errorMessage(err)}`);
        }
      },
    },
  ],
  services: (ctx) => [tapService(ctx)],
};
