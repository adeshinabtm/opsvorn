import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { coreOperation } from '../db/lanes';
import { alerts, channels, contactMethods, monitors, notifications, services, users } from '../db/schema';
import { sendErrorText } from '../lib/outbound';
import { alertMessage, alertStatusMessage, bundleMessage, monitorMessage, voiceActionUrl, type BuildOpts } from '../notify/build';
import type { OutMessage } from '../notify/messages';
import { NotConfiguredError, providers } from '../notify/providers';
import { pagingMessage, prepareDelivery, recordDelivered, recordFailed, type DeliveryTarget } from '../paging/delivery';
import { cveMessage } from '../security/appsec/cve-notices';
import { addAlertLog } from './alert-log';
import { loadSystemSettings, type Ctx } from './context';
import { snoozesFor } from './escalation';

type NotificationRow = typeof notifications.$inferSelect;

const MAX_ATTEMPTS = 3;
const VOICE_SMS_THROTTLE_MS = 60_000;
const lastSent = new Map<string, number>();

const uniq = <T>(xs: Array<T | null | undefined>): T[] => [...new Set(xs.filter((x): x is T => x !== null && x !== undefined))];

/** Resets rows left in `sending` by a crashed process. Call when this instance becomes the dispatcher. */
export const recoverStuckNotifications = coreOperation(async (ctx: Ctx): Promise<void> => {
  await ctx.db.update(notifications).set({ status: 'pending' }).where(eq(notifications.status, 'sending'));
});

async function claim(ctx: Ctx, now: Date): Promise<NotificationRow[]> {
  const due = ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.status, 'pending'), lte(notifications.scheduledAt, now)))
    .orderBy(asc(notifications.scheduledAt))
    .limit(100)
    .for('update', { skipLocked: true });
  return ctx.db
    .update(notifications)
    .set({ status: 'sending', attempts: sql`${notifications.attempts} + 1` })
    .where(inArray(notifications.id, due))
    .returning();
}

/**
 * Sends due notifications, bundling multiple alerts for the same destination into one message.
 * Returns how many rows were claimed so the caller can immediately run again when there is a backlog.
 */
