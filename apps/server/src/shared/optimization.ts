// Resource optimization (rightsizing): types shared by the API and the web app, plus Kubernetes
// quantity parsing and formatting. No Node imports.

export const OPT_MODES = ['cost', 'balanced', 'performance'] as const;
export type OptMode = (typeof OPT_MODES)[number];

export const OPT_RISKS = ['low', 'medium', 'high'] as const;
export type OptRisk = (typeof OPT_RISKS)[number];

export const WORKLOAD_KINDS = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'CronJob', 'Job', 'Pod'] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];

export const CPU_PERCENTILES = ['p90', 'p95', 'p99', 'max'] as const;
export type CpuPercentile = (typeof CPU_PERCENTILES)[number];
export const MEMORY_PERCENTILES = ['p95', 'p99', 'max'] as const;
export type MemoryPercentile = (typeof MEMORY_PERCENTILES)[number];

export const CPU_LIMIT_POLICIES = ['none', 'ratio', 'keep'] as const;
/** none: no CPU limit (avoids throttling); ratio: limit = request x ratio; keep: leave the current limit. */
export type CpuLimitPolicy = (typeof CPU_LIMIT_POLICIES)[number];

export const APPLY_METHODS = ['patch', 'kubectl', 'helm', 'pull_request', 'manual', 'auto'] as const;
export type ApplyMethod = (typeof APPLY_METHODS)[number];

export const PATCH_FORMATS = ['patch', 'kubectl', 'helm', 'vpa'] as const;
export type PatchFormat = (typeof PATCH_FORMATS)[number];

/** CPU in cores and memory in bytes; null means not set. */
export interface Resources {
  cpu: number | null;
  memory: number | null;
}

export interface ResourceSpec {
  requests: Resources;
  limits: Resources;
}

