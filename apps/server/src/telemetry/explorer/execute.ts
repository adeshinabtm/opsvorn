// Execution of Data explorer queries. A query is compiled (catalog, RBAC, time ranges, row cap),
// its computed tables are filled in, then it runs as one statement inside a READ ONLY transaction:
// - Postgres: statement_timeout for the transaction, and a separate raw cancel when the caller leaves;
// - both: the planner's cost estimate is checked first (on embedded PGlite, which cannot interrupt a
//   running statement, this is what keeps a query from blocking the database for long);
// - the result is capped in rows (compiler) and bytes (here), and normalized to JSON-friendly values.
// runSqlQuery is the seam other modules use (dashboards, notebooks, reports, monitors).
import { asc, sql } from 'drizzle-orm';
import { pgErrorCode } from '../../db/client';
import { currentLane, withDbLane } from '../../db/lanes';
import { auditLog, explorerHistory, explorerReferenceTables } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import type { Role } from '../../shared/types';
import { getTelemetryRetention } from '../retention';
import { USER_SCHEMAS, type ColType, type UserSchema, type UserTableInfo } from './catalog';
import { compileSql, defaultMetricsCutoff, humanizeError, type CompiledQuery, type CompileOptions, type TimeRange } from './compiler';
import { fillComputed } from './computed';
import { render, toSql } from './frag';
import { SqlError, type SqlPosition } from './lexer';
import { acquireSlot } from './limits';

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 300_000;
/** Largest result returned (JSON-ish bytes); larger results are cut and flagged as truncated. */
export const MAX_RESULT_BYTES = 32 * 1024 * 1024;
/** Plans estimated to return more than this are refused before they run. */
const MAX_ESTIMATED_BYTES = 1024 * 1024 * 1024;
const HISTORY_KEEP = 200;

export type QuerySource = 'editor' | 'api' | 'report' | 'monitor' | 'view' | 'widget' | 'notebook';

export interface SqlQueryOptions {
  sql: string;
  /** {{param}} values. */
  params?: Record<string, string>;
  /** Time picker range in epoch ms, for tables the query does not bound itself. */
  from?: number | null;
  to?: number | null;
  /** Row cap (default 1,000, at most 100,000). */
  limit?: number;
  /** Who runs the query: the role decides which tables are visible, the id which private incidents. */
  role?: Role;
  userId?: string | null;
  /** Default 30 s, at most 5 minutes. */
  timeoutMs?: number;
  /** Planner cost cap (default: OPSVORN_EXPLORER_MAX_COST, else 2e8 on Postgres and 2e6 on PGlite). */
  maxCost?: number;
  signal?: AbortSignal;
  source?: QuerySource;
  /** Saved query or monitor id, for the audit log. */
  entityId?: string | null;
  /** Write an audit log entry (default true). */
  audit?: boolean;
  /** Keep the query in the user's editor history (default false). */
  history?: boolean;
  /** Wait this long for a free query slot (default 0: fail with 429 when the user is at the limit). */
  queueMs?: number;
  /** now() of the query (default: the current time). */
  now?: number;
}

export interface SqlResultColumn {
  name: string;
  type: ColType;
}

export interface SqlTimeRange {
  table: string;
  alias: string;
  from: string;
  /** null: open-ended, up to now. */
  to: string | null;
  source: TimeRange['source'];
}

export interface SqlQueryStats {
  rowCount: number;
  /** More rows matched than were returned (row cap or result size cap). */
  truncated: boolean;
  limit: number;
  elapsedMs: number;
  /** Planner cost estimate of the statement. */
  planCost: number | null;
  bytes: number;
  tables: string[];
  timeRanges: SqlTimeRange[];
  warnings: string[];
}

/** Stable result shape: rows are arrays in column order. */
export interface SqlQueryResult {
  columns: SqlResultColumn[];
  rows: unknown[][];
  stats: SqlQueryStats;
}

export type ExplorerErrorCode = 'invalid' | 'timeout' | 'cancelled' | 'too_costly' | 'too_large';

