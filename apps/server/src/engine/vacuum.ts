// Embedded PGlite has no autovacuum. Without it the space of deleted rows (retention and pruning in
// every area) is never reused, the visibility map that index-only scans need goes stale and the
// planner works from old statistics. This applies Postgres' default autovacuum thresholds from
// pg_stat_user_tables, one table at a time so other queries run in between. Postgres needs none of it.
import { sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import type { Ctx } from './context';

interface TableStats {
  relname: string;
  live: number;
  dead: number;
  modified: number;
  inserted: number;
}

/** What autovacuum would do to a table with these statistics (its default thresholds). */
export function vacuumAction(t: Omit<TableStats, 'relname'>): 'vacuum' | 'analyze' | null {
  if (t.dead > 50 + 0.2 * t.live || t.inserted > 1000 + 0.2 * t.live) return 'vacuum';
  if (t.modified > 50 + 0.1 * t.live) return 'analyze';
  return null;
}

/** Vacuums or analyzes the tables that need it on PGlite; returns the tables it processed. */
export async function autovacuum(ctx: Ctx): Promise<string[]> {
  if (ctx.dbKind !== 'pglite') return [];
  const res = await ctx.db.execute(sql`
    select relname, n_live_tup::float8 as live, n_dead_tup::float8 as dead,
           n_mod_since_analyze::float8 as modified, n_ins_since_vacuum::float8 as inserted
    from pg_stat_user_tables where schemaname = 'public'
    order by n_dead_tup desc`);
  const done: string[] = [];
  for (const t of rows<TableStats>(res)) {
    const action = vacuumAction({ live: Number(t.live), dead: Number(t.dead), modified: Number(t.modified), inserted: Number(t.inserted) });
    if (!action) continue;
    const table = sql.identifier(t.relname);
    try {
      await ctx.db.execute(action === 'vacuum' ? sql`vacuum (analyze) ${table}` : sql`analyze ${table}`);
      done.push(t.relname);
    } catch (err) {
      ctx.log.warn(`autovacuum of ${t.relname} failed: ${(err as Error).message}`);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return done;
}
