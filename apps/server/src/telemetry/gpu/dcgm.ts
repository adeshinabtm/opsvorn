// DCGM exporter → GPU samples. dcgm-exporter series (scraped by Opsvorn, remote-written by Prometheus
// or sent over OTLP) keep their DCGM_FI_* / DCGM_EXP_* names, optionally behind a metric prefix.
// The normalizer (normalize.ts) aggregates each series over a window and maps one device's series to
// one GpuSample here.
import type { GpuSample } from './inventory';
import { cudaFromDcgm } from './models';

/** One series aggregated over a window. */
export interface DcgmSeries {
  /** Stored metric name ("DCGM_FI_DEV_GPU_UTIL", "dcgm.DCGM_FI_DEV_GPU_UTIL"…). */
  name: string;
  /** Kind recorded for the metric: counters arrive as per-interval deltas (`count`). */
  kind: string;
  tags: Record<string, string>;
  host: string | null;
  /** Latest value in the window. */
  last: number;
  /** Total of the window's values (the new count for counters). */
  sum: number;
  /** Epoch milliseconds of the latest point. */
  ts: number;
}

const FIELD = /(DCGM_(?:FI|EXP)_[A-Z0-9_]+)$/;

/** The DCGM field of a stored metric name, or null. */
export function dcgmField(name: string): string | null {
  return FIELD.exec(name)?.[1] ?? null;
}

/** True for metric names the normalizer reads. */
export function isDcgmMetric(name: string): boolean {
  return dcgmField(name) !== null;
}

const NODE_LABELS = ['node', 'kubernetes_node', 'node_name', 'k8s_node_name', 'nodename', 'exported_node'];
const NODE_POOL_LABELS = [
  'cloud_google_com_gke_nodepool',
  'label_cloud_google_com_gke_nodepool',
  'eks_amazonaws_com_nodegroup',
  'label_eks_amazonaws_com_nodegroup',
  'karpenter_sh_nodepool',
  'label_karpenter_sh_nodepool',
  'karpenter_sh_provisioner_name',
  'kubernetes_azure_com_agentpool',
  'label_kubernetes_azure_com_agentpool',
  'agentpool',
  'node_pool',
  'nodepool',
];
const INSTANCE_TYPE_LABELS = ['node_kubernetes_io_instance_type', 'label_node_kubernetes_io_instance_type', 'beta_kubernetes_io_instance_type', 'instance_type'];
const CLUSTER_LABELS = ['cluster', 'cluster_name', 'k8s_cluster_name', 'kubernetes_cluster'];

/** Labels that identify the GPU or the scrape rather than describe the workload. */
const IDENTITY_LABELS = new Set([
  'UUID',
  'uuid',
  'gpu_uuid',
  'GPU_UUID',
  'gpu',
  'device',
  'modelName',
  'Hostname',
  'pci_bus_id',
  'DCGM_FI_DRIVER_VERSION',
  'DCGM_FI_DEV_BRAND',
  'DCGM_FI_DEV_SERIAL',
  'DCGM_FI_DEV_MINOR_NUMBER',
  'driver_version',
  'GPU_I_PROFILE',
  'GPU_I_ID',
  'pod',
  'namespace',
  'container',
  'exported_pod',
  'exported_namespace',
  'exported_container',
  'exported_job',
  'exported_instance',
  'instance',
  'job',
  'host',
  'err_code',
  'err_msg',
  'xid',
  'window_size_in_ms',
  'clock_event',
  '__name__',
  // Tags Opsvorn's GPU presets put on their scrape targets.
  'gpu_preset',
  'gpu_serving',
]);
const MAX_LABELS = 30;
const MiB = 1024 * 1024;

const first = (tags: Record<string, string>, keys: string[]): string | null => {
  for (const k of keys) {
    const v = tags[k]?.trim();
    if (v) return v;
  }
  return null;
};

/** The exporter's own pod (Prometheus service discovery labels) is not the GPU's workload. */
const EXPORTER_POD = /dcgm/i;

export interface DcgmIdentity {
  uuid: string;
  host: string;
  index: number | null;
  migParent: string | null;
  migProfile: string | null;
}

/** Device key and host of a DCGM series: `<UUID>`, `<UUID>/gi<n>` for MIG, or `<host>/gpu<n>`. */
export function dcgmIdentity(tags: Record<string, string>, seriesHost: string | null): DcgmIdentity | null {
  const instanceHost = tags.instance ? tags.instance.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') : null;
  const host = first(tags, NODE_LABELS) ?? first(tags, ['Hostname', 'hostname']) ?? seriesHost ?? instanceHost;
  if (!host) return null;
  const gpu = tags.gpu?.trim();
  const index = gpu && /^\d+$/.test(gpu) ? Number(gpu) : null;
  const physical = first(tags, ['UUID', 'uuid', 'gpu_uuid', 'GPU_UUID']);
  const gi = tags.GPU_I_ID?.trim();
  const profile = tags.GPU_I_PROFILE?.trim() || null;
  if (physical) {
    if (gi) return { uuid: `${physical}/gi${gi}`, host, index, migParent: physical, migProfile: profile };
    return { uuid: physical, host, index, migParent: null, migProfile: null };
  }
  if (index === null) return null;
  const base = `${host}/gpu${index}`;
  return gi ? { uuid: `${base}/gi${gi}`, host, index, migParent: base, migProfile: profile } : { uuid: base, host, index, migParent: null, migProfile: null };
}

