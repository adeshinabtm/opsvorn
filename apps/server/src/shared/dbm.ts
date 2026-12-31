// Database Monitoring types and pure helpers shared by the server (api/databases.ts, telemetry/dbm)
// and the web UI (@shared/dbm).
//
// Conventions: times are epoch milliseconds, durations milliseconds. A query "signature" is a hash of
// the statement with every literal and bind placeholder replaced, so pg_stat_statements text
// ("WHERE id = $1"), live sessions ("WHERE id = 42") and APM spans ("WHERE id = ?") of the same
// statement share one signature.

export type Point = [number, number | null];

export const DBM_ENGINES = ['postgresql'] as const;
export type DbmEngine = (typeof DBM_ENGINES)[number];

/** Maximum databases an instance can explicitly inspect for tables, indexes and plans. */
export const DBM_MAX_DATABASES = 50;

/** pending: not collected yet · ok · degraded: connected but a collector failed · error: unreachable · paused */
export type DbmInstanceStatus = 'pending' | 'ok' | 'degraded' | 'error' | 'paused';

export interface DbmInstanceOptions {
  /** Query metrics from pg_stat_statements every minute. */
  collectStatements: boolean;
  /** Session samples from pg_stat_activity every 10 seconds. */
  collectSamples: boolean;
  /** EXPLAIN sampled statements that carry their literal values (never EXPLAIN ANALYZE). */
  explainPlans: boolean;
  recommendations: boolean;
  /** Databases inspected for tables, indexes and explain plans; empty = the connection's database. */
  databases: string[];
  /** Sessions whose current query runs longer than this are flagged. */
  longRunningSec: number;
  /** Sessions idle in a transaction longer than this are flagged. */
  idleInTransactionSec: number;
}

export const DBM_DEFAULT_OPTIONS: DbmInstanceOptions = {
  collectStatements: true,
  collectSamples: true,
  explainPlans: true,
  recommendations: true,
  databases: [],
  longRunningSec: 30,
  idleInTransactionSec: 60,
};

export interface DbmServerInfo {
  version: string;
  versionNum: number;
  maxConnections: number;
  reservedConnections: number;
  isReplica: boolean;
  startedAt: number | null;
  /** The connected database and the user Opsvorn signs in as. */
  database: string;
  user: string;
  /** Databases that accept connections (excluding templates). */
  databases: string[];
  extensions: string[];
  /** pg_stat_statements is created and loaded. */
  statementsEnabled: boolean;
  statementsError: string | null;
  /** The optional explain_statement(text) helper exists in the connected database. */
  explainFunction: boolean;
  /** Membership of pg_monitor (or superuser): needed to see other users' queries. */
  monitorRole: boolean;
  settings: Record<string, string>;
}

export interface DbmCheck {
  key: string;
  label: string;
  ok: boolean;
  /** Warnings do not block collection (track_io_timing off, no explain helper ...). */
  level: 'ok' | 'warning' | 'error';
  detail: string;
  fix?: string;
}

export interface DbmTestResult {
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
  info: DbmServerInfo | null;
  checks: DbmCheck[];
}

export interface DbmInstanceSummary {
  /** Statement executions per second over the last 15 minutes. */
  qps: number | null;
  meanMs: number | null;
  activeSessions: number | null;
  connections: number | null;
  maxConnections: number | null;
  cacheHitPct: number | null;
  replicationLagMs: number | null;
  tps: number | null;
  openRecommendations: number;
  alertingMonitors: number;
  qpsSpark: Point[];
}

export interface DbmInstance {
  id: string;
  name: string;
  engine: DbmEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  /** Private location it is reached from; null when Opsvorn connects itself. */
  locationId: string | null;
  env: string | null;
  tags: Record<string, string>;
  serviceId: string | null;
  serviceName: string | null;
  enabled: boolean;
  status: DbmInstanceStatus;
  lastError: string | null;
  lastCollectedAt: number | null;
  lastCheckedAt: number | null;
  failures: number;
  backoffUntil: number | null;
  version: string | null;
  info: DbmServerInfo | null;
  checks: DbmCheck[];
  options: DbmInstanceOptions;
  createdAt: number;
  updatedAt: number;
  summary?: DbmInstanceSummary;
}

