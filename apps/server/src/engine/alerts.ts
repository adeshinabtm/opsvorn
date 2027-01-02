import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { pgErrorCode } from '../db/client';
import { coreOperation } from '../db/lanes';
import { alerts, contactMethods, notifications, services, users } from '../db/schema';
import { sha256 } from '../lib/crypto';
import { badRequest, notFound, utcTime } from '../lib/util';
import type { Severity } from '../shared/types';
import { addAlertLog } from './alert-log';
import { actedText, createdText } from './alert-text';
import type { Ctx } from './context';
import { endSnooze, processEscalation, requestSnoozeEnd, snoozesFor } from './escalation';
import { applyRouting } from '../paging/routing';

export type Alert = typeof alerts.$inferSelect;

export interface CreateAlertInput {
  serviceId: string;
  summary: string;
  details?: string;
  severity?: Severity;
  source: string;
  dedupKey?: string | null;
  monitorId?: string | null;
  meta?: Record<string, unknown>;
}

export interface Actor {
  userId?: string | null;
  /** Channel used: web, api, sms, voice, link, integration, monitor ... */
  via: string;
  /** Display name when there is no user (e.g. an integration). */
  name?: string;
  /** Somebody (or something on their behalf) decided this, as opposed to the problem going away. Implied by `userId`. */
  decided?: boolean;
}

async function findOpen(ctx: Ctx, serviceId: string, dedupKey: string): Promise<Alert | undefined> {
  const [row] = await ctx.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, dedupKey), ne(alerts.status, 'resolved')));
  return row;
}

async function bumpDuplicate(ctx: Ctx, alert: Alert, now: Date): Promise<Alert> {
  const [row] = await ctx.db
    .update(alerts)
    .set({ dedupCount: sql`${alerts.dedupCount} + 1`, lastEventAt: now })
    .where(eq(alerts.id, alert.id))
    .returning();
  return row ?? alert;
}

async function actorName(ctx: Ctx, actor: Actor): Promise<string> {
  if (actor.userId) {
    const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, actor.userId));
    if (u) return u.name;
  }
  return actor.name ?? 'Opsvorn';
}

/** Creates an alert, or folds it into the open alert with the same dedup key. */
async function createAlertCore(ctx: Ctx, input: CreateAlertInput, actor?: Actor): Promise<{ alert: Alert; created: boolean }> {
  const routed = await applyRouting(ctx, input, actor);
  if (routed.done) return routed.done;
  input = routed.input;
  const summary = input.summary.trim().slice(0, 500) || 'Untitled alert';
  const details = (input.details ?? '').slice(0, 10_000);
  const dedupKey = (input.dedupKey?.trim() || `auto:${sha256(`${summary}\n${details}`).slice(0, 32)}`).slice(0, 255);
  const [service] = await ctx.db.select().from(services).where(eq(services.id, input.serviceId));
  if (!service) throw notFound('Service');

  const result = await ctx.mutex.run(`dedup:${service.id}:${dedupKey}`, async () => {
    const now = new Date();
    const existing = await findOpen(ctx, service.id, dedupKey);
    if (existing) return { alert: await bumpDuplicate(ctx, existing, now), created: false };
    const deferred = service.maintenanceUntil && service.maintenanceUntil > now ? service.maintenanceUntil : null;
    try {
      const [alert] = await ctx.db
        .insert(alerts)
        .values({
          serviceId: service.id,
          monitorId: input.monitorId ?? null,
          dedupKey,
          summary,
          details,
          severity: input.severity ?? 'critical',
          source: input.source,
          status: 'triggered',
          escalationStep: -1,
          nextEscalationAt: deferred ?? now,
          meta: input.meta ?? {},
          lastEventAt: now,
        })
        .returning();
      await addAlertLog(ctx.db, alert!.id, 'created', createdText(input.source, actor && (await actorName(ctx, actor))), actor?.userId ?? null);
      if (deferred) {
        await addAlertLog(ctx.db, alert!.id, 'maintenance', `The service is in maintenance until ${utcTime(deferred)}; paging waits until then`);
      }
      return { alert: alert!, created: true };
    } catch (err) {
      if (pgErrorCode(err) !== '23505') throw err;
      const raced = await findOpen(ctx, service.id, dedupKey);
      if (!raced) throw err;
      return { alert: await bumpDuplicate(ctx, raced, now), created: false };
    }
  });

  if (result.created) {
    const a = result.alert;
    ctx.bus.emit({ type: 'alert', alertId: a.id, status: 'triggered', summary: a.summary, serviceId: a.serviceId, at: new Date().toISOString() });
    await processEscalation(ctx, a.id);
    ctx.wake.dispatcher();
  }
  return result;
}

