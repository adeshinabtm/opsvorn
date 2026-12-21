// API client and TanStack Query hooks for GPU monitoring (/api/v1/gpu/...).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  GpuCostReport,
  GpuDevice,
  GpuDeviceDetail,
  GpuGroupBy,
  GpuHealth,
  GpuHealthEvent,
  GpuHeatmap,
  GpuHeatmapMetric,
  GpuJob,
  GpuMonitorTemplate,
  GpuOverview,
  GpuPreset,
  GpuPresetKind,
  GpuPrice,
  GpuServingEngine,
  GpuServingModel,
  GpuServingStats,
  GpuSettings,
  GpuXidInfo,
} from '@shared/gpu';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export const REFRESH_MS = 30_000;

export type DeviceState = 'allocated' | 'idle' | 'underused' | 'free' | 'stale' | 'issues';

export interface DeviceFilters {
  q?: string;
  model?: string;
  host?: string;
  namespace?: string;
  team?: string;
  nodePool?: string;
  job?: string;
  health?: GpuHealth;
  state?: DeviceState;
}

export interface HeatmapParams extends Pick<DeviceFilters, 'model' | 'host' | 'namespace' | 'nodePool' | 'job'> {
  range: string;
  metric: GpuHeatmapMetric;
  limit?: number;
}

export interface PresetInput {
  kind: GpuPresetKind;
  url?: string;
  name?: string;
  intervalSeconds?: number;
  model?: string;
  host?: string;
  pod?: string;
  namespace?: string;
}

export interface GpuSetup {
  gpuCommand: string;
  appsCommand: string;
  intake: { nvidiaSmi: string; apps: string; kernelLog: string };
}

/** GPU keys may contain a slash (MIG instances, stub GPUs): encode each segment, keep the slashes. */
export const encodeKey = (uuid: string) => uuid.split('/').map(encodeURIComponent).join('/');
export const deviceHref = (uuid: string) => `/gpu/devices/${encodeKey(uuid)}`;

export const gpuApi = {
  overview: () => http.get<GpuOverview>('/gpu/overview'),
  devices: (f: DeviceFilters) => http.get<{ devices: GpuDevice[]; total: number }>('/gpu/devices', { ...f }),
  device: (uuid: string) => http.get<GpuDeviceDetail>(`/gpu/devices/${encodeKey(uuid)}`),
  deleteDevice: (uuid: string) => http.del(`/gpu/devices/${encodeKey(uuid)}`),
  heatmap: (p: HeatmapParams) => http.get<GpuHeatmap>('/gpu/heatmap', { ...p }),
  cost: (p: { range: string; groupBy: GpuGroupBy }) => http.get<GpuCostReport>('/gpu/cost', p),
  serving: () => http.get<{ ttftSloMs: number; models: GpuServingModel[] }>('/gpu/serving'),
  refreshServing: () => http.post<{ targets: number; models: number; errors: string[] }>('/gpu/serving/refresh'),
  previewServing: (body: { url: string; engine?: GpuServingEngine; model?: string; headers?: Record<string, string> }) =>
    http.post<{ engine: GpuServingEngine | null; models: Array<{ model: string; stats: GpuServingStats }> }>('/gpu/serving/preview', body),
  jobs: () => http.get<{ stragglerPct: number; jobs: GpuJob[] }>('/gpu/jobs'),
  events: (status: 'open' | 'resolved' | 'all', uuid?: string) => http.get<{ events: GpuHealthEvent[] }>('/gpu/events', { status, uuid }),
  resolveEvent: (id: string) => http.post<GpuHealthEvent>(`/gpu/events/${id}/resolve`),
  settings: () => http.get<{ settings: GpuSettings; prices: GpuPrice[] }>('/gpu/settings'),
  saveSettings: (patch: Partial<GpuSettings>) => http.put<{ settings: GpuSettings; prices: GpuPrice[] }>('/gpu/settings', patch),
  setup: () => http.get<GpuSetup>('/gpu/setup'),
  presets: () => http.get<{ presets: GpuPreset[] }>('/gpu/presets'),
  addPreset: (body: PresetInput) => http.post<{ id: string; name: string; url: string }>('/gpu/presets', body),
  xid: () => http.get<{ codes: GpuXidInfo[] }>('/gpu/xid'),
  templates: () => http.get<{ templates: GpuMonitorTemplate[] }>('/gpu/monitor-templates'),
  applyTemplates: (body: { ids: string[]; serviceId?: string | null; channelIds?: string[] }) =>
    http.post<{ created: Array<{ id: string; name: string; template: string }>; templates: GpuMonitorTemplate[] }>('/gpu/monitor-templates/apply', body),
};

