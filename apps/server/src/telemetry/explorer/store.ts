// Saved queries and editor history of the Data explorer. A saved query belongs to its owner and can
// be shared with everyone; only the owner or an admin changes it.
import { and, desc, eq, or } from 'drizzle-orm';
import { explorerHistory, explorerQueries } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { forbidden, notFound } from '../../lib/util';
import type { Role } from '../../shared/types';
import { hasRole } from '../../auth';

export type SavedQuery = typeof explorerQueries.$inferSelect;

export interface Who {
  id: string;
  role: Role;
}

export interface QueryInput {
  name: string;
  description?: string;
  sql: string;
  params?: Record<string, string>;
  view?: Record<string, unknown>;
  shared?: boolean;
}

export function canReadQuery(who: Who, q: Pick<SavedQuery, 'ownerId' | 'shared'>): boolean {
  return q.shared || q.ownerId === who.id || hasRole(who, 'admin');
}

export function canEditQuery(who: Who, q: Pick<SavedQuery, 'ownerId'>): boolean {
  return q.ownerId === who.id || hasRole(who, 'admin');
}

/** The caller's queries and everything shared, most recently changed first. */
export async function listQueries(ctx: Ctx, who: Who): Promise<SavedQuery[]> {
  return ctx.db
    .select()
    .from(explorerQueries)
    .where(hasRole(who, 'admin') ? undefined : or(eq(explorerQueries.ownerId, who.id), eq(explorerQueries.shared, true)))
    .orderBy(desc(explorerQueries.updatedAt))
    .limit(1000);
}

export async function getQuery(ctx: Ctx, who: Who, id: string): Promise<SavedQuery> {
  const [row] = await ctx.db.select().from(explorerQueries).where(eq(explorerQueries.id, id));
  if (!row || !canReadQuery(who, row)) throw notFound('Query');
  return row;
}

export async function createQuery(ctx: Ctx, who: Who, input: QueryInput): Promise<SavedQuery> {
  const [row] = await ctx.db
    .insert(explorerQueries)
    .values({
      name: input.name,
      description: input.description ?? '',
      sql: input.sql,
      params: input.params ?? {},
      view: input.view ?? {},
      shared: input.shared ?? false,
      ownerId: who.id,
    })
    .returning();
  return row!;
}

export async function updateQuery(ctx: Ctx, who: Who, id: string, patch: Partial<QueryInput>): Promise<SavedQuery> {
  const current = await getQuery(ctx, who, id);
  if (!canEditQuery(who, current)) throw forbidden('Only the owner or an admin can change this query');
  const [row] = await ctx.db
    .update(explorerQueries)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.sql !== undefined ? { sql: patch.sql } : {}),
      ...(patch.params !== undefined ? { params: patch.params } : {}),
      ...(patch.view !== undefined ? { view: patch.view } : {}),
      ...(patch.shared !== undefined ? { shared: patch.shared } : {}),
      updatedAt: new Date(),
    })
    .where(eq(explorerQueries.id, id))
    .returning();
  return row!;
}

export async function deleteQuery(ctx: Ctx, who: Who, id: string): Promise<SavedQuery> {
  const current = await getQuery(ctx, who, id);
  if (!canEditQuery(who, current)) throw forbidden('Only the owner or an admin can delete this query');
  await ctx.db.delete(explorerQueries).where(eq(explorerQueries.id, id));
  return current;
}

export async function listHistory(ctx: Ctx, userId: string, limit = 100) {
  return ctx.db
    .select()
    .from(explorerHistory)
    .where(eq(explorerHistory.userId, userId))
    .orderBy(desc(explorerHistory.createdAt))
    .limit(Math.min(200, Math.max(1, limit)));
}

export async function clearHistory(ctx: Ctx, userId: string, id?: string): Promise<void> {
  await ctx.db.delete(explorerHistory).where(id ? and(eq(explorerHistory.userId, userId), eq(explorerHistory.id, id)) : eq(explorerHistory.userId, userId));
}
