import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  DbmActivity,
  DbmInstance,
  DbmInstanceInput,
  DbmInstanceMetrics,
  DbmMonitor,
  DbmMonitorInput,
  DbmMonitorResult,
  DbmMonitorState,
  DbmOverview,
  DbmPlanChange,
  DbmPlanDetail,
  DbmQueryDetail,
  DbmQueryList,
  DbmQuerySort,
  DbmRecommendation,
  DbmRecommendationKind,
  DbmRecommendationStatus,
  DbmSampleList,
  DbmTableInfo,
  DbmTestResult,
} from '@shared/dbm';
import { http } from '../../lib/api';

const enc = encodeURIComponent;

export interface DbmRange {
  from: number;
  to: number;
}

export interface DbmQueryListParams extends DbmRange {
  instanceId?: string;
  database?: string;
  search?: string;
  sort?: DbmQuerySort;
  limit?: number;
  offset?: number;
}

export interface DbmSampleParams extends DbmRange {
  instanceId?: string;
  signature?: string;
  waitGroup?: string;
  state?: string;
  search?: string;
  minDurationMs?: number;
  sort?: 'time' | 'duration';
  limit?: number;
  offset?: number;
}

export interface DbmCollectResult {
  ok: boolean;
  error: string | null;
  recommendationsError: string | null;
  instance: DbmInstance | null;
}

const round = (r: DbmRange) => ({ from: Math.round(r.from), to: Math.round(r.to) });

export const dbmApi = {
  overview: (r: DbmRange) => http.get<DbmOverview>('/databases/overview', round(r)),
  instances: () => http.get<{ instances: DbmInstance[] }>('/databases/instances').then((r) => r.instances),
  instance: (id: string) => http.get<DbmInstance>(`/databases/instances/${enc(id)}`),
  metrics: (id: string, r: DbmRange) => http.get<DbmInstanceMetrics>(`/databases/instances/${enc(id)}/metrics`, round(r)),
  tables: (id: string, database?: string | null) =>
    http.get<{ tables: DbmTableInfo[] }>(`/databases/instances/${enc(id)}/tables`, { database: database || undefined }).then((r) => r.tables),
  testConnection: (body: { connectionString: string; name?: string; locationId: string | null }) => http.post<DbmTestResult>('/databases/instances/test', body),
  testInstance: (id: string, locationId?: string | null) => http.post<DbmTestResult>(`/databases/instances/${enc(id)}/test`, { locationId }),
  createInstance: (body: DbmInstanceInput) => http.post<DbmInstance>('/databases/instances', body),
  updateInstance: (id: string, body: Partial<DbmInstanceInput>) => http.put<DbmInstance>(`/databases/instances/${enc(id)}`, body),
  deleteInstance: (id: string) => http.del<void>(`/databases/instances/${enc(id)}`),
  collect: (id: string) => http.post<DbmCollectResult>(`/databases/instances/${enc(id)}/collect`),
  queries: (q: DbmQueryListParams) => http.get<DbmQueryList>('/databases/queries', { ...q, ...round(q) }),
  query: (signature: string, q: DbmRange & { instanceId?: string }) =>
    http.get<DbmQueryDetail>(`/databases/queries/${enc(signature)}`, { ...q, ...round(q) }),
  planChanges: (q: DbmRange & { instanceId?: string; limit?: number }) =>
    http.get<{ changes: DbmPlanChange[] }>('/databases/plan-changes', { ...q, ...round(q) }).then((r) => r.changes),
  plan: (id: string) => http.get<DbmPlanDetail>(`/databases/plans/${enc(id)}`),
  activity: (q: DbmRange & { instanceId: string; at?: number | null }) =>
    http.get<DbmActivity>('/databases/activity', { ...q, ...round(q), at: q.at ? Math.round(q.at) : undefined }),
  samples: (q: DbmSampleParams) => http.get<DbmSampleList>('/databases/samples', { ...q, ...round(q) }),
  recommendations: (q: { instanceId?: string; status?: DbmRecommendationStatus | 'all'; kind?: DbmRecommendationKind }) =>
    http.get<{ recommendations: DbmRecommendation[] }>('/databases/recommendations', q).then((r) => r.recommendations),
  dismiss: (id: string) => http.post<DbmRecommendation>(`/databases/recommendations/${enc(id)}/dismiss`),
  reopen: (id: string) => http.post<DbmRecommendation>(`/databases/recommendations/${enc(id)}/reopen`),
  monitors: (q: { instanceId?: string; state?: DbmMonitorState } = {}) =>
    http.get<{ monitors: DbmMonitor[] }>('/databases/monitors', q).then((r) => r.monitors),
  monitor: (id: string) => http.get<DbmMonitor>(`/databases/monitors/${enc(id)}`),
  monitorResults: (id: string, r: DbmRange) =>
    http.get<{ results: DbmMonitorResult[] }>(`/databases/monitors/${enc(id)}/results`, round(r)).then((x) => x.results),
  createMonitor: (body: DbmMonitorInput) => http.post<DbmMonitor>('/databases/monitors', body),
  updateMonitor: (id: string, body: Partial<DbmMonitorInput>) => http.put<DbmMonitor>(`/databases/monitors/${enc(id)}`, body),
  deleteMonitor: (id: string) => http.del<void>(`/databases/monitors/${enc(id)}`),
  runMonitor: (id: string) => http.post<{ result: DbmMonitorResult; monitor: DbmMonitor }>(`/databases/monitors/${enc(id)}/run`),
};

