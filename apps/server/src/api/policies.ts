import { asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole } from '../auth';
import { channels, escalationPolicies, escalationSteps, schedules, services, users } from '../db/schema';
import type { DB } from '../db/client';
import { badRequest, notFound } from '../lib/util';
import type { EscalationTarget } from '../shared/types';
import { audit, parse, pid, zId, type Routes } from './helpers';

const targetSchema = z.object({ type: z.enum(['user', 'schedule', 'channel']), id: zId });
export const policySchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  repeat: z.number().int().min(0).max(20).optional(),
  steps: z
    .array(z.object({ delayMinutes: z.number().int().min(1).max(1440), targets: z.array(targetSchema).max(20) }))
    .max(20)
    .optional(),
});

/** Resolves display names for escalation targets; unknown IDs come back as null. */
export async function targetNames(db: DB, targets: EscalationTarget[]): Promise<Map<string, string>> {
  const ids = (type: string) => [...new Set(targets.filter((t) => t.type === type).map((t) => t.id))];
  const names = new Map<string, string>();
  const u = ids('user');
  const s = ids('schedule');
  const c = ids('channel');
  if (u.length) for (const r of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, u))) names.set(`user:${r.id}`, r.name);
  if (s.length) for (const r of await db.select({ id: schedules.id, name: schedules.name }).from(schedules).where(inArray(schedules.id, s))) names.set(`schedule:${r.id}`, r.name);
  if (c.length) for (const r of await db.select({ id: channels.id, name: channels.name }).from(channels).where(inArray(channels.id, c))) names.set(`channel:${r.id}`, r.name);
  return names;
}

export const policyRoutes: Routes = (app, { ctx }) => {
  const viewer = { preHandler: requireRole(ctx, 'viewer') };
  const admin = { preHandler: requireRole(ctx, 'admin') };

  const present = async (ids?: string[]) => {
    const policies = await ctx.db
      .select()
      .from(escalationPolicies)
      .where(ids ? inArray(escalationPolicies.id, ids) : undefined)
      .orderBy(asc(escalationPolicies.name));
    if (!policies.length) return [];
    const pIds = policies.map((p) => p.id);
    const steps = await ctx.db.select().from(escalationSteps).where(inArray(escalationSteps.policyId, pIds)).orderBy(asc(escalationSteps.position));
    const svcs = await ctx.db
      .select({ id: services.id, name: services.name, policyId: services.escalationPolicyId })
      .from(services)
      .where(inArray(services.escalationPolicyId, pIds));
    const names = await targetNames(ctx.db, steps.flatMap((s) => s.targets));
    return policies.map((p) => ({
      ...p,
      steps: steps
        .filter((s) => s.policyId === p.id)
        .map((s) => ({
          id: s.id,
          position: s.position,
          delayMinutes: s.delayMinutes,
          targets: s.targets.map((t) => ({ ...t, name: names.get(`${t.type}:${t.id}`) ?? null })),
        })),
      services: svcs.filter((s) => s.policyId === p.id).map((s) => ({ id: s.id, name: s.name })),
    }));
  };

  const validateTargets = async (steps: z.infer<typeof policySchema>['steps']) => {
    const all = (steps ?? []).flatMap((s) => s.targets);
    const names = await targetNames(ctx.db, all);
    const missing = all.filter((t) => !names.has(`${t.type}:${t.id}`));
    if (missing.length) throw badRequest(`Unknown escalation target(s): ${missing.map((t) => `${t.type} ${t.id}`).join(', ')}`);
  };

  const writeSteps = async (policyId: string, steps: NonNullable<z.infer<typeof policySchema>['steps']>) => {
    await ctx.db.delete(escalationSteps).where(eq(escalationSteps.policyId, policyId));
    if (steps.length) {
      await ctx.db.insert(escalationSteps).values(steps.map((s, i) => ({ policyId, position: i, delayMinutes: s.delayMinutes, targets: s.targets })));
    }
  };

  app.get('/escalation-policies', viewer, async () => present());

  app.get('/escalation-policies/:id', viewer, async (req) => {
    const [p] = await present([pid(req)]);
    if (!p) throw notFound('Escalation policy');
    return p;
  });

  app.post('/escalation-policies', admin, async (req) => {
    const body = parse(policySchema, req.body);
    await validateTargets(body.steps);
    const [p] = await ctx.db
      .insert(escalationPolicies)
      .values({ name: body.name, description: body.description ?? '', repeat: body.repeat ?? 0 })
      .returning();
    await writeSteps(p!.id, body.steps ?? []);
    await audit(ctx, req, 'create', 'escalation_policy', p!.id, { name: p!.name });
    return (await present([p!.id]))[0];
  });

  app.put('/escalation-policies/:id', admin, async (req) => {
    const id = pid(req);
    const body = parse(policySchema, req.body);
    await validateTargets(body.steps);
    const [p] = await ctx.db
      .update(escalationPolicies)
      .set({ name: body.name, description: body.description ?? '', repeat: body.repeat ?? 0 })
      .where(eq(escalationPolicies.id, id))
      .returning();
    if (!p) throw notFound('Escalation policy');
    if (body.steps) await writeSteps(id, body.steps);
    await audit(ctx, req, 'update', 'escalation_policy', id);
    return (await present([id]))[0];
  });

  app.delete('/escalation-policies/:id', admin, async (req) => {
    const id = pid(req);
    const [p] = await ctx.db.delete(escalationPolicies).where(eq(escalationPolicies.id, id)).returning();
    if (!p) throw notFound('Escalation policy');
    await audit(ctx, req, 'delete', 'escalation_policy', id, { name: p.name });
    return { ok: true };
  });
};
