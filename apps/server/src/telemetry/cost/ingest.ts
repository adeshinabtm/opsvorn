// Billing export ingestion. Each file is decoded, parsed and mapped row by row, aggregated per day
// and stored under a staged import (nothing counts yet). Committing the import makes its rows
// visible and replaces the rows that earlier imports had for the same scopes (provider, billing
// account, billing period) and days, so re-importing a month-to-date export is idempotent.
import { Readable } from 'node:stream';
import { desc, eq, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { costImports, costItems, costSources } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, errorMessage, HttpError, notFound } from '../../lib/util';
import { COST_FORMAT_LABELS, type CostFormat, type CostImport, type CostImportScope } from '../../shared/cost';
import { runAllocation } from './allocation';
import { detectAnomalies } from './anomalies';
import { evaluateBudgets } from './budgets';
import { CsvError, CsvParser } from './csv';
import { decodeExport, DEFAULT_DECODE_LIMITS, type DecodeLimits, type DecodeStats } from './decode';
import { type CostRow, createMapper, detectFormat, missingColumns, RowError, type RowMapper } from './formats';
import { num } from './sqlbase';

/** Rows before the header that are skipped (title lines some portals add). */
const MAX_PREAMBLE = 10;
/** Distinct aggregated rows held in memory before they are written. */
const FLUSH_KEYS = 50_000;
const INSERT_CHUNK = 2_000;
const MAX_WARNINGS = 20;
const FETCH_TIMEOUT_MS = 15 * 60_000;
/** Staged imports older than this are abandoned uploads and get deleted. */
const STAGED_TTL_MS = 24 * 3_600_000;

type ImportRow = typeof costImports.$inferSelect;

export interface IngestOptions {
  format?: CostFormat | 'auto';
  fileName?: string;
  limits?: DecodeLimits;
}

export interface IngestFileResult {
  format: CostFormat;
  rowsRead: number;
  rowsSkipped: number;
  items: number;
  bytes: number;
  gzip: boolean;
}

