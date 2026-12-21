import { and, asc, eq, gt, inArray, lt, or } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { auditLog, escalationPolicies, escalationSteps, scheduleOverrides, schedules, services, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeSchedule, isShadowLayer, type ComputedSchedule } from '../engine/oncall';

export type ScheduleRow = typeof schedules.$inferSelect;
export type OverrideRow = typeof scheduleOverrides.$inferSelect;
export interface UserInfo {
  id: string;
  name: string;
  email: string;
  role: string;
  timezone: string;
}

export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export async function userDirectory(ctx: Ctx): Promise<Map<string, UserInfo>> {
  const list = await ctx.db.select({ id: users.id, name: users.name, email: users.email, role: users.role, timezone: users.timezone }).from(users);
  return new Map(list.map((u) => [u.id, u]));
}

export const nameOf = (dir: Map<string, UserInfo>, id: string | null | undefined) => (id ? (dir.get(id)?.name ?? 'Unknown user') : null);
export const person = (dir: Map<string, UserInfo>, id: string) => ({ id, name: dir.get(id)?.name ?? 'Unknown user' });

export async function loadSchedules(ctx: Ctx, ids?: string[]): Promise<ScheduleRow[]> {
  if (ids && !ids.length) return [];
  return ids
    ? ctx.db.select().from(schedules).where(inArray(schedules.id, ids)).orderBy(asc(schedules.name))
    : ctx.db.select().from(schedules).orderBy(asc(schedules.name));
}

/** Overrides of the given schedules that overlap [from, to). */
export async function overridesFor(ctx: Ctx, scheduleIds: string[], from: Date, to: Date): Promise<OverrideRow[]> {
  if (!scheduleIds.length) return [];
  return ctx.db
    .select()
    .from(scheduleOverrides)
    .where(and(inArray(scheduleOverrides.scheduleId, scheduleIds), gt(scheduleOverrides.endAt, from), lt(scheduleOverrides.startAt, to)))
    .orderBy(asc(scheduleOverrides.startAt));
}

/** Computes several schedules over one range with a single override query. */
export async function computeMany(ctx: Ctx, list: ScheduleRow[], from: Date, to: Date): Promise<Map<string, ComputedSchedule>> {
  const overrides = await overridesFor(
    ctx,
    list.map((s) => s.id),
    from,
    to,
  );
  return new Map(
    list.map((s) => [
      s.id,
      computeSchedule(
        s,
        overrides.filter((o) => o.scheduleId === s.id),
        from,
        to,
      ),
    ]),
  );
}

/** Everyone in a non-shadow (or, with `shadow`, a shadow) rotation layer. */
export function participantsOf(s: Pick<ScheduleRow, 'layers'>, opts: { shadow?: boolean } = {}): string[] {
  return [...new Set(s.layers.filter((l) => isShadowLayer(l) === Boolean(opts.shadow)).flatMap((l) => l.participants))];
}

export const hasRotation = (s: Pick<ScheduleRow, 'layers'>) => s.layers.some((l) => !isShadowLayer(l) && l.participants.length > 0);

/** Who hears about a schedule's problems: its owners, or every admin when it has none. */
export async function ownersOf(ctx: Ctx, s: Pick<ScheduleRow, 'ownerIds'>): Promise<string[]> {
  if (s.ownerIds?.length) return s.ownerIds;
  const admins = await ctx.db
    .select({ id: users.id })
    .from(users)
    .where(or(eq(users.role, 'owner'), eq(users.role, 'admin')));
  return admins.map((a) => a.id);
}

export async function auditAs(ctx: Ctx, userId: string | null, action: string, entityType: string, entityId: string, meta?: Record<string, unknown>) {
  await ctx.db.insert(auditLog).values({ userId, action, entityType, entityId, meta: meta ?? null });
}

export interface PolicyLink {
  policyId: string;
  policyName: string;
  repeat: number;
  steps: Array<{ position: number; delayMinutes: number; targets: Array<{ type: string; id: string }> }>;
  serviceIds: string[];
}

/** How schedules are wired into paging: escalation policies whose steps target them, and their services. */
export async function escalationLinks(ctx: Ctx): Promise<{
  policies: Map<string, PolicyLink>;
  bySchedule: Map<string, PolicyLink[]>;
  servicesBySchedule: Map<string, Set<string>>;
  serviceNames: Map<string, string>;
}> {
  const [policyRows, stepRows, serviceRows] = await Promise.all([
    ctx.db.select().from(escalationPolicies),
    ctx.db.select().from(escalationSteps).orderBy(asc(escalationSteps.position)),
    ctx.db.select({ id: services.id, name: services.name, policyId: services.escalationPolicyId }).from(services),
  ]);
  const policies = new Map<string, PolicyLink>(
    policyRows.map((p) => [p.id, { policyId: p.id, policyName: p.name, repeat: p.repeat, steps: [], serviceIds: [] }]),
  );
  for (const st of stepRows) policies.get(st.policyId)?.steps.push({ position: st.position, delayMinutes: st.delayMinutes, targets: st.targets });
  for (const sv of serviceRows) if (sv.policyId) policies.get(sv.policyId)?.serviceIds.push(sv.id);
  const bySchedule = new Map<string, PolicyLink[]>();
  const servicesBySchedule = new Map<string, Set<string>>();
  for (const p of policies.values()) {
    const scheduleIds = new Set(p.steps.flatMap((st) => st.targets.filter((t) => t.type === 'schedule').map((t) => t.id)));
    for (const id of scheduleIds) {
      bySchedule.set(id, [...(bySchedule.get(id) ?? []), p]);
      const set = servicesBySchedule.get(id) ?? new Set<string>();
      for (const sv of p.serviceIds) set.add(sv);
      servicesBySchedule.set(id, set);
    }
  }
  return { policies, bySchedule, servicesBySchedule, serviceNames: new Map(serviceRows.map((s) => [s.id, s.name])) };
}

export const iso = (d: Date | number | null | undefined) => (d === null || d === undefined ? null : new Date(d).toISOString());

/** Overlap in ms of [a1, a2) and [b1, b2). */
export const overlapMs = (a1: number, a2: number, b1: number, b2: number) => Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));

/** "Tue 10 Dec 09:00 → Wed 11 Dec 09:00 (Europe/London)" */
export function formatRange(start: Date | number, end: Date | number, tz: string): string {
  const s = DateTime.fromMillis(+start, { zone: tz });
  const e = DateTime.fromMillis(+end, { zone: tz });
  const sameDay = s.hasSame(e, 'day');
  return `${s.toFormat('ccc d LLL HH:mm')} → ${sameDay ? e.toFormat('HH:mm') : e.toFormat('ccc d LLL HH:mm')} (${tz})`;
}
