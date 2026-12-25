// Delivery tracking: per-recipient reply hints before a send, receipts after it, Twilio status callbacks
// and automatic fallback to the person's next contact method when a page cannot be delivered.
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { alerts, channels, contactMethods, notifications, pagingAlertState, pagingReceipts, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { OutMessage } from '../notify/messages';
import { setupIssue, type SendReceipt } from '../notify/providers';
import type { PagingDelivery } from '../shared/paging';
import { canaryMessage, finishRun, markDelivered } from './canary';
import { fallbackRank, LOUD_TYPES } from './gate';
import { replyTokenFor, smsCodeFor } from './interactive';
import { inboundAddress, loadPagingSettings } from './settings';
import { deliverableMethod } from './verify';

type NotificationRow = typeof notifications.$inferSelect;

export interface DeliveryTarget {
  rows: NotificationRow[];
  /** Provider type (twilio_sms, slack, email ...). */
  type: string;
  contactMethodId: string | null;
  channelId: string | null;
  userId: string | null;
  alertIds: number[];
  canaryRunId?: string | null;
}

const TYPE_LABEL: Record<string, string> = {
  twilio_voice: 'voice call',
  twilio_sms: 'SMS',
  email: 'email',
  slack: 'Slack',
  teams: 'Teams',
  pushover: 'Pushover',
  ntfy: 'ntfy',
  telegram: 'Telegram',
  webhook: 'webhook',
};
export const typeLabel = (t: string) => TYPE_LABEL[t] ?? t;
/** The type label at the start of a sentence ("SMS", "Voice call", "Webhook"). */
const TypeLabel = (t: string) => {
  const l = typeLabel(t);
  return l.charAt(0).toUpperCase() + l.slice(1);
};

/** Builds the message for paging-owned notification kinds (canary test pages). */
export async function pagingMessage(ctx: Ctx, row: NotificationRow, opts: { baseUrl: string; secret: string; userId?: string | null }): Promise<{ msg: OutMessage; canaryRunId?: string; voiceActionUrl?: string } | null> {
  if (row.kind !== 'canary') return null;
  const built = await canaryMessage(ctx, row.payload, opts);
  return built ? { msg: built.msg, canaryRunId: built.runId, voiceActionUrl: built.voiceActionUrl } : null;
}

/** Adds per-recipient reply instructions: SMS reply codes and an email Reply-To that acts on the alert. */
export async function prepareDelivery(ctx: Ctx, target: DeliveryTarget, msg: OutMessage): Promise<OutMessage> {
  try {
    if (target.type === 'twilio_sms' && target.contactMethodId) {
      if (target.canaryRunId) {
        if (!msg.confirmUrl) return msg;
        const code = await smsCodeFor(ctx, target.contactMethodId, { canaryRunId: target.canaryRunId });
        return { ...msg, replyHint: `Reply ${code} to confirm` };
      }
      if (!target.alertIds.length || (msg.kind !== 'alert' && msg.kind !== 'alert_bundle')) return msg;
      const codes: Array<[number, number]> = [];
      for (const id of target.alertIds.slice(0, 10)) codes.push([id, await smsCodeFor(ctx, target.contactMethodId, { alertId: id })]);
      if (codes.length === 1) {
        const c = codes[0]![1];
        return { ...msg, replyHint: `Reply ${c}a to ack, ${c}c to close, ${c}e to escalate` };
      }
      const list = codes.map(([id, c]) => `${c}=#${id}`).join(' ');
      return { ...msg, replyHint: `Codes ${list}. Reply e.g. ${codes[0]![1]}a to ack, aa to ack all, cc to close all` };
    }
    if (target.type === 'email' && target.contactMethodId) {
      const settings = await loadPagingSettings(ctx);
      if (!settings.inboundDomain) return msg;
      if (target.canaryRunId && msg.confirmUrl) {
        const token = await replyTokenFor(ctx, { canaryRunId: target.canaryRunId, userId: target.userId, contactMethodId: target.contactMethodId });
        return { ...msg, replyTo: inboundAddress(settings, `r-${token}`) ?? undefined };
      }
      if (target.alertIds.length === 1 && msg.kind === 'alert') {
        const token = await replyTokenFor(ctx, { alertId: target.alertIds[0], userId: target.userId, contactMethodId: target.contactMethodId });
        return { ...msg, replyTo: inboundAddress(settings, `r-${token}`) ?? undefined };
      }
    }
  } catch (err) {
    ctx.log.warn(`could not prepare reply options: ${errorMessage(err)}`);
  }
  return msg;
}

/** The notification of one alert in a message that may bundle several. */
function ownNotification(target: DeliveryTarget, alertId: number): string | null {
  const rows = target.rows.filter((r) => r.alertId === alertId);
  return (rows.find((r) => r.kind === 'alert') ?? rows[0] ?? target.rows[0])?.id ?? null;
}

/** Twilio reports the final outcome later through the status callback; everything else is final when accepted. */
function awaitsCallback(ctx: Ctx, type: string, receipt: SendReceipt | void): boolean {
  return (type === 'twilio_sms' || type === 'twilio_voice') && Boolean(receipt?.providerMessageId) && /^https?:\/\//.test(ctx.config.baseUrl);
}

export async function recordDelivered(ctx: Ctx, target: DeliveryTarget, receipt: SendReceipt | void): Promise<void> {
  try {
    const pending = awaitsCallback(ctx, target.type, receipt);
    const base = {
      notificationId: target.rows[0]?.id ?? null,
      contactMethodId: target.contactMethodId,
      channelId: target.channelId,
      userId: target.userId,
      provider: target.type,
      providerMessageId: receipt?.providerMessageId ?? null,
      status: pending ? 'queued' : 'sent',
      detail: pending ? 'Accepted by the provider; waiting for the delivery report' : 'Accepted by the provider',
    };
    if (target.canaryRunId) {
      await ctx.db.insert(pagingReceipts).values({ ...base, canaryRunId: target.canaryRunId });
      if (!pending) await markDelivered(ctx, target.canaryRunId);
      return;
    }
    const kinds = new Set(target.rows.map((r) => r.kind));
    if (!kinds.has('alert')) {
      const what = kinds.has('alert_status') ? 'Status update' : kinds.has('monitor') ? 'Monitor notice' : 'Message';
      await ctx.db.insert(pagingReceipts).values({ ...base, detail: `${what} ${base.detail.charAt(0).toLowerCase()}${base.detail.slice(1)}`, alertId: target.alertIds[0] ?? null });
      return;
    }
    if (target.alertIds.length) await ctx.db.insert(pagingReceipts).values(target.alertIds.map((alertId) => ({ ...base, notificationId: ownNotification(target, alertId), alertId })));
  } catch (err) {
    ctx.log.warn(`could not record delivery receipt: ${errorMessage(err)}`);
  }
}

/** A send failed for good (no retries left): record it and page the person another way. */
export async function recordFailed(ctx: Ctx, target: DeliveryTarget, error: string, final: boolean): Promise<void> {
  try {
    if (target.canaryRunId) {
      if (final) await finishRun(ctx, target.canaryRunId, 'failed', error);
      else await ctx.db.update(pagingReceipts).set({ detail: error.slice(0, 500) }).where(eq(pagingReceipts.canaryRunId, target.canaryRunId));
      return;
    }
    if (!final) return;
    const isAlert = target.rows.some((r) => r.kind === 'alert');
    const base = {
      notificationId: target.rows[0]?.id ?? null,
      contactMethodId: target.contactMethodId,
      channelId: target.channelId,
      userId: target.userId,
      provider: target.type,
      status: 'failed',
      detail: error.slice(0, 500),
    };
    if (!isAlert || !target.alertIds.length) {
      await ctx.db.insert(pagingReceipts).values({ ...base, alertId: target.alertIds[0] ?? null });
      return;
    }
    const rows = await ctx.db
      .insert(pagingReceipts)
      .values(target.alertIds.map((alertId) => ({ ...base, notificationId: ownNotification(target, alertId), alertId })))
      .returning({ id: pagingReceipts.id, alertId: pagingReceipts.alertId });
    if (target.userId && target.contactMethodId) {
      for (const r of rows) await fallback(ctx, r.id, r.alertId!, target.userId, target.contactMethodId, target.type, error);
    }
  } catch (err) {
    ctx.log.warn(`could not record delivery failure: ${errorMessage(err)}`);
  }
}

/**
 * Queues the alert on the person's next best contact method that has not been tried for it yet.
 * Runs at most once per receipt (fallbackAt) and never for alerts that were handled meanwhile.
 */
async function fallback(ctx: Ctx, receiptId: number, alertId: number, userId: string, failedCmId: string, failedType: string, reason: string): Promise<void> {
  const [claimed] = await ctx.db
    .update(pagingReceipts)
    .set({ fallbackAt: new Date() })
    .where(and(eq(pagingReceipts.id, receiptId), isNull(pagingReceipts.fallbackAt)))
    .returning({ id: pagingReceipts.id });
  if (!claimed) return;
  const [alert] = await ctx.db.select({ status: alerts.status }).from(alerts).where(eq(alerts.id, alertId));
  if (!alert || alert.status !== 'triggered') return;
  const [user] = await ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId));
  if (!user) return;
  const [state] = await ctx.db.select({ urgency: pagingAlertState.urgency, quietNotifiedAt: pagingAlertState.quietNotifiedAt }).from(pagingAlertState).where(eq(pagingAlertState.alertId, alertId));
  const quiet = state?.urgency === 'low' && !LOUD_TYPES.has(failedType);
  const settings = await loadSystemSettings(ctx.db);
  const methods = (
    await ctx.db
      .select()
      .from(contactMethods)
      .where(and(eq(contactMethods.userId, userId), eq(contactMethods.enabled, true), ne(contactMethods.id, failedCmId)))
      .orderBy(asc(contactMethods.createdAt))
  ).filter((m) => deliverableMethod(m, user.email) && !setupIssue(m.type, settings) && !(quiet && LOUD_TYPES.has(m.type)));
  if (!methods.length) {
    await addAlertLog(ctx.db, alertId, 'fallback', `${TypeLabel(failedType)} to ${user.name} failed (${reason.slice(0, 200)}) and there is no other working contact method to fall back to`);
    return;
  }
  const tried = await ctx.db
    .select({ cm: notifications.contactMethodId, status: notifications.status, id: notifications.id, scheduledAt: notifications.scheduledAt })
    .from(notifications)
    .where(and(eq(notifications.alertId, alertId), eq(notifications.userId, userId), inArray(notifications.kind, ['alert'])));
  const done = new Set(tried.filter((t) => t.status === 'sent' || t.status === 'sending' || t.status === 'failed').map((t) => t.cm));
  const failedReceipts = await ctx.db
    .select({ cm: pagingReceipts.contactMethodId })
    .from(pagingReceipts)
    .where(and(eq(pagingReceipts.alertId, alertId), eq(pagingReceipts.status, 'failed')));
  for (const f of failedReceipts) done.add(f.cm);
  const next = methods.filter((m) => !done.has(m.id)).sort((a, b) => fallbackRank(a.type) - fallbackRank(b.type))[0];
  if (!next) {
    await addAlertLog(ctx.db, alertId, 'fallback', `${TypeLabel(failedType)} to ${user.name} failed (${reason.slice(0, 200)}); every other contact method was already tried`);
    return;
  }
  const now = new Date();
  const planned = tried.find((t) => t.cm === next.id && t.status === 'pending');
  if (planned) {
    await ctx.db.update(notifications).set({ scheduledAt: now }).where(eq(notifications.id, planned.id));
  } else {
    await ctx.db.insert(notifications).values({ kind: 'alert', alertId, userId, contactMethodId: next.id, scheduledAt: now });
  }
  await addAlertLog(
    ctx.db,
    alertId,
    'fallback',
    `${TypeLabel(failedType)} to ${user.name} failed (${reason.slice(0, 200)}); falling back to ${next.name} (${typeLabel(next.type)})`,
    null,
    { from: failedCmId, to: next.id },
  );
  ctx.wake.dispatcher();
}

