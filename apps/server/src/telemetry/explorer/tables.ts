// User tables of the Data explorer: reference tables uploaded as CSV (`reference.<name>`) and
// materialized views (`views.<name>`), the stored result of a query refreshed on a schedule. Both
// keep their rows as JSON arrays in explorer_reference_rows. Views are computed with the rights of
// a plain viewer (no audit log, no private incidents) because everyone can read them.
import { and, asc, eq, lte } from 'drizzle-orm';
import { explorerReferenceRows, explorerReferenceTables } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, errorMessage } from '../../lib/util';
import type { UserTableColumn, UserSchema } from './catalog';
import { columnName, typedCsv, uniqueNames } from './csv';
import { NIL_UUID, runSqlQuery } from './execute';
import { MAX_LIMIT } from './compiler';

export type UserTableRow = typeof explorerReferenceTables.$inferSelect;

export const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const INSERT_CHUNK = 500;
export const MIN_REFRESH_MINUTES = 5;

export function checkTableName(name: string): string {
  if (!NAME_RE.test(name)) throw badRequest('Names start with a letter and use lower-case letters, digits and underscores (at most 63)');
  return name;
}

async function nameTaken(ctx: Ctx, schema: UserSchema, name: string, exceptId?: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: explorerReferenceTables.id })
    .from(explorerReferenceTables)
    .where(and(eq(explorerReferenceTables.schema, schema), eq(explorerReferenceTables.name, name)));
  return !!row && row.id !== exceptId;
}

type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];

async function replaceRows(tx: Tx, tableId: string, rows: unknown[][]): Promise<void> {
  await tx.delete(explorerReferenceRows).where(eq(explorerReferenceRows.tableId, tableId));
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await tx.insert(explorerReferenceRows).values(rows.slice(i, i + INSERT_CHUNK).map((data, k) => ({ tableId, rowNum: i + k + 1, data })));
  }
}

export interface CsvUpload {
  name: string;
  description?: string;
  csv: string;
  types?: Record<string, UserTableColumn['type']>;
  /** Replace the rows of an existing table with the same name. */
  replace?: boolean;
}

/** Creates (or replaces) a reference table from CSV text. */
export async function uploadReferenceTable(ctx: Ctx, input: CsvUpload, ownerId: string | null): Promise<UserTableRow> {
  const name = checkTableName(input.name);
  let table;
  try {
    table = typedCsv(input.csv, input.types);
  } catch (err) {
    throw badRequest(`Could not read the CSV: ${errorMessage(err)}`);
  }
  const [existing] = await ctx.db
    .select()
    .from(explorerReferenceTables)
    .where(and(eq(explorerReferenceTables.schema, 'reference'), eq(explorerReferenceTables.name, name)));
  if (existing && !input.replace) throw conflict(`reference.${name} already exists`);
  return ctx.db.transaction(async (tx) => {
    const values = { columns: table.columns, rowCount: table.rows.length, updatedAt: new Date(), ...(input.description !== undefined ? { description: input.description } : {}) };
    const [row] = existing
      ? await tx.update(explorerReferenceTables).set(values).where(eq(explorerReferenceTables.id, existing.id)).returning()
      : await tx
          .insert(explorerReferenceTables)
          .values({ schema: 'reference', name, ownerId, ...values })
          .returning();
    await replaceRows(tx, row!.id, table.rows);
    return row!;
  });
}

export async function getUserTable(ctx: Ctx, id: string): Promise<UserTableRow | undefined> {
  const [row] = await ctx.db.select().from(explorerReferenceTables).where(eq(explorerReferenceTables.id, id));
  return row;
}

export async function previewRows(ctx: Ctx, id: string, limit = 100): Promise<unknown[][]> {
  const list = await ctx.db
    .select({ data: explorerReferenceRows.data })
    .from(explorerReferenceRows)
    .where(eq(explorerReferenceRows.tableId, id))
    .orderBy(asc(explorerReferenceRows.rowNum))
    .limit(limit);
  return list.map((r) => r.data);
}

export interface ViewInput {
  name: string;
  description?: string;
  sql: string;
  params?: Record<string, string>;
  rangeMinutes?: number | null;
  refreshMinutes: number;
}

