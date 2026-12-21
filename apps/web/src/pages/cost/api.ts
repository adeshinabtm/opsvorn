import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { CloudAccount } from '@shared/cloud';
import type {
  CostAnomaly,
  CostAnomalyDetail,
  CostAnomalyStatus,
  CostBudget,
  CostBudgetStatus,
  CostBudgetWithStatus,
  CostDimensionValue,
  CostFilter,
  CostFormat,
  CostImport,
  CostOverview,
  CostQueryRequest,
  CostQueryResponse,
  CostRecommendationsReport,
  CostRule,
  CostRuleAction,
  CostRuleMatch,
  CostSettings,
  CostSource,
  CostSourceConfig,
  CostSourceKind,
  CostSourcePlan,
  CostSourceRunResult,
  CostUnallocatedReport,
  CostUnitMetric,
  CostUnitSeries,
  VigilCostReport,
} from '@shared/cost';
import { ApiError, http } from '../../lib/api';

const enc = encodeURIComponent;

export type CostRange = { from: string; to: string };

export interface CostRuleInput {
  name: string;
  enabled: boolean;
  match: CostRuleMatch;
  action: CostRuleAction;
}

export type CostBudgetInput = Pick<CostBudget, 'name' | 'filter' | 'period' | 'amount' | 'metric' | 'thresholds' | 'forecastAlerts' | 'channelIds' | 'pageServiceId' | 'enabled'>;

export type CostUnitMetricInput = Pick<CostUnitMetric, 'name' | 'query' | 'unit' | 'filter' | 'metric' | 'target'>;

export interface CostSourceInput {
  name?: string;
  kind: CostSourceKind;
  format?: CostFormat | 'auto';
  config: CostSourceConfig;
  /** Strings replace, null removes, omitted keeps. */
  secrets?: Record<string, string | null>;
  scheduleMinutes?: number;
  enabled?: boolean;
}

export interface CostSettingsPatch {
  vigilPrices?: Partial<CostSettings['vigilPrices']>;
  datadogPrices?: Partial<CostSettings['datadogPrices']>;
  vigilInfraFilter?: CostFilter;
  anomaly?: Partial<CostSettings['anomaly']>;
}

export interface AllocationRunResult {
  from: string | null;
  rules: number;
  splitRows: number;
  ms: number;
}

export interface AnomalyDetection {
  scopes: number;
  flagged: number;
  created: number;
  resolved: number;
  notified: number;
  paged: number;
}

export interface BudgetEvaluation {
  evaluated: number;
  notices: number;
  pages: number;
}

