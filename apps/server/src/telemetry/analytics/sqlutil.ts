// Raw SQL helpers for product analytics. node-postgres and PGlite differ in how they return bigints,
// timestamps and json, so queries select epoch milliseconds and values are normalized here.
import { type SQL, sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';

export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}

export async function query<T>(ctx: Pick<Ctx, 'db'>, statement: SQL): Promise<T[]> {
  return rows<T>(await ctx.db.execute(statement));
}

export function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export const isoOf = (v: unknown): string => {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
};

export const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : isoOf(v));

export function jsonOf<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

/** A timestamptz parameter. */
export const tsParam = (ms: number): SQL => sql`${new Date(ms).toISOString()}::timestamptz`;

/** Epoch milliseconds of a timestamp expression, as float8. */
export const epochMs = (expr: SQL): SQL => sql`(extract(epoch from ${expr}) * 1000)::float8`;

export const andAll = (parts: SQL[]): SQL => (parts.length ? sql.join(parts, sql` and `) : sql`true`);
export const orAny = (parts: SQL[]): SQL => (parts.length ? sql`(${sql.join(parts, sql` or `)})` : sql`false`);

/** `%text%` for ILIKE with the wildcards in `text` escaped. */
export const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** A text[] parameter (values joined with a separator that cannot appear in them). */
export function textArray(values: string[]): SQL {
  const clean = values.map((v) => v.replace(/\u0001/g, ''));
  return sql`string_to_array(${clean.join('\u0001')}, ${'\u0001'})`;
}

/** A bigint[] parameter. */
export function bigintArray(values: number[]): SQL {
  return sql`string_to_array(${values.map((v) => Math.trunc(v)).join(',')}, ',')::bigint[]`;
}

/** Rows as one jsonb parameter, for `jsonb_to_recordset` bulk writes (one parameter per statement). */
export function jsonParam(value: unknown): SQL {
  return sql`${JSON.stringify(value)}::jsonb`;
}

/** Code-point order, for deterministic tie-breaks (results must not depend on row order). */
export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}
