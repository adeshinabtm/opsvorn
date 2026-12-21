import { and, eq, inArray, sql } from 'drizzle-orm';
import { alerts, contactMethods, notificationRules, notifications, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import type { Ctx } from '../engine/context';
import { isShadowLayer, onCallAt, shadowsAt } from '../engine/oncall';
import { escalationLinks, loadSchedules, nameOf, overridesFor, userDirectory } from './common';

// Shadow shifts: people on a shadow layer (trainees) get a copy of every page the primary on-call
// person of that schedule gets while they shadow, through their own contact methods and rules.
// They are never escalation targets, so a missed shadow page never escalates.

export async function shadowTick(ctx: Ctx, now = new Date()): Promise<number> {
  const shadowSchedules = (await loadSchedules(ctx)).filter((s) => s.layers.some((l) => isShadowLayer(l) && l.participants.length));
  if (!shadowSchedules.length) return 0;
  const links = await escalationLinks(ctx);
  const serviceIds = [...new Set(shadowSchedules.flatMap((s) => [...(links.servicesBySchedule.get(s.id) ?? [])]))];
  if (!serviceIds.length) return 0;
  const open = await ctx.db
    .select({ id: alerts.id, serviceId: alerts.serviceId, summary: alerts.summary, policyId: services.escalationPolicyId })
    .from(alerts)
    .innerJoin(services, eq(services.id, alerts.serviceId))
    .where(and(eq(alerts.status, 'triggered'), inArray(alerts.serviceId, serviceIds)))
    .limit(200);
  if (!open.length) return 0;
  const sent = await ctx.db
    .select({ alertId: notifications.alertId, userId: notifications.userId, shadow: sql<string | null>`${notifications.payload}->>'shadow'` })
    .from(notifications)
    .where(
      and(
        eq(notifications.kind, 'alert'),
        inArray(
          notifications.alertId,
          open.map((a) => a.id),
        ),
        sql`${notifications.userId} is not null`,
      ),
    );
  const overrides = await overridesFor(
    ctx,
    shadowSchedules.map((s) => s.id),
    now,
    new Date(now.getTime() + 1000),
  );
  const onCallBySchedule = new Map(
    shadowSchedules.map((s) => [
      s.id,
      onCallAt(
        s,
        overrides.filter((o) => o.scheduleId === s.id),
        now,
      ),
    ]),
  );
  const dir = await userDirectory(ctx);
  let copies = 0;
  for (const a of open) {
    const policy = a.policyId ? links.policies.get(a.policyId) : undefined;
    if (!policy) continue;
    const paged = new Set(sent.filter((n) => n.alertId === a.id && n.shadow !== 'true').map((n) => n.userId!));
    if (!paged.size) continue;
    const shadowed = new Set(sent.filter((n) => n.alertId === a.id && n.shadow === 'true').map((n) => n.userId!));
    const targeted = new Set(policy.steps.flatMap((st) => st.targets.filter((t) => t.type === 'schedule').map((t) => t.id)));
    for (const s of shadowSchedules) {
      if (!targeted.has(s.id)) continue;
      const onCall = onCallBySchedule.get(s.id) ?? [];
      if (!onCall.some((u) => paged.has(u))) continue;
      const shadows = shadowsAt(s, now).filter((u) => dir.has(u) && !paged.has(u) && !shadowed.has(u) && !onCall.includes(u));
      for (const userId of shadows) {
        const methods = await ctx.db
          .select()
          .from(contactMethods)
          .where(and(eq(contactMethods.userId, userId), eq(contactMethods.enabled, true)));
        if (!methods.length) continue;
        const enabled = new Set(methods.map((m) => m.id));
        const rules = (await ctx.db.select().from(notificationRules).where(eq(notificationRules.userId, userId))).filter((r) => enabled.has(r.contactMethodId));
        const plan = rules.length ? rules.map((r) => ({ id: r.contactMethodId, delay: r.delayMinutes })) : methods.map((m) => ({ id: m.id, delay: 0 }));
        await ctx.db.insert(notifications).values(
          plan.map((p) => ({
            kind: 'alert',
            alertId: a.id,
            userId,
            contactMethodId: p.id,
            payload: { shadow: true, scheduleId: s.id },
            scheduledAt: new Date(now.getTime() + Math.max(0, p.delay) * 60_000),
          })),
        );
        shadowed.add(userId);
        copies += 1;
        await addAlertLog(ctx.db, a.id, 'notified', `Shadow copy to ${nameOf(dir, userId)} (shadowing ${s.name})`, null, { shadow: true, scheduleId: s.id, userId });
      }
    }
  }
  if (copies) ctx.wake.dispatcher();
  return copies;
}
