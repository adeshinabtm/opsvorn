// Synthetic fleets: Kubernetes workloads and nodes whose usage is computed from formulas instead
// of read from the metric store. Every series is a pure function of time, so any window and any
// re-run see the same data. The demo, the dev script and the tests use it through `overlay.ts`.
import type { Resources, WorkloadKind } from '../../shared/optimization';
import { percentile, type Sample } from './stats';
import type { ContainerUsage, HealthSignals, InvHpa, InvNode, InvWorkload, Inventory, NodeUsage, PodUsage, UsageRange, WorkloadUsage } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEP = 15 * MINUTE;
const MiB = 2 ** 20;
const GiB = 2 ** 30;

export interface SynthContainer {
  name: string;
  image?: string | null;
  requests: Resources;
  limits: Resources;
  /** Cores one pod uses at `t` (step average). */
  cpu: (t: number, pod: number) => number;
  /** Working-set bytes of one pod at `t` (step maximum). */
  memory: (t: number, pod: number) => number;
  /** Throttled share of CFS periods at `t` (0-1); absent: not reported. */
  throttling?: (t: number) => number;
  /** OOM kills (each also a restart). */
  ooms?: number[];
  /** Other restarts. */
  restarts?: number[];
}

export interface SynthWorkload {
  namespace: string;
  kind: WorkloadKind;
  name: string;
  labels?: Record<string, string>;
  containers: SynthContainer[];
  /** Pods running when the workload is active. */
  pods: number;
  /** spec.replicas (default `pods` for Deployments and StatefulSets). */
  replicas?: number | null;
  hpa?: InvHpa | null;
  pool?: string | null;
  service?: string | null;
  multiArch?: boolean | null;
  /** Pods exist at `t` (default always): CronJob runs, late starts. */
  active?: (t: number) => boolean;
  /** Node a pod runs on. */
  node?: (pod: number) => string | null;
  /** APM requests per hour at `t`; absent: no APM data. */
  requests?: (t: number) => number;
  latencyMs?: (t: number) => number;
  /** Errors / requests at `t` (0-1). */
  errorRate?: (t: number) => number;
}

export interface SynthNode {
  name: string;
  pool: string;
  instanceType: string;
  zone?: string | null;
  arch?: string;
  capacity: Resources;
  allocatable: Resources;
  labels?: Record<string, string>;
  /** Usage outside pods: kubelet, runtime and system daemons. */
  overhead?: { cpu: number; memory: number };
}

export interface SynthFleet {
  cluster: string;
  provider: string;
  region: string;
  workloads: SynthWorkload[];
  nodes: SynthNode[];
}

// ------------------------------------------------------------------ shapes

/** Daily load curve: 0 at 04:00 UTC, 1 at 16:00 UTC. */
export const diurnal = (t: number) => 0.5 - 0.5 * Math.cos((2 * Math.PI * ((t % DAY) / HOUR - 4)) / 24);
/** Weekends run at 70%. */
export const weekly = (t: number) => {
  const day = new Date(t).getUTCDay();
  return day === 0 || day === 6 ? 0.7 : 1;
};
/** Traffic shape (0-1): the daily curve on the weekly level. */
export const load = (t: number) => diurnal(t) * weekly(t);

