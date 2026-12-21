import { and, desc, eq, gt, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import { hasRole, type AuthUser } from '../auth';
import { oncallSwaps, oncallTimeOff, scheduleOverrides } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeSchedule } from '../engine/oncall';
import { badRequest, conflict, forbidden, notFound } from '../lib/util';
import {
  auditAs,
  DAY,
  formatRange,
  HOUR,
  iso,
  loadSchedules,
  nameOf,
  overlapMs,
  overridesFor,
  participantsOf,
  userDirectory,
  type ScheduleRow,
  type UserInfo,
} from './common';
import { queueNotice } from './notice';

// Cover and swap requests. A request names the people who may answer (candidates); the first one
// to accept wins: the status flip is a compare-and-set inside a transaction that also creates the
// overrides, so two people accepting at once can never both create overrides.

export type SwapRow = typeof oncallSwaps.$inferSelect;
export type SwapKind = 'cover' | 'swap' | 'offer';

export interface SwapInput {
  scheduleId: string;
  kind: SwapKind;
  startAt: Date;
  endAt: Date;
  counterStartAt?: Date | null;
  counterEndAt?: Date | null;
  targetUserId?: string | null;
  candidateIds?: string[];
  note?: string;
  expiresAt?: Date | null;
  /** Admins may file a request on someone's behalf. */
  requesterId?: string;
}

export interface Candidate {
  id: string;
  name: string;
  /** Final on-call hours in the 30 days before and after the range. */
  loadHours: number;
  onTimeOff: boolean;
  /** Already on call for this schedule during part of the range. */
  busy: boolean;
  available: boolean;
}

const MAX_AHEAD = 120 * DAY;

/** Milliseconds `userId` is finally on call for a schedule within [from, to). */
async function onCallMs(ctx: Ctx, s: ScheduleRow, userId: string, from: Date, to: Date): Promise<number> {
  const { final } = computeSchedule(s, await overridesFor(ctx, [s.id], from, to), from, to);
  return final.filter((sh) => sh.userId === userId).reduce((sum, sh) => sum + (sh.end.getTime() - sh.start.getTime()), 0);
}

export async function timeOffOverlapping(ctx: Ctx, userIds: string[], from: Date, to: Date) {
  if (!userIds.length) return [];
  return ctx.db
    .select()
    .from(oncallTimeOff)
    .where(and(inArray(oncallTimeOff.userId, userIds), gt(oncallTimeOff.endAt, from), lt(oncallTimeOff.startAt, to)));
}

/** People in the rotation who could take [from, to), least loaded and available first. */
export async function candidatesFor(ctx: Ctx, s: ScheduleRow, excludeUserId: string, from: Date, to: Date, now = new Date()): Promise<Candidate[]> {
  const dir = await userDirectory(ctx);
  const ids = participantsOf(s).filter((id) => id !== excludeUserId && dir.has(id));
  if (!ids.length) return [];
  const windowFrom = new Date(Math.min(from.getTime(), now.getTime()) - 30 * DAY);
  const windowTo = new Date(Math.max(to.getTime(), now.getTime()) + 30 * DAY);
  const { final } = computeSchedule(s, await overridesFor(ctx, [s.id], windowFrom, windowTo), windowFrom, windowTo);
  const off = await timeOffOverlapping(ctx, ids, from, to);
  const out = ids.map((id) => {
    const mine = final.filter((sh) => sh.userId === id);
    const loadHours = Math.round((mine.reduce((sum, sh) => sum + (sh.end.getTime() - sh.start.getTime()), 0) / HOUR) * 10) / 10;
    const busy = mine.some((sh) => overlapMs(sh.start.getTime(), sh.end.getTime(), from.getTime(), to.getTime()) > 0);
    const onTimeOff = off.some((t) => t.userId === id);
    return { id, name: dir.get(id)!.name, loadHours, busy, onTimeOff, available: !busy && !onTimeOff };
  });
  return out.sort((a, b) => Number(b.available) - Number(a.available) || a.loadHours - b.loadHours || a.name.localeCompare(b.name));
}

