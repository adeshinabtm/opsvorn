// Data observability (data jobs, datasets, lineage, data-quality monitors and warehouse checks):
// API types and small pure helpers shared by the server and the web UI.

/** Run states, normalized from OpenLineage event types and dbt statuses. */
export const DATA_RUN_STATES = ['running', 'success', 'failed', 'aborted', 'other'] as const;
export type DataRunState = (typeof DATA_RUN_STATES)[number];

/** Integrations with dedicated icons and setup guides; anything else is shown as given. */
export const DATA_INTEGRATIONS = ['airflow', 'dbt', 'spark', 'dagster', 'flink', 'trino', 'great_expectations', 'custom'] as const;

export const DATA_MONITOR_TYPES = ['job_failed', 'job_late', 'job_duration', 'freshness', 'volume', 'schema_change', 'dbt_test', 'column_threshold'] as const;
export type DataMonitorType = (typeof DATA_MONITOR_TYPES)[number];

export const DATA_MONITOR_TYPE_INFO: Record<DataMonitorType, { label: string; kind: 'job' | 'dataset'; description: string }> = {
  job_failed: { label: 'Job failed', kind: 'job', description: 'A run failed or was aborted (optionally only after N consecutive failures).' },
  job_late: { label: 'Job late', kind: 'job', description: 'A scheduled run did not start, or did not finish, by the expected time (cron, nominal time and SLA).' },
  job_duration: { label: 'Duration anomaly', kind: 'job', description: 'A run took much longer (or shorter) than the band learned from the last 30 runs.' },
  freshness: { label: 'Dataset freshness', kind: 'dataset', description: 'A dataset was not updated for longer than the allowed number of hours.' },
  volume: { label: 'Volume anomaly', kind: 'dataset', description: 'The row count of the latest write is outside the band learned from previous writes.' },
  schema_change: { label: 'Schema change', kind: 'dataset', description: 'Columns were removed or retyped (breaking); added columns are informational.' },
  dbt_test: { label: 'dbt test failure', kind: 'dataset', description: 'A dbt test or data-quality assertion on the dataset failed.' },
  column_threshold: { label: 'Column threshold', kind: 'dataset', description: 'A column metric (null rate, uniqueness, distinct count, min or max) crossed a threshold.' },
};

export const COLUMN_METRICS = ['null_rate', 'null_count', 'distinct_count', 'uniqueness', 'min', 'max'] as const;
export type ColumnMetricName = (typeof COLUMN_METRICS)[number];
export const COMPARATORS = ['>', '>=', '<', '<=', '==', '!='] as const;
export type Comparator = (typeof COMPARATORS)[number];
export type DataSeverity = 'critical' | 'high' | 'warning' | 'info';

export interface DataMonitorTarget {
  kind: 'job' | 'dataset';
  /** Explicit entities; empty = every entity matching the other filters. */
  ids: string[];
  /** Glob (`*`, `?`) on the job or dataset name; empty matches all. */
  pattern: string;
  /** Jobs only: limit to one integration (airflow, dbt, spark ...). */
  integration?: string;
  /** Jobs only: skip task-level jobs (those with a parent job). */
  topLevelOnly?: boolean;
}

export interface DataMonitorConfig {
  /** job_failed: page after this many consecutive failed runs (default 1). */
  consecutive?: number;
  /** job_late: cron expression; defaults to the job's schedule. */
  cron?: string;
  timezone?: string;
  /** job_late: minutes after the expected start before a missing run counts as late (default 30). */
  graceMinutes?: number;
  /** job_late: the run must finish within this many minutes of the expected start. */
  slaMinutes?: number;
  /** job_late: fallback cadence when there is no cron (expected one run every N minutes). */
  expectedEveryMinutes?: number;
  /** job_duration / volume: band width in robust standard deviations (default 3). */
  sensitivity?: number;
  /** job_duration / volume: history needed before the band is trusted (default 5). */
  minRuns?: number;
  /** job_duration / volume: history length (default 30). */
  window?: number;
  /** job_duration / volume: which side of the band alerts (default above for duration, both for volume). */
  direction?: 'above' | 'below' | 'both';
  /** freshness: hours without an update before alerting (default 24). */
  maxHours?: number;
  /** volume: absolute bounds checked in addition to the band. */
  minRows?: number;
  maxRows?: number;
  /** schema_change: also alert (at info severity) on additive changes. */
  includeAdditive?: boolean;
  /** schema_change: resolve the issue after this many hours without new changes (default 24). */
  autoResolveHours?: number;
  /** dbt_test: glob on the test / assertion name. */
  testPattern?: string;
  /** dbt_test: also alert on tests with status warn. */
  includeWarnings?: boolean;
  /** column_threshold */
  column?: string;
  metric?: ColumnMetricName;
  op?: Comparator;
  threshold?: number;
}

