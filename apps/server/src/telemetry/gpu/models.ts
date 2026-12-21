// GPU model keys, the built-in price table, XID meanings and throttle-reason decoding.
import type { GpuPrice, GpuXidInfo } from '../../shared/gpu';

interface ModelInfo {
  model: string;
  label: string;
  /** On-demand estimate per GPU-hour (USD), from public cloud list prices of 8-GPU instances. */
  hourly: number;
  memoryGb: number;
  /** MIG slices of a full GPU (7 on A100/H100/H200/B200). */
  migSlices: number | null;
  /** Relative size for "use a smaller GPU" recommendations. */
  tier: number;
}

/** Built-in on-demand prices per GPU-hour. Estimates: override them in GPU settings. */
export const GPU_MODELS: ModelInfo[] = [
  { model: 'b200', label: 'NVIDIA B200', hourly: 14.25, memoryGb: 180, migSlices: 7, tier: 6 },
  { model: 'h200', label: 'NVIDIA H200', hourly: 10.6, memoryGb: 141, migSlices: 7, tier: 5 },
  { model: 'h100', label: 'NVIDIA H100 80GB', hourly: 9.9, memoryGb: 80, migSlices: 7, tier: 5 },
  { model: 'a100-80gb', label: 'NVIDIA A100 80GB', hourly: 5.12, memoryGb: 80, migSlices: 7, tier: 4 },
  { model: 'a100-40gb', label: 'NVIDIA A100 40GB', hourly: 4.1, memoryGb: 40, migSlices: 7, tier: 4 },
  { model: 'v100', label: 'NVIDIA V100', hourly: 3.06, memoryGb: 16, migSlices: null, tier: 3 },
  { model: 'l40s', label: 'NVIDIA L40S', hourly: 1.86, memoryGb: 48, migSlices: null, tier: 3 },
  { model: 'a10g', label: 'NVIDIA A10G', hourly: 1.01, memoryGb: 24, migSlices: null, tier: 2 },
  { model: 'l4', label: 'NVIDIA L4', hourly: 0.8, memoryGb: 24, migSlices: null, tier: 1 },
  { model: 't4', label: 'NVIDIA T4', hourly: 0.53, memoryGb: 16, migSlices: null, tier: 1 },
];

const BY_KEY = new Map(GPU_MODELS.map((m) => [m.model, m]));

export function modelInfo(model: string): ModelInfo | undefined {
  return BY_KEY.get(model);
}

export function modelLabel(model: string, name?: string | null): string {
  return BY_KEY.get(model)?.label ?? (name?.trim() || model);
}

/**
 * Short model key from a product name ("NVIDIA H100 80GB HBM3" → h100, "NVIDIA A100-SXM4-40GB" →
 * a100-40gb, "Tesla T4" → t4). Unknown names become a slug. `memoryBytes` disambiguates A100s.
 */
export function modelKey(name: string | null | undefined, memoryBytes?: number | null): string {
  const n = (name ?? '').toLowerCase();
  if (!n.trim()) return 'unknown';
  const has = (re: RegExp) => re.test(n);
  if (has(/\bgh200\b/)) return 'gh200';
  if (has(/\bb200\b/)) return 'b200';
  if (has(/\bh200\b/)) return 'h200';
  if (has(/\bh100\b/)) return 'h100';
  if (has(/\ba100\b/)) {
    if (has(/80\s*gb/)) return 'a100-80gb';
    if (has(/40\s*gb/)) return 'a100-40gb';
    return memoryBytes && memoryBytes > 50 * 1024 ** 3 ? 'a100-80gb' : 'a100-40gb';
  }
  if (has(/\bl40s\b/)) return 'l40s';
  if (has(/\ba10g\b/)) return 'a10g';
  if (has(/\bl4\b/)) return 'l4';
  if (has(/\bt4\b/)) return 't4';
  if (has(/\bv100\b/)) return 'v100';
  const slug = n
    .replace(/\b(nvidia|tesla|geforce)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 40) || 'unknown';
}