export function serializeSwap(row: SwapRow, dir: Map<string, UserInfo>, schedule?: Pick<ScheduleRow, 'name' | 'timezone'>) {
  return {
    ...row,
    scheduleName: schedule?.name ?? null,
    timezone: schedule?.timezone ?? 'UTC',
    requesterName: nameOf(dir, row.requesterId),
    targetName: nameOf(dir, row.targetUserId),
    acceptedByName: nameOf(dir, row.acceptedBy),
    candidates: row.candidateIds.map((id) => ({ id, name: dir.get(id)?.name ?? 'Unknown user', declined: row.declinedBy.includes(id) })),
  };
}

export type SwapView = ReturnType<typeof serializeSwap>;

const KIND_TITLE: Record<SwapKind, (requester: string, schedule: string) => string> = {
  cover: (r, s) => `${r} asks you to cover a shift on ${s}`,
  swap: (r, s) => `${r} proposes a shift swap on ${s}`,
  offer: (r, s) => `${r} offers to take your shift on ${s}`,
};

export async function createSwap(ctx: Ctx, actor: AuthUser, input: SwapInput, now = new Date()): Promise<SwapRow> {
  const [s] = await loadSchedules(ctx, [input.scheduleId]);
  if (!s) throw notFound('Schedule');
  const requesterId = input.requesterId && input.requesterId !== actor.id ? input.requesterId : actor.id;
  if (requesterId !== actor.id && !hasRole(actor, 'admin')) throw forbidden('Only admins can request cover for someone else');
  const dir = await userDirectory(ctx);
  if (!dir.has(requesterId)) throw badRequest('Unknown requester');
  const { startAt, endAt } = input;
  if (endAt <= startAt) throw badRequest('The range must end after it starts');
  if (endAt <= now) throw badRequest('That range is already over');
  if (startAt.getTime() - now.getTime() > MAX_AHEAD) throw badRequest('Requests can be made up to 120 days ahead');
  const target = input.targetUserId ?? null;
  if (target && !dir.has(target)) throw badRequest('Unknown user');
  if (target === requesterId) throw badRequest('You cannot ask yourself');

  let counterStartAt: Date | null = null;
  let counterEndAt: Date | null = null;
  if (input.kind === 'cover') {
    if ((await onCallMs(ctx, s, requesterId, startAt, endAt)) === 0) throw badRequest(`${nameOf(dir, requesterId)} is not on call during that range`);
  } else if (input.kind === 'offer') {
    if (!target) throw badRequest('Choose whose shift you want to take');
    if ((await onCallMs(ctx, s, target, startAt, endAt)) === 0) throw badRequest(`${nameOf(dir, target)} is not on call during that range`);
  } else {
    if (!target) throw badRequest('Choose who to swap with');
    counterStartAt = input.counterStartAt ?? null;
    counterEndAt = input.counterEndAt ?? null;
    if (!counterStartAt || !counterEndAt || counterEndAt <= counterStartAt) throw badRequest('A swap needs the other person’s shift range');
    if (overlapMs(startAt.getTime(), endAt.getTime(), counterStartAt.getTime(), counterEndAt.getTime()) > 0) throw badRequest('The two shifts of a swap cannot overlap');
    if ((await onCallMs(ctx, s, requesterId, startAt, endAt)) === 0) throw badRequest(`${nameOf(dir, requesterId)} is not on call during the first range`);
    if ((await onCallMs(ctx, s, target, counterStartAt, counterEndAt)) === 0) throw badRequest(`${nameOf(dir, target)} is not on call during the second range`);
  }

  let candidateIds: string[];
  if (target) candidateIds = [target];
  else if (input.candidateIds?.length) {
    candidateIds = [...new Set(input.candidateIds)].filter((id) => id !== requesterId);
    if (candidateIds.some((id) => !dir.has(id))) throw badRequest('Unknown candidate');
  } else {
    candidateIds = (await candidatesFor(ctx, s, requesterId, startAt, endAt, now)).filter((c) => c.available).map((c) => c.id);
  }
  if (!candidateIds.length) throw badRequest('Nobody in the rotation is available for that range; ask a schedule owner for an override');

  const open = await ctx.db
    .select({ id: oncallSwaps.id })
    .from(oncallSwaps)
    .where(
      and(
        eq(oncallSwaps.scheduleId, s.id),
        eq(oncallSwaps.requesterId, requesterId),
        eq(oncallSwaps.status, 'requested'),
        lt(oncallSwaps.startAt, endAt),
        gt(oncallSwaps.endAt, startAt),
      ),
    );
  if (open.length) throw conflict('There is already an open request for that time');

  const firstStart = Math.min(startAt.getTime(), counterStartAt?.getTime() ?? Infinity);
  const latest = firstStart > now.getTime() ? firstStart : endAt.getTime();
  const expiresAt = input.expiresAt ?? new Date(Math.min(now.getTime() + 72 * HOUR, latest));
  if (expiresAt <= now) throw badRequest('The request would expire immediately');

  const [row] = await ctx.db
    .insert(oncallSwaps)
    .values({
      scheduleId: s.id,
      kind: input.kind,
      requesterId,
      startAt,
      endAt,
      counterStartAt,
      counterEndAt,
      targetUserId: target,
      candidateIds,
      note: input.note ?? '',
      expiresAt,
    })
    .returning();
  await auditAs(ctx, actor.id, 'request', 'oncall_swap', row!.id, { scheduleId: s.id, kind: input.kind, candidates: candidateIds.length });
  const requester = nameOf(dir, requesterId)!;
  const fields = [
    { name: input.kind === 'swap' ? `${requester}'s shift (you take)` : 'Shift', value: formatRange(startAt, endAt, s.timezone) },
    ...(counterStartAt && counterEndAt ? [{ name: 'Your shift (they take)', value: formatRange(counterStartAt, counterEndAt, s.timezone) }] : []),
    ...(input.note ? [{ name: 'Note', value: input.note }] : []),
    { name: 'Answer by', value: formatRange(expiresAt, expiresAt, s.timezone).split(' → ')[0]! },
  ];
  queueNotice(ctx, {
    userIds: candidateIds,
    notice: {
      title: KIND_TITLE[input.kind](requester, s.name),
      text: 'Open Opsvorn to accept or decline. The first person to accept gets the shift.',
      url: `/on-call/swaps?request=${row!.id}`,
      fields,
      dedupKey: `oncall:swap:${row!.id}`,
    },
  });
  return row!;
}

