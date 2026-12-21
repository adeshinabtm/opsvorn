// Small database helpers for the LLM modules.
import type { SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';

type Executor = Pick<Ctx['db'], 'execute'>;

/** Rows from `execute(sql…)` (node-postgres and PGlite both expose `.rows`). */
export async function rows<T = Record<string, unknown>>(db: Executor, statement: SQL): Promise<T[]> {
  const res = (await db.execute(statement)) as unknown as { rows?: T[] };
  return res.rows ?? [];
}

/** int8 / numeric values arrive as strings (node-postgres) or bigint (PGlite). */
export function num(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Timestamps arrive as Date (node-postgres) or string (PGlite, some expressions). */
export function ms(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return new Date(v.includes('T') || v.includes('Z') || v.includes('+') ? v : `${v}Z`).getTime();
  return 0;
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Microsecond-precise ISO timestamp (Date only keeps milliseconds). */
export function isoMicros(us: number): string {
  const msPart = Math.floor(us / 1000);
  const micros = Math.round(us - msPart * 1000);
  return `${new Date(msPart).toISOString().slice(0, 23)}${String(Math.min(999, micros)).padStart(3, '0')}Z`;
}

/** Postgres text[] literal for a single bind parameter. */
export function textArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}
