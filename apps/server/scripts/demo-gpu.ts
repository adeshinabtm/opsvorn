/**
 * GPU & AI infrastructure demo: the gpu-prod-us cluster, with four 8×H100 nodes and two 4×L4 nodes, fed by
 * fake DCGM exporters and vLLM, TGI and Triton metrics endpoints served locally and scraped by the GPU
 * presets. A day of usage and six hours of charts are backfilled, then the story plays out:
 *
 * - GPU 7 on gpu-h100-03 hit XID 79 (fell off the bus) 12 minutes ago and stopped reporting. It pages.
 * - The vLLM replica on the same node hung with it (503s; its GPUs sit idle but still hold memory), so
 *   the other replica took all of its traffic: TTFT p95 breaches the SLO, the queue builds and the KV
 *   cache fills up.
 * - GPU 5 on gpu-h100-02 overheated and throttles, making it the straggler of the ft-llama-8b fine-tune.
 * - Eight research H100s are held by notebooks and a sweep launcher but sit idle (about $1,900 a day).
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { inArray, sql } from 'drizzle-orm';
import { gpuDevices } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import type { GpuServingEngine } from '../src/shared/gpu';
import { deviceTags } from '../src/telemetry/gpu/device';
import { evaluateGpuHealth } from '../src/telemetry/gpu/health';
import { type GpuSample, recordGpuSamples } from '../src/telemetry/gpu/inventory';
import { modelKey, throttleReasons } from '../src/telemetry/gpu/models';
import { podMetadata } from '../src/telemetry/gpu/pods';
import { parseServingSnapshot, refreshServing, servingStats } from '../src/telemetry/gpu/serving';
import { chunk } from '../src/telemetry/metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BUCKET = 5 * MIN;
const MiB = 1024 * 1024;
const W = (2 * Math.PI) / DAY;

const CLUSTER = 'gpu-prod-us';
const DRIVER = '550.90.07';
/** The default idle threshold in GPU settings. */
const IDLE_UTIL_PCT = 5;
const VLLM_MODEL = 'llama-3.1-70b-instruct';
const TGI_MODEL = 'mistral-7b-instruct-v0.3';
const NAMESPACE_TEAMS: Record<string, string> = { 'ml-training': 'foundation-models', inference: 'ml-platform', vision: 'applied-ml', research: 'research' };

// ------------------------------------------------------------------ fleet

interface Hardware {
  name: string;
  totalMiB: number;
  reservedMiB: number;
  powerLimitW: number;
  smClock: number;
  idleSmClock: number;
  memClock: number;
  idleMemClock: number;
  idlePstate: number;
  idleTemp: number;
  idlePowerW: number;
  buses: string[];
  nvlink: boolean;
}

const HW: Record<'h100' | 'l4', Hardware> = {
  h100: {
    name: 'NVIDIA H100 80GB HBM3',
    totalMiB: 81_559,
    reservedMiB: 579,
    powerLimitW: 700,
    smClock: 1980,
    idleSmClock: 345,
    memClock: 2619,
    idleMemClock: 2619,
    idlePstate: 0,
    idleTemp: 33,
    idlePowerW: 72,
    buses: ['53', '64', '75', '86', '97', 'A8', 'B9', 'CA'],
    nvlink: true,
  },
  l4: {
    name: 'NVIDIA L4',
    totalMiB: 23_034,
    reservedMiB: 330,
    powerLimitW: 72,
    smClock: 2040,
    idleSmClock: 210,
    memClock: 6251,
    idleMemClock: 405,
    idlePstate: 8,
    idleTemp: 29,
    idlePowerW: 16,
    buses: ['38', '3A', '3C', '3E'],
    nvlink: false,
  },
};

const HOSTS = [
  { host: 'gpu-h100-01', hw: 'h100', pool: 'h100-train', instanceType: 'p5.48xlarge' },
  { host: 'gpu-h100-02', hw: 'h100', pool: 'h100-train', instanceType: 'p5.48xlarge' },
  { host: 'gpu-h100-03', hw: 'h100', pool: 'h100-inference', instanceType: 'p5.48xlarge' },
  { host: 'gpu-h100-04', hw: 'h100', pool: 'h100-research', instanceType: 'p5.48xlarge' },
  { host: 'gpu-l4-01', hw: 'l4', pool: 'l4-inference', instanceType: 'g6.12xlarge' },
  { host: 'gpu-l4-02', hw: 'l4', pool: 'l4-inference', instanceType: 'g6.12xlarge' },
] as const;

interface Gpu {
  host: string;
  hostIndex: number;
  index: number;
  /** Noise key. */
  key: string;
  uuid: string;
  hw: Hardware;
  model: string;
  pool: string;
  instanceType: string;
  bus: string;
}

