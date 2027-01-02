import { useQuery } from '@tanstack/react-query';
import type { Dashboard } from '@shared/dashboards';
import type {
  DashboardReport,
  DashboardVersion,
  DashboardVersionSummary,
  DeletedDashboard,
  GraphSnapshot,
  PublicAccessGranted,
  PublicShareResponse,
  PublicShareState,
  PublicStatusSnapshot,
  ReportDelivery,
  ReportFormat,
  ReportSchedule,
  ShareKind,
  ShareLink,
  ShareLinkSecret,
  ShareMode,
  ShareOptions,
  ShareStatus,
  ShareTheme,
  ShareViewStats,
  SharingPolicy,
  VersionDiffResponse,
} from '@shared/dashshare';
import type { QueryRequest, QueryResponse } from '@shared/query';
import { ApiError, http, navigationSignal } from '../../lib/api';
import type { LogSearchRequest, LogSearchResponse } from '../dashboards/api';

// ---------------------------------------------------------------- signed-in API

export interface LinkFilter {
  dashboardId?: string;
  status?: ShareStatus;
  kind?: ShareKind;
  mode?: ShareMode;
  q?: string;
}

export interface LinkInput {
  kind?: ShareKind;
  name?: string;
  mode?: ShareMode;
  password?: string;
  invitees?: string[];
  options?: Partial<ShareOptions>;
  expiresAt?: string | null;
}

export interface ReportInput {
  dashboardId: string;
  name: string;
  schedule: ReportSchedule;
  range: string;
  variables: Record<string, string>;
  recipients: string[];
  channelIds: string[];
  format: ReportFormat;
  enabled: boolean;
}

export interface SnapshotInput {
  widgetId?: string;
  from?: number;
  to?: number;
  values?: Record<string, string>;
  theme?: ShareTheme;
  format?: 'auto' | 'png' | 'svg';
  channelIds?: string[];
  message?: string;
}

export type BulkRevokeInput = { ids: string[] } | { dashboardId: string } | { all: true; mode?: ShareMode; kind?: ShareKind };

export const dashshareApi = {
  versions: (id: string) => http.get<DashboardVersionSummary[]>(`/dashboards/${id}/versions`),
  version: (id: string, v: number) => http.get<DashboardVersion>(`/dashboards/${id}/versions/${v}`),
  diff: (id: string, v: number, against: string) => http.get<VersionDiffResponse>(`/dashboards/${id}/versions/${v}/diff`, { against }),
  restoreVersion: (id: string, v: number) => http.post<Dashboard>(`/dashboards/${id}/versions/${v}/restore`),
  deleted: () => http.get<DeletedDashboard[]>('/dashboards/deleted'),
  restoreDeleted: (id: string) => http.post<Dashboard>(`/dashboards/deleted/${id}/restore`),

  policy: () => http.get<SharingPolicy>('/dashboards/sharing-policy'),
  savePolicy: (p: SharingPolicy) => http.put<SharingPolicy>('/dashboards/sharing-policy', p),
  sharedIds: () => http.get<string[]>('/dashboards/shared-ids'),
  links: (f: LinkFilter = {}) => http.get<ShareLink[]>('/dashboards/share-links', { ...f }),
  createLink: (dashboardId: string, body: LinkInput) => http.post<ShareLinkSecret>(`/dashboards/${dashboardId}/share-links`, body),
  updateLink: (id: string, body: LinkInput) => http.patch<ShareLink>(`/dashboards/share-links/${id}`, body),
  deleteLink: (id: string) => http.del(`/dashboards/share-links/${id}`),
  rotateLink: (id: string) => http.post<ShareLinkSecret>(`/dashboards/share-links/${id}/rotate`),
  revokeLink: (id: string) => http.post<ShareLink>(`/dashboards/share-links/${id}/revoke`),
  bulkRevoke: (body: BulkRevokeInput) => http.post<{ revoked: number }>('/dashboards/share-links/bulk-revoke', body),
  linkViews: (id: string) => http.get<ShareViewStats>(`/dashboards/share-links/${id}/views`),

  reports: (dashboardId?: string) => http.get<DashboardReport[]>('/dashboards/reports', { dashboardId }),
  createReport: (body: ReportInput) => http.post<DashboardReport>('/dashboards/reports', body),
  updateReport: (id: string, body: Partial<ReportInput>) => http.patch<DashboardReport>(`/dashboards/reports/${id}`, body),
  deleteReport: (id: string) => http.del(`/dashboards/reports/${id}`),
  sendReport: (id: string) => http.post<ReportDelivery>(`/dashboards/reports/${id}/send`),
  deliveries: (id: string, limit = 50) => http.get<ReportDelivery[]>(`/dashboards/reports/${id}/deliveries`, { limit }),

  snapshots: (f: { dashboardId?: string; source?: 'snapshot' | 'report'; limit?: number } = {}) => http.get<GraphSnapshot[]>('/dashboards/snapshots', { ...f }),
  createSnapshot: (dashboardId: string, body: SnapshotInput) => http.post<GraphSnapshot & { fallback: string | null }>(`/dashboards/${dashboardId}/snapshots`, body),
  deleteSnapshot: (id: string) => http.del(`/dashboards/snapshots/${id}`),
};

