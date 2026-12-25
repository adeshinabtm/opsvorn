// Pure parts of rightsizing: percentiles, modes and headroom, OOM, throttling, restart and startup
// guardrails, minimum data, idle detection, replica and HPA suggestions, savings through a fake
// price source, nodes and pools, and the patch, kubectl, Helm, VPA and pull-request output.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPT_SETTINGS,
  formatCpu,
  formatMemory,
  type OptPolicy,
  type OptSettings,
  parseCpu,
  parseMemory,
  roundCpu,
  roundMemory,
  type WorkloadRecommendation,
} from '../src/shared/optimization';
import { nodeFromTags } from '../src/telemetry/optimization/inventory';
import { analyzeNodes } from '../src/telemetry/optimization/nodes';
import {
  buildPullRequest,
  commentLines,
  containerEdits,
  helmValues,
  kubectlCommands,
  strategicPatch,
  vpaObject,
} from '../src/telemetry/optimization/patch';
import { type Pricer, splitHourly, staticPricer } from '../src/telemetry/optimization/pricing';
import { recommendContainer, recommendWorkload, resolveConfig, type UnitPrice, type WindowInfo } from '../src/telemetry/optimization/recommend';
import { hpaTargetFor, suggestScaling } from '../src/telemetry/optimization/scaling';
import { percentile, type Sample, splitStartup, summarize } from '../src/telemetry/optimization/stats';
import type { ContainerUsage, InvContainer, InvNode, InvWorkload, PodUsage } from '../src/telemetry/optimization/types';
import { editManifest, editValues } from '../src/telemetry/optimization/yaml';

const MI = 2 ** 20;
const GIB = 2 ** 30;
const STEP = 15 * 60_000;
const DAY = 86_400_000;
const TO = Date.UTC(2026, 11, 13);
const FROM = TO - 14 * DAY;
const WIN: WindowInfo = { from: FROM, to: TO, stepMs: STEP, batch: false };
const FIXTURES = join(__dirname, 'fixtures', 'rightsizing');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');
/** A rendered artifact without its leading comment lines. */
const withoutHeader = (text: string) => {
  const lines = text.split('\n');
  return lines.slice(lines.findIndex((l) => !l.startsWith('#'))).join('\n');
};

const settings = (over: Partial<OptSettings> = {}): OptSettings => ({ ...DEFAULT_OPT_SETTINGS, ...over });
const config = (over: Partial<OptSettings> = {}, labels: Record<string, string> = {}, policy: OptPolicy | null = null) =>
  resolveConfig(settings(over), policy, labels);

function series(fn: (i: number, t: number) => number, from = FROM, to = TO): Sample[] {
  const out: Sample[] = [];
  for (let t = from, i = 0; t < to; t += STEP, i++) out.push([t, fn(i, t)]);
  return out;
}
const constant = (v: number, from = FROM, to = TO) => series(() => v, from, to);

const container = (over: Partial<InvContainer> = {}): InvContainer => ({
  name: 'app',
  image: 'acme/app:1',
  requests: { cpu: 2, memory: 4 * GIB },
  limits: { cpu: 4, memory: 4 * GIB },
  ...over,
});
const pod = (cpu: Sample[], memory: Sample[], starts: number[] = [], name = 'app-1'): PodUsage => ({ pod: name, node: 'node-1', cpu, memory, starts });
const usage = (pods: PodUsage[], over: Partial<ContainerUsage> = {}): ContainerUsage => ({
  name: 'app',
  pods,
  throttling: null,
  throttlingSeries: [],
  oomTimes: [],
  restartTimes: [],
  ...over,
});
const workload = (over: Partial<InvWorkload> = {}): InvWorkload => ({
  cluster: 'shop-prod',
  namespace: 'shop',
  kind: 'Deployment',
  name: 'checkout',
  labels: {},
  containers: [container()],
  replicas: 4,
  hpa: null,
  pool: 'general',
  service: 'checkout',
  multiArch: null,
  source: 'test',
  ...over,
});
const policy = (over: Partial<OptPolicy>): OptPolicy => ({
  id: 'p1',
  name: 'p',
  enabled: true,
  priority: 1,
  match: {},
  exclude: false,
  mode: null,
  cpuPercentile: null,
  memoryPercentile: null,
  cpuHeadroomPct: null,
  memoryHeadroomPct: null,
  minCpu: null,
  minMemory: null,
  cpuLimitPolicy: null,
  cpuLimitRatio: null,
  autoApply: 'off',
  createdAt: '',
  updatedAt: '',
  ...over,
});

/** Fake price source: $0.04 per vCPU-hour and $0.005 per GiB-hour. */
const FAKE_PRICER: Pricer = {
  currency: 'USD',
  node: () => ({ hourly: 1, origin: 'custom' }),
  unit: () => ({ cpuHour: 0.04, gibHour: 0.005, origin: 'custom' }),
  catalog: () => [],
};
const PRICE: UnitPrice = FAKE_PRICER.unit(null);
const IDLE = { idleCpuCores: 0.01, idleDays: 7 };

