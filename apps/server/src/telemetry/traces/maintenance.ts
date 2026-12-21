// Table maintenance for embedded PGlite. Postgres keeps planner statistics and visibility maps fresh
// with autovacuum; PGlite has no autovacuum, so without this tables are never analyzed (the planner
// guesses row counts and picks sequential scans over large tables), index-only scans keep visiting the
// heap, and space freed by deletes is never reused. The loop applies autovacuum's default thresholds.
import { sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import type { Ctx } from '../../engine/context';

/** Tables of the traces area kept vacuumed and analyzed on PGlite. */
export const TRACE_TABLES = ['spans', 'apm_pending_links', 'apm_stats', 'apm_deps', 'apm_services', 'apm_versions', 'error_issues', 'error_stats'] as const;

/**
 * Statistics target used for ANALYZE (Postgres' default is 100). ANALYZE samples 300 × target rows and
 * blocks the single PGlite connection meanwhile; 20 keeps a run on ~1M spans around a second while the
 * row estimates stay accurate enough for the APM queries.
 */
export const MAINTENANCE_STATISTICS_TARGET = 20;

export interface TableActivity {
  table: string;
  /** pg_class.reltuples: -1 until the table was first vacuumed or analyzed. */
  reltuples: number;
  pages: number;
  deadTuples: number;
  insertedSinceVacuum: number;
  modifiedSinceAnalyze: number;
}

/** Autovacuum's default decisions (threshold + scale factor × rows) for one table. */
export function maintenancePlan(t: TableActivity): { vacuum: boolean; analyze: boolean } {
  const base = Math.max(0, t.reltuples);
  return {
    vacuum: t.deadTuples > 50 + 0.2 * base || t.insertedSinceVacuum > 1000 + 0.2 * base,
    analyze: (t.reltuples < 0 && t.pages > 0) || t.modifiedSinceAnalyze > 50 + 0.1 * base,
  };
}

/** Reads the activity counters of the given tables (missing tables are skipped). */
export async function tableActivity(ctx: Ctx, tables: readonly string[]): Promise<TableActivity[]> {
  if (!tables.length) return [];
  // PGlite accumulates activity counters per backend and publishes them only when asked to; the flush
  // happens once this statement completes, so the counters are read by the next one.
  if (ctx.dbKind === 'pglite') await ctx.db.execute(sql`select pg_stat_force_next_flush()`);
  const res = await ctx.db.execute(sql`
    select c.relname as "table", c.reltuples::float8 as reltuples,
      (pg_relation_size(c.oid) / current_setting('block_size')::int)::float8 as pages,
      coalesce(s.n_dead_tup, 0)::float8 as dead, coalesce(s.n_ins_since_vacuum, 0)::float8 as ins, coalesce(s.n_mod_since_analyze, 0)::float8 as mods
    from pg_class c
    left join pg_stat_user_tables s on s.relid = c.oid
    where c.oid in (${sql.join(
      tables.map((t) => sql`to_regclass(${t})`),
      sql`, `,
    )})`);
  return rows<{ table: string; reltuples: number; pages: number; dead: number; ins: number; mods: number }>(res).map((r) => ({
    table: r.table,
    reltuples: Number(r.reltuples),
    pages: Number(r.pages),
    deadTuples: Number(r.dead),
    insertedSinceVacuum: Number(r.ins),
    modifiedSinceAnalyze: Number(r.mods),
  }));
}

export interface MaintenanceResult {
  vacuumed: string[];
  analyzed: string[];
}

/**
 * Vacuums and analyzes the given tables when autovacuum would (PGlite only; a no-op on Postgres).
 * Table names must be plain identifiers of existing tables (they are not user input).
 */
export async function maintainTables(ctx: Ctx, tables: readonly string[]): Promise<MaintenanceResult> {
  const out: MaintenanceResult = { vacuumed: [], analyzed: [] };
  if (ctx.dbKind !== 'pglite') return out;
  for (const t of tables) if (!/^[a-z_][a-z0-9_]*$/.test(t)) throw new Error(`invalid table name: ${t}`);
  for (const activity of await tableActivity(ctx, tables)) {
    const plan = maintenancePlan(activity);
    const name = sql.raw(activity.table);
    // VACUUM cannot run inside a transaction block; it also refreshes the visibility map that
    // index-only scans rely on.
    if (plan.vacuum) {
      await ctx.db.execute(sql`vacuum ${name}`);
      out.vacuumed.push(activity.table);
    }
    if (plan.analyze) {
      await ctx.db.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local default_statistics_target = ${MAINTENANCE_STATISTICS_TARGET}`));
        await tx.execute(sql`analyze ${name}`);
      });
      out.analyzed.push(activity.table);
    }
  }
  return out;
}

/** Maintenance pass over the traces tables (see tracesRuntime). */
export function maintainTraceTables(ctx: Ctx): Promise<MaintenanceResult> {
  return maintainTables(ctx, TRACE_TABLES);
}
