// Engine-side types of rightsizing: what the inventory and usage seams hand to the recommender.
import type { Ctx } from '../../engine/context';
import type { Resources, WorkloadKind, WorkloadRef } from '../../shared/optimization';
import type { Sample } from './stats';

export interface InvContainer {
  name: string;
  image: string | null;
  requests: Resources;
  limits: Resources;
}

export interface InvHpa {
  name: string;
  min: number | null;
  max: number | null;
  /** Target CPU utilisation (% of the request). */
  targetCpu: number | null;
}

export interface InvWorkload extends WorkloadRef {
  kind: WorkloadKind;
  labels: Record<string, string>;
  containers: InvContainer[];
  /** spec.replicas when declared. */
  replicas: number | null;
  hpa: InvHpa | null;
  pool: string | null;
  /** APM service name for latency, error and traffic checks. */
  service: string | null;
  /** Every image is published for arm64 too (annotation or snapshot). */
  multiArch: boolean | null;
  source: string;
}

export interface InvNode {
  cluster: string;
  name: string;
  pool: string;
  instanceType: string | null;
  provider: string | null;
  region: string | null;
  zone: string | null;
  arch: string | null;
  capacity: Resources;
  allocatable: Resources;
  /** Sum of pod requests on the node when the inventory knows the placement. */
  requested: Resources | null;
  pods: number | null;
  /** Only DaemonSet pods run on the node. */
  daemonOnly: boolean | null;
  labels: Record<string, string>;
  source: string;
}

export interface Inventory {
  workloads: InvWorkload[];
  nodes: InvNode[];
  sources: string[];
  warnings: string[];
}

/** Where workloads, their requests and limits, replicas, HPAs and nodes come from. */
export interface WorkloadInventorySource {
  readonly name: string;
  inventory(ctx: Ctx, range: { from: number; to: number }): Promise<Inventory>;
}

export interface PodUsage {
  pod: string;
  node: string | null;
  /** Cores, average per step. */
  cpu: Sample[];
  /** Bytes (working set), maximum per step. */
  memory: Sample[];
  /** Container starts inside the window (pod creation and restarts). */
  starts: number[];
}

export interface ContainerUsage {
  name: string;
  pods: PodUsage[];
  /** Throttled share of CFS periods over the window (0-1); null when not reported. */
  throttling: number | null;
  throttlingSeries: Sample[];
  oomTimes: number[];
  restartTimes: number[];
}

export interface WorkloadUsage {
  containers: ContainerUsage[];
  /** Running pods per step. */
  replicas: Sample[];
  /** APM requests during the idle window; null when unknown. */
  traffic: number | null;
}

export interface NodeUsage {
  /** Cores per step. */
  cpu: Sample[];
  /** Bytes per step. */
  memory: Sample[];
}

/** Health of a workload over a window, compared before and after an apply. */
export interface HealthSignals {
  ooms: number | null;
  restarts: number | null;
  /** Throttled share of CFS periods (0-1). */
  throttling: number | null;
  latencyP95Ms: number | null;
  /** Errors / requests (0-1). */
  errorRate: number | null;
  cpuP95: number | null;
  memoryMax: number | null;
  /** Share of the window with usage data (0-1). */
  coverage: number;
}

export interface UsageRange {
  from: number;
  to: number;
  stepMs: number;
  /** Start of the idle window: APM traffic is counted from here (default `from`). */
  idleFrom?: number;
}

/** Where container, node and service usage comes from. */
export interface UsageSource {
  readonly name: string;
  workloads(ctx: Ctx, workloads: InvWorkload[], range: UsageRange): Promise<{ usage: Map<string, WorkloadUsage>; warnings: string[] }>;
  nodes(ctx: Ctx, nodes: InvNode[], range: UsageRange): Promise<Map<string, NodeUsage>>;
  health(ctx: Ctx, workload: InvWorkload, range: { from: number; to: number }): Promise<HealthSignals>;
}

export const nodeKey = (n: { cluster: string; name: string }) => `${n.cluster}/${n.name}`;
