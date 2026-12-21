// GPU and AI infrastructure monitoring: types shared by the server (telemetry/gpu, api/gpu.ts) and
// the web app (pages/gpu). Free of Node-only imports.

export type GpuHealth = 'ok' | 'warning' | 'critical' | 'lost';
export type GpuSeverity = 'critical' | 'warning' | 'info';
export type GpuServingEngine = 'vllm' | 'tgi' | 'triton';

/** Latest snapshot of a GPU. Percentages are 0-100, memory in bytes, power in watts. */
export interface GpuDeviceState {
  /** Epoch milliseconds of the latest sample. */
  ts?: number;
  util?: number | null;
  /** Memory controller (copy engine) utilization. */
  memCopyUtil?: number | null;
  memUsedBytes?: number | null;
  memTotalBytes?: number | null;
  smActive?: number | null;
  smOccupancy?: number | null;
  tensorActive?: number | null;
  dramActive?: number | null;
  temp?: number | null;
  powerW?: number | null;
  powerLimitW?: number | null;
  smClockMhz?: number | null;
  memClockMhz?: number | null;
  pstate?: string | null;
  throttleMask?: number | null;
  /** Decoded active throttle reasons ("sw-power-cap", "hw-thermal"…), benign ones excluded. */
  throttle?: string[];
  pcieTxBps?: number | null;
  pcieRxBps?: number | null;
  nvlinkTxBps?: number | null;
  nvlinkRxBps?: number | null;
  /** Uncorrectable (double-bit) ECC errors since the driver loaded, when known. */
  eccDbeVolatile?: number | null;
  retiredPages?: number | null;
  rowRemapFailure?: boolean;
  /** Last XID code reported by DCGM (it holds the most recent code). */
  xid?: number | null;
  /** DCGM_EXP_XID_ERRORS_COUNT per XID code (a count over the exporter's window). */
  xidCounts?: Record<string, number>;
  /** Epoch milliseconds of the sample that carried `xidCounts`. */
  xidCountsAt?: number;
  /** Epoch milliseconds of the latest sample with any XID field (DCGM watches this GPU's XIDs). */
  xidReportedAt?: number;
  /** Pages waiting to be retired at the next driver reload. */
  retiredPending?: boolean;
  /** Epoch milliseconds of the latest report of pending pages (a counter report expires after a day). */
  retiredPendingAt?: number;
  processes?: number;
  /** Epoch milliseconds of the latest process report (nvidia-smi apps intake). */
  processesAt?: number;
  /** Conditions reported by nvidia-smi or derived: "lost", "reset-required", "missing". */
  conditions?: string[];
  allocated?: boolean;
}

export interface GpuDevice {
  uuid: string;
  host: string;
  index: number | null;
  name: string;
  model: string;
  modelLabel: string;
  pciBusId: string | null;
  driverVersion: string | null;
  cudaVersion: string | null;
  memoryTotalBytes: number | null;
  powerLimitW: number | null;
  migParent: string | null;
  migProfile: string | null;
  pod: string | null;
  namespace: string | null;
  container: string | null;
  workload: string | null;
  team: string | null;
  job: string | null;
  cluster: string | null;
  nodePool: string | null;
  instanceType: string | null;
  labels: Record<string, string>;
  sources: string[];
  state: GpuDeviceState;
  health: GpuHealth;
  lastXid: number | null;
  lastXidAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** No sample for more than 10 minutes. */
  stale: boolean;
  allocated: boolean;
  /** Idle while allocated (utilization under the idle threshold). */
  idle: boolean;
  hourlyPrice: number | null;
  openEvents: number;
  /** Current state problems that are not events: thermal or power throttling, high temperature… */
  warnings: string[];
}

export interface GpuProcess {
  gpuUuid: string;
  pid: number;
  host: string;
  name: string;
  usedMemoryBytes: number | null;
  seenAt: string;
}

