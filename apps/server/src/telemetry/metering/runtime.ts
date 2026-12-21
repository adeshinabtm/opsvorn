// Background work of usage metering. Leader only: usage collection with the monthly rollup, budget
// evaluation, cardinality snapshots with spike alerts, and retention. Every instance: reloading the
// Metrics without Limits write rules and flushing the hook counters (both are per process).
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { errorMessage } from '../../lib/util';
import { evaluateBudgets } from './budgets';
import { checkCardinality } from './cardinality';
import { collectUsage, pruneMetering, rollupUsage } from './collect';
import { refreshWriteRules } from './config';
import { flushMeter } from './flush';

const MINUTE = 60_000;

export const meteringRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'metering.collect',
      intervalMs: 5 * MINUTE,
      leaderOnly: true,
      firstDelayMs: 45_000,
      fn: async () => {
        await collectUsage(ctx);
        await rollupUsage(ctx);
      },
    },
    { name: 'metering.budgets', intervalMs: 15 * MINUTE, leaderOnly: true, firstDelayMs: 90_000, fn: () => evaluateBudgets(ctx) },
    { name: 'metering.cardinality', intervalMs: 60 * MINUTE, leaderOnly: true, firstDelayMs: 120_000, fn: () => checkCardinality(ctx) },
    { name: 'metering.prune', intervalMs: 24 * 60 * MINUTE, leaderOnly: true, firstDelayMs: 10 * MINUTE, fn: () => pruneMetering(ctx) },
    { name: 'metering.rules', intervalMs: 30_000, leaderOnly: false, firstDelayMs: 5_000, fn: () => refreshWriteRules(ctx) },
    { name: 'metering.flush', intervalMs: MINUTE, leaderOnly: false, firstDelayMs: MINUTE, fn: () => flushMeter(ctx) },
  ],
  services: (ctx) => [
    {
      name: 'metering.hooks',
      start: async () => {
        await refreshWriteRules(ctx).catch((err) => ctx.log.warn(`metering: loading write rules failed: ${errorMessage(err)}`));
      },
      stop: async () => {
        await flushMeter(ctx).catch((err) => ctx.log.warn(`metering: final flush failed: ${errorMessage(err)}`));
      },
    },
  ],
};