export const shareKeys = {
  all: ['dashshare'] as const,
  versionsOf: (id: string) => ['dashshare', 'versions', id] as const,
  version: (id: string, v: number) => ['dashshare', 'versions', id, v] as const,
  diff: (id: string, v: number, against: string) => ['dashshare', 'versions', id, v, 'diff', against] as const,
  deleted: ['dashshare', 'deleted'] as const,
  policy: ['dashshare', 'policy'] as const,
  sharedIds: ['dashshare', 'shared-ids'] as const,
  links: ['dashshare', 'links'] as const,
  linkList: (f: LinkFilter) => ['dashshare', 'links', f] as const,
  views: (id: string) => ['dashshare', 'views', id] as const,
  reports: ['dashshare', 'reports'] as const,
  reportList: (dashboardId?: string) => ['dashshare', 'reports', dashboardId ?? ''] as const,
  deliveries: (id: string) => ['dashshare', 'deliveries', id] as const,
  snapshots: ['dashshare', 'snapshots'] as const,
};

/** Everything a link change can affect: link lists, the "shared" badges and view stats. */
export const LINK_KEYS = [shareKeys.links, shareKeys.sharedIds, ['dashshare', 'views']];
export const REPORT_KEYS = [shareKeys.reports, ['dashshare', 'deliveries'], shareKeys.snapshots];

export const useVersions = (id: string, enabled = true) => useQuery({ queryKey: shareKeys.versionsOf(id), queryFn: () => dashshareApi.versions(id), enabled });
export const useVersion = (id: string, v: number | null) =>
  useQuery({ queryKey: shareKeys.version(id, v ?? 0), queryFn: () => dashshareApi.version(id, v!), enabled: v !== null, staleTime: Infinity });
export const useVersionDiff = (id: string, v: number | null, against: string) =>
  useQuery({ queryKey: shareKeys.diff(id, v ?? 0, against), queryFn: () => dashshareApi.diff(id, v!, against), enabled: v !== null });
export const useDeletedDashboards = () => useQuery({ queryKey: shareKeys.deleted, queryFn: dashshareApi.deleted });
export const useSharingPolicy = () => useQuery({ queryKey: shareKeys.policy, queryFn: dashshareApi.policy, staleTime: 60_000 });
export const useSharedIds = () => useQuery({ queryKey: shareKeys.sharedIds, queryFn: dashshareApi.sharedIds, staleTime: 30_000 });
export const useShareLinks = (f: LinkFilter = {}, enabled = true) => useQuery({ queryKey: shareKeys.linkList(f), queryFn: () => dashshareApi.links(f), enabled });
export const useLinkViews = (id: string | null) => useQuery({ queryKey: shareKeys.views(id ?? ''), queryFn: () => dashshareApi.linkViews(id!), enabled: id !== null });
export const useReports = (dashboardId?: string) => useQuery({ queryKey: shareKeys.reportList(dashboardId), queryFn: () => dashshareApi.reports(dashboardId) });
export const useDeliveries = (id: string | null) =>
  useQuery({ queryKey: shareKeys.deliveries(id ?? ''), queryFn: () => dashshareApi.deliveries(id!), enabled: id !== null });