function gpuUuid(host: string, index: number): string {
  const h = createHash('sha1').update(`${host}/${index}`).digest('hex');
  return `GPU-${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const GPUS: Gpu[] = HOSTS.flatMap((h, hostIndex) => {
  const hw = HW[h.hw];
  return hw.buses.map((bus, index) => ({
    host: h.host,
    hostIndex,
    index,
    key: String(hostIndex * 16 + index),
    uuid: gpuUuid(h.host, index),
    hw,
    model: modelKey(hw.name, hw.totalMiB * MiB),
    pool: h.pool,
    instanceType: h.instanceType,
    bus: `00000000:${bus}:00.0`,
  }));
});

// ------------------------------------------------------------------ helpers

/** Daily traffic shape between 0 and 1, peaking at 18:00 UTC. */
const load = (t: number) => 0.5 + 0.5 * Math.sin(W * t - Math.PI);
/** The integral of load over [a, b] (milliseconds). */
const loadIntegral = (a: number, b: number) => 0.5 * (b - a) + (0.5 * (Math.cos(W * a - Math.PI) - Math.cos(W * b - Math.PI))) / W;
/** Requests served over [a, b] at `base + amp × load` requests per second. */
const requests = (a: number, b: number, base: number, amp: number) => (b <= a ? 0 : (base * (b - a) + amp * loadIntegral(a, b)) / 1000);

/** Deterministic noise between -1 and 1 that changes every 15 seconds. */
function noise(key: string, t: number): number {
  let h = Math.imul(Math.floor(t / 15_000) | 0, 0x9e3779b1) ^ 0x85ebca6b;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  h ^= h >>> 16;
  h = Math.imul(h, 0x45d9f3b);
  h ^= h >>> 16;
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const fmt = (v: number) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6));

// ------------------------------------------------------------------ GPU state

interface Alloc {
  pod: string;
  namespace: string;
  container: string;
}

interface GpuState {
  alloc: Alloc | null;
  util: number;
  memCopy: number;
  memMiB: number;
  /** Percentages. */
  sm: number;
  occupancy: number;
  tensor: number;
  dram: number;
  temp: number;
  powerW: number;
  smClock: number;
  memClock: number;
  pstate: number;
  throttle: number;
  pcieTx: number;
  pcieRx: number;
  nvlinkTx: number;
  nvlinkRx: number;
}

function idleState(g: Gpu, t: number, alloc: Alloc | null = null, memMiB = 0, o: { util?: number; sm?: number; temp?: number; powerW?: number } = {}): GpuState {
  const hw = g.hw;
  const sm = clamp(o.sm ?? 0, 0, 100);
  return {
    alloc,
    util: Math.round(clamp(o.util ?? 0, 0, 100)),
    memCopy: 0,
    memMiB,
    sm: r1(sm),
    occupancy: r1(sm * 0.55),
    tensor: 0,
    dram: r1(sm * 0.3),
    temp: Math.round(o.temp ?? hw.idleTemp + 0.6 * noise(`${g.key}t`, t)),
    powerW: r2(o.powerW ?? hw.idlePowerW + 1.5 * noise(`${g.key}p`, t)),
    smClock: hw.idleSmClock,
    memClock: hw.idleMemClock,
    pstate: hw.idlePstate,
    throttle: 0x1,
    pcieTx: 0,
    pcieRx: 0,
    nvlinkTx: 0,
    nvlinkRx: 0,
  };
}

interface Busy {
  util: number;
  sm: number;
  tensor: number;
  dram: number;
  memMiB: number;
  temp: number;
  powerW: number;
  memCopy?: number;
  smClock?: number;
  throttle?: number;
  nvlinkBps?: number;
}

function busyState(g: Gpu, alloc: Alloc, b: Busy): GpuState {
  const hw = g.hw;
  const util = Math.round(clamp(b.util, 0, 100));
  const nvlink = hw.nvlink ? Math.round(b.nvlinkBps ?? 0) : 0;
  return {
    alloc,
    util,
    memCopy: Math.round(b.memCopy ?? util * 0.4),
    memMiB: b.memMiB,
    sm: r1(clamp(b.sm, 0, 100)),
    occupancy: r1(clamp(b.sm, 0, 100) * 0.55),
    tensor: r1(clamp(b.tensor, 0, 100)),
    dram: r1(clamp(b.dram, 0, 100)),
    temp: Math.round(b.temp),
    powerW: r2(Math.min(hw.powerLimitW, b.powerW)),
    smClock: Math.round(b.smClock ?? hw.smClock),
    memClock: hw.memClock,
    pstate: 0,
    throttle: b.throttle ?? 0,
    pcieTx: Math.round(util * 25e6),
    pcieRx: Math.round(util * 40e6),
    nvlinkTx: nvlink,
    nvlinkRx: nvlink,
  };
}

/** Allocated the way the inventory sees it: a pod, or at least 5% of the memory in use. */
const isAllocated = (g: Gpu, s: GpuState) => s.alloc !== null || s.memMiB >= 0.05 * g.hw.totalMiB;

interface Owner {
  pod: string | null;
  namespace: string | null;
  team: string | null;
  job: string | null;
  workload: string | null;
}

const owners = new Map<string, Owner>();
/** Ownership the inventory derives (pod name shape, then the namespace → team map in GPU settings). */
function ownerOf(alloc: Alloc | null): Owner {
  if (!alloc) return { pod: null, namespace: null, team: null, job: null, workload: null };
  const key = `${alloc.namespace}/${alloc.pod}`;
  let o = owners.get(key);
  if (!o) {
    const meta = podMetadata({ namespace: alloc.namespace, pod: alloc.pod, labels: {} });
    o = { pod: alloc.pod, namespace: alloc.namespace, team: meta.team ?? NAMESPACE_TEAMS[alloc.namespace] ?? null, job: meta.job, workload: meta.workload };
    owners.set(key, o);
  }
  return o;
}

function tagsOf(g: Gpu, s: GpuState): Record<string, string> {
  const o = ownerOf(s.alloc);
  return deviceTags({ uuid: g.uuid, model: g.model, gpuIndex: g.index, migProfile: null, ...o, nodePool: g.pool, cluster: CLUSTER });
}

const RESEARCH_MEM_MIB = [18_432, 1024, 1024, 1024, 2048, 1024, 600, 600];

// ------------------------------------------------------------------ serving endpoints

interface Hist {
  name: string;
  buckets: number[];
  normal: number[];
  over: number[];
  /** Mean in seconds when healthy and when overloaded. */
  mean: [number, number];
}

const VLLM_HISTS: Hist[] = [
  {
    name: 'vllm:time_to_first_token_seconds',
    buckets: [0.02, 0.04, 0.06, 0.08, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
    normal: [0.01, 0.04, 0.09, 0.15, 0.22, 0.55, 0.82, 0.94, 0.97, 0.995, 1],
    over: [0.002, 0.01, 0.02, 0.04, 0.06, 0.14, 0.25, 0.38, 0.55, 0.93, 0.985, 0.996, 1],
    mean: [0.3, 1.2],
  },
  {
    name: 'vllm:time_per_output_token_seconds',
    buckets: [0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.75, 1, 2.5],
    normal: [0.02, 0.35, 0.93, 0.99, 1],
    over: [0.005, 0.05, 0.25, 0.55, 0.88, 0.98, 0.995, 1],
    mean: [0.045, 0.09],
  },
  {
    name: 'vllm:e2e_request_latency_seconds',
    buckets: [1, 2.5, 5, 10, 15, 20, 30, 40, 50, 60],
    normal: [0.03, 0.18, 0.52, 0.93, 0.985, 0.997, 1],
    over: [0.005, 0.03, 0.1, 0.32, 0.6, 0.8, 0.97, 0.995, 1],
    mean: [5.5, 16],
  },
  {
    name: 'vllm:request_queue_time_seconds',
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20],
    normal: [0.55, 0.8, 0.94, 0.985, 0.998, 1],
    over: [0.01, 0.02, 0.04, 0.07, 0.15, 0.27, 0.45, 0.74, 0.96, 0.995, 1],
    mean: [0.02, 1.4],
  },
  {
    name: 'vllm:request_inference_time_seconds',
    buckets: [1, 2.5, 5, 10, 15, 20, 30, 40, 50, 60],
    normal: [0.04, 0.2, 0.55, 0.95, 0.99, 1],
    over: [0.01, 0.05, 0.16, 0.45, 0.75, 0.92, 0.99, 1],
    mean: [5.2, 14],
  },
];

const TGI_DURATION = [0.5, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30];
const TGI_HISTS: Array<{ name: string; buckets: number[]; cdf: number[]; mean: number }> = [
  { name: 'tgi_request_duration', buckets: TGI_DURATION, cdf: [0.01, 0.04, 0.16, 0.35, 0.55, 0.72, 0.86, 0.96, 0.985, 0.998, 1], mean: 4.2 },
  { name: 'tgi_request_inference_duration', buckets: TGI_DURATION, cdf: [0.012, 0.045, 0.17, 0.37, 0.57, 0.74, 0.87, 0.965, 0.988, 0.998, 1], mean: 4.15 },
  { name: 'tgi_request_queue_duration', buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5], cdf: [0.3, 0.48, 0.7, 0.84, 0.93, 0.985, 0.997, 1], mean: 0.04 },
  { name: 'tgi_request_mean_time_per_token_duration', buckets: [0.01, 0.02, 0.03, 0.04, 0.05, 0.075, 0.1, 0.25], cdf: [0.01, 0.12, 0.55, 0.93, 0.985, 0.998, 1], mean: 0.029 },
  { name: 'tgi_request_generated_tokens', buckets: [16, 32, 64, 128, 256, 512, 1024], cdf: [0.04, 0.12, 0.3, 0.55, 0.85, 0.98, 1], mean: 140 },
  { name: 'tgi_request_input_length', buckets: [64, 128, 256, 512, 1024, 2048, 4096], cdf: [0.03, 0.1, 0.25, 0.48, 0.8, 0.96, 1], mean: 610 },
];

const TRITON_MODELS = [
  { model: 'resnet50', base: 140, amp: 140, failRatio: 0.0005, batch: 8, queueUs: 400, computeUs: 3200, requestUs: 4100, pending: 2 },
  { model: 'clip-vit-b32', base: 55, amp: 50, failRatio: 0.001, batch: 4, queueUs: 1100, computeUs: 6500, requestUs: 8200, pending: 1 },
];

/** The model servers, as GPU presets (the server name is the scrape target's name). */
const SERVERS: Array<{ path: string; name: string; engine: GpuServingEngine; model: string | null; host: string; pod: string; namespace: string }> = [
  { path: '/vllm-llama-70b-0/metrics', name: 'vllm-llama-70b-0', engine: 'vllm', model: VLLM_MODEL, host: 'gpu-h100-03', pod: 'vllm-llama-70b-0', namespace: 'inference' },
  { path: '/vllm-llama-70b-1/metrics', name: 'vllm-llama-70b-1', engine: 'vllm', model: VLLM_MODEL, host: 'gpu-h100-03', pod: 'vllm-llama-70b-1', namespace: 'inference' },
  { path: '/tgi-mistral-7b/metrics', name: 'tgi-mistral-7b', engine: 'tgi', model: TGI_MODEL, host: 'gpu-l4-01', pod: 'tgi-mistral-7b-6d9f7c8b5-x2k4p', namespace: 'inference' },
  { path: '/triton-vision/metrics', name: 'triton-vision', engine: 'triton', model: null, host: 'gpu-l4-02', pod: 'triton-vision-7c9d8f6b4-q8r2m', namespace: 'vision' },
];

/** A cumulative histogram over requests split between healthy and overloaded latency profiles. */
function histogram(out: string[], name: string, labels: string, buckets: number[], parts: Array<[count: number, cdf: number[], mean: number]>): void {
  const total = Math.floor(parts.reduce((a, [c]) => a + c, 0));
  const braces = (extra?: string) => {
    const all = [labels, extra].filter(Boolean).join(',');
    return all ? `{${all}}` : '';
  };
  out.push(`# HELP ${name} ${name.replace(/[:_]/g, ' ').trim()}.`, `# TYPE ${name} histogram`);
  buckets.forEach((le, i) => {
    const n = Math.floor(parts.reduce((a, [c, cdf]) => a + c * (cdf[i] ?? 1), 0));
    out.push(`${name}_bucket${braces(`le="${le}"`)} ${Math.min(total, n)}`);
  });
  out.push(`${name}_bucket${braces('le="+Inf"')} ${total}`);
  out.push(`${name}_sum${braces()} ${fmt(Math.round(parts.reduce((a, [c, , mean]) => a + c * mean, 0) * 1000) / 1000)}`);
  out.push(`${name}_count${braces()} ${total}`);
}