export interface DataMonitorTemplate {
  id: string;
  name: string;
  description: string;
  type: DataMonitorType;
  target: DataMonitorTarget;
  config: DataMonitorConfig;
  severity: DataSeverity;
}

export const DATA_MONITOR_TEMPLATES: DataMonitorTemplate[] = [
  {
    id: 'job-failed',
    name: 'Pipeline failed',
    description: 'Page when any top-level pipeline (DAG, dbt invocation, Spark application) fails.',
    type: 'job_failed',
    target: { kind: 'job', ids: [], pattern: '', topLevelOnly: true },
    config: { consecutive: 1 },
    severity: 'high',
  },
  {
    id: 'job-failed-3x',
    name: 'Task failing repeatedly',
    description: 'Page when any job or task fails three runs in a row.',
    type: 'job_failed',
    target: { kind: 'job', ids: [], pattern: '' },
    config: { consecutive: 3 },
    severity: 'warning',
  },
  {
    id: 'job-late',
    name: 'Pipeline late',
    description: 'A scheduled pipeline has not started 30 minutes after its cron time, or missed its SLA.',
    type: 'job_late',
    target: { kind: 'job', ids: [], pattern: '', topLevelOnly: true },
    config: { graceMinutes: 30 },
    severity: 'high',
  },
  {
    id: 'job-duration',
    name: 'Run much slower than usual',
    description: 'A run took longer than the band learned from the last 30 successful runs.',
    type: 'job_duration',
    target: { kind: 'job', ids: [], pattern: '', topLevelOnly: true },
    config: { sensitivity: 3, minRuns: 5, window: 30, direction: 'above' },
    severity: 'warning',
  },
  {
    id: 'freshness',
    name: 'Table not updated in 24 hours',
    description: 'A dataset received no write for 24 hours.',
    type: 'freshness',
    target: { kind: 'dataset', ids: [], pattern: '' },
    config: { maxHours: 24 },
    severity: 'warning',
  },
  {
    id: 'volume',
    name: 'Row count anomaly',
    description: 'The rows written are outside the band learned from previous writes.',
    type: 'volume',
    target: { kind: 'dataset', ids: [], pattern: '' },
    config: { sensitivity: 3, minRuns: 7, window: 30, direction: 'both' },
    severity: 'warning',
  },
  {
    id: 'schema-breaking',
    name: 'Breaking schema change',
    description: 'A column was dropped or changed type.',
    type: 'schema_change',
    target: { kind: 'dataset', ids: [], pattern: '' },
    config: { includeAdditive: false, autoResolveHours: 24 },
    severity: 'high',
  },
  {
    id: 'dbt-tests',
    name: 'dbt test failed',
    description: 'A dbt test (or OpenLineage data-quality assertion) failed.',
    type: 'dbt_test',
    target: { kind: 'dataset', ids: [], pattern: '' },
    config: { includeWarnings: false },
    severity: 'warning',
  },
  {
    id: 'null-rate',
    name: 'Null rate above 5%',
    description: 'A column has more than 5% NULL values (pick the dataset and column).',
    type: 'column_threshold',
    target: { kind: 'dataset', ids: [], pattern: '' },
    config: { metric: 'null_rate', op: '>', threshold: 5, column: '' },
    severity: 'warning',
  },
];

// ------------------------------------------------------------------------------------------ helpers

