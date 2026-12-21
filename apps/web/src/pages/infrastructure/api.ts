// API client and TanStack Query hooks for the infrastructure area (/api/v1/infrastructure/...).
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  HostDetailResponse,
  HostFill,
  HostListResponse,
  HostMapResponse,
  HostSort,
  HostStatus,
  HostSummaryResponse,
  HostTagsResponse,
} from '@shared/infrastructure';
import { ApiError, http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

/** Lists, the map and the host page refresh this often. */
export const REFRESH_MS = 30_000;
export const PAGE_SIZE = 100;

export interface HostListParams {
  q: string;
  status: HostStatus[];
  sort: HostSort;
  order: 'asc' | 'desc';
  offset: number;
}

export interface HostMapParams {
  q: string;
  status: HostStatus[];
  fill: HostFill;
  group: string[];
}

const hostPath = (name: string) => `/infrastructure/hosts/${encodeURIComponent(name)}`;

export const infraApi = {
  hosts: (p: HostListParams) =>
    http.get<HostListResponse>('/infrastructure/hosts', { q: p.q, status: p.status.join(','), sort: p.sort, order: p.order, limit: PAGE_SIZE, offset: p.offset }),
  host: (name: string) => http.get<HostDetailResponse>(hostPath(name)),
  map: (p: HostMapParams) => http.get<HostMapResponse>('/infrastructure/map', { q: p.q, status: p.status.join(','), fill: p.fill, group: p.group.join(',') }),
  summary: () => http.get<HostSummaryResponse>('/infrastructure/summary'),
  tags: () => http.get<HostTagsResponse>('/infrastructure/tags'),
  mute: (name: string, body: { minutes: number | null; reason?: string }) => http.post<HostDetailResponse>(`${hostPath(name)}/mute`, body),
  unmute: (name: string) => http.post<HostDetailResponse>(`${hostPath(name)}/unmute`),
  remove: (name: string) => http.del(hostPath(name)),
};

export function useHostList(params: HostListParams, enabled = true) {
  return useQuery({
    queryKey: ['infrastructure', 'hosts', params],
    queryFn: () => infraApi.hosts(params),
    placeholderData: keepPreviousData,
    refetchInterval: REFRESH_MS,
    retry: false,
    enabled,
  });
}

export function useHostMap(params: HostMapParams, enabled = true) {
  return useQuery({
    queryKey: ['infrastructure', 'map', params],
    queryFn: () => infraApi.map(params),
    placeholderData: keepPreviousData,
    refetchInterval: REFRESH_MS,
    retry: false,
    enabled,
  });
}

export function useHost(name: string | undefined) {
  return useQuery({
    queryKey: ['infrastructure', 'host', name],
    queryFn: () => infraApi.host(name!),
    enabled: Boolean(name),
    refetchInterval: REFRESH_MS,
    retry: (count, err) => count < 2 && !(err instanceof ApiError && err.status === 404),
  });
}

export function useHostSummary() {
  return useQuery({ queryKey: ['infrastructure', 'summary'], queryFn: infraApi.summary, refetchInterval: 60_000 });
}

export function useHostTags() {
  return useQuery({ queryKey: ['infrastructure', 'tags'], queryFn: infraApi.tags, staleTime: 60_000, refetchInterval: 120_000 });
}

export function useMuteHost(name: string, onDone?: () => void) {
  return useAction((body: { minutes: number | null; reason?: string }) => infraApi.mute(name, body), {
    invalidate: ['infrastructure'],
    success: 'Host muted',
    onSuccess: onDone,
  });
}

export function useUnmuteHost(name: string) {
  return useAction(() => infraApi.unmute(name), { invalidate: ['infrastructure'], success: 'Host unmuted' });
}

export function useDeleteHost(onDone?: () => void) {
  const qc = useQueryClient();
  return useAction((name: string) => infraApi.remove(name), {
    invalidate: [
      ['infrastructure', 'hosts'],
      ['infrastructure', 'map'],
      ['infrastructure', 'summary'],
      ['infrastructure', 'tags'],
    ],
    success: (_d, name) => `${name} removed from the inventory`,
    onSuccess: (_d, name) => {
      // The removed host's page stays mounted until the navigation commits, so mark its query stale
      // without refetching it (that would 404); coming back to the page then shows "Host not found".
      void qc.invalidateQueries({ queryKey: ['infrastructure', 'host', name], refetchType: 'none' });
      onDone?.();
    },
  });
}