// ------------------------------------------------------------------ the story

type Story = ReturnType<typeof makeStory>;

function makeStory(t0: number) {
  /** XID 79 on gpu-h100-03 GPU 7; vllm-llama-70b-1 hangs with it. */
  const tx = t0 - 12 * MIN;
  /** ft-llama-8b starts. */
  const tTrain = t0 - 20 * HOUR;
  /** gpu-h100-02 GPU 5 starts heating up, then throttles and straggles. */
  const tHot = t0 - 150 * MIN;
  const tStraggle = t0 - 90 * MIN;
  /** embed-products starts on gpu-l4-02 GPU 2. */
  const tEmbed = t0 - 5 * HOUR;
  /** The only time a research GPU did any work today. */
  const burstStart = t0 - 9 * HOUR;
  const burstEnd = t0 - 8 * HOUR - 20 * MIN;
  /** The model servers started (their counters count from here). */
  const serversStart = t0 - 26 * HOUR;

  function gpuAt(g: Gpu, t: number): GpuState | null {
    const n = (k: string) => noise(`${g.key}${k}`, t);
    switch (g.hostIndex) {
      case 0:
      case 1: {
        if (t < tTrain) return idleState(g, t);
        const alloc = { pod: `ft-llama-8b-worker-${g.hostIndex}`, namespace: 'ml-training', container: 'trainer' };
        const straggler = g.hostIndex === 1 && g.index === 5;
        if (straggler && t >= tStraggle) {
          return busyState(g, alloc, {
            util: 38 + 2 * n('u'),
            sm: 26 + n('s'),
            tensor: 14,
            dram: 18,
            memMiB: 71_300,
            temp: 88 + 0.45 * n('t'),
            powerW: 385 + 5 * n('p'),
            memCopy: 15,
            smClock: 1095 + 15 * n('c'),
            throttle: 0x60,
            nvlinkBps: 55e9,
          });
        }
        const hot = straggler && t >= tHot ? 68 + (20 * (t - tHot)) / (tStraggle - tHot) : null;
        // A checkpoint every 45 minutes: three minutes of mostly idle SMs.
        if ((t - tTrain) % (45 * MIN) < 3 * MIN) {
          return busyState(g, alloc, { util: 35 + 2 * n('u'), sm: 10, tensor: 2, dram: 9, memMiB: 71_300, temp: hot ?? 56 + n('t'), powerW: 260 + 10 * n('p'), memCopy: 6, nvlinkBps: 4e9 });
        }
        // Once the straggler slows down, the other ranks spend part of each step waiting for it.
        const waiting = t >= tStraggle;
        return busyState(g, alloc, {
          util: (waiting ? 93 : 95) + 2.5 * n('u'),
          sm: (waiting ? 58 : 71) + 1.5 * n('s'),
          tensor: (waiting ? 33 : 52) + n('x'),
          dram: waiting ? 35 : 43,
          memMiB: 71_300,
          temp: hot ?? (waiting ? 64 : 68) + 2 * n('t'),
          powerW: (waiting ? 520 : 610) + 35 * n('p'),
          memCopy: waiting ? 31 : 38,
          nvlinkBps: (waiting ? 95e9 : 140e9) * (1 + 0.05 * n('l')),
        });
      }
      case 2: {
        const replica = g.index < 4 ? 0 : 1;
        const alloc = { pod: `vllm-llama-70b-${replica}`, namespace: 'inference', container: 'vllm' };
        if (t > tx) {
          if (g.index === 7) return null;
          // The hung replica keeps its weights and KV cache in memory but does no work.
          if (replica === 1) return idleState(g, t, alloc, 72_600, { temp: 36 + 0.5 * n('t'), powerW: 92 + 3 * n('p') });
          return busyState(g, alloc, { util: 98 + n('u'), sm: 78 + n('s'), tensor: 49, dram: 61, memMiB: 72_600, temp: 71 + 0.5 * n('t'), powerW: 655 + 10 * n('p'), nvlinkBps: 60e9 });
        }
        const u = clamp(48 + 40 * load(t) + 3 * n('u'), 0, 100);
        return busyState(g, alloc, { util: u, sm: 0.62 * u, tensor: 0.4 * u, dram: 0.5 * u, memMiB: 72_600, temp: 50 + 0.2 * u, powerW: 220 + 4.5 * u, nvlinkBps: u * 0.4e9 });
      }
      case 3: {
        const pod = g.index < 4 ? 'jupyter-jlee-0' : g.index < 6 ? 'jupyter-pmehta-0' : 'sd-sweep-launcher-0';
        const alloc = { pod, namespace: 'research', container: g.index < 6 ? 'notebook' : 'launcher' };
        if (g.index === 0 && t >= burstStart && t < burstEnd) {
          return busyState(g, alloc, { util: 72 + 5 * n('u'), sm: 45, tensor: 20, dram: 28, memMiB: 18_432, temp: 58, powerW: 420 + 15 * n('p') });
        }
        return idleState(g, t, alloc, RESEARCH_MEM_MIB[g.index] ?? 600, { util: 1 + n('u'), sm: 0.5 + 0.5 * n('s'), temp: 32.5 + 1.5 * n('t'), powerW: 71 + 3 * n('p') });
      }
      case 4: {
        if (g.index > 1) return idleState(g, t);
        const u = clamp(38 + 30 * load(t) + 3 * n('u'), 0, 100);
        const alloc = { pod: 'tgi-mistral-7b-6d9f7c8b5-x2k4p', namespace: 'inference', container: 'tgi' };
        return busyState(g, alloc, { util: u, sm: 0.58 * u, tensor: 0.35 * u, dram: 0.45 * u, memMiB: 19_968, temp: 45 + 0.25 * u, powerW: 30 + 0.55 * u });
      }
      default: {
        if (g.index === 2 && t >= tEmbed) {
          const alloc = { pod: 'embed-products-worker-0', namespace: 'vision', container: 'worker' };
          return busyState(g, alloc, { util: 88 + 3 * n('u'), sm: 64, tensor: 41, dram: 52, memMiB: 15_360, temp: 71 + 0.5 * n('t'), powerW: 70 + n('p'), smClock: 1830, throttle: 0x4 });
        }
        if (g.index > 1) return idleState(g, t);
        const u = clamp(30 + 22 * load(t) + 2 * n('u'), 0, 100);
        const alloc = { pod: 'triton-vision-7c9d8f6b4-q8r2m', namespace: 'vision', container: 'triton' };
        return busyState(g, alloc, { util: u, sm: 0.48 * u, tensor: 0.3 * u, dram: 0.4 * u, memMiB: 9216, temp: 42 + 0.25 * u, powerW: 28 + 0.5 * u });
      }
    }
  }

  // ---------------------------------------------------------------- exporters

  const DCGM_FIELDS: Array<[name: string, help: string, value: (g: Gpu, s: GpuState) => number | null]> = [
    ['DCGM_FI_DEV_SM_CLOCK', 'SM clock frequency (in MHz).', (_g, s) => s.smClock],
    ['DCGM_FI_DEV_MEM_CLOCK', 'Memory clock frequency (in MHz).', (_g, s) => s.memClock],
    ['DCGM_FI_DEV_GPU_TEMP', 'GPU temperature (in C).', (_g, s) => s.temp],
    ['DCGM_FI_DEV_POWER_USAGE', 'Power draw (in W).', (_g, s) => s.powerW],
    ['DCGM_FI_DEV_ENFORCED_POWER_LIMIT', 'Current power limit for the device (in W).', (g) => g.hw.powerLimitW],
    ['DCGM_FI_DEV_PSTATE', 'Performance state (P-State) 0-15. 0=highest.', (_g, s) => s.pstate],
    ['DCGM_FI_DEV_CLOCK_THROTTLE_REASONS', 'Current clock throttle reasons.', (_g, s) => s.throttle],
    ['DCGM_FI_DEV_GPU_UTIL', 'GPU utilization (in %).', (_g, s) => s.util],
    ['DCGM_FI_DEV_MEM_COPY_UTIL', 'Memory utilization (in %).', (_g, s) => s.memCopy],
    ['DCGM_FI_DEV_FB_FREE', 'Framebuffer memory free (in MiB).', (g, s) => g.hw.totalMiB - g.hw.reservedMiB - s.memMiB],
    ['DCGM_FI_DEV_FB_USED', 'Framebuffer memory used (in MiB).', (_g, s) => s.memMiB],
    ['DCGM_FI_DEV_FB_RESERVED', 'Framebuffer memory reserved (in MiB).', (g) => g.hw.reservedMiB],
    ['DCGM_FI_DEV_XID_ERRORS', 'Value of the last XID error encountered.', () => 0],
    ['DCGM_FI_DEV_ECC_DBE_VOL_TOTAL', 'Total number of double-bit volatile ECC errors.', () => 0],
    ['DCGM_FI_DEV_ROW_REMAP_FAILURE', 'Whether remapping of rows has failed.', () => 0],
    ['DCGM_FI_PROF_SM_ACTIVE', 'The ratio of cycles an SM has at least 1 warp assigned (in %).', (_g, s) => s.sm / 100],
    ['DCGM_FI_PROF_SM_OCCUPANCY', 'The ratio of number of warps resident on an SM (in %).', (_g, s) => s.occupancy / 100],
    ['DCGM_FI_PROF_PIPE_TENSOR_ACTIVE', 'Ratio of cycles the tensor (HMMA) pipe is active (in %).', (_g, s) => s.tensor / 100],
    ['DCGM_FI_PROF_DRAM_ACTIVE', 'Ratio of cycles the device memory interface is active sending or receiving data (in %).', (_g, s) => s.dram / 100],
    ['DCGM_FI_PROF_PCIE_TX_BYTES', 'The rate of data transmitted over the PCIe bus (in B/s).', (_g, s) => s.pcieTx],
    ['DCGM_FI_PROF_PCIE_RX_BYTES', 'The rate of data received over the PCIe bus (in B/s).', (_g, s) => s.pcieRx],
    ['DCGM_FI_PROF_NVLINK_TX_BYTES', 'The rate of data transmitted over NVLink (in B/s).', (g, s) => (g.hw.nvlink ? s.nvlinkTx : null)],
    ['DCGM_FI_PROF_NVLINK_RX_BYTES', 'The rate of data received over NVLink (in B/s).', (g, s) => (g.hw.nvlink ? s.nvlinkRx : null)],
    ['DCGM_FI_CUDA_DRIVER_VERSION', 'CUDA driver version.', () => 12040],
  ];

  /** What dcgm-exporter on a node would serve (GPUs that fell off the bus are missing). */
  function dcgmText(host: string, t: number): string {
    const rows = GPUS.filter((g) => g.host === host).flatMap((g) => {
      const s = gpuAt(g, t);
      if (!s) return [];
      const labels = [`gpu="${g.index}"`, `UUID="${g.uuid}"`, `pci_bus_id="${g.bus}"`, `device="nvidia${g.index}"`, `modelName="${g.hw.name}"`, `Hostname="${g.host}"`, `DCGM_FI_DRIVER_VERSION="${DRIVER}"`];
      if (s.alloc) labels.push(`container="${s.alloc.container}"`, `namespace="${s.alloc.namespace}"`, `pod="${s.alloc.pod}"`);
      return [{ g, s, labels: labels.join(',') }];
    });
    const out: string[] = [];
    for (const [name, help, value] of DCGM_FIELDS) {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const { g, s, labels } of rows) {
        const v = value(g, s);
        if (v !== null) out.push(`${name}{${labels}} ${fmt(v)}`);
      }
    }
    return `${out.join('\n')}\n`;
  }

  function vllmText(replica: number, t: number): string {
    const overloaded = replica === 0 && t > tx;
    const healthy = requests(serversStart, Math.min(t, tx), 3.4, 3.6);
    // Replica 0 takes replica 1's traffic once it hangs (clients retry, so a little more than double).
    const hot = overloaded ? 1.55 * requests(tx, t, 3.4, 3.6) : 0;
    const total = Math.floor(healthy + hot);
    const l = load(t);
    const n = (k: string) => noise(`vllm${replica}${k}`, t);
    const m = `model_name="${VLLM_MODEL}"`;
    const out: string[] = [];
    const one = (name: string, type: string, help: string, v: number) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, `${name}{${m}} ${fmt(v)}`);
    one('vllm:num_requests_running', 'gauge', 'Number of requests currently running on GPU.', overloaded ? 64 : Math.round(18 + 22 * l));
    one('vllm:num_requests_waiting', 'gauge', 'Number of requests waiting to be processed.', overloaded ? Math.round(37 + 4 * n('w')) : Math.max(0, Math.round(2 + n('w'))));
    one('vllm:gpu_cache_usage_perc', 'gauge', 'GPU KV-cache usage. 1 means 100 percent usage.', overloaded ? 0.97 : Math.round((0.48 + 0.18 * l) * 1e4) / 1e4);
    one('vllm:prompt_tokens_total', 'counter', 'Number of prefill tokens processed.', Math.floor((healthy + hot) * 820));
    one('vllm:generation_tokens_total', 'counter', 'Number of generation tokens processed.', Math.floor((healthy + hot) * 115));
    const stop = Math.floor(0.9 * total);
    out.push(
      '# HELP vllm:request_success_total Count of successfully processed requests.',
      '# TYPE vllm:request_success_total counter',
      `vllm:request_success_total{finished_reason="stop",${m}} ${stop}`,
      `vllm:request_success_total{finished_reason="length",${m}} ${total - stop}`,
    );
    for (const h of VLLM_HISTS) {
      histogram(out, h.name, m, h.buckets, [
        [healthy, h.normal, h.mean[0]],
        [hot, h.over, h.mean[1]],
      ]);
    }
    return `${out.join('\n')}\n`;
  }

  function tgiText(t: number): string {
    const n = requests(serversStart, t, 2, 2.2);
    const l = load(t);
    const out = [
      '# TYPE tgi_request_count counter',
      `tgi_request_count ${Math.floor(n)}`,
      '# TYPE tgi_request_failure counter',
      `tgi_request_failure ${Math.floor(0.003 * n)}`,
      '# TYPE tgi_queue_size gauge',
      `tgi_queue_size ${Math.round(1 + 3 * l)}`,
      '# TYPE tgi_batch_current_size gauge',
      `tgi_batch_current_size ${Math.round(12 + 4 * l)}`,
    ];
    for (const h of TGI_HISTS) histogram(out, h.name, '', h.buckets, [[n, h.cdf, h.mean]]);
    return `${out.join('\n')}\n`;
  }

  function tritonText(t: number): string {
    const rows = TRITON_MODELS.map((m) => {
      const n = requests(serversStart, t, m.base, m.amp);
      const fail = Math.floor(n * m.failRatio);
      return { m, ok: Math.floor(n) - fail, fail, labels: `model="${m.model}",version="1"` };
    });
    const out: string[] = [];
    const family = (name: string, type: string, help: string, value: (r: (typeof rows)[number]) => number) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const r of rows) out.push(`${name}{${r.labels}} ${fmt(value(r))}`);
    };
    family('nv_inference_request_success', 'counter', 'Number of successful inference requests, all batch sizes', (r) => r.ok);
    family('nv_inference_request_failure', 'counter', 'Number of failed inference requests, all batch sizes', (r) => r.fail);
    family('nv_inference_count', 'counter', 'Number of inferences performed (does not include cached requests)', (r) => r.ok);
    family('nv_inference_exec_count', 'counter', 'Number of model executions performed (does not include cached requests)', (r) => Math.floor(r.ok / r.m.batch));
    family('nv_inference_request_duration_us', 'counter', 'Cumulative inference request duration in microseconds', (r) => (r.ok + r.fail) * r.m.requestUs);
    family('nv_inference_queue_duration_us', 'counter', 'Cumulative inference queuing duration in microseconds', (r) => r.ok * r.m.queueUs);
    family('nv_inference_compute_infer_duration_us', 'counter', 'Cumulative compute inference duration in microseconds', (r) => r.ok * r.m.computeUs);
    family('nv_inference_pending_request_count', 'gauge', 'Instantaneous number of pending requests awaiting execution per-model.', (r) => r.m.pending);
    out.push('# HELP nv_gpu_utilization GPU utilization rate [0.0 - 1.0)', '# TYPE nv_gpu_utilization gauge');
    for (const g of GPUS) {
      if (g.hostIndex !== 5 || g.index > 1) continue;
      const s = gpuAt(g, t);
      if (s) out.push(`nv_gpu_utilization{gpu_uuid="${g.uuid}"} ${fmt(s.util / 100)}`);
    }
    return `${out.join('\n')}\n`;
  }

  /** The fake exporters and model servers, by path. */
  function respond(path: string, t: number): { status: number; body: string } {
    const dcgm = /^\/dcgm\/([^/]+)\/metrics$/.exec(path);
    if (dcgm && HOSTS.some((h) => h.host === dcgm[1])) return { status: 200, body: dcgmText(dcgm[1]!, t) };
    switch (path) {
      case '/vllm-llama-70b-0/metrics':
        return { status: 200, body: vllmText(0, t) };
      case '/vllm-llama-70b-1/metrics':
        return t > tx ? { status: 503, body: 'Service Unavailable\n' } : { status: 200, body: vllmText(1, t) };
      case '/tgi-mistral-7b/metrics':
        return { status: 200, body: tgiText(t) };
      case '/triton-vision/metrics':
        return { status: 200, body: tritonText(t) };
      default:
        return { status: 404, body: 'Not found\n' };
    }
  }

  return { t0, tx, tStraggle, gpuAt, respond };
}

