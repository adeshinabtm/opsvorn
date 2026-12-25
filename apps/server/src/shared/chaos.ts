// Chaos engineering: experiment definitions, the fault catalog and run records shared by the server and
// the web app (no Node imports). An experiment injects bounded faults into chosen targets while Opsvorn's
// own monitors, SLOs and metric queries guard the steady state, and checks that the monitors and pages
// you expect actually fire. See docs/chaos.md.
import type { Measure, QuerySource, RangeReducer } from './query';

export const CHAOS_ENVIRONMENTS = ['development', 'staging', 'production'] as const;
export type ChaosEnvironment = (typeof CHAOS_ENVIRONMENTS)[number];

// ---------------------------------------------------------------- targets

export const TARGET_KINDS = ['host', 'proxy', 'kubernetes', 'aws', 'aws_fis'] as const;
export type ChaosTargetKind = (typeof TARGET_KINDS)[number];

export type ChaosTargetSelector =
  /** Runner hosts: the built-in location (the server) or private locations, optionally narrowed by host tags. */
  | { kind: 'host'; locationIds: string[]; hostTags?: Record<string, string> }
  /** Fault-injection proxy routes (see chaos proxy routes). */
  | { kind: 'proxy'; routeIds: string[] }
  /** Pods (or deployments) in one namespace by label selector, optionally by name. */
  | { kind: 'kubernetes'; clusterId: string; namespace: string; resource: 'pods' | 'deployments'; selector: string; names?: string[] }
  /** EC2 instances by tag (every tag must match). */
  | { kind: 'aws'; accountId: string; region: string; tags: Record<string, string> }
  /** An AWS Fault Injection Service experiment template. */
  | { kind: 'aws_fis'; accountId: string; region: string; templateId: string };

/** What a Kubernetes fault acts on. */
export const k8sResource = (fault: FaultType): 'pods' | 'deployments' => (fault === 'k8s_pod_delete' ? 'pods' : 'deployments');

export interface ChaosTargetDef {
  /** Referenced by fault steps (`t1`, `checkout-pods` …). */
  id: string;
  name: string;
  selector: ChaosTargetSelector;
}

/** One concrete thing a fault acts on, as resolved for a dry run or a run. */
export interface ResolvedTarget {
  id: string;
  label: string;
  /** Private location the fault runs on (host faults and runner proxy routes); null = the server. */
  locationId: string | null;
  meta?: Record<string, unknown>;
}

export interface TargetResolution {
  targetId: string;
  name: string;
  kind: ChaosTargetKind;
  /** Everything the selector matched. */
  matched: number;
  /** What the run would act on after blast-radius limits. */
  selected: ResolvedTarget[];
  /** How many matches the blast radius left out. */
  excluded: number;
  warnings: string[];
  error?: string;
}

// ---------------------------------------------------------------- faults

export const FAULT_TYPES = [
  'cpu_stress',
  'memory_pressure',
  'disk_fill',
  'process_kill',
  'process_pause',
  'http_latency',
  'http_error',
  'http_abort',
  'http_throttle',
  'tcp_latency',
  'tcp_blackhole',
  'tcp_reset',
  'k8s_pod_delete',
  'k8s_scale',
  'k8s_rollout_restart',
  'aws_ec2_stop',
  'aws_ec2_reboot',
  'aws_ec2_terminate',
  'aws_fis_experiment',
] as const;
export type FaultType = (typeof FAULT_TYPES)[number];

export type FaultCategory = 'host' | 'network' | 'kubernetes' | 'cloud';

export interface FaultParam {
  key: string;
  label: string;
  type: 'number' | 'string' | 'enum' | 'boolean';
  default?: number | string | boolean;
  min?: number;
  max?: number;
  unit?: string;
  options?: readonly string[];
  help?: string;
  required?: boolean;
}

