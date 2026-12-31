import { useCallback, useEffect, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { api, errorMessage } from './api';
import { toast } from './toast';

type KeySpec = string | QueryKey;

export interface ActionOptions<TVars, TData> {
  /** Query key prefixes to invalidate on success (strings are shorthand for a one-element key). */
  invalidate?: KeySpec[] | ((data: TData, vars: TVars) => KeySpec[]);
  /** Toast shown on success. */
  success?: string | ((data: TData, vars: TVars) => string | undefined);
  onSuccess?: (data: TData, vars: TVars) => void;
  onError?: (err: unknown, vars: TVars) => void;
  /** Suppress the default error toast. */
  silent?: boolean;
}

/** useMutation with cache invalidation and success/error toasts wired in. */
export function useAction<TVars = void, TData = unknown>(fn: (vars: TVars) => Promise<TData>, opts: ActionOptions<TVars, TData> = {}) {
  const qc = useQueryClient();
  return useMutation<TData, Error, TVars>({
    mutationFn: fn,
    onSuccess: (data, vars) => {
      const keys = typeof opts.invalidate === 'function' ? opts.invalidate(data, vars) : (opts.invalidate ?? []);
      for (const k of keys) void qc.invalidateQueries({ queryKey: typeof k === 'string' ? [k] : k });
      const msg = typeof opts.success === 'function' ? opts.success(data, vars) : opts.success;
      if (msg) toast.success(msg);
      opts.onSuccess?.(data, vars);
    },
    onError: (err, vars) => {
      if (!opts.silent) toast.error(errorMessage(err));
      opts.onError?.(err, vars);
    },
  });
}

// ------------------------------------------------------------------ queries

export const useOverview = () => useQuery({ queryKey: ['overview'], queryFn: api.overview, refetchInterval: 60_000 });

/** Looks up the names of monitors by id (undefined until they are loaded). */
export function useMonitorName(enabled = true) {
  const { data } = useQuery({ queryKey: ['monitors'], queryFn: api.monitors, enabled });
  return useCallback((id: string) => data?.find((m) => m.id === id)?.name, [data]);
}
export const useMonitors = () => useQuery({ queryKey: ['monitors'], queryFn: api.monitors, refetchInterval: 60_000 });
export const useMonitor = (id: string | undefined) =>
  useQuery({ queryKey: ['monitor', id], queryFn: () => api.monitor(id!), enabled: Boolean(id), refetchInterval: 60_000 });
export const useMonitorResults = (id: string, params: { limit?: number; location?: string; status?: string }) =>
  useQuery({
    queryKey: ['monitor', id, 'results', params],
    queryFn: () => api.monitorResults(id, params),
    placeholderData: keepPreviousData,
  });
export const useMonitorEvents = (id: string) => useQuery({ queryKey: ['monitor', id, 'events'], queryFn: () => api.monitorEvents(id, 50) });
export const useMonitorTimeseries = (id: string, range: string) =>
  useQuery({
    queryKey: ['monitor', id, 'timeseries', range],
    queryFn: () => api.monitorTimeseries(id, range),
    placeholderData: keepPreviousData,
  });

export interface AlertFilters {
  status: string;
  q?: string;
  severity?: string;
  serviceId?: string;
  monitorId?: string;
  limit?: number;
  offset?: number;
}
export const useAlerts = (f: AlertFilters) =>
  useQuery({ queryKey: ['alerts', f], queryFn: () => api.alerts(f), placeholderData: keepPreviousData, refetchInterval: 60_000 });
export const useAlert = (id: string | undefined) => useQuery({ queryKey: ['alert', id], queryFn: () => api.alert(id!), enabled: Boolean(id) });
export const useAlertStats = (days = 30) => useQuery({ queryKey: ['alert-stats', days], queryFn: () => api.alertStats(days) });
export const useAlertCounts = (filters?: Pick<AlertFilters, 'q' | 'severity' | 'serviceId' | 'monitorId'>) =>
  useQuery({
    queryKey: ['alert-counts', filters ?? null],
    queryFn: async () => {
      const [open, triggered] = await Promise.all([api.alerts({ ...filters, status: 'open', limit: 1 }), api.alerts({ ...filters, status: 'triggered', limit: 1 })]);
      return { open: open.total, triggered: triggered.total };
    },
    refetchInterval: 60_000,
  });

export const useServices = () => useQuery({ queryKey: ['services'], queryFn: api.services });
export const useService = (id: string | undefined) => useQuery({ queryKey: ['service', id], queryFn: () => api.service(id!), enabled: Boolean(id) });

export const usePolicies = () => useQuery({ queryKey: ['policies'], queryFn: api.policies });
export const usePolicy = (id: string | undefined) => useQuery({ queryKey: ['policy', id], queryFn: () => api.policy(id!), enabled: Boolean(id) });

export const useSchedules = () => useQuery({ queryKey: ['schedules'], queryFn: api.schedules });
export const useSchedule = (id: string | undefined) => useQuery({ queryKey: ['schedule', id], queryFn: () => api.schedule(id!), enabled: Boolean(id) });
export const useShifts = (id: string, from: string, to: string) =>
  useQuery({ queryKey: ['schedule', id, 'shifts', from, to], queryFn: () => api.shifts(id, from, to), placeholderData: keepPreviousData });
export const useOnCall = () => useQuery({ queryKey: ['oncall'], queryFn: api.oncall, refetchInterval: 5 * 60_000 });

export const useProviders = () => useQuery({ queryKey: ['providers'], queryFn: api.providers, staleTime: Infinity });
export const useChannels = () => useQuery({ queryKey: ['channels'], queryFn: api.channels });

export const useMaintenance = () => useQuery({ queryKey: ['maintenance'], queryFn: api.maintenance });

export const useSlos = () => useQuery({ queryKey: ['slos'], queryFn: api.slos });
export const useSlo = (id: string | undefined) => useQuery({ queryKey: ['slo', id], queryFn: () => api.slo(id!), enabled: Boolean(id) });

export const useStatusPages = () => useQuery({ queryKey: ['status-pages'], queryFn: api.statusPages });
export const useStatusPage = (id: string | undefined) =>
  useQuery({ queryKey: ['status-page', id], queryFn: () => api.statusPage(id!), enabled: Boolean(id) });
export const useIncidents = (q: { statusPageId?: string; status?: 'open' | 'resolved'; limit?: number } = {}) =>
  useQuery({ queryKey: ['incidents', q], queryFn: () => api.incidents(q) });

export const useLocations = () => useQuery({ queryKey: ['locations'], queryFn: api.locations, refetchInterval: 30_000 });

export const useUsers = () => useQuery({ queryKey: ['users'], queryFn: api.users });
export const useContactMethods = (userId: string) =>
  useQuery({ queryKey: ['contact-methods', userId], queryFn: () => api.contactMethods(userId) });
export const useNotificationRules = (userId: string) =>
  useQuery({ queryKey: ['notification-rules', userId], queryFn: () => api.notificationRules(userId) });
export const useApiKeys = () => useQuery({ queryKey: ['api-keys'], queryFn: api.apiKeys });

export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: api.settings });
export const useSystem = () => useQuery({ queryKey: ['system'], queryFn: api.system, refetchInterval: 15_000 });

/** Sets the document title while the calling page is mounted. */
export function useDocumentTitle(title: string | null | undefined) {
  useEffect(() => {
    if (!title) return;
    const prev = document.title;
    document.title = `${title} · Opsvorn`;
    return () => {
      document.title = prev;
    };
  }, [title]);
}

/** Returns `value` after it has stopped changing for `delay` ms. */
export function useDebounced<T>(value: T, delay = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return v;
}
