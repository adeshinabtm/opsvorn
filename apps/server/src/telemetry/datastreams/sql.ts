// Small database helpers for the data streams modules.
import { getTableColumns, getTableName, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

/** Anything that runs a statement: the database or a transaction. */
export type Executor = { execute: (q: SQL) => Promise<unknown> };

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

/** Postgres text[] literal for a single bind parameter. */
export function textArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

/** Sketches and other jsonb values come back parsed (PGlite, node-postgres) or as text. */
export function jsonValue<T>(v: unknown, fallback: T): T {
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

/**
 * JSON for a jsonb parameter: NUL characters (rejected by Postgres) are dropped and lone surrogates
 * become U+FFFD. An escaped backslash is consumed as a unit so `\\u0000` written as text is left alone.
 */
export function jsonParam(value: unknown): string {
  return JSON.stringify(value).replace(/\\(\\|u0000|ud[89a-f][0-9a-f]{2})/g, (m, g: string) => (g === '\\' ? m : g === 'u0000' ? '' : '\\ufffd'));
}

/**
 * Multi-row insert through a single jsonb parameter (jsonb_to_recordset). The record's columns are named
 * after the row objects' keys, so rows are serialized as they are; omitted columns take their defaults.
 */
export function bulkInsert<T extends object>(table: PgTable, omit: readonly string[], suffix: string): (rows: T[]) => SQL {
  const columns = Object.entries(getTableColumns(table)).filter(([key]) => !omit.includes(key));
  const target = columns.map(([, c]) => `"${c.name}"`).join(', ');
  const select = columns.map(([key]) => `"${key}"`).join(', ');
  const record = columns.map(([key, c]) => `"${key}" ${c.getSQLType()}`).join(', ');
  const head = sql.raw(`insert into "${getTableName(table)}" as t (${target}) select ${select} from jsonb_to_recordset(`);
  const tail = sql.raw(`::jsonb) as r(${record}) ${suffix}`);
  return (part) => sql`${head}${jsonParam(part)}${tail}`;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;

export const floorTo = (t: number, step: number) => Math.floor(t / step) * step;
export const iso = (t: number) => new Date(t).toISOString();
