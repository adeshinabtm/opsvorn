import type { IngestKey, CreatedIngestKey } from '@shared/intake';
import type {
  NamingScheme,
  PackDetail,
  PackHealth,
  PackInstallOptions,
  PackInstallResult,
  PackListResponse,
  PackSettingsInput,
  PackSummary,
  PackUninstallInput,
  PackUninstallResult,
  PackUpgradePlan,
  PackValidationResult,
} from '@shared/packs';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { http, request } from '../../lib/api';

export const packsApi = {
  list: () => http.get<PackListResponse>('/packs'),
  refresh: () => http.post<PackListResponse>('/packs/refresh'),
  get: (id: string, scheme?: NamingScheme) => http.get<PackDetail>(`/packs/${encodeURIComponent(id)}`, scheme ? { scheme } : undefined),
  health: (id: string) => http.get<PackHealth>(`/packs/${encodeURIComponent(id)}/health`),
  install: (id: string, options: PackInstallOptions) => http.post<PackInstallResult>(`/packs/${encodeURIComponent(id)}/install`, options),
  upgradePlan: (id: string) => http.get<PackUpgradePlan>(`/packs/${encodeURIComponent(id)}/upgrade`),
  upgrade: (id: string, overwrite: boolean) => http.post<PackInstallResult>(`/packs/${encodeURIComponent(id)}/upgrade`, { overwrite }),
  uninstall: (id: string, input: PackUninstallInput) => http.post<PackUninstallResult>(`/packs/${encodeURIComponent(id)}/uninstall`, input),
  settings: (id: string, input: PackSettingsInput) => http.put<PackHealth>(`/packs/${encodeURIComponent(id)}/settings`, input),
  validate: (definition: unknown) => http.post<PackValidationResult>('/packs/validate', definition),
  import: (definition: unknown, replace: boolean) =>
    request<{ pack: PackSummary; warnings: PackValidationResult['warnings'] }>('POST', '/packs/import', definition, replace ? { replace: 'true' } : undefined),
  remove: (id: string) => http.del(`/packs/${encodeURIComponent(id)}`),
  exportUrl: (id: string) => `/api/v1/packs/${encodeURIComponent(id)}/export`,

  ingestKeys: () => http.get<IngestKey[]>('/ingest-keys'),
  createIngestKey: (name: string) => http.post<CreatedIngestKey>('/ingest-keys', { name }),
};

export const usePacks = () => useQuery({ queryKey: ['packs'], queryFn: packsApi.list, refetchInterval: 60_000 });

export const usePack = (id: string | undefined, scheme?: NamingScheme) =>
  useQuery({ queryKey: ['packs', id, scheme ?? null], queryFn: () => packsApi.get(id!, scheme), enabled: Boolean(id), placeholderData: keepPreviousData });

export const usePackHealth = (id: string | undefined, enabled = true) =>
  useQuery({ queryKey: ['packs', id, 'health'], queryFn: () => packsApi.health(id!), enabled: Boolean(id) && enabled, refetchInterval: 30_000 });

export const useUpgradePlan = (id: string | undefined, enabled: boolean) =>
  useQuery({ queryKey: ['packs', id, 'upgrade'], queryFn: () => packsApi.upgradePlan(id!), enabled: Boolean(id) && enabled });

export const usePackIngestKeys = (enabled: boolean) => useQuery({ queryKey: ['ingest-keys'], queryFn: packsApi.ingestKeys, enabled });

// ---------------------------------------------------------------- ingest key for setup snippets

export const KEY_PLACEHOLDER = '<VIGIL_INGEST_KEY>';

/**
 * The key filled into setup snippets: a freshly created or pasted key, kept in memory only (never
 * stored) and shared by every pack page until the tab is reloaded.
 */
let snippetKey: { token: string; label: string } | null = null;
const keyListeners = new Set<() => void>();

export function setSnippetKey(key: { token: string; label: string } | null) {
  snippetKey = key;
  keyListeners.forEach((l) => l());
}

export function useSnippetKey() {
  return useSyncExternalStore(
    (l) => {
      keyListeners.add(l);
      return () => keyListeners.delete(l);
    },
    () => snippetKey,
  );
}

/** Fills `{{ingestKey}}`, the one placeholder the server leaves for the browser. */
export const fillKey = (text: string, token: string | null | undefined) => text.replace(/\{\{ingestKey\}\}/g, token || KEY_PLACEHOLDER);
