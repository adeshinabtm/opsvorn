// The GPU inventory: merges samples from DCGM exporter (through the normalizer) and the nvidia-smi
// intake into gpu_devices, writes normalized gpu.* metrics, accumulates 5-minute usage buckets and
// raises health signals (XID, ECC, retired pages, row remapping, lost GPUs).
import { eq, inArray, sql } from 'drizzle-orm';
import { gpuDevices, gpuProcesses, gpuUsage } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { GpuDeviceState, GpuIntakeResult, GpuSettings } from '../../shared/gpu';
import { recordHosts } from '../hosts/store';
import { chunk } from '../metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { ALLOC_MEM_FRACTION, deviceLabel, deviceTags, type DeviceRow, PROCESS_FRESH_MS } from './device';
import { dedupeKernelLines, type GpuSignal, raiseGpuSignals, recordKernelXids, refreshHealth, xidSignal } from './health';
import { kubernetesPodMetadataSource } from './k8s-pods';
import { cudaForDriver, modelKey, throttleReasons } from './models';
import { normalizePciBusId, parseNvidiaSmiApps, parseNvidiaSmiGpus, pciKey, processTag, type SmiGpuRow } from './nvidia-smi';
import { jobFromLabels, podMetadata, type PodMetadataQuery, preparePodMetadata, registerPodMetadataSource, teamFromLabels } from './pods';
import { loadGpuSettings } from './settings';

// Clusters reporting to Opsvorn give GPU pods their real owners and labels.
registerPodMetadataSource(kubernetesPodMetadataSource);

/** One reading of one GPU (or MIG instance), whatever the source. */
export interface GpuSample {
  /** Device key: the GPU UUID, or `<uuid>/gi<n>` for a MIG instance. */
  uuid: string;
  host: string;
  /** Epoch milliseconds. */
  ts: number;
  source: 'dcgm' | 'nvidia-smi';
  /** false: the GPU was expected but is no longer reported (nvidia-smi stopped listing it). */
  observed?: boolean;
  index?: number | null;
  name?: string | null;
  pciBusId?: string | null;
  driverVersion?: string | null;
  cudaVersion?: string | null;
  migParent?: string | null;
  migProfile?: string | null;
  /** Kubernetes allocation: null when no pod holds the GPU, undefined when the source cannot tell. */
  allocation?: { pod: string; namespace: string | null; container: string | null } | null;
  /** DCGM series labels (replace) or nvidia-smi intake tags (merged). */
  labels?: Record<string, string>;
  cluster?: string | null;
  nodePool?: string | null;
  instanceType?: string | null;
  util?: number | null;
  memCopyUtil?: number | null;
  memUsedBytes?: number | null;
  memFreeBytes?: number | null;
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
  pcieTxBps?: number | null;
  pcieRxBps?: number | null;
  nvlinkTxBps?: number | null;
  nvlinkRxBps?: number | null;
  /** Uncorrectable ECC errors since the driver loaded (absolute). */
  eccDbeVolatile?: number | null;
  /** New uncorrectable / correctable ECC errors since the previous sample. */
  eccDbeDelta?: number | null;
  eccSbeDelta?: number | null;
  retiredPages?: number | null;
  retiredDelta?: number | null;
  retiredPending?: boolean | null;
  rowRemapFailure?: boolean | null;
  /** Latest XID code (DCGM_FI_DEV_XID_ERRORS holds the most recent one). */
  xid?: number | null;
  /** XIDs per code over the exporter's window (DCGM_EXP_XID_ERRORS_COUNT as a gauge). */
  xidCounts?: Record<string, number> | null;
  /** New XIDs per code since the previous sample (the same metric as a counter). */
  xidDeltas?: Record<string, number> | null;
  /** nvidia-smi conditions: lost, reset-required, unknown-error, missing. */
  conditions?: string[] | null;
}

export interface RecordResult {
  gpus: number;
  samples: number;
  signals: number;
}

const MiB = 1024 * 1024;
const USAGE_BUCKET_MS = 300_000;
/** Previous XID counts older than this no longer overlap the exporter's window. */
const XID_COUNTS_OVERLAP_MS = 10 * 60_000;
/** Devices that left nvidia-smi longer ago than this are not reported missing again. */
const MISSING_HORIZON_MS = 24 * 3_600_000;
/** DCGM reports pending page retirement as a counter: without a new report the flag clears after a day. */
const PENDING_EXPIRY_MS = 24 * 3_600_000;

type DeviceInsert = DeviceRow;

interface UsageAcc {
  uuid: string;
  bucket: number;
  host: string;
  model: string;
  migParent: string | null;
  migProfile: string | null;
  pod: string | null;
  namespace: string | null;
  team: string | null;
  job: string | null;
  workload: string | null;
  nodePool: string | null;
  samples: number;
  allocN: number;
  utilSum: number;
  smSum: number;
  smN: number;
  tensorSum: number;
  tensorN: number;
  memUsedMax: number;
  memTotal: number;
  powerSum: number;
  powerN: number;
  tempMax: number | null;
}