/** Platform of a dataset namespace (`postgres://db:5432` → postgres, `bigquery` → bigquery). */
export function datasetPlatform(namespace: string): string {
  const ns = namespace.trim().toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(ns)?.[1] ?? /^([a-z][a-z0-9_-]*)/.exec(ns)?.[1] ?? 'unknown';
  if (scheme === 's3a' || scheme === 's3n') return 's3';
  if (scheme === 'gs') return 'gcs';
  if (scheme === 'abfss' || scheme === 'wasbs' || scheme === 'abfs') return 'azure';
  if (scheme === 'postgresql') return 'postgres';
  if (scheme === 'sqlserver') return 'mssql';
  return scheme;
}

/** Short label for a dataset: the last two dotted / slashed parts of the name. */
export function datasetShortName(name: string): string {
  const parts = name.split(/[./]/).filter(Boolean);
  return parts.slice(-2).join('.') || name;
}

/** Last segment of a job name (`daily_orders_etl.extract_orders` → `extract_orders`). */
export function jobShortName(name: string, parentName?: string | null): string {
  if (parentName && name.startsWith(`${parentName}.`)) return name.slice(parentName.length + 1);
  return name;
}

/** Glob match with `*` and `?` (case-insensitive); an empty pattern matches everything. */
export function globMatch(pattern: string, value: string): boolean {
  const p = pattern.trim();
  if (!p || p === '*') return true;
  const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(value);
}

export function compare(value: number, op: Comparator, threshold: number): boolean {
  switch (op) {
    case '>':
      return value > threshold;
    case '>=':
      return value >= threshold;
    case '<':
      return value < threshold;
    case '<=':
      return value <= threshold;
    case '==':
      return value === threshold;
    case '!=':
      return value !== threshold;
  }
}

// ------------------------------------------------------------------------------------------ API types

export interface DataRunMini {
  id: string;
  state: DataRunState;
  startedAt: string | null;
  durationMs: number | null;
}

export interface DataJobRow {
  id: string;
  namespace: string;
  name: string;
  integration: string;
  jobType: string;
  processingType: string;
  parentJobId: string | null;
  parentName: string | null;
  owner: string;
  description: string;
  schedule: string | null;
  expectedEveryMinutes: number | null;
  slaMinutes: number | null;
  tags: string[];
  lastState: DataRunState | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
  childCount: number;
  /** Newest last; at most 30. */
  recent: DataRunMini[];
  successRate: number | null;
  p50DurationMs: number | null;
  openIssues: number;
}

export interface DataRunRow {
  id: string;
  runId: string;
  jobId: string;
  jobName: string;
  jobNamespace: string;
  integration: string;
  state: DataRunState;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  nominalStart: string | null;
  nominalEnd: string | null;
  attempt: number;
  errorMessage: string | null;
  parentRunId: string | null;
  rootRunId: string;
  traceId: string | null;
  spanId: string | null;
  /** True when the run was assembled from its children (no events of its own). */
  synthetic: boolean;
  childCount: number;
}

export interface DatasetRef {
  id: string;
  namespace: string;
  name: string;
  platform: string;
  lastUpdatedAt: string | null;
}

export interface JobRef {
  id: string;
  namespace: string;
  name: string;
  integration: string;
  lastState: DataRunState | null;
  owner: string;
}

export interface DataJobStats {
  runs: number;
  success: number;
  failed: number;
  successRate: number | null;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  avgDurationMs: number | null;
}

export interface DataJobDetail {
  /** `manual`: fields edited in Opsvorn, which integrations no longer overwrite. */
  job: DataJobRow & { sql: string; sourceCode: Record<string, string>; facets: Record<string, unknown>; manual: string[] };
  parent: JobRef | null;
  children: DataJobRow[];
  stats: DataJobStats;
  inputs: DatasetRef[];
  outputs: DatasetRef[];
  monitors: DataMonitor[];
  issues: DataIssue[];
}

export interface GanttBar {
  id: string;
  runId: string;
  state: DataRunState;
  start: number;
  end: number | null;
  attempt: number;
  critical: boolean;
  errorMessage: string | null;
}