export interface DbmInstanceInput {
  name: string;
  /** postgres://user:password@host:5432/db?sslmode=require (stored encrypted, never returned). */
  connectionString?: string;
  /** Private location to connect from; null (or Opsvorn's own location) connects from Opsvorn. */
  locationId?: string | null;
  env?: string | null;
  tags?: Record<string, string>;
  serviceId?: string | null;
  enabled?: boolean;
  options?: Partial<DbmInstanceOptions>;
}

// ------------------------------------------------------------------ queries

export const DBM_QUERY_SORTS = ['total', 'mean', 'calls', 'rows', 'io', 'temp'] as const;
export type DbmQuerySort = (typeof DBM_QUERY_SORTS)[number];

export const DBM_QUERY_SORT_LABELS: Record<DbmQuerySort, string> = {
  total: 'Total time',
  mean: 'Average latency',
  calls: 'Calls',
  rows: 'Rows',
  io: 'Disk reads',
  temp: 'Temp spill',
};

export interface DbmQueryTotals {
  calls: number;
  totalMs: number;
  meanMs: number | null;
  rows: number;
  sharedHit: number;
  sharedRead: number;
  tempBlks: number;
  /** Shared buffer hit ratio (0-100), null without block activity. */
  hitPct: number | null;
}

export interface DbmQueryRow extends DbmQueryTotals {
  signature: string;
  instanceId: string;
  instanceName: string;
  query: string;
  op: string | null;
  table: string | null;
  databases: string[];
  users: string[];
  rowsPerCall: number | null;
  /** Share of the instance's total execution time in the range (0-100). */
  pctTime: number;
  spark: Point[];
}

export interface DbmQueryList {
  from: number;
  to: number;
  step: number;
  rows: DbmQueryRow[];
  total: number;
}

export interface DbmCallerService {
  service: string;
  env: string | null;
  spans: number;
  avgMs: number;
  p95Ms: number;
  errors: number;
}

export interface DbmCallerTrace {
  traceId: string;
  spanId: string;
  service: string;
  resource: string;
  durationMs: number;
  start: number;
  error: boolean;
}

export interface DbmCallers {
  services: DbmCallerService[];
  traces: DbmCallerTrace[];
  /** Spans looked at; `truncated` when the range had more than the scan limit. */
  scanned: number;
  truncated: boolean;
}

export interface DbmQueryDetail {
  signature: string;
  query: string;
  op: string | null;
  table: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Every instance that runs the statement, also when the detail is filtered to one. */
  instances: Array<{ id: string; name: string; databases: string[]; users: string[] }>;
  totals: DbmQueryTotals;
  from: number;
  to: number;
  step: number;
  series: {
    /** Executions per second. */
    calls: Point[];
    meanMs: Point[];
    /** Milliseconds of execution per second: the query's share of the database's load. */
    load: Point[];
    rowsPerCall: Point[];
    sharedHit: Point[];
    sharedRead: Point[];
    tempBlks: Point[];
  };
  waits: Array<{ group: string; samples: number }>;
  samples: DbmSample[];
  plans: DbmPlanSummary[];
  planChanges: DbmPlanChange[];
  callers: DbmCallers | null;
}

// ------------------------------------------------------------------ samples and activity

export interface DbmSample {
  id: string;
  instanceId: string;
  instanceName?: string;
  ts: number;
  pid: number;
  /** active · idle in transaction · idle in transaction (aborted) · fastpath function call · disabled */
  state: string;
  waitEventType: string | null;
  waitEvent: string | null;
  waitGroup: string;
  /** Age of the current statement; for a session idle in transaction, how long it has been idle. */
  durationMs: number | null;
  /** Age of the open transaction. */
  xactMs: number | null;
  query: string;
  signature: string | null;
  truncated: boolean;
  application: string | null;
  client: string | null;
  user: string | null;
  database: string | null;
  blockedBy: number[];
  backendType: string | null;
}

export interface DbmBlockingNode {
  session: DbmSample;
  blocked: DbmBlockingNode[];
  /** Sessions waiting on this one, directly or through a chain. */
  totalBlocked: number;
}

export interface DbmActivity {
  from: number;
  to: number;
  step: number;
  /** Average sessions per wait group (CPU, Lock, IO ...) in each bucket. */
  series: Array<{ key: string; points: Point[] }>;
  connections: Point[];
  maxConnections: number | null;
  /** The latest snapshot at or before `at`. */
  current: { at: number | null; sessions: DbmSample[] };
  blocking: DbmBlockingNode[];
  longRunning: DbmSample[];
  idleInTransaction: DbmSample[];
  waits: Array<{ group: string; event: string; samples: number }>;
}