/** A 0–1 DCGM ratio as a percentage, to 0.01 (0.55 × 100 is 55.00000000000001 in floating point). */
const pct = (ratio: number) => Math.max(0, Math.min(100, Math.round(ratio * 10_000) / 100));

/**
 * Maps the series of the fleet to one sample per device. Series that are not DCGM fields, or that
 * cannot be tied to a GPU, are ignored.
 */
export function samplesFromDcgmSeries(series: DcgmSeries[]): GpuSample[] {
  const byDevice = new Map<string, { id: DcgmIdentity; series: Array<DcgmSeries & { field: string }> }>();
  for (const s of series) {
    const field = dcgmField(s.name);
    if (!field || !Number.isFinite(s.ts)) continue;
    const id = dcgmIdentity(s.tags, s.host);
    if (!id) continue;
    let entry = byDevice.get(id.uuid);
    if (!entry) {
      entry = { id, series: [] };
      byDevice.set(id.uuid, entry);
    }
    entry.series.push({ ...s, field });
  }
  const out: GpuSample[] = [];
  for (const { id, series: list } of byDevice.values()) out.push(deviceSample(id, list));
  return out;
}

function deviceSample(id: DcgmIdentity, list: Array<DcgmSeries & { field: string }>): GpuSample {
  // The newest series carries the current labels (a pod change creates new series).
  list.sort((a, b) => a.ts - b.ts);
  const latest = list[list.length - 1]!;
  const tags = latest.tags;
  const sample: GpuSample = {
    uuid: id.uuid,
    host: id.host,
    ts: latest.ts,
    source: 'dcgm',
    observed: true,
    index: id.index,
    migParent: id.migParent,
    migProfile: id.migProfile,
  };
  const name = first(tags, ['modelName', 'model_name', 'DCGM_FI_DEV_NAME']);
  if (name) sample.name = name;
  const pci = first(tags, ['pci_bus_id', 'pci_bus']);
  if (pci) sample.pciBusId = pci;
  const driver = first(tags, ['DCGM_FI_DRIVER_VERSION', 'driver_version']);
  if (driver) sample.driverVersion = driver;

  const pod = first(tags, ['exported_pod']) ?? (EXPORTER_POD.test(tags.pod ?? '') || EXPORTER_POD.test(tags.container ?? '') ? null : first(tags, ['pod']));
  const usesExported = Boolean(tags.exported_pod);
  sample.allocation = pod
    ? {
        pod,
        namespace: usesExported ? first(tags, ['exported_namespace']) : first(tags, ['namespace']),
        container: usesExported ? first(tags, ['exported_container']) : first(tags, ['container']),
      }
    : null;
  sample.nodePool = first(tags, NODE_POOL_LABELS);
  sample.instanceType = first(tags, INSTANCE_TYPE_LABELS);
  sample.cluster = first(tags, CLUSTER_LABELS);
  const labels: Record<string, string> = {};
  for (const k of Object.keys(tags).sort()) {
    if (Object.keys(labels).length >= MAX_LABELS) break;
    if (IDENTITY_LABELS.has(k) || NODE_LABELS.includes(k)) continue;
    const v = tags[k];
    if (typeof v === 'string' && v.trim()) labels[k] = v.trim().slice(0, 200);
  }
  sample.labels = labels;

  // Latest value per field (series of the same field from older label sets lose).
  const gauge = new Map<string, number>();
  const delta = new Map<string, number>();
  const xidCounts: Record<string, number> = {};
  const xidDeltas: Record<string, number> = {};
  let fbReserved: number | null = null;
  let retiredGauge: number | null = null;
  let retiredDelta = 0;
  let pcieTxKb: number | null = null;
  let pcieRxKb: number | null = null;
  for (const s of list) {
    const isCount = s.kind === 'count';
    switch (s.field) {
      case 'DCGM_EXP_XID_ERRORS_COUNT': {
        const code = s.tags.xid?.trim();
        if (!code || !/^\d+$/.test(code)) break;
        if (isCount) xidDeltas[code] = (xidDeltas[code] ?? 0) + Math.max(0, s.sum);
        else xidCounts[code] = (xidCounts[code] ?? 0) + Math.max(0, s.last);
        break;
      }
      case 'DCGM_FI_DEV_RETIRED_SBE':
      case 'DCGM_FI_DEV_RETIRED_DBE':
        if (isCount) retiredDelta += Math.max(0, s.sum);
        else retiredGauge = (retiredGauge ?? 0) + s.last;
        break;
      case 'DCGM_FI_DEV_FB_RESERVED':
        fbReserved = s.last;
        break;
      case 'DCGM_FI_DEV_PCIE_TX_THROUGHPUT':
        pcieTxKb = s.last;
        break;
      case 'DCGM_FI_DEV_PCIE_RX_THROUGHPUT':
        pcieRxKb = s.last;
        break;
      default:
        if (isCount) delta.set(s.field, (delta.get(s.field) ?? 0) + Math.max(0, s.sum));
        else gauge.set(s.field, s.last);
    }
  }
  const g = (field: string): number | null => {
    const v = gauge.get(field);
    return v !== undefined && Number.isFinite(v) ? v : null;
  };

  const util = g('DCGM_FI_DEV_GPU_UTIL');
  const gr = g('DCGM_FI_PROF_GR_ENGINE_ACTIVE');
  sample.util = util ?? (gr !== null ? pct(gr) : null);
  sample.memCopyUtil = g('DCGM_FI_DEV_MEM_COPY_UTIL');
  const used = g('DCGM_FI_DEV_FB_USED');
  const free = g('DCGM_FI_DEV_FB_FREE');
  const total = g('DCGM_FI_DEV_FB_TOTAL') ?? (used !== null && free !== null ? used + free + (fbReserved ?? 0) : null);
  sample.memUsedBytes = used !== null ? used * MiB : null;
  sample.memFreeBytes = free !== null ? free * MiB : null;
  sample.memTotalBytes = total !== null && total > 0 ? total * MiB : null;
  sample.powerW = g('DCGM_FI_DEV_POWER_USAGE') ?? g('DCGM_FI_DEV_POWER_USAGE_INSTANT');
  sample.powerLimitW = g('DCGM_FI_DEV_ENFORCED_POWER_LIMIT') ?? g('DCGM_FI_DEV_POWER_MGMT_LIMIT');
  sample.temp = g('DCGM_FI_DEV_GPU_TEMP');
  sample.smClockMhz = g('DCGM_FI_DEV_SM_CLOCK');
  sample.memClockMhz = g('DCGM_FI_DEV_MEM_CLOCK');
  const pstate = g('DCGM_FI_DEV_PSTATE');
  sample.pstate = pstate !== null && pstate >= 0 && pstate < 32 ? `P${Math.trunc(pstate)}` : null;
  sample.throttleMask = g('DCGM_FI_DEV_CLOCKS_EVENT_REASONS') ?? g('DCGM_FI_DEV_CLOCK_THROTTLE_REASONS');
  const ratio = (field: string) => {
    const v = g(field);
    return v === null ? null : pct(v);
  };
  sample.smActive = ratio('DCGM_FI_PROF_SM_ACTIVE');
  sample.smOccupancy = ratio('DCGM_FI_PROF_SM_OCCUPANCY');
  sample.tensorActive = ratio('DCGM_FI_PROF_PIPE_TENSOR_ACTIVE');
  sample.dramActive = ratio('DCGM_FI_PROF_DRAM_ACTIVE');
  sample.pcieTxBps = g('DCGM_FI_PROF_PCIE_TX_BYTES') ?? (pcieTxKb !== null ? pcieTxKb * 1024 : null);
  sample.pcieRxBps = g('DCGM_FI_PROF_PCIE_RX_BYTES') ?? (pcieRxKb !== null ? pcieRxKb * 1024 : null);
  sample.nvlinkTxBps = g('DCGM_FI_PROF_NVLINK_TX_BYTES');
  sample.nvlinkRxBps = g('DCGM_FI_PROF_NVLINK_RX_BYTES');
  const cuda = g('DCGM_FI_CUDA_DRIVER_VERSION');
  if (cuda !== null) sample.cudaVersion = cudaFromDcgm(cuda);

  const xid = g('DCGM_FI_DEV_XID_ERRORS');
  if (xid !== null) sample.xid = Math.trunc(xid);
  if (Object.keys(xidCounts).length) sample.xidCounts = xidCounts;
  if (Object.keys(xidDeltas).length) sample.xidDeltas = xidDeltas;
  else if (list.some((s) => s.field === 'DCGM_EXP_XID_ERRORS_COUNT' && s.kind === 'count')) sample.xidDeltas = {};

  const dbe = g('DCGM_FI_DEV_ECC_DBE_VOL_TOTAL');
  if (dbe !== null) sample.eccDbeVolatile = dbe;
  if (delta.has('DCGM_FI_DEV_ECC_DBE_VOL_TOTAL')) sample.eccDbeDelta = delta.get('DCGM_FI_DEV_ECC_DBE_VOL_TOTAL')!;
  if (delta.has('DCGM_FI_DEV_ECC_SBE_VOL_TOTAL')) sample.eccSbeDelta = delta.get('DCGM_FI_DEV_ECC_SBE_VOL_TOTAL')!;
  if (retiredGauge !== null) sample.retiredPages = retiredGauge;
  if (retiredDelta > 0) sample.retiredDelta = retiredDelta;
  const pendingGauge = g('DCGM_FI_DEV_RETIRED_PENDING');
  if (pendingGauge !== null) sample.retiredPending = pendingGauge > 0;
  else if ((delta.get('DCGM_FI_DEV_RETIRED_PENDING') ?? 0) > 0) sample.retiredPending = true;
  const remap = g('DCGM_FI_DEV_ROW_REMAP_FAILURE');
  if (remap !== null) sample.rowRemapFailure = remap > 0;
  return sample;
}
