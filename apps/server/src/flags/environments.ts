// Environment administration. Every flag has a config per environment; SDK keys belong to one.
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import { auditLog, flagChanges, flagEnvironments, flagExperiments, flagRollouts } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import { ENV_KEY_RE, type FlagEnvironment } from '../shared/flags';
import { seedEnvironmentConfigs, type FlagActor } from './changes';
import { flagStreams } from './stream';
import { forgetSdkKeys } from './keys';
import { listEnvironments, snapshotsChanged, toEnvironment } from './store';

export interface EnvironmentInput {
  key: string;
  name: string;
  color?: string;
  requireApproval?: boolean;
  production?: boolean;
  /** Start from a copy of this environment's targeting instead of every flag off. */
  copyFrom?: string | null;
}

export type EnvironmentPatch = Partial<Pick<FlagEnvironment, 'name' | 'color' | 'requireApproval' | 'production' | 'position'>>;

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

async function auditEnv(ctx: Ctx, actor: FlagActor, action: string, key: string | null, meta: Record<string, unknown> = {}): Promise<void> {
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action, entityType: 'flag_environment', entityId: key, meta });
}

export async function createEnvironment(ctx: Ctx, input: EnvironmentInput, actor: FlagActor): Promise<FlagEnvironment> {
  if (!ENV_KEY_RE.test(input.key)) throw badRequest('Environment keys use lowercase letters, digits and "-" (at most 32)');
  if (input.color && !COLOR_RE.test(input.color)) throw badRequest('Colors are hex values like #22c55e');
  const existing = await listEnvironments(ctx);
  if (existing.some((e) => e.key === input.key)) throw conflict(`An environment with the key "${input.key}" already exists`);
  if (existing.length >= 20) throw badRequest('At most 20 environments');
  if (input.copyFrom && !existing.some((e) => e.key === input.copyFrom)) throw badRequest(`Unknown environment to copy from: ${input.copyFrom}`);
  const [{ pos } = { pos: null }] = await ctx.db.select({ pos: max(flagEnvironments.position) }).from(flagEnvironments);
  const [row] = await ctx.db
    .insert(flagEnvironments)
    .values({
      key: input.key,
      name: input.name.trim() || input.key,
      color: input.color ?? '#71717a',
      requireApproval: input.requireApproval ?? false,
      production: input.production ?? false,
      position: (pos ?? -1) + 1,
    })
    .returning();
  await seedEnvironmentConfigs(ctx, input.key, input.copyFrom ?? null, actor);
  await auditEnv(ctx, actor, 'flag_environment.create', input.key, { copyFrom: input.copyFrom ?? null });
  const [fresh] = await ctx.db.select().from(flagEnvironments).where(eq(flagEnvironments.key, row!.key));
  return toEnvironment(fresh ?? row!);
}

export async function updateEnvironment(ctx: Ctx, key: string, patch: EnvironmentPatch, actor: FlagActor): Promise<FlagEnvironment> {
  const envs = await listEnvironments(ctx);
  const env = envs.find((e) => e.key === key);
  if (!env) throw notFound('Environment');
  if (patch.color !== undefined && !COLOR_RE.test(patch.color)) throw badRequest('Colors are hex values like #22c55e');
  const set: Partial<typeof flagEnvironments.$inferInsert> = {};
  if (patch.name !== undefined) set.name = patch.name.trim() || key;
  if (patch.color !== undefined) set.color = patch.color;
  if (patch.requireApproval !== undefined) set.requireApproval = patch.requireApproval;
  if (patch.production !== undefined) set.production = patch.production;
  if (patch.position !== undefined) set.position = patch.position;
  if (!Object.keys(set).length) return env;
  const [row] = await ctx.db.update(flagEnvironments).set(set).where(eq(flagEnvironments.key, key)).returning();
  await auditEnv(ctx, actor, 'flag_environment.update', key, { fields: Object.keys(set) });
  return toEnvironment(row!);
}

/** Deletes an environment with its flag configs and SDK keys (their streams end). */
export async function deleteEnvironment(ctx: Ctx, key: string, actor: FlagActor): Promise<void> {
  const envs = await listEnvironments(ctx);
  if (!envs.some((e) => e.key === key)) throw notFound('Environment');
  if (envs.length === 1) throw conflict('The last environment cannot be deleted');
  const [rollout] = await ctx.db
    .select({ id: flagRollouts.id })
    .from(flagRollouts)
    .where(and(eq(flagRollouts.envKey, key), inArray(flagRollouts.status, ['running', 'paused'])))
    .limit(1);
  if (rollout) throw conflict('A rollout is in progress in this environment; finish or roll it back first');
  const [experiment] = await ctx.db
    .select({ name: flagExperiments.name })
    .from(flagExperiments)
    .where(and(eq(flagExperiments.envKey, key), eq(flagExperiments.status, 'running')))
    .limit(1);
  if (experiment) throw conflict(`Experiment "${experiment.name}" runs in this environment; stop it first`);
  await ctx.db
    .update(flagChanges)
    .set({ status: 'cancelled', error: 'The environment was deleted' })
    .where(and(eq(flagChanges.envKey, key), inArray(flagChanges.status, ['pending', 'scheduled'])));
  await ctx.db.delete(flagEnvironments).where(eq(flagEnvironments.key, key));
  forgetSdkKeys(ctx);
  snapshotsChanged(ctx, [key]);
  for (const c of flagStreams(ctx).clients) if (c.env === key) c.res.end();
  await auditEnv(ctx, actor, 'flag_environment.delete', key);
}

/** Saves a new display order (keys not listed keep their relative order after the listed ones). */
export async function reorderEnvironments(ctx: Ctx, keys: string[], actor: FlagActor): Promise<FlagEnvironment[]> {
  const envs = await listEnvironments(ctx);
  const known = new Set(envs.map((e) => e.key));
  const order = [...keys.filter((k) => known.has(k)), ...envs.map((e) => e.key).filter((k) => !keys.includes(k))];
  await ctx.db.transaction(async (tx) => {
    for (const [i, k] of order.entries()) await tx.update(flagEnvironments).set({ position: i }).where(eq(flagEnvironments.key, k));
  });
  await auditEnv(ctx, actor, 'flag_environment.reorder', null, { order });
  return (await ctx.db.select().from(flagEnvironments).orderBy(asc(flagEnvironments.position), sql`${flagEnvironments.key}`)).map(toEnvironment);
}
