// Client and TanStack Query hooks for the mobile API (/api/v1/mobile).
import type {
  CrashKind,
  MobileApp,
  MobileAppsResponse,
  MobileCrash,
  MobileIssue,
  MobileIssueDetail,
  MobileIssueListItem,
  MobileIssueStatus,
  MobileMonitor,
  MobileMonitorEvaluation,
  MobileMonitorKind,
  MobileOverview,
  MobilePlatform,
  MobileReleaseCompare,
  MobileReleases,
  MobileVersionScope,
  MobileVitals,
  SymbolFile,
  SymbolKind,
  SymbolUploadResult,
  VitalBreakdown,
} from '@shared/mobile';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ApiError, http, type Query } from '../../lib/api';

/** Time range (epoch ms) and the optional version filter sent with every read request. */
export type MobileParams = Query & { from: number; to: number; version?: string };

export type IssueSort = 'count' | 'users' | 'last' | 'first';

export interface IssueListParams extends MobileParams {
  status?: MobileIssueStatus | 'all';
  kind?: CrashKind;
  query?: string;
  sort?: IssueSort;
  limit?: number;
}

export interface MobileAppInput {
  name: string;
  service: string;
  env?: string;
  platform: MobilePlatform;
  bundleId?: string | null;
  ddApplicationIds?: string[];
  requireToken?: boolean;
  serviceId?: string | null;
}

export interface MobileMonitorInput {
  name: string;
  kind: MobileMonitorKind;
  threshold: number;
  minSessions: number;
  windowMinutes: number;
  versionScope: MobileVersionScope;
  severity: 'critical' | 'high' | 'warning' | 'info';
  action: 'page' | 'notify';
  serviceId: string | null;
  channelIds: string[];
  enabled: boolean;
}

export interface SymbolUploadMeta {
  kind?: SymbolKind;
  platform?: string;
  service?: string;
  version?: string;
  build?: string;
  debugId?: string;
  arch?: string;
}

const enc = encodeURIComponent;
const appPath = (id: string) => `/mobile/apps/${enc(id)}`;

