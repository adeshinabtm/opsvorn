import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, request } from '../../lib/api';
import type {
  CheckTestOutcome,
  Contributions,
  DatasourceResult,
  DevPlugin,
  InstallResult,
  Marketplace,
  Permissions,
  PluginDetail,
  PluginList,
  PluginLog,
  PluginReview,
  PluginSummary,
  PluginUsage,
  PluginsConfig,
  PluginsConfigResponse,
  RegistryRef,
  AutoUpdate,
} from './types';

const enc = encodeURIComponent;

/** Sends a .vgp file as the raw request body (the review endpoint takes the package bytes). */
async function uploadPackage(file: Blob): Promise<PluginReview> {
  let res: Response;
  try {
    res = await fetch('/api/v1/plugins/review', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', accept: 'application/json' },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  const data = (await res.json().catch(() => null)) as (PluginReview & { error?: string; message?: string }) | null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? data?.message ?? `Upload failed (${res.status})`);
  return data as PluginReview;
}

export const pluginsApi = {
  list: () => request<PluginList>('GET', '/plugins'),
  contributions: () => request<Contributions>('GET', '/plugins/contributions'),
  marketplace: (q: { q?: string; category?: string; registry?: string; refresh?: boolean } = {}) =>
    request<Marketplace>('GET', '/plugins/marketplace', undefined, { q: q.q, category: q.category, registry: q.registry, refresh: q.refresh ? 1 : undefined }),
  config: () => request<PluginsConfigResponse>('GET', '/plugins/config'),
  updateConfig: (patch: Partial<Omit<PluginsConfig, 'trustedKeys'>> & { trustedKeys?: Array<{ id?: string; name: string; publicKey: string }> }) =>
    request<{ config: PluginsConfig }>('PUT', '/plugins/config', patch),
  updateRegistries: (registries: RegistryRef[]) => request<{ registries: RegistryRef[] }>('PUT', '/plugins/registries', { registries }),

  reviewFile: uploadPackage,
  reviewUrl: (url: string) => request<PluginReview>('POST', '/plugins/review', { url }),
  reviewRegistry: (registry: string, pluginId: string, version?: string) => request<PluginReview>('POST', '/plugins/review', { registry, pluginId, version }),
  install: (body: { token: string; permissions?: Permissions; trustKey?: boolean; enable?: boolean }) => request<InstallResult>('POST', '/plugins/install', body),

  dev: () => request<{ dir: string | null; plugins: DevPlugin[] }>('GET', '/plugins/dev'),
  devLoad: (folder: string) => request<InstallResult>('POST', '/plugins/dev/load', { folder }),

  get: (id: string) => request<PluginDetail>('GET', `/plugins/${enc(id)}`),
  update: (id: string, patch: { enabled?: boolean; autoUpdate?: AutoUpdate; teams?: string[] }) => request<PluginSummary>('PATCH', `/plugins/${enc(id)}`, patch),
  saveSettings: (id: string, values: Record<string, unknown>) => request<PluginDetail>('PUT', `/plugins/${enc(id)}/settings`, values),
  setSecret: (id: string, name: string, value: string | null) => request<PluginDetail>('PUT', `/plugins/${enc(id)}/secrets/${enc(name)}`, { value }),
  rollback: (id: string, version: string, permissions?: Permissions) => request<InstallResult>('POST', `/plugins/${enc(id)}/rollback`, { version, permissions }),
  restart: (id: string) => request<PluginSummary>('POST', `/plugins/${enc(id)}/restart`),
  uninstall: (id: string, force = false) => request<void>('DELETE', `/plugins/${enc(id)}`, undefined, { force: force ? 1 : undefined }),
  logs: (id: string, q: { level?: string; before?: number; limit?: number } = {}) =>
    request<{ logs: PluginLog[] }>('GET', `/plugins/${enc(id)}/logs`, undefined, { level: q.level, before: q.before, limit: q.limit }),
  usage: (id: string, hours = 24) => request<PluginUsage>('GET', `/plugins/${enc(id)}/usage`, undefined, { hours }),
  query: (id: string, datasource: string, body: { query: Record<string, unknown>; from?: number | string; to?: number | string; maxDataPoints?: number }) =>
    request<{ result: DatasourceResult; tookMs: number }>('POST', `/plugins/${enc(id)}/datasources/${enc(datasource)}/query`, body),
  testCheck: (id: string, check: string, config: Record<string, unknown>, timeoutMs?: number) =>
    request<CheckTestOutcome>('POST', `/plugins/${enc(id)}/checks/${enc(check)}/test`, { config, timeoutMs }),
  runAction: (id: string, action: string, input: Record<string, unknown>) =>
    request<{ output: Record<string, unknown>; tookMs: number }>('POST', `/plugins/${enc(id)}/actions/${enc(action)}/run`, { input }),
};

export const usePlugins = () => useQuery({ queryKey: ['plugins', 'list'], queryFn: pluginsApi.list, refetchInterval: 15_000 });
export const usePlugin = (id: string) => useQuery({ queryKey: ['plugin', id], queryFn: () => pluginsApi.get(id), refetchInterval: 15_000 });
export const usePluginContributions = () => useQuery({ queryKey: ['plugins', 'contributions'], queryFn: pluginsApi.contributions, staleTime: 30_000 });
export const usePluginsConfig = (enabled = true) => useQuery({ queryKey: ['plugins', 'config'], queryFn: pluginsApi.config, enabled });

/** Query keys to refresh after installing, upgrading, toggling or removing a plugin. */
export const PLUGIN_KEYS = [['plugins'], ['plugin'], ['providers'], ['monitors'], ['channels']];

export function useInvalidatePlugins() {
  const qc = useQueryClient();
  return () => Promise.all(PLUGIN_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey })));
}