export const useSnapshots = (f: { dashboardId?: string; source?: 'snapshot' | 'report' } = {}) =>
  useQuery({ queryKey: [...shareKeys.snapshots, f], queryFn: () => dashshareApi.snapshots({ ...f, limit: 200 }) });

// ---------------------------------------------------------------- public pages

const ACCESS_HEADER = 'x-opsvorn-share-access';
const accessKey = (token: string) => `opsvorn-share-access:${token.slice(0, 24)}`;

/** The viewer's access grant for a password or invite-only link (also sent as a cookie where cookies work). */
export function readAccess(token: string): string | null {
  try {
    return sessionStorage.getItem(accessKey(token));
  } catch {
    return null;
  }
}

export function saveAccess(token: string, access: string | null): void {
  try {
    if (access) sessionStorage.setItem(accessKey(token), access);
    else sessionStorage.removeItem(accessKey(token));
  } catch {
    // Storage can be blocked in third-party iframes: the cookie still works where cookies do.
  }
}

/** A failed public share call: `state` says why a link does not open. */
export class ShareApiError extends ApiError {
  constructor(
    status: number,
    message: string,
    public state?: PublicShareState,
    public theme?: ShareTheme,
  ) {
    super(status, message);
  }
}

async function publicFetch<T>(token: string, path: string, body?: unknown, explicit?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const access = readAccess(token);
  if (access) headers[ACCESS_HEADER] = access;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  const method = body === undefined ? 'GET' : 'POST';
  const url = `/share/api/d/${encodeURIComponent(token)}${path}`;
  const { signal, cleanup } = navigationSignal(method, url, explicit);
  try {
    try {
      res = await fetch(url, {
        method,
        credentials: 'same-origin',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ShareApiError(0, 'Network error: could not reach the server');
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string; message?: string; state?: PublicShareState; theme?: ShareTheme };
      throw new ShareApiError(res.status, e.error ?? e.message ?? `Request failed (${res.status})`, e.state, e.theme);
    }
    return data as T;
  } finally { cleanup(); }
}

export const publicApi = {
  /** The shared dashboard, or why it does not open (never throws for a link state). */
  load: async (token: string): Promise<PublicShareResponse> => {
    try {
      return await publicFetch<PublicShareResponse>(token, '');
    } catch (err) {
      if (err instanceof ShareApiError && err.state) return { ok: false, error: err.message, state: err.state, ...(err.theme ? { theme: err.theme } : {}) };
      throw err;
    }
  },
  password: (token: string, password: string) => publicFetch<PublicAccessGranted>(token, '/auth/password', { password }),
  email: (token: string, email: string) => publicFetch<{ ok: true; sent: boolean }>(token, '/auth/email', { email }),
  code: (token: string, email: string, code: string) => publicFetch<PublicAccessGranted>(token, '/auth/code', { email, code }),
  magic: (token: string, magic: string) => publicFetch<PublicAccessGranted>(token, '/auth/magic', { magic }),
  query: (token: string, widgetId: string, request: QueryRequest, values: Record<string, string>, signal?: AbortSignal) =>
    publicFetch<QueryResponse>(token, `/widgets/${encodeURIComponent(widgetId)}/query`, { request, values }, signal),
  logs: (token: string, widgetId: string, request: LogSearchRequest, values: Record<string, string>, signal?: AbortSignal) =>
    publicFetch<LogSearchResponse>(token, `/widgets/${encodeURIComponent(widgetId)}/logs`, { request, values }, signal),
  data: (token: string, topId: string, body: { widgetId: string; from: number; to: number; values: Record<string, string> }, signal?: AbortSignal) =>
    publicFetch<{ data: unknown }>(token, `/widgets/${encodeURIComponent(topId)}/data`, body, signal).then((r) => r.data),
  snapshot: (token: string, widgetId: string) => publicFetch<PublicStatusSnapshot>(token, `/widgets/${encodeURIComponent(widgetId)}/snapshot`),
};