export interface DbmSampleList {
  rows: DbmSample[];
  total: number;
}

// ------------------------------------------------------------------ instance metrics

export interface DbmInstanceMetrics {
  from: number;
  to: number;
  step: number;
  series: Record<string, Point[]>;
}

/** Instance-level series names: per-second rates unless noted. */
export const DBM_INSTANCE_SERIES = {
  qps: 'Queries / s',
  meanMs: 'Average query latency (ms)',
  tps: 'Transactions / s',
  rollbacks: 'Rollbacks / s',
  connections: 'Connections',
  activeSessions: 'Active sessions',
  cacheHitPct: 'Buffer cache hit ratio (%)',
  rowsFetched: 'Rows fetched / s',
  rowsWritten: 'Rows written / s',
  deadlocks: 'Deadlocks',
  tempBytes: 'Temp file bytes / s',
  replicationLagMs: 'Replication lag (ms)',
  dbSizeBytes: 'Database size (bytes)',
} as const;

// ------------------------------------------------------------------ explain plans

export interface DbmPlanNode {
  id: number;
  type: string;
  relation: string | null;
  index: string | null;
  alias: string | null;
  joinType: string | null;
  strategy: string | null;
  parentRelationship: string | null;
  startupCost: number;
  totalCost: number;
  /** Cost of this node alone (total minus its children's totals). */
  selfCost: number;
  rows: number;
  width: number;
  /** Conditions and keys: "Index Cond: (id = ?)", "Filter: …", "Sort Key: …". */
  details: string[];
  children: DbmPlanNode[];
}

export interface DbmPlanSummary {
  id: string;
  instanceId: string;
  instanceName?: string;
  signature: string;
  database: string | null;
  planHash: string;
  totalCost: number;
  rows: number;
  nodeCount: number;
  /** The node with the highest own cost. */
  hottest: { type: string; relation: string | null; selfCost: number; pct: number } | null;
  firstSeenAt: number;
  lastSeenAt: number;
  timesSeen: number;
}

export interface DbmPlanDetail extends DbmPlanSummary {
  query: string;
  root: DbmPlanNode;
  raw: unknown;
}

export interface DbmPlanChange {
  at: number;
  instanceId: string;
  signature: string;
  fromPlanId: string;
  toPlanId: string;
  fromCost: number;
  toCost: number;
  fromHottest: string | null;
  toHottest: string | null;
  query?: string;
}

// ------------------------------------------------------------------ recommendations

export const DBM_RECOMMENDATION_KINDS = [
  'missing_index',
  'seq_scan',
  'unused_index',
  'duplicate_index',
  'bloat',
  'cache_hit',
  'replication_lag',
  'xid_wraparound',
  'connections',
  'idle_in_transaction',
  'temp_spill',
  'setup',
] as const;
export type DbmRecommendationKind = (typeof DBM_RECOMMENDATION_KINDS)[number];

export const DBM_RECOMMENDATION_LABELS: Record<DbmRecommendationKind, string> = {
  missing_index: 'Missing index',
  seq_scan: 'Sequential scans',
  unused_index: 'Unused index',
  duplicate_index: 'Duplicate index',
  bloat: 'Table bloat',
  cache_hit: 'Cache hit ratio',
  replication_lag: 'Replication lag',
  xid_wraparound: 'Transaction ID wraparound',
  connections: 'Connection saturation',
  idle_in_transaction: 'Idle in transaction',
  temp_spill: 'Temp file spill',
  setup: 'Setup',
};

export type DbmRecommendationSeverity = 'critical' | 'warning' | 'info';
export type DbmRecommendationStatus = 'open' | 'dismissed' | 'resolved';

export interface DbmRecommendation {
  id: string;
  instanceId: string;
  instanceName?: string;
  kind: DbmRecommendationKind;
  severity: DbmRecommendationSeverity;
  title: string;
  /** Table, index, database or query the recommendation is about. */
  target: string;
  /** What Opsvorn saw, with the numbers. */
  why: string;
  /** What to do: SQL or a setting to change. */
  fix: string;
  details: Record<string, unknown>;
  signature: string | null;
  status: DbmRecommendationStatus;
  firstSeenAt: number;
  lastSeenAt: number;
  resolvedAt: number | null;
}

// ------------------------------------------------------------------ data observability