export async function createView(ctx: Ctx, input: ViewInput, ownerId: string | null): Promise<UserTableRow> {
  const name = checkTableName(input.name);
  if (await nameTaken(ctx, 'views', name)) throw conflict(`views.${name} already exists`);
  const [row] = await ctx.db
    .insert(explorerReferenceTables)
    .values({
      schema: 'views',
      name,
      description: input.description ?? '',
      sql: input.sql,
      params: input.params ?? {},
      rangeMinutes: input.rangeMinutes ?? null,
      refreshMinutes: Math.max(MIN_REFRESH_MINUTES, input.refreshMinutes),
      nextRefreshAt: new Date(),
      ownerId,
    })
    .returning();
  return row!;
}

export async function updateUserTable(ctx: Ctx, row: UserTableRow, patch: Partial<ViewInput>): Promise<UserTableRow> {
  const name = patch.name !== undefined ? checkTableName(patch.name) : row.name;
  if (name !== row.name && (await nameTaken(ctx, row.schema as UserSchema, name, row.id))) throw conflict(`${row.schema}.${name} already exists`);
  const isView = row.schema === 'views';
  const [updated] = await ctx.db
    .update(explorerReferenceTables)
    .set({
      name,
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(isView && patch.sql !== undefined ? { sql: patch.sql, nextRefreshAt: new Date() } : {}),
      ...(isView && patch.params !== undefined ? { params: patch.params } : {}),
      ...(isView && patch.rangeMinutes !== undefined ? { rangeMinutes: patch.rangeMinutes } : {}),
      ...(isView && patch.refreshMinutes !== undefined ? { refreshMinutes: Math.max(MIN_REFRESH_MINUTES, patch.refreshMinutes) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(explorerReferenceTables.id, row.id))
    .returning();
  return updated!;
}

export async function deleteUserTable(ctx: Ctx, id: string): Promise<void> {
  await ctx.db.delete(explorerReferenceTables).where(eq(explorerReferenceTables.id, id));
}

const VIEW_TYPE: Record<string, UserTableColumn['type']> = { number: 'number', text: 'text', bool: 'bool', timestamp: 'timestamp', json: 'json', uuid: 'text', interval: 'text' };

/** Runs a view's query and stores the result as its rows. */
export async function refreshView(ctx: Ctx, view: UserTableRow, now = Date.now()): Promise<UserTableRow> {
  const next = new Date(now + Math.max(MIN_REFRESH_MINUTES, view.refreshMinutes ?? 60) * 60_000);
  try {
    const result = await runSqlQuery(ctx, {
      sql: view.sql ?? '',
      params: view.params,
      ...(view.rangeMinutes ? { from: now - view.rangeMinutes * 60_000, to: now } : {}),
      limit: MAX_LIMIT,
      role: 'viewer',
      userId: NIL_UUID,
      source: 'view',
      entityId: view.id,
      queueMs: 60_000,
      timeoutMs: 120_000,
      now,
    });
    const names = uniqueNames(result.columns.map((c, i) => columnName(c.name, i)));
    const columns = result.columns.map((c, i) => ({ name: names[i]!, type: VIEW_TYPE[c.type] ?? 'text' }));
    const rows = result.rows.map((r) => r.map((v, i) => (columns[i]!.type === 'text' && v !== null && typeof v !== 'string' ? String(v) : v)));
    return await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .update(explorerReferenceTables)
        .set({ columns, rowCount: rows.length, refreshedAt: new Date(now), nextRefreshAt: next, lastError: null, updatedAt: new Date() })
        .where(eq(explorerReferenceTables.id, view.id))
        .returning();
      await replaceRows(tx, view.id, rows);
      return row ?? view;
    });
  } catch (err) {
    const [row] = await ctx.db
      .update(explorerReferenceTables)
      .set({ nextRefreshAt: next, lastError: errorMessage(err).slice(0, 1000), updatedAt: new Date() })
      .where(eq(explorerReferenceTables.id, view.id))
      .returning();
    return row ?? view;
  }
}

/** Refreshes the views that are due (runtime loop). */
export async function refreshDueViews(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(explorerReferenceTables)
    .where(and(eq(explorerReferenceTables.schema, 'views'), lte(explorerReferenceTables.nextRefreshAt, new Date(now))))
    .orderBy(asc(explorerReferenceTables.nextRefreshAt))
    .limit(10);
  for (const v of due) await refreshView(ctx, v, now);
  return due.length;
}
