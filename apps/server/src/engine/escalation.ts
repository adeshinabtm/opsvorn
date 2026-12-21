import { and, asc, eq, gt, lte } from 'drizzle-orm';
import type { DB } from '../db/client';
import {
  alerts,
  channels,
  contactMethods,
  escalationPolicies,
  escalationSteps,
  notificationRules,
  notifications,
  scheduleOverrides,
  schedules,
  services,
  users,
} from '../db/schema';
import { errorMessage } from '../lib/util';
import { LOUD_TYPES, markQuietNotified, pagingGate } from '../paging/gate';
import { deliverableMethod } from '../paging/verify';
import type { EscalationTarget } from '../shared/types';
import { addAlertLog } from './alert-log';
import type { Ctx } from './context';
import { onCallAt } from './oncall';

export async function onCallUsers(db: DB, scheduleId: string, at: Date): Promise<{ name: string; users: string[] } | null> {
  const [s] = await db.select().from(schedules).where(eq(schedules.id, scheduleId));
  if (!s) return null;
  const overrides = await db
    .select()
    .from(scheduleOverrides)
    .where(and(eq(scheduleOverrides.scheduleId, scheduleId), lte(scheduleOverrides.startAt, at), gt(scheduleOverrides.endAt, at)));
  return { name: s.name, users: onCallAt({ timezone: s.timezone, layers: s.layers }, overrides, at) };
}

export interface NotifyOptions {
  /** Low urgency: skip methods and channels that interrupt (SMS, voice, push). */
  quiet?: boolean;
  /** Counts the notifications queued, so a caller can tell that nobody was reached. */
  tally?: { queued: number };
}

/**
 * Queues notifications for one user following their personal notification rules. Phone and email methods
 * must be verified before they page; `quiet` (low urgency) skips methods that interrupt (SMS, voice, push).
 */
export async function notifyUser(ctx: Ctx, alertId: number, userId: string, now: Date, opts: NotifyOptions = {}): Promise<string> {
  const [user] = await ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, userId));
  if (!user) return 'unknown user';
  const all = await ctx.db
    .select()
    .from(contactMethods)
    .where(and(eq(contactMethods.userId, userId), eq(contactMethods.enabled, true)));
  if (!all.length) return `${user.name} (no contact methods!)`;
  const verified = all.filter((m) => deliverableMethod(m, user.email));
  if (!verified.length) return `${user.name} (no verified contact methods!)`;
  const methods = opts.quiet ? verified.filter((m) => !LOUD_TYPES.has(m.type)) : verified;
  if (!methods.length) return `${user.name} (no quiet contact methods)`;
  const enabled = new Set(methods.map((m) => m.id));
  const rules = (await ctx.db.select().from(notificationRules).where(eq(notificationRules.userId, userId))).filter((r) =>
    enabled.has(r.contactMethodId),
  );
  const plan = rules.length
    ? rules.map((r) => ({ contactMethodId: r.contactMethodId, delay: r.delayMinutes }))
    : methods.map((m) => ({ contactMethodId: m.id, delay: 0 }));
  await ctx.db.insert(notifications).values(
    plan.map((p) => ({
      kind: 'alert',
      alertId,
      userId,
      contactMethodId: p.contactMethodId,
      scheduledAt: new Date(now.getTime() + Math.max(0, p.delay) * 60_000),
    })),
  );
  if (opts.tally) opts.tally.queued += plan.length;
  return user.name;
}

export async function notifyTargets(ctx: Ctx, alertId: number, targets: EscalationTarget[], now: Date, opts: NotifyOptions = {}): Promise<string[]> {
  const notes: string[] = [];
  const userIds = new Set<string>();
  for (const t of targets) {
    if (t.type === 'user') {
      userIds.add(t.id);
    } else if (t.type === 'schedule') {
      const oncall = await onCallUsers(ctx.db, t.id, now);
      if (!oncall) notes.push('missing schedule');
      else if (!oncall.users.length) notes.push(`nobody on call for "${oncall.name}"`);
      for (const u of oncall?.users ?? []) userIds.add(u);
    } else if (t.type === 'channel') {
      const [ch] = await ctx.db.select().from(channels).where(eq(channels.id, t.id));
      if (!ch || !ch.enabled) {
        notes.push(ch ? `channel "${ch.name}" is disabled` : 'missing channel');
        continue;
      }
      if (opts.quiet && LOUD_TYPES.has(ch.type)) {
        notes.push(`channel "${ch.name}" skipped (low urgency)`);
        continue;
      }
      await ctx.db.insert(notifications).values({ kind: 'alert', alertId, channelId: ch.id, scheduledAt: now });
      if (opts.tally) opts.tally.queued++;
      notes.push(`channel "${ch.name}"`);
    }
  }
  for (const userId of userIds) notes.push(await notifyUser(ctx, alertId, userId, now, opts));
  return notes;
}

/**
 * Advances an alert to its next escalation step when due. Safe to call concurrently: work is serialized
 * per alert in-process and the step change is a compare-and-set, so only one caller notifies.
 */
