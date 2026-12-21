import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  MeteringSettings,
  MetricCardinalityRow,
  MetricDetail,
  MetricTagConfigRow,
  MetricTagMode,
  SeriesCapPolicy,
  SeriesCapRow,
  SeriesCapScope,
  TagConfigPreview,
  TagRecommendation,
  UnusedMetricRow,
  UsageAttributionRow,
  UsageBudgetRow,
  UsageCostLine,
  UsageEventRow,
  UsagePriceRow,
  UsageSummary,
} from '@shared/metering';
import type { IngestKey } from '@shared/intake';
import { http, type Query } from '../../lib/api';

const enc = encodeURIComponent;

// ---------------------------------------------------------------- payloads

export interface EstimatedCost {
  month: string;
  currency: string;
  current: boolean;
  daysElapsed: number;
  daysInMonth: number;
  cost: number;
  forecastCost: number;
  lines: UsageCostLine[];
}

export interface Attribution {
  month: string;
  dims: string[];
  product: string | null;
  unit: string | null;
  cost: number;
  forecastCost: number;
  rows: Array<UsageAttributionRow & { forecastCost: number }>;
  keyNames: Record<string, string>;
}

export interface CardinalityOverview {
  windowHours: number;
  metrics: number;
  totalSeries: number;
  customSeries: number;
  newSeries: number;
  monthlyCost: number;
  rows: MetricCardinalityRow[];
}

export interface UnusedReport {
  days: number;
  rows: UnusedMetricRow[];
  series: number;
  monthlyCost: number;
}

export type SeriesCap = SeriesCapRow & { liveSeries?: number };

export interface BudgetInput {
  name: string;
  product: string;
  measure: 'cost' | 'quantity';
  dimension: string;
  dimensionValue: string;
  softLimit: number | null;
  hardLimit: number | null;
  forecastWarning: boolean;
  anomalyDetection: boolean;
  anomalyFactor: number;
  channelIds: string[];
  pageServiceId: string | null;
  enabled: boolean;
}

export interface TagConfigInput {
  metric: string;
  mode: MetricTagMode;
  tags: string[];
  percentiles: boolean;
}

export interface CapInput {
  scope: SeriesCapScope;
  target: string;
  maxSeries: number;
  policy: SeriesCapPolicy;
  enabled: boolean;
}

export interface PriceInput {
  unitPrice: number;
  onDemandPrice: number | null;
  committed: number;
}

// ---------------------------------------------------------------- client

export const usageApi = {
  summary: (month?: string) => http.get<UsageSummary>('/usage/summary', { month }),
  estimatedCost: (month?: string) => http.get<EstimatedCost>('/usage/estimated-cost', { month }),
  attribution: (q: { month?: string; by: string[]; product?: string }) =>
    http.get<Attribution>('/usage/attribution', { month: q.month, by: q.by.join(','), product: q.product }),
  refresh: () => http.post<{ collectors: Record<string, number>; budgets: number }>('/usage/refresh'),

  prices: () => http.get<{ currency: string; prices: UsagePriceRow[] }>('/usage/prices'),
  setPrice: (product: string, body: PriceInput) => http.put<UsagePriceRow>(`/usage/prices/${enc(product)}`, body),
  resetPrice: (product: string) => http.del<UsagePriceRow>(`/usage/prices/${enc(product)}`),

  budgets: () => http.get<UsageBudgetRow[]>('/usage/budgets'),
  createBudget: (body: BudgetInput) => http.post<UsageBudgetRow>('/usage/budgets', body),
  updateBudget: (id: string, body: Partial<BudgetInput>) => http.patch<UsageBudgetRow>(`/usage/budgets/${enc(id)}`, body),
  deleteBudget: (id: string) => http.del<void>(`/usage/budgets/${enc(id)}`),
  evaluateBudget: (id: string) => http.post<UsageBudgetRow>(`/usage/budgets/${enc(id)}/evaluate`),
  events: (q: { kind?: string; budgetId?: string; days?: number; limit?: number } = {}) => http.get<UsageEventRow[]>('/usage/events', q),

  settings: () => http.get<MeteringSettings>('/usage/settings'),
  saveSettings: (body: Partial<MeteringSettings>) => http.put<MeteringSettings>('/usage/settings', body),

  cardinality: (q: { window?: number; search?: string; custom?: boolean; sort?: 'series' | 'new' | 'name'; limit?: number }) =>
    http.get<CardinalityOverview>('/usage/metrics/cardinality', q as Query),
  metricDetail: (metric: string) => http.get<MetricDetail>('/usage/metrics/detail', { metric }),
  recommendations: (q: { metric?: string; limit?: number; minSeries?: number } = {}) => http.get<TagRecommendation[]>('/usage/metrics/recommendations', q),
  unused: (q: { days?: number; custom?: boolean; limit?: number }) => http.get<UnusedReport>('/usage/metrics/unused', q as Query),
  tagConfigs: () => http.get<MetricTagConfigRow[]>('/usage/metrics/tag-configs'),
  previewTagConfig: (body: TagConfigInput) => http.post<TagConfigPreview>('/usage/metrics/tag-configs/preview', body),
  saveTagConfig: (body: TagConfigInput & { enabled?: boolean }) => http.put<{ config: MetricTagConfigRow; preview: TagConfigPreview }>('/usage/metrics/tag-configs', body),
  stopIndexing: (metrics: string[]) => http.post<MetricTagConfigRow[]>('/usage/metrics/tag-configs/stop-indexing', { metrics }),
  deleteTagConfig: (metric: string) => http.del<void>(`/usage/metrics/tag-configs?metric=${enc(metric)}`),

  caps: () => http.get<SeriesCap[]>('/usage/metrics/caps'),
  createCap: (body: CapInput) => http.post<SeriesCap>('/usage/metrics/caps', body),
  updateCap: (id: string, body: Partial<Omit<CapInput, 'scope' | 'target'>>) => http.patch<SeriesCap>(`/usage/metrics/caps/${enc(id)}`, body),
  deleteCap: (id: string) => http.del<void>(`/usage/metrics/caps/${enc(id)}`),

  /** Admin-only list of ingest keys, to pick a key-scoped cap target. */
  ingestKeys: () => http.get<IngestKey[]>('/ingest-keys'),
};

