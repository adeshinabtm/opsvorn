// Client for the Data explorer API (/api/v1/explorer/*): types mirrored from the server, query
// hooks, and the query runner that keeps the error code and position for the editor.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError, http, navigationSignal } from '../../lib/api';

export type ColType = 'number' | 'text' | 'bool' | 'timestamp' | 'interval' | 'json' | 'uuid';
export type UserColType = 'number' | 'text' | 'bool' | 'timestamp' | 'json';
export type ChartKind = 'table' | 'line' | 'bar' | 'area' | 'toplist' | 'pie';
export type PivotAgg = 'sum' | 'avg' | 'count' | 'min' | 'max';
export type ResultTab = 'table' | 'chart' | 'pivot';

export interface ResultColumn {
  name: string;
  type: ColType;
}

export interface QueryTimeRange {
  table: string;
  alias: string;
  from: string;
  to: string | null;
  source: 'picker' | 'where' | 'default';
}

export interface QueryStats {
  rowCount: number;
  truncated: boolean;
  limit: number;
  elapsedMs: number;
  planCost: number | null;
  bytes: number;
  tables: string[];
  timeRanges: QueryTimeRange[];
  warnings: string[];
}

export interface QueryResult {
  columns: ResultColumn[];
  rows: unknown[][];
  stats: QueryStats;
}

export interface SqlPosition {
  offset: number;
  line: number;
  column: number;
}

export type QueryErrorCode = 'invalid' | 'timeout' | 'cancelled' | 'too_costly' | 'too_large' | 'busy';

/** A query problem the editor can point at. */
export class QueryError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: QueryErrorCode | null = null,
    public position: SqlPosition | null = null,
  ) {
    super(message);
    this.name = 'QueryError';
  }
}

export interface ViewSettings {
  chart?: ChartKind;
  x?: string;
  y?: string[];
  series?: string;
  stacked?: boolean;
  pivot?: { rows: string[]; cols: string[]; value: string; agg: PivotAgg } | null;
  computed?: Array<{ name: string; expr: string }>;
  tab?: ResultTab;
}

export interface JobView {
  id: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  startedAt: string;
  elapsedMs: number;
  result?: QueryResult;
  error?: { error: string; code?: QueryErrorCode; position?: SqlPosition };
}

export interface ValidateResult {
  ok: boolean;
  params: string[];
  columns?: ResultColumn[];
  tables?: string[];
  limit?: number;
  timeRanges?: QueryTimeRange[];
  warnings?: string[];
  error?: string;
  code?: QueryErrorCode;
  position?: SqlPosition;
}

export interface ExplainResult {
  cost: number;
  rows: number;
  width: number;
  maxCost: number;
  tooCostly: boolean;
  tables: string[];
  timeRanges: QueryTimeRange[];
  warnings: string[];
  sql?: string;
  plan?: unknown;
}

export interface SchemaColumn {
  name: string;
  type: ColType;
  description: string;
}

export interface SchemaTable {
  name: string;
  group: string;
  description: string;
  columns: SchemaColumn[];
  time: { column: string; defaultWindowMs: number } | null;
  id?: string;
  rowCount?: number;
}

export interface FunctionDoc {
  name: string;
  kind: 'aggregate' | 'window' | 'scalar';
  group: string;
  signature: string;
  description: string;
  min: number;
  max: number;
  aliases?: string[];
}

export interface SchemaResponse {
  tables: SchemaTable[];
  functions: FunctionDoc[];
  keywords: string[];
  limits: { defaultLimit: number; maxLimit: number; maxTimeoutMs: number };
}

export interface ExampleQuery {
  id: string;
  group: string;
  name: string;
  description: string;
  sql: string;
  params?: Record<string, string>;
  view?: ViewSettings;
}

export interface SavedQuery {
  id: string;
  name: string;
  description: string;
  sql: string;
  params: Record<string, string>;
  view: ViewSettings;
  shared: boolean;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
}

export interface HistoryItem {
  id: string;
  sql: string;
  params: Record<string, string>;
  status: string;
  rowCount: number;
  elapsedMs: number;
  error: string | null;
  createdAt: string;
}

export interface UserTable {
  id: string;
  schema: 'reference' | 'views';
  name: string;
  fullName: string;
  description: string;
  columns: Array<{ name: string; type: UserColType }>;
  rowCount: number;
  ownerId: string | null;
  createdAt: string;
  updatedAt: string;
  sql?: string | null;
  params?: Record<string, string>;
  rangeMinutes?: number | null;
  refreshMinutes?: number | null;
  refreshedAt?: string | null;
  nextRefreshAt?: string | null;
  lastError?: string | null;
}

