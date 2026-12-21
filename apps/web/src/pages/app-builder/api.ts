import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AppAccess,
  AppAnalytics,
  AppApprovalInfo,
  AppApprovalStatus,
  AppConnectionInfo,
  AppDefinition,
  AppDetail,
  AppExport,
  AppLauncher,
  AppLintIssue,
  AppRunContextInput,
  AppRunRecord,
  AppRunResponse,
  AppSummary,
  AppTemplateInfo,
  AppVersionInfo,
  ComponentSpec,
  ProviderInfo,
} from '@shared/appbuilder';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import type { Role } from '../../lib/types';

export interface AppListQuery {
  q?: string;
  folder?: string;
  favorites?: boolean;
  owner?: string;
  team?: string;
  editable?: boolean;
}

export interface AppMetaInput {
  name?: string;
  description?: string;
  icon?: string;
  folder?: string;
  tags?: string[];
  ownerTeamId?: string | null;
}

export interface RunListQuery {
  appId?: string;
  status?: string;
  kind?: 'query' | 'action';
  before?: number;
  limit?: number;
}

export interface RunRequest {
  version?: number;
  scope?: Record<string, unknown>;
  context?: AppRunContextInput;
  confirmed?: boolean;
  confirmText?: string;
  reason?: string;
}

export interface OpenedContext {
  context: { alert: Record<string, unknown> | null; incident: Record<string, unknown> | null; service: { id: string; name: string } | null; params: Record<string, string> };
  currentUser: { id: string; name: string; email: string; role: Role; teamIds: string[]; timezone: string };
}

const flag = (v: boolean | undefined) => (v ? 'true' : undefined);

export const appsApi = {
  list: (q: AppListQuery = {}) => http.get<AppSummary[]>('/apps', { ...q, favorites: flag(q.favorites), editable: flag(q.editable) }),
  get: (id: string) => http.get<AppDetail>(`/apps/${id}`),
  create: (body: AppMetaInput & { definition?: AppDefinition; templateId?: string }) => http.post<AppDetail>('/apps', body),
  update: (id: string, body: AppMetaInput & { revision: number; draft?: AppDefinition; ownerId?: string | null }) => http.put<AppDetail>(`/apps/${id}`, body),
  remove: (id: string) => http.del<void>(`/apps/${id}`),
  publish: (id: string, note: string, revision?: number) => http.post<{ version: number; app: AppSummary }>(`/apps/${id}/publish`, { note, revision }),
  rollback: (id: string, version: number, restoreDraft: boolean) => http.post<{ version: number; app: AppSummary }>(`/apps/${id}/rollback`, { version, restoreDraft }),
  versions: (id: string) => http.get<AppVersionInfo[]>(`/apps/${id}/versions`),
  version: (id: string, version: number) => http.get<{ version: number; definition: AppDefinition }>(`/apps/${id}/versions/${version}`),
  duplicate: (id: string, name?: string) => http.post<AppDetail>(`/apps/${id}/duplicate`, { name }),
  exportApp: (id: string, version?: number) => http.get<AppExport>(`/apps/${id}/export`, { version }),
  importApp: (app: unknown, folder?: string) => http.post<{ app: AppDetail; warnings: string[] }>('/apps/import', { app, folder }),
  setAccess: (id: string, access: AppAccess) => http.put<AppAccess>(`/apps/${id}/access`, access),
  favorite: (id: string, on: boolean) => (on ? http.put<void>(`/apps/${id}/favorite`) : http.del<void>(`/apps/${id}/favorite`)),
  view: (id: string) => http.post<void>(`/apps/${id}/views`, {}),
  context: (id: string, query: Record<string, string>) => http.get<OpenedContext>(`/apps/${id}/context`, query),
  run: (id: string, name: string, body: RunRequest) => http.post<AppRunResponse>(`/apps/${id}/run/${encodeURIComponent(name)}`, body),
  validate: (definition: AppDefinition) => http.post<{ issues: AppLintIssue[] }>('/apps/validate', { definition }),
  providers: () => http.get<ProviderInfo[]>('/apps/providers'),
  components: () => http.get<ComponentSpec[]>('/apps/components'),
  templates: () => http.get<AppTemplateInfo[]>('/apps/templates'),
  connections: (kind?: string) => http.get<AppConnectionInfo[]>('/apps/connections', { kind }),
  runs: (q: RunListQuery = {}) => http.get<AppRunRecord[]>('/apps/runs', { ...q }),
  analytics: (q: { appId?: string; days?: number } = {}) => http.get<AppAnalytics>('/apps/analytics', { ...q }),
  approvals: (q: { status?: AppApprovalStatus; appId?: string; decidable?: boolean } = {}) =>
    http.get<AppApprovalInfo[]>('/apps/approvals', { status: q.status, appId: q.appId, decidable: flag(q.decidable) }),
  decide: (id: string, decision: 'approve' | 'reject', comment: string) => http.post<AppApprovalInfo>(`/apps/approvals/${id}/decide`, { decision, comment }),
  approval: (id: string) => http.get<AppApprovalInfo>(`/apps/approvals/${id}`),
  cancelApproval: (id: string) => http.post<AppApprovalInfo>(`/apps/approvals/${id}/cancel`, {}),
  launchers: (q: { alertId?: number; incidentId?: string }) => http.get<AppLauncher[]>('/apps/launchers', { ...q }),
};

