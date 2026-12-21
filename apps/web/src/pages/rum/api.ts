// Client and TanStack Query hooks for the RUM API (/api/v1/rum).
import type {
  RumApp,
  RumAppInput,
  RumAppsResponse,
  RumBreakdown,
  RumBreakdownRow,
  RumFacets,
  RumIssue,
  RumIssueDetail,
  RumIssueStatus,
  RumPerformance,
  RumResourceRow,
  RumSessionDetail,
  RumSessionList,
  RumViewRow,
} from '@shared/rum';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http, type Query } from '../../lib/api';

/** Time range (epoch ms) and filters sent with every read request. */
export type RumParams = Query & { from: number; to: number };

const enc = encodeURIComponent;

export const rumApi = {
  apps: () => http.get<RumAppsResponse>('/rum/apps'),
  createApp: (input: RumAppInput) => http.post<RumApp>('/rum/apps', input),
  updateApp: (id: string, input: Partial<RumAppInput>) => http.patch<RumApp>(`/rum/apps/${enc(id)}`, input),
  rotateToken: (id: string) => http.post<RumApp>(`/rum/apps/${enc(id)}/rotate-token`),
  deleteApp: (id: string) => http.del(`/rum/apps/${enc(id)}`),
  performance: (q: RumParams) => http.get<RumPerformance>('/rum/performance', q),
  views: (q: RumParams) => http.get<{ views: RumViewRow[] }>('/rum/views', q),
  breakdown: (q: RumParams & { by: RumBreakdown }) => http.get<{ by: RumBreakdown; rows: RumBreakdownRow[] }>('/rum/breakdown', q),
  facets: (q: RumParams) => http.get<RumFacets>('/rum/facets', q),
  issues: (q: RumParams) => http.get<{ issues: RumIssue[] }>('/rum/errors', q),
  issue: (id: string, q: RumParams) => http.get<RumIssueDetail>(`/rum/errors/${enc(id)}`, q),
  setIssueStatus: (id: string, status: RumIssueStatus) => http.patch<{ ok: boolean; status: RumIssueStatus }>(`/rum/errors/${enc(id)}`, { status }),
  sessions: (q: RumParams) => http.get<RumSessionList>('/rum/sessions', q),
  session: (id: string, app?: string) => http.get<RumSessionDetail>(`/rum/sessions/${enc(id)}`, { app }),
  resources: (q: RumParams) => http.get<{ resources: RumResourceRow[] }>('/rum/resources', q),
};

/** Applications. Polls quickly while an app is still waiting for its first event. */
export function useRumApps() {
  return useQuery({
    queryKey: ['rum', 'apps'],
    queryFn: rumApi.apps,
    refetchInterval: (query) => (query.state.data?.apps.some((a) => !a.lastEventAt) ? 5_000 : 30_000),
  });
}

const ranged = { placeholderData: keepPreviousData, refetchOnWindowFocus: false } as const;

export const useRumPerformance = (q: RumParams) => useQuery({ queryKey: ['rum', 'performance', q], queryFn: () => rumApi.performance(q), ...ranged });

export const useRumViews = (q: RumParams) => useQuery({ queryKey: ['rum', 'views', q], queryFn: () => rumApi.views(q), ...ranged });

export const useRumBreakdown = (q: RumParams & { by: RumBreakdown }) =>
  useQuery({ queryKey: ['rum', 'breakdown', q], queryFn: () => rumApi.breakdown(q), ...ranged });

export const useRumFacets = (q: RumParams) => useQuery({ queryKey: ['rum', 'facets', q], queryFn: () => rumApi.facets(q), ...ranged, staleTime: 30_000 });

export const useRumIssues = (q: RumParams) => useQuery({ queryKey: ['rum', 'errors', q], queryFn: () => rumApi.issues(q), ...ranged });

/** One error issue; keeps the previous range's data while refetching, but never another issue's. */
export const useRumIssue = (id: string | undefined, q: RumParams) =>
  useQuery({
    queryKey: ['rum', 'errors', id, q],
    queryFn: () => rumApi.issue(id!, q),
    enabled: Boolean(id),
    refetchOnWindowFocus: false,
    placeholderData: (prev) => (prev?.id === id ? prev : undefined),
  });

export const useRumSessions = (q: RumParams) => useQuery({ queryKey: ['rum', 'sessions', q], queryFn: () => rumApi.sessions(q), ...ranged });

/** A session timeline; refreshed while the session is still active. */
export const useRumSession = (id: string | undefined, app?: string) =>
  useQuery({
    queryKey: ['rum', 'session', id, app],
    queryFn: () => rumApi.session(id!, app),
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data?.session.active ? 15_000 : false),
  });

export const useRumResources = (q: RumParams) => useQuery({ queryKey: ['rum', 'resources', q], queryFn: () => rumApi.resources(q), ...ranged });