/** Sends a bill export as the raw request body (the server streams it, up to 512 MiB). */
async function upload(file: File, opts: { name?: string; format?: CostFormat | 'auto' }): Promise<CostImport> {
  const qs = new URLSearchParams({ fileName: file.name });
  if (opts.name) qs.set('name', opts.name);
  if (opts.format && opts.format !== 'auto') qs.set('format', opts.format);
  let res: Response;
  try {
    res = await fetch(`/api/v1/cost/imports/upload?${qs.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', accept: 'application/json' },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  if (!res.ok) {
    let message = `Upload failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      message = data.error ?? data.message ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as CostImport;
}

export const costApi = {
  overview: () => http.get<CostOverview>('/cost/overview'),
  bounds: () => http.get<{ first: string | null; last: string | null }>('/cost/bounds'),
  query: (body: CostQueryRequest) => http.post<CostQueryResponse>('/cost/query', body),
  exportCsv: (body: CostQueryRequest) => http.post<string>('/cost/export', body),
  values: (body: CostRange & { dimension: string; search?: string; filter?: CostFilter; limit?: number }) =>
    http.post<{ values: CostDimensionValue[] }>('/cost/values', body),
  tagKeys: () => http.get<{ keys: { key: string; rows: number }[] }>('/cost/tag-keys'),

  imports: () => http.get<{ imports: CostImport[] }>('/cost/imports'),
  upload,
  importUrl: (body: { url: string; name?: string; format?: CostFormat | 'auto'; authorization?: string }) => http.post<CostImport>('/cost/imports/url', body),
  deleteImport: (id: string) => http.del<void>(`/cost/imports/${enc(id)}`),
  sample: (days?: number) => http.post<CostImport>('/cost/sample', days ? { days } : {}),

  sources: () => http.get<{ sources: CostSource[] }>('/cost/sources'),
  createSource: (body: CostSourceInput) => http.post<CostSource>('/cost/sources', body),
  updateSource: (id: string, body: Partial<CostSourceInput>) => http.put<CostSource>(`/cost/sources/${enc(id)}`, body),
  deleteSource: (id: string) => http.del<void>(`/cost/sources/${enc(id)}`),
  testSource: (id: string) => http.post<CostSourcePlan>(`/cost/sources/${enc(id)}/test`, {}),
  runSource: (id: string, force?: boolean) => http.post<CostSourceRunResult>(`/cost/sources/${enc(id)}/run`, { force: Boolean(force) }),
  cloudAccounts: () => http.get<CloudAccount[]>('/cloud/accounts'),

  rules: () => http.get<{ rules: CostRule[] }>('/cost/rules'),
  createRule: (body: CostRuleInput) => http.post<CostRule>('/cost/rules', body),
  updateRule: (id: string, body: CostRuleInput) => http.put<CostRule>(`/cost/rules/${enc(id)}`, body),
  deleteRule: (id: string) => http.del<void>(`/cost/rules/${enc(id)}`),
  reorderRules: (ids: string[]) => http.post<{ rules: CostRule[] }>('/cost/rules/reorder', { ids }),
  previewMatch: (match: CostRuleMatch) => http.post<{ rows: number; cost: number; from: string | null; to: string | null }>('/cost/rules/preview', { match }),
  unallocated: () => http.get<CostUnallocatedReport>('/cost/allocation/unallocated'),
  runAllocation: () => http.post<AllocationRunResult>('/cost/allocation/run', {}),

  budgets: () => http.get<{ budgets: CostBudgetWithStatus[] }>('/cost/budgets'),
  budget: (id: string) => http.get<CostBudgetWithStatus>(`/cost/budgets/${enc(id)}`),
  previewBudget: (body: CostBudgetInput) => http.post<CostBudgetStatus>('/cost/budgets/preview', body),
  createBudget: (body: CostBudgetInput) => http.post<CostBudgetWithStatus>('/cost/budgets', body),
  updateBudget: (id: string, body: CostBudgetInput) => http.put<CostBudgetWithStatus>(`/cost/budgets/${enc(id)}`, body),
  deleteBudget: (id: string) => http.del<void>(`/cost/budgets/${enc(id)}`),
  evaluateBudgets: () => http.post<BudgetEvaluation>('/cost/budgets/evaluate', {}),

  anomalies: (q: { status?: CostAnomalyStatus | 'active'; limit?: number }) =>
    http.get<{ anomalies: CostAnomaly[] }>('/cost/anomalies', { status: q.status, limit: q.limit }),
  anomaly: (id: string) => http.get<CostAnomalyDetail>(`/cost/anomalies/${enc(id)}`),
  setAnomalyStatus: (id: string, status: CostAnomalyStatus, note?: string) =>
    http.post<CostAnomaly>(`/cost/anomalies/${enc(id)}/status`, note ? { status, note } : { status }),
  detectAnomalies: () => http.post<AnomalyDetection>('/cost/anomalies/detect', {}),

  unitMetrics: () => http.get<{ metrics: CostUnitMetric[] }>('/cost/unit-metrics'),
  unitSeries: (id: string, range?: CostRange) => http.get<CostUnitSeries>(`/cost/unit-metrics/${enc(id)}/series`, range),
  previewUnit: (body: Pick<CostUnitMetricInput, 'query' | 'filter' | 'metric'> & Partial<CostRange>) => http.post<CostUnitSeries>('/cost/unit-metrics/preview', body),
  createUnit: (body: CostUnitMetricInput) => http.post<CostUnitMetric>('/cost/unit-metrics', body),
  updateUnit: (id: string, body: CostUnitMetricInput) => http.put<CostUnitMetric>(`/cost/unit-metrics/${enc(id)}`, body),
  deleteUnit: (id: string) => http.del<void>(`/cost/unit-metrics/${enc(id)}`),

  vigil: (days: number) => http.get<VigilCostReport>('/cost/vigil', { days }),
  recommendations: () => http.get<CostRecommendationsReport>('/cost/recommendations'),
  settings: () => http.get<CostSettings>('/cost/settings'),
  saveSettings: (patch: CostSettingsPatch) => http.put<CostSettings>('/cost/settings', patch),
  syncMetrics: () => http.post<{ days: number; samples: number; rejected: number }>('/cost/metrics/sync', {}),
};

const live = { placeholderData: keepPreviousData } as const;

export const useCostOverview = () => useQuery({ queryKey: ['cost', 'overview'], queryFn: costApi.overview, refetchInterval: 120_000 });
export const useCostBounds = () => useQuery({ queryKey: ['cost', 'bounds'], queryFn: costApi.bounds, staleTime: 60_000 });
export const useCostQuery = (body: CostQueryRequest, enabled = true) =>
  useQuery({ queryKey: ['cost', 'query', body], queryFn: () => costApi.query(body), enabled, ...live });
export const useCostValues = (body: CostRange & { dimension: string; search?: string; filter?: CostFilter }, enabled = true) =>
  useQuery({ queryKey: ['cost', 'values', body], queryFn: () => costApi.values(body), enabled: enabled && Boolean(body.dimension), staleTime: 60_000, ...live });
export const useCostTagKeys = () => useQuery({ queryKey: ['cost', 'tag-keys'], queryFn: costApi.tagKeys, staleTime: 120_000 });

export const useCostImports = () => useQuery({ queryKey: ['cost', 'imports'], queryFn: costApi.imports, refetchInterval: 30_000 });
export const useCostSources = () => useQuery({ queryKey: ['cost', 'sources'], queryFn: costApi.sources, refetchInterval: 30_000 });
export const useCloudAccounts = (enabled = true) => useQuery({ queryKey: ['cloud', 'accounts'], queryFn: costApi.cloudAccounts, enabled, staleTime: 60_000 });

export const useCostRules = () => useQuery({ queryKey: ['cost', 'rules'], queryFn: costApi.rules });
export const useRulePreview = (match: CostRuleMatch, enabled = true) =>
  useQuery({ queryKey: ['cost', 'rule-preview', match], queryFn: () => costApi.previewMatch(match), enabled, ...live });
export const useUnallocated = () => useQuery({ queryKey: ['cost', 'unallocated'], queryFn: costApi.unallocated });

export const useCostBudgets = () => useQuery({ queryKey: ['cost', 'budgets'], queryFn: costApi.budgets, refetchInterval: 120_000 });
export const useCostBudget = (id: string | undefined) =>
  useQuery({ queryKey: ['cost', 'budget', id], queryFn: () => costApi.budget(id!), enabled: Boolean(id) });
export const useBudgetPreview = (body: CostBudgetInput, enabled = true) =>
  useQuery({ queryKey: ['cost', 'budget-preview', body], queryFn: () => costApi.previewBudget(body), enabled, retry: false, ...live });

export const useCostAnomalies = (status: CostAnomalyStatus | 'active' | undefined) =>
  useQuery({ queryKey: ['cost', 'anomalies', status ?? 'all'], queryFn: () => costApi.anomalies({ status, limit: 500 }), refetchInterval: 60_000, ...live });
export const useCostAnomaly = (id: string | undefined) =>
  useQuery({ queryKey: ['cost', 'anomaly', id], queryFn: () => costApi.anomaly(id!), enabled: Boolean(id) });

export const useUnitMetrics = () => useQuery({ queryKey: ['cost', 'unit-metrics'], queryFn: costApi.unitMetrics });
export const useUnitSeries = (id: string, range?: CostRange, enabled = true) =>
  useQuery({ queryKey: ['cost', 'unit-series', id, range?.from ?? '', range?.to ?? ''], queryFn: () => costApi.unitSeries(id, range), enabled, ...live });
export const useUnitPreview = (body: Parameters<typeof costApi.previewUnit>[0], enabled = true) =>
  useQuery({ queryKey: ['cost', 'unit-preview', body], queryFn: () => costApi.previewUnit(body), enabled, retry: false, ...live });

export const useVigilCost = (days: number) => useQuery({ queryKey: ['cost', 'vigil', days], queryFn: () => costApi.vigil(days), ...live });
export const useCostRecommendations = () => useQuery({ queryKey: ['cost', 'recommendations'], queryFn: costApi.recommendations });
export const useCostSettings = () => useQuery({ queryKey: ['cost', 'settings'], queryFn: costApi.settings });