/** Distribution of one resource over the window (cores or bytes). */
export interface UsageSummary {
  samples: number;
  /** Share of the window with data (0-1). */
  coverage: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export type GuardrailKind = 'oom' | 'restarts' | 'throttling' | 'startup' | 'minimum' | 'peak' | 'limit' | 'policy' | 'data' | 'step';

/** Why a recommendation differs from the plain percentile x headroom. */
export interface Guardrail {
  kind: GuardrailKind;
  resource: 'cpu' | 'memory' | null;
  message: string;
}

export interface ContainerRecommendation {
  name: string;
  image: string | null;
  current: ResourceSpec;
  recommended: ResourceSpec;
  usage: { cpu: UsageSummary; memory: UsageSummary };
  /** Share of CFS periods throttled over the window (0-1), when reported. */
  throttling: number | null;
  /** OOM kills in the window. */
  ooms: number;
  restarts: number;
  /** Samples left out because they fell in the first minutes after a container start. */
  startupExcluded: number;
  guardrails: Guardrail[];
}

export type WorkloadAction = 'downsize' | 'upsize' | 'resize' | 'idle' | 'none' | 'insufficient_data' | 'excluded';
export type RecommendationStatus = 'open' | 'applied' | 'dismissed';

export interface ScalingSuggestion {
  /** Average running replicas over the window. */
  currentReplicas: number | null;
  /** Replicas the workload declares (spec.replicas) when known. */
  desiredReplicas: number | null;
  recommendedReplicas: number | null;
  hpa: {
    name: string;
    min: number | null;
    max: number | null;
    /** Current CPU utilisation target (% of the request). */
    targetCpu: number | null;
    recommendedMin: number | null;
    recommendedMax: number | null;
    /** Utilisation target matching the observed peak-to-average ratio. */
    recommendedTargetCpu: number | null;
  } | null;
  /** over_replicated | under_replicated | hpa_target | null */
  kind: 'over_replicated' | 'under_replicated' | 'hpa_target' | null;
  message: string | null;
}

export interface MoneyDelta {
  /** Monthly cost of the requests now (all replicas). */
  current: number;
  /** Monthly cost after the change. */
  recommended: number;
  /** current - recommended: positive is a saving, negative an added cost. */
  savings: number;
}

export interface WorkloadRef {
  cluster: string;
  namespace: string;
  kind: WorkloadKind;
  name: string;
}

export interface WorkloadRecommendation extends WorkloadRef {
  id: string;
  /** cluster/namespace/kind/name */
  key: string;
  runId: string | null;
  labels: Record<string, string>;
  /** APM service name used for latency and error checks. */
  service: string | null;
  pool: string | null;
  action: WorkloadAction;
  status: RecommendationStatus;
  mode: OptMode;
  policyId: string | null;
  policyName: string | null;
  containers: ContainerRecommendation[];
  scaling: ScalingSuggestion | null;
  /** Average running pods now, and after the scaling suggestion. */
  replicas: { current: number | null; recommended: number | null };
  idle: { days: number; message: string } | null;
  cost: MoneyDelta;
  risk: OptRisk;
  riskReasons: string[];
  /** 0-1 from data coverage and history length. */
  confidence: number;
  summary: string;
  /** Days of usage data behind the recommendation. */
  dataDays: number;
  windowDays: number;
  /** Requests utilisation (usage / request, 0-1+), cost weighted over CPU and memory. */
  efficiency: number | null;
  /** Hourly samples of CPU (cores) for the table sparkline, all containers summed per pod. */
  sparkline: number[];
  computedAt: string;
  appliedAt: string | null;
  dismissedAt: string | null;
  dismissReason: string | null;
}

export interface UsageMarker {
  at: number;
  kind: 'oom' | 'restart' | 'throttle' | 'change';
  container: string | null;
  label: string;
}

/** Hourly usage profile of one container: [epoch ms, avg, max] per point. */
export interface ContainerProfile {
  name: string;
  cpu: Array<[number, number | null, number | null]>;
  memory: Array<[number, number | null, number | null]>;
  /** [epoch ms, throttled share 0-1] */
  throttling: Array<[number, number | null]>;
  /** Request and limit changes over the window: [epoch ms, requests, limits]. */
  specs: Array<{ at: number; requests: Resources; limits: Resources }>;
}

export interface WorkloadDetail {
  recommendation: WorkloadRecommendation;
  profile: { from: number; to: number; containers: ContainerProfile[]; markers: UsageMarker[] };
  changes: OptChange[];
  history: Array<{ computedAt: string; savings: number; action: WorkloadAction; runId: string | null }>;
}

export interface NodeInfo {
  id: string;
  cluster: string;
  pool: string;
  name: string;
  instanceType: string | null;
  provider: string | null;
  region: string | null;
  zone: string | null;
  arch: string | null;
  capacity: Resources;
  allocatable: Resources;
  requested: Resources;
  /** p95 usage over the window. */
  used: Resources;
  pods: number;
  /** p95 CPU and memory use as a share of capacity (0-1). */
  cpuUtil: number | null;
  memUtil: number | null;
  state: 'idle' | 'underutilized' | 'ok' | 'unknown';
  hourlyPrice: number | null;
  priceSource: PriceOrigin | null;
  monthlyCost: number | null;
  suggestion: NodeSuggestion | null;
}

export interface NodeSuggestion {
  kind: 'remove' | 'downsize' | 'arm' | 'newer_generation';
  instanceType: string | null;
  monthlySavings: number;
  message: string;
}

export interface NodePool {
  cluster: string;
  pool: string;
  nodes: number;
  instanceTypes: string[];
  allocatable: Resources;
  requested: Resources;
  used: Resources;
  /** requested / allocatable, cost weighted over CPU and memory (0-1). */
  packing: number | null;
  /** used / allocatable, cost weighted (0-1). */
  utilization: number | null;
  idleNodes: number;
  monthlyCost: number;
  savings: number;
  /** Fewer nodes would hold every request at the target packing. */
  consolidation: { nodes: number; instanceType: string | null; monthlySavings: number; message: string } | null;
}

export type PriceOrigin = 'bill' | 'list' | 'estimate' | 'custom';

export type VerificationStatus = 'watching' | 'ok' | 'regressed' | 'insufficient_data' | 'skipped';

export interface VerificationCheck {
  key: 'oom' | 'throttling' | 'restarts' | 'latency_p95' | 'error_rate' | 'cpu_p95' | 'memory_max';
  label: string;
  unit: 'count' | 'percent' | 'ms' | 'cores' | 'bytes';
  before: number | null;
  after: number | null;
  regressed: boolean;
  note: string | null;
}

export interface Verification {
  status: VerificationStatus;
  /** Hours watched after the apply. */
  windowHours: number;
  until: string;
  checkedAt: string | null;
  checks: VerificationCheck[];
  verdict: string | null;
}

export interface ContainerSpecChange {
  name: string;
  before: ResourceSpec;
  after: ResourceSpec;
}

export interface PullRequestInfo {
  provider: 'draft' | 'github';
  url: string | null;
  number: number | null;
  branch: string;
  base: string;
  title: string;
  body: string;
  files: Array<{ path: string; before: string; after: string }>;
  warnings: string[];
}

export type ChangeStatus = 'applied' | 'proposed' | 'reverted';

export interface OptChange extends WorkloadRef {
  id: string;
  key: string;
  recommendationId: string | null;
  method: ApplyMethod;
  status: ChangeStatus;
  containers: ContainerSpecChange[];
  replicas: { before: number | null; after: number | null } | null;
  monthlySavings: number;
  note: string | null;
  appliedAt: string;
  appliedBy: string | null;
  verification: Verification;
  alertId: number | null;
  revertOf: string | null;
  revertedBy: string | null;
  pullRequest: PullRequestInfo | null;
  /** Commands or files that carry out the change. */
  artifact: string | null;
}

export interface PolicyMatch {
  clusters?: string[];
  /** Namespace globs ("payments-*"). */
  namespaces?: string[];
  /** Workload label equality. */
  labels?: Record<string, string>;
  /** Workload name globs. */
  workloads?: string[];
}

export interface OptPolicy {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  match: PolicyMatch;
  /** Leave matching workloads out of recommendations. */
  exclude: boolean;
  mode: OptMode | null;
  cpuPercentile: CpuPercentile | null;
  memoryPercentile: MemoryPercentile | null;
  cpuHeadroomPct: number | null;
  memoryHeadroomPct: number | null;
  minCpu: number | null;
  minMemory: number | null;
  cpuLimitPolicy: CpuLimitPolicy | null;
  cpuLimitRatio: number | null;
  /** off | dry_run (auto-apply records what it would do; nothing is applied). */
  autoApply: 'off' | 'dry_run';
  createdAt: string;
  updatedAt: string;
}

export type OptPolicyInput = Omit<OptPolicy, 'id' | 'createdAt' | 'updatedAt'>;

export interface OptSettings {
  windowDays: number;
  /** Fewer days of data give "insufficient data". */
  minDataDays: number;
  /** Picks the default percentiles and headroom (MODE_DEFAULTS); policies can override them. */
  mode: OptMode;
  /** CPU percentile for workloads with the latency-sensitive label (when higher than the mode's). */
  latencyCpuPercentile: CpuPercentile;
  /** Label (key or key=value) that marks latency-sensitive workloads. */
  latencyLabel: string;
  cpuLimitPolicy: CpuLimitPolicy;
  cpuLimitRatio: number;
  /** Memory limit = observed max x (1 + safety). */
  memoryLimitSafetyPct: number;
  /** Throttled share of CFS periods above which CPU is raised. */
  throttlingThresholdPct: number;
  /** Samples this soon after a container start are left out (JVM warm-up, cache loads). */
  startupMinutes: number;
  minCpu: number;
  minMemory: number;
  /** Ignore changes smaller than this share of the request (avoids churn). */
  minChangePct: number;
  idleCpuCores: number;
  idleDays: number;
  nodeIdleCpuPct: number;
  nodeIdleMemPct: number;
  /** Pools are consolidated to this packing target. */
  targetPackingPct: number;
  verificationHours: number;
  /** On-call service paged when a verification regresses (falls back to the workload's service). */
  alertServiceId: string | null;
  channelIds: string[];
  pullRequest: {
    provider: 'draft' | 'github';
    apiUrl: string;
    repo: string;
    baseBranch: string;
    tokenSet: boolean;
  };
  autoApply: 'off' | 'dry_run';
  /** Hours between scheduled runs (daily by default). */
  recomputeHours: number;
}

export interface OptRun {
  id: string;
  trigger: 'schedule' | 'manual' | 'demo';
  status: 'running' | 'ok' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  windowDays: number;
  workloads: number;
  recommendations: number;
  nodes: number;
  savings: number;
  sources: string[];
  warnings: string[];
  error: string | null;
}

export interface OptOverview {
  lastRun: OptRun | null;
  currency: string;
  potentialSavings: number;
  addedCost: number;
  /** usage / requests over analysed workloads, cost weighted (0-1). */
  efficiency: number | null;
  workloads: number;
  overProvisioned: number;
  underProvisioned: number;
  idle: number;
  insufficientData: number;
  highRisk: number;
  nodeSavings: number;
  idleNodes: number;
  requested: { cpu: number; memory: number; monthly: number };
  recommended: { cpu: number; memory: number; monthly: number };
  top: WorkloadRecommendation[];
  atRisk: WorkloadRecommendation[];
  pools: NodePool[];
  changes: { applied: number; watching: number; ok: number; regressed: number; savings: number };
  clusters: string[];
}

export interface OptSnapshot {
  id: string;
  kind: 'manifests' | 'repo';
  name: string;
  cluster: string | null;
  objects: number;
  files: number;
  createdAt: string;
  createdBy: string | null;
}

export interface WorkloadListResponse {
  workloads: WorkloadRecommendation[];
  total: number;
  clusters: string[];
  namespaces: string[];
}

// ---------------------------------------------------------------- quantities

const BINARY: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
const DECIMAL: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
const QUANTITY_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(Ki|Mi|Gi|Ti|Pi|Ei|n|u|m|k|K|M|G|T|P|E)?$/;

/** Parses a Kubernetes quantity ("250m", "1.5", "512Mi", "1G", "2e3"); null when invalid. */
export function parseQuantity(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = QUANTITY_RE.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const suffix = m[2] ?? '';
  const factor = BINARY[suffix] ?? DECIMAL[suffix];
  if (!Number.isFinite(n) || factor === undefined) return null;
  return n * factor;
}

/** CPU cores from a quantity ("250m" -> 0.25). */
export const parseCpu = (raw: unknown): number | null => {
  const v = parseQuantity(raw);
  return v === null || v < 0 ? null : v;
};

/** Memory bytes from a quantity ("512Mi" -> 536870912). */
export const parseMemory = (raw: unknown): number | null => {
  const v = parseQuantity(raw);
  return v === null || v < 0 ? null : Math.round(v);
};

const trim = (n: number, digits: number) => String(Number(n.toFixed(digits)));

/** Kubernetes CPU quantity: whole cores as "2", the rest in millicores ("250m", "1500m"). */
export function formatCpu(cores: number | null | undefined): string {
  if (cores === null || cores === undefined || !Number.isFinite(cores)) return '—';
  const milli = Math.round(cores * 1000);
  if (milli === 0 && cores > 0) return '1m';
  return milli % 1000 === 0 ? String(milli / 1000) : `${milli}m`;
}

/** Kubernetes memory quantity in Gi when whole, else Mi ("512Mi", "2Gi", "1536Mi"). */
export function formatMemory(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes >= BINARY.Gi! && bytes % BINARY.Gi! === 0) return `${bytes / BINARY.Gi!}Gi`;
  if (bytes >= BINARY.Mi!) return `${Math.ceil(bytes / BINARY.Mi!)}Mi`;
  if (bytes >= BINARY.Ki!) return `${Math.ceil(bytes / BINARY.Ki!)}Ki`;
  return String(Math.round(bytes));
}