export interface FaultSpec {
  type: FaultType;
  name: string;
  category: FaultCategory;
  target: ChaosTargetKind;
  /** What it does, for the fault library. */
  description: string;
  /** How it is undone. */
  revert: string;
  /** server: needs server-side credentials (Kubernetes, cloud), so it always runs inside Opsvorn. */
  runsOn: 'anywhere' | 'server';
  risk: 'low' | 'medium' | 'high';
  /** Acts once (a kill, a reboot): the duration is how long Opsvorn watches afterwards. */
  oneShot?: boolean;
  params: FaultParam[];
}

const HTTP_MATCH: FaultParam[] = [
  { key: 'percent', label: 'Requests affected', type: 'number', default: 100, min: 1, max: 100, unit: '%' },
  { key: 'pathPrefix', label: 'Path prefix', type: 'string', default: '', help: 'Only requests whose path starts with this (empty = all).' },
  { key: 'method', label: 'Method', type: 'string', default: '', help: 'Only this HTTP method (empty = all).' },
  { key: 'header', label: 'Header match', type: 'string', default: '', help: '"name: value" a request must carry, e.g. "x-canary: 1".' },
];

export const FAULT_CATALOG: readonly FaultSpec[] = [
  {
    type: 'cpu_stress',
    name: 'CPU stress',
    category: 'host',
    target: 'host',
    description: 'Burns CPU on the runner host with worker threads: as many cores and as much load as you choose, in 100 ms duty cycles.',
    revert: 'Worker threads are terminated.',
    runsOn: 'anywhere',
    risk: 'low',
    params: [
      { key: 'cores', label: 'Cores', type: 'number', default: 1, min: 1, max: 64 },
      { key: 'percent', label: 'Load per core', type: 'number', default: 80, min: 1, max: 100, unit: '%' },
    ],
  },
  {
    type: 'memory_pressure',
    name: 'Memory pressure',
    category: 'host',
    target: 'host',
    description: 'Fills the amount of memory you choose in the runner process, leaving at least 10% of RAM free.',
    revert: 'The memory is released.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [{ key: 'mb', label: 'Memory', type: 'number', default: 256, min: 1, max: 65_536, unit: 'MB' }],
  },
  {
    type: 'disk_fill',
    name: 'Disk fill',
    category: 'host',
    target: 'host',
    description: 'Writes a temporary file of the size you choose in the temp directory (or OPSVORN_CHAOS_DISK_DIR), keeping at least 5% of the disk free.',
    revert: 'The file is deleted.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [{ key: 'mb', label: 'Size', type: 'number', default: 512, min: 1, max: 1_048_576, unit: 'MB' }],
  },
  {
    type: 'process_kill',
    name: 'Process kill',
    category: 'host',
    target: 'host',
    description: 'Sends SIGTERM or SIGKILL to processes with this name. Only names listed in OPSVORN_CHAOS_PROCESS_ALLOWLIST on that host can be targeted.',
    revert: 'Nothing to undo; your supervisor should restart the process (that is the experiment).',
    runsOn: 'anywhere',
    risk: 'high',
    oneShot: true,
    params: [
      { key: 'name', label: 'Process name', type: 'string', required: true, help: 'Executable name as shown by ps (for example "nginx").' },
      { key: 'signal', label: 'Signal', type: 'enum', options: ['SIGTERM', 'SIGKILL'], default: 'SIGTERM' },
      { key: 'maxCount', label: 'At most', type: 'number', default: 1, min: 1, max: 50, unit: 'processes' },
    ],
  },
  {
    type: 'process_pause',
    name: 'Process pause',
    category: 'host',
    target: 'host',
    description: 'Freezes processes with SIGSTOP for the step duration (they hold connections but answer nothing). Allowlisted names only.',
    revert: 'SIGCONT resumes every paused process.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [
      { key: 'name', label: 'Process name', type: 'string', required: true },
      { key: 'maxCount', label: 'At most', type: 'number', default: 1, min: 1, max: 50, unit: 'processes' },
    ],
  },
  {
    type: 'http_latency',
    name: 'HTTP latency',
    category: 'network',
    target: 'proxy',
    description: 'Delays requests through an HTTP proxy route by a fixed latency plus random jitter.',
    revert: 'The proxy passes requests straight through again.',
    runsOn: 'anywhere',
    risk: 'low',
    params: [
      { key: 'latencyMs', label: 'Latency', type: 'number', default: 300, min: 1, max: 120_000, unit: 'ms' },
      { key: 'jitterMs', label: 'Jitter', type: 'number', default: 0, min: 0, max: 60_000, unit: 'ms' },
      ...HTTP_MATCH,
    ],
  },
  {
    type: 'http_error',
    name: 'HTTP errors',
    category: 'network',
    target: 'proxy',
    description: 'Answers a share of requests with an error status instead of forwarding them.',
    revert: 'The proxy forwards every request again.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [{ key: 'status', label: 'Status code', type: 'number', default: 503, min: 400, max: 599 }, ...HTTP_MATCH.map((p) => (p.key === 'percent' ? { ...p, default: 50 } : p))],
  },
  {
    type: 'http_abort',
    name: 'HTTP abort',
    category: 'network',
    target: 'proxy',
    description: 'Resets the connection (TCP RST) for a share of requests, like a crashed upstream.',
    revert: 'The proxy forwards every request again.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: HTTP_MATCH.map((p) => (p.key === 'percent' ? { ...p, default: 25 } : p)),
  },
  {
    type: 'http_throttle',
    name: 'Bandwidth throttle',
    category: 'network',
    target: 'proxy',
    description: 'Limits response bandwidth through the proxy, like a congested link.',
    revert: 'Responses stream at full speed again.',
    runsOn: 'anywhere',
    risk: 'low',
    params: [{ key: 'kbps', label: 'Bandwidth', type: 'number', default: 64, min: 1, max: 1_000_000, unit: 'KB/s' }, ...HTTP_MATCH],
  },
  {
    type: 'tcp_latency',
    name: 'TCP latency',
    category: 'network',
    target: 'proxy',
    description: 'Delays every chunk of data in both directions through a TCP proxy route (databases, caches, queues).',
    revert: 'Data flows without delay again.',
    runsOn: 'anywhere',
    risk: 'low',
    params: [{ key: 'latencyMs', label: 'Latency', type: 'number', default: 200, min: 1, max: 60_000, unit: 'ms' }],
  },
  {
    type: 'tcp_blackhole',
    name: 'TCP blackhole',
    category: 'network',
    target: 'proxy',
    description: 'Silently stops forwarding data: connections stay open but nothing arrives, like a network partition.',
    revert: 'Held data is delivered and new connections reach the upstream.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [],
  },
  {
    type: 'tcp_reset',
    name: 'TCP reset',
    category: 'network',
    target: 'proxy',
    description: 'Resets open connections and refuses new ones with a TCP RST.',
    revert: 'New connections are forwarded again.',
    runsOn: 'anywhere',
    risk: 'medium',
    params: [],
  },
  {
    type: 'k8s_pod_delete',
    name: 'Delete pods',
    category: 'kubernetes',
    target: 'kubernetes',
    description: 'Deletes up to N pods matching the selector; their controller is expected to replace them.',
    revert: 'Nothing to undo; the deleted pod names are recorded in the rollback journal.',
    runsOn: 'server',
    risk: 'medium',
    oneShot: true,
    params: [
      { key: 'maxPods', label: 'At most', type: 'number', default: 1, min: 1, max: 50, unit: 'pods' },
      { key: 'gracePeriodSec', label: 'Grace period', type: 'number', default: 30, min: 0, max: 600, unit: 's' },
    ],
  },
  {
    type: 'k8s_scale',
    name: 'Scale deployment',
    category: 'kubernetes',
    target: 'kubernetes',
    description: 'Scales the selected deployments to N replicas for the step duration.',
    revert: 'Replica counts recorded before the change are restored (also after a crash, from the journal).',
    runsOn: 'server',
    risk: 'high',
    params: [{ key: 'replicas', label: 'Replicas', type: 'number', default: 1, min: 0, max: 1000 }],
  },
  {
    type: 'k8s_rollout_restart',
    name: 'Rollout restart',
    category: 'kubernetes',
    target: 'kubernetes',
    description: 'Restarts the selected deployments like "kubectl rollout restart" (patches the restartedAt annotation).',
    revert: 'Nothing to undo; the rollout replaces pods gradually.',
    runsOn: 'server',
    risk: 'low',
    oneShot: true,
    params: [],
  },
  {
    type: 'aws_ec2_stop',
    name: 'Stop EC2 instances',
    category: 'cloud',
    target: 'aws',
    description: 'Stops the selected EC2 instances for the step duration.',
    revert: 'The stopped instances are started again (also after a crash, from the journal).',
    runsOn: 'server',
    risk: 'high',
    params: [],
  },
  {
    type: 'aws_ec2_reboot',
    name: 'Reboot EC2 instances',
    category: 'cloud',
    target: 'aws',
    description: 'Reboots the selected EC2 instances.',
    revert: 'Nothing to undo; instances come back on their own.',
    runsOn: 'server',
    risk: 'medium',
    oneShot: true,
    params: [],
  },
  {
    type: 'aws_ec2_terminate',
    name: 'Terminate EC2 instances',
    category: 'cloud',
    target: 'aws',
    description: 'Terminates the selected EC2 instances; auto scaling is expected to replace them. Off until an admin allows it in the chaos policy.',
    revert: 'Cannot be undone.',
    runsOn: 'server',
    risk: 'high',
    oneShot: true,
    params: [],
  },
  {
    type: 'aws_fis_experiment',
    name: 'AWS FIS experiment',
    category: 'cloud',
    target: 'aws_fis',
    description: 'Starts an AWS Fault Injection Service experiment from a template and follows it.',
    revert: 'The FIS experiment is stopped if it is still running when the step ends or the run halts.',
    runsOn: 'server',
    risk: 'high',
    params: [],
  },
];

