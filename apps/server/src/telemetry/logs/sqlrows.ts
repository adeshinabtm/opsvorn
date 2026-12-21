/** Rows of a raw `db.execute` result (node-postgres and PGlite both expose `rows`). */
export function rows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}