export const DBM_MONITOR_KINDS = ['freshness', 'volume', 'schema', 'null_rate'] as const;
export type DbmMonitorKind = (typeof DBM_MONITOR_KINDS)[number];

export const DBM_MONITOR_LABELS: Record<DbmMonitorKind, string> = {
  freshness: 'Freshness',
  volume: 'Volume',
  schema: 'Schema change',
  null_rate: 'Null rate',
};

export interface DbmMonitorConfig {
  /** freshness: alert when the newest row is older than this. */
  maxAgeMinutes?: number;
  /** volume: width of the expected band in robust standard deviations (default 3). */
  sensitivity?: number;
  /** volume: hard bounds, checked even while the band is still learning. */
  minRows?: number | null;
  maxRows?: number | null;
  /** volume: read the planner's estimate (pg_class.reltuples) instead of count(*). */
  estimate?: boolean;
  /** null_rate: alert above this percentage of NULLs. */
  maxNullPct?: number;
  /** null_rate/volume: only rows whose `windowColumn` is within the last `windowMinutes`. */
  windowColumn?: string | null;
  windowMinutes?: number | null;
  /** schema: also page (not only notify) when the columns change. */
  alertOnChange?: boolean;
}

/** ok · alert · learning (volume band needs history) · changed (schema) · no_data · error */
export type DbmMonitorState = 'ok' | 'alert' | 'learning' | 'changed' | 'no_data' | 'error';

export interface DbmColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface DbmMonitor {
  id: string;
  instanceId: string;
  instanceName?: string;
  name: string;
  database: string | null;
  schema: string;
  table: string;
  kind: DbmMonitorKind;
  column: string | null;
  config: DbmMonitorConfig;
  intervalSec: number;
  severity: 'critical' | 'high' | 'warning' | 'info';
  serviceId: string | null;
  serviceName?: string | null;
  channelIds: string[];
  enabled: boolean;
  state: DbmMonitorState;
  lastValue: number | null;
  lastLow: number | null;
  lastHigh: number | null;
  lastMessage: string | null;
  lastCheckedAt: number | null;
  lastChangeAt: number | null;
  columns: DbmColumn[];
  createdAt: number;
  updatedAt: number;
}

export interface DbmMonitorInput {
  instanceId: string;
  name?: string;
  database?: string | null;
  schema?: string;
  table: string;
  kind: DbmMonitorKind;
  column?: string | null;
  config?: DbmMonitorConfig;
  intervalSec?: number;
  severity?: 'critical' | 'high' | 'warning' | 'info';
  serviceId?: string | null;
  channelIds?: string[];
  enabled?: boolean;
}

export interface DbmMonitorResult {
  ts: number;
  value: number | null;
  low: number | null;
  high: number | null;
  state: DbmMonitorState;
  message: string | null;
}

export interface DbmTableInfo {
  database: string;
  schema: string;
  table: string;
  rows: number;
  bytes: number;
  columns: DbmColumn[];
}

// ------------------------------------------------------------------ overview

export interface DbmOverview {
  from: number;
  to: number;
  instances: DbmInstance[];
  totals: {
    instances: number;
    healthy: number;
    qps: number | null;
    meanMs: number | null;
    activeSessions: number | null;
    openRecommendations: number;
    criticalRecommendations: number;
    alertingMonitors: number;
    monitors: number;
  };
  topQueries: DbmQueryRow[];
  recommendations: DbmRecommendation[];
  planChanges: DbmPlanChange[];
  monitors: DbmMonitor[];
}

// ------------------------------------------------------------------ wait groups

export const WAIT_GROUPS = ['CPU', 'Lock', 'LWLock', 'IO', 'Client', 'IPC', 'Timeout', 'BufferPin', 'Extension', 'Activity', 'Idle in transaction'] as const;

export const WAIT_GROUP_COLORS: Record<string, string> = {
  CPU: '#34d399',
  Lock: '#fb7185',
  LWLock: '#fb923c',
  IO: '#38bdf8',
  Client: '#a78bfa',
  IPC: '#fbbf24',
  Timeout: '#94a3b8',
  BufferPin: '#f472b6',
  Extension: '#2dd4bf',
  Activity: '#64748b',
  'Idle in transaction': '#facc15',
};

