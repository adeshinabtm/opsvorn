// Postgres-protocol warehouse connections (Postgres, Redshift, TimescaleDB, CockroachDB): scheduled
// quality checks and schema snapshots from information_schema. Every query runs in a READ ONLY
// transaction with a statement timeout; custom SQL is wrapped (count + a few redacted samples).
import { and, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import pg from 'pg';
import { dataobsCheckResults, dataobsChecks, dataobsConnections, dataobsDatasets, dataobsIssues } from '../../db/schema';
import type { DB } from '../../db/client';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { compare, WAREHOUSE_CHECK_INFO, type Comparator, type DataSeverity, type DatasetField, type WarehouseCheckType } from '../../shared/dataobs';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { openValue } from '../intake/secrets';
import { emitDatasetTelemetry } from './emit';
import { applySchema, newTouched, normType, upsertDataset } from './ingest';
import { evaluateMonitors, openIssue, resolveIssue } from './monitors';
import { fmtCount, fmtDuration } from './util';

export type ConnectionRow = typeof dataobsConnections.$inferSelect;
export type CheckRow = typeof dataobsChecks.$inferSelect;

export const QUERY_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_SNAPSHOT_TABLES = 2000;
const MAX_SAMPLES = 10;

export class WarehouseConnectError extends Error {}

// ------------------------------------------------------------------------------------------ identifiers

/**
 * Parses `table`, `schema.table` or `db.schema.table`. Unquoted parts follow Postgres rules (folded
 * to lower case, letters, digits, `_` and `$`); `"Quoted"` parts keep their case. Throws on bad input.
 */
export function parseQualifiedName(input: string): string[] {
  const s = input.trim();
  const parts: string[] = [];
  let i = 0;
  while (i < s.length) {
    let part = '';
    if (s[i] === '"') {
      i++;
      for (;;) {
        if (i >= s.length) throw new Error('Unterminated quoted identifier');
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            part += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        part += s[i++];
      }
      if (!part) throw new Error('Empty quoted identifier');
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(s.slice(i));
      if (!m) throw new Error(`Invalid identifier in "${input}"`);
      part = m[0].toLowerCase();
      i += m[0].length;
    }
    if (part.length > 128 || part.includes('\u0000')) throw new Error('Identifier too long');
    parts.push(part);
    if (i < s.length) {
      if (s[i] !== '.') throw new Error(`Invalid identifier in "${input}"`);
      i++;
      if (i >= s.length) throw new Error(`Invalid identifier in "${input}"`);
    }
  }
  if (!parts.length || parts.length > 3) throw new Error('Use table, schema.table or database.schema.table');
  return parts;
}

export const quoteIdent = (part: string) => `"${part.replace(/"/g, '""')}"`;
const qualified = (parts: string[]) => parts.map(quoteIdent).join('.');

/** A single statement without a trailing semicolon; throws for several statements. */
export function singleStatement(input: string): string {
  const s = input.trim().replace(/;+\s*$/, '').trim();
  if (!s) throw new Error('The SQL is empty');
  if (s.includes(';')) throw new Error('Only one statement is allowed (remove the semicolons)');
  if (s.length > 20_000) throw new Error('The SQL is too long (20,000 characters at most)');
  return s;
}

/** The SQL a check runs (validated; identifiers quoted). */
export function checkSql(c: { type: string; table: string; column: string; sql: string }): { value: string; samples: string | null } {
  const type = c.type as WarehouseCheckType;
  if (type === 'custom_sql') {
    const q = singleStatement(c.sql);
    return { value: `SELECT count(*)::float8 AS value FROM (${q}) AS vigil_check`, samples: `SELECT * FROM (${q}) AS vigil_check LIMIT ${MAX_SAMPLES}` };
  }
  if (!WAREHOUSE_CHECK_INFO[type]) throw new Error(`Unknown check type ${c.type}`);
  const table = qualified(parseQualifiedName(c.table));
  const needsColumn = WAREHOUSE_CHECK_INFO[type].needsColumn;
  const colParts = needsColumn ? parseQualifiedName(c.column) : [];
  if (needsColumn && colParts.length !== 1) throw new Error('The column must be a single column name');
  const col = needsColumn ? quoteIdent(colParts[0]!) : '';
  switch (type) {
    case 'freshness':
      return { value: `SELECT EXTRACT(EPOCH FROM (now() - max(${col})::timestamptz))::float8 AS value, max(${col})::text AS latest, count(*)::float8 AS total FROM ${table}`, samples: null };
    case 'row_count':
      return { value: `SELECT count(*)::float8 AS value FROM ${table}`, samples: null };
    case 'null_pct':
      return {
        value: `SELECT CASE WHEN count(*) = 0 THEN NULL ELSE 100.0 * sum(CASE WHEN ${col} IS NULL THEN 1 ELSE 0 END) / count(*) END::float8 AS value, count(*)::float8 AS total FROM ${table}`,
        samples: null,
      };
    case 'distinct_count':
      return { value: `SELECT count(DISTINCT ${col})::float8 AS value FROM ${table}`, samples: null };
    case 'min':
      return { value: `SELECT min(${col})::float8 AS value FROM ${table}`, samples: null };
    case 'max':
      return { value: `SELECT max(${col})::float8 AS value FROM ${table}`, samples: null };
  }
  throw new Error(`Unknown check type ${c.type}`);
}

// ------------------------------------------------------------------------------------------ connecting

export interface ConnParams {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: string;
}

export function connParams(ctx: Ctx, row: ConnectionRow): ConnParams {
  return { host: row.host, port: row.port, database: row.database, user: row.user, password: row.secret ? openValue(ctx.secret, row.secret) : '', ssl: row.ssl };
}

/** Runs `fn` in a READ ONLY transaction (always rolled back) on a fresh connection. */
export async function withReadOnly<T>(p: ConnParams, timeoutMs: number, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    host: p.host,
    port: p.port,
    database: p.database,
    user: p.user,
    password: p.password || undefined,
    ssl: p.ssl === 'disable' ? false : p.ssl === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true, servername: p.host },
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: timeoutMs + 5_000,
    application_name: 'vigil-data-observability',
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw new WarehouseConnectError(errorMessage(err) || 'Could not connect');
  }
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.floor(timeoutMs))}`);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

async function markConnection(db: DB, id: string, error: string | null): Promise<void> {
  await db
    .update(dataobsConnections)
    .set({ status: error ? 'error' : 'ok', lastError: error?.slice(0, 1000) ?? null, lastTestedAt: new Date(), updatedAt: new Date() })
    .where(eq(dataobsConnections.id, id));
}

export interface ConnectionTest {
  ok: boolean;
  latencyMs: number;
  version: string | null;
  tables: number | null;
  error: string | null;
}

export async function testConnection(ctx: Ctx, row: ConnectionRow): Promise<ConnectionTest> {
  const started = Date.now();
  try {
    const res = await withReadOnly(connParams(ctx, row), 15_000, async (c) => {
      const v = await c.query<{ version: string }>('SELECT version() AS version');
      const schemas = row.schemas.length ? row.schemas : ['public'];
      const t = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM information_schema.tables WHERE table_schema IN (${schemas.map((_, i) => `$${i + 1}`).join(', ')})`,
        schemas,
      );
      return { version: v.rows[0]?.version ?? null, tables: Number(t.rows[0]?.n ?? 0) };
    });
    await markConnection(ctx.db, row.id, null);
    return { ok: true, latencyMs: Date.now() - started, version: res.version?.slice(0, 300) ?? null, tables: res.tables, error: null };
  } catch (err) {
    const msg = errorMessage(err);
    await markConnection(ctx.db, row.id, msg);
    return { ok: false, latencyMs: Date.now() - started, version: null, tables: null, error: msg };
  }
}