/** The overrides an accepted request turns into. */
function overridesFor_(row: SwapRow, acceptor: string) {
  const base = { scheduleId: row.scheduleId, type: 'replace', swapId: row.id, createdBy: acceptor, note: row.note.slice(0, 500) };
  if (row.kind === 'cover') {
    return [{ ...base, userId: acceptor, replacesUserId: row.requesterId, startAt: row.startAt, endAt: row.endAt, source: 'cover' }];
  }
  if (row.kind === 'offer') {
    return [{ ...base, userId: row.requesterId, replacesUserId: acceptor, startAt: row.startAt, endAt: row.endAt, source: 'cover' }];
  }
  return [
    { ...base, userId: acceptor, replacesUserId: row.requesterId, startAt: row.startAt, endAt: row.endAt, source: 'swap' },
    { ...base, userId: row.requesterId, replacesUserId: acceptor, startAt: row.counterStartAt!, endAt: row.counterEndAt!, source: 'swap' },
  ];
}

export async function acceptSwap(ctx: Ctx, actor: AuthUser, id: string, now = new Date()): Promise<SwapRow> {
  const [existing] = await ctx.db.select().from(oncallSwaps).where(eq(oncallSwaps.id, id));
  if (!existing) throw notFound('Request');
  if (!existing.candidateIds.includes(actor.id)) throw forbidden('This request was not sent to you');
  if (existing.declinedBy.includes(actor.id)) throw conflict('You already declined this request');
  const accepted = await ctx.db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(oncallSwaps)
      .set({ status: 'accepted', acceptedBy: actor.id, respondedAt: now, updatedAt: now })
      .where(and(eq(oncallSwaps.id, id), eq(oncallSwaps.status, 'requested'), gt(oncallSwaps.expiresAt, now)))
      .returning();
    if (!claimed) return null;
    const created = await tx.insert(scheduleOverrides).values(overridesFor_(claimed, actor.id)).returning({ id: scheduleOverrides.id });
    const [done] = await tx
      .update(oncallSwaps)
      .set({ overrideIds: created.map((o) => o.id) })
      .where(eq(oncallSwaps.id, id))
      .returning();
    return done!;
  });
  if (!accepted) throw conflict(existing.status === 'requested' ? 'This request has expired' : `This request was already ${existing.status}`);
  await auditAs(ctx, actor.id, 'accept', 'oncall_swap', id, { overrides: accepted.overrideIds });
  const [s] = await loadSchedules(ctx, [accepted.scheduleId]);
  const dir = await userDirectory(ctx);
  const who = nameOf(dir, actor.id)!;
  const requester = nameOf(dir, accepted.requesterId)!;
  const range = formatRange(accepted.startAt, accepted.endAt, s?.timezone ?? 'UTC');
  const summary =
    accepted.kind === 'cover'
      ? `${who} covers ${requester}: ${range}`
      : accepted.kind === 'offer'
        ? `${requester} takes ${who}'s shift: ${range}`
        : `${requester} and ${who} swapped shifts: ${range} ↔ ${formatRange(accepted.counterStartAt!, accepted.counterEndAt!, s?.timezone ?? 'UTC')}`;
  queueNotice(ctx, {
    userIds: [accepted.requesterId],
    channelIds: s?.channelIds ?? [],
    notice: {
      title: `Shift change on ${s?.name ?? 'a schedule'}`,
      text: summary,
      url: s ? `/schedules/${s.id}` : '/on-call',
      state: 'resolved',
      dedupKey: `oncall:swap:${id}`,
    },
  });
  return accepted;
}

