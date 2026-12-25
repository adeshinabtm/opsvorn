import { and, desc, eq, gte, inArray, or, sql, type SQL } from 'drizzle-orm';
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { hasRole, requireRole, type AuthUser } from '../auth';
import { alerts, contactMethods, notificationRules, oncallHandoffs, oncallHolidays } from '../db/schema';
import { loadSystemSettings } from '../engine/context';
import { onCallAt } from '../engine/oncall';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import { testMessage } from '../notify/build';
import { providers } from '../notify/providers';
import { burdenCsv, burdenReport } from '../oncall/burden';
import { DAY, loadSchedules, overridesFor, userDirectory } from '../oncall/common';
import { coverageView } from '../oncall/coverage';
import { buildHandoffReport, nextBoundary, saveDraftNotes, serializeHandoff, type HandoffReport } from '../oncall/handoffs';
import { BUILTIN_CALENDARS, holidaysBetween, listCalendars } from '../oncall/holidays';
import { myOnCall } from '../oncall/my';
import { vapidKeys, vapidSubject } from '../oncall/push';
import { getSlackSettings, saveSlackSettings, slackStatus, slackSync } from '../oncall/slack';
import { acceptSwap, cancelSwap, candidatesFor, createSwap, declineSwap, listSwaps, serializeSwap } from '../oncall/swaps';
import { previewTemplate, regionDefaults, TEMPLATES } from '../oncall/templates';
import { applyTimeOff, createTimeOff, deleteTimeOff, listTimeOff, timeOffProposals } from '../oncall/timeoff';
import { audit, clampInt, parse, pid, zId, type Routes } from './helpers';

const zIso = z.iso.datetime({ offset: true });
const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const zTz = z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone');
const csvIds = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
  .pipe(z.array(zId).max(200).optional());

const swapSchema = z
  .object({
    scheduleId: zId,
    kind: z.enum(['cover', 'swap', 'offer']),
    startAt: zIso,
    endAt: zIso,
    counterStartAt: zIso.nullish(),
    counterEndAt: zIso.nullish(),
    targetUserId: zId.nullish(),
    candidateIds: z.array(zId).max(50).optional(),
    note: z.string().max(1000).optional(),
    expiresAt: zIso.nullish(),
    requesterId: zId.optional(),
  })
  .refine((b) => new Date(b.endAt) > new Date(b.startAt), 'endAt must be after startAt');

const templateParams = z.object({
  timezone: zTz.default('UTC'),
  participants: z.array(zId).max(100).default([]),
  secondary: z.array(zId).max(100).optional(),
  regions: z
    .array(z.object({ name: z.string().trim().min(1).max(60), participants: z.array(zId).max(100) }))
    .max(3)
    .optional(),
  handoffTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  handoffDay: z.number().int().min(1).max(7).optional(),
  startAt: zIso.optional(),
});

/** Accepts only https push endpoints (plain http to loopback is allowed for local testing). */
function checkEndpoint(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest('Invalid push endpoint');
  }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw badRequest('Push endpoints must use https');
  return u.toString();
}

const describeDevice = (ua: string | undefined) => {
  const s = ua ?? '';
  const browser = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Browser';
  const os = /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'macOS' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '';
  return `Push: ${browser}${os ? ` on ${os}` : ''}`;
};

