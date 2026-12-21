// Suppressions: logs matching a query never count for one rule (or for every rule), until expiry.
import { asc, eq } from 'drizzle-orm';
import { siemRules, siemSuppressions, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, notFound } from '../../lib/util';
import { tryParseSearch } from '../../shared/search';
import type { SiemSuppressionEntry } from '../../shared/siem';

export interface SuppressionInput {
  name: string;
  ruleId?: string | null;
  query: string;
  reason?: string;
  enabled?: boolean;
  /** Epoch ms; null: never expires. */
  expiresAt?: number | null;
}

async function check(ctx: Ctx, input: Partial<SuppressionInput>) {
  if (input.query !== undefined) {
    const { node, error } = tryParseSearch(input.query);
    if (error || !node) throw badRequest(`Invalid query: ${error?.message ?? 'empty'}`);
    if (node.type === 'all') throw badRequest('A suppression query must not match every log');
  }
  if (input.ruleId) {
    const [rule] = await ctx.db.select({ id: siemRules.id }).from(siemRules).where(eq(siemRules.id, input.ruleId));
    if (!rule) throw badRequest('Rule not found');
  }
}

export async function listSuppressions(ctx: Ctx): Promise<SiemSuppressionEntry[]> {
  const res = await ctx.db
    .select({ s: siemSuppressions, ruleName: siemRules.name, userName: users.name })
    .from(siemSuppressions)
    .leftJoin(siemRules, eq(siemRules.id, siemSuppressions.ruleId))
    .leftJoin(users, eq(users.id, siemSuppressions.createdBy))
    .orderBy(asc(siemSuppressions.name));
  return res.map(({ s, ruleName, userName }) => ({
    id: s.id,
    name: s.name,
    ruleId: s.ruleId,
    ruleName: ruleName ?? null,
    query: s.query,
    reason: s.reason,
    enabled: s.enabled,
    expiresAt: s.expiresAt ? s.expiresAt.toISOString() : null,
    createdBy: s.createdBy ? { id: s.createdBy, name: userName ?? '' } : null,
    createdAt: s.createdAt.toISOString(),
  }));
}

async function getSuppression(ctx: Ctx, id: string): Promise<SiemSuppressionEntry> {
  const found = (await listSuppressions(ctx)).find((s) => s.id === id);
  if (!found) throw notFound('Suppression');
  return found;
}

export async function createSuppression(ctx: Ctx, input: SuppressionInput, userId: string | null): Promise<SiemSuppressionEntry> {
  await check(ctx, input);
  const [row] = await ctx.db
    .insert(siemSuppressions)
    .values({
      name: input.name,
      ruleId: input.ruleId ?? null,
      query: input.query.trim(),
      reason: input.reason ?? '',
      enabled: input.enabled ?? true,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      createdBy: userId,
    })
    .returning({ id: siemSuppressions.id });
  return getSuppression(ctx, row!.id);
}

export async function updateSuppression(ctx: Ctx, id: string, input: Partial<SuppressionInput>): Promise<SiemSuppressionEntry> {
  await check(ctx, input);
  const set: Partial<typeof siemSuppressions.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.ruleId !== undefined) set.ruleId = input.ruleId;
  if (input.query !== undefined) set.query = input.query.trim();
  if (input.reason !== undefined) set.reason = input.reason;
  if (input.enabled !== undefined) set.enabled = input.enabled;
  if (input.expiresAt !== undefined) set.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  const res = await ctx.db.update(siemSuppressions).set(set).where(eq(siemSuppressions.id, id)).returning({ id: siemSuppressions.id });
  if (!res.length) throw notFound('Suppression');
  return getSuppression(ctx, id);
}

export async function deleteSuppression(ctx: Ctx, id: string): Promise<void> {
  const res = await ctx.db.delete(siemSuppressions).where(eq(siemSuppressions.id, id)).returning({ id: siemSuppressions.id });
  if (!res.length) throw notFound('Suppression');
}
