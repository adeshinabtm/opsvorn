// Helpers for raw SQL results: node-postgres and PGlite differ in how they return bigints,
// timestamps and json, so RUM queries select epoch milliseconds and normalize values here.
import { type SQL, sql } from 'drizzle-orm';

export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}

export function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export const isoOf = (ms: unknown): string => new Date(num(ms)).toISOString();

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

/** Epoch milliseconds of a timestamp column, as float8. */
export const epochMs = (col: string): SQL => sql.raw(`(extract(epoch from ${col}) * 1000)::float8`);

export const andAll = (parts: SQL[]): SQL => (parts.length ? sql.join(parts, sql` and `) : sql`true`);

/** `%text%` for ILIKE with the wildcards in `text` escaped. */
export const likePattern = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