/** Routes under /api/v1 (session or API-key auth, like the other modules). */
export const oncallRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  // Contact methods' test route signs pushes without a ctx, so register this instance's keys up front.
  const vapid = vapidKeys(ctx.secret);
  const me = (req: { user?: AuthUser | null }) => req.user!;
  const loadSchedule = async (id: string) => {
    const [s] = await loadSchedules(ctx, [id]);
    if (!s) throw notFound('Schedule');
    return s;
  };

  // ------------------------------------------------------------ my on-call

  app.get('/oncall/me', viewer, async (req) => myOnCall(ctx, me(req)));

  // ------------------------------------------------------------ swaps and covers

  app.get('/oncall/swaps', viewer, async (req) => {
    const q = parse(
      z.object({
        scope: z.enum(['mine', 'all']).default('mine'),
        scheduleId: zId.optional(),
        status: z.string().max(200).optional(),
        limit: z.string().optional(),
      }),
      req.query,
    );
    return listSwaps(ctx, {
      userId: q.scope === 'mine' ? me(req).id : undefined,
      scheduleId: q.scheduleId,
      statuses: q.status ? q.status.split(',').filter(Boolean) : undefined,
      limit: clampInt(q.limit, 100, 1, 500),
    });
  });

  app.get('/oncall/swaps/candidates', viewer, async (req) => {
    const q = parse(z.object({ scheduleId: zId, startAt: zIso, endAt: zIso, exclude: zId.optional() }), req.query);
    const from = new Date(q.startAt);
    const to = new Date(q.endAt);
    if (to <= from) throw badRequest('endAt must be after startAt');
    const s = await loadSchedule(q.scheduleId);
    return candidatesFor(ctx, s, q.exclude ?? me(req).id, from, to);
  });

  const swapView = async (row: Awaited<ReturnType<typeof createSwap>>) => {
    const [s] = await loadSchedules(ctx, [row.scheduleId]);
    return serializeSwap(row, await userDirectory(ctx), s);
  };

  app.post('/oncall/swaps', responder, async (req) => {
    const b = parse(swapSchema, req.body);
    const row = await createSwap(ctx, me(req), {
      scheduleId: b.scheduleId,
      kind: b.kind,
      startAt: new Date(b.startAt),
      endAt: new Date(b.endAt),
      counterStartAt: b.counterStartAt ? new Date(b.counterStartAt) : null,
      counterEndAt: b.counterEndAt ? new Date(b.counterEndAt) : null,
      targetUserId: b.targetUserId ?? null,
      candidateIds: b.candidateIds,
      note: b.note,
      expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
      requesterId: b.requesterId,
    });
    return swapView(row);
  });

  app.post('/oncall/swaps/:id/accept', responder, async (req) => swapView(await acceptSwap(ctx, me(req), pid(req))));
  app.post('/oncall/swaps/:id/decline', responder, async (req) => swapView(await declineSwap(ctx, me(req), pid(req))));
  app.post('/oncall/swaps/:id/cancel', responder, async (req) => swapView(await cancelSwap(ctx, me(req), pid(req))));

  // ------------------------------------------------------------ handoffs

  app.get('/oncall/handoffs', viewer, async (req) => {
    const q = parse(z.object({ scope: z.enum(['mine', 'all']).default('mine'), scheduleId: zId.optional(), limit: z.string().optional() }), req.query);
    const where: SQL[] = [eq(oncallHandoffs.status, 'delivered')];
    if (q.scheduleId) where.push(eq(oncallHandoffs.scheduleId, q.scheduleId));
    const uid = me(req).id;
    if (q.scope === 'mine') {
      where.push(
        or(sql`${oncallHandoffs.incomingIds} @> ${JSON.stringify([uid])}::jsonb`, sql`${oncallHandoffs.outgoingIds} @> ${JSON.stringify([uid])}::jsonb`)!,
      );
    }
    const list = await ctx.db
      .select()
      .from(oncallHandoffs)
      .where(and(...where))
      .orderBy(desc(oncallHandoffs.boundaryAt))
      .limit(clampInt(q.limit, 50, 1, 200));
    const dir = await userDirectory(ctx);
    const byId = new Map((await loadSchedules(ctx, [...new Set(list.map((h) => h.scheduleId))])).map((s) => [s.id, s]));
    return list.map((h) => ({
      ...serializeHandoff(h, dir, byId.get(h.scheduleId)),
      direction: h.incomingIds.includes(uid) ? 'incoming' : h.outgoingIds.includes(uid) ? 'outgoing' : null,
    }));
  });

  /** The report of the shift that is running now, as it would be handed over at its end. */
  app.get('/oncall/handoffs/preview', viewer, async (req) => {
    const q = parse(z.object({ scheduleId: zId }), req.query);
    const s = await loadSchedule(q.scheduleId);
    const now = new Date();
    const b = await nextBoundary(ctx, s, now);
    if (!b) throw badRequest('This schedule has no upcoming shift change in the next two weeks');
    const [draft] = await ctx.db
      .select()
      .from(oncallHandoffs)
      .where(and(eq(oncallHandoffs.scheduleId, s.id), eq(oncallHandoffs.status, 'draft'), eq(oncallHandoffs.boundaryAt, new Date(b.at))));
    const dir = await userDirectory(ctx);
    const report = await buildHandoffReport(ctx, s, b, { dir, notes: draft?.notes ?? '', notesBy: draft?.notesBy ?? null, preview: true, now });
    return { boundaryAt: new Date(b.at).toISOString(), draftId: draft?.id ?? null, report };
  });

  app.put('/oncall/handoffs/draft', responder, async (req) => {
    const b = parse(z.object({ scheduleId: zId, notes: z.string().max(5000) }), req.body);
    const s = await loadSchedule(b.scheduleId);
    const user = me(req);
    if (!hasRole(user, 'admin') && !s.ownerIds.includes(user.id)) {
      const boundary = await nextBoundary(ctx, s);
      const active = await overridesFor(ctx, [s.id], new Date(), new Date(Date.now() + 1));
      if (!boundary?.outgoing.includes(user.id) && !onCallAt(s, active, new Date()).includes(user.id)) {
        throw forbidden('Only the person on call (or a schedule owner) can write the handoff notes');
      }
    }
    const row = await saveDraftNotes(ctx, s, user.id, b.notes);
    await audit(ctx, req, 'update', 'oncall_handoff', row.id, { scheduleId: s.id, draft: true });
    return serializeHandoff(row, await userDirectory(ctx), s);
  });

  app.get('/oncall/handoffs/:id', viewer, async (req) => {
    const [row] = await ctx.db.select().from(oncallHandoffs).where(eq(oncallHandoffs.id, pid(req)));
    if (!row) throw notFound('Handoff');
    const [s] = await loadSchedules(ctx, [row.scheduleId]);
    const dir = await userDirectory(ctx);
    const report = row.report as unknown as HandoffReport;
    // Statuses move on after delivery: show where each alert stands now next to how it was handed over.
    const ids = [...new Set([...(report.alerts ?? []).map((a) => a.id), ...(report.open ?? []).map((a) => a.id)])];
    const live = ids.length ? await ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(inArray(alerts.id, ids)) : [];
    const uid = me(req).id;
    return {
      ...serializeHandoff(row, dir, s),
      direction: row.incomingIds.includes(uid) ? 'incoming' : row.outgoingIds.includes(uid) ? 'outgoing' : null,
      report,
      liveStatus: Object.fromEntries(live.map((a) => [a.id, a.status])),
    };
  });

  app.post('/oncall/handoffs/:id/read', viewer, async (req) => {
    const [row] = await ctx.db.select().from(oncallHandoffs).where(eq(oncallHandoffs.id, pid(req)));
    if (!row) throw notFound('Handoff');
    const uid = me(req).id;
    if (row.status === 'delivered' && !row.readAt && row.incomingIds.includes(uid)) {
      await ctx.db.update(oncallHandoffs).set({ readAt: new Date(), readBy: uid }).where(eq(oncallHandoffs.id, row.id));
    }
    return { ok: true };
  });

  // ------------------------------------------------------------ reports

  app.get('/oncall/burden', viewer, async (req, reply) => {
    const q = parse(
      z.object({
        from: zIso.optional(),
        to: zIso.optional(),
        scheduleIds: csvIds,
        userIds: csvIds,
        tz: zTz.optional(),
        format: z.enum(['json', 'csv']).default('json'),
      }),
      req.query,
    );
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY);
    if (to <= from) throw badRequest('to must be after from');
    if (to.getTime() - from.getTime() > 366 * DAY) throw badRequest('Reports cover at most a year');
    const report = await burdenReport(ctx, { from, to, scheduleIds: q.scheduleIds, userIds: q.userIds, tz: q.tz });
    if (q.format === 'csv') {
      reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="opsvorn-on-call-burden-${from.toISOString().slice(0, 10)}-to-${to.toISOString().slice(0, 10)}.csv"`);
      return burdenCsv(report);
    }
    return report;
  });

  app.get('/oncall/coverage', viewer, async (req) => {
    const q = parse(z.object({ days: z.string().optional() }), req.query);
    return coverageView(ctx, new Date(), clampInt(q.days, 14, 1, 60));
  });

  // ------------------------------------------------------------ templates

  app.get('/oncall/templates', viewer, async () => ({ templates: TEMPLATES, regions: { 2: regionDefaults(2), 3: regionDefaults(3) } }));

  app.post('/oncall/templates/preview', viewer, async (req) => {
    const b = parse(z.object({ id: z.string().max(40), params: templateParams }), req.body);
    if (!TEMPLATES.some((t) => t.id === b.id)) throw badRequest(`Unknown template "${b.id}"`);
    try {
      return previewTemplate(b.id, b.params);
    } catch (err) {
      throw badRequest(errorMessage(err));
    }
  });

  // ------------------------------------------------------------ holidays

  app.get('/oncall/holidays/calendars', viewer, async () => listCalendars(ctx.db));

  app.get('/oncall/holidays', viewer, async (req) => {
    const q = parse(z.object({ calendar: z.string().min(1).max(60), from: zDate.optional(), to: zDate.optional() }), req.query);
    const year = new Date().getUTCFullYear();
    const from = q.from ?? `${year}-01-01`;
    const to = q.to ?? `${year}-12-31`;
    if (to < from) throw badRequest('to must not be before from');
    if (Number(to.slice(0, 4)) - Number(from.slice(0, 4)) > 3) throw badRequest('Ask for at most a few years at a time');
    const list = await holidaysBetween(ctx.db, q.calendar, from, to);
    const custom = await ctx.db
      .select({ id: oncallHolidays.id, date: oncallHolidays.date })
      .from(oncallHolidays)
      .where(and(eq(oncallHolidays.calendar, q.calendar), gte(oncallHolidays.date, from)));
    return list.map((h) => (h.custom ? { ...h, id: custom.find((c) => c.date === h.date)?.id ?? null } : { ...h, id: null }));
  });

  app.post('/oncall/holidays', admin, async (req) => {
    const b = parse(
      z.object({
        calendar: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .regex(/^[\w .&'-]+$/, 'Use letters, numbers, spaces and - _ . & \''),
        date: zDate,
        name: z.string().trim().min(1).max(120),
      }),
      req.body,
    );
    if (Number.isNaN(new Date(`${b.date}T00:00:00Z`).getTime())) throw badRequest('Invalid date');
    const [row] = await ctx.db
      .insert(oncallHolidays)
      .values(b)
      .onConflictDoUpdate({ target: [oncallHolidays.calendar, oncallHolidays.date], set: { name: b.name } })
      .returning();
    await audit(ctx, req, 'create', 'oncall_holiday', row!.id, { calendar: b.calendar, date: b.date });
    return { ...row, builtin: BUILTIN_CALENDARS.some((c) => c.id === b.calendar) };
  });

  app.delete('/oncall/holidays/:id', admin, async (req) => {
    const id = pid(req);
    const [row] = await ctx.db.delete(oncallHolidays).where(eq(oncallHolidays.id, id)).returning();
    if (!row) throw notFound('Holiday');
    await audit(ctx, req, 'delete', 'oncall_holiday', id, { calendar: row.calendar, date: row.date });
    return { ok: true };
  });

  // ------------------------------------------------------------ time off

  app.get('/oncall/time-off', viewer, async (req) => {
    const q = parse(z.object({ userId: zId.optional(), from: zIso.optional(), to: zIso.optional(), scope: z.enum(['mine', 'all']).default('all') }), req.query);
    return listTimeOff(ctx, {
      userId: q.scope === 'mine' ? me(req).id : q.userId,
      from: q.from ? new Date(q.from) : new Date(Date.now() - DAY),
      to: q.to ? new Date(q.to) : undefined,
    });
  });

  app.post('/oncall/time-off', responder, async (req) => {
    const b = parse(z.object({ userId: zId.optional(), startAt: zIso, endAt: zIso, note: z.string().max(500).optional() }), req.body);
    return createTimeOff(ctx, me(req), { userId: b.userId, startAt: new Date(b.startAt), endAt: new Date(b.endAt), note: b.note });
  });

  app.delete('/oncall/time-off/:id', responder, async (req) => {
    await deleteTimeOff(ctx, me(req), pid(req));
    return { ok: true };
  });

  app.get('/oncall/time-off/:id/proposals', viewer, async (req) => timeOffProposals(ctx, pid(req)));

  app.post('/oncall/time-off/:id/apply', responder, async (req) => {
    const b = parse(
      z.object({
        mode: z.enum(['overrides', 'requests']),
        picks: z.array(z.object({ scheduleId: zId, start: zIso, end: zIso, userId: zId })).max(200).optional(),
      }),
      req.body,
    );
    return applyTimeOff(ctx, me(req), pid(req), b);
  });

  // ------------------------------------------------------------ web push (installable app)

  app.get('/oncall/push/config', viewer, async () => ({ publicKey: vapid.publicKey, subject: vapidSubject(ctx.config.baseUrl) }));

  const pushMethods = (userId: string) =>
    ctx.db
      .select()
      .from(contactMethods)
      .where(and(eq(contactMethods.userId, userId), eq(contactMethods.type, 'web_push')));

  app.get('/oncall/push/subscriptions', viewer, async (req) => {
    const list = await pushMethods(me(req).id);
    return list.map((cm) => ({ id: cm.id, name: cm.name, endpointHost: hostOf(cm.config.endpoint), enabled: cm.enabled, createdAt: cm.createdAt.toISOString() }));
  });

  app.post('/oncall/push/subscriptions', viewer, async (req) => {
    const b = parse(
      z.object({
        endpoint: z.string().max(2000),
        keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
        name: z.string().trim().min(1).max(100).optional(),
      }),
      req.body,
    );
    const endpoint = checkEndpoint(b.endpoint);
    const user = me(req);
    const config = { endpoint, p256dh: b.keys.p256dh, auth: b.keys.auth, vapidKey: vapid.publicKey };
    const existing = (await pushMethods(user.id)).find((cm) => cm.config.endpoint === endpoint);
    if (existing) {
      const [cm] = await ctx.db.update(contactMethods).set({ config, enabled: true }).where(eq(contactMethods.id, existing.id)).returning();
      return { id: cm!.id, name: cm!.name, created: false };
    }
    const [cm] = await ctx.db
      .insert(contactMethods)
      .values({ userId: user.id, name: b.name ?? describeDevice(req.headers['user-agent']), type: 'web_push', config, statusUpdates: true })
      .returning();
    // People with notification rules only get the methods their rules name: page this device right away too.
    const rules = await ctx.db.select({ id: notificationRules.id }).from(notificationRules).where(eq(notificationRules.userId, user.id)).limit(1);
    if (rules.length) await ctx.db.insert(notificationRules).values({ userId: user.id, contactMethodId: cm!.id, delayMinutes: 0 });
    await audit(ctx, req, 'create', 'contact_method', cm!.id, { type: 'web_push' });
    return { id: cm!.id, name: cm!.name, created: true };
  });

  app.delete('/oncall/push/subscriptions', viewer, async (req) => {
    const b = parse(z.object({ endpoint: z.string().max(2000) }), req.body);
    const mine = (await pushMethods(me(req).id)).filter((cm) => cm.config.endpoint === b.endpoint);
    if (mine.length) await ctx.db.delete(contactMethods).where(inArray(contactMethods.id, mine.map((cm) => cm.id)));
    return { ok: true, removed: mine.length };
  });

  app.post('/oncall/push/test', viewer, async (req) => {
    const b = parse(z.object({ endpoint: z.string().max(2000).optional() }), req.body);
    const list = (await pushMethods(me(req).id)).filter((cm) => cm.enabled && (!b.endpoint || cm.config.endpoint === b.endpoint));
    if (!list.length) throw badRequest('Push is not enabled on any of your devices yet');
    const settings = await loadSystemSettings(ctx.db);
    const results = [];
    for (const cm of list) {
      try {
        await providers.web_push!.send(cm.config, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), { settings, baseUrl: ctx.config.baseUrl });
        results.push({ id: cm.id, name: cm.name, ok: true, error: null });
      } catch (err) {
        results.push({ id: cm.id, name: cm.name, ok: false, error: errorMessage(err) });
      }
    }
    return { ok: results.every((r) => r.ok), results };
  });

  // ------------------------------------------------------------ Slack user groups

  app.get('/oncall/slack', admin, async () => slackStatus(ctx));

  app.put('/oncall/slack', admin, async (req) => {
    const b = parse(
      z.object({
        botToken: z.string().trim().max(300).nullish(),
        apiBase: z.url().max(300).nullish(),
      }),
      req.body,
    );
    // The form shows the saved token masked; sending the mask back means "keep it".
    const input = { ...b, ...(b.botToken?.includes('…') ? { botToken: undefined } : {}) };
    if (input.botToken && !/^xox[a-z]-/.test(input.botToken)) throw badRequest('That does not look like a Slack bot token (xoxb-…)');
    await saveSlackSettings(ctx, input);
    await audit(ctx, req, 'update', 'setting', 'oncall_slack', { token: input.botToken === undefined ? 'unchanged' : input.botToken ? 'set' : 'cleared' });
    return slackStatus(ctx);
  });

  app.post('/oncall/slack/sync', admin, async (req) => {
    const b = parse(z.object({ scheduleIds: z.array(zId).max(200).optional() }), req.body);
    if (!(await getSlackSettings(ctx)).botToken) throw badRequest('Add a Slack bot token first');
    return { results: await slackSync(ctx, new Date(), { force: true, scheduleIds: b.scheduleIds }) };
  });
};

const hostOf = (endpoint: unknown) => {
  try {
    return new URL(String(endpoint)).host;
  } catch {
    return null;
  }
};

/** Root-level routes (public pages, webhooks, intake, compatibility APIs) with their own auth. */
export const oncallRootRoutes: Routes = () => {};