export function toCostImport(row: ImportRow, sourceName: string | null = null): CostImport {
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceName,
    name: row.name,
    format: (row.format as CostFormat | null) ?? null,
    status: row.status as CostImport['status'],
    files: row.files,
    bytes: Number(row.bytes),
    rowsRead: row.rowsRead,
    rowsSkipped: row.rowsSkipped,
    itemsStored: row.itemsStored,
    scopes: row.scopes,
    total: row.total,
    currency: row.currency,
    firstDay: row.firstDay,
    lastDay: row.lastDay,
    warnings: row.warnings,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

export async function listImports(ctx: Ctx, limit = 100): Promise<CostImport[]> {
  const list = await ctx.db
    .select({ imp: costImports, sourceName: costSources.name })
    .from(costImports)
    .leftJoin(costSources, eq(costSources.id, costImports.sourceId))
    .orderBy(desc(costImports.createdAt))
    .limit(limit);
  return list.map((r) => toCostImport(r.imp, r.sourceName));
}

export async function getImport(ctx: Ctx, id: string): Promise<CostImport> {
  const [r] = await ctx.db
    .select({ imp: costImports, sourceName: costSources.name })
    .from(costImports)
    .leftJoin(costSources, eq(costSources.id, costImports.sourceId))
    .where(eq(costImports.id, id));
  if (!r) throw notFound('Import');
  return toCostImport(r.imp, r.sourceName);
}

export async function createImport(ctx: Ctx, input: { name: string; sourceId?: string | null; userId?: string | null }): Promise<string> {
  const [row] = await ctx.db
    .insert(costImports)
    .values({ name: input.name.trim().slice(0, 200) || 'Import', sourceId: input.sourceId ?? null, createdBy: input.userId ?? null })
    .returning({ id: costImports.id });
  return row!.id;
}

/** Marks an import failed and drops whatever rows it had stored. */
export async function failImport(ctx: Ctx, id: string, err: unknown): Promise<void> {
  await ctx.db.delete(costItems).where(eq(costItems.importId, id));
  await ctx.db
    .update(costImports)
    .set({ status: 'error', error: errorMessage(err).slice(0, 1000), itemsStored: 0, finishedAt: new Date() })
    .where(eq(costImports.id, id));
}

function unrecognized(want: CostFormat | null, header: string[] | null): HttpError {
  if (!header) return badRequest('The file is empty');
  const shown = header
    .slice(0, 12)
    .map((c) => c.trim())
    .filter(Boolean);
  const cols = shown.length ? `${shown.join(', ')}${header.length > 12 ? ', …' : ''}` : 'none';
  if (want) {
    return badRequest(`Not a ${COST_FORMAT_LABELS[want]} export: missing ${missingColumns(want, header).join(', ')}. Columns found: ${cols}`);
  }
  return badRequest(
    'Unrecognized billing export: expected FOCUS (BilledCost, ChargePeriodStart), AWS CUR (lineItem/UnblendedCost), ' +
      `Azure cost details (MeterCategory, Cost) or Google Cloud billing (service.description, cost) columns. Columns found: ${cols}`,
  );
}

interface Agg {
  row: CostRow;
  billed: number;
  effective: number;
  list: number;
  quantity: number;
}

const round = (v: number) => {
  // JSON has no Infinity, and sums of absurd amounts can overflow.
  if (!Number.isFinite(v)) throw badRequest('A cost or usage amount is out of range');
  return Math.round(v * 1e10) / 1e10;
};
const negligible = (a: Agg) => Math.abs(a.billed) < 1e-9 && Math.abs(a.effective) < 1e-9 && Math.abs(a.list) < 1e-9;

function sortedTags(tags: Record<string, string>): Record<string, string> {
  const keys = Object.keys(tags);
  if (keys.length < 2) return tags;
  const out: Record<string, string> = {};
  for (const k of keys.sort()) out[k] = tags[k]!;
  return out;
}

/** Inserted columns; the JSON rows use the same snake_case keys so the table's own types apply. */
const ITEM_COLUMNS = [
  'import_id',
  'day',
  'billing_period',
  'provider',
  'billing_account_id',
  'billing_account_name',
  'sub_account_id',
  'sub_account_name',
  'service',
  'service_category',
  'region',
  'resource_id',
  'usage_type',
  'charge_category',
  'pricing_category',
  'tags',
  'currency',
  'billed_cost',
  'effective_cost',
  'list_cost',
  'usage_quantity',
  'usage_unit',
] as const;
const ITEM_COLUMN_LIST = sql.raw(ITEM_COLUMNS.join(', '));

// One json_populate_recordset statement per chunk: a multi-row VALUES insert binds 22 parameters
// per row and is about five times slower on PGlite.
async function flush(ctx: Ctx, importId: string, agg: Map<string, Agg>): Promise<number> {
  const values: Record<(typeof ITEM_COLUMNS)[number], unknown>[] = [];
  for (const a of agg.values()) {
    if (negligible(a)) continue;
    const r = a.row;
    values.push({
      import_id: importId,
      day: r.day,
      billing_period: r.billingPeriod,
      provider: r.provider,
      billing_account_id: r.billingAccountId,
      billing_account_name: r.billingAccountName || null,
      sub_account_id: r.subAccountId,
      sub_account_name: r.subAccountName || null,
      service: r.service,
      service_category: r.serviceCategory,
      region: r.region,
      resource_id: r.resourceId,
      usage_type: r.usageType,
      charge_category: r.chargeCategory,
      pricing_category: r.pricingCategory,
      tags: r.tags,
      currency: r.currency,
      billed_cost: round(a.billed),
      effective_cost: round(a.effective),
      list_cost: round(a.list),
      usage_quantity: round(a.quantity),
      usage_unit: r.usageUnit,
    });
  }
  agg.clear();
  for (let i = 0; i < values.length; i += INSERT_CHUNK) {
    const json = JSON.stringify(values.slice(i, i + INSERT_CHUNK));
    await ctx.db.execute(sql`
      insert into cost_items (${ITEM_COLUMN_LIST})
      select ${ITEM_COLUMN_LIST} from json_populate_recordset(null::cost_items, ${json}::json)`);
  }
  return values.length;
}

/**
 * Adds one export file to a staged import. Any error fails the whole import (its rows are deleted)
 * so a half-read export never counts.
 */
export async function ingestFile(ctx: Ctx, importId: string, input: AsyncIterable<Uint8Array>, opts: IngestOptions = {}): Promise<IngestFileResult> {
  return ctx.mutex.run(`cost:import:${importId}`, async () => {
    const [imp] = await ctx.db.select().from(costImports).where(eq(costImports.id, importId));
    if (!imp) throw notFound('Import');
    if (imp.status !== 'staged') throw conflict(`The import is already ${imp.status === 'ok' ? 'committed' : imp.status}`);
    try {
      return await ingestInto(ctx, imp, input, opts);
    } catch (err) {
      await failImport(ctx, importId, err);
      throw err instanceof CsvError ? badRequest(`Invalid CSV: ${err.message}`) : err;
    }
  });
}

async function ingestInto(ctx: Ctx, imp: ImportRow, input: AsyncIterable<Uint8Array>, opts: IngestOptions): Promise<IngestFileResult> {
  const want = opts.format && opts.format !== 'auto' ? opts.format : null;
  const stats: DecodeStats = { bytes: 0, decompressed: 0, gzip: false };
  const parser = new CsvParser();
  const agg = new Map<string, Agg>();
  const st = { mapper: null as RowMapper | null, format: null as CostFormat | null, header: null as string[] | null, preamble: 0 };
  let rowsRead = 0;
  let rowsSkipped = 0;
  let items = 0;
  const rowErrors: string[] = [];
  const currencies = new Map<string, number>();

  const onRows = async (batch: string[][]) => {
    for (const cells of batch) {
      if (!st.mapper) {
        st.header ??= cells;
        const format = want ? (missingColumns(want, cells).length ? null : want) : detectFormat(cells);
        if (format) {
          st.format = format;
          st.mapper = createMapper(format, cells);
        } else if (++st.preamble > MAX_PREAMBLE) {
          throw unrecognized(want, st.header);
        }
        continue;
      }
      rowsRead++;
      let row: CostRow | null;
      try {
        row = st.mapper(cells);
      } catch (err) {
        if (!(err instanceof RowError)) throw err;
        rowsSkipped++;
        if (rowErrors.length < 5) rowErrors.push(`line ${parser.rows}: ${err.message}`);
        continue;
      }
      if (!row) continue;
      row.tags = sortedTags(row.tags);
      const key = [
        row.day,
        row.billingPeriod,
        row.provider,
        row.billingAccountId,
        row.billingAccountName,
        row.subAccountId,
        row.subAccountName,
        row.service,
        row.serviceCategory,
        row.region,
        row.resourceId,
        row.usageType,
        row.chargeCategory,
        row.pricingCategory,
        row.currency,
        row.usageUnit,
        JSON.stringify(row.tags),
      ].join('\u0001');
      const a = agg.get(key);
      if (a) {
        a.billed += row.billedCost;
        a.effective += row.effectiveCost;
        a.list += row.listCost;
        a.quantity += row.usageQuantity;
      } else {
        agg.set(key, { row, billed: row.billedCost, effective: row.effectiveCost, list: row.listCost, quantity: row.usageQuantity });
        currencies.set(row.currency, (currencies.get(row.currency) ?? 0) + 1);
        if (agg.size >= FLUSH_KEYS) items += await flush(ctx, imp.id, agg);
      }
    }
  };

  for await (const text of decodeExport(input, stats, opts.limits ?? DEFAULT_DECODE_LIMITS)) await onRows(parser.push(text));
  await onRows(parser.end());
  if (!st.mapper || !st.format) throw unrecognized(want, st.header);
  items += await flush(ctx, imp.id, agg);

  const label = opts.fileName ? `${opts.fileName}: ` : '';
  const warnings: string[] = [];
  if (rowsSkipped) warnings.push(`${label}${rowsSkipped.toLocaleString('en-US')} rows skipped (${rowErrors.join('; ')})`);
  if (currencies.size > 1) warnings.push(`${label}several currencies (${[...currencies.keys()].join(', ')}); amounts are not converted`);
  if (imp.format && imp.format !== st.format) warnings.push(`${label}${COST_FORMAT_LABELS[st.format]} file in a ${COST_FORMAT_LABELS[imp.format as CostFormat] ?? imp.format} import`);
  if (!items && rowsRead) warnings.push(`${label}no rows with a cost`);
  const currency = [...currencies.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  await ctx.db
    .update(costImports)
    .set({
      files: sql`${costImports.files} + 1`,
      bytes: sql`${costImports.bytes} + ${stats.bytes}`,
      rowsRead: sql`${costImports.rowsRead} + ${rowsRead}`,
      rowsSkipped: sql`${costImports.rowsSkipped} + ${rowsSkipped}`,
      itemsStored: sql`${costImports.itemsStored} + ${items}`,
      format: sql`coalesce(${costImports.format}, ${st.format})`,
      currency: sql`coalesce(${costImports.currency}, ${currency})`,
      warnings: [...imp.warnings, ...warnings].slice(0, MAX_WARNINGS),
    })
    .where(eq(costImports.id, imp.id));
  return { format: st.format, rowsRead, rowsSkipped, items, bytes: stats.bytes, gzip: stats.gzip };
}

interface ScopeRow {
  provider: string;
  account: string;
  period: string;
  first: string;
  last: string;
  cost: number | string;
  items: number;
}

/**
 * Makes a staged import count. Rows of earlier imports in the same scopes and days are deleted in
 * the same transaction; imports left without rows become "superseded". Then allocation, anomaly
 * detection and budgets are brought up to date.
 */
export async function commitImport(ctx: Ctx, importId: string, opts: { notify?: boolean } = {}): Promise<CostImport> {
  const firstDay = await ctx.mutex.run('cost:commit', () =>
    ctx.mutex.run(`cost:import:${importId}`, async () => {
      const [imp] = await ctx.db.select().from(costImports).where(eq(costImports.id, importId));
      if (!imp) throw notFound('Import');
      if (imp.status !== 'staged') throw conflict(`The import is already ${imp.status === 'ok' ? 'committed' : imp.status}`);
      if (!imp.files) throw badRequest('Add at least one file before committing the import');
      const scopes = rows<ScopeRow>(
        await ctx.db.execute(sql`
          select provider, billing_account_id as account, billing_period as period, min(day)::text as first, max(day)::text as last,
            sum(effective_cost) as cost, count(*)::int as items
          from cost_items where import_id = ${importId}
          group by 1, 2, 3 order by 1, 2, 3`),
      );
      if (!scopes.length) {
        const err = badRequest('No rows with a cost were found in the files');
        await failImport(ctx, importId, err);
        throw err;
      }
      const replaced = new Map<string, number>();
      await ctx.db.transaction(async (tx) => {
        for (let i = 0; i < scopes.length; i += 1000) {
          const values = sql.join(
            scopes.slice(i, i + 1000).map((s) => sql`(${s.provider}, ${s.account}, ${s.period}, ${s.first}::date, ${s.last}::date)`),
            sql`, `,
          );
          const res = rows<{ import_id: string; n: number }>(
            await tx.execute(sql`
              with s(provider, account, period, first_day, last_day) as (values ${values}),
              d as (
                delete from cost_items ci using s, cost_imports i
                where i.id = ci.import_id and i.status = 'ok' and ci.import_id <> ${importId}
                  and ci.provider = s.provider and ci.billing_account_id = s.account and ci.billing_period = s.period
                  and ci.day between s.first_day and s.last_day
                returning ci.import_id
              )
              select import_id::text as import_id, count(*)::int as n from d group by 1`),
          );
          for (const r of res) replaced.set(r.import_id, (replaced.get(r.import_id) ?? 0) + r.n);
        }
        for (const other of replaced.keys()) {
          const [left] = rows<{ n: number; total: number | string; first: string | null; last: string | null }>(
            await tx.execute(sql`
              select count(*)::int as n, coalesce(sum(effective_cost), 0) as total, min(day)::text as first, max(day)::text as last
              from cost_items where import_id = ${other}`),
          );
          await tx
            .update(costImports)
            .set({
              itemsStored: left?.n ?? 0,
              total: num(left?.total),
              firstDay: left?.first ?? null,
              lastDay: left?.last ?? null,
              ...(left?.n ? {} : { status: 'superseded' }),
            })
            .where(eq(costImports.id, other));
        }
        const replacedRows = [...replaced.values()].reduce((a, b) => a + b, 0);
        const warnings = replacedRows
          ? [
              ...imp.warnings,
              `Replaced ${replacedRows.toLocaleString('en-US')} rows of ${replaced.size} earlier import${replaced.size === 1 ? '' : 's'} covering the same billing periods`,
            ].slice(0, MAX_WARNINGS)
          : imp.warnings;
        const scopeList: CostImportScope[] = scopes.map((s) => ({
          provider: s.provider,
          billingAccountId: s.account,
          billingPeriod: s.period,
          firstDay: s.first,
          lastDay: s.last,
          cost: num(s.cost),
          items: s.items,
        }));
        await tx
          .update(costImports)
          .set({
            status: 'ok',
            scopes: scopeList,
            total: scopeList.reduce((a, s) => a + (s.cost ?? 0), 0),
            itemsStored: scopeList.reduce((a, s) => a + (s.items ?? 0), 0),
            firstDay: scopes.reduce((m, s) => (s.first < m ? s.first : m), scopes[0]!.first),
            lastDay: scopes.reduce((m, s) => (s.last > m ? s.last : m), scopes[0]!.last),
            warnings,
            error: null,
            finishedAt: new Date(),
          })
          .where(eq(costImports.id, importId));
      });
      return scopes.reduce((m, s) => (s.first < m ? s.first : m), scopes[0]!.first);
    }),
  );
  await refreshDerived(ctx, firstDay, opts);
  return getImport(ctx, importId);
}

/**
 * Re-runs allocation from `from`, then anomaly detection and budgets; failures are only logged.
 * `notify: false` records new anomalies and crossed budget thresholds without notifying anyone.
 */
export async function refreshDerived(ctx: Ctx, from?: string, opts: { notify?: boolean } = {}): Promise<void> {
  const steps: [string, () => Promise<unknown>][] = [
    ['allocation', () => runAllocation(ctx, from ? { from } : {})],
    ['anomaly detection', () => detectAnomalies(ctx, { notify: opts.notify })],
    ['budget evaluation', () => evaluateBudgets(ctx, { notify: opts.notify })],
  ];
  for (const [name, fn] of steps) {
    try {
      await fn();
    } catch (err) {
      ctx.log.warn(`cost: ${name} failed: ${errorMessage(err)}`);
    }
  }
}

/** Deletes an import and its rows (rows it had replaced are not restored). */
export async function deleteImport(ctx: Ctx, id: string): Promise<void> {
  const status = await ctx.mutex.run('cost:commit', async () => {
    const [imp] = await ctx.db.select({ status: costImports.status }).from(costImports).where(eq(costImports.id, id));
    if (!imp) throw notFound('Import');
    await ctx.db.delete(costImports).where(eq(costImports.id, id));
    return imp.status;
  });
  if (status === 'ok') await refreshDerived(ctx);
}

/** Deletes staged imports nobody committed (abandoned uploads). */
export async function pruneStagedImports(ctx: Ctx, now = Date.now()): Promise<number> {
  const res = await ctx.db
    .delete(costImports)
    .where(sql`${costImports.status} = 'staged' and ${costImports.createdAt} < ${new Date(now - STAGED_TTL_MS)}`)
    .returning({ id: costImports.id });
  return res.length;
}

/** The address without query string or credentials, for messages. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.slice(0, 200);
  }
}

export function nameFromUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '');
    return last || u.host;
  } catch {
    return 'Download';
  }
}

export interface FetchImportInput {
  url: string;
  name?: string;
  format?: CostFormat | 'auto';
  headers?: Record<string, string>;
  userId?: string | null;
  sourceId?: string | null;
  /** Add the file to this staged import instead of creating one. */
  importId?: string;
  /** Commit after the file (default true). */
  commit?: boolean;
  limits?: DecodeLimits;
}

export interface Download {
  body: AsyncIterable<Uint8Array>;
  etag: string | null;
}

/**
 * Starts downloading one export. Resolves null when the server answered 304 Not Modified (only
 * possible with an If-None-Match header). Failures are 400s naming the address without credentials.
 */
export async function openDownload(url: URL, opts: { headers?: Record<string, string>; limits?: DecodeLimits; label?: string } = {}): Promise<Download | null> {
  const label = opts.label ?? redactUrl(url.toString());
  const limits = opts.limits ?? DEFAULT_DECODE_LIMITS;
  let res: Response;
  try {
    res = await fetch(url, { headers: opts.headers, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw badRequest(`Downloading ${label} failed: ${errorMessage(err)}`);
  }
  if (res.status === 304) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.ok || !res.body) {
    const detail = await responseError(res);
    throw badRequest(`Downloading ${label} failed: the server answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${detail ? ` (${detail})` : ''}`);
  }
  const length = Number(res.headers.get('content-length'));
  if (length > limits.maxBytes) {
    await res.body.cancel().catch(() => undefined);
    throw badRequest(`${label} is larger than ${Math.round(limits.maxBytes / 1024 / 1024)} MiB`);
  }
  return { body: Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), etag: res.headers.get('etag') };
}

/** The code and message of an XML (S3, Azure) or JSON error body, if short and present. */
export async function responseError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  const code = /<Code>([^<]{1,100})<\/Code>/.exec(text)?.[1];
  const message = /<Message>([^<]{1,300})<\/Message>/.exec(text)?.[1];
  if (code || message) return [code, message?.split('\n')[0]].filter(Boolean).join(': ');
  try {
    const json = JSON.parse(text) as { error?: unknown; message?: unknown };
    const m = typeof json.message === 'string' ? json.message : typeof json.error === 'string' ? json.error : '';
    return m.slice(0, 300);
  } catch {
    return '';
  }
}

/** Downloads one export over HTTP(S) into an import. */
export async function importFromUrl(ctx: Ctx, input: FetchImportInput): Promise<CostImport> {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw badRequest('Invalid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest('Only http and https URLs can be imported');
  const id = input.importId ?? (await createImport(ctx, { name: input.name || nameFromUrl(input.url), sourceId: input.sourceId, userId: input.userId }));
  const limits = input.limits ?? DEFAULT_DECODE_LIMITS;
  let download: Download | null;
  try {
    download = await openDownload(url, { headers: input.headers, limits });
    if (!download) throw badRequest(`Downloading ${redactUrl(input.url)} failed: the server answered 304 Not Modified`);
  } catch (err) {
    const e = err instanceof HttpError ? err : badRequest(`Downloading ${redactUrl(input.url)} failed: ${errorMessage(err)}`);
    await failImport(ctx, id, e);
    throw e;
  }
  await ingestFile(ctx, id, download.body, { format: input.format, fileName: nameFromUrl(input.url), limits });
  if (input.commit === false) return getImport(ctx, id);
  return commitImport(ctx, id);
}