// ------------------------------------------------------------------ seeding steps

async function setupPaging(kit: DemoKit): Promise<void> {
  const { api, story } = kit;
  const ops = story.opsChannelId;
  const policies = await api<Json[]>('GET', '/escalation-policies');
  const policy =
    policies.find((p) => p.name === 'ML platform on-call') ??
    (await api<Json>('POST', '/escalation-policies', {
      name: 'ML platform on-call',
      description: 'GPU fleet, model serving and training jobs: Katherine is on call for the ML platform.',
      repeat: 2,
      steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: story.people.katherine.id }, ...(ops ? [{ type: 'channel', id: ops }] : [])] }],
    }));
  const services = await api<Json[]>('GET', '/services');
  const service =
    services.find((s) => s.name === 'GPU fleet') ??
    (await api<Json>('POST', '/services', { name: 'GPU fleet', description: `GPUs, model servers and training jobs in ${CLUSTER}.`, escalationPolicyId: policy.id }));
  await api('PUT', '/gpu/settings', { alertServiceId: service.id, namespaceTeams: NAMESPACE_TEAMS });
}

async function createPresets(kit: DemoKit, base: string): Promise<void> {
  const { presets } = await kit.api<{ presets: Array<{ targets: Array<{ name: string }> }> }>('GET', '/gpu/presets');
  const have = new Set(presets.flatMap((p) => p.targets.map((t) => t.name)));
  const add = async (body: Record<string, unknown> & { name: string }) => {
    if (!have.has(body.name)) await kit.api('POST', '/gpu/presets', body);
  };
  for (const h of HOSTS) {
    await add({
      kind: 'dcgm',
      name: `dcgm-exporter ${h.host}`,
      url: `${base}/dcgm/${h.host}/metrics`,
      intervalSeconds: 30,
      tags: { cluster: CLUSTER, node_pool: h.pool, node_kubernetes_io_instance_type: h.instanceType },
    });
  }
  for (const s of SERVERS) {
    await add({ kind: s.engine, name: s.name, url: `${base}${s.path}`, ...(s.model ? { model: s.model } : {}), host: s.host, pod: s.pod, namespace: s.namespace });
  }
}

