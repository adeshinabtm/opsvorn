import { and, eq, isNotNull, lte } from 'drizzle-orm';
import { chaosDrills, chaosExperiments } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, HttpError } from '../lib/util';
import type { TelemetryLoop, TelemetryRuntime, TelemetryService } from '../telemetry/runtime';
import { awsChaosApi } from './aws';
import { chaosCloudBound, setChaosCloudApi } from './cloud';
import { drillTick, dueDrills, startDrill, watchDrillAlerts } from './drills';
// Game days follow their runs and drills through listeners registered when the module loads.
import './gamedays';
import { nextCronRun } from './model';
import { recoverStaleRuns, reopenChaos, shutdownChaos, startRun } from './orchestrator';
import { syncServerProxies } from './proxies';

// Background work for chaos: scheduled experiments and drills, drill timeouts, recovery of runs whose
// server died, the built-in proxy listeners and the drill alert watcher.

const quiet = (err: unknown) => err instanceof HttpError && err.statusCode < 500;

/** Starts experiments whose cron schedule is due. The next run time is claimed first, so a start that fails waits for the next slot. */
export async function experimentScheduleTick(ctx: Ctx, now = new Date()): Promise<number> {
  const due = await ctx.db
    .select({ id: chaosExperiments.id, name: chaosExperiments.name, cron: chaosExperiments.scheduleCron, tz: chaosExperiments.scheduleTimezone })
    .from(chaosExperiments)
    .where(and(eq(chaosExperiments.scheduleEnabled, true), isNotNull(chaosExperiments.nextRunAt), lte(chaosExperiments.nextRunAt, now)))
    .limit(20);
  let started = 0;
  for (const e of due) {
    const next = e.cron ? nextCronRun(e.cron, e.tz, now) : null;
    const [claimed] = await ctx.db
      .update(chaosExperiments)
      .set({ nextRunAt: next })
      .where(and(eq(chaosExperiments.id, e.id), lte(chaosExperiments.nextRunAt, now)))
      .returning({ id: chaosExperiments.id });
    if (!claimed) continue;
    try {
      if (await startRun(ctx, e.id, { trigger: 'schedule', user: null })) started++;
    } catch (err) {
      const msg = `chaos: scheduled run of "${e.name}" did not start: ${errorMessage(err)}`;
      if (quiet(err)) ctx.log.info(msg);
      else ctx.log.warn(msg);
    }
  }
  return started;
}

/** Starts fire drills whose cron schedule is due. */
export async function drillScheduleTick(ctx: Ctx, now = new Date()): Promise<number> {
  let started = 0;
  for (const d of await dueDrills(ctx, now)) {
    const next = d.scheduleCron ? nextCronRun(d.scheduleCron, d.scheduleTimezone, now) : null;
    const [claimed] = await ctx.db
      .update(chaosDrills)
      .set({ nextRunAt: next })
      .where(and(eq(chaosDrills.id, d.id), lte(chaosDrills.nextRunAt, now)))
      .returning({ id: chaosDrills.id });
    if (!claimed) continue;
    try {
      await startDrill(ctx, d.id, { trigger: 'schedule' });
      started++;
    } catch (err) {
      const msg = `chaos: scheduled drill "${d.name}" did not start: ${errorMessage(err)}`;
      if (quiet(err)) ctx.log.info(msg);
      else ctx.log.warn(msg);
    }
  }
  return started;
}

function chaosService(ctx: Ctx): TelemetryService {
  let unwatch: (() => void) | null = null;
  return {
    name: 'chaos',
    async start() {
      reopenChaos(ctx);
      // Tests bind their own fakes; a real server uses each AWS account's signed API.
      if (!chaosCloudBound()) setChaosCloudApi(awsChaosApi());
      // One process owns a PGlite database, so a live run at boot lost its driver when the server stopped.
      if (ctx.dbKind === 'pglite') {
        const n = await recoverStaleRuns(ctx, { all: true }).catch((err) => {
          ctx.log.warn(`chaos: recovering interrupted runs failed: ${errorMessage(err)}`);
          return 0;
        });
        if (n) ctx.log.warn(`chaos: rolled back ${n} run(s) interrupted by the last shutdown`);
      }
      unwatch = watchDrillAlerts(ctx);
      await syncServerProxies(ctx).catch((err) => ctx.log.warn(`chaos: starting proxy listeners failed: ${errorMessage(err)}`));
    },
    async stop() {
      unwatch?.();
      unwatch = null;
      // Halts runs this instance drives and waits (bounded) for their faults to revert.
      await shutdownChaos(ctx);
    },
  };
}

export const chaosRuntime: TelemetryRuntime = {
  loops: (ctx): TelemetryLoop[] => [
    { name: 'chaos-schedule', intervalMs: 15_000, leaderOnly: true, fn: () => experimentScheduleTick(ctx), firstDelayMs: 5_000 },
    { name: 'chaos-drill-schedule', intervalMs: 15_000, leaderOnly: true, fn: () => drillScheduleTick(ctx), firstDelayMs: 7_000 },
    { name: 'chaos-drills', intervalMs: 5_000, leaderOnly: true, fn: () => drillTick(ctx), firstDelayMs: 3_000 },
    { name: 'chaos-recovery', intervalMs: 30_000, leaderOnly: true, fn: () => recoverStaleRuns(ctx), firstDelayMs: 30_000 },
    // Every instance: retries listeners that failed to bind and follows route edits made elsewhere.
    { name: 'chaos-proxies', intervalMs: 60_000, leaderOnly: false, fn: () => syncServerProxies(ctx), firstDelayMs: 60_000 },
  ],
  services: (ctx) => [chaosService(ctx)],
};
