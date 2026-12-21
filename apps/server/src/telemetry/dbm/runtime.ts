// Background work of Database Monitoring (leader only, so each database is polled once per cluster):
// session sampling, statement counters, recommendations, data monitors and retention.
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { closeAllLive, collectDue } from './collect';
import { monitorsDue } from './monitors';
import { recommendDue } from './recommend';
import { applyDbmRetention } from './retention';

export const dbmRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'dbm.samples', intervalMs: 10_000, leaderOnly: true, firstDelayMs: 3_000, fn: () => collectDue(ctx, 'samples') },
    { name: 'dbm.statements', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => collectDue(ctx, 'statements') },
    { name: 'dbm.recommendations', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 45_000, fn: () => recommendDue(ctx) },
    { name: 'dbm.monitors', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => monitorsDue(ctx) },
    {
      name: 'dbm.retention',
      intervalMs: 60 * 60_000,
      leaderOnly: true,
      firstDelayMs: 120_000,
      fn: async () => {
        const run = await applyDbmRetention(ctx);
        if (Object.values(run).some((n) => n > 0)) ctx.log.debug('dbm retention', { ...run });
      },
    },
  ],
  services: (ctx) => [{ name: 'dbm.connections', start: async () => {}, stop: () => closeAllLive(ctx) }],
};
