import crypto from 'node:crypto';
import { and, asc, eq, gt, gte, inArray, lt, lte } from 'drizzle-orm';
import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { channels, escalationSteps, oncallSwaps, oncallTimeOff, scheduleOverrides, schedules, users } from '../db/schema';
import { computeSchedule, onCallAt, shadowsAt, type EngineLayer } from '../engine/oncall';
import { signToken, verifyToken } from '../lib/crypto';
import { badRequest, forbidden, notFound } from '../lib/util';
import { userDirectory } from '../oncall/common';
import { computeGaps } from '../oncall/coverage';
import { holidaysBetween } from '../oncall/holidays';
import { clearSlackSync } from '../oncall/slack';
import { serializeSwap } from '../oncall/swaps';
import { audit, parse, pid, zId, type Routes } from './helpers';

const HM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const zIso = z.iso.datetime({ offset: true });

export const layerSchema = z.object({
  id: z.string().max(64).optional(),
  name: z.string().trim().min(1).max(100),
  rotationType: z.enum(['hourly', 'daily', 'weekly']),
  shiftLength: z.number().int().min(1).max(365),
  startAt: zIso,
  activeFrom: zIso.optional(),
  activeUntil: zIso.optional(),
  participants: z.array(zId).max(100),
  restrictions: z
    .array(z.object({ daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7), startTime: z.string().regex(HM), endTime: z.string().regex(HM) }))
    .max(20)
    .optional(),
  /** Shadow (trainee) layers get copies of pages but are never escalation targets. */
  shadow: z.boolean().optional(),
}).refine((l) => !l.activeFrom || Date.parse(l.activeFrom) >= Date.parse(l.startAt), 'Coverage cannot start before the first handoff')
  .refine((l) => !l.activeUntil || Date.parse(l.activeUntil) > Date.parse(l.activeFrom ?? l.startAt), 'The rotation must end after coverage starts');

export const scheduleSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  timezone: z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone'),
  layers: z.array(layerSchema).max(20).optional(),
  ownerIds: z.array(zId).max(20).optional(),
  team: z.string().trim().max(100).nullish(),
  channelIds: z.array(zId).max(20).optional(),
  handoffReports: z.boolean().optional(),
  coverageAlerts: z.boolean().optional(),
  holidayCalendar: z
    .string()
    .trim()
    .max(60)
    .regex(/^[\w .&'-]*$/, 'Invalid holiday calendar')
    .nullish(),
  slackUserGroupId: z
    .string()
    .trim()
    .regex(/^(S[A-Z0-9]{4,20})?$/, 'Slack user group ids look like S0123ABCD')
    .nullish(),
});

export const overrideSchema = z
  .object({
    type: z.enum(['replace', 'add', 'remove']),
    userId: zId,
    replacesUserId: zId.nullable().optional(),
    startAt: zIso,
    endAt: zIso,
    note: z.string().max(500).optional(),
    /** How it was made in the UI: the form or dragging on the timeline. */
    source: z.enum(['manual', 'drag']).optional(),
  })
  .refine((o) => new Date(o.endAt) > new Date(o.startAt), 'endAt must be after startAt')
  .refine((o) => o.type === 'replace' || !o.replacesUserId, 'replacesUserId only applies to replace overrides');

const MAX_RANGE_MS = 90 * 86_400_000;
const ICAL_DAYS = 60;

interface IcalToken {
  a: 'ical';
  s: string;
  u: string | null;
  exp: number;
}

const icalDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icalText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

