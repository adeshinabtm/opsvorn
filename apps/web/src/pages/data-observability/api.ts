import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CheckResult,
  DataIssue,
  DataJobDetail,
  DataJobRow,
  DataMonitor,
  DataMonitorInput,
  DataMonitorPreview,
  DataMonitorTemplate,
  DataMonitorType,
  DataOverview,
  DataRunDetail,
  DataRunRow,
  DataRunState,
  DataSetupInfo,
  DatasetDetail,
  DatasetRef,
  DatasetRow,
  DurationPoint,
  FailureGroup,
  ImpactResult,
  JobRef,
  LineageGraph,
  WarehouseCheck,
  WarehouseCheckInput,
  WarehouseConnection,
  WarehouseConnectionInput,
} from '@shared/dataobs';
import { http, type Query } from '../../lib/api';

const enc = encodeURIComponent;

export interface JobsQuery extends Query {
  q?: string;
  integration?: string;
  state?: DataRunState | 'never';
  topLevel?: boolean;
  parentId?: string;
  sort?: 'recent' | 'name' | 'failing';
  limit?: number;
  offset?: number;
}

export interface RunsQuery extends Query {
  jobId?: string;
  withChildren?: boolean;
  state?: DataRunState;
  integration?: string;
  q?: string;
  topLevel?: boolean;
  since?: string;
  before?: string;
  limit?: number;
}

export interface DatasetsQuery extends Query {
  q?: string;
  platform?: string;
  health?: DatasetRow['health'];
  sort?: 'name' | 'updated' | 'stale';
  limit?: number;
  offset?: number;
}

export interface LineageQuery extends Query {
  focus?: string;
  depth?: number;
  q?: string;
  integration?: string;
  collapse?: boolean;
  limit?: number;
}

export interface IssuesQuery extends Query {
  status?: 'open' | 'resolved' | 'all';
  monitorId?: string;
  checkId?: string;
  entityId?: string;
  limit?: number;
}

export interface MonitorsQuery extends Query {
  q?: string;
  type?: DataMonitorType;
  state?: DataMonitor['state'];
  entityKind?: 'job' | 'dataset';
  entityId?: string;
}

export interface JobPatch {
  description?: string;
  owner?: string;
  schedule?: string | null;
  tags?: string[];
  expectedEveryMinutes?: number | null;
  slaMinutes?: number | null;
  reset?: Array<'description' | 'owner' | 'schedule' | 'tags'>;
}

export interface DatasetPatch {
  description?: string;
  owner?: string;
  tags?: string[];
  reset?: Array<'description' | 'owner' | 'tags'>;
}

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  version: string | null;
  tables: number | null;
  error: string | null;
}

export interface CheckOutcome {
  status: 'pass' | 'fail' | 'error';
  value: number | null;
  violations: number | null;
  durationMs: number;
  message: string;
  samples: Array<Record<string, string>>;
}

export interface RunEvent {
  id: string;
  eventType: string | null;
  eventTime: string;
  producer: string;
  payload: unknown;
}

