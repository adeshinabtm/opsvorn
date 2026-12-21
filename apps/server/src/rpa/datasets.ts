// Datasets: typed tables bots read (loops, lookups) and write (append, upsert, update), with CSV
// import and export. Rows live in rpa_dataset_rows as JSON keyed by the dataset's unique column.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { rpaDatasetRows, rpaDatasets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import { coerceRow, RPA_LIMITS, type RpaColumnType, type RpaDatasetColumn } from '../shared/rpa';
import type { RpaPayloadDataset } from './protocol';

export type DatasetRecord = typeof rpaDatasets.$inferSelect;

// ---------------------------------------------------------------- CSV

/** Guesses the delimiter from the first line (comma, semicolon, tab or pipe). */
export function detectDelimiter(text: string): string {
  const first = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  let best = ',';
  let bestCount = 0;
  for (const d of [',', ';', '\t', '|']) {
    let count = 0;
    let quoted = false;
    for (const ch of first) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) count++;
    }
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/** RFC 4180 CSV: quoted fields (with doubled quotes and line breaks), CRLF or LF, an optional BOM. */
export function parseCsv(text: string, delimiter = detectDelimiter(text), maxRows = RPA_LIMITS.maxDatasetRows + 1): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let fieldStart = true;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStart = true;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      if (rows.length > maxRows) throw badRequest(`The file has more than ${maxRows - 1} rows`);
      row = [];
      field = '';
      fieldStart = true;
      continue;
    }
    field += ch;
    fieldStart = false;
  }
  if (quoted) throw badRequest('The file ends inside a quoted field');
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  if (rows.length > maxRows) throw badRequest(`The file has more than ${maxRows - 1} rows`);
  return rows;
}

const NUMBER_RE = /^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const BOOL_VALUES = new Set(['true', 'false', 'yes', 'no']);

/** Column types guessed from the values (number, boolean or date when every value fits). */
export function inferColumns(header: string[], rows: string[][]): RpaDatasetColumn[] {
  return header.map((name, i) => {
    const values = rows.map((r) => (r[i] ?? '').trim()).filter((v) => v !== '');
    let type: RpaColumnType = 'string';
    if (values.length) {
      if (values.every((v) => NUMBER_RE.test(v))) type = 'number';
      else if (values.every((v) => BOOL_VALUES.has(v.toLowerCase()))) type = 'boolean';
      else if (values.every((v) => DATE_RE.test(v) && !Number.isNaN(Date.parse(v)))) type = 'date';
    }
    return { name, type };
  });
}

/** One CSV cell. Text that a spreadsheet would run as a formula is prefixed with a quote. */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d[\d,]*(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns: string[], rows: Array<Record<string, unknown>>): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------- columns

const COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_ ]{0,59}$/;

export function checkColumns(columns: RpaDatasetColumn[], uniqueKey: string | null): void {
  if (columns.length > 100) throw badRequest('A dataset may have at most 100 columns');
  const seen = new Set<string>();
  for (const c of columns) {
    if (!COLUMN_RE.test(c.name)) throw badRequest(`Column "${c.name}" must start with a letter and use letters, digits, spaces and _`);
    if (seen.has(c.name)) throw badRequest(`Column "${c.name}" appears twice`);
    seen.add(c.name);
  }
  if (uniqueKey && !seen.has(uniqueKey)) throw badRequest(`The unique key "${uniqueKey}" is not a column`);
}

export function keyOf(uniqueKey: string | null, data: Record<string, unknown>): string | null {
  if (!uniqueKey) return null;
  const v = data[uniqueKey];
  return v === null || v === undefined || v === '' ? null : String(v);
}

// ---------------------------------------------------------------- rows

type Db = Ctx['db'] | Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];

export async function rowCount(db: Db, datasetId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(rpaDatasetRows).where(eq(rpaDatasetRows.datasetId, datasetId));
  return Number(r?.n ?? 0);
}

function rowError(index: number, err: unknown): string {
  return `Row ${index + 1}: ${err instanceof Error ? err.message : String(err)}`;
}