const live = { placeholderData: keepPreviousData } as const;
const rangeKey = (r: DbmRange) => [Math.round(r.from), Math.round(r.to)];

export const useDbmOverview = (r: DbmRange) =>
  useQuery({ queryKey: ['dbm', 'overview', ...rangeKey(r)], queryFn: () => dbmApi.overview(r), ...live });

export const useDbmInstances = () => useQuery({ queryKey: ['dbm', 'instances'], queryFn: dbmApi.instances, refetchInterval: 30_000 });

export const useDbmInstance = (id: string | undefined) =>
  useQuery({ queryKey: ['dbm', 'instance', id], queryFn: () => dbmApi.instance(id!), enabled: Boolean(id), refetchInterval: 30_000 });

export const useDbmMetrics = (id: string | undefined, r: DbmRange) =>
  useQuery({ queryKey: ['dbm', 'metrics', id, ...rangeKey(r)], queryFn: () => dbmApi.metrics(id!, r), enabled: Boolean(id), ...live });

export const useDbmTables = (id: string | undefined, database: string | null, enabled = true) =>
  useQuery({
    queryKey: ['dbm', 'tables', id, database ?? ''],
    queryFn: () => dbmApi.tables(id!, database),
    enabled: Boolean(id) && enabled,
    staleTime: 60_000,
    retry: false,
  });

export const useDbmQueries = (q: DbmQueryListParams) =>
  useQuery({
    queryKey: ['dbm', 'queries', ...rangeKey(q), q.instanceId ?? '', q.database ?? '', q.search ?? '', q.sort ?? '', q.limit ?? 0, q.offset ?? 0],
    queryFn: () => dbmApi.queries(q),
    ...live,
  });

export const useDbmQuery = (signature: string | undefined, q: DbmRange & { instanceId?: string }) =>
  useQuery({
    queryKey: ['dbm', 'query', signature, ...rangeKey(q), q.instanceId ?? ''],
    queryFn: () => dbmApi.query(signature!, q),
    enabled: Boolean(signature),
    ...live,
  });

export const useDbmPlanChanges = (q: DbmRange & { instanceId?: string; limit?: number }) =>
  useQuery({ queryKey: ['dbm', 'plan-changes', ...rangeKey(q), q.instanceId ?? '', q.limit ?? 0], queryFn: () => dbmApi.planChanges(q), ...live });

export const useDbmPlan = (id: string | undefined) =>
  useQuery({ queryKey: ['dbm', 'plan', id], queryFn: () => dbmApi.plan(id!), enabled: Boolean(id), staleTime: 5 * 60_000 });

export const useDbmActivity = (q: DbmRange & { instanceId: string | undefined; at?: number | null }) =>
  useQuery({
    queryKey: ['dbm', 'activity', q.instanceId, ...rangeKey(q), q.at ?? 0],
    queryFn: () => dbmApi.activity({ ...q, instanceId: q.instanceId! }),
    enabled: Boolean(q.instanceId),
    ...live,
  });

export const useDbmSamples = (q: DbmSampleParams, enabled = true) =>
  useQuery({
    queryKey: [
      'dbm',
      'samples',
      ...rangeKey(q),
      q.instanceId ?? '',
      q.signature ?? '',
      q.waitGroup ?? '',
      q.state ?? '',
      q.search ?? '',
      q.minDurationMs ?? 0,
      q.sort ?? '',
      q.limit ?? 0,
      q.offset ?? 0,
    ],
    queryFn: () => dbmApi.samples(q),
    enabled,
    ...live,
  });

export const useDbmRecommendations = (q: { instanceId?: string; status?: DbmRecommendationStatus | 'all'; kind?: DbmRecommendationKind }) =>
  useQuery({
    queryKey: ['dbm', 'recommendations', q.instanceId ?? '', q.status ?? 'open', q.kind ?? ''],
    queryFn: () => dbmApi.recommendations(q),
    ...live,
  });

export const useDbmMonitors = (q: { instanceId?: string; state?: DbmMonitorState } = {}) =>
  useQuery({ queryKey: ['dbm', 'monitors', q.instanceId ?? '', q.state ?? ''], queryFn: () => dbmApi.monitors(q), refetchInterval: 30_000, ...live });

export const useDbmMonitor = (id: string | undefined) =>
  useQuery({ queryKey: ['dbm', 'monitor', id], queryFn: () => dbmApi.monitor(id!), enabled: Boolean(id), refetchInterval: 30_000 });

export const useDbmMonitorResults = (id: string | undefined, r: DbmRange) =>
  useQuery({ queryKey: ['dbm', 'monitor-results', id, ...rangeKey(r)], queryFn: () => dbmApi.monitorResults(id!, r), enabled: Boolean(id), ...live });
