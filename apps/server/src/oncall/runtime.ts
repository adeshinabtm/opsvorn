import { and, eq, gte, inArray, like } from 'drizzle-orm';
import { contactMethods, notifications } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { coverageScan } from './coverage';
import { deliverHandoffs } from './handoffs';
import { vapidKeys } from './push';
import { shadowTick } from './shadow';
import { slackSync } from './slack';
import { expireSwaps } from './swaps';

/** Turns off push subscriptions the push service says are gone (the browser unsubscribed or was reset). */
export async function prunePushSubscriptions(ctx: Ctx, now = new Date()): Promise<number> {
  const failed = await ctx.db
    .selectDistinct({ id: notifications.contactMethodId })
    .from(notifications)
    .where(and(like(notifications.error, 'Push subscription expired%'), gte(notifications.createdAt, new Date(now.getTime() - 2 * 86_400_000))));
  const ids = failed.map((f) => f.id).filter((id): id is string => Boolean(id));
  if (!ids.length) return 0;
  const off = await ctx.db
    .update(contactMethods)
    .set({ enabled: false })
    .where(and(inArray(contactMethods.id, ids), eq(contactMethods.type, 'web_push'), eq(contactMethods.enabled, true)))
    .returning({ id: contactMethods.id });
  if (off.length) ctx.log.info(`on-call: disabled ${off.length} expired push subscription(s)`);
  return off.length;
}

export const oncallRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    // Registers this instance's VAPID keys so push contact methods can be signed from any code path.
    vapidKeys(ctx.secret);
    return [
      { name: 'oncall-handoffs', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 5_000, fn: () => deliverHandoffs(ctx) },
      { name: 'oncall-swaps', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 7_000, fn: () => expireSwaps(ctx) },
      { name: 'oncall-shadow', intervalMs: 15_000, leaderOnly: true, firstDelayMs: 3_000, fn: () => shadowTick(ctx) },
      { name: 'oncall-coverage', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => coverageScan(ctx) },
      { name: 'oncall-slack', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 10_000, fn: () => slackSync(ctx) },
      { name: 'oncall-push-prune', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 30_000, fn: () => prunePushSubscriptions(ctx) },
    ];
  },
  services: () => [],
};
