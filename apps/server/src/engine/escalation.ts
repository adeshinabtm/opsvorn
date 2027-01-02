import { and, asc, desc, eq, gt, inArray, lte, ne, or } from 'drizzle-orm';
import type { DB } from '../db/client';
import { coreOperation } from '../db/lanes';
import {
  alertLogs,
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
import { setupIssue } from '../notify/providers';
import { fallbackRank, LOUD_TYPES, markQuietNotified, pagingGate } from '../paging/gate';
import { deliverableMethod } from '../paging/verify';
import type { EscalationTarget } from '../shared/types';
import { addAlertLog } from './alert-log';
import { exhaustedText, stepPagedText, stepSkippedText } from './alert-text';
import { loadSystemSettings, type Ctx } from './context';
import { onCallAt } from './oncall';

type PagingDb = Pick<DB, 'select' | 'insert' | 'update'>;
export interface AlertSnooze {
  logId: number;
  until: Date;
  step?: number;
  loops?: number;
  endReason?: string;
  endUserId?: string | null;
  meta: Record<string, unknown>;
}

/** The latest snooze event is the durable clock; an end event also keeps a history of manual and automatic ends. */
export async function snoozesFor(db: Pick<DB, 'select'>, ids: number[]): Promise<Map<number, AlertSnooze>> {
  if (!ids.length) return new Map();
  const logs = await db
    .select({ id: alertLogs.id, alertId: alertLogs.alertId, event: alertLogs.event, meta: alertLogs.meta })
    .from(alertLogs)
    .where(and(inArray(alertLogs.alertId, ids), inArray(alertLogs.event, ['snoozed', 'snooze_ended'])))
    .orderBy(desc(alertLogs.id));
  const seen = new Set<number>();
  const result = new Map<number, AlertSnooze>();
  for (const log of logs) {
    if (seen.has(log.alertId)) continue;
    seen.add(log.alertId);
    if (log.event !== 'snoozed' || typeof log.meta?.until !== 'string') continue;
    const planned = new Date(log.meta.until);
    if (Number.isNaN(planned.getTime())) continue;
    const endAt = typeof log.meta.endAt === 'string' ? new Date(log.meta.endAt) : null;
    const until = endAt && !Number.isNaN(endAt.getTime()) && endAt < planned ? endAt : planned;
    result.set(log.alertId, {
      logId: log.id,
      until,
      step: typeof log.meta.step === 'number' && Number.isInteger(log.meta.step) && log.meta.step >= -1 ? log.meta.step : undefined,
      loops: typeof log.meta.loops === 'number' && Number.isInteger(log.meta.loops) && log.meta.loops >= 0 ? log.meta.loops : undefined,
      endReason: typeof log.meta.endReason === 'string' ? log.meta.endReason : undefined,
      endUserId: typeof log.meta.endUserId === 'string' ? log.meta.endUserId : null,
      meta: log.meta,
    });
  }
  return result;
}

export function snoozePosition(snooze: AlertSnooze, fallback: { step: number; loops: number }, steps: number): { step: number; loops: number } {
  return { step: Math.max(0, Math.min(snooze.step ?? fallback.step, steps - 1)), loops: snooze.loops ?? fallback.loops };
}

export async function requestSnoozeEnd(db: Pick<DB, 'update'>, snooze: AlertSnooze, now: Date, reason: string, userId: string | null): Promise<void> {
  await db.update(alertLogs).set({ meta: { ...snooze.meta, endAt: now.toISOString(), endReason: reason, endUserId: userId } }).where(eq(alertLogs.id, snooze.logId));
}

export async function endSnooze(db: Pick<DB, 'insert'>, alertId: number, snooze: AlertSnooze, now: Date, reason: string, userId: string | null = null): Promise<void> {
  await addAlertLog(db, alertId, 'snooze_ended', reason, userId, { until: snooze.until.toISOString(), endedAt: now.toISOString() });
}

export async function onCallUsers(db: Pick<DB, 'select'>, scheduleId: string, at: Date): Promise<{ name: string; users: string[] } | null> {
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
 * must be verified and connected for the workspace before they page; `quiet` (low urgency) skips methods
 * that interrupt (SMS, voice, push).
 */
async function notifyUserCore(ctx: { db: PagingDb }, alertId: number, userId: string, now: Date, opts: NotifyOptions = {}): Promise<string> {
  const [user] = await ctx.db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, userId));
  if (!user) return 'unknown user';
  const all = await ctx.db
    .select()
    .from(contactMethods)
    .where(and(eq(contactMethods.userId, userId), eq(contactMethods.enabled, true)));
  if (!all.length) return `${user.name} (no contact methods)`;
  const verified = all.filter((m) => deliverableMethod(m, user.email));
  if (!verified.length) return `${user.name} (no verified contact methods)`;
  const methods = opts.quiet ? verified.filter((m) => !LOUD_TYPES.has(m.type)) : verified;
  if (!methods.length) return `${user.name} (no quiet contact methods)`;
  const enabled = new Set(methods.map((m) => m.id));
  const rules = (await ctx.db.select().from(notificationRules).where(eq(notificationRules.userId, userId))).filter((r) =>
    enabled.has(r.contactMethodId),
  );
  const plan = rules.length
    ? rules.map((r) => ({ contactMethodId: r.contactMethodId, delay: Math.max(0, r.delayMinutes) }))
    : methods.map((m) => ({ contactMethodId: m.id, delay: 0 }));

  // A method the workspace cannot send through yet is recorded as failed, and its turn goes to the next
  // one that works, the way a failed delivery would.
  const settings = await loadSystemSettings(ctx.db);
  const issues = new Map(methods.map((m) => [m.id, setupIssue(m.type, settings)]));
  const blocked = plan.filter((p) => issues.get(p.contactMethodId));
  const ready = plan.filter((p) => !issues.get(p.contactMethodId)).sort((a, b) => a.delay - b.delay);
  if (blocked.length) {
    const turn = Math.min(...blocked.map((p) => p.delay));
    if (ready[0]) ready[0].delay = Math.min(ready[0].delay, turn);
    else {
      const [spare] = methods.filter((m) => !issues.get(m.id)).sort((a, b) => fallbackRank(a.type) - fallbackRank(b.type));
      if (spare) ready.push({ contactMethodId: spare.id, delay: turn });
    }
  }
  const row = (contactMethodId: string, delay: number) => ({
    kind: 'alert',
    alertId,
    userId,
    contactMethodId,
    scheduledAt: new Date(now.getTime() + delay * 60_000),
  });
  await ctx.db.insert(notifications).values([
    ...ready.map((p) => row(p.contactMethodId, p.delay)),
    ...blocked.map((p) => ({ ...row(p.contactMethodId, 0), status: 'failed', error: issues.get(p.contactMethodId) })),
  ]);
  if (opts.tally) opts.tally.queued += ready.length;
  if (!blocked.length) return user.name;
  const why = [...new Set(blocked.map((p) => issues.get(p.contactMethodId)))].join(', ');
  return ready.length ? `${user.name} (${why})` : `${user.name} can't be reached (${why})`;
}

