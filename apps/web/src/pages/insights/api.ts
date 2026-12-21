import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AnalyzeRequest,
  AnalyzeResponse,
  DeploymentComparison,
  DeploymentsResponse,
  Insight,
  InsightAction,
  InsightDetail,
  InsightFeed,
  InsightKind,
  InsightMute,
  InsightRule,
  InsightRuleInput,
  InsightRunStats,
  InsightSeries,
  InsightSettings,
  InsightSeverity,
  InsightStatus,
  InsightSummary,
  OwnershipSummary,
  ServiceDefinition,
  ServiceDefinitionImportResult,
  ServiceDefinitionInput,
  ServiceOwnership,
} from '@shared/insights';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export interface FeedQuery {
  from: number;
  to: number;
  status?: InsightStatus[];
  severity?: InsightSeverity[];
  kind?: InsightKind[];
  service?: string | null;
  env?: string | null;
  q?: string | null;
  muted?: boolean;
  limit?: number;
}

export interface PageResult {
  alertId: number;
  created: boolean;
  serviceId: string;
  serviceName: string;
}

export interface MuteInput {
  service: string;
  env?: string | null;
  kinds?: InsightKind[];
  reason?: string;
  until?: number | null;
  insightId?: string;
}

const csv = (v: readonly string[] | undefined) => (v?.length ? v.join(',') : undefined);
const enc = encodeURIComponent;

export const insightsApi = {
  feed: (q: FeedQuery) =>
    http.get<InsightFeed>('/insights', {
      from: q.from,
      to: q.to,
      status: csv(q.status),
      severity: csv(q.severity),
      kind: csv(q.kind),
      service: q.service,
      env: q.env,
      q: q.q,
      muted: q.muted ? 1 : undefined,
      limit: q.limit,
    }),
  summary: () => http.get<InsightSummary>('/insights/summary'),
  run: () => http.post<InsightRunStats>('/insights/run'),
  analyze: (body: AnalyzeRequest) => http.post<AnalyzeResponse>('/insights/analyze', body),
  detail: (id: string) => http.get<InsightDetail>(`/insights/${enc(id)}`),
  series: (id: string) => http.get<InsightSeries>(`/insights/${enc(id)}/series`),
  action: (id: string, action: InsightAction) => http.post<Insight>(`/insights/${enc(id)}/${action}`),
  feedback: (id: string, value: Insight['feedback']) => http.post<Insight>(`/insights/${enc(id)}/feedback`, { value }),
  page: (id: string, body: { oncallServiceId?: string | null; message?: string | null }) => http.post<PageResult>(`/insights/${enc(id)}/page`, body),

  settings: () => http.get<InsightSettings>('/insights/settings'),
  saveSettings: (s: Partial<InsightSettings>) => http.put<InsightSettings>('/insights/settings', s),
  rules: () => http.get<{ rules: InsightRule[] }>('/insights/rules'),
  createRule: (r: InsightRuleInput) => http.post<InsightRule>('/insights/rules', r),
  defaultRule: () => http.post<InsightRule>('/insights/rules/default'),
  updateRule: (id: string, r: Partial<InsightRuleInput>) => http.put<InsightRule>(`/insights/rules/${enc(id)}`, r),
  deleteRule: (id: string) => http.del<void>(`/insights/rules/${enc(id)}`),
  mutes: (all = false) => http.get<{ mutes: InsightMute[] }>('/insights/mutes', { all: all ? 1 : undefined }),
  createMute: (m: MuteInput) => http.post<InsightMute>('/insights/mutes', m),
  deleteMute: (id: string) => http.del<void>(`/insights/mutes/${enc(id)}`),

  deployments: (q: { service: string; env?: string | null; from?: number; to?: number }) => http.get<DeploymentsResponse>('/insights/deployments', q),
  compare: (q: { service: string; env?: string | null; a: string; b: string }) => http.get<DeploymentComparison>('/insights/deployments/compare', q),

  definitions: () => http.get<{ definitions: ServiceDefinition[] }>('/service-definitions'),
  saveDefinition: (service: string, d: ServiceDefinitionInput) => http.put<ServiceDefinition>(`/service-definitions/${enc(service)}`, d),
  deleteDefinition: (service: string) => http.del<void>(`/service-definitions/${enc(service)}`),
  importDefinitions: (body: unknown) => http.post<ServiceDefinitionImportResult>('/service-definitions/import', body),
  ownership: (oncallServiceId?: string | null) => http.get<{ services: OwnershipSummary[] }>('/service-ownership', { oncallServiceId }),
  serviceOwnership: (service: string) => http.get<ServiceOwnership>(`/service-ownership/${enc(service)}`),
  pageOwner: (service: string, body: { summary?: string; details?: string; severity?: InsightSeverity }) =>
    http.post<PageResult>(`/service-ownership/${enc(service)}/page`, body),
};

// ------------------------------------------------------------------ queries

export const useInsightFeed = (q: FeedQuery, opts: { enabled?: boolean } = {}) =>
  useQuery({ queryKey: ['insights', 'feed', q], queryFn: () => insightsApi.feed(q), placeholderData: keepPreviousData, refetchInterval: 60_000, ...opts });

