// Client for /api/v1/debugger. Every query key starts with ['debugger'], so one invalidation refreshes the area.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { DebuggerService, Probe, ProbeDetail, ProbeInput, ProbeSnapshot, ProbeSnapshotDetail } from '@shared/debugger';
import { http } from '../../lib/api';

export type ProbeList = 'active' | 'ended';

export const SNAPSHOT_PAGE = 25;
export const SNAPSHOT_MAX = 200;
/** Records show up while people wait for them. */
const LIVE_MS = 3_000;

const { get, post, patch, del } = http;

export const debuggerApi = {
  services: () => get<DebuggerService[]>('/debugger/services'),
  probes: (state: ProbeList, service?: string) => get<Probe[]>('/debugger/probes', { state, service }),
  probe: (id: string) => get<ProbeDetail>(`/debugger/probes/${id}`),
  create: (body: ProbeInput) => post<Probe>('/debugger/probes', body),
  update: (id: string, body: Partial<ProbeInput> & { enabled?: boolean }) => patch<Probe>(`/debugger/probes/${id}`, body),
  remove: (id: string) => del(`/debugger/probes/${id}`),
  snapshots: (id: string, limit: number, q: string) => get<ProbeSnapshot[]>(`/debugger/probes/${id}/snapshots`, { limit, q: q || undefined }),
  snapshot: (id: string, snapshot: string) => get<ProbeSnapshotDetail>(`/debugger/probes/${id}/snapshots/${snapshot}`),
};

export const useDebuggerServices = () => useQuery({ queryKey: ['debugger', 'services'], queryFn: debuggerApi.services, refetchInterval: 10_000 });

/** The same list for pages about something else, which only need to know whether a service is in it. */
export const useKnownServices = (enabled: boolean) =>
  useQuery({ queryKey: ['debugger', 'services'], queryFn: debuggerApi.services, enabled, staleTime: 5 * 60_000 });

export const useProbes = (state: ProbeList, service?: string) =>
  useQuery({
    queryKey: ['debugger', 'probes', state, service ?? ''],
    queryFn: () => debuggerApi.probes(state, service),
    placeholderData: keepPreviousData,
    refetchInterval: 5_000,
  });

export const useProbe = (id: string) =>
  useQuery({ queryKey: ['debugger', 'probe', id], queryFn: () => debuggerApi.probe(id), refetchInterval: (q) => (q.state.data && !isActive(q.state.data) ? false : LIVE_MS) });

export const useSnapshots = (id: string, limit: number, q: string, live: boolean) =>
  useQuery({
    queryKey: ['debugger', 'snapshots', id, limit, q],
    queryFn: () => debuggerApi.snapshots(id, limit, q),
    placeholderData: keepPreviousData,
    refetchInterval: live ? LIVE_MS : false,
  });

export const useSnapshot = (id: string, snapshot: string) =>
  useQuery({ queryKey: ['debugger', 'snapshot', id, snapshot], queryFn: () => debuggerApi.snapshot(id, snapshot), staleTime: Infinity });

export const isActive = (p: Pick<Probe, 'enabled' | 'expired'>) => p.enabled && !p.expired;
