// Saved analyses: named insight, funnel, retention, paths and experiment queries that can be
// pinned to the overview and shared by link (`/product-analytics/<kind>?saved=<id>`).
import { sql } from 'drizzle-orm';
import { type AuthUser, hasRole } from '../../auth';
import type { Ctx } from '../../engine/context';
import { badRequest, forbidden, notFound } from '../../lib/util';
import { isoOf, jsonOf, jsonParam, query, strOrNull } from './sqlutil';
import type { SavedAnalysis, SavedKind } from './types';

export const SAVED_KINDS: SavedKind[] = ['insight', 'funnel', 'retention', 'paths', 'experiment'];
const MAX_QUERY_BYTES = 64 * 1024;

function savedRow(r: Record<string, unknown>): SavedAnalysis {
  return {
    id: String(r.id),
    kind: String(r.kind) as SavedKind,
    name: String(r.name),
    description: String(r.description ?? ''),
    query: jsonOf<Record<string, unknown>>(r.query, {}),
    pinned: Boolean(r.pinned),
    createdBy: strOrNull(r.created_by),
    createdByName: strOrNull(r.created_by_name),
    createdAt: isoOf(r.created_at),
    updatedAt: isoOf(r.updated_at),
  };
}

const SELECT = sql`select s.*, u.name as created_by_name from analytics_saved s left join users u on u.id = s.created_by`;

export async function listSaved(ctx: Pick<Ctx, 'db'>, opts: { kind?: SavedKind | null; pinned?: boolean } = {}): Promise<SavedAnalysis[]> {
  const where = [sql`true`];
  if (opts.kind) where.push(sql`s.kind = ${opts.kind}`);
  if (opts.pinned) where.push(sql`s.pinned`);
  const list = await query<Record<string, unknown>>(ctx, sql`${SELECT} where ${sql.join(where, sql` and `)} order by s.pinned desc, s.updated_at desc limit 500`);
  return list.map(savedRow);
}

export async function getSaved(ctx: Pick<Ctx, 'db'>, id: string): Promise<SavedAnalysis> {
  const [row] = await query<Record<string, unknown>>(ctx, sql`${SELECT} where s.id = ${id}`);
  if (!row) throw notFound('Saved analysis');
  return savedRow(row);
}

export interface SavedInput {
  kind: SavedKind;
  name: string;
  description?: string;
  query: Record<string, unknown>;
  pinned?: boolean;
}

function checkQuery(q: unknown): Record<string, unknown> {
  if (!q || typeof q !== 'object' || Array.isArray(q)) throw badRequest('The query must be an object');
  if (JSON.stringify(q).length > MAX_QUERY_BYTES) throw badRequest('The query is too large');
  return q as Record<string, unknown>;
}

export async function createSaved(ctx: Pick<Ctx, 'db'>, input: SavedInput, userId: string | null): Promise<SavedAnalysis> {
  if (!SAVED_KINDS.includes(input.kind)) throw badRequest('Unknown analysis kind');
  const name = input.name.trim().slice(0, 200);
  if (!name) throw badRequest('Name the analysis');
  const [row] = await query<{ id: string }>(
    ctx,
    sql`insert into analytics_saved (kind, name, description, query, pinned, created_by)
        values (${input.kind}, ${name}, ${(input.description ?? '').slice(0, 2000)}, ${jsonParam(checkQuery(input.query))}, ${input.pinned ?? false}, ${userId})
        returning id`,
  );
  return getSaved(ctx, row!.id);
}

/** Owners and admins may change or delete a saved analysis. */
function assertCanEdit(saved: SavedAnalysis, user: Pick<AuthUser, 'id' | 'role'>): void {
  if (saved.createdBy && saved.createdBy !== user.id && !hasRole(user, 'admin')) throw forbidden('Only the owner or an admin can change this analysis');
}

export async function updateSaved(ctx: Pick<Ctx, 'db'>, id: string, patch: Partial<Omit<SavedInput, 'kind'>>, user: Pick<AuthUser, 'id' | 'role'>): Promise<SavedAnalysis> {
  const cur = await getSaved(ctx, id);
  assertCanEdit(cur, user);
  const name = patch.name !== undefined ? patch.name.trim().slice(0, 200) : cur.name;
  if (!name) throw badRequest('Name the analysis');
  await ctx.db.execute(sql`
    update analytics_saved set name = ${name},
      description = ${patch.description !== undefined ? patch.description.slice(0, 2000) : cur.description},
      query = ${jsonParam(patch.query !== undefined ? checkQuery(patch.query) : cur.query)},
      pinned = ${patch.pinned ?? cur.pinned}, updated_at = now()
    where id = ${id}`);
  return getSaved(ctx, id);
}

export async function deleteSaved(ctx: Pick<Ctx, 'db'>, id: string, user: Pick<AuthUser, 'id' | 'role'>): Promise<void> {
  assertCanEdit(await getSaved(ctx, id), user);
  await ctx.db.execute(sql`delete from analytics_saved where id = ${id}`);
}
