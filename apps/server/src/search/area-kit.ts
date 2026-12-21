// Helpers shared by the product-area search providers (providers-areas.ts, providers-platform.ts):
// plain-SQL loaders that return nothing while an area's table is absent.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../engine/context';
import { query, tableExists } from './db';
import { ownersFromTags } from './teams';
import { escapeLike } from './text';
import type { BadgeTone, SearchBadge } from './types';

export interface LoadOpts {
  since?: Date;
  words?: string[];
  limit: number;
}

export const badge = (label: string, tone: BadgeTone = 'neutral'): SearchBadge => ({ label, tone });
export const clip = (s: string | null | undefined, n = 160) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
export const joinParts = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export const owners = (tags: unknown, team?: string | null) => [...new Set([...ownersFromTags(strings(tags)), ...(team ? ownersFromTags({ team }) : [])])];

/** `where` clause: changed after `since` (on `changed`) and every word in one of `cols`. */
export function whereOf(o: LoadOpts, changed: SQL, cols: SQL[], extra: SQL[] = []): SQL {
  const conds = [...extra];
  if (o.since) conds.push(sql`${changed} > ${o.since.toISOString()}::timestamptz`);
  for (const w of o.words ?? []) {
    const like = `%${escapeLike(w)}%`;
    conds.push(sql`(${sql.join(
      cols.map((c) => sql`${c} ilike ${like}`),
      sql` or `,
    )})`);
  }
  return conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
}

export async function load<R>(ctx: Ctx, table: string, statement: () => SQL): Promise<R[]> {
  if (!(await tableExists(ctx, table))) return [];
  return query<R>(ctx, statement());
}

/** `["a", "b"]` or `{"team": "x"}` as strings ("k:v" for objects). */
export const tagList = (v: unknown): string[] =>
  Array.isArray(v)
    ? strings(v)
    : v && typeof v === 'object'
      ? Object.entries(v as Record<string, unknown>).map(([k, x]) => (typeof x === 'string' && x ? `${k}:${x}` : k))
      : [];

export const SEVERITY_TONE: Record<string, BadgeTone> = { critical: 'error', high: 'error', medium: 'warn', low: 'info', info: 'neutral' };
export const SEVERITY_BOOST: Record<string, number> = { critical: 0.04, high: 0.03, medium: 0.01 };

/** Tables a pasted UUID is looked up in (the `uuid` matcher), besides the base ones. */
export interface AreaUuidSource {
  type: string;
  table: string;
  label: string;
  icon: string;
  /** Selects `type, id, title, extra` for the id. */
  select(id: string): SQL;
  url(row: { id: string; extra: string | null }): string;
}