/** A day of 5-minute usage buckets (what the cost and utilization reports read), as the inventory writes them. */
async function backfillUsage(kit: DemoKit, st: Story): Promise<void> {
  const current = Math.floor(st.t0 / BUCKET) * BUCKET;
  const rows: Json[] = [];
  for (const g of GPUS) {
    for (let b = current - 287 * BUCKET; b < current; b += BUCKET) {
      // Four samples per bucket, each standing in for five 15-second scrapes.
      let samples = 0;
      let allocN = 0;
      let utilSum = 0;
      let smSum = 0;
      let tensorSum = 0;
      let powerSum = 0;
      let memUsedMax = 0;
      let tempMax = -Infinity;
      let last: GpuState | null = null;
      for (let k = 0; k < 4; k++) {
        const s = st.gpuAt(g, b + (k + 0.5) * 75_000);
        if (!s) continue;
        samples += 5;
        if (isAllocated(g, s)) allocN += 5;
        utilSum += 5 * s.util;
        smSum += 5 * s.sm;
        tensorSum += 5 * s.tensor;
        powerSum += 5 * s.powerW;
        memUsedMax = Math.max(memUsedMax, s.memMiB * MiB);
        tempMax = Math.max(tempMax, s.temp);
        last = s;
      }
      if (!last) continue;
      const o = ownerOf(last.alloc);
      rows.push({
        uuid: g.uuid,
        bucket: b,
        host: g.host,
        model: g.model,
        pod: o.pod,
        namespace: o.namespace,
        team: o.team,
        job: o.job,
        workload: o.workload,
        node_pool: g.pool,
        samples,
        alloc_n: allocN,
        util_sum: r2(utilSum),
        sm_sum: r2(smSum),
        sm_n: samples,
        tensor_sum: r2(tensorSum),
        tensor_n: samples,
        mem_used_max: memUsedMax,
        mem_total: g.hw.totalMiB * MiB,
        power_sum: r2(powerSum),
        power_n: samples,
        temp_max: tempMax,
      });
    }
  }
  for (const part of chunk(rows, 2000)) {
    await kit.ctx.db.execute(sql`
      insert into gpu_usage (uuid, bucket, host, model, pod, namespace, team, job, workload, node_pool, samples, alloc_n,
        util_sum, sm_sum, sm_n, tensor_sum, tensor_n, mem_used_max, mem_total, power_sum, power_n, temp_max)
      select v.uuid, to_timestamp(v.bucket / 1000.0), v.host, v.model, v.pod, v.namespace, v.team, v.job, v.workload, v.node_pool,
        v.samples, v.alloc_n, v.util_sum, v.sm_sum, v.sm_n, v.tensor_sum, v.tensor_n, v.mem_used_max, v.mem_total, v.power_sum,
        v.power_n, v.temp_max
      from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as v(uuid text, bucket double precision, host text, model text,
        pod text, namespace text, team text, job text, workload text, node_pool text, samples integer, alloc_n integer,
        util_sum double precision, sm_sum double precision, sm_n integer, tensor_sum double precision, tensor_n integer,
        mem_used_max bigint, mem_total bigint, power_sum double precision, power_n integer, temp_max double precision)
      on conflict do nothing`);
  }
}