export const WAIT_GROUP_HELP: Record<string, string> = {
  CPU: 'Running on CPU (active, not waiting)',
  Lock: 'Waiting for a heavyweight lock held by another session (row, table or transaction locks)',
  LWLock: 'Waiting for a lightweight lock protecting shared memory (buffer mapping, WAL insert …)',
  IO: 'Waiting for a disk read or write',
  Client: 'Waiting for the client to send or read data',
  IPC: 'Waiting for another server process',
  Timeout: 'Sleeping until a timeout expires (pg_sleep, vacuum delay …)',
  BufferPin: 'Waiting to pin a buffer another session holds',
  Extension: 'Waiting inside an extension',
  Activity: 'Background process waiting for work',
  'Idle in transaction': 'Holding a transaction open (and its locks) without running a statement',
};

/** Groups a pg_stat_activity row the way the active sessions chart stacks it. */
export function waitGroupOf(state: string | null, waitEventType: string | null): string {
  if (state && state.startsWith('idle in transaction')) return 'Idle in transaction';
  if (!waitEventType) return 'CPU';
  return (WAIT_GROUPS as readonly string[]).includes(waitEventType) ? waitEventType : 'CPU';
}

// ------------------------------------------------------------------ SQL normalization

type Tok = { k: 'word' | 'lit' | 'ph' | 'punct' | 'ident'; v: string; numbered?: boolean };

const OPERATOR_CHARS = '+-*/<>=~!@#%^&|`?';

/** Splits SQL into tokens, dropping comments and whitespace. Literals and placeholders become "?". */
function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  const n = sql.length;
  let i = 0;
  const push = (k: Tok['k'], v: string) => out.push({ k, v });
  // "?" is a placeholder (JDBC, obfuscated text) unless it is part of an operator such as ?| ?& @? ?-.
  const placeholderAt = (p: number) => sql[p] === '?' && !/[|&-]/.test(sql[p + 1] ?? '') && sql[p - 1] !== '@' && sql[p - 1] !== '#';
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f') {
      i++;
      continue;
    }
    if (c === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    // String literals, with an optional E/N/B/X/U& prefix.
    const prefixed = /[eEnNbBxX]/.test(c) && next === "'" && !/[\w$]/.test(sql[i - 1] ?? '');
    if (c === "'" || prefixed) {
      const escapes = c === 'e' || c === 'E';
      i += prefixed ? 2 : 1;
      while (i < n) {
        if (escapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      push('lit', '?');
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      push('ident', sql.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const ph = /^\$\d+/.exec(sql.slice(i, i + 12));
      if (ph) {
        out.push({ k: 'ph', v: '?', numbered: true });
        i += ph[0].length;
        continue;
      }
      const tag = /^\$([A-Za-z_][\w]*)?\$/.exec(sql.slice(i, i + 64));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? n : end + tag[0].length;
        push('lit', '?');
        continue;
      }
    }
    if (c === ':' && next === ':') {
      push('punct', '::');
      i += 2;
      continue;
    }
    if (c === ':' && /[A-Za-z_]/.test(next)) {
      let j = i + 1;
      while (j < n && /[\w]/.test(sql[j]!)) j++;
      push('ph', '?');
      i = j;
      continue;
    }
    if (placeholderAt(i)) {
      push('ph', '?');
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(next))) {
      let j = i;
      if (c === '0' && (next === 'x' || next === 'X')) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(sql[j]!)) j++;
      } else {
        while (j < n && /[0-9_.]/.test(sql[j]!)) j++;
        if ((sql[j] === 'e' || sql[j] === 'E') && /[-+0-9]/.test(sql[j + 1] ?? '')) {
          j += 2;
          while (j < n && /[0-9]/.test(sql[j]!)) j++;
        }
      }
      push('lit', '?');
      i = j;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$\u0080-\uffff]/.test(sql[j]!)) j++;
      push('word', sql.slice(i, j).toLowerCase());
      i = j;
      continue;
    }
    if (OPERATOR_CHARS.includes(c)) {
      let j = i + 1;
      while (
        j < n &&
        OPERATOR_CHARS.includes(sql[j]!) &&
        !placeholderAt(j) &&
        !(sql[j] === '-' && sql[j + 1] === '-') &&
        !(sql[j] === '/' && sql[j + 1] === '*')
      )
        j++;
      push('punct', sql.slice(i, j));
      i = j;
      continue;
    }
    push('punct', c);
    i++;
  }
  return out;
}

const VALUE_WORDS = new Set(['true', 'false']);

export type SqlToken = Readonly<Tok>;