/** Fraction of a full GPU taken by a MIG profile ("3g.40gb" on a 7-slice GPU → 3/7). */
export function migFraction(model: string, profile: string | null | undefined): number {
  if (!profile) return 1;
  const m = /^(\d+)g\./.exec(profile.trim());
  const slices = BY_KEY.get(model)?.migSlices ?? 7;
  if (!m) return 1;
  return Math.min(1, Math.max(0, Number(m[1]) / slices));
}

/** Highest CUDA version a driver branch supports (nvidia-smi prints it, --query-gpu does not). */
const CUDA_BY_DRIVER: Array<[number, string]> = [
  [580, '13.0'],
  [575, '12.9'],
  [570, '12.8'],
  [565, '12.7'],
  [560, '12.6'],
  [555, '12.5'],
  [550, '12.4'],
  [545, '12.3'],
  [535, '12.2'],
  [530, '12.1'],
  [525, '12.0'],
  [520, '11.8'],
  [515, '11.7'],
  [510, '11.6'],
  [495, '11.5'],
  [470, '11.4'],
  [465, '11.3'],
  [460, '11.2'],
  [455, '11.1'],
  [450, '11.0'],
];

export function cudaForDriver(driver: string | null | undefined): string | null {
  const major = Number(/^(\d+)\./.exec(driver?.trim() ?? '')?.[1]);
  if (!Number.isFinite(major)) return null;
  return CUDA_BY_DRIVER.find(([min]) => major >= min)?.[1] ?? null;
}

/** DCGM_FI_CUDA_DRIVER_VERSION (12040) → "12.4". */
export function cudaFromDcgm(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value) || value < 1000) return null;
  return `${Math.floor(value / 1000)}.${Math.floor((value % 1000) / 10)}`;
}

export function builtInPrices(): GpuPrice[] {
  return GPU_MODELS.map((m) => ({ model: m.model, label: m.label, hourly: m.hourly, memoryGb: m.memoryGb, source: 'built-in', estimate: true, builtIn: m.hourly }));
}

// ---------------------------------------------------------------- XID

const xid = (
  code: number,
  title: string,
  severity: GpuXidInfo['severity'],
  page: boolean,
  category: GpuXidInfo['category'],
  action: string,
): GpuXidInfo => ({ code, title, severity, page, category, action });

