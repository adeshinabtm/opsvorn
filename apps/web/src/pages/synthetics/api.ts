// Client and TanStack Query hooks for the Synthetics API (/api/v1/synthetics).
import type {
  BrowserConfig,
  BrowserLocator,
  BrowserStep,
  CoverageWindow,
  DeviceId,
  ExecutionRule,
  RunTrigger,
  SuiteSelector,
  SyntheticBatch,
  SyntheticCoverage,
  SyntheticRunDetail,
  SyntheticRunSummary,
  SyntheticSuite,
  SyntheticTestSummary,
  SyntheticVariable,
  TestOverrides,
  TotpAlgorithm,
  VariableKind,
} from '@shared/synthetics';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { http } from '../../lib/api';
import type { Monitor } from '../../lib/types';
import type { SyntheticTestType, WebTestOverrides } from './mobile';
import type { MobileDevice } from '@shared/mobiletest';

const enc = encodeURIComponent;

export interface NamedLocation {
  id: string;
  name: string;
}

export interface SyntheticsOverview {
  tests: SyntheticTestSummary[];
  locations: NamedLocation[];
  batches: SyntheticBatch[];
}

export type StatsWindow = '1h' | '24h' | '7d' | '30d';

export interface TestDetailResponse {
  test: Monitor;
  key: string | null;
  window: StatsWindow;
  stats: {
    locations: Array<{ locationId: string; runs: number; uptime: number | null; avgMs: number | null; p95Ms: number | null }>;
    series: Array<{ t: string; locationId: string; avgMs: number; up: number; n: number }>;
  };
  suites: Array<{ id: string; name: string; rule: ExecutionRule }>;
  locations: NamedLocation[];
}

export interface Page<T> {
  items: T[];
  next: string | null;
}

export interface BatchDetail {
  batch: SyntheticBatch;
  runs: SyntheticRunSummary[];
  url: string;
}

export interface SuiteDetail {
  suite: SyntheticSuite;
  tests: Array<{ id: string; name: string; type: SyntheticTestType; status: string; tags: string[]; rule: ExecutionRule }>;
  batches: SyntheticBatch[];
}

export interface SuiteInput {
  name: string;
  description?: string;
  selector: SuiteSelector;
  overrides?: TestOverrides;
  rules?: Record<string, ExecutionRule>;
}

export interface VariableInput {
  name?: string;
  kind?: VariableKind;
  description?: string;
  value?: string;
  secure?: boolean;
  /** For `totp`, the seed (base32 or an otpauth:// URI) goes in `value`. */
  totp?: { digits?: number; period?: number; algorithm?: TotpAlgorithm };
  fromTest?: { testId: string; variable: string; refreshSeconds: number };
}

export interface ImportedRecording {
  name?: string;
  config: BrowserConfig;
  skipped: Array<{ line?: number; text: string; reason: string }>;
  warnings: string[];
  format: 'chrome_recorder' | 'playwright';
}

export interface RecorderFrame {
  seq: number;
  data: string;
  width: number;
  height: number;
}

export interface RecorderState {
  id: string;
  device: DeviceId;
  viewport: { width: number; height: number };
  url: string;
  title: string;
  steps: BrowserStep[];
  tail: BrowserStep[];
  testId: string | null;
  frame: RecorderFrame | null;
  replay: Array<{ index: number; status: 'passed' | 'failed' | 'skipped'; error?: string }>;
  startedAt: string;
  idleTimeoutMs: number;
}

export type RecorderEvent =
  | ({ type: 'frame' } & RecorderFrame)
  | { type: 'steps'; steps: BrowserStep[] }
  | { type: 'page'; url: string; title: string }
  | { type: 'replay'; index: number; total: number; status: 'passed' | 'failed' | 'skipped'; error?: string }
  | { type: 'closed'; reason: string }
  | { type: 'ping' };

export interface ElementInfo {
  locator: BrowserLocator;
  tag: string;
  type: string;
  role: string;
  name: string;
  text: string;
  value: string | null;
  editable: boolean;
  password: boolean;
  checkable: boolean;
  checked: boolean;
  select: Array<{ value: string; label: string }> | null;
  rect: { x: number; y: number; width: number; height: number };
}

export type RecorderInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; clickCount?: number; modifiers?: string[] }
  | { type: 'move'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string }
  | { type: 'select'; x: number; y: number; value: string }
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' };

export type RecorderAssertion =
  | { kind: 'text' | 'visible' | 'hover'; x: number; y: number }
  | { kind: 'extract'; x: number; y: number; variable: string }
  | { kind: 'url' }
  | { kind: 'title' }
  | { kind: 'page_contains'; value: string };

