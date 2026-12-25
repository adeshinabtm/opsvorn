// Grouped alerts follow their parent: acknowledging it, or resolving it by hand, does the same to its open
// children. When the parent only recovered, the others are still failing: the next one takes its place.
import { and, desc, eq, inArray, isNotNull, isNull, like, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { FOLDED_KEY } from '../aiops/correlate';
import { alertLogs, alerts, pagingAlertState, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { ackAlert, resolveAlert, type Actor } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';

const ACTOR: Actor = { via: 'grouping', name: 'Alert grouping', decided: true };
/** Time for the rest of a group to recover as well before the next alert pages. */
const HANDOVER_GRACE_MS = 5 * 60_000;
const SEVERITY_ORDER = ['critical', 'high', 'warning', 'info'];

/** Applies the parent's new status to its open children. Returns how many changed. */
export async function cascadeParent(ctx: Ctx, parentId: number, status: 'acknowledged' | 'resolved'): Promise<number> {
  const children = await ctx.db
    .select({ id: alerts.id, status: alerts.status })
    .from(pagingAlertState)
    .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
    .where(and(eq(pagingAlertState.parentAlertId, parentId), ne(alerts.status, 'resolved')));
  let changed = 0;
  for (const child of children) {
    if (status === 'acknowledged' && child.status !== 'triggered') continue;
    try {
      const res = status === 'resolved' ? await resolveAlert(ctx, child.id, ACTOR) : await ackAlert(ctx, child.id, ACTOR);
      if (res.changed) changed++;
    } catch (err) {
      ctx.log.warn(`grouping: could not update child alert #${child.id}: ${errorMessage(err)}`);
    }
  }
  return changed;
}

/** Whether somebody closed the alert, as opposed to its problem going away. */
async function closedByHand(ctx: Ctx, alertId: number): Promise<boolean> {
  const [log] = await ctx.db
    .select({ userId: alertLogs.userId, meta: alertLogs.meta })
    .from(alertLogs)
    .where(and(eq(alertLogs.alertId, alertId), eq(alertLogs.event, 'resolved')))
    .orderBy(desc(alertLogs.id))
    .limit(1);
  const decided = (log?.meta as { decided?: unknown } | null)?.decided;
  return typeof decided === 'boolean' ? decided : Boolean(log?.userId);
}

/** Makes one alert page for the others, all of them children of the same alert until now. */
async function promote(ctx: Ctx, from: number, id: number, others: number[], due: Date | null, message: string): Promise<boolean> {
  const now = new Date();
  const done = await ctx.db.transaction(async (tx) => {
    const [taken] = await tx
      .update(pagingAlertState)
      .set({ parentAlertId: null })
      .where(and(eq(pagingAlertState.alertId, id), eq(pagingAlertState.parentAlertId, from)))
      .returning({ id: pagingAlertState.alertId });
    if (!taken) return false;
    if (others.length) {
      await tx
        .update(pagingAlertState)
        .set({ parentAlertId: id })
        .where(and(inArray(pagingAlertState.alertId, others), eq(pagingAlertState.parentAlertId, from)));
    }
    if (due) await tx.update(alerts).set({ nextEscalationAt: due, updatedAt: now }).where(and(eq(alerts.id, id), eq(alerts.status, 'triggered')));
    return true;
  });
  if (!done) return false;
  await addAlertLog(ctx.db, id, 'promoted', message, null, { from });
  for (const other of others) await addAlertLog(ctx.db, other, 'grouped', `Now grouped into alert #${id}`, null, { parentAlertId: id });
  return true;
}

/**
 * The alert that led a group recovered while others are still open: the next one leads. Somebody already
 * working on one of them keeps the group quiet; otherwise it pages unless it recovers within a few minutes.
 */
export async function handOver(ctx: Ctx, parentId: number, now = new Date()): Promise<number | null> {
  const open = await ctx.db
    .select({ id: alerts.id, status: alerts.status, severity: alerts.severity, urgency: pagingAlertState.urgency, policyId: services.escalationPolicyId })
    .from(pagingAlertState)
    .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
    .innerJoin(services, eq(services.id, alerts.serviceId))
    .where(and(eq(pagingAlertState.parentAlertId, parentId), ne(alerts.status, 'resolved')));
  if (!open.length) return null;
  const [parent] = await ctx.db
    .select({ step: alerts.escalationStep, quiet: pagingAlertState.quietNotifiedAt, delayedUntil: pagingAlertState.delayedUntil, above: pagingAlertState.parentAlertId })
    .from(alerts)
    .leftJoin(pagingAlertState, eq(pagingAlertState.alertId, alerts.id))
    .where(eq(alerts.id, parentId));

  if (parent?.above) {
    const [above] = await ctx.db.select({ status: alerts.status }).from(alerts).where(eq(alerts.id, parent.above));
    if (above && above.status !== 'resolved') {
      const ids = open.map((c) => c.id);
      await ctx.db.update(pagingAlertState).set({ parentAlertId: parent.above }).where(and(inArray(pagingAlertState.alertId, ids), eq(pagingAlertState.parentAlertId, parentId)));
      return parent.above;
    }
  }

  const rank = (c: (typeof open)[number]) =>
    (c.status === 'acknowledged' ? 0 : 1000) + (c.policyId ? 0 : 100) + (c.urgency === 'low' ? 10 : 0) + Math.max(0, SEVERITY_ORDER.indexOf(c.severity));
  const next = open.sort((a, b) => rank(a) - rank(b) || a.id - b.id)[0]!;
  const reached = Boolean(parent && (parent.step >= 0 || parent.quiet));
  const due = new Date(Math.max(now.getTime() + (reached ? HANDOVER_GRACE_MS : 60_000), reached ? 0 : (parent?.delayedUntil?.getTime() ?? 0)));
  const minutes = Math.max(1, Math.round((due.getTime() - now.getTime()) / 60_000));
  const message =
    next.status === 'triggered'
      ? `Alert #${parentId} recovered, but this one is still open: it now leads the group and pages in ${minutes} min unless it recovers too`
      : `Alert #${parentId} recovered, but this one is still open: it now leads the group`;
  const others = open.filter((c) => c.id !== next.id).map((c) => c.id);
  if (!(await promote(ctx, parentId, next.id, others, next.status === 'triggered' ? due : null, message))) return null;
  await addAlertLog(ctx.db, parentId, 'handed_over', `Recovered while ${open.length === 1 ? 'another alert' : `${open.length} other alerts`} of its group stayed open: alert #${next.id} leads now`, null, { to: next.id });
  return next.id;
}

/** What a resolved parent means for its open children. */
async function followResolved(ctx: Ctx, parentId: number): Promise<void> {
  if (await closedByHand(ctx, parentId)) await cascadeParent(ctx, parentId, 'resolved');
  else await handOver(ctx, parentId);
}

/** Safety net for missed events (restarts, other instances): open children of resolved parents. */
export async function reconcileGroups(ctx: Ctx): Promise<number> {
  const parent = alias(alerts, 'parent');
  const rows = await ctx.db
    .selectDistinct({ id: parent.id })
    .from(pagingAlertState)
    .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
    .innerJoin(parent, eq(parent.id, pagingAlertState.parentAlertId))
    .where(and(isNotNull(pagingAlertState.parentAlertId), ne(alerts.status, 'resolved'), eq(parent.status, 'resolved')))
    .limit(500);
  for (const p of rows) await followResolved(ctx, p.id);
  return rows.length;
}

/**
 * A correlation rule can fold an alert of one team into an alert of another one. When nobody reacted to
 * that alert after its whole escalation policy, the other teams are paged themselves.
 */
export async function releaseUnanswered(ctx: Ctx): Promise<number> {
  const parent = alias(alerts, 'parent');
  const parentState = alias(pagingAlertState, 'parent_state');
  const rows = await ctx.db
    .select({ id: alerts.id, parentId: parent.id, serviceId: alerts.serviceId })
    .from(pagingAlertState)
    .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
    .innerJoin(parent, eq(parent.id, pagingAlertState.parentAlertId))
    .leftJoin(parentState, eq(parentState.alertId, parent.id))
    .where(
      and(
        like(pagingAlertState.groupKey, `${FOLDED_KEY}%`),
        eq(alerts.status, 'triggered'),
        eq(parent.status, 'triggered'),
        ne(parent.serviceId, alerts.serviceId),
        isNull(parent.nextEscalationAt),
        isNull(parentState.parentAlertId),
        isNull(parentState.quietNotifiedAt),
      ),
    )
    .orderBy(alerts.id)
    .limit(500);
  const teams = new Map<string, { parentId: number; ids: number[] }>();
  for (const r of rows) {
    const key = `${r.parentId}:${r.serviceId}`;
    const team = teams.get(key) ?? { parentId: r.parentId, ids: [] };
    team.ids.push(r.id);
    teams.set(key, team);
  }
  let released = 0;
  for (const { parentId, ids } of teams.values()) {
    const message = `Nobody acknowledged alert #${parentId}, which this alert was grouped into: paging for this one now`;
    if (await promote(ctx, parentId, ids[0]!, ids.slice(1), new Date(), message)) released++;
  }
  return released;
}

/** Subscribes to alert transitions on this instance's bus. Returns the unsubscribe function. */
export function startCascade(ctx: Ctx): () => void {
  let chain: Promise<unknown> = Promise.resolve();
  return ctx.bus.subscribe((event) => {
    if (event.type !== 'alert' || (event.status !== 'acknowledged' && event.status !== 'resolved')) return;
    const { alertId, status } = event;
    chain = chain
      .then(async () => {
        const [state] = await ctx.db
          .select({ id: pagingAlertState.alertId })
          .from(pagingAlertState)
          .where(eq(pagingAlertState.parentAlertId, alertId))
          .limit(1);
        if (!state) return;
        if (status === 'resolved') await followResolved(ctx, alertId);
        else await cascadeParent(ctx, alertId, status);
      })
      .catch((err) => ctx.log.warn(`grouping cascade for alert #${alertId} failed: ${errorMessage(err)}`));
  });
}
