// Grouped alerts follow their parent: acknowledging or resolving the parent does the same to open children.
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { alerts, pagingAlertState } from '../db/schema';
import { ackAlert, resolveAlert, type Actor } from '../engine/alerts';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';

const ACTOR: Actor = { via: 'grouping', name: 'Alert grouping' };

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

/** Safety net for missed events (restarts, other instances): resolve open children of resolved parents. */
export async function reconcileGroups(ctx: Ctx): Promise<number> {
  const rows = await ctx.db
    .select({ parentId: pagingAlertState.parentAlertId })
    .from(pagingAlertState)
    .innerJoin(alerts, eq(alerts.id, pagingAlertState.alertId))
    .where(and(isNotNull(pagingAlertState.parentAlertId), ne(alerts.status, 'resolved')))
    .limit(500);
  const parentIds = [...new Set(rows.map((r) => r.parentId).filter((x): x is number => x !== null))];
  if (!parentIds.length) return 0;
  const resolved = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(inArray(alerts.id, parentIds), eq(alerts.status, 'resolved')));
  let n = 0;
  for (const p of resolved) n += await cascadeParent(ctx, p.id, 'resolved');
  return n;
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
        if (state) await cascadeParent(ctx, alertId, status);
      })
      .catch((err) => ctx.log.warn(`grouping cascade for alert #${alertId} failed: ${errorMessage(err)}`));
  });
}