/** Query key prefixes, so one invalidation refreshes every view of a kind. */
export const AB = {
  list: 'ab-list',
  one: 'ab-app',
  versions: 'ab-versions',
  runs: 'ab-runs',
  approvals: 'ab-approvals',
  analytics: 'ab-analytics',
  launchers: 'ab-launchers',
} as const;

export const useApps = (q: AppListQuery = {}) => useQuery({ queryKey: [AB.list, q], queryFn: () => appsApi.list(q), placeholderData: keepPreviousData });

export const useApp = (id: string | undefined) => useQuery({ queryKey: [AB.one, id], queryFn: () => appsApi.get(id!), enabled: Boolean(id) });

export const useProviders = () => useQuery({ queryKey: ['ab-providers'], queryFn: appsApi.providers, staleTime: Infinity });

export const useTemplates = () => useQuery({ queryKey: ['ab-templates'], queryFn: appsApi.templates, staleTime: Infinity });

export const useConnections = (enabled = true) => useQuery({ queryKey: ['ab-connections'], queryFn: () => appsApi.connections(), enabled, staleTime: 60_000 });

export const useVersions = (id: string | undefined, enabled = true) =>
  useQuery({ queryKey: [AB.versions, id], queryFn: () => appsApi.versions(id!), enabled: Boolean(id) && enabled });

export const useRuns = (q: RunListQuery) => useQuery({ queryKey: [AB.runs, q], queryFn: () => appsApi.runs(q), placeholderData: keepPreviousData, refetchInterval: 20_000 });

export const useAnalytics = (q: { appId?: string; days?: number }) =>
  useQuery({ queryKey: [AB.analytics, q], queryFn: () => appsApi.analytics(q), placeholderData: keepPreviousData });

export const useAppApprovals = (q: { status?: AppApprovalStatus; appId?: string; decidable?: boolean } = {}) =>
  useQuery({ queryKey: [AB.approvals, q], queryFn: () => appsApi.approvals(q), refetchInterval: 15_000 });

export const useAppApproval = (id: string | null) =>
  useQuery({ queryKey: [AB.approvals, 'one', id], queryFn: () => appsApi.approval(id!), enabled: Boolean(id), refetchInterval: 15_000 });

export const useLaunchers = (q: { alertId?: number; incidentId?: string }) =>
  useQuery({ queryKey: [AB.launchers, q], queryFn: () => appsApi.launchers(q), enabled: Boolean(q.alertId || q.incidentId), staleTime: 60_000 });

export function useDecide() {
  return useAction((v: { id: string; decision: 'approve' | 'reject'; comment: string }) => appsApi.decide(v.id, v.decision, v.comment), {
    invalidate: [AB.approvals, AB.runs],
    success: (a) => (a.status === 'approved' ? 'Approved; the action ran' : a.status === 'failed' ? 'Approved, but the action failed' : 'Rejected'),
  });
}

export function useCancelApproval() {
  return useAction((id: string) => appsApi.cancelApproval(id), { invalidate: [AB.approvals, AB.runs], success: 'Request cancelled' });
}

export function useToggleFavorite() {
  return useAction((v: { id: string; on: boolean }) => appsApi.favorite(v.id, v.on), { invalidate: [AB.list, AB.one] });
}