// ------------------------------------------------------------------------------------------ redaction

const SENSITIVE_COLUMN = /pass|secret|token|ssn|social|card|cvv|iban|account_number|api_?key|private|salary|dob|birth/i;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const LONG_DIGITS = /\b(?:\d[ -]?){12,19}\b/g;

/** Sample rows for the UI: capped (rows, columns, length) and redacted (sensitive columns, emails, card-like numbers). */
export function redactSamples(rows: Array<Record<string, unknown>>): Array<Record<string, string>> {
  return rows.slice(0, MAX_SAMPLES).map((r) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(r).slice(0, 20)) {
      if (SENSITIVE_COLUMN.test(k)) {
        out[k] = '[redacted]';
        continue;
      }
      let s = v === null || v === undefined ? 'NULL' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
      s = s.replace(EMAIL, '$1***@$2').replace(LONG_DIGITS, (m) => `****${m.replace(/\D/g, '').slice(-4)}`);
      out[k.slice(0, 64)] = s.length > 200 ? `${s.slice(0, 199)}…` : s;
    }
    return out;
  });
}

// ------------------------------------------------------------------------------------------ checks

export interface CheckOutcome {
  status: 'pass' | 'fail' | 'error';
  value: number | null;
  violations: number | null;
  durationMs: number;
  message: string;
  samples: Array<Record<string, string>>;
}