/** Human CPU for tables: "250m", "1.5 cores". */
export function displayCpu(cores: number | null | undefined): string {
  if (cores === null || cores === undefined || !Number.isFinite(cores)) return '—';
  if (Math.abs(cores) < 1) return `${Math.round(cores * 1000)}m`;
  return `${trim(cores, 2)} ${Math.abs(cores) === 1 ? 'core' : 'cores'}`;
}

/** Human memory for tables: "512 MiB", "1.5 GiB". */
export function displayMemory(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const abs = Math.abs(bytes);
  if (abs >= BINARY.Ti!) return `${trim(bytes / BINARY.Ti!, 2)} TiB`;
  if (abs >= BINARY.Gi!) return `${trim(bytes / BINARY.Gi!, abs >= 10 * BINARY.Gi! ? 0 : 2)} GiB`;
  if (abs >= BINARY.Mi!) return `${Math.round(bytes / BINARY.Mi!)} MiB`;
  if (abs >= BINARY.Ki!) return `${Math.round(bytes / BINARY.Ki!)} KiB`;
  return `${Math.round(bytes)} B`;
}

/** Rounds a CPU recommendation up to a tidy step: 5m below 100m, 10m below 1 core, 50m above. */
export function roundCpu(cores: number): number {
  const milli = cores * 1000;
  const step = milli < 100 ? 5 : milli < 1000 ? 10 : 50;
  return (Math.ceil(milli / step - 1e-9) * step) / 1000;
}

