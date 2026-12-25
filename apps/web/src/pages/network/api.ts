// API client and TanStack Query hooks for the network area (/api/v1/network/...).
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CollectorKind,
  CollectorStatus,
  DeviceProfileInfo,
  DeviceStatus,
  DeviceTestResult,
  DnsResponse,
  EndpointKind,
  FlowDirection,
  FlowFacets,
  FlowGroupBy,
  FlowIpDetail,
  FlowMetric,
  FlowSeriesResponse,
  FlowTopResponse,
  NetworkDevice,
  NetworkDeviceDetail,
  NetworkDiscovery,
  NetworkEndpoint,
  NetworkExporter,
  NetworkInterface,
  NetworkMapResponse,
  NetworkSettings,
  NetworkSettingsView,
  NetworkSummary,
  PathRun,
  PathTest,
  PathTestDetail,
  TrapListResponse,
  TrapSeverity,
} from '@shared/network';
import { ApiError, http } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { toast } from '../../lib/toast';

/** Lists that are not tied to the time range refresh this often (ranged views advance with the time picker). */
export const REFRESH_MS = 30_000;

export interface Range {
  from: number;
  to: number;
}

/** Flow filters as they travel in the URL and the API query string. */
export interface FlowFilterParams {
  ip?: string;
  srcIp?: string;
  dstIp?: string;
  port?: string;
  /** Number or name (tcp, udp…). */
  protocol?: string;
  exporter?: string;
  service?: string;
  direction?: FlowDirection;
  q?: string;
}

export interface DeviceInput {
  name: string;
  host: string;
  locationId?: string | null;
  port?: number;
  version?: '1' | '2c';
  community?: string;
  profile?: string;
  intervalSeconds?: number;
  timeoutMs?: number;
  retries?: number;
  enabled?: boolean;
  tags?: Record<string, string>;
  serviceId?: string | null;
  severity?: string;
  alertInterfaces?: boolean;
}

export type DeviceTestInput = Pick<DeviceInput, 'host' | 'port' | 'version' | 'community' | 'profile' | 'timeoutMs' | 'retries' | 'locationId'> & { deviceId?: string };

export interface PollOutcome {
  ok: boolean;
  status: DeviceStatus;
  error: string | null;
  interfaces: number;
  pollMs: number;
}

export interface PathInput {
  name: string;
  target: string;
  locationId?: string | null;
  maxHops?: number;
  intervalSeconds?: number;
  enabled?: boolean;
  tags?: Record<string, string>;
  serviceId?: string | null;
  severity?: string;
}

export interface EndpointInput {
  cidr: string;
  name: string;
  kind?: EndpointKind;
  service?: string | null;
  tags?: Record<string, string>;
}

export interface SettingsPatch {
  listenHost?: string;
  collectors?: Partial<Record<CollectorKind, { enabled?: boolean; port?: number }>>;
  trapCommunities?: string[];
  trapEvents?: NetworkSettings['trapEvents'];
  reverseDns?: boolean;
  topConversations?: number;
  retention?: Partial<NetworkSettings['retention']>;
}

export interface TrapParams {
  severity: TrapSeverity[];
  deviceId?: string;
  sourceIp?: string;
  q?: string;
  limit?: number;
}

const r = (range: Range) => ({ from: Math.round(range.from), to: Math.round(range.to) });
const devicePath = (id: string) => `/network/devices/${encodeURIComponent(id)}`;
const pathTestPath = (id: string) => `/network/paths/${encodeURIComponent(id)}`;

