// API client and TanStack Query hooks for generated metrics (/api/v1/generated-metrics/...).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  GenMetricDetail,
  GenMetricFieldsResult,
  GenMetricInput,
  GenMetricListItem,
  GenMetricPreviewResult,
  GenMetricRumEvent,
  GenMetricSource,
} from '@shared/genmetrics';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export type GenMetricShape = Pick<GenMetricInput, 'source' | 'query' | 'measure' | 'groupBy' | 'cardinalityLimit'>;
export type GenMetricPatch = Partial<Omit<GenMetricInput, 'name' | 'source'>>;

const base = '/generated-metrics';

export const genMetricsApi = {
  list: () => http.get<GenMetricListItem[]>(base),
  detail: (id: string) => http.get<GenMetricDetail>(`${base}/${id}`),
  fields: (source: GenMetricSource, rumEvent?: GenMetricRumEvent | null) =>
    http.get<GenMetricFieldsResult>(`${base}/fields`, { source, ...(rumEvent ? { rumEvent } : {}) }),
  preview: (shape: GenMetricShape & { from?: number; to?: number }) => http.post<GenMetricPreviewResult>(`${base}/preview`, shape),
  create: (input: GenMetricInput & { backfill?: { hours: number } | null }) => http.post<GenMetricListItem>(base, input),
  update: (id: string, patch: GenMetricPatch) => http.patch<GenMetricListItem & { shapeChanged: boolean }>(`${base}/${id}`, patch),
  remove: (id: string) => http.del(`${base}/${id}`),
  backfill: (id: string, hours: number) => http.post<GenMetricListItem>(`${base}/${id}/backfill`, { hours }),
  cancelBackfill: (id: string) => http.post<GenMetricListItem>(`${base}/${id}/backfill/cancel`),
};

export const genMetricKeys = {
  all: ['generated-metrics'] as const,
  list: ['generated-metrics', 'list'] as const,
  detail: (id: string) => ['generated-metrics', 'detail', id] as const,
};

const busy = (m: GenMetricListItem) => m.backfill.state === 'pending' || m.backfill.state === 'running';

export function useGenMetrics() {
  return useQuery({
    queryKey: genMetricKeys.list,
    queryFn: genMetricsApi.list,
    refetchInterval: (q) => (q.state.data?.some(busy) ? 5_000 : 30_000),
  });
}

export function useGenMetric(id: string | undefined) {
  return useQuery({
    queryKey: genMetricKeys.detail(id ?? ''),
    queryFn: () => genMetricsApi.detail(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data && busy(q.state.data.metric) ? 3_000 : 30_000),
  });
}

export function useGenMetricFields(source: GenMetricSource, rumEvent: GenMetricRumEvent | null) {
  return useQuery({
    queryKey: ['generated-metrics', 'fields', source, source === 'rum' ? rumEvent : null],
    queryFn: () => genMetricsApi.fields(source, source === 'rum' ? rumEvent : null),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Runs the preview over the last `windowMs` while `req` is set (null keeps it idle). */
export function useGenMetricPreview(req: (GenMetricShape & { windowMs: number }) | null) {
  return useQuery({
    queryKey: ['generated-metrics', 'preview', req],
    queryFn: () => {
      const { windowMs, ...shape } = req!;
      const to = Date.now();
      return genMetricsApi.preview({ ...shape, from: to - windowMs, to });
    },
    enabled: req !== null,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 30_000,
  });
}

const byName = (rows: GenMetricListItem[]) => new Map(rows.map((r) => [r.name, { id: r.id, source: r.source }] as const));

/** Generated metric names with their id and source, for badges in the metrics catalog. */
export function useGeneratedMetricSources(enabled = true) {
  return useQuery({ queryKey: genMetricKeys.list, queryFn: genMetricsApi.list, enabled, staleTime: 60_000, select: byName });
}

export function useBackfillAction(id: string) {
  return useAction((hours: number) => genMetricsApi.backfill(id, hours), { invalidate: [genMetricKeys.all], success: 'Backfill queued' });
}

export function useCancelBackfillAction(id: string) {
  return useAction(() => genMetricsApi.cancelBackfill(id), { invalidate: [genMetricKeys.all], success: 'Backfill cancelled' });
}