const live = { refetchInterval: REFRESH_MS } as const;

export const useGpuOverview = () => useQuery({ queryKey: ['gpu', 'overview'], queryFn: gpuApi.overview, ...live });
export const useGpuDevices = (f: DeviceFilters) =>
  useQuery({ queryKey: ['gpu', 'devices', f], queryFn: () => gpuApi.devices(f), placeholderData: keepPreviousData, ...live });
export const useGpuDevice = (uuid: string) => useQuery({ queryKey: ['gpu', 'device', uuid], queryFn: () => gpuApi.device(uuid), enabled: Boolean(uuid), ...live });
export const useGpuHeatmap = (p: HeatmapParams) =>
  useQuery({ queryKey: ['gpu', 'heatmap', p], queryFn: () => gpuApi.heatmap(p), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useGpuCost = (p: { range: string; groupBy: GpuGroupBy }) =>
  useQuery({ queryKey: ['gpu', 'cost', p], queryFn: () => gpuApi.cost(p), placeholderData: keepPreviousData, refetchInterval: 5 * 60_000 });
export const useGpuServing = () => useQuery({ queryKey: ['gpu', 'serving'], queryFn: gpuApi.serving, ...live });
export const useGpuJobs = () => useQuery({ queryKey: ['gpu', 'jobs'], queryFn: gpuApi.jobs, ...live });
export const useGpuSettings = () => useQuery({ queryKey: ['gpu', 'settings'], queryFn: gpuApi.settings });
export const useGpuSetup = () => useQuery({ queryKey: ['gpu', 'setup'], queryFn: gpuApi.setup, staleTime: Infinity });
export const useGpuPresets = () => useQuery({ queryKey: ['gpu', 'presets'], queryFn: gpuApi.presets });
export const useGpuXid = () => useQuery({ queryKey: ['gpu', 'xid'], queryFn: gpuApi.xid, staleTime: Infinity });
export const useGpuTemplates = () => useQuery({ queryKey: ['gpu', 'templates'], queryFn: gpuApi.templates });

export const useResolveGpuEvent = () => useAction((id: string) => gpuApi.resolveEvent(id), { invalidate: [['gpu']], success: 'Health event resolved' });
export const useRefreshServing = () =>
  useAction(() => gpuApi.refreshServing(), {
    invalidate: [['gpu', 'serving']],
    success: (r) => (r.errors.length ? `Refreshed ${r.models} models; ${r.errors.length} server(s) failed` : `Refreshed ${r.models} models`),
  });
export const useSaveGpuSettings = () => useAction((patch: Partial<GpuSettings>) => gpuApi.saveSettings(patch), { invalidate: [['gpu']], success: 'GPU settings saved' });
export const useAddPreset = () =>
  useAction((body: PresetInput) => gpuApi.addPreset(body), { invalidate: [['gpu', 'presets'], ['gpu', 'serving']], success: (r) => `Now scraping ${r.url}` });
export const useApplyTemplates = () =>
  useAction((body: { ids: string[]; serviceId?: string | null; channelIds?: string[] }) => gpuApi.applyTemplates(body), {
    invalidate: [['gpu', 'templates'], ['monitors']],
    success: (r) => (r.created.length ? `Created ${r.created.length} monitor${r.created.length === 1 ? '' : 's'}` : 'Those monitors already exist'),
  });
