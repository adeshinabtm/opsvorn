import { desc, eq, inArray } from 'drizzle-orm';
import { IANAZone } from 'luxon';
import { z } from 'zod';
import { requireRole } from '../auth';
import { maintenanceWindows, monitors } from '../db/schema';
import { nextOccurrence, validateCron, windowActiveUntil } from '../engine/maintenance';
import { badRequest, notFound } from '../lib/util';
import { audit, parse, pid, zId, type Routes } from './helpers';

const zIso = z.iso.datetime({ offset: true });

const windowSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  monitorIds: z.array(zId).max(1000).default([]),
  strategy: z.enum(['manual', 'once', 'recurring']).default('once'),
  startsAt: zIso.nullable().optional(),
  endsAt: zIso.nullable().optional(),
  cron: z.string().trim().max(100).nullable().optional(),
  durationMinutes: z.number().int().min(1).max(60 * 24 * 7).nullable().optional(),
  timezone: z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone').default('UTC'),
  active: z.boolean().default(true),
});

type WindowInput = z.infer<typeof windowSchema>;

function toValues(body: WindowInput) {
  const startsAt = body.startsAt ? new Date(body.startsAt) : null;
  const endsAt = body.endsAt ? new Date(body.endsAt) : null;
  if (body.strategy === 'once') {
    if (!startsAt || !endsAt) throw badRequest('One-time maintenance needs startsAt and endsAt');
    if (endsAt <= startsAt) throw badRequest('endsAt must be after startsAt');
  }
  if (body.strategy === 'recurring') {
    if (!body.cron) throw badRequest('Recurring maintenance needs a cron expression');
    const error = validateCron(body.cron);
    if (error) throw badRequest(`Invalid cron expression: ${error}`);
    if (!body.durationMinutes) throw badRequest('Recurring maintenance needs durationMinutes');
  }
  if (startsAt && endsAt && endsAt <= startsAt) throw badRequest('endsAt must be after startsAt');
  return {
    title: body.title,
    description: body.description ?? '',
    monitorIds: [...new Set(body.monitorIds)],
    strategy: body.strategy,
    startsAt,
    endsAt,
    cron: body.strategy === 'recurring' ? body.cron! : null,
    durationMinutes: body.strategy === 'recurring' ? body.durationMinutes! : null,
    timezone: body.timezone,
    active: body.active,
  };
}

export const maintenanceRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  const present = (w: typeof maintenanceWindows.$inferSelect, now = new Date()) => {
    const activeUntil = windowActiveUntil(w, now);
    return {
      ...w,
      inEffect: Boolean(activeUntil),
      activeUntil: activeUntil && activeUntil.getTime() < 8e15 ? activeUntil.toISOString() : null,
      nextStart: activeUntil ? null : (nextOccurrence(w, now)?.toISOString() ?? null),
    };
  };
  const load = async (id: string) => {
    const [w] = await ctx.db.select().from(maintenanceWindows).where(eq(maintenanceWindows.id, id));
    if (!w) throw notFound('Maintenance window');
    return w;
  };
  const checkMonitors = async (ids: string[]) => {
    if (!ids.length) return;
    const found = await ctx.db.select({ id: monitors.id }).from(monitors).where(inArray(monitors.id, ids));
    if (found.length !== new Set(ids).size) throw badRequest('One or more monitors do not exist');
  };
  const refresh = async () => {
    await ctx.maintenance.refresh();
    ctx.wake.scheduler();
  };

  app.get('/maintenance', viewer, async () => {
    const list = await ctx.db.select().from(maintenanceWindows).orderBy(desc(maintenanceWindows.createdAt));
    const now = new Date();
    return list.map((w) => present(w, now));
  });

  app.get('/maintenance/:id', viewer, async (req) => present(await load(pid(req))));

  app.post('/maintenance', responder, async (req) => {
    const values = toValues(parse(windowSchema, req.body));
    await checkMonitors(values.monitorIds);
    const [w] = await ctx.db.insert(maintenanceWindows).values(values).returning();
    await refresh();
    await audit(ctx, req, 'create', 'maintenance_window', w!.id, { title: w!.title });
    return present(w!);
  });

  app.put('/maintenance/:id', responder, async (req) => {
    const existing = await load(pid(req));
    const values = toValues(parse(windowSchema, req.body));
    await checkMonitors(values.monitorIds);
    const [w] = await ctx.db.update(maintenanceWindows).set(values).where(eq(maintenanceWindows.id, existing.id)).returning();
    await refresh();
    await audit(ctx, req, 'update', 'maintenance_window', existing.id);
    return present(w!);
  });

  /** Ends a window that is currently in effect (one-time and manual windows stop; recurring ones are paused). */
  app.post('/maintenance/:id/end', responder, async (req) => {
    const w = await load(pid(req));
    const now = new Date();
    const patch = w.strategy === 'recurring' ? { active: false } : { endsAt: now, ...(w.startsAt && w.startsAt > now ? { startsAt: now } : {}) };
    const [updated] = await ctx.db.update(maintenanceWindows).set(patch).where(eq(maintenanceWindows.id, w.id)).returning();
    await refresh();
    await audit(ctx, req, 'end', 'maintenance_window', w.id);
    return present(updated!);
  });

  app.delete('/maintenance/:id', responder, async (req) => {
    const w = await load(pid(req));
    await ctx.db.delete(maintenanceWindows).where(eq(maintenanceWindows.id, w.id));
    await refresh();
    await audit(ctx, req, 'delete', 'maintenance_window', w.id, { title: w.title });
    return { ok: true };
  });
};
