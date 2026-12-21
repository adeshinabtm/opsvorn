import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  ChangeOutcome,
  EvalContext,
  EvalResult,
  ExperimentMetric,
  ExperimentResults,
  ExplainStep,
  FlagChange,
  FlagCodeRef,
  FlagCondition,
  FlagDetail,
  FlagEnvConfig,
  FlagEnvironment,
  FlagExperiment,
  FlagGuard,
  FlagImpact,
  FlagListResponse,
  FlagRolloutInfo,
  FlagSdkKey,
  FlagSegment,
  FlagType,
  FlagVariation,
  HygieneItem,
  RolloutStep,
  VariantSeries,
} from '@shared/flags';
import { http } from '../../lib/api';

/** `unchanged` when the submitted config equals the saved one. */
export type EnvChangeResult = (ChangeOutcome | { status: 'unchanged'; change: null }) & { flag: FlagDetail };
export type Explained = EvalResult & { trace?: ExplainStep[] };
export interface Exposures {
  environment: string;
  from: number;
  to: number;
  step: number;
  series: VariantSeries[];
  total: number;
}
export type Impact = FlagImpact & { from: number; to: number };

export interface NewFlagInput {
  key: string;
  type: FlagType;
  name: string;
  description: string;
  tags: string[];
  temporary: boolean;
  clientSide: boolean;
  serviceId: string | null;
  variations?: FlagVariation[];
  defaultOnVariation?: string;
  defaultOffVariation?: string;
}

export type FlagSettingsInput = Partial<{
  name: string;
  description: string;
  tags: string[];
  ownerId: string | null;
  temporary: boolean;
  clientSide: boolean;
  serviceId: string | null;
  guard: Partial<FlagGuard>;
  variations: FlagVariation[];
  defaultOnVariation: string;
  defaultOffVariation: string;
}>;

export interface EnvChangeInput {
  config: FlagEnvConfig;
  baseVersion?: number;
  comment?: string;
  scheduleAt?: string | null;
}

export interface RolloutInput {
  envKey: string;
  ruleId: string | null;
  variation: string;
  baseline?: string;
  steps?: RolloutStep[];
  bucketBy?: string;
  comment?: string;
}

export interface SegmentInput {
  name: string;
  description: string;
  included: string[];
  excluded: string[];
  rules: Array<{ id?: string; conditions: FlagCondition[] }>;
  tags: string[];
}

export type MetricInput = Omit<ExperimentMetric, 'id'> & { id?: string };

export interface ExperimentInput {
  name: string;
  hypothesis: string;
  flagKey: string;
  envKey: string;
  controlVariation: string;
  variations: string[];
  metrics: MetricInput[];
  confidence: number;
}

export interface EnvironmentInput {
  key: string;
  name: string;
  color?: string;
  requireApproval?: boolean;
  production?: boolean;
  copyFrom?: string | null;
}

export type EnvironmentPatch = Partial<Pick<FlagEnvironment, 'name' | 'color' | 'requireApproval' | 'production' | 'position'>>;

export type RolloutAction = 'pause' | 'resume' | 'rollback' | 'advance' | 'complete';

const enc = encodeURIComponent;
const flagPath = (key: string) => `/flags/${enc(key)}`;