async function transition(ctx: Ctx, id: number, to: 'acknowledged' | 'resolved', actor: Actor): Promise<{ alert: Alert; changed: boolean }> {
  const name = await actorName(ctx, actor);
  const res = await ctx.mutex.run(`alert:${id}`, async () => {
    const now = new Date();
    const [current] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
    if (!current) throw notFound('Alert');
    if (current.status === 'resolved' || current.status === to) return { alert: current, changed: false };
    const set =
      to === 'acknowledged'
        ? { status: 'acknowledged', acknowledgedAt: now, acknowledgedBy: actor.userId ?? null, nextEscalationAt: null, updatedAt: now }
        : { status: 'resolved', resolvedAt: now, resolvedBy: actor.userId ?? null, nextEscalationAt: null, updatedAt: now };
    // One transaction, so nobody sees the new status without its timeline entry.
    const alert = await ctx.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(alerts)
        .set(set)
        .where(and(eq(alerts.id, id), ne(alerts.status, 'resolved')))
        .returning();
      if (!updated) return null;
      const snooze = (await snoozesFor(tx, [id])).get(id);
      if (snooze) await endSnooze(tx, id, snooze, now, `Snooze ended because the alert was ${to}`, actor.userId ?? null);
      await tx
        .update(notifications)
        .set({ status: 'cancelled' })
        .where(and(eq(notifications.alertId, id), eq(notifications.kind, 'alert'), eq(notifications.status, 'pending')));
      await addAlertLog(tx, id, to, actedText(to === 'acknowledged' ? 'Acknowledged' : 'Resolved', name, actor.via), actor.userId ?? null, {
        decided: actor.decided ?? Boolean(actor.userId),
      });
      return updated;
    });
    if (!alert) return { alert: current, changed: false };
    return { alert, changed: true };
  });
  if (res.changed) {
    const a = res.alert;
    ctx.bus.emit({ type: 'alert', alertId: a.id, status: to, summary: a.summary, serviceId: a.serviceId, at: new Date().toISOString() });
    await queueStatusUpdates(ctx, a, to, name);
    ctx.wake.dispatcher();
  }
  return res;
}

export const ackAlert = coreOperation((ctx: Ctx, id: number, actor: Actor) => transition(ctx, id, 'acknowledged', actor));
export const resolveAlert = coreOperation((ctx: Ctx, id: number, actor: Actor) => transition(ctx, id, 'resolved', actor));

/** Cancels pending pages and holds the escalation clock for an open, triggered alert. */
async function snoozeAlertCore(ctx: Ctx, id: number, minutes: number, actor: Actor): Promise<Alert> {
  const name = await actorName(ctx, actor);
  return ctx.mutex.run(`alert:${id}`, async () => {
    const now = new Date();
    const [current] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
    if (!current) throw notFound('Alert');
    if (current.status !== 'triggered') throw badRequest(current.status === 'resolved' ? 'Alert is already resolved' : 'Only triggered alerts can be snoozed; escalate it to page again first');
    const existing = (await snoozesFor(ctx.db, [id])).get(id);
    const until = new Date(now.getTime() + minutes * 60_000);
    return ctx.db.transaction(async (tx) => {
      await tx.update(notifications).set({ status: 'cancelled' }).where(and(eq(notifications.alertId, id), eq(notifications.kind, 'alert'), eq(notifications.status, 'pending')));
      const [updated] = await tx.update(alerts).set({ nextEscalationAt: until, updatedAt: now }).where(eq(alerts.id, id)).returning();
      await addAlertLog(tx, id, 'snoozed', `${existing ? 'Snooze changed to' : 'Snoozed for'} ${minutes} minute${minutes === 1 ? '' : 's'} by ${name}; paging resumes ${utcTime(until)}`, actor.userId ?? null, {
        until: until.toISOString(),
        step: existing?.step ?? current.escalationStep,
        loops: existing?.loops ?? current.escalationLoops,
      });
      return updated!;
    });
  });
}

/** Ends a snooze early; the engine re-pages its step immediately, even if it had already paged. */
async function unsnoozeAlertCore(ctx: Ctx, id: number, actor: Actor): Promise<Alert> {
  const name = await actorName(ctx, actor);
  const result = await ctx.mutex.run(`alert:${id}`, async () => {
    const now = new Date();
    const [current] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
    if (!current) throw notFound('Alert');
    if (current.status !== 'triggered') throw badRequest(current.status === 'resolved' ? 'Alert is already resolved' : 'Only triggered alerts can be unsnoozed');
    const snooze = (await snoozesFor(ctx.db, [id])).get(id);
    if (!snooze) return { alert: current, resume: false };
    const alert = await ctx.db.transaction(async (tx) => {
      await requestSnoozeEnd(tx, snooze, now, `Snooze ended early by ${name}`, actor.userId ?? null);
      const [updated] = await tx.update(alerts).set({ nextEscalationAt: now, updatedAt: now }).where(eq(alerts.id, id)).returning();
      return updated!;
    });
    return { alert, resume: true };
  });
  if (result.resume) {
    await processEscalation(ctx, id);
    ctx.wake.dispatcher();
  }
  const [updated] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
  return updated ?? result.alert;
}