describe('quantities', () => {
  it('parses, formats and rounds Kubernetes quantities', () => {
    expect(parseCpu('250m')).toBe(0.25);
    expect(parseCpu('2')).toBe(2);
    expect(parseCpu(1.5)).toBe(1.5);
    expect(parseCpu('nope')).toBeNull();
    expect(parseMemory('512Mi')).toBe(512 * MI);
    expect(parseMemory('1G')).toBe(1e9);
    expect(parseMemory('1.5Gi')).toBe(1.5 * GIB);
    expect(formatCpu(1.5)).toBe('1500m');
    expect(formatCpu(2)).toBe('2');
    expect(formatCpu(0.05)).toBe('50m');
    expect(formatMemory(2 * GIB)).toBe('2Gi');
    expect(formatMemory(1232 * MI)).toBe('1232Mi');
    expect(roundCpu(0.0123)).toBe(0.015);
    expect(roundCpu(0.575)).toBe(0.58);
    expect(roundCpu(1.23)).toBe(1.25);
    expect(roundMemory(100 * MI + 1)).toBe(104 * MI);
    expect(roundMemory(1228.8 * MI)).toBe(1232 * MI);
    expect(roundMemory(5000 * MI)).toBe(5056 * MI);
  });
});

describe('statistics', () => {
  it('interpolates percentiles and summarises samples', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 50)).toBe(50.5);
    expect(percentile(values, 95)).toBeCloseTo(95.05, 10);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 90)).toBeNull();
    const s = summarize([3, 1, Number.NaN, 2], 0.5);
    expect(s).toMatchObject({ samples: 3, coverage: 0.5, avg: 2, p50: 2, max: 3 });
  });

  it('puts a step that overlaps the startup window into the startup set', () => {
    const minute = 60_000;
    const samples: Sample[] = [0, 15, 30, 45].map((m) => [m * minute, m]);
    const { steady, startup } = splitStartup(samples, [20 * minute], 10 * minute, 15 * minute);
    expect(startup.map((s) => s[1])).toEqual([15]);
    expect(steady.map((s) => s[1])).toEqual([0, 30, 45]);
  });
});