export async function declineSwap(ctx: Ctx, actor: AuthUser, id: string, now = new Date()): Promise<SwapRow> {
  return ctx.mutex.run(`oncall-swap:${id}`, async () => {
    const [row] = await ctx.db.select().from(oncallSwaps).where(eq(oncallSwaps.id, id));
    if (!row) throw notFound('Request');
    if (!row.candidateIds.includes(actor.id)) throw forbidden('This request was not sent to you');
    if (row.status !== 'requested') throw conflict(`This request was already ${row.status}`);
    const declinedBy = [...new Set([...row.declinedBy, actor.id])];
    const everyone = row.candidateIds.every((c) => declinedBy.includes(c));
    const [updated] = await ctx.db
      .update(oncallSwaps)
      .set({ declinedBy, updatedAt: now, ...(everyone ? { status: 'declined', respondedAt: now } : {}) })
      .where(and(eq(oncallSwaps.id, id), eq(oncallSwaps.status, 'requested')))
      .returning();
    if (!updated) throw conflict('This request was already answered');
    await auditAs(ctx, actor.id, 'decline', 'oncall_swap', id, { final: everyone });
    if (everyone) {
      const [s] = await loadSchedules(ctx, [row.scheduleId]);
      const dir = await userDirectory(ctx);
      queueNotice(ctx, {
        userIds: [row.requesterId],
        notice: {
          title: `Nobody could take your request on ${s?.name ?? 'a schedule'}`,
          text: `${row.candidateIds.length === 1 ? `${nameOf(dir, row.candidateIds[0])} declined.` : 'Everyone asked declined.'} You are still on call for ${formatRange(row.startAt, row.endAt, s?.timezone ?? 'UTC')}.`,
          url: `/on-call/swaps?request=${id}`,
          state: 'down',
          severity: 'warning',
        },
      });
    }
    return updated;
  });
}

