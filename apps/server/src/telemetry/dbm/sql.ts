// Small database helpers for Database Monitoring.
import { sql, type SQL } from 'drizzle-orm';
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

export function msOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : ms(v);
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

/** A timestamptz bind parameter. */
export function at(t: number): SQL {
  return sql`${new Date(t).toISOString()}::timestamptz`;
}

/** jsonb bind parameter. */
export function jsonb(value: unknown): SQL {
  return sql`${JSON.stringify(value)}::jsonb`;
}

export function strArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v.startsWith('{') && v.endsWith('}')) {
    const inner = v.slice(1, -1);
    if (!inner) return [];
    return inner.split(',').map((s) => s.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1'));
  }
  return [];
}

export function obj<T = Record<string, unknown>>(v: unknown, fallback: T): T {
  if (v && typeof v === 'object') return v as T;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** Bucket size for a range: aims for about `points` buckets, rounded to a friendly step. */
export function stepFor(from: number, to: number, points = 120, min = 60_000): number {
  const raw = Math.max(min, (to - from) / points);
  const steps = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000];
  return steps.find((s) => s >= raw) ?? 86_400_000;
}