export const dataApi = {
  overview: () => http.get<DataOverview>('/data/overview'),
  setup: () => http.get<DataSetupInfo>('/data/setup'),
  search: (q: string, limit = 10) => http.get<{ jobs: JobRef[]; datasets: DatasetRef[] }>('/data/search', { q, limit }),

  jobs: (q: JobsQuery) => http.get<{ jobs: DataJobRow[]; total: number; integrations: string[] }>('/data/jobs', q),
  job: (id: string) => http.get<DataJobDetail>(`/data/jobs/${enc(id)}`),
  updateJob: (id: string, patch: JobPatch) => http.patch<DataJobDetail>(`/data/jobs/${enc(id)}`, patch),
  jobRuns: (id: string, q: { limit?: number; withChildren?: boolean; state?: DataRunState } = {}) =>
    http.get<{ runs: DataRunRow[] }>(`/data/jobs/${enc(id)}/runs`, q),
  jobDurations: (id: string, limit = 120) => http.get<{ points: DurationPoint[] }>(`/data/jobs/${enc(id)}/durations`, { limit }),
  jobFailures: (id: string, days = 14) => http.get<{ groups: FailureGroup[] }>(`/data/jobs/${enc(id)}/failures`, { days }),

  runs: (q: RunsQuery) => http.get<{ runs: DataRunRow[] }>('/data/runs', q),
  run: (id: string) => http.get<DataRunDetail>(`/data/runs/${enc(id)}`),
  runEvents: (id: string) => http.get<{ events: RunEvent[] }>(`/data/runs/${enc(id)}/events`),
  failures: (days = 14) => http.get<{ groups: FailureGroup[] }>('/data/failures', { days }),

  datasets: (q: DatasetsQuery) => http.get<{ datasets: DatasetRow[]; total: number; platforms: string[] }>('/data/datasets', q),
  dataset: (id: string) => http.get<DatasetDetail>(`/data/datasets/${enc(id)}`),
  updateDataset: (id: string, patch: DatasetPatch) => http.patch<DatasetDetail>(`/data/datasets/${enc(id)}`, patch),

  lineage: (q: LineageQuery) => http.get<LineageGraph>('/data/lineage', q),
  impact: (node: string, depth?: number) => http.get<ImpactResult>('/data/lineage/impact', { node, depth }),

  templates: () => http.get<{ templates: DataMonitorTemplate[] }>('/data/monitors/templates'),
  monitors: (q: MonitorsQuery = {}) => http.get<{ monitors: DataMonitor[] }>('/data/monitors', q),
  monitor: (id: string) => http.get<{ monitor: DataMonitor; issues: DataIssue[] }>(`/data/monitors/${enc(id)}`),
  previewMonitor: (body: DataMonitorInput) => http.post<DataMonitorPreview>('/data/monitors/preview', body),
  createMonitor: (body: DataMonitorInput) => http.post<{ monitor: DataMonitor }>('/data/monitors', body),
  updateMonitor: (id: string, body: DataMonitorInput) => http.put<{ monitor: DataMonitor }>(`/data/monitors/${enc(id)}`, body),
  setMonitorEnabled: (id: string, enabled: boolean) => http.patch<{ monitor: DataMonitor }>(`/data/monitors/${enc(id)}`, { enabled }),
  deleteMonitor: (id: string) => http.del<void>(`/data/monitors/${enc(id)}`),
  evaluateMonitor: (id: string) => http.post<{ monitor: DataMonitor; opened: number; resolved: number }>(`/data/monitors/${enc(id)}/evaluate`),

  issues: (q: IssuesQuery) => http.get<{ issues: DataIssue[] }>('/data/issues', q),
  resolveIssue: (id: string) => http.post<{ issue: DataIssue }>(`/data/issues/${enc(id)}/resolve`),

  connections: () => http.get<{ connections: WarehouseConnection[] }>('/data/connections'),
  connection: (id: string) => http.get<{ connection: WarehouseConnection; checks: WarehouseCheck[] }>(`/data/connections/${enc(id)}`),
  createConnection: (body: WarehouseConnectionInput) => http.post<{ connection: WarehouseConnection }>('/data/connections', body),
  updateConnection: (id: string, body: WarehouseConnectionInput) => http.put<{ connection: WarehouseConnection }>(`/data/connections/${enc(id)}`, body),
  deleteConnection: (id: string) => http.del<void>(`/data/connections/${enc(id)}`),
  testSettings: (body: WarehouseConnectionInput & { id?: string }) => http.post<ConnectionTestResult>('/data/connections/test', body),
  testConnection: (id: string) => http.post<ConnectionTestResult & { connection: WarehouseConnection }>(`/data/connections/${enc(id)}/test`),
  snapshot: (id: string) =>
    http.post<{ tables: number; changes: number; error: string | null; connection: WarehouseConnection }>(`/data/connections/${enc(id)}/snapshot`),

  checks: (q: { connectionId?: string; datasetId?: string } = {}) => http.get<{ checks: WarehouseCheck[] }>('/data/checks', q),
  check: (id: string) => http.get<{ check: WarehouseCheck; results: CheckResult[]; issues: DataIssue[] }>(`/data/checks/${enc(id)}`),
  previewCheck: (body: WarehouseCheckInput) => http.post<CheckOutcome & { sql: string }>('/data/checks/preview', body),
  createCheck: (body: WarehouseCheckInput) => http.post<{ check: WarehouseCheck }>('/data/checks', body),
  updateCheck: (id: string, body: WarehouseCheckInput) => http.put<{ check: WarehouseCheck }>(`/data/checks/${enc(id)}`, body),
  deleteCheck: (id: string) => http.del<void>(`/data/checks/${enc(id)}`),
  runCheck: (id: string) => http.post<{ check: WarehouseCheck; result: CheckOutcome }>(`/data/checks/${enc(id)}/run`),
};

const live = { placeholderData: keepPreviousData, refetchInterval: 30_000 } as const;

/** Every data observability query key starts with this, so one invalidation refreshes the section. */
export const DATA_KEY = 'dataobs';

