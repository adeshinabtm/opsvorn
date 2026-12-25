import { and, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../auth';
import { withPowerpacks } from '../dashboards/powerpacks';
import { onDashboardSaved } from '../dashshare/hooks';
import { findDashboard } from '../dashshare/versions';
import { dashboards, powerpacks, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { notFound } from '../lib/util';
import { flattenWidgets, storedWidgets, uniqueWidgetId, unlinkGroup, type Powerpack, type PowerpackInput, type PowerpackSummary, type TemplateVariable, type Widget } from '../shared/dashboards';
import { parsePowerpack } from './dashboards';
import { audit, parse, pid, type Routes } from './helpers';

const columns = {
  id: powerpacks.id,
  name: powerpacks.name,
  description: powerpacks.description,
  tags: powerpacks.tags,
  variables: powerpacks.variables,
  widgets: powerpacks.widgets,
  createdBy: powerpacks.createdBy,
  createdAt: powerpacks.createdAt,
  updatedAt: powerpacks.updatedAt,
  authorName: users.name,
};

type Row = typeof powerpacks.$inferSelect & { authorName: string | null };

const common = (r: Row) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  tags: r.tags,
  variables: r.variables as unknown as TemplateVariable[],
  createdBy: r.createdBy ? { id: r.createdBy, name: r.authorName ?? 'Unknown user' } : null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const usedBy = (id: string) => sql`${dashboards.widgets} @> ${JSON.stringify([{ type: 'group', options: { packId: id } }])}::jsonb`;

async function load(ctx: Ctx, id: string): Promise<Powerpack> {
  const [r] = await ctx.db.select(columns).from(powerpacks).leftJoin(users, eq(users.id, powerpacks.createdBy)).where(eq(powerpacks.id, id));
  if (!r) throw notFound('Powerpack');
  const using = await ctx.db.select({ id: dashboards.id, title: dashboards.title }).from(dashboards).where(usedBy(id)).orderBy(dashboards.title).limit(200);
  return { ...common(r), widgets: r.widgets as unknown as Widget[], dashboards: using };
}

const values = (p: PowerpackInput) => ({
  name: p.name,
  description: p.description,
  tags: p.tags,
  variables: p.variables as unknown as Record<string, unknown>[],
  widgets: p.widgets as unknown as Record<string, unknown>[],
});

/** Gives every dashboard that uses the powerpack its own copy of the widgets. */
async function keepCopies(ctx: Ctx, req: FastifyRequest, id: string): Promise<number> {
  const using = await ctx.db.select({ id: dashboards.id }).from(dashboards).where(usedBy(id));
  for (const { id: dashboardId } of using) {
    const d = await findDashboard(ctx, dashboardId);
    if (!d) continue;
    const taken = new Set(flattenWidgets(d.widgets).map((w) => w.id));
    const widgets = d.widgets.map((w): Widget => (w.type === 'group' && w.options.packId === id ? unlinkGroup(w, taken) : w));
    await ctx.db
      .update(dashboards)
      .set({ widgets: storedWidgets(widgets) as unknown as Record<string, unknown>[], updatedAt: new Date(Math.max(Date.now(), Date.parse(d.updatedAt) + 1)) })
      .where(eq(dashboards.id, dashboardId));
    await audit(ctx, req, 'update', 'dashboard', dashboardId, { title: d.title });
    await onDashboardSaved(ctx, req, d);
  }
  return using.length;
}

/** Powerpacks API under /api/v1: groups of widgets that several dashboards share. */
export const powerpackRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const responder = { preHandler: requireRole(ctx, 'responder') };

  app.get('/powerpacks', viewer, async () => {
    const [rows, uses] = await Promise.all([
      ctx.db.select(columns).from(powerpacks).leftJoin(users, eq(users.id, powerpacks.createdBy)).orderBy(sql`lower(${powerpacks.name})`),
      ctx.db.execute<{ pack: string; count: number }>(
        sql`select w->'options'->>'packId' as pack, count(distinct d.id)::int as count from ${dashboards} d, jsonb_array_elements(d.widgets) w where w->>'type' = 'group' and w->'options'->>'packId' is not null group by 1`,
      ),
    ]);
    const counts = new Map(uses.rows.map((u) => [u.pack, Number(u.count)]));
    const list = rows.map((r): PowerpackSummary => ({ ...common(r), widgetTypes: (r.widgets as unknown as Widget[]).map((w) => w.type), dashboardCount: counts.get(r.id) ?? 0 }));
    return { powerpacks: list };
  });

  app.get('/powerpacks/:id', viewer, async (req) => load(ctx, pid(req)));

  app.post('/powerpacks', responder, async (req) => {
    const p = parsePowerpack(req.body);
    const now = new Date();
    const [row] = await ctx.db
      .insert(powerpacks)
      .values({ ...values(p), createdBy: req.user?.id ?? null, createdAt: now, updatedAt: now })
      .returning({ id: powerpacks.id });
    await audit(ctx, req, 'create', 'powerpack', row!.id, { name: p.name });
    return load(ctx, row!.id);
  });

  app.put('/powerpacks/:id', responder, async (req, reply) => {
    const prev = await load(ctx, pid(req));
    const { updatedAt } = parse(z.object({ updatedAt: z.string().min(1, 'is required') }), req.body);
    const p = parsePowerpack(req.body);
    const prevAt = new Date(prev.updatedAt);
    const [row] =
      Date.parse(updatedAt) === prevAt.getTime()
        ? await ctx.db
            .update(powerpacks)
            .set({ ...values(p), updatedAt: new Date(Math.max(Date.now(), prevAt.getTime() + 1)) })
            .where(and(eq(powerpacks.id, prev.id), sql`date_trunc('milliseconds', ${powerpacks.updatedAt}) = ${prevAt}`))
            .returning({ id: powerpacks.id })
        : [];
    if (!row) return reply.code(409).send({ error: 'This powerpack was changed by someone else since you opened it. Reload to get their version, or save again to overwrite it.', powerpack: await load(ctx, prev.id) });
    await audit(ctx, req, 'update', 'powerpack', prev.id, { name: p.name });
    return load(ctx, prev.id);
  });

  app.delete('/powerpacks/:id', responder, async (req) => {
    const p = await load(ctx, pid(req));
    const copies = await keepCopies(ctx, req, p.id);
    await ctx.db.delete(powerpacks).where(eq(powerpacks.id, p.id));
    await audit(ctx, req, 'delete', 'powerpack', p.id, { name: p.name });
    return { ok: true, dashboards: copies };
  });
};
