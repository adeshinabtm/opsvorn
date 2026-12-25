import { asc, eq } from 'drizzle-orm';
import { correlationRules } from '../db/schema';
import type { Ctx } from '../engine/context';
import type { CorrelationRule } from '../shared/correlation';

const TTL_MS = 5_000;
const caches = new WeakMap<Ctx, { at: number; rules: CorrelationRule[] }>();

export const presentRule = (r: typeof correlationRules.$inferSelect): CorrelationRule => ({
  id: r.id,
  name: r.name,
  description: r.description,
  enabled: r.enabled,
  position: r.position,
  matchMode: r.matchMode as CorrelationRule['matchMode'],
  conditions: r.conditions,
  link: r.link as CorrelationRule['link'],
  fields: r.fields,
  members: r.members,
  windowMinutes: r.windowMinutes,
  paging: r.paging as CorrelationRule['paging'],
  source: r.source as CorrelationRule['source'],
  hits: r.hits,
  lastMatchedAt: r.lastMatchedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

/** All rules in the order they are tried. */
export const listRules = async (ctx: Ctx): Promise<CorrelationRule[]> =>
  (await ctx.db.select().from(correlationRules).orderBy(asc(correlationRules.position), asc(correlationRules.createdAt))).map(presentRule);

export function invalidateCorrelationRules(ctx: Ctx): void {
  caches.delete(ctx);
}

export async function enabledRules(ctx: Ctx): Promise<CorrelationRule[]> {
  const known = caches.get(ctx);
  if (known && Date.now() - known.at < TTL_MS) return known.rules;
  const rules = (await ctx.db.select().from(correlationRules).where(eq(correlationRules.enabled, true)).orderBy(asc(correlationRules.position), asc(correlationRules.createdAt))).map(presentRule);
  caches.set(ctx, { at: Date.now(), rules });
  return rules;
}