export interface GanttRow {
  jobId: string;
  label: string;
  integration: string;
  bars: GanttBar[];
  /** State of the last attempt. */
  state: DataRunState;
  critical: boolean;
}

export interface DataRunDetail {
  run: DataRunRow & { facets: Record<string, unknown>; producer: string; errorStack: string | null; processingEngine: Record<string, string> };
  job: JobRef & { parentJobId: string | null; sql: string };
  parent: DataRunRow | null;
  gantt: GanttRow[];
  criticalPath: string[];
  inputs: DatasetRef[];
  outputs: DatasetRef[];
  /** The run reported no datasets itself, so inputs and outputs are its tasks' boundary: every task output, and task inputs no task wrote. */
  ioFromTasks: boolean;
  assertions: DataAssertion[];
  events: Array<{ eventType: string; eventTime: string; producer: string }>;
}

export interface DurationPoint {
  id: string;
  at: number;
  durationMs: number;
  state: DataRunState;
  median: number | null;
  lower: number | null;
  upper: number | null;
  anomaly: boolean;
}

export interface FailureGroup {
  fingerprint: string;
  message: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  runIds: string[];
  jobs: string[];
}

export interface DatasetField {
  name: string;
  type: string;
  description?: string;
}

export interface DatasetRow {
  id: string;
  namespace: string;
  name: string;
  platform: string;
  owner: string;
  description: string;
  tags: string[];
  lastUpdatedAt: string | null;
  rowCount: number | null;
  bytes: number | null;
  schemaVersion: number;
  fieldCount: number;
  lastSchemaChangeAt: string | null;
  lastChangeBreaking: boolean;
  producers: number;
  consumers: number;
  openIssues: number;
  health: 'ok' | 'stale' | 'failing' | 'unknown';
}

export interface SchemaChange {
  id: string;
  datasetId: string;
  datasetName: string;
  at: string;
  runId: string | null;
  jobName: string | null;
  fromVersion: number;
  toVersion: number;
  added: DatasetField[];
  removed: DatasetField[];
  retyped: Array<{ name: string; from: string; to: string }>;
  breaking: boolean;
  source: string;
}

export interface DatasetVersion {
  at: string;
  rowCount: number | null;
  bytes: number | null;
  runId: string | null;
  jobName: string | null;
  schemaChanged: boolean;
  version: string | null;
}

export type AssertionStatus = 'pass' | 'fail' | 'warn' | 'error' | 'skipped';

export interface DataAssertion {
  id: string;
  datasetId: string | null;
  datasetName: string | null;
  column: string | null;
  name: string;
  status: AssertionStatus;
  severity: string;
  message: string;
  failures: number | null;
  source: string;
  at: string;
  runId: string | null;
}

export interface TestSummary {
  name: string;
  column: string | null;
  latestStatus: AssertionStatus;
  lastRunAt: string;
  passes: number;
  failures: number;
  flaky: boolean;
  /** Oldest first, at most 20. */
  history: AssertionStatus[];
  message: string;
}

export interface ColumnMetric {
  column: string;
  count: number | null;
  nullCount: number | null;
  nullRate: number | null;
  distinctCount: number | null;
  min: number | null;
  max: number | null;
  at: string;
}

export interface DatasetDetail {
  dataset: DatasetRow & { facets: Record<string, unknown>; dataSource: string; manual: string[] };
  fields: DatasetField[];
  schemaHistory: SchemaChange[];
  versions: DatasetVersion[];
  tests: TestSummary[];
  columns: ColumnMetric[];
  producers: JobRef[];
  consumers: JobRef[];
  upstream: DatasetRef[];
  downstream: DatasetRef[];
  columnLineage: ColumnLineageEdge[];
  monitors: DataMonitor[];
  issues: DataIssue[];
  checks: WarehouseCheck[];
}

export interface LineageNode {
  /** `job:<uuid>` or `dataset:<uuid>`. */
  id: string;
  kind: 'job' | 'dataset';
  entityId: string;
  namespace: string;
  name: string;
  label: string;
  /** Integration (jobs) or platform (datasets). */
  type: string;
  state: DataRunState | null;
  health: 'ok' | 'stale' | 'failing' | 'unknown';
  owner: string;
  fields: string[];
}

