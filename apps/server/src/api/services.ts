import { and, asc, desc, eq, gt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, requireRole } from '../auth';
import { alerts, escalationPolicies, integrationKeys, monitors, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { randomToken } from '../lib/crypto';
import { badRequest, notFound } from '../lib/util';
import { audit, parse, pid, rows, zId, type Routes } from './helpers';

export const INTEGRATION_TYPES = ['generic', 'alertmanager', 'grafana', 'pagerduty', 'cloudwatch', 'azure-monitor', 'gcp-monitoring', 'datadog', 'sentry', 'newrelic'] as const;

export function integrationUrl(baseUrl: string, type: string, token: string): string {
  switch (type) {
    case 'alertmanager':
      return `${baseUrl}/api/v1/integrations/${token}/alertmanager`;
    case 'grafana':
      return `${baseUrl}/api/v1/integrations/${token}/grafana`;
    case 'pagerduty':
      return `${baseUrl}/v2/enqueue`;
    case 'cloudwatch':
      return `${baseUrl}/api/v1/integrations/${token}/cloudwatch`;
    case 'azure-monitor':
      return `${baseUrl}/api/v1/integrations/${token}/azure-monitor`;
    case 'gcp-monitoring':
      return `${baseUrl}/api/v1/integrations/${token}/gcp-monitoring`;
    case 'datadog':
    case 'sentry':
    case 'newrelic':
      return `${baseUrl}/api/v1/integrations/${token}/${type}`;
    default:
      return `${baseUrl}/api/v1/integrations/${token}/events`;
  }
}

export const serviceSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  escalationPolicyId: zId.nullable().optional(),
});

