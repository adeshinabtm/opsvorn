// Where Database Monitoring reads from: the DbmSource interface, its PostgreSQL implementation (one
// pg.Client per database, opened lazily and kept between collections) and a factory override so the
// demo, the dev script and tests can plug in a simulated server.
import pg from 'pg';
import { type DbmColumn, type DbmServerInfo, type DbmTableInfo, explainable } from '../../shared/dbm';

export interface DbmConnectionTarget {
  instanceId: string;
  name: string;
  /** Decrypted connection string. */
  connectionString: string;
  host: string;
  port: number;
  database: string;
  username: string;
}

/** One pg_stat_statements row (cumulative counters since the last reset). */
export interface RawStatement {
  queryid: string;
  userid: string;
  dbid: string;
  user: string | null;
  database: string | null;
  query: string;
  calls: number;
  totalMs: number;
  rows: number;
  sharedHit: number;
  sharedRead: number;
  tempBlks: number;
  blkReadMs: number;
}

/** A non-idle client session from pg_stat_activity. */
export interface RawSession {
  pid: number;
  state: string;
  waitEventType: string | null;
  waitEvent: string | null;
  /** Epoch ms. */
  queryStart: number | null;
  xactStart: number | null;
  stateChange: number | null;
  query: string;
  queryId: string | null;
  application: string | null;
  client: string | null;
  user: string | null;
  database: string | null;
  blockedBy: number[];
  backendType: string | null;
}

export interface RawActivity {
  /** Server clock when the snapshot was taken (epoch ms). */
  now: number;
  /** All client connections, idle ones included. */
  connections: number;
  sessions: RawSession[];
}

/** pg_stat_database counters (cumulative) plus size and transaction ID age. */
export interface RawDatabaseStats {
  database: string;
  xactCommit: number;
  xactRollback: number;
  blksRead: number;
  blksHit: number;
  tupReturned: number;
  tupFetched: number;
  tupInserted: number;
  tupUpdated: number;
  tupDeleted: number;
  deadlocks: number;
  tempBytes: number;
  backends: number;
  sizeBytes: number | null;
  xidAge: number;
}

export interface RawReplication {
  isReplica: boolean;
  /** On a replica: how far replay is behind (ms). */
  lagMs: number | null;
  /** On a primary: connected standbys. */
  replicas: Array<{ name: string; client: string | null; state: string; lagMs: number | null }>;
}

export interface RawTableStats {
  database: string;
  schema: string;
  table: string;
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  liveTup: number;
  deadTup: number;
  sizeBytes: number;
  lastVacuum: number | null;
  columns: string[];
}

export interface RawIndexStats {
  database: string;
  schema: string;
  table: string;
  index: string;
  idxScan: number;
  sizeBytes: number;
  unique: boolean;
  primary: boolean;
  partial: boolean;
  expression: boolean;
  columns: string[];
  definition: string;
}

export interface CountOptions {
  estimate?: boolean;
  windowColumn?: string | null;
  windowMinutes?: number | null;
}

/** Everything the collectors read from a database server. Implementations must be read-only. */
export interface DbmSource {
  info(): Promise<DbmServerInfo>;
  statements(info: DbmServerInfo): Promise<RawStatement[]>;
  activity(info: DbmServerInfo): Promise<RawActivity>;
  databaseStats(): Promise<RawDatabaseStats[]>;
  replication(): Promise<RawReplication>;
  tables(database: string): Promise<RawTableStats[]>;
  indexes(database: string): Promise<RawIndexStats[]>;
  /** EXPLAIN (FORMAT JSON) of a statement with its literal values; never executes it. */
  explain(statement: string, database: string, info: DbmServerInfo): Promise<unknown>;
  listTables(database: string): Promise<DbmTableInfo[]>;
  columns(database: string, schema: string, table: string): Promise<DbmColumn[]>;
  /** Newest value of a timestamp column (epoch ms), null for an empty table. */
  newest(database: string, schema: string, table: string, column: string): Promise<number | null>;
  rowCount(database: string, schema: string, table: string, opts: CountOptions): Promise<number>;
  nullCount(database: string, schema: string, table: string, column: string, opts: CountOptions): Promise<{ total: number; nulls: number }>;
  close(): Promise<void>;
}

