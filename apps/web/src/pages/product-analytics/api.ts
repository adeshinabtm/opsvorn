// Client and TanStack Query hooks for the product analytics API (/api/v1/analytics).
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError, http, type Query } from '../../lib/api';
import type {
  AnalyticsEventRow,
  AnalyticsImportFormat,
  AnalyticsImportResult,
  AnalyticsMonitor,
  AnalyticsOverview,
  AnalyticsSegment,
  AnalyticsSettings,
  AnalyticsSource,
  EventDef,
  ExperimentResult,
  FunnelPerson,
  FunnelResult,
  InsightResult,
  LiveEvent,
  MonitorEvaluation,
  MonitorState,
  PathsResult,
  PersonProfile,
  PersonSummary,
  PropDef,
  RetentionResult,
  SavedAnalysis,
  SavedKind,
  SegmentDefinition,
  SegmentDetail,
  WhyResult,
} from '../../../../server/src/telemetry/analytics/types';

export type * from '../../../../server/src/telemetry/analytics/types';

/** Relative ranges the API understands (`range`), newest data last. */
export const RANGES = ['24h', '7d', '14d', '30d', '90d', '180d'] as const;
export type RangeKey = (typeof RANGES)[number];

/** Analysis bodies as the pages hold them: `range` instead of absolute times. */
export type Ranged<T> = Omit<T, 'from' | 'to'> & { range?: RangeKey; from?: number; to?: number };

export type MonitorInput = Omit<
  AnalyticsMonitor,
  'id' | 'kind' | 'state' | 'lastValue' | 'lastBaseline' | 'lastSample' | 'lastEvaluatedAt' | 'lastTriggeredAt' | 'lastError' | 'createdAt' | 'updatedAt'
>;
export type MonitorDetail = AnalyticsMonitor & {
  history: Array<{ ts: string; value: number | null; baseline: number | null; sample: number; state: MonitorState }>;
};
export type MonitorPreviewPoint = { ts: string } & MonitorEvaluation;
export interface AnalyticsGroup {
  groupId: string;
  name: string | null;
  properties: Record<string, unknown>;
  members: number;
  firstSeen: string;
  lastSeen: string;
}
export interface SourceTestResult {
  success: boolean;
  accepted: number;
  stored: number;
  duplicates: number;
}

const enc = encodeURIComponent;