const fmtValue = (type: WarehouseCheckType, v: number) =>
  type === 'freshness' ? fmtDuration(v * 1000) : type === 'null_pct' ? `${v.toFixed(v < 1 ? 2 : 1)}%` : Number.isInteger(v) ? fmtCount(v) : String(Math.round(v * 1000) / 1000);

/** The message of a check result, e.g. "Last row 2 h 5 min old (expected < 26 h 0 min)". */
export function checkMessage(type: WarehouseCheckType, op: string, threshold: number, value: number): string {
  const what =
    type === 'custom_sql' ? `${fmtCount(value)} violating row${value === 1 ? '' : 's'}` : type === 'freshness' ? `last row ${fmtValue(type, value)} old` : `${WAREHOUSE_CHECK_INFO[type].label.toLowerCase()} ${fmtValue(type, value)}`;
  return `${what[0]!.toUpperCase()}${what.slice(1)} (expected ${op} ${fmtValue(type, threshold)})`;
}

/** Runs one check against the warehouse (no bookkeeping). */
export async function executeCheck(ctx: Ctx, conn: ConnectionRow, c: Pick<CheckRow, 'type' | 'table' | 'column' | 'sql' | 'op' | 'threshold'>): Promise<CheckOutcome> {
  const started = Date.now();
  const type = c.type as WarehouseCheckType;
  let q: ReturnType<typeof checkSql>;
  try {
    q = checkSql(c);
  } catch (err) {
    return { status: 'error', value: null, violations: null, durationMs: 0, message: errorMessage(err), samples: [] };
  }
  try {
    const res = await withReadOnly(connParams(ctx, conn), QUERY_TIMEOUT_MS, async (client) => {
      const r = await client.query<{ value: number | string | null; latest?: string | null; total?: number | string | null }>(q.value);
      const row = r.rows[0] ?? { value: null };
      let samples: Array<Record<string, unknown>> = [];
      if (q.samples && Number(row.value ?? 0) > 0) samples = (await client.query(q.samples)).rows as Array<Record<string, unknown>>;
      return { row, samples };
    });
    const value = res.row.value === null || res.row.value === undefined ? null : Number(res.row.value);
    const durationMs = Date.now() - started;
    const info = WAREHOUSE_CHECK_INFO[type];
    if (value === null || !Number.isFinite(value)) {
      const empty = type === 'freshness' || type === 'null_pct' || type === 'min' || type === 'max';
      return {
        status: 'fail',
        value: null,
        violations: null,
        durationMs,
        message: empty ? `No value: ${c.table} is empty${info.needsColumn ? ` or ${c.column} is always NULL` : ''}` : 'The query returned no value',
        samples: [],
      };
    }
    const ok = compare(value, c.op as Comparator, c.threshold);
    return {
      status: ok ? 'pass' : 'fail',
      value,
      violations: type === 'custom_sql' ? value : null,
      durationMs,
      message: checkMessage(type, c.op, c.threshold, value),
      samples: redactSamples(res.samples),
    };
  } catch (err) {
    if (err instanceof WarehouseConnectError) await markConnection(ctx.db, conn.id, err.message);
    return { status: 'error', value: null, violations: null, durationMs: Date.now() - started, message: errorMessage(err).slice(0, 1000), samples: [] };
  }
}

/** Dataset name for a check's table (`db.schema.table`, the OpenLineage naming for Postgres). */
export function checkDatasetName(conn: Pick<ConnectionRow, 'database'>, table: string): string | null {
  try {
    const parts = parseQualifiedName(table);
    if (parts.length === 1) return `${conn.database}.public.${parts[0]}`;
    if (parts.length === 2) return `${conn.database}.${parts[0]}.${parts[1]}`;
    return parts.join('.');
  } catch {
    return null;
  }
}

export const connectionNamespace = (c: Pick<ConnectionRow, 'namespace' | 'kind' | 'host' | 'port'>) => c.namespace || `${c.kind === 'redshift' ? 'redshift' : 'postgres'}://${c.host}:${c.port}`;