describe('container recommendations', () => {
  const flat = () => usage([pod(constant(0.5), constant(1 * GIB))]);

  it('applies each mode’s percentile and headroom', () => {
    const balanced = recommendContainer(container(), flat(), config(), WIN).rec;
    expect(balanced.recommended.requests).toEqual({ cpu: 0.58, memory: 1232 * MI });
    // Memory limit: 20% above the peak, and never below the request.
    expect(balanced.recommended.limits).toEqual({ cpu: 4, memory: 1232 * MI });
    const cost = recommendContainer(container(), flat(), config({ mode: 'cost' }), WIN).rec;
    expect(cost.recommended.requests).toEqual({ cpu: 0.55, memory: 1136 * MI });
    const perf = recommendContainer(container(), flat(), config({ mode: 'performance' }), WIN).rec;
    expect(perf.recommended.requests).toEqual({ cpu: 0.65, memory: 1344 * MI });
  });

  it('uses p99 CPU for latency-sensitive workloads and lets policies override', () => {
    // 2% of samples spike to a full core: p95 is 0.5, p99 is 1.
    const spiky = usage([pod(series((i) => (i % 50 === 0 ? 1 : 0.5)), constant(GIB))]);
    expect(recommendContainer(container(), spiky, config(), WIN).rec.recommended.requests.cpu).toBe(0.58);
    const latency = config({}, { 'latency-sensitive': 'true' });
    expect(latency.cpuPercentile).toBe('p99');
    expect(recommendContainer(container(), spiky, latency, WIN).rec.recommended.requests.cpu).toBe(1.15);
    const custom = config({}, {}, policy({ cpuPercentile: 'max', cpuHeadroomPct: 50, cpuLimitPolicy: 'none' }));
    const rec = recommendContainer(container(), spiky, custom, WIN).rec;
    expect(rec.recommended.requests.cpu).toBe(1.5);
    expect(rec.recommended.limits.cpu).toBeNull();
    const ratio = recommendContainer(container(), flat(), config({ cpuLimitPolicy: 'ratio', cpuLimitRatio: 2 }), WIN).rec;
    // 2 x 580m, rounded up to a 50m step.
    expect(ratio.recommended.limits.cpu).toBe(1.2);
  });

  it('raises memory above the OOM level, even with little data', () => {
    const from = TO - 3 * DAY;
    const mem = series((i) => (i % 96 === 95 ? 512 * MI : 300 * MI), from);
    const ooms = [TO - 2 * DAY, TO - DAY, TO - 3_600_000];
    const c = container({ requests: { cpu: 0.5, memory: 512 * MI }, limits: { cpu: 1, memory: 512 * MI } });
    const res = recommendContainer(c, usage([pod(constant(0.2, from), mem)], { oomTimes: ooms, restartTimes: [...ooms, TO - 5 * 3_600_000] }), config(), WIN);
    expect(res.insufficient).toBe(true);
    expect(res.forced).toBe(true);
    // Three kills: 40% above the 512Mi limit, rounded up to 16Mi.
    expect(res.rec.recommended.requests.memory).toBe(720 * MI);
    expect(res.rec.recommended.limits.memory).toBe(864 * MI);
    // CPU is not lowered on 3 days of data.
    expect(res.rec.recommended.requests.cpu).toBe(0.5);
    expect(res.rec.ooms).toBe(3);
    expect(res.rec.restarts).toBe(1);
    expect(res.rec.guardrails.map((g) => g.kind)).toEqual(expect.arrayContaining(['oom', 'data']));
  });

  it('never lowers CPU for a throttled container and raises its limit', () => {
    const c = container({ requests: { cpu: 0.5, memory: GIB }, limits: { cpu: 0.5, memory: GIB } });
    const res = recommendContainer(c, usage([pod(constant(0.3), constant(700 * MI))], { throttling: 0.25 }), config(), WIN).rec;
    // Usage alone says 345m; the request goes up 25% instead.
    expect(res.recommended.requests.cpu).toBe(0.63);
    expect(res.recommended.limits.cpu).toBe(0.75);
    expect(res.guardrails.some((g) => g.kind === 'throttling')).toBe(true);
  });

  it('keeps memory when a container restarts often', () => {
    const res = recommendContainer(
      container(),
      usage([pod(constant(0.5), constant(GIB))], { restartTimes: [TO - 3 * DAY, TO - 2 * DAY, TO - DAY] }),
      config(),
      WIN,
    ).rec;
    expect(res.recommended.requests.memory).toBe(4 * GIB);
    expect(res.guardrails.some((g) => g.kind === 'restarts')).toBe(true);
  });

  it('leaves startup bursts out of the percentiles but not out of the memory limit', () => {
    const starts = Array.from({ length: 14 }, (_, d) => FROM + d * DAY);
    const inStartup = (t: number) => starts.some((s) => t >= s && t < s + STEP);
    const cpu = series((_, t) => (inStartup(t) ? 3 : 0.4));
    const mem = series((_, t) => (inStartup(t) ? 2 * GIB : GIB));
    const perf = config({ mode: 'performance' });
    const res = recommendContainer(container(), usage([pod(cpu, mem, starts)]), perf, WIN).rec;
    expect(res.startupExcluded).toBe(14);
    expect(res.usage.cpu.max).toBe(0.4);
    expect(res.recommended.requests.cpu).toBe(0.52);
    expect(res.recommended.requests.memory).toBe(1344 * MI);
    expect(res.recommended.limits.memory).toBe(2464 * MI);
    expect(res.guardrails.some((g) => g.kind === 'startup')).toBe(true);
    // Without the exclusion the 3-core bursts would drive the p99.
    const raw = recommendContainer(container(), usage([pod(cpu, mem)]), perf, WIN).rec;
    expect(raw.recommended.requests.cpu!).toBeGreaterThan(2);
  });

  it('only recommends after the minimum days of data', () => {
    const from = TO - 3 * DAY;
    const res = recommendContainer(container(), usage([pod(constant(0.1, from), constant(GIB, from))]), config(), WIN);
    expect(res.insufficient).toBe(true);
    expect(res.dataDays).toBe(3);
    expect(res.rec.recommended).toEqual(res.rec.current);
  });

  it('skips changes below the minimum change', () => {
    const c = container({ requests: { cpu: 0.6, memory: 1232 * MI }, limits: { cpu: 4, memory: 1280 * MI } });
    const res = recommendContainer(c, flat(), config(), WIN).rec;
    expect(res.recommended).toEqual(res.current);
  });
});