export const scheduleRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const load = async (id: string) => {
    const [s] = await ctx.db.select().from(schedules).where(eq(schedules.id, id));
    if (!s) throw notFound('Schedule');
    return s;
  };
  const userNames = async () => new Map((await ctx.db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
  const overridesIn = (scheduleId: string, from: Date, to: Date) =>
    ctx.db
      .select()
      .from(scheduleOverrides)
      .where(and(eq(scheduleOverrides.scheduleId, scheduleId), gt(scheduleOverrides.endAt, from), lte(scheduleOverrides.startAt, to)));

  const normalizeLayers = async (layers: z.infer<typeof layerSchema>[]): Promise<EngineLayer[]> => {
    const ids = [...new Set(layers.flatMap((l) => l.participants))];
    if (ids.length) {
      const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
      if (found.length !== ids.length) throw badRequest('One or more rotation participants do not exist');
    }
    return layers.map(({ shadow, ...l }) => ({ ...l, id: l.id || crypto.randomUUID(), startAt: new Date(l.startAt).toISOString(), ...(shadow ? { shadow: true } : {}) }));
  };

  /** The on-call settings of a create/update body, with owners and channels checked. */
  const oncallSettings = async (body: Partial<z.infer<typeof scheduleSchema>>) => {
    const owners = body.ownerIds ? [...new Set(body.ownerIds)] : undefined;
    if (owners?.length) {
      const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, owners));
      if (found.length !== owners.length) throw badRequest('One or more schedule owners do not exist');
    }
    const chans = body.channelIds ? [...new Set(body.channelIds)] : undefined;
    if (chans?.length) {
      const found = await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, chans));
      if (found.length !== chans.length) throw badRequest('One or more notification channels do not exist');
    }
    return {
      ...(owners ? { ownerIds: owners } : {}),
      ...(body.team !== undefined ? { team: body.team || null } : {}),
      ...(chans ? { channelIds: chans } : {}),
      ...(body.handoffReports !== undefined ? { handoffReports: body.handoffReports } : {}),
      ...(body.coverageAlerts !== undefined ? { coverageAlerts: body.coverageAlerts } : {}),
      ...(body.holidayCalendar !== undefined ? { holidayCalendar: body.holidayCalendar || null } : {}),
      ...(body.slackUserGroupId !== undefined ? { slackUserGroupId: body.slackUserGroupId || null } : {}),
    };
  };

  /** Current on-call users for every schedule, computed in one pass. */
  const onCallNow = async (list: Array<typeof schedules.$inferSelect>) => {
    const now = new Date();
    const ids = list.map((s) => s.id);
    const active = ids.length
      ? await ctx.db
          .select()
          .from(scheduleOverrides)
          .where(and(inArray(scheduleOverrides.scheduleId, ids), lte(scheduleOverrides.startAt, now), gt(scheduleOverrides.endAt, now)))
      : [];
    return new Map(list.map((s) => [s.id, onCallAt(s, active.filter((o) => o.scheduleId === s.id), now)]));
  };

  app.get('/schedules', viewer, async () => {
    const list = await ctx.db.select().from(schedules).orderBy(asc(schedules.name));
    const names = await userNames();
    const current = await onCallNow(list);
    const now = new Date();
    const gaps = await computeGaps(
      ctx,
      list.filter((s) => s.layers.some((l) => !(l as EngineLayer).shadow && l.participants.length)),
      now,
      7,
    );
    return list.map((s) => ({
      ...s,
      onCall: (current.get(s.id) ?? []).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      shadows: shadowsAt(s, now).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      gaps7d: (gaps.get(s.id) ?? []).length,
      owners: s.ownerIds.map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
    }));
  });

  app.get('/oncall', viewer, async () => {
    const list = await ctx.db.select().from(schedules).orderBy(asc(schedules.name));
    const names = await userNames();
    const current = await onCallNow(list);
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 86_400_000);
    const result = [];
    for (const s of list) {
      const { final } = computeSchedule(s, await overridesIn(s.id, now, horizon), now, horizon);
      const onCall = current.get(s.id) ?? [];
      const currentEnds = final.filter((sh) => onCall.includes(sh.userId) && sh.start <= now).map((sh) => sh.end.getTime());
      const next = final.find((sh) => sh.start > now);
      result.push({
        scheduleId: s.id,
        scheduleName: s.name,
        timezone: s.timezone,
        users: onCall.map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
        // Null when the shift runs past the two weeks looked at: its real end is not known here.
        until: currentEnds.length && Math.min(...currentEnds) < horizon.getTime() ? new Date(Math.min(...currentEnds)).toISOString() : null,
        next: next ? { userId: next.userId, name: names.get(next.userId) ?? 'Unknown user', start: next.start.toISOString() } : null,
      });
    }
    return result;
  });

  app.get('/schedules/:id', viewer, async (req) => {
    const s = await load(pid(req));
    const names = await userNames();
    const [current] = [...(await onCallNow([s])).values()];
    const now = new Date();
    const overrides = await ctx.db
      .select()
      .from(scheduleOverrides)
      .where(and(eq(scheduleOverrides.scheduleId, s.id), gte(scheduleOverrides.endAt, now)))
      .orderBy(asc(scheduleOverrides.startAt));
    return {
      ...s,
      onCall: (current ?? []).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      shadows: shadowsAt(s, now).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      owners: s.ownerIds.map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      overrides: overrides.map((o) => ({
        ...o,
        userName: o.userId ? (names.get(o.userId) ?? null) : null,
        replacesUserName: o.replacesUserId ? (names.get(o.replacesUserId) ?? null) : null,
        createdByName: o.createdBy ? (names.get(o.createdBy) ?? null) : null,
      })),
      participants: [...new Set(s.layers.flatMap((l) => l.participants))].map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
    };
  });

  app.post('/schedules', admin, async (req) => {
    const body = parse(scheduleSchema, req.body);
    const layers = await normalizeLayers(body.layers ?? []);
    const [s] = await ctx.db
      .insert(schedules)
      .values({ name: body.name, description: body.description ?? '', timezone: body.timezone, layers, ...(await oncallSettings(body)) })
      .returning();
    await audit(ctx, req, 'create', 'schedule', s!.id, { name: s!.name });
    return s;
  });

  app.patch('/schedules/:id', admin, async (req) => {
    const s = await load(pid(req));
    const body = parse(scheduleSchema.partial(), req.body);
    const [updated] = await ctx.db
      .update(schedules)
      .set({
        ...(body.name ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.timezone ? { timezone: body.timezone } : {}),
        ...(body.layers ? { layers: await normalizeLayers(body.layers) } : {}),
        ...(await oncallSettings(body)),
        updatedAt: new Date(),
      })
      .where(eq(schedules.id, s.id))
      .returning();
    // A new (or removed) Slack group starts from a clean slate on the next sync.
    if (body.slackUserGroupId !== undefined && (body.slackUserGroupId || null) !== s.slackUserGroupId) await clearSlackSync(ctx, s.id);
    await audit(ctx, req, 'update', 'schedule', s.id, { fields: Object.keys(body) });
    return updated;
  });

  app.delete('/schedules/:id', admin, async (req) => {
    const s = await load(pid(req));
    for (const step of await ctx.db.select().from(escalationSteps)) {
      if (!step.targets.some((t) => t.type === 'schedule' && t.id === s.id)) continue;
      await ctx.db
        .update(escalationSteps)
        .set({ targets: step.targets.filter((t) => !(t.type === 'schedule' && t.id === s.id)) })
        .where(eq(escalationSteps.id, step.id));
    }
    await ctx.db.delete(schedules).where(eq(schedules.id, s.id));
    await audit(ctx, req, 'delete', 'schedule', s.id, { name: s.name });
    return { ok: true };
  });

  app.get('/schedules/:id/shifts', viewer, async (req) => {
    const s = await load(pid(req));
    const q = req.query as { from?: string; to?: string };
    const from = q.from ? new Date(q.from) : new Date();
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 14 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('Invalid from/to range');
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) throw badRequest('Range is limited to 90 days');
    const names = await userNames();
    const overrides = await overridesIn(s.id, from, to);
    const computed = computeSchedule(s, overrides, from, to);
    const named = (sh: { userId: string; start: Date; end: Date }) => ({
      userId: sh.userId,
      name: names.get(sh.userId) ?? 'Unknown user',
      start: sh.start.toISOString(),
      end: sh.end.toISOString(),
    });
    const hasRotation = s.layers.some((l) => !(l as EngineLayer).shadow && l.participants.length);
    const swapRows = await ctx.db
      .select()
      .from(oncallSwaps)
      .where(and(eq(oncallSwaps.scheduleId, s.id), inArray(oncallSwaps.status, ['requested', 'accepted']), gt(oncallSwaps.endAt, from), lt(oncallSwaps.startAt, to)))
      .orderBy(asc(oncallSwaps.startAt))
      .limit(200);
    const people = [...new Set(s.layers.flatMap((l) => l.participants))];
    const away = people.length
      ? await ctx.db
          .select()
          .from(oncallTimeOff)
          .where(and(inArray(oncallTimeOff.userId, people), gt(oncallTimeOff.endAt, from), lt(oncallTimeOff.startAt, to)))
          .orderBy(asc(oncallTimeOff.startAt))
      : [];
    const day = (d: Date) => DateTime.fromJSDate(d, { zone: s.timezone }).toISODate()!;
    const holidays = await holidaysBetween(ctx.db, s.holidayCalendar, day(from), day(to));
    const dir = await userDirectory(ctx);
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: s.timezone,
      layers: computed.layers.map((l) => ({ layerId: l.layerId, name: l.name, shadow: l.shadow, shifts: l.shifts.map(named) })),
      final: computed.final.map(named),
      shadow: computed.shadow.map(named),
      gaps: hasRotation
        ? computed.gaps.filter((g) => g.end - g.start >= 60_000).map((g) => ({ start: new Date(g.start).toISOString(), end: new Date(g.end).toISOString() }))
        : [],
      overrides: overrides.map((o) => ({
        id: o.id,
        type: o.type,
        userId: o.userId,
        userName: o.userId ? (names.get(o.userId) ?? 'Unknown user') : null,
        replacesUserId: o.replacesUserId,
        replacesUserName: o.replacesUserId ? (names.get(o.replacesUserId) ?? 'Unknown user') : null,
        start: o.startAt.toISOString(),
        end: o.endAt.toISOString(),
        note: o.note,
        source: o.source,
        swapId: o.swapId,
      })),
      swaps: swapRows.map((w) => serializeSwap(w, dir, s)),
      holidays,
      timeOff: away.map((t) => ({
        id: t.id,
        userId: t.userId,
        name: names.get(t.userId) ?? 'Unknown user',
        start: t.startAt.toISOString(),
        end: t.endAt.toISOString(),
        note: t.note,
      })),
    };
  });

  app.post('/schedules/:id/overrides', responder, async (req) => {
    const s = await load(pid(req));
    const body = parse(overrideSchema, req.body);
    // Responders may only cover or hand off their own shifts; admins can arrange any override.
    if (!hasRole(req.user, 'admin') && body.userId !== req.user!.id && body.replacesUserId !== req.user!.id) {
      throw forbidden('Responders can only create overrides that involve themselves');
    }
    const ids = [body.userId, body.replacesUserId].filter((x): x is string => Boolean(x));
    const found = await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
    if (found.length !== new Set(ids).size) throw badRequest('Unknown user');
    const [o] = await ctx.db
      .insert(scheduleOverrides)
      .values({
        scheduleId: s.id,
        type: body.type,
        userId: body.userId,
        replacesUserId: body.replacesUserId ?? null,
        startAt: new Date(body.startAt),
        endAt: new Date(body.endAt),
        note: body.note ?? '',
        source: body.source ?? 'manual',
        createdBy: req.user!.id,
      })
      .returning();
    await audit(ctx, req, 'create', 'schedule_override', o!.id, { scheduleId: s.id, type: body.type, source: body.source ?? 'manual' });
    return o;
  });

  app.delete('/overrides/:id', responder, async (req) => {
    const id = pid(req);
    const [o] = await ctx.db.select().from(scheduleOverrides).where(eq(scheduleOverrides.id, id));
    if (!o) throw notFound('Override');
    if (!hasRole(req.user, 'admin') && o.userId !== req.user!.id && o.replacesUserId !== req.user!.id) {
      throw forbidden('Responders can only delete overrides that involve themselves');
    }
    await ctx.db.delete(scheduleOverrides).where(eq(scheduleOverrides.id, id));
    await audit(ctx, req, 'delete', 'schedule_override', id);
    return { ok: true };
  });

  app.post('/schedules/:id/ical-url', viewer, async (req) => {
    const s = await load(pid(req));
    const body = parse(z.object({ onlyMe: z.boolean().default(true) }), req.body);
    const token = signToken(
      { a: 'ical', s: s.id, u: body.onlyMe ? req.user!.id : null, exp: Math.floor(Date.now() / 1000) + 5 * 365 * 86400 },
      ctx.secret,
    );
    return { url: `${ctx.config.baseUrl}/api/v1/ical/${token}` };
  });

  app.get('/ical/:token', async (req, reply) => {
    const payload = verifyToken<IcalToken>((req.params as { token: string }).token, ctx.secret);
    if (!payload || payload.a !== 'ical') throw notFound('Calendar');
    const s = await load(payload.s);
    const names = await userNames();
    const from = new Date(Date.now() - 7 * 86_400_000);
    const to = new Date(Date.now() + ICAL_DAYS * 86_400_000);
    const { final } = computeSchedule(s, await overridesIn(s.id, from, to), from, to);
    const stamp = icalDate(new Date());
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Opsvorn//On-call//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icalText(`On-call: ${s.name}`)}`];
    for (const sh of final) {
      if (payload.u && sh.userId !== payload.u) continue;
      const who = names.get(sh.userId) ?? 'Unknown user';
      lines.push(
        'BEGIN:VEVENT',
        `UID:${s.id}-${sh.userId}-${sh.start.getTime()}@opsvorn`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${icalDate(sh.start)}`,
        `DTEND:${icalDate(sh.end)}`,
        `SUMMARY:${icalText(payload.u ? `On call: ${s.name}` : `${who} on call (${s.name})`)}`,
        `DESCRIPTION:${icalText(`${who} is on call for ${s.name}.`)}`,
        'END:VEVENT',
      );
    }
    lines.push('END:VCALENDAR');
    reply.type('text/calendar; charset=utf-8');
    return lines.join('\r\n') + '\r\n';
  });
};