/** Converts rows to the column types; throws one 400 listing the first problems. */
export function coerceRows(ds: Pick<DatasetRecord, 'columns' | 'uniqueKey'>, rows: Array<Record<string, unknown>>, partial = false): Array<Record<string, unknown>> {
  const errors: string[] = [];
  const out: Array<Record<string, unknown>> = [];
  rows.forEach((row, i) => {
    try {
      const data = coerceRow(ds.columns, row, partial);
      if (ds.uniqueKey && (!partial || ds.uniqueKey in row) && keyOf(ds.uniqueKey, data) === null) throw new Error(`${ds.uniqueKey} (the unique key) is required`);
      out.push(data);
    } catch (err) {
      if (errors.length < 10) errors.push(rowError(i, err));
      else if (errors.length === 10) errors.push('…');
    }
  });
  if (errors.length) throw badRequest(errors.join('\n'));
  return out;
}

const CHUNK = 500;

/**
 * Imports rows: `append` adds them (rows whose key already exists are skipped), `replace` swaps the
 * whole content, `upsert` updates rows with the same key (only the columns given) and adds the rest.
 */
export async function importRows(
  ctx: Ctx,
  ds: DatasetRecord,
  input: Array<Record<string, unknown>>,
  mode: 'append' | 'replace' | 'upsert',
  partial = false,
): Promise<{ inserted: number; updated: number; skipped: number; total: number }> {
  if (mode === 'upsert' && !ds.uniqueKey) throw badRequest('Upsert needs a dataset with a unique key column');
  const rows = coerceRows(ds, input, mode === 'upsert' && partial);
  return ctx.mutex.run(`rpa-dataset:${ds.id}`, () =>
    ctx.db.transaction(async (tx) => {
    const existing = mode === 'replace' ? 0 : await rowCount(tx, ds.id);
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    if (mode === 'upsert') {
      const byKey = new Map<string, Record<string, unknown>>();
      for (const r of rows) {
        const key = keyOf(ds.uniqueKey, r)!;
        byKey.set(key, { ...(byKey.get(key) ?? {}), ...r });
      }
      const keys = [...byKey.keys()];
      const known = new Set<string>();
      for (let i = 0; i < keys.length; i += CHUNK) {
        const found = await tx
          .select({ key: rpaDatasetRows.key })
          .from(rpaDatasetRows)
          .where(and(eq(rpaDatasetRows.datasetId, ds.id), inArray(rpaDatasetRows.key, keys.slice(i, i + CHUNK))));
        for (const f of found) if (f.key !== null) known.add(f.key);
      }
      const fresh = [...byKey.entries()].filter(([k]) => !known.has(k));
      const changed = [...byKey.entries()].filter(([k]) => known.has(k));
      if (existing + fresh.length > RPA_LIMITS.maxDatasetRows) throw badRequest(`A dataset may hold at most ${RPA_LIMITS.maxDatasetRows} rows`);
      for (let i = 0; i < fresh.length; i += CHUNK) {
        const res = await tx
          .insert(rpaDatasetRows)
          .values(fresh.slice(i, i + CHUNK).map(([key, data]) => ({ datasetId: ds.id, key, data: fillColumns(ds.columns, data) })))
          .onConflictDoNothing()
          .returning({ id: rpaDatasetRows.id });
        inserted += res.length;
        skipped += Math.min(CHUNK, fresh.length - i) - res.length;
      }
      // Existing rows keep the columns the import does not set.
      for (let i = 0; i < changed.length; i += CHUNK) {
        const part = changed.slice(i, i + CHUNK).map(([key, data]) => ({ key, data }));
        await tx.execute(sql`update rpa_dataset_rows r set data = r.data || v.data, updated_at = now()
          from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as v(key text, data jsonb)
          where r.dataset_id = ${ds.id} and r.key = v.key`);
        updated += part.length;
      }
    } else {
      if (mode === 'replace') await tx.delete(rpaDatasetRows).where(eq(rpaDatasetRows.datasetId, ds.id));
      if (existing + rows.length > RPA_LIMITS.maxDatasetRows) throw badRequest(`A dataset may hold at most ${RPA_LIMITS.maxDatasetRows} rows`);
      const seen = new Set<string>();
      const unique: Array<Record<string, unknown>> = [];
      for (const r of rows) {
        const key = keyOf(ds.uniqueKey, r);
        if (key !== null) {
          if (seen.has(key)) {
            if (mode === 'replace') throw badRequest(`${ds.uniqueKey} "${key}" appears more than once`);
            skipped++;
            continue;
          }
          seen.add(key);
        }
        unique.push(r);
      }
      for (let i = 0; i < unique.length; i += CHUNK) {
        const part = unique.slice(i, i + CHUNK);
        const res = await tx
          .insert(rpaDatasetRows)
          .values(part.map((data) => ({ datasetId: ds.id, key: keyOf(ds.uniqueKey, data), data })))
          .onConflictDoNothing()
          .returning({ id: rpaDatasetRows.id });
        inserted += res.length;
        skipped += part.length - res.length;
      }
    }
    await tx.update(rpaDatasets).set({ updatedAt: sql`now()` }).where(eq(rpaDatasets.id, ds.id));
    return { inserted, updated, skipped, total: await rowCount(tx, ds.id) };
    }),
  );
}