describe('workload recommendations', () => {
  const pods = (n: number, cpu: Sample[], mem: Sample[]) => Array.from({ length: n }, (_, i) => pod(cpu, mem, [], `app-${i}`));

  it('prices savings through the price source', () => {
    const u = { containers: [usage(pods(4, constant(0.5), constant(GIB)))], replicas: constant(4), traffic: null };
    const draft = recommendWorkload(workload(), u, config(), WIN, PRICE, IDLE);
    expect(draft.action).toBe('downsize');
    // 4 x (2 x 0.04 + 4 x 0.005) x 730 now; 4 x (0.58 x 0.04 + 1232/1024 x 0.005) x 730 after.
    expect(draft.cost).toEqual({ current: 292, recommended: 85.31, savings: 206.69 });
    expect(draft.replicas.current).toBe(4);
    expect(draft.summary).toContain('saves $207/mo');
    expect(draft.confidence).toBe(1);
    expect(draft.efficiency).toBeCloseTo((0.5 * 0.04 + 1 * 0.005) / (2 * 0.04 + 4 * 0.005), 3);
    expect(draft.sparkline.length).toBe(84);
  });

  it('flags OOM-killed workloads as high-risk upsizes', () => {
    const c = container({ requests: { cpu: 0.5, memory: 512 * MI }, limits: { cpu: 1, memory: 512 * MI } });
    const u = {
      containers: [usage(pods(2, constant(0.45), constant(500 * MI)), { oomTimes: [TO - DAY, TO - 2 * DAY, TO - 3 * DAY] })],
      replicas: constant(2),
      traffic: null,
    };
    const draft = recommendWorkload(workload({ containers: [c], replicas: 2 }), u, config(), WIN, PRICE, IDLE);
    expect(draft.action).toBe('upsize');
    expect(draft.risk).toBe('high');
    expect(draft.riskReasons[0]).toContain('3 OOM kills');
    expect(draft.cost.savings).toBeLessThan(0);
    expect(draft.summary).toContain('adds $');
  });

  it('finds idle workloads', () => {
    const cpu = series((_, t) => (t < FROM + 5 * DAY ? 0.2 : 0.002));
    const u = { containers: [usage(pods(2, cpu, constant(200 * MI)))], replicas: constant(2), traffic: 0 };
    const draft = recommendWorkload(workload({ replicas: 2 }), u, config(), WIN, PRICE, IDLE);
    expect(draft.action).toBe('idle');
    expect(draft.idle?.days).toBe(9);
    expect(draft.cost.recommended).toBe(0);
    expect(draft.cost.savings).toBe(draft.cost.current);
    // Batch jobs are expected to sit idle between runs.
    const cron = recommendWorkload(workload({ kind: 'CronJob', replicas: null }), u, config(), { ...WIN, batch: true }, PRICE, IDLE);
    expect(cron.action).not.toBe('idle');
  });

  it('reports insufficient data without lowering anything', () => {
    const from = TO - 2 * DAY;
    const u = { containers: [usage(pods(2, constant(0.1, from), constant(GIB, from)))], replicas: constant(2, from), traffic: null };
    const draft = recommendWorkload(workload(), u, config(), WIN, PRICE, IDLE);
    expect(draft.action).toBe('insufficient_data');
    expect(draft.cost.savings).toBe(0);
    expect(draft.summary).toContain('Not enough data');
    expect(draft.confidence).toBeLessThan(0.3);
  });

  it('suggests fewer replicas when pods cannot shrink further', () => {
    // A 500m floor keeps each pod's request, so 12 pods using 100m each are too many.
    const u = { containers: [usage(pods(12, constant(0.1), constant(GIB)))], replicas: constant(12), traffic: null };
    const c = container({ requests: { cpu: 0.5, memory: 1.25 * GIB }, limits: { cpu: 1, memory: 2 * GIB } });
    const draft = recommendWorkload(workload({ replicas: 12, containers: [c] }), u, config({ minCpu: 0.5 }), WIN, PRICE, IDLE);
    expect(draft.containers[0]!.recommended.requests.cpu).toBe(0.5);
    expect(draft.scaling).toMatchObject({ kind: 'over_replicated', recommendedReplicas: 4 });
    expect(draft.replicas.recommended).toBe(4);
    expect(draft.action).toBe('downsize');
    expect(draft.summary).toContain('run 4 replicas instead of 12');
  });
});

describe('scaling', () => {
  const base = {
    kind: 'Deployment' as const,
    replicas: [] as number[],
    replicasAvg: 12,
    desiredReplicas: 12,
    hpa: null,
    podCpuAvg: 0.25,
    podCpuP95: 0.3,
    totalCpuP95: 3,
    currentRequest: 1,
    recommendedRequest: 0.5,
  };

  it('sizes replicas from the total p95 at 70% of the request', () => {
    const s = suggestScaling(base)!;
    expect(s.kind).toBe('over_replicated');
    expect(s.recommendedReplicas).toBe(9);
    expect(suggestScaling({ ...base, replicasAvg: 3 })!.kind).toBeNull();
    expect(suggestScaling({ ...base, kind: 'DaemonSet' })).toBeNull();
  });

  it('tunes HPA targets and bounds', () => {
    expect(hpaTargetFor(0.5, 1)).toBe(50);
    expect(hpaTargetFor(0.5, 0.5)).toBe(85);
    expect(hpaTargetFor(0.1, 1)).toBe(40);
    const pinned = Array.from({ length: 100 }, (_, i) => (i < 20 ? 10 : 6));
    const s = suggestScaling({
      ...base,
      replicas: pinned,
      replicasAvg: 6.8,
      hpa: { name: 'checkout', min: 4, max: 10, targetCpu: 80 },
      podCpuAvg: 0.5,
      podCpuP95: 1,
    })!;
    expect(s.kind).toBe('hpa_target');
    expect(s.hpa).toMatchObject({ recommendedTargetCpu: 50, recommendedMax: 15, recommendedMin: 4 });
    expect(s.recommendedReplicas).toBeNull();
  });
});