export interface GpuHealthEvent {
  id: string;
  gpuUuid: string;
  host: string;
  rule: string;
  code: number | null;
  severity: GpuSeverity;
  title: string;
  detail: string;
  status: 'open' | 'resolved';
  count: number;
  paged: boolean;
  alertId: number | null;
  meta: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

export interface GpuDeviceDetail {
  device: GpuDevice;
  processes: GpuProcess[];
  events: GpuHealthEvent[];
  /** MIG instances of this GPU, or the siblings of a MIG instance. */
  migDevices: GpuDevice[];
  serving: GpuServingModel[];
  usage: GpuUsageSummary;
}

export interface GpuUsageSummary {
  from: number;
  to: number;
  gpuHours: number;
  allocatedHours: number;
  idleHours: number;
  underusedHours: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  costUsd: number;
  idleCostUsd: number;
}

export interface GpuSettings {
  /** Price overrides per model key, per GPU-hour. */
  prices: Record<string, number>;
  currency: string;
  /** Allocated GPUs under this utilization (%) are idle. */
  idleUtilPct: number;
  /** Allocated, non-idle GPUs under this SM activity (%) are underused. */
  underusedSmPct: number;
  /** A job GPU this far (%) below the job median is a straggler. */
  stragglerPct: number;
  /** Time-to-first-token p95 target for model servers (ms). */
  ttftSloMs: number;
  /** Service that GPU health events page (none: events are recorded without paging). */
  alertServiceId: string | null;
  /** Kubernetes namespace → team, when pods carry no team label. */
  namespaceTeams: Record<string, string>;
}

export interface GpuPrice {
  model: string;
  label: string;
  hourly: number;
  memoryGb: number | null;
  /** built-in (estimate) or custom (set in settings) */
  source: 'built-in' | 'custom' | string;
  estimate: boolean;
  /** The built-in estimate, kept when a custom price overrides it. */
  builtIn: number | null;
}

export interface GpuGroupRow {
  key: string;
  gpus: number;
  allocated: number;
  idle: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  memUsedBytes: number;
  memTotalBytes: number;
  /** Price of the group's GPUs per hour. */
  hourlyCost: number;
  issues: number;
}

export interface GpuServingSummary {
  key: string;
  engine: GpuServingEngine;
  model: string;
  server: string;
  requestRate: number | null;
  ttftP95Ms: number | null;
  kvCachePct: number | null;
  queueSize: number | null;
  breach: boolean;
  stale: boolean;
}

export interface GpuOverview {
  generatedAt: number;
  devices: {
    total: number;
    allocated: number;
    idle: number;
    underused: number;
    ok: number;
    warning: number;
    critical: number;
    lost: number;
    stale: number;
    mig: number;
  };
  hosts: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  avgMemUtil: number | null;
  powerW: number;
  cost: { hourly: number; idlePerDay: number; underusedPerDay: number; currency: string; estimate: boolean };
  byModel: GpuGroupRow[];
  byHost: GpuGroupRow[];
  byNodePool: GpuGroupRow[];
  byNamespace: GpuGroupRow[];
  byTeam: GpuGroupRow[];
  /** Allocated GPUs sorted by utilization (lowest first). */
  allocatedIdle: GpuDevice[];
  /** GPUs with the highest memory use (%). */
  memoryPressure: GpuDevice[];
  topProcesses: Array<GpuProcess & { gpuIndex: number | null; model: string }>;
  topPods: Array<{ pod: string; namespace: string | null; gpus: number; avgUtil: number | null; memUsedBytes: number }>;
  events: GpuHealthEvent[];
  serving: GpuServingSummary[];
  jobs: number;
  stragglers: number;
  sources: { dcgm: number; nvidiaSmi: number };
}

export type GpuGroupBy = 'team' | 'namespace' | 'model' | 'workload' | 'host' | 'node_pool' | 'job' | 'gpu';

export interface GpuCostRow {
  key: string;
  gpus: number;
  gpuHours: number;
  allocatedHours: number;
  idleHours: number;
  underusedHours: number;
  unallocatedHours: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  costUsd: number;
  idleCostUsd: number;
  underusedCostUsd: number;
  unallocatedCostUsd: number;
  /** Idle and underused cost as a share of the total (%). */
  wastePct: number;
}

export type GpuRecommendationKind = 'release-idle' | 'scale-to-zero' | 'consolidate' | 'smaller-gpu' | 'mig';

export interface GpuRecommendation {
  id: string;
  kind: GpuRecommendationKind;
  title: string;
  detail: string;
  scope: { namespace?: string | null; team?: string | null; workload?: string | null; host?: string | null; model?: string | null };
  gpus: number;
  /** Estimated savings per month (30 days) at the configured prices. */
  monthlySavings: number;
  confidence: 'high' | 'medium' | 'low';
}

export interface GpuCostReport {
  from: number;
  to: number;
  hours: number;
  currency: string;
  groupBy: GpuGroupBy;
  thresholds: { idleUtilPct: number; underusedSmPct: number };
  totals: GpuCostRow;
  /** Idle cost scaled to a day at the rate of the period. */
  idleCostPerDay: number;
  underusedCostPerDay: number;
  rows: GpuCostRow[];
  recommendations: GpuRecommendation[];
  prices: GpuPrice[];
}

export interface GpuHeatmap {
  from: number;
  to: number;
  step: number;
  metric: GpuHeatmapMetric;
  buckets: number[];
  rows: Array<{
    uuid: string;
    label: string;
    host: string;
    index: number | null;
    model: string;
    namespace: string | null;
    pod: string | null;
    values: Array<number | null>;
  }>;
  truncated: boolean;
}

export type GpuHeatmapMetric = 'util' | 'sm' | 'mem' | 'power' | 'temp';

export interface GpuServingStats {
  /** Epoch ms of the interval end. */
  ts?: number;
  /** Seconds covered by the interval. */
  intervalS?: number;
  /** Requests per second. */
  requestRate?: number | null;
  /** Failed requests per second. */
  errorRate?: number | null;
  /** Failed requests as a share of all requests, %. */
  errorPct?: number | null;
  ttftP50Ms?: number | null;
  ttftP95Ms?: number | null;
  tpotP50Ms?: number | null;
  tpotP95Ms?: number | null;
  e2eP50Ms?: number | null;
  e2eP95Ms?: number | null;
  queueTimeP95Ms?: number | null;
  computeP95Ms?: number | null;
  /** Averages from servers that only export cumulative durations (Triton). */
  queueTimeAvgMs?: number | null;
  computeAvgMs?: number | null;
  e2eAvgMs?: number | null;
  queueSize?: number | null;
  running?: number | null;
  kvCachePct?: number | null;
  batchSize?: number | null;
  promptTps?: number | null;
  generationTps?: number | null;
  /** GPU utilization reported by the server itself (Triton nv_gpu_utilization), %. */
  serverGpuUtil?: number | null;
  /** GPUs the server reports using (Triton's gpu_uuid label). */
  gpuUuids?: string[];
}

export interface GpuServingModel {
  key: string;
  engine: GpuServingEngine;
  model: string;
  server: string;
  targetId: string | null;
  url: string | null;
  host: string | null;
  namespace: string | null;
  pod: string | null;
  stats: GpuServingStats;
  lastError: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  stale: boolean;
  /** p95 TTFT above the SLO. */
  breach: boolean;
  ttftSloMs: number;
  gpus: Array<{ uuid: string; host: string; index: number | null; model: string; label: string; util: number | null; memUsedBytes: number | null; memTotalBytes: number | null }>;
  /** LLM-observability search for the model's calls (always for vLLM and TGI; Triton when it has calls). */
  llmLink: string | null;
  /** LLM observability recorded calls for this model in the last week. */
  llmCalls: boolean;
}

export interface GpuStraggler {
  uuid: string;
  host: string;
  index: number | null;
  util: number;
  median: number;
  /** How far below the job median, in % of the median. */
  gapPct: number;
}

export interface GpuJob {
  job: string;
  namespace: string | null;
  team: string | null;
  gpus: number;
  hosts: number;
  avgUtil: number | null;
  avgSmActive: number | null;
  /** Average SM activity (or utilization) relative to 100%. */
  efficiencyPct: number | null;
  gpuHours: number;
  costUsd: number;
  firstSeenAt: number;
  lastSeenAt: number;
  stragglers: GpuStraggler[];
  devices: Array<{ uuid: string; host: string; index: number | null; model: string; util: number | null; smActive: number | null; straggler: boolean }>;
}

export type GpuPresetKind = 'dcgm' | 'vllm' | 'tgi' | 'triton';

export interface GpuPreset {
  kind: GpuPresetKind;
  label: string;
  description: string;
  defaultUrl: string;
  intervalSeconds: number;
  /** Scrape targets already using this preset. */
  targets: Array<{ id: string; name: string; url: string; enabled: boolean; lastStatus: string | null; lastScrapeAt: string | null }>;
}

export interface GpuMonitorTemplate {
  id: string;
  name: string;
  description: string;
  query: string;
  threshold: string;
  /** Name of an existing monitor created from this template. */
  installed: { id: string; name: string } | null;
}

export interface GpuIntakeResult {
  accepted: number;
  gpus: number;
  warnings: string[];
}

/** XID meaning, as shown in the UI and used by the health engine. */
export interface GpuXidInfo {
  code: number;
  title: string;
  severity: GpuSeverity;
  page: boolean;
  category: 'hardware' | 'memory' | 'interconnect' | 'application' | 'driver';
  action: string;
}
