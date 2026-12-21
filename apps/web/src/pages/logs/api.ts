// Client and TanStack Query hooks for the logs API (/api/v1/logs).
import type {
  LogAggregateRequest,
  LogAggregateResponse,
  LogContextResponse,
  LogEntry,
  LogFacetsRequest,
  LogFacetsResponse,
  LogFieldsResponse,
  LogHistogramRequest,
  LogHistogramResponse,
  LogPatternsRequest,
  LogPatternsResponse,
  LogPipeline,
  LogPipelineInput,
  LogPipelinePreviewRequest,
  LogPipelinePreviewResponse,
  LogSavedView,
  LogSavedViewInput,
  LogSearchRequest,
  LogSearchResponse,
} from '@shared/logs';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';

export const logsApi = {
  search: (body: LogSearchRequest) => http.post<LogSearchResponse>('/logs/search', body),
  histogram: (body: LogHistogramRequest) => http.post<LogHistogramResponse>('/logs/histogram', body),
  facets: (body: LogFacetsRequest) => http.post<LogFacetsResponse>('/logs/facets', body),
  fields: (q: { from: number; to: number; query?: string }) => http.get<LogFieldsResponse>('/logs/fields', q),
  patterns: (body: LogPatternsRequest) => http.post<LogPatternsResponse>('/logs/patterns', body),
  aggregate: (body: LogAggregateRequest) => http.post<LogAggregateResponse>('/logs/aggregate', body),
  log: (id: string) => http.get<LogEntry>(`/logs/${encodeURIComponent(id)}`),
  context: (id: string, before = 25, after = 25) => http.get<LogContextResponse>(`/logs/${encodeURIComponent(id)}/context`, { before, after }),
  pipelines: () => http.get<LogPipeline[]>('/logs/pipelines'),
  pipeline: (id: string) => http.get<LogPipeline>(`/logs/pipelines/${encodeURIComponent(id)}`),
  createPipeline: (input: LogPipelineInput) => http.post<LogPipeline>('/logs/pipelines', input),
  updatePipeline: (id: string, input: Partial<LogPipelineInput>) => http.patch<LogPipeline>(`/logs/pipelines/${encodeURIComponent(id)}`, input),
  deletePipeline: (id: string) => http.del<void>(`/logs/pipelines/${encodeURIComponent(id)}`),
  reorderPipelines: (ids: string[]) => http.post<LogPipeline[]>('/logs/pipelines/reorder', { ids }),
  previewPipeline: (body: LogPipelinePreviewRequest) => http.post<LogPipelinePreviewResponse>('/logs/pipelines/preview', body),
  views: () => http.get<LogSavedView[]>('/logs/views'),
  createView: (input: LogSavedViewInput) => http.post<LogSavedView>('/logs/views', input),
  updateView: (id: string, input: Partial<LogSavedViewInput>) => http.patch<LogSavedView>(`/logs/views/${encodeURIComponent(id)}`, input),
  deleteView: (id: string) => http.del<void>(`/logs/views/${encodeURIComponent(id)}`),
};

/** Rows per search page in the explorer list. */
export const LOG_PAGE_SIZE = 100;

interface RangeQuery {
  query: string;
  from: number;
  to: number;
}

export function useLogSearch(req: RangeQuery & { sort?: 'asc' | 'desc' }, enabled = true) {
  return useInfiniteQuery({
    queryKey: ['logs', 'search', req.query, req.from, req.to, req.sort ?? 'desc'],
    queryFn: ({ pageParam }) => logsApi.search({ query: req.query, from: req.from, to: req.to, sort: req.sort, limit: LOG_PAGE_SIZE, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
    enabled,
  });
}

export const useLogHistogram = (req: RangeQuery & { step?: number }, enabled = true) =>
  useQuery({
    queryKey: ['logs', 'histogram', req.query, req.from, req.to, req.step ?? null],
    queryFn: () => logsApi.histogram(req),
    placeholderData: keepPreviousData,
    enabled,
  });

export const useLogFacets = (req: RangeQuery & { facets: string[]; limit?: number }, enabled = true) =>
  useQuery({
    queryKey: ['logs', 'facets', req.query, req.from, req.to, req.facets, req.limit ?? null],
    queryFn: () => logsApi.facets(req),
    placeholderData: keepPreviousData,
    enabled,
  });

/** Discovered fields; keyed on a coarse time window so it is not refetched on every range tick. */
export const useLogFields = (from: number, to: number, enabled = true) => {
  const coarse = 5 * 60_000;
  const f = Math.floor(from / coarse) * coarse;
  const t = Math.ceil(to / coarse) * coarse;
  return useQuery({
    queryKey: ['logs', 'fields', f, t],
    queryFn: () => logsApi.fields({ from: f, to: t }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    enabled,
  });
};

export const useLogPatterns = (req: RangeQuery & { limit?: number }) =>
  useQuery({
    queryKey: ['logs', 'patterns', req.query, req.from, req.to, req.limit ?? null],
    queryFn: () => logsApi.patterns(req),
    placeholderData: keepPreviousData,
  });

export const useLogAggregate = (req: LogAggregateRequest, enabled = true) =>
  useQuery({
    queryKey: ['logs', 'aggregate', req],
    queryFn: () => logsApi.aggregate(req),
    placeholderData: keepPreviousData,
    enabled,
  });

export const useLogEntry = (id: string | null, initial?: LogEntry) =>
  useQuery({
    queryKey: ['logs', 'entry', id],
    queryFn: () => logsApi.log(id!),
    enabled: Boolean(id) && !initial,
    initialData: initial,
    staleTime: Infinity,
  });

export const useLogContext = (id: string | null) =>
  useQuery({ queryKey: ['logs', 'context', id], queryFn: () => logsApi.context(id!), enabled: Boolean(id) });

export const usePipelines = () => useQuery({ queryKey: ['logs', 'pipelines'], queryFn: logsApi.pipelines, refetchInterval: 15_000 });
export const usePipeline = (id: string | undefined) =>
  useQuery({ queryKey: ['logs', 'pipelines', id], queryFn: () => logsApi.pipeline(id!), enabled: Boolean(id) });

export const useSavedViews = () => useQuery({ queryKey: ['logs', 'views'], queryFn: logsApi.views });
