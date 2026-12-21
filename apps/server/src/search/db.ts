// Raw-SQL helpers for search (both node-postgres and PGlite expose `.rows`).
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../engine/context';

export function rowsOf<T>(res: unknown): T[] {
  const r = res as { rows?: T[] } | T[];
  return Array.isArray(r) ? r : (r.rows ?? []);
}

export async function query<T>(ctx: Ctx, statement: SQL): Promise<T[]> {
  return rowsOf<T>(await ctx.db.execute(statement));
}

export const toDate = (v: unknown): Date | null => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

const presence = new WeakMap<Ctx, Map<string, { at: number; present: boolean }>>();

/** Whether a table exists (cached for a minute), for providers over optional areas' tables. */
export async function tableExists(ctx: Ctx, table: string): Promise<boolean> {
  let m = presence.get(ctx);
  if (!m) presence.set(ctx, (m = new Map()));
  const hit = m.get(table);
  if (hit && Date.now() - hit.at < 60_000) return hit.present;
  let present = false;
  try {
    const [row] = await query<{ t: string | null }>(ctx, sql`select to_regclass(${`public.${table}`})::text as t`);
    present = Boolean(row?.t);
  } catch {
    present = false;
  }
  m.set(table, { at: Date.now(), present });
  return present;
}