/** Multipart upload of one symbol file (the JSON client cannot send files). */
async function uploadSymbols(file: File, meta: SymbolUploadMeta): Promise<SymbolUploadResult> {
  const form = new FormData();
  for (const [k, v] of Object.entries(meta)) if (typeof v === 'string' && v.trim()) form.append(k, v.trim());
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await fetch('/api/v1/mobile/symbols', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' }, body: form });
  } catch {
    throw new ApiError(0, 'Network error: could not reach the Opsvorn server');
  }
  if (!res.ok) {
    let message = `Upload failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      message = data.error ?? data.message ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as SymbolUploadResult;
}

export const mobileApi = {
  apps: () => http.get<MobileAppsResponse>('/mobile/apps'),
  createApp: (input: MobileAppInput) => http.post<MobileApp>('/mobile/apps', input),
  updateApp: (id: string, input: Partial<MobileAppInput>) => http.patch<MobileApp>(appPath(id), input),
  rotateToken: (id: string) => http.post<MobileApp>(`${appPath(id)}/rotate-token`),
  deleteApp: (id: string) => http.del(appPath(id)),
  overview: (id: string, q: MobileParams) => http.get<MobileOverview>(`${appPath(id)}/overview`, q),
  issues: (id: string, q: IssueListParams) => http.get<{ issues: MobileIssueListItem[] }>(`${appPath(id)}/issues`, q),
  issue: (id: string, issueId: string, q: MobileParams) => http.get<MobileIssueDetail>(`${appPath(id)}/issues/${enc(issueId)}`, q),
  setIssueStatus: (id: string, issueId: string, status: MobileIssueStatus, resolvedInVersion?: string | null) =>
    http.patch<MobileIssue>(`${appPath(id)}/issues/${enc(issueId)}`, { status, resolvedInVersion: resolvedInVersion || null }),
  crash: (id: string, crashId: string) => http.get<MobileCrash>(`${appPath(id)}/crashes/${enc(crashId)}`),
  symbolicate: (id: string, crashId: string) =>
    http.post<{ updated: boolean; regrouped: boolean; crash: MobileCrash }>(`${appPath(id)}/crashes/${enc(crashId)}/symbolicate`),
  vitals: (id: string, q: MobileParams & { by?: VitalBreakdown }) => http.get<MobileVitals>(`${appPath(id)}/vitals`, q),
  releases: (id: string, q: MobileParams) => http.get<MobileReleases>(`${appPath(id)}/releases`, q),
  compare: (id: string, q: MobileParams & { base: string; target: string }) => http.get<MobileReleaseCompare>(`${appPath(id)}/releases/compare`, q),
  symbols: (q: { kind?: SymbolKind; service?: string; version?: string; q?: string; limit?: number }) =>
    http.get<{ files: SymbolFile[]; maxBytes: number }>('/mobile/symbols', q),
  uploadSymbols,
  deleteSymbols: (id: string) => http.del(`/mobile/symbols/${enc(id)}`),
  monitors: (id: string) => http.get<{ monitors: MobileMonitor[] }>(`${appPath(id)}/monitors`),
  createMonitor: (id: string, input: MobileMonitorInput) => http.post<MobileMonitor>(`${appPath(id)}/monitors`, input),
  updateMonitor: (id: string, monitorId: string, input: Partial<MobileMonitorInput>) => http.patch<MobileMonitor>(`${appPath(id)}/monitors/${enc(monitorId)}`, input),
  deleteMonitor: (id: string, monitorId: string) => http.del(`${appPath(id)}/monitors/${enc(monitorId)}`),
  evaluateMonitor: (id: string, monitorId: string) => http.post<MobileMonitorEvaluation>(`${appPath(id)}/monitors/${enc(monitorId)}/evaluate`),
};

/** Applications. Polls quickly while an app is still waiting for its first event. */
export function useMobileApps() {
  return useQuery({
    queryKey: ['mobile', 'apps'],
    queryFn: mobileApi.apps,
    refetchInterval: (query) => (query.state.data?.apps.some((a) => !a.lastEventAt) ? 5_000 : 60_000),
  });
}

const ranged = { placeholderData: keepPreviousData, refetchOnWindowFocus: false } as const;

export const useMobileOverview = (appId: string, q: MobileParams) =>
  useQuery({ queryKey: ['mobile', 'overview', appId, q], queryFn: () => mobileApi.overview(appId, q), ...ranged });

export const useMobileIssues = (appId: string, q: IssueListParams) =>
  useQuery({ queryKey: ['mobile', 'issues', appId, q], queryFn: () => mobileApi.issues(appId, q), ...ranged });

/** One crash issue; keeps the previous range's data while refetching, but never another issue's. */
export const useMobileIssue = (appId: string, issueId: string | undefined, q: MobileParams) =>
  useQuery({
    queryKey: ['mobile', 'issue', appId, issueId, q],
    queryFn: () => mobileApi.issue(appId, issueId!, q),
    enabled: Boolean(issueId),
    refetchOnWindowFocus: false,
    placeholderData: (prev) => (prev?.issue.id === issueId ? prev : undefined),
  });

export const useMobileCrash = (appId: string, crashId: string | null) =>
  useQuery({ queryKey: ['mobile', 'crash', appId, crashId], queryFn: () => mobileApi.crash(appId, crashId!), enabled: Boolean(crashId), staleTime: 30_000 });

export const useMobileVitals = (appId: string, q: MobileParams & { by?: VitalBreakdown }) =>
  useQuery({ queryKey: ['mobile', 'vitals', appId, q], queryFn: () => mobileApi.vitals(appId, q), ...ranged });

export const useMobileReleases = (appId: string, q: MobileParams) =>
  useQuery({ queryKey: ['mobile', 'releases', appId, q], queryFn: () => mobileApi.releases(appId, q), ...ranged });

export const useMobileCompare = (appId: string, q: MobileParams & { base: string; target: string }, enabled: boolean) =>
  useQuery({ queryKey: ['mobile', 'compare', appId, q], queryFn: () => mobileApi.compare(appId, q), enabled, ...ranged });

export const useMobileSymbols = (q: { kind?: SymbolKind; service?: string; q?: string }) =>
  useQuery({ queryKey: ['mobile', 'symbols', q], queryFn: () => mobileApi.symbols(q), placeholderData: keepPreviousData });

export const useMobileMonitors = (appId: string) =>
  useQuery({ queryKey: ['mobile', 'monitors', appId], queryFn: () => mobileApi.monitors(appId), refetchInterval: 60_000 });