async function notifyTargetsCore(ctx: { db: PagingDb }, alertId: number, targets: EscalationTarget[], now: Date, opts: NotifyOptions = {}): Promise<string[]> {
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
      const issue = setupIssue(ch.type, await loadSystemSettings(ctx.db));
      await ctx.db.insert(notifications).values({ kind: 'alert', alertId, channelId: ch.id, scheduledAt: now, ...(issue ? { status: 'failed', error: issue } : {}) });
      if (issue) {
        notes.push(`channel "${ch.name}" (${issue})`);
        continue;
      }
      if (opts.tally) opts.tally.queued++;
      notes.push(`channel "${ch.name}"`);
    }
  }
  for (const userId of userIds) notes.push(await notifyUser(ctx, alertId, userId, now, opts));
  return notes;
}

/** The step after `from`, starting over while the policy has repeats left; null when it is exhausted. */
export function nextEscalation(from: { step: number; loops: number }, steps: number, repeat: number): { step: number; loops: number } | null {
  if (from.step + 1 < steps) return { step: from.step + 1, loops: from.loops };
  return steps && from.loops < repeat ? { step: 0, loops: from.loops + 1 } : null;
}

/**
 * Advances an alert to its next escalation step when due. Safe to call concurrently: work is serialized
 * per alert in-process and the step change is a compare-and-set, so only one caller notifies.
 */