/** A query problem the user can fix (400), with the position in the query when known. */
export class ExplorerError extends HttpError {
  constructor(
    message: string,
    readonly code: ExplorerErrorCode,
    readonly position?: SqlPosition,
    status = 400,
  ) {
    super(status, message);
    this.name = 'ExplorerError';
  }
}

/** JSON body and status for an error thrown by compileSql or runSqlQuery. */
export function explorerErrorBody(err: unknown): { status: number; body: { error: string; code?: string; position?: SqlPosition } } | null {
  if (err instanceof SqlError) return { status: 400, body: { error: err.message, code: 'invalid', ...(err.position ? { position: err.position } : {}) } };
  if (err instanceof ExplorerError) return { status: err.statusCode, body: { error: err.message, code: err.code, ...(err.position ? { position: err.position } : {}) } };
  if (err instanceof HttpError) return { status: err.statusCode, body: { error: err.message, ...(err.statusCode === 429 ? { code: 'busy' } : {}) } };
  return null;
}

export function maxCostFor(ctx: Pick<Ctx, 'dbKind'>): number {
  const env = Number(process.env.OPSVORN_EXPLORER_MAX_COST);
  if (Number.isFinite(env) && env > 0) return env;
  return ctx.dbKind === 'pglite' ? 2e6 : 2e8;
}

/** Reference tables and views, for the compiler and the schema browser. */
export async function loadUserTables(ctx: Pick<Ctx, 'db'>): Promise<UserTableInfo[]> {
  const list = await ctx.db
    .select({
      id: explorerReferenceTables.id,
      schema: explorerReferenceTables.schema,
      name: explorerReferenceTables.name,
      description: explorerReferenceTables.description,
      columns: explorerReferenceTables.columns,
      rowCount: explorerReferenceTables.rowCount,
    })
    .from(explorerReferenceTables)
    .orderBy(asc(explorerReferenceTables.schema), asc(explorerReferenceTables.name));
  return list.filter((t) => (USER_SCHEMAS as readonly string[]).includes(t.schema)).map((t) => ({ ...t, schema: t.schema as UserSchema }));
}

/** Compile options of a run: user tables from the database and the metrics cutoff from retention. */
export async function compileOptions(ctx: Ctx, o: SqlQueryOptions): Promise<CompileOptions> {
  const now = o.now ?? Date.now();
  const retention = await getTelemetryRetention(ctx);
  const range = o.from != null && o.to != null && Number.isFinite(o.from) && Number.isFinite(o.to) ? { from: Number(o.from), to: Number(o.to) } : null;
  if (range && range.from >= range.to) throw new ExplorerError('from must be before to', 'invalid');
  return {
    role: o.role ?? 'viewer',
    userId: o.userId || NIL_UUID,
    now,
    range,
    params: o.params ?? {},
    limit: o.limit,
    userTables: await loadUserTables(ctx),
    metricsCutoff: defaultMetricsCutoff(now, retention.metricsRawDays),
  };
}

// ---------------------------------------------------------------- value normalization

const TS_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2}){0,2})?$/;