/** Links a check to the dataset of its table (created when unknown) so it shows on the dataset page. */
export async function linkCheckDataset(db: DB, conn: ConnectionRow, check: Pick<CheckRow, 'type' | 'table'>): Promise<string | null> {
  if (check.type === 'custom_sql' || !check.table) return null;
  const name = checkDatasetName(conn, check.table);
  if (!name) return null;
  const ds = await upsertDataset(db, { namespace: connectionNamespace(conn), name, description: '', owner: '', dataSource: connectionNamespace(conn), facets: {}, tags: [] });
  return ds.id;
}

const errorStreak = async (db: DB, checkId: string, n: number) => {
  const last = await db.select({ status: dataobsCheckResults.status }).from(dataobsCheckResults).where(eq(dataobsCheckResults.checkId, checkId)).orderBy(desc(dataobsCheckResults.at)).limit(n);
  return last.length === n && last.every((r) => r.status === 'error');
};

/** Runs a check and records the result, metrics and issues (pages on failure, resolves on pass). */
export async function runCheck(ctx: Ctx, check: CheckRow, now = Date.now()): Promise<CheckOutcome> {
  const [conn] = await ctx.db.select().from(dataobsConnections).where(eq(dataobsConnections.id, check.connectionId));
  const out: CheckOutcome = conn ? await executeCheck(ctx, conn, check) : { status: 'error', value: null, violations: null, durationMs: 0, message: 'The connection was deleted', samples: [] };
  const at = new Date(now);
  await ctx.db.insert(dataobsCheckResults).values({ checkId: check.id, at, status: out.status, value: out.value, violations: out.violations, durationMs: out.durationMs, message: out.message, samples: out.samples });
  await ctx.db.update(dataobsChecks).set({ lastRunAt: at, lastStatus: out.status, lastValue: out.value, lastMessage: out.message.slice(0, 1000), updatedAt: at }).where(eq(dataobsChecks.id, check.id));
  if (conn && out.status !== 'error' && conn.status !== 'ok') await markConnection(ctx.db, conn.id, null);
  if (conn) await checkMetrics(ctx, conn, check, out, now);

  const entity = { kind: 'check' as const, id: check.id, name: check.name, owner: '' };
  const ref = { id: check.id, name: check.name, severity: check.severity, serviceId: check.serviceId, channelIds: check.channelIds, datasetId: check.datasetId };
  const failKey = `dataobs:check:${check.id}`;
  const errorKey = `dataobs:check:${check.id}:error`;
  const open = await ctx.db.select().from(dataobsIssues).where(and(eq(dataobsIssues.checkId, check.id), eq(dataobsIssues.status, 'open')));
  if (out.status === 'fail') {
    await openIssue(ctx, {
      check: ref,
      entity,
      dedupKey: failKey,
      now,
      type: `check_${check.type}`,
      finding: { status: 'alert', summary: `Data check failed: ${check.name} – ${out.message}`, details: checkDetails(check, conn ?? null, out), severity: check.severity as DataSeverity, count: 1 },
    });
    await touchOpen(ctx.db, failKey, now);
  } else if (out.status === 'pass') {
    for (const i of open) await resolveIssue(ctx, i, 'the check passes again', check.channelIds);
  }
  if (out.status === 'error' && (await errorStreak(ctx.db, check.id, 3))) {
    await openIssue(ctx, {
      check: ref,
      entity,
      dedupKey: errorKey,
      now,
      type: 'check_error',
      finding: { status: 'alert', summary: `Data check cannot run: ${check.name}`, details: `The last 3 runs failed with: ${out.message}`, severity: 'warning', count: 1 },
    });
  } else if (out.status !== 'error') {
    for (const i of open.filter((x) => x.dedupKey === errorKey)) await resolveIssue(ctx, i, 'the check runs again');
  }
  return out;
}

async function touchOpen(db: DB, dedupKey: string, now: number): Promise<void> {
  await db
    .update(dataobsIssues)
    .set({ lastSeenAt: new Date(now), count: sql`${dataobsIssues.count} + 1` })
    .where(and(eq(dataobsIssues.dedupKey, dedupKey), eq(dataobsIssues.status, 'open'), lte(dataobsIssues.openedAt, new Date(now - 1))));
}

