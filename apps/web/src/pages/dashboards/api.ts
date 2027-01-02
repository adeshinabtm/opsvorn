import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { Dashboard, DashboardInput, DashboardSummary, Powerpack, PowerpackInput, PowerpackSummary, VariableValue, VariableValues, Widget } from '@shared/dashboards';
import type { QueryRequest, QueryResponse, QuerySource } from '@shared/query';
import { http } from '../../lib/api';

/** One log line from the logs team's search API (`POST /logs/search`). */
export interface LogEntry {
  id: string;
  timestamp: string;
  status: string;
  service: string;
  host: string;
  source: string;
  env: string;
  message: string;
  attributes: Record<string, unknown>;
  tags: string[];
  traceId: string | null;
  spanId: string | null;
}

export interface LogSearchRequest {
  query?: string;
  from: number;
  to: number;
  limit: number;
  sort?: 'desc' | 'asc';
}

export interface LogSearchResponse {
  logs: LogEntry[];
  nextCursor: string | null;
}

/** Data of a widget type that does not run telemetry queries, computed on the server by its runner. */
export interface CustomWidgetDataRequest {
  widget: Widget;
  from: number;
  to: number;
  values: VariableValues;
}

export interface VariableValuesRequest {
  source: QuerySource;
  tag: string;
  metric?: string;
  q?: string;
  from?: number;
  to?: number;
}

export const dashboardsApi = {
  list: () => http.get<{ dashboards: DashboardSummary[] }>('/dashboards'),
  get: (id: string) => http.get<Dashboard>(`/dashboards/${id}`),
  create: (body: DashboardInput) => http.post<Dashboard>('/dashboards', body),
  update: (id: string, body: DashboardInput & { updatedAt: string }) => http.put<Dashboard>(`/dashboards/${id}`, body),
  remove: (id: string) => http.del(`/dashboards/${id}`),
  clone: (id: string) => http.post<Dashboard>(`/dashboards/${id}/clone`),
  import: (body: unknown) => http.post<Dashboard>('/dashboards/import', body),
  variableValues: (q: VariableValuesRequest) =>
    http.get<{ values: VariableValue[]; warnings: string[] }>('/dashboards/variable-values', { ...q }),
  query: (req: QueryRequest, signal?: AbortSignal) => http.post<QueryResponse>('/telemetry/query', req, signal),
  logs: (req: LogSearchRequest, signal?: AbortSignal) => http.post<LogSearchResponse>('/logs/search', req, signal),
  widgetData: (req: CustomWidgetDataRequest, signal?: AbortSignal) => http.post<{ data: unknown }>('/dashboards/widget-data', req, signal).then((r) => r.data),
};

/**
 * Where widgets fetch their data. Without a provider they use the signed-in APIs above; public shared
 * dashboards and report renders provide overrides that call their own endpoints instead.
 */
export interface WidgetDataSource {
  /** Distinguishes this source's cached results from the signed-in ones (e.g. `share:<link id>`). */
  key: string;
  query?: (req: QueryRequest, signal?: AbortSignal) => Promise<QueryResponse>;
  logs?: (req: LogSearchRequest, signal?: AbortSignal) => Promise<LogSearchResponse>;
  custom?: (req: CustomWidgetDataRequest, signal?: AbortSignal) => Promise<unknown>;
  /** The whole card of widgets that read the workspace's own pages, also inside groups; null for others. */
  card?: (widget: Widget) => ReactNode;
}

const WidgetDataContext = createContext<WidgetDataSource | null>(null);

export function WidgetDataProvider({ source, children }: { source: WidgetDataSource; children?: ReactNode }) {
  return createElement(WidgetDataContext.Provider, { value: source }, children);
}

export const useWidgetSource = () => useContext(WidgetDataContext);

/** Query key of a widget fetch: unchanged without a provider, scoped to the provider's key with one. */
const widgetKey = (name: string, source: WidgetDataSource | null, req: unknown) => (source ? [name, source.key, req] : [name, req]);

/** Client errors (bad query, missing endpoint) will not fix themselves: don't retry them. */
export const dashboardKeys = {
  list: ['dashboards'] as const,
  one: (id: string) => ['dashboard', id] as const,
};

export const powerpacksApi = {
  list: () => http.get<{ powerpacks: PowerpackSummary[] }>('/powerpacks'),
  get: (id: string) => http.get<Powerpack>(`/powerpacks/${id}`),
  create: (body: PowerpackInput) => http.post<Powerpack>('/powerpacks', body),
  update: (id: string, body: PowerpackInput & { updatedAt: string }) => http.put<Powerpack>(`/powerpacks/${id}`, body),
  /** Dashboards that use it keep its widgets as their own; the answer says how many those are. */
  remove: (id: string) => http.del<{ dashboards: number }>(`/powerpacks/${id}`),
};

export const powerpackKeys = {
  list: ['powerpacks'] as const,
  one: (id: string) => ['powerpack', id] as const,
};

export function usePowerpacks() {
  return useQuery({ queryKey: powerpackKeys.list, queryFn: powerpacksApi.list, select: (r) => r.powerpacks });
}

export function usePowerpack(id: string | undefined) {
  return useQuery({ queryKey: powerpackKeys.one(id ?? ''), queryFn: () => powerpacksApi.get(id!), enabled: Boolean(id) });
}

export function useDashboards() {
  return useQuery({ queryKey: dashboardKeys.list, queryFn: dashboardsApi.list, select: (r) => r.dashboards });
}

export function useDashboard(id: string | undefined) {
  return useQuery({ queryKey: dashboardKeys.one(id ?? ''), queryFn: () => dashboardsApi.get(id!), enabled: Boolean(id) });
}

/** A data widget's series; null skips the request (e.g. an unfinished query in the editor). */
export function useWidgetQuery(req: QueryRequest | null) {
  const source = useContext(WidgetDataContext);
  return useQuery({
    queryKey: widgetKey('dashboard-widget', source, req),
    queryFn: ({ signal }) => (source?.query ?? dashboardsApi.query)(req!, signal),
    enabled: req !== null,
    placeholderData: keepPreviousData,
  });
}

export function useLogSearch(req: LogSearchRequest | null) {
  const source = useContext(WidgetDataContext);
  return useQuery({
    queryKey: widgetKey('dashboard-logs', source, req),
    queryFn: ({ signal }) => (source?.logs ?? dashboardsApi.logs)(req!, signal),
    enabled: req !== null,
    placeholderData: keepPreviousData,
  });
}

/** Data of a widget type with a server-side runner (`T` is that runner's result); null skips the request. */
export function useCustomWidgetData<T = unknown>(req: CustomWidgetDataRequest | null) {
  const source = useContext(WidgetDataContext);
  return useQuery({
    queryKey: widgetKey('dashboard-widget-data', source, req),
    queryFn: ({ signal }) => (source?.custom ?? dashboardsApi.widgetData)(req!, signal) as Promise<T>,
    enabled: req !== null,
  });
}

export function useVariableValues(req: VariableValuesRequest | null) {
  return useQuery({
    queryKey: ['dashboard-variable-values', req],
    queryFn: () => dashboardsApi.variableValues(req!),
    enabled: req !== null,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}