const FAULTS_BY_TYPE = new Map(FAULT_CATALOG.map((f) => [f.type, f]));

export function faultSpec(type: string): FaultSpec | undefined {
  return FAULTS_BY_TYPE.get(type as FaultType);
}

/** Fills defaults in and drops unknown keys (no range checks; the server validates). */
export function faultParams(type: FaultType, params: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of faultSpec(type)?.params ?? []) out[p.key] = params[p.key] ?? p.default;
  return out;
}

export const FAULT_CATEGORIES: Record<FaultCategory, { label: string; description: string }> = {
  host: { label: 'Host', description: 'Resource and process faults on runner hosts' },
  network: { label: 'Network', description: 'Latency, errors and partitions through the fault-injection proxy' },
  kubernetes: { label: 'Kubernetes', description: 'Pod and deployment faults through the Kubernetes API' },
  cloud: { label: 'Cloud', description: 'Instance faults and FIS experiments through the cloud provider API' },
};

// ---------------------------------------------------------------- experiment definition

export type ChaosStep =
  | {
      id: string;
      kind: 'fault';
      name?: string;
      fault: FaultType;
      targetId: string;
      durationSec: number;
      params: Record<string, unknown>;
      /** Start together with the previous step instead of after it. */
      parallel?: boolean;
    }
  | { id: string; kind: 'wait'; name?: string; durationSec: number; parallel?: boolean };