/** Client for /api/v1/flags (see docs/feature-flags.md). */
export const flagsApi = {
  list: (archived: boolean) => http.get<FlagListResponse>('/flags', { archived: archived ? 1 : undefined }),
  flag: (key: string) => http.get<FlagDetail>(flagPath(key)),
  create: (input: NewFlagInput) => http.post<FlagDetail>('/flags', input),
  update: (key: string, input: FlagSettingsInput) => http.patch<FlagDetail>(flagPath(key), input),
  archive: (key: string) => http.post<FlagDetail>(`${flagPath(key)}/archive`),
  restore: (key: string) => http.post<FlagDetail>(`${flagPath(key)}/restore`),
  remove: (key: string) => http.del<void>(flagPath(key)),

  setConfig: (key: string, env: string, input: EnvChangeInput) => http.put<EnvChangeResult>(`${flagPath(key)}/envs/${enc(env)}`, input),
  toggle: (key: string, env: string, input: { enabled: boolean; comment?: string; scheduleAt?: string | null }) =>
    http.post<EnvChangeResult>(`${flagPath(key)}/envs/${enc(env)}/toggle`, input),
  simulate: (key: string, env: string, context: EvalContext, config?: FlagEnvConfig) => http.post<Explained>(`${flagPath(key)}/evaluate`, { env, context, config }),

  flagChanges: (key: string) => http.get<FlagChange[]>(`${flagPath(key)}/changes`, { limit: 200 }),
  exposures: (key: string, env: string, from: number, to: number) => http.get<Exposures>(`${flagPath(key)}/exposures`, { env, from, to }),
  impact: (key: string, from: number, to: number) => http.get<Impact>(`${flagPath(key)}/impact`, { from, to }),
  codeRefs: (key: string) => http.get<FlagCodeRef[]>(`${flagPath(key)}/code-refs`),

  flagRollouts: (key: string) => http.get<FlagRolloutInfo[]>(`${flagPath(key)}/rollouts`),
  startRollout: (key: string, input: RolloutInput) => http.post<FlagRolloutInfo>(`${flagPath(key)}/rollouts`, input),
  rollouts: (active: boolean) => http.get<FlagRolloutInfo[]>('/flags/rollouts', { active: active ? 1 : undefined, limit: 200 }),
  rolloutAction: (id: string, action: RolloutAction, reason?: string) =>
    http.post<FlagRolloutInfo>(`/flags/rollouts/${id}/${action}`, action === 'pause' || action === 'rollback' ? { reason: reason ?? '' } : undefined),

  changes: (q: { status?: string; env?: string; flag?: string; limit?: number }) => http.get<FlagChange[]>('/flags/changes', q),
  review: (id: string, decision: 'approve' | 'reject', comment: string) => http.post<FlagChange>(`/flags/changes/${id}/${decision}`, { comment }),
  cancelChange: (id: string) => http.post<FlagChange>(`/flags/changes/${id}/cancel`),

  environments: () => http.get<FlagEnvironment[]>('/flags/environments'),
  createEnvironment: (input: EnvironmentInput) => http.post<FlagEnvironment>('/flags/environments', input),
  updateEnvironment: (key: string, patch: EnvironmentPatch) => http.patch<FlagEnvironment>(`/flags/environments/${enc(key)}`, patch),
  reorderEnvironments: (keys: string[]) => http.put<FlagEnvironment[]>('/flags/environments/order', { keys }),
  deleteEnvironment: (key: string) => http.del<void>(`/flags/environments/${enc(key)}`),

  sdkKeys: () => http.get<FlagSdkKey[]>('/flags/sdk-keys'),
  createSdkKey: (input: { name: string; envKey: string; kind: 'server' | 'client'; allowedOrigins: string[] }) =>
    http.post<{ key: string; sdkKey: FlagSdkKey }>('/flags/sdk-keys', input),
  updateSdkKey: (id: string, patch: { name?: string; allowedOrigins?: string[] }) => http.patch<FlagSdkKey>(`/flags/sdk-keys/${id}`, patch),
  revokeSdkKey: (id: string) => http.post<FlagSdkKey>(`/flags/sdk-keys/${id}/revoke`),
  deleteSdkKey: (id: string) => http.del<void>(`/flags/sdk-keys/${id}`),

  segments: () => http.get<FlagSegment[]>('/flags/segments'),
  segment: (key: string) => http.get<FlagSegment>(`/flags/segments/${enc(key)}`),
  createSegment: (input: SegmentInput & { key: string }) => http.post<FlagSegment>('/flags/segments', input),
  updateSegment: (key: string, input: Partial<SegmentInput> & { baseVersion: number }) => http.patch<FlagSegment>(`/flags/segments/${enc(key)}`, input),
  deleteSegment: (key: string) => http.del<void>(`/flags/segments/${enc(key)}`),

  experiments: (flag?: string) => http.get<FlagExperiment[]>('/flags/experiments', { flag }),
  experiment: (id: string) => http.get<FlagExperiment>(`/flags/experiments/${id}`),
  createExperiment: (input: ExperimentInput) => http.post<FlagExperiment>('/flags/experiments', input),
  updateExperiment: (id: string, input: Partial<Omit<ExperimentInput, 'flagKey'>> & { decision?: string | null }) =>
    http.patch<FlagExperiment>(`/flags/experiments/${id}`, input),
  deleteExperiment: (id: string) => http.del<void>(`/flags/experiments/${id}`),
  startExperiment: (id: string) => http.post<FlagExperiment>(`/flags/experiments/${id}/start`),
  stopExperiment: (id: string, decision: string | null) => http.post<FlagExperiment>(`/flags/experiments/${id}/stop`, { decision }),
  experimentResults: (id: string) => http.get<ExperimentResults>(`/flags/experiments/${id}/results`),

  hygiene: () => http.get<HygieneItem[]>('/flags/hygiene'),
};

