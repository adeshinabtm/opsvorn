// API client and queries for /pipelines: ingest pipelines, quotas, destinations and rehydration.
import type {
  ArchiveFileInfo,
  DestinationInfo,
  DestinationTestResult,
  DestinationType,
  PipelineInfo,
  PipelineProcessor,
  PipelineSignal,
  PipelinesOverview,
  PipelineTestResult,
  PipelineVersionInfo,
  QuotaAction,
  QuotaGroupBy,
  QuotaHistoryDay,
  QuotaInfo,
  QuotaUnit,
  RehydrationEstimate,
  RehydrationInfo,
} from '@shared/pipelines';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';

const DAY = 86_400_000;

export interface PipelineInput {
  name: string;
  description: string;
  signal: PipelineSignal;
  filter: string;
  enabled: boolean;
  /** New processors have an empty id; the server assigns one. */
  processors: PipelineProcessor[];
  note?: string;
}

export interface QuotaInput {
  name: string;
  signal: PipelineSignal;
  query: string;
  groupBy: QuotaGroupBy;
  unit: QuotaUnit;
  dailyLimit: number;
  warnPercent: number;
  action: QuotaAction;
  samplePercent: number;
  channelIds: string[];
  serviceId: string | null;
  enabled: boolean;
}

export interface DestinationInput {
  name: string;
  type: DestinationType;
  signal: PipelineSignal;
  query: string;
  includeDropped: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Masked values keep what is stored, '' clears it. */
  secrets: Record<string, unknown>;
}

export interface RehydrationInput {
  name?: string;
  destinationId: string;
  from: number;
  to: number;
  query?: string;
  onlyDropped?: boolean;
  maxEvents?: number;
  expiresInDays?: number;
}

export interface TestRequest {
  pipeline: { id?: string; name?: string; signal: PipelineSignal; filter: string; processors: PipelineProcessor[] };
  events?: unknown[];
  query?: string;
  limit?: number;
  applyScanner?: boolean;
}

/** Processors as the API takes them: new ones without an id. */
export const processorsForApi = (list: PipelineProcessor[]) => list.map((p) => (p.id ? p : { ...p, id: undefined }));

const forApi = (input: PipelineInput) => ({ ...input, processors: processorsForApi(input.processors) });

export const pipelinesApi = {
  list: () => http.get<PipelineInfo[]>('/pipelines'),
  get: (id: string) => http.get<PipelineInfo>(`/pipelines/${id}`),
  create: (input: PipelineInput) => http.post<PipelineInfo>('/pipelines', forApi(input)),
  update: (id: string, input: Partial<PipelineInput>) =>
    http.patch<PipelineInfo>(`/pipelines/${id}`, input.processors ? { ...input, processors: processorsForApi(input.processors) } : input),
  remove: (id: string) => http.del<void>(`/pipelines/${id}`),
  reorder: (ids: string[]) => http.post<PipelineInfo[]>('/pipelines/reorder', { ids }),
  versions: (id: string) => http.get<PipelineVersionInfo[]>(`/pipelines/${id}/versions`),
  restore: (id: string, version: number) => http.post<PipelineInfo>(`/pipelines/${id}/versions/${version}/restore`),
  samples: (signal: PipelineSignal, query: string, limit: number) =>
    http.get<{ events: Array<Record<string, unknown>> }>('/pipelines/samples', { signal, query, limit }),
  test: (body: TestRequest) => http.post<PipelineTestResult>('/pipelines/test', { ...body, pipeline: { ...body.pipeline, processors: processorsForApi(body.pipeline.processors) } }),
  overview: (from: number, to: number) => http.get<PipelinesOverview>('/pipelines/overview', { from, to }),

  quotas: () => http.get<QuotaInfo[]>('/pipelines/quotas'),
  createQuota: (input: QuotaInput) => http.post<QuotaInfo>('/pipelines/quotas', input),
  updateQuota: (id: string, input: Partial<QuotaInput>) => http.patch<QuotaInfo>(`/pipelines/quotas/${id}`, input),
  deleteQuota: (id: string) => http.del<void>(`/pipelines/quotas/${id}`),
  quotaHistory: (id: string, days: number) => http.get<QuotaHistoryDay[]>(`/pipelines/quotas/${id}/history`, { days }),

  destinations: () => http.get<DestinationInfo[]>('/pipelines/destinations'),
  createDestination: (input: DestinationInput) => http.post<DestinationInfo>('/pipelines/destinations', input),
  updateDestination: (id: string, input: Partial<Omit<DestinationInput, 'type'>>) => http.patch<DestinationInfo>(`/pipelines/destinations/${id}`, input),
  deleteDestination: (id: string) => http.del<void>(`/pipelines/destinations/${id}`),
  testDraft: (input: DestinationInput & { id?: string }) => http.post<DestinationTestResult>('/pipelines/destinations/test', input),
  testSaved: (id: string) => http.post<DestinationTestResult>(`/pipelines/destinations/${id}/test`),
  files: (id: string, before?: number) => http.get<ArchiveFileInfo[]>(`/pipelines/destinations/${id}/files`, { limit: 100, before }),

  rehydrations: () => http.get<RehydrationInfo[]>('/pipelines/rehydrations'),
  estimate: (body: { destinationId: string; from: number; to: number }) => http.post<RehydrationEstimate>('/pipelines/rehydrations/estimate', body),
  createRehydration: (input: RehydrationInput) => http.post<RehydrationInfo>('/pipelines/rehydrations', input),
  cancelRehydration: (id: string) => http.post<RehydrationInfo>(`/pipelines/rehydrations/${id}/cancel`),
  deleteRehydration: (id: string) => http.del<{ status: 'purging' } | undefined>(`/pipelines/rehydrations/${id}`),
};

