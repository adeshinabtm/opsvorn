import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';
import {
  ACTIVE_RUN_STATUSES,
  type AllowlistEntry,
  type ApmOverlay,
  type BreakpointOptions,
  type K6Analysis,
  type LoadTest,
  type LoadTestConfig,
  type LoadTestListItem,
  type LoadTestSettings,
  type RunComparison,
  type RunDetail,
  type RunListItem,
  type RunOverrides,
  type RunPoint,
  type RunStatus,
  type TrendPoint,
} from '@shared/loadtest';

/** What the editor saves. Secrets map a name to a new value; the mask keeps the stored one. */
export interface LoadTestInput {
  name: string;
  description: string;
  tags: string[];
  kind: LoadTest['kind'];
  serviceId: string | null;
  apmService: string | null;
  config: LoadTestConfig;
  secrets: Record<string, string | null>;
  locations: string[];
  schedule: LoadTest['schedule'];
  notify: LoadTest['notify'];
}

export const IMPORT_SOURCES = ['curl', 'har', 'openapi', 'postman', 'k6', 'monitor', 'opsvorn'] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export interface ImportedOperation {
  id: string;
  method: string;
  path: string;
  summary: string;
  tag: string | null;
}

/** A test the import produced: nothing is saved until the editor saves it. */
export interface ImportDraft {
  name: string;
  description: string;
  tags: string[];
  config: LoadTestConfig;
  steps: number;
  warnings: string[];
  operations?: ImportedOperation[];
  /** k6 imports are script tests; Opsvorn exports carry the rest of the test too. */
  kind?: LoadTest['kind'];
  apmService?: string | null;
  locations?: string[];
  schedule?: LoadTest['schedule'];
  notify?: LoadTest['notify'];
  secretNames?: string[];
}

export interface AnalyzeInput {
  script: string;
  baseUrl?: string;
  variables?: Record<string, string>;
  dataFiles?: LoadTestConfig['dataFiles'];
}

export interface StartRunInput extends RunOverrides {
  mode?: 'test' | 'breakpoint';
  breakpoint?: BreakpointOptions;
}

export interface SettingsResponse {
  settings: LoadTestSettings;
  ceiling: LoadTestSettings;
  activeRuns: number;
}

export interface AllowlistResponse {
  targets: AllowlistEntry[];
  filePath: string;
  dnsPrefix: string;
}

const enc = encodeURIComponent;

export const loadApi = {
  tests: () => http.get<LoadTestListItem[]>('/load-tests'),
  test: (id: string) => http.get<LoadTest>(`/load-tests/${enc(id)}`),
  create: (body: Partial<LoadTestInput>) => http.post<LoadTest>('/load-tests', body),
  update: (id: string, body: Partial<LoadTestInput> & { baselineRunId?: string | null }) => http.patch<LoadTest>(`/load-tests/${enc(id)}`, body),
  remove: (id: string) => http.del(`/load-tests/${enc(id)}`),
  clone: (id: string, name?: string) => http.post<LoadTest>(`/load-tests/${enc(id)}/clone`, name ? { name } : {}),
  exportTest: (id: string) => http.get<Record<string, unknown>>(`/load-tests/${enc(id)}/export`),
  preview: (body: { source: ImportSource; content?: string; monitorId?: string; operations?: string[] | null; keepStatic?: boolean }) =>
    http.post<ImportDraft>('/load-tests/import/preview', body),
  analyzeScript: (body: AnalyzeInput) => http.post<K6Analysis>('/load-tests/script/analyze', body),
  runs: (q: { testId?: string; status?: 'active' | 'finished' | RunStatus; limit?: number; before?: string } = {}) => http.get<RunListItem[]>('/load-tests/runs', q),
  testRuns: (id: string, q: { limit?: number; before?: number } = {}) => http.get<RunListItem[]>(`/load-tests/${enc(id)}/runs`, q),
  trend: (id: string, limit = 30) => http.get<TrendPoint[]>(`/load-tests/${enc(id)}/trend`, { limit }),
  run: (runId: string) => http.get<RunDetail>(`/load-tests/runs/${enc(runId)}`),
  series: (runId: string, q: { location?: string; maxPoints?: number } = {}) => http.get<{ step: number; points: RunPoint[] }>(`/load-tests/runs/${enc(runId)}/series`, q),
  apm: (runId: string) => http.get<ApmOverlay>(`/load-tests/runs/${enc(runId)}/apm`),
  compare: (runId: string, baseline?: string | null) => http.get<RunComparison>(`/load-tests/runs/${enc(runId)}/compare`, { baseline: baseline || undefined }),
  start: (id: string, body: StartRunInput) => http.post<RunDetail>(`/load-tests/${enc(id)}/runs`, body),
  stop: (runId: string) => http.post<RunDetail>(`/load-tests/runs/${enc(runId)}/stop`),
  patchRun: (runId: string, body: { note?: string | null; baseline?: boolean }) => http.patch<RunDetail>(`/load-tests/runs/${enc(runId)}`, body),
  deleteRun: (runId: string) => http.del(`/load-tests/runs/${enc(runId)}`),
  settings: () => http.get<SettingsResponse>('/load-tests/settings'),
  saveSettings: (body: Partial<LoadTestSettings>) => http.put<Omit<SettingsResponse, 'activeRuns'>>('/load-tests/settings', body),
  allowlist: () => http.get<AllowlistResponse>('/load-tests/allowlist'),
  addTarget: (body: { host: string; method: AllowlistEntry['method']; note?: string }) => http.post<AllowlistEntry>('/load-tests/allowlist', body),
  verifyTarget: (id: string) => http.post<AllowlistEntry>(`/load-tests/allowlist/${enc(id)}/verify`),
  removeTarget: (id: string) => http.del(`/load-tests/allowlist/${enc(id)}`),
};

