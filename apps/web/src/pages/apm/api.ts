import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApmErrorIssue,
  ApmHostRow,
  ApmResourceDetail,
  ApmServiceDetail,
  ApmServicesResponse,
  ErrorIssueDetail,
  ErrorIssuesResponse,
  ErrorIssueStatus,
  ServiceMapResponse,
  SpanAggregateRequest,
  SpanAggregateResponse,
  SpanFacetsResponse,
  SpanSearchRequest,
  SpanSearchResponse,
  TraceResponse,
} from '@shared/apm';
import { errorMessage, http } from '../../lib/api';
import { toast } from '../../lib/toast';

export interface ApmEnv {
  env: string;
  services: number;
  lastSeen: number;
}

/** A log line as returned by the logs search API (owned by the logs area). */
export interface LogEntry {
  id: string;
  timestamp: string;
  status: string;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown>;
  tags: string[];
  traceId: string | null;
  spanId: string | null;
}

type Range = { from: number; to: number };

const enc = encodeURIComponent;

export const apmApi = {
  envs: () => http.get<{ envs: ApmEnv[] }>('/apm/envs'),
  services: (q: Range & { env?: string | null; apdexT?: number }) => http.get<ApmServicesResponse>('/apm/services', q),
  service: (service: string, q: Range & { env?: string | null; version?: string | null }) => http.get<ApmServiceDetail>(`/apm/services/${enc(service)}`, q),
  hosts: (service: string, q: Range & { env?: string | null }) => http.get<{ hosts: ApmHostRow[] }>(`/apm/services/${enc(service)}/hosts`, q),
  resource: (service: string, q: Range & { resource: string; env?: string | null }) =>
    http.get<ApmResourceDetail>(`/apm/services/${enc(service)}/resources`, q),
  search: (body: SpanSearchRequest) => http.post<SpanSearchResponse>('/apm/spans/search', body),
  facets: (body: { query?: string; from: number; to: number; entryOnly?: boolean; size?: number }) => http.post<SpanFacetsResponse>('/apm/spans/facets', body),
  aggregate: (body: SpanAggregateRequest) => http.post<SpanAggregateResponse>('/apm/spans/aggregate', body),
  trace: (traceId: string) => http.get<TraceResponse>(`/apm/traces/${enc(traceId)}`),
  serviceMap: (q: Range & { env?: string | null }) => http.get<ServiceMapResponse>('/apm/service-map', q),
  errors: (q: Range & { status?: ErrorIssueStatus | 'all'; service?: string | null; env?: string | null; q?: string; sort?: string; limit?: number }) =>
    http.get<ErrorIssuesResponse>('/apm/errors', q),
  error: (id: string, q: Range) => http.get<ErrorIssueDetail>(`/apm/errors/${enc(id)}`, q),
  updateError: (id: string, body: { status?: ErrorIssueStatus; assigneeId?: string | null }) => http.patch<ApmErrorIssue>(`/apm/errors/${enc(id)}`, body),
  traceLogs: (traceId: string, q: Range) =>
    http.post<{ logs: LogEntry[]; nextCursor: string | null }>('/logs/search', { query: `trace_id:${traceId}`, from: Math.floor(q.from), to: Math.ceil(q.to), limit: 200 }),
};

const ms = (v: number) => Math.round(v);
const live = { placeholderData: keepPreviousData } as const;

export const useApmEnvs = () => useQuery({ queryKey: ['apm', 'envs'], queryFn: apmApi.envs, staleTime: 60_000, select: (d) => d.envs });

export const useApmServices = (q: Range & { env?: string | null }) =>
  useQuery({ queryKey: ['apm', 'services', ms(q.from), ms(q.to), q.env ?? ''], queryFn: () => apmApi.services(q), ...live });

export const useApmService = (service: string, q: Range & { env?: string | null; version?: string | null }) =>
  useQuery({ queryKey: ['apm', 'service', service, ms(q.from), ms(q.to), q.env ?? '', q.version ?? ''], queryFn: () => apmApi.service(service, q), ...live });

export const useApmHosts = (service: string, q: Range & { env?: string | null }, enabled = true) =>
  useQuery({ queryKey: ['apm', 'hosts', service, ms(q.from), ms(q.to), q.env ?? ''], queryFn: () => apmApi.hosts(service, q), enabled, ...live });

export const useApmResource = (service: string, q: Range & { resource: string; env?: string | null }) =>
  useQuery({ queryKey: ['apm', 'resource', service, q.resource, ms(q.from), ms(q.to), q.env ?? ''], queryFn: () => apmApi.resource(service, q), ...live });

/** Span search with keyset pagination ("Load more"). */
export function useSpanSearch(body: Omit<SpanSearchRequest, 'cursor'>, enabled = true) {
  return useInfiniteQuery({
    queryKey: ['apm', 'spans', body.query ?? '', ms(body.from), ms(body.to), body.sort ?? 'time', Boolean(body.entryOnly), body.limit ?? 50],
    queryFn: ({ pageParam }) => apmApi.search({ ...body, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    ...live,
  });
}

export const useSpanFacets = (body: { query?: string; from: number; to: number; entryOnly?: boolean }) =>
  useQuery({
    queryKey: ['apm', 'facets', body.query ?? '', ms(body.from), ms(body.to), Boolean(body.entryOnly)],
    queryFn: () => apmApi.facets({ ...body, size: 12 }),
    ...live,
  });

export const useSpanAggregate = (body: SpanAggregateRequest, enabled = true) =>
  useQuery({
    queryKey: ['apm', 'aggregate', JSON.stringify({ ...body, from: ms(body.from), to: ms(body.to) })],
    queryFn: () => apmApi.aggregate(body),
    enabled,
    ...live,
  });

export const useTrace = (traceId: string) => useQuery({ queryKey: ['apm', 'trace', traceId], queryFn: () => apmApi.trace(traceId), staleTime: 30_000, retry: 1 });

export const useServiceMap = (q: Range & { env?: string | null }) =>
  useQuery({ queryKey: ['apm', 'map', ms(q.from), ms(q.to), q.env ?? ''], queryFn: () => apmApi.serviceMap(q), ...live });

export const useErrorIssues = (q: Parameters<typeof apmApi.errors>[0]) =>
  useQuery({
    queryKey: ['apm', 'errors', ms(q.from), ms(q.to), q.status ?? 'open', q.service ?? '', q.env ?? '', q.q ?? '', q.sort ?? '', q.limit ?? 0],
    queryFn: () => apmApi.errors(q),
    ...live,
  });

export const useErrorIssue = (id: string, q: Range) =>
  useQuery({ queryKey: ['apm', 'error', id, ms(q.from), ms(q.to)], queryFn: () => apmApi.error(id, q), ...live });

export function useUpdateIssue(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { status?: ErrorIssueStatus; assigneeId?: string | null }) => apmApi.updateError(id, body),
    onSuccess: (_issue, body) => {
      void qc.invalidateQueries({ queryKey: ['apm', 'error', id] });
      void qc.invalidateQueries({ queryKey: ['apm', 'errors'] });
      if (body.status) toast.success(body.status === 'open' ? 'Issue reopened' : body.status === 'resolved' ? 'Issue resolved' : 'Issue ignored');
      else toast.success(body.assigneeId ? 'Issue assigned' : 'Issue unassigned');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
}

export const useTraceLogs = (traceId: string, range: Range | null) =>
  useQuery({
    queryKey: ['apm', 'trace-logs', traceId],
    queryFn: () => apmApi.traceLogs(traceId, range!),
    enabled: Boolean(range),
    retry: false,
    staleTime: 30_000,
  });