export const KEYS = {
  all: ['pipelines'] as const,
  list: ['pipelines', 'list'] as const,
  pipeline: (id: string) => ['pipelines', 'pipeline', id] as const,
  versions: (id: string) => ['pipelines', 'pipeline', id, 'versions'] as const,
  overview: ['pipelines', 'overview'] as const,
  quotas: ['pipelines', 'quotas'] as const,
  destinations: ['pipelines', 'destinations'] as const,
  rehydrations: ['pipelines', 'rehydrations'] as const,
};

export const usePipelineList = () => useQuery({ queryKey: KEYS.list, queryFn: pipelinesApi.list, refetchInterval: 60_000 });

export const usePipeline = (id: string) => useQuery({ queryKey: KEYS.pipeline(id), queryFn: () => pipelinesApi.get(id) });

export const usePipelineVersions = (id: string, enabled: boolean) =>
  useQuery({ queryKey: KEYS.versions(id), queryFn: () => pipelinesApi.versions(id), enabled });

/** Throughput for a time range (the overview tab). */
export const useOverview = (from: number, to: number) =>
  useQuery({ queryKey: [...KEYS.overview, from, to], queryFn: () => pipelinesApi.overview(from, to), placeholderData: keepPreviousData });

/** Counters over the last 24 hours, for the lists and the editor. */
export const useRecentCounts = () =>
  useQuery({
    queryKey: [...KEYS.overview, '24h'],
    queryFn: () => {
      const now = Date.now();
      return pipelinesApi.overview(now - DAY, now);
    },
    refetchInterval: 60_000,
  });

export const useQuotas = () => useQuery({ queryKey: KEYS.quotas, queryFn: pipelinesApi.quotas, refetchInterval: 30_000 });

export const useQuotaHistory = (id: string, days: number) =>
  useQuery({ queryKey: [...KEYS.quotas, id, 'history', days], queryFn: () => pipelinesApi.quotaHistory(id, days), placeholderData: keepPreviousData });

export const useDestinations = () => useQuery({ queryKey: KEYS.destinations, queryFn: pipelinesApi.destinations, refetchInterval: 15_000 });

export const useArchiveFiles = (id: string) =>
  useInfiniteQuery({
    queryKey: [...KEYS.destinations, id, 'files'],
    queryFn: ({ pageParam }) => pipelinesApi.files(id, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => (last.length === 100 ? Date.parse(last[last.length - 1]!.minTs) : undefined),
  });

const ACTIVE = new Set(['queued', 'running']);

export const useRehydrations = () =>
  useQuery({
    queryKey: KEYS.rehydrations,
    queryFn: pipelinesApi.rehydrations,
    // Poll quickly while a job is loading, so its progress moves.
    refetchInterval: (q) => (q.state.data?.some((r) => ACTIVE.has(r.status)) ? 2000 : 30_000),
  });
