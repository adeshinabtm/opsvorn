import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type {
  CloudChange,
  CloudMapRule,
  CloudMapSummary,
  CollectSummary,
  DiagramConfig,
  EstimateResponse,
  HostMetric,
  ImpactResponse,
  MapResponse,
  MapView,
  OverlayKind,
  PlannedResource,
  ResourceDetailResponse,
  ResourceListResponse,
  RuleConfig,
  RuleHit,
  RuleKind,
  SavedDiagram,
  SourceStatus,
} from '@shared/cloudmap';
import { http } from '../../lib/api';

export interface TimelineDay {
  day: string;
  created: number;
  changed: number;
  deleted: number;
}

export interface ChangesPage {
  changes: CloudChange[];
  /** Cursor of the next page (null: last page). */
  next: string | null;
}

export interface InventoryItem {
  id: string;
  name: string;
  resources: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** An uploaded inventory: the same shape as the JSON graph export. */
export interface InventoryData {
  resources: unknown[];
  edges?: unknown[];
}

export interface ResourceFilters {
  provider?: string[];
  category?: string[];
  type?: string[];
  region?: string[];
  account?: string[];
  owner?: string[];
  service?: string[];
  /** `key:value` (or `key` for any value). */
  tag?: string[];
  untagged?: boolean;
  noOwner?: boolean;
}

export interface MapQuery extends ResourceFilters {
  view: MapView;
  groupBy?: string[];
  preset?: string;
  overlays?: OverlayKind[];
  metric?: HostMetric;
  /** Past snapshot (epoch ms); unset for the live map. */
  at?: number;
  expand?: string[];
  workloads?: boolean;
  focus?: string;
  changeHours?: number;
}

export interface ResourceQuery extends ResourceFilters {
  q?: string;
  at?: number;
  deleted?: boolean;
  sort?: 'name' | 'type' | 'changed' | 'created';
  limit?: number;
  offset?: number;
}

export interface ChangeFilters {
  resource?: string;
  action?: string[];
  provider?: string[];
  type?: string[];
  q?: string;
}

export interface RuleBody {
  name: string;
  enabled?: boolean;
  kind: RuleKind;
  config?: RuleConfig;
  serviceId?: string | null;
  channelIds?: string[];
  severity?: CloudMapRule['severity'];
}

export interface DiagramBody {
  name: string;
  description?: string;
  config: DiagramConfig;
}

type Param = string | number | boolean | null | undefined | string[];

/** A query string; lists become repeated keys (`tag=a:b&tag=c:d`), false and empty values are left out. */
export function toQueryString(params: Record<string, Param>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    if (Array.isArray(v)) for (const x of v) p.append(k, x);
    else p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

const filterParams = (f: ResourceFilters): Record<string, Param> => ({
  provider: f.provider,
  category: f.category,
  type: f.type,
  region: f.region,
  account: f.account,
  owner: f.owner,
  service: f.service,
  tag: f.tag,
  untagged: f.untagged,
  noOwner: f.noOwner,
});

export const mapParams = (q: MapQuery): Record<string, Param> => ({
  view: q.view,
  ...filterParams(q),
  groupBy: q.groupBy?.length ? q.groupBy.join(',') : undefined,
  preset: q.groupBy?.length ? undefined : q.preset,
  overlays: q.overlays?.length ? q.overlays.join(',') : undefined,
  metric: q.metric,
  at: q.at,
  expand: q.expand,
  workloads: q.workloads === undefined ? undefined : q.workloads ? 'true' : 'false',
  focus: q.focus,
  changeHours: q.changeHours,
});

/** Download link of the JSON graph export (resources, edges and the filters). */
export const exportJsonHref = (f: ResourceFilters & { at?: number; q?: string }) => `/api/v1/cloud-map/export${toQueryString({ ...filterParams(f), q: f.q, at: f.at })}`;

export const cloudMapApi = {
  summary: () => http.get<CloudMapSummary>('/cloud-map/summary'),
  sources: () => http.get<{ sources: SourceStatus[] }>('/cloud-map/sources').then((r) => r.sources),
  map: (q: MapQuery) => http.get<MapResponse>(`/cloud-map/map${toQueryString(mapParams(q))}`),
  resources: (q: ResourceQuery) => http.get<ResourceListResponse>(`/cloud-map/resources${toQueryString({ ...filterParams(q), q: q.q, at: q.at, deleted: q.deleted, sort: q.sort, limit: q.limit, offset: q.offset })}`),
  resource: (id: string) => http.get<ResourceDetailResponse>(`/cloud-map/resource${toQueryString({ id })}`),
  impact: (id: string) => http.get<ImpactResponse>(`/cloud-map/impact${toQueryString({ id })}`),
  timeline: (days: number) => http.get<{ days: TimelineDay[]; historyFrom: string | null }>(`/cloud-map/timeline?days=${days}`),
  changes: (f: ChangeFilters, cursor: string | null, limit = 50) =>
    http.get<ChangesPage>(`/cloud-map/changes${toQueryString({ resource: f.resource, action: f.action, provider: f.provider, type: f.type, q: f.q, cursor, limit })}`),
  collect: () => http.post<CollectSummary>('/cloud-map/collect'),
  rules: () => http.get<{ rules: CloudMapRule[] }>('/cloud-map/rules').then((r) => r.rules),
  createRule: (b: RuleBody) => http.post<CloudMapRule>('/cloud-map/rules', b),
  updateRule: (id: string, b: Partial<RuleBody>) => http.patch<CloudMapRule>(`/cloud-map/rules/${id}`, b),
  deleteRule: (id: string) => http.del(`/cloud-map/rules/${id}`),
  previewRule: (b: RuleBody) => http.post<{ hits: RuleHit[] }>('/cloud-map/rules/preview', b),
  testRule: (id: string) => http.post<{ hits: RuleHit[] }>(`/cloud-map/rules/${id}/test`),
  runRule: (id: string) => http.post<{ fired: number; rule: CloudMapRule }>(`/cloud-map/rules/${id}/run`),
  diagrams: () => http.get<{ diagrams: SavedDiagram[] }>('/cloud-map/diagrams').then((r) => r.diagrams),
  diagram: (id: string) => http.get<SavedDiagram>(`/cloud-map/diagrams/${id}`),
  createDiagram: (b: DiagramBody) => http.post<SavedDiagram>('/cloud-map/diagrams', b),
  updateDiagram: (id: string, b: Partial<DiagramBody>) => http.patch<SavedDiagram>(`/cloud-map/diagrams/${id}`, b),
  deleteDiagram: (id: string) => http.del(`/cloud-map/diagrams/${id}`),
  estimate: (b: { resourceIds?: string[]; planned?: PlannedResource[] }) => http.post<EstimateResponse>('/cloud-map/estimate/evaluate', b),
  inventories: () => http.get<{ fixtures: InventoryItem[] }>('/cloud-map/fixtures').then((r) => r.fixtures),
  inventory: (id: string) => http.get<InventoryItem & { data: InventoryData }>(`/cloud-map/fixtures/${id}`),
  createInventory: (b: { name: string; enabled?: boolean; data: unknown }) => http.post<{ id: string; collected: CollectSummary }>('/cloud-map/fixtures', b),
  updateInventory: (id: string, b: { name?: string; enabled?: boolean; data?: unknown }) => http.patch<{ ok: boolean; collected: CollectSummary }>(`/cloud-map/fixtures/${id}`, b),
  deleteInventory: (id: string) => http.del<{ ok: boolean; collected: CollectSummary }>(`/cloud-map/fixtures/${id}`),
};

export const useCloudSummary = () => useQuery({ queryKey: ['cloud-map', 'summary'], queryFn: cloudMapApi.summary, refetchInterval: 60_000 });
export const useSources = () => useQuery({ queryKey: ['cloud-map', 'sources'], queryFn: cloudMapApi.sources, refetchInterval: 30_000 });

export const useCloudMap = (q: MapQuery, enabled = true) =>
  useQuery({
    queryKey: ['cloud-map', 'map', q],
    queryFn: () => cloudMapApi.map(q),
    placeholderData: keepPreviousData,
    enabled,
    // The live map follows collections; a past snapshot never changes.
    refetchInterval: q.at === undefined ? 60_000 : false,
  });

export const useResources = (q: ResourceQuery) =>
  useQuery({ queryKey: ['cloud-map', 'resources', q], queryFn: () => cloudMapApi.resources(q), placeholderData: keepPreviousData });

export const useResourceDetail = (id: string | null) =>
  useQuery({ queryKey: ['cloud-map', 'resource', id], queryFn: () => cloudMapApi.resource(id!), enabled: Boolean(id) });

export const useImpact = (id: string | null, enabled: boolean) =>
  useQuery({ queryKey: ['cloud-map', 'impact', id], queryFn: () => cloudMapApi.impact(id!), enabled: Boolean(id) && enabled });

export const useTimeline = (days = 30) => useQuery({ queryKey: ['cloud-map', 'timeline', days], queryFn: () => cloudMapApi.timeline(days), refetchInterval: 5 * 60_000 });

export const useChanges = (f: ChangeFilters) =>
  useInfiniteQuery({
    queryKey: ['cloud-map', 'changes', f],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => cloudMapApi.changes(f, pageParam),
    getNextPageParam: (last) => last.next,
    placeholderData: keepPreviousData,
  });

export const useRules = () => useQuery({ queryKey: ['cloud-map', 'rules'], queryFn: cloudMapApi.rules });
export const useDiagrams = () => useQuery({ queryKey: ['cloud-map', 'diagrams'], queryFn: cloudMapApi.diagrams });
export const useDiagram = (id: string | undefined) => useQuery({ queryKey: ['cloud-map', 'diagram', id], queryFn: () => cloudMapApi.diagram(id!), enabled: Boolean(id) });
export const useInventories = () => useQuery({ queryKey: ['cloud-map', 'inventories'], queryFn: cloudMapApi.inventories });
