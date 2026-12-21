// SLO API client and queries. Keys: ['slos'] (list), ['slo', id, ...] (one SLO and its history,
// events, corrections), ['slo-reports'], ['slo-report', id], ['slo-freezes', state].
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { SloEvent, SloFreeze, SloFreezeState, SloReportData } from '@shared/slo';
import { http } from '../../lib/api';
import type {
  CorrectionBody,
  FreezeBody,
  FreezeItem,
  ImportResponse,
  ReportBody,
  ReportRun,
  SloBody,
  SloCorrectionItem,
  SloDetailData,
  SloHistory,
  SloItem,
  SloPreview,
  SloReport,
  SloReportDetail,
} from './types';

export const sloApi = {
  list: () => http.get<SloItem[]>('/slos'),
  get: (id: string) => http.get<SloDetailData>(`/slos/${id}`),
  create: (body: SloBody) => http.post<SloItem>('/slos', body),
  update: (id: string, body: Partial<SloBody>) => http.put<SloItem>(`/slos/${id}`, body),
  remove: (id: string) => http.del(`/slos/${id}`),
  preview: (body: Partial<SloBody>) => http.post<SloPreview>('/slos/preview', body),
  history: (id: string, q: { range: string; bucket?: string; group?: string }) => http.get<SloHistory>(`/slos/${id}/history`, q),
  events: (id: string, q: { limit?: number; before?: number } = {}) => http.get<SloEvent[]>(`/slos/${id}/events`, q),
  refresh: (id: string, rebuild: boolean) => http.post<SloItem>(`/slos/${id}/refresh`, { rebuild }),
  exportOne: (id: string) => http.get<string>(`/slos/${id}/export`),
  importYaml: (text: string, dryRun: boolean) => http.post<ImportResponse>('/slos/import', { text, dryRun }),

  corrections: (id: string) => http.get<SloCorrectionItem[]>(`/slos/${id}/corrections`),
  createCorrection: (id: string, body: CorrectionBody) => http.post<SloCorrectionItem>(`/slos/${id}/corrections`, body),
  updateCorrection: (id: string, cid: string, body: CorrectionBody) => http.put<SloCorrectionItem>(`/slos/${id}/corrections/${cid}`, body),
  deleteCorrection: (id: string, cid: string) => http.del(`/slos/${id}/corrections/${cid}`),

  freezes: (state: 'active' | 'all') => http.get<FreezeItem[]>('/slos/freezes', { state }),
  freezeState: (service: string) => http.get<SloFreezeState>('/slos/freeze', { service }),
  createFreeze: (body: FreezeBody) => http.post<SloFreeze>('/slos/freezes', body),
  liftFreeze: (id: string) => http.post<SloFreeze>(`/slos/freezes/${id}/lift`),

  reports: () => http.get<SloReport[]>('/slos/reports'),
  report: (id: string) => http.get<SloReportDetail>(`/slos/reports/${id}`),
  createReport: (body: ReportBody) => http.post<SloReport>('/slos/reports', body),
  updateReport: (id: string, body: ReportBody) => http.put<SloReport>(`/slos/reports/${id}`, body),
  deleteReport: (id: string) => http.del(`/slos/reports/${id}`),
  runReport: (id: string, period: 'last' | 'current') => http.post<ReportRun>(`/slos/reports/${id}/run`, { period }),
  reportRun: (id: string, runId: string) => http.get<ReportRun>(`/slos/reports/${id}/runs/${runId}`),
  previewReport: (body: Partial<ReportBody> & { period?: 'last' | 'current' }) => http.post<SloReportData>('/slos/reports/preview', body),
};

export const useSloList = () => useQuery({ queryKey: ['slos'], queryFn: sloApi.list, refetchInterval: 60_000 });

export const useSloDetail = (id: string | undefined) =>
  useQuery({ queryKey: ['slo', id], queryFn: () => sloApi.get(id!), enabled: Boolean(id), refetchInterval: 60_000 });

export const useSloHistory = (id: string, range: string, group: string) =>
  useQuery({
    queryKey: ['slo', id, 'history', range, group],
    queryFn: () => sloApi.history(id, { range, group: group || undefined }),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  });

export const useSloEvents = (id: string) => useQuery({ queryKey: ['slo', id, 'events'], queryFn: () => sloApi.events(id, { limit: 200 }) });

export const useSloYaml = (id: string, enabled: boolean) => useQuery({ queryKey: ['slo', id, 'yaml'], queryFn: () => sloApi.exportOne(id), enabled });

export const useSloFreezes = (state: 'active' | 'all') => useQuery({ queryKey: ['slo-freezes', state], queryFn: () => sloApi.freezes(state), refetchInterval: 60_000 });

export const useSloReports = () => useQuery({ queryKey: ['slo-reports'], queryFn: sloApi.reports });

export const useSloReport = (id: string | undefined) => useQuery({ queryKey: ['slo-report', id], queryFn: () => sloApi.report(id!), enabled: Boolean(id) });

export const useReportRun = (id: string | undefined, runId: string | undefined) =>
  useQuery({ queryKey: ['slo-report', id, 'run', runId], queryFn: () => sloApi.reportRun(id!, runId!), enabled: Boolean(id && runId) });

/** Download URL of an API path (same-origin cookie auth). */
export const apiUrl = (path: string) => `/api/v1${path}`;

/** Starts a file download from an API path (the server sends content-disposition: attachment). */
export function download(path: string): void {
  const a = document.createElement('a');
  a.href = apiUrl(path);
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