export type ChaosCheck =
  | { id: string; kind: 'monitor'; monitorId: string; failOnDegraded?: boolean; failAfter?: number }
  | { id: string; kind: 'slo'; sloId: string; maxBurnRate: number; window?: '5m' | '1h'; failAfter?: number }
  | {
      id: string;
      kind: 'metric';
      name: string;
      query: { source: QuerySource; query: string; measure?: Measure };
      reducer: RangeReducer;
      windowSec: number;
      /** below: healthy while the value stays below the threshold; above: while it stays above. */
      op: 'below' | 'above';
      threshold: number;
      noData?: 'ok' | 'fail';
      failAfter?: number;
    };

export type ChaosDetection =
  /** The monitor should go down within N seconds of the first fault. */
  | { id: string; kind: 'monitor'; monitorId: string; withinSec: number; requirePage?: boolean }
  /** Any alert should open on the service within N seconds of the first fault. */
  | { id: string; kind: 'service_alert'; serviceId: string; withinSec: number; requirePage?: boolean };

export interface ChaosStopConditions {
  /** Halt as soon as a steady-state check fails (default true; false only records the failure). */
  haltOnCheckFailure: boolean;
  /** Halt when an incident of this severity or worse is declared during the run (null = never). */
  incidentSeverity: 'SEV-1' | 'SEV-2' | 'SEV-3' | null;
}

