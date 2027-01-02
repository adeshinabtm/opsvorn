import type { Ctx } from '../../engine/context';
import { queryError, readTimeout, withDbTimeout } from '../../db/lanes';
import { sql } from 'drizzle-orm';

/** The operational pool also guards other reads; this transaction adds PostgreSQL's own deadline to searches. */
export async function searchTimeout<T>(ctx: Ctx, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  const timeout = readTimeout();
  if (ctx.dbKind !== 'postgres' || timeout === 0) return run(ctx);
  try {
    return await ctx.db.transaction(async (db) => {
      await db.execute(sql`select set_config('statement_timeout', ${String(timeout)}, true)`);
      return run({ ...ctx, db });
    }, { accessMode: 'read only' });
  } catch (error) {
    throw queryError(error);
  }
}

/** Shared charts must not bind their work to a viewer's transaction; the pool cancels each read at this deadline. */
export async function chartTimeout<T>(ctx: Ctx, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  try { return await withDbTimeout(readTimeout(), () => run(ctx)); }
  catch (error) { throw queryError(error); }
}