const DELIVERED = new Set(['delivered', 'completed', 'read', 'answered', 'in-progress']);
const FAILED = new Set(['failed', 'undelivered', 'busy', 'no-answer', 'canceled']);

/** Twilio message/call status callback. Returns how many receipts were updated. */
export async function handleTwilioStatus(ctx: Ctx, params: Record<string, string>): Promise<number> {
  const sid = params.MessageSid || params.CallSid || params.SmsSid || '';
  const raw = (params.MessageStatus || params.CallStatus || params.SmsStatus || '').toLowerCase();
  if (!sid || !raw) return 0;
  const receipts = await ctx.db.select().from(pagingReceipts).where(eq(pagingReceipts.providerMessageId, sid));
  if (!receipts.length) return 0;
  const status = DELIVERED.has(raw) ? 'delivered' : FAILED.has(raw) ? 'failed' : raw === 'sent' ? 'sent' : 'queued';
  const errorCode = params.ErrorCode ? `Twilio error ${params.ErrorCode}` : '';
  const detail =
    status === 'failed'
      ? `Not delivered (${[raw, errorCode].filter(Boolean).join(', ')})`
      : status === 'delivered'
        ? raw === 'delivered'
          ? 'Delivered'
          : `Delivered (${raw})`
        : `Provider status: ${raw}`;
  const now = new Date();
  for (const r of receipts) {
    if (r.status === 'delivered' || r.status === 'failed') continue;
    await ctx.db.update(pagingReceipts).set({ status, detail, updatedAt: now }).where(eq(pagingReceipts.id, r.id));
    if (r.canaryRunId) {
      if (status === 'delivered') await markDelivered(ctx, r.canaryRunId, now);
      else if (status === 'failed') await finishRun(ctx, r.canaryRunId, 'failed', detail);
      continue;
    }
    if (!r.alertId || (status !== 'delivered' && status !== 'failed')) continue;
    const who = r.userId ? (await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, r.userId)))[0]?.name : null;
    await addAlertLog(ctx.db, r.alertId, 'delivery', `${TypeLabel(r.provider)}${who ? ` to ${who}` : ''}: ${detail.charAt(0).toLowerCase()}${detail.slice(1)}`, null, { sid, status: raw });
    if (status === 'failed' && r.userId && r.contactMethodId) await fallback(ctx, r.id, r.alertId, r.userId, r.contactMethodId, r.provider, [raw, errorCode].filter(Boolean).join(', '));
  }
  return receipts.length;
}

export type DeliveryRow = PagingDelivery;

/** Receipts for one alert, newest first, for the alert detail page. */
export async function alertDeliveries(ctx: Ctx, alertId: number): Promise<DeliveryRow[]> {
  const rows = await ctx.db
    .select({ r: pagingReceipts, cmName: contactMethods.name, chName: channels.name, userName: users.name })
    .from(pagingReceipts)
    .leftJoin(contactMethods, eq(contactMethods.id, pagingReceipts.contactMethodId))
    .leftJoin(channels, eq(channels.id, pagingReceipts.channelId))
    .leftJoin(users, eq(users.id, pagingReceipts.userId))
    .where(eq(pagingReceipts.alertId, alertId))
    .orderBy(asc(pagingReceipts.id))
    .limit(200);
  return rows.map(({ r, cmName, chName, userName }) => ({
    id: r.id,
    notificationId: r.notificationId,
    provider: r.provider,
    status: r.status,
    detail: r.detail,
    to: cmName ?? (chName ? `#${chName}` : ''),
    userName,
    fallback: Boolean(r.fallbackAt),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}
