// Small SQL plumbing for the SLO engine (node-postgres and PGlite both return `.rows`).
import type { SQL } from 'drizzle-orm';
import type { Ctx } from '../engine/context';

export type SloDb = Pick<Ctx, 'db'>;

export async function rows<T>(ctx: SloDb, statement: SQL): Promise<T[]> {
  const res = (await ctx.db.execute(statement)) as unknown as { rows?: T[] };
  return res.rows ?? [];
}

/** bigint, numeric and float columns arrive as numbers, strings or bigints depending on the driver. */
export function n(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
}

export function nOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : null;
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