function fillColumns(columns: RpaDatasetColumn[], data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of columns) out[c.name] = c.name in data ? data[c.name] : null;
  return out;
}

/**
 * Applies a row written by a run (a datasetWrite effect). The run already checked it against its
 * copy of the dataset; the store may have changed since, so conflicts are reported, not thrown.
 */
export async function applyRunWrite(ctx: Ctx, datasetId: string, mode: 'append' | 'upsert' | 'update', row: Record<string, unknown>): Promise<string | null> {
  const [ds] = await ctx.db.select().from(rpaDatasets).where(eq(rpaDatasets.id, datasetId));
  if (!ds) return 'The dataset no longer exists';
  let data: Record<string, unknown>;
  try {
    data = coerceRow(ds.columns, row, mode !== 'append');
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const key = keyOf(ds.uniqueKey, mode === 'append' ? data : { ...row, ...data });
  return ctx.mutex.run(`rpa-dataset:${ds.id}`, async () => {
    if (mode === 'update') {
      if (key === null) return `The row has no ${ds.uniqueKey ?? 'unique key'}`;
      const res = await ctx.db
        .update(rpaDatasetRows)
        .set({ data: sql`rpa_dataset_rows.data || ${JSON.stringify(data)}::jsonb`, updatedAt: sql`now()` })
        .where(and(eq(rpaDatasetRows.datasetId, ds.id), eq(rpaDatasetRows.key, key)))
        .returning({ id: rpaDatasetRows.id });
      await touch(ctx, ds.id);
      return res.length ? null : `No row of "${ds.name}" has ${ds.uniqueKey} = ${key}`;
    }
    if (mode === 'upsert' && key === null) return `The row has no ${ds.uniqueKey ?? 'unique key'}`;
    if ((await rowCount(ctx.db, ds.id)) >= RPA_LIMITS.maxDatasetRows) {
      if (mode === 'append') return `"${ds.name}" is full (${RPA_LIMITS.maxDatasetRows} rows)`;
      const res = await ctx.db
        .update(rpaDatasetRows)
        .set({ data: sql`rpa_dataset_rows.data || ${JSON.stringify(data)}::jsonb`, updatedAt: sql`now()` })
        .where(and(eq(rpaDatasetRows.datasetId, ds.id), eq(rpaDatasetRows.key, key!)))
        .returning({ id: rpaDatasetRows.id });
      await touch(ctx, ds.id);
      return res.length ? null : `"${ds.name}" is full (${RPA_LIMITS.maxDatasetRows} rows)`;
    }
    if (mode === 'append') {
      const res = await ctx.db.insert(rpaDatasetRows).values({ datasetId: ds.id, key, data }).onConflictDoNothing().returning({ id: rpaDatasetRows.id });
      await touch(ctx, ds.id);
      return res.length ? null : `"${ds.name}" already has a row with ${ds.uniqueKey} = ${key}`;
    }
    await ctx.db
      .insert(rpaDatasetRows)
      .values({ datasetId: ds.id, key, data: fillColumns(ds.columns, data) })
      .onConflictDoUpdate({
        target: [rpaDatasetRows.datasetId, rpaDatasetRows.key],
        set: { data: sql`rpa_dataset_rows.data || ${JSON.stringify(data)}::jsonb`, updatedAt: sql`now()` },
      });
    await touch(ctx, ds.id);
    return null;
  });
}

async function touch(ctx: Ctx, id: string): Promise<void> {
  await ctx.db.update(rpaDatasets).set({ updatedAt: sql`now()` }).where(eq(rpaDatasets.id, id));
}

/**
 * Re-types the stored rows for new columns (and a new unique key). Throws a 400 without changing
 * anything when a value does not fit its new type or keys collide.
 */
export async function migrateRows(ctx: Ctx, ds: DatasetRecord, columns: RpaDatasetColumn[], uniqueKey: string | null, renames: Record<string, string> = {}): Promise<void> {
  checkColumns(columns, uniqueKey);
  // New column name -> the old name whose values it takes over.
  const renamedFrom = new Map(Object.entries(renames).map(([from, to]) => [to, from]));
  await ctx.mutex.run(`rpa-dataset:${ds.id}`, async () => {
    const list = await ctx.db.select().from(rpaDatasetRows).where(eq(rpaDatasetRows.datasetId, ds.id)).orderBy(asc(rpaDatasetRows.id));
    const errors: string[] = [];
    const seen = new Set<string>();
    const updates: Array<{ id: number; key: string | null; data: Record<string, unknown> }> = [];
    list.forEach((r, i) => {
      try {
        const kept: Record<string, unknown> = {};
        for (const c of columns) {
          const from = renamedFrom.get(c.name);
          kept[c.name] = (from !== undefined ? r.data[from] : r.data[c.name]) ?? null;
        }
        const data = coerceRow(columns, kept);
        const key = keyOf(uniqueKey, data);
        if (uniqueKey) {
          if (key === null) throw new Error(`${uniqueKey} (the unique key) is empty`);
          if (seen.has(key)) throw new Error(`${uniqueKey} "${key}" appears more than once`);
          seen.add(key);
        }
        updates.push({ id: r.id, key, data });
      } catch (err) {
        if (errors.length < 10) errors.push(rowError(i, err));
      }
    });
    if (errors.length) throw badRequest(`The existing rows do not fit the new columns:\n${errors.join('\n')}`);
    await ctx.db.transaction(async (tx) => {
      // Keys are cleared first so a rename or re-key never trips the unique index halfway.
      if (uniqueKey !== ds.uniqueKey) await tx.update(rpaDatasetRows).set({ key: null }).where(eq(rpaDatasetRows.datasetId, ds.id));
      for (const u of updates) await tx.update(rpaDatasetRows).set({ key: u.key, data: u.data }).where(eq(rpaDatasetRows.id, u.id));
      await tx.update(rpaDatasets).set({ columns, uniqueKey, updatedAt: sql`now()` }).where(eq(rpaDatasets.id, ds.id));
    });
  });
}

/** The rows a run carries (at most maxDatasetRowsInRun, oldest first). */
export async function datasetForRun(ctx: Ctx, ds: DatasetRecord): Promise<RpaPayloadDataset> {
  const list = await ctx.db
    .select({ data: rpaDatasetRows.data })
    .from(rpaDatasetRows)
    .where(eq(rpaDatasetRows.datasetId, ds.id))
    .orderBy(asc(rpaDatasetRows.id))
    .limit(RPA_LIMITS.maxDatasetRowsInRun + 1);
  return {
    id: ds.id,
    name: ds.name,
    uniqueKey: ds.uniqueKey,
    columns: ds.columns,
    rows: list.slice(0, RPA_LIMITS.maxDatasetRowsInRun).map((r) => r.data),
    truncated: list.length > RPA_LIMITS.maxDatasetRowsInRun,
  };
}