export const networkApi = {
  summary: (range: Range) => http.get<NetworkSummary>('/network/summary', r(range)),
  collectors: () => http.get<CollectorStatus[]>('/network/collectors'),
  settings: () => http.get<NetworkSettingsView>('/network/settings'),
  saveSettings: (body: SettingsPatch) => http.put<NetworkSettingsView & { collectors: CollectorStatus[] }>('/network/settings', body),

  top: (range: Range, groupBy: FlowGroupBy, filters: FlowFilterParams, limit = 25) =>
    http.get<FlowTopResponse>('/network/flows/top', { ...r(range), ...filters, groupBy, limit }),
  series: (range: Range, groupBy: FlowGroupBy, metric: FlowMetric, filters: FlowFilterParams, limit = 8) =>
    http.get<FlowSeriesResponse>('/network/flows/series', { ...r(range), ...filters, groupBy, metric, limit }),
  facets: (range: Range) => http.get<FlowFacets>('/network/flows/facets', r(range)),
  ip: (ip: string, range: Range) => http.get<FlowIpDetail>(`/network/flows/ip/${encodeURIComponent(ip)}`, r(range)),
  map: (range: Range, level: NetworkMapResponse['level'], filters: FlowFilterParams, limit = 60) =>
    http.get<NetworkMapResponse>('/network/map', { ...r(range), ...filters, level, limit }),
  dns: (range: Range, limit = 25) => http.get<DnsResponse>('/network/dns', { ...r(range), limit }),

  exporters: () => http.get<NetworkExporter[]>('/network/exporters'),
  renameExporter: (ip: string, name: string | null) => http.patch<NetworkExporter>(`/network/exporters/${encodeURIComponent(ip)}`, { name }),

  profiles: () => http.get<DeviceProfileInfo[]>('/network/profiles'),
  devices: (q: string, status: DeviceStatus[]) => http.get<NetworkDevice[]>('/network/devices', { q, status: status.join(',') }),
  device: (id: string) => http.get<NetworkDeviceDetail>(devicePath(id)),
  createDevice: (body: DeviceInput) => http.post<NetworkDevice>('/network/devices', body),
  testDevice: (body: DeviceTestInput) => http.post<DeviceTestResult>('/network/devices/test', body),
  updateDevice: (id: string, body: Partial<DeviceInput>) => http.patch<NetworkDevice>(devicePath(id), body),
  deleteDevice: (id: string) => http.del(devicePath(id)),
  pollDevice: (id: string) => http.post<{ outcome: PollOutcome; device: NetworkDeviceDetail }>(`${devicePath(id)}/poll`),
  setInterfaceAlerting: (id: string, ifIndex: number, alerting: boolean) =>
    http.patch<NetworkInterface>(`${devicePath(id)}/interfaces/${ifIndex}`, { alerting }),

  traps: (range: Range, p: TrapParams) =>
    http.get<TrapListResponse>('/network/traps', { ...r(range), severity: p.severity.join(','), deviceId: p.deviceId, sourceIp: p.sourceIp, q: p.q, limit: p.limit }),

  discoveries: () => http.get<NetworkDiscovery[]>('/network/discoveries'),
  discovery: (id: string) => http.get<NetworkDiscovery>(`/network/discoveries/${encodeURIComponent(id)}`),
  startDiscovery: (body: { cidr: string; port?: number; community?: string }) => http.post<NetworkDiscovery>('/network/discoveries', body),
  addDiscovered: (id: string, body: { picks: { ip: string; name?: string }[]; intervalSeconds?: number; serviceId?: string | null; tags?: Record<string, string> }) =>
    http.post<{ devices: NetworkDevice[]; discovery: NetworkDiscovery }>(`/network/discoveries/${encodeURIComponent(id)}/add`, body),

  paths: () => http.get<PathTest[]>('/network/paths'),
  path: (id: string, limit?: number) => http.get<PathTestDetail>(pathTestPath(id), { limit }),
  createPath: (body: PathInput) => http.post<PathTest>('/network/paths', body),
  updatePath: (id: string, body: Partial<PathInput>) => http.patch<PathTest>(pathTestPath(id), body),
  deletePath: (id: string) => http.del(pathTestPath(id)),
  runPath: (id: string) => http.post<{ run: PathRun; test: PathTestDetail }>(`${pathTestPath(id)}/run`),

  endpoints: (p: { q?: string; source?: string; kind?: string; limit?: number } = {}) => http.get<NetworkEndpoint[]>('/network/endpoints', p),
  createEndpoint: (body: EndpointInput) => http.post<NetworkEndpoint>('/network/endpoints', body),
  updateEndpoint: (id: string, body: Partial<EndpointInput>) => http.patch<NetworkEndpoint>(`/network/endpoints/${encodeURIComponent(id)}`, body),
  deleteEndpoint: (id: string) => http.del(`/network/endpoints/${encodeURIComponent(id)}`),
};

const notFoundRetry = (count: number, err: unknown) => count < 2 && !(err instanceof ApiError && (err.status === 404 || err.status === 400));

// ---------------------------------------------------------------- queries

export function useNetworkSummary(range: Range) {
  return useQuery({
    queryKey: ['network', 'summary', r(range)],
    queryFn: () => networkApi.summary(range),
    placeholderData: keepPreviousData,
  });
}

export function useCollectors() {
  return useQuery({ queryKey: ['network', 'collectors'], queryFn: networkApi.collectors, refetchInterval: 15_000 });
}

export function useNetworkSettings() {
  return useQuery({ queryKey: ['network', 'settings'], queryFn: networkApi.settings });
}

export function useFlowTop(range: Range, groupBy: FlowGroupBy, filters: FlowFilterParams, limit = 25, enabled = true) {
  return useQuery({
    queryKey: ['network', 'flows', 'top', r(range), groupBy, filters, limit],
    queryFn: () => networkApi.top(range, groupBy, filters, limit),
    placeholderData: keepPreviousData,
    retry: notFoundRetry,
    enabled,
  });
}