/** Tokens of a statement (keywords and unquoted names lowercased, literals and placeholders as "?"). */
export function sqlTokens(sql: string): SqlToken[] {
  return tokenize(sql);
}
const SIGN_CONTEXT = new Set(['(', ',', '=', '<', '>', '<=', '>=', '<>', '!=', '+', '-', '*', '/', 'and', 'or', 'not', 'between', 'in', 'select', 'where', 'when', 'then', 'else', 'values', 'limit', 'offset', 'by', 'return', 'set', 'like', 'is']);

/**
 * The canonical form of a statement used for its signature: lowercase keywords and unquoted
 * identifiers, single spaces, no comments or trailing semicolons, every literal or placeholder as
 * "?", and lists of values ("IN (1, 2, 3)", "VALUES (…), (…)") collapsed to one element.
 */
export function canonicalSql(sql: string): string {
  const toks = tokenize(sql);
  const norm: Tok[] = [];
  for (const t of toks) {
    if (t.k === 'word' && VALUE_WORDS.has(t.v)) {
      norm.push({ k: 'lit', v: '?' });
      continue;
    }
    if (t.k === 'word' && t.v === 'null') {
      const prev = norm[norm.length - 1];
      if (!(prev && prev.k === 'word' && (prev.v === 'is' || prev.v === 'not'))) {
        norm.push({ k: 'lit', v: '?' });
        continue;
      }
    }
    // A sign directly before a number is part of the literal ("= -1" is "= ?").
    if (t.k === 'lit' || t.k === 'ph') {
      const prev = norm[norm.length - 1];
      const before = norm[norm.length - 2];
      if (prev && prev.k === 'punct' && (prev.v === '-' || prev.v === '+') && (!before || SIGN_CONTEXT.has(before.v))) norm.pop();
    }
    norm.push(t);
  }
  // Collapse "( ?, ?, ? )" to "( ? )" and repeated "( … ), ( … )" groups of values to one.
  const flat: string[] = [];
  const isValue = (v: string | undefined) => v === '?';
  for (let i = 0; i < norm.length; i++) {
    const t = norm[i]!;
    if (t.v === '(' && t.k === 'punct') {
      let j = i + 1;
      let ok = isValue(norm[j]?.v);
      while (ok && norm[j + 1]?.v === ',' && isValue(norm[j + 2]?.v)) j += 2;
      if (ok && norm[j + 1]?.v === ')') {
        flat.push('(', '?', ')');
        i = j + 1;
        // Swallow ", ( ?, … )" repeats.
        for (;;) {
          if (norm[i + 1]?.v !== ',' || norm[i + 2]?.v !== '(') break;
          let k = i + 3;
          ok = isValue(norm[k]?.v);
          while (ok && norm[k + 1]?.v === ',' && isValue(norm[k + 2]?.v)) k += 2;
          if (!ok || norm[k + 1]?.v !== ')') break;
          i = k + 1;
        }
        continue;
      }
    }
    if (t.v === '[' && t.k === 'punct') {
      let j = i + 1;
      const ok = isValue(norm[j]?.v);
      while (ok && norm[j + 1]?.v === ',' && isValue(norm[j + 2]?.v)) j += 2;
      if (ok && norm[j + 1]?.v === ']') {
        flat.push('[', '?', ']');
        i = j + 1;
        continue;
      }
    }
    flat.push(t.v);
  }
  while (flat.length && flat[flat.length - 1] === ';') flat.pop();
  return flat.join(' ');
}

/** 64-bit hash as 16 hex characters (two FNV-1a lanes with a final mix); stable across server and browser. */
export function hash64(text: string): string {
  let a = 0x811c9dc5;
  let b = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 15;
  }
  a ^= a >>> 16;
  a = Math.imul(a, 0x85ebca6b) ^ Math.imul(b, 0x27d4eb2f);
  b ^= b >>> 13;
  b = Math.imul(b, 0xc2b2ae35) ^ (a >>> 7);
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** The signature of a statement: the hash of its canonical form. */
export function querySignature(sql: string): string {
  return hash64(canonicalSql(sql));
}

