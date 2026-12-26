// Client for /api/v1/quality. Every query key starts with ['quality'], so one invalidation refreshes the area.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  CoverageDetail,
  CoverageFile,
  CoverageRepo,
  CoverageReport,
  GateRule,
  GateRuleInput,
  GateRun,
  GateRunStatus,
  GateStage,
  QualityOverview,
} from '@shared/quality';
import { http } from '../../lib/api';

export interface RunFilter {
  stage?: GateStage;
  status?: GateRunStatus;
}

export const RUN_PAGE = 30;
export const RUN_MAX = 200;
export const OVERVIEW_DAYS = 30;

const { get, post, put, del } = http;

export const qualityApi = {
  overview: () => get<QualityOverview>('/quality/overview', { days: OVERVIEW_DAYS }),
  rules: () => get<{ items: GateRule[] }>('/quality/rules').then((r) => r.items),
  createRule: (body: GateRuleInput) => post<GateRule>('/quality/rules', body),
  updateRule: (id: string, body: GateRuleInput) => put<GateRule>(`/quality/rules/${id}`, body),
  deleteRule: (id: string) => del(`/quality/rules/${id}`),
  runs: (f: RunFilter, limit: number) => get<{ items: GateRun[] }>('/quality/runs', { ...f, limit }).then((r) => r.items),
  run: (id: string) => get<GateRun>(`/quality/runs/${id}`),
  cancelRun: (id: string) => post<GateRun>(`/quality/runs/${id}/cancel`),
  coverage: () => get<{ items: CoverageRepo[] }>('/quality/coverage').then((r) => r.items),
  reports: (repo: string) => get<{ items: CoverageReport[] }>('/quality/coverage/reports', { repo, limit: 50 }).then((r) => r.items),
  report: (id: string) => get<CoverageDetail>(`/quality/coverage/${id}`),
  file: (id: string, path: string) => get<CoverageFile>(`/quality/coverage/${id}/file`, { path }),
};

export const useQualityOverview = () => useQuery({ queryKey: ['quality', 'overview'], queryFn: qualityApi.overview, refetchInterval: 60_000 });

export const useGateRules = () => useQuery({ queryKey: ['quality', 'rules'], queryFn: qualityApi.rules });

export const useGateRuns = (f: RunFilter, limit: number) =>
  useQuery({ queryKey: ['quality', 'runs', f, limit], queryFn: () => qualityApi.runs(f, limit), placeholderData: keepPreviousData, refetchInterval: 20_000 });

export const useGateRun = (id: string) =>
  useQuery({ queryKey: ['quality', 'run', id], queryFn: () => qualityApi.run(id), refetchInterval: (q) => (q.state.data?.status === 'running' ? 5_000 : false) });

export const useCoverageRepos = () => useQuery({ queryKey: ['quality', 'coverage'], queryFn: qualityApi.coverage, refetchInterval: 60_000 });

export const useCoverageReports = (repo: string | undefined) =>
  useQuery({ queryKey: ['quality', 'reports', repo], queryFn: () => qualityApi.reports(repo!), enabled: Boolean(repo) });

export const useCoverageReport = (id: string) => useQuery({ queryKey: ['quality', 'report', id], queryFn: () => qualityApi.report(id) });

export const useCoverageFile = (id: string, path: string) => useQuery({ queryKey: ['quality', 'file', id, path], queryFn: () => qualityApi.file(id, path) });