export async function processEscalation(ctx: Ctx, alertId: number): Promise<void> {
  await ctx.mutex.run(`alert:${alertId}`, async () => {
    const now = new Date();
    const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, alertId));
    if (!alert || alert.status !== 'triggered' || !alert.nextEscalationAt || alert.nextEscalationAt > now) return;
    const [service] = await ctx.db.select().from(services).where(eq(services.id, alert.serviceId));
    if (!service) return;
    if (service.maintenanceUntil && service.maintenanceUntil > now) {
      await ctx.db.update(alerts).set({ nextEscalationAt: service.maintenanceUntil }).where(eq(alerts.id, alertId));
      return;
    }
    const gate = await pagingGate(ctx, alert, service, now);
    if (gate.kind === 'stop' || gate.kind === 'defer') {
      await ctx.db
        .update(alerts)
        .set({ nextEscalationAt: gate.kind === 'defer' ? gate.until : null, updatedAt: now })
        .where(eq(alerts.id, alertId));
      return;
    }
    const stop = async (event: string, message: string) => {
      await ctx.db.update(alerts).set({ nextEscalationAt: null, updatedAt: now }).where(eq(alerts.id, alertId));
      await addAlertLog(ctx.db, alertId, event, message);
    };
    const policyId = service.escalationPolicyId;
    const [policy] = policyId ? await ctx.db.select().from(escalationPolicies).where(eq(escalationPolicies.id, policyId)) : [];
    if (!policy) return stop('escalation_stopped', 'Service has no escalation policy, so nobody was paged');
    const steps = await ctx.db
      .select()
      .from(escalationSteps)
      .where(eq(escalationSteps.policyId, policy.id))
      .orderBy(asc(escalationSteps.position));
    if (!steps.length) return stop('escalation_stopped', `Escalation policy "${policy.name}" has no steps`);
    if (gate.kind === 'quiet') {
      const notes = await notifyTargets(ctx, alertId, steps[0]!.targets, now, { quiet: true });
      await ctx.db.update(alerts).set({ nextEscalationAt: gate.until, updatedAt: now }).where(eq(alerts.id, alertId));
      await markQuietNotified(ctx, alertId, now, gate.until);
      await addAlertLog(ctx.db, alertId, 'quiet_notified', `${gate.message} → ${notes.join(', ') || 'no targets'}`);
      return;
    }

    // A step that reaches nobody (a coverage gap, nobody with a verified method, every channel off or
    // skipped) escalates to the next step right away instead of waiting out its delay. Every pass moves
    // forward, so at most steps × (repeat + 1) steps run before the policy is exhausted.
    let from = { step: alert.escalationStep, loops: alert.escalationLoops };
    for (;;) {
      let step = from.step + 1;
      let loops = from.loops;
      if (step >= steps.length) {
        if (loops >= policy.repeat) {
          const passes = `${policy.repeat + 1} pass(es)`;
          return stop(
            'escalation_exhausted',
            (await pagedAnyone(ctx, alertId))
              ? `Escalation policy exhausted after ${passes}; alert stays open`
              : `Escalation policy exhausted after ${passes} without paging anyone: no step reached a person or channel; alert stays open`,
          );
        }
        step = 0;
        loops += 1;
      }
      const current = steps[step]!;
      const [claimed] = await ctx.db
        .update(alerts)
        .set({
          escalationStep: step,
          escalationLoops: loops,
          nextEscalationAt: new Date(now.getTime() + Math.max(1, current.delayMinutes) * 60_000),
          updatedAt: now,
        })
        .where(
          and(
            eq(alerts.id, alertId),
            eq(alerts.status, 'triggered'),
            eq(alerts.escalationStep, from.step),
            eq(alerts.escalationLoops, from.loops),
          ),
        )
        .returning({ id: alerts.id });
      if (!claimed) return;
      const tally = { queued: 0 };
      const notes = (await notifyTargets(ctx, alertId, current.targets, now, { tally })).join(', ') || 'no targets';
      const label = `${step + 1}/${steps.length}${loops ? ` (repeat ${loops})` : ''}`;
      if (tally.queued > 0) {
        await addAlertLog(ctx.db, alertId, 'escalated', `Escalation step ${label} → ${notes}`, null, { step, loops });
        return;
      }
      await addAlertLog(ctx.db, alertId, 'escalation_skipped', `Step ${label} paged nobody (${notes}); escalating now`, null, { step, loops });
      from = { step, loops };
    }
  });
}

/** Whether any page (not a status update) was ever queued for the alert. */
async function pagedAnyone(ctx: Ctx, alertId: number): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.alertId, alertId), eq(notifications.kind, 'alert')))
    .limit(1);
  return Boolean(row);
}

export async function escalationTick(ctx: Ctx): Promise<void> {
  const due = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.status, 'triggered'), lte(alerts.nextEscalationAt, new Date())))
    .orderBy(asc(alerts.nextEscalationAt))
    .limit(200);
  for (const { id } of due) {
    await processEscalation(ctx, id).catch((err) => ctx.log.error(`escalation of alert ${id} failed: ${errorMessage(err)}`));
  }
  if (due.length) ctx.wake.dispatcher();
}
