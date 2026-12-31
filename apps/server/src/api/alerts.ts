import { and, asc, desc, eq, ilike, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { telemetryServicesFor } from '../assistant/targets';
import { requireRole } from '../auth';
import { alertLogs, alerts, channels, contactMethods, escalationPolicies, escalationSteps, monitors, notifications, services, users } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { ackAlert, createAlert, escalateAlert, resolveAlert, snoozeAlert, unsnoozeAlert, type Actor } from '../engine/alerts';
import { nextEscalation, snoozePosition, snoozesFor } from '../engine/escalation';
import { notFound } from '../lib/util';
import { changesAround, envOf } from '../telemetry/insights/around';
import { audit, clampInt, parse, pnum, rows, zId, zSeverity, type Routes } from './helpers';

const ackUser = alias(users, 'ack_user');
const resolveUser = alias(users, 'resolve_user');

export const alertRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const actorOf = (req: { user: { id: string; via: string } | null }): Actor => ({
    userId: req.user!.id,
    via: req.user!.via === 'api_key' ? 'api' : 'web',
  });

  const baseSelect = () =>
    ctx.db
      .select({
        alert: alerts,
        serviceName: services.name,
        monitorName: monitors.name,
        acknowledgedByName: ackUser.name,
        resolvedByName: resolveUser.name,
      })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
      .leftJoin(ackUser, eq(ackUser.id, alerts.acknowledgedBy))
      .leftJoin(resolveUser, eq(resolveUser.id, alerts.resolvedBy));

  type Row = Awaited<ReturnType<ReturnType<typeof baseSelect>['execute']>>[number];
  const flatten = (r: Row) => ({
    ...r.alert,
    serviceName: r.serviceName,
    monitorName: r.monitorName,
    acknowledgedByName: r.acknowledgedByName,
    resolvedByName: r.resolvedByName,
  });

  app.get('/alerts', viewer, async (req) => {
    const q = req.query as { status?: string; serviceId?: string; monitorId?: string; q?: string; severity?: string; limit?: string; offset?: string };
    const conds: SQL[] = [];
    const status = q.status ?? 'open';
    if (status === 'open') conds.push(ne(alerts.status, 'resolved'));
    else if (['triggered', 'acknowledged', 'resolved'].includes(status)) conds.push(eq(alerts.status, status));
    if (q.serviceId) conds.push(eq(alerts.serviceId, parse(zId, q.serviceId)));
    if (q.monitorId) conds.push(eq(alerts.monitorId, parse(zId, q.monitorId)));
    if (q.severity) conds.push(eq(alerts.severity, parse(zSeverity, q.severity)));
    if (q.q?.trim()) {
      const term = `%${q.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const asNum = Number(q.q.trim().replace(/^#/, ''));
      conds.push(or(ilike(alerts.summary, term), ilike(alerts.details, term), ...(Number.isInteger(asNum) && asNum > 0 ? [eq(alerts.id, asNum)] : []))!);
    }
    const where = conds.length ? and(...conds) : undefined;
    const limit = clampInt(q.limit, 50, 1, 200);
    const offset = clampInt(q.offset, 0, 0, 1_000_000);
    const list = await baseSelect()
      .where(where)
      .orderBy(sql`case ${alerts.status} when 'triggered' then 0 when 'acknowledged' then 1 else 2 end`, desc(alerts.createdAt))
      .limit(limit)
      .offset(offset);
    const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(alerts).where(where);
    const snoozes = await snoozesFor(ctx.db, list.map((r) => r.alert.id));
    const now = Date.now();
    return { items: list.map((r) => {
      const snooze = snoozes.get(r.alert.id);
      return { ...flatten(r), snoozedUntil: r.alert.status === 'triggered' && snooze && snooze.until.getTime() > now ? snooze.until.toISOString() : null };
    }), total: Number(count?.n ?? 0) };
  });

  app.get('/alerts/stats', viewer, async (req) => {
    const days = clampInt((req.query as { days?: string }).days, 30, 1, 365);
    const since = new Date(Date.now() - days * 86_400_000);
    const [open] = rows<{ triggered: number; acknowledged: number }>(
      await ctx.db.execute(sql`
        select count(*) filter (where status = 'triggered')::int as triggered,
               count(*) filter (where status = 'acknowledged')::int as acknowledged
        from alerts where status <> 'resolved'`),
    );
    const [window] = rows<{ total: number; mtta: number | null; mttr: number | null; escalated: number }>(
      await ctx.db.execute(sql`
        select count(*)::int as total,
               avg(extract(epoch from (acknowledged_at - created_at)))::float8 as mtta,
               avg(extract(epoch from (resolved_at - created_at)))::float8 as mttr,
               count(*) filter (where escalation_step > 0 or escalation_loops > 0)::int as escalated
        from alerts where created_at >= ${since}`),
    );
    const perDay = rows<{ day: string; count: number }>(
      await ctx.db.execute(sql`
        select to_char(date_trunc('day', created_at at time zone 'UTC'), 'YYYY-MM-DD') as day, count(*)::int as count
        from alerts where created_at >= ${since} group by 1 order by 1`),
    );
    const noisiest = rows<{ service_id: string; name: string; count: number }>(
      await ctx.db.execute(sql`
        select a.service_id, s.name, count(*)::int as count
        from alerts a join services s on s.id = a.service_id
        where a.created_at >= ${since} group by 1, 2 order by 3 desc limit 5`),
    );
    const topMonitors = rows<{ monitor_id: string; name: string; count: number }>(
      await ctx.db.execute(sql`
        select a.monitor_id, m.name, count(*)::int as count
        from alerts a join monitors m on m.id = a.monitor_id
        where a.created_at >= ${since} group by 1, 2 order by 3 desc limit 5`),
    );
    return {
      days,
      open: { triggered: open?.triggered ?? 0, acknowledged: open?.acknowledged ?? 0 },
      total: window?.total ?? 0,
      escalated: window?.escalated ?? 0,
      mttaSeconds: window?.mtta ?? null,
      mttrSeconds: window?.mttr ?? null,
      perDay,
      noisiestServices: noisiest.map((r) => ({ serviceId: r.service_id, name: r.name, count: r.count })),
      noisiestMonitors: topMonitors.map((r) => ({ monitorId: r.monitor_id, name: r.name, count: r.count })),
    };
  });

  app.get('/alerts/:id', viewer, async (req) => {
    const id = pnum(req);
    const [row] = await baseSelect().where(eq(alerts.id, id));
    if (!row) throw notFound('Alert');
    const logs = await ctx.db
      .select({ log: alertLogs, userName: users.name })
      .from(alertLogs)
      .leftJoin(users, eq(users.id, alertLogs.userId))
      .where(eq(alertLogs.alertId, id))
      .orderBy(asc(alertLogs.createdAt), asc(alertLogs.id));
    const notes = await ctx.db
      .select({
        n: notifications,
        cmName: contactMethods.name,
        cmType: contactMethods.type,
        channelName: channels.name,
        channelType: channels.type,
        userName: users.name,
      })
      .from(notifications)
      .leftJoin(contactMethods, eq(contactMethods.id, notifications.contactMethodId))
      .leftJoin(channels, eq(channels.id, notifications.channelId))
      .leftJoin(users, eq(users.id, notifications.userId))
      .where(eq(notifications.alertId, id))
      .orderBy(asc(notifications.createdAt));
    const flat = flatten(row);
    const snooze = (await snoozesFor(ctx.db, [id])).get(id);
    // Where the countdown on an unacknowledged alert leads: another step, a repeat, or the end.
    let escalation = null;
    if (flat.status === 'triggered' && flat.nextEscalationAt) {
      const steps = await ctx.db
        .select({ policyId: escalationPolicies.id, policyName: escalationPolicies.name, repeat: escalationPolicies.repeat })
        .from(services)
        .innerJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
        .innerJoin(escalationSteps, eq(escalationSteps.policyId, escalationPolicies.id))
        .where(eq(services.id, flat.serviceId));
      const policy = steps[0];
      if (policy) {
        const next = snooze
          ? snoozePosition(snooze, { step: flat.escalationStep, loops: flat.escalationLoops }, steps.length)
          : nextEscalation({ step: flat.escalationStep, loops: flat.escalationLoops }, steps.length, policy.repeat);
        escalation = {
          policyId: policy.policyId,
          policyName: policy.policyName,
          steps: steps.length,
          next,
        };
      }
    }
    return {
      ...flat,
      snoozedUntil: flat.status === 'triggered' && snooze && snooze.until.getTime() > Date.now() ? snooze.until.toISOString() : null,
      escalation,
      logs: logs.map((l) => ({ ...l.log, userName: l.userName })),
      notifications: notes.map((x) => ({
        id: x.n.id,
        kind: x.n.kind,
        status: x.n.status,
        attempts: x.n.attempts,
        error: x.n.error,
        scheduledAt: x.n.scheduledAt,
        sentAt: x.n.sentAt,
        createdAt: x.n.createdAt,
        destination: x.n.channelId
          ? { kind: 'channel', name: x.channelName ?? 'Deleted channel', type: x.channelType }
          : { kind: 'contact_method', name: x.cmName ?? 'Deleted contact method', type: x.cmType, userName: x.userName },
      })),
    };
  });

  app.post('/alerts', responder, async (req) => {
    const body = parse(
      z.object({
        serviceId: zId,
        summary: z.string().trim().min(1).max(500),
        details: z.string().max(10_000).optional(),
        severity: zSeverity.optional(),
        dedupKey: z.string().max(255).optional(),
      }),
      req.body,
    );
    const res = await createAlert(ctx, { ...body, source: req.user!.via === 'api_key' ? 'api' : 'manual' }, actorOf(req));
    return { ...res.alert, created: res.created };
  });

  app.get('/alerts/:id/changes', viewer, async (req) => {
    const [row] = await ctx.db
      .select({ alert: alerts, config: monitors.config })
      .from(alerts)
      .leftJoin(monitors, eq(monitors.id, alerts.monitorId))
      .where(eq(alerts.id, pnum(req)));
    if (!row) throw notFound('Alert');
    const { serviceId, meta, summary, details, createdAt } = row.alert;
    const services = await telemetryServicesFor(ctx, { serviceIds: [serviceId], meta, monitorConfig: row.config, texts: [summary, details] });
    return changesAround(ctx, { start: createdAt.getTime(), services, env: envOf(meta, row.config) });
  });

  app.post('/alerts/:id/ack', responder, async (req) => (await ackAlert(ctx, pnum(req), actorOf(req))).alert);
  app.post('/alerts/:id/resolve', responder, async (req) => (await resolveAlert(ctx, pnum(req), actorOf(req))).alert);
  app.post('/alerts/:id/escalate', responder, async (req) => escalateAlert(ctx, pnum(req), actorOf(req)));
  app.post('/alerts/:id/snooze', responder, async (req) => {
    const body = parse(z.object({ minutes: z.number().int().min(1).max(1440) }), req.body);
    const id = pnum(req);
    const alert = await snoozeAlert(ctx, id, body.minutes, actorOf(req));
    const snooze = (await snoozesFor(ctx.db, [id])).get(id);
    return { ...alert, snoozedUntil: snooze?.until.toISOString() ?? null };
  });
  app.post('/alerts/:id/unsnooze', responder, async (req) => ({ ...(await unsnoozeAlert(ctx, pnum(req), actorOf(req))), snoozedUntil: null }));

  app.post('/alerts/:id/note', responder, async (req) => {
    const id = pnum(req);
    const body = parse(z.object({ message: z.string().trim().min(1).max(2000) }), req.body);
    const [a] = await ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.id, id));
    if (!a) throw notFound('Alert');
    await addAlertLog(ctx.db, id, 'note', body.message, req.user!.id);
    return { ok: true };
  });

  app.post('/alerts/bulk', responder, async (req) => {
    const body = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), action: z.enum(['ack', 'resolve']) }), req.body);
    const existing = await ctx.db.select({ id: alerts.id }).from(alerts).where(and(inArray(alerts.id, body.ids), ne(alerts.status, 'resolved')));
    let changed = 0;
    for (const { id } of existing) {
      const res = body.action === 'ack' ? await ackAlert(ctx, id, actorOf(req)) : await resolveAlert(ctx, id, actorOf(req));
      if (res.changed) changed++;
    }
    await audit(ctx, req, `bulk_${body.action}`, 'alert', null, { ids: existing.map((a) => a.id) });
    return { changed };
  });
};