export interface UserTableDetail extends UserTable {
  preview: unknown[][];
}

export interface Report {
  id: string;
  name: string;
  queryId: string;
  cron: string;
  timezone: string;
  rangeMinutes: number;
  format: 'table' | 'csv';
  maxRows: number;
  channelIds: string[];
  params: Record<string, string>;
  enabled: boolean;
  ownerId: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
}

export interface ReportDelivery {
  channelId: string;
  name: string;
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

export interface ReportRun {
  id: string;
  reportId: string;
  status: string;
  trigger: string;
  rowCount: number;
  elapsedMs: number;
  deliveries: ReportDelivery[];
  error: string | null;
  createdAt: string;
}

export const MONITOR_OPS = ['>', '>=', '<', '<=', '=', '!='] as const;
export type MonitorOp = (typeof MONITOR_OPS)[number];
export const SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const MIN_INTERVAL_SECONDS = 30;
export const MIN_REFRESH_MINUTES = 5;

export interface MonitorGroupState {
  value: number | null;
  alerting: boolean;
  since: string;
  labels: Record<string, string>;
  alertId?: number;
}

export interface SqlMonitor {
  id: string;
  name: string;
  description: string;
  sql: string;
  params: Record<string, string>;
  queryId: string | null;
  valueColumn: string;
  groupColumns: string[];
  op: MonitorOp;
  threshold: number;
  rangeMinutes: number;
  intervalSeconds: number;
  serviceId: string;
  severity: Severity;
  enabled: boolean;
  ownerId: string | null;
  status: 'pending' | 'ok' | 'alert' | 'disabled' | 'error';
  state: {
    groups?: Record<string, MonitorGroupState>;
    rows?: number;
    breaching?: number;
    suppressed?: number;
    evaluatedAt?: string;
    elapsedMs?: number;
  };
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
}

export interface MonitorInput {
  name: string;
  description?: string;
  sql: string;
  params?: Record<string, string>;
  queryId?: string | null;
  valueColumn: string;
  groupColumns: string[];
  op: MonitorOp;
  threshold: number;
  rangeMinutes: number;
  intervalSeconds: number;
  serviceId: string;
  severity: Severity;
  enabled: boolean;
}

export interface MonitorPreview {
  columns: ResultColumn[];
  rows: unknown[][];
  stats: QueryStats;
  groups: Array<{ key: string; labels: Record<string, string>; value: number | null; breach: boolean }>;
  breaching: number;
}

// ------------------------------------------------------------------ requests that keep the error code

async function explorerRequest<T>(path: string, body: unknown, signal?: AbortSignal, method = 'POST'): Promise<{ status: number; data: T }> {
  let res: Response;
  const linked = navigationSignal(method, path, signal);
  try {
    try {
      res = await fetch(`/api/v1${path}`, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: linked.signal,
        ...(method === 'DELETE' ? { keepalive: true } : {}),
      });
    } catch (err) {
      if (linked.signal?.aborted) throw err;
      throw new QueryError(0, 'Network error: could not reach Opsvorn');
    }
    let data: unknown = null;
    try { data = await res.json(); }
    catch { /* empty or non-JSON body */ }
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string; message?: string; code?: QueryErrorCode; position?: SqlPosition };
      if (res.status === 401) await http.get('/explorer/status').catch(() => {});
      throw new QueryError(res.status, e.error ?? e.message ?? `Request failed (${res.status})`, e.code ?? null, e.position ?? null);
    }
    return { status: res.status, data: data as T };
  } finally { linked.cleanup(); }
}