/** Deterministic noise in [0, 1) for a seed and a 15-minute step. */
export function noise(seed: number, t: number): number {
  let h = (Math.imul(Math.floor(t / STEP), 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

/** Stable 32-bit seed of a text. */
export function seedOf(text: string): number {
  let h = 2_166_136_261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16_777_619);
  return h >>> 0;
}

const hex = (text: string, n: number) => {
  let out = '';
  for (let i = 0; out.length < n; i++) out += seedOf(`${text}#${i}`).toString(36);
  return out.replace(/[^a-z0-9]/g, '').slice(0, n);
};

/** Pod name in the style of the workload kind. */
export function podName(w: Pick<SynthWorkload, 'kind' | 'name' | 'namespace'>, pod: number): string {
  const tail = hex(`${w.namespace}/${w.name}/${pod}`, 5);
  if (w.kind === 'StatefulSet') return `${w.name}-${pod}`;
  if (w.kind === 'DaemonSet' || w.kind === 'Job' || w.kind === 'Pod') return `${w.name}-${tail}`;
  if (w.kind === 'CronJob') return `${w.name}-${hex(`${w.name}/job`, 8)}-${tail}`;
  return `${w.name}-${hex(`${w.namespace}/${w.name}`, 9)}-${tail}`;
}

// ------------------------------------------------------------------ the sources

const stepsOf = (from: number, to: number, stepMs: number) => {
  const out: number[] = [];
  for (let t = Math.ceil(from / stepMs) * stepMs; t <= to; t += stepMs) out.push(t);
  return out;
};
const within = (times: number[] | undefined, from: number, to: number) => (times ?? []).filter((t) => t >= from && t <= to);
const isActive = (w: SynthWorkload, t: number) => (w.active ? w.active(t) : true);

function invWorkload(f: SynthFleet, w: SynthWorkload): InvWorkload {
  const scaled = w.kind === 'Deployment' || w.kind === 'StatefulSet' || w.kind === 'ReplicaSet';
  return {
    cluster: f.cluster,
    namespace: w.namespace,
    kind: w.kind,
    name: w.name,
    labels: { ...(w.labels ?? {}) },
    containers: w.containers.map((c) => ({ name: c.name, image: c.image ?? null, requests: { ...c.requests }, limits: { ...c.limits } })),
    replicas: w.replicas !== undefined ? w.replicas : scaled ? w.pods : null,
    hpa: w.hpa ?? null,
    pool: w.pool ?? null,
    service: w.service ?? null,
    multiArch: w.multiArch ?? null,
    source: 'synthetic',
  };
}

function invNode(f: SynthFleet, n: SynthNode): InvNode {
  return {
    cluster: f.cluster,
    name: n.name,
    pool: n.pool,
    instanceType: n.instanceType,
    provider: f.provider,
    region: f.region,
    zone: n.zone ?? null,
    arch: n.arch ?? 'amd64',
    capacity: { ...n.capacity },
    allocatable: { ...n.allocatable },
    // Placement comes from the pods' nodes, as with metrics.
    requested: null,
    pods: null,
    daemonOnly: null,
    labels: { ...(n.labels ?? {}) },
    source: 'synthetic',
  };
}

/** Inventory of the fleets as they are declared now. */
export function fleetInventory(fleets: SynthFleet[]): Inventory {
  return {
    workloads: fleets.flatMap((f) => f.workloads.map((w) => invWorkload(f, w))),
    nodes: fleets.flatMap((f) => f.nodes.map((n) => invNode(f, n))),
    sources: ['synthetic'],
    warnings: [],
  };
}

export function workloadUsage(w: SynthWorkload, range: UsageRange): WorkloadUsage {
  const steps = stepsOf(range.from, range.to, range.stepMs);
  const active = steps.map((t) => isActive(w, t));
  const replicas: Sample[] = steps.map((t, i) => [t, active[i] ? w.pods : 0]);
  // Pod starts: when the workload becomes active inside the window.
  const firstStarts = steps.filter((t, i) => active[i] && i > 0 && !active[i - 1]);
  const containers: ContainerUsage[] = w.containers.map((c) => {
    const ooms = within(c.ooms, range.from, range.to);
    const restarts = [...ooms, ...within(c.restarts, range.from, range.to)].sort((a, b) => a - b);
    const pods: PodUsage[] = [];
    for (let p = 0; p < w.pods; p++) {
      const cpu: Sample[] = [];
      const memory: Sample[] = [];
      steps.forEach((t, i) => {
        if (!active[i]) return;
        cpu.push([t, Math.max(0, c.cpu(t, p))]);
        memory.push([t, Math.max(0, c.memory(t, p))]);
      });
      pods.push({ pod: podName(w, p), node: w.node?.(p) ?? null, cpu, memory, starts: [...firstStarts, ...restarts] });
    }
    const throttlingSeries: Sample[] = c.throttling ? steps.filter((_, i) => active[i]).map((t) => [t, c.throttling!(t)]) : [];
    const throttling = throttlingSeries.length ? throttlingSeries.reduce((s, x) => s + x[1], 0) / throttlingSeries.length : null;
    return { name: c.name, pods, throttling, throttlingSeries, oomTimes: ooms, restartTimes: restarts };
  });
  let traffic: number | null = null;
  if (w.requests) {
    const from = range.idleFrom ?? range.from;
    traffic = steps.filter((t) => t >= from).reduce((s, t) => s + w.requests!(t) * (range.stepMs / HOUR), 0);
  }
  return { containers, replicas, traffic };
}

export function nodeUsage(f: SynthFleet, n: SynthNode, range: UsageRange): NodeUsage {
  const placed = f.workloads.flatMap((w) => Array.from({ length: w.pods }, (_, p) => ({ w, p })).filter(({ w: x, p }) => x.node?.(p) === n.name));
  const cpu: Sample[] = [];
  const memory: Sample[] = [];
  for (const t of stepsOf(range.from, range.to, range.stepMs)) {
    let c = n.overhead?.cpu ?? 0;
    let m = n.overhead?.memory ?? 0;
    for (const { w, p } of placed) {
      if (!isActive(w, t)) continue;
      for (const k of w.containers) {
        c += Math.max(0, k.cpu(t, p));
        m += Math.max(0, k.memory(t, p));
      }
    }
    cpu.push([t, c]);
    memory.push([t, m]);
  }
  return { cpu, memory };
}

/** Health over a window, from the same formulas as the usage. */
export function synthHealth(w: SynthWorkload, from: number, to: number): HealthSignals {
  const steps = stepsOf(from, to, STEP);
  const podCpu: number[] = [];
  let memoryMax: number | null = null;
  let activeSteps = 0;
  const throttling: number[] = [];
  for (const t of steps) {
    if (!isActive(w, t)) continue;
    activeSteps++;
    for (let p = 0; p < w.pods; p++) {
      podCpu.push(w.containers.reduce((s, c) => s + Math.max(0, c.cpu(t, p)), 0));
      const mem = w.containers.reduce((s, c) => s + Math.max(0, c.memory(t, p)), 0);
      memoryMax = memoryMax === null ? mem : Math.max(memoryMax, mem);
    }
    for (const c of w.containers) if (c.throttling) throttling.push(c.throttling(t));
  }
  const ooms = w.containers.reduce((s, c) => s + within(c.ooms, from, to).length, 0);
  const restarts = w.containers.reduce((s, c) => s + within(c.ooms, from, to).length + within(c.restarts, from, to).length, 0);
  let latencyP95Ms: number | null = null;
  let errorRate: number | null = null;
  if (w.requests && activeSteps) {
    if (w.latencyMs) latencyP95Ms = percentile(steps.map((t) => w.latencyMs!(t)).sort((a, b) => a - b), 95);
    if (w.errorRate) {
      let req = 0;
      let err = 0;
      for (const t of steps) {
        const r = w.requests(t);
        req += r;
        err += r * w.errorRate(t);
      }
      errorRate = req > 0 ? err / req : null;
    }
  }
  return {
    ooms,
    restarts,
    throttling: throttling.length ? throttling.reduce((a, b) => a + b, 0) / throttling.length : null,
    latencyP95Ms: latencyP95Ms === null ? null : Math.round(latencyP95Ms * 10) / 10,
    errorRate,
    cpuP95: percentile([...podCpu].sort((a, b) => a - b), 95),
    memoryMax,
    coverage: steps.length ? activeSteps / steps.length : 0,
  };
}

// ------------------------------------------------------------------ the Acme shop's prod cluster

export const SHOP_CLUSTER = 'shop-prod';

export interface ShopFleetOptions {
  /** The demo's "now": OOM kills, the idle worker and the nightly job are placed relative to it. */
  now?: number;
}

const general = (i: number) => `shop-prod-general-${String(i).padStart(2, '0')}`;
const spot = (i: number) => `batch-spot-${String(i).padStart(2, '0')}`;
const ZONES = ['us-east-1a', 'us-east-1b', 'us-east-1c'];

interface SteadySpec {
  namespace: string;
  kind: WorkloadKind;
  name: string;
  team: string;
  image: string;
  /** Indexes of the general nodes the pods run on (one pod each). */
  on: number[];
  /** Cores per pod: base, daily swing, seed salt. */
  cpu: [number, number, number];
  /** GiB per pod: base, daily swing, seed salt. */
  memory: [number, number, number];
  requests: Resources;
  limits: Resources;
  service?: string;
  hpa?: InvHpa;
}

/** A service whose requests already match its usage. */
function steady(o: SteadySpec): SynthWorkload {
  const key = `${o.namespace}/${o.name}`;
  return {
    namespace: o.namespace,
    kind: o.kind,
    name: o.name,
    labels: { app: o.name, team: o.team },
    pods: o.on.length,
    pool: 'general',
    service: o.service ?? null,
    hpa: o.hpa ?? null,
    node: (p) => general(o.on[p]! + 1),
    containers: [
      {
        name: o.name,
        image: o.image,
        requests: o.requests,
        limits: o.limits,
        cpu: (t, p) => o.cpu[0] + o.cpu[1] * load(t) + 0.06 * noise(seedOf(`${key}/${p}`) + o.cpu[2], t),
        memory: (t, p) => (o.memory[0] + o.memory[1] * load(t) + 0.08 * noise(seedOf(`${key}/mem/${p}`) + o.memory[2], t)) * GiB,
        throttling: (t) => 0.004 + 0.004 * noise(seedOf(key), t),
      },
    ],
    ...(o.service
      ? {
          requests: (t: number) => 12_000 * (0.25 + load(t)),
          latencyMs: (t: number) => 60 + 25 * load(t) + 6 * noise(seedOf(`${key}/lat`), t),
          errorRate: (t: number) => 0.0008 + 0.0004 * noise(seedOf(`${key}/err`), t),
        }
      : {}),
  };
}

/**
 * The Acme shop's prod cluster: checkout requests 4x the CPU it uses, payments is OOM-killed
 * under a tight memory limit, search is over-provisioned (the demo applies its recommendation),
 * the storefront runs more replicas than its load needs, a ledger export worker has idled for 9
 * days, a nightly reindex CronJob over-asks memory, cart's HPA target is too low, and the spot
 * batch pool is a third full with two idle nodes. Kafka, Redis, catalog and the recommender are
 * right-sized and keep the general pool about two-thirds packed.
 */
export function shopFleet(opts: ShopFleetOptions = {}): SynthFleet {
  const now = opts.now ?? Date.now();
  const generalNodes = Array.from({ length: 10 }, (_, i) => general(i + 1));
  const spotNodes = Array.from({ length: 4 }, (_, i) => spot(i + 1));
  const allNodes = [...generalNodes, ...spotNodes];
  const n = (seed: string, pod: number, t: number) => noise(seedOf(`${seed}/${pod}`), t);
  const idleSince = now - 9 * DAY - 3 * HOUR;
  // The reindex runs daily for 45 minutes, six hours before the demo's "now".
  const reindexAt = (((now - 6 * HOUR) % DAY) + DAY) % DAY;
  const reindexing = (t: number) => (((t - reindexAt) % DAY) + DAY) % DAY < 45 * MINUTE;
  const reindexProgress = (t: number) => ((((t - reindexAt) % DAY) + DAY) % DAY) / (45 * MINUTE);

  const workloads: SynthWorkload[] = [
    {
      namespace: 'shop',
      kind: 'Deployment',
      name: 'checkout',
      labels: { app: 'checkout', team: 'payments' },
      pods: 16,
      pool: 'general',
      service: 'checkout',
      node: (p) => generalNodes[p % 10]!,
      containers: [
        {
          name: 'checkout',
          image: 'ghcr.io/acme/checkout:2.14.1',
          requests: { cpu: 8, memory: 8 * GiB },
          limits: { cpu: 8, memory: 8 * GiB },
          cpu: (t, p) => 0.55 + 1.15 * load(t) + 0.06 * n('checkout', p, t),
          memory: (t, p) => 3.875 * GiB + 0.6 * GiB * load(t) + 0.04 * GiB * n('checkout-mem', p, t),
          throttling: (t) => 0.002 + 0.002 * noise(11, t),
        },
      ],
      requests: (t) => 36_000 * (0.25 + load(t)),
      latencyMs: (t) => 160 + 70 * load(t) + 10 * noise(12, t),
      errorRate: (t) => 0.002 + 0.001 * noise(13, t),
    },
    {
      namespace: 'shop',
      kind: 'Deployment',
      name: 'payments',
      labels: { app: 'payments', team: 'payments', 'latency-sensitive': 'true' },
      pods: 4,
      pool: 'general',
      service: 'payments',
      node: (p) => generalNodes[(p * 3 + 2) % 10]!,
      containers: [
        {
          name: 'payments',
          image: 'ghcr.io/acme/payments:5.2.0',
          requests: { cpu: 0.5, memory: 512 * MiB },
          limits: { cpu: 1, memory: 512 * MiB },
          cpu: (t, p) => 0.16 + 0.26 * load(t) + 0.03 * n('payments', p, t),
          memory: (t, p) => 380 * MiB + 95 * MiB * load(t) + 12 * MiB * n('payments-mem', p, t),
          throttling: (t) => 0.01 + 0.01 * noise(21, t),
          ooms: [now - 6 * DAY - 5 * HOUR, now - 3 * DAY - 2 * HOUR, now - 19 * HOUR],
        },
      ],
      requests: (t) => 9_000 * (0.25 + load(t)),
      latencyMs: (t) => 240 + 90 * load(t) + 15 * noise(22, t),
      errorRate: (t) => 0.003 + 0.002 * noise(23, t),
    },
    {
      namespace: 'shop',
      kind: 'Deployment',
      name: 'search',
      labels: { app: 'search', team: 'search' },
      pods: 6,
      pool: 'general',
      service: 'search',
      node: (p) => generalNodes[(p * 2 + 1) % 10]!,
      containers: [
        {
          name: 'search',
          image: 'ghcr.io/acme/search:7.0.3',
          requests: { cpu: 4, memory: 8 * GiB },
          limits: { cpu: 4, memory: 8 * GiB },
          cpu: (t, p) => 0.6 + 0.95 * load(t) + 0.05 * n('search', p, t),
          memory: (t, p) => 3.55 * GiB + 0.42 * GiB * load(t) + 0.03 * GiB * n('search-mem', p, t),
          throttling: (t) => 0.003 + 0.003 * noise(31, t),
        },
      ],
      requests: (t) => 22_000 * (0.25 + load(t)),
      latencyMs: (t) => 85 + 35 * load(t) + 8 * noise(32, t),
      errorRate: (t) => 0.001 + 0.0005 * noise(33, t),
    },
    {
      namespace: 'shop',
      kind: 'Deployment',
      name: 'web-frontend',
      labels: { app: 'web-frontend', team: 'web' },
      pods: 12,
      pool: 'general',
      service: 'web-frontend',
      node: (p) => generalNodes[(p + 5) % 10]!,
      containers: [
        {
          name: 'web',
          image: 'ghcr.io/acme/web-frontend:9.31.0',
          requests: { cpu: 1, memory: 1 * GiB },
          limits: { cpu: 2, memory: 1 * GiB },
          // Server-side rendering bursts hit one pod at a time.
          cpu: (t, p) => 0.04 + 0.08 * load(t) + (n('web-burst', p, t) < 0.07 ? 0.38 : 0) + 0.02 * n('web', p, t),
          memory: (t, p) => 610 * MiB + 80 * MiB * load(t) + 20 * MiB * n('web-mem', p, t),
          throttling: (t) => 0.004 + 0.003 * noise(41, t),
        },
      ],
      requests: (t) => 60_000 * (0.25 + load(t)),
      latencyMs: (t) => 120 + 40 * load(t) + 10 * noise(42, t),
      errorRate: (t) => 0.001 + 0.001 * noise(43, t),
    },
    {
      namespace: 'finance',
      kind: 'Deployment',
      name: 'batch-ledger-export',
      labels: { app: 'ledger-export', team: 'finance', 'app.kubernetes.io/component': 'batch' },
      pods: 2,
      pool: 'batch',
      node: (p) => spotNodes[p]!,
      containers: [
        {
          name: 'exporter',
          image: 'ghcr.io/acme/ledger-export:1.8.2',
          requests: { cpu: 1, memory: 2 * GiB },
          limits: { cpu: 2, memory: 2 * GiB },
          // The upstream queue was retired nine days ago; the workers have polled an empty queue since.
          cpu: (t, p) => (t < idleSince ? 0.3 + 0.35 * load(t) + 0.05 * n('ledger', p, t) : 0.002 + 0.002 * n('ledger', p, t)),
          memory: (t, p) => (t < idleSince ? 900 * MiB + 200 * MiB * load(t) : 310 * MiB) + 8 * MiB * n('ledger-mem', p, t),
          throttling: () => 0,
        },
      ],
    },
    {
      namespace: 'search',
      kind: 'CronJob',
      name: 'search-reindex',
      labels: { app: 'search-reindex', team: 'search' },
      pods: 1,
      pool: 'batch',
      node: () => spotNodes[0]!,
      active: reindexing,
      containers: [
        {
          name: 'reindex',
          image: 'ghcr.io/acme/search-indexer:7.0.3',
          requests: { cpu: 4, memory: 12 * GiB },
          limits: { cpu: 4, memory: 12 * GiB },
          cpu: (t) => 2.9 + 0.4 * noise(51, t),
          memory: (t) => 2 * GiB + 2.95 * GiB * Math.min(1, reindexProgress(t) + 0.34) + 0.02 * GiB * noise(52, t),
          throttling: (t) => 0.02 + 0.02 * noise(53, t),
        },
      ],
    },
    {
      namespace: 'finance',
      kind: 'Deployment',
      name: 'ledger-reconcile',
      labels: { app: 'ledger-reconcile', team: 'finance' },
      pods: 2,
      pool: 'batch',
      node: (p) => spotNodes[p]!,
      containers: [
        {
          name: 'reconcile',
          image: 'ghcr.io/acme/ledger-reconcile:3.3.0',
          requests: { cpu: 4, memory: 16 * GiB },
          limits: { cpu: 4, memory: 16 * GiB },
          cpu: (t, p) => 2.45 + 0.95 * load(t) + 0.04 * n('reconcile', p, t),
          memory: (t, p) => 12 * GiB + 1 * GiB * load(t) + 0.05 * GiB * n('reconcile-mem', p, t),
          throttling: (t) => 0.03 + 0.01 * noise(61, t),
        },
      ],
    },
    {
      namespace: 'media',
      kind: 'Deployment',
      name: 'image-resizer',
      labels: { app: 'image-resizer', team: 'web' },
      pods: 3,
      pool: 'batch',
      node: (p) => spotNodes[p === 0 ? 0 : 1]!,
      containers: [
        {
          name: 'resizer',
          image: 'ghcr.io/acme/image-resizer:0.19.4',
          requests: { cpu: 3.5, memory: 8 * GiB },
          limits: { cpu: 4, memory: 8 * GiB },
          cpu: (t, p) => 1.85 + 1.2 * load(t) + 0.04 * n('resizer', p, t),
          memory: (t, p) => 5.5 * GiB + 1 * GiB * load(t) + 0.05 * GiB * n('resizer-mem', p, t),
          throttling: (t) => 0.02 + 0.01 * noise(71, t),
        },
      ],
    },
    // Right-sized services that keep the general pool about two-thirds packed.
    steady({ namespace: 'data', kind: 'StatefulSet', name: 'kafka', team: 'platform', image: 'docker.io/bitnami/kafka:3.7.0', on: [6, 8, 9], cpu: [3.6, 1.7, 8], memory: [38.5, 1.5, 48], requests: { cpu: 6, memory: 48 * GiB }, limits: { cpu: 8, memory: 48 * GiB } }),
    steady({ namespace: 'shop', kind: 'StatefulSet', name: 'redis-sessions', team: 'web', image: 'docker.io/library/redis:7.2.4', on: [3, 5, 7], cpu: [1.1, 0.6, 2], memory: [19.4, 0.5, 24], requests: { cpu: 2, memory: 24 * GiB }, limits: { cpu: 2, memory: 24 * GiB } }),
    steady({ namespace: 'shop', kind: 'Deployment', name: 'recommendations', team: 'search', image: 'ghcr.io/acme/recommendations:4.2.0', on: [0, 2, 4, 7, 6, 8], cpu: [1.4, 1.2, 3], memory: [9.4, 0.55, 12], requests: { cpu: 3, memory: 12 * GiB }, limits: { cpu: 4, memory: 12 * GiB }, service: 'recommendations' }),
    steady({
      namespace: 'shop',
      kind: 'Deployment',
      name: 'cart',
      team: 'payments',
      image: 'ghcr.io/acme/cart:3.9.2',
      on: [0, 1, 2, 3, 4, 7, 8, 9],
      cpu: [0.75, 0.55, 1.5],
      memory: [3.1, 0.2, 4],
      requests: { cpu: 1.5, memory: 4 * GiB },
      limits: { cpu: 3, memory: 4 * GiB },
      service: 'cart',
      // The HPA never leaves its minimum: a 50% target scales out long before the pods are busy.
      hpa: { name: 'cart', min: 8, max: 24, targetCpu: 50 },
    }),
    steady({ namespace: 'shop', kind: 'Deployment', name: 'catalog', team: 'search', image: 'ghcr.io/acme/catalog:6.1.0', on: [0, 2, 4, 6, 7, 9], cpu: [1.05, 0.65, 2], memory: [4.6, 0.35, 6], requests: { cpu: 2, memory: 6 * GiB }, limits: { cpu: 2, memory: 6 * GiB }, service: 'catalog' }),
    {
      namespace: 'opsvorn',
      kind: 'DaemonSet',
      name: 'opsvorn-k8s-node',
      labels: { app: 'opsvorn-k8s-node', team: 'platform' },
      pods: allNodes.length,
      node: (p) => allNodes[p]!,
      containers: [
        {
          name: 'agent',
          image: 'otel/opentelemetry-collector-contrib:0.167.0',
          requests: { cpu: 0.1, memory: 128 * MiB },
          limits: { cpu: 0.5, memory: 256 * MiB },
          cpu: (t, p) => 0.018 + 0.012 * load(t) + 0.004 * n('agent', p, t),
          memory: (t, p) => 72 * MiB + 6 * MiB * load(t) + 4 * MiB * n('agent-mem', p, t),
          throttling: () => 0,
        },
      ],
    },
  ];

  const nodes: SynthNode[] = [
    ...generalNodes.map((name, i) => ({
      name,
      pool: 'general',
      instanceType: 'm6i.8xlarge',
      zone: ZONES[i % 3]!,
      capacity: { cpu: 32, memory: 128 * GiB },
      allocatable: { cpu: 31.75, memory: 124 * GiB },
      labels: { 'eks.amazonaws.com/nodegroup': 'general', 'node.kubernetes.io/instance-type': 'm6i.8xlarge', 'topology.kubernetes.io/zone': ZONES[i % 3]! },
      overhead: { cpu: 0.35, memory: 2.5 * GiB },
    })),
    ...spotNodes.map((name, i) => ({
      name,
      pool: 'batch',
      instanceType: 'm6i.4xlarge',
      zone: ZONES[i % 3]!,
      capacity: { cpu: 16, memory: 64 * GiB },
      allocatable: { cpu: 15.75, memory: 58 * GiB },
      labels: {
        'eks.amazonaws.com/nodegroup': 'batch',
        'eks.amazonaws.com/capacityType': 'SPOT',
        'node.kubernetes.io/instance-type': 'm6i.4xlarge',
        'topology.kubernetes.io/zone': ZONES[i % 3]!,
      },
      overhead: { cpu: 0.25, memory: 1.5 * GiB },
    })),
  ];
  return { cluster: SHOP_CLUSTER, provider: 'aws', region: 'us-east-1', workloads, nodes };
}
