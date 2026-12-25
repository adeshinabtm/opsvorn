import { and, asc, desc, eq, gt, lt, type SQL } from 'drizzle-orm';
import { hasRole, type AuthUser } from '../auth';
import { oncallTimeOff, scheduleOverrides } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, forbidden, notFound } from '../lib/util';
import { auditAs, computeMany, DAY, formatRange, HOUR, loadSchedules, nameOf, participantsOf, userDirectory, type UserInfo } from './common';
import { queueNotice } from './notice';
import { candidatesFor, createSwap } from './swaps';

// Time off: a person marks when they are away; Opsvorn finds every shift they would miss and proposes
// the least-loaded available teammate for each one. Applying either creates the overrides directly
// (admins) or sends cover requests that teammates accept.

export type TimeOffRow = typeof oncallTimeOff.$inferSelect;

export function serializeTimeOff(row: TimeOffRow, dir: Map<string, UserInfo>) {
  return {
    id: row.id,
    userId: row.userId,
    userName: nameOf(dir, row.userId),
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
    note: row.note,
    createdBy: nameOf(dir, row.createdBy),
    appliedAt: row.appliedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listTimeOff(ctx: Ctx, q: { userId?: string; from?: Date; to?: Date }) {
  const where: SQL[] = [];
  if (q.userId) where.push(eq(oncallTimeOff.userId, q.userId));
  if (q.from) where.push(gt(oncallTimeOff.endAt, q.from));
  if (q.to) where.push(lt(oncallTimeOff.startAt, q.to));
  const list = await ctx.db
    .select()
    .from(oncallTimeOff)
    .where(where.length ? and(...where) : undefined)
    .orderBy(asc(oncallTimeOff.startAt))
    .limit(500);
  const dir = await userDirectory(ctx);
  return list.map((r) => serializeTimeOff(r, dir));
}

export async function createTimeOff(ctx: Ctx, actor: AuthUser, input: { userId?: string; startAt: Date; endAt: Date; note?: string }) {
  const userId = input.userId ?? actor.id;
  if (userId !== actor.id && !hasRole(actor, 'admin')) throw forbidden('Only admins can add time off for someone else');
  if (input.endAt <= input.startAt) throw badRequest('Time off must end after it starts');
  if (input.endAt.getTime() - input.startAt.getTime() > 120 * DAY) throw badRequest('Time off can be at most 120 days; add several ranges for longer leave');
  const dir = await userDirectory(ctx);
  if (!dir.has(userId)) throw badRequest('Unknown user');
  const overlapping = await ctx.db
    .select({ id: oncallTimeOff.id })
    .from(oncallTimeOff)
    .where(and(eq(oncallTimeOff.userId, userId), lt(oncallTimeOff.startAt, input.endAt), gt(oncallTimeOff.endAt, input.startAt)));
  if (overlapping.length) throw conflict('That overlaps time off that is already recorded');
  const [row] = await ctx.db
    .insert(oncallTimeOff)
    .values({ userId, startAt: input.startAt, endAt: input.endAt, note: input.note ?? '', createdBy: actor.id })
    .returning();
  await auditAs(ctx, actor.id, 'create', 'oncall_time_off', row!.id, { userId });
  return row!;
}

export async function deleteTimeOff(ctx: Ctx, actor: AuthUser, id: string) {
  const [row] = await ctx.db.select().from(oncallTimeOff).where(eq(oncallTimeOff.id, id));
  if (!row) throw notFound('Time off');
  if (row.userId !== actor.id && !hasRole(actor, 'admin')) throw forbidden('Only admins can remove someone else’s time off');
  await ctx.db.delete(oncallTimeOff).where(eq(oncallTimeOff.id, id));
  await auditAs(ctx, actor.id, 'delete', 'oncall_time_off', id, { userId: row.userId });
}

export interface Proposal {
  scheduleId: string;
  scheduleName: string;
  timezone: string;
  start: string;
  end: string;
  hours: number;
  /** Already handed over (an override replaces the person for the whole piece). */
  covered: boolean;
  replacement: { id: string; name: string; loadHours: number } | null;
  alternatives: Array<{ id: string; name: string; loadHours: number; available: boolean }>;
}

/** Every shift the person would miss, each with the least-loaded available teammate proposed. */
export async function timeOffProposals(ctx: Ctx, id: string, now = new Date()) {
  const [row] = await ctx.db.select().from(oncallTimeOff).where(eq(oncallTimeOff.id, id));
  if (!row) throw notFound('Time off');
  const dir = await userDirectory(ctx);
  const list = (await loadSchedules(ctx)).filter((s) => participantsOf(s).includes(row.userId));
  const from = new Date(Math.max(row.startAt.getTime(), now.getTime()));
  const proposals: Proposal[] = [];
  if (from < row.endAt) {
    const computed = await computeMany(ctx, list, from, row.endAt);
    const extra = new Map<string, number>();
    for (const s of list) {
      const pieces = computed.get(s.id)!.final.filter((sh) => sh.userId === row.userId);
      for (const piece of pieces) {
        const cands = await candidatesFor(ctx, s, row.userId, piece.start, piece.end, now);
        const ranked = cands
          .map((c) => ({ ...c, loadHours: Math.round((c.loadHours + (extra.get(c.id) ?? 0)) * 10) / 10 }))
          .sort((a, b) => Number(b.available) - Number(a.available) || a.loadHours - b.loadHours || a.name.localeCompare(b.name));
        const pick = ranked.find((c) => c.available) ?? null;
        const hours = (piece.end.getTime() - piece.start.getTime()) / HOUR;
        if (pick) extra.set(pick.id, (extra.get(pick.id) ?? 0) + hours);
        proposals.push({
          scheduleId: s.id,
          scheduleName: s.name,
          timezone: s.timezone,
          start: piece.start.toISOString(),
          end: piece.end.toISOString(),
          hours: Math.round(hours * 10) / 10,
          covered: false,
          replacement: pick ? { id: pick.id, name: pick.name, loadHours: pick.loadHours } : null,
          alternatives: ranked.slice(0, 6).map((c) => ({ id: c.id, name: c.name, loadHours: c.loadHours, available: c.available })),
        });
      }
    }
  }
  proposals.sort((a, b) => a.start.localeCompare(b.start));
  return { timeOff: serializeTimeOff(row, dir), proposals };
}

export interface ApplyPick {
  scheduleId: string;
  start: string;
  end: string;
  userId: string;
}

/** Creates the overrides (admins) or cover requests for a time off. */
export async function applyTimeOff(ctx: Ctx, actor: AuthUser, id: string, input: { mode: 'overrides' | 'requests'; picks?: ApplyPick[] }, now = new Date()) {
  const [row] = await ctx.db.select().from(oncallTimeOff).where(eq(oncallTimeOff.id, id));
  if (!row) throw notFound('Time off');
  if (row.userId !== actor.id && !hasRole(actor, 'admin')) throw forbidden('Only the person away or an admin can arrange cover');
  if (input.mode === 'overrides' && !hasRole(actor, 'admin')) throw forbidden('Only admins can assign shifts directly; send cover requests instead');
  const { proposals } = await timeOffProposals(ctx, id, now);
  if (!proposals.length) throw badRequest('There are no shifts to cover during this time off');
  const picks = input.picks?.length
    ? input.picks
    : proposals.filter((p) => p.replacement).map((p) => ({ scheduleId: p.scheduleId, start: p.start, end: p.end, userId: p.replacement!.id }));
  if (input.mode === 'overrides' && !picks.length) throw badRequest('Nobody is available to cover these shifts');
  for (const p of picks) {
    const match = proposals.find((x) => x.scheduleId === p.scheduleId && x.start === p.start && x.end === p.end);
    if (!match) throw badRequest('A chosen shift is no longer part of this time off; reload the proposals');
  }
  const dir = await userDirectory(ctx);
  const schedulesById = new Map((await loadSchedules(ctx)).map((s) => [s.id, s]));
  const created: Array<{ kind: 'override' | 'request'; id: string; scheduleId: string; userId: string | null }> = [];
  if (input.mode === 'overrides') {
    const values = picks.map((p) => ({
      scheduleId: p.scheduleId,
      type: 'replace',
      userId: p.userId,
      replacesUserId: row.userId,
      startAt: new Date(p.start),
      endAt: new Date(p.end),
      note: `Time off${row.note ? `: ${row.note}` : ''}`.slice(0, 500),
      source: 'time_off',
      createdBy: actor.id,
    }));
    const inserted = await ctx.db.insert(scheduleOverrides).values(values).returning({ id: scheduleOverrides.id, scheduleId: scheduleOverrides.scheduleId, userId: scheduleOverrides.userId });
    for (const o of inserted) created.push({ kind: 'override', id: o.id, scheduleId: o.scheduleId, userId: o.userId });
    const byUser = new Map<string, ApplyPick[]>();
    for (const p of picks) byUser.set(p.userId, [...(byUser.get(p.userId) ?? []), p]);
    for (const [userId, mine] of byUser) {
      queueNotice(ctx, {
        userIds: [userId],
        notice: {
          title: `You are covering for ${nameOf(dir, row.userId)}`,
          text: `${nameOf(dir, actor.id)} assigned you ${mine.length === 1 ? 'a shift' : `${mine.length} shifts`} while ${nameOf(dir, row.userId)} is away.`,
          url: '/on-call',
          fields: mine.slice(0, 6).map((p) => {
            const s = schedulesById.get(p.scheduleId);
            return { name: s?.name ?? 'Schedule', value: formatRange(new Date(p.start), new Date(p.end), s?.timezone ?? 'UTC') };
          }),
        },
      });
    }
  } else {
    const targets = input.picks?.length
      ? input.picks.map((p) => ({ ...p, candidateIds: [p.userId] }))
      : proposals.map((p) => ({ scheduleId: p.scheduleId, start: p.start, end: p.end, candidateIds: p.alternatives.filter((a) => a.available).map((a) => a.id) }));
    for (const t of targets) {
      if (!t.candidateIds.length) continue;
      const swap = await createSwap(
        ctx,
        actor,
        {
          scheduleId: t.scheduleId,
          kind: 'cover',
          startAt: new Date(t.start),
          endAt: new Date(t.end),
          candidateIds: t.candidateIds,
          note: `Time off${row.note ? `: ${row.note}` : ''}`,
          requesterId: row.userId,
        },
        now,
      ).catch((err: unknown) => {
        if ((err as { statusCode?: number }).statusCode === 409) return null;
        throw err;
      });
      if (swap) created.push({ kind: 'request', id: swap.id, scheduleId: swap.scheduleId, userId: null });
    }
    if (!created.length) throw badRequest('Nobody is available to ask; add overrides instead');
  }
  const [updated] = await ctx.db.update(oncallTimeOff).set({ appliedAt: now }).where(eq(oncallTimeOff.id, id)).returning();
  await auditAs(ctx, actor.id, 'apply', 'oncall_time_off', id, { mode: input.mode, created: created.length });
  return { timeOff: serializeTimeOff(updated!, dir), created };
}

export const timeOffOrder = desc(oncallTimeOff.startAt);