/** Timestamps as ISO-8601 UTC strings (the session time zone is UTC); other text is kept. */
function isoTimestamp(v: unknown): unknown {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v !== 'string') return v;
  const m = TS_TEXT.exec(v);
  if (!m) return v;
  let zone = m[8] ?? 'Z';
  if (zone !== 'Z') {
    const [, sign, hh, mm = '00'] = /^([+-])(\d{2}):?(\d{2})?/.exec(zone) ?? [];
    zone = `${sign}${hh}:${mm}`;
  }
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}${(m[7] ?? '').slice(0, 4)}${zone}`);
  return Number.isNaN(ms) ? v : new Date(ms).toISOString();
}

function normalize(v: unknown, type: ColType): unknown {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'number': {
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    }
    case 'bool':
      return typeof v === 'boolean' ? v : v === 't' || v === 'true';
    case 'timestamp':
      return isoTimestamp(v);
    case 'json':
      return typeof v === 'string' ? safeJson(v) : v;
    default:
      return typeof v === 'string' ? v : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
}

function safeJson(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function sizeOf(v: unknown): number {
  if (v === null) return 4;
  if (typeof v === 'string') return v.length + 3;
  if (typeof v === 'number' || typeof v === 'boolean') return 8;
  return JSON.stringify(v).length + 1;
}

// ---------------------------------------------------------------- execution

interface PlanTop {
  cost: number;
  rows: number;
  width: number;
}

function resultRows<T>(res: unknown): T[] {
  return ((res as { rows?: T[] }).rows ?? []) as T[];
}

function planTop(res: unknown): PlanTop {
  const row = resultRows<Record<string, unknown>>(res)[0] ?? {};
  let plan = row['QUERY PLAN'] ?? Object.values(row)[0];
  if (typeof plan === 'string') plan = safeJson(plan);
  const top = (Array.isArray(plan) ? (plan[0] as { Plan?: Record<string, unknown> } | undefined)?.Plan : undefined) ?? {};
  return { cost: Number(top['Total Cost']) || 0, rows: Number(top['Plan Rows']) || 0, width: Number(top['Plan Width']) || 0 };
}

function fmtCost(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));
}

function fmtSeconds(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${(ms / 1000).toFixed(1)} s`;
}

/** Database errors the user can fix: cardinality (class 21, a scalar subquery returning several rows), data errors (22), name and type errors (42), limits (53, 54). */
function userFacing(code: string | undefined): boolean {
  return !!code && (code.startsWith('21') || code.startsWith('22') || code.startsWith('42') || code.startsWith('53') || code.startsWith('54') || code === '25006' || code === '0A000' || code === '2F003');
}

function dbMessage(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string } };
  const msg = e?.cause?.message ?? e?.message ?? String(err);
  // drizzle wraps driver errors as "Failed query: <sql> params: ...": keep only the driver message
  return msg.startsWith('Failed query:') ? 'Query failed' : msg;
}

interface Executed {
  rows: unknown[][];
  cost: number;
  bytes: number;
  truncated: boolean;
  warnings: string[];
}

async function cancelBackend(ctx: Ctx, pid: number): Promise<void> {
  try {
    await ctx.db.execute(sql`SELECT pg_cancel_backend(${pid})`);
  } catch (err) {
    ctx.log.warn('explorer: could not cancel a query', err);
  }
}

async function execute(ctx: Ctx, c: CompiledQuery, o: { timeoutMs: number; maxCost: number; signal?: AbortSignal; started: number }): Promise<Executed> {
  const stmt = toSql(render(c.frag));
  const postgres = ctx.dbKind === 'postgres';
  let backend: number | null = null;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    if (backend !== null && ctx.dbKind === 'pglite') void cancelBackend(ctx, backend);
  };
  if (o.signal?.aborted) throw new ExplorerError('Query cancelled', 'cancelled');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      const setup = await tx.execute(sql`SELECT set_config('TimeZone', 'UTC', true) AS tz, pg_backend_pid() AS pid`);
      if (postgres) {
        backend = Number(resultRows<{ pid: number }>(setup)[0]?.pid) || null;
        const left = Math.max(1, Math.round(o.timeoutMs - (performance.now() - o.started)));
        await tx.execute(sql`SELECT set_config('statement_timeout', ${String(left)}, true)`);
      }
      if (cancelled) throw new ExplorerError('Query cancelled', 'cancelled');
      const plan = planTop(await tx.execute(sql`EXPLAIN (FORMAT JSON) ${stmt}`));
      if (plan.cost > o.maxCost) {
        throw new ExplorerError(
          `This query is too expensive to run (estimated cost ${fmtCost(plan.cost)}, the limit is ${fmtCost(o.maxCost)}). Narrow the time range, filter before joining, join on equal keys or aggregate in a subquery.`,
          'too_costly',
        );
      }
      if (Math.min(plan.rows, c.limit + 1) * plan.width > MAX_ESTIMATED_BYTES) {
        throw new ExplorerError('This query would return too much data; select fewer columns or lower the row limit', 'too_large');
      }
      if (cancelled) throw new ExplorerError('Query cancelled', 'cancelled');
      const res = await tx.execute(stmt);
      const raw = resultRows<Record<string, unknown>>(res);
      const warnings: string[] = [];
      let truncated = c.probe && raw.length > c.limit;
      const n = Math.min(raw.length, c.limit);
      const out: unknown[][] = [];
      let bytes = 2;
      for (let i = 0; i < n; i++) {
        const src = raw[i]!;
        const row = c.columns.map((col) => normalize(src[col.key], col.type));
        const size = row.reduce<number>((s, v) => s + sizeOf(v), 2);
        if (bytes + size > MAX_RESULT_BYTES) {
          truncated = true;
          warnings.push(`The result was cut at ${out.length.toLocaleString('en-US')} rows because it is larger than ${MAX_RESULT_BYTES / 1024 / 1024} MB`);
          break;
        }
        bytes += size;
        out.push(row);
      }
      return { rows: out, cost: plan.cost, bytes, truncated, warnings };
    });
  } catch (err) {
    if (err instanceof ExplorerError || err instanceof SqlError || err instanceof HttpError) throw err;
    const code = pgErrorCode(err);
    if (code === '57014') {
      if (cancelled) throw new ExplorerError('Query cancelled', 'cancelled');
      throw new ExplorerError(`The query timed out after ${fmtSeconds(o.timeoutMs)}. Narrow the time range or add filters.`, 'timeout');
    }
    if (userFacing(code)) throw new ExplorerError(humanizeError(dbMessage(err), c.names), 'invalid');
    throw err;
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }
}