async function processEscalationCore(ctx: Ctx, alertId: number): Promise<void> {
  await ctx.mutex.run(`alert:${alertId}`, async () => {
    const now = new Date();
    const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, alertId));
    if (!alert || alert.status !== 'triggered' || !alert.nextEscalationAt || alert.nextEscalationAt > now) return;
    let snooze = (await snoozesFor(ctx.db, [alertId])).get(alertId);
    if (snooze && snooze.until > now) {
      if (alert.nextEscalationAt < snooze.until) await ctx.db.update(alerts).set({ nextEscalationAt: snooze.until }).where(eq(alerts.id, alertId));
      return;
    }
    const [service] = await ctx.db.select().from(services).where(eq(services.id, alert.serviceId));
    if (!service) return;
    if (service.maintenanceUntil && service.maintenanceUntil > now) {
      await ctx.db.update(alerts).set({ nextEscalationAt: service.maintenanceUntil }).where(eq(alerts.id, alertId));
      return;
    }
    const gate = await pagingGate(ctx, alert, service, now);
    if (gate.kind === 'stop' || gate.kind === 'defer') {
      await ctx.db.transaction(async (tx) => {
        await tx
          .update(alerts)
          .set({ nextEscalationAt: gate.kind === 'defer' ? gate.until : null, updatedAt: now })
          .where(eq(alerts.id, alertId));
        if (snooze && gate.kind === 'stop') await endSnooze(tx, alertId, snooze, now, 'Snooze ended; paging is stopped');
      });
      return;
    }
    const stop = async (event: string, message: string) => {
      await ctx.db.transaction(async (tx) => {
        await tx.update(alerts).set({ nextEscalationAt: null, updatedAt: now }).where(eq(alerts.id, alertId));
        if (snooze) await endSnooze(tx, alertId, snooze, now, snooze.endReason ?? 'Snooze ended; escalation resumed', snooze.endUserId);
        await addAlertLog(tx, alertId, event, message);
      });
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
      await ctx.db.transaction(async (tx) => {
        const notes = await notifyTargets({ db: tx }, alertId, steps[0]!.targets, now, { quiet: true });
        await tx.update(alerts).set({ nextEscalationAt: gate.until, updatedAt: now }).where(eq(alerts.id, alertId));
        await markQuietNotified({ db: tx }, alertId, now, gate.until);
        if (snooze) await endSnooze(tx, alertId, snooze, now, snooze.endReason ?? 'Snooze ended; escalation resumed', snooze.endUserId);
        await addAlertLog(tx, alertId, 'quiet_notified', `${gate.message} → ${notes.join(', ') || 'no targets'}`);
      });
      return;
    }

    // A step that reaches nobody (a coverage gap, nobody with a verified method, every channel off or
    // skipped) escalates to the next step right away instead of waiting out its delay. Every pass moves
    // forward, so at most steps × (repeat + 1) steps run before the policy is exhausted.
    let from = { step: alert.escalationStep, loops: alert.escalationLoops };
    let replay = snooze ? snoozePosition(snooze, from, steps.length) : null;
    for (;;) {
      const next = replay ?? nextEscalation(from, steps.length, policy.repeat);
      if (!next) return stop('escalation_exhausted', exhaustedText(await pagedAnyone(ctx, alertId), policy.repeat + 1));
      const { step, loops } = next;
      const current = steps[step]!;
      const result = await ctx.db.transaction(async (tx) => {
        const [claimed] = await tx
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
        if (!claimed) return null;
        const tally = { queued: 0 };
        const notes = await notifyTargets({ db: tx }, alertId, current.targets, now, { tally });
        if (replay && snooze) await endSnooze(tx, alertId, snooze, now, snooze.endReason ?? 'Snooze ended; escalation resumed', snooze.endUserId);
        const position = { step, steps: steps.length, loops };
        if (tally.queued > 0) await addAlertLog(tx, alertId, 'escalated', stepPagedText(position, notes), null, { step, loops });
        else await addAlertLog(tx, alertId, 'escalation_skipped', stepSkippedText(position, notes), null, { step, loops });
        return tally.queued;
      });
      if (result === null) return;
      if (replay) {
        replay = null;
        snooze = undefined;
      }
      if (result > 0) return;
      from = { step, loops };
    }
  });
}

/** Whether any page (not a status update) was ever queued for the alert, beyond methods that could not send at all. */
async function pagedAnyone(ctx: Ctx, alertId: number): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.alertId, alertId), eq(notifications.kind, 'alert'), ne(notifications.status, 'cancelled'), or(ne(notifications.status, 'failed'), gt(notifications.attempts, 0))))
    .limit(1);
  return Boolean(row);
}

async function escalationTickCore(ctx: Ctx): Promise<void> {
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

export const notifyUser = coreOperation(notifyUserCore);
export const notifyTargets = coreOperation(notifyTargetsCore);
export const processEscalation = coreOperation(processEscalationCore);
export const escalationTick = coreOperation(escalationTickCore);