export type DbmSourceFactory = (target: DbmConnectionTarget) => DbmSource;

let override: ((target: DbmConnectionTarget) => DbmSource | null) | null = null;

/**
 * Replaces how sources are created (demo, dev script, tests). Return null from `fn` to fall back to
 * a real PostgreSQL connection for that instance.
 */
export function setDbmSourceFactory(fn: ((target: DbmConnectionTarget) => DbmSource | null) | null): void {
  override = fn;
}

export function createDbmSource(target: DbmConnectionTarget): DbmSource {
  return override?.(target) ?? new PgSource(target.connectionString);
}

// ---------------------------------------------------------------------------- connection strings

export interface ParsedConnection {
  host: string;
  port: number;
  database: string;
  username: string;
}

/** Display fields of a postgres:// URL. Throws a readable error for anything else. */
export function parseConnectionString(raw: string): ParsedConnection {
  const value = raw.trim();
  if (!/^postgres(ql)?:\/\//i.test(value)) throw new Error('Use a postgres:// connection string, e.g. postgres://opsvorn:secret@db.internal:5432/app');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The connection string is not a valid URL (percent-encode special characters in the password)');
  }
  const socketHost = url.searchParams.get('host');
  const host = decodeURIComponent(url.hostname) || socketHost || 'localhost';
  const port = Number(url.port || url.searchParams.get('port') || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be between 1 and 65535');
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || decodeURIComponent(url.username) || 'postgres';
  const username = decodeURIComponent(url.username) || url.searchParams.get('user') || '';
  return { host, port, database, username };
}

/** The same server, another database. */
export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString.trim());
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/** Double-quotes an identifier for SQL. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------- PostgreSQL

const num = (v: unknown): number => {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

const CONNECT_TIMEOUT_MS = 5000;
const STATEMENT_TIMEOUT_MS = 10_000;
const MAX_STATEMENTS = 5000;
const MAX_SESSIONS = 500;
const SYSTEM_SCHEMAS = `('pg_catalog', 'information_schema')`;

export class PgSource implements DbmSource {
  private clients = new Map<string, Promise<pg.Client>>();
  private home: string;

  constructor(private connectionString: string) {
    this.home = parseConnectionString(connectionString).database;
  }

  /** Explains and data-monitor reads get their own connections so their transactions and slow counts never interleave with the collectors. */
  private client(database?: string, purpose: 'main' | 'explain' | 'data' = 'main'): Promise<pg.Client> {
    const db = database && database !== this.home ? database : this.home;
    const key = `${purpose}:${db}`;
    let entry = this.clients.get(key);
    if (!entry) {
      const conn = db === this.home ? this.connectionString : withDatabase(this.connectionString, db);
      const client = new pg.Client({
        connectionString: conn,
        application_name: 'opsvorn-dbm',
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        statement_timeout: STATEMENT_TIMEOUT_MS,
        query_timeout: STATEMENT_TIMEOUT_MS + 2000,
        lock_timeout: 2000,
        keepAlive: true,
      });
      // A dropped connection is reopened by the next collection.
      client.on('error', () => this.clients.delete(key));
      client.on('end', () => this.clients.delete(key));
      entry = client.connect().then(
        () => client,
        (err: unknown) => {
          this.clients.delete(key);
          throw err;
        },
      );
      this.clients.set(key, entry);
    }
    return entry;
  }

  private async query<T = Record<string, unknown>>(sql: string, params: unknown[] = [], database?: string, purpose: 'main' | 'data' = 'main'): Promise<T[]> {
    const client = await this.client(database, purpose);
    const res = await client.query(sql, params);
    return res.rows as T[];
  }

  async info(): Promise<DbmServerInfo> {
    const [base] = await this.query(`
      SELECT current_setting('server_version') AS version,
             current_setting('server_version_num')::int AS version_num,
             current_setting('max_connections')::int AS max_connections,
             current_setting('superuser_reserved_connections')::int AS reserved,
             pg_is_in_recovery() AS replica,
             extract(epoch from pg_postmaster_start_time()) * 1000 AS started_at,
             current_database() AS database,
             current_user AS "user",
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
             pg_has_role(current_user, 'pg_monitor', 'MEMBER') AS monitor,
             to_regprocedure('opsvorn.explain_statement(text)') IS NOT NULL AS explainable`);
    const databases = await this.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname`);
    const extensions = await this.query<{ extname: string }>(`SELECT extname FROM pg_extension ORDER BY extname`);
    const settings = await this.query<{ name: string; setting: string }>(
      `SELECT name, setting FROM pg_settings WHERE name IN ('shared_preload_libraries', 'track_io_timing', 'track_activity_query_size', 'compute_query_id',
         'pg_stat_statements.track', 'pg_stat_statements.max', 'shared_buffers', 'work_mem', 'idle_in_transaction_session_timeout', 'max_connections', 'autovacuum')`,
    );
    const info: DbmServerInfo = {
      version: String(base?.version ?? ''),
      versionNum: num(base?.version_num),
      maxConnections: num(base?.max_connections),
      reservedConnections: num(base?.reserved),
      isReplica: base?.replica === true,
      startedAt: numOrNull(base?.started_at),
      database: String(base?.database ?? this.home),
      user: String(base?.user ?? ''),
      databases: databases.map((d) => d.datname),
      extensions: extensions.map((e) => e.extname),
      statementsEnabled: false,
      statementsError: null,
      explainFunction: base?.explainable === true,
      monitorRole: base?.superuser === true || base?.monitor === true,
      settings: Object.fromEntries(settings.map((s) => [s.name, s.setting])),
    };
    if (!info.extensions.includes('pg_stat_statements')) {
      info.statementsError = 'The pg_stat_statements extension is not created in this database';
    } else {
      try {
        await this.query('SELECT 1 FROM pg_stat_statements LIMIT 1');
        info.statementsEnabled = true;
      } catch (err) {
        info.statementsError = err instanceof Error ? err.message : String(err);
      }
    }
    return info;
  }

  async statements(info: DbmServerInfo): Promise<RawStatement[]> {
    const total = info.versionNum >= 130000 ? 'total_exec_time' : 'total_time';
    const readTime = info.versionNum >= 170000 ? 'shared_blk_read_time' : 'blk_read_time';
    const rows = await this.query(
      `SELECT s.queryid::text AS queryid, s.userid::text AS userid, s.dbid::text AS dbid, r.rolname AS "user", d.datname AS database,
              s.query, s.calls, s.${total} AS total_ms, s.rows, s.shared_blks_hit, s.shared_blks_read,
              s.temp_blks_read + s.temp_blks_written AS temp_blks, s.${readTime} AS blk_read_ms
         FROM pg_stat_statements s
         LEFT JOIN pg_roles r ON r.oid = s.userid
         LEFT JOIN pg_database d ON d.oid = s.dbid
        WHERE s.queryid IS NOT NULL AND s.query IS NOT NULL AND s.query <> '<insufficient privilege>'
        ORDER BY s.${total} DESC
        LIMIT ${MAX_STATEMENTS}`,
    );
    return rows.map((r) => ({
      queryid: String(r.queryid),
      userid: String(r.userid),
      dbid: String(r.dbid),
      user: strOrNull(r.user),
      database: strOrNull(r.database),
      query: String(r.query),
      calls: num(r.calls),
      totalMs: num(r.total_ms),
      rows: num(r.rows),
      sharedHit: num(r.shared_blks_hit),
      sharedRead: num(r.shared_blks_read),
      tempBlks: num(r.temp_blks),
      blkReadMs: num(r.blk_read_ms),
    }));
  }

  async activity(info: DbmServerInfo): Promise<RawActivity> {
    const queryId = info.versionNum >= 140000 ? 'a.query_id::text' : 'NULL::text';
    const [head] = await this.query(
      `SELECT extract(epoch from clock_timestamp()) * 1000 AS now, count(*) AS connections FROM pg_stat_activity WHERE backend_type = 'client backend'`,
    );
    const rows = await this.query(
      `SELECT a.pid, a.state, a.wait_event_type, a.wait_event,
              extract(epoch from a.query_start) * 1000 AS query_start,
              extract(epoch from a.xact_start) * 1000 AS xact_start,
              extract(epoch from a.state_change) * 1000 AS state_change,
              a.query, ${queryId} AS query_id, a.application_name, a.client_addr::text AS client, a.usename AS "user", a.datname AS database,
              pg_blocking_pids(a.pid) AS blocked_by, a.backend_type
         FROM pg_stat_activity a
        WHERE a.pid <> pg_backend_pid() AND a.state IS NOT NULL AND a.state <> 'idle'
          AND a.backend_type = 'client backend' AND coalesce(a.application_name, '') <> 'opsvorn-dbm'
        ORDER BY a.query_start NULLS LAST
        LIMIT ${MAX_SESSIONS}`,
    );
    return {
      now: num(head?.now) || Date.now(),
      connections: num(head?.connections),
      sessions: rows.map((r) => ({
        pid: num(r.pid),
        state: String(r.state ?? ''),
        waitEventType: strOrNull(r.wait_event_type),
        waitEvent: strOrNull(r.wait_event),
        queryStart: numOrNull(r.query_start),
        xactStart: numOrNull(r.xact_start),
        stateChange: numOrNull(r.state_change),
        query: String(r.query ?? ''),
        queryId: strOrNull(r.query_id) && r.query_id !== '0' ? String(r.query_id) : null,
        application: strOrNull(r.application_name),
        client: strOrNull(r.client),
        user: strOrNull(r.user),
        database: strOrNull(r.database),
        blockedBy: Array.isArray(r.blocked_by) ? (r.blocked_by as unknown[]).map(num) : [],
        backendType: strOrNull(r.backend_type),
      })),
    };
  }

  async databaseStats(): Promise<RawDatabaseStats[]> {
    const rows = await this.query(
      `SELECT d.datname AS database, d.xact_commit, d.xact_rollback, d.blks_read, d.blks_hit, d.tup_returned, d.tup_fetched,
              d.tup_inserted, d.tup_updated, d.tup_deleted, d.deadlocks, d.temp_bytes, d.numbackends,
              CASE WHEN has_database_privilege(d.datname, 'CONNECT') THEN pg_database_size(d.datname) END AS size_bytes,
              age(db.datfrozenxid) AS xid_age
         FROM pg_stat_database d
         JOIN pg_database db ON db.oid = d.datid
        WHERE d.datname IS NOT NULL AND db.datallowconn AND NOT db.datistemplate`,
    );
    return rows.map((r) => ({
      database: String(r.database),
      xactCommit: num(r.xact_commit),
      xactRollback: num(r.xact_rollback),
      blksRead: num(r.blks_read),
      blksHit: num(r.blks_hit),
      tupReturned: num(r.tup_returned),
      tupFetched: num(r.tup_fetched),
      tupInserted: num(r.tup_inserted),
      tupUpdated: num(r.tup_updated),
      tupDeleted: num(r.tup_deleted),
      deadlocks: num(r.deadlocks),
      tempBytes: num(r.temp_bytes),
      backends: num(r.numbackends),
      sizeBytes: numOrNull(r.size_bytes),
      xidAge: num(r.xid_age),
    }));
  }

  async replication(): Promise<RawReplication> {
    const [head] = await this.query(
      `SELECT pg_is_in_recovery() AS replica,
              CASE WHEN NOT pg_is_in_recovery() THEN NULL
                   WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0
                   ELSE extract(epoch from (now() - pg_last_xact_replay_timestamp())) * 1000 END AS lag_ms`,
    );
    const replicas = head?.replica
      ? []
      : await this.query(
          `SELECT coalesce(application_name, '') AS name, client_addr::text AS client, state, extract(epoch from replay_lag) * 1000 AS lag_ms FROM pg_stat_replication`,
        );
    return {
      isReplica: head?.replica === true,
      lagMs: numOrNull(head?.lag_ms),
      replicas: replicas.map((r) => ({ name: String(r.name), client: strOrNull(r.client), state: String(r.state ?? ''), lagMs: numOrNull(r.lag_ms) })),
    };
  }

  async tables(database: string): Promise<RawTableStats[]> {
    const rows = await this.query(
      `SELECT current_database() AS database, schemaname, relname, seq_scan, seq_tup_read, coalesce(idx_scan, 0) AS idx_scan,
              n_live_tup, n_dead_tup, pg_total_relation_size(relid) AS size_bytes,
              extract(epoch from greatest(last_autovacuum, last_vacuum)) * 1000 AS last_vacuum,
              ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = relid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns
         FROM pg_stat_user_tables
        ORDER BY pg_total_relation_size(relid) DESC
        LIMIT 500`,
      [],
      database,
    );
    return rows.map((r) => ({
      database: String(r.database),
      schema: String(r.schemaname),
      table: String(r.relname),
      seqScan: num(r.seq_scan),
      seqTupRead: num(r.seq_tup_read),
      idxScan: num(r.idx_scan),
      liveTup: num(r.n_live_tup),
      deadTup: num(r.n_dead_tup),
      sizeBytes: num(r.size_bytes),
      lastVacuum: numOrNull(r.last_vacuum),
      columns: Array.isArray(r.columns) ? (r.columns as unknown[]).map(String) : [],
    }));
  }

  async indexes(database: string): Promise<RawIndexStats[]> {
    const rows = await this.query(
      `SELECT current_database() AS database, s.schemaname, s.relname, s.indexrelname, s.idx_scan, pg_relation_size(s.indexrelid) AS size_bytes,
              i.indisunique, i.indisprimary, i.indpred IS NOT NULL AS partial, i.indexprs IS NOT NULL AS expression,
              pg_get_indexdef(s.indexrelid) AS definition,
              ARRAY(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                     WHERE k.ord <= i.indnkeyatts
                     ORDER BY k.ord) AS columns
         FROM pg_stat_user_indexes s
         JOIN pg_index i ON i.indexrelid = s.indexrelid
        LIMIT 2000`,
      [],
      database,
    );
    return rows.map((r) => ({
      database: String(r.database),
      schema: String(r.schemaname),
      table: String(r.relname),
      index: String(r.indexrelname),
      idxScan: num(r.idx_scan),
      sizeBytes: num(r.size_bytes),
      unique: r.indisunique === true,
      primary: r.indisprimary === true,
      partial: r.partial === true,
      expression: r.expression === true,
      columns: Array.isArray(r.columns) ? (r.columns as unknown[]).map(String) : [],
      definition: String(r.definition ?? ''),
    }));
  }

  async explain(statement: string, database: string, info: DbmServerInfo): Promise<unknown> {
    const client = await this.client(database, 'explain');
    if (info.explainFunction && database === info.database) {
      const res = await client.query(`SELECT opsvorn.explain_statement($1) AS plan`, [statement]);
      return res.rows[0]?.plan ?? null;
    }
    // The extended protocol refuses multi-statement text; READ ONLY + ROLLBACK keep EXPLAIN harmless.
    // It would also bind $1 as a protocol parameter, so generic plans need the helper function.
    if (!explainable(statement)) throw new Error('Only statements with literal values can be explained without opsvorn.explain_statement');
    await client.query('BEGIN READ ONLY');
    try {
      const res = await client.query({ text: `EXPLAIN (FORMAT JSON) ${statement}`, queryMode: 'extended' } as pg.QueryConfig);
      const row = res.rows[0] as Record<string, unknown> | undefined;
      return row ? (row['QUERY PLAN'] ?? Object.values(row)[0] ?? null) : null;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
    }
  }

  async listTables(database: string): Promise<DbmTableInfo[]> {
    const tables = await this.query(
      `SELECT current_database() AS database, n.nspname AS schema, c.relname AS "table", greatest(c.reltuples, 0)::bigint AS rows,
              pg_total_relation_size(c.oid) AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS} AND n.nspname NOT LIKE 'pg_toast%'
        ORDER BY n.nspname, c.relname
        LIMIT 500`,
      [],
      database,
      'data',
    );
    const cols = await this.query(
      `SELECT table_schema, table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema NOT IN ${SYSTEM_SCHEMAS} AND table_schema NOT LIKE 'pg_toast%'
        ORDER BY table_schema, table_name, ordinal_position
        LIMIT 20000`,
      [],
      database,
      'data',
    );
    const byTable = new Map<string, DbmColumn[]>();
    for (const c of cols) {
      const key = `${c.table_schema}.${c.table_name}`;
      const list = byTable.get(key) ?? [];
      list.push({ name: String(c.column_name), type: String(c.data_type), nullable: c.is_nullable === 'YES' });
      byTable.set(key, list);
    }
    return tables.map((t) => ({
      database: String(t.database),
      schema: String(t.schema),
      table: String(t.table),
      rows: num(t.rows),
      bytes: num(t.bytes),
      columns: byTable.get(`${t.schema}.${t.table}`) ?? [],
    }));
  }

  async columns(database: string, schema: string, table: string): Promise<DbmColumn[]> {
    const rows = await this.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, table],
      database,
      'data',
    );
    return rows.map((c) => ({ name: String(c.column_name), type: String(c.data_type), nullable: c.is_nullable === 'YES' }));
  }

  async newest(database: string, schema: string, table: string, column: string): Promise<number | null> {
    const [row] = await this.query(
      `SELECT extract(epoch from max(${quoteIdent(column)})) * 1000 AS v FROM ${quoteIdent(schema)}.${quoteIdent(table)}`,
      [],
      database,
      'data',
    );
    return numOrNull(row?.v);
  }

  private windowClause(opts: CountOptions): { where: string; params: unknown[] } {
    if (!opts.windowColumn || !opts.windowMinutes) return { where: '', params: [] };
    return { where: ` WHERE ${quoteIdent(opts.windowColumn)} >= now() - make_interval(mins => $1::int)`, params: [Math.round(opts.windowMinutes)] };
  }

  async rowCount(database: string, schema: string, table: string, opts: CountOptions): Promise<number> {
    if (opts.estimate) {
      const [row] = await this.query(
        `SELECT greatest(c.reltuples, 0)::bigint AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, table],
        database,
        'data',
      );
      if (!row) throw new Error(`Table ${schema}.${table} does not exist`);
      return num(row.n);
    }
    const w = this.windowClause(opts);
    const [row] = await this.query(`SELECT count(*) AS n FROM ${quoteIdent(schema)}.${quoteIdent(table)}${w.where}`, w.params, database, 'data');
    return num(row?.n);
  }

  async nullCount(database: string, schema: string, table: string, column: string, opts: CountOptions): Promise<{ total: number; nulls: number }> {
    const w = this.windowClause(opts);
    const [row] = await this.query(
      `SELECT count(*) AS total, count(*) FILTER (WHERE ${quoteIdent(column)} IS NULL) AS nulls FROM ${quoteIdent(schema)}.${quoteIdent(table)}${w.where}`,
      w.params,
      database,
      'data',
    );
    return { total: num(row?.total), nulls: num(row?.nulls) };
  }

  async close(): Promise<void> {
    const entries = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(entries.map((p) => p.then((c) => c.end()).catch(() => undefined)));
  }
}
