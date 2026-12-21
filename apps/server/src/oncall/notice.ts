import { and, eq, inArray } from 'drizzle-orm';
import { contactMethods, users } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { notifyChannels, noticeMessage, type NoticeInput } from '../notify/send';
import { providers } from '../notify/providers';
import { PushGoneError } from './push';

// Notices are news for people (a shift was swapped, a handoff report is ready, a schedule has a
// gap): they go to a person's contact methods directly, never through alert escalation, and never
// as phone calls. SMS is only used when someone has no other way to be reached.

export interface NoticeResult {
  userId: string;
  method: string;
  type: string;
  ok: boolean;
  error?: string;
}

const NEVER = new Set(['twilio_voice', 'pagerduty', 'opsgenie']);

export async function noticeUsers(ctx: Ctx, userIds: string[], input: NoticeInput): Promise<NoticeResult[]> {
  const ids = [...new Set(userIds)].filter(Boolean);
  if (!ids.length) return [];
  const methods = await ctx.db
    .select({ cm: contactMethods, userName: users.name })
    .from(contactMethods)
    .innerJoin(users, eq(users.id, contactMethods.userId))
    .where(and(inArray(contactMethods.userId, ids), eq(contactMethods.enabled, true)));
  const msg = noticeMessage(ctx, input);
  const settings = await loadSystemSettings(ctx.db);
  const plan: Array<(typeof methods)[number]> = [];
  for (const userId of ids) {
    const mine = methods.filter((m) => m.cm.userId === userId && providers[m.cm.type]?.info.contactMethod && !NEVER.has(m.cm.type));
    const preferred = mine.filter((m) => m.cm.type !== 'twilio_sms');
    plan.push(...(preferred.length ? preferred : mine));
  }
  const results = await Promise.all(
    plan.map(async ({ cm }): Promise<NoticeResult> => {
      try {
        await providers[cm.type]!.send(cm.config, msg, { settings, baseUrl: ctx.config.baseUrl });
        ctx.metrics.notificationsSent += 1;
        return { userId: cm.userId, method: cm.name, type: cm.type, ok: true };
      } catch (err) {
        ctx.metrics.notificationsFailed += 1;
        if (err instanceof PushGoneError) await ctx.db.update(contactMethods).set({ enabled: false }).where(eq(contactMethods.id, cm.id));
        const error = errorMessage(err).slice(0, 300);
        ctx.log.warn(`on-call notice to ${cm.name} (${cm.type}) failed: ${error}`);
        return { userId: cm.userId, method: cm.name, type: cm.type, ok: false, error };
      }
    }),
  );
  return results;
}

/** A notice to people plus a schedule's chat channels. Never throws: notices are best effort. */
export async function sendNotice(ctx: Ctx, opts: { userIds: string[]; channelIds?: string[]; notice: NoticeInput }): Promise<{ users: NoticeResult[]; channels: number }> {
  try {
    const [people, chans] = await Promise.all([
      noticeUsers(ctx, opts.userIds, opts.notice),
      opts.channelIds?.length ? notifyChannels(ctx, opts.channelIds, noticeMessage(ctx, opts.notice)) : Promise.resolve([]),
    ]);
    return { users: people, channels: chans.filter((c) => c.ok).length };
  } catch (err) {
    ctx.log.warn(`on-call notice failed: ${errorMessage(err)}`);
    return { users: [], channels: 0 };
  }
}

const pending = new Set<Promise<unknown>>();

/** Sends a notice in the background so API responses never wait on chat or email providers. */
export function queueNotice(ctx: Ctx, opts: Parameters<typeof sendNotice>[1]): void {
  const p: Promise<unknown> = sendNotice(ctx, opts).finally(() => pending.delete(p));
  pending.add(p);
}

/** Waits for queued notices (tests and graceful shutdown). */
export async function flushNotices(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}