export function rangesOut(c: Pick<CompiledQuery, 'timeRanges'>): SqlTimeRange[] {
  return c.timeRanges.map((r) => ({ table: r.table, alias: r.alias, from: new Date(r.from).toISOString(), to: r.to === null ? null : new Date(r.to).toISOString(), source: r.source }));
}

function realUser(id: string | null | undefined): string | null {
  return id && id !== NIL_UUID ? id : null;
}

async function record(
  ctx: Ctx,
  o: SqlQueryOptions,
  outcome: { status: 'ok' | 'error' | 'cancelled' | 'timeout'; rowCount: number; elapsedMs: number; error?: string; tables?: string[] },
): Promise<void> {
  const userId = realUser(o.userId);
  try {
    if (o.audit !== false) {
      await ctx.db.insert(auditLog).values({
        userId,
        action: 'explorer.query',
        entityType: 'explorer',
        entityId: o.entityId ?? null,
        meta: {
          source: o.source ?? 'api',
          status: outcome.status,
          rows: outcome.rowCount,
          elapsedMs: outcome.elapsedMs,
          tables: outcome.tables ?? [],
          sql: o.sql.slice(0, 4000),
          ...(outcome.error ? { error: outcome.error.slice(0, 500) } : {}),
        },
      });
    }
    if (o.history && userId) {
      await ctx.db.insert(explorerHistory).values({
        userId,
        sql: o.sql.slice(0, 100_000),
        params: o.params ?? {},
        status: outcome.status,
        rowCount: outcome.rowCount,
        elapsedMs: outcome.elapsedMs,
        error: outcome.error?.slice(0, 1000) ?? null,
      });
      await ctx.db.execute(sql`DELETE FROM ${explorerHistory} WHERE ${explorerHistory.userId} = ${userId} AND ${explorerHistory.id} NOT IN (
        SELECT h.id FROM ${explorerHistory} h WHERE h.user_id = ${userId} ORDER BY h.created_at DESC LIMIT ${HISTORY_KEEP})`);
    }
  } catch (err) {
    ctx.log.warn('explorer: could not record a query', err);
  }
}

/**
 * Runs a Data explorer query. Throws SqlError (400, with a position) for queries the dialect
 * rejects, ExplorerError (400) for timeouts, cancellations, cost and size limits and database data
 * errors, and HttpError 429 when the user already runs too many queries.
 */
