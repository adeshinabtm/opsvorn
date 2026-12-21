import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CiSettings,
  Deployment,
  DeploymentDetail,
  DeploymentList,
  DevtoolsDelivery,
  DevtoolsFacets,
  DevtoolsIntegration,
  DevtoolsIntegrationConfig,
  DevtoolsIntegrationCreated,
  DevtoolsProvider,
  DevtoolsProviderInfo,
  DevtoolsTestResult,
  DoraSettings,
  DoraSummary,
  FlagChange,
  ReleaseItem,
  SourceLocation,
  TimelineItem,
} from '@shared/devtools';
import { http, type Query } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export interface DevtoolsSettings {
  dora: DoraSettings;
  ci: CiSettings;
}

/** Filters shared by the delivery views (lists are sent comma-separated). */
export interface ChangeFilter {
  from: number;
  to: number;
  service?: string[];
  env?: string[];
  repo?: string[];
  provider?: string[];
  q?: string;
  limit?: number;
}

export interface DeploymentFilter extends ChangeFilter {
  status?: string[];
  failed?: boolean;
  offset?: number;
}

const list = (v: string[] | undefined) => (v?.length ? v.join(',') : undefined);

function changeParams(f: ChangeFilter): Query {
  return { from: Math.round(f.from), to: Math.round(f.to), service: list(f.service), env: list(f.env), repo: list(f.repo), provider: list(f.provider), q: f.q || undefined, limit: f.limit };
}

export const devtoolsApi = {
  providers: () => http.get<DevtoolsProviderInfo[]>('/devtools/providers'),
  integrations: () => http.get<DevtoolsIntegration[]>('/devtools/integrations'),
  integration: (id: string) => http.get<DevtoolsIntegration>(`/devtools/integrations/${id}`),
  createIntegration: (body: { provider: DevtoolsProvider; name: string; secret?: string | null; config?: Partial<DevtoolsIntegrationConfig> }) =>
    http.post<DevtoolsIntegrationCreated>('/devtools/integrations', body),
  updateIntegration: (id: string, body: { name?: string; enabled?: boolean; secret?: string | null; config?: Partial<DevtoolsIntegrationConfig> }) =>
    http.patch<DevtoolsIntegration>(`/devtools/integrations/${id}`, body),
  deleteIntegration: (id: string) => http.del<void>(`/devtools/integrations/${id}`),
  rotateIntegration: (id: string) => http.post<DevtoolsIntegrationCreated>(`/devtools/integrations/${id}/rotate`),
  deliveries: (id: string, limit = 50) => http.get<DevtoolsDelivery[]>(`/devtools/integrations/${id}/deliveries`, { limit }),
  testIntegration: (id: string, event?: string) => http.post<DevtoolsTestResult>(`/devtools/integrations/${id}/test`, event ? { event } : {}),

  deployments: (f: DeploymentFilter) =>
    http.get<DeploymentList>('/devtools/deployments', { ...changeParams(f), status: list(f.status), failed: f.failed === undefined ? undefined : String(f.failed), offset: f.offset }),
  deployment: (id: string) => http.get<DeploymentDetail>(`/devtools/deployments/${id}`),
  setFailed: (id: string, failed: boolean, reason?: string | null) => http.post<DeploymentDetail>(`/devtools/deployments/${id}/failure`, { failed, reason: reason || null }),
  mapRepo: (repo: string, service: string) => http.post<{ deployments: number; integrations: number }>('/devtools/repos/map', { repo, service }),
  flags: (f: ChangeFilter) => http.get<FlagChange[]>('/devtools/flags', changeParams(f)),
  releases: (f: ChangeFilter) => http.get<ReleaseItem[]>('/devtools/releases', changeParams(f)),
  timeline: (f: ChangeFilter) => http.get<TimelineItem[]>('/devtools/timeline', changeParams(f)),
  facets: () => http.get<DevtoolsFacets>('/devtools/facets'),
  dora: (f: Pick<ChangeFilter, 'from' | 'to' | 'service' | 'env' | 'repo'>) =>
    http.get<DoraSummary>('/devtools/dora', { from: Math.round(f.from), to: Math.round(f.to), service: list(f.service), env: list(f.env), repo: list(f.repo) }),
  settings: () => http.get<DevtoolsSettings>('/devtools/settings'),
  saveSettings: (body: { dora?: Partial<DoraSettings>; ci?: Partial<CiSettings> }) => http.put<DevtoolsSettings>('/devtools/settings', body),
  source: (service: string, env?: string | null, version?: string | null) =>
    http.get<SourceLocation>('/devtools/source', { service, env: env || undefined, version: version || undefined }),
};

// ---------------------------------------------------------------- queries

export const useDevtoolsProviders = () => useQuery({ queryKey: ['devtools', 'providers'], queryFn: devtoolsApi.providers, staleTime: Infinity });
export const useIntegrations = () => useQuery({ queryKey: ['devtools', 'integrations'], queryFn: devtoolsApi.integrations, refetchInterval: 30_000 });
export const useIntegration = (id: string | undefined) =>
  useQuery({ queryKey: ['devtools', 'integrations', id], queryFn: () => devtoolsApi.integration(id!), enabled: Boolean(id), refetchInterval: 15_000 });
