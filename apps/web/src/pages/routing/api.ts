import { useQuery } from '@tanstack/react-query';
import type {
  AlertPaging,
  CanaryConfirm,
  CanaryInfo,
  CanaryRun,
  HotlineInfo,
  MappedEvent,
  NoiseReport,
  NoiseSuggestion,
  PagingDestination,
  PagingOverview,
  PagingSettingsView,
  ProviderHealth,
  RoutingRule,
  RuleAction,
  RuleCondition,
  ServicePagingSettings,
  SimulationResult,
  SourceInfo,
  SourceMapping,
  SourcePreset,
  SourcePresetInfo,
} from '@shared/paging';
import { http } from '../../lib/api';
import type { Severity } from '../../lib/types';

export interface PagingServiceRow {
  id: string;
  name: string;
  policyId: string | null;
  policyName: string | null;
  rules: number;
  settings: ServicePagingSettings;
}

export interface RuleInput {
  serviceId?: string | null;
  name: string;
  description?: string;
  enabled?: boolean;
  matchMode?: 'all' | 'any';
  conditions?: RuleCondition[];
  actions: RuleAction[];
  continueAfter?: boolean;
}

export interface RulePreview {
  matched: number;
  total: number;
  examples: Array<{ id: number; summary: string; severity: Severity; source: string; serviceId: string; createdAt: string }>;
}

export interface SimulateInput {
  alertId?: number;
  serviceId?: string;
  summary?: string;
  details?: string;
  severity?: Severity;
  source?: string;
  dedupKey?: string | null;
  meta?: Record<string, unknown>;
  at?: string;
}

export interface CanaryInput {
  name: string;
  contactMethodId?: string | null;
  channelId?: string | null;
  intervalMinutes?: number;
  timeoutSeconds?: number;
  confirm?: CanaryConfirm;
  failureThreshold?: number;
  enabled?: boolean;
}

export interface HotlineInput {
  name: string;
  phone: string;
  serviceId: string;
  greeting?: string;
  connect?: boolean;
  enabled?: boolean;
}

export interface PagingSettingsInput {
  inboundDomain?: string;
  slackSigningSecret?: string;
  slackBotToken?: string;
  mailgunSigningKey?: string;
  healthChannelIds?: string[];
  healthPolicyId?: string | null;
  rotateInboundToken?: boolean;
}

export type SourcePreview = { ok: true; event: MappedEvent } | { ok: false; error: string };

export interface PagingHealth {
  days: number;
  providers: ProviderHealth[];
  canaries: CanaryInfo[];
}

const { get, post, put, patch, del } = http;

