// Named progress cursors of the error-tracking loops (deploy sync, alerts, webhooks, logs, pull sources).
import { eq } from 'drizzle-orm';
import { etCursors } from '../../db/schema';
import type { Ctx } from '../../engine/context';

export async function getCursor(ctx: Pick<Ctx, 'db'>, name: string): Promise<string | null> {
  const [row] = await ctx.db.select({ value: etCursors.value }).from(etCursors).where(eq(etCursors.name, name));
  return row?.value ?? null;
}

export async function setCursor(ctx: Pick<Ctx, 'db'>, name: string, value: string): Promise<void> {
  await ctx.db
    .insert(etCursors)
    .values({ name, value })
    .onConflictDoUpdate({ target: etCursors.name, set: { value, updatedAt: new Date() } });
}

/** JSON-valued cursor (null when missing or unreadable). */
export async function getJsonCursor<T>(ctx: Pick<Ctx, 'db'>, name: string): Promise<T | null> {
  const raw = await getCursor(ctx, name);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export const setJsonCursor = (ctx: Pick<Ctx, 'db'>, name: string, value: unknown) => setCursor(ctx, name, JSON.stringify(value));