function sampleOf(g: Gpu, s: GpuState, ts: number): GpuSample {
  const hw = g.hw;
  return {
    uuid: g.uuid,
    host: g.host,
    ts,
    source: 'dcgm',
    observed: true,
    index: g.index,
    name: hw.name,
    pciBusId: g.bus,
    driverVersion: DRIVER,
    cudaVersion: '12.4',
    migParent: null,
    migProfile: null,
    allocation: s.alloc ? { pod: s.alloc.pod, namespace: s.alloc.namespace, container: s.alloc.container } : null,
    labels: { cluster: CLUSTER, node_kubernetes_io_instance_type: g.instanceType, node_pool: g.pool },
    cluster: CLUSTER,
    nodePool: g.pool,
    instanceType: g.instanceType,
    util: s.util,
    memCopyUtil: s.memCopy,
    memUsedBytes: s.memMiB * MiB,
    memFreeBytes: (hw.totalMiB - hw.reservedMiB - s.memMiB) * MiB,
    memTotalBytes: hw.totalMiB * MiB,
    smActive: s.sm,
    smOccupancy: s.occupancy,
    tensorActive: s.tensor,
    dramActive: s.dram,
    temp: s.temp,
    powerW: s.powerW,
    powerLimitW: hw.powerLimitW,
    smClockMhz: s.smClock,
    memClockMhz: s.memClock,
    pstate: `P${s.pstate}`,
    throttleMask: s.throttle,
    pcieTxBps: s.pcieTx,
    pcieRxBps: s.pcieRx,
    nvlinkTxBps: hw.nvlink ? s.nvlinkTx : null,
    nvlinkRxBps: hw.nvlink ? s.nvlinkRx : null,
    eccDbeVolatile: 0,
    rowRemapFailure: false,
    xid: 0,
  };
}