export interface LineageEdge {
  from: string;
  to: string;
}

export interface ColumnLineageEdge {
  fromDataset: string;
  fromField: string;
  toDataset: string;
  toField: string;
  transformation: string;
}

export interface LineageGraph {
  nodes: LineageNode[];
  edges: LineageEdge[];
  columns: ColumnLineageEdge[];
  focus: string | null;
  truncated: boolean;
}

export interface ImpactEntry extends LineageNode {
  depth: number;
}

export interface ImpactResult {
  root: LineageNode;
  datasets: ImpactEntry[];
  jobs: ImpactEntry[];
  owners: string[];
  truncated: boolean;
}

export interface DataMonitor {
  id: string;
  name: string;
  type: DataMonitorType;
  target: DataMonitorTarget;
  config: DataMonitorConfig;
  severity: DataSeverity;
  serviceId: string | null;
  serviceName: string | null;
  channelIds: string[];
  enabled: boolean;
  template: string | null;
  state: 'ok' | 'alert' | 'no_data';
  stateReason: string;
  lastEvaluatedAt: string | null;
  lastTriggeredAt: string | null;
  openIssues: number;
  createdAt: string;
  updatedAt: string;
}

export interface DataMonitorInput {
  name: string;
  type: DataMonitorType;
  target: DataMonitorTarget;
  config: DataMonitorConfig;
  severity: DataSeverity;
  serviceId: string | null;
  channelIds: string[];
  enabled: boolean;
  template?: string | null;
}

/** Dry run of a monitor definition (`POST /data/monitors/preview`). */
export interface DataMonitorPreview {
  matched: number;
  alerting: number;
  ok: number;
  noData: number;
  results: Array<{ kind: 'job' | 'dataset'; id: string; name: string; status: 'ok' | 'alert' | 'no_data' | 'pending'; summary: string; severity: DataSeverity }>;
}

export interface DataIssue {
  id: string;
  monitorId: string | null;
  checkId: string | null;
  sourceName: string;
  type: string;
  entityKind: 'job' | 'dataset' | 'check';
  entityId: string | null;
  entityName: string;
  status: 'open' | 'resolved';
  severity: DataSeverity;
  summary: string;
  details: string;
  openedAt: string;
  resolvedAt: string | null;
  lastSeenAt: string;
  alertId: number | null;
  alertStatus: string | null;
  incidents: Array<{ id: string; title: string; status: string }>;
  impact: { datasets: number; jobs: number; owners: string[] } | null;
}

export const WAREHOUSE_KINDS = ['postgres', 'redshift', 'timescaledb', 'cockroachdb'] as const;
export type WarehouseKind = (typeof WAREHOUSE_KINDS)[number];

export const WAREHOUSE_CHECK_TYPES = ['freshness', 'row_count', 'null_pct', 'distinct_count', 'min', 'max', 'custom_sql'] as const;
export type WarehouseCheckType = (typeof WAREHOUSE_CHECK_TYPES)[number];

export const WAREHOUSE_CHECK_INFO: Record<WarehouseCheckType, { label: string; unit: string; needsColumn: boolean; defaultOp: Comparator; hint: string }> = {
  freshness: { label: 'Freshness', unit: 'seconds since max(column)', needsColumn: true, defaultOp: '<=', hint: 'max(<timestamp column>) must be recent' },
  row_count: { label: 'Row count', unit: 'rows', needsColumn: false, defaultOp: '>=', hint: 'count(*) of the table' },
  null_pct: { label: 'Null percentage', unit: '% NULL', needsColumn: true, defaultOp: '<=', hint: 'share of NULL values in a column' },
  distinct_count: { label: 'Distinct count', unit: 'distinct values', needsColumn: true, defaultOp: '>=', hint: 'count(DISTINCT column)' },
  min: { label: 'Minimum', unit: 'min(column)', needsColumn: true, defaultOp: '>=', hint: 'smallest value of a numeric column' },
  max: { label: 'Maximum', unit: 'max(column)', needsColumn: true, defaultOp: '<=', hint: 'largest value of a numeric column' },
  custom_sql: { label: 'Custom SQL assertion', unit: 'violating rows', needsColumn: false, defaultOp: '<=', hint: 'every row the query returns is a violation' },
};