export const serviceRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const load = async (id: string) => {
    const [s] = await ctx.db.select().from(services).where(eq(services.id, id));
    if (!s) throw notFound('Service');
    return s;
  };
  const checkPolicy = async (id: string | null | undefined) => {
    if (!id) return;
    const [p] = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(eq(escalationPolicies.id, id));
    if (!p) throw badRequest('Escalation policy not found');
  };

  app.get('/services', viewer, async () => {
    const list = await ctx.db
      .select({ service: services, policyName: escalationPolicies.name })
      .from(services)
      .leftJoin(escalationPolicies, eq(escalationPolicies.id, services.escalationPolicyId))
      .orderBy(asc(services.name));
    const counts = rows<{ service_id: string; triggered: number; acknowledged: number }>(
      await ctx.db.execute(sql`
        select service_id, count(*) filter (where status = 'triggered')::int as triggered,
               count(*) filter (where status = 'acknowledged')::int as acknowledged
        from alerts where status <> 'resolved' group by service_id`),
    );
    const monitorCounts = rows<{ service_id: string; n: number }>(
      await ctx.db.execute(sql`select service_id, count(*)::int as n from monitors where service_id is not null group by service_id`),
    );
    const byId = new Map(counts.map((c) => [c.service_id, c]));
    const mById = new Map(monitorCounts.map((c) => [c.service_id, c.n]));
    const now = Date.now();
    return list.map(({ service, policyName }) => ({
      ...service,
      policyName,
      inMaintenance: Boolean(service.maintenanceUntil && service.maintenanceUntil.getTime() > now),
      openAlerts: { triggered: byId.get(service.id)?.triggered ?? 0, acknowledged: byId.get(service.id)?.acknowledged ?? 0 },
      monitorCount: mById.get(service.id) ?? 0,
    }));
  });

  app.get('/services/:id', viewer, async (req) => {
    const s = await load(pid(req));
    const [policy] = s.escalationPolicyId
      ? await ctx.db.select().from(escalationPolicies).where(eq(escalationPolicies.id, s.escalationPolicyId))
      : [];
    const keys = await ctx.db.select().from(integrationKeys).where(eq(integrationKeys.serviceId, s.id)).orderBy(asc(integrationKeys.createdAt));
    const recent = await ctx.db.select().from(alerts).where(eq(alerts.serviceId, s.id)).orderBy(desc(alerts.createdAt)).limit(25);
    const mons = await ctx.db
      .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, enabled: monitors.enabled })
      .from(monitors)
      .where(eq(monitors.serviceId, s.id))
      .orderBy(asc(monitors.name));
    const showSecrets = hasRole(req.user, 'responder');
    return {
      ...s,
      inMaintenance: Boolean(s.maintenanceUntil && s.maintenanceUntil > new Date()),
      policy: policy ?? null,
      integrationKeys: keys.map((k) => ({
        ...k,
        token: showSecrets ? k.token : null,
        url: showSecrets ? integrationUrl(ctx.config.baseUrl, k.type, k.token) : null,
      })),
      recentAlerts: recent,
      monitors: mons,
    };
  });

  app.post('/services', admin, async (req) => {
    const body = parse(serviceSchema, req.body);
    await checkPolicy(body.escalationPolicyId);
    const [s] = await ctx.db.insert(services).values(body).returning();
    await audit(ctx, req, 'create', 'service', s!.id, { name: s!.name });
    return s;
  });

  app.patch('/services/:id', admin, async (req) => {
    const s = await load(pid(req));
    const body = parse(serviceSchema.partial(), req.body);
    await checkPolicy(body.escalationPolicyId);
    const [updated] = await ctx.db.update(services).set(body).where(eq(services.id, s.id)).returning();
    await audit(ctx, req, 'update', 'service', s.id, { fields: Object.keys(body) });
    return updated;
  });

  app.delete('/services/:id', admin, async (req) => {
    const s = await load(pid(req));
    await ctx.db.delete(services).where(eq(services.id, s.id));
    await audit(ctx, req, 'delete', 'service', s.id, { name: s.name });
    return { ok: true };
  });

  app.post('/services/:id/integration-keys', admin, async (req) => {
    const s = await load(pid(req));
    const body = parse(z.object({ name: z.string().trim().min(1).max(100), type: z.enum(INTEGRATION_TYPES).default('generic') }), req.body);
    const [key] = await ctx.db
      .insert(integrationKeys)
      .values({ serviceId: s.id, name: body.name, type: body.type, token: randomToken(24) })
      .returning();
    await audit(ctx, req, 'create', 'integration_key', key!.id, { serviceId: s.id, type: body.type });
    return { ...key!, url: integrationUrl(ctx.config.baseUrl, key!.type, key!.token) };
  });

  app.delete('/integration-keys/:id', admin, async (req) => {
    const id = pid(req);
    const [key] = await ctx.db.delete(integrationKeys).where(eq(integrationKeys.id, id)).returning();
    if (!key) throw notFound('Integration key');
    await audit(ctx, req, 'delete', 'integration_key', id);
    return { ok: true };
  });

  app.post('/services/:id/maintenance', responder, async (req) => {
    const s = await load(pid(req));
    const body = parse(z.object({ minutes: z.number().int().min(1).max(60 * 24 * 30).nullable() }), req.body);
    const now = new Date();
    const until = body.minutes ? new Date(now.getTime() + body.minutes * 60_000) : null;
    const [updated] = await ctx.db.update(services).set({ maintenanceUntil: until }).where(eq(services.id, s.id)).returning();
    if (!until) {
      // Alerts deferred by maintenance resume escalating right away.
      const deferredCond = s.maintenanceUntil
        ? or(eq(alerts.escalationStep, -1), eq(alerts.nextEscalationAt, s.maintenanceUntil))
        : eq(alerts.escalationStep, -1);
      const deferred = await ctx.db
        .update(alerts)
        .set({ nextEscalationAt: now })
        .where(and(eq(alerts.serviceId, s.id), eq(alerts.status, 'triggered'), gt(alerts.nextEscalationAt, now), deferredCond))
        .returning({ id: alerts.id });
      for (const a of deferred) await addAlertLog(ctx.db, a.id, 'maintenance', 'Maintenance ended early; escalation resumed');
    }
    await audit(ctx, req, until ? 'maintenance_start' : 'maintenance_end', 'service', s.id, { until });
    return updated;
  });
};
