import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { runDueChanges } from './changes';
import { checkGuards, runRollouts } from './rollouts';
import { flagStreams } from './stream';
import { cleanupUsage, flushUsage } from './usage';

/** Re-checks rollout guards as soon as a monitor goes down or an alert fires, instead of waiting for the next loop. */
function guardWatcher(ctx: Ctx) {
  let unsubscribe: (() => void) | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> = Promise.resolve();
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!ctx.isLeader()) return;
      running = running.then(() => checkGuards(ctx)).catch((err) => ctx.log.warn(`flag guard check failed: ${errorMessage(err)}`));
    }, 250);
    timer.unref?.();
  };
  return {
    name: 'flags.guards',
    async start() {
      unsubscribe = ctx.bus.subscribe((e) => {
        if ((e.type === 'monitor' && e.status === 'down' && e.previous !== 'down') || (e.type === 'alert' && e.status === 'triggered')) schedule();
      });
    },
    async stop() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
      flagStreams(ctx).closeAll();
      await flushUsage(ctx).catch((err) => ctx.log.warn(`flushing flag usage failed: ${errorMessage(err)}`));
    },
  };
}

export const flagsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'flags.changes', intervalMs: 10_000, leaderOnly: true, fn: () => runDueChanges(ctx) },
    { name: 'flags.rollouts', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 2_000, fn: async () => [await runRollouts(ctx), await checkGuards(ctx)] },
    { name: 'flags.usage', intervalMs: 30_000, leaderOnly: false, fn: () => flushUsage(ctx) },
    { name: 'flags.cleanup', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => cleanupUsage(ctx) },
  ],
  services: (ctx) => [guardWatcher(ctx)],
};