/** Leading SQL verb of a statement (SELECT, INSERT …), looking past WITH clauses. */
export function statementVerb(sql: string): string | null {
  const toks = tokenize(sql).filter((t) => t.k === 'word');
  const first = toks[0]?.v;
  if (!first) return null;
  if (first !== 'with') return first.toUpperCase();
  // WITH … AS ( … ) SELECT: the main statement follows the last CTE.
  const all = tokenize(sql);
  let depth = 0;
  for (let i = 0; i < all.length; i++) {
    const t = all[i]!;
    if (t.v === '(') depth++;
    else if (t.v === ')') depth--;
    else if (depth === 0 && t.k === 'word' && ['select', 'insert', 'update', 'delete', 'merge', 'values'].includes(t.v)) return t.v.toUpperCase();
  }
  return 'WITH';
}

/**
 * True when a statement can be explained safely: one SELECT/INSERT/UPDATE/DELETE/VALUES/WITH
 * statement whose literal values are all present. With `generic` (PostgreSQL 16+ EXPLAIN
 * GENERIC_PLAN) numbered parameters ($1) are allowed too; "?" and ":name" never are.
 */
export function explainable(sql: string, opts: { generic?: boolean } = {}): boolean {
  const toks = tokenize(sql);
  if (!toks.length) return false;
  if (toks.some((t) => t.k === 'ph' && !(opts.generic && t.numbered))) return false;
  const semis = toks.map((t, i) => (t.v === ';' ? i : -1)).filter((i) => i >= 0);
  if (semis.some((i) => i !== toks.length - 1)) return false;
  const verb = statementVerb(sql);
  return verb !== null && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'VALUES'].includes(verb);
}

// ------------------------------------------------------------------ plans

const PLAN_DETAIL_KEYS = [
  'Index Cond',
  'Recheck Cond',
  'Filter',
  'Join Filter',
  'Hash Cond',
  'Merge Cond',
  'One-Time Filter',
  'TID Cond',
  'Sort Key',
  'Group Key',
  'Presorted Key',
  'Cache Key',
  'Conflict Arbiter Indexes',
];

/** Turns EXPLAIN (FORMAT JSON) output into a node tree with ids and per-node costs. */
export function parsePlan(raw: unknown): DbmPlanNode | null {
  let doc: unknown = raw;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return null;
    }
  }
  if (Array.isArray(doc)) doc = doc[0];
  const top = doc && typeof doc === 'object' ? ((doc as Record<string, unknown>).Plan ?? doc) : null;
  if (!top || typeof top !== 'object') return null;
  let next = 0;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const walk = (node: Record<string, unknown>): DbmPlanNode => {
    const id = next++;
    const kids = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>).filter((p) => p && typeof p === 'object') : [];
    const children = kids.map(walk);
    const totalCost = num(node['Total Cost']);
    const childCost = children.reduce((s, c) => s + c.totalCost, 0);
    const details: string[] = [];
    for (const key of PLAN_DETAIL_KEYS) {
      const v = node[key];
      if (typeof v === 'string' && v) details.push(`${key}: ${v}`);
      else if (Array.isArray(v) && v.length) details.push(`${key}: ${v.map(String).join(', ')}`);
    }
    return {
      id,
      type: str(node['Node Type']) ?? 'Unknown',
      relation: str(node['Relation Name']) ?? str(node['CTE Name']) ?? str(node['Function Name']),
      index: str(node['Index Name']),
      alias: str(node.Alias),
      joinType: str(node['Join Type']),
      strategy: str(node.Strategy),
      parentRelationship: str(node['Parent Relationship']),
      startupCost: num(node['Startup Cost']),
      totalCost,
      selfCost: Math.max(0, totalCost - childCost),
      rows: num(node['Plan Rows']),
      width: num(node['Plan Width']),
      details,
      children,
    };
  };
  return walk(top as Record<string, unknown>);
}

export function planNodes(root: DbmPlanNode): DbmPlanNode[] {
  const out: DbmPlanNode[] = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    out.push(n);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return out;
}

/** The node that costs the most on its own. */
export function hottestNode(root: DbmPlanNode): DbmPlanNode {
  return planNodes(root).reduce((best, n) => (n.selfCost > best.selfCost ? n : best), root);
}

/** Hash of a plan's shape (node types, relations, indexes, join types), ignoring costs and literals. */
export function planShapeHash(root: DbmPlanNode): string {
  const shape = (n: DbmPlanNode): string =>
    `${n.type}|${n.relation ?? ''}|${n.index ?? ''}|${n.joinType ?? ''}|${n.strategy ?? ''}(${n.children.map(shape).join(',')})`;
  return hash64(shape(root));
}

