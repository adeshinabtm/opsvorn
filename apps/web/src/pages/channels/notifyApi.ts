import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';
import type { ProviderField } from '../../lib/types';

// Client for /api/v1/notify: the channel catalog, live preview, validation, tests and delivery health.

export type PreviewKind = 'chat' | 'sms' | 'email' | 'push' | 'voice' | 'incident' | 'ticket' | 'webhook';
export type SampleId = 'triggered' | 'acknowledged' | 'resolved' | 'notice' | 'test';
export type Config = Record<string, unknown>;

export interface CatalogChannel {
  type: string;
  label: string;
  category: string;
  description: string;
  fields: ProviderField[];
  contactMethod: boolean;
  builtIn: boolean;
  popular: boolean;
  preview: PreviewKind;
  templates: boolean;
  pagingOnly: boolean;
  docsUrl?: string;
  keywords: string[];
  defaults?: Config;
}

export interface Catalog {
  categories: Array<{ id: string; label: string }>;
  samples: Array<{ id: SampleId; label: string }>;
  variables: Array<{ name: string; description: string }>;
  channels: CatalogChannel[];
}

export interface RequestSpec {
  label?: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  transport?: 'http' | 'mqtt' | 'syslog';
}

export interface PreviewLink {
  label: string;
  url: string;
}

export interface PreviewVisual {
  kind: PreviewKind;
  title: string;
  text: string;
  state: string;
  severity: string;
  color: string;
  emoji: string;
  url: string;
  fields: Array<{ name: string; value: string }>;
  links: PreviewLink[];
  sms?: { text: string; encoding: 'GSM-7' | 'UCS-2'; chars: number; segments: number };
  voice?: { script: string };
  push?: { title: string; text: string };
  email?: { subject: string; html: string };
}

export interface PreviewResult {
  type: string;
  builtIn: boolean;
  sample: SampleId;
  visual: PreviewVisual;
  requests: RequestSpec[];
  message?: { title: string; text: string; shortText: string; url: string; fields: Array<{ name: string; value: string }> };
  error?: string;
  field?: string;
  note?: string;
}

export interface CheckResult {
  ok: boolean;
  error?: string;
  field?: string;
  latencyMs?: number;
}

export type HealthStatus = 'healthy' | 'degraded' | 'failing' | 'idle';

export interface ChannelHealth {
  channelId: string;
  status: HealthStatus;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  last24h: { sent: number; failed: number; successRate: number | null };
  last7d: { sent: number; failed: number; successRate: number | null };
  avgLatencyMs: number | null;
}

export interface Delivery {
  id: number;
  source: 'notice' | 'test' | 'escalation' | string;
  kind: string;
  title: string;
  ok: boolean;
  error: string | null;
  latencyMs: number | null;
  at: string;
}

export interface HealthSettings {
  failureThreshold: number;
  noticeChannelIds: string[];
  noticeAdmins: boolean;
  retentionDays: number;
}

interface ConfigBody {
  type: string;
  config: Config;
  channelId?: string;
}

export const notifyApi = {
  catalog: () => http.get<Catalog>('/notify/catalog'),
  preview: (body: ConfigBody & { sample: SampleId }) => http.post<PreviewResult>('/notify/preview', body),
  validate: (body: ConfigBody) => http.post<CheckResult>('/notify/validate', body),
  test: (body: ConfigBody) => http.post<CheckResult>('/notify/test', body),
  health: () => http.get<{ threshold: number; channels: ChannelHealth[] }>('/notify/health'),
  deliveries: (id: string, q: { limit?: number; before?: number; failed?: boolean } = {}) =>
    http.get<Delivery[]>(`/notify/channels/${id}/deliveries`, { limit: q.limit, before: q.before, failed: q.failed ? '1' : undefined }),
  settings: () => http.get<HealthSettings>('/notify/settings'),
  saveSettings: (body: Partial<HealthSettings>) => http.put<HealthSettings>('/notify/settings', body),
};

export const useCatalog = () => useQuery({ queryKey: ['notify', 'catalog'], queryFn: notifyApi.catalog, staleTime: Infinity });

export const useChannelHealth = () => useQuery({ queryKey: ['notify', 'health'], queryFn: notifyApi.health, refetchInterval: 30_000 });

export const useDeliveries = (id: string | undefined, failed: boolean, limit: number) =>
  useQuery({
    queryKey: ['notify', 'deliveries', id, failed, limit],
    queryFn: () => notifyApi.deliveries(id!, { failed, limit }),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
    refetchInterval: 30_000,
  });

export const useHealthSettings = (enabled: boolean) => useQuery({ queryKey: ['notify', 'settings'], queryFn: notifyApi.settings, enabled });