export interface ChaosTimeWindow {
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  startHour: number;
  endHour: number;
  timezone: string;
}

export interface ChaosBlastRadius {
  /** Upper bound on targets per target definition. */
  maxTargets: number;
  /** Upper bound as a share of everything the selector matched. */
  maxPercent: number;
  /** Runs may only start inside this window. */
  window: ChaosTimeWindow | null;
}

export interface ChaosDefinition {
  targets: ChaosTargetDef[];
  steps: ChaosStep[];
  checks: ChaosCheck[];
  stop: ChaosStopConditions;
  blastRadius: ChaosBlastRadius;
  detections: ChaosDetection[];
  /** Guardrail evaluation interval. */
  guardrailIntervalSec: number;
  /** Watching after the last fault (detections keep their own windows). */
  observeSec: number;
  /** How long the steady state may take to recover after rollback. */
  recoverySec: number;
}

export const DEFAULT_DEFINITION: ChaosDefinition = {
  targets: [],
  steps: [],
  checks: [],
  stop: { haltOnCheckFailure: true, incidentSeverity: 'SEV-2' },
  blastRadius: { maxTargets: 1, maxPercent: 50, window: null },
  detections: [],
  guardrailIntervalSec: 5,
  observeSec: 30,
  recoverySec: 60,
};

/** Groups steps into stages that run one after another; steps marked parallel join the stage before. */
export function stagesOf<T extends { parallel?: boolean }>(steps: T[]): T[][] {
  const stages: T[][] = [];
  for (const s of steps) {
    const last = stages[stages.length - 1];
    if (s.parallel && last) last.push(s);
    else stages.push([s]);
  }
  return stages;
}

/** Planned length of the inject phase in seconds. */
export function injectSeconds(steps: Array<{ durationSec: number; parallel?: boolean }>): number {
  return stagesOf(steps).reduce((sum, stage) => sum + Math.max(0, ...stage.map((s) => s.durationSec)), 0);
}

// ---------------------------------------------------------------- policy and kill switch

export interface ChaosPolicy {
  /** Environments experiments may run in at all. */
  allowedEnvironments: ChaosEnvironment[];
  /** Environments where a run needs an approved experiment version. */
  approvalEnvironments: ChaosEnvironment[];
  /** Longest run (inject + observe) allowed. */
  maxDurationMinutes: number;
  /** Terminating EC2 instances can't be undone, so it is off until an admin allows it. */
  allowTerminate: boolean;
}

export const DEFAULT_CHAOS_POLICY: ChaosPolicy = {
  allowedEnvironments: ['development', 'staging', 'production'],
  approvalEnvironments: ['production'],
  maxDurationMinutes: 60,
  allowTerminate: false,
};

export const TERMINATE_REFUSED = 'Terminating EC2 instances is turned off. An admin can allow it in the chaos policy.';
export const HOST_FAULTS_NEED_LOCATION = 'Host faults run on your own machines. Pick a private location.';
export const PROXY_NEEDS_LOCATION = 'Proxy routes listen inside your own network. Pick a private location for them.';

export interface KillSwitchState {
  engaged: boolean;
  /** env: forced by OPSVORN_CHAOS_DISABLED on the server. */
  source: 'api' | 'env' | null;
  reason: string;
  by: string | null;
  byName: string | null;
  at: string | null;
}

// ---------------------------------------------------------------- runs

export const RUN_STATUSES = ['queued', 'running', 'completed', 'halted', 'failed', 'cancelled'] as const;
export type ChaosRunStatus = (typeof RUN_STATUSES)[number];
export const LIVE_RUN_STATUSES: readonly ChaosRunStatus[] = ['queued', 'running'];