export const dispatchOnce = coreOperation(async (ctx: Ctx): Promise<number> => {
  const now = new Date();
  const claimed = await claim(ctx, now);
  if (!claimed.length) return 0;

  const alertIds = uniq(claimed.map((n) => n.alertId));
  const alertRows = alertIds.length ? await ctx.db.select().from(alerts).where(inArray(alerts.id, alertIds)) : [];
  const alertById = new Map(alertRows.map((a) => [a.id, a]));
  const snoozes = await snoozesFor(ctx.db, uniq(claimed.filter((n) => n.kind === 'alert').map((n) => n.alertId)));
  const serviceIds = uniq(alertRows.map((a) => a.serviceId));
  const serviceRows = serviceIds.length
    ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds))
    : [];
  const serviceById = new Map(serviceRows.map((s) => [s.id, s]));
  const monitorIds = uniq([...claimed.map((n) => n.monitorId), ...alertRows.map((a) => a.monitorId)]);
  const monitorRows = monitorIds.length ? await ctx.db.select().from(monitors).where(inArray(monitors.id, monitorIds)) : [];
  const monitorById = new Map(monitorRows.map((m) => [m.id, m]));
  const cmIds = uniq(claimed.map((n) => n.contactMethodId));
  const cmRows = cmIds.length
    ? await ctx.db
        .select({ cm: contactMethods, userName: users.name })
        .from(contactMethods)
        .innerJoin(users, eq(users.id, contactMethods.userId))
        .where(inArray(contactMethods.id, cmIds))
    : [];
  const cmById = new Map(cmRows.map((r) => [r.cm.id, r]));
  const chIds = uniq(claimed.map((n) => n.channelId));
  const chRows = chIds.length ? await ctx.db.select().from(channels).where(inArray(channels.id, chIds)) : [];
  const chById = new Map(chRows.map((c) => [c.id, c]));

  const settings = await loadSystemSettings(ctx.db);
  const finish = (ids: string[], set: Partial<NotificationRow>) =>
    ids.length ? ctx.db.update(notifications).set(set).where(inArray(notifications.id, ids)) : Promise.resolve();

  const cancelled: string[] = [];
  const groups = new Map<string, NotificationRow[]>();
  for (const n of claimed) {
    if (n.kind === 'alert') {
      const a = n.alertId ? alertById.get(n.alertId) : undefined;
      const snooze = n.alertId ? snoozes.get(n.alertId) : undefined;
      if (!a || a.status !== 'triggered' || (snooze && snooze.until > now)) {
        cancelled.push(n.id);
        continue;
      }
    }
    const cm = n.contactMethodId ? cmById.get(n.contactMethodId) : undefined;
    const ch = n.channelId ? chById.get(n.channelId) : undefined;
    if ((n.contactMethodId && (!cm || !cm.cm.enabled)) || (n.channelId && (!ch || !ch.enabled)) || (!cm && !ch)) {
      cancelled.push(n.id);
      continue;
    }
    const dest = cm ? `cm:${cm.cm.id}` : `ch:${ch!.id}`;
    const key = n.kind === 'alert' ? `${dest}|alert` : `${dest}|${n.id}`;
    const list = groups.get(key) ?? [];
    list.push(n);
    groups.set(key, list);
  }
  await finish(cancelled, { status: 'cancelled' });

  for (const [key, rows] of groups) {
    const dest = key.split('|')[0]!;
    const first = rows[0]!;
    const cm = first.contactMethodId ? cmById.get(first.contactMethodId) : undefined;
    const ch = first.channelId ? chById.get(first.channelId) : undefined;
    const type = cm ? cm.cm.type : ch!.type;
    const config = (cm ? cm.cm.config : ch!.config) as Record<string, unknown>;
    const destLabel = cm ? `${cm.userName} via ${cm.cm.name} (${type})` : `channel "${ch!.name}"`;
    const ids = rows.map((r) => r.id);
    const provider = providers[type];

    if ((type === 'twilio_sms' || type === 'twilio_voice') && Date.now() - (lastSent.get(dest) ?? 0) < VOICE_SMS_THROTTLE_MS) {
      await ctx.db
        .update(notifications)
        .set({ status: 'pending', attempts: sql`${notifications.attempts} - 1`, scheduledAt: new Date((lastSent.get(dest) ?? 0) + VOICE_SMS_THROTTLE_MS) })
        .where(inArray(notifications.id, ids));
      continue;
    }

    const opts: BuildOpts = { baseUrl: ctx.config.baseUrl, secret: ctx.secret, userId: cm?.cm.userId ?? null };
    let msg: OutMessage | null = null;
    let msgAlertIds: number[] = [];
    let target: DeliveryTarget | null = null;
    let voiceUrl: string | undefined;
    try {
      if (first.kind === 'alert') {
        const list = rows.map((r) => {
          const alert = alertById.get(r.alertId!)!;
          return { alert, service: serviceById.get(alert.serviceId) ?? { id: alert.serviceId, name: 'Unknown service' } };
        });
        msgAlertIds = list.map((x) => x.alert.id);
        msg =
          list.length === 1
            ? alertMessage(list[0]!.alert, list[0]!.service, opts, { monitorName: monitorById.get(list[0]!.alert.monitorId ?? '')?.name })
            : bundleMessage(list, opts);
      } else if (first.kind === 'alert_status') {
        const alert = alertById.get(first.alertId!);
        const p = (first.payload ?? {}) as { state?: 'acknowledged' | 'resolved'; actor?: string };
        if (alert) {
          msg = alertStatusMessage(alert, serviceById.get(alert.serviceId) ?? { id: alert.serviceId, name: '' }, p.state ?? 'resolved', p.actor ?? 'someone', opts);
        }
      } else if (first.kind === 'cve_notice' && ch) {
        msg = await cveMessage(ctx, ch, first.payload);
      } else if (first.kind === 'monitor') {
        const m = monitorById.get(first.monitorId!);
        const p = (first.payload ?? {}) as { state?: 'down' | 'up' | 'degraded' | 'reminder'; message?: string; downSince?: string };
        if (m) msg = monitorMessage(m, p.state ?? 'down', p.message ?? '', opts, p.downSince ? new Date(p.downSince) : null);
      }
      const paging = first.kind === 'canary' ? await pagingMessage(ctx, first, opts) : null;
      if (paging) {
        msg = paging.msg;
        voiceUrl = paging.voiceActionUrl;
      }
      if (!msg) {
        await finish(ids, { status: 'cancelled' });
        continue;
      }
      target = {
        rows,
        type,
        contactMethodId: cm?.cm.id ?? null,
        channelId: ch?.id ?? null,
        userId: cm?.cm.userId ?? null,
        alertIds: msgAlertIds.length ? msgAlertIds : uniq(rows.map((r) => r.alertId)),
        canaryRunId: paging?.canaryRunId ?? null,
      };
      if (!provider) throw new Error(`Unknown provider "${type}"`);
      msg = await prepareDelivery(ctx, target, msg);
      const receipt = await provider.send(config, msg, {
        settings,
        baseUrl: ctx.config.baseUrl,
        page: Boolean(cm) && first.kind === 'alert',
        voiceActionUrl: voiceUrl ?? (msgAlertIds.length ? voiceActionUrl(opts, msgAlertIds) : undefined),
      });
      lastSent.set(dest, Date.now());
      await finish(ids, { status: 'sent', sentAt: new Date(), error: null });
      await recordDelivered(ctx, target, receipt);
      ctx.metrics.notificationsSent += rows.length;
      if (first.kind === 'alert') {
        for (const id of msgAlertIds) {
          await addAlertLog(ctx.db, id, 'notified', `Notified ${destLabel}${msgAlertIds.length > 1 ? ` (bundled with ${msgAlertIds.length - 1} other alert${msgAlertIds.length === 2 ? '' : 's'})` : ''}`, cm?.cm.userId ?? null);
        }
      }
    } catch (err) {
      const message = sendErrorText(err).slice(0, 500);
      const attempts = first.attempts;
      const retry = provider && attempts < MAX_ATTEMPTS && !(err instanceof NotConfiguredError);
      await finish(ids, retry ? { status: 'pending', error: message, scheduledAt: new Date(Date.now() + 2 ** attempts * 10_000) } : { status: 'failed', error: message });
      ctx.metrics.notificationsFailed += 1;
      ctx.log.warn(`notification to ${destLabel} failed (attempt ${attempts}/${MAX_ATTEMPTS}): ${message}`);
      if (first.kind === 'alert') {
        for (const id of uniq(rows.map((r) => r.alertId))) {
          await addAlertLog(ctx.db, id, 'notification_failed', `Failed to notify ${destLabel}: ${message}${retry ? ' (will retry)' : ''}`);
        }
      }
      if (target) await recordFailed(ctx, target, message, !retry);
    }
  }
  return claimed.length;
});