/** The XID 79 (GPU 7 on gpu-h100-03, its last report) and everyone else's current state. */
function currentSamples(st: Story): GpuSample[] {
  const out: GpuSample[] = [];
  for (const g of GPUS) {
    const now = st.gpuAt(g, st.t0);
    if (now) {
      out.push(sampleOf(g, now, st.t0));
      continue;
    }
    const last = st.gpuAt(g, st.tx);
    if (last) out.push({ ...sampleOf(g, last, st.tx), xid: 79, xidDeltas: { '79': 1 } });
  }
  return out;
}

/** Six hours of the device charts (5-minute steps) and the last hour or so of the 1-minute alert inputs. */
function deviceSamples(st: Story): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  for (let k = 1; k <= 72; k++) {
    const t = st.t0 - k * BUCKET;
    for (const g of GPUS) {
      const s = st.gpuAt(g, t);
      if (!s) continue;
      const tags = tagsOf(g, s);
      const add = (name: string, value: number, unit: string) => out.push({ name, kind: 'gauge', timestamp: t, value, tags, host: g.host, unit });
      add('gpu.utilization', s.util, 'percent');
      add('gpu.sm_active', s.sm, 'percent');
      add('gpu.tensor_active', s.tensor, 'percent');
      add('gpu.memory.used', s.memMiB * MiB, 'byte');
      add('gpu.temperature', s.temp, '°C');
      add('gpu.power.draw', s.powerW, 'W');
    }
  }
  for (let k = 1; k <= 75; k++) {
    const t = st.t0 - k * MIN;
    for (const g of GPUS) {
      const s = st.gpuAt(g, t);
      if (!s) continue;
      const tags = tagsOf(g, s);
      const add = (name: string, value: number) => out.push({ name, kind: 'gauge', timestamp: t, value, tags, host: g.host, unit: null });
      add('gpu.allocated_idle', isAllocated(g, s) && s.util < IDLE_UTIL_PCT ? 1 : 0);
      if (k <= 15) add('gpu.throttled', throttleReasons(s.throttle).some((r) => r !== 'sw-power-cap') ? 1 : 0);
    }
  }
  return out;
}