export const isActive = (status: RunStatus) => ACTIVE_RUN_STATUSES.includes(status);

/** Paths in the app. The server links runs as /load-tests/runs/:id too. */
export const paths = {
  home: '/load-tests',
  runs: '/load-tests?tab=runs',
  test: (id: string) => `/load-tests/${id}`,
  edit: (id: string) => `/load-tests/${id}/edit`,
  run: (runId: string) => `/load-tests/runs/${runId}`,
  compare: (runId: string, baseline?: string | null) => `/load-tests/runs/${runId}/compare${baseline ? `?baseline=${baseline}` : ''}`,
};

// ---------------------------------------------------------------- queries

export const useLoadTests = () =>
  useQuery({
    queryKey: ['load-tests'],
    queryFn: loadApi.tests,
    refetchInterval: (q) => (q.state.data?.some((t) => t.running > 0) ? 3000 : 30_000),
  });

export const useLoadTest = (id: string | undefined) => useQuery({ queryKey: ['load-test', id], queryFn: () => loadApi.test(id!), enabled: Boolean(id) });

export const useTestRuns = (id: string | undefined, limit = 50) =>
  useQuery({
    queryKey: ['load-test', id, 'runs', limit],
    queryFn: () => loadApi.testRuns(id!, { limit }),
    enabled: Boolean(id),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.some((r) => isActive(r.status)) ? 2000 : 30_000),
  });

export const useTrend = (id: string | undefined, limit = 30) =>
  useQuery({ queryKey: ['load-test', id, 'trend', limit], queryFn: () => loadApi.trend(id!, limit), enabled: Boolean(id), refetchInterval: 60_000 });

export const useAllRuns = (status?: 'active' | 'finished') =>
  useQuery({
    queryKey: ['load-test-runs', status ?? 'all'],
    queryFn: () => loadApi.runs({ status, limit: 200 }),
    refetchInterval: (q) => (q.state.data?.some((r) => isActive(r.status)) ? 2000 : 30_000),
  });

export const useRun = (runId: string | undefined) =>
  useQuery({
    queryKey: ['load-test-run', runId],
    queryFn: () => loadApi.run(runId!),
    enabled: Boolean(runId),
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.status) ? 1000 : false),
  });

export const useRunSeries = (runId: string | undefined, active: boolean, location?: string | null) =>
  useQuery({
    queryKey: ['load-test-run', runId, 'series', location ?? null],
    queryFn: () => loadApi.series(runId!, { location: location ?? undefined, maxPoints: 600 }),
    enabled: Boolean(runId),
    placeholderData: keepPreviousData,
    refetchInterval: active ? 2000 : false,
  });

export const useRunApm = (runId: string | undefined, enabled: boolean, active: boolean) =>
  useQuery({
    queryKey: ['load-test-run', runId, 'apm'],
    queryFn: () => loadApi.apm(runId!),
    enabled: Boolean(runId) && enabled,
    placeholderData: keepPreviousData,
    refetchInterval: active ? 10_000 : false,
  });

export const useComparison = (runId: string | undefined, baseline: string | null) =>
  useQuery({
    queryKey: ['load-test-run', runId, 'compare', baseline],
    queryFn: () => loadApi.compare(runId!, baseline),
    enabled: Boolean(runId),
    retry: false,
  });

export const useLoadSettings = () => useQuery({ queryKey: ['load-test-settings'], queryFn: loadApi.settings });

export const useAllowlist = () => useQuery({ queryKey: ['load-test-allowlist'], queryFn: loadApi.allowlist });

/** Instrumented APM service names seen in the last day (suggestions for trace correlation). */
export const useApmServiceNames = () =>
  useQuery({
    queryKey: ['load-test-apm-services'],
    queryFn: async () => {
      const to = Date.now();
      const res = await http.get<{ services: Array<{ service: string; inferred?: boolean }> }>('/apm/services', { from: to - 86_400_000, to });
      return [...new Set(res.services.filter((s) => !s.inferred).map((s) => s.service))].sort();
    },
    staleTime: 300_000,
    retry: false,
  });