/** Sends one chunk of an export file (JSON lines) to the history import. */
async function importChunk(body: string, q: { format: AnalyticsImportFormat; sourceId?: string | null }): Promise<AnalyticsImportResult> {
  const qs = new URLSearchParams({ format: q.format });
  if (q.sourceId) qs.set('sourceId', q.sourceId);
  let res: Response;
  try {
    res = await fetch(`/api/v1/analytics/import?${qs}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/x-ndjson', accept: 'application/json' },
      body,
    });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  const data = (await res.json().catch(() => null)) as (AnalyticsImportResult & { error?: string; message?: string }) | null;
  if (!res.ok || !data) throw new ApiError(res.status, data?.error ?? data?.message ?? `Import failed (${res.status})`);
  return data;
}

export const analyticsApi = {
  overview: () => http.get<AnalyticsOverview>('/analytics/overview'),
  live: (q: Query) => http.get<{ events: LiveEvent[] }>('/analytics/events/live', q),
  insight: (body: unknown) => http.post<InsightResult>('/analytics/insights', body),
  funnel: (body: unknown) => http.post<FunnelResult>('/analytics/funnels', body),
  why: (body: unknown) => http.post<WhyResult>('/analytics/funnels/why', body),
  funnelPersons: (body: unknown) => http.post<{ persons: FunnelPerson[]; total: number }>('/analytics/funnels/persons', body),
  retention: (body: unknown) => http.post<RetentionResult>('/analytics/retention', body),
  paths: (body: unknown) => http.post<PathsResult>('/analytics/paths', body),
  experiment: (body: unknown) => http.post<ExperimentResult>('/analytics/experiments', body),
  users: (q: Query) => http.get<{ total: number; users: PersonSummary[] }>('/analytics/users', q),
  user: (id: string) => http.get<PersonProfile>(`/analytics/users/${enc(id)}`),
  userEvents: (id: string, q: Query) => http.get<{ events: AnalyticsEventRow[] }>(`/analytics/users/${enc(id)}/events`, q),
  groups: (q: Query) => http.get<{ groups: AnalyticsGroup[] }>('/analytics/groups', q),
  eventDefs: (q: Query = {}) => http.get<{ events: EventDef[] }>('/analytics/defs/events', q),
  propDefs: (q: Query = {}) => http.get<{ properties: PropDef[] }>('/analytics/defs/properties', q),
  propValues: (q: Query) => http.get<{ values: Array<{ value: string; count: number }> }>('/analytics/defs/values', q),
  patchEventDef: (body: { name: string; description?: string; verified?: boolean; hidden?: boolean; tags?: string[] }) =>
    http.patch<EventDef>('/analytics/defs/events', body),
  patchPropDef: (body: { scope: PropDef['scope']; event?: string | null; key: string; description?: string; hidden?: boolean }) =>
    http.patch<{ properties: PropDef[] }>('/analytics/defs/properties', body),
  segments: () => http.get<{ segments: AnalyticsSegment[] }>('/analytics/segments'),
  segment: (id: string) => http.get<SegmentDetail>(`/analytics/segments/${enc(id)}`),
  previewSegment: (definition: SegmentDefinition) =>
    http.post<{ size: number; total: number; sample: PersonSummary[] }>('/analytics/segments/preview', { definition }),
  createSegment: (body: { name: string; description?: string; definition: SegmentDefinition }) => http.post<AnalyticsSegment>('/analytics/segments', body),
  updateSegment: (id: string, body: { name?: string; description?: string; definition?: SegmentDefinition }) =>
    http.patch<AnalyticsSegment>(`/analytics/segments/${enc(id)}`, body),
  deleteSegment: (id: string) => http.del(`/analytics/segments/${enc(id)}`),
  saved: (q: Query = {}) => http.get<{ saved: SavedAnalysis[] }>('/analytics/saved', q),
  savedOne: (id: string) => http.get<SavedAnalysis>(`/analytics/saved/${enc(id)}`),
  createSaved: (body: { kind: SavedKind; name: string; description?: string; query: Record<string, unknown>; pinned?: boolean }) =>
    http.post<SavedAnalysis>('/analytics/saved', body),
  updateSaved: (id: string, body: { name?: string; description?: string; query?: Record<string, unknown>; pinned?: boolean }) =>
    http.patch<SavedAnalysis>(`/analytics/saved/${enc(id)}`, body),
  deleteSaved: (id: string) => http.del(`/analytics/saved/${enc(id)}`),
  monitors: () => http.get<{ monitors: AnalyticsMonitor[] }>('/analytics/monitors'),
  monitor: (id: string) => http.get<MonitorDetail>(`/analytics/monitors/${enc(id)}`),
  previewMonitor: (body: MonitorInput) => http.post<{ points: MonitorPreviewPoint[] }>('/analytics/monitors/preview', body),
  createMonitor: (body: MonitorInput) => http.post<AnalyticsMonitor>('/analytics/monitors', body),
  updateMonitor: (id: string, body: Partial<MonitorInput>) => http.patch<AnalyticsMonitor>(`/analytics/monitors/${enc(id)}`, body),
  deleteMonitor: (id: string) => http.del(`/analytics/monitors/${enc(id)}`),
  evaluateMonitor: (id: string) => http.post<{ monitor: AnalyticsMonitor; evaluation: MonitorEvaluation | null }>(`/analytics/monitors/${enc(id)}/evaluate`),
  sources: () => http.get<{ sources: AnalyticsSource[] }>('/analytics/sources'),
  createSource: (body: { name: string; kind: AnalyticsSource['kind']; allowedOrigins?: string[] }) => http.post<AnalyticsSource>('/analytics/sources', body),
  updateSource: (id: string, body: Partial<Pick<AnalyticsSource, 'name' | 'kind' | 'allowedOrigins' | 'enabled'>>) =>
    http.patch<AnalyticsSource>(`/analytics/sources/${enc(id)}`, body),
  rotateSource: (id: string) => http.post<AnalyticsSource>(`/analytics/sources/${enc(id)}/rotate`),
  deleteSource: (id: string) => http.del(`/analytics/sources/${enc(id)}`),
  testSource: (id: string) => http.post<SourceTestResult>(`/analytics/sources/${enc(id)}/test`),
  settings: () => http.get<AnalyticsSettings>('/analytics/settings'),
  saveSettings: (body: { bridge: Partial<AnalyticsSettings['bridge']> }) => http.put<AnalyticsSettings>('/analytics/settings', body),
  resetBridge: () => http.post<{ success: boolean }>('/analytics/settings/bridge/reset'),
  importChunk,
  /** RUM apps, for the bridge's exclusion list. */
  rumApps: () => http.get<{ apps: Array<{ id: string; name: string; service: string; env: string }> }>('/rum/apps'),
};

const ranged = { placeholderData: keepPreviousData, refetchOnWindowFocus: false, retry: false } as const;

/** Runs an analysis whenever its body changes (the body is the query key). */
export function useAnalysis<T>(name: string, fn: (body: unknown) => Promise<T>, body: unknown, enabled = true) {
  return useQuery({ queryKey: ['analytics', name, body], queryFn: () => fn(body), enabled, ...ranged });
}

export const useOverview = () => useQuery({ queryKey: ['analytics', 'overview'], queryFn: analyticsApi.overview, refetchInterval: 60_000 });
export const useEventDefs = (includeHidden = false) =>
  useQuery({ queryKey: ['analytics', 'defs', 'events', includeHidden], queryFn: () => analyticsApi.eventDefs(includeHidden ? { hidden: 'true' } : {}), staleTime: 60_000 });
export const usePropDefs = (scope: 'event' | 'user', event?: string) =>
  useQuery({
    queryKey: ['analytics', 'defs', 'props', scope, event ?? ''],
    queryFn: () => analyticsApi.propDefs({ scope, event }),
    staleTime: 60_000,
  });
export const useSegments = () => useQuery({ queryKey: ['analytics', 'segments'], queryFn: analyticsApi.segments, staleTime: 30_000 });
export const useSaved = () => useQuery({ queryKey: ['analytics', 'saved'], queryFn: () => analyticsApi.saved() });
export const useAnalyticsMonitors = () => useQuery({ queryKey: ['analytics', 'monitors'], queryFn: analyticsApi.monitors, refetchInterval: 30_000 });
export const useAnalyticsMonitor = (id: string | undefined) =>
  useQuery({ queryKey: ['analytics', 'monitor', id], queryFn: () => analyticsApi.monitor(id!), enabled: Boolean(id), refetchInterval: 30_000 });
export const useSources = () => useQuery({ queryKey: ['analytics', 'sources'], queryFn: analyticsApi.sources, refetchInterval: 15_000 });
export const useAnalyticsSettings = () => useQuery({ queryKey: ['analytics', 'settings'], queryFn: analyticsApi.settings });