describe('prices', () => {
  it('prefers bill prices and splits them into vCPU and GiB hours', () => {
    const pricer = staticPricer(new Map([['k8s-node-a1', { hourly: 0.3, origin: 'bill' as const }]]));
    const billed = { name: 'k8s-node-a1', provider: 'aws', region: 'us-east-1', instanceType: 'm6i.2xlarge', cpu: 8, memoryGib: 32 };
    expect(pricer.node(billed)).toEqual({ hourly: 0.3, origin: 'bill' });
    expect(pricer.node({ ...billed, name: 'other' })).toEqual({ hourly: 0.384, origin: 'estimate' });
    const unit = pricer.unit(billed);
    expect(unit.origin).toBe('bill');
    expect(unit.cpuHour * 8 + unit.gibHour * 32).toBeCloseTo(0.3, 10);
    expect(splitHourly(0.384, 8, 32).cpuHour / splitHourly(0.384, 8, 32).gibHour).toBeCloseTo(7.5, 10);
  });
});

describe('nodes and pools', () => {
  const node = (name: string, over: Partial<InvNode> = {}): InvNode => ({
    cluster: 'shop-prod',
    name,
    pool: 'general',
    instanceType: 'm6i.8xlarge',
    provider: 'aws',
    region: 'us-east-1',
    zone: 'us-east-1a',
    arch: 'amd64',
    capacity: { cpu: 32, memory: 128 * GIB },
    allocatable: { cpu: 31.75, memory: 124 * GIB },
    requested: null,
    pods: null,
    daemonOnly: null,
    labels: {},
    source: 'test',
    ...over,
  });
  const used = (cpu: number, memGib: number) => ({ cpu: constant(cpu, TO - DAY), memory: constant(memGib * GIB, TO - DAY) });

  it('finds idle and underused nodes and consolidates the pool', () => {
    const { nodes, pools } = analyzeNodes(
      [
        { node: node('general-01'), usage: used(12, 60), requested: { cpu: 20, memory: 80 * GIB }, pods: 30, daemonOnly: false, multiArch: false },
        { node: node('general-02'), usage: used(1, 10), requested: { cpu: 0.5, memory: GIB }, pods: 3, daemonOnly: true, multiArch: false },
        { node: node('general-03'), usage: used(2, 20), requested: { cpu: 10, memory: 40 * GIB }, pods: 8, daemonOnly: false, multiArch: false },
      ],
      staticPricer(),
      { nodeIdleCpuPct: 10, nodeIdleMemPct: 20, targetPackingPct: 70 },
    );
    expect(nodes.map((n) => n.state)).toEqual(['ok', 'idle', 'underutilized']);
    expect(nodes[1]!.suggestion).toMatchObject({ kind: 'remove', monthlySavings: 1121.28 });
    expect(nodes[2]!.suggestion).toMatchObject({ kind: 'downsize', instanceType: 'm6i.4xlarge', monthlySavings: 560.64 });
    const pool = pools[0]!;
    expect(pool.nodes).toBe(3);
    expect(pool.idleNodes).toBe(1);
    expect(pool.packing).toBeLessThan(0.4);
    expect(pool.consolidation).toMatchObject({ nodes: 2, instanceType: 'm6i.8xlarge', monthlySavings: 1121.28 });
    // Memory binds (121 of 372 GiB requested), so the message quotes memory, not the cost-weighted packing.
    expect(pool.consolidation!.message).toMatch(/^Memory requests fill 33% of the pool: 2 of 3 nodes hold them at 70% packing, saving \$1,121\/mo\./);
    // The larger of consolidation and per-node savings: never both.
    expect(pool.savings).toBe(1681.92);
  });

  it('suggests ARM for multi-arch workloads and scales list prices by the bill discount', () => {
    const pricer = staticPricer(new Map([['busy-01', { hourly: 0.384 * 0.8, origin: 'bill' as const }]]));
    const { nodes } = analyzeNodes(
      [
        {
          node: node('busy-01', { instanceType: 'm6i.2xlarge', capacity: { cpu: 8, memory: 32 * GIB }, allocatable: { cpu: 7.9, memory: 30 * GIB } }),
          usage: used(5, 20),
          requested: { cpu: 6, memory: 24 * GIB },
          pods: 12,
          daemonOnly: false,
          multiArch: true,
        },
      ],
      pricer,
      { nodeIdleCpuPct: 10, nodeIdleMemPct: 20, targetPackingPct: 70 },
    );
    expect(nodes[0]!.state).toBe('ok');
    expect(nodes[0]!.priceSource).toBe('bill');
    expect(nodes[0]!.suggestion?.kind).toBe('arm');
    expect(nodes[0]!.suggestion?.instanceType).toMatch(/^m[67]g\.2xlarge$/);
    expect(nodes[0]!.suggestion!.monthlySavings).toBeGreaterThan(0);
  });

  it('reads node labels that Prometheus labelmap copied onto cAdvisor series', () => {
    const n = nodeFromTags(
      'shop-prod',
      'ip-10-0-1-5',
      {
        node: 'ip-10-0-1-5',
        node_kubernetes_io_instance_type: 'm6i.4xlarge',
        eks_amazonaws_com_nodegroup: 'batch',
        topology_kubernetes_io_region: 'us-east-1',
        topology_kubernetes_io_zone: 'us-east-1a',
      },
      'metrics:cadvisor',
    );
    expect(n).toMatchObject({ pool: 'batch', instanceType: 'm6i.4xlarge', provider: 'aws', region: 'us-east-1', zone: 'us-east-1a', capacity: { cpu: 16, memory: 64 * GIB } });
  });
});