/** XID meanings (NVIDIA "XID Errors" catalogue), with the action an operator should take. */
export const XID_CODES: Record<number, GpuXidInfo> = Object.fromEntries(
  [
    xid(8, 'GPU stopped processing (driver timeout)', 'warning', false, 'driver', 'Check the application and driver logs; reset the GPU if it repeats.'),
    xid(13, 'Graphics engine exception (application fault)', 'warning', false, 'application', 'Usually an application bug (out-of-bounds access, illegal instruction). Check the job logs.'),
    xid(31, 'GPU memory page fault (application fault)', 'warning', false, 'application', 'Usually an illegal memory access in the application. Check the job logs.'),
    xid(32, 'Invalid or corrupted push buffer stream', 'warning', false, 'driver', 'Driver or PCIe problem; check the driver version and PCIe link.'),
    xid(38, 'Driver firmware error', 'warning', false, 'driver', 'Update the driver; reset the GPU if the error repeats.'),
    xid(43, 'GPU stopped processing (application fault)', 'warning', false, 'application', 'The application hit a fault and was stopped. The GPU keeps working.'),
    xid(45, 'Preemptive cleanup after earlier errors', 'info', false, 'driver', 'Follows another XID or a killed process; look at the preceding event.'),
    xid(48, 'Double-bit ECC error', 'critical', true, 'memory', 'Uncorrectable memory error: drain the node and reset the GPU; RMA it if it repeats.'),
    xid(61, 'Internal micro-controller breakpoint or warning', 'warning', false, 'driver', 'Reset the GPU if errors continue.'),
    xid(62, 'Internal micro-controller halt', 'critical', true, 'hardware', 'Drain the node and reset the GPU.'),
    xid(63, 'Row remapping or page retirement recorded', 'warning', false, 'memory', 'A memory row was remapped; reset the GPU at the next maintenance window to apply it.'),
    xid(64, 'Row remapping or page retirement failure', 'critical', true, 'memory', 'The GPU could not remap a failing row: drain the node and RMA the GPU.'),
    xid(68, 'Video decoder exception', 'warning', false, 'application', 'Check the decoding workload.'),
    xid(69, 'Graphics engine class error', 'warning', false, 'application', 'Check the application; reset the GPU if it repeats.'),
    xid(74, 'NVLink error', 'critical', true, 'interconnect', 'NVLink failure: drain the node, reset the GPUs and check the NVLink/NVSwitch fabric.'),
    xid(79, 'GPU has fallen off the bus', 'critical', true, 'hardware', 'The GPU is unreachable: drain the node and reboot it; check power, PCIe seating and thermals.'),
    xid(92, 'High single-bit ECC error rate', 'warning', false, 'memory', 'Memory is degrading; plan a GPU reset and watch for double-bit errors.'),
    xid(94, 'Contained ECC error', 'warning', false, 'memory', 'The affected application was stopped; reset the GPU at the next opportunity.'),
    xid(95, 'Uncontained ECC error', 'critical', true, 'memory', 'All applications on the GPU are affected: drain the node and reset the GPU.'),
    xid(109, 'Context switch timeout', 'warning', false, 'driver', 'Check the application; reset the GPU if it repeats.'),
    xid(119, 'GSP RPC timeout', 'critical', true, 'driver', 'The GPU System Processor stopped responding: drain the node and reset the GPU.'),
    xid(120, 'GSP error', 'critical', true, 'driver', 'GPU System Processor error: drain the node and reset the GPU.'),
    xid(140, 'Unrecovered ECC error', 'critical', true, 'memory', 'Drain the node and reset the GPU.'),
    xid(154, 'GPU recovery action required', 'critical', true, 'hardware', 'The driver requests a GPU reset or node reboot.'),
  ].map((x) => [x.code, x]),
);

export function decodeXid(code: number): GpuXidInfo {
  return XID_CODES[code] ?? xid(code, `XID ${code}`, 'warning', false, 'driver', 'Look the code up in the NVIDIA XID catalogue.');
}

// ---------------------------------------------------------------- throttle reasons

/** nvmlClocksEventReasons bits (nvidia-smi clocks_throttle_reasons.active, DCGM CLOCK_THROTTLE_REASONS). */
const THROTTLE_BITS: Array<[number, string, boolean]> = [
  [0x1, 'gpu-idle', false],
  [0x2, 'applications-clocks', false],
  [0x4, 'sw-power-cap', true],
  [0x8, 'hw-slowdown', true],
  [0x10, 'sync-boost', false],
  [0x20, 'sw-thermal', true],
  [0x40, 'hw-thermal', true],
  [0x80, 'hw-power-brake', true],
  [0x100, 'display-clocks', false],
];

/** Throttle reasons that slow work down (idle, sync boost and application clocks are benign). */
export function throttleReasons(mask: number | null | undefined): string[] {
  if (mask == null || !Number.isFinite(mask) || mask <= 0) return [];
  return THROTTLE_BITS.filter(([bit, , bad]) => bad && (mask & bit) !== 0).map(([, name]) => name);
}

export const THROTTLE_LABELS: Record<string, string> = {
  'sw-power-cap': 'Power cap',
  'hw-slowdown': 'Hardware slowdown',
  'sw-thermal': 'Thermal (software)',
  'hw-thermal': 'Thermal (hardware)',
  'hw-power-brake': 'Power brake',
};
