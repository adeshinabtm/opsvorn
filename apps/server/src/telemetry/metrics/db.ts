// Shared plumbing for the metrics store and query engine.
import type { SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';

export type MetricsDb = Pick<Ctx, 'db'>;

/** Rows from `db.execute(sql…)` (node-postgres and PGlite both expose `.rows`). */
export async function query<T>(ctx: MetricsDb, statement: SQL): Promise<T[]> {
  const res = (await ctx.db.execute(statement)) as unknown as { rows?: T[] };
  return res.rows ?? [];
}

/** int8 / numeric columns arrive as strings (node-postgres) or bigint (PGlite). */
export function num(v: unknown): number {
  if (v === null || v === undefined) return 0;
  return typeof v === 'number' ? v : Number(v);
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Comma-joined integers for `string_to_array($1, ',')::bigint[]` (one parameter for any list size). */
export function idList(ids: Iterable<number>): string {
  return [...ids].map((n) => String(Math.trunc(n))).join(',');
}

/** A small LRU map (insertion order = recency). */
export class Lru<K, V> {
  private map = new Map<K, V>();

  constructor(private readonly max: number) {}

  get(key: K): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: K, value: V) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value as K);
  }

  delete(key: K) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

/** Per-database state (tests run several in-memory databases in one process). */
const perDb = new WeakMap<object, Map<string, unknown>>();

export function dbState<T>(ctx: MetricsDb, key: string, init: () => T): T {
  let m = perDb.get(ctx.db);
  if (!m) {
    m = new Map();
    perDb.set(ctx.db, m);
  }
  if (!m.has(key)) m.set(key, init());
  return m.get(key) as T;
}