export const RUN_PHASES = ['precheck', 'inject', 'observe', 'rollback', 'postcheck'] as const;
export type ChaosPhase = (typeof RUN_PHASES)[number];

export const PHASE_LABELS: Record<ChaosPhase, string> = {
  precheck: 'Pre-check',
  inject: 'Inject',
  observe: 'Observe',
  rollback: 'Rollback',
  postcheck: 'Post-check',
};

/** held: the steady state survived; failed: it did not; inconclusive: stopped by a person, the kill switch or an error. */
export type ChaosVerdict = 'held' | 'failed' | 'inconclusive';

export type HaltSource = 'guardrail' | 'incident' | 'kill_switch' | 'manual' | 'shutdown' | 'lease' | 'error' | 'deadline' | 'precheck';

export interface PhaseState {
  phase: ChaosPhase;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  startedAt: string | null;
  endedAt: string | null;
  message?: string;
}

export interface StepState {
  stepId: string;
  kind: 'fault' | 'wait';
  name: string;
  fault?: FaultType;
  targetId?: string;
  stage: number;
  status: 'pending' | 'queued' | 'running' | 'reverting' | 'completed' | 'reverted' | 'failed' | 'skipped' | 'cancelled';
  targets: ResolvedTarget[];
  taskIds: string[];
  startedAt: string | null;
  endedAt: string | null;
  revertedAt?: string | null;
  error?: string;
  /** Latest fault statistics from the handler (requests delayed, MB written …). */
  stats?: Record<string, unknown>;
}

export interface CheckState {
  checkId: string;
  kind: ChaosCheck['kind'];
  label: string;
  ok: boolean | null;
  value: number | null;
  unit?: string;
  message: string;
  failures: number;
  evaluatedAt: string | null;
}

/** One guardrail sample: value per check id (null = no data) and which checks failed. */
export interface ChaosSample {
  t: number;
  v: Record<string, number | null>;
  bad?: string[];
}

export interface DetectionResult {
  detectionId: string;
  kind: ChaosDetection['kind'];
  label: string;
  withinSec: number;
  requirePage: boolean;
  status: 'pending' | 'fired' | 'missed' | 'late';
  /** When the monitor went down or the alert opened. */
  detectedAt: string | null;
  ttdSec: number | null;
  alertId: number | null;
  pagedAt: string | null;
  ttpSec: number | null;
  ackedAt: string | null;
}

export interface ChaosFinding {
  severity: 'critical' | 'warning' | 'info';
  kind: 'detection_gap' | 'slow_detection' | 'paging_gap' | 'guardrail_breach' | 'no_recovery' | 'fault_error' | 'incident';
  title: string;
  detail: string;
}

export interface RunEvent {
  t: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  stepId?: string;
}

/** What was changed and how to undo it; replayed by the rollback phase and by crash recovery. */
export interface JournalEntry {
  id: string;
  stepId: string;
  kind: 'k8s_scale' | 'k8s_pods_deleted' | 'k8s_restart' | 'aws_stopped' | 'aws_rebooted' | 'aws_terminated' | 'aws_fis' | 'host' | 'proxy' | 'process';
  description: string;
  /** Data needed to undo (cluster id, namespace, replicas, instance ids …). */
  undo?: Record<string, unknown>;
  status: 'applied' | 'reverted' | 'revert_failed' | 'irreversible';
  at: string;
  revertedAt?: string | null;
  error?: string;
  /** Private location whose runner made the change (set by the server); null or missing = the server. */
  location?: string | null;
}

// ---------------------------------------------------------------- dry runs

export interface PreflightProblem {
  code: 'kill_switch' | 'environment' | 'approval' | 'policy' | 'no_faults' | 'running' | 'window' | 'duration' | 'targets' | 'steady_state';
  /** HTTP status a run request fails with. */
  status: number;
  message: string;
}

export interface DryRunStep {
  stepId: string;
  kind: 'fault' | 'wait';
  name: string;
  fault?: FaultType;
  risk?: FaultSpec['risk'];
  targetId?: string;
  durationSec: number;
  /** How many targets the step would act on. */
  targets: number;
  /** Where its faults run: inside the server, on runners, or both. */
  where: 'server' | 'runner' | 'mixed' | null;
}