export interface InputReply {
  steps: BrowserStep[];
  select?: { options: Array<{ value: string; label: string }>; x: number; y: number };
  warning?: string;
}

export interface RunNowInput {
  locations?: string[];
  devices?: DeviceId[];
  device?: string;
  mobileDevices?: MobileDevice[];
  overrides?: WebTestOverrides;
}

export const syntheticsApi = {
  overview: () => http.get<SyntheticsOverview>('/synthetics/overview'),
  coverage: (q: { appId?: string; window: CoverageWindow }) => http.get<SyntheticCoverage>('/synthetics/coverage', q),
  test: (id: string, window: StatsWindow) => http.get<TestDetailResponse>(`/synthetics/tests/${enc(id)}`, { window }),
  results: (id: string, q: { limit?: number; before?: string; trigger?: RunTrigger; status?: 'failed'; location?: string }) =>
    http.get<Page<SyntheticRunSummary>>(`/synthetics/tests/${enc(id)}/results`, q),
  runTest: (id: string, body: RunNowInput) => http.post<{ batch: SyntheticBatch; runs: SyntheticRunSummary[] }>(`/synthetics/tests/${enc(id)}/run`, body),
  run: (id: string) => http.get<SyntheticRunDetail>(`/synthetics/runs/${enc(id)}`),
  cancelRun: (id: string) => http.post<{ ok: boolean }>(`/synthetics/runs/${enc(id)}/cancel`),
  /** Makes the screenshot a visual check took in a run the step's baseline (`step` is the index in the run's steps). */
  acceptBaseline: (runId: string, body: { step: number; device?: DeviceId }) =>
    http.post<{ baseline: { id: string; width: number; height: number; createdAt: string }; testId: string; step: number; device: string }>(
      `/synthetics/runs/${enc(runId)}/baselines`,
      body,
    ),
  preview: (body: { type: SyntheticTestType; name?: string; config: Record<string, unknown>; testId?: string | null; locationId?: string; device?: string | null }) =>
    http.post<SyntheticRunSummary>('/synthetics/preview', body),
  batches: (q: { limit?: number; before?: string; source?: string; status?: string; suiteId?: string; branch?: string }) =>
    http.get<Page<SyntheticBatch>>('/synthetics/ci/batches', q),
  batch: (id: string) => http.get<BatchDetail>(`/synthetics/ci/batches/${enc(id)}`),
  cancelBatch: (id: string) => http.post<{ ok: boolean }>(`/synthetics/ci/batches/${enc(id)}/cancel`),
  junitUrl: (id: string) => `/api/v1/synthetics/ci/batches/${enc(id)}/junit`,
  suites: () => http.get<SyntheticSuite[]>('/synthetics/suites'),
  suite: (id: string) => http.get<SuiteDetail>(`/synthetics/suites/${enc(id)}`),
  createSuite: (body: SuiteInput) => http.post<SyntheticSuite>('/synthetics/suites', body),
  updateSuite: (id: string, body: Partial<SuiteInput>) => http.put<SyntheticSuite>(`/synthetics/suites/${enc(id)}`, body),
  deleteSuite: (id: string) => http.del(`/synthetics/suites/${enc(id)}`),
  runSuite: (id: string, body: { overrides?: TestOverrides } = {}) =>
    http.post<BatchDetail & { skipped: string[] }>(`/synthetics/suites/${enc(id)}/run`, body),
  variables: () => http.get<SyntheticVariable[]>('/synthetics/variables'),
  createVariable: (body: VariableInput) => http.post<SyntheticVariable>('/synthetics/variables', body),
  updateVariable: (id: string, body: VariableInput, force = false) => http.put<SyntheticVariable>(`/synthetics/variables/${enc(id)}${force ? '?force=1' : ''}`, body),
  deleteVariable: (id: string, force = false) => http.del(`/synthetics/variables/${enc(id)}${force ? '?force=1' : ''}`),
  totp: (id: string) => http.get<{ code: string; remaining: number }>(`/synthetics/variables/${enc(id)}/totp`),
  refreshVariable: (id: string) => http.post<{ ok: boolean; error?: string; variable: SyntheticVariable }>(`/synthetics/variables/${enc(id)}/refresh`),
  exportTests: (ids?: string[]) => http.get<string>('/synthetics/export', { ids: ids?.join(','), format: 'yaml' }),
  importRecording: (content: string) => http.post<ImportedRecording>('/synthetics/import-recording', { content }),
  startRecorder: (body: { url?: string; device?: DeviceId; config?: Record<string, unknown>; fromStep?: number; testId?: string | null }) =>
    http.post<RecorderState>('/synthetics/recorder/sessions', body),
  recorderInput: (id: string, input: RecorderInput) => http.post<InputReply>(`/synthetics/recorder/sessions/${enc(id)}/input`, input),
  recorderInspect: (id: string, x: number, y: number) => http.post<{ element: ElementInfo | null }>(`/synthetics/recorder/sessions/${enc(id)}/inspect`, { x, y }),
  recorderAssert: (id: string, a: RecorderAssertion) => http.post<{ steps: BrowserStep[]; step: BrowserStep }>(`/synthetics/recorder/sessions/${enc(id)}/assert`, a),
  recorderSetSteps: (id: string, steps: BrowserStep[]) => http.put<{ steps: BrowserStep[] }>(`/synthetics/recorder/sessions/${enc(id)}/steps`, { steps }),
  recorderFrame: (id: string, after: number, wait = 5000) => http.get<{ frame: RecorderFrame | null }>(`/synthetics/recorder/sessions/${enc(id)}/frame`, { after, wait }),
  stopRecorder: (id: string) =>
    http.del<{ steps: BrowserStep[]; tail: BrowserStep[]; device: DeviceId; viewport: { width: number; height: number } }>(`/synthetics/recorder/sessions/${enc(id)}`),
  recorderStreamUrl: (id: string) => `/api/v1/synthetics/recorder/sessions/${enc(id)}/stream`,
};