export async function cancelSwap(ctx: Ctx, actor: AuthUser, id: string, now = new Date()): Promise<SwapRow> {
  const [row] = await ctx.db.select().from(oncallSwaps).where(eq(oncallSwaps.id, id));
  if (!row) throw notFound('Request');
  if (row.requesterId !== actor.id && !hasRole(actor, 'admin')) throw forbidden('Only the requester or an admin can cancel a request');
  const [updated] = await ctx.db
    .update(oncallSwaps)
    .set({ status: 'cancelled', respondedAt: now, updatedAt: now })
    .where(and(eq(oncallSwaps.id, id), eq(oncallSwaps.status, 'requested')))
    .returning();
  if (!updated) throw conflict(`This request was already ${row.status}`);
  await auditAs(ctx, actor.id, 'cancel', 'oncall_swap', id);
  return updated;
}

/** Expires unanswered requests; the requester is told they are still on call. */
export async function expireSwaps(ctx: Ctx, now = new Date()): Promise<number> {
  const expired = await ctx.db
    .update(oncallSwaps)
    .set({ status: 'expired', updatedAt: now })
    .where(and(eq(oncallSwaps.status, 'requested'), lt(oncallSwaps.expiresAt, now)))
    .returning();
  if (!expired.length) return 0;
  const schedulesById = new Map((await loadSchedules(ctx, [...new Set(expired.map((e) => e.scheduleId))])).map((s) => [s.id, s]));
  for (const row of expired) {
    await auditAs(ctx, null, 'expire', 'oncall_swap', row.id);
    const s = schedulesById.get(row.scheduleId);
    queueNotice(ctx, {
      userIds: [row.requesterId],
      notice: {
        title: `Your ${row.kind} request on ${s?.name ?? 'a schedule'} expired`,
        text: `Nobody accepted in time. ${row.kind === 'offer' ? 'The shift stays as it was' : 'You are still on call'}: ${formatRange(row.startAt, row.endAt, s?.timezone ?? 'UTC')}.`,
        url: `/on-call/swaps?request=${row.id}`,
        state: 'down',
        severity: 'warning',
      },
    });
  }
  return expired.length;
}

export interface SwapQuery {
  /** Requests I made or was asked to answer. */
  userId?: string;
  scheduleId?: string;
  statuses?: string[];
  from?: Date;
  to?: Date;
  limit?: number;
}

export async function listSwaps(ctx: Ctx, q: SwapQuery): Promise<SwapView[]> {
  const where: SQL[] = [];
  if (q.userId) {
    where.push(or(eq(oncallSwaps.requesterId, q.userId), sql`${oncallSwaps.candidateIds} @> ${JSON.stringify([q.userId])}::jsonb`)!);
  }
  if (q.scheduleId) where.push(eq(oncallSwaps.scheduleId, q.scheduleId));
  if (q.statuses?.length) where.push(inArray(oncallSwaps.status, q.statuses));
  if (q.from) where.push(gt(oncallSwaps.endAt, q.from));
  if (q.to) where.push(lt(oncallSwaps.startAt, q.to));
  const list = await ctx.db
    .select()
    .from(oncallSwaps)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(oncallSwaps.createdAt))
    .limit(Math.min(q.limit ?? 100, 500));
  const dir = await userDirectory(ctx);
  const schedulesById = new Map((await loadSchedules(ctx, [...new Set(list.map((r) => r.scheduleId))])).map((s) => [s.id, s]));
  return list.map((r) => serializeSwap(r, dir, schedulesById.get(r.scheduleId)));
}

export const swapIso = iso;