export function nodeLabel(n: Pick<DbmPlanNode, 'type' | 'relation' | 'index'>): string {
  if (n.index && n.relation) return `${n.type} using ${n.index} on ${n.relation}`;
  if (n.index) return `${n.type} using ${n.index}`;
  if (n.relation) return `${n.type} on ${n.relation}`;
  return n.type;
}

// ------------------------------------------------------------------ anomaly bands

/**
 * Expected range for the next value of a series from its recent history: median ± k robust
 * standard deviations (1.4826 × MAD), never narrower than 2% of the median. Null with fewer than
 * `minPoints` values (the monitor is still learning).
 */
export function anomalyBand(history: number[], sensitivity = 3, minPoints = 6): { low: number; high: number; median: number } | null {
  const vals = history.filter((v) => Number.isFinite(v));
  if (vals.length < minPoints) return null;
  const median = medianOf(vals);
  const mad = medianOf(vals.map((v) => Math.abs(v - median)));
  const spread = Math.max(1.4826 * mad * sensitivity, Math.abs(median) * 0.02, 1);
  return { low: Math.max(0, median - spread), high: median + spread, median };
}

function medianOf(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

// ------------------------------------------------------------------ setup guide

export interface DbmSetupStep {
  title: string;
  description: string;
  code: string;
  language: 'sql' | 'ini' | 'text';
  optional?: boolean;
}

/** How to prepare a PostgreSQL server for Opsvorn (shown in the UI and in docs/telemetry/dbm.md). */
export function dbmSetupSteps(user = 'opsvorn'): DbmSetupStep[] {
  return [
    {
      title: 'Create a monitoring role',
      description: 'Opsvorn signs in as a dedicated role. pg_monitor lets it read every session and statistics view without being a superuser.',
      code: `CREATE ROLE ${user} WITH LOGIN PASSWORD 'choose-a-strong-password' CONNECTION LIMIT 5;\nGRANT pg_monitor TO ${user};`,
      language: 'sql',
    },
    {
      title: 'Load pg_stat_statements',
      description: 'Query metrics come from pg_stat_statements. Add it to postgresql.conf (or your provider’s parameter group) and restart the server.',
      code: `shared_preload_libraries = 'pg_stat_statements'\npg_stat_statements.track = all\ntrack_io_timing = on\ncompute_query_id = on\ntrack_activity_query_size = 4096`,
      language: 'ini',
    },
    {
      title: 'Create the extension',
      description: 'Run this in the database Opsvorn connects to (statistics cover every database of the server).',
      code: 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;',
      language: 'sql',
    },
    {
      title: 'Allow explain plans',
      description:
        'Opsvorn explains sampled statements with EXPLAIN (FORMAT JSON), never ANALYZE, so nothing is executed. To explain tables the monitoring role cannot read, create this helper as a role that can read them (not a superuser).',
      code: `CREATE SCHEMA IF NOT EXISTS opsvorn;\nGRANT USAGE ON SCHEMA opsvorn TO ${user};\n\nCREATE OR REPLACE FUNCTION opsvorn.explain_statement(statement text)\nRETURNS json\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = pg_catalog, public\nAS $fn$\nDECLARE\n  plan json;\n  options text := 'FORMAT JSON';\nBEGIN\n  IF statement !~* '^\\s*(select|with|insert|update|delete|values)\\s'\n     OR rtrim(statement, E' \\n\\t;') ~ ';' THEN\n    RAISE EXCEPTION 'only one SELECT, INSERT, UPDATE, DELETE or VALUES statement';\n  END IF;\n  -- PostgreSQL 16+ plans $1 parameters (pg_stat_statements text) generically.\n  IF statement ~ '\\$[0-9]'\n     AND current_setting('server_version_num')::int >= 160000 THEN\n    options := options || ', GENERIC_PLAN';\n  END IF;\n  EXECUTE 'EXPLAIN (' || options || ') ' || statement INTO plan;\n  RETURN plan;\nEND\n$fn$;\n\nREVOKE ALL ON FUNCTION opsvorn.explain_statement(text) FROM PUBLIC;\nGRANT EXECUTE ON FUNCTION opsvorn.explain_statement(text) TO ${user};`,
      language: 'sql',
      optional: true,
    },
    {
      title: 'Data monitors',
      description: 'Freshness, volume and null-rate monitors read the tables they watch. Grant SELECT on those tables only.',
      code: `GRANT SELECT ON public.orders, public.payments TO ${user};`,
      language: 'sql',
      optional: true,
    },
  ];
}
