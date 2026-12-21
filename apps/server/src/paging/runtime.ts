// Background work for paging: canary schedule, grouping safety net, rule hit counters and housekeeping.
import { and, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { contactMethods, pagingCanaryRuns, pagingReceipts, pagingReplyTokens, pagingSmsCodes, pagingVerifications } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { canaryTick } from './canary';
import { reconcileGroups, startCascade } from './cascade';
import { flushRuleHits } from './routing';
import { VERIFIED_TYPES } from './verify';

const DAY = 86_400_000;
const PROCESS_START = new Date();
const GRANDFATHER_KEY = 'paging_verification';

/**
 * Phone and email methods that existed before verification was required keep paging: the first start of this
 * version marks them verified (as of their creation). Methods added after that must be verified by their owner.
 */
export async function grandfatherContactMethods(ctx: Ctx, before = PROCESS_START): Promise<number> {
  if (await getSetting<{ at: string } | null>(ctx.db, GRANDFATHER_KEY, null)) return 0;
  const done = await ctx.db
    .update(contactMethods)
    .set({ verifiedAt: sql`${contactMethods.createdAt}` })
    .where(and(isNull(contactMethods.verifiedAt), inArray(contactMethods.type, [...VERIFIED_TYPES]), lt(contactMethods.createdAt, before)))
    .returning({ id: contactMethods.id });
  await setSetting(ctx.db, GRANDFATHER_KEY, { at: new Date().toISOString(), methods: done.length });
  if (done.length) ctx.log.info(`paging: ${done.length} existing phone/email contact method(s) kept paging without re-verification`);
  return done.length;
}

/** Removes expired reply codes, tokens and verification attempts, and old canary history. */
export async function pagingCleanup(ctx: Ctx, now = Date.now()): Promise<void> {
  await ctx.db.delete(pagingSmsCodes).where(lt(pagingSmsCodes.createdAt, new Date(now - 2 * DAY)));
  await ctx.db.delete(pagingReplyTokens).where(lt(pagingReplyTokens.expiresAt, new Date(now)));
  await ctx.db.delete(pagingVerifications).where(lt(pagingVerifications.expiresAt, new Date(now - DAY)));
  await ctx.db.delete(pagingReceipts).where(lt(pagingReceipts.createdAt, new Date(now - 30 * DAY)));
  await ctx.db.delete(pagingCanaryRuns).where(and(lt(pagingCanaryRuns.startedAt, new Date(now - 30 * DAY)), ne(pagingCanaryRuns.status, 'pending')));
  // Runs still pending after a day were lost (the instance stopped mid-run).
  await ctx.db
    .update(pagingCanaryRuns)
    .set({ status: 'failed', error: 'Run was interrupted' })
    .where(and(lt(pagingCanaryRuns.startedAt, new Date(now - DAY)), eq(pagingCanaryRuns.status, 'pending')));
}

export const pagingRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'paging-canaries', intervalMs: 30_000, leaderOnly: true, fn: () => canaryTick(ctx), firstDelayMs: 10_000 },
    { name: 'paging-groups', intervalMs: 60_000, leaderOnly: true, fn: () => reconcileGroups(ctx), firstDelayMs: 20_000 },
    { name: 'paging-rule-hits', intervalMs: 15_000, leaderOnly: false, fn: () => flushRuleHits(ctx) },
    { name: 'paging-cleanup', intervalMs: 3_600_000, leaderOnly: true, fn: () => pagingCleanup(ctx), firstDelayMs: 120_000 },
  ],
  services: (ctx) => {
    let stop: (() => void) | null = null;
    return [
      {
        name: 'paging-verification-backfill',
        start: async () => {
          await grandfatherContactMethods(ctx).catch((err) => ctx.log.error(`paging: verification backfill failed: ${errorMessage(err)}`));
        },
        stop: async () => undefined,
      },
      {
        name: 'paging-cascade',
        start: async () => {
          stop = startCascade(ctx);
        },
        stop: async () => {
          stop?.();
          stop = null;
        },
      },
    ];
  },
};
