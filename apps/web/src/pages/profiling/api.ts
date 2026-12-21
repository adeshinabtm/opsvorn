import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { IntakeSetup } from '@shared/intake';
import type {
  DiffResponse,
  EndpointsResponse,
  FlameGraphResponse,
  FocusMode,
  ProfileListResponse,
  ProfileSelector,
  ProfileServicesResponse,
  SpanHotspotsResponse,
  TimelineGroupBy,
  TimelineResponse,
  TopFunctionSort,
  TopFunctionsResponse,
} from '@shared/profiling';
import { http, type Query } from '../../lib/api';

const MINUTE = 60_000;
const DAY = 86_400_000;
const ms = (v: number) => Math.round(v);
const live = { placeholderData: keepPreviousData } as const;

/** Selector as query parameters (tags flattened to "k:v,k2:v2"). */
export function selectorQuery(sel: ProfileSelector): Query {
  const { tags, ...rest } = sel;
  return {
    ...rest,
    from: ms(sel.from),
    to: ms(sel.to),
    tags: tags && Object.keys(tags).length ? Object.entries(tags).map(([k, v]) => `${k}:${v}`).join(',') : undefined,
  };
}

const selectorKey = (sel: ProfileSelector) => [
  sel.service,
  sel.type,
  ms(sel.from),
  ms(sel.to),
  sel.env ?? '',
  sel.version ?? '',
  sel.host ?? '',
  sel.endpoint ?? '',
  sel.uploadId ?? '',
  JSON.stringify(sel.tags ?? {}),
];

export interface ListQuery {
  from: number;
  to: number;
  service?: string;
  type?: string;
  env?: string;
  version?: string;
  host?: string;
  limit?: number;
}

export const profilesApi = {
  services: (q: { from: number; to: number }) => http.get<ProfileServicesResponse>('/profiles/services', q),
  flamegraph: (sel: ProfileSelector, opts: { focus?: string; focusMode?: FocusMode; maxNodes?: number } = {}) =>
    http.get<FlameGraphResponse>('/profiles/flamegraph', { ...selectorQuery(sel), ...opts }),
  top: (sel: ProfileSelector, opts: { sort?: TopFunctionSort; limit?: number; search?: string } = {}) =>
    http.get<TopFunctionsResponse>('/profiles/top', { ...selectorQuery(sel), ...opts }),
  diff: (a: ProfileSelector, b: ProfileSelector, maxNodes?: number) => http.post<DiffResponse>('/profiles/diff', { a, b, maxNodes }),
  timeline: (sel: ProfileSelector, opts: { groupBy?: TimelineGroupBy; step?: number } = {}) =>
    http.get<TimelineResponse>('/profiles/timeline', { ...selectorQuery(sel), ...opts }),
  endpoints: (sel: ProfileSelector, limit = 50) => http.get<EndpointsResponse>('/profiles/endpoints', { ...selectorQuery(sel), limit }),
  list: (q: ListQuery & { cursor?: string | null }) => http.get<ProfileListResponse>('/profiles/list', { ...q, from: ms(q.from), to: ms(q.to) }),
  span: (spanId: string, q: { traceId?: string; type?: string | null; maxNodes?: number }) =>
    http.get<SpanHotspotsResponse>(`/profiles/span/${encodeURIComponent(spanId)}`, q),
  setup: () => http.get<IntakeSetup>('/telemetry/setup'),
};

/** Same-origin URLs of the pprof downloads (plain links: the session cookie authenticates them). */
export const downloadUrls = {
  upload: (uploadId: string) => `/api/v1/profiles/uploads/${encodeURIComponent(uploadId)}/pprof`,
  merged: (sel: ProfileSelector) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(selectorQuery(sel))) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    return `/api/v1/profiles/download?${qs.toString()}`;
  },
};

/**
 * Services that sent profiles. The window always covers at least the last 24 hours so pickers do
 * not empty out on short ranges; it is rounded to the minute to share the cache across pages.
 */
export function useProfiledServices(range: { from: number; to: number }) {
  const to = Math.ceil(range.to / MINUTE) * MINUTE;
  const from = Math.floor(Math.min(range.from, to - DAY) / MINUTE) * MINUTE;
  return useQuery({ queryKey: ['profiles', 'services', from, to], queryFn: () => profilesApi.services({ from, to }), staleTime: 30_000, ...live });
}

export const useFlameGraph = (sel: ProfileSelector | null, opts: { focus?: string; focusMode?: FocusMode; maxNodes?: number } = {}) =>
  useQuery({
    queryKey: ['profiles', 'flame', ...(sel ? selectorKey(sel) : []), opts.focus ?? '', opts.focusMode ?? '', opts.maxNodes ?? 0],
    queryFn: () => profilesApi.flamegraph(sel!, opts),
    enabled: sel !== null,
    ...live,
  });

export const useTopFunctions = (sel: ProfileSelector | null, opts: { sort?: TopFunctionSort; limit?: number; search?: string }) =>
  useQuery({
    queryKey: ['profiles', 'top', ...(sel ? selectorKey(sel) : []), opts.sort ?? 'self', opts.limit ?? 0, opts.search ?? ''],
    queryFn: () => profilesApi.top(sel!, opts),
    enabled: sel !== null,
    ...live,
  });

export const useProfileDiff = (a: ProfileSelector | null, b: ProfileSelector | null, maxNodes?: number) =>
  useQuery({
    queryKey: ['profiles', 'diff', ...(a ? selectorKey(a) : []), '|', ...(b ? selectorKey(b) : []), maxNodes ?? 0],
    queryFn: () => profilesApi.diff(a!, b!, maxNodes),
    enabled: a !== null && b !== null,
    ...live,
  });

export const useTimeline = (sel: ProfileSelector | null, groupBy: TimelineGroupBy) =>
  useQuery({
    queryKey: ['profiles', 'timeline', ...(sel ? selectorKey(sel) : []), groupBy],
    queryFn: () => profilesApi.timeline(sel!, { groupBy }),
    enabled: sel !== null,
    ...live,
  });

export const useEndpoints = (sel: ProfileSelector | null) =>
  useQuery({
    queryKey: ['profiles', 'endpoints', ...(sel ? selectorKey({ ...sel, endpoint: undefined }) : [])],
    queryFn: () => profilesApi.endpoints({ ...sel!, endpoint: undefined }),
    enabled: sel !== null,
    ...live,
  });

export function useProfileList(q: ListQuery) {
  return useInfiniteQuery({
    queryKey: ['profiles', 'list', ms(q.from), ms(q.to), q.service ?? '', q.type ?? '', q.env ?? '', q.version ?? '', q.host ?? '', q.limit ?? 0],
    queryFn: ({ pageParam }) => profilesApi.list({ ...q, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    ...live,
  });
}

export const useSpanHotspots = (spanId: string, traceId: string, type: string | null) =>
  useQuery({
    queryKey: ['profiles', 'span', spanId, traceId, type ?? ''],
    queryFn: () => profilesApi.span(spanId, { traceId, type, maxNodes: 2000 }),
    staleTime: 30_000,
    ...live,
  });

export const useIntakeSetup = (enabled = true) =>
  useQuery({ queryKey: ['telemetry-setup'], queryFn: profilesApi.setup, staleTime: 5 * 60_000, enabled });