export interface WarehouseConnection {
  id: string;
  name: string;
  kind: WarehouseKind;
  host: string;
  port: number;
  database: string;
  user: string;
  /** Private location it is reached from; null when Opsvorn connects itself. */
  locationId: string | null;
  ssl: 'disable' | 'require' | 'verify-full';
  /** OpenLineage dataset namespace for tables of this connection (`postgres://host:5432`). */
  namespace: string;
  schemas: string[];
  hasPassword: boolean;
  snapshotEveryMinutes: number;
  status: 'ok' | 'error' | 'untested';
  lastTestedAt: string | null;
  lastError: string | null;
  lastSnapshotAt: string | null;
  tableCount: number;
  checkCount: number;
  createdAt: string;
}

export interface WarehouseConnectionInput {
  name: string;
  kind: WarehouseKind;
  host: string;
  port: number;
  database: string;
  user: string;
  /** Private location to connect from; null connects from Opsvorn. */
  locationId?: string | null;
  /** Write-only; send the mask (or omit) to keep the stored password. */
  password?: string;
  ssl: 'disable' | 'require' | 'verify-full';
  namespace?: string;
  schemas: string[];
  snapshotEveryMinutes: number;
}

export interface WarehouseCheck {
  id: string;
  connectionId: string;
  connectionName: string;
  name: string;
  type: WarehouseCheckType;
  table: string;
  column: string;
  sql: string;
  op: Comparator;
  threshold: number;
  everyMinutes: number;
  enabled: boolean;
  severity: DataSeverity;
  serviceId: string | null;
  channelIds: string[];
  datasetId: string | null;
  lastRunAt: string | null;
  lastStatus: 'pass' | 'fail' | 'error' | null;
  lastValue: number | null;
  lastMessage: string;
  createdAt: string;
}

export interface WarehouseCheckInput {
  connectionId: string;
  name: string;
  type: WarehouseCheckType;
  table: string;
  column: string;
  sql: string;
  op: Comparator;
  threshold: number;
  everyMinutes: number;
  enabled: boolean;
  severity: DataSeverity;
  serviceId: string | null;
  channelIds: string[];
}

export interface CheckResult {
  id: string;
  at: string;
  status: 'pass' | 'fail' | 'error';
  value: number | null;
  durationMs: number;
  message: string;
  violations: number | null;
  samples: Array<Record<string, string>>;
}

export interface DataOverview {
  counts: {
    jobs: number;
    failingJobs: number;
    lateJobs: number;
    datasets: number;
    staleDatasets: number;
    openIssues: number;
    runs24h: number;
    failedRuns24h: number;
    successRate24h: number | null;
  };
  failing: DataJobRow[];
  late: Array<{ job: DataJobRow; reason: string }>;
  stale: DatasetRow[];
  issues: DataIssue[];
  incidents: Array<{ id: string; title: string; status: string; severity: string; createdAt: string; alertSummary: string }>;
  recentRuns: DataRunRow[];
  schemaChanges: SchemaChange[];
  /** Hourly buckets over the last 24 hours. */
  runsByHour: Array<{ at: number; success: number; failed: number; other: number }>;
}

export interface DataSetupInfo {
  baseUrl: string;
  lineageUrl: string;
  dbtUploadUrl: string;
  ingestKeys: number;
  jobs: number;
  lastEventAt: string | null;
  producers: Array<{ producer: string; integration: string; events: number; lastSeen: string }>;
}

export interface LineageIngestResult {
  accepted: number;
  duplicates: number;
  rejected: number;
  errors?: string[];
}

export interface DbtIngestResult extends LineageIngestResult {
  invocationId: string;
  job: string;
  runs: number;
  tests: number;
  failures: number;
}