/** Rounds a memory recommendation up: 4Mi below 256Mi, 16Mi below 4Gi, 64Mi above. */
export function roundMemory(bytes: number): number {
  const mi = bytes / BINARY.Mi!;
  const step = mi < 256 ? 4 : mi < 4096 ? 16 : 64;
  return Math.ceil(mi / step - 1e-9) * step * BINARY.Mi!;
}

export const workloadKey = (w: WorkloadRef) => `${w.cluster}/${w.namespace}/${w.kind}/${w.name}`;

export const HOURS_PER_MONTH = 730;

export const MODE_LABELS: Record<OptMode, string> = { cost: 'Cost optimised', balanced: 'Balanced', performance: 'Performance' };

/** Headroom per mode (fraction added to the percentile). */
export const MODE_DEFAULTS: Record<OptMode, { cpuHeadroom: number; memoryHeadroom: number; cpuPercentile: CpuPercentile; memoryPercentile: MemoryPercentile }> = {
  cost: { cpuHeadroom: 0.1, memoryHeadroom: 0.1, cpuPercentile: 'p90', memoryPercentile: 'p99' },
  balanced: { cpuHeadroom: 0.15, memoryHeadroom: 0.2, cpuPercentile: 'p95', memoryPercentile: 'p99' },
  performance: { cpuHeadroom: 0.3, memoryHeadroom: 0.3, cpuPercentile: 'p99', memoryPercentile: 'max' },
};