export const artifactUrl = (name: string | null | undefined) => (name ? `/api/v1/artifacts/${enc(name)}` : null);
export const baselineUrl = (id: string | null | undefined) => (id ? `/api/v1/synthetics/baselines/${enc(id)}.png` : null);

const LIVE = new Set(['queued', 'running']);
export const isLiveStatus = (s: string) => LIVE.has(s);

// ------------------------------------------------------------------ queries

export const useSyntheticsOverview = () =>
  useQuery({ queryKey: ['synthetics', 'overview'], queryFn: syntheticsApi.overview, refetchInterval: 30_000, placeholderData: keepPreviousData });

export const useCoverage = (appId: string | undefined, window: CoverageWindow) =>
  useQuery({
    queryKey: ['synthetics', 'coverage', appId ?? '', window],
    queryFn: () => syntheticsApi.coverage({ appId, window }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

export const useSyntheticTest = (id: string | undefined, window: StatsWindow) =>
  useQuery({
    queryKey: ['synthetics', 'test', id, window],
    queryFn: () => syntheticsApi.test(id!, window),
    enabled: Boolean(id),
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });

export const useTestResults = (id: string, q: { trigger?: RunTrigger; status?: 'failed'; location?: string; before?: string }) =>
  useQuery({
    queryKey: ['synthetics', 'results', id, q],
    queryFn: () => syntheticsApi.results(id, { ...q, limit: 50 }),
    placeholderData: keepPreviousData,
    // Fast while a run is in flight so "Run now" results appear as they finish.
    refetchInterval: (query) => (query.state.data?.items.some((r) => isLiveStatus(r.status)) ? 2000 : 30_000),
  });

export const useSyntheticRun = (id: string | undefined) =>
  useQuery({
    queryKey: ['synthetics', 'run', id],
    queryFn: () => syntheticsApi.run(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data && isLiveStatus(query.state.data.status) ? 1500 : false),
  });

export const useBatches = (q: { source?: string; status?: string; suiteId?: string; branch?: string; before?: string }) =>
  useQuery({
    queryKey: ['synthetics', 'batches', q],
    queryFn: () => syntheticsApi.batches({ ...q, limit: 50 }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => (query.state.data?.items.some((b) => b.status === 'running') ? 3000 : 30_000),
  });

export const useBatch = (id: string | undefined) =>
  useQuery({
    queryKey: ['synthetics', 'batch', id],
    queryFn: () => syntheticsApi.batch(id!),
    enabled: Boolean(id),
    refetchInterval: (query) => (query.state.data?.batch.status === 'running' ? 1500 : false),
  });

export const useSuites = () => useQuery({ queryKey: ['synthetics', 'suites'], queryFn: syntheticsApi.suites });

export const useSuite = (id: string | null) =>
  useQuery({ queryKey: ['synthetics', 'suite', id], queryFn: () => syntheticsApi.suite(id!), enabled: Boolean(id), placeholderData: keepPreviousData });

export const useVariables = () => useQuery({ queryKey: ['synthetics', 'variables'], queryFn: syntheticsApi.variables });