export async function runSqlQuery(ctx: Ctx, o: SqlQueryOptions): Promise<SqlQueryResult> {
  const started = performance.now();
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, Math.round(o.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
  const elapsed = () => Math.round(performance.now() - started);
  let compiled: CompiledQuery | undefined;
  try {
    const release = await acquireSlot(ctx.dbKind, o.userId || NIL_UUID, o.queueMs ?? 0);
    try {
      compiled = compileSql(o.sql, await compileOptions(ctx, o));
      await fillComputed(ctx, compiled.computed);
      const res = await withDbLane(currentLane(), true, () => execute(ctx, compiled!, { timeoutMs, maxCost: o.maxCost ?? maxCostFor(ctx), signal: o.signal, started }), o.signal);
      const result: SqlQueryResult = {
        columns: compiled.columns.map((col) => ({ name: col.name, type: col.type })),
        rows: res.rows,
        stats: {
          rowCount: res.rows.length,
          truncated: res.truncated,
          limit: compiled.limit,
          elapsedMs: elapsed(),
          planCost: Math.round(res.cost * 100) / 100,
          bytes: res.bytes,
          tables: compiled.tables,
          timeRanges: rangesOut(compiled),
          warnings: [...compiled.warnings, ...res.warnings],
        },
      };
      await record(ctx, o, { status: 'ok', rowCount: res.rows.length, elapsedMs: result.stats.elapsedMs, tables: compiled.tables });
      return result;
    } finally {
      release();
    }
  } catch (err) {
    const status = err instanceof ExplorerError && (err.code === 'timeout' || err.code === 'cancelled') ? err.code : 'error';
    if (!(err instanceof HttpError && err.statusCode === 429)) {
      await record(ctx, o, { status, rowCount: 0, elapsedMs: elapsed(), error: errorMessage(err), tables: compiled?.tables });
    }
    throw err;
  }
}

export interface SqlExplainResult {
  /** Planner estimates of the whole statement. */
  cost: number;
  rows: number;
  width: number;
  maxCost: number;
  /** Would the cost cap refuse the query. */
  tooCostly: boolean;
  tables: string[];
  timeRanges: SqlTimeRange[];
  warnings: string[];
  /** Admins only: the compiled statement and the planner's plan. */
  sql?: string;
  plan?: unknown;
}

/** Plans a query without running it: estimates, ranges and (for admins) the compiled SQL. */
export async function explainSqlQuery(ctx: Ctx, o: SqlQueryOptions): Promise<SqlExplainResult> {
  const release = await acquireSlot(ctx.dbKind, o.userId || NIL_UUID, o.queueMs ?? 0);
  try {
    const c = compileSql(o.sql, await compileOptions(ctx, o));
    await fillComputed(ctx, c.computed);
    const rendered = render(c.frag);
    const stmt = toSql(rendered);
    const maxCost = o.maxCost ?? maxCostFor(ctx);
    let res: unknown;
    try {
      res = await ctx.db.transaction(async (tx) => {
        await tx.execute(sql`SET TRANSACTION READ ONLY`);
        await tx.execute(sql`SELECT set_config('TimeZone', 'UTC', true)`);
        if (ctx.dbKind === 'postgres') await tx.execute(sql`SELECT set_config('statement_timeout', '10000', true)`);
        return tx.execute(sql`EXPLAIN (FORMAT JSON) ${stmt}`);
      });
    } catch (err) {
      if (userFacing(pgErrorCode(err))) throw new ExplorerError(humanizeError(dbMessage(err), c.names), 'invalid');
      throw err;
    }
    const top = planTop(res);
    const admin = o.role === 'admin' || o.role === 'owner';
    let plan: unknown;
    if (admin) {
      const row = resultRows<Record<string, unknown>>(res)[0] ?? {};
      plan = row['QUERY PLAN'] ?? Object.values(row)[0];
      if (typeof plan === 'string') plan = safeJson(plan);
    }
    return {
      cost: Math.round(top.cost * 100) / 100,
      rows: top.rows,
      width: top.width,
      maxCost,
      tooCostly: top.cost > maxCost,
      tables: c.tables,
      timeRanges: rangesOut(c),
      warnings: c.warnings,
      ...(admin ? { sql: rendered.text, plan } : {}),
    };
  } finally {
    release();
  }
}
