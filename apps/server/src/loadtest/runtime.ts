// Background work for load testing: scheduled runs (leader), run heartbeats (every instance, for the
// runs it executes) and the reaper that finishes runs whose instance died (leader). On PGlite there
// is a single process, so runs left active by a previous process are finished at startup.
import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import { loadTestRuns, loadTests } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { ACTIVE_RUN_STATUSES } from '../shared/loadtest';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { nextScheduledRun, normalizeSchedule } from './model';
import { HEARTBEAT_MS, heartbeatRuns, reapRuns, recordStartFailure, STALE_MS, startRun } from './runs';

/** A scheduled run more than this late (Opsvorn was down) is skipped rather than started. */
export const MAX_SCHEDULE_LATENESS_MS = 10 * 60_000;

/**
 * Starts the scheduled runs that are due. Each test is claimed by moving its next run time forward
 * with a conditional update, so two instances can never start the same occurrence.
 */
export async function runDueSchedules(ctx: Ctx, now = new Date()): Promise<{ started: number; skipped: number; failed: number }> {
  const due = await ctx.db
    .select()
    .from(loadTests)
    .where(and(isNotNull(loadTests.nextRunAt), lte(loadTests.nextRunAt, now)));
  const out = { started: 0, skipped: 0, failed: 0 };
  for (const test of due) {
    const at = test.nextRunAt!;
    const schedule = normalizeSchedule(test.schedule);
    const claimed = await ctx.db
      .update(loadTests)
      .set({ nextRunAt: nextScheduledRun(schedule, now) })
      .where(and(eq(loadTests.id, test.id), eq(loadTests.nextRunAt, at)))
      .returning({ id: loadTests.id });
    if (!claimed.length || !schedule?.enabled) continue;
    if (now.getTime() - at.getTime() > MAX_SCHEDULE_LATENESS_MS) {
      ctx.log.info(`load test "${test.name}": skipped the run due at ${at.toISOString()} (Opsvorn was not running)`);
      out.skipped++;
      continue;
    }
    const [active] = await ctx.db
      .select({ id: loadTestRuns.id })
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.testId, test.id), inArray(loadTestRuns.status, [...ACTIVE_RUN_STATUSES])))
      .limit(1);
    if (active) {
      ctx.log.info(`load test "${test.name}": skipped a scheduled run because the previous one is still going`);
      out.skipped++;
      continue;
    }
    try {
      await startRun(ctx, test.id, { trigger: 'schedule', mode: 'test', user: null });
      out.started++;
    } catch (err) {
      out.failed++;
      const message = errorMessage(err);
      ctx.log.warn(`load test "${test.name}": the scheduled run could not start: ${message}`);
      await recordStartFailure(ctx, test, 'schedule', message).catch((e) => ctx.log.warn(`load test "${test.name}": could not record the failed start: ${errorMessage(e)}`));
    }
  }
  return out;
}

export const loadTestRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'loadtest-schedules', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => runDueSchedules(ctx) },
    { name: 'loadtest-heartbeat', intervalMs: HEARTBEAT_MS, leaderOnly: false, fn: () => heartbeatRuns(ctx) },
    { name: 'loadtest-reaper', intervalMs: 30_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => reapRuns(ctx, { staleMs: STALE_MS }) },
  ],
  services: (ctx) => {
    const bootedAt = new Date();
    return [
      {
        name: 'loadtest-recovery',
        async start() {
          // One process owns a PGlite database: any run still marked active was cut off by a restart.
          if (ctx.dbKind !== 'pglite') return;
          try {
            const n = await reapRuns(ctx, { staleMs: 0, createdBefore: bootedAt, reason: 'Opsvorn restarted during the run' });
            if (n) ctx.log.info(`load testing: finished ${n} run${n === 1 ? '' : 's'} interrupted by a restart`);
          } catch (err) {
            ctx.log.warn(`load testing: could not finish runs interrupted by a restart: ${errorMessage(err)}`);
          }
        },
        async stop() {},
      },
    ];
  },
};