export function useFlowSeries(range: Range, groupBy: FlowGroupBy, metric: FlowMetric, filters: FlowFilterParams, limit = 8) {
  return useQuery({
    queryKey: ['network', 'flows', 'series', r(range), groupBy, metric, filters, limit],
    queryFn: () => networkApi.series(range, groupBy, metric, filters, limit),
    placeholderData: keepPreviousData,
    retry: notFoundRetry,
  });
}

export function useFlowFacets(range: Range) {
  return useQuery({
    queryKey: ['network', 'flows', 'facets', r(range)],
    queryFn: () => networkApi.facets(range),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

export function useFlowIp(ip: string | null, range: Range) {
  return useQuery({
    queryKey: ['network', 'flows', 'ip', ip, r(range)],
    queryFn: () => networkApi.ip(ip!, range),
    enabled: Boolean(ip),
    placeholderData: keepPreviousData,
    retry: notFoundRetry,
  });
}

export function useNetworkMap(range: Range, level: NetworkMapResponse['level'], filters: FlowFilterParams, limit = 60) {
  return useQuery({
    queryKey: ['network', 'map', r(range), level, filters, limit],
    queryFn: () => networkApi.map(range, level, filters, limit),
    placeholderData: keepPreviousData,
    retry: notFoundRetry,
  });
}

export function useDns(range: Range, limit = 25) {
  return useQuery({
    queryKey: ['network', 'dns', r(range), limit],
    queryFn: () => networkApi.dns(range, limit),
    placeholderData: keepPreviousData,
  });
}

export function useExporters() {
  return useQuery({ queryKey: ['network', 'exporters'], queryFn: networkApi.exporters, refetchInterval: 60_000 });
}

export function useDeviceProfiles() {
  return useQuery({ queryKey: ['network', 'profiles'], queryFn: networkApi.profiles, staleTime: Infinity });
}

export function useDevices(q: string, status: DeviceStatus[]) {
  return useQuery({
    queryKey: ['network', 'devices', q, status],
    queryFn: () => networkApi.devices(q, status),
    placeholderData: keepPreviousData,
    refetchInterval: REFRESH_MS,
  });
}

export function useDevice(id: string | undefined) {
  return useQuery({
    queryKey: ['network', 'device', id],
    queryFn: () => networkApi.device(id!),
    enabled: Boolean(id),
    refetchInterval: 15_000,
    retry: notFoundRetry,
  });
}

export function useTraps(range: Range, p: TrapParams) {
  return useQuery({
    queryKey: ['network', 'traps', r(range), p],
    queryFn: () => networkApi.traps(range, p),
    placeholderData: keepPreviousData,
  });
}

export function useDiscoveries() {
  return useQuery({
    queryKey: ['network', 'discoveries'],
    queryFn: networkApi.discoveries,
    // Poll quickly while a scan is running.
    refetchInterval: (q) => (q.state.data?.some((d) => d.status === 'running') ? 1_500 : 60_000),
  });
}

export function usePathTests() {
  return useQuery({ queryKey: ['network', 'paths'], queryFn: networkApi.paths, refetchInterval: REFRESH_MS });
}

export function usePathTest(id: string | undefined, limit = 100) {
  return useQuery({
    queryKey: ['network', 'path', id, limit],
    queryFn: () => networkApi.path(id!, limit),
    enabled: Boolean(id),
    refetchInterval: REFRESH_MS,
    retry: notFoundRetry,
  });
}

export function useEndpoints(q: string) {
  return useQuery({
    queryKey: ['network', 'endpoints', q],
    queryFn: () => networkApi.endpoints({ q: q || undefined, limit: 1000 }),
    placeholderData: keepPreviousData,
  });
}

// ---------------------------------------------------------------- mutations

export function useSaveSettings(onDone?: () => void) {
  return useAction((body: SettingsPatch) => networkApi.saveSettings(body), {
    invalidate: [['network', 'settings'], ['network', 'collectors'], ['network', 'summary']],
    success: 'Network settings saved',
    onSuccess: onDone,
  });
}

export function useRenameExporter(onDone?: () => void) {
  return useAction((v: { ip: string; name: string | null }) => networkApi.renameExporter(v.ip, v.name), {
    invalidate: ['network'],
    success: (e) => (e.name ? `Exporter renamed to ${e.name}` : 'Exporter name cleared'),
    onSuccess: onDone,
  });
}

export function useCreateDevice(onDone?: (d: NetworkDevice) => void) {
  return useAction((body: DeviceInput) => networkApi.createDevice(body), {
    invalidate: ['network'],
    success: (d) => `${d.name} added; polling every ${d.intervalSeconds}s`,
    onSuccess: onDone,
  });
}

export function useUpdateDevice(id: string, onDone?: () => void) {
  return useAction((body: Partial<DeviceInput>) => networkApi.updateDevice(id, body), {
    invalidate: ['network'],
    success: 'Device saved',
    onSuccess: onDone,
  });
}

export function useTestDevice() {
  return useAction((body: DeviceTestInput) => networkApi.testDevice(body), { silent: true });
}

export function useDeleteDevice(onDone?: () => void) {
  const qc = useQueryClient();
  return useAction((d: { id: string; name: string }) => networkApi.deleteDevice(d.id), {
    invalidate: [['network', 'devices'], ['network', 'summary']],
    success: (_r, d) => `${d.name} deleted`,
    onSuccess: (_r, d) => {
      void qc.invalidateQueries({ queryKey: ['network', 'device', d.id], refetchType: 'none' });
      onDone?.();
    },
  });
}

export function usePollDevice(id: string) {
  const qc = useQueryClient();
  return useAction(() => networkApi.pollDevice(id), {
    invalidate: [['network', 'devices'], ['network', 'summary']],
    success: (res) => (res.outcome.ok ? `Polled ${res.outcome.interfaces} interfaces in ${Math.round(res.outcome.pollMs)}ms` : undefined),
    onSuccess: (res) => {
      qc.setQueryData(['network', 'device', id], res.device);
      if (!res.outcome.ok) toast.error(`Poll failed: ${res.outcome.error ?? 'no response'}`);
    },
  });
}

export function useInterfaceAlerting(deviceId: string) {
  return useAction((v: { ifIndex: number; alerting: boolean }) => networkApi.setInterfaceAlerting(deviceId, v.ifIndex, v.alerting), {
    invalidate: [['network', 'device', deviceId], ['network', 'devices']],
    success: (i) => `${i.name || `Interface ${i.ifIndex}`}: alerts ${i.alerting ? 'on' : 'off'}`,
  });
}

export function useStartDiscovery(onDone?: (d: NetworkDiscovery) => void) {
  return useAction((body: { cidr: string; port?: number; community?: string; locationId?: string | null }) => networkApi.startDiscovery(body), {
    invalidate: [['network', 'discoveries']],
    success: (d) => `Scanning ${d.total} addresses in ${d.cidr}`,
    onSuccess: onDone,
  });
}

export function useAddDiscovered(id: string, onDone?: () => void) {
  return useAction((body: Parameters<typeof networkApi.addDiscovered>[1]) => networkApi.addDiscovered(id, body), {
    invalidate: ['network'],
    success: (res) => `Added ${res.devices.length} device${res.devices.length === 1 ? '' : 's'}`,
    onSuccess: onDone,
  });
}

export function useCreatePath(onDone?: (t: PathTest) => void) {
  return useAction((body: PathInput) => networkApi.createPath(body), {
    invalidate: [['network', 'paths'], ['network', 'summary']],
    success: (t) => `Path test ${t.name} created`,
    onSuccess: onDone,
  });
}

export function useUpdatePath(id: string, onDone?: () => void) {
  return useAction((body: Partial<PathInput>) => networkApi.updatePath(id, body), {
    invalidate: [['network', 'paths'], ['network', 'path', id], ['network', 'summary']],
    success: 'Path test saved',
    onSuccess: onDone,
  });
}

export function useDeletePath(onDone?: () => void) {
  const qc = useQueryClient();
  return useAction((t: { id: string; name: string }) => networkApi.deletePath(t.id), {
    invalidate: [['network', 'paths'], ['network', 'summary']],
    success: (_r, t) => `${t.name} deleted`,
    onSuccess: (_r, t) => {
      void qc.invalidateQueries({ queryKey: ['network', 'path', t.id], refetchType: 'none' });
      onDone?.();
    },
  });
}

export function useRunPath(id: string) {
  const qc = useQueryClient();
  return useAction(() => networkApi.runPath(id), {
    invalidate: [['network', 'paths'], ['network', 'summary']],
    success: (res) => (res.run.reached ? `Reached ${res.test.target} in ${res.run.hopCount} hops` : `${res.test.target} was not reached`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['network', 'path', id] }),
  });
}

export function useCreateEndpoint(onDone?: () => void) {
  return useAction((body: EndpointInput) => networkApi.createEndpoint(body), {
    invalidate: ['network'],
    success: (e) => `${e.cidr} labelled ${e.name}`,
    onSuccess: onDone,
  });
}

export function useUpdateEndpoint(onDone?: () => void) {
  return useAction((v: { id: string; body: Partial<EndpointInput> }) => networkApi.updateEndpoint(v.id, v.body), {
    invalidate: ['network'],
    success: 'Label saved',
    onSuccess: onDone,
  });
}

export function useDeleteEndpoint() {
  return useAction((e: { id: string; cidr: string }) => networkApi.deleteEndpoint(e.id), {
    invalidate: ['network'],
    success: (_r, e) => `Label for ${e.cidr} deleted`,
  });
}