// ---------------------------------------------------------------- output

function rec(over: Partial<WorkloadRecommendation> = {}): WorkloadRecommendation {
  return {
    id: 'r1',
    key: 'shop-prod/shop/Deployment/checkout',
    runId: null,
    cluster: 'shop-prod',
    namespace: 'shop',
    kind: 'Deployment',
    name: 'checkout',
    labels: {},
    service: 'checkout',
    pool: 'general',
    action: 'downsize',
    status: 'open',
    mode: 'balanced',
    policyId: null,
    policyName: null,
    containers: [
      {
        name: 'app',
        image: 'ghcr.io/acme/checkout:1.42.0',
        current: { requests: { cpu: 6, memory: 8 * GIB }, limits: { cpu: 8, memory: 8 * GIB } },
        recommended: { requests: { cpu: 1.5, memory: 2 * GIB }, limits: { cpu: null, memory: 3 * GIB } },
        usage: {
          cpu: { samples: 1344, coverage: 1, avg: 1.2, p50: 1.2, p90: 1.25, p95: 1.3, p99: 1.4, max: 1.6 },
          memory: { samples: 1344, coverage: 1, avg: 1.5 * GIB, p50: 1.5 * GIB, p90: 1.6 * GIB, p95: 1.6 * GIB, p99: 1.7 * GIB, max: 2.4 * GIB },
        },
        throttling: null,
        ooms: 0,
        restarts: 0,
        startupExcluded: 0,
        guardrails: [{ kind: 'peak', resource: 'memory', message: 'Memory limit kept 20% above the observed peak of 2.4 GiB.' }],
      },
      {
        name: 'istio-proxy',
        image: 'istio/proxyv2:1.20.0',
        current: { requests: { cpu: null, memory: null }, limits: { cpu: null, memory: null } },
        recommended: { requests: { cpu: 0.05, memory: 128 * MI }, limits: { cpu: null, memory: 256 * MI } },
        usage: {
          cpu: { samples: 1344, coverage: 1, avg: 0.02, p50: 0.02, p90: 0.03, p95: 0.04, p99: 0.04, max: 0.05 },
          memory: { samples: 1344, coverage: 1, avg: 90 * MI, p50: 90 * MI, p90: 95 * MI, p95: 100 * MI, p99: 100 * MI, max: 110 * MI },
        },
        throttling: null,
        ooms: 0,
        restarts: 0,
        startupExcluded: 0,
        guardrails: [],
      },
    ],
    scaling: { currentReplicas: 16, desiredReplicas: 16, recommendedReplicas: 12, hpa: null, kind: 'over_replicated', message: '16 replicas share…' },
    replicas: { current: 16, recommended: 12 },
    idle: null,
    cost: { current: 2300, recommended: 460, savings: 1840 },
    risk: 'low',
    riskReasons: [],
    confidence: 0.95,
    summary: 'Lower CPU from 6 cores to 1.55 cores, run 12 replicas instead of 16: saves $1,840/mo.',
    dataDays: 14,
    windowDays: 14,
    efficiency: 0.2,
    sparkline: [],
    computedAt: '2026-12-13T00:00:00.000Z',
    appliedAt: null,
    dismissedAt: null,
    dismissReason: null,
    ...over,
  };
}