export const useInsightSummary = () => useQuery({ queryKey: ['insights', 'summary'], queryFn: insightsApi.summary, refetchInterval: 60_000 });

export const useInsight = (id: string | undefined) =>
  useQuery({ queryKey: ['insights', 'one', id], queryFn: () => insightsApi.detail(id!), enabled: Boolean(id), refetchInterval: 60_000 });

export const useInsightSeries = (id: string | undefined) =>
  useQuery({ queryKey: ['insights', 'series', id], queryFn: () => insightsApi.series(id!), enabled: Boolean(id), refetchInterval: 60_000 });

export const useInsightSettings = () => useQuery({ queryKey: ['insights', 'settings'], queryFn: insightsApi.settings });
export const useInsightRules = () => useQuery({ queryKey: ['insights', 'rules'], queryFn: async () => (await insightsApi.rules()).rules });
export const useInsightMutes = (all = false) => useQuery({ queryKey: ['insights', 'mutes', all], queryFn: async () => (await insightsApi.mutes(all)).mutes });

export const useDeployments = (q: { service: string; env?: string | null; from: number; to: number }, enabled = true) =>
  useQuery({ queryKey: ['insights', 'deployments', q], queryFn: () => insightsApi.deployments(q), placeholderData: keepPreviousData, enabled });

export const useDeploymentCompare = (q: { service: string; env?: string | null; a: string; b: string } | null) =>
  useQuery({ queryKey: ['insights', 'compare', q], queryFn: () => insightsApi.compare(q!), enabled: Boolean(q && q.a && q.b && q.a !== q.b) });

export const useServiceDefinitions = () => useQuery({ queryKey: ['service-definitions'], queryFn: async () => (await insightsApi.definitions()).definitions });

export const useOwnershipSummaries = (oncallServiceId?: string | null) =>
  useQuery({ queryKey: ['service-ownership', 'list', oncallServiceId ?? null], queryFn: async () => (await insightsApi.ownership(oncallServiceId)).services, staleTime: 30_000 });

export const useServiceOwnership = (service: string | undefined) =>
  useQuery({ queryKey: ['service-ownership', 'one', service], queryFn: () => insightsApi.serviceOwnership(service!), enabled: Boolean(service), refetchInterval: 60_000 });

export const useAnalyze = () => useAction((body: AnalyzeRequest) => insightsApi.analyze(body));

// ------------------------------------------------------------------ actions

const INSIGHT_KEYS = ['insights'];

export function useInsightAction(id: string) {
  return useAction((action: InsightAction) => insightsApi.action(id, action), {
    invalidate: INSIGHT_KEYS,
    success: (_, a) => (a === 'resolve' ? 'Insight resolved' : a === 'dismiss' ? 'Insight dismissed' : 'Insight reopened'),
  });
}

export function useInsightFeedback(id: string) {
  return useAction((value: Insight['feedback']) => insightsApi.feedback(id, value), {
    invalidate: INSIGHT_KEYS,
    success: (_, v) => (v ? 'Thanks for the feedback' : undefined),
  });
}

export function usePageInsight(id: string, onDone?: (r: PageResult) => void) {
  return useAction((body: { oncallServiceId?: string | null; message?: string | null }) => insightsApi.page(id, body), {
    invalidate: [...INSIGHT_KEYS, 'alerts', 'overview'],
    success: (r) => (r.created ? `Paged ${r.serviceName}` : `Added to the open alert on ${r.serviceName}`),
    onSuccess: (r) => onDone?.(r),
  });
}

export function usePageOwner(service: string, onDone?: (r: PageResult) => void) {
  return useAction((body: { summary?: string; details?: string; severity?: InsightSeverity }) => insightsApi.pageOwner(service, body), {
    invalidate: ['service-ownership', 'alerts', 'overview'],
    success: (r) => (r.created ? `Paged ${r.serviceName}` : `Added to the open alert on ${r.serviceName}`),
    onSuccess: (r) => onDone?.(r),
  });
}

export function useCreateMute(onDone?: (m: InsightMute) => void) {
  return useAction((m: MuteInput) => insightsApi.createMute(m), {
    invalidate: INSIGHT_KEYS,
    success: (m) => `Muted insights for ${m.service}`,
    onSuccess: (m) => onDone?.(m),
  });
}

export const useDeleteMute = () => useAction((id: string) => insightsApi.deleteMute(id), { invalidate: INSIGHT_KEYS, success: 'Mute removed' });

export const useRunDetection = () =>
  useAction(() => insightsApi.run(), {
    invalidate: INSIGHT_KEYS,
    success: (s) => `Analysis finished in ${s.tookMs} ms · ${s.opened} new, ${s.resolved} resolved`,
  });

export function useSaveDefinition(service: string, onDone?: (d: ServiceDefinition) => void) {
  return useAction((d: ServiceDefinitionInput) => insightsApi.saveDefinition(service, d), {
    invalidate: ['service-ownership', 'service-definitions'],
    success: 'Ownership saved',
    onSuccess: (d) => onDone?.(d),
  });
}
