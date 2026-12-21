import { lt } from 'drizzle-orm';
import { dashboardShareViews } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { SHARE_LIMITS } from '../shared/dashshare';
import type { TelemetryLoop, TelemetryRuntime } from '../telemetry/runtime';
import { purgeCodes } from './public';
import { runDueReports } from './reports';
import { purgeSnapshots } from './snapshots';
import { detectDeletions, purgeDeletions, syncVersions } from './versions';

const DAY = 86_400_000;

async function step(ctx: Ctx, name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    ctx.log.warn(`dashshare ${name} failed: ${errorMessage(err)}`);
  }
}

/** One pass of the housekeeping loop: history, deleted dashboards, expiry and due reports. */
export async function dashshareTick(ctx: Ctx, now = Date.now()): Promise<void> {
  await step(ctx, 'version sync', () => syncVersions(ctx));
  await step(ctx, 'deletion check', () => detectDeletions(ctx));
  await step(ctx, 'deleted dashboard purge', () => purgeDeletions(ctx, new Date(now)));
  await step(ctx, 'snapshot purge', () => purgeSnapshots(ctx, new Date(now)));
  await step(ctx, 'code purge', () => purgeCodes(ctx, new Date(now)));
  await step(ctx, 'view log purge', () => ctx.db.delete(dashboardShareViews).where(lt(dashboardShareViews.at, new Date(now - SHARE_LIMITS.viewLogDays * DAY))));
  await step(ctx, 'reports', () => runDueReports(ctx, now));
}

export const dashshareRuntime: TelemetryRuntime = {
  loops: (ctx): TelemetryLoop[] => [{ name: 'dashshare', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 15_000, fn: () => dashshareTick(ctx) }],
  services: () => [],
};