describe('patch output', () => {
  it('writes a strategic-merge patch that removes the CPU limit', () => {
    expect(containerEdits(rec())).toEqual({
      app: { requests: { cpu: '1500m', memory: '2Gi' }, limits: { cpu: null, memory: '3Gi' } },
      'istio-proxy': { requests: { cpu: '50m', memory: '128Mi' }, limits: { memory: '256Mi' } },
    });
    const text = strategicPatch(rec());
    expect(withoutHeader(text)).toBe(
      [
        'spec:',
        '  replicas: 12',
        '  template:',
        '    spec:',
        '      containers:',
        '        - name: app',
        '          resources:',
        '            requests:',
        '              cpu: 1500m',
        '              memory: 2Gi',
        '            limits:',
        '              cpu: null',
        '              memory: 3Gi',
        '        - name: istio-proxy',
        '          resources:',
        '            requests:',
        '              cpu: 50m',
        '              memory: 128Mi',
        '            limits:',
        '              memory: 256Mi',
        '',
      ].join('\n'),
    );
    expect(text).toContain('kubectl -n shop patch deployment checkout --patch-file');
  });

  it('wraps the comment header at 80 columns', () => {
    expect(commentLines('Rightsizing for Deployment shop/checkout (cluster shop-prod): Lower CPU from 8 cores to 2 cores, lower memory from 8 GiB to 5.44 GiB')).toEqual([
      '# Rightsizing for Deployment shop/checkout (cluster shop-prod): Lower CPU from 8',
      '#   cores to 2 cores, lower memory from 8 GiB to 5.44 GiB',
    ]);
  });

  it('writes kubectl commands', () => {
    const lines = withoutHeader(kubectlCommands(rec())).trim().split('\n');
    expect(lines).toEqual([
      'kubectl -n shop set resources deployment/checkout -c app --requests=cpu=1500m,memory=2Gi --limits=memory=3Gi',
      'kubectl -n shop set resources deployment/checkout -c istio-proxy --requests=cpu=50m,memory=128Mi --limits=memory=256Mi',
      '# Remove limits (kubectl set resources cannot unset them):',
      `kubectl -n shop patch deployment checkout -p '{"spec":{"template":{"spec":{"containers":[{"name":"app","resources":{"limits":{"cpu":null}}}]}}}}'`,
      'kubectl -n shop scale deployment/checkout --replicas=12',
    ]);
  });

  it('writes HPA patches instead of scaling HPA-managed workloads', () => {
    const r = rec({
      scaling: {
        currentReplicas: 6.8,
        desiredReplicas: null,
        recommendedReplicas: null,
        hpa: { name: 'checkout', min: 4, max: 10, targetCpu: 80, recommendedMin: 4, recommendedMax: 15, recommendedTargetCpu: 50 },
        kind: 'hpa_target',
        message: 'Adjust HPA checkout',
      },
    });
    const text = kubectlCommands(r);
    expect(text).not.toContain('scale deployment');
    expect(text).toContain(
      `kubectl -n shop patch hpa checkout --type=merge -p '{"spec":{"maxReplicas":15,"metrics":[{"type":"Resource","resource":{"name":"cpu","target":{"type":"Utilization","averageUtilization":50}}}]}}'`,
    );
    expect(helmValues(r)).toContain('autoscaling:\n  enabled: true\n  minReplicas: 4\n  maxReplicas: 15\n  targetCPUUtilizationPercentage: 50');
    expect(vpaObject(r)).toContain('controlledResources: ["memory"]');
  });

  it('writes Helm values per container, or at the top level for one container', () => {
    const multi = withoutHeader(helmValues(rec()));
    expect(multi).toBe(
      [
        'app:',
        '  resources:',
        '    requests:',
        '      cpu: 1500m',
        '      memory: 2Gi',
        '    limits:',
        '      memory: 3Gi',
        'istio-proxy:',
        '  resources:',
        '    requests:',
        '      cpu: 50m',
        '      memory: 128Mi',
        '    limits:',
        '      memory: 256Mi',
        'replicaCount: 12',
        '',
      ].join('\n'),
    );
    const single = withoutHeader(helmValues(rec({ containers: [rec().containers[0]!], scaling: null })));
    expect(single).toBe(['resources:', '  requests:', '    cpu: 1500m', '    memory: 2Gi', '  limits:', '    memory: 3Gi', ''].join('\n'));
  });

  it('writes a VPA in recommendation mode', () => {
    const text = vpaObject(rec());
    expect(text).toContain('kind: VerticalPodAutoscaler');
    expect(text).toContain('updateMode: "Off"');
    expect(text).toContain('    kind: Deployment\n    name: checkout');
    expect(text).toContain('      - containerName: app\n        minAllowed:\n          cpu: 1500m\n          memory: 2Gi\n        maxAllowed:\n          cpu: "3"\n          memory: 4Gi');
  });

  it('scales idle workloads to zero', () => {
    const idle = rec({ action: 'idle', idle: { days: 9, message: 'Idle for 9 days' }, scaling: null });
    expect(containerEdits(idle)).toEqual({});
    expect(kubectlCommands(idle)).toContain('kubectl -n shop scale deployment/checkout --replicas=0');
    expect(strategicPatch(idle)).toContain('spec:\n  replicas: 0\n');
  });
});