/** Same-origin download links (the session cookie authenticates them). */
export function csvHref(path: string, query: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams({ format: 'csv' });
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') qs.set(k, String(v));
  return `/api/v1${path}?${qs.toString()}`;
}

// ---------------------------------------------------------------- hooks

export const useUsageSummary = (month?: string) =>
  useQuery({ queryKey: ['usage', 'summary', month ?? ''], queryFn: () => usageApi.summary(month), refetchInterval: 120_000, placeholderData: keepPreviousData });
export const useEstimatedCost = (month?: string) =>
  useQuery({ queryKey: ['usage', 'estimated-cost', month ?? ''], queryFn: () => usageApi.estimatedCost(month), placeholderData: keepPreviousData });
export const useAttribution = (q: { month?: string; by: string[]; product?: string }) =>
  useQuery({ queryKey: ['usage', 'attribution', q], queryFn: () => usageApi.attribution(q), placeholderData: keepPreviousData });
export const usePrices = () => useQuery({ queryKey: ['usage', 'prices'], queryFn: usageApi.prices });
export const useUsageBudgets = () => useQuery({ queryKey: ['usage', 'budgets'], queryFn: usageApi.budgets, refetchInterval: 120_000 });
export const useUsageEvents = (q: { kind?: string; budgetId?: string; days?: number; limit?: number } = {}) =>
  useQuery({ queryKey: ['usage', 'events', q], queryFn: () => usageApi.events(q), refetchInterval: 120_000 });
export const useMeteringSettings = () => useQuery({ queryKey: ['usage', 'settings'], queryFn: usageApi.settings });
export const useCardinality = (q: { window?: number; search?: string; custom?: boolean; sort?: 'series' | 'new' | 'name'; limit?: number }) =>
  useQuery({ queryKey: ['usage', 'cardinality', q], queryFn: () => usageApi.cardinality(q), placeholderData: keepPreviousData });
export const useMetricDetail = (metric: string) =>
  useQuery({ queryKey: ['usage', 'metric', metric], queryFn: () => usageApi.metricDetail(metric), enabled: Boolean(metric) });
export const useRecommendations = (q: { metric?: string; limit?: number; minSeries?: number } = {}) =>
  useQuery({ queryKey: ['usage', 'recommendations', q], queryFn: () => usageApi.recommendations(q) });
export const useUnusedMetrics = (q: { days?: number; custom?: boolean; limit?: number }) =>
  useQuery({ queryKey: ['usage', 'unused', q], queryFn: () => usageApi.unused(q), placeholderData: keepPreviousData });
export const useTagConfigs = () => useQuery({ queryKey: ['usage', 'tag-configs'], queryFn: usageApi.tagConfigs });
export const useSeriesCaps = () => useQuery({ queryKey: ['usage', 'caps'], queryFn: usageApi.caps, refetchInterval: 60_000 });
export const useIngestKeyNames = (enabled: boolean) =>
  useQuery({ queryKey: ['usage', 'ingest-keys'], queryFn: usageApi.ingestKeys, enabled, staleTime: 60_000 });

export const metricHref = (metric: string) => `/usage/metrics/detail?metric=${encodeURIComponent(metric)}`;