export const useDataOverview = () => useQuery({ queryKey: [DATA_KEY, 'overview'], queryFn: dataApi.overview, ...live });
export const useDataSetup = (poll = false) =>
  useQuery({ queryKey: [DATA_KEY, 'setup'], queryFn: dataApi.setup, refetchInterval: poll ? 5000 : false, placeholderData: keepPreviousData });
export const useDataSearch = (q: string) =>
  useQuery({ queryKey: [DATA_KEY, 'search', q], queryFn: () => dataApi.search(q), enabled: q.trim().length > 0, placeholderData: keepPreviousData });

export const useDataJobs = (q: JobsQuery) => useQuery({ queryKey: [DATA_KEY, 'jobs', q], queryFn: () => dataApi.jobs(q), ...live });
export const useDataJob = (id: string) => useQuery({ queryKey: [DATA_KEY, 'job', id], queryFn: () => dataApi.job(id), enabled: Boolean(id), retry: false });
export const useJobRuns = (id: string, q: { limit?: number; withChildren?: boolean; state?: DataRunState }) =>
  useQuery({ queryKey: [DATA_KEY, 'job', id, 'runs', q], queryFn: () => dataApi.jobRuns(id, q), enabled: Boolean(id), ...live });
export const useJobDurations = (id: string) =>
  useQuery({ queryKey: [DATA_KEY, 'job', id, 'durations'], queryFn: () => dataApi.jobDurations(id), enabled: Boolean(id), ...live });
export const useJobFailures = (id: string, days = 14) =>
  useQuery({ queryKey: [DATA_KEY, 'job', id, 'failures', days], queryFn: () => dataApi.jobFailures(id, days), enabled: Boolean(id), ...live });

export const useDataRuns = (q: RunsQuery) => useQuery({ queryKey: [DATA_KEY, 'runs', q], queryFn: () => dataApi.runs(q), ...live });
export const useDataRun = (id: string) => useQuery({ queryKey: [DATA_KEY, 'run', id], queryFn: () => dataApi.run(id), enabled: Boolean(id), retry: false });
export const useRunEvents = (id: string, enabled: boolean) =>
  useQuery({ queryKey: [DATA_KEY, 'run', id, 'events'], queryFn: () => dataApi.runEvents(id), enabled: Boolean(id) && enabled });
export const useFailureGroups = (days = 14) => useQuery({ queryKey: [DATA_KEY, 'failures', days], queryFn: () => dataApi.failures(days), ...live });

export const useDatasets = (q: DatasetsQuery) => useQuery({ queryKey: [DATA_KEY, 'datasets', q], queryFn: () => dataApi.datasets(q), ...live });
export const useDataset = (id: string) =>
  useQuery({ queryKey: [DATA_KEY, 'dataset', id], queryFn: () => dataApi.dataset(id), enabled: Boolean(id), retry: false });

export const useLineage = (q: LineageQuery) => useQuery({ queryKey: [DATA_KEY, 'lineage', q], queryFn: () => dataApi.lineage(q), placeholderData: keepPreviousData });
export const useImpact = (node: string | null) =>
  useQuery({ queryKey: [DATA_KEY, 'impact', node], queryFn: () => dataApi.impact(node!), enabled: Boolean(node), retry: false });

export const useMonitorTemplates = () => useQuery({ queryKey: [DATA_KEY, 'templates'], queryFn: dataApi.templates, staleTime: Infinity });
export const useDataMonitors = (q: MonitorsQuery = {}) => useQuery({ queryKey: [DATA_KEY, 'monitors', q], queryFn: () => dataApi.monitors(q), ...live });
export const useDataMonitor = (id: string) =>
  useQuery({ queryKey: [DATA_KEY, 'monitor', id], queryFn: () => dataApi.monitor(id), enabled: Boolean(id), retry: false });

export const useDataIssues = (q: IssuesQuery) => useQuery({ queryKey: [DATA_KEY, 'issues', q], queryFn: () => dataApi.issues(q), ...live });

export const useConnections = () => useQuery({ queryKey: [DATA_KEY, 'connections'], queryFn: dataApi.connections, ...live });
export const useConnection = (id: string) =>
  useQuery({ queryKey: [DATA_KEY, 'connection', id], queryFn: () => dataApi.connection(id), enabled: Boolean(id), retry: false, ...live });
export const useChecks = (q: { connectionId?: string; datasetId?: string } = {}) =>
  useQuery({ queryKey: [DATA_KEY, 'checks', q], queryFn: () => dataApi.checks(q), ...live });
export const useCheck = (id: string | null) => useQuery({ queryKey: [DATA_KEY, 'check', id], queryFn: () => dataApi.check(id!), enabled: Boolean(id) });
