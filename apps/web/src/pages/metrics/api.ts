// API client and TanStack Query hooks for the metrics area (/api/v1/metrics/...).
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  MetricCatalogPage,
  MetricDetail,
  MetricMetadataPatch,
  MetricNameSuggestion,
  MetricQueryRequest,
  MetricQueryResult,
  MetricTagKey,
  MetricTagValue,
  MetricVolume,
} from '@shared/metrics';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export type {
  MetricCatalogEntry,
  MetricDetail,
  MetricKind,
  MetricQueryRequest,
  MetricQueryResult,
  MetricSeries,
  MetricTagKey,
  MetricTagValue,
  MetricVolume,
} from '@shared/metrics';

const path = (name: string) => `/metrics/${encodeURIComponent(name)}`;

export const metricsApi = {
  query: (req: MetricQueryRequest) => http.post<MetricQueryResult>('/metrics/query', req),
  names: (q: string, limit = 20) => http.get<MetricNameSuggestion[]>('/metrics/names', { q, limit }),
  suggestions: (limit: number) => http.get<MetricNameSuggestion[]>('/metrics/names', { suggest: 1, limit }),
  kind: (exact: string) => http.get<MetricNameSuggestion[]>('/metrics/names', { exact }).then((rows) => rows[0]?.type ?? null),
  catalog: (p: { q?: string; tag?: string; limit?: number; cursor?: string | null }) => http.get<MetricCatalogPage>('/metrics/catalog', p),
  tagKeys: (metric: string | undefined, q = '') => http.get<{ metric: string | null; keys: MetricTagKey[] }>('/metrics/tags', { metric, q, limit: 200 }),
  tagValues: (metric: string | undefined, key: string, q = '') =>
    http.get<{ metric: string | null; key: string; values: MetricTagValue[] }>('/metrics/tags', { metric, key, q, limit: 100 }),
  detail: (name: string) => http.get<MetricDetail>(path(name)),
  volume: (limit = 50) => http.get<MetricVolume>('/metrics/volume', { limit }),
  updateMetadata: (name: string, patch: MetricMetadataPatch) => http.patch<MetricDetail>(`${path(name)}/metadata`, patch),
};

/** Evaluates a query request; pass null to stay idle (e.g. while the editor holds no valid query). */
export function useMetricQuery(req: MetricQueryRequest | null) {
  return useQuery({
    queryKey: ['metrics', 'query', req],
    queryFn: () => metricsApi.query(req!),
    enabled: req !== null,
    placeholderData: keepPreviousData,
    staleTime: 5_000,
  });
}

export function useMetricNames(q: string, enabled = true) {
  return useQuery({
    queryKey: ['metrics', 'names', q],
    queryFn: () => metricsApi.names(q, 30),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/** A varied handful of the metrics reporting now, to start exploring from. */
export function useMetricSuggestions() {
  return useQuery({ queryKey: ['metrics', 'suggestions'], queryFn: () => metricsApi.suggestions(18), staleTime: 30_000 });
}

export function useMetricKind(name: string | null) {
  return useQuery({
    queryKey: ['metrics', 'kind', name],
    queryFn: () => metricsApi.kind(name!),
    enabled: Boolean(name),
    staleTime: 30_000,
  });
}

export function useMetricTagKeys(metric: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['metrics', 'tag-keys', metric ?? null],
    queryFn: () => metricsApi.tagKeys(metric),
    enabled: enabled && Boolean(metric),
    staleTime: 30_000,
  });
}

export function useMetricTagValues(metric: string | undefined, key: string | null, q: string) {
  return useQuery({
    queryKey: ['metrics', 'tag-values', metric ?? null, key, q],
    queryFn: () => metricsApi.tagValues(metric, key!, q),
    enabled: Boolean(metric && key),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

export function useMetricCatalog(q: string, tag: string) {
  return useInfiniteQuery({
    queryKey: ['metrics', 'catalog', q, tag],
    queryFn: ({ pageParam }) => metricsApi.catalog({ q, tag, limit: 50, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  });
}

export function useMetricDetail(name: string | null | undefined) {
  return useQuery({
    queryKey: ['metrics', 'detail', name ?? null],
    queryFn: () => metricsApi.detail(name!),
    enabled: Boolean(name),
    staleTime: 30_000,
  });
}

export function useMetricVolume() {
  return useQuery({ queryKey: ['metrics', 'volume'], queryFn: () => metricsApi.volume(100), refetchInterval: 60_000 });
}

export function useUpdateMetricMetadata(name: string) {
  return useAction((patch: MetricMetadataPatch) => metricsApi.updateMetadata(name, patch), {
    invalidate: ['metrics'],
    success: 'Metric metadata saved',
  });
}