export const useDeliveries = (id: string | undefined, limit = 50) =>
  useQuery({ queryKey: ['devtools', 'deliveries', id, limit], queryFn: () => devtoolsApi.deliveries(id!, limit), enabled: Boolean(id), refetchInterval: 10_000 });

export const useDeployments = (f: DeploymentFilter) =>
  useQuery({ queryKey: ['devtools', 'deployments', f], queryFn: () => devtoolsApi.deployments(f), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useDeployment = (id: string | null | undefined) =>
  useQuery({ queryKey: ['devtools', 'deployment', id], queryFn: () => devtoolsApi.deployment(id!), enabled: Boolean(id) });
export const useFlagChanges = (f: ChangeFilter) =>
  useQuery({ queryKey: ['devtools', 'flags', f], queryFn: () => devtoolsApi.flags(f), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useReleases = (f: ChangeFilter, enabled = true) =>
  useQuery({ queryKey: ['devtools', 'releases', f], queryFn: () => devtoolsApi.releases(f), placeholderData: keepPreviousData, enabled });
export const useTimeline = (f: ChangeFilter) =>
  useQuery({ queryKey: ['devtools', 'timeline', f], queryFn: () => devtoolsApi.timeline(f), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useDevtoolsFacets = () => useQuery({ queryKey: ['devtools', 'facets'], queryFn: devtoolsApi.facets, staleTime: 60_000 });
export const useDora = (f: Pick<ChangeFilter, 'from' | 'to' | 'service' | 'env' | 'repo'>) =>
  useQuery({ queryKey: ['devtools', 'dora', f], queryFn: () => devtoolsApi.dora(f), placeholderData: keepPreviousData, refetchInterval: 5 * 60_000 });
export const useDevtoolsSettings = () => useQuery({ queryKey: ['devtools', 'settings'], queryFn: devtoolsApi.settings });

/** Repository and commit of a service version (deployments first, then span tags); null when unknown. */
export const useSourceLocation = (service: string | null | undefined, env?: string | null, version?: string | null) =>
  useQuery({
    queryKey: ['devtools', 'source', service, env ?? null, version ?? null],
    queryFn: async () => {
      try {
        return await devtoolsApi.source(service!, env, version);
      } catch {
        return null;
      }
    },
    enabled: Boolean(service),
    staleTime: 5 * 60_000,
  });

// ---------------------------------------------------------------- actions

export const useSetDeploymentFailed = () =>
  useAction((v: { id: string; failed: boolean; reason?: string | null }) => devtoolsApi.setFailed(v.id, v.failed, v.reason), {
    invalidate: [['devtools']],
    success: (_d, v) => (v.failed ? 'Deployment marked as a change failure' : 'Change failure cleared'),
  });

export const useMapRepo = (onDone?: () => void) =>
  useAction((v: { repo: string; service: string }) => devtoolsApi.mapRepo(v.repo, v.service), {
    invalidate: [['devtools']],
    success: (r, v) => `Mapped ${v.repo} to ${v.service}: ${r.deployments} deployment${r.deployments === 1 ? '' : 's'} updated`,
    onSuccess: () => onDone?.(),
  });

export const useSaveDevtoolsSettings = () =>
  useAction((body: { dora?: Partial<DoraSettings>; ci?: Partial<CiSettings> }) => devtoolsApi.saveSettings(body), {
    invalidate: [['devtools'], ['ci']],
    success: 'Settings saved',
  });

const INTEGRATION_KEYS = [['devtools', 'integrations'], ['devtools', 'deliveries']];

export const useCreateIntegration = (onDone?: (created: DevtoolsIntegrationCreated) => void) =>
  useAction((body: Parameters<typeof devtoolsApi.createIntegration>[0]) => devtoolsApi.createIntegration(body), {
    invalidate: INTEGRATION_KEYS,
    success: (r) => `${r.integration.name} connected`,
    onSuccess: (r) => onDone?.(r),
  });

export const useUpdateIntegration = (success = 'Integration saved') =>
  useAction((v: { id: string } & Parameters<typeof devtoolsApi.updateIntegration>[1]) => devtoolsApi.updateIntegration(v.id, { name: v.name, enabled: v.enabled, secret: v.secret, config: v.config }), {
    invalidate: INTEGRATION_KEYS,
    success,
  });

export const useDeleteIntegration = (onDone?: () => void) =>
  useAction((id: string) => devtoolsApi.deleteIntegration(id), { invalidate: INTEGRATION_KEYS, success: 'Integration deleted', onSuccess: () => onDone?.() });

export const useRotateIntegration = (onDone?: (created: DevtoolsIntegrationCreated) => void) =>
  useAction((id: string) => devtoolsApi.rotateIntegration(id), {
    invalidate: INTEGRATION_KEYS,
    success: 'New webhook URL issued; the old one stopped working',
    onSuccess: (r) => onDone?.(r),
  });

/** Dry-runs a signed provider sample through the webhook pipeline; nothing is stored. */
export const useTestIntegration = () => useAction((v: { id: string; event?: string }) => devtoolsApi.testIntegration(v.id, v.event));

export type { Deployment };