export interface DryRunStage {
  index: number;
  /** Offset from the start of the inject phase. */
  startSec: number;
  durationSec: number;
  steps: DryRunStep[];
}

export interface DryRunResult {
  /** Whether a run would start right now. */
  ok: boolean;
  problems: PreflightProblem[];
  warnings: string[];
  targets: TargetResolution[];
  /** Current steady-state readings. */
  checks: CheckState[];
  detections: DetectionResult[];
  stages: DryRunStage[];
  plannedSec: number;
  killSwitch: KillSwitchState;
  approval: { required: boolean; approved: boolean; version: number; approvedVersion: number | null };
  window: { open: boolean; description: string | null };
}

// ---------------------------------------------------------------- fire drills

export interface DrillNotification {
  userId: string | null;
  userName: string | null;
  channelId: string | null;
  channelName: string | null;
  method: string | null;
  status: string;
  scheduledAt: string | null;
  sentAt: string | null;
  error: string | null;
  /** Delivery receipts are not tracked on this base (null = unknown). */
  delivered: boolean | null;
}

export interface DrillResponder {
  userId: string;
  name: string;
  paged: boolean;
  reachable: boolean;
  methods: Array<{ type: string; status: string; error: string | null }>;
  acked: boolean;
}

export interface ReadinessIssue {
  severity: 'critical' | 'warning' | 'info';
  kind: 'no_policy' | 'nobody_on_call' | 'no_contact_methods' | 'unverified_method' | 'not_connected' | 'disabled_channel' | 'unreachable' | 'no_rules';
  message: string;
  userId?: string;
}

export interface DrillReport {
  alertId: number | null;
  policyName: string | null;
  createdAt: string | null;
  firstPageAt: string | null;
  ttpSec: number | null;
  ackedAt: string | null;
  ackedBy: string | null;
  ttaSec: number | null;
  resolvedAt: string | null;
  resolution: 'acknowledged' | 'timed_out' | 'stopped' | null;
  escalations: Array<{ step: number; at: string; message: string }>;
  notifications: DrillNotification[];
  responders: DrillResponder[];
  readiness: ReadinessIssue[];
}

// ---------------------------------------------------------------- game days

/** Pre-flight steps every new game day starts with (editable per game day). */
export const DEFAULT_GAMEDAY_CHECKLIST = [
  'Announce the game day in the team channel and to stakeholders',
  'Confirm who is on call and that the escalation policy is right',
  'Check dashboards and the steady state before the first experiment',
  'Know how to engage the chaos kill switch',
  'Write down hypotheses and what you expect to page',
];

export interface GamedayChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneBy?: string | null;
  doneAt?: string | null;
}

export interface GamedayItem {
  id: string;
  kind: 'experiment' | 'drill';
  refId: string;
  name: string;
  runId?: string | null;
  status?: string | null;
}

export interface GamedayNote {
  id: string;
  at: string;
  kind: 'note' | 'event';
  text: string;
  userId?: string | null;
  userName?: string | null;
}

export interface ActionItem {
  id: string;
  text: string;
  owner?: string;
  done: boolean;
}

export interface AfterActionReport {
  summary: string;
  whatBroke: string;
  fired: string[];
  missed: string[];
  actionItems: ActionItem[];
  generatedAt: string | null;
}

// ---------------------------------------------------------------- resilience score

export interface ResilienceScore {
  serviceId: string;
  serviceName: string;
  /** 0-100, null without any data. */
  score: number | null;
  grade: 'A' | 'B' | 'C' | 'D' | 'F' | null;
  experiments: { runs: number; held: number; failed: number; rate: number | null };
  detection: { expected: number; fired: number; late: number; coverage: number | null };
  drills: { runs: number; acked: number; medianTtaSec: number | null; readiness: number | null };
  lastRunAt: string | null;
}

export function scoreGrade(score: number | null): ResilienceScore['grade'] {
  if (score === null) return null;
  return score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 65 ? 'C' : score >= 50 ? 'D' : 'F';
}
