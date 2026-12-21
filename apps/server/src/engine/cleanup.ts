import { and, inArray, lt } from 'drizzle-orm';
import { auditLog, checkResults, monitorDailyStats, monitorEvents, notifications } from '../db/schema';
import type { Ctx } from './context';

const DAY = 86_400_000;

/** Applies data retention. Alerts and their timelines are kept as incident history. */
export async function cleanupTick(ctx: Ctx): Promise<void> {
  const now = Date.now();
  const days = Math.max(1, ctx.config.retentionDays);
  await ctx.db.delete(checkResults).where(lt(checkResults.createdAt, new Date(now - days * DAY)));
  await ctx.db.delete(monitorEvents).where(lt(monitorEvents.createdAt, new Date(now - Math.max(days, 365) * DAY)));
  await ctx.db
    .delete(monitorDailyStats)
    .where(lt(monitorDailyStats.day, new Date(now - Math.max(days, 400) * DAY).toISOString().slice(0, 10)));
  await ctx.db
    .delete(notifications)
    .where(and(inArray(notifications.status, ['sent', 'failed', 'cancelled']), lt(notifications.createdAt, new Date(now - 30 * DAY))));
  await ctx.db.delete(auditLog).where(lt(auditLog.createdAt, new Date(now - 365 * DAY)));
  const removed = await ctx.artifacts.cleanup(new Date(now - Math.min(days, 30) * DAY));
  if (removed) ctx.log.info(`removed ${removed} old screenshots`);
}