interface Pass {
  settings: GpuSettings;
  metrics: MetricSampleInput[];
  signals: GpuSignal[];
  usage: Map<string, UsageAcc>;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

function newDevice(s: GpuSample): DeviceInsert {
  const at = new Date(s.ts);
  return {
    uuid: s.uuid,
    host: s.host,
    gpuIndex: null,
    name: '',
    model: 'unknown',
    pciBusId: null,
    driverVersion: null,
    cudaVersion: null,
    memoryTotalBytes: null,
    powerLimitW: null,
    migParent: null,
    migProfile: null,
    pod: null,
    namespace: null,
    container: null,
    workload: null,
    team: null,
    job: null,
    cluster: null,
    nodePool: null,
    instanceType: null,
    labels: {},
    sources: [],
    state: {},
    health: 'ok',
    lastXid: null,
    lastXidAt: null,
    firstSeenAt: at,
    lastSeenAt: at,
  };
}

function fromRow(d: DeviceRow): DeviceInsert {
  return { ...d, labels: { ...(d.labels ?? {}) }, sources: [...(d.sources ?? [])], state: { ...(d.state ?? {}) } };
}

function conditionSignal(d: DeviceInsert, condition: string, at: number): GpuSignal | null {
  const where = deviceLabel(d);
  const pci = d.pciBusId ? ` (PCI ${d.pciBusId})` : '';
  switch (condition) {
    case 'lost':
      return { uuid: d.uuid, host: d.host, rule: 'lost', severity: 'critical', title: 'GPU is lost', detail: `nvidia-smi reports that ${where}${pci} is lost: it fell off the bus or stopped responding.`, page: true, at };
    case 'missing':
      return { uuid: d.uuid, host: d.host, rule: 'lost', severity: 'critical', title: 'GPU missing from nvidia-smi', detail: `${where}${pci} is no longer listed by nvidia-smi on ${d.host}.`, page: true, at, meta: { missing: true } };
    case 'reset-required':
      return { uuid: d.uuid, host: d.host, rule: 'reset-required', severity: 'critical', title: 'GPU requires reset', detail: `nvidia-smi reports that ${where}${pci} requires a reset.`, page: true, at };
    case 'unknown-error':
      return { uuid: d.uuid, host: d.host, rule: 'unknown-error', severity: 'warning', title: 'GPU reports an unknown error', detail: `nvidia-smi returned "Unknown Error" for ${where}${pci}.`, page: false, at };
    default:
      return null;
  }
}

function ownership(d: DeviceInsert, settings: GpuSettings) {
  const labels = d.labels ?? {};
  const nsTeam = d.namespace ? (settings.namespaceTeams[d.namespace] ?? null) : null;
  if (d.pod) {
    const meta = podMetadata({ namespace: d.namespace ?? null, pod: d.pod, cluster: d.cluster ?? null, host: d.host, labels });
    d.workload = meta.workload;
    d.job = meta.job;
    d.team = meta.team ?? nsTeam ?? teamFromLabels(labels);
  } else {
    d.workload = null;
    d.job = jobFromLabels(labels);
    d.team = teamFromLabels(labels) ?? nsTeam;
  }
}

function applySample(d: DeviceInsert, s: GpuSample, pass: Pass): void {
  const st = d.state;
  const observed = s.observed !== false;
  if (observed) {
    d.host = s.host;
    if (finite(s.index)) d.gpuIndex = Math.trunc(s.index);
    if (s.name?.trim()) d.name = s.name.trim().slice(0, 200);
    if (s.pciBusId) d.pciBusId = normalizePciBusId(s.pciBusId);
    if (s.cudaVersion) d.cudaVersion = s.cudaVersion;
    if (s.driverVersion?.trim()) {
      const driver = s.driverVersion.trim().slice(0, 40);
      if (!s.cudaVersion && (driver !== d.driverVersion || !d.cudaVersion)) d.cudaVersion = cudaForDriver(driver) ?? d.cudaVersion ?? null;
      d.driverVersion = driver;
    }
    if (s.migParent !== undefined) d.migParent = s.migParent ?? null;
    if (s.migProfile !== undefined) d.migProfile = s.migProfile ?? null;
    if (finite(s.memTotalBytes) && s.memTotalBytes > 0) d.memoryTotalBytes = Math.round(s.memTotalBytes);
    if (finite(s.powerLimitW) && s.powerLimitW > 0) d.powerLimitW = s.powerLimitW;
    if (s.cluster) d.cluster = s.cluster;
    if (s.nodePool) d.nodePool = s.nodePool;
    if (s.instanceType) d.instanceType = s.instanceType;
    if (s.labels) d.labels = s.source === 'dcgm' ? { ...s.labels } : { ...d.labels, ...s.labels };
    if (s.allocation !== undefined) {
      d.pod = s.allocation?.pod ?? null;
      d.namespace = s.allocation?.namespace ?? null;
      d.container = s.allocation?.container ?? null;
    }
  }
  if (!d.sources.includes(s.source)) d.sources = [...d.sources, s.source].sort();
  if (d.name) d.model = modelKey(d.name, d.migProfile ? null : d.memoryTotalBytes);
  ownership(d, pass.settings);

  // Conditions come from nvidia-smi; DCGM-only GPUs have none.
  const before = new Set(st.conditions ?? []);
  let cond = st.conditions ?? [];
  if (s.source === 'nvidia-smi') cond = observed ? [...new Set(s.conditions ?? [])] : [...new Set([...cond, ...(s.conditions ?? []), 'missing'])];
  else if (!d.sources.includes('nvidia-smi')) cond = s.conditions ? [...new Set(s.conditions)] : [];
  const wasLost = before.has('lost') || before.has('missing');
  for (const c of cond) {
    if (before.has(c) || ((c === 'lost' || c === 'missing') && wasLost)) continue;
    const signal = conditionSignal(d, c, s.ts);
    if (signal) pass.signals.push(signal);
  }
  st.conditions = cond;

  const reachable = observed && !cond.includes('lost');
  if (!reachable) return;
  if (s.ts > d.lastSeenAt.getTime()) d.lastSeenAt = new Date(s.ts);
  const tags = deviceTags(d);
  const host = d.host;
  const metric = (name: string, value: number | null | undefined, unit: string | null, kind: 'gauge' | 'count' = 'gauge', extra?: Record<string, string>) => {
    if (finite(value)) pass.metrics.push({ name, kind, timestamp: s.ts, value, tags: extra ? { ...tags, ...extra } : tags, host, unit });
  };

  // State: new values win; fields a source does not report keep their previous value.
  st.ts = Math.max(st.ts ?? 0, s.ts);
  const memTotal = finite(s.memTotalBytes) && s.memTotalBytes > 0 ? s.memTotalBytes : finite(s.memUsedBytes) && finite(s.memFreeBytes) ? s.memUsedBytes + s.memFreeBytes : null;
  const memFree = finite(s.memFreeBytes) ? s.memFreeBytes : memTotal !== null && finite(s.memUsedBytes) ? Math.max(0, memTotal - s.memUsedBytes) : null;
  const set = <K extends keyof GpuDeviceState>(k: K, v: GpuDeviceState[K] | null | undefined) => {
    if (v !== null && v !== undefined && (typeof v !== 'number' || Number.isFinite(v))) st[k] = v;
  };
  set('util', s.util);
  set('memCopyUtil', s.memCopyUtil);
  set('memUsedBytes', s.memUsedBytes);
  set('memTotalBytes', memTotal);
  set('smActive', s.smActive);
  set('smOccupancy', s.smOccupancy);
  set('tensorActive', s.tensorActive);
  set('dramActive', s.dramActive);
  set('temp', s.temp);
  set('powerW', s.powerW);
  set('powerLimitW', s.powerLimitW);
  set('smClockMhz', s.smClockMhz);
  set('memClockMhz', s.memClockMhz);
  set('pstate', s.pstate);
  set('pcieTxBps', s.pcieTxBps);
  set('pcieRxBps', s.pcieRxBps);
  set('nvlinkTxBps', s.nvlinkTxBps);
  set('nvlinkRxBps', s.nvlinkRxBps);
  if (finite(s.throttleMask)) {
    st.throttleMask = s.throttleMask;
    st.throttle = throttleReasons(s.throttleMask);
  }

  metric('gpu.utilization', s.util, 'percent');
  metric('gpu.mem_copy_utilization', s.memCopyUtil, 'percent');
  metric('gpu.memory.used', s.memUsedBytes, 'byte');
  metric('gpu.memory.free', memFree, 'byte');
  metric('gpu.memory.total', memTotal, 'byte');
  if (finite(s.memUsedBytes) && memTotal) metric('gpu.memory.utilization', Math.min(100, (100 * s.memUsedBytes) / memTotal), 'percent');
  metric('gpu.sm_active', s.smActive, 'percent');
  metric('gpu.sm_occupancy', s.smOccupancy, 'percent');
  metric('gpu.tensor_active', s.tensorActive, 'percent');
  metric('gpu.dram_active', s.dramActive, 'percent');
  metric('gpu.temperature', s.temp, '°C');
  metric('gpu.power.draw', s.powerW, 'W');
  metric('gpu.power.limit', s.powerLimitW, 'W');
  metric('gpu.clock.sm', s.smClockMhz, 'megahertz');
  metric('gpu.clock.memory', s.memClockMhz, 'megahertz');
  metric('gpu.pcie.tx', s.pcieTxBps, 'byte/second');
  metric('gpu.pcie.rx', s.pcieRxBps, 'byte/second');
  metric('gpu.nvlink.tx', s.nvlinkTxBps, 'byte/second');
  metric('gpu.nvlink.rx', s.nvlinkRxBps, 'byte/second');
  if (finite(s.throttleMask)) metric('gpu.throttled', (st.throttle ?? []).some((t) => t !== 'sw-power-cap') ? 1 : 0, null);

  // Health. When DCGM watches a GPU, nvidia-smi readings do not raise ECC signals a second time.
  const authority = s.source === 'dcgm' || !d.sources.includes('dcgm');
  const where = deviceLabel(d);
  let dbe = 0;
  if (finite(s.eccDbeVolatile)) {
    const prev = st.eccDbeVolatile;
    if (s.eccDbeVolatile > (prev ?? 0)) dbe += s.eccDbeVolatile - (prev ?? 0);
    st.eccDbeVolatile = s.eccDbeVolatile;
  }
  if (finite(s.eccDbeDelta) && s.eccDbeDelta > 0) {
    dbe += s.eccDbeDelta;
    if (!finite(s.eccDbeVolatile)) st.eccDbeVolatile = (st.eccDbeVolatile ?? 0) + s.eccDbeDelta;
  }
  if (dbe > 0) {
    metric('gpu.ecc.dbe', dbe, 'error', 'count');
    if (authority) {
      pass.signals.push({
        uuid: d.uuid,
        host,
        rule: 'ecc-dbe',
        severity: 'critical',
        title: 'Uncorrectable ECC error',
        detail: `${dbe} uncorrectable (double-bit) ECC error${dbe === 1 ? '' : 's'} on ${where}${finite(st.eccDbeVolatile) ? ` (${st.eccDbeVolatile} since the driver loaded)` : ''}.`,
        page: true,
        at: s.ts,
        count: dbe,
      });
    }
  }
  if (finite(s.eccSbeDelta) && s.eccSbeDelta > 0) metric('gpu.ecc.sbe', s.eccSbeDelta, 'error', 'count');

  let retired = 0;
  if (finite(s.retiredPages)) {
    if (finite(st.retiredPages) && s.retiredPages > st.retiredPages) retired += s.retiredPages - st.retiredPages;
    st.retiredPages = s.retiredPages;
  }
  if (finite(s.retiredDelta) && s.retiredDelta > 0) retired += s.retiredDelta;
  const pendingNow = s.retiredPending === true && !st.retiredPending;
  if (s.retiredPending === true) {
    st.retiredPending = true;
    st.retiredPendingAt = s.ts;
  } else if (s.retiredPending === false) st.retiredPending = false;
  else if (st.retiredPending && (!st.retiredPendingAt || s.ts - st.retiredPendingAt > PENDING_EXPIRY_MS)) st.retiredPending = false;
  if (retired > 0) metric('gpu.retired_pages', retired, 'page', 'count');
  if ((retired > 0 || pendingNow) && authority) {
    pass.signals.push({
      uuid: d.uuid,
      host,
      rule: 'retired-pages',
      severity: 'warning',
      title: retired > 0 ? 'GPU memory pages retired' : 'Page retirement pending',
      detail: retired > 0 ? `${retired} memory page${retired === 1 ? '' : 's'} retired on ${where}.` : `${where} has pages waiting to be retired at the next GPU reset.`,
      page: false,
      at: s.ts,
      count: Math.max(1, retired),
    });
  }
  if (s.rowRemapFailure !== undefined && s.rowRemapFailure !== null) {
    if (s.rowRemapFailure && !st.rowRemapFailure && authority) {
      pass.signals.push({ uuid: d.uuid, host, rule: 'row-remap', severity: 'critical', title: 'Row remapping failed', detail: `${where} could not remap a failing memory row.`, page: true, at: s.ts });
    }
    st.rowRemapFailure = s.rowRemapFailure;
  }

  // XIDs: counter deltas, window counts compared with the previous window, or a change of the latest code.
  const hits = new Map<number, number>();
  const hit = (code: number, n: number) => {
    if (Number.isInteger(code) && code > 0 && n > 0) hits.set(code, (hits.get(code) ?? 0) + n);
  };
  if (s.source === 'dcgm' && (finite(s.xid) || s.xidCounts || s.xidDeltas)) st.xidReportedAt = s.ts;
  if (s.xidDeltas) for (const [code, n] of Object.entries(s.xidDeltas)) hit(Number(code), Math.round(n));
  if (s.xidCounts) {
    const prev = st.xidCountsAt && Math.abs(s.ts - st.xidCountsAt) <= XID_COUNTS_OVERLAP_MS ? (st.xidCounts ?? {}) : {};
    for (const [code, n] of Object.entries(s.xidCounts)) hit(Number(code), Math.round(n - (prev[code] ?? 0)));
    st.xidCounts = Object.fromEntries(Object.entries(s.xidCounts).filter(([, n]) => n > 0));
    st.xidCountsAt = s.ts;
  }
  if (finite(s.xid)) {
    if (!s.xidCounts && !s.xidDeltas && finite(st.xid) && s.xid !== st.xid && s.xid > 0) hit(s.xid, 1);
    st.xid = s.xid;
  }
  for (const [code, n] of hits) {
    metric('gpu.xid_errors', n, 'error', 'count', { xid: String(code) });
    pass.signals.push(xidSignal(d, code, s.ts, { count: n, via: s.source === 'dcgm' ? 'DCGM' : 'nvidia-smi' }));
    if (!d.lastXidAt || d.lastXidAt.getTime() <= s.ts) {
      d.lastXid = code;
      d.lastXidAt = new Date(s.ts);
    }
  }

  // Allocation: a pod, a current process, or memory in use.
  const processesFresh = finite(st.processesAt) && Math.abs(s.ts - st.processesAt) <= PROCESS_FRESH_MS;
  const used = finite(s.memUsedBytes) ? s.memUsedBytes : null;
  const total = memTotal ?? st.memTotalBytes ?? null;
  const allocated = Boolean(d.pod) || (processesFresh && (st.processes ?? 0) > 0) || (used !== null && total ? used >= ALLOC_MEM_FRACTION * total : false);
  st.allocated = allocated;
  metric('gpu.allocated', allocated ? 1 : 0, null);
  if (finite(s.util)) metric('gpu.allocated_idle', allocated && s.util < pass.settings.idleUtilPct ? 1 : 0, null);

  if (finite(s.util)) {
    const bucket = Math.floor(s.ts / USAGE_BUCKET_MS) * USAGE_BUCKET_MS;
    const key = `${d.uuid}\n${bucket}`;
    let acc = pass.usage.get(key);
    if (!acc) {
      acc = { uuid: d.uuid, bucket, host, model: d.model ?? 'unknown', migParent: null, migProfile: null, pod: null, namespace: null, team: null, job: null, workload: null, nodePool: null, samples: 0, allocN: 0, utilSum: 0, smSum: 0, smN: 0, tensorSum: 0, tensorN: 0, memUsedMax: 0, memTotal: 0, powerSum: 0, powerN: 0, tempMax: null };
      pass.usage.set(key, acc);
    }
    Object.assign(acc, {
      host,
      model: d.model ?? 'unknown',
      migParent: d.migParent ?? null,
      migProfile: d.migProfile ?? null,
      pod: d.pod ?? null,
      namespace: d.namespace ?? null,
      team: d.team ?? null,
      job: d.job ?? null,
      workload: d.workload ?? null,
      nodePool: d.nodePool ?? null,
    });
    acc.samples++;
    if (allocated) acc.allocN++;
    acc.utilSum += s.util;
    const sm = finite(s.smActive) ? s.smActive : null;
    if (sm !== null) {
      acc.smSum += sm;
      acc.smN++;
    }
    if (finite(s.tensorActive)) {
      acc.tensorSum += s.tensorActive;
      acc.tensorN++;
    }
    if (used !== null) acc.memUsedMax = Math.max(acc.memUsedMax, Math.round(used));
    if (total) acc.memTotal = Math.max(acc.memTotal, Math.round(total));
    if (finite(s.powerW)) {
      acc.powerSum += s.powerW;
      acc.powerN++;
    }
    if (finite(s.temp)) acc.tempMax = acc.tempMax === null ? s.temp : Math.max(acc.tempMax, s.temp);
  }
}

/**
 * Merges samples into the inventory (one upsert per GPU), writes the normalized gpu.* metrics and
 * the usage buckets, and raises health signals. Samples may be up to 2 hours old.
 */
export async function recordGpuSamples(ctx: Ctx, input: GpuSample[], opts: { now?: number } = {}): Promise<RecordResult> {
  const now = opts.now ?? Date.now();
  const byUuid = new Map<string, GpuSample[]>();
  for (const s of input) {
    if (!s?.uuid || !s.host || !finite(s.ts)) continue;
    const list = byUuid.get(s.uuid) ?? [];
    list.push(s);
    byUuid.set(s.uuid, list);
  }
  if (!byUuid.size) return { gpus: 0, samples: 0, signals: 0 };
  const settings = await loadGpuSettings(ctx);
  const existing = new Map<string, DeviceRow>();
  for (const part of chunk([...byUuid.keys()], 500)) {
    for (const d of await ctx.db.select().from(gpuDevices).where(inArray(gpuDevices.uuid, part))) existing.set(d.uuid, d);
  }
  const pods: PodMetadataQuery[] = [];
  for (const [uuid, list] of byUuid) {
    const prev = existing.get(uuid);
    let cluster = prev?.cluster ?? null;
    if (prev?.pod) pods.push({ namespace: prev.namespace ?? null, pod: prev.pod, cluster, host: prev.host, labels: {} });
    for (const s of list) {
      if (s.cluster) cluster = s.cluster;
      if (s.allocation?.pod) pods.push({ namespace: s.allocation.namespace ?? null, pod: s.allocation.pod, cluster, host: s.host, labels: {} });
    }
  }
  await preparePodMetadata(ctx, pods);
  const pass: Pass = { settings, metrics: [], signals: [], usage: new Map() };
  const devices: DeviceInsert[] = [];
  let count = 0;
  for (const [uuid, list] of byUuid) {
    list.sort((a, b) => a.ts - b.ts);
    const prev = existing.get(uuid);
    if (!prev && list.every((s) => s.observed === false)) continue;
    const d = prev ? fromRow(prev) : newDevice(list.find((s) => s.observed !== false)!);
    for (const s of list) applySample(d, s, pass);
    devices.push(d);
    count += list.length;
  }

  for (const part of chunk(devices, 200)) {
    await ctx.db
      .insert(gpuDevices)
      .values(part)
      .onConflictDoUpdate({
        target: gpuDevices.uuid,
        set: {
          host: sql`excluded.host`,
          gpuIndex: sql`excluded.gpu_index`,
          name: sql`excluded.name`,
          model: sql`excluded.model`,
          pciBusId: sql`excluded.pci_bus_id`,
          driverVersion: sql`excluded.driver_version`,
          cudaVersion: sql`excluded.cuda_version`,
          memoryTotalBytes: sql`excluded.memory_total_bytes`,
          powerLimitW: sql`excluded.power_limit_w`,
          migParent: sql`excluded.mig_parent`,
          migProfile: sql`excluded.mig_profile`,
          pod: sql`excluded.pod`,
          namespace: sql`excluded.namespace`,
          container: sql`excluded.container`,
          workload: sql`excluded.workload`,
          team: sql`excluded.team`,
          job: sql`excluded.job`,
          cluster: sql`excluded.cluster`,
          nodePool: sql`excluded.node_pool`,
          instanceType: sql`excluded.instance_type`,
          labels: sql`excluded.labels`,
          sources: sql`array(select distinct s from unnest(${gpuDevices.sources} || excluded.sources) as s order by s)`,
          // The apps intake writes processes directly; never overwrite them with an older copy.
          state: sql`excluded.state || jsonb_strip_nulls(jsonb_build_object('processes', ${gpuDevices.state}->'processes', 'processesAt', ${gpuDevices.state}->'processesAt'))`,
          lastXid: sql`case when excluded.last_xid_at is not null and (${gpuDevices.lastXidAt} is null or excluded.last_xid_at >= ${gpuDevices.lastXidAt}) then excluded.last_xid else ${gpuDevices.lastXid} end`,
          lastXidAt: sql`greatest(${gpuDevices.lastXidAt}, excluded.last_xid_at)`,
          lastSeenAt: sql`greatest(${gpuDevices.lastSeenAt}, excluded.last_seen_at)`,
        },
      });
  }

  const usage = [...pass.usage.values()].map((u) => ({ ...u, bucket: new Date(u.bucket) }));
  for (const part of chunk(usage, 300)) {
    await ctx.db
      .insert(gpuUsage)
      .values(part)
      .onConflictDoUpdate({
        target: [gpuUsage.uuid, gpuUsage.bucket],
        set: {
          host: sql`excluded.host`,
          model: sql`excluded.model`,
          migParent: sql`excluded.mig_parent`,
          migProfile: sql`excluded.mig_profile`,
          pod: sql`excluded.pod`,
          namespace: sql`excluded.namespace`,
          team: sql`excluded.team`,
          job: sql`excluded.job`,
          workload: sql`excluded.workload`,
          nodePool: sql`excluded.node_pool`,
          samples: sql`${gpuUsage.samples} + excluded.samples`,
          allocN: sql`${gpuUsage.allocN} + excluded.alloc_n`,
          utilSum: sql`${gpuUsage.utilSum} + excluded.util_sum`,
          smSum: sql`${gpuUsage.smSum} + excluded.sm_sum`,
          smN: sql`${gpuUsage.smN} + excluded.sm_n`,
          tensorSum: sql`${gpuUsage.tensorSum} + excluded.tensor_sum`,
          tensorN: sql`${gpuUsage.tensorN} + excluded.tensor_n`,
          memUsedMax: sql`greatest(${gpuUsage.memUsedMax}, excluded.mem_used_max)`,
          memTotal: sql`greatest(${gpuUsage.memTotal}, excluded.mem_total)`,
          powerSum: sql`${gpuUsage.powerSum} + excluded.power_sum`,
          powerN: sql`${gpuUsage.powerN} + excluded.power_n`,
          tempMax: sql`greatest(${gpuUsage.tempMax}, excluded.temp_max)`,
        },
      });
  }

  if (pass.metrics.length) await ingestMetrics(ctx, pass.metrics, { maxPastMs: 2 * 3_600_000, now });
  let signals = 0;
  if (pass.signals.length) {
    try {
      signals = await raiseGpuSignals(ctx, pass.signals);
    } catch (err) {
      ctx.log.warn(`gpu: recording health events failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await refreshHealth(
    ctx,
    devices.map((d) => d.uuid),
  );
  return { gpus: devices.length, samples: count, signals };
}

// ---------------------------------------------------------------- nvidia-smi intake

const REAL_UUID = /^(GPU|MIG)-[0-9a-zA-Z-]+$/;

function smiSample(row: SmiGpuRow, uuid: string, host: string, now: number, labels: Record<string, string> | undefined): GpuSample {
  const total = row.memTotalMiB !== null ? row.memTotalMiB * MiB : null;
  const used = row.memUsedMiB !== null ? row.memUsedMiB * MiB : null;
  // Host tags (x-opsvorn-tags) place bare-metal and Slurm GPUs like Kubernetes labels do.
  const tag = (...keys: string[]) => keys.map((k) => labels?.[k]?.trim()).find((v) => v) || null;
  const pod = tag('pod');
  return {
    uuid,
    host,
    ts: now,
    source: 'nvidia-smi',
    observed: true,
    index: row.index,
    name: row.name || null,
    pciBusId: row.pciBusId,
    driverVersion: row.driverVersion,
    labels,
    cluster: tag('cluster'),
    nodePool: tag('node_pool', 'nodepool'),
    instanceType: tag('instance_type'),
    ...(pod ? { allocation: { pod, namespace: tag('namespace'), container: tag('container') } } : {}),
    util: row.util,
    memCopyUtil: row.memUtil,
    memUsedBytes: used,
    memTotalBytes: total,
    memFreeBytes: total !== null && used !== null ? Math.max(0, total - used) : null,
    temp: row.temp,
    powerW: row.powerDraw,
    powerLimitW: row.powerLimit,
    smClockMhz: row.smClock,
    memClockMhz: row.memClock,
    pstate: row.pstate,
    throttleMask: row.throttleMask,
    eccDbeVolatile: row.eccDbe,
    conditions: row.conditions,
  };
}

/**
 * POST /gpu/intake/nvidia-smi: the stdout of `nvidia-smi --query-gpu=<NVIDIA_SMI_GPU_FIELDS>
 * --format=csv,noheader,nounits` from one host. GPUs the host reported before and no longer lists
 * become "missing" (lost).
 */
export async function ingestNvidiaSmi(ctx: Ctx, input: { host: string; text: string; tags?: Record<string, string>; now?: number }): Promise<GpuIntakeResult> {
  const now = input.now ?? Date.now();
  const parsed = parseNvidiaSmiGpus(input.text);
  const warnings = [...parsed.warnings];
  const known = (await ctx.db.select().from(gpuDevices).where(eq(gpuDevices.host, input.host))).filter((d) => !d.migParent);
  const byPci = new Map<string, DeviceRow>();
  const byIndex = new Map<number, DeviceRow>();
  for (const d of known) {
    const key = pciKey(d.pciBusId);
    if (key) byPci.set(key, d);
    if (d.gpuIndex !== null) byIndex.set(d.gpuIndex, d);
  }
  const labels = input.tags && Object.keys(input.tags).length ? input.tags : undefined;
  const samples: GpuSample[] = [];
  const seen = new Set<string>();
  for (const row of parsed.rows) {
    let uuid = REAL_UUID.test(row.uuid) ? row.uuid : null;
    if (!uuid) {
      const key = pciKey(row.pciBusId);
      uuid = (key ? byPci.get(key)?.uuid : undefined) ?? (row.index !== null ? byIndex.get(row.index)?.uuid : undefined) ?? `${input.host}/${row.uuid}`;
    }
    if (seen.has(uuid)) {
      if (warnings.length < 20) warnings.push(`GPU ${uuid} is listed twice; the second row was skipped`);
      continue;
    }
    seen.add(uuid);
    samples.push(smiSample(row, uuid, input.host, now, labels));
  }
  if (parsed.rows.length > 0 || /no devices were found/i.test(input.text)) {
    for (const d of known) {
      if (seen.has(d.uuid) || !(d.sources ?? []).includes('nvidia-smi')) continue;
      if (now - d.lastSeenAt.getTime() > MISSING_HORIZON_MS || (d.state?.conditions ?? []).includes('missing')) continue;
      samples.push({ uuid: d.uuid, host: input.host, ts: now, source: 'nvidia-smi', observed: false, conditions: ['missing'] });
    }
  }
  await recordGpuSamples(ctx, samples, { now });
  await recordHosts(ctx, [{ name: input.host, source: 'nvidia-smi', agent: false, seenAt: now }], now);
  return { accepted: parsed.rows.length, gpus: seen.size, warnings };
}

/**
 * POST /gpu/intake/nvidia-smi-apps: the stdout of `nvidia-smi --query-compute-apps=gpu_uuid,pid,
 * process_name,used_memory --format=csv,noheader,nounits`. Replaces the host's process list.
 */
export async function ingestNvidiaSmiApps(ctx: Ctx, input: { host: string; text: string; now?: number }): Promise<GpuIntakeResult> {
  const now = input.now ?? Date.now();
  const parsed = parseNvidiaSmiApps(input.text);
  const procs = new Map<string, { gpuUuid: string; pid: number; name: string; mem: number | null }>();
  for (const r of parsed.rows) {
    const key = `${r.gpuUuid}\n${r.pid}`;
    const prev = procs.get(key);
    if (prev) prev.mem = prev.mem === null && r.usedMemoryMiB === null ? null : (prev.mem ?? 0) + (r.usedMemoryMiB ?? 0);
    else procs.set(key, { gpuUuid: r.gpuUuid, pid: r.pid, name: r.name.slice(0, 300), mem: r.usedMemoryMiB });
  }
  const list = [...procs.values()];
  const seenAt = new Date(now);
  await ctx.db.transaction(async (tx) => {
    await tx.delete(gpuProcesses).where(eq(gpuProcesses.host, input.host));
    for (const part of chunk(list, 500)) {
      await tx
        .insert(gpuProcesses)
        .values(part.map((p) => ({ gpuUuid: p.gpuUuid, pid: p.pid, host: input.host, name: p.name, usedMemoryBytes: p.mem === null ? null : Math.round(p.mem * MiB), seenAt })))
        .onConflictDoUpdate({
          target: [gpuProcesses.gpuUuid, gpuProcesses.pid],
          set: { host: sql`excluded.host`, name: sql`excluded.name`, usedMemoryBytes: sql`excluded.used_memory_bytes`, seenAt: sql`excluded.seen_at` },
        });
    }
  });

  const devices = (await ctx.db.select().from(gpuDevices).where(eq(gpuDevices.host, input.host))).filter((d) => !d.migParent);
  const perGpu = new Map<string, number>();
  for (const p of list) perGpu.set(p.gpuUuid, (perGpu.get(p.gpuUuid) ?? 0) + 1);
  const patches = devices.map((d) => {
    const n = perGpu.get(d.uuid) ?? 0;
    const st = d.state ?? {};
    const memAllocated = finite(st.memUsedBytes) && finite(st.memTotalBytes) && st.memTotalBytes > 0 ? st.memUsedBytes >= ALLOC_MEM_FRACTION * st.memTotalBytes : false;
    return { uuid: d.uuid, patch: { processes: n, processesAt: now, allocated: n > 0 || Boolean(d.pod) || memAllocated } };
  });
  for (const part of chunk(patches, 500)) {
    await ctx.db.execute(sql`
      update gpu_devices g set state = g.state || v.patch
      from jsonb_to_recordset(${JSON.stringify(part)}::jsonb) as v(uuid text, patch jsonb)
      where g.uuid = v.uuid`);
  }

  const metrics: MetricSampleInput[] = [];
  const byUuid = new Map(devices.map((d) => [d.uuid, d]));
  for (const d of devices) metrics.push({ name: 'gpu.processes', kind: 'gauge', timestamp: now, value: perGpu.get(d.uuid) ?? 0, tags: deviceTags(d), host: input.host, unit: null });
  const memByName = new Map<string, { d: DeviceRow; process: string; bytes: number }>();
  for (const p of list) {
    const d = byUuid.get(p.gpuUuid);
    if (!d || p.mem === null) continue;
    const process = processTag(p.name);
    const key = `${d.uuid}\n${process}`;
    const prev = memByName.get(key);
    if (prev) prev.bytes += p.mem * MiB;
    else memByName.set(key, { d, process, bytes: p.mem * MiB });
  }
  for (const m of memByName.values()) {
    metrics.push({ name: 'gpu.process.memory.used', kind: 'gauge', timestamp: now, value: m.bytes, tags: { ...deviceTags(m.d), process: m.process }, host: input.host, unit: 'byte' });
  }
  if (metrics.length) await ingestMetrics(ctx, metrics, { now });
  const unknown = new Set(list.filter((p) => !byUuid.has(p.gpuUuid)).map((p) => p.gpuUuid));
  const warnings = [...parsed.warnings];
  if (unknown.size && warnings.length < 20) warnings.push(`${unknown.size} GPU UUID${unknown.size === 1 ? ' is' : 's are'} not in the inventory yet (post the --query-gpu output first)`);
  return { accepted: list.length, gpus: new Set(list.map((p) => p.gpuUuid)).size, warnings };
}

/** Kernel log lines older than this are history, not new XIDs (they would page for old faults). */
const KERNEL_LINE_MAX_AGE_MS = 2 * 3_600_000;
const ISO_PREFIX = /^\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/;
const CTIME_PREFIX = /^\s*\[([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\]/;

/** Wall-clock time of a kernel log line (journalctl -o short-iso, dmesg -T), or null. */
export function kernelLineTime(line: string): number | null {
  const iso = ISO_PREFIX.exec(line)?.[1];
  if (iso) {
    const t = Date.parse(iso.replace(' ', 'T').replace(',', '.').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (Number.isFinite(t)) return t;
  }
  const ctime = CTIME_PREFIX.exec(line)?.[1];
  if (ctime) {
    const t = Date.parse(ctime);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/**
 * POST /gpu/intake/kernel-log: kernel log text (dmesg, journalctl -k); XID lines become health
 * events. A line is counted once however often it is re-sent; lines older than 2 hours are ignored.
 */
export async function ingestKernelLog(ctx: Ctx, input: { host: string; text: string; now?: number }): Promise<GpuIntakeResult> {
  const now = input.now ?? Date.now();
  const warnings: string[] = [];
  let old = 0;
  const lines: Array<{ message: string; at: number; key: string }> = [];
  for (const raw of input.text.split(/\r?\n/)) {
    if (!raw.includes('Xid')) continue;
    if (lines.length >= 5000) break;
    const parsed = kernelLineTime(raw);
    if (parsed !== null && now - parsed > KERNEL_LINE_MAX_AGE_MS) {
      old++;
      continue;
    }
    const at = parsed === null ? now : Math.min(parsed, now);
    lines.push({ message: raw, at, key: raw.trim() });
  }
  const entries = dedupeKernelLines(ctx, input.host, lines, now);
  const result = await recordKernelXids(ctx, entries, now);
  if (old) warnings.push(`${old} XID line${old === 1 ? ' is' : 's are'} older than 2 hours and were ignored`);
  if (result.skipped) warnings.push(`${result.skipped} XID${result.skipped === 1 ? '' : 's'} skipped: DCGM already reports XIDs for ${result.skipped === 1 ? 'that GPU' : 'those GPUs'}`);
  return { accepted: result.recorded, gpus: new Set(entries.map((e) => pciKey(e.pci) ?? e.pci)).size, warnings };
}