export const pagingApi = {
  overview: () => get<PagingOverview>('/paging/overview'),

  rules: (scope = 'all') => get<{ rules: RoutingRule[] }>('/paging/rules', { scope }).then((r) => r.rules),
  createRule: (body: RuleInput) => post<RoutingRule>('/paging/rules', body),
  updateRule: (id: string, body: Partial<RuleInput>) => patch<RoutingRule>(`/paging/rules/${id}`, body),
  deleteRule: (id: string) => del(`/paging/rules/${id}`),
  reorderRules: (serviceId: string | null, ids: string[]) => post<{ rules: RoutingRule[] }>('/paging/rules/reorder', { serviceId, ids }),
  previewRule: (body: { serviceId: string | null; matchMode: 'all' | 'any'; conditions: RuleCondition[] }) => post<RulePreview>('/paging/rules/preview', body),
  simulate: (body: SimulateInput) => post<SimulationResult>('/paging/simulate', body),

  services: () => get<{ services: PagingServiceRow[] }>('/paging/services').then((r) => r.services),
  saveServiceSettings: (id: string, body: Partial<ServicePagingSettings>) => put<ServicePagingSettings>(`/paging/services/${id}/settings`, body),

  presets: () => get<{ presets: SourcePresetInfo[] }>('/paging/presets').then((r) => r.presets),
  sources: () => get<{ sources: SourceInfo[] }>('/paging/sources').then((r) => r.sources),
  createSource: (body: { serviceId: string; name: string; preset: SourcePreset; mapping?: SourceMapping }) => post<SourceInfo>('/paging/sources', body),
  updateSource: (id: string, body: { name?: string; serviceId?: string; mapping?: SourceMapping | null }) => patch<SourceInfo>(`/paging/sources/${id}`, body),
  deleteSource: (id: string) => del(`/paging/sources/${id}`),
  previewSource: (body: { preset?: SourcePreset; mapping?: SourceMapping; body: unknown; subject?: string }) => post<SourcePreview>('/paging/sources/preview', body),
  testSource: (id: string) => post<Record<string, unknown>>(`/paging/sources/${id}/test`),

  identities: (userId: string) => get<{ slack: string | null }>(`/paging/identities/${userId}`),
  saveIdentities: (userId: string, body: { slack: string | null }) => put<{ slack: string | null }>(`/paging/identities/${userId}`, body),

  destinations: () => get<{ destinations: PagingDestination[] }>('/paging/destinations').then((r) => r.destinations),
  canaries: () => get<{ canaries: CanaryInfo[] }>('/paging/canaries').then((r) => r.canaries),
  createCanary: (body: CanaryInput) => post<CanaryInfo>('/paging/canaries', body),
  updateCanary: (id: string, body: Partial<CanaryInput>) => patch<CanaryInfo>(`/paging/canaries/${id}`, body),
  deleteCanary: (id: string) => del(`/paging/canaries/${id}`),
  runCanary: (id: string) => post<{ run: CanaryRun | null }>(`/paging/canaries/${id}/run`),
  canaryRuns: (id: string) => get<{ runs: CanaryRun[] }>(`/paging/canaries/${id}/runs`).then((r) => r.runs),
  health: (days = 7) => get<PagingHealth>('/paging/health', { days }),

  noise: (days: number, timezone: string) => get<NoiseReport>('/paging/noise', { days, timezone }),
  applySuggestion: (body: { id: string; days?: number; timezone?: string }) => post<{ suggestion: NoiseSuggestion; ruleId?: string }>('/paging/noise/apply', body),

  hotlines: () => get<{ hotlines: HotlineInfo[] }>('/paging/hotlines').then((r) => r.hotlines),
  createHotline: (body: HotlineInput) => post<HotlineInfo>('/paging/hotlines', body),
  updateHotline: (id: string, body: Partial<HotlineInput>) => patch<HotlineInfo>(`/paging/hotlines/${id}`, body),
  deleteHotline: (id: string) => del(`/paging/hotlines/${id}`),

  settings: () => get<PagingSettingsView>('/paging/settings'),
  saveSettings: (body: PagingSettingsInput) => put<PagingSettingsView>('/paging/settings', body),

  alertPaging: (id: number | string) => get<AlertPaging>(`/paging/alerts/${id}`),

  sendVerification: (contactMethodId: string) => post<{ ok: boolean; sentTo: string; expiresAt: string }>(`/contact-methods/${contactMethodId}/send-verification`),
  verify: (contactMethodId: string, code: string) => post<{ id: string; verification: string }>(`/contact-methods/${contactMethodId}/verify`, { code }),
};

/** Every query key here starts with 'paging' so one invalidation refreshes the whole area. */
export const usePagingOverview = () => useQuery({ queryKey: ['paging', 'overview'], queryFn: pagingApi.overview });
export const useRules = () => useQuery({ queryKey: ['paging', 'rules'], queryFn: () => pagingApi.rules('all') });
export const usePagingServices = () => useQuery({ queryKey: ['paging', 'services'], queryFn: pagingApi.services });
export const usePresets = () => useQuery({ queryKey: ['paging', 'presets'], queryFn: pagingApi.presets, staleTime: Infinity });
export const useSources = () => useQuery({ queryKey: ['paging', 'sources'], queryFn: pagingApi.sources, refetchInterval: 30_000 });
export const useDestinations = (enabled = true) => useQuery({ queryKey: ['paging', 'destinations'], queryFn: pagingApi.destinations, enabled });
export const usePagingHealth = (days = 7) =>
  useQuery({ queryKey: ['paging', 'health', days], queryFn: () => pagingApi.health(days), refetchInterval: 30_000 });
export const useNoise = (days: number, timezone: string) =>
  useQuery({ queryKey: ['paging', 'noise', days, timezone], queryFn: () => pagingApi.noise(days, timezone) });
export const useHotlines = () => useQuery({ queryKey: ['paging', 'hotlines'], queryFn: pagingApi.hotlines });
export const usePagingSettings = (enabled = true) => useQuery({ queryKey: ['paging', 'settings'], queryFn: pagingApi.settings, enabled });
export const useAlertPaging = (id: number | string | undefined) =>
  useQuery({ queryKey: ['paging', 'alert', String(id)], queryFn: () => pagingApi.alertPaging(id!), enabled: id !== undefined && id !== '' });
export const useIdentities = (userId: string) => useQuery({ queryKey: ['paging', 'identities', userId], queryFn: () => pagingApi.identities(userId) });
