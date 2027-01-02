import { sql, type SQL } from 'drizzle-orm';
import { dbTransaction } from '../db/lanes';
import type { Ctx } from '../engine/context';

export const CHART_GROUP_PROBE_ROWS = 50_000;
export const CHART_GROUP_PROBE_LIMIT = 256;

const names = (groups: SQL[]) => groups.map((_, i) => sql.raw(`g${i}`));
const list = (items: SQL[]) => sql.join(items, sql`, `);
const textArray = (values: string[]) => sql`array(select jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

/** Sample newest rows in the range before filtering; rare filters cannot turn this into a full scan. */
export async function chartManyGroups(ctx: Ctx, opts: { table: SQL; where: SQL; range: SQL; time: SQL; tie?: SQL; groups: SQL[]; known: boolean }): Promise<boolean> {
  if (opts.known || !opts.groups.length) return false;
  const fields = names(opts.groups);
  const selected = opts.groups.map((g, i) => sql`md5(${g}) as ${fields[i]}`);
  const recent = sql`select * from ${opts.table} where ${opts.range}
    order by ${opts.time} desc${opts.tie ? sql`, ${opts.tie} desc` : sql``} limit ${CHART_GROUP_PROBE_ROWS}`;
  const res = await ctx.db.execute<{ n: number }>(sql`/* chart group probe */ select count(*)::int as n from
    (select distinct ${list(fields)} from (select ${list(selected)} from (${recent}) ${opts.table} where ${opts.where}) sampled
      limit ${CHART_GROUP_PROBE_LIMIT + 1}) groups`);
  return Number(res.rows[0]?.n ?? 0) > CHART_GROUP_PROBE_LIMIT;
}

/** Matches only the selected groups, without PostgreSQL's nested ORs for a large top list. */
export function chartGroupFilter(groups: SQL[], values: string[][]): SQL {
  if (!values.length) return sql`false`;
  if (groups.length === 1) return sql`${groups[0]} = any(${textArray(values.map((v) => v[0]!))})`;
  const fields = names(groups);
  const arrays = groups.map((_, i) => textArray(values.map((v) => v[i]!)));
  return sql`exists (select 1 from unnest(${list(arrays)}) as k(${list(fields)})
    where ${sql.join(groups.map((g, i) => sql`${g} = k.${fields[i]}`), sql` and `)})`;
}

/** The client maps PostgreSQL's 53400 to a public 503; Drizzle can wrap it once more. */
export function chartTempFileError(err: unknown): boolean {
  const seen = new Set<unknown>();
  while (err && typeof err === 'object' && !seen.has(err)) {
    seen.add(err);
    const e = err as { code?: string; message?: string; cause?: unknown };
    if (e.code === '53400' || /temp_file_limit|temporary file size|workspace temporary storage limit/i.test(e.message ?? '')) return true;
    err = e.cause;
  }
  return false;
}

/** A failed single scan must not abort a caller's read-only transaction before the two-scan fallback. */
export async function chartAttempt<T>(ctx: Ctx, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  if (ctx.dbKind === 'postgres' && dbTransaction()?.active) return ctx.db.transaction((db) => run({ ...ctx, db }));
  return run(ctx);
}