// Every flags query key starts with "flags", so one invalidation refreshes the whole area.
export const FLAGS = 'flags';
const LIVE = 30_000;

export const useFlagList = (archived = false) =>
  useQuery({ queryKey: [FLAGS, 'list', archived], queryFn: () => flagsApi.list(archived), refetchInterval: LIVE, placeholderData: keepPreviousData });
export const useFlag = (key: string) => useQuery({ queryKey: [FLAGS, 'flag', key], queryFn: () => flagsApi.flag(key), refetchInterval: LIVE, enabled: key !== '' });
export const useFlagChanges = (key: string) => useQuery({ queryKey: [FLAGS, 'flag-changes', key], queryFn: () => flagsApi.flagChanges(key), refetchInterval: LIVE });
export const useFlagRollouts = (key: string) => useQuery({ queryKey: [FLAGS, 'flag-rollouts', key], queryFn: () => flagsApi.flagRollouts(key), refetchInterval: LIVE });
export const useExposures = (key: string, env: string, from: number, to: number) =>
  useQuery({ queryKey: [FLAGS, 'exposures', key, env, from, to], queryFn: () => flagsApi.exposures(key, env, from, to), placeholderData: keepPreviousData });
export const useImpact = (key: string, from: number, to: number) =>
  useQuery({ queryKey: [FLAGS, 'impact', key, from, to], queryFn: () => flagsApi.impact(key, from, to), placeholderData: keepPreviousData });
export const useCodeRefs = (key: string) => useQuery({ queryKey: [FLAGS, 'code-refs', key], queryFn: () => flagsApi.codeRefs(key) });
export const useEnvironments = () => useQuery({ queryKey: [FLAGS, 'environments'], queryFn: flagsApi.environments });
export const useSdkKeys = (enabled: boolean) => useQuery({ queryKey: [FLAGS, 'sdk-keys'], queryFn: flagsApi.sdkKeys, enabled });
export const useChangeInbox = (status: string) =>
  useQuery({ queryKey: [FLAGS, 'changes', status], queryFn: () => flagsApi.changes({ status: status || undefined, limit: 200 }), refetchInterval: LIVE, placeholderData: keepPreviousData });
export const useRollouts = (active: boolean) => useQuery({ queryKey: [FLAGS, 'rollouts', active], queryFn: () => flagsApi.rollouts(active), refetchInterval: LIVE });
export const useSegments = () => useQuery({ queryKey: [FLAGS, 'segments'], queryFn: flagsApi.segments });
export const useSegment = (key: string) => useQuery({ queryKey: [FLAGS, 'segment', key], queryFn: () => flagsApi.segment(key) });
export const useExperiments = (flag?: string) => useQuery({ queryKey: [FLAGS, 'experiments', flag ?? null], queryFn: () => flagsApi.experiments(flag) });
export const useExperiment = (id: string) => useQuery({ queryKey: [FLAGS, 'experiment', id], queryFn: () => flagsApi.experiment(id), refetchInterval: LIVE });
export const useExperimentResults = (id: string, enabled: boolean) =>
  useQuery({ queryKey: [FLAGS, 'experiment-results', id], queryFn: () => flagsApi.experimentResults(id), enabled, refetchInterval: 60_000 });
export const useHygiene = () => useQuery({ queryKey: [FLAGS, 'hygiene'], queryFn: flagsApi.hygiene });