export interface RunInput {
  sql: string;
  params?: Record<string, string>;
  from?: number;
  to?: number;
  limit?: number;
  queryId?: string;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

/**
 * Runs a query: the server answers directly when it is quick, otherwise with a job that is polled
 * until it finishes. `onJob` reports the job id so the caller can cancel it.
 */
export async function runQuery(input: RunInput, opts: { signal: AbortSignal; onJob?: (id: string) => void; waitMs?: number }): Promise<QueryResult> {
  const linked = navigationSignal('POST', '/explorer/query', opts.signal);
  const signal = linked.signal!;
  let jobId: string | undefined;
  const abort = () => { if (jobId) void cancelJob(jobId).catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const first = await explorerRequest<QueryResult | JobView>('/explorer/query', { ...input, waitMs: opts.waitMs ?? 1500 }, signal);
    if (first.status !== 202) return first.data as QueryResult;
    let job = first.data as JobView;
    jobId = job.id;
    opts.onJob?.(job.id);
    if (signal.aborted) abort();
    let delay = 150;
    while (job.status === 'running') {
      await sleep(delay, signal);
      if (signal.aborted) throw new QueryError(499, 'The query was cancelled', 'cancelled');
      delay = Math.min(1000, Math.round(delay * 1.5));
      job = (await explorerRequest<JobView>(`/explorer/jobs/${job.id}`, undefined, signal, 'GET')).data;
    }
    if (job.status === 'done' && job.result) return job.result;
    const e = job.error ?? { error: job.status === 'cancelled' ? 'The query was cancelled' : 'The query failed' };
    throw new QueryError(400, e.error, e.code ?? (job.status === 'cancelled' ? 'cancelled' : null), e.position ?? null);
  } finally {
    signal.removeEventListener('abort', abort);
    linked.cleanup();
  }
}

export const cancelJob = (id: string) => explorerRequest<JobView>(`/explorer/jobs/${id}`, undefined, undefined, 'DELETE').then((r) => r.data);

export const validateQuery = (body: { sql: string; params?: Record<string, string>; from?: number; to?: number }, signal?: AbortSignal) =>
  explorerRequest<ValidateResult>('/explorer/validate', body, signal).then((r) => r.data);

export const explainQuery = (body: { sql: string; params?: Record<string, string>; from?: number; to?: number }) =>
  explorerRequest<ExplainResult>('/explorer/explain', body).then((r) => r.data);

export const previewMonitor = (body: { sql: string; params?: Record<string, string>; valueColumn: string; groupColumns: string[]; op: MonitorOp; threshold: number; rangeMinutes: number }) =>
  explorerRequest<MonitorPreview>('/explorer/monitors/preview', body).then((r) => r.data);

export function isQueryError(err: unknown): err is QueryError {
  return err instanceof QueryError;
}

/** The message of any error thrown by these helpers or the shared client. */
export function explorerErrorText(err: unknown): string {
  if (err instanceof QueryError || err instanceof ApiError || err instanceof Error) return err.message;
  return String(err);
}

// ------------------------------------------------------------------ hooks

export const KEY = 'explorer';

export const useExplorerSchema = () =>
  useQuery({ queryKey: [KEY, 'schema'], queryFn: () => http.get<SchemaResponse>('/explorer/schema'), staleTime: 60_000 });

export const useExamples = () =>
  useQuery({ queryKey: [KEY, 'examples'], queryFn: () => http.get<{ examples: ExampleQuery[] }>('/explorer/examples').then((r) => r.examples), staleTime: Infinity });

export const useSavedQueries = () => useQuery({ queryKey: [KEY, 'queries'], queryFn: () => http.get<SavedQuery[]>('/explorer/queries') });

export const useSavedQuery = (id: string | null) =>
  useQuery({ queryKey: [KEY, 'queries', id], queryFn: () => http.get<SavedQuery>(`/explorer/queries/${id}`), enabled: Boolean(id), retry: false });

export const useHistory = (enabled = true) =>
  useQuery({ queryKey: [KEY, 'history'], queryFn: () => http.get<HistoryItem[]>('/explorer/history', { limit: 100 }), enabled });

export const useUserTables = () => useQuery({ queryKey: [KEY, 'tables'], queryFn: () => http.get<UserTable[]>('/explorer/tables'), refetchInterval: 60_000 });

export const useUserTable = (id: string | undefined, limit = 200) =>
  useQuery({
    queryKey: [KEY, 'tables', id, limit],
    queryFn: () => http.get<UserTableDetail>(`/explorer/tables/${id}`, { limit }),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
  });

export const useReports = () => useQuery({ queryKey: [KEY, 'reports'], queryFn: () => http.get<Report[]>('/explorer/reports'), refetchInterval: 60_000 });

export const useReportRuns = (id: string | null) =>
  useQuery({ queryKey: [KEY, 'reports', id, 'runs'], queryFn: () => http.get<ReportRun[]>(`/explorer/reports/${id}/runs`), enabled: Boolean(id), refetchInterval: 30_000 });

export const useSqlMonitors = () => useQuery({ queryKey: [KEY, 'monitors'], queryFn: () => http.get<SqlMonitor[]>('/explorer/monitors'), refetchInterval: 30_000 });
