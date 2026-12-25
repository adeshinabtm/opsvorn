import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, requirePermission, requireRole, resolveUser } from '../auth';
import { alerts, monitorEvents, monitors, scheduleOverrides, schedules, services, users } from '../db/schema';
import { getSetting, invalidateSettingsCache, loadSystemSettings, setSetting, type GeneralSettings, type SmtpSettings, type TwilioSettings } from '../engine/context';
import { onCallAt } from '../engine/oncall';
import { testMessage } from '../notify/build';
import { hostedMailUsage } from '../notify/mail';
import { providers } from '../notify/providers';
import { sendErrorText } from '../lib/outbound';
import { errorMessage, notFound, unauthorized } from '../lib/util';
import type { StreamEvent } from '../shared/types';
import { VERSION } from '../version';
import { audit, parse, rows, type Routes } from './helpers';

const MASK = '••••••••';
const startedAt = new Date();

const STATUS_VALUE: Record<string, number> = { down: 0, up: 1, pending: 2, maintenance: 3, degraded: 4, paused: 5 };

/** Escapes a Prometheus label value. */
const label = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

function safeEqual(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const smtpSchema = z.object({
  host: z.string().trim().max(255).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  secure: z.boolean().optional(),
  user: z.string().max(255).optional(),
  pass: z.string().max(1000).optional(),
  from: z.string().max(255).optional(),
});
const twilioSchema = z.object({
  accountSid: z.string().trim().max(100).optional(),
  authToken: z.string().max(200).optional(),
  fromNumber: z.string().trim().max(30).optional(),
});
const generalSchema = z.object({ orgName: z.string().trim().max(100).optional() });

export const systemRoutes: Routes = (app, { ctx, engine }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };
  const canReadSettings = { preHandler: requirePermission(ctx, 'settings.read') };
  const canWriteSettings = { preHandler: requirePermission(ctx, 'settings.write') };

  // ------------------------------------------------------------ health

  // `?leader=1` answers 503 on followers, so a load balancer can route runner traffic to the leader.
  app.get('/health', async (req, reply) => {
    const leaderOnly = ['1', 'true'].includes(String((req.query as Record<string, unknown> | undefined)?.leader ?? ''));
    try {
      await ctx.db.execute(sql`select 1`);
      const leader = ctx.isLeader();
      const body = { ok: true, version: VERSION, db: ctx.dbKind, leader };
      if (leaderOnly && !leader) return reply.code(503).send({ ...body, ok: false });
      return body;
    } catch (err) {
      return reply.code(503).send({ ok: false, error: errorMessage(err) });
    }
  });

  // ------------------------------------------------------------ realtime stream (SSE)

  const streams = new Set<ServerResponse>();
  app.addHook('preClose', async () => {
    for (const res of streams) res.end();
    streams.clear();
  });

  app.get('/stream', viewer, (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 5000\n\n');
    streams.add(res);
    const send = (e: StreamEvent) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    const unsubscribe = ctx.bus.subscribe(send);
    const ping = setInterval(() => send({ type: 'ping', at: new Date().toISOString() }), 25_000);
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
      streams.delete(res);
    });
    req.log.debug('stream opened');
  });

  // ------------------------------------------------------------ overview

  app.get('/overview', viewer, async () => {
    const now = new Date();
    const monitorCounts = rows<{ status: string; n: number }>(await ctx.db.execute(sql`select status, count(*)::int as n from monitors group by status`));
    const alertCounts = rows<{ status: string; severity: string; n: number }>(
      await ctx.db.execute(sql`select status, severity, count(*)::int as n from alerts where status <> 'resolved' group by status, severity`),
    );
    const [availability] = rows<{ total: number; up: number; avg_latency: number | null }>(
      await ctx.db.execute(sql`
        select count(*)::int as total,
               count(*) filter (where status = 'up')::int as up,
               avg(latency_ms)::float8 as avg_latency
        from check_results where created_at > ${new Date(now.getTime() - 86_400_000)}`),
    );
    const [mttr] = rows<{ mtta: number | null; mttr: number | null; count: number }>(
      await ctx.db.execute(sql`
        select avg(extract(epoch from (acknowledged_at - created_at)))::float8 as mtta,
               avg(extract(epoch from (resolved_at - created_at)))::float8 as mttr,
               count(*)::int as count
        from alerts where created_at > ${new Date(now.getTime() - 30 * 86_400_000)}`),
    );

    const monitorsByStatus: Record<string, number> = { up: 0, down: 0, degraded: 0, pending: 0, maintenance: 0, paused: 0 };
    for (const r of monitorCounts) monitorsByStatus[r.status] = r.n;
    const alertsByStatus = { triggered: 0, acknowledged: 0 };
    const alertsBySeverity: Record<string, number> = { critical: 0, high: 0, warning: 0, info: 0 };
    for (const r of alertCounts) {
      alertsByStatus[r.status as keyof typeof alertsByStatus] += r.n;
      alertsBySeverity[r.severity] = (alertsBySeverity[r.severity] ?? 0) + r.n;
    }

    const scheduleList = await ctx.db.select().from(schedules);
    const activeOverrides = scheduleList.length
      ? await ctx.db
          .select()
          .from(scheduleOverrides)
          .where(and(inArray(scheduleOverrides.scheduleId, scheduleList.map((s) => s.id)), sql`${scheduleOverrides.startAt} <= ${now}`, sql`${scheduleOverrides.endAt} > ${now}`))
      : [];
    const names = new Map((await ctx.db.select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]));
    const onCall = scheduleList
      .map((s) => ({
        scheduleId: s.id,
        scheduleName: s.name,
        users: onCallAt(s, activeOverrides.filter((o) => o.scheduleId === s.id), now).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
      }))
      .sort((a, b) => a.scheduleName.localeCompare(b.scheduleName));

    const openAlerts = await ctx.db
      .select({ alert: alerts, serviceName: services.name })
      .from(alerts)
      .innerJoin(services, eq(services.id, alerts.serviceId))
      .where(sql`${alerts.status} <> 'resolved'`)
      .orderBy(desc(alerts.createdAt))
      .limit(10);
    const events = await ctx.db
      .select({ event: monitorEvents, monitorName: monitors.name, monitorType: monitors.type })
      .from(monitorEvents)
      .innerJoin(monitors, eq(monitors.id, monitorEvents.monitorId))
      .orderBy(desc(monitorEvents.createdAt))
      .limit(15);
    const [openIncidents] = rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from incidents where status <> 'resolved'`));
    const problems = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, lastMessage: monitors.lastMessage, statusChangedAt: monitors.statusChangedAt })
      .from(monitors)
      .where(inArray(monitors.status, ['down', 'degraded']))
      .orderBy(desc(monitors.statusChangedAt))
      .limit(10);

    return {
      monitors: { total: Object.values(monitorsByStatus).reduce((a, b) => a + b, 0), ...monitorsByStatus },
      alerts: { ...alertsByStatus, open: alertsByStatus.triggered + alertsByStatus.acknowledged, bySeverity: alertsBySeverity },
      checks24h: {
        total: availability?.total ?? 0,
        availability: availability?.total ? availability.up / availability.total : null,
        avgLatencyMs: availability?.avg_latency ?? null,
      },
      response30d: { alerts: mttr?.count ?? 0, mttaSeconds: mttr?.mtta ?? null, mttrSeconds: mttr?.mttr ?? null },
      incidents: { open: openIncidents?.n ?? 0 },
      onCall,
      problems,
      openAlerts: openAlerts.map((r) => ({ ...r.alert, serviceName: r.serviceName })),
      recentEvents: events.map((r) => ({ ...r.event, monitorName: r.monitorName, monitorType: r.monitorType })),
    };
  });

  // ------------------------------------------------------------ Prometheus metrics

  app.get('/metrics', async (req, reply) => {
    const token = ctx.config.metricsToken;
    const header = req.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    const query = (req.query as { token?: string }).token;
    const tokenOk = Boolean(token && (safeEqual(bearer, token) || safeEqual(query, token)));
    if (!tokenOk) {
      const user = await resolveUser(ctx, req);
      if (!user) throw unauthorized('Provide OPSVORN_METRICS_TOKEN or an API key');
      if (!hasRole(user, 'viewer')) throw unauthorized();
    }
    const out: string[] = [];
    const metric = (name: string, help: string, type: 'gauge' | 'counter', samples: Array<[Record<string, string>, number]>) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [labels, value] of samples) {
        const l = Object.entries(labels)
          .map(([k, v]) => `${k}="${label(v)}"`)
          .join(',');
        out.push(`${name}${l ? `{${l}}` : ''} ${Number.isFinite(value) ? value : 0}`);
      }
    };
    const list = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, latency: monitors.lastLatencyMs })
      .from(monitors);
    const ml = (m: (typeof list)[number]) => ({ monitor_id: m.id, monitor_name: m.name, monitor_type: m.type });
    metric('opsvorn_info', 'Opsvorn build information', 'gauge', [[{ version: VERSION, db: ctx.dbKind }, 1]]);
    metric('opsvorn_leader', 'Whether this instance runs the scheduler, escalations and notifications', 'gauge', [[{}, engine.isLeader ? 1 : 0]]);
    metric('opsvorn_uptime_seconds', 'Seconds since this process started', 'gauge', [[{}, Math.round((Date.now() - startedAt.getTime()) / 1000)]]);
    metric(
      'opsvorn_monitor_status',
      'Monitor status (0=down, 1=up, 2=pending, 3=maintenance, 4=degraded, 5=paused)',
      'gauge',
      list.map((m) => [ml(m), STATUS_VALUE[m.status] ?? 2]),
    );
    metric('opsvorn_monitor_up', '1 if the monitor is up or degraded, 0 if it is down', 'gauge', list.filter((m) => ['up', 'degraded', 'down'].includes(m.status)).map((m) => [ml(m), m.status === 'down' ? 0 : 1]));
    metric('opsvorn_monitor_latency_ms', 'Latency of the most recent check in milliseconds', 'gauge', list.filter((m) => m.latency !== null).map((m) => [ml(m), m.latency!]));
    const alertCounts = rows<{ status: string; severity: string; n: number }>(
      await ctx.db.execute(sql`select status, severity, count(*)::int as n from alerts where status <> 'resolved' group by status, severity`),
    );
    metric('opsvorn_alerts_open', 'Open alerts by status and severity', 'gauge', alertCounts.map((r) => [{ status: r.status, severity: r.severity }, r.n]));
    const [pending] = rows<{ n: number }>(await ctx.db.execute(sql`select count(*)::int as n from notifications where status in ('pending', 'sending')`));
    metric('opsvorn_notifications_pending', 'Notifications waiting to be delivered', 'gauge', [[{}, pending?.n ?? 0]]);
    metric('opsvorn_notifications_sent_total', 'Notifications delivered by this process', 'counter', [[{}, ctx.metrics.notificationsSent]]);
    metric('opsvorn_notifications_failed_total', 'Notification delivery failures in this process', 'counter', [[{}, ctx.metrics.notificationsFailed]]);
    metric('opsvorn_checks_total', 'Check results ingested by this process', 'counter', [...ctx.metrics.checks].map(([type, n]) => [{ monitor_type: type }, n]));
    const stats = engine.scheduler.stats;
    metric('opsvorn_checks_running', 'Checks currently executing in this process', 'gauge', [[{}, stats.running]]);
    metric('opsvorn_checks_waiting', 'Checks waiting for a free execution slot', 'gauge', [[{}, stats.waiting]]);
    const locs = rows<{ id: string }>(await ctx.db.execute(sql`select id from locations`));
    metric('opsvorn_runner_jobs_queued', 'Jobs waiting for a runner to pick them up', 'gauge', locs.map((l) => [{ location: l.id }, ctx.runners.size(l.id)]));
    metric('opsvorn_runner_jobs_leased', 'Jobs handed to a runner that have not reported back', 'gauge', locs.map((l) => [{ location: l.id }, ctx.runners.leasedCount(l.id)]));
    reply.type('text/plain; version=0.0.4; charset=utf-8');
    return `${out.join('\n')}\n`;
  });

  // ------------------------------------------------------------ settings

  const maskSecret = (v: string | undefined) => (v ? MASK : '');
  const keepSecret = (next: string | undefined, prev: string | undefined) => (next === MASK ? prev : next);

  app.get('/settings', canReadSettings, async () => {
    const s = await loadSystemSettings(ctx.db, true);
    const smtp = await getSetting<SmtpSettings>(ctx.db, 'smtp', {});
    const usage = await hostedMailUsage();
    return {
      general: s.general,
      smtp: { ...smtp, pass: maskSecret(smtp.pass) },
      email: { ready: Boolean(s.smtp.host), builtIn: usage && { ...usage, active: Boolean(s.smtp.builtIn) } },
      twilio: { ...s.twilio, authToken: maskSecret(s.twilio.authToken) },
      baseUrl: ctx.config.baseUrl,
      ...(ctx.config.organization ? { organization: ctx.config.organization } : {}),
      twilioWebhooks: {
        sms: `${ctx.config.baseUrl}/api/v1/twilio/sms`,
        voice: `${ctx.config.baseUrl}/api/v1/twilio/voice`,
      },
    };
  });

  app.put('/settings', canWriteSettings, async (req) => {
    const body = parse(z.object({ general: generalSchema.optional(), smtp: smtpSchema.optional(), twilio: twilioSchema.optional() }), req.body);
    if (body.general) await setSetting(ctx.db, 'general', { ...(await getSetting<GeneralSettings>(ctx.db, 'general', {})), ...body.general });
    if (body.smtp) {
      const prev = await getSetting<SmtpSettings>(ctx.db, 'smtp', {});
      await setSetting(ctx.db, 'smtp', { ...prev, ...body.smtp, pass: keepSecret(body.smtp.pass, prev.pass) });
    }
    if (body.twilio) {
      const prev = await getSetting<TwilioSettings>(ctx.db, 'twilio', {});
      await setSetting(ctx.db, 'twilio', { ...prev, ...body.twilio, authToken: keepSecret(body.twilio.authToken, prev.authToken) });
    }
    invalidateSettingsCache();
    await audit(ctx, req, 'update', 'settings', null, { sections: Object.keys(body) });
    return { ok: true };
  });

  app.post('/settings/test-email', canWriteSettings, async (req) => {
    const { to } = parse(z.object({ to: z.email() }), req.body);
    const settings = await loadSystemSettings(ctx.db, true);
    try {
      await providers.email!.send({ to }, testMessage({ baseUrl: ctx.config.baseUrl, secret: ctx.secret }), { settings, baseUrl: ctx.config.baseUrl });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: sendErrorText(err) };
    }
  });

  // ------------------------------------------------------------ system info (the audit log lives in api/platform.ts)

  app.get('/system', viewer, async () => {
    const [counts] = rows<Record<string, number>>(
      await ctx.db.execute(sql`
        select (select count(*) from monitors)::int as monitors,
               (select count(*) from users)::int as users,
               (select count(*) from services)::int as services,
               (select count(*) from check_results)::int as "checkResults",
               (select count(*) from notifications where status in ('pending', 'sending'))::int as "pendingNotifications"`),
    );
    return {
      version: VERSION,
      node: process.version,
      startedAt: startedAt.toISOString(),
      db: ctx.dbKind,
      leader: engine.isLeader,
      engineRunning: engine.running,
      baseUrl: ctx.config.baseUrl,
      location: { id: ctx.config.locationId, name: ctx.config.locationName },
      retentionDays: ctx.config.retentionDays,
      scheduler: engine.scheduler.stats,
      runnerQueue: { queued: ctx.runners.size(), leased: ctx.runners.leasedCount() },
      counts,
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576) },
    };
  });

  // ------------------------------------------------------------ artifacts (browser screenshots)

  app.get('/artifacts/:name', viewer, async (req, reply) => {
    const { name } = req.params as { name: string };
    const buf = await ctx.artifacts.read(name);
    if (!buf) throw notFound('Artifact');
    reply.header('cache-control', 'private, max-age=86400, immutable');
    reply.type(name.endsWith('.png') ? 'image/png' : 'image/jpeg');
    return reply.send(buf);
  });

};
