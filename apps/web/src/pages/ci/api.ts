import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { CiPipelineList, CiRunDetail, CiRunList, CiSlowJob, CiTestDetail, CiTestRun, CiTestSummary } from '@shared/devtools';
import { http, type Query } from '../../lib/api';
import { useAction } from '../../lib/hooks';

/** Filters of the CI views (lists are sent comma-separated). */
export interface CiFilter {
  from: number;
  to: number;
  provider?: string[];
  repo?: string[];
  pipeline?: string[];
  branch?: string[];
  status?: string[];
  defaultBranch?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export type TestView = 'flaky' | 'failing' | 'slowest' | 'all';

const list = (v: string[] | undefined) => (v?.length ? v.join(',') : undefined);

function ciParams(f: CiFilter): Query {
  return {
    from: Math.round(f.from),
    to: Math.round(f.to),
    provider: list(f.provider),
    repo: list(f.repo),
    pipeline: list(f.pipeline),
    branch: list(f.branch),
    status: list(f.status),
    defaultBranch: f.defaultBranch ? 'true' : undefined,
    q: f.q || undefined,
    limit: f.limit,
    offset: f.offset,
  };
}

export const ciApi = {
  pipelines: (f: CiFilter) => http.get<CiPipelineList>('/ci/pipelines', ciParams(f)),
  runs: (f: CiFilter) => http.get<CiRunList>('/ci/runs', ciParams(f)),
  run: (id: string) => http.get<CiRunDetail>(`/ci/runs/${id}`),
  slowJobs: (f: CiFilter) => http.get<CiSlowJob[]>('/ci/slow-jobs', ciParams(f)),
  facets: () => http.get<CiPipelineList['facets']>('/ci/facets'),
  tests: (f: { repo?: string[]; view: TestView; q?: string; limit?: number }) =>
    http.get<CiTestSummary[]>('/ci/tests', { repo: list(f.repo), view: f.view, q: f.q || undefined, limit: f.limit }),
  failures: (f: { repo?: string[]; limit?: number }) => http.get<CiTestRun[]>('/ci/tests/failures', { repo: list(f.repo), limit: f.limit }),
  test: (id: string) => http.get<CiTestDetail>(`/ci/tests/${id}`),
  quarantine: (id: string, quarantined: boolean) => http.patch<CiTestSummary>(`/ci/tests/${id}`, { quarantined }),
};

export const usePipelines = (f: CiFilter) =>
  useQuery({ queryKey: ['ci', 'pipelines', f], queryFn: () => ciApi.pipelines(f), placeholderData: keepPreviousData });
export const useRuns = (f: CiFilter) => useQuery({ queryKey: ['ci', 'runs', f], queryFn: () => ciApi.runs(f), placeholderData: keepPreviousData });
export const useRun = (id: string | undefined) =>
  useQuery({
    queryKey: ['ci', 'run', id],
    queryFn: () => ciApi.run(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data && ['running', 'blocked'].includes(q.state.data.run.status) ? 10_000 : false),
  });
export const useSlowJobs = (f: CiFilter) => useQuery({ queryKey: ['ci', 'slow-jobs', f], queryFn: () => ciApi.slowJobs(f), placeholderData: keepPreviousData });
export const useCiFacets = () => useQuery({ queryKey: ['ci', 'facets'], queryFn: ciApi.facets, staleTime: 60_000 });
export const useTests = (f: { repo?: string[]; view: TestView; q?: string; limit?: number }, enabled = true) =>
  useQuery({ queryKey: ['ci', 'tests', f], queryFn: () => ciApi.tests(f), placeholderData: keepPreviousData, enabled });
export const useTestFailures = (f: { repo?: string[]; limit?: number }, enabled = true) =>
  useQuery({ queryKey: ['ci', 'failures', f], queryFn: () => ciApi.failures(f), placeholderData: keepPreviousData, enabled });
export const useTest = (id: string | null | undefined) => useQuery({ queryKey: ['ci', 'test', id], queryFn: () => ciApi.test(id!), enabled: Boolean(id) });

export const useQuarantine = () =>
  useAction((v: { id: string; quarantined: boolean }) => ciApi.quarantine(v.id, v.quarantined), {
    invalidate: [['ci', 'tests'], ['ci', 'test']],
    success: (_t, v) => (v.quarantined ? 'Test quarantined' : 'Test released from quarantine'),
  });
