import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  AfterActionReport,
  ChaosDefinition,
  ChaosEnvironment,
  ChaosFinding,
  ChaosPolicy,
  ChaosSample,
  ChaosTargetDef,
  ChaosTargetSelector,
  CheckState,
  DetectionResult,
  DrillReport,
  DryRunResult,
  FaultCategory,
  FaultSpec,
  FaultType,
  GamedayChecklistItem,
  GamedayItem,
  GamedayNote,
  JournalEntry,
  KillSwitchState,
  PhaseState,
  PreflightProblem,
  ReadinessIssue,
  ResilienceScore,
  RunEvent,
  StepState,
  TargetResolution,
} from '@shared/chaos';
import { http } from '../../lib/api';

// Client for /api/v1/chaos. Shapes mirror apps/server/src/api/chaos.ts.

export interface Experiment {
  id: string;
  name: string;
  hypothesis: string;
  serviceId: string | null;
  serviceName: string | null;
  team: string;
  environment: ChaosEnvironment;
  tags: string[];
  definition: ChaosDefinition;
  channelIds: string[];
  scheduleCron: string | null;
  scheduleTimezone: string;
  scheduleEnabled: boolean;
  nextRunAt: string | null;
  version: number;
  approvedVersion: number | null;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  updatedByName: string | null;
  lastRunId: string | null;
  lastRunAt: string | null;
  lastStatus: RunStatus | null;
  lastVerdict: Verdict | null;
  faults: FaultType[];
  plannedSec: number;
  createdAt: string;
  updatedAt: string;
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'halted' | 'failed' | 'cancelled';
export type Verdict = 'held' | 'failed' | 'inconclusive';

export interface RunSummary {
  id: string;
  experimentId: string;
  experimentVersion: number;
  name: string;
  serviceId: string | null;
  environment: ChaosEnvironment;
  trigger: 'manual' | 'schedule' | 'gameday';
  gamedayId: string | null;
  triggeredBy: string | null;
  status: RunStatus;
  phase: string;
  verdict: Verdict | null;
  haltReason: string | null;
  haltedBy: string | null;
  detections: DetectionResult[];
  findings: ChaosFinding[];
  faultStartedAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  heartbeatAt: string | null;
  createdAt: string;
  steps: number;
  activeFaults: number;
  checksFailing: number;
}

export interface ExperimentDetail extends Experiment {
  createdByName: string | null;
  runs: RunSummary[];
  problems: PreflightProblem[];
  approvalRequired: boolean;
}

export interface RunDetail extends Omit<RunSummary, 'steps' | 'activeFaults' | 'checksFailing'> {
  plan: { definition: ChaosDefinition; targets: TargetResolution[] };
  phases: PhaseState[];
  steps: StepState[];
  checks: CheckState[];
  samples: ChaosSample[];
  events: RunEvent[];
  journal: JournalEntry[];
  live: boolean;
  driven: boolean;
  triggeredByName: string | null;
  serviceName: string | null;
}

export interface DrillRunSummary {
  id: string;
  drillId: string;
  serviceId: string | null;
  alertId: number | null;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  trigger: string;
  gamedayId: string | null;
  resolution: DrillReport['resolution'];
  ttpSec: number | null;
  ttaSec: number | null;
  ackedBy: string | null;
  issues: number;
  startedAt: string;
  endedAt: string | null;
}

export interface ChaosOverview {
  killSwitch: KillSwitchState;
  policy: ChaosPolicy;
  guardrails: { localHostFaults: boolean; processFaults: boolean; cloudTerminate: boolean; cloudApi: boolean };
  liveRuns: RunSummary[];
  runningDrills: DrillRunSummary[];
  runningGamedays: Array<{ id: string; name: string }>;
}

export interface Drill {
  id: string;
  name: string;
  description: string;
  serviceId: string;
  serviceName: string | null;
  team: string;
  severity: 'critical' | 'high' | 'warning' | 'info';
  autoResolveMinutes: number;
  resolveOnAck: boolean;
  ackTargetSec: number;
  scheduleCron: string | null;
  scheduleTimezone: string;
  scheduleEnabled: boolean;
  nextRunAt: string | null;
  lastRunId: string | null;
  lastRunAt: string | null;
  lastRun: DrillRunSummary | null;
  createdAt: string;
}

export interface Readiness {
  policyId: string | null;
  policyName: string | null;
  /** People the first escalation step would page right now. */
  firstResponders: Array<{ userId: string; name: string }>;
  issues: ReadinessIssue[];
}

export interface DrillDetail extends Drill {
  runs: DrillRunSummary[];
  readiness: Readiness | null;
}

export interface DrillRunDetail {
  id: string;
  drillId: string;
  drillName: string | null;
  ackTargetSec: number | null;
  serviceId: string | null;
  serviceName: string | null;
  alertId: number | null;
  status: DrillRunSummary['status'];
  trigger: string;
  gamedayId: string | null;
  report: DrillReport | null;
  startedAt: string;
  endedAt: string | null;
  resolveBy: string | null;
}

export interface GamedaySummary {
  id: string;
  name: string;
  description: string;
  scheduledAt: string | null;
  status: 'planned' | 'running' | 'completed' | 'cancelled';
  facilitatorId: string | null;
  facilitatorName: string | null;
  participants: string[];
  checklist: GamedayChecklistItem[];
  items: GamedayItem[];
  notes: number;
  done: number;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface Gameday extends Omit<GamedaySummary, 'notes' | 'done'> {
  timeline: GamedayNote[];
  report: AfterActionReport | null;
  people: Array<{ id: string; name: string }>;
  runs: RunSummary[];
  drillRuns: DrillRunSummary[];
}

export interface ProxyRoute {
  id: string;
  name: string;
  protocol: 'http' | 'tcp';
  locationId: string;
  listenHost: string;
  listenPort: number;
  upstream: string;
  serviceId: string | null;
  enabled: boolean;
  builtin: boolean;
  status: { listening: boolean; port: number | null; error: string | null; activeFaults: number } | null;
  createdAt: string;
}

export interface Cluster {
  id: string;
  name: string;
  apiUrl: string;
  insecureSkipTlsVerify: boolean;
  namespaces: string[];
  hasCaCert: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface TargetOptions {
  locations: Array<{ id: string; name: string; builtin: boolean; online: boolean }>;
  routes: Array<{ id: string; name: string; protocol: 'http' | 'tcp'; locationId: string; listen: string; upstream: string; enabled: boolean }>;
  clusters: Array<{ id: string; name: string; namespaces: string[] }>;
  awsAccounts: Array<{ id: string; name: string }>;
  cloudApi: boolean;
  localHostFaults: boolean;
}

export interface ExperimentInput {
  name: string;
  hypothesis: string;
  serviceId: string | null;
  team: string;
  environment: ChaosEnvironment;
  tags: string[];
  definition: ChaosDefinition;
  channelIds: string[];
  scheduleCron: string | null;
  scheduleTimezone: string;
  scheduleEnabled: boolean;
}

export type DrillInput = Pick<
  Drill,
  'name' | 'description' | 'serviceId' | 'team' | 'severity' | 'autoResolveMinutes' | 'resolveOnAck' | 'ackTargetSec' | 'scheduleCron' | 'scheduleTimezone' | 'scheduleEnabled'
>;

export interface GamedayInput {
  name: string;
  description?: string;
  scheduledAt?: string | null;
  facilitatorId?: string | null;
  participants?: string[];
  checklist?: Array<{ id?: string; text: string; done?: boolean }>;
  items?: Array<{ id?: string; kind: 'experiment' | 'drill'; refId: string }>;
}

export interface RouteInput {
  name: string;
  protocol: 'http' | 'tcp';
  locationId: string;
  listenHost: string;
  listenPort: number;
  upstream: string;
  serviceId: string | null;
  enabled: boolean;
}

export interface ClusterInput {
  name: string;
  apiUrl: string;
  token?: string;
  caCert?: string | null;
  insecureSkipTlsVerify: boolean;
  namespaces: string[];
}

const { get, post, put, patch, del } = http;

export const chaosApi = {
  overview: () => get<ChaosOverview>('/chaos/overview'),
  faults: () => get<{ faults: FaultSpec[]; categories: Record<FaultCategory, { label: string; description: string }> }>('/chaos/faults'),
  killSwitch: (engaged: boolean, reason: string) => post<{ state?: KillSwitchState; halted: number; cancelled: number; drills: number }>('/chaos/kill-switch', { engaged, reason }),
  policy: () => get<ChaosPolicy>('/chaos/policy'),
  setPolicy: (p: ChaosPolicy) => put<ChaosPolicy>('/chaos/policy', p),
  targetOptions: () => get<TargetOptions>('/chaos/target-options'),
  preview: (target: ChaosTargetDef, blastRadius?: ChaosDefinition['blastRadius']) => post<TargetResolution>('/chaos/targets/preview', { target, blastRadius }),

  experiments: () => get<Experiment[]>('/chaos/experiments'),
  experiment: (id: string) => get<ExperimentDetail>(`/chaos/experiments/${id}`),
  createExperiment: (body: ExperimentInput) => post<Experiment>('/chaos/experiments', body),
  updateExperiment: (id: string, body: Partial<ExperimentInput>) => patch<Experiment>(`/chaos/experiments/${id}`, body),
  deleteExperiment: (id: string) => del<void>(`/chaos/experiments/${id}`),
  cloneExperiment: (id: string) => post<Experiment>(`/chaos/experiments/${id}/clone`),
  dryRun: (id: string) => post<DryRunResult>(`/chaos/experiments/${id}/dry-run`),
  approve: (id: string, version: number) => post<Experiment>(`/chaos/experiments/${id}/approve`, { version }),
  run: (id: string) => post<RunSummary>(`/chaos/experiments/${id}/run`),

  runs: (q: { experimentId?: string; status?: string; live?: boolean; limit?: number } = {}) =>
    get<RunSummary[]>('/chaos/runs', { experimentId: q.experimentId, status: q.status, live: q.live ? '1' : undefined, limit: q.limit }),
  runDetail: (id: string) => get<RunDetail>(`/chaos/runs/${id}`),
  halt: (id: string, reason = '') => post<{ result: string }>(`/chaos/runs/${id}/halt`, { reason }),
  recover: (id: string) => post<{ result: string }>(`/chaos/runs/${id}/recover`),

  routes: () => get<ProxyRoute[]>('/chaos/routes'),
  createRoute: (body: RouteInput) => post<ProxyRoute>('/chaos/routes', body),
  updateRoute: (id: string, body: Partial<RouteInput>) => patch<ProxyRoute>(`/chaos/routes/${id}`, body),
  deleteRoute: (id: string) => del<void>(`/chaos/routes/${id}`),

  clusters: () => get<Cluster[]>('/chaos/clusters'),
  createCluster: (body: ClusterInput) => post<Cluster>('/chaos/clusters', body),
  updateCluster: (id: string, body: Partial<ClusterInput>) => patch<Cluster>(`/chaos/clusters/${id}`, body),
  deleteCluster: (id: string) => del<void>(`/chaos/clusters/${id}`),
  testCluster: (id: string) => post<{ ok: boolean; version: string | null; error: string | null }>(`/chaos/clusters/${id}/test`),

  drills: () => get<Drill[]>('/chaos/drills'),
  drill: (id: string) => get<DrillDetail>(`/chaos/drills/${id}`),
  createDrill: (body: DrillInput) => post<Drill>('/chaos/drills', body),
  updateDrill: (id: string, body: Partial<DrillInput>) => patch<Drill>(`/chaos/drills/${id}`, body),
  deleteDrill: (id: string) => del<void>(`/chaos/drills/${id}`),
  runDrill: (id: string) => post<{ id: string; alertId: number | null }>(`/chaos/drills/${id}/run`),
  drillRun: (id: string) => get<DrillRunDetail>(`/chaos/drill-runs/${id}`),
  stopDrillRun: (id: string) => post<DrillRunDetail>(`/chaos/drill-runs/${id}/stop`),
  readiness: (serviceId: string) => get<Readiness>('/chaos/readiness', { serviceId }),

  gamedays: () => get<GamedaySummary[]>('/chaos/gamedays'),
  gameday: (id: string) => get<Gameday>(`/chaos/gamedays/${id}`),
  createGameday: (body: GamedayInput) => post<Gameday>('/chaos/gamedays', body),
  updateGameday: (id: string, body: Partial<GamedayInput>) => patch<Gameday>(`/chaos/gamedays/${id}`, body),
  deleteGameday: (id: string) => del<void>(`/chaos/gamedays/${id}`),
  startGameday: (id: string) => post<Gameday>(`/chaos/gamedays/${id}/start`),
  runNext: (id: string, itemId: string | null = null) => post<Gameday>(`/chaos/gamedays/${id}/run-next`, { itemId }),
  skipItem: (id: string, itemId: string) => post<Gameday>(`/chaos/gamedays/${id}/items/${itemId}/skip`),
  addNote: (id: string, text: string) => post<Gameday>(`/chaos/gamedays/${id}/notes`, { text }),
  checkItem: (id: string, itemId: string, done: boolean) => post<Gameday>(`/chaos/gamedays/${id}/checklist/${itemId}`, { done }),
  finishGameday: (id: string, outcome: 'completed' | 'cancelled') => post<Gameday>(`/chaos/gamedays/${id}/finish`, { outcome }),
  regenerateReport: (id: string) => post<Gameday>(`/chaos/gamedays/${id}/report`),
  updateReport: (id: string, body: { summary?: string; whatBroke?: string; actionItems?: Array<{ id?: string; text: string; owner?: string; done: boolean }> }) =>
    patch<Gameday>(`/chaos/gamedays/${id}/report`, body),

  score: (q: { serviceId?: string; days?: number } = {}) => get<ResilienceScore[]>('/chaos/score', q),
};

const LIVE_MS = 2000;
const isLiveStatus = (s: string | undefined) => s === 'queued' || s === 'running';

export const useChaosOverview = () => useQuery({ queryKey: ['chaos', 'overview'], queryFn: chaosApi.overview, refetchInterval: (q) => (q.state.data?.liveRuns.length ? LIVE_MS : 15_000) });
export const useFaultCatalog = () => useQuery({ queryKey: ['chaos', 'faults'], queryFn: chaosApi.faults, staleTime: Infinity });
export const useChaosPolicy = () => useQuery({ queryKey: ['chaos', 'policy'], queryFn: chaosApi.policy });
export const useTargetOptions = () => useQuery({ queryKey: ['chaos', 'target-options'], queryFn: chaosApi.targetOptions });
export const useExperiments = () => useQuery({ queryKey: ['chaos', 'experiments'], queryFn: chaosApi.experiments, refetchInterval: 30_000 });
export const useExperiment = (id: string | undefined) =>
  useQuery({
    queryKey: ['chaos', 'experiment', id],
    queryFn: () => chaosApi.experiment(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => isLiveStatus(r.status)) ? LIVE_MS : 30_000),
  });
export const useRuns = (q: { status?: string; live?: boolean; limit?: number } = {}) =>
  useQuery({
    queryKey: ['chaos', 'runs', q],
    queryFn: () => chaosApi.runs(q),
    placeholderData: keepPreviousData,
    refetchInterval: (s) => (s.state.data?.some((r) => isLiveStatus(r.status)) ? LIVE_MS : 30_000),
  });
export const useRun = (id: string | undefined) =>
  useQuery({
    queryKey: ['chaos', 'run', id],
    queryFn: () => chaosApi.runDetail(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.live ? 1000 : false),
  });
export const useRoutes = () => useQuery({ queryKey: ['chaos', 'routes'], queryFn: chaosApi.routes });
export const useClusters = () => useQuery({ queryKey: ['chaos', 'clusters'], queryFn: chaosApi.clusters });
export const useDrills = () => useQuery({ queryKey: ['chaos', 'drills'], queryFn: chaosApi.drills, refetchInterval: 30_000 });
export const useDrill = (id: string | undefined) =>
  useQuery({
    queryKey: ['chaos', 'drill', id],
    queryFn: () => chaosApi.drill(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === 'running') ? LIVE_MS : 30_000),
  });
export const useDrillRun = (id: string | undefined) =>
  useQuery({
    queryKey: ['chaos', 'drill-run', id],
    queryFn: () => chaosApi.drillRun(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.status === 'running' ? LIVE_MS : false),
  });
export const useGamedays = () => useQuery({ queryKey: ['chaos', 'gamedays'], queryFn: chaosApi.gamedays, refetchInterval: 30_000 });
export const useGameday = (id: string | undefined) =>
  useQuery({
    queryKey: ['chaos', 'gameday', id],
    queryFn: () => chaosApi.gameday(id!),
    enabled: Boolean(id),
    refetchInterval: (q) => (q.state.data?.status === 'running' ? LIVE_MS : false),
  });
export const useScores = (days = 90) => useQuery({ queryKey: ['chaos', 'score', days], queryFn: () => chaosApi.score({ days }), refetchInterval: 60_000 });

export type { ChaosTargetSelector };
