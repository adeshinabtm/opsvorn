// Background work of the App builder: expiring approval requests, pruning old run history and
// usage, and the JavaScript transform sandbox (stopped with the last instance in the process).
import { and, inArray, lt, ne, sql } from 'drizzle-orm';
import { appApprovals, appRuns, appUsage } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { expireApprovals } from './approvals';
import { stopSandbox } from './sandbox';
import { settleApp } from './state';

const DAY_MS = 86_400_000;
export const APP_RETENTION = { runDays: 90, approvalDays: 180, usageDays: 400 };
const PRUNE_EVERY_MS = 3_600_000;

const lastPrune = new WeakMap<Ctx, number>();
let liveInstances = 0;

/** Deletes run records, decided approvals and usage counters past their retention. */
export async function pruneAppHistory(ctx: Ctx, now = Date.now()): Promise<{ runs: number; approvals: number; usage: number }> {
  const runCutoff = new Date(now - APP_RETENTION.runDays * DAY_MS);
  let runs = 0;
  for (let i = 0; i < 50; i++) {
    const gone = await ctx.db
      .delete(appRuns)
      .where(inArray(appRuns.id, sql`(select id from app_runs where created_at < ${runCutoff.toISOString()}::timestamptz limit 1000)`))
      .returning({ id: appRuns.id });
    runs += gone.length;
    if (gone.length < 1000) break;
  }
  const approvals = await ctx.db
    .delete(appApprovals)
    .where(and(ne(appApprovals.status, 'pending'), lt(appApprovals.createdAt, new Date(now - APP_RETENTION.approvalDays * DAY_MS))))
    .returning({ id: appApprovals.id });
  const usage = await ctx.db
    .delete(appUsage)
    .where(lt(appUsage.day, new Date(now - APP_RETENTION.usageDays * DAY_MS).toISOString().slice(0, 10)))
    .returning({ day: appUsage.day });
  return { runs, approvals: approvals.length, usage: usage.length };
}

async function tick(ctx: Ctx): Promise<void> {
  await expireApprovals(ctx);
  const last = lastPrune.get(ctx) ?? 0;
  if (Date.now() - last >= PRUNE_EVERY_MS) {
    lastPrune.set(ctx, Date.now());
    await pruneAppHistory(ctx);
  }
}

export const appBuilderRuntime: TelemetryRuntime = {
  loops: (ctx) => [{ name: 'appbuilder', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 30_000, fn: () => tick(ctx) }],
  services: (ctx) => [
    {
      name: 'appbuilder',
      start: async () => {
        liveInstances++;
      },
      stop: async () => {
        await settleApp(ctx);
        liveInstances = Math.max(0, liveInstances - 1);
        // The worker pool is shared by every instance in the process.
        if (!liveInstances) await stopSandbox();
      },
    },
  ],
};
