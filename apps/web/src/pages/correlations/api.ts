// Client for /api/v1/correlations. Every query key starts with ['correlations'], so one invalidation refreshes the area.
import { useQuery } from '@tanstack/react-query';
import type {
  CorrelationGroup,
  CorrelationGroupDetail,
  CorrelationOverview,
  CorrelationPaging,
  CorrelationPreview,
  CorrelationRule,
  CorrelationRuleInput,
  CorrelationSuggestion,
} from '@shared/correlation';
import { http } from '../../lib/api';

export type GroupFilter = 'all' | 'open' | 'resolved';
export type SuggestionFilter = 'new' | 'accepted' | 'dismissed';

/** What a rule can be built from: the fields and alerts of the last days. */
export interface CorrelationFields {
  days: number;
  alerts: number;
  fields: Array<{ field: string; alerts: number; values: number; examples: string[] }>;
  signatures: Array<{ signature: string; label: string; serviceId: string | null; serviceName: string; monitorId: string | null; alerts: number }>;
}

export interface SuggestionList {
  days: number;
  learnedAt: string | null;
  items: CorrelationSuggestion[];
}

export const GROUP_PAGE = 50;

const { get, post, put, del } = http;

export const correlationApi = {
  overview: (days: number) => get<CorrelationOverview>('/correlations/overview', { days }),
  groups: (status: GroupFilter, limit: number) => get<{ items: CorrelationGroup[]; total: number }>('/correlations/groups', { status, limit }),
  group: (id: string | number) => get<CorrelationGroupDetail>(`/correlations/groups/${id}`),
  ofAlert: (alertId: number) => get<{ group: CorrelationGroupDetail | null }>(`/correlations/alerts/${alertId}`).then((r) => r.group),
  act: (id: number, verb: 'ack' | 'resolve') => post<CorrelationGroupDetail>(`/correlations/groups/${id}/${verb}`),
  removeAlert: (id: number, alertId: number) => del<{ removed: boolean; pages: boolean }>(`/correlations/groups/${id}/alerts/${alertId}`),

  rules: () => get<{ rules: CorrelationRule[] }>('/correlations/rules').then((r) => r.rules),
  createRule: (body: CorrelationRuleInput) => post<CorrelationRule>('/correlations/rules', body),
  updateRule: (id: string, body: CorrelationRuleInput) => put<CorrelationRule>(`/correlations/rules/${id}`, body),
  deleteRule: (id: string) => del(`/correlations/rules/${id}`),
  reorderRules: (ids: string[]) => post<{ rules: CorrelationRule[] }>('/correlations/rules/reorder', { ids }),
  preview: (body: CorrelationRuleInput) => post<CorrelationPreview>('/correlations/preview', body),
  fields: () => get<CorrelationFields>('/correlations/fields'),

  suggestions: (status: SuggestionFilter) => get<SuggestionList>('/correlations/suggestions', { status }),
  learn: () => post<{ patterns: number }>('/correlations/learn'),
  accept: (id: string, body: { name?: string; paging?: CorrelationPaging }) => post<CorrelationRule>(`/correlations/suggestions/${id}/accept`, body),
  dismiss: (id: string) => post(`/correlations/suggestions/${id}/dismiss`),
  restore: (id: string) => post(`/correlations/suggestions/${id}/restore`),
};

export const useCorrelationOverview = (days = 30) =>
  useQuery({ queryKey: ['correlations', 'overview', days], queryFn: () => correlationApi.overview(days), refetchInterval: 60_000 });
export const useGroups = (status: GroupFilter, limit: number) =>
  useQuery({ queryKey: ['correlations', 'groups', status, limit], queryFn: () => correlationApi.groups(status, limit), refetchInterval: 30_000, placeholderData: (prev) => prev });
export const useGroup = (id: string) =>
  useQuery({ queryKey: ['correlations', 'group', id], queryFn: () => correlationApi.group(id), refetchInterval: (q) => (q.state.data?.status === 'resolved' ? false : 15_000) });
export const useGroupOfAlert = (alertId: number) => useQuery({ queryKey: ['correlations', 'alert', alertId], queryFn: () => correlationApi.ofAlert(alertId), refetchInterval: 60_000 });
export const useCorrelationRules = () => useQuery({ queryKey: ['correlations', 'rules'], queryFn: correlationApi.rules });
export const useCorrelationFields = () => useQuery({ queryKey: ['correlations', 'fields'], queryFn: correlationApi.fields, staleTime: 5 * 60_000 });
export const useSuggestions = (status: SuggestionFilter) => useQuery({ queryKey: ['correlations', 'suggestions', status], queryFn: () => correlationApi.suggestions(status) });