function checkDetails(check: CheckRow, conn: ConnectionRow | null, out: CheckOutcome): string {
  const lines = [
    `${WAREHOUSE_CHECK_INFO[check.type as WarehouseCheckType]?.label ?? check.type} check on ${check.type === 'custom_sql' ? 'a custom query' : `${check.table}${check.column ? `.${check.column}` : ''}`}${conn ? ` (${conn.name})` : ''}: ${out.message}.`,
  ];
  if (out.samples.length) {
    lines.push(`Sample violations:\n${out.samples
      .slice(0, 5)
      .map((r) => `- ${Object.entries(r)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')}`)
      .join('\n')}`);
  }
  return lines.join('\n\n');
}

async function checkMetrics(ctx: Ctx, conn: ConnectionRow, check: CheckRow, out: CheckOutcome, now: number): Promise<void> {
  const name = checkDatasetName(conn, check.table) ?? '';
  const base = { check: check.name.slice(0, 200), check_type: check.type, connection: conn.name.slice(0, 200), ...(name && check.type !== 'custom_sql' ? { dataset: name.slice(0, 200), platform: conn.kind } : {}) };
  const samples: MetricSampleInput[] = [{ name: 'data_quality.checks', kind: 'count', timestamp: now, value: 1, tags: { ...base, status: out.status }, unit: 'count' }];
  if (out.value !== null) {
    if (check.type === 'row_count') samples.push({ name: 'data_quality.row_count', kind: 'gauge', timestamp: now, value: out.value, tags: { ...base, namespace: connectionNamespace(conn) }, unit: 'count' });
    else if (check.type === 'freshness') samples.push({ name: 'data_quality.freshness_seconds', kind: 'gauge', timestamp: now, value: out.value, tags: { ...base, namespace: connectionNamespace(conn) }, unit: 'second' });
    else if (check.type === 'null_pct') samples.push({ name: 'data_quality.null_rate', kind: 'gauge', timestamp: now, value: out.value, tags: { ...base, column: check.column.slice(0, 200), namespace: connectionNamespace(conn) }, unit: 'percent' });
    else samples.push({ name: 'data_quality.check.value', kind: 'gauge', timestamp: now, value: out.value, tags: base });
  }
  try {
    await ingestMetrics(ctx, samples);
  } catch (err) {
    ctx.log.warn('dataobs: writing check metrics failed', { error: errorMessage(err) });
  }
}

let checksRunning = false;

/** Scheduler tick: runs the enabled checks that are due (a few at a time). */
export async function runDueChecks(ctx: Ctx, now = Date.now(), limit = 20): Promise<number> {
  if (checksRunning) return 0;
  checksRunning = true;
  try {
    const due = await ctx.db
      .select()
      .from(dataobsChecks)
      .where(
        and(
          eq(dataobsChecks.enabled, true),
          or(isNull(dataobsChecks.lastRunAt), sql`${dataobsChecks.lastRunAt} + make_interval(mins => ${dataobsChecks.everyMinutes}) <= ${new Date(now).toISOString()}::timestamptz`),
        ),
      )
      .orderBy(sql`${dataobsChecks.lastRunAt} ASC NULLS FIRST`)
      .limit(limit);
    const queue = [...due];
    const worker = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try {
          await runCheck(ctx, c, Date.now());
        } catch (err) {
          ctx.log.warn('dataobs: check failed to run', { check: c.id, error: errorMessage(err) });
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return due.length;
  } finally {
    checksRunning = false;
  }
}

// ------------------------------------------------------------------------------------------ schema snapshots

export interface SnapshotResult {
  tables: number;
  changes: number;
  error: string | null;
}

/** Reads every table's columns (and size estimates) and records schema changes on the datasets. */
export async function snapshotSchemas(ctx: Ctx, conn: ConnectionRow, now = Date.now()): Promise<SnapshotResult> {
  const schemas = conn.schemas.length ? conn.schemas : ['public'];
  type Col = { table_schema: string; table_name: string; column_name: string; data_type: string };
  let cols: Col[];
  let sizes = new Map<string, { rows: number | null; bytes: number | null }>();
  try {
    const res = await withReadOnly(connParams(ctx, conn), 60_000, async (c) => {
      const params = schemas.map((_, i) => `$${i + 1}`).join(', ');
      const r = await c.query<Col>(
        `SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_schema IN (${params}) ORDER BY table_schema, table_name, ordinal_position`,
        schemas,
      );
      let s: Array<{ schemaname: string; relname: string; rows: string | null; bytes: string | null }> = [];
      if (conn.kind !== 'redshift' && conn.kind !== 'cockroachdb') {
        try {
          await c.query('SAVEPOINT vigil_sizes');
          // n_live_tup is 0 after a stats reset (or where statistics are not collected): fall back to
          // the planner's estimate from the last ANALYZE, unless rows were deleted since.
          s = (
            await c.query(
              `SELECT s.schemaname, s.relname, CASE WHEN s.n_live_tup > 0 OR s.n_dead_tup > 0 OR c.reltuples < 0 THEN s.n_live_tup ELSE c.reltuples::bigint END AS rows, pg_total_relation_size(s.relid) AS bytes FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.schemaname IN (${params})`,
              schemas,
            )
          ).rows;
        } catch {
          await c.query('ROLLBACK TO SAVEPOINT vigil_sizes').catch(() => undefined);
        }
      }
      return { cols: r.rows, sizes: s };
    });
    cols = res.cols;
    sizes = new Map(res.sizes.map((x) => [`${x.schemaname}.${x.relname}`, { rows: x.rows === null ? null : Number(x.rows), bytes: x.bytes === null ? null : Number(x.bytes) }]));
  } catch (err) {
    const msg = errorMessage(err);
    await ctx.db.update(dataobsConnections).set({ status: 'error', lastError: msg.slice(0, 1000), lastSnapshotAt: new Date(now) }).where(eq(dataobsConnections.id, conn.id));
    return { tables: 0, changes: 0, error: msg };
  }
  const tables = new Map<string, DatasetField[]>();
  for (const c of cols) {
    const key = `${c.table_schema}.${c.table_name}`;
    if (!tables.has(key) && tables.size >= MAX_SNAPSHOT_TABLES) continue;
    const list = tables.get(key) ?? [];
    list.push({ name: c.column_name, type: normType(c.data_type) });
    tables.set(key, list);
  }
  const ns = connectionNamespace(conn);
  const touched = newTouched();
  await ctx.mutex.run('dataobs:ingest', async () => {
    for (const [key, fields] of tables) {
      const ds = await upsertDataset(ctx.db, { namespace: ns, name: `${conn.database}.${key}`, description: '', owner: '', dataSource: ns, facets: {}, tags: [] });
      await applySchema(ctx.db, ds, fields, { diff: true, at: new Date(now), runId: null, jobId: null, source: 'warehouse' }, touched);
      const size = sizes.get(key);
      if (size && (size.rows !== null || size.bytes !== null)) {
        await ctx.db
          .update(dataobsDatasets)
          .set({ rowCount: size.rows !== null && size.rows >= 0 ? size.rows : sql`${dataobsDatasets.rowCount}`, bytes: size.bytes ?? sql`${dataobsDatasets.bytes}` })
          .where(eq(dataobsDatasets.id, ds.id));
      }
    }
  });
  await ctx.db
    .update(dataobsConnections)
    .set({ status: 'ok', lastError: null, lastSnapshotAt: new Date(now), lastTestedAt: new Date(now), tableCount: tables.size, updatedAt: new Date(now) })
    .where(eq(dataobsConnections.id, conn.id));
  if (touched.schemaChanges.length) {
    await emitDatasetTelemetry(ctx, touched).catch((err) => ctx.log.warn('dataobs: snapshot telemetry failed', { error: errorMessage(err) }));
    await evaluateMonitors(ctx, { datasets: touched.datasets }).catch((err) => ctx.log.warn('dataobs: snapshot monitors failed', { error: errorMessage(err) }));
  }
  return { tables: tables.size, changes: touched.schemaChanges.length, error: null };
}

/** Scheduler tick: snapshots the connections that are due. */
export async function runDueSnapshots(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(dataobsConnections)
    .where(
      and(
        sql`${dataobsConnections.snapshotEveryMinutes} > 0`,
        or(isNull(dataobsConnections.lastSnapshotAt), sql`${dataobsConnections.lastSnapshotAt} + make_interval(mins => ${dataobsConnections.snapshotEveryMinutes}) <= ${new Date(now).toISOString()}::timestamptz`),
      ),
    )
    .limit(5);
  for (const c of due) {
    try {
      await snapshotSchemas(ctx, c, now);
    } catch (err) {
      ctx.log.warn('dataobs: schema snapshot failed', { connection: c.id, error: errorMessage(err) });
    }
  }
  return due.length;
}

/** Check counts per connection, for the connections list. */
export async function checkCounts(db: DB, connectionIds: string[]): Promise<Map<string, number>> {
  if (!connectionIds.length) return new Map();
  const rows = await db
    .select({ id: dataobsChecks.connectionId, n: sql<number>`count(*)::int` })
    .from(dataobsChecks)
    .where(inArray(dataobsChecks.connectionId, connectionIds))
    .groupBy(dataobsChecks.connectionId);
  return new Map(rows.map((r) => [r.id, Number(r.n)]));
}