describe('manifest edits', () => {
  it('edits a multi-document manifest in place (golden)', () => {
    const res = editManifest(fixture('checkout.yaml'), {
      kind: 'Deployment',
      name: 'checkout',
      namespace: 'shop',
      containers: containerEdits(rec()),
      replicas: 12,
    })!;
    expect(res.edited).toEqual(['app', 'istio-proxy']);
    expect(res.replicas).toBe(true);
    expect(res.text).toBe(fixture('checkout.expected.yaml'));
  });

  it('returns null for files without the workload and keeps CRLF line endings', () => {
    expect(editManifest(fixture('checkout.yaml'), { kind: 'Deployment', name: 'cart', namespace: 'shop', containers: {} })).toBeNull();
    expect(editManifest(fixture('checkout.yaml'), { kind: 'StatefulSet', name: 'checkout', namespace: 'shop', containers: {} })).toBeNull();
    const crlf = fixture('checkout.yaml').replace(/\n/g, '\r\n');
    const res = editManifest(crlf, { kind: 'Deployment', name: 'checkout', namespace: 'shop', containers: containerEdits(rec()), replicas: 12 })!;
    expect(res.text).toBe(fixture('checkout.expected.yaml').replace(/\n/g, '\r\n'));
  });

  it('edits CronJob containers and first-key resources', () => {
    const text = [
      'apiVersion: batch/v1',
      'kind: CronJob',
      'metadata:',
      '  name: search-reindex',
      'spec:',
      '  schedule: "0 3 * * *"',
      '  jobTemplate:',
      '    spec:',
      '      template:',
      '        spec:',
      '          containers:',
      '          - resources:',
      '              requests: {cpu: "4", memory: 8Gi}',
      '            name: reindex',
      '            image: acme/reindex',
      '',
    ].join('\n');
    const res = editManifest(text, {
      kind: 'CronJob',
      name: 'search-reindex',
      namespace: null,
      containers: { reindex: { requests: { cpu: '1', memory: '3Gi' }, limits: { memory: '4Gi' } } },
    })!;
    expect(res.edited).toEqual(['reindex']);
    expect(res.text.split('\n').slice(11)).toEqual([
      '          - resources:',
      '              requests:',
      '                cpu: 1',
      '                memory: 3Gi',
      '              limits:',
      '                memory: 4Gi',
      '            name: reindex',
      '            image: acme/reindex',
      '',
    ]);
  });

  it('edits Helm values (golden) and per-workload keys', () => {
    const top = editValues(
      fixture('search-values.yaml'),
      ['search'],
      { requests: { cpu: '750m', memory: '3Gi' }, limits: { cpu: '1500m', memory: '4Gi' } },
      { topLevel: true, replicas: 6 },
    )!;
    expect(top.text).toBe(fixture('search-values.expected.yaml'));
    const nested = ['api:', '  replicaCount: 3', '  resources:', '    requests: {cpu: 500m, memory: 512Mi}', 'worker:', '  replicaCount: 2', '  image: acme/worker', ''].join('\n');
    const worker = editValues(nested, ['worker'], { requests: { cpu: '250m', memory: '256Mi' }, limits: {} }, { topLevel: false, replicas: 1 })!;
    expect(worker.text).toBe(
      ['api:', '  replicaCount: 3', '  resources:', '    requests: {cpu: 500m, memory: 512Mi}', 'worker:', '  replicaCount: 1', '  image: acme/worker', '  resources:', '    requests:', '      cpu: 250m', '      memory: 256Mi', ''].join('\n'),
    );
    const api = editValues(nested, ['api'], { requests: { cpu: '1', memory: '1Gi' }, limits: {} }, { topLevel: false })!;
    expect(api.text.split('\n').slice(0, 6)).toEqual(['api:', '  replicaCount: 3', '  resources:', '    requests:', '      cpu: 1', '      memory: 1Gi']);
    expect(editValues(nested, ['search'], { requests: { cpu: '1' }, limits: {} }, { topLevel: false })).toBeNull();
  });
});

describe('pull requests', () => {
  it('edits the workload manifest from the repo snapshot', () => {
    const pr = buildPullRequest(rec(), [{ path: 'README.md', content: '# shop' }, { path: 'k8s/checkout.yaml', content: fixture('checkout.yaml') }], {
      base: 'main',
      link: 'http://opsvorn.local/optimization/workloads/r1',
    });
    expect(pr.branch).toBe('rightsizing/shop-checkout');
    expect(pr.title).toBe('rightsizing: right-size shop/checkout (saves $1,840/mo)');
    expect(pr.files).toEqual([{ path: 'k8s/checkout.yaml', before: fixture('checkout.yaml'), after: fixture('checkout.expected.yaml') }]);
    expect(pr.warnings).toEqual([]);
    expect(pr.body).toContain('| `app` | 6 cores → **1.5 cores** |');
    expect(pr.body).toContain('[Open in Opsvorn](http://opsvorn.local/optimization/workloads/r1)');
  });

  it('falls back to Helm values, then to a patch file', () => {
    const search = rec({
      name: 'search',
      key: 'shop-prod/shop/Deployment/search',
      containers: [
        {
          ...rec().containers[0]!,
          name: 'search',
          current: { requests: { cpu: 2, memory: 6 * GIB }, limits: { cpu: 4, memory: 6 * GIB } },
          recommended: { requests: { cpu: 0.75, memory: 3 * GIB }, limits: { cpu: 1.5, memory: 4 * GIB } },
        },
      ],
      scaling: { currentReplicas: 8, desiredReplicas: 8, recommendedReplicas: 6, hpa: null, kind: 'over_replicated', message: null },
    });
    const pr = buildPullRequest(search, [{ path: 'charts/search/values.yaml', content: fixture('search-values.yaml') }], { base: 'main', link: null });
    expect(pr.files).toEqual([{ path: 'charts/search/values.yaml', before: fixture('search-values.yaml'), after: fixture('search-values.expected.yaml') }]);
    const fallback = buildPullRequest(rec(), [{ path: 'k8s/cart.yaml', content: 'kind: Deployment\nmetadata:\n  name: cart\n' }], { base: 'main', link: null });
    expect(fallback.files[0]!.path).toBe('rightsizing/shop-prod/shop/deployment-checkout.patch.yaml');
    expect(fallback.files[0]!.after).toBe(strategicPatch(rec()));
    expect(fallback.warnings[0]).toContain('No manifest or values file');
  });
});