/** The serving gauges a refresh writes, every 5 minutes for six hours, then every minute (60-second windows). */
function servingSamples(st: Story): MetricSampleInput[] {
  const times: number[] = [];
  for (let t = st.t0 - 6 * HOUR - 20 * MIN; t <= st.t0 - 20 * MIN; t += 5 * MIN) times.push(t);
  // Minutes 14 and 13 are written by the refreshes the seed runs (so the servers have rows before replica 1 hangs).
  for (let k = 15; k >= 1; k--) if (k !== 14 && k !== 13) times.push(st.t0 - k * MIN);
  const out: MetricSampleInput[] = [];
  for (const t of times) {
    for (const srv of SERVERS) {
      const prev = st.respond(srv.path, t - MIN);
      const cur = st.respond(srv.path, t);
      if (prev.status !== 200 || cur.status !== 200) continue;
      const opts = { engine: srv.engine, fallbackModel: srv.model ?? srv.name };
      const base = parseServingSnapshot(prev.body, t - MIN, opts);
      const snap = parseServingSnapshot(cur.body, t, opts);
      for (const [model, m] of snap.models) {
        const s = servingStats(srv.engine, m, base.models.get(model) ?? null, 60, snap.gpus);
        const tags = { engine: srv.engine, model, server: srv.name, host: srv.host, namespace: srv.namespace, pod: srv.pod };
        const add = (name: string, value: number | null | undefined, unit: string | null = null) => {
          if (value !== null && value !== undefined && Number.isFinite(value)) out.push({ name, kind: 'gauge', timestamp: t, value, tags, unit });
        };
        add('gpu.serving.request_rate', s.requestRate, 'request/second');
        add('gpu.serving.error_rate', s.errorPct, 'percent');
        add('gpu.serving.ttft.p50', s.ttftP50Ms, 'millisecond');
        add('gpu.serving.ttft.p95', s.ttftP95Ms, 'millisecond');
        add('gpu.serving.tpot.p95', s.tpotP95Ms, 'millisecond');
        add('gpu.serving.e2e.p95', s.e2eP95Ms ?? s.e2eAvgMs, 'millisecond');
        add('gpu.serving.queue.size', s.queueSize);
        add('gpu.serving.queue.time', s.queueTimeP95Ms ?? s.queueTimeAvgMs, 'millisecond');
        add('gpu.serving.running', s.running);
        add('gpu.serving.kv_cache', s.kvCachePct, 'percent');
        add('gpu.serving.batch_size', s.batchSize);
        add('gpu.serving.tokens.prompt', s.promptTps, 'token/second');
        add('gpu.serving.tokens.generation', s.generationTps, 'token/second');
      }
    }
  }
  return out;
}

/** The training job gauges for the last 90 minutes (the job health pass writes them live). */
function jobSamples(st: Story): MetricSampleInput[] {
  const jobs = [
    { job: 'ft-llama-8b', namespace: 'ml-training', gpus: GPUS.filter((g) => g.hostIndex <= 1), straggling: st.t0 - 82 * MIN },
    { job: 'embed-products', namespace: 'vision', gpus: GPUS.filter((g) => g.hostIndex === 5 && g.index === 2), straggling: null },
    { job: 'sd-sweep', namespace: 'research', gpus: GPUS.filter((g) => g.hostIndex === 3 && g.index >= 6), straggling: null },
  ];
  const out: MetricSampleInput[] = [];
  for (let k = 1; k <= 90; k++) {
    const t = st.t0 - k * MIN;
    for (const j of jobs) {
      const states = j.gpus.flatMap((g) => st.gpuAt(g, t) ?? []);
      if (!states.length) continue;
      const tags = { job: j.job, namespace: j.namespace, team: NAMESPACE_TEAMS[j.namespace]! };
      const efficiency = r1(states.reduce((a, s) => a + s.sm, 0) / states.length);
      out.push(
        { name: 'gpu.job.gpus', kind: 'gauge', timestamp: t, value: states.length, tags, unit: null },
        { name: 'gpu.job.stragglers', kind: 'gauge', timestamp: t, value: j.straggling !== null && t >= j.straggling ? 1 : 0, tags, unit: null },
        { name: 'gpu.job.efficiency', kind: 'gauge', timestamp: t, value: efficiency, tags, unit: 'percent' },
      );
    }
  }
  return out;
}

async function applyTemplates(kit: DemoKit): Promise<void> {
  const { templates } = await kit.api<{ templates: Array<{ id: string; installed: unknown }> }>('GET', '/gpu/monitor-templates');
  const ids = templates.filter((t) => !t.installed).map((t) => t.id);
  if (!ids.length) return;
  const ops = kit.story.opsChannelId;
  await kit.api('POST', '/gpu/monitor-templates/apply', { ids, ...(ops ? { channelIds: [ops] } : {}) });
}

// ------------------------------------------------------------------ seed

export const seed: DemoSeed = async (kit) => {
  const st = makeStory(Date.now());
  /** While set, the fake endpoints answer as of this time (the seed replays the last few serving refreshes). */
  let virtualNow: number | null = null;
  const server = http.createServer((req, res) => {
    const r = st.respond((req.url ?? '/').split('?')[0]!, virtualNow ?? Date.now());
    res.writeHead(r.status, { 'content-type': r.status === 200 ? 'text/plain; version=0.0.4; charset=utf-8' : 'text/plain; charset=utf-8' });
    res.end(r.body);
  });
  const stop = () => {
    server.closeAllConnections();
    if (server.listening) server.close();
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
    await setupPaging(kit);
    await createPresets(kit, `http://127.0.0.1:${port}`);
    await backfillUsage(kit, st);
    await recordGpuSamples(kit.ctx, currentSamples(st), { now: st.t0 });
    await kit.ctx.db
      .update(gpuDevices)
      .set({ firstSeenAt: new Date(st.t0 - DAY) })
      .where(
        inArray(
          gpuDevices.uuid,
          GPUS.map((g) => g.uuid),
        ),
      );
    await ingestMetrics(kit.ctx, [...deviceSamples(st), ...servingSamples(st), ...jobSamples(st)], { now: st.t0, maxPastMs: 7 * HOUR });
    for (const vt of [st.t0 - 14 * MIN, st.t0 - 13 * MIN, st.t0 - MIN, st.t0]) {
      virtualNow = vt;
      await refreshServing(kit.ctx, vt);
    }
    virtualNow = null;
    await evaluateGpuHealth(kit.ctx, st.t0);
    await applyTemplates(kit);
  } catch (err) {
    virtualNow = null;
    kit.log(`GPU demo skipped: ${errorMessage(err)}`);
    stop();
    return undefined;
  }
  const pillar: DemoPillar = {
    lines: [
      'GPU:          40 GPUs on 6 hosts (H100 and L4) with DCGM, vLLM, TGI and Triton feeds: an XID 79 on gpu-h100-03,',
      `              a thermal straggler in ft-llama-8b, a TTFT breach and 8 idle research GPUs (${kit.baseUrl}/gpu)`,
    ],
    stop,
  };
  return pillar;
};