export const DEFAULT_OPT_SETTINGS: OptSettings = {
  windowDays: 14,
  minDataDays: 7,
  mode: 'balanced',
  latencyCpuPercentile: 'p99',
  latencyLabel: 'latency-sensitive=true',
  cpuLimitPolicy: 'keep',
  cpuLimitRatio: 2,
  memoryLimitSafetyPct: 20,
  throttlingThresholdPct: 10,
  startupMinutes: 10,
  minCpu: 0.01,
  minMemory: 32 * 2 ** 20,
  minChangePct: 10,
  idleCpuCores: 0.01,
  idleDays: 7,
  nodeIdleCpuPct: 10,
  nodeIdleMemPct: 20,
  targetPackingPct: 70,
  verificationHours: 24,
  alertServiceId: null,
  channelIds: [],
  pullRequest: { provider: 'draft', apiUrl: 'https://api.github.com', repo: '', baseBranch: 'main', tokenSet: false },
  autoApply: 'off',
  recomputeHours: 24,
};

export const PERCENTILE_RANK: Record<CpuPercentile | MemoryPercentile, number> = { p90: 90, p95: 95, p99: 99, max: 100 };

/** True when the workload labels match a "key" or "key=value" selector. */
export function labelMatches(labels: Record<string, string>, selector: string): boolean {
  const s = selector.trim();
  if (!s) return false;
  const eq = s.indexOf('=');
  if (eq < 0) return Object.hasOwn(labels, s);
  return labels[s.slice(0, eq).trim()] === s.slice(eq + 1).trim();
}