/** Re-triggers (un-acknowledges) an alert and immediately pages the next escalation step. */
async function escalateAlertCore(ctx: Ctx, id: number, actor: Actor): Promise<Alert> {
  const name = await actorName(ctx, actor);
  await ctx.mutex.run(`alert:${id}`, async () => {
    const [a] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
    if (!a) throw notFound('Alert');
    if (a.status === 'resolved') throw badRequest('Alert is already resolved');
    const now = new Date();
    const snooze = (await snoozesFor(ctx.db, [id])).get(id);
    if (snooze) await endSnooze(ctx.db, id, snooze, now, `Snooze ended for an escalation requested by ${name}`, actor.userId ?? null);
    await ctx.db
      .update(alerts)
      .set({ status: 'triggered', acknowledgedAt: null, acknowledgedBy: null, nextEscalationAt: now, updatedAt: now })
      .where(eq(alerts.id, id));
    await addAlertLog(ctx.db, id, 'escalation_requested', actedText('Escalation requested', name, actor.via), actor.userId ?? null);
  });
  await processEscalation(ctx, id);
  ctx.wake.dispatcher();
  const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, id));
  ctx.bus.emit({ type: 'alert', alertId: id, status: 'triggered', summary: alert!.summary, serviceId: alert!.serviceId, at: new Date().toISOString() });
  return alert!;
}

async function resolveMonitorAlertsCore(ctx: Ctx, monitorId: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.monitorId, monitorId), eq(alerts.dedupKey, `monitor:${monitorId}`), ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

/** Resolves a monitor's open alerts with exactly this dedup key (e.g. one group of a multi-alert monitor). */
async function resolveAlertsByDedupKeyCore(ctx: Ctx, monitorId: string, dedupKey: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.monitorId, monitorId), eq(alerts.dedupKey, dedupKey), ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

/**
 * Resolves the open alert a feature raised with `createAlert` on this service and dedup key, for
 * sources that are not monitors (certificates, bots, security signals, load tests ...).
 */
async function resolveServiceAlertsCore(ctx: Ctx, serviceId: string, dedupKey: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, dedupKey), ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

/** Resolves every open per-group alert (`monitor:<id>:<group>`) of a query monitor. */
async function resolveMonitorGroupAlertsCore(ctx: Ctx, monitorId: string, reason: string): Promise<number> {
  const prefix = `monitor:${monitorId}:`;
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.monitorId, monitorId), sql`substr(${alerts.dedupKey}, 1, ${prefix.length}) = ${prefix}`, ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

export const createAlert = coreOperation(createAlertCore);
export const snoozeAlert = coreOperation(snoozeAlertCore);
export const unsnoozeAlert = coreOperation(unsnoozeAlertCore);
export const escalateAlert = coreOperation(escalateAlertCore);
export const resolveMonitorAlerts = coreOperation(resolveMonitorAlertsCore);
export const resolveAlertsByDedupKey = coreOperation(resolveAlertsByDedupKeyCore);
export const resolveServiceAlerts = coreOperation(resolveServiceAlertsCore);
export const resolveMonitorGroupAlerts = coreOperation(resolveMonitorGroupAlertsCore);

/** Tells everyone who was paged that the alert was acknowledged or resolved. */
async function queueStatusUpdates(ctx: Ctx, alert: Alert, state: 'acknowledged' | 'resolved', actor: string): Promise<void> {
  const sent = await ctx.db
    .select({ contactMethodId: notifications.contactMethodId, channelId: notifications.channelId })
    .from(notifications)
    .where(and(eq(notifications.alertId, alert.id), eq(notifications.kind, 'alert'), eq(notifications.status, 'sent')));
  const cmIds = [...new Set(sent.map((s) => s.contactMethodId).filter((x): x is string => Boolean(x)))];
  const chIds = [...new Set(sent.map((s) => s.channelId).filter((x): x is string => Boolean(x)))];
  const cms = cmIds.length
    ? await ctx.db
        .select({ id: contactMethods.id, userId: contactMethods.userId })
        .from(contactMethods)
        .where(and(inArray(contactMethods.id, cmIds), eq(contactMethods.statusUpdates, true), eq(contactMethods.enabled, true)))
    : [];
  const payload = { state, actor };
  const rows = [
    ...cms.map((cm) => ({ kind: 'alert_status', alertId: alert.id, contactMethodId: cm.id, userId: cm.userId, payload })),
    ...chIds.map((channelId) => ({ kind: 'alert_status', alertId: alert.id, channelId, payload })),
  ];
  if (rows.length) await ctx.db.insert(notifications).values(rows);
}
